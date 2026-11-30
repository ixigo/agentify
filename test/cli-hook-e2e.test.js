import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function runCli(args, { stdin, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: cwd || process.cwd(),
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

test("ctx track --hook records a redacted event end-to-end through the real CLI", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-e2e-"));
  try {
    const cacheHome = path.join(root, "global-cache");
    const payload = JSON.stringify({
      session_id: "e2e-session",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: {
        command: "curl -H 'Authorization: Bearer abcdef123456789012' https://api.example.com",
        description: "hit the api",
      },
      tool_response: { exitCode: 0 },
    });

    const result = await runCli(["ctx", "track", "--hook", "--root", root], {
      stdin: payload,
      env: { XDG_CACHE_HOME: cacheHome },
    });
    assert.equal(result.code, 0, `stderr: ${result.stderr}`);
    // Hook mode must stay silent so it never pollutes the transcript.
    assert.equal(result.stdout, "");

    const eventsPath = path.join(root, ".agentify", "context", "events.jsonl");
    const lines = (await fs.readFile(eventsPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    const event = JSON.parse(lines[0]);
    assert.equal(event.type, "cmd");
    assert.ok(event.cmd.includes("[REDACTED]"), `expected redacted cmd, got: ${event.cmd}`);
    assert.ok(!event.cmd.includes("abcdef123456789012"));

    const invocations = JSON.parse(await fs.readFile(path.join(cacheHome, "agentify", "invocations.json"), "utf8"));
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(invocations[today]["ctx.track"].hook, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ctx track --hook exits cleanly on malformed stdin", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-e2e-"));
  try {
    const result = await runCli(["ctx", "track", "--hook", "--root", root], {
      stdin: "not json {",
      env: { XDG_CACHE_HOME: path.join(root, "global-cache") },
    });
    assert.equal(result.code, 0, `stderr: ${result.stderr}`);
    assert.equal(result.stdout, "");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ctx guard --hook allows a first read and denies an identical unchanged reread", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-e2e-guard-"));
  try {
    const cacheHome = path.join(root, "global-cache");
    const file = path.join(root, "target.txt");
    await fs.writeFile(file, "alpha\nbeta\ngamma\n", "utf8");
    const payload = JSON.stringify({
      session_id: "guard-session",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: file },
    });
    const env = { XDG_CACHE_HOME: cacheHome, AGENTIFY_TOKEN_SAVINGS: "rereadGuard" };

    // First read — allowed, no output. (The guard is opt-in; enabled per process.)
    const first = await runCli(["ctx", "guard", "--hook", "--root", root], { stdin: payload, env });
    assert.equal(first.code, 0, `stderr: ${first.stderr}`);
    assert.equal(first.stdout, "");

    // Identical reread — denied via structured PreToolUse JSON.
    const second = await runCli(["ctx", "guard", "--hook", "--root", root], { stdin: payload, env });
    assert.equal(second.code, 0, `stderr: ${second.stderr}`);
    const decision = JSON.parse(second.stdout);
    assert.equal(decision.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(decision.hookSpecificOutput.permissionDecision, "deny");
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /unchanged since you read it/i);

    // Immediate identical retry — allowed again (escape hatch).
    const third = await runCli(["ctx", "guard", "--hook", "--root", root], { stdin: payload, env });
    assert.equal(third.stdout, "");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ctx precompact --hook writes a handoff that SessionStart(compact) injects instead of the digest", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-e2e-precompact-"));
  try {
    const cacheHome = path.join(root, "global-cache");
    const env = { XDG_CACHE_HOME: cacheHome };
    const contextDir = path.join(root, ".agentify", "context");
    await fs.mkdir(contextDir, { recursive: true });
    const sid = "compact1";
    const events = [
      { ts: "2026-11-30T10:00:00Z", sid, type: "edit", path: "src/pay.js" },
      { ts: "2026-11-30T10:01:00Z", sid, type: "edit", path: "src/pay.js" },
      { ts: "2026-11-30T10:02:00Z", sid, type: "cmd", cmd: "pnpm test", fail: true, err: "2 failing", exit: 1 },
    ];
    await fs.writeFile(path.join(contextDir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    // PreCompact writes the handoff (silent).
    const pre = await runCli(["ctx", "precompact", "--hook", "--root", root], {
      stdin: JSON.stringify({ session_id: sid, hook_event_name: "PreCompact" }),
      env,
    });
    assert.equal(pre.code, 0, `stderr: ${pre.stderr}`);
    assert.equal(pre.stdout, "");
    const store = JSON.parse(await fs.readFile(path.join(contextDir, "precompact-handoff.json"), "utf8"));
    assert.ok(store[sid] && /pay\.js/.test(store[sid].handoff));

    // SessionStart(source=compact) injects the handoff, not the full digest.
    const start = await runCli(["ctx", "load", "--hook", "--root", root], {
      stdin: JSON.stringify({ session_id: sid, hook_event_name: "SessionStart", source: "compact" }),
      env,
    });
    assert.equal(start.code, 0, `stderr: ${start.stderr}`);
    assert.match(start.stdout, /Agentify handoff \(context was compacted/);
    assert.match(start.stdout, /pay\.js/);
    // The full cross-session digest header must NOT be present.
    assert.doesNotMatch(start.stdout, /Agentify context \(from previous sessions\)/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("AGENTIFY_CTX=off suppresses context writes but not the global invocation tick", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-e2e-paused-"));
  try {
    const cacheHome = path.join(root, "global-cache");
    const payload = JSON.stringify({
      session_id: "paused-session",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
      tool_response: { exitCode: 0 },
    });
    const result = await runCli(["ctx", "track", "--hook", "--root", root], {
      stdin: payload,
      env: { AGENTIFY_CTX: "off", XDG_CACHE_HOME: cacheHome },
    });
    assert.equal(result.code, 0, `stderr: ${result.stderr}`);
    await assert.rejects(fs.access(path.join(root, ".agentify", "context", "events.jsonl")));

    const invocations = JSON.parse(await fs.readFile(path.join(cacheHome, "agentify", "invocations.json"), "utf8"));
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(invocations[today]["ctx.track"].hook, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
