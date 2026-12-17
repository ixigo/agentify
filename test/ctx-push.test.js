import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { pushEvents, resolveContextPaths } from "../src/core/ctx.js";

async function makeRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-push-"));
}

async function readEvents(root) {
  const raw = await fs.readFile(resolveContextPaths(root).eventsPath, "utf8");
  return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("pushEvents appends a valid batch with redaction and sid derivation applied", async () => {
  const root = await makeRoot();
  const token = `ghp_${"0123456789abcdefghij".repeat(2)}`; // 40 chars -> redacted
  const ndjson = [
    JSON.stringify({ type: "cmd", session_id: "sessionABCDEF", command: `git push https://x@host with ${token}`, exit_code: 1, source: "ignored-here" }),
    JSON.stringify({ type: "edit", session_id: "sessionABCDEF", file: "src/pay/retry.ts" }),
    JSON.stringify({ type: "session_end", session_id: "sessionABCDEF", reason: "clear" }),
  ].join("\n");

  const result = await pushEvents(root, ndjson, { source: "My Harness!" });
  assert.equal(result.pushed, 3);
  assert.equal(result.rejected, 0);

  const events = await readEvents(root);
  assert.equal(events.length, 3);

  const cmd = events.find((e) => e.type === "cmd");
  assert.ok(!cmd.cmd.includes(token), `cmd leaked token: ${cmd.cmd}`);
  assert.ok(cmd.cmd.includes("[REDACTED]"));
  assert.equal(cmd.fail, true);
  assert.equal(cmd.exit, 1);
  // sid is the 8-char prefix of session_id, and src is the sanitized source.
  assert.equal(cmd.sid, "sessionA");
  assert.equal(cmd.src, "my-harness");

  const edit = events.find((e) => e.type === "edit");
  assert.equal(edit.path, "src/pay/retry.ts");
  assert.equal(edit.src, "my-harness");

  assert.ok(events.some((e) => e.type === "session_end" && e.reason === "clear"));
});

test("pushEvents rejects invalid lines with per-line reasons without sinking the batch", async () => {
  const root = await makeRoot();
  const ndjson = [
    JSON.stringify({ type: "cmd", session_id: "s1", command: "ls" }), // ok (line 1)
    "{not json", // line 2
    JSON.stringify({ type: "deploy", session_id: "s1" }), // unknown type (line 3)
    JSON.stringify({ type: "edit", session_id: "s1" }), // missing file (line 4)
    JSON.stringify({ type: "cmd", command: "ls" }), // missing session_id (line 5)
    JSON.stringify({ type: "cmd", session_id: "s1", command: "ls", ts: "not-a-date" }), // bad ts (line 6)
  ].join("\n");

  const result = await pushEvents(root, ndjson);
  assert.equal(result.pushed, 1);
  assert.equal(result.rejected, 5);
  const byLine = Object.fromEntries(result.rejections.map((r) => [r.line, r.reason]));
  assert.match(byLine[2], /invalid JSON/);
  assert.match(byLine[3], /unknown type/);
  assert.match(byLine[4], /edit requires file/);
  assert.match(byLine[5], /missing session_id/);
  assert.match(byLine[6], /invalid ts/);

  // Default source tag applied when none given.
  const events = await readEvents(root);
  assert.equal(events.length, 1);
  assert.equal(events[0].src, "push");
});

test("pushEvents rejects an oversize line", async () => {
  const root = await makeRoot();
  const huge = "x".repeat(70 * 1024);
  const ndjson = [
    JSON.stringify({ type: "cmd", session_id: "s1", command: huge }),
    JSON.stringify({ type: "cmd", session_id: "s1", command: "ls" }),
  ].join("\n");

  const result = await pushEvents(root, ndjson);
  assert.equal(result.pushed, 1);
  assert.equal(result.rejected, 1);
  assert.equal(result.rejections[0].line, 1);
  assert.match(result.rejections[0].reason, /exceeds 65536 bytes/);
});

test("pushEvents rejects edit paths outside the repo", async () => {
  const root = await makeRoot();
  const ndjson = [
    JSON.stringify({ type: "edit", session_id: "s1", file: "/etc/passwd" }),
    JSON.stringify({ type: "edit", session_id: "s1", file: "../other-repo/a.js" }),
    JSON.stringify({ type: "edit", session_id: "s1", file: "src/ok.js" }),
  ].join("\n");

  const result = await pushEvents(root, ndjson);
  assert.equal(result.pushed, 1);
  assert.deepEqual(result.rejections.map((r) => r.reason), ["edit path outside repo", "edit path outside repo"]);
});

test("pushEvents dedupes events that repeat within the batch", async () => {
  const root = await makeRoot();
  const line = JSON.stringify({ type: "cmd", session_id: "s1", command: "npm test", ts: "2024-01-01T00:00:00.000Z" });
  const result = await pushEvents(root, [line, line, line].join("\n"));
  assert.equal(result.pushed, 1);
  assert.equal(result.rejected, 0);
  assert.equal((await readEvents(root)).length, 1);
});

test("pushEvents returns a json-serializable summary with pushed/rejected/rejections", async () => {
  const root = await makeRoot();
  const ndjson = [
    JSON.stringify({ type: "cmd", session_id: "s1", command: "ls" }),
    "garbage",
  ].join("\n");
  const result = await pushEvents(root, ndjson);
  const roundTripped = JSON.parse(JSON.stringify({ command: "ctx push", ...result }));
  assert.equal(roundTripped.command, "ctx push");
  assert.equal(roundTripped.pushed, 1);
  assert.equal(roundTripped.rejected, 1);
  assert.deepEqual(roundTripped.rejections[0], { line: 2, reason: "invalid JSON" });
});
