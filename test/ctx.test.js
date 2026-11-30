import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  addNote,
  buildEventFromHookPayload,
  buildEventsFromHookPayload,
  parseApplyPatchFiles,
  contextStatus,
  loadContextSnapshot,
  renderContextDigest,
  resolveContextPaths,
  trackEvent,
  writeHandoff,
} from "../src/core/ctx.js";

test("buildEventFromHookPayload maps Edit tool payloads to edit events", () => {
  const root = "/repo";
  const event = buildEventFromHookPayload(root, {
    session_id: "abcdef1234567890",
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: "/repo/src/pay/retry.ts" },
  });
  assert.equal(event.type, "edit");
  assert.equal(event.path, "src/pay/retry.ts");
  assert.equal(event.sid, "abcdef12");
});

test("buildEventFromHookPayload maps Bash tool payloads to cmd events and clips long commands", () => {
  const root = "/repo";
  const longCommand = `echo ${"x".repeat(400)}`;
  const event = buildEventFromHookPayload(root, {
    session_id: "sess",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: longCommand, description: "spam" },
  });
  assert.equal(event.type, "cmd");
  assert.equal(event.desc, "spam");
  assert.ok(event.cmd.length <= 200, `expected clipped command, got length ${event.cmd.length}`);
  assert.ok(event.cmd.endsWith("…"));
});

test("buildEventFromHookPayload redacts secrets from commands, descriptions, and error snippets", () => {
  const event = buildEventFromHookPayload("/repo", {
    session_id: "sess",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: {
      command: "curl -H 'Authorization: Bearer abcdef1234567890' https://api.example.com",
      description: "call api with API_KEY=supersecretvalue",
    },
    tool_response: {
      exitCode: 1,
      stderr: "request failed: OPENAI_TOKEN=sk-abcdefghijklmnop rejected",
    },
  });
  assert.equal(event.type, "cmd");
  assert.ok(!event.cmd.includes("abcdef1234567890"), `cmd leaked secret: ${event.cmd}`);
  assert.ok(event.cmd.includes("[REDACTED]"));
  assert.ok(!event.desc.includes("supersecretvalue"), `desc leaked secret: ${event.desc}`);
  assert.ok(!event.err.includes("sk-abcdefghijklmnop"), `err leaked secret: ${event.err}`);
});

test("buildEventFromHookPayload maps SessionEnd payloads", () => {
  const event = buildEventFromHookPayload("/repo", {
    session_id: "sess",
    hook_event_name: "SessionEnd",
    reason: "clear",
  });
  assert.equal(event.type, "session_end");
  assert.equal(event.reason, "clear");
});

test("buildEventFromHookPayload returns null for unknown tools and empty payloads", () => {
  assert.equal(buildEventFromHookPayload("/repo", null), null);
  assert.equal(buildEventFromHookPayload("/repo", {}), null);
  assert.equal(
    buildEventFromHookPayload("/repo", { hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_input: {} }),
    null,
  );
  // Edit without a file path yields nothing.
  assert.equal(
    buildEventFromHookPayload("/repo", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: {} }),
    null,
  );
  // Bash without a command yields nothing.
  assert.equal(
    buildEventFromHookPayload("/repo", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {} }),
    null,
  );
});

test("trackEvent appends JSONL and skips untrackable payloads", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-track-"));
  const paths = resolveContextPaths(root);

  const first = await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(root, "src/index.ts") },
  });
  assert.equal(first.tracked, true);

  const skipped = await trackEvent(root, { hook_event_name: "PostToolUse", tool_name: "Grep", tool_input: {} });
  assert.equal(skipped.tracked, false);

  const raw = await fs.readFile(paths.eventsPath, "utf8");
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).type, "edit");
});

test("addNote rejects empty text and appends non-empty notes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-note-"));
  const paths = resolveContextPaths(root);

  await assert.rejects(() => addNote(root, "   "), /non-empty text/);

  const result = await addNote(root, "retry logic lives in src/pay/retry.ts", { session: "s1" });
  assert.equal(result.record.note, "retry logic lives in src/pay/retry.ts");

  const notes = (await fs.readFile(paths.notesPath, "utf8")).trim().split("\n");
  assert.equal(notes.length, 1);
  assert.equal(JSON.parse(notes[0]).note, "retry logic lives in src/pay/retry.ts");
});

test("loadContextSnapshot and renderContextDigest surface notes and hot files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-digest-"));

  for (let i = 0; i < 3; i += 1) {
    await trackEvent(root, {
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: path.join(root, "src/hot.ts") },
    });
  }
  await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "run tests" },
  });
  await addNote(root, "remember to update the changelog", { session: "s1" });

  const snapshot = await loadContextSnapshot(root);
  assert.equal(snapshot.summary.eventCount, 4);
  assert.equal(snapshot.notes.length, 1);
  assert.equal(snapshot.summary.hotFiles[0].file, "src/hot.ts");
  assert.equal(snapshot.summary.hotFiles[0].edits, 3);

  const digest = renderContextDigest(snapshot);
  assert.ok(digest.includes("remember to update the changelog"));
  assert.ok(digest.includes("src/hot.ts"));
  assert.ok(digest.includes("npm test"));
});

test("renderContextDigest returns empty string for an empty snapshot", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-empty-"));
  const snapshot = await loadContextSnapshot(root);
  assert.equal(renderContextDigest(snapshot), "");
});

test("contextStatus counts events and notes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-status-"));
  await trackEvent(root, {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: path.join(root, "a.ts") },
  });
  await trackEvent(root, {
    session_id: "s2",
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: path.join(root, "b.ts") },
  });
  await addNote(root, "one note");

  const status = await contextStatus(root);
  assert.equal(status.command, "ctx status");
  assert.equal(status.event_count, 2);
  assert.equal(status.note_count, 1);
  assert.equal(status.session_count, 2);
  assert.ok(status.event_log_bytes > 0);
});

test("writeHandoff writes a markdown file containing the task text", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-handoff-"));
  await addNote(root, "gotcha: config lives in .agentify.yaml");

  const result = await writeHandoff(root, { task: "wrapping up the checkout refactor" });
  assert.equal(result.command, "ctx handoff");

  const handoffDir = resolveContextPaths(root).handoffDir;
  assert.ok(result.path.startsWith(handoffDir));
  const written = await fs.readFile(result.path, "utf8");
  assert.ok(written.includes("wrapping up the checkout refactor"));
  assert.ok(written.includes("gotcha: config lives in .agentify.yaml"));
});

