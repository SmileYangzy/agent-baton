#!/usr/bin/env node
import path from "node:path";
import { CODEX_HOOK_TRUST_HELP, inspectCodexStopHook } from "../shared/codex-hook-trust.mjs";

const args = process.argv.slice(2);
const json = args[0] === "--json";
const [cwd, codexHome] = json ? args.slice(1) : args;
const status = await inspectCodexStopHook({ cwd: cwd ? path.resolve(cwd) : process.cwd(),
  env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env });
if (json) {
  // For the installer: every diagnostic result, including unknown, is a valid JSON response.
  console.log(JSON.stringify(status));
} else {
  console.log(`Agent Baton Codex Stop hook: ${status.trustStatus ?? status.status}${status.reason ? ` (${status.reason})` : ""}`);
  if (status.trustStatus !== "trusted") {
    console.warn(CODEX_HOOK_TRUST_HELP);
    process.exitCode = 1;
  }
}
