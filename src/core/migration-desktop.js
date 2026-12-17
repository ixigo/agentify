import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { migrationHomes } from "./migrate.js";

const execFileAsync = promisify(execFile);

// Second arg kept for call compatibility; --open is no longer platform-gated.
export function validateDesktopOpen(options, _platform = process.platform) {
  if (options.targetSurface !== "desktop") throw new Error("--open requires --to claude-desktop (the default)");
  if (options.dryRun) return;
  // The documented `claude --desktop --resume` path is cross-platform, so --open
  // no longer requires macOS; only the deep-link fallback below is macOS-only.
  if (migrationHomes(options).claude !== path.join(os.homedir(), ".claude")) {
    throw new Error("--open requires the default ~/.claude directory used by Claude Desktop");
  }
}

// Hand a transcript to Claude Desktop. Prefer the documented CLI
// (`claude --desktop --resume <id>`, Claude Code >= 2.1.285, cross-platform).
// Fall back to the private claude://resume deep link only on macOS for older
// Claude Code (< 2.1.285) or when `claude` is not on PATH. Returns the method used.
export async function openInClaudeDesktop(sessionId, { exec = execFileAsync, platform = process.platform } = {}) {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  try {
    await exec("claude", ["--desktop", "--resume", sessionId], { timeout: 15_000 });
    return "cli";
  } catch (error) {
    if (platform !== "darwin") throw error;
    const url = `claude://resume?session=${encodeURIComponent(sessionId)}`;
    await exec("/usr/bin/open", ["-a", "/Applications/Claude.app", url], { timeout: 15_000 });
    return "deeplink";
  }
}

// Let the app adopt each transcript itself; never edit its private session registry.
export async function openMigratedSessions(result, open = execFileAsync) {
  for (const project of result.projects || [result]) {
    if (project.dry_run) continue;
    project.desktop_open = { requested: 0, failed: 0 };
    for (const session of project.sessions) {
      try {
        await openInClaudeDesktop(session.native.id, { exec: open });
        session.native.desktop.status = "desktop-open-requested";
        project.desktop_open.requested++;
      } catch (error) {
        project.desktop_open.failed++;
        project.warnings.push(`Could not open ${session.native.id} in Claude Desktop: ${error.message}. The imported thread is saved; use /resume.`);
      }
    }
  }
}
