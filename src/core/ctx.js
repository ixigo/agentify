import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { resolveContextPolicy, selectWithinBudget } from "./ctx-budget.js";
import { ensureDir, exists, readText, relative, walkFiles } from "./fs.js";
import { getCurrentBranch, listTrackedFiles } from "./git.js";
import { acquireLock } from "./lock.js";
import { realpathIfPossible, resolveLocalAgentifyPaths, resolveSharedContextDir } from "./project-store.js";
import { redactSensitiveText } from "./redact.js";
import { isTokenSavingEnabled, recordTokenSavings } from "./token-savings.js";
import { estimateContextTokens, recordValueEvent } from "./value-telemetry.js";

const MAX_EVENT_LOG_BYTES = 512 * 1024;
const COMPACTED_EVENT_LINES = 1000;
const MAX_FIELD_LENGTH = 200;
const DEFAULT_DIGEST_EVENTS = 400;
const TRACKED_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

export function resolveContextPaths(root) {
  const agentifyPaths = resolveLocalAgentifyPaths(root);
  const contextRoot = path.join(agentifyPaths.runtimeRoot, "context");
  return {
    contextRoot,
    eventsPath: path.join(contextRoot, "events.jsonl"),
    // Diagnostic side-log for the ACP proxy's `compare` capture mode (#337): it
    // records what the proxy would capture WITHOUT touching events.jsonl, so it
    // can run safely alongside the hooks and feed the fidelity comparison.
    acpCapturePath: path.join(contextRoot, "acp-capture.jsonl"),
    notesPath: path.join(contextRoot, "notes.jsonl"),
    handoffDir: path.join(contextRoot, "handoffs"),
    pausedPath: path.join(contextRoot, "paused"),
    archiveDir: path.join(contextRoot, "archive"),
    injectedPath: path.join(contextRoot, "injected.json"),
    // Per-session prompt counter (injectionGate): lets per-prompt injection
    // tell a session's first prompt from its follow-ups without inspecting the
    // transcript. Same LRU bound as the injection ledger.
    promptSeqPath: path.join(contextRoot, "prompt-seq.json"),
    summariesPath: path.join(contextRoot, "summaries.jsonl"),
    summaryUsagePath: path.join(contextRoot, "summary-usage.jsonl"),
    valueEventsPath: path.join(contextRoot, "value-events.jsonl"),
  };
}

// Notes and decisions are repo-scoped: in a linked worktree they resolve to the
// MAIN worktree's store (same subproject path) so every checkout shares one set.
// Events, summaries, and handoffs stay per-checkout (resolveContextPaths).
// Outside a real working tree the shared dir is null and the local path is used,
// so non-git behaviour is unchanged.
// Returns { notesPath, lockRoot, local, samePath, isLinkedWorktree, localNotesPath }.
//   - local: not a git repo (notes stay in this directory's own store).
//   - samePath: the shared path IS this checkout's local path (main worktree /
//     subproject-in-main), so nothing migrates and clear behaves normally.
//   - isLinkedWorktree: shared notes live in a different checkout than this one.
//   - lockRoot scopes the append lock to the store that owns the file so parallel
//     worktrees serialize on the same lock.
async function resolveNotesTarget(root) {
  const local = resolveContextPaths(root);
  const shared = await resolveSharedContextDir(root);
  if (!shared) {
    return {
      notesPath: local.notesPath,
      lockRoot: path.resolve(root),
      local: true,
      samePath: true,
      isLinkedWorktree: false,
      localNotesPath: local.notesPath,
    };
  }
  const notesPath = path.join(shared.contextDir, "notes.jsonl");
  const samePath = (await realpathIfPossible(path.dirname(notesPath)))
    === (await realpathIfPossible(path.dirname(local.notesPath)));
  return {
    notesPath,
    lockRoot: shared.storeDir,
    local: false,
    samePath,
    isLinkedWorktree: !samePath,
    localNotesPath: local.notesPath,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Best-effort cross-store lock: parallel worktrees append the one shared
// notes.jsonl, so serialize on a lock scoped to the owning store. If it cannot be
// acquired we proceed anyway (O_APPEND keeps a single small line atomic), so a
// note is never lost to lock contention.
async function acquireNotesLock(lockRoot) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const acquired = await acquireLock(lockRoot, "notes-append").catch(() => null);
    if (acquired && acquired.acquired) {
      return acquired;
    }
    await sleep(20);
  }
  return null;
}

async function appendNoteLine(target, record) {
  const lock = await acquireNotesLock(target.lockRoot);
  try {
    await appendJsonLine(target.notesPath, record);
  } finally {
    if (lock) {
      await lock.release().catch(() => {});
    }
  }
}

// One-off, idempotent migration: when a linked worktree still has its own local
// notes.jsonl (from before notes were repo-scoped), merge those lines into the
// shared store de-duplicated and rename the local file to notes.jsonl.migrated so
// nothing is lost and the merge never runs again. Runs cheaply on first read: in
// the common case (no local file, or the main checkout where samePath is true) it
// does a single stat and returns. The rename happens ONLY after a successful
// merge, so a failed append leaves the local file untouched for a later retry.
async function migrateLocalNotesIfNeeded(root, preresolved = null) {
  const target = preresolved || await resolveNotesTarget(root);
  if (target.local || target.samePath) {
    return;
  }
  if (!(await exists(target.localNotesPath))) {
    return;
  }
  const localLines = (await readText(target.localNotesPath)).split(/\r?\n/).filter((line) => line.trim().length > 0);
  let merged = false;
  if (localLines.length === 0) {
    merged = true;
  } else {
    const lock = await acquireNotesLock(target.lockRoot);
    try {
      const existing = (await exists(target.notesPath))
        ? (await readText(target.notesPath)).split(/\r?\n/).filter((line) => line.trim().length > 0)
        : [];
      const seen = new Set(existing);
      const additions = localLines.filter((line) => !seen.has(line));
      if (additions.length > 0) {
        await ensureDir(path.dirname(target.notesPath));
        await fs.appendFile(target.notesPath, `${additions.join("\n")}\n`, "utf8");
      }
      merged = true;
    } catch {
      merged = false;
    } finally {
      if (lock) {
        await lock.release().catch(() => {});
      }
    }
  }
  if (merged) {
    await fs.rename(target.localNotesPath, `${target.localNotesPath}.migrated`).catch(() => {});
  }
}

export async function isContextPaused(root, env = process.env) {
  if (String(env.AGENTIFY_CTX || "").toLowerCase() === "off") {
    return true;
  }
  return exists(resolveContextPaths(root).pausedPath);
}

export async function pauseContext(root) {
  const paths = resolveContextPaths(root);
  await ensureDir(paths.contextRoot);
  await fs.writeFile(paths.pausedPath, new Date().toISOString(), "utf8");
  return { command: "ctx pause", paused: true, marker: paths.pausedPath };
}

export async function resumeContext(root) {
  const paths = resolveContextPaths(root);
  let wasPaused = false;
  try {
    await fs.unlink(paths.pausedPath);
    wasPaused = true;
  } catch {
    wasPaused = false;
  }
  return { command: "ctx resume", paused: false, was_paused: wasPaused };
}

export async function clearContext(root, options = {}) {
  const paths = resolveContextPaths(root);
  const notesTarget = await resolveNotesTarget(root);
  // In a linked worktree the notes are repo-scoped and shared, and this
  // worktree's archive dir is deleted with the worktree — so clearing them here
  // would wipe (and strand) the whole repo's notes. Clear only per-checkout data;
  // shared notes are cleared from the main worktree.
  const clearNotes = !notesTarget.isLinkedWorktree;
  const sharedNotesPreserved = notesTarget.isLinkedWorktree;

  const files = [
    ["events.jsonl", paths.eventsPath],
    ["acp-capture.jsonl", paths.acpCapturePath],
    ...(clearNotes ? [["notes.jsonl", notesTarget.notesPath]] : []),
    ["summaries.jsonl", paths.summariesPath],
    ["summary-usage.jsonl", paths.summaryUsagePath],
    ["value-events.jsonl", paths.valueEventsPath],
  ];

  const archived = [];
  if (options.archive !== false) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const targetDir = path.join(paths.archiveDir, stamp);
    for (const [label, sourcePath] of files) {
      if (await exists(sourcePath)) {
        await ensureDir(targetDir);
        await fs.rename(sourcePath, path.join(targetDir, label));
        archived.push(relative(root, path.join(targetDir, label)));
      }
    }
  } else {
    for (const [, sourcePath] of files) {
      await fs.rm(sourcePath, { force: true });
    }
  }
  await fs.rm(paths.injectedPath, { force: true });
  return {
    command: "ctx clear",
    archived,
    archive_dir: archived.length > 0 ? paths.archiveDir : null,
    shared_notes_preserved: sharedNotesPreserved,
  };
}

function clip(value, max = MAX_FIELD_LENGTH) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function shortSessionId(value) {
  const text = String(value || "").trim();
  return text ? text.slice(0, 8) : "unknown";
}

const COMMAND_SEGMENT_SPLIT = /\s*(?:\|\||&&|;|\|)\s*/;
const ENV_ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPER_TOKENS = new Set(["sudo"]);

// A deterministic, whitespace/argument-insensitive fingerprint of a shell
// command: the binary basename + first subcommand + the sorted set of flag
// NAMES (values dropped). Only the first pipeline/boolean segment is used, so
// `foo bar | grep x` and `foo bar | grep y` share a signature. Env-var prefixes
// (FOO=bar) and `sudo` are stripped. Exported for tests.
export function normalizeCommandSignature(command) {
  const segments = String(command ?? "")
    .split(COMMAND_SEGMENT_SPLIT)
    .filter((segment) => segment.trim().length > 0);
  const first = (segments[0] || "").trim();
  if (!first) {
    return "";
  }
  // Signatures are computed over the REDACTED command (review: a signature
  // derived from the raw text stored `curl https://user:secret@host` secrets
  // verbatim in events.jsonl and ledger keys while `cmd` was redacted).
  // Precheck normalizes the incoming command through this same function, so
  // both sides redact identically and matching is unaffected.
  let tokens = redactSensitiveText(first).split(/\s+/).filter(Boolean);
  while (tokens.length > 0 && (ENV_ASSIGNMENT_TOKEN.test(tokens[0]) || COMMAND_WRAPPER_TOKENS.has(tokens[0]))) {
    tokens = tokens.slice(1);
  }
  if (tokens.length === 0) {
    return "";
  }
  const bin = tokens[0].split("/").pop();
  let subcommand = "";
  const flags = new Set();
  let ambiguousSubcommand = false;
  let previousWasBareFlag = false;
  for (const token of tokens.slice(1)) {
    if (token.startsWith("-")) {
      // Flag name only: `--budget=5` -> `--budget`; a bare `-` is ignored.
      const name = token.split("=")[0];
      if (name.length > 1) {
        flags.add(name);
      }
      previousWasBareFlag = !token.includes("=");
    } else if (!subcommand && !previousWasBareFlag) {
      // First non-flag token is the subcommand.
      subcommand = token;
      previousWasBareFlag = false;
    } else {
      if (!subcommand && previousWasBareFlag) {
        // This token follows a bare flag before any subcommand was found: it
        // could be the flag's VALUE or the subcommand itself (`npm --silent
        // test` vs `git -C /repo status` parse identically without per-tool
        // flag specs) — the whole signature is ambiguous.
        ambiguousSubcommand = true;
      }
      previousWasBareFlag = false;
    }
  }
  // Ambiguity is fail-safe (PR #373 review): a warning about an unrelated
  // command is worse than no warning, so an ambiguous command opts out of
  // the signature tier entirely (exact-match precheck still covers it).
  if (ambiguousSubcommand) {
    return "";
  }
  const parts = [bin];
  if (subcommand) {
    parts.push(subcommand);
  }
  return [...parts, ...[...flags].sort()].join(" ");
}

