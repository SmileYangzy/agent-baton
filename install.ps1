[CmdletBinding()]
param(
  [switch]$SkipAntigravity,
  [switch]$SkipClaude,
  [switch]$SkipCodex,
  [switch]$ForceRestart
)

# Windows PowerShell can bootstrap the installer, but prefer PowerShell 7 when available.
if ($PSVersionTable.PSVersion.Major -lt 7) {
  $pwsh = (Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $pwsh -and $env:LOCALAPPDATA) {
    $localPwsh = Join-Path $env:LOCALAPPDATA "Programs\PowerShell\7\pwsh.exe"
    if (Test-Path -LiteralPath $localPwsh -PathType Leaf) { $pwsh = $localPwsh }
  }
  if ($pwsh) {
    $hostArgs = @('-NoProfile')
    $processPolicy = Get-ExecutionPolicy -Scope Process
    if ($processPolicy -ne 'Undefined') {
      $hostArgs += @('-ExecutionPolicy', [string]$processPolicy)
    }
    $forwardArgs = @(foreach ($entry in $PSBoundParameters.GetEnumerator()) {
      if ($entry.Value -is [System.Management.Automation.SwitchParameter]) {
        if ($entry.Value.IsPresent) { "-$($entry.Key)" }
        else { '-{0}:$false' -f $entry.Key }
      } else {
        "-$($entry.Key)"
        [string]$entry.Value
      }
    })
    & $pwsh @hostArgs -File $PSCommandPath @forwardArgs
    exit $LASTEXITCODE
  }
}

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$SharedSrc = Join-Path $RepoRoot "shared"
$BrokerScript = Join-Path $RepoRoot "broker\broker.mjs"
$AgySrc = Join-Path $RepoRoot "antigravity-plugin"
$ClaudeSrc = Join-Path $RepoRoot "claude-plugin"
$CodexSrc = Join-Path $RepoRoot "codex-plugin"
$StateDir = if ($env:AGENT_BATON_STATE_DIR) { $env:AGENT_BATON_STATE_DIR } else { Join-Path $env:USERPROFILE ".agent-baton" }
$CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$NodeExe = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Sync-SharedFolder([string]$TargetPluginDir) {
  $dest = Join-Path $TargetPluginDir "shared"
  if (Test-Path -LiteralPath $dest) {
    $item = Get-Item -LiteralPath $dest
    if ($item.LinkType) { throw "Refusing to overwrite symlink at $dest" }
    Remove-Item -LiteralPath $dest -Recurse
  }
  Copy-Item -LiteralPath $SharedSrc -Destination $dest -Recurse
}

function Invoke-NativeCapture([string]$Executable, [string[]]$Arguments, [string]$InputText) {
  # Windows PowerShell turns redirected native stderr into error records, even for successful commands.
  # Keep those records for the caller and let its explicit exit-code check decide what to do.
  if ($PSVersionTable.PSVersion.Major -lt 7) { $ErrorActionPreference = "Continue" }
  if ($PSBoundParameters.ContainsKey("InputText")) {
    $InputText | & $Executable @Arguments 2>&1
  } else {
    & $Executable @Arguments 2>&1
  }
}

function Find-CodexExe {
  if ($env:AGENT_BATON_CODEX_EXE -and (Test-Path -LiteralPath $env:AGENT_BATON_CODEX_EXE)) {
    return $env:AGENT_BATON_CODEX_EXE
  }
  $programFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { "C:\Program Files" }
  $winApps = Join-Path $programFiles "WindowsApps"
  if (Test-Path -LiteralPath $winApps) {
    $cand = Get-ChildItem -Path $winApps -Directory -Filter "OpenAI.Codex_*" -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName "app\resources\codex.exe" } |
      Where-Object { Test-Path -LiteralPath $_ } |
      Sort-Object { (Get-Item -LiteralPath $_).LastWriteTime } -Descending |
      Select-Object -First 1
    if ($cand) { return $cand }
  }
  $local = Join-Path $env:LOCALAPPDATA "Programs\Codex\resources\codex.exe"
  if (Test-Path -LiteralPath $local) { return $local }
  $cmd = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  return $null
}

