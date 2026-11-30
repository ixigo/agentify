import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { splitRunArgv, runCompactCommand } from "../src/core/compact-run.js";
import { capDelegateText, saveDelegateOutput } from "../src/core/delegate-cap.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

// Run `agentify ctx precheck --hook` as the real hook would: payload on stdin,
// structured JSON on stdout. Returns the parsed hookSpecificOutput (or null).
function runPrecheckHook(root, payload) {
  return new Promise((resolve, reject) => {
    // Pin HOME to the temp root so the permission loader reads only settings this
    // test wrote (user settings resolve to <root>/.claude), never the real ones.
    const env = { ...process.env, HOME: root };
    const child = execFile(process.execPath, [CLI, "ctx", "precheck", "--hook", "--root", root], { env }, (error, stdout) => {
      if (error) return reject(error);
      const text = String(stdout).trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text).hookSpecificOutput ?? null);
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

const BASE_CONFIG = { tokenSavings: { compactOutput: true, delegateResultMaxChars: 4000 } };

async function tempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentify-run-test-"));
}

// --- argv splitting --------------------------------------------------------

test("splitRunArgv separates run flags from the command after --", () => {
  const { flags, command, hasSeparator } = splitRunArgv(["run", "--compact", "--", "sh", "-c", "npm test"]);
  assert.equal(hasSeparator, true);
  assert.deepEqual(flags, ["--compact"]);
  assert.deepEqual(command, ["sh", "-c", "npm test"]);
});

test("splitRunArgv reports no separator when -- is absent", () => {
  const { hasSeparator, command } = splitRunArgv(["run", "--compact", "npm", "test"]);
  assert.equal(hasSeparator, false);
  assert.deepEqual(command, []);
});

test("splitRunArgv handles leading global flags before run", () => {
  const { flags, command } = splitRunArgv(["--root", "/x", "run", "--raw", "--", "echo", "hi"]);
  assert.deepEqual(flags, ["--raw"]);
  assert.deepEqual(command, ["echo", "hi"]);
});

// --- exit code propagation + compaction wiring -----------------------------

test("runCompactCommand propagates the child exit code", async () => {
  const root = await tempRoot();
  const exec = async () => ({ combined: "boom\n", code: 7, signal: null });
  const summary = await runCompactCommand(root, BASE_CONFIG, ["sh", "-c", "exit 7"], { exec, silent: true });
  assert.equal(summary.exitCode, 7);
  await fs.rm(root, { recursive: true, force: true });
});

test("runCompactCommand maps a terminating signal to 128+signal", async () => {
  const root = await tempRoot();
  const exec = async () => ({ combined: "killed\n", code: null, signal: "SIGKILL" });
  const summary = await runCompactCommand(root, BASE_CONFIG, ["sh", "-c", "sleep 1"], { exec, silent: true });
  assert.equal(summary.exitCode, 128 + os.constants.signals.SIGKILL);
  await fs.rm(root, { recursive: true, force: true });
});

test("runCompactCommand compacts long output and saves the full log", async () => {
  const root = await tempRoot();
  const lines = [];
  for (let i = 0; i < 400; i += 1) lines.push(`Progress: resolved ${i}, reused ${i}`);
  lines.push("Error: something failed at the end");
  lines.push("Done in 4.0s");
  const combined = `${lines.join("\n")}\n`;
  const exec = async () => ({ combined, code: 1, signal: null });
  const summary = await runCompactCommand(root, BASE_CONFIG, ["pnpm", "install"], { exec, silent: true });
  assert.equal(summary.compacted, true);
  assert.ok(summary.compacted_chars < summary.raw_chars);
  assert.ok(summary.saved_output_path, "full log path returned");
  // The failure must survive compaction.
  assert.ok(summary.output.includes("something failed"));
  // The saved file holds the complete raw stream.
  const saved = await fs.readFile(summary.saved_output_path, "utf8");
  assert.ok(saved.includes("Progress: resolved 0,"));
  assert.ok(saved.includes("Progress: resolved 399,"));
  await fs.rm(root, { recursive: true, force: true });
});

test("runCompactCommand with --raw does not compact", async () => {
  const root = await tempRoot();
  const combined = `${Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")}\n`;
  const exec = async () => ({ combined, code: 0, signal: null });
  const summary = await runCompactCommand(root, BASE_CONFIG, ["echo"], { exec, raw: true, silent: true });
  assert.equal(summary.compacted, false);
  assert.equal(summary.output, combined);
  await fs.rm(root, { recursive: true, force: true });
});

test("runCompactCommand honors the compactOutput kill switch", async () => {
  const root = await tempRoot();
  const combined = `${Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")}\n`;
  const exec = async () => ({ combined, code: 0, signal: null });
  const config = { tokenSavings: { compactOutput: false } };
  const summary = await runCompactCommand(root, config, ["echo"], { exec, silent: true });
  assert.equal(summary.compacted, false);
  await fs.rm(root, { recursive: true, force: true });
});

// --- delegate result cap ---------------------------------------------------

test("capDelegateText passes short output through untouched", () => {
  const result = capDelegateText("short answer", 4000);
  assert.equal(result.truncated, false);
  assert.equal(result.text, "short answer");
});

test("capDelegateText keeps head and tail within budget when truncating", () => {
  const output = "HEAD_MARKER " + "x".repeat(10000) + " TAIL_MARKER";
  const result = capDelegateText(output, 4000);
  assert.equal(result.truncated, true);
  assert.ok(result.cappedChars <= 4000 + 64, "capped near the budget");
  assert.ok(result.cappedChars < result.originalChars);
  assert.ok(result.text.startsWith("HEAD_MARKER"));
  assert.ok(result.text.endsWith("TAIL_MARKER"));
  assert.ok(result.text.includes("middle elided"));
});

test("capDelegateText with a zero/invalid budget never truncates", () => {
  assert.equal(capDelegateText("x".repeat(100), 0).truncated, false);
  assert.equal(capDelegateText("x".repeat(100), NaN).truncated, false);
});

// --- precheck hook integration --------------------------------------------

test("the precheck hook rewrites in auto mode with no permissionDecision", async () => {
  const root = await tempRoot();
  const output = await runPrecheckHook(root, {
    hook_event_name: "PreToolUse",
    permission_mode: "auto",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command: "npm test" },
  });
  assert.ok(output, "hook produced output");
  assert.equal(output.hookEventName, "PreToolUse");
  assert.ok(output.updatedInput, "updatedInput present");
  assert.ok(output.updatedInput.command.startsWith("agentify run --compact -- sh -c "));
  // auto mode: the classifier judges the rewritten command; no decision is set.
  assert.equal(output.permissionDecision, undefined);
  await fs.rm(root, { recursive: true, force: true });
});

test("the precheck hook in default mode rewrites only an allowed command, with permissionDecision allow", async () => {
  const root = await tempRoot();
  await fs.mkdir(path.join(root, ".claude"), { recursive: true });
  await fs.writeFile(
    path.join(root, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }),
    "utf8",
  );
  const allowed = await runPrecheckHook(root, {
    hook_event_name: "PreToolUse",
    permission_mode: "default",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command: "npm test" },
  });
  assert.ok(allowed?.updatedInput, "allowed command rewritten");
  assert.equal(allowed.permissionDecision, "allow");
  assert.ok(typeof allowed.permissionDecisionReason === "string");

  // A different allowlisted-but-not-user-allowed command is left untouched.
  const notAllowed = await runPrecheckHook(root, {
    hook_event_name: "PreToolUse",
    permission_mode: "default",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command: "go test ./..." },
  });
  assert.equal(notAllowed, null, "unallowed command not rewritten");
  await fs.rm(root, { recursive: true, force: true });
});