// Whether the raw command chains more than one pipeline/boolean segment; the
// signature only reflects the first, so we record this on the stored event.
function commandHasMultipleSegments(command) {
  return String(command ?? "")
    .split(COMMAND_SEGMENT_SPLIT)
    .filter((segment) => segment.trim().length > 0)
    .length > 1;
}

async function appendJsonLine(targetPath, record) {
  await ensureDir(path.dirname(targetPath));
  await fs.appendFile(targetPath, `${JSON.stringify(record)}\n`, "utf8");
}

async function readJsonLines(targetPath) {
  if (!(await exists(targetPath))) {
    return [];
  }
  const raw = await readText(targetPath);
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      // Valid JSON that is not an object (null, numbers, arrays) would blow
      // up downstream field access; skip it like a corrupt line.
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    } catch {
      // Skip corrupt lines rather than failing hook execution.
    }
  }
  return records;
}

async function compactEventLogIfNeeded(eventsPath) {
  let stat;
  try {
    stat = await fs.stat(eventsPath);
  } catch {
    return false;
  }
  if (stat.size <= MAX_EVENT_LOG_BYTES) {
    return false;
  }
  const records = await readJsonLines(eventsPath);
  const kept = records.slice(-COMPACTED_EVENT_LINES);
  const payload = kept.map((record) => JSON.stringify(record)).join("\n");
  await fs.writeFile(eventsPath, payload ? `${payload}\n` : "", "utf8");
  return true;
}

export function detectCommandFailure(toolResponse) {
  const response = toolResponse && typeof toolResponse === "object" && !Array.isArray(toolResponse) ? toolResponse : null;
  if (!response) {
    return null;
  }
  const exitCode = [response.exit_code, response.exitCode, response.code].find((value) => typeof value === "number");
  const failed = response.success === false
    || response.is_error === true
    || response.isError === true
    || (typeof exitCode === "number" && exitCode !== 0);
  if (!failed) {
    return null;
  }
  const snippet = String(response.stderr || response.error || response.stdout || "").trim();
  return { exitCode: typeof exitCode === "number" ? exitCode : null, snippet };
}

// Claude Code fires `PostToolUseFailure` (not `PostToolUse`) for a tool call
// that failed, and its payload carries a top-level `error` STRING rather than a
// structured `tool_response`. For Bash the documented format is a first line
// `Exit code N` followed by the command's combined stdout/stderr as one block,
// so the exit code is recovered from that first line and the rest becomes the
// snippet. A failure with no parseable exit line still counts as a failure; the
// exit code is simply omitted.
export function parseFailureError(errorText) {
  const text = String(errorText || "");
  const trimmed = text.trim();
  if (!trimmed) {
    return { exitCode: null, snippet: "" };
  }
  const [firstLine, ...rest] = text.split(/\r?\n/);
  const match = /^\s*Exit code (\d+)\b/i.exec(firstLine);
  if (match) {
    return { exitCode: Number(match[1]), snippet: rest.join("\n").trim() };
  }
  return { exitCode: null, snippet: trimmed };
}

// Codex delivers file edits through `apply_patch` (and sometimes `Edit`/`Write`)
// as patch text in `tool_input.command` — there is no `file_path`. We record one
// edit event per file named in the patch envelope headers and NEVER store the
// patch body, only the paths. A rename yields both the `Update File` source and
// the `Move to` target. (Docs: learn.chatgpt.com/docs/hooks.)
const APPLY_PATCH_FILE_HEADER = /^\*\*\*\s+(?:Add|Update|Delete) File:\s*(.+?)\s*$/;
const APPLY_PATCH_MOVE_HEADER = /^\*\*\*\s+Move to:\s*(.+?)\s*$/;

export function parseApplyPatchFiles(command) {
  const files = [];
  const seen = new Set();
  for (const line of String(command ?? "").split(/\r?\n/)) {
    const match = APPLY_PATCH_FILE_HEADER.exec(line) || APPLY_PATCH_MOVE_HEADER.exec(line);
    if (!match) {
      continue;
    }
    const file = match[1].trim();
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

function editEventFor(base, root, filePath) {
  return { ...base, type: "edit", path: relative(root, path.resolve(root, String(filePath))) };
}

// Returns every event a single hook payload should produce (0, 1, or — for a
// multi-file `apply_patch` — several). `buildEventFromHookPayload` wraps this for
// callers that only ever expect one event.
export function buildEventsFromHookPayload(root, payload) {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const base = {
    ts: new Date().toISOString(),
    sid: shortSessionId(payload.session_id),
  };

  const hookEvent = String(payload.hook_event_name || "");
  if (hookEvent === "SessionEnd") {
    return [{ ...base, type: "session_end", reason: clip(payload.reason || "", 60) }];
  }

  // Claude Code's `PostToolUse` fires only when a tool call SUCCEEDS; a failing
  // call fires `PostToolUseFailure` instead, which is why the failure record
  // never used to be written under Claude Code (#391). Both are handled here so
  // successes and failures flow through the same event shape.
  const isFailureEvent = hookEvent === "PostToolUseFailure";
  if (hookEvent !== "PostToolUse" && !isFailureEvent) {
    return [];
  }

  const toolName = String(payload.tool_name || "");
  const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};

  // File-editing tools: Claude's Write/Edit/MultiEdit/NotebookEdit (an explicit
  // `file_path`/`notebook_path`) and Codex's `apply_patch` (and Edit/Write that
  // arrive with a patch body in `tool_input.command`). `apply_patch` is resolved
  // here and can never fall through to the Bash branch, so it is never recorded
  // as a shell command.
  if (toolName === "apply_patch" || TRACKED_EDIT_TOOLS.has(toolName)) {
    // A failed edit never changed the file(s), so nothing is recorded.
    if (isFailureEvent) {
      return [];
    }
    const filePath = toolInput.file_path || toolInput.notebook_path;
    if (filePath) {
      return [editEventFor(base, root, filePath)];
    }
    // Codex patch form: record a path per envelope header. A body with no file
    // header (a malformed patch, or plain text) records nothing, and the patch
    // body itself is never stored.
    if (typeof toolInput.command === "string") {
      return parseApplyPatchFiles(toolInput.command).map((file) => editEventFor(base, root, file));
    }
    return [];
  }

  if (toolName === "Bash") {
    if (!toolInput.command) {
      return [];
    }
    let failure;
    if (isFailureEvent) {
      // A user abort/interrupt is not a genuine command failure (the command's
      // own exit status never decided the outcome), so it is dropped entirely
      // rather than recorded — a plain cmd event would misreport it as success,
      // and a failure event would fire the repeat-failure precheck on a command
      // that was never actually run to completion.
      if (payload.is_interrupt === true) {
        return [];
      }
      failure = parseFailureError(payload.error);
    } else {
      // Best-effort failure detection on the success event. Claude Code only
      // fires PostToolUse on success (so this is a no-op there), but Codex also
      // runs PostToolUse after a command exits non-zero. The Codex docs do NOT
      // document `tool_response`'s fields for Bash, so we deliberately do not
      // guess field names: detectCommandFailure fires only when the fields it
      // already knows are present, and a missed Codex failure simply records a
      // plain command.
      failure = detectCommandFailure(payload.tool_response);
    }
    const signature = normalizeCommandSignature(toolInput.command);
    return [{
      ...base,
      type: "cmd",
      cmd: clip(redactSensitiveText(toolInput.command)),
      ...(signature ? { sig: signature } : {}),
      ...(commandHasMultipleSegments(toolInput.command) ? { multi: true } : {}),
      ...(toolInput.description ? { desc: clip(redactSensitiveText(toolInput.description), 100) } : {}),
      ...(failure
        ? {
          fail: true,
          ...(failure.exitCode !== null ? { exit: failure.exitCode } : {}),
          ...(failure.snippet ? { err: clip(redactSensitiveText(failure.snippet)) } : {}),
        }
        : {}),
    }];
  }

  return [];
}

export function buildEventFromHookPayload(root, payload) {
  const events = buildEventsFromHookPayload(root, payload);
  return events.length > 0 ? events[0] : null;
}

export async function trackEvent(root, payload) {
  if (await isContextPaused(root)) {
    return { tracked: false, event: null, events: [], paused: true };
  }
  // A single payload may yield several events (a multi-file `apply_patch`), so
  // each is appended; `event` stays the first for back-compatible callers.
  const events = buildEventsFromHookPayload(root, payload);
  if (events.length === 0) {
    return { tracked: false, event: null, events: [] };
  }
  const paths = resolveContextPaths(root);
  for (const event of events) {
    await appendJsonLine(paths.eventsPath, event);
  }
  const compacted = await compactEventLogIfNeeded(paths.eventsPath);
  return { tracked: true, event: events[0], events, compacted };
}

// Record an event captured from the proxied ACP stream (#337) through the SAME
// events schema and write path the hooks use — buildEventFromHookPayload does
// the edit/cmd shaping, path-relativizing, command redaction, and failure
// detection, so redaction is applied before anything is written and there is no
// second storage format. Captured events are tagged `src: "acp"` (and, where the
// effect was only inferred from an opaque wrapper, `confidence: "inferred"`) so
// they are distinguishable from hook events for the fidelity comparison.
//
// Crucially this path checks the pause marker itself: `addNote` historically
// ignored pause, so routing capture through a pause-aware writer is what makes
// `agentify ctx pause` genuinely suppress proxy capture. `sink: "compare"`
// diverts the write to the diagnostic side-log instead of events.jsonl.
export async function recordCapturedEvent(root, payload, options = {}) {
  if (await isContextPaused(root, options.env || process.env)) {
    return null;
  }
  const event = buildEventFromHookPayload(root, payload);
  if (!event) {
    return null;
  }
  // Privacy backstop: never record a file outside the launch repo, however the
  // session was scoped (a session/new may add workspace roots beyond cwd). The
  // path here is already repo-relative; if its first segment is ".." (or it is
  // absolute) it points outside the repo, so drop it rather than write a
  // `../other-repo/...` edit. A leading segment like "..config" is a real
  // in-repo file and must NOT be rejected.
  if (event.type === "edit" && (event.path.split(/[/\\]/)[0] === ".." || path.isAbsolute(event.path))) {
    return null;
  }
  event.src = "acp";
  if (String(options.confidence || "observed") === "inferred") {
    event.confidence = "inferred";
  }
  const paths = resolveContextPaths(root);
  const targetPath = options.sink === "compare" ? paths.acpCapturePath : paths.eventsPath;
  await appendJsonLine(targetPath, event);
  await compactEventLogIfNeeded(targetPath);
  return event;
}

// Generic NDJSON ingest (`agentify ctx push`): lets an unsupported harness feed
// events in without a hook or the ACP proxy. Each line is validated at this
// trust boundary, reshaped into a synthetic hook payload, and routed through the
// SAME event-shaping path the hooks use (buildEventsFromHookPayload), so
// redaction, command clipping, 8-char sid derivation and signatures apply
// identically — there is no second storage format.
const MAX_PUSH_LINE_BYTES = 64 * 1024;
const PUSH_EVENT_TYPES = new Set(["edit", "cmd", "session_end"]);

// A free-form source name ("codex", "my-harness") reduced to a short slug so the
// `src` tag can never carry control characters or balloon the event line.
function sanitizePushSource(value) {
  const text = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return text ? text.slice(0, 32) : "push";
}

// Validate one parsed push object and reshape it into a hook payload. Returns
// `{ payload }` on success or `{ error }` with a human reason — never throws, so
// one bad line can't sink the batch.
function pushObjectToHookPayload(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { error: "not a JSON object" };
  }
  if (!PUSH_EVENT_TYPES.has(obj.type)) {
    return { error: `unknown type ${JSON.stringify(obj.type)}` };
  }
  if (typeof obj.session_id !== "string" || !obj.session_id.trim()) {
    return { error: "missing session_id" };
  }
  if (obj.ts !== undefined && (typeof obj.ts !== "string" || Number.isNaN(Date.parse(obj.ts)))) {
    return { error: "invalid ts" };
  }
  if (obj.type === "edit") {
    if (typeof obj.file !== "string" || !obj.file.trim()) {
      return { error: "edit requires file" };
    }
    return { payload: { session_id: obj.session_id, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: obj.file } } };
  }
  if (obj.type === "cmd") {
    if (typeof obj.command !== "string" || !obj.command.trim()) {
      return { error: "cmd requires command" };
    }
    const payload = { session_id: obj.session_id, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: obj.command } };
    if (typeof obj.exit_code === "number" && obj.exit_code !== 0) {
      payload.tool_response = { exit_code: obj.exit_code };
    }
    return { payload };
  }
  // session_end
  return { payload: { session_id: obj.session_id, hook_event_name: "SessionEnd", reason: typeof obj.reason === "string" ? obj.reason : "" } };
}

