import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";

import { ensureDir, exists, readText } from "./fs.js";
import { resolveContextPaths } from "./ctx.js";
import { resolveAgentifyPaths } from "./project-store.js";
import { getIndexFreshness } from "./index-freshness.js";
import { queryDef, queryRefs } from "./query.js";
import { isTokenSavingEnabled, recordTokenSavings } from "./token-savings.js";

// Live PreToolUse interventions that save context tokens by DENYING a tool call
// the agent does not actually need to make:
//   - reread guard (Read): deny an identical re-read of a file that has not
//     changed since the agent read it earlier this session;
//   - search redirect (Grep / Bash grep|rg): deny a whole-repo identifier text
//     search when the structural index can answer it in far fewer tokens.
// Both are best-effort and FAIL OPEN: any error returns "allow" (null) so a
// broken guard never blocks the agent. The immediate retry of a denied call is
// always allowed (a once-per-denial escape hatch), so the agent can always get
// the raw result when it genuinely needs it.

const GUARD_STATE_FILE = "guard-state.json";
const MAX_GUARD_SESSIONS = 30;
const MAX_READS_PER_AGENT = 200;
const MAX_HASH_BYTES = 5 * 1024 * 1024; // don't hash very large files on the hot path
const IDENTIFIER = /^[A-Za-z_$][\w$]{2,}$/;
const SEARCH_MIN_TOKEN_GAP = 100; // index answer must undercut grep by at least this
const SEARCH_MAX_RATIO = 0.4; // ...and be <= 40% of the estimated grep output
const GREP_TOKENS_PER_MATCH = 12; // ~tokens per `git grep -n` match line (measured)
const MAX_REFS_IN_ANSWER = 40;

function guardStatePath(root) {
  return path.join(resolveContextPaths(root).contextRoot, GUARD_STATE_FILE);
}

function shortSid(value) {
  const text = String(value || "").trim();
  return text ? text.slice(0, 8) : "unknown";
}

// Main-session calls have no agent_id; subagent calls carry one. Keying reads by
// (sid, agentKey) keeps a subagent from being denied a file only its parent read.
function agentKeyOf(payload) {
  const id = payload?.agent_id;
  return id ? String(id).slice(0, 24) : "main";
}

async function readGuardState(root) {
  const target = guardStatePath(root);
  if (!(await exists(target))) return {};
  try {
    const parsed = JSON.parse(await readText(target));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeGuardState(root, state) {
  const sids = Object.keys(state);
  if (sids.length > MAX_GUARD_SESSIONS) {
    for (const sid of sids.slice(0, sids.length - MAX_GUARD_SESSIONS)) delete state[sid];
  }
  const paths = resolveContextPaths(root);
  await ensureDir(paths.contextRoot);
  await fs.writeFile(guardStatePath(root), `${JSON.stringify(state)}\n`, "utf8");
}

// Drop all tracked read/search state for a session. Called when the window the
// tracking assumes (the agent still holds what it read) no longer holds: a
// PreCompact, or a SessionStart with source compact/clear.
export async function resetGuardState(root, sessionId) {
  try {
    const sid = shortSid(sessionId);
    const state = await readGuardState(root);
    if (state[sid]) {
      delete state[sid];
      await writeGuardState(root, state);
    }
    return true;
  } catch {
    return false;
  }
}

// --- Feature 1: reread guard ------------------------------------------------

async function fileFingerprint(filePath) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) return null;
  const size = stat.size;
  const mtime = Math.floor(stat.mtimeMs);
  let sha = null;
  if (size <= MAX_HASH_BYTES) {
    const buf = await fs.readFile(filePath);
    sha = createHash("sha1").update(buf).digest("hex").slice(0, 16);
  }
  return { m: mtime, s: size, h: sha };
}

