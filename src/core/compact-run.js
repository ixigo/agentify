import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";

import { resolveLocalAgentifyPaths } from "./project-store.js";
import { ensurePrivateDir, writePrivateText } from "./fs.js";
import { compactOutput, detectCommandFamily, estimateTokens } from "./compact-output.js";
import { isTokenSavingEnabled, recordTokenSavings } from "./token-savings.js";

const MAX_SAVED_LOGS = 50;

// Everything after `--` on an `agentify run` command line, as a raw argv array.
// parseArgs() mangles `--`, so the run command splits the untouched process argv
// itself. The tokens before `--` (after the `run` token) are the run flags.
export function splitRunArgv(argv) {
  const dashIndex = argv.indexOf("--");
  if (dashIndex === -1) {
    return { flags: [], command: [], hasSeparator: false };
  }
  // Find the `run` token so flags are scoped to this command, not global ones.
  const runIndex = argv.indexOf("run");
  const flagsStart = runIndex === -1 ? 0 : runIndex + 1;
  return {
    flags: argv.slice(flagsStart, dashIndex),
    command: argv.slice(dashIndex + 1),
    hasSeparator: true,
  };
}

// A human-readable one-line form of the command parts for the family hint and
// the saved-log header; `sh -c <inner>` collapses to its inner command.
function logicalCommand(parts) {
  if (parts.length >= 3 && /^(?:\/bin\/)?(?:sh|bash|zsh)$/.test(parts[0]) && /^-[a-z]*c$/.test(parts[1])) {
    return parts[2];
  }
  return parts.join(" ");
}

function signalExitCode(signal) {
  const number = os.constants.signals[signal];
  return Number.isFinite(number) ? 128 + number : 1;
}

async function pruneSavedLogs(outputDir) {
  try {
    const entries = await fs.readdir(outputDir);
    const logs = entries.filter((name) => name.endsWith(".log")).sort();
    if (logs.length <= MAX_SAVED_LOGS) return;
    const excess = logs.slice(0, logs.length - MAX_SAVED_LOGS);
    await Promise.all(excess.map((name) => fs.unlink(path.join(outputDir, name)).catch(() => {})));
  } catch {
    // Pruning is best-effort; a full output dir never fails a run.
  }
}

// Run a captured command, print compacted (or raw) output, and propagate the
// child's exit status. `exec` is an injection seam for tests (defaults to a real
// spawn capturing combined stdout+stderr in arrival order). Returns a summary;
// the CLI sets process.exitCode from `exitCode`.
export async function runCompactCommand(root, config, commandParts, options = {}) {
  const env = options.env || process.env;
  const rawRequested = options.raw === true;
  // The run command is explicit user intent, but still honor the global kill
  // switch and the per-process override so eval ablations can force raw.
  const compactAllowed = isTokenSavingEnabled(config, "compactOutput", env);
  const compact = !rawRequested && options.compact !== false && compactAllowed;

  if (commandParts.length === 0) {
    throw new Error("agentify run requires a command after `--`: agentify run --compact -- <cmd...>");
  }

  const logical = logicalCommand(commandParts);
  const family = detectCommandFamily(logical);

  const exec = options.exec || defaultExec;
  // Run where the caller is (Claude Code's Bash keeps the agent's cd), not at the
  // store root: `root` only locates the private log dir and telemetry store.
  const cwd = options.cwd || process.cwd();
  const { combined, code, signal } = await exec(commandParts, { cwd, env });

  const exitCode = signal ? signalExitCode(signal) : (code ?? 0);

  let printed = combined;
  let compaction = null;
  let savedPath = null;
  if (compact) {
    compaction = compactOutput(combined, { family });
    printed = compaction.text;
    if (compaction.elided) {
      try {
        const paths = resolveLocalAgentifyPaths(root);
        const outputDir = path.join(paths.runtimeRoot, "output");
        await ensurePrivateDir(outputDir);
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const hash = crypto.createHash("sha256").update(logical).digest("hex").slice(0, 8);
        savedPath = path.join(outputDir, `${ts}-${hash}.log`);
        const header = `# agentify run --compact\n# command: ${logical}\n# exit: ${exitCode}\n# ${new Date().toISOString()}\n\n`;
        await writePrivateText(savedPath, header + combined);
        await pruneSavedLogs(outputDir);
      } catch {
        // If we cannot save the full log, still print the compacted output; just
        // omit the pointer line below.
        savedPath = null;
      }
    }
  }

  if (!options.silent) {
    if (printed.length > 0) {
      process.stdout.write(printed.endsWith("\n") ? printed : `${printed}\n`);
    }
    if (compaction?.elided && savedPath) {
      process.stdout.write(
        `[agentify: full output (${compaction.rawLineCount} lines) saved to ${savedPath}]\n`,
      );
    }
  }

  if (compaction?.elided) {
    await recordTokenSavings(root, {
      feature: "compactOutput",
      sid: options.sid ?? null,
      before: combined,
      after: printed,
      detail: { family, exit: exitCode },
    });
  }

  return {
    command: "run",
    family,
    exitCode,
    signal: signal || null,
    compacted: Boolean(compaction?.elided),
    saved_output_path: savedPath,
    raw_chars: combined.length,
    compacted_chars: printed.length,
    raw_tokens: estimateTokens(combined),
    compacted_tokens: estimateTokens(printed),
    output: printed,
  };
}

// Default executor: spawn the program directly (no implicit extra shell). The
// precheck rewrite wraps shell semantics in `sh -c`, so pipes/&&/env prefixes
// are preserved by the wrapper, not by re-shelling here. stdout and stderr are
// captured into one buffer in arrival order.
function defaultExec(commandParts, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(commandParts[0], commandParts.slice(1), {
      cwd,
      env,
      stdio: ["inherit", "pipe", "pipe"],
    });
    const chunks = [];
    const onData = (chunk) => chunks.push(chunk);
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      chunks.push(Buffer.from(`\nagentify run: failed to launch command: ${error.message}\n`));
      resolve({ combined: Buffer.concat(chunks).toString("utf8"), code: 127, signal: null });
    });
    child.on("close", (code, signal) => {
      resolve({ combined: Buffer.concat(chunks).toString("utf8"), code, signal });
    });
  });
}