export async function pushEvents(root, input, options = {}) {
  if (await isContextPaused(root, options.env || process.env)) {
    return { pushed: 0, rejected: 0, rejections: [], events: [], paused: true };
  }
  const src = sanitizePushSource(options.source);
  const paths = resolveContextPaths(root);
  const rejections = [];
  const events = [];
  const seen = new Set();
  const lines = String(input ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) {
      continue;
    }
    const lineNumber = i + 1;
    if (Buffer.byteLength(raw, "utf8") > MAX_PUSH_LINE_BYTES) {
      rejections.push({ line: lineNumber, reason: `line exceeds ${MAX_PUSH_LINE_BYTES} bytes` });
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      rejections.push({ line: lineNumber, reason: "invalid JSON" });
      continue;
    }
    const shaped = pushObjectToHookPayload(obj);
    if (shaped.error) {
      rejections.push({ line: lineNumber, reason: shaped.error });
      continue;
    }
    const built = buildEventsFromHookPayload(root, shaped.payload);
    if (built.length === 0) {
      rejections.push({ line: lineNumber, reason: "produced no event" });
      continue;
    }
    // Push input is untrusted like ACP capture: never record paths outside the repo.
    if (built.some((event) => event.type === "edit" && (event.path.split(/[/\\]/)[0] === ".." || path.isAbsolute(event.path)))) {
      rejections.push({ line: lineNumber, reason: "edit path outside repo" });
      continue;
    }
    for (const event of built) {
      // Honor the caller's timestamp when given (so a replay stays idempotent);
      // otherwise keep the shaping path's generated one.
      if (typeof obj.ts === "string") {
        event.ts = obj.ts;
      }
      event.src = src;
      // Natural key = ts + sid + type + file/command. Dedupe is batch-local only
      // (no whole-store scan): skip a line that exactly repeats an earlier one in
      // this same push. shortcut: within-batch only; a replay that overlaps an
      // older push can re-append — add a store scan if cross-batch idempotency is
      // needed.
      const key = `${event.ts}\u0000${event.sid}\u0000${event.type}\u0000${event.path || event.cmd || ""}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      events.push(event);
    }
  }
  for (const event of events) {
    await appendJsonLine(paths.eventsPath, event);
  }
  if (events.length > 0) {
    await compactEventLogIfNeeded(paths.eventsPath);
  }
  return { pushed: events.length, rejected: rejections.length, rejections, events };
}

// Read the two event sources the fidelity comparison contrasts: events written
// by the hooks (events.jsonl entries NOT tagged src:"acp") and events captured
// by the proxy (the compare side-log, plus any src:"acp" events an `all`-mode
// run wrote into the main store).
export async function readCaptureComparison(root) {
  const paths = resolveContextPaths(root);
  const mainEvents = await readJsonLines(paths.eventsPath);
  const proxyFromLog = await readJsonLines(paths.acpCapturePath);
  return {
    hookEvents: mainEvents.filter((event) => event.src !== "acp"),
    proxyEvents: [...proxyFromLog, ...mainEvents.filter((event) => event.src === "acp")],
  };
}

export const NOTE_TYPES = ["note", "decision"];
const NOTE_ID_LENGTH = 8;

// A note's stable, addressable id: a short content hash of its timestamp and
// text. Deterministic so a legacy note stored before ids existed gets the SAME
// handle computed at read time as a new note gets stored — one scheme covers
// both, and a `--supersedes <id>` recorded against either always resolves.
// Including the timestamp disambiguates two notes with identical text.
export function computeNoteId(record) {
  return createHash("sha256")
    .update(`${record?.ts || ""}\n${record?.note || ""}`)
    .digest("hex")
    .slice(0, NOTE_ID_LENGTH);
}

// Prefer a stored id (new notes), fall back to the deterministic hash (legacy
// notes and the migration test's hand-written lines). The two are equal for new
// notes, so supersession resolves consistently either way.
export function noteIdOf(record) {
  return record?.id || computeNoteId(record);
}

// Resolve a user- or tool-supplied id (possibly an unambiguous prefix of the
// shown id) to a canonical full note id, so the stored `supersedes` value is
// always exact and later matching needs no prefix logic. Throws on a miss or an
// ambiguous prefix rather than silently superseding the wrong (or no) note.
function resolveNoteReference(notes, reference) {
  // Tags a user-input error so the CLI can report it as one clean line rather
  // than a stack trace, without swallowing unrelated (programmer) errors.
  const fail = (message) => {
    const err = new Error(message);
    err.supersedesError = true;
    return err;
  };
  const ref = String(reference || "").trim().replace(/^#/, "");
  if (!ref) {
    throw fail("--supersedes requires a note id");
  }
  const ids = notes.map((note) => noteIdOf(note));
  if (ids.includes(ref)) {
    return ref;
  }
  const matches = [...new Set(ids.filter((id) => id.startsWith(ref)))];
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length === 0) {
    throw fail(`No note found with id "${reference}". Run \`agentify ctx load --all\` to list note ids.`);
  }
  throw fail(`Ambiguous note id "${reference}" matches ${matches.length}: ${matches.join(", ")}. Use more characters.`);
}

// Attach each note's id and, for a note that a LATER appended record supersedes,
// a `superseded_by` handle ({ id, ts }). Supersession is scanned across the full
// record set (callers pass every note) so a note is correctly hidden even when
// its superseding record falls outside a windowed slice. Returns new objects;
// input records are never mutated.
export function withNoteIdentity(allNotes) {
  const supersededBy = new Map();
  for (const note of allNotes) {
    if (note?.supersedes) {
      supersededBy.set(String(note.supersedes), { id: noteIdOf(note), ts: note.ts || null });
    }
  }
  return allNotes.map((note) => {
    const id = noteIdOf(note);
    const by = supersededBy.get(id);
    return by ? { ...note, id, superseded_by: by } : { ...note, id };
  });
}

// Split identity-tagged notes into live and superseded. `includeSuperseded`
// keeps the superseded ones in `live` (still tagged) for `--all` listings.
function partitionSuperseded(notesWithIdentity, includeSuperseded = false) {
  const live = [];
  const superseded = [];
  for (const note of notesWithIdentity) {
    if (note.superseded_by) {
      superseded.push(note);
      if (includeSuperseded) {
        live.push(note);
      }
    } else {
      live.push(note);
    }
  }
  return { live, superseded };
}

export async function addNote(root, text, options = {}) {
  const note = String(text || "").trim();
  if (!note) {
    throw new Error("ctx note requires non-empty text");
  }
  const type = String(options.type || "note").trim().toLowerCase();
  if (!NOTE_TYPES.includes(type)) {
    throw new Error(`Unknown note type "${options.type}". Supported: ${NOTE_TYPES.join(", ")}`);
  }
  const target = await resolveNotesTarget(root);
  await migrateLocalNotesIfNeeded(root, target);
  // Resolve --supersedes against the shared store before writing, so an unknown
  // or ambiguous id fails loudly and the stored handle is always canonical.
  let supersedes = null;
  if (options.supersedes) {
    const existing = await readJsonLines(target.notesPath);
    supersedes = resolveNoteReference(existing, options.supersedes);
  }
  // Record the originating branch so a note's provenance survives being pooled
  // across worktrees; "nogit"/"HEAD" are not real branches, so they are dropped.
  const branch = await getCurrentBranch(root).catch(() => null);
  const ts = new Date().toISOString();
  const storedNote = note.length > 2000 ? `${note.slice(0, 1999)}…` : note;
  const record = {
    ts,
    sid: shortSessionId(options.session || process.env.CLAUDE_SESSION_ID || ""),
    ...(type !== "note" ? { type } : {}),
    ...(branch && branch !== "nogit" && branch !== "HEAD" ? { branch } : {}),
    note: storedNote,
    id: computeNoteId({ ts, note: storedNote }),
    ...(supersedes ? { supersedes } : {}),
  };
  await appendNoteLine(target, record);
  return { path: target.notesPath, record };
}

export async function listDecisions(root, query, options = {}) {
  const target = await resolveNotesTarget(root);
  await migrateLocalNotesIfNeeded(root, target);
  // Identity + supersession is computed over EVERY note (a note may supersede a
  // decision), then decisions are filtered. Superseded decisions are dropped from
  // the live list unless includeSuperseded (ctx decisions --all), where they stay
  // tagged with superseded_by so the surface can mark them.
  const notes = withNoteIdentity(await readJsonLines(target.notesPath));
  const { live } = partitionSuperseded(notes, options.includeSuperseded === true);
  const rawDecisions = live.filter((note) => note.type === "decision");
  const decisions = options.verifyNotes === false ? rawDecisions : await annotateNoteStaleness(root, rawDecisions);

  const trimmedQuery = String(query || "").trim();
  if (!trimmedQuery) {
    return { decisions, query: null };
  }

  const promptTokens = tokenizeForMatch(trimmedQuery);
  const docs = decisions.map((decision, position) => ({ decision, position, counts: termCounts(decision.note) }));
  const index = buildBm25Index(docs.map((doc) => doc.counts));
  const matched = [];
  for (const doc of docs) {
    const { score, matched: matchedTerms } = bm25Match(promptTokens, doc.counts, index);
    if (matchedTerms.length >= 1) {
      matched.push({ decision: doc.decision, position: doc.position, score });
    }
  }
  // Relevance first, then NEWEST first. The tie-break is not cosmetic: a broad
  // query (a match on a single token is enough) scores many decisions equally,
  // and callers cap the list by taking the head — renderDecisions and the
  // ctx_decisions MCP tool both do. `decisions` arrives in append order, so a
  // stable score-only sort left ties oldest-first and the cap then dropped the
  // newest, potentially superseding, decision. That is the opposite of the
  // documented most-relevant-then-newest policy.
  matched.sort((left, right) => right.score - left.score || right.position - left.position);
  return { decisions: matched.map((item) => item.decision), query: trimmedQuery };
}

