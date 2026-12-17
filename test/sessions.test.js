import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveContextPaths } from "../src/core/ctx.js";
import { listSessions, renderSessionsHtml, resumeArgv, resumeCommandString, timeAgo, tildify } from "../src/core/sessions.js";
import { runSessionsCommand } from "../src/core/cli-sessions.js";

const jsonl = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

// A temp git repo with one in-repo Claude session (joined to ctx) and one
// out-of-repo Codex session, plus a ctx store keyed by the Claude session's sid.
async function fixture(t) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentify-sessions-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repoRoot = path.join(temp, "repo");
  await fs.mkdir(repoRoot);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)("git", ["init"], { cwd: repoRoot });

  const claudeHome = path.join(temp, "claude");
  const codexHome = path.join(temp, "codex");

  await write(path.join(claudeHome, "projects", "proj1", "sess.jsonl"), jsonl([
    { type: "user", sessionId: "abcd1234-aaaa-bbbb", cwd: repoRoot, message: { content: "Hello" } },
    { type: "custom-title", customTitle: "<script>alert(1)</script>" },
  ]));
  // Subagent transcript reuses the parent id; it must not be listed as its own session.
  await write(path.join(claudeHome, "projects", "proj1", "abcd1234-aaaa-bbbb", "subagents", "agent-1.jsonl"), jsonl([
    { type: "user", sessionId: "abcd1234-aaaa-bbbb", cwd: repoRoot, message: { content: "sub task" } },
  ]));

  const codexFile = path.join(codexHome, "sessions", "2026", "01", "01", "rollout-x.jsonl");
  await write(codexFile, jsonl([
    { type: "session_meta", payload: { id: "codex111-2222", cwd: path.join(temp, "other") } },
    { type: "event_msg", payload: { type: "user_message", message: "Codex hi" } },
  ]));
  // Age the Codex transcript so it is NOT flagged possibly-open.
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await fs.utimes(codexFile, old, old);

  const ctx = resolveContextPaths(repoRoot);
  await write(ctx.eventsPath, jsonl([
    { sid: "abcd1234", type: "edit", path: "a.js" },
    { sid: "abcd1234", type: "cmd", cmd: "npm test", fail: true },
    { sid: "abcd1234", type: "cmd", cmd: "ls" },
    { sid: "abcd1234", type: "weird-unknown-record" },
  ]) + "{ this is not json\n");
  await write(ctx.notesPath, jsonl([
    { sid: "abcd1234", note: "a note", branch: "feature/x" },
    { sid: "abcd1234", type: "decision", note: "chose X over Y" },
  ]));
  await write(ctx.summariesPath, jsonl([
    { sid: "abcd1234", summary: "earlier", ts: "2026-01-01T00:00:00Z" },
    { sid: "abcd1234", summary: "did the thing", ts: "2026-01-02T00:00:00Z" },
  ]));

  return { temp, repoRoot, claudeHome, codexHome };
}

const homes = (fx) => ({ cwd: fx.repoRoot, claudeHome: fx.claudeHome, codexHome: fx.codexHome });

test("repo scope keeps only in-repo sessions and joins ctx by sid", async (t) => {
  const fx = await fixture(t);
  const sessions = await listSessions({ scope: "repo", ...homes(fx) });
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.provider, "claude");
  assert.equal(session.id, "abcd1234-aaaa-bbbb");
  assert.equal(session.cwd, fx.repoRoot);
  assert.equal(session.title, "<script>alert(1)</script>");
  assert.equal(session.branch, "feature/x");
  assert.equal(session.possiblyOpen, true);
  assert.deepEqual(session.ctx, {
    edits: 1,
    failedCommands: 1,
    notes: 1,
    decisions: 1,
    summary: "did the thing",
  });
});

test("all scope includes out-of-repo sessions with empty ctx", async (t) => {
  const fx = await fixture(t);
  const sessions = await listSessions({ scope: "all", ...homes(fx) });
  const ids = sessions.map((session) => session.id).sort();
  assert.deepEqual(ids, ["abcd1234-aaaa-bbbb", "codex111-2222"]);
  const codex = sessions.find((session) => session.provider === "codex");
  assert.equal(codex.possiblyOpen, false);
  assert.deepEqual(codex.ctx, { edits: 0, failedCommands: 0, notes: 0, decisions: 0, summary: null });
});

