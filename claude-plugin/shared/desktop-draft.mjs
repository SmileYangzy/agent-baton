import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

export const VISIBILITY_PARAM = {
  type: "string", enum: ["required", "preferred", "background"],
  description: "Choose per new task, with mode omitted or auto. required: visible, no CLI fallback (important work or human takeover). preferred: try desktop and report fallback. background: routine work without a sidebar tab. For follow-ups use the existing ID and send_message instead.",
};

export const desktopDraftTool = {
  name: "bridge_desktop_draft",
  description: "Manual alternative only, not a dispatch. Prepare a Claude Code or Codex Desktop draft. Never use for already queued or sent work. Do not include secrets in a URL. The user checks the folder and sends. No automatic binding, delivery or reply.",
  inputSchema: {
    type: "object", required: ["target", "prompt"], additionalProperties: false,
    properties: {
      target: { type: "string", enum: ["claude", "codex"] },
      prompt: { type: "string", description: "Short, non-sensitive text for the composer." },
      cwd: { type: "string", description: "Existing absolute local folder. Omit to let the user choose in the app." },
      open: { type: "boolean", description: "Default false returns a link. Set true only when asked to open a window on this machine." },
    },
  },
};

async function openDesktop(url) {
  if (process.platform !== "win32") throw new Error("Automatic opening requires Windows. Set open=false for a link.");
  // The command is constant. Never interpolate a path or a prompt into executable PowerShell.
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await promisify(execFile)(exe, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:BATON_DRAFT_URI"], {
    env: { ...process.env, BATON_DRAFT_URI: url }, windowsHide: true, timeout: 10000,
  }).catch(() => { throw new Error("Could not confirm the Windows open request. Check the app before trying again."); });
}

export async function desktopDraft({ target, prompt, cwd, open = false }, launch = openDesktop) {
  if (target !== "claude" && target !== "codex") throw new Error("Expected target claude or codex.");
  if (typeof open !== "boolean") throw new Error("open must be a boolean.");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0")) throw new Error("A non-empty prompt without NUL is required.");
  let url = (target === "claude" ? "claude://code/new?q=" : "codex://threads/new?prompt=") + encodeURIComponent(prompt);
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || /^[\\/]{2}/.test(cwd) ||
        (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(cwd)) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("cwd must be an existing absolute local directory.");
    }
    url += (target === "claude" ? "&folder=" : "&path=") + encodeURIComponent(cwd);
  }
  if (url.length > 2048) throw new Error("Draft URL exceeds 2048 characters. Shorten it; no text was sent.");
  if (open) await launch(url);
  return {
    target, phase: "draft", submitted: false, openRequested: open, ...(open ? {} : { url }),
    hint: "Check the target app, folder and text before sending. This draft has no automatic reply binding.",
  };
}