// Renders a listDecisions() result as plain text, reusing the same per-decision
// line format as the context digest so the surface reads identically whether a
// decision arrives via `ctx load`, `ctx decisions`, or the MCP tool. Empty
// results return a useful message instead of an empty string.
//
// Optional `limit` (item count) and `maxChars` (rendered size) bound the block
// so neither a common topic (listDecisions admits a match on a single token),
// an untargeted listing, nor a handful of very long notes can flood a caller's
// context — a note may be up to ~2000 chars, so a count cap alone is not a size
// cap. Entries are kept in priority order — most-relevant-then-newest for a
// topic query, newest for an untargeted listing — so truncation only ever drops
// the least useful decisions, and at least one is always shown. Any truncation
// is reported. Display order stays relevance-first for a query and chronological
// for a listing, matching `ctx load`.
export function renderDecisions(result, options = {}) {
  const decisions = result?.decisions || [];
  const query = result?.query ? String(result.query).trim() : "";
  // Clip the echoed topic so an oversized query string cannot itself blow the
  // response budget through the heading or the empty-result message.
  const shownQuery = clip(query, 120);
  if (decisions.length === 0) {
    return query
      ? `No decisions recorded for "${shownQuery}".`
      : "No decisions recorded yet.";
  }
  const maxItems = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : decisions.length;
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : Infinity;

  // A topic query already arrives relevance-ranked (ties newest-first); an
  // untargeted listing is chronological, so newest is most important.
  const byPriority = query ? decisions : [...decisions].reverse();
  const chosen = [];
  let usedChars = 0;
  for (const decision of byPriority) {
    if (chosen.length >= maxItems) {
      break;
    }
    const lineChars = noteLine(decision).length + 1;
    // Always keep the single most important decision, even if it alone exceeds
    // the size budget — an empty body would be worse than one oversized line.
    if (chosen.length > 0 && usedChars + lineChars > maxChars) {
      break;
    }
    chosen.push(decision);
    usedChars += lineChars;
  }

  const shown = query ? chosen : [...chosen].reverse();
  const heading = query ? `Decisions matching "${shownQuery}":` : "Decisions on record:";
  const lines = [heading, ...shown.map((decision) => noteLine(decision))];
  const hidden = decisions.length - shown.length;
  if (hidden > 0) {
    lines.push(query
      ? `… and ${hidden} more match; refine the topic to narrow.`
      : `… and ${hidden} more not shown; pass a topic to narrow.`);
  }
  return lines.join("\n");
}

function summarizeEvents(events) {
  const editCounts = new Map();
  const commands = [];
  const commandOutcomes = new Map();
  let lastEventAt = null;
  const sessions = new Set();

  for (const event of events) {
    if (event?.ts) {
      lastEventAt = event.ts;
    }
    if (event?.sid) {
      sessions.add(event.sid);
    }
    if (event?.type === "edit" && event.path) {
      editCounts.set(event.path, (editCounts.get(event.path) || 0) + 1);
    } else if (event?.type === "cmd" && event.cmd) {
      commands.push(event);
      const entry = commandOutcomes.get(event.cmd) || { failCount: 0 };
      entry.last = event;
      if (event.fail) {
        entry.failCount += 1;
      }
      commandOutcomes.set(event.cmd, entry);
    }
  }

  const hotFiles = [...editCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([file, count]) => ({ file, edits: count }));

  // A failure is "unresolved" when the most recent run of that exact command failed.
  const unresolvedFailures = [...commandOutcomes.values()]
    .filter((entry) => entry.last.fail)
    .sort((left, right) => String(right.last.ts || "").localeCompare(String(left.last.ts || "")))
    .slice(0, 5)
    .map((entry) => ({
      cmd: entry.last.cmd,
      ts: entry.last.ts,
      sid: entry.last.sid,
      failCount: entry.failCount,
      ...(entry.last.exit !== undefined ? { exit: entry.last.exit } : {}),
      ...(entry.last.err ? { err: entry.last.err } : {}),
    }));

  return {
    hotFiles,
    recentCommands: commands.slice(-5),
    unresolvedFailures,
    lastEventAt,
    sessionCount: sessions.size,
    eventCount: events.length,
  };
}

function renderFailureLine(item) {
  const parts = [`\`${item.cmd}\``];
  if (item.exit !== undefined) {
    parts.push(`(exit ${item.exit})`);
  }
  if (item.failCount > 1) {
    parts.push(`failed ${item.failCount}x`);
  }
  const head = parts.join(" ");
  return item.err ? `${head} — ${item.err}` : head;
}

