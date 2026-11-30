import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildPrecompactHandoff,
  writePrecompactHandoff,
  readPrecompactHandoff,
} from "../src/core/precompact.js";
import { evaluateRereadGuard, resetGuardState } from "../src/core/reread-guard.js";
import { resolveContextPaths } from "../src/core/ctx.js";

async function tmpRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentify-precompact-"));
}

async function seedSession(root, sid) {
  const paths = resolveContextPaths(root);
  await fs.mkdir(paths.contextRoot, { recursive: true });
  const events = [
    { ts: "2026-11-30T10:00:00Z", sid, type: "edit", path: "src/core/pay.js" },
    { ts: "2026-11-30T10:01:00Z", sid, type: "edit", path: "src/core/pay.js" },
    { ts: "2026-11-30T10:02:00Z", sid, type: "edit", path: "src/core/ui.js" },
    { ts: "2026-11-30T10:03:00Z", sid, type: "cmd", cmd: "pnpm test", fail: true, err: "2 failing", exit: 1 },
    { ts: "2026-11-30T10:04:00Z", sid, type: "cmd", cmd: "pnpm lint", desc: "lint" },
    // an unrelated session's events must be ignored
    { ts: "2026-11-30T10:05:00Z", sid: "other999", type: "edit", path: "src/zzz.js" },
  ];
  await fs.writeFile(paths.eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  await fs.writeFile(paths.notesPath, JSON.stringify({ ts: "2026-11-30T10:02:30Z", sid, type: "decision", note: "chose retry-with-backoff over fail-fast" }) + "\n", "utf8");
}

test("buildPrecompactHandoff summarizes edits, failed commands, and decisions, bounded", () => {
  const handoff = buildPrecompactHandoff({
    events: [
      { sid: "s", type: "edit", path: "a.js" },
      { sid: "s", type: "edit", path: "a.js" },
      { sid: "s", type: "cmd", cmd: "make", fail: true, err: "boom" },
    ],
    notes: [{ type: "decision", note: "went with X" }],
    maxChars: 2400,
  });
  assert.match(handoff, /Agentify handoff/);
  assert.match(handoff, /a\.js \(2x\)/);
  assert.match(handoff, /still failing/);
  assert.match(handoff, /Decision: went with X/);
  assert.ok(handoff.length <= 2400);
});

test("buildPrecompactHandoff returns empty for a session with no meaningful activity", () => {
  assert.equal(buildPrecompactHandoff({ events: [], notes: [] }), "");
});

test("writePrecompactHandoff stores a per-session handoff and resetGuardState wipes the guard", async () => {
  const root = await tmpRoot();
  try {
    const sid = "sessABCD1234";
    await seedSession(root, sid.slice(0, 8));

    // Prime the reread guard so we can prove the PreCompact write resets it.
    const file = path.join(root, "tracked.txt");
    await fs.writeFile(file, "content\n", "utf8");
    const payload = { tool_name: "Read", session_id: sid, tool_input: { file_path: file } };
    assert.equal(await evaluateRereadGuard(root, { tokenSavings: { rereadGuard: true } }, payload), null);
    assert.ok((await evaluateRereadGuard(root, { tokenSavings: { rereadGuard: true } }, payload))?.decision === "deny");

    const result = await writePrecompactHandoff(root, {}, { session_id: sid });
    assert.equal(result.status, "written");
    assert.equal(result.sid, sid.slice(0, 8));
    assert.match(result.handoff, /pay\.js/);
    assert.match(result.handoff, /still failing/);
    assert.doesNotMatch(result.handoff, /zzz\.js/, "other session's edits excluded");

    // Guard state was reset: the previously-denied read is allowed again.
    assert.equal(await evaluateRereadGuard(root, { tokenSavings: { rereadGuard: true } }, payload), null);

    // And it can be read back for injection.
    const stored = await readPrecompactHandoff(root, sid);
    assert.equal(stored, result.handoff);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writePrecompactHandoff returns empty (no store) for a session with nothing to hand off", async () => {
  const root = await tmpRoot();
  try {
    const result = await writePrecompactHandoff(root, {}, { session_id: "emptysession" });
    assert.equal(result.status, "empty");
    assert.equal(await readPrecompactHandoff(root, "emptysession"), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("readPrecompactHandoff is null when no handoff exists", async () => {
  const root = await tmpRoot();
  try {
    assert.equal(await readPrecompactHandoff(root, "nope"), null);
    await resetGuardState(root, "nope"); // no-op, must not throw
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
