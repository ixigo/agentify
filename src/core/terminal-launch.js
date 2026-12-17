import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Single-quote escaping for a POSIX shell: wrap in quotes and replace each inner
// quote with the '\'' dance. Used only for the macOS .command script body.
const shQuote = (token) => `'${String(token).replaceAll("'", "'\\''")}'`;

// shortcut: the per-OS terminal invocations below are untested on real Windows,
// Linux and tmux hosts (CI runs on one platform). Verify each branch on its own
// platform before relying on it; upgrade when a user reports a launcher that
// does not open a window.
export function terminalLaunchInvocation({ command, args = [], cwd }, { platform = process.platform, env = process.env } = {}) {
  // tmux wins regardless of platform: open a new window in the running session.
  if (env.TMUX) {
    return { command: "tmux", args: ["new-window", "-c", cwd, command, ...args] };
  }

  if (platform === "darwin") {
    // No osascript string building: write a .command the user's Terminal runs.
    const script = `#!/bin/bash\ncd ${shQuote(cwd)} || exit 1\nexec ${[command, ...args].map(shQuote).join(" ")}\n`;
    const scriptPath = path.join(os.tmpdir(), `agentify-resume-${randomUUID()}.command`);
    return {
      command: "open",
      args: ["-a", "Terminal", scriptPath],
      file: { path: scriptPath, contents: script, mode: 0o700 },
    };
  }

  if (platform === "win32") {
    return { command: "wt.exe", args: ["-d", cwd, command, ...args] };
  }

  // Linux: $TERMINAL (or x-terminal-emulator) -e, running a tiny sh wrapper that
  // cds then execs. command/args are passed as positional argv, never spliced
  // into a shell string, so no escaping is needed.
  const terminal = env.TERMINAL || "x-terminal-emulator";
  return {
    command: terminal,
    args: ["-e", "sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", cwd, command, ...args],
  };
}

export async function launchInTerminal(plan, { spawnImpl = spawn } = {}) {
  if (plan.file) {
    await fs.writeFile(plan.file.path, plan.file.contents, { mode: plan.file.mode });
    await fs.chmod(plan.file.path, plan.file.mode);
  }
  const child = spawnImpl(plan.command, plan.args, { detached: true, stdio: "ignore" });
  child.unref?.();
  return plan;
}