// Tokens the full read result would cost: the bytes of the requested line range
// (whole file when no offset/limit), ~4 chars/token.
async function estimateReadTokens(filePath, offset, limit) {
  try {
    const text = await readText(filePath);
    if (offset === undefined && limit === undefined) return Math.ceil(text.length / 4);
    const lines = text.split("\n");
    const start = Math.max(0, (Number(offset) || 1) - 1);
    const count = Number(limit) > 0 ? Number(limit) : lines.length - start;
    const slice = lines.slice(start, start + count).join("\n");
    return Math.ceil(slice.length / 4);
  } catch {
    return 0;
  }
}

// Every Read parameter that changes what is returned is part of the key (PDF
// `pages` included), so a different slice is never mistaken for a reread.
function readKey(filePath, offset, limit, pages) {
  return `${filePath}|${offset ?? ""}|${limit ?? ""}|${pages ?? ""}`;
}

function rereadReason(filePath, offset, limit) {
  const range = offset !== undefined || limit !== undefined
    ? ` (the same ${limit ? `${limit} lines from ` : ""}offset ${offset ?? 1})`
    : "";
  return `Agentify: ${filePath}${range} is unchanged since you read it earlier in this session; use that content instead of reading it again. If it is no longer in your context, repeat the exact same Read and it will be allowed.`;
}

// Returns { decision: "deny", reason } to block the read, or null to allow it.
export async function evaluateRereadGuard(root, config, payload) {
  if (!payload || String(payload.tool_name || "") !== "Read") return null;
  if (!isTokenSavingEnabled(config, "rereadGuard")) return null;
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const filePath = String(input.file_path || "");
  if (!filePath || !path.isAbsolute(filePath)) return null;
  if (!(await exists(filePath))) return null;

  let fp;
  try { fp = await fileFingerprint(filePath); } catch { return null; }
  if (!fp || fp.h === null) return null; // unstattable or too large to hash: allow

  const sid = shortSid(payload.session_id);
  const agentKey = agentKeyOf(payload);
  const key = readKey(filePath, input.offset, input.limit, input.pages);

  const state = await readGuardState(root);
  const sess = state[sid] || (state[sid] = {});
  const agents = sess.agents || (sess.agents = {});
  const agent = agents[agentKey] || (agents[agentKey] = { reads: {} });
  const reads = agent.reads || (agent.reads = {});
  const prior = reads[key];

  // Escape hatch: the identical read that immediately follows a denial is always
  // allowed, once. Refresh the fingerprint so a *further* identical read can be
  // denied again.
  if (prior && prior.d) {
    prior.d = false;
    prior.m = fp.m; prior.s = fp.s; prior.h = fp.h;
    await writeGuardState(root, state);
    return null;
  }

  const unchanged = prior && prior.h === fp.h && prior.s === fp.s;
  if (unchanged) {
    prior.d = true;
    // Bound growth of the per-agent read table.
    const keys = Object.keys(reads);
    if (keys.length > MAX_READS_PER_AGENT) delete reads[keys[0]];
    await writeGuardState(root, state);
    const reason = rereadReason(filePath, input.offset, input.limit);
    await recordTokenSavings(root, {
      feature: "rereadGuard",
      sid,
      tokensBefore: await estimateReadTokens(filePath, input.offset, input.limit),
      after: reason,
      detail: { agent: agentKey === "main" ? undefined : agentKey },
    });
    return { decision: "deny", reason };
  }

  // First sighting, or the file changed since: (re)record and allow.
  reads[key] = { m: fp.m, s: fp.s, h: fp.h, d: false };
  const keys = Object.keys(reads);
  if (keys.length > MAX_READS_PER_AGENT) delete reads[keys[0]];
  await writeGuardState(root, state);
  return null;
}

// --- Feature 2: search redirect ---------------------------------------------