test("the precheck hook in default mode never auto-approves a compound command", async () => {
  const root = await tempRoot();
  await fs.mkdir(path.join(root, ".claude"), { recursive: true });
  // Even with a broad prefix allow, a compound command must not be rewritten.
  await fs.writeFile(
    path.join(root, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"] } }),
    "utf8",
  );
  const output = await runPrecheckHook(root, {
    hook_event_name: "PreToolUse",
    permission_mode: "default",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command: "npm test && rm -rf build" },
  });
  assert.equal(output, null, "compound command not rewritten or approved");
  await fs.rm(root, { recursive: true, force: true });
});

test("the precheck hook leaves a non-allowlisted command untouched", async () => {
  const root = await tempRoot();
  const output = await runPrecheckHook(root, {
    hook_event_name: "PreToolUse",
    permission_mode: "auto",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command: "ls -la" },
  });
  // No warning and no rewrite => no JSON emitted at all.
  assert.equal(output, null);
  await fs.rm(root, { recursive: true, force: true });
});

test("saveDelegateOutput writes the full text to a private per-run file", async () => {
  const root = await tempRoot();
  const file = await saveDelegateOutput(root, "run-abc-123", "the full delegate result");
  assert.ok(file, "path returned");
  const saved = await fs.readFile(file, "utf8");
  assert.equal(saved, "the full delegate result");
  assert.ok(file.includes(path.join(".agentify", "delegate-output")));
  await fs.rm(root, { recursive: true, force: true });
});

test("agentify run executes in the caller's working directory, not the store root", async () => {
  const repo = await tempRoot();
  await new Promise((resolve, reject) => execFile("git", ["init", "-q"], { cwd: repo }, (error) => (error ? reject(error) : resolve())));
  const sub = path.join(repo, "packages", "web");
  await fs.mkdir(sub, { recursive: true });
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, "run", "--compact", "--", "pwd"], { cwd: sub, env: { ...process.env, HOME: repo } }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  assert.equal(await fs.realpath(stdout.trim()), await fs.realpath(sub));
});