function Stop-VerifiedNodeProcess([int]$ProcessId, [string[]]$ExpectedScriptSubstrings) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  if ($proc.Name -notmatch '^(node|antigravity)(\.exe)?$') {
    Write-Warning "Refusing to stop PID $ProcessId because process name '$($proc.Name)' is neither node.exe nor Antigravity.exe."
    return $false
  }
  $cmdLine = [string]$proc.CommandLine
  $matched = $false
  foreach ($needle in $ExpectedScriptSubstrings) {
    if ($cmdLine -and $cmdLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $matched = $true
      break
    }
  }
  if (-not $matched) {
    Write-Warning "Refusing to stop PID $ProcessId because CommandLine does not match expected Agent Baton script."
    return $false
  }
  Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
  return $true
}

# Pre-flight: inspect any running Broker/Sidecar AND tasks.json (also covers older Brokers that don't report activeRunningCount).
$prevBrokerPid = $null
$prevAdapterPid = $null
$activeRunning = 0
$protoUrl = ([System.Uri](Join-Path $SharedSrc "protocol.mjs")).AbsoluteUri
$storeUrl = ([System.Uri](Join-Path $SharedSrc "store.mjs")).AbsoluteUri
$probeScript = @"
Promise.all([import('$protoUrl'), import('$storeUrl')]).then(async ([m, st]) => {
  let activeFromDisk = 0;
  try {
    const snap = st.readTasksSnapshot(m.getTasksFilePath());
    activeFromDisk = Object.values(snap.tasks || {}).filter((t) => t?.status === 'running' || t?.status === 'waiting_idle').length
      + Object.values(snap.claudeTasks || {}).filter((t) => Boolean(t?.awaitingReply)).length
      + Object.values(snap.codexTasks || {}).filter((t) => Boolean(t?.awaitingReply)).length
      + Object.values(snap.councils || {}).filter((c) => !c?.finalized).length;
  } catch {}
  try {
    const r = await m.callBridge('ping', {}, { timeoutMs: 1500, autoStartBroker: false });
    const reported = typeof r?.health?.activeRunningCount === 'number' ? r.health.activeRunningCount : activeFromDisk;
    console.log(JSON.stringify({
      pid: r?.pid || null,
      adapterPid: r?.antigravityAdapterPid || null,
      version: r?.version || null,
      activeRunning: Math.max(reported, activeFromDisk)
    }));
  } catch {
    console.log(JSON.stringify({ pid: null, adapterPid: null, version: null, activeRunning: activeFromDisk }));
  }
});
"@
try {
  $probeOut = $probeScript | & $NodeExe --input-type=module - 2>$null
  if ($probeOut) {
    $parsed = $probeOut | ConvertFrom-Json
    if ($parsed.pid) { $prevBrokerPid = [int]$parsed.pid }
    if ($parsed.adapterPid) { $prevAdapterPid = [int]$parsed.adapterPid }
    if ($parsed.activeRunning) { $activeRunning = [int]$parsed.activeRunning }
  }
} catch {}

if ($activeRunning -gt 0 -and (-not $ForceRestart)) {
  throw "Refusing to restart Agent Baton Broker while $activeRunning active task(s)/council(s) are still running. Wait for them to finish or re-run with -ForceRestart."
}

Write-Host "[1/5] Syncing shared/ into all 3 plugin packages (Antigravity, Claude, Codex)..."
Sync-SharedFolder $AgySrc
Sync-SharedFolder $ClaudeSrc
Sync-SharedFolder $CodexSrc

New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $StateDir "broker-path.txt"), $BrokerScript + "`n", (New-Object System.Text.UTF8Encoding($false)))