test("pause blocks tracking and digest state; resume and clear restore/reset", async () => {
  const { pauseContext, resumeContext, clearContext, isContextPaused } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-pause-"));
  try {
    const payload = { session_id: "s1", hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "a.js" } };
    await trackEvent(dir, payload);

    await pauseContext(dir);
    assert.equal(await isContextPaused(dir), true);
    const paused = await trackEvent(dir, payload);
    assert.equal(paused.tracked, false);
    assert.equal(paused.paused, true);

    const resumed = await resumeContext(dir);
    assert.equal(resumed.was_paused, true);
    assert.equal(await isContextPaused(dir), false);

    // env override pauses without a marker
    assert.equal(await isContextPaused(dir, { AGENTIFY_CTX: "off" }), true);

    const cleared = await clearContext(dir);
    assert.equal(cleared.archived.length, 1);
    const status = await contextStatus(dir);
    assert.equal(status.event_count, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchSnapshotToPrompt scores notes and files by token overlap", async () => {
  const { matchSnapshotToPrompt, tokenizeForMatch } = await import("../src/core/ctx.js");
  assert.ok(tokenizeForMatch("Fix the payment retries now").has("payment"));
  assert.ok(!tokenizeForMatch("fix the and for").has("the"));

  const snapshot = {
    notes: [
      { ts: "2026-07-07T00:00:00Z", note: "payment retries: idempotency key in src/pay/retry.ts" },
      { ts: "2026-07-07T00:00:01Z", note: "css grid layout fallback for safari" },
    ],
    summary: {
      hotFiles: [
        { file: "src/pay/retry.ts", edits: 4 },
        { file: "src/ui/dash.css", edits: 2 },
      ],
    },
  };
  const matches = matchSnapshotToPrompt(snapshot, "the payment retry flow is double charging");
  assert.equal(matches.notes.length, 1);
  assert.match(matches.notes[0].note.note, /payment retries/);
  assert.deepEqual(matches.files.map((item) => item.file), ["src/pay/retry.ts"]);

  const none = matchSnapshotToPrompt(snapshot, "write a readme badge");
  assert.equal(none.notes.length, 0);
  assert.equal(none.files.length, 0);
});

test("matchContext dedupes injections per session via the ledger", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-match-"));
  try {
    await addNote(dir, "payment retries idempotency lives in retry.ts");
    const first = await matchContext(dir, "fix the payment retries", { sessionId: "sess-a" });
    assert.equal(first.notes.length, 1);
    const second = await matchContext(dir, "fix the payment retries", { sessionId: "sess-a" });
    assert.equal(second.notes.length, 0);
    assert.equal(second.suppressed_as_seen >= 1, true);
    // a different session sees it again
    const other = await matchContext(dir, "fix the payment retries", { sessionId: "sess-b" });
    assert.equal(other.notes.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchContext finds a note buried under hundreds of newer notes (store-ladder window)", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-window-"));
  try {
    // The needle first, then 250 newer decoys: the old 100-note candidate
    // window silently dropped it before BM25 ever scored it (found while
    // designing the store-size ladder). The window is now 1000.
    await addNote(dir, "payment retries idempotency contract lives in retry.ts");
    for (let i = 0; i < 250; i++) {
      await addNote(dir, `unrelated module ${i}: rotated the staging credentials cache for the quarterly audit`);
    }
    const match = await matchContext(dir, "fix the payment retries", { sessionId: "sess-w" });
    assert.equal(match.notes.length, 1, "the buried note must still be a BM25 candidate");
    assert.match(JSON.stringify(match.notes[0]), /payment retries idempotency/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("normalizeInjectionMode falls back on unknown values", async () => {
  const { normalizeInjectionMode } = await import("../src/core/ctx.js");
  assert.equal(normalizeInjectionMode("digest"), "digest");
  assert.equal(normalizeInjectionMode("OFF"), "off");
  assert.equal(normalizeInjectionMode("bogus"), "relevant");
  assert.equal(normalizeInjectionMode(undefined), "relevant");
});

test("summarizeSession default is extractive: zero provider calls, writes once, lands in digest + match", async () => {
  const { summarizeSession, loadContextSnapshot, renderContextDigest, matchSnapshotToPrompt } = await import("../src/core/ctx.js");
  const { addNote } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-"));
  try {
    const edit = (sid, file) => trackEvent(dir, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } });
    const delegateCalls = [];
    const spyRuntime = { delegate: async (prompt) => { delegateCalls.push(prompt); return { exit_code: 0, output: "model text" }; } };

    // below threshold (covers no-op and read-only sessions too: they have no
    // meaningful events at all)
    await edit("thin-sess", "a.js");
    const thin = await summarizeSession(dir, {}, "thin-sess", { runtime: spyRuntime });
    assert.equal(thin.status, "too_few_events");

    for (let i = 0; i < 3; i += 1) {
      await edit("full-sess", "src/pay/retry.ts");
    }
    await addNote(dir, "idempotency key was regenerated on retry", { session: "full-sess" });
    const written = await summarizeSession(dir, {}, "full-sess", { runtime: spyRuntime });
    assert.equal(written.status, "written");
    assert.equal(written.record.mode, "extractive");
    assert.match(written.record.summary, /src\/pay\/retry\.ts \(3x\)/);
    assert.match(written.record.summary, /idempotency key was regenerated/);
    // The default mode must start zero provider processes.
    assert.equal(delegateCalls.length, 0);

    const again = await summarizeSession(dir, {}, "full-sess", { runtime: spyRuntime });
    assert.equal(again.status, "already_summarized");

    const snapshot = await loadContextSnapshot(dir);
    assert.equal(snapshot.sessionSummaries.length, 1);
    assert.match(renderContextDigest(snapshot), /What recent sessions did/);

    const matches = matchSnapshotToPrompt(snapshot, "payment retry idempotency bug");
    assert.equal(matches.summaries.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("resolveSummaryMode maps legacy booleans and unknown values onto the mode set", async () => {
  const { resolveSummaryMode, summarizeSession } = await import("../src/core/ctx.js");
  assert.equal(resolveSummaryMode({}), "extractive");
  assert.equal(resolveSummaryMode({ context: { sessionSummaries: true } }), "extractive");
  assert.equal(resolveSummaryMode({ context: { sessionSummaries: false } }), "off");
  assert.equal(resolveSummaryMode({ context: { sessionSummaries: "llm" } }), "llm");
  assert.equal(resolveSummaryMode({ context: { sessionSummaries: "OFF" } }), "off");
  assert.equal(resolveSummaryMode({ context: { sessionSummaries: "bogus" } }), "extractive");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-off-"));
  try {
    const disabled = await summarizeSession(dir, { context: { sessionSummaries: false } }, "any-sess", {});
    assert.equal(disabled.status, "disabled");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("summarizeSession skips sessions whose meaningful activity duplicates an existing summary", async () => {
  const { summarizeSession } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-dup-"));
  try {
    const edit = (sid, file) => trackEvent(dir, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } });
    for (const sid of ["sess-one", "sess-two"]) {
      for (let i = 0; i < 3; i += 1) {
        await edit(sid, "src/same.js");
      }
    }
    const first = await summarizeSession(dir, {}, "sess-one", {});
    assert.equal(first.status, "written");
    const second = await summarizeSession(dir, {}, "sess-two", {});
    assert.equal(second.status, "duplicate_session");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("extractive summaries cover commands-only sessions and surface open failures", async () => {
  const { summarizeSession } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-cmd-"));
  try {
    const cmd = (command, response, description) => trackEvent(dir, {
      session_id: "cmd-sess",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command, ...(description ? { description } : {}) },
      tool_response: response,
    });
    await cmd("pnpm lint", { exit_code: 0 }, "Lint the project");
    await cmd("pnpm build", { exit_code: 0 });
    await cmd("pnpm test", { exit_code: 1, stderr: "2 failing" }, "Run the test suite");

    const written = await summarizeSession(dir, {}, "cmd-sess", {});
    assert.equal(written.status, "written");
    assert.match(written.record.summary, /Ran 3 command\(s\), 1 failed/);
    assert.match(written.record.summary, /Open: `pnpm test` still failing — 2 failing/);

    // The most recent failure wins even when an earlier command fails again
    // later (Map updates must not keep stale insertion order).
    const cmd2 = (command, response) => trackEvent(dir, {
      session_id: "order-sess",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_response: response,
    });
    await cmd2("cmd-a", { exit_code: 1, stderr: "first" });
    await cmd2("cmd-b", { exit_code: 1, stderr: "middle" });
    await cmd2("cmd-a", { exit_code: 1, stderr: "latest" });
    const ordered = await summarizeSession(dir, {}, "order-sess", {});
    assert.match(ordered.record.summary, /Open: `cmd-a` still failing — latest/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("llm summary mode is budgeted, receives only the extractive summary, and fails open", async () => {
  const { summarizeSession } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-llm-"));
  const llmConfig = { context: { sessionSummaries: "llm", summary: { llmMinEvents: 3, maxBudgetUsd: 0.02 } } };
  try {
    const edit = (sid, file) => trackEvent(dir, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } });
    for (const sid of ["llm-sess", "llm-fail", "llm-thin"]) {
      for (let i = 0; i < 3; i += 1) {
        await edit(sid, `src/${sid}.js`);
      }
    }

    const prompts = [];
    const ok = await summarizeSession(dir, llmConfig, "llm-sess", {
      runtime: { delegate: async (prompt) => { prompts.push(prompt); return { exit_code: 0, output: "Refined handoff.", cost_usd: 0.001 }; } },
    });
    assert.equal(ok.status, "written");
    assert.equal(ok.record.mode, "llm");
    assert.equal(ok.record.summary, "Refined handoff.");
    assert.equal(ok.record.cost_usd, 0.001);
    // The model sees the extractive summary, never the raw activity log.
    assert.match(prompts[0], /Edited 1 file\(s\): src\/llm-sess\.js \(3x\)/);
    assert.ok(!prompts[0].includes("Files edited:"));

    // Any delegate failure (including a budget stop) falls open to extractive.
    const fallback = await summarizeSession(dir, llmConfig, "llm-fail", {
      runtime: { delegate: async () => ({ exit_code: 2, output: "" }) },
    });
    assert.equal(fallback.status, "written");
    assert.equal(fallback.record.mode, "extractive");
    assert.equal(fallback.record.llm_fallback, true);

    // Below llmMinEvents the model is not consulted at all.
    const thinCalls = [];
    const thin = await summarizeSession(dir, { context: { sessionSummaries: "llm", summary: { llmMinEvents: 10 } } }, "llm-thin", {
      runtime: { delegate: async (prompt) => { thinCalls.push(prompt); return { exit_code: 0, output: "x" }; } },
    });
    assert.equal(thin.status, "written");
    assert.equal(thin.record.mode, "extractive");
    assert.equal(thinCalls.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("summary injection usage is recorded for the stats maintenance view", async () => {
  const { summarizeSession, matchContext, resolveContextPaths } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-sum-usage-"));
  try {
    for (let i = 0; i < 3; i += 1) {
      await trackEvent(dir, { session_id: "use-sess", hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/checkout/idempotency.ts" } });
    }
    const written = await summarizeSession(dir, {}, "use-sess", {});
    assert.equal(written.status, "written");

    const matches = await matchContext(dir, "checkout idempotency handling", { sessionId: "later-session" });
    assert.equal(matches.summaries.length, 1);

    const usageRaw = await fs.readFile(resolveContextPaths(dir).summaryUsagePath, "utf8");
    const usage = JSON.parse(usageRaw.trim());
    assert.match(usage.key, /^sum:/);
    assert.equal(usage.summary_ts, written.record.ts);

    const { buildStatsReport } = await import("../src/core/stats.js");
    const report = await buildStatsReport(dir, {
      days: 7,
      invocations: { path: path.join(dir, "global-cache", "invocations.json") },
    });
    assert.equal(report.summaries.count, 1);
    assert.equal(report.summaries.by_mode.extractive, 1);
    assert.equal(report.summaries.injected_unique, 1);
    assert.equal(report.summaries.injection_rate, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("shared-notes gitignore mode toggles and survives baseline rewrites", async () => {
  const { ensureAgentifyGitignore, hasSharedNotesGitignore } = await import("../src/core/gitignore.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-share-"));
  try {
    const local = await ensureAgentifyGitignore(dir);
    assert.equal(local.shared, false);

    const shared = await ensureAgentifyGitignore(dir, { shared: true });
    assert.equal(shared.shared, true);
    const text = await fs.readFile(path.join(dir, ".gitignore"), "utf8");
    assert.ok(hasSharedNotesGitignore(text));
    assert.ok(text.includes(".agentify/context/*"));
    assert.ok(text.includes("agentify-session-analysis.html"));
    assert.ok(!text.includes("\n.agentify.yaml\n"));
    assert.ok(!text.includes("\n.claude/settings.json\n"));
    assert.ok(text.includes("plans/[0-9]"));
    assert.ok(!text.includes("\nCLAUDE.md\n"));
    assert.ok(!text.includes("\nAGENTS.md\n"));
    assert.ok(!text.includes("\n.agentify/\n"));

    // baseline rewrite without an explicit mode must preserve shared
    const preserved = await ensureAgentifyGitignore(dir);
    assert.equal(preserved.shared, true);

    const off = await ensureAgentifyGitignore(dir, { shared: false });
    assert.equal(off.shared, false);
    const after = await fs.readFile(path.join(dir, ".gitignore"), "utf8");
    assert.ok(!hasSharedNotesGitignore(after));
    assert.ok(after.includes(".agentify/"));
    assert.ok(after.includes("agentify-session-analysis.html"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("gitignore upgrades the legacy repo-shared policy header", async () => {
  const { ensureAgentifyGitignore } = await import("../src/core/gitignore.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-gitignore-upgrade-"));
  const legacyHeader = "# Local/runtime Agentify output. Commit .agentify.yaml, .agentignore, and .guardrails when you want repo-shared policy.";
  try {
    await fs.writeFile(path.join(dir, ".gitignore"), [
      "# >>> agentify generated artifacts",
      legacyHeader,
      ".agentify/",
      "custom-local-output/",
      "# <<< agentify generated artifacts",
      "",
    ].join("\n"));

    await ensureAgentifyGitignore(dir, { additionalPatterns: ["/.agentify.yaml"] });
    const text = await fs.readFile(path.join(dir, ".gitignore"), "utf8");

    assert.ok(!text.includes(legacyHeader));
    assert.ok(text.includes("# New Agentify-owned files stay local."));
    assert.ok(text.includes("/.agentify.yaml"));
    assert.ok(text.includes("custom-local-output/"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("buildEventFromHookPayload marks failed Bash commands with fail, exit, and err", () => {
  const failed = buildEventFromHookPayload("/repo", {
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
    tool_response: { exit_code: 1, stderr: "2 tests failed: retry.test.ts" },
  });
  assert.equal(failed.fail, true);
  assert.equal(failed.exit, 1);
  assert.match(failed.err, /retry\.test\.ts/);

  const viaSuccessFlag = buildEventFromHookPayload("/repo", {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "make build" },
    tool_response: { success: false, error: "missing target" },
  });
  assert.equal(viaSuccessFlag.fail, true);
  assert.match(viaSuccessFlag.err, /missing target/);

  const succeeded = buildEventFromHookPayload("/repo", {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
    tool_response: { exit_code: 0, stdout: "ok" },
  });
  assert.equal(succeeded.fail, undefined);

  // No response at all (older hook payloads) — still tracked, just no failure info.
  const noResponse = buildEventFromHookPayload("/repo", {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
  assert.equal(noResponse.fail, undefined);
});

// Fixture shaped exactly like the documented Claude Code PostToolUseFailure
// payload for a Bash command (code.claude.com/docs/en/hooks): a top-level
// `error` string whose first line is `Exit code N`, no `tool_response`.
test("buildEventFromHookPayload records a PostToolUseFailure Bash command as a failure (#391)", () => {
  const event = buildEventFromHookPayload("/repo", {
    session_id: "sessABCDEF",
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "Run test suite" },
    tool_use_id: "toolu_01ABC123",
    error: "Exit code 1\nError: Cannot find module 'express'",
    is_interrupt: false,
    duration_ms: 4187,
  });
  assert.equal(event.type, "cmd");
  assert.equal(event.cmd, "npm test");
  assert.equal(event.fail, true);
  assert.equal(event.exit, 1);
  assert.match(event.err, /Cannot find module/);
});

test("buildEventFromHookPayload treats a PostToolUseFailure with no exit line as a failure without an exit code", () => {
  const event = buildEventFromHookPayload("/repo", {
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "deploy" },
    error: "connection reset by peer",
  });
  assert.equal(event.fail, true);
  assert.equal(event.exit, undefined);
  assert.match(event.err, /connection reset/);
});

test("buildEventFromHookPayload redacts the PostToolUseFailure error snippet", () => {
  const event = buildEventFromHookPayload("/repo", {
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: { command: "curl https://api.example.com" },
    error: "Exit code 22\nrejected: OPENAI_TOKEN=sk-abcdefghijklmnop",
  });
  assert.equal(event.exit, 22);
  assert.ok(!event.err.includes("sk-abcdefghijklmnop"), `err leaked secret: ${event.err}`);
  assert.ok(event.err.includes("[REDACTED]"));
});

test("buildEventFromHookPayload drops interrupted commands and failed edits", () => {
  // An abort is not a genuine command failure, so nothing is recorded.
  assert.equal(
    buildEventFromHookPayload("/repo", {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "sleep 100" },
      error: "Command was interrupted",
      is_interrupt: true,
    }),
    null,
  );
  // A failed edit never changed the file, so it is not recorded as an edit.
  assert.equal(
    buildEventFromHookPayload("/repo", {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Edit",
      tool_input: { file_path: "/repo/src/a.js" },
      error: "String to replace not found",
    }),
    null,
  );
});

// Codex reports file edits as `apply_patch` with the patch body in
// `tool_input.command` and no `file_path` (docs: learn.chatgpt.com/docs/hooks).
test("buildEventsFromHookPayload records one edit per file in a Codex apply_patch (#405)", () => {
  const command = [
    "*** Begin Patch",
    "*** Add File: src/new.js",
    "+export const a = 1;",
    "*** Update File: src/old.js",
    "@@",
    "-const x = 1;",
    "+const x = 2;",
    "*** Delete File: src/gone.js",
    "*** End Patch",
  ].join("\n");
  const events = buildEventsFromHookPayload("/repo", {
    session_id: "codexsess",
    hook_event_name: "PostToolUse",
    tool_name: "apply_patch",
    tool_input: { command },
  });
  assert.equal(events.length, 3);
  assert.ok(events.every((event) => event.type === "edit"), "apply_patch must only ever produce edit events");
  assert.deepEqual(events.map((event) => event.path), ["src/new.js", "src/old.js", "src/gone.js"]);
  // The patch body is never stored — only paths.
  for (const event of events) {
    assert.equal(event.cmd, undefined);
    assert.ok(!JSON.stringify(event).includes("const x ="), "patch body leaked into the event");
  }
});

test("buildEventsFromHookPayload records a Codex apply_patch rename (source and move target) (#405)", () => {
  const command = [
    "*** Begin Patch",
    "*** Update File: src/a.js",
    "*** Move to: src/b.js",
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  const events = buildEventsFromHookPayload("/repo", {
    hook_event_name: "PostToolUse",
    tool_name: "apply_patch",
    tool_input: { command },
  });
  assert.deepEqual(events.map((event) => event.path), ["src/a.js", "src/b.js"]);
});

test("buildEventsFromHookPayload records nothing for a malformed or failed Codex patch (#405)", () => {
  // No envelope headers -> nothing recorded, and never a cmd event.
  assert.deepEqual(
    buildEventsFromHookPayload("/repo", {
      hook_event_name: "PostToolUse",
      tool_name: "apply_patch",
      tool_input: { command: "just some text, not a patch" },
    }),
    [],
  );
  // A failed apply_patch changed nothing.
  assert.deepEqual(
    buildEventsFromHookPayload("/repo", {
      hook_event_name: "PostToolUseFailure",
      tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Add File: x.js\n+a\n*** End Patch" },
      error: "patch did not apply",
    }),
    [],
  );
});

test("buildEventsFromHookPayload parses a Codex Edit/Write delivered as a patch body (#405)", () => {
  const events = buildEventsFromHookPayload("/repo", {
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { command: "*** Begin Patch\n*** Update File: src/edit.js\n@@\n-a\n+b\n*** End Patch" },
  });
  assert.deepEqual(events.map((event) => event.path), ["src/edit.js"]);
  // An Edit with neither file_path nor a patch body records nothing.
  assert.deepEqual(
    buildEventsFromHookPayload("/repo", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: {} }),
    [],
  );
});

test("parseApplyPatchFiles extracts header paths and dedupes", () => {
  assert.deepEqual(parseApplyPatchFiles("*** Add File: a.js\n*** Add File: a.js\n*** Delete File: b.js"), ["a.js", "b.js"]);
  assert.deepEqual(parseApplyPatchFiles("no headers here"), []);
});

test("trackEvent writes one event per file for a multi-file apply_patch (#405)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-patch-"));
  try {
    const command = "*** Begin Patch\n*** Add File: src/one.js\n+1\n*** Update File: src/two.js\n@@\n-a\n+b\n*** End Patch";
    const result = await trackEvent(dir, {
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "apply_patch",
      tool_input: { command },
    });
    assert.equal(result.tracked, true);
    assert.equal(result.events.length, 2);
    const paths = resolveContextPaths(dir);
    const lines = (await fs.readFile(paths.eventsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((event) => event.path), ["src/one.js", "src/two.js"]);
    assert.ok(lines.every((event) => event.type === "edit"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a PostToolUseFailure tracked in one session fires the precheck warning in a later session (#391)", async () => {
  const { precheckCommand, renderPrecheckWarning } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-failhook-"));
  try {
    // Session A: a real failing command, captured via the PostToolUseFailure hook.
    const tracked = await trackEvent(dir, {
      session_id: "alpha-session",
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      error: "Exit code 1\nError: Cannot find module 'express'",
      is_interrupt: false,
    });
    assert.equal(tracked.tracked, true);
    assert.equal(tracked.event.fail, true);

    // Same session: no warning (the failure is not cross-session).
    assert.equal(await precheckCommand(dir, {
      session_id: "alpha-session",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), null);

    // A later session: the repeat-failure guard fires.
    const warning = await precheckCommand(dir, {
      session_id: "bravo-session",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    assert.ok(warning);
    assert.match(renderPrecheckWarning(warning), /failed in a previous session/);
    assert.match(renderPrecheckWarning(warning), /Cannot find module/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("digest surfaces unresolved failures; a later success clears them", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-fail-"));
  try {
    const bash = (command, toolResponse, session = "s1") => trackEvent(dir, {
      session_id: session,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_response: toolResponse,
    });

    await bash("pnpm test", { exit_code: 1, stderr: "FAIL retry.test.ts" });
    await bash("make deploy", { exit_code: 2, stderr: "no credentials" });

    let snapshot = await loadContextSnapshot(dir);
    assert.equal(snapshot.summary.unresolvedFailures.length, 2);
    let digest = renderContextDigest(snapshot);
    assert.match(digest, /failed and were not retried successfully/);
    assert.match(digest, /pnpm test/);

    // Retry succeeds -> failure is resolved and drops out.
    await bash("pnpm test", { exit_code: 0, stdout: "all green" });
    snapshot = await loadContextSnapshot(dir);
    assert.deepEqual(snapshot.summary.unresolvedFailures.map((item) => item.cmd), ["make deploy"]);

    const status = await contextStatus(dir);
    assert.equal(status.unresolved_failures.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchContext surfaces related past failures", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-failmatch-"));
  try {
    await trackEvent(dir, {
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "docker compose up payment-gateway" },
      tool_response: { exit_code: 125, stderr: "port 8443 already allocated" },
    });
    const matches = await matchContext(dir, "start the payment gateway with docker compose", { sessionId: "s2" });
    assert.equal(matches.failures.length, 1);
    assert.match(matches.failures[0].failure.cmd, /payment-gateway/);

    const { renderMatchDigest } = await import("../src/core/ctx.js");
    const digest = renderMatchDigest(matches);
    assert.match(digest, /previously failed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("precheckCommand warns on cross-session repeats only, and dedupes per session", async () => {
  const { precheckCommand, renderPrecheckWarning } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-precheck-"));
  try {
    await trackEvent(dir, {
      session_id: "old-session",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "terraform apply" },
      tool_response: { exit_code: 1, stderr: "state lock held" },
    });

    const payload = (session) => ({
      session_id: session,
      tool_name: "Bash",
      tool_input: { command: "terraform apply" },
    });

    // Same session that saw the failure: no warning.
    assert.equal(await precheckCommand(dir, payload("old-session")), null);

    // New session: warned once, then deduped.
    const warning = await precheckCommand(dir, payload("new-session"));
    assert.ok(warning);
    assert.match(renderPrecheckWarning(warning), /failed in a previous session/);
    assert.match(renderPrecheckWarning(warning), /state lock held/);
    assert.equal(await precheckCommand(dir, payload("new-session")), null);

    // Unknown command: no warning.
    assert.equal(await precheckCommand(dir, {
      session_id: "new-session",
      tool_name: "Bash",
      tool_input: { command: "echo hello" },
    }), null);

    // After the command later succeeds, no more warnings anywhere.
    await trackEvent(dir, {
      session_id: "old-session",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "terraform apply" },
      tool_response: { exit_code: 0 },
    });
    assert.equal(await precheckCommand(dir, payload("third-session")), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("extractNotePathRefs finds repo-relative paths and ignores noise", async () => {
  const { extractNotePathRefs } = await import("../src/core/ctx.js");
  assert.deepEqual(
    extractNotePathRefs("idempotency key lives in src/pay/retry.ts, tests in src/pay/retry.test.ts."),
    ["src/pay/retry.ts", "src/pay/retry.test.ts"],
  );
  assert.deepEqual(extractNotePathRefs("see `docs/usage.md` (and lib/a-b/c_d.js)"), ["docs/usage.md", "lib/a-b/c_d.js"]);
  assert.deepEqual(extractNotePathRefs("plain words, no paths, version 1.2.3"), []);
  assert.deepEqual(extractNotePathRefs("https://example.com/a/b.html stays out"), []);
});

test("stale notes are flagged in the full digest and rejected from task injection", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-stale-"));
  try {
    await fs.mkdir(path.join(dir, "src/pay"), { recursive: true });
    await fs.writeFile(path.join(dir, "src/pay/retry.ts"), "export {}\n", "utf8");

    await addNote(dir, "payment retries idempotency key lives in src/pay/retry.ts");
    await addNote(dir, "payment gateway config moved to src/pay/gateway-old.ts recently");

    const snapshot = await loadContextSnapshot(dir);
    const fresh = snapshot.notes.find((note) => note.note.includes("retry.ts"));
    const stale = snapshot.notes.find((note) => note.note.includes("gateway-old.ts"));
    assert.equal(fresh.stale_refs, undefined);
    assert.deepEqual(stale.stale_refs, ["src/pay/gateway-old.ts"]);

    const digest = renderContextDigest(snapshot);
    assert.match(digest, /STALE\? references missing path\(s\): src\/pay\/gateway-old\.ts/);
    assert.ok(!/retry\.ts[^\n]*STALE/.test(digest), "fresh note must not be flagged");

    const { matchContext, renderMatchDigest } = await import("../src/core/ctx.js");
    const matches = await matchContext(dir, "update the payment gateway config", { sessionId: "sx" });
    const rendered = renderMatchDigest(matches);
    assert.equal(rendered, "");
    assert.equal(matches.stale_rejected, 1);

    const status = await contextStatus(dir);
    assert.equal(status.stale_note_count, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// The five real cases from issue #396, copied from the repo's own notes.jsonl
// (store lines flagged by the old detector), turned into fixtures. Only a
// reference whose parent directory still exists but whose file is gone is a
// confirmed-stale flag; version tiers, A/B file alternations, and error-string
// fragments whose leading directory is absent are not.
test("the stale detector flags only confirmed-missing refs across the five #396 cases", async () => {
  const { loadContextSnapshot: load } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-396-cases-"));
  try {
    // Real directory layout: docs/ exists (file removed), both harbor.js and
    // eval-report.js exist under src/core, and pages/ holds the migrate assets.
    await fs.mkdir(path.join(dir, "docs"), { recursive: true });
    await fs.writeFile(path.join(dir, "docs/usage.md"), "# usage\n", "utf8");
    await fs.mkdir(path.join(dir, "src/core"), { recursive: true });
    await fs.writeFile(path.join(dir, "src/core/harbor.js"), "export {}\n", "utf8");
    await fs.writeFile(path.join(dir, "src/core/eval-report.js"), "export {}\n", "utf8");
    await fs.mkdir(path.join(dir, "pages"), { recursive: true });
    await fs.writeFile(path.join(dir, "pages/migrate.html"), "<!doctype html>\n", "utf8");
    await fs.writeFile(path.join(dir, "pages/migrate.js"), "export {}\n", "utf8");

    // Case 1: roadmap tier numbers "2.2/2.4/2.5" — not a path.
    await addNote(dir, "REMAINING: store-ladder paid run needs go-ahead; then tier-2 2.2/2.4/2.5 and tier-3 (public benchmark, team memory).");
    // Case 2: two files that both exist, written as "fixed in harbor.js/eval-report.js".
    await addNote(dir, "TWO REAL DEFECTS found by review and fixed in harbor.js/eval-report.js: harbor exception read via .message.");
    // Case 3: an error-pattern fragment "npm install/bootstrap.sh" — no install/ dir.
    await addNote(dir, "zero-activity SETUP failures (SETUP_FAILURE_PATTERN: NetworkConnectionError/npm install/bootstrap.sh/etc) were graded as arm failures.");
    // Case 4: a temp file whose scratchpad/ directory no longer exists.
    await addNote(dir, "CRITICAL FREE DIAGNOSTIC (scratchpad/diagnose-retrieval.mjs): retrieval is NOT the weak link, the needle ranks #1-2.");
    // Case 5: a genuinely removed doc under an existing docs/ directory.
    await addNote(dir, "Added pages/migrate.html usage guide, pages/migrate.js clipboard enhancement, and docs/migrate-slack.md preview announcement.");

    const snapshot = await load(dir);
    const byText = (needle) => snapshot.notes.find((note) => note.note.includes(needle));

    assert.equal(byText("2.2/2.4/2.5").stale_refs, undefined, "version tiers not flagged");
    assert.equal(byText("harbor.js/eval-report.js").stale_refs, undefined, "both files exist (alternation)");
    assert.equal(byText("install/bootstrap.sh").stale_refs, undefined, "error fragment, no install/ dir");
    assert.equal(byText("diagnose-retrieval.mjs").stale_refs, undefined, "temp path, no scratchpad/ dir");
    assert.deepEqual(byText("migrate-slack.md").stale_refs, ["docs/migrate-slack.md"], "removed file under docs/ is flagged");

    // Exactly one of the five notes is flagged.
    const flagged = snapshot.notes.filter((note) => Array.isArray(note.stale_refs) && note.stale_refs.length > 0);
    assert.equal(flagged.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("extractNotePathRefs rejects version tiers but keeps slash-joined file tokens", async () => {
  const { extractNotePathRefs } = await import("../src/core/ctx.js");
  assert.deepEqual(extractNotePathRefs("then tier-2 2.2/2.4/2.5 and tier-3"), []);
  assert.deepEqual(extractNotePathRefs("fixed in harbor.js/eval-report.js: done"), ["harbor.js/eval-report.js"]);
  assert.deepEqual(extractNotePathRefs("npm install/bootstrap.sh/etc failed"), ["install/bootstrap.sh"]);
});

test("a superseded note is hidden from load and match but listable with --all", async () => {
  const { loadContextSnapshot: load, matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-supersede-"));
  try {
    const stale = await addNote(dir, "agentify serve is a hand-rolled legacy 2025-06-18 stdio server");
    const fresh = await addNote(dir, "agentify serve now uses the MCP SDK serveStdio helper", { supersedes: stale.record.id });
    assert.equal(fresh.record.supersedes, stale.record.id);

    // Default load injects only the live (superseding) note.
    const def = await load(dir);
    assert.deepEqual(def.notes.map((note) => note.note), ["agentify serve now uses the MCP SDK serveStdio helper"]);
    assert.equal(def.superseded.length, 1);
    assert.equal(def.superseded[0].superseded_by.id, fresh.record.id);

    // --all keeps the superseded note, marked with what superseded it.
    const all = await load(dir, { includeSuperseded: true });
    const hidden = all.notes.find((note) => note.id === stale.record.id);
    assert.ok(hidden, "superseded note present under --all");
    assert.equal(hidden.superseded_by.id, fresh.record.id);
    assert.match(renderContextDigest(all), /SUPERSEDED by #/);

    // ctx match never injects the superseded note and counts the skip.
    const matches = await matchContext(dir, "fix the legacy serve stdio server", { sessionId: "sup", recordInjection: false });
    assert.ok(!matches.notes.some((item) => item.note?.id === stale.record.id), "superseded note not injected");
    assert.ok(matches.superseded_skipped >= 1, "superseded skip counted");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a legacy note without a stored id can be superseded via its computed id", async () => {
  const { loadContextSnapshot: load, computeNoteId } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-supersede-legacy-"));
  try {
    const legacy = { ts: "2026-01-01T00:00:00.000Z", note: "old gateway lives in the legacy module" };
    const notesPath = resolveContextPaths(dir).notesPath;
    await fs.mkdir(path.dirname(notesPath), { recursive: true });
    await fs.writeFile(notesPath, `${JSON.stringify(legacy)}\n`, "utf8");

    const legacyId = computeNoteId(legacy);
    await addNote(dir, "gateway moved; the legacy module is gone", { supersedes: legacyId });

    const def = await load(dir);
    assert.deepEqual(def.notes.map((note) => note.note), ["gateway moved; the legacy module is gone"]);
    assert.equal(def.superseded.length, 1);
    assert.equal(def.superseded[0].note, legacy.note);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("superseding decisions drops them from ctx decisions unless --all", async () => {
  const { listDecisions } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-supersede-dec-"));
  try {
    const first = await addNote(dir, "chose polling over websockets because of proxy limits", { type: "decision" });
    await addNote(dir, "chose websockets over polling now that the proxy supports upgrade", { type: "decision", supersedes: first.record.id });

    const live = await listDecisions(dir, "");
    assert.deepEqual(live.decisions.map((d) => d.note), ["chose websockets over polling now that the proxy supports upgrade"]);

    const all = await listDecisions(dir, "", { includeSuperseded: true });
    assert.equal(all.decisions.length, 2);
    const superseded = all.decisions.find((d) => d.id === first.record.id);
    assert.ok(superseded.superseded_by, "superseded decision is marked under --all");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("supersede rejects an unknown or ambiguous id", async () => {
  const { computeNoteId } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-supersede-bad-"));
  try {
    await addNote(dir, "some note");
    await assert.rejects(() => addNote(dir, "x", { supersedes: "deadbeef" }), /No note found with id/);

    // Record enough notes that some single-hex-char id prefix is shared by at
    // least two (16 possible first chars, so > 16 notes guarantees a collision).
    const records = [];
    for (let i = 0; i < 24; i += 1) {
      records.push(await addNote(dir, `ambiguity probe note number ${i}`));
    }
    const counts = new Map();
    for (const r of records) {
      const first = computeNoteId(r.record)[0];
      counts.set(first, (counts.get(first) || 0) + 1);
    }
    const ambiguousPrefix = [...counts.entries()].find(([, n]) => n >= 2)[0];
    await assert.rejects(
      () => addNote(dir, "y", { supersedes: ambiguousPrefix }),
      /Ambiguous note id/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("BM25 matching stems plurals and ranks rare terms above common ones", async () => {
  const { matchSnapshotToPrompt } = await import("../src/core/ctx.js");

  // "retries" in the prompt must match "retry" in a note via stemming.
  const stemSnapshot = {
    notes: [{ ts: "t1", note: "payment retry idempotency key regenerated per attempt" }],
    sessionSummaries: [],
    summary: { hotFiles: [], unresolvedFailures: [] },
  };
  const stemmed = matchSnapshotToPrompt(stemSnapshot, "why do payment retries double charge");
  assert.equal(stemmed.notes.length, 1);

  // Every note mentions "webpack"; only one mentions the rare term "sourcemaps".
  // BM25 should rank the rare-term note first even though both match twice.
  const rankSnapshot = {
    notes: [
      { ts: "t1", note: "webpack build config tweaked for speed, cache enabled webpack" },
      { ts: "t2", note: "webpack sourcemaps broken in production build" },
      { ts: "t3", note: "webpack dev server port changed" },
    ],
    sessionSummaries: [],
    summary: { hotFiles: [], unresolvedFailures: [] },
  };
  const ranked = matchSnapshotToPrompt(rankSnapshot, "fix the webpack sourcemaps in the production build");
  assert.ok(ranked.notes.length >= 2);
  assert.match(ranked.notes[0].note.note, /sourcemaps/);
});

test("decision notes: typed storage, digest section, and queryable list", async () => {
  const { listDecisions } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-decisions-"));
  try {
    await assert.rejects(() => addNote(dir, "x", { type: "bogus" }), /Unknown note type/);

    await addNote(dir, "chose postgres over mongo because of transactional guarantees", { type: "decision" });
    await addNote(dir, "chose vitest over jest because of ESM support", { type: "decision" });
    await addNote(dir, "plain gotcha about the flaky CI runner");

    const snapshot = await loadContextSnapshot(dir);
    const digest = renderContextDigest(snapshot);
    assert.match(digest, /### Decisions on record/);
    assert.match(digest, /postgres over mongo/);
    // Plain note stays in the notes section, not decisions.
    const decisionsSection = digest.split("### Decisions on record")[1].split("###")[0];
    assert.ok(!decisionsSection.includes("flaky CI runner"));

    const all = await listDecisions(dir, "");
    assert.equal(all.decisions.length, 2);
    assert.equal(all.query, null);

    const matched = await listDecisions(dir, "why did we pick the database postgres");
    assert.equal(matched.decisions.length, 1);
    assert.match(matched.decisions[0].note, /postgres/);

    const none = await listDecisions(dir, "kubernetes ingress");
    assert.equal(none.decisions.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Callers cap a decisions list by taking the head, so the order of EQUAL-scoring
// matches decides which survive. A score-only sort is stable, which preserved
// append order and put the oldest tie first — so a broad topic hid newer,
// potentially superseding decisions behind older ones.
test("decision matches with equal relevance are ordered newest first", async () => {
  const { listDecisions } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-decision-ties-"));
  try {
    // Same wording each time, so every decision scores identically on the topic
    // below and ONLY the tie-break can order them.
    for (const n of [1, 2, 3]) {
      await addNote(dir, `chose the caching layer approach ${n} over the alternative because of latency`, { type: "decision" });
    }
    const matched = await listDecisions(dir, "caching layer approach alternative latency");
    assert.equal(matched.decisions.length, 3, "all three tie on this topic");
    assert.match(matched.decisions[0].note, /approach 3\b/, "newest tie ranks first");
    assert.match(matched.decisions[2].note, /approach 1\b/, "oldest tie ranks last");

    // An untargeted listing stays chronological (the renderer reverses it), so
    // the two surfaces are not in conflict.
    const all = await listDecisions(dir, "");
    assert.match(all.decisions[0].note, /approach 1\b/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("renderDecisions bounds output by count and character budget and reports truncation", async () => {
  const { renderDecisions } = await import("../src/core/ctx.js");
  const mk = (i, pad = 0) => ({
    ts: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
    type: "decision",
    note: `d${i} ${"x".repeat(pad)}`.trim(),
  });
  const bodyLines = (text) => text.split("\n").filter((line) => line.startsWith("- "));

  assert.equal(renderDecisions({ decisions: [], query: null }), "No decisions recorded yet.");
  assert.equal(renderDecisions({ decisions: [], query: "cache" }), 'No decisions recorded for "cache".');

  // Count cap on an untargeted listing: keeps the newest, drops the oldest,
  // renders chronologically, and reports the remainder.
  const listing = renderDecisions({ decisions: Array.from({ length: 8 }, (_, i) => mk(i)), query: null }, { limit: 5 });
  assert.equal(bodyLines(listing).length, 5);
  assert.match(listing, /and 3 more not shown; pass a topic to narrow\./);
  assert.match(listing, /\bd7\b/);
  assert.doesNotMatch(listing, /\bd0\b/);

  // Character budget binds before the (larger) count cap for long notes.
  const bounded = renderDecisions({ decisions: Array.from({ length: 5 }, (_, i) => mk(i, 100)), query: "x" }, { limit: 50, maxChars: 300 });
  assert.ok(bodyLines(bounded).length >= 1 && bodyLines(bounded).length < 5);
  assert.match(bounded, /more match; refine the topic to narrow\./);

  // A single decision larger than the whole budget is still shown, not dropped.
  const one = renderDecisions({ decisions: [mk(0, 1000)], query: null }, { limit: 50, maxChars: 10 });
  assert.equal(bodyLines(one).length, 1);

  // An oversized topic string is clipped in both the heading and the
  // empty-result message so the echoed query cannot itself flood the response.
  const longQuery = "q".repeat(500);
  const clippedMiss = renderDecisions({ decisions: [], query: longQuery });
  assert.ok(clippedMiss.length < 200, `empty-result message not clipped: ${clippedMiss.length}`);
  const clippedHit = renderDecisions({ decisions: [mk(0)], query: longQuery }, { limit: 5 });
  assert.ok(clippedHit.split("\n")[0].length < 200, "heading not clipped");
});

test("matchContext enforces the configured token budget on the rendered digest", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const { estimateContextTokens } = await import("../src/core/value-telemetry.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-budget-e2e-"));
  try {
    // Written directly with distinct timestamps: match keys are `note:<ts>`,
    // and a same-millisecond loop through addNote would collide them.
    const lines = [];
    for (let i = 0; i < 8; i += 1) {
      lines.push(JSON.stringify({
        ts: `2026-07-10T00:00:0${i}.000Z`,
        sid: "seed",
        note: `payment gateway retries detail ${i}: ${"idempotency keys and backoff windows matter here. ".repeat(6)}`,
      }));
    }
    const notesPath = resolveContextPaths(dir).notesPath;
    await fs.mkdir(path.dirname(notesPath), { recursive: true });
    await fs.writeFile(notesPath, `${lines.join("\n")}\n`);
    const config = { context: { maxInjectedTokens: 150 } };
    const result = await matchContext(dir, "fix the payment gateway retries", { sessionId: "budget-a", config });
    assert.ok(result.digest, "some context must be injected");
    assert.ok(estimateContextTokens(result.digest) <= 150, `rendered ${estimateContextTokens(result.digest)} tokens > 150`);
    assert.equal(result.budget.max_tokens, 150);
    assert.equal(result.policy.budget_source, "config");
    const overBudget = result.candidates.filter((item) => !item.selected && /over_budget|exceeds_total_budget/.test(item.reason));
    assert.ok(overBudget.length >= 1, "budget must have skipped at least one candidate");

    // Items skipped for budget were NOT recorded as seen: a follow-up prompt
    // with a bigger budget can still inject them.
    const wider = await matchContext(dir, "fix the payment gateway retries", { sessionId: "budget-a", config: { context: { maxInjectedTokens: 4000 } } });
    assert.ok(wider.notes.length >= overBudget.length, "budget-skipped notes must stay eligible");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchContext truncates an oversized decision with provenance instead of dropping it", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-truncate-"));
  try {
    await addNote(dir, `chose sharded checkout queues over a single worker because ${"throughput measurements showed saturation. ".repeat(30)}`, { type: "decision" });
    const result = await matchContext(dir, "scale the checkout queues worker throughput", {
      sessionId: "trunc-a",
      config: { context: { maxInjectedTokens: 120 } },
    });
    assert.equal(result.notes.length, 1);
    assert.match(result.digest, /\[truncated from \d+ chars\]/);
    const decision = result.candidates.find((item) => item.type === "decision");
    assert.equal(decision.truncated, true);
    assert.equal(decision.reason, "truncated_to_fit");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("zero-match prompts emit no dynamic context block and record nothing", async () => {
  const { matchContext, resolveContextPaths: paths } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-zero-"));
  try {
    await addNote(dir, "payment gateway retries live in retry.ts");
    const result = await matchContext(dir, "write a completely unrelated haiku", { sessionId: "zero-a" });
    assert.equal(result.digest, "");
    assert.equal(result.notes.length, 0);
    assert.equal(result.candidates.length, 0);
    assert.ok(typeof result.match_ms === "number");
    // No ledger, no telemetry: nothing was injected.
    await assert.rejects(() => fs.access(paths(dir).injectedPath));
    await assert.rejects(() => fs.access(paths(dir).valueEventsPath));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ctx explain shows the budget decision without mutating the ledger or telemetry", async () => {
  const { explainContext, matchContext, resolveContextPaths: paths } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-explain-"));
  try {
    await addNote(dir, "payment gateway retries use idempotency keys");
    await addNote(dir, "chose stripe over adyen because of test tooling", { type: "decision" });

    const explained = await explainContext(dir, {}, "improve the payment gateway retries");
    assert.equal(explained.command, "ctx explain");
    assert.equal(explained.policy.policy_version, "context-policy-v1");
    assert.equal(explained.policy.max_injected_tokens, 1200);
    assert.equal(explained.budget.source, "default");
    assert.ok(explained.candidates.length >= 1);
    for (const item of explained.candidates) {
      assert.ok(item.reason, "explain must justify every candidate");
      assert.ok(typeof item.tokens === "number");
    }
    assert.ok(explained.digest.includes("payment gateway retries"));

    // Nothing was recorded: no seen-ledger, no value telemetry...
    await assert.rejects(() => fs.access(paths(dir).injectedPath));
    await assert.rejects(() => fs.access(paths(dir).valueEventsPath));
    // ...and a real injection afterwards still sees everything as fresh.
    const real = await matchContext(dir, "improve the payment gateway retries", { sessionId: "exp-a" });
    assert.ok(real.notes.length >= 1);
    assert.equal(real.suppressed_as_seen, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matchContext telemetry carries budget, profile, and match latency fields", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const { readValueEvents } = await import("../src/core/value-telemetry.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-ctx-telemetry-"));
  try {
    await addNote(dir, "payment gateway retries use idempotency keys");
    await matchContext(dir, "harden the payment gateway retries", { sessionId: "tel-a", config: {}, env: { AGENTIFY_PROFILE: "cost" }, profile: undefined });
    const events = (await readValueEvents(dir)).filter((event) => event.type === "context_injection");
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.mode, "relevant");
    assert.equal(event.policy_version, "context-policy-v1");
    assert.equal(event.resolved_profile, "cost");
    assert.equal(event.profile_source, "env");
    assert.equal(event.budget.max_tokens, 1200);
    assert.ok(typeof event.match_ms === "number");
    assert.ok(event.budget.rendered_tokens <= event.budget.max_tokens);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("injectionGate skips a follow-up acknowledgement and records the saving", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const { readValueEvents } = await import("../src/core/value-telemetry.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-gate-ack-"));
  try {
    // Two unrelated notes so the acknowledgement follow-up matches a note that
    // was NOT already injected (and so is gated, not merely "seen").
    await addNote(dir, "work on the migration pipeline resume logic and nightly backfill");
    await addNote(dir, "continue the long-running export job carefully after a restart");
    // First prompt of the session is never gated: the migration note injects.
    const first = await matchContext(dir, "fix the migration pipeline resume backfill", { sessionId: "gate-ack" });
    assert.equal(first.gate.applied, false, "first prompt is never gated");
    assert.ok(first.notes.length >= 1, "first prompt injects the relevant note");

    // A one-word continuation follow-up that still lexically matches the export
    // note: the gate skips it entirely rather than injecting on every turn.
    const followup = await matchContext(dir, "continue", { sessionId: "gate-ack" });
    assert.equal(followup.gate.reason, "followup_prompt");
    assert.equal(followup.notes.length, 0, "an acknowledgement injects no context");
    assert.equal(followup.digest, "");

    const savings = (await readValueEvents(dir)).filter((event) => event.type === "token_savings" && event.feature === "injectionGate");
    assert.ok(savings.length >= 1, "a token_savings event is recorded for the gate");
    const event = savings[savings.length - 1];
    assert.equal(event.tokens_after, 0);
    assert.ok(event.tokens_before > 0, "baseline had injectable context");
    assert.equal(event.tokens_saved, event.tokens_before);
    assert.equal(event.detail.reason, "followup_prompt");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("injectionGate raises the bar on follow-up prompts but exempts strong decisions", async () => {
  const { matchContext, explainContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-gate-bar-"));
  try {
    // A richly-matching decision (safety-critical, strong lexical overlap) and
    // a weak note that only grazes the prompt within a long body of filler.
    await addNote(dir, "chose quantum flux capacitor calibration routine over the legacy one because recalibrate throughput doubled", { type: "decision" });
    const filler = "unrelated filler words scattered here and there across the body ".repeat(40);
    await addNote(dir, `quantum flux appears once here then ${filler}`);

    // First prompt primes the session (seq advances) and injects ONLY the
    // decision — it avoids "quantum"/"flux" so the weak note stays unseen and
    // can still be judged by the gate on the follow-up.
    await matchContext(dir, "improve the capacitor calibration throughput routine", { sessionId: "gate-bar" });

    // Follow-up substantive prompt: the weak (unseen) note is dropped by the
    // gate while the strongly-overlapping decision is exempt.
    const exp = await explainContext(dir, {}, "the quantum flux capacitor calibration recalibrate routine needs attention again now", { sessionId: "gate-bar" });
    assert.equal(exp.gate.enabled, true);
    const belowGate = exp.candidates.filter((candidate) => candidate.reason === "below_gate");
    assert.ok(belowGate.length >= 1, "the weak note is dropped below the gate");
    const decision = exp.candidates.find((candidate) => candidate.type === "decision");
    assert.notEqual(decision?.reason, "below_gate", "a strong decision is exempt from the gate");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("injectionGate is a no-op when disabled via AGENTIFY_TOKEN_SAVINGS", async () => {
  const { matchContext } = await import("../src/core/ctx.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-gate-off-"));
  const previous = process.env.AGENTIFY_TOKEN_SAVINGS;
  process.env.AGENTIFY_TOKEN_SAVINGS = "off";
  try {
    await addNote(dir, "auth token refresh uses rotating refresh tokens and a sliding expiry window");
    await matchContext(dir, "fix the auth token refresh flow", { sessionId: "gate-off" });
    const followup = await matchContext(dir, "yes, do it", { sessionId: "gate-off" });
    assert.equal(followup.gate.enabled, false);
    assert.equal(followup.gate.applied, false);
  } finally {
    if (previous === undefined) delete process.env.AGENTIFY_TOKEN_SAVINGS;
    else process.env.AGENTIFY_TOKEN_SAVINGS = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