test("a missing ctx store is tolerated (empty aggregates, no throw)", async (t) => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agentify-sessions-empty-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const claudeHome = path.join(temp, "claude");
  await write(path.join(claudeHome, "projects", "p", "s.jsonl"), jsonl([
    { type: "user", sessionId: "zzzz0000", cwd: temp, message: { content: "<local-command-caveat>Caveat: ignore</local-command-caveat>" } },
    { type: "user", sessionId: "zzzz0000", cwd: temp, message: { content: "x" } },
  ]));
  const sessions = await listSessions({ scope: "all", cwd: temp, claudeHome, codexHome: path.join(temp, "codex") });
  const session = sessions.find((s) => s.id === "zzzz0000");
  assert.equal(session.ctx.edits, 0);
  assert.equal(session.title, "x"); // wrapper tags are not the user's prompt
});

test("resumeArgv/resumeCommandString are argv-shaped and single-quote escaped", () => {
  const claude = { provider: "claude", id: "id-1", cwd: "/tmp/it's here" };
  assert.deepEqual(resumeArgv(claude), { command: "claude", args: ["--resume", "id-1"], cwd: "/tmp/it's here" });
  assert.deepEqual(resumeArgv(claude, { fork: true }).args, ["--resume", "id-1", "--fork-session"]);
  assert.deepEqual(resumeArgv({ provider: "codex", id: "c1", cwd: "/w" }), { command: "codex", args: ["resume", "c1"], cwd: "/w" });
  assert.deepEqual(resumeArgv({ provider: "codex", id: "c1", cwd: "/w" }, { fork: true }).args, ["fork", "c1"]);

  const str = resumeCommandString(claude);
  assert.equal(str, "cd '/tmp/it'\\''s here' && claude --resume id-1");
  assert.equal(resumeCommandString({ provider: "claude", id: "x", cwd: null }), "claude --resume x");
});

test("static HTML escapes a <script> title, is script-free, and carries a strict CSP", async (t) => {
  const fx = await fixture(t);
  const sessions = await listSessions({ scope: "repo", ...homes(fx) });
  const html = renderSessionsHtml(sessions);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /script-src 'none'/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
});

test("interactive HTML adds nonce-gated script and action buttons", async (t) => {
  const fx = await fixture(t);
  const sessions = await listSessions({ scope: "repo", ...homes(fx) });
  const html = renderSessionsHtml(sessions, { interactive: { token: "secret-token" } });
  assert.match(html, /script-src 'nonce-[^']+'/);
  assert.match(html, /<script nonce="[^"]+">/);
  assert.match(html, /data-action="fork"/);
  assert.match(html, /x-agentify-token/);
  assert.match(html, /"secret-token"/);
});

function capture() {
  const chunks = [];
  return { out: (text) => chunks.push(text), text: () => chunks.join("") };
}

test("--print resolves an id prefix and prints its resume command", async () => {
  const sessions = [{ provider: "claude", id: "abcd1234-aaaa", cwd: "/repo", ctx: {} }];
  const sink = capture();
  await runSessionsCommand(
    { _: ["sessions"], print: "abcd1234" },
    { out: sink.out, listSessions: async () => sessions },
  );
  assert.equal(sink.text(), "cd '/repo' && claude --resume abcd1234-aaaa\n");
});

test("--print --fork prints the fork template", async () => {
  const sessions = [{ provider: "codex", id: "c-1", cwd: "/repo", ctx: {} }];
  const sink = capture();
  await runSessionsCommand(
    { _: ["sessions"], print: "c-1", fork: true },
    { out: sink.out, listSessions: async () => sessions },
  );
  assert.equal(sink.text(), "cd '/repo' && codex fork c-1\n");
});

test("--json prints the session list", async () => {
  const sessions = [{ provider: "claude", id: "a", cwd: "/r", ctx: {} }];
  const sink = capture();
  await runSessionsCommand(
    { _: ["sessions"], json: true },
    { out: sink.out, listSessions: async () => sessions },
  );
  assert.deepEqual(JSON.parse(sink.text()), sessions);
});