// Matches repo-relative path references like src/pay/retry.ts inside note text.
const NOTE_PATH_REF_PATTERN = /(?:^|[\s`("'[])((?:[\w.-]+\/)+[\w.-]+\.\w{1,8})/g;
const MAX_NOTE_PATH_REFS = 8;
// A segment that is only digits, dots, and an optional leading `v` is a version
// or tier number (2.2, v2, 1.2.3), never a real path component. A token whose
// every slash-joined segment is version-like (e.g. the roadmap-tier string
// "2.2/2.4/2.5") is a false path and must not be extracted at all.
const VERSION_LIKE_SEGMENT = /^v?\d+(?:\.\d+)*$/;

function isVersionLikeToken(ref) {
  const segments = ref.split("/").filter(Boolean);
  return segments.length > 0 && segments.every((segment) => VERSION_LIKE_SEGMENT.test(segment));
}

export function extractNotePathRefs(text) {
  const refs = new Set();
  for (const match of String(text || "").matchAll(NOTE_PATH_REF_PATTERN)) {
    const ref = match[1].replace(/[.,;:!?)\]]+$/, "");
    if (ref.includes("/") && !ref.startsWith("http") && !isVersionLikeToken(ref)) {
      refs.add(ref);
    }
    if (refs.size >= MAX_NOTE_PATH_REFS) {
      break;
    }
  }
  return [...refs];
}

// A per-digest repository lookup used to decide whether a path reference in a
// note is CONFIRMED missing (as opposed to a false path the old detector would
// flag). File enumeration happens at most once and only if a reference actually
// needs basename resolution; `git ls-files` is preferred (always current, one
// cheap subprocess) with a bounded filesystem walk as the non-git fallback.
function createRepoRefLookup(root) {
  const existsCache = new Map();
  const dirCache = new Map();
  let basenameCounts = null;

  async function pathExists(rel) {
    if (!existsCache.has(rel)) {
      existsCache.set(rel, await exists(path.join(root, rel)));
    }
    return existsCache.get(rel);
  }

  async function dirExists(rel) {
    if (!dirCache.has(rel)) {
      let ok = false;
      try {
        ok = (await fs.stat(path.join(root, rel))).isDirectory();
      } catch {
        ok = false;
      }
      dirCache.set(rel, ok);
    }
    return dirCache.get(rel);
  }

  async function ensureBasenames() {
    if (basenameCounts) {
      return basenameCounts;
    }
    basenameCounts = new Map();
    let files = await listTrackedFiles(root);
    if (files === null) {
      // Not a git working tree: fall back to a bounded walk (skips node_modules,
      // .git, build output, etc. via walkFiles' SKIP_DIRS).
      files = (await walkFiles(root).catch(() => [])).map((abs) => relative(root, abs));
    }
    for (const file of files) {
      const base = file.split("/").pop();
      if (base) {
        basenameCounts.set(base, (basenameCounts.get(base) || 0) + 1);
      }
    }
    return basenameCounts;
  }

  // A single piece "resolves" when it is a real path (exact relative) or the
  // unambiguous basename of exactly one repository file.
  async function pieceResolves(piece) {
    if (await pathExists(piece)) {
      return true;
    }
    const counts = await ensureBasenames();
    return counts.get(piece) === 1;
  }

  // Confirmed missing ⇔ the exact path does not exist AND it is not a slash-joined
  // list of alternatives (each piece a real file) AND its first directory segment
  // exists — so an error-string fragment ("install/bootstrap.sh") or a temp path
  // ("scratchpad/…") whose leading directory is absent is NOT flagged, while a
  // genuinely removed file under a real directory ("docs/migrate-slack.md") is.
  async function isConfirmedMissing(ref) {
    if (await pathExists(ref)) {
      return false;
    }
    const pieces = ref.split("/").filter(Boolean);
    if (pieces.length >= 2) {
      let everyPieceResolves = true;
      for (const piece of pieces) {
        if (!(await pieceResolves(piece))) {
          everyPieceResolves = false;
          break;
        }
      }
      if (everyPieceResolves) {
        return false;
      }
    }
    if (!(await dirExists(pieces[0]))) {
      return false;
    }
    return true;
  }

  return { isConfirmedMissing };
}

// Persistent memory's biggest failure mode is a confidently-wrong stale note.
// A note that references a file CONFIRMED missing (its directory still exists but
// the file is gone) gets flagged so the agent re-verifies instead of trusting it.
// The confirmation rules above keep false paths — version numbers, A/B file
// alternations, error-message fragments — out of the flagged set.
//
// Notes are shared across worktrees, so a note written on ANOTHER branch names
// files that live on that branch and are simply absent from this checkout. That
// is provenance, not staleness: such a note is not demoted or counted as stale;
// it gets a neutral "written on <branch>" marker instead. The current branch is
// resolved lazily and once (only when a note with a branch has a missing ref),
// so stores without cross-branch stale refs add no git subprocess.
async function annotateNoteStaleness(root, notes) {
  const lookup = createRepoRefLookup(root);
  let currentBranchPromise = null;
  const resolveCurrentBranch = () => {
    if (!currentBranchPromise) {
      currentBranchPromise = getCurrentBranch(root).catch(() => null);
    }
    return currentBranchPromise;
  };
  const annotated = [];
  for (const note of notes) {
    const refs = extractNotePathRefs(note.note);
    const missing = [];
    for (const ref of refs) {
      if (await lookup.isConfirmedMissing(ref)) {
        missing.push(ref);
      }
    }
    if (missing.length === 0) {
      annotated.push(note);
      continue;
    }
    // A note carries the branch it was written on (addNote drops nogit/HEAD).
    // If that differs from this checkout's branch, the missing paths likely live
    // on the other branch — mark provenance rather than flag staleness.
    if (note.branch) {
      const branch = await resolveCurrentBranch();
      if (branch && branch !== note.branch) {
        annotated.push({ ...note, cross_branch: note.branch });
        continue;
      }
    }
    annotated.push({ ...note, stale_refs: missing });
  }
  return annotated;
}

function noteLine(note) {
  const typePrefix = note.type === "decision" ? "[decision] " : "";
  // A compact id handle so a reader can reference the note (e.g. --supersedes).
  const idSuffix = note.id ? ` (#${note.id})` : "";
  const staleSuffix = Array.isArray(note.stale_refs) && note.stale_refs.length > 0
    ? ` — STALE? references missing path(s): ${note.stale_refs.join(", ")}; verify before trusting`
    : "";
  // A note from another branch whose referenced files are absent here: neutral
  // provenance, not a staleness warning (the two are mutually exclusive).
  const provenanceSuffix = note.cross_branch ? ` (written on ${note.cross_branch})` : "";
  const supersededSuffix = note.superseded_by
    ? ` — SUPERSEDED by #${note.superseded_by.id}${note.superseded_by.ts ? ` [${String(note.superseded_by.ts).slice(0, 10)}]` : ""}`
    : "";
  return `- [${String(note.ts || "").slice(0, 10)}] ${typePrefix}${note.note}${idSuffix}${staleSuffix}${provenanceSuffix}${supersededSuffix}`;
}

export async function loadContextSnapshot(root, options = {}) {
  const paths = resolveContextPaths(root);
  const notesTarget = await resolveNotesTarget(root);
  await migrateLocalNotesIfNeeded(root, notesTarget);
  const events = (await readJsonLines(paths.eventsPath)).slice(-(options.maxEvents || DEFAULT_DIGEST_EVENTS));
  // Supersession is resolved over the WHOLE store (so a superseding record found
  // anywhere hides its target), then superseded notes are dropped BEFORE the
  // window slice, so the window still fills with live notes. `--all` keeps them.
  const allNotes = withNoteIdentity(await readJsonLines(notesTarget.notesPath));
  const { live, superseded } = partitionSuperseded(allNotes, options.includeSuperseded === true);
  const rawNotes = live.slice(-(options.maxNotes || 10));
  const notes = options.verifyNotes === false ? rawNotes : await annotateNoteStaleness(root, rawNotes);
  const sessionSummaries = (await readJsonLines(paths.summariesPath)).slice(-(options.maxSummaries || 5));
  return { events, notes, superseded, sessionSummaries, summary: summarizeEvents(events) };
}

// Normalize an events.jsonl record into a flat history item for `ctx history`.
// `text` is the one-line summary shown in the list; `full` is what Enter prints
// (for a command, the command itself).
function normalizeEventItem(event) {
  const type = String(event.type || "");
  let text;
  let full;
  if (type === "cmd") {
    full = event.cmd || "";
    text = `${event.fail ? "\u2717 " : ""}${event.desc ? `${event.desc}: ` : ""}${event.cmd || ""}`;
  } else if (type === "edit") {
    text = event.path || "";
    full = event.path || "";
  } else if (type === "session_end") {
    text = `session ended${event.reason ? `: ${event.reason}` : ""}`;
    full = text;
  } else {
    text = JSON.stringify(event);
    full = text;
  }
  return { ts: event.ts || "", sid: event.sid || "", kind: "event", type, text, full, fail: Boolean(event.fail), record: event };
}

function normalizeNoteItem(note) {
  const type = note.type === "decision" ? "decision" : "note";
  return { ts: note.ts || "", sid: note.sid || "", kind: "note", type, text: note.note || "", full: note.note || "", fail: false, record: note };
}

// Flat, newest-first history over the whole ctx store: events (cmd/edit/
// session_end), live notes and decisions. Backs `agentify ctx history`. Reuses
// the same readers as loadContextSnapshot so superseded notes are dropped.
export async function readHistoryItems(root) {
  const paths = resolveContextPaths(root);
  const notesTarget = await resolveNotesTarget(root);
  await migrateLocalNotesIfNeeded(root, notesTarget);
  const events = await readJsonLines(paths.eventsPath);
  const { live } = partitionSuperseded(withNoteIdentity(await readJsonLines(notesTarget.notesPath)), false);
  const items = [
    ...events.map(normalizeEventItem),
    ...live.map(normalizeNoteItem),
  ];
  items.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return items;
}

export function renderContextDigest(snapshot) {
  const { summary, notes } = snapshot;
  const sessionSummaries = snapshot.sessionSummaries || [];
  if (summary.eventCount === 0 && notes.length === 0 && sessionSummaries.length === 0) {
    return "";
  }

  const lines = ["## Agentify context (from previous sessions)"];
  if (summary.lastEventAt) {
    lines.push(`Last tracked activity: ${summary.lastEventAt} across ${summary.sessionCount} session(s), ${summary.eventCount} recent event(s).`);
  }

  if (sessionSummaries.length > 0) {
    lines.push("", "### What recent sessions did");
    for (const item of sessionSummaries.slice(-3)) {
      lines.push(`- [${String(item.ts || "").slice(0, 10)}] ${item.summary}`);
    }
  }

  const decisions = notes.filter((note) => note.type === "decision");
  const plainNotes = notes.filter((note) => note.type !== "decision");

  if (decisions.length > 0) {
    lines.push("", "### Decisions on record (query with `agentify ctx decisions \"<topic>\"`)");
    for (const note of decisions.slice(-5)) {
      lines.push(noteLine(note));
    }
  }

  if (plainNotes.length > 0) {
    lines.push("", "### Notes left for this session");
    for (const note of plainNotes) {
      lines.push(noteLine(note));
    }
  }

  if (summary.hotFiles.length > 0) {
    lines.push("", "### Recently edited files");
    for (const item of summary.hotFiles) {
      lines.push(`- ${item.file} (${item.edits} edit${item.edits === 1 ? "" : "s"})`);
    }
  }

  if (summary.unresolvedFailures.length > 0) {
    lines.push("", "### Commands that failed and were not retried successfully");
    for (const item of summary.unresolvedFailures) {
      lines.push(`- [${String(item.ts || "").slice(0, 10)}] ${renderFailureLine(item)}`);
    }
  }

  if (summary.recentCommands.length > 0) {
    lines.push("", "### Recent commands");
    for (const command of summary.recentCommands) {
      lines.push(`- ${command.desc ? `${command.desc}: ` : ""}\`${command.cmd}\``);
    }
  }

  return lines.join("\n");
}

export async function recordContextDigestInjection(root, snapshot, digest, options = {}) {
  if (!digest) {
    return null;
  }
  const notes = snapshot.notes || [];
  // Keep telemetry aligned with renderContextDigest's visible slice limits.
  const renderedNotes = [
    ...notes.filter((note) => note.type === "decision").slice(-5),
    ...notes.filter((note) => note.type !== "decision"),
  ];
  const freshNotes = renderedNotes.filter((note) => !Array.isArray(note.stale_refs) || note.stale_refs.length === 0);
  const staleNotes = renderedNotes.filter((note) => Array.isArray(note.stale_refs) && note.stale_refs.length > 0);
  const decisions = freshNotes.filter((note) => note.type === "decision");
  const summaries = (snapshot.sessionSummaries || []).slice(-3);
  const hotFiles = snapshot.summary?.hotFiles || [];
  const failures = snapshot.summary?.unresolvedFailures || [];
  // Superseded notes were hidden from the digest; count only those recent enough
  // to have shared the displayed window, so the metric stays bounded and honest.
  const oldestShownTs = renderedNotes.length > 0 ? String(renderedNotes[0].ts || "") : "";
  const supersededSkipped = (snapshot.superseded || [])
    .filter((note) => !oldestShownTs || String(note.ts || "") >= oldestShownTs).length;
  try {
    return await recordValueEvent(root, {
      type: "context_injection",
      mode: "digest",
      sid: shortSessionId(options.sessionId),
      estimated_tokens: estimateContextTokens(digest),
      injected_items: renderedNotes.length + summaries.length + hotFiles.length + failures.length,
      decisions_reused: decisions.length,
      stale_context_rejected: 0,
      superseded_skipped: supersededSkipped,
      reasons: {
        previous_decision: decisions.length,
        previous_note: freshNotes.length - decisions.length,
        session_summary: summaries.length,
        hot_file: hotFiles.length,
        previous_failure: failures.length,
        stale_warning: staleNotes.length,
        superseded_skipped: supersededSkipped,
      },
    });
  } catch {
    // Context output must never depend on value telemetry.
    return null;
  }
}

export async function contextStatus(root) {
  const paths = resolveContextPaths(root);
  const notesTarget = await resolveNotesTarget(root);
  const snapshot = await loadContextSnapshot(root, { maxEvents: DEFAULT_DIGEST_EVENTS, maxNotes: 1000 });

  let eventLogBytes = 0;
  try {
    eventLogBytes = (await fs.stat(paths.eventsPath)).size;
  } catch {
    eventLogBytes = 0;
  }

  return {
    command: "ctx status",
    paused: await isContextPaused(root),
    events_path: paths.eventsPath,
    notes_path: notesTarget.notesPath,
    event_count: snapshot.summary.eventCount,
    note_count: snapshot.notes.length,
    stale_note_count: snapshot.notes.filter((note) => Array.isArray(note.stale_refs) && note.stale_refs.length > 0).length,
    session_count: snapshot.summary.sessionCount,
    last_event_at: snapshot.summary.lastEventAt,
    event_log_bytes: eventLogBytes,
    hot_files: snapshot.summary.hotFiles,
    unresolved_failures: snapshot.summary.unresolvedFailures,
  };
}

export async function writeHandoff(root, options = {}) {
  const paths = resolveContextPaths(root);
  const snapshot = await loadContextSnapshot(root, { maxNotes: 50 });
  const now = new Date().toISOString();
  const task = String(options.task || "").trim();

  const lines = [
    `# Agentify handoff — ${now}`,
    "",
    task ? `Task: ${task}` : "Task: (not specified)",
    "",
  ];
  const digest = renderContextDigest(snapshot);
  lines.push(digest || "No tracked context yet.");

  const markdown = `${lines.join("\n")}\n`;
  const fileName = `handoff-${now.replace(/[:.]/g, "-")}.md`;
  const targetPath = path.join(paths.handoffDir, fileName);
  await ensureDir(paths.handoffDir);
  await fs.writeFile(targetPath, markdown, "utf8");

  return {
    command: "ctx handoff",
    path: targetPath,
    relative_path: relative(root, targetPath),
    markdown,
  };
}

export async function readHookPayload(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks.map((chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).toString("utf8").trim();
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Raw stdin text (NDJSON for `ctx push`) — unlike readHookPayload we keep every
// line intact and do not JSON.parse the whole stream.
export async function readStdinText(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).toString("utf8");
}

export const INJECTION_MODES = ["relevant", "digest", "off"];
const MATCH_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "what",
  "where", "how", "why", "can", "could", "should", "would", "please", "make",
  "add", "fix", "use", "using", "you", "your", "our", "are", "not", "but",
  "then", "than", "them", "there", "here", "also", "just", "need", "want",
  "let", "lets", "get", "got", "has", "have", "had", "was", "were", "will",
  "does", "did", "doing", "done", "about", "some", "any", "all", "one",
  "file", "files", "code", "issue", "change", "changes", "update",
]);
const MAX_INJECTION_SESSIONS = 30;

export function normalizeInjectionMode(value, { fallback = "relevant" } = {}) {
  const mode = String(value ?? fallback).trim().toLowerCase();
  return INJECTION_MODES.includes(mode) ? mode : fallback;
}

// Light stemmer so "retries" matches "retry" and "configs" matches "config"
// without dragging in a real stemming library.
function lightStem(token) {
  if (token.length > 4 && token.endsWith("ies")) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenListForMatch(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !MATCH_STOP_WORDS.has(token))
    .map(lightStem);
}

export function tokenizeForMatch(text) {
  return new Set(tokenListForMatch(text));
}

function termCounts(text) {
  const counts = new Map();
  for (const token of tokenListForMatch(text)) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return counts;
}

// BM25 over the whole context corpus (notes, summaries, files, failures), so
// rare terms weigh more than common ones and long notes don't win by volume.
const BM25_K1 = 1.2;
const BM25_B = 0.75;

function buildBm25Index(docCountMaps) {
  const documentFrequency = new Map();
  let totalLength = 0;
  for (const counts of docCountMaps) {
    let length = 0;
    for (const [term, count] of counts) {
      length += count;
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
    totalLength += length;
  }
  const documentCount = Math.max(1, docCountMaps.length);
  const averageLength = Math.max(1, totalLength / documentCount);
  return {
    averageLength,
    idf(term) {
      const df = documentFrequency.get(term) || 0;
      return Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
    },
  };
}

function bm25Match(promptTokens, docCounts, index) {
  let docLength = 0;
  for (const count of docCounts.values()) {
    docLength += count;
  }
  let score = 0;
  const matched = [];
  for (const term of promptTokens) {
    const termFrequency = docCounts.get(term) || 0;
    if (termFrequency === 0) {
      continue;
    }
    matched.push(term);
    const normalized = (termFrequency * (BM25_K1 + 1))
      / (termFrequency + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / index.averageLength)));
    score += index.idf(term) * normalized;
  }
  return { score, matched };
}

// Two overlapping stems, or one distinctive (long) token, marks relevance.
function passesRelevanceBar(matched) {
  return matched.length >= 2 || matched.some((token) => token.length >= 8);
}