if (-not $SkipAntigravity) {
  Write-Host "[2/5] Installing Antigravity lightweight adapter plugin..."
  $AgyPluginRoot = Join-Path $env:USERPROFILE ".gemini\config\plugins\agent-baton"
  $AgyConfigPath = Join-Path $env:USERPROFILE ".gemini\config\config.json"

  New-Item -ItemType Directory -Path $AgyPluginRoot -Force | Out-Null
  $item = Get-Item -LiteralPath $AgyPluginRoot
  if ($item.LinkType) { throw "Refusing to overwrite symlink at $AgyPluginRoot" }

  Copy-Item -Path (Join-Path $AgySrc "*") -Destination $AgyPluginRoot -Recurse -Force

  if (Test-Path -LiteralPath $AgyConfigPath) {
    $backup = "$AgyConfigPath.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
    Copy-Item -LiteralPath $AgyConfigPath -Destination $backup
    Write-Host "  Backed up Antigravity config to $backup"
    $cfg = Get-Content -LiteralPath $AgyConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } else {
    $cfg = [pscustomobject]@{}
  }

  if (-not $cfg.plugins) { $cfg | Add-Member -NotePropertyName plugins -NotePropertyValue ([pscustomobject]@{}) }
  if (-not $cfg.sidecars) { $cfg | Add-Member -NotePropertyName sidecars -NotePropertyValue ([pscustomobject]@{}) }

  $cfg.plugins | Add-Member -NotePropertyName "agent-baton" -NotePropertyValue ([pscustomobject]@{ enabled = $true }) -Force

  $existingSidecar = $cfg.sidecars."agent-baton/bridge"
  if ($existingSidecar) {
    $existingSidecar | Add-Member -NotePropertyName enabled -NotePropertyValue $true -Force
  } else {
    $cfg.sidecars | Add-Member -NotePropertyName "agent-baton/bridge" -NotePropertyValue ([pscustomobject]@{ enabled = $true }) -Force
  }

  $jsonText = $cfg | ConvertTo-Json -Depth 20
  [System.IO.File]::WriteAllText($AgyConfigPath, $jsonText + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "  Antigravity adapter plugin installed at $AgyPluginRoot"
}

Write-Host "[3/5] Starting the standalone Agent Baton Broker..."
$AgyInstalledSidecar = Join-Path $env:USERPROFILE ".gemini\config\plugins\agent-baton\sidecars\bridge\sidecar.mjs"
$AgyRepoSidecar = Join-Path $AgySrc "sidecars\bridge\sidecar.mjs"
$AgySidecarLoaderMarker = "sidecar_sdk/register_loader.js sidecar.mjs"
if ($prevBrokerPid) {
  $onlyIdleFlag = if ($ForceRestart) { "false" } else { "true" }
  $shutScript = @"
import('$protoUrl').then(async (m) => {
  try {
    await m.callBridge('shutdown', { controlSecret: m.readOrCreateControlSecret(), onlyIfIdle: $onlyIdleFlag }, { timeoutMs: 1500, autoStartBroker: false });
  } catch (err) {
    if (err?.code === 'BROKER_BUSY') { console.error(err.message); process.exit(42); }
  }
});
"@
  $shutErr = Invoke-NativeCapture $NodeExe @("--input-type=module", "-") -InputText $shutScript
  if ($LASTEXITCODE -eq 42) {
    throw "Atomic idle check refused shutdown: $($shutErr -join ' '). Re-run with -ForceRestart to override."
  }
  Start-Sleep -Milliseconds 350
  if (Get-Process -Id $prevBrokerPid -ErrorAction SilentlyContinue) {
    if (Stop-VerifiedNodeProcess -ProcessId $prevBrokerPid -ExpectedScriptSubstrings @($BrokerScript, $AgyInstalledSidecar, $AgyRepoSidecar, $AgySidecarLoaderMarker)) {
      Start-Sleep -Milliseconds 350
    }
  }
  Write-Host "  Stopped previous broker/sidecar PID $prevBrokerPid"
}
if ($prevAdapterPid -and ($prevAdapterPid -ne $prevBrokerPid)) {
  if (Stop-VerifiedNodeProcess -ProcessId $prevAdapterPid -ExpectedScriptSubstrings @($AgyInstalledSidecar, $AgyRepoSidecar, $AgySidecarLoaderMarker)) {
    Write-Host "  Stopped previous Antigravity adapter PID $prevAdapterPid for hot reload"
  }
}

$bootScript = @"
import('$protoUrl').then(async (m) => {
  const ok = await m.ensureBrokerRunning({ waitMs: 4500 });
  if (!ok) { console.error('Broker failed to start'); process.exit(1); }
  const info = await m.callBridge('ping', {}, { timeoutMs: 3000, autoStartBroker: false });
  if (info?.version !== m.BRIDGE_VERSION) {
    console.error('Expected Broker ' + m.BRIDGE_VERSION + ' but got ' + info?.version);
    process.exit(2);
  }
  console.log(JSON.stringify({ version: info.version, pid: info.pid, antigravityOnline: info.antigravityOnline }));
});
"@
$bootOut = $bootScript | & $NodeExe --input-type=module -
if ($LASTEXITCODE -ne 0) { throw "Failed to start standalone Agent Baton Broker." }
Write-Host "  Standalone Broker online: $bootOut"

if (-not $SkipClaude) {
  Write-Host "[4/5] Installing Claude Code plugin via official CLI..."
  $claudeExe = $null
  $local3p = Join-Path $env:LOCALAPPDATA "Claude-3p\claude-code"
  if (Test-Path -LiteralPath $local3p) {
    $cand = Get-ChildItem -Path $local3p -Filter "claude.exe" -Recurse -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($cand) { $claudeExe = $cand.FullName }
  }
  if (-not $claudeExe) {
    $cmd = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { $claudeExe = $cmd.Source }
  }
  if (-not $claudeExe) {
    throw "Could not find claude.exe to install the Claude Code plugin."
  }
  Write-Host "  Using Claude CLI: $claudeExe"

  & $claudeExe plugin marketplace add $RepoRoot
  if ($LASTEXITCODE -ne 0) {
    Write-Host "  Marketplace add returned $LASTEXITCODE; attempting marketplace update..."
    & $claudeExe plugin marketplace update agent-baton
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to add or update Claude plugin marketplace 'agent-baton' (exit $LASTEXITCODE)."
    }
  }

  $uninstallOut = Invoke-NativeCapture $claudeExe @("plugin", "uninstall", "agent-baton@agent-baton", "--scope", "user")
  if ($LASTEXITCODE -ne 0 -and ($uninstallOut -join "`n") -notmatch 'not installed|not found|does not exist') {
    Write-Warning "Pre-install uninstall exited $LASTEXITCODE`: $($uninstallOut -join ' ')"
  }
  & $claudeExe plugin install agent-baton@agent-baton --scope user
  if ($LASTEXITCODE -ne 0) {
    throw "claude plugin install failed with exit code $LASTEXITCODE"
  }
  Write-Host "  Claude Code plugin installed (agent-baton@agent-baton)"
}