test("TTY path drives the injected pickList and prints on the print action", async () => {
  const session = { provider: "claude", id: "a-1", cwd: "/r", ctx: {} };
  const sink = capture();
  let received = null;
  await runSessionsCommand(
    { _: ["sessions"] },
    {
      out: sink.out,
      isTTY: true,
      listSessions: async () => [session],
      pickList: async (config) => { received = config; return { action: "print", item: session }; },
    },
  );
  assert.equal(received.actions.find((a) => a.key === "enter").id, "resume");
  assert.deepEqual(received.scopes.map((s) => s.key), ["repo", "all"]);
  assert.equal(sink.text(), "cd '/r' && claude --resume a-1\n");
});

test("TTY resume action spawns the resume argv in the session cwd", async () => {
  const session = { provider: "claude", id: "a-1", cwd: "/sess", ctx: {} };
  const previousExit = process.exitCode;
  let spawned = null;
  const fakeChild = () => {
    const handlers = {};
    queueMicrotask(() => handlers.close && handlers.close(0));
    return { on(event, cb) { handlers[event] = cb; return this; } };
  };
  await runSessionsCommand(
    { _: ["sessions"] },
    {
      out: () => {},
      isTTY: true,
      listSessions: async () => [session],
      pickList: async () => ({ action: "resume", item: session }),
      spawn: (command, args, options) => { spawned = { command, args, options }; return fakeChild(); },
    },
  );
  assert.deepEqual(spawned.args, ["--resume", "a-1"]);
  assert.equal(spawned.command, "claude");
  assert.equal(spawned.options.cwd, "/sess");
  assert.equal(spawned.options.stdio, "inherit");
  assert.equal(process.exitCode ?? 0, 0);
  process.exitCode = previousExit;
});

test("non-TTY default prints a plain table", async () => {
  const session = { provider: "claude", id: "a-1", cwd: "/r", possiblyOpen: false, lastActive: "2026-01-01T00:00:00Z", title: "t", ctx: {} };
  const sink = capture();
  await runSessionsCommand(
    { _: ["sessions"] },
    { out: sink.out, isTTY: false, listSessions: async () => [session] },
  );
  assert.match(sink.text(), /1 session\(s\)/);
  assert.match(sink.text(), /cd '\/r' && claude --resume a-1/);
});

test("--serve wires the server callbacks and prints the url", async () => {
  const sink = capture();
  let serverOpts = null;
  const server = await runSessionsCommand(
    { _: ["sessions"], serve: true },
    {
      out: sink.out,
      startSessionsServer: async (opts) => { serverOpts = opts; return { url: "http://127.0.0.1:5000", close() {} }; },
    },
  );
  assert.equal(server.url, "http://127.0.0.1:5000");
  assert.equal(typeof serverOpts.listSessions, "function");
  assert.equal(serverOpts.resumeArgv, resumeArgv);
  assert.equal(serverOpts.render, renderSessionsHtml);
  assert.match(sink.text(), /http:\/\/127\.0\.0\.1:5000/);
});

test("an unknown option is rejected", async () => {
  await assert.rejects(
    runSessionsCommand({ _: ["sessions"], bogus: true }, { out: () => {} }),
    /Unknown sessions option: bogus/,
  );
});

test("timeAgo and tildify format the dashboard's time and path columns", () => {
  const now = Date.parse("2026-01-10T00:00:00Z");
  assert.equal(timeAgo("2026-01-09T23:59:30Z", now), "just now");
  assert.equal(timeAgo("2026-01-09T23:30:00Z", now), "30m ago");
  assert.equal(timeAgo("2026-01-09T21:00:00Z", now), "3h ago");
  assert.equal(timeAgo("2026-01-01T00:00:00Z", now), "9d ago");
  assert.equal(timeAgo("not a date", now), "");
  assert.equal(tildify("/home/me/repo", "/home/me"), "~/repo");
  assert.equal(tildify("/srv/repo", "/home/me"), "/srv/repo");
});