export function matchSnapshotToPrompt(snapshot, prompt) {
  const promptTokens = tokenizeForMatch(prompt);
  if (promptTokens.size === 0) {
    return { notes: [], summaries: [], files: [], failures: [] };
  }

  const noteDocs = snapshot.notes.map((note) => ({ note, counts: termCounts(note.note) }));
  const summaryDocs = (snapshot.sessionSummaries || []).map((item) => ({ item, counts: termCounts(item.summary) }));
  const fileDocs = (snapshot.summary.hotFiles || []).map((item) => ({ item, counts: termCounts(item.file) }));
  const failureDocs = (snapshot.summary.unresolvedFailures || []).map((item) => ({
    item,
    counts: termCounts(`${item.cmd} ${item.err || ""}`),
  }));

  const index = buildBm25Index([
    ...noteDocs.map((doc) => doc.counts),
    ...summaryDocs.map((doc) => doc.counts),
    ...fileDocs.map((doc) => doc.counts),
    ...failureDocs.map((doc) => doc.counts),
  ]);

  const notes = [];
  for (const doc of noteDocs) {
    const { score, matched } = bm25Match(promptTokens, doc.counts, index);
    if (passesRelevanceBar(matched)) {
      notes.push({ key: `note:${doc.note.ts}`, note: doc.note, score, overlap: matched.length });
    }
  }
  notes.sort((left, right) => right.score - left.score);

  const sessionSummaries = [];
  for (const doc of summaryDocs) {
    const { score, matched } = bm25Match(promptTokens, doc.counts, index);
    if (passesRelevanceBar(matched)) {
      sessionSummaries.push({ key: `sum:${doc.item.ts}`, item: doc.item, score, overlap: matched.length });
    }
  }
  sessionSummaries.sort((left, right) => right.score - left.score);

  const files = [];
  for (const doc of fileDocs) {
    const { score, matched } = bm25Match(promptTokens, doc.counts, index);
    if (matched.length >= 1) {
      files.push({ key: `file:${doc.item.file}`, file: doc.item.file, edits: doc.item.edits, score, overlap: matched.length });
    }
  }
  files.sort((left, right) => right.score - left.score);

  const failures = [];
  for (const doc of failureDocs) {
    const { score, matched } = bm25Match(promptTokens, doc.counts, index);
    if (passesRelevanceBar(matched)) {
      failures.push({ key: `fail:${doc.item.cmd}`, failure: doc.item, score, overlap: matched.length });
    }
  }
  failures.sort((left, right) => right.score - left.score);

  return {
    notes: notes.slice(0, 5),
    summaries: sessionSummaries.slice(0, 3),
    files: files.slice(0, 8),
    failures: failures.slice(0, 3),
  };
}

