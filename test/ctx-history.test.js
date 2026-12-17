import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { addNote, trackEvent } from "../src/core/ctx.js";
import { collectHistory, filterScope, runCtxHistory, HISTORY_SCOPES } from "../src/core/ctx-history.js";

async function seedStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-history-"));
  await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: path.join(root, "src/pay.ts") },
  });
  await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "run tests" },
  });
  await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "npm run build" },
    error: "Exit code 1\nbuild failed",
  });
  await addNote(root, "retry logic lives in src/pay/retry.ts", { session: "s1" });
  await addNote(root, "chose idempotency keys over server dedup", { session: "s1", type: "decision" });
  return root;
}

// Collect writes from a non-TTY stream so the plain/JSON paths are observable.
function fakeOutput() {
  return {
    isTTY: false,
    buf: "",
    write(chunk) {
      this.buf += chunk;
      return true;
    },
  };
}

test("collectHistory merges events, notes, and decisions newest-first", async () => {
  const root = await seedStore();
  const items = await collectHistory(root);
  const types = items.map((i) => i.type);
  assert.deepEqual(new Set(types), new Set(["edit", "cmd", "note", "decision"]));
  // Newest first: timestamps are non-increasing.
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i - 1].ts >= items[i].ts, "items should be sorted newest-first");
  }
});

test("filterScope narrows to each declared scope", async () => {
  const root = await seedStore();
  const all = await collectHistory(root);
  assert.equal(filterScope(all, "all").length, all.length);
  assert.equal(filterScope(all, "edits").length, 1);
  assert.equal(filterScope(all, "notes").length, 2);
  const failures = filterScope(all, "failures");
  assert.equal(failures.length, 1);
  assert.ok(failures[0].fail);
  // The scope list exposes exactly these keys to the TUI.
  assert.deepEqual(HISTORY_SCOPES.map((s) => s.key), ["all", "commands", "failures", "edits", "notes"]);
});

test("runCtxHistory --json prints a scoped, limited item list", async () => {
  const root = await seedStore();
  const output = fakeOutput();
  await runCtxHistory(root, { json: true }, { scope: "notes", limit: 50 }, { input: { isTTY: false }, output });
  const parsed = JSON.parse(output.buf);
  assert.equal(parsed.command, "ctx history");
  assert.equal(parsed.scope, "notes");
  assert.equal(parsed.count, 2);
  assert.ok(parsed.items.every((i) => i.type === "note" || i.type === "decision"));
});

test("runCtxHistory non-TTY prints a plain text list honouring --limit", async () => {
  const root = await seedStore();
  const output = fakeOutput();
  await runCtxHistory(root, {}, { limit: 2 }, { input: { isTTY: false }, output });
  const lines = output.buf.trim().split("\n");
  assert.equal(lines.length, 2, "should print exactly --limit rows");
});

test("runCtxHistory reports an empty store without a TUI", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-history-empty-"));
  const output = fakeOutput();
  await runCtxHistory(root, {}, {}, { input: { isTTY: false }, output });
  assert.match(output.buf, /No history recorded yet/);
});