if (-not $SkipCodex) {
  Write-Host "[5/5] Installing official Codex Agent Baton plugin and independent Stop hook (CODEX_HOME=$CodexHome)..."
  $codexExe = Find-CodexExe
  if (-not $codexExe) {
    Write-Warning "codex.exe not found; skipping Codex plugin installation."
  } else {
    Write-Host "  Using Codex CLI: $codexExe"
    $mpOut = Invoke-NativeCapture $codexExe @("plugin", "marketplace", "add", $RepoRoot)
    if ($LASTEXITCODE -ne 0 -and ($mpOut -join "`n") -notmatch 'already') {
      throw "codex plugin marketplace add failed (exit $LASTEXITCODE): $($mpOut -join ' ')"
    }
    $rmPluginOut = Invoke-NativeCapture $codexExe @("plugin", "remove", "agent-baton@agent-baton")
    $rmExit = $LASTEXITCODE
    if ($rmExit -ne 0 -and ($rmOutText = ($rmPluginOut -join "`n")) -notmatch 'not installed|not found|does not exist') {
      Write-Warning "Pre-install codex plugin remove exited $rmExit`: $($rmPluginOut -join ' ')"
    }
    $addPluginOut = Invoke-NativeCapture $codexExe @("plugin", "add", "agent-baton@agent-baton")
    $addExit = $LASTEXITCODE
    # Codex keeps one cache folder per installed version; while Codex Desktop is open it holds the loaded one.
    $codexCacheRoot = Join-Path $CodexHome "plugins\cache\agent-baton\agent-baton"
    $loadedCacheDirs = @(Get-ChildItem -LiteralPath $codexCacheRoot -Directory -ErrorAction SilentlyContinue)
    if ($addExit -ne 0) {
      # In use: either the cache folder is locked, or Codex refuses to activate a new version while an old one is active.
      if ((($addPluginOut -join "`n") -match 'os error (32|5)|being used by another process|拒绝访问|正在使用|remains active') -and $loadedCacheDirs.Count -gt 0) {
        Write-Host "  Codex Desktop currently has agent-baton loaded (cache dir in use); syncing updated files in place..."
        $srcSkills = @(Get-ChildItem -LiteralPath (Join-Path $CodexSrc "skills") -Directory | ForEach-Object { $_.Name })
        foreach ($dir in $loadedCacheDirs) {
          Copy-Item -Path (Join-Path $CodexSrc "*") -Destination $dir.FullName -Recurse -Force
          # Skills renamed or removed in the source would otherwise linger in the loaded copy.
          $cacheSkills = Join-Path $dir.FullName "skills"
          foreach ($stale in @(Get-ChildItem -LiteralPath $cacheSkills -Directory -ErrorAction SilentlyContinue | Where-Object { $srcSkills -notcontains $_.Name -and -not $_.LinkType })) {
            Remove-Item -LiteralPath $stale.FullName -Recurse
            Write-Host "  Removed stale skill '$($stale.Name)' from the loaded copy"
          }
          Write-Host "  Updated loaded Codex plugin in place at $($dir.FullName)"
        }
      } else {
        throw "codex plugin add agent-baton@agent-baton failed (exit $addExit): $($addPluginOut -join ' ')"
      }
    } else {
      Write-Host "  Installed official Codex plugin 'agent-baton@agent-baton' (bundles MCP + skills)"
    }
  }

  # Idempotently append independent Stop hook into <CODEX_HOME>/hooks.json
  # - NEVER touches config.toml notify chain
  # - Matches ownership strictly by --agent-baton-hook or exact normalized stopScript path
  # - Shell-agnostic command works under BOTH cmd.exe /C (COMSPEC) and PowerShell with stdin forwarding
  $hooksPath = Join-Path $CodexHome "hooks.json"
  $codexStopScript = Join-Path $CodexSrc "hooks\codex-stop.mjs"
  New-Item -ItemType Directory -Path $CodexHome -Force | Out-Null
  if (Test-Path -LiteralPath $hooksPath) {
    $hooksBackup = "$hooksPath.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
    Copy-Item -LiteralPath $hooksPath -Destination $hooksBackup
    Write-Host "  Backed up Codex hooks.json to $hooksBackup"
  }
  $env:AGENT_BATON_INSTALL_HOOKS_PATH = $hooksPath
  $env:AGENT_BATON_INSTALL_NODE_EXE = $NodeExe
  $env:AGENT_BATON_INSTALL_STOP_SCRIPT = $codexStopScript
  $patchHooksJs = @'
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const hooksPath = process.env.AGENT_BATON_INSTALL_HOOKS_PATH;
const nodeExe = process.env.AGENT_BATON_INSTALL_NODE_EXE;
const stopScript = path.resolve(process.env.AGENT_BATON_INSTALL_STOP_SCRIPT);
const stopScriptLower = stopScript.toLowerCase();
const stopScriptSlashLower = stopScript.replace(/\\/g, "/").toLowerCase();
const nodeToken = /\s/.test(nodeExe) ? "node" : nodeExe;
const cmdStr = `${nodeToken} "${stopScript}" --agent-baton-hook`;

let origRaw = null;
let origHash = null;
let data = { hooks: {} };
if (fs.existsSync(hooksPath)) {
  origRaw = fs.readFileSync(hooksPath, "utf8");
  origHash = crypto.createHash("sha256").update(origRaw).digest("hex");
  data = JSON.parse(origRaw);
}
if (!data || typeof data !== "object") data = { hooks: {} };
if (!data.hooks || typeof data.hooks !== "object") data.hooks = {};
if (!Array.isArray(data.hooks.Stop)) data.hooks.Stop = [];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pathBoundaryRe = new RegExp(`(?:^|[\\s"'=])(?:${escapeRe(stopScriptLower)}|${escapeRe(stopScriptSlashLower)})(?:$|[\\s"'])`, "i");
const isOwned = (cmd) => {
  const s = String(cmd || "");
  return /(?:^|\s)--agent-baton-hook(?:\s|$)/i.test(s) || pathBoundaryRe.test(s);
};

let updated = false;
for (const group of data.hooks.Stop) {
  if (!Array.isArray(group?.hooks)) continue;
  for (const h of group.hooks) {
    if (isOwned(h?.commandWindows) || isOwned(h?.command)) {
      h.type = "command";
      h.command = cmdStr;
      h.commandWindows = cmdStr;
      h.timeout = 15;
      updated = true;
    }
  }
}
if (!updated) {
  data.hooks.Stop.push({
    hooks: [
      {
        type: "command",
        command: cmdStr,
        commandWindows: cmdStr,
        timeout: 15,
      },
    ],
  });
}

// Verify file wasn't modified concurrently before atomic replace.
if (origHash !== null && fs.existsSync(hooksPath)) {
  const curHash = crypto.createHash("sha256").update(fs.readFileSync(hooksPath, "utf8")).digest("hex");
  if (curHash !== origHash) {
    throw new Error("hooks.json changed concurrently during install; aborting to avoid clobbering.");
  }
}
const tmpPath = `${hooksPath}.${process.pid}.${Date.now()}.tmp`;
fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
fs.renameSync(tmpPath, hooksPath);
console.log(updated ? "updated_existing" : "appended_new");
'@
  $hookRes = $patchHooksJs | & $NodeExe --input-type=module -
  Remove-Item Env:AGENT_BATON_INSTALL_HOOKS_PATH, Env:AGENT_BATON_INSTALL_NODE_EXE, Env:AGENT_BATON_INSTALL_STOP_SCRIPT -ErrorAction SilentlyContinue
  if ($LASTEXITCODE -ne 0) { throw "Failed to patch $hooksPath" }
  Write-Host "  Updated $hooksPath ($hookRes; other hooks and config.toml untouched)"

  # Query only. Codex must record the user's own approval; never set hook trust here.
  try {
    $trust = & $NodeExe (Join-Path $RepoRoot "scripts\check-codex-hook.mjs") --json $RepoRoot $CodexHome | ConvertFrom-Json
  } catch {
    $trust = $null
  }
  if ($trust.trustStatus -eq "trusted") {
    Write-Host "  Agent Baton Codex Stop hook is trusted."
  } else {
    $trustStatus = if ($trust.trustStatus) { $trust.trustStatus } else { "unknown" }
    Write-Warning "Agent Baton Codex Stop hook trust: $trustStatus. Open Codex Desktop and trust the Agent Baton Stop hook in the hook review prompt (or in Settings > Hooks). Then rerun: node scripts/check-codex-hook.mjs"
  }
}

Write-Host "`nAgent Baton installation complete! Next steps:"
Write-Host "  1. Antigravity Desktop: hot-loads the lightweight adapter within a few seconds."
Write-Host "  2. Claude Desktop: run /reload-plugins (or open a new tab) to load the updated Agent Baton tools."
Write-Host "  3. Codex Desktop: plugin 'agent-baton@agent-baton' is installed; approve the one-time Codex hook trust prompt for codex-stop.mjs when prompted."
Write-Host "  4. For IAB/Chrome/Computer Use dispatch to Codex: open one Codex Desktop chat tab and type `$baton-relay in the bottom chat box."