async function readInjectionLedger(root) {
  const paths = resolveContextPaths(root);
  if (!(await exists(paths.injectedPath))) {
    return {};
  }
  try {
    const parsed = JSON.parse(await readText(paths.injectedPath));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeInjectionLedger(root, ledger) {
  const paths = resolveContextPaths(root);
  const sids = Object.keys(ledger);
  if (sids.length > MAX_INJECTION_SESSIONS) {
    for (const sid of sids.slice(0, sids.length - MAX_INJECTION_SESSIONS)) {
      delete ledger[sid];
    }
  }
  await ensureDir(paths.contextRoot);
  await fs.writeFile(paths.injectedPath, `${JSON.stringify(ledger)}\n`, "utf8");
}

// Per-session prompt counter for the injectionGate: the count of prompts
// already processed for a session, so `0` means "this is the first prompt".
async function readPromptSeqLedger(root) {
  const paths = resolveContextPaths(root);
  if (!(await exists(paths.promptSeqPath))) {
    return {};
  }
  try {
    const parsed = JSON.parse(await readText(paths.promptSeqPath));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function readPromptSeq(root, sid) {
  const ledger = await readPromptSeqLedger(root);
  return Number(ledger[sid]) || 0;
}

async function bumpPromptSeq(root, sid) {
  const paths = resolveContextPaths(root);
  const ledger = await readPromptSeqLedger(root);
  // Re-insert so key order is least-recently-prompted first: eviction then
  // drops idle sessions, never one that is still active.
  const next = (Number(ledger[sid]) || 0) + 1;
  delete ledger[sid];
  ledger[sid] = next;
  const sids = Object.keys(ledger);
  if (sids.length > MAX_INJECTION_SESSIONS) {
    for (const old of sids.slice(0, sids.length - MAX_INJECTION_SESSIONS)) {
      delete ledger[old];
    }
  }
  await ensureDir(paths.contextRoot);
  await fs.writeFile(paths.promptSeqPath, `${JSON.stringify(ledger)}\n`, "utf8");
}

// injectionGate tuning. On follow-up prompts (not the first of a session) the
// bar is raised so marginally-related items stop being injected every turn:
//  - a candidate must score at least GATE_SCORE_FRACTION of the top candidate
//    AND clear GATE_ABSOLUTE_FLOOR, else it is dropped with reason `below_gate`;
//  - failures and decisions with strong lexical overlap (>= GATE_STRONG_OVERLAP
//    matched stems) are exempt — safety-critical context still passes;
//  - a short acknowledgement/continuation ("yes", "do it", "continue",
//    "go ahead") skips injection entirely with reason `followup_prompt`.
// The first prompt of a session is never gated. BM25 scores in this corpus are
// small (a solid two-term match on a short note is ~0.17), so the floor is low
// and the fraction-of-top rule does most of the work; both are tuned against
// the repo's own replayed transcripts (see Change 2 empirical evaluation).
const GATE_SCORE_FRACTION = 0.4;
const GATE_ABSOLUTE_FLOOR = 0.08;
const GATE_STRONG_OVERLAP = 2;
const GATE_EXEMPT_TYPES = new Set(["failure", "decision"]);
// A follow-up prompt that is purely an acknowledgement or a "keep going"
// continuation carries no new retrieval intent, so injection is skipped
// entirely. Matched on the whole trimmed prompt so a real short instruction
// ("fix the login redirect") is never mistaken for an acknowledgement.
const FOLLOWUP_ACK_RE = /^(y|ye|yes|yep|yeah|yup|ok|okay|k|kk|sure|sgtm|lgtm|ty|thx|thanks|thank you|please|pls|do it|do that|do so|please do|go|go ahead|go on|continue|carry on|keep going|proceed|next|more|again|same|right|correct|great|perfect|nice|cool|good|sounds good|looks good|makes sense|agreed|agree|fine|works|that works|ship it|yes please|ok do it)[\s.!,]*$/i;

function isFollowupAck(prompt) {
  const trimmed = String(prompt || "").trim();
  if (trimmed.length === 0) {
    return true;
  }
  return FOLLOWUP_ACK_RE.test(trimmed);
}

// Mark candidates the injectionGate drops for a follow-up prompt. Returns gate
// metadata; selection then skips gated candidates with their gateReason, and
// computeMatchSelection measures the savings against the ungated baseline.
function applyInjectionGate(candidates, prompt, { isFirstPrompt }) {
  const gate = { enabled: true, applied: false, reason: null, followup: false, dropped: 0 };
  if (isFirstPrompt || candidates.length === 0) {
    return gate;
  }
  if (isFollowupAck(prompt)) {
    for (const candidate of candidates) {
      candidate.gated = true;
      candidate.gateReason = "followup_prompt";
    }
    gate.applied = true;
    gate.followup = true;
    gate.reason = "followup_prompt";
    gate.dropped = candidates.length;
    return gate;
  }
  // The bar is relative to the strongest match for this prompt, including one
  // already injected this session: it still defines what "relevant" means here,
  // so a new item scoring under 40% of it is marginal. (Excluding seen items
  // would let any weak newcomer through whenever the best match was shown.)
  const topScore = candidates.reduce((max, candidate) => Math.max(max, Number(candidate.score) || 0), 0);
  const threshold = Math.max(GATE_ABSOLUTE_FLOOR, GATE_SCORE_FRACTION * topScore);
  for (const candidate of candidates) {
    const strong = GATE_EXEMPT_TYPES.has(candidate.type) && (Number(candidate.overlap) || 0) >= GATE_STRONG_OVERLAP;
    if (strong) {
      continue;
    }
    if ((Number(candidate.score) || 0) < threshold) {
      candidate.gated = true;
      candidate.gateReason = "below_gate";
      gate.dropped += 1;
    }
  }
  gate.applied = gate.dropped > 0;
  gate.reason = "below_gate";
  return gate;
}

const MATCH_DIGEST_HEADER = "## Agentify context (relevant to this task)";
const MATCH_DIGEST_FOOTER = "Full history: `agentify ctx load`.";
const MATCH_SECTION_HEADERS = {
  failures: "### Related commands that previously failed (avoid repeating as-is)",
  summaries: "### Related past sessions",
  notes: "### Related notes from earlier sessions",
  files: "### Files previously worked on that look related",
};

// Scaffolding charged against the injection budget so the FULL rendered block
// honors the cap, not just the item lines. Per-line newline separators round
// away at ~4 chars/token; the render backstop in computeMatchSelection covers
// any residual estimation drift.
const MATCH_RENDER_OVERHEAD = {
  base: estimateContextTokens(`${MATCH_DIGEST_HEADER}\n\n${MATCH_DIGEST_FOOTER}`),
  sections: Object.fromEntries(Object.entries(MATCH_SECTION_HEADERS)
    .map(([section, header]) => [section, estimateContextTokens(`\n${header}\n`)])),
};

function summaryLine(item) {
  return `- [${String(item.ts || "").slice(0, 10)}] ${item.summary}`;
}

function fileLine(item) {
  return `- ${item.file} (${item.edits} edit${item.edits === 1 ? "" : "s"})`;
}

function failureDigestLine(failure) {
  return `- [${String(failure.ts || "").slice(0, 10)}] ${renderFailureLine(failure)}`;
}

export function renderMatchDigest(matches) {
  const summaries = matches.summaries || [];
  const failures = matches.failures || [];
  if (matches.notes.length === 0 && matches.files.length === 0 && summaries.length === 0 && failures.length === 0) {
    return "";
  }
  // Deterministic section order and per-item `line` reuse keep the rendered
  // block byte-stable for a given selection — prompt caching is
  // prefix-sensitive, so identical state must render identically.
  const lines = [MATCH_DIGEST_HEADER];
  if (failures.length > 0) {
    lines.push("", MATCH_SECTION_HEADERS.failures);
    for (const item of failures) {
      lines.push(item.line || failureDigestLine(item.failure));
    }
  }
  if (summaries.length > 0) {
    lines.push("", MATCH_SECTION_HEADERS.summaries);
    for (const item of summaries) {
      lines.push(item.line || summaryLine(item.item));
    }
  }
  if (matches.notes.length > 0) {
    lines.push("", MATCH_SECTION_HEADERS.notes);
    for (const item of matches.notes) {
      lines.push(item.line || noteLine(item.note));
    }
  }
  if (matches.files.length > 0) {
    lines.push("", MATCH_SECTION_HEADERS.files);
    for (const item of matches.files) {
      lines.push(item.line || fileLine(item));
    }
  }
  lines.push("", MATCH_DIGEST_FOOTER);
  return lines.join("\n");
}

// Shared match → candidates → budgeted selection → rendered digest pipeline
// behind both matchContext (records) and explainContext (never records).
async function computeMatchSelection(root, prompt, options = {}) {
  const startedAt = Date.now();
  const sid = String(options.sessionId || "unknown").slice(0, 8);
  // Candidate window: BM25 must see the WHOLE practical store, not just the
  // newest notes — a months-old decision buried under newer notes is exactly
  // what per-task retrieval exists to resurface (the store-size ladder
  // exposed the old 100-note cutoff: at 300 notes the needle usually could
  // not even become a candidate). 1000 matches the digest path's bound;
  // scoring a thousand short notes is microseconds.
  const snapshot = await loadContextSnapshot(root, { maxNotes: options.maxNotes || 1000 });
  const matches = matchSnapshotToPrompt(snapshot, prompt);
  // Superseded notes are excluded from injection; count those that WOULD have
  // matched this prompt so `agentify value` can report the skip separately from
  // confirmed-stale rejections.
  const supersededSkipped = (snapshot.superseded || []).length > 0
    ? matchSnapshotToPrompt(
      { notes: snapshot.superseded, sessionSummaries: [], summary: { hotFiles: [], unresolvedFailures: [] } },
      prompt,
    ).notes.length
    : 0;
  const ledger = await readInjectionLedger(root);
  const seen = new Set(Array.isArray(ledger[sid]) ? ledger[sid] : []);

  // Per-prompt injection gate (feature injectionGate). Resolved up front so the
  // zero-candidate fast path still reports gate_enabled and the session's
  // prompt counter advances on every prompt, not only on injecting ones.
  const gateEnabled = isTokenSavingEnabled(options.config || {}, "injectionGate", options.env || process.env);
  const promptSeq = gateEnabled ? await readPromptSeq(root, sid) : 0;
  const isFirstPrompt = promptSeq === 0;

  // Candidate order here is the render order (sections, score-ranked within
  // each): the selector preserves it for the selected set.
  const candidates = [];
  for (const item of matches.failures || []) {
    candidates.push({ key: item.key, type: "failure", score: item.score, overlap: item.overlap, ts: item.failure.ts, stale: false, seen: seen.has(item.key), line: failureDigestLine(item.failure), item });
  }
  for (const item of matches.summaries || []) {
    candidates.push({ key: item.key, type: "summary", score: item.score, overlap: item.overlap, ts: item.item?.ts, stale: false, seen: seen.has(item.key), line: summaryLine(item.item), item });
  }
  for (const item of matches.notes) {
    // Stale notes remain visible in the manual full digest, but task-scoped
    // injection rejects them so a missing file reference cannot steer new work.
    const stale = Array.isArray(item.note?.stale_refs) && item.note.stale_refs.length > 0;
    candidates.push({ key: item.key, type: item.note?.type === "decision" ? "decision" : "note", score: item.score, overlap: item.overlap, ts: item.note?.ts, stale, seen: seen.has(item.key), line: noteLine(item.note), item });
  }
  for (const item of matches.files) {
    candidates.push({ key: item.key, type: "file", score: item.score, overlap: item.overlap, ts: null, stale: false, seen: seen.has(item.key), line: fileLine(item), item });
  }

  // Zero-match fast path: no candidates means no dynamic context block, no
  // ledger write, no telemetry — and no policy/evidence lookup either.
  if (candidates.length === 0 && options.explain !== true) {
    return {
      sid,
      policy: null,
      selection: { selected: [], candidates: [], used_tokens: 0, max_tokens: null },
      injected: { notes: [], summaries: [], files: [], failures: [] },
      digest: "",
      rendered_tokens: 0,
      superseded_skipped: supersededSkipped,
      gate: { enabled: gateEnabled, applied: false, reason: null, followup: false, dropped: 0 },
      gate_enabled: gateEnabled,
      baseline_tokens: 0,
      match_ms: Date.now() - startedAt,
    };
  }

  const policy = options.policy || await resolveContextPolicy(root, options.config || {}, { env: options.env, profile: options.profile });

  // On follow-up prompts the relevance bar is raised and short acknowledgements
  // skip injection entirely. The first prompt of a session is never gated;
  // disabled -> identical to the pre-gate behaviour.
  let gate = { enabled: gateEnabled, applied: false, reason: null, followup: false, dropped: 0 };
  if (gateEnabled) {
    gate = { enabled: true, ...applyInjectionGate(candidates, prompt, { isFirstPrompt }) };
  }

  // Run the selector + renderer for one candidate set. selectWithinBudget maps
  // its inputs to fresh annotated copies, so the same candidate objects can be
  // scored twice (gated vs ungated) without cross-contamination.
  const finalizeSelection = (cands) => {
    const selection = selectWithinBudget({
      candidates: cands,
      maxTokens: policy.max_injected_tokens,
      minScore: policy.min_score,
      maxAgeDays: policy.max_age_days,
      reserves: policy.reserves,
      overhead: MATCH_RENDER_OVERHEAD,
    });
    const toInjected = () => {
      const injected = { notes: [], summaries: [], files: [], failures: [] };
      for (const candidate of selection.selected) {
        if (candidate.type === "failure") {
          injected.failures.push({ key: candidate.key, failure: candidate.item.failure, score: candidate.score, line: candidate.line });
        } else if (candidate.type === "summary") {
          injected.summaries.push({ key: candidate.key, item: candidate.item.item, score: candidate.score, line: candidate.line });
        } else if (candidate.type === "file") {
          injected.files.push({ key: candidate.key, file: candidate.item.file, edits: candidate.item.edits, score: candidate.score, line: candidate.line });
        } else {
          injected.notes.push({ key: candidate.key, note: candidate.item.note, score: candidate.score, line: candidate.line });
        }
      }
      return injected;
    };
    let injected = toInjected();
    let digest = renderMatchDigest(injected);
    // Render backstop: the selector charges scaffolding overhead, but the token
    // estimate is chars-based, so enforce the cap on the actual rendered block.
    // Drops the lowest value-per-token item first, deterministically.
    const density = (candidate) => (candidate.tokens > 0 ? candidate.score / candidate.tokens : candidate.score);
    while (policy.max_injected_tokens > 0 && selection.selected.length > 0 && estimateContextTokens(digest) > policy.max_injected_tokens) {
      const drop = [...selection.selected].sort((left, right) => density(left) - density(right)
        || String(right.key).localeCompare(String(left.key)))[0];
      drop.selected = false;
      drop.truncated = false;
      drop.reason = "over_budget";
      selection.selected = selection.selected.filter((candidate) => candidate !== drop);
      injected = toInjected();
      digest = renderMatchDigest(injected);
    }
    return { selection, injected, digest, rendered_tokens: estimateContextTokens(digest) };
  };

  const result = finalizeSelection(candidates);

  // Savings baseline: what WOULD have been injected without the gate. Only
  // computed when the gate actually dropped something, and measured against the
  // same selector so the before/after comparison is apples-to-apples.
  let baselineTokens = result.rendered_tokens;
  if (gate.applied) {
    const ungated = finalizeSelection(candidates.map((candidate) => ({ ...candidate, gated: false, gateReason: null })));
    baselineTokens = ungated.rendered_tokens;
  }

  return {
    sid,
    policy,
    selection: result.selection,
    injected: result.injected,
    digest: result.digest,
    rendered_tokens: result.rendered_tokens,
    superseded_skipped: supersededSkipped,
    gate,
    gate_enabled: gateEnabled,
    baseline_tokens: baselineTokens,
    match_ms: Date.now() - startedAt,
  };
}

function skipReasonCounts(candidates) {
  const reasons = {};
  for (const candidate of candidates) {
    if (!candidate.selected && candidate.reason) {
      reasons[candidate.reason] = (reasons[candidate.reason] || 0) + 1;
    }
  }
  return reasons;
}

// Public candidate view: everything ctx explain / telemetry needs to justify
// each include/skip, nothing else (no raw item payloads).
function describeCandidate(candidate) {
  return {
    key: candidate.key,
    type: candidate.type,
    score: Number(candidate.score?.toFixed?.(4) ?? candidate.score),
    age_days: candidate.age_days,
    stale: candidate.stale === true,
    chars: candidate.chars,
    tokens: candidate.tokens,
    selected: candidate.selected === true,
    truncated: candidate.truncated === true,
    reason: candidate.reason,
  };
}

export async function matchContext(root, prompt, options = {}) {
  const computed = await computeMatchSelection(root, prompt, options);
  const { sid, policy, selection, injected, digest } = computed;
  const candidates = selection.candidates;

  const freshStale = candidates.filter((candidate) => candidate.reason === "stale_refs" && !candidate.seen);
  const suppressedAsSeen = candidates.filter((candidate) => candidate.reason === "seen_this_session").length;
  const supersededSkipped = computed.superseded_skipped || 0;
  const selected = selection.selected;

  if (options.recordInjection !== false && (selected.length > 0 || freshStale.length > 0 || supersededSkipped > 0)) {
    const ledger = await readInjectionLedger(root);
    const seen = new Set(Array.isArray(ledger[sid]) ? ledger[sid] : []);
    // Only what was actually injected (plus stale rejections, so each is
    // counted once) becomes "seen": an item skipped for budget today must
    // stay eligible for the next prompt.
    ledger[sid] = [
      ...seen,
      ...selected.map((candidate) => candidate.key),
      ...freshStale.map((candidate) => candidate.key),
    ];
    await writeInjectionLedger(root, ledger);
    // Usage telemetry: lets `agentify stats` show whether generated session
    // summaries are ever actually injected, and how old they were at use.
    try {
      const paths = resolveContextPaths(root);
      for (const item of injected.summaries) {
        await appendJsonLine(paths.summaryUsagePath, {
          ts: new Date().toISOString(),
          key: item.key,
          summary_ts: item.item?.ts || null,
        });
      }
    } catch {
      // Best-effort: usage telemetry must never break injection.
    }

    try {
      const decisionCount = injected.notes.filter((item) => item.note?.type === "decision").length;
      await recordValueEvent(root, {
        type: "context_injection",
        mode: "relevant",
        sid,
        estimated_tokens: computed.rendered_tokens,
        injected_items: selected.length,
        decisions_reused: decisionCount,
        stale_context_rejected: freshStale.length,
        superseded_skipped: supersededSkipped,
        reasons: {
          previous_decision: decisionCount,
          previous_note: injected.notes.length - decisionCount,
          session_summary: injected.summaries.length,
          hot_file: injected.files.length,
          previous_failure: injected.failures.length,
          superseded_skipped: supersededSkipped,
        },
        match_ms: computed.match_ms,
        policy_version: policy?.policy_version ?? null,
        requested_profile: policy?.requested_profile ?? null,
        resolved_profile: policy?.resolved_profile ?? null,
        profile_source: policy?.profile_source ?? null,
        budget: policy ? {
          max_tokens: policy.max_injected_tokens,
          source: policy.budget_source,
          reason: policy.budget_reason,
          rendered_tokens: computed.rendered_tokens,
          truncated_items: selected.filter((candidate) => candidate.truncated).length,
          skipped: skipReasonCounts(candidates),
        } : null,
      });
    } catch {
      // Value telemetry must never break prompt injection.
    }
  }

  // Advance the per-session prompt counter (so the next prompt is treated as a
  // follow-up) and record what the injection gate saved. Both run on every
  // real hook prompt, including ones that injected nothing after gating.
  if (options.recordInjection !== false && computed.gate_enabled) {
    await bumpPromptSeq(root, sid).catch(() => {});
    if (computed.gate?.applied) {
      await recordTokenSavings(root, {
        feature: "injectionGate",
        sid,
        tokensBefore: computed.baseline_tokens,
        tokensAfter: computed.rendered_tokens,
        estimated: true,
        detail: { reason: computed.gate.reason, dropped: computed.gate.dropped },
      });
    }
  }

  return {
    ...injected,
    digest,
    gate: computed.gate,
    stale_rejected: freshStale.length,
    superseded_skipped: supersededSkipped,
    suppressed_as_seen: suppressedAsSeen,
    match_ms: computed.match_ms,
    policy,
    budget: policy ? {
      max_tokens: policy.max_injected_tokens,
      rendered_tokens: computed.rendered_tokens,
      source: policy.budget_source,
    } : null,
    candidates: candidates.map(describeCandidate),
  };
}

// Dry-run view of exactly what matchContext would inject for a prompt and
// why: pure local computation (no provider call) that never touches the
// injection ledger, the summary-usage log, or value telemetry.
export async function explainContext(root, config, prompt, options = {}) {
  const computed = await computeMatchSelection(root, prompt, { ...options, config, explain: true });
  const { policy, selection } = computed;
  return {
    command: "ctx explain",
    prompt: clip(prompt, 200),
    policy,
    budget: {
      max_tokens: policy?.max_injected_tokens ?? null,
      source: policy?.budget_source ?? null,
      reason: policy?.budget_reason ?? null,
      reserves: policy?.reserves ?? null,
      used_tokens: selection.used_tokens,
      rendered_tokens: computed.rendered_tokens,
    },
    candidates: selection.candidates.map(describeCandidate),
    selected_items: selection.selected.length,
    skipped: skipReasonCounts(selection.candidates),
    suppressed_as_seen: selection.candidates.filter((candidate) => candidate.reason === "seen_this_session").length,
    gate: computed.gate
      ? {
        enabled: computed.gate.enabled === true,
        applied: computed.gate.applied === true,
        reason: computed.gate.reason,
        dropped: computed.gate.dropped || 0,
      }
      : { enabled: false, applied: false, reason: null, dropped: 0 },
    match_ms: computed.match_ms,
    digest: computed.digest,
  };
}

export async function precheckCommand(root, payload, options = {}) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (String(payload.tool_name || "") !== "Bash") {
    return null;
  }
  const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  if (!toolInput.command) {
    return null;
  }
  const rawCommand = String(toolInput.command);
  const normalized = clip(rawCommand);
  const signature = normalizeCommandSignature(rawCommand);
  const sid = shortSessionId(payload.session_id);

  const paths = resolveContextPaths(root);
  const events = await readJsonLines(paths.eventsPath);
  let lastExact = null;
  let lastSignature = null;
  for (const event of events) {
    if (event?.type !== "cmd") {
      continue;
    }
    if (event.cmd === normalized) {
      lastExact = event;
    }
    if (signature) {
      // Older events predate the stored `sig`; recompute from the redacted cmd.
      const eventSignature = event.sig || normalizeCommandSignature(event.cmd);
      if (eventSignature && eventSignature === signature) {
        lastSignature = event;
      }
    }
  }

  // Once-per-session dedup: mark this precheck key as seen and record telemetry.
  // Returns false if it was already warned this session (caller should bail).
  const claimOnce = async (key, failedEvent) => {
    if (options.recordInjection === false) {
      return true;
    }
    const ledger = await readInjectionLedger(root);
    const seen = new Set(Array.isArray(ledger[sid]) ? ledger[sid] : []);
    if (seen.has(key)) {
      return false;
    }
    ledger[sid] = [...seen, key];
    await writeInjectionLedger(root, ledger);
    try {
      await recordValueEvent(root, {
        type: "failed_command_repeat_intercepted",
        sid,
        previous_failure_ts: failedEvent.ts || null,
      });
    } catch {
      // Pre-run safety warnings must not depend on value telemetry.
    }
    return true;
  };

  // Tier 1 — exact match: strongest wording. Only warn when the most recent run
  // of this exact command failed in a different session (unchanged behavior).
  if (lastExact?.fail && lastExact.sid !== sid) {
    if (!(await claimOnce(`precheck:${normalized}`, lastExact))) {
      return null;
    }
    return { command: normalized, event: lastExact };
  }

  // Tier 2 — signature match: a *similar* command (same binary + subcommand,
  // differing only in argument/flag values) most recently failed in another
  // session. Softer wording. Same cross-session + unresolved guarantees.
  if (signature && lastSignature?.fail && lastSignature.sid !== sid && lastSignature.cmd !== normalized) {
    if (!(await claimOnce(`precheck-sig:${signature}`, lastSignature))) {
      return null;
    }
    return { command: normalized, event: lastSignature, match: "signature" };
  }

  return null;
}

export function renderPrecheckWarning(warning) {
  if (!warning?.event) {
    return "";
  }
  const when = String(warning.event.ts || "").slice(0, 10);
  const detail = warning.event.err ? `: ${warning.event.err}` : "";
  const exit = warning.event.exit !== undefined ? ` (exit ${warning.event.exit})` : "";
  if (warning.match === "signature") {
    const failed = warning.event.cmd ? ` (\`${warning.event.cmd}\`)` : "";
    return `Agentify: a similar command failed in a previous session (${when})${exit}${failed}${detail}. This differs only in arguments/flags; if the underlying cause was not fixed, try a different approach instead of retrying a variant.`;
  }
  return `Agentify: this exact command failed in a previous session (${when})${exit}${detail}. If the underlying cause was not fixed since, try a different approach instead of retrying it as-is.`;
}

const SUMMARY_MIN_EVENTS = 3;
const SUMMARY_MAX_LENGTH = 600;
const SUMMARY_LLM_MIN_EVENTS = 20;
const SUMMARY_LLM_MAX_BUDGET_USD = 0.03;

export const SUMMARY_MODES = ["extractive", "llm", "off"];

// Session summaries default to a zero-cost deterministic extraction; invoking
// a model is an explicitly configured, budgeted refinement. Legacy boolean
// configs map onto the modes: `true` (the old default, which used a model)
// maps to the free extractive mode, `false` stays off.
export function resolveSummaryMode(config = {}) {
  const raw = config.context?.sessionSummaries;
  if (raw === false || raw === "off" || raw === "false") {
    return "off";
  }
  if (raw === true || raw === null || raw === undefined) {
    return "extractive";
  }
  const mode = String(raw).trim().toLowerCase();
  return SUMMARY_MODES.includes(mode) ? mode : "extractive";
}

function resolveSummarySettings(config = {}) {
  const raw = config.context?.summary && typeof config.context.summary === "object" ? config.context.summary : {};
  const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  return {
    maxChars: positive(raw.maxChars, SUMMARY_MAX_LENGTH),
    llmMinEvents: positive(raw.llmMinEvents, SUMMARY_LLM_MIN_EVENTS),
    maxBudgetUsd: positive(raw.maxBudgetUsd, SUMMARY_LLM_MAX_BUDGET_USD),
  };
}

// Two sessions with identical meaningful activity would produce identical
// summaries; the fingerprint lets the second one be skipped.
function summaryFingerprint(meaningful, notes) {
  const descriptors = meaningful.map((event) => (event.type === "edit"
    ? ["e", event.path]
    : ["c", event.cmd, event.fail ? 1 : 0, event.exit ?? null, event.err || "", event.desc || ""]));
  const noteDescriptors = notes.map((note) => [note.type || "note", note.note]);
  return createHash("sha256").update(JSON.stringify([descriptors, noteDescriptors])).digest("hex").slice(0, 16);
}

// Deterministic summary straight from the tracked evidence: edited files,
// command outcomes, notes/decisions, and unresolved failures. Zero model cost.
export function buildExtractiveSummary({ editCounts, commands, notes, maxChars = SUMMARY_MAX_LENGTH }) {
  const segments = [];

  const editEntries = [...editCounts.entries()].sort((left, right) => right[1] - left[1]);
  if (editEntries.length > 0) {
    const top = editEntries.slice(0, 4)
      .map(([file, count]) => (count > 1 ? `${file} (${count}x)` : file))
      .join(", ");
    const more = editEntries.length > 4 ? ` and ${editEntries.length - 4} more` : "";
    segments.push(`Edited ${editEntries.length} file(s): ${top}${more}.`);
  }

  if (commands.length > 0) {
    const failed = commands.filter((event) => event.fail);
    const lastDescribed = [...commands].reverse().find((event) => event.desc);
    const label = lastDescribed ? `; last: ${lastDescribed.desc}` : "";
    segments.push(`Ran ${commands.length} command(s)${failed.length > 0 ? `, ${failed.length} failed` : ""}${label}.`);

    // The most recent still-failing command is the open thread a future
    // session most needs to know about.
    const outcomes = new Map();
    for (const event of commands) {
      // Delete-then-set keeps Map insertion order aligned with recency, so
      // the final .pop() really is the most recent unresolved failure.
      outcomes.delete(event.cmd);
      outcomes.set(event.cmd, event);
    }
    const unresolved = [...outcomes.values()].filter((event) => event.fail).pop();
    if (unresolved) {
      segments.push(`Open: \`${unresolved.cmd}\` still failing${unresolved.err ? ` — ${unresolved.err}` : ""}.`);
    }
  }

  const decisions = notes.filter((note) => note.type === "decision");
  const plainNotes = notes.filter((note) => note.type !== "decision");
  for (const decision of decisions.slice(-2)) {
    segments.push(`Decision: ${decision.note}`);
  }
  for (const note of plainNotes.slice(-2)) {
    segments.push(`Note: ${note.note}`);
  }

  return clip(segments.join(" "), maxChars);
}

export async function summarizeSession(root, config, sessionIdInput, options = {}) {
  const sid = String(sessionIdInput || "").trim().slice(0, 8);
  if (!sid) {
    throw new Error("ctx summarize requires --session <id>");
  }
  const mode = options.mode || resolveSummaryMode(config);
  if (mode === "off") {
    return { command: "ctx summarize", sid, status: "disabled" };
  }
  const settings = resolveSummarySettings(config);
  const paths = resolveContextPaths(root);

  const existing = await readJsonLines(paths.summariesPath);
  if (existing.some((record) => record.sid === sid)) {
    return { command: "ctx summarize", sid, status: "already_summarized" };
  }

  const events = (await readJsonLines(paths.eventsPath)).filter((event) => event.sid === sid);
  const meaningful = events.filter((event) => event.type === "edit" || event.type === "cmd");
  // No-op and read-only sessions produce no meaningful events and are skipped.
  if (meaningful.length < (options.minEvents ?? SUMMARY_MIN_EVENTS)) {
    return { command: "ctx summarize", sid, status: "too_few_events", events: meaningful.length };
  }

  const notes = (await readJsonLines(paths.notesPath)).filter((note) => note.sid === sid);
  const fingerprint = summaryFingerprint(meaningful, notes);
  if (existing.some((record) => record.fp === fingerprint)) {
    return { command: "ctx summarize", sid, status: "duplicate_session", fp: fingerprint };
  }

  const editCounts = new Map();
  const commands = [];
  for (const event of meaningful) {
    if (event.type === "edit") {
      editCounts.set(event.path, (editCounts.get(event.path) || 0) + 1);
    } else if (event.cmd) {
      commands.push(event);
    }
  }

  const startedAt = Date.now();
  const extractive = buildExtractiveSummary({ editCounts, commands, notes, maxChars: settings.maxChars });
  if (!extractive) {
    return { command: "ctx summarize", sid, status: "too_few_events", events: meaningful.length };
  }

  let summary = extractive;
  let usedMode = "extractive";
  let costUsd = null;
  let llmFellBack = false;

  // LLM refinement is opt-in, budgeted via the quick route, receives only the
  // extractive summary (never the full activity log), and fails open to the
  // extractive text.
  if (mode === "llm" && meaningful.length >= settings.llmMinEvents) {
    const prompt = [
      "Rewrite the following session handoff to be clearer and more useful for the next coding session. Keep every fact; add nothing. At most 3 short plain-text lines, no headers, no preamble.",
      "",
      extractive,
    ].join("\n");
    const delegate = options.runtime?.delegate
      || (async (input) => {
        const { runDelegate } = await import("./models.js");
        return runDelegate(root, config, "quick", input, {
          timeoutMs: options.timeoutMs || 90000,
          maxBudgetUsd: settings.maxBudgetUsd,
        });
      });
    try {
      const result = await delegate(prompt);
      const refined = clip(String(result?.output || ""), settings.maxChars);
      if (result?.exit_code === 0 && refined) {
        summary = refined;
        usedMode = "llm";
        costUsd = typeof result.cost_usd === "number" ? result.cost_usd : null;
      } else {
        llmFellBack = true;
      }
    } catch {
      llmFellBack = true;
    }
  }

  const record = {
    ts: new Date().toISOString(),
    sid,
    summary,
    mode: usedMode,
    events: meaningful.length,
    gen_ms: Date.now() - startedAt,
    fp: fingerprint,
    ...(costUsd !== null ? { cost_usd: costUsd } : {}),
    ...(llmFellBack ? { llm_fallback: true } : {}),
  };
  await appendJsonLine(paths.summariesPath, record);
  return { command: "ctx summarize", sid, status: "written", record };
}

export async function latestSessionId(root) {
  const paths = resolveContextPaths(root);
  const events = await readJsonLines(paths.eventsPath);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.sid && events[index].sid !== "unknown") {
      return events[index].sid;
    }
  }
  return null;
}