// Parse a Bash command for a whole-repo plain-text grep/rg search. Returns the
// identifier pattern, or null when it is not an eligible search (has -l/-c, a
// narrowing path, a regex, etc.). Pure + exported for tests. The Bash path is
// evaluated from the existing Bash precheck hook (cli-ctx.js) before the
// compact-output rewrite; the Grep tool path from the Read|Grep guard hook.
export function parseBashSearch(command) {
  const cmd = String(command || "");
  // Only a standalone search qualifies: a search feeding a pipe (grep X | ...)
  // or chained with other commands is shaping output, so stay out of it.
  const segments = cmd.split(/\s*(?:\|\||&&|;|\|)\s*/).filter((part) => part.trim());
  if (segments.length !== 1 || /[<>`]|\$\(/.test(cmd)) return null;
  const seg = segments[0].trim();
  const m = seg.match(/^(?:rg|grep)\b(.*)$/);
  if (!m) return null;
  const rest = m[1];
  const isRg = /^rg\b/.test(seg);
  // grep needs -r/-R to be whole-tree; rg is recursive by default.
  if (!isRg && !/\s-[a-zA-Z]*r/i.test(rest)) return null;
  // Exclude list/count-only modes (already tiny) and flags whose results the
  // case-sensitive, positive index cannot reproduce (-i, -v, -L, -o, -P/-E…).
  if (/\s-[a-zA-Z]*[lcLivoPE]\b/.test(rest)) return null;
  if (/\s--(?:count|files-with(?:out)?-match(?:es)?|ignore-case|invert-match|smart-case|only-matching|pcre2?|regexp|type)\b/.test(rest)) return null;
  // Tokenize args; the pattern is the first non-flag token.
  const tokens = rest.match(/(?:'[^']*'|"[^"]*"|\S)+/g) || [];
  let pattern = null;
  const extraPaths = [];
  for (const t of tokens) {
    if (t.startsWith("-")) continue;
    const unquoted = t.replace(/^['"]|['"]$/g, "");
    if (pattern === null) pattern = unquoted;
    else extraPaths.push(unquoted);
  }
  if (!pattern || !IDENTIFIER.test(pattern)) return null;
  // A trailing path argument that is not "." narrows the scope → not whole-repo.
  if (extraPaths.some((p) => p && p !== ".")) return null;
  return pattern;
}

// Is a Grep tool call an eligible whole-repo plain-identifier content search?
function grepToolEligible(input, cwd) {
  const pattern = String(input.pattern || "").trim();
  if (!IDENTIFIER.test(pattern)) return null;
  if (String(input.output_mode || "") !== "content") return null;
  if (input.glob) return null; // a glob narrows the scope
  const p = input.path ? String(input.path) : "";
  // CC sets path === cwd for a whole-repo search; any other path narrows it.
  if (p && cwd && path.resolve(p) !== path.resolve(cwd)) return null;
  if (p && !cwd) return null;
  return pattern;
}

function extractSearch(payload) {
  const tool = String(payload.tool_name || "");
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  if (tool === "Grep") return grepToolEligible(input, payload.cwd);
  if (tool === "Bash") return parseBashSearch(input.command);
  return null;
}

// Bounded estimate of how many tokens the raw grep output would cost: count
// matching lines with `git grep -c` (fast, capped by time), summed across files.
function estimateGrepTokens(root, pattern) {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["grep", "-I", "-c", "-w", "--", pattern],
      { cwd: root, timeout: 2000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        // git grep exits 1 when there are no matches; other errors → unknown.
        if (err && err.code !== 1 && typeof stdout !== "string") return resolve(null);
        const lines = String(stdout || "").split("\n").filter(Boolean);
        let matches = 0;
        for (const line of lines) {
          const n = Number(line.slice(line.lastIndexOf(":") + 1));
          if (Number.isFinite(n)) matches += n;
        }
        resolve(matches * GREP_TOKENS_PER_MATCH);
      },
    );
    child.on("error", () => resolve(null));
  });
}

function buildIndexAnswer(pattern, def, refs) {
  const defs = def?.definitions || [];
  if (defs.length === 0) return null; // nothing indexed → not complete, allow grep
  const refList = Array.isArray(refs?.references) ? refs.references : [];
  // A definition with no recorded call-site refs is still a complete answer for
  // "where is X defined"; only reject when the symbol is unknown.
  const lines = [
    `Agentify index — \`${pattern}\` (${defs.length} definition${defs.length === 1 ? "" : "s"}):`,
    ...defs.map((d) => `  def  ${d.file_path}:${d.start_line}`),
  ];
  if (refList.length > 0) {
    const shown = refList.slice(0, MAX_REFS_IN_ANSWER);
    lines.push(`References (${refList.length}${refList.length > MAX_REFS_IN_ANSWER ? `, first ${MAX_REFS_IN_ANSWER}` : ""}):`);
    for (const r of shown) lines.push(`  ${r.kind === "call" ? "call" : "ref "} ${r.file_path}:${r.line}`);
  }
  lines.push("If you need the raw text search, repeat the same search and it will be allowed.");
  return lines.join("\n");
}

// Index/grep access is injectable via `options` so the decision logic can be
// unit-tested without a live index; production passes nothing and the real
// implementations below are used.
async function defaultFreshness(root, config) {
  const artifactPaths = await resolveAgentifyPaths(root, config || {});
  return getIndexFreshness(root, artifactPaths);
}
async function defaultQuery(root, pattern, config) {
  const [def, refs] = await Promise.all([
    queryDef(root, pattern, { config }),
    queryRefs(root, pattern, { config }),
  ]);
  return { def, refs };
}

// Returns { decision: "deny", reason } to redirect to the index, or null to
// allow the raw search. Allows silently whenever the index is not clearly a
// smaller, complete substitute (extra context would cost tokens, not save them).
export async function evaluateSearchRedirect(root, config, payload, options = {}) {
  if (!payload) return null;
  if (!isTokenSavingEnabled(config, "searchRedirect")) return null;
  const pattern = extractSearch(payload);
  if (!pattern) return null;

  const sid = shortSid(payload.session_id);
  const state = await readGuardState(root);
  const sess = state[sid] || (state[sid] = {});
  const search = sess.search || (sess.search = {});

  // Escape hatch: the identical search right after a denial is allowed once.
  if (search[pattern]) {
    delete search[pattern];
    await writeGuardState(root, state);
    return null;
  }

  // The index must be genuinely current; otherwise its answer could be wrong.
  let freshness;
  try {
    freshness = await (options.getFreshness || defaultFreshness)(root, config);
  } catch {
    return null;
  }
  if (!freshness || freshness.index_status !== "warm") return null;

  let def;
  let refs;
  try {
    ({ def, refs } = await (options.query || defaultQuery)(root, pattern, config));
  } catch {
    return null;
  }
  const answer = buildIndexAnswer(pattern, def, refs);
  if (!answer) return null;

  const grepTokens = await (options.estimateGrep || estimateGrepTokens)(root, pattern);
  if (!Number.isFinite(grepTokens) || grepTokens <= 0) return null; // can't prove it's smaller
  const answerTokens = Math.ceil(answer.length / 4);
  const muchSmaller = answerTokens <= grepTokens * SEARCH_MAX_RATIO
    && grepTokens - answerTokens >= SEARCH_MIN_TOKEN_GAP;
  if (!muchSmaller) return null;

  search[pattern] = true;
  await writeGuardState(root, state);
  await recordTokenSavings(root, {
    feature: "searchRedirect",
    sid,
    tokensBefore: grepTokens,
    after: answer,
    detail: { pattern_len: pattern.length },
  });
  return { decision: "deny", reason: answer };
}

// Combined evaluator for the PreToolUse guard hook: picks the right check for
// the tool and returns a deny decision or null. Never throws.
export async function evaluateGuard(root, config, payload, options = {}) {
  try {
    const tool = String(payload?.tool_name || "");
    if (tool === "Read") return await evaluateRereadGuard(root, config, payload);
    if (tool === "Grep" || tool === "Bash") return await evaluateSearchRedirect(root, config, payload, options);
    return null;
  } catch {
    return null;
  }
}
