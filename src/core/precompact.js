import fs from "node:fs/promises";
import path from "node:path";

import { ensureDir, exists, readText } from "./fs.js";
import { resolveContextPaths, buildExtractiveSummary } from "./ctx.js";
import { resetGuardState } from "./reread-guard.js";

// PreCompact handoff: just before Claude Code compacts the transcript, write a
// dense, bounded summary of THIS session's work (edited files, commands and
// failures, notes/decisions) keyed by session id. On the SessionStart that
// follows a compaction, `ctx load --hook` injects this handoff INSTEAD OF the
// full cross-session digest, so the post-compaction context is small and
// focused on what the session was doing rather than re-paying for the whole
// store. Best-effort: any failure is swallowed so compaction is never blocked.

const HANDOFF_FILE = "precompact-handoff.json";
const MAX_HANDOFF_CHARS = 2400; // ~600 tokens
const MAX_SESSIONS = 20;

function handoffPath(root) {
  return path.join(resolveContextPaths(root).contextRoot, HANDOFF_FILE);
}

function shortSid(value) {
  const text = String(value || "").trim();
  return text ? text.slice(0, 8) : "unknown";
}

async function readJsonl(target) {
  if (!(await exists(target))) return [];
  const out = [];
  let raw;
  try { raw = await readText(target); } catch { return []; }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed)); } catch { /* skip malformed */ }
  }
  return out;
}

async function readStore(root) {
  const target = handoffPath(root);
  if (!(await exists(target))) return {};
  try {
    const parsed = JSON.parse(await readText(target));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeStore(root, store) {
  const sids = Object.keys(store);
  if (sids.length > MAX_SESSIONS) {
    for (const sid of sids.slice(0, sids.length - MAX_SESSIONS)) delete store[sid];
  }
  const paths = resolveContextPaths(root);
  await ensureDir(paths.contextRoot);
  await fs.writeFile(handoffPath(root), `${JSON.stringify(store)}\n`, "utf8");
}

// Build the handoff text for one session from its tracked events + notes.
export function buildPrecompactHandoff({ events, notes, maxChars = MAX_HANDOFF_CHARS }) {
  const meaningful = events.filter((e) => e.type === "edit" || e.type === "cmd");
  const editCounts = new Map();
  const commands = [];
  for (const event of meaningful) {
    if (event.type === "edit") editCounts.set(event.path, (editCounts.get(event.path) || 0) + 1);
    else if (event.cmd) commands.push(event);
  }
  const summary = buildExtractiveSummary({ editCounts, commands, notes, maxChars });
  if (!summary) return "";
  const header = "## Agentify handoff (context was compacted — this is what this session had done)";
  const body = `${header}\n${summary}`;
  return body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body;
}

// Write a handoff for the current session and reset the reread guard (its
// tracking assumed the agent still held what it read; compaction breaks that).
// Returns { status, sid, handoff } — status "written", "empty", or "disabled".
export async function writePrecompactHandoff(root, config, payload, options = {}) {
  const sid = shortSid(payload?.session_id);
  // Clearing the guard is independent of whether a handoff gets written.
  await resetGuardState(root, payload?.session_id);

  const paths = resolveContextPaths(root);
  const events = (await readJsonl(paths.eventsPath)).filter((e) => e.sid === sid);
  const notes = (await readJsonl(paths.notesPath)).filter((n) => n.sid === sid);
  const handoff = buildPrecompactHandoff({ events, notes, maxChars: options.maxChars });
  if (!handoff) return { status: "empty", sid };

  const store = await readStore(root);
  store[sid] = { ts: new Date().toISOString(), handoff };
  await writeStore(root, store);
  return { status: "written", sid, handoff };
}

// The stored handoff for a session, or null. Does not consume it; the SessionStart
// injector records the savings and leaves it in place (a session is compacted at
// most a few times and re-injecting the latest handoff is correct each time).
export async function readPrecompactHandoff(root, sessionId) {
  const sid = shortSid(sessionId);
  const store = await readStore(root);
  const entry = store[sid];
  return entry && typeof entry.handoff === "string" ? entry.handoff : null;
}
