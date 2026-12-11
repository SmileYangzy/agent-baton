[CmdletBinding()]
param(
  [switch]$SkipAntigravity,
  [switch]$SkipClaude,
  [switch]$SkipCodex
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$SharedSrc = Join-Path $RepoRoot "shared"
$CodexStopScript = Join-Path $RepoRoot "codex-plugin\hooks\codex-stop.mjs"
$StateDir = if ($env:AGENT_BATON_STATE_DIR) { $env:AGENT_BATON_STATE_DIR } else { Join-Path $env:USERPROFILE ".agent-baton" }
$CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$NodeExe = (Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source

function Invoke-NativeCapture([string]$Executable, [string[]]$Arguments) {
  # Keep redirected stderr available to the caller's exit-code and message checks.
  if ($PSVersionTable.PSVersion.Major -lt 7) { $ErrorActionPreference = "Continue" }
  & $Executable @Arguments 2>&1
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
  $cmd = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  return $null
}

Write-Host "[1/4] Stopping standalone Agent Baton Broker..."
if ($NodeExe -and (Test-Path -LiteralPath (Join-Path $SharedSrc "protocol.mjs"))) {
  $protoUrl = ([System.Uri](Join-Path $SharedSrc "protocol.mjs")).AbsoluteUri
  $shutJs = "import('$protoUrl').then(async (m) => { try { await m.callBridge('shutdown', { controlSecret: m.readOrCreateControlSecret() }, { timeoutMs: 1500, autoStartBroker: false }); } catch {} });"
  try { $shutJs | & $NodeExe --input-type=module - 2>$null | Out-Null } catch {}
}
$brokerPointer = Join-Path $StateDir "broker-path.txt"
if (Test-Path -LiteralPath $brokerPointer) {
  Remove-Item -LiteralPath $brokerPointer -ErrorAction SilentlyContinue
}

if (-not $SkipAntigravity) {
  Write-Host "[2/4] Removing Antigravity plugin..."
  $AgyPluginRoot = Join-Path $env:USERPROFILE ".gemini\config\plugins\agent-baton"
  $AgyConfigPath = Join-Path $env:USERPROFILE ".gemini\config\config.json"

  if (Test-Path -LiteralPath $AgyConfigPath) {
    $backup = "$AgyConfigPath.bak-uninstall-$(Get-Date -Format 'yyyyMMddHHmmss')"
    Copy-Item -LiteralPath $AgyConfigPath -Destination $backup
    $cfg = Get-Content -LiteralPath $AgyConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.plugins -and ($cfg.plugins.PSObject.Properties.Name -contains "agent-baton")) {
      $cfg.plugins.PSObject.Properties.Remove("agent-baton")
    }
    if ($cfg.sidecars -and ($cfg.sidecars.PSObject.Properties.Name -contains "agent-baton/bridge")) {
      $cfg.sidecars.PSObject.Properties.Remove("agent-baton/bridge")
    }
    $jsonText = $cfg | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($AgyConfigPath, $jsonText + "`n", (New-Object System.Text.UTF8Encoding($false)))
  }

  if (Test-Path -LiteralPath $AgyPluginRoot) {
    $item = Get-Item -LiteralPath $AgyPluginRoot
    if ($item.LinkType) { throw "Refusing to remove symlink at $AgyPluginRoot" }
    Remove-Item -LiteralPath $AgyPluginRoot -Recurse
    Write-Host "  Removed $AgyPluginRoot"
  }
}

if (-not $SkipClaude) {
  Write-Host "[3/4] Uninstalling Claude Code plugin..."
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
  if ($claudeExe) {
    $uOut = Invoke-NativeCapture $claudeExe @("plugin", "uninstall", "agent-baton@agent-baton", "--scope", "user")
    if ($LASTEXITCODE -ne 0 -and ($uOut -join "`n") -notmatch 'not installed|not found|does not exist') {
      throw "claude plugin uninstall failed (exit $LASTEXITCODE): $($uOut -join ' ')"
    }
    $mOut = Invoke-NativeCapture $claudeExe @("plugin", "marketplace", "remove", "agent-baton")
    if ($LASTEXITCODE -ne 0 -and ($mOut -join "`n") -notmatch 'not found|does not exist|not installed') {
      throw "claude plugin marketplace remove failed (exit $LASTEXITCODE): $($mOut -join ' ')"
    }
  } else {
    Write-Warning "claude.exe not found; skipping Claude plugin uninstall."
  }
}

if (-not $SkipCodex) {
  Write-Host "[4/4] Removing Codex Agent Baton plugin and Stop hook entry (CODEX_HOME=$CodexHome)..."
  $codexExe = Find-CodexExe
  if ($codexExe) {
    $rmOut = Invoke-NativeCapture $codexExe @("plugin", "remove", "agent-baton@agent-baton")
    if ($LASTEXITCODE -ne 0 -and ($rmOut -join "`n") -notmatch 'not installed|not found|does not exist') {
      Write-Warning "codex plugin remove exited $LASTEXITCODE`: $($rmOut -join ' ')"
    }
    $mpRmOut = Invoke-NativeCapture $codexExe @("plugin", "marketplace", "remove", "agent-baton")
    if ($LASTEXITCODE -ne 0 -and ($mpRmOut -join "`n") -notmatch 'not found|does not exist|not installed') {
      Write-Warning "codex plugin marketplace remove exited $LASTEXITCODE`: $($mpRmOut -join ' ')"
    }
    Write-Host "  Removed Codex plugin 'agent-baton@agent-baton'"
  }

  $hooksPath = Join-Path $CodexHome "hooks.json"
  if ($NodeExe -and (Test-Path -LiteralPath $hooksPath)) {
    $hooksBackup = "$hooksPath.bak-uninstall-$(Get-Date -Format 'yyyyMMddHHmmss')"
    Copy-Item -LiteralPath $hooksPath -Destination $hooksBackup
    $env:AGENT_BATON_INSTALL_HOOKS_PATH = $hooksPath
    $env:AGENT_BATON_INSTALL_STOP_SCRIPT = $CodexStopScript
    $removeHookJs = @'
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const hooksPath = process.env.AGENT_BATON_INSTALL_HOOKS_PATH;
const stopScript = path.resolve(process.env.AGENT_BATON_INSTALL_STOP_SCRIPT);
const stopScriptLower = stopScript.toLowerCase();
const stopScriptSlashLower = stopScript.replace(/\\/g, "/").toLowerCase();
const origRaw = fs.readFileSync(hooksPath, "utf8");
const origHash = crypto.createHash("sha256").update(origRaw).digest("hex");
const data = JSON.parse(origRaw);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pathBoundaryRe = new RegExp(`(?:^|[\\s"'=])(?:${escapeRe(stopScriptLower)}|${escapeRe(stopScriptSlashLower)})(?:$|[\\s"'])`, "i");
const isOwned = (cmd) => {
  const s = String(cmd || "");
  return /(?:^|\s)--agent-baton-hook(?:\s|$)/i.test(s) || pathBoundaryRe.test(s);
};

if (Array.isArray(data?.hooks?.Stop)) {
  data.hooks.Stop = data.hooks.Stop
    .map((group) => {
      if (!Array.isArray(group?.hooks)) return group;
      return {
        ...group,
        hooks: group.hooks.filter((h) => !(isOwned(h?.commandWindows) || isOwned(h?.command))),
      };
    })
    .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
}

const curHash = crypto.createHash("sha256").update(fs.readFileSync(hooksPath, "utf8")).digest("hex");
if (curHash !== origHash) {
  throw new Error("hooks.json changed concurrently during uninstall; aborting.");
}
const tmpPath = `${hooksPath}.${process.pid}.${Date.now()}.tmp`;
fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
fs.renameSync(tmpPath, hooksPath);
'@
    $removeHookJs | & $NodeExe --input-type=module -
    Remove-Item Env:AGENT_BATON_INSTALL_HOOKS_PATH, Env:AGENT_BATON_INSTALL_STOP_SCRIPT -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw "Failed to update $hooksPath during uninstall." }
    Write-Host "  Removed Agent Baton Stop hook from $hooksPath (other hooks preserved)"
  }
}

Write-Host "Uninstall complete. Task history in $StateDir was preserved."
