import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { shellSingleQuote } from "./compact-output.js";
import { resolveContextPaths } from "./ctx.js";
import { discoverMigrationSessions, migrationHomes } from "./migrate.js";

const execFileAsync = promisify(execFile);
const FIVE_MINUTES_MS = 5 * 60 * 1000;

// A session cwd is "in this repo" when it sits inside the given root. Empty
// relative path means the root itself; a "../" or absolute relative escapes it.
function within(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

async function repoTopLevel(cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd });
    const top = stdout.trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

// Tolerant JSONL read: a missing store yields [], malformed or non-object lines
// are skipped, and unknown record types pass through untouched for the caller.
async function readJsonlTolerant(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  const records = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record && typeof record === "object") records.push(record);
    } catch {
      // Skip a malformed line rather than failing the whole listing.
    }
  }
  return records;
}

// Join the current repo's ctx store into a per-8-char-sid aggregate. Read-only;
// a missing or partial store simply contributes nothing.
async function buildCtxIndex(cwd) {
  const paths = resolveContextPaths(cwd);
  const [events, notes, summaries] = await Promise.all([
    readJsonlTolerant(paths.eventsPath),
    readJsonlTolerant(paths.notesPath),
    readJsonlTolerant(paths.summariesPath),
  ]);
  const index = new Map();
  const bucket = (sid) => {
    if (!index.has(sid)) {
      index.set(sid, { edits: 0, failedCommands: 0, notes: 0, decisions: 0, summary: null, branch: null, summaryTs: null });
    }
    return index.get(sid);
  };
  for (const event of events) {
    if (!event.sid) continue;
    const entry = bucket(String(event.sid));
    if (event.type === "edit") entry.edits += 1;
    else if (event.type === "cmd" && event.fail === true) entry.failedCommands += 1;
  }
  for (const note of notes) {
    if (!note.sid) continue;
    const entry = bucket(String(note.sid));
    if (note.type === "decision") entry.decisions += 1;
    else entry.notes += 1;
    if (note.branch && !entry.branch) entry.branch = String(note.branch);
  }
  for (const summary of summaries) {
    if (!summary.sid || typeof summary.summary !== "string") continue;
    const entry = bucket(String(summary.sid));
    const ts = String(summary.ts || "");
    if (!entry.summaryTs || ts >= entry.summaryTs) {
      entry.summary = summary.summary;
      entry.summaryTs = ts;
    }
  }
  return index;
}

const EMPTY_CTX = Object.freeze({ edits: 0, failedCommands: 0, notes: 0, decisions: 0, summary: null, branch: null });

// List resumable Claude/Codex sessions, joined to this repo's ctx store.
// scope "repo" (default) keeps only sessions whose cwd is inside the current
// git top-level (falling back to cwd); scope "all" returns every session.
export async function listSessions(options = {}) {
  const scope = options.scope === "all" ? "all" : "repo";
  const cwd = path.resolve(options.cwd || process.cwd());
  const homes = migrationHomes(options);
  const ctxIndex = await buildCtxIndex(cwd);
  const root = scope === "repo" ? ((await repoTopLevel(cwd)) || cwd) : null;
  const now = typeof options.now === "number" ? options.now : Date.now();
  const sessions = [];
  for (const provider of ["claude", "codex"]) {
    let discovered = [];
    try {
      discovered = await discoverMigrationSessions(provider, homes);
    } catch {
      discovered = [];
    }
    for (const found of discovered) {
      // Subagent transcripts reuse the parent's session id and are not resumable on their own.
      if (found.subagent_parent_stem) continue;
      const sessionCwd = found.cwd ? path.resolve(String(found.cwd)) : null;
      if (scope === "repo" && (!sessionCwd || !within(root, sessionCwd))) continue;
      const ctx = ctxIndex.get(String(found.id || "").slice(0, 8)) || EMPTY_CTX;
      const mtime = Number(found.mtime_ms);
      sessions.push({
        provider,
        id: String(found.id),
        cwd: sessionCwd,
        title: found.title || null,
        ...(ctx.branch ? { branch: ctx.branch } : {}),
        lastActive: Number.isFinite(mtime) ? new Date(mtime).toISOString() : null,
        possiblyOpen: Number.isFinite(mtime) ? now - mtime < FIVE_MINUTES_MS : false,
        ctx: {
          edits: ctx.edits,
          failedCommands: ctx.failedCommands,
          notes: ctx.notes,
          decisions: ctx.decisions,
          summary: ctx.summary,
        },
      });
    }
  }
  sessions.sort((a, b) => String(b.lastActive || "").localeCompare(String(a.lastActive || "")));
  return sessions;
}

// Resume templates (Atuin's idea): argv form, never a shell string, so a cwd or
// id with spaces/quotes can never be reinterpreted by a shell. Config-key
// overrides (sessions.resume.<provider>) are intentionally not read here: this
// command dispatches before config load, so a template would need a second
// config path for no real gain — see docs/usage.md.
export function resumeArgv(session, { fork = false } = {}) {
  const id = String(session.id);
  const cwd = session.cwd || null;
  if (session.provider === "codex") {
    return { command: "codex", args: fork ? ["fork", id] : ["resume", id], cwd };
  }
  return { command: "claude", args: fork ? ["--resume", id, "--fork-session"] : ["--resume", id], cwd };
}

function shellToken(value) {
  return /^[\w./-]+$/.test(value) ? value : shellSingleQuote(value);
}

// Display-only string: `cd '<cwd>' && claude --resume <id>`, single-quote
// escaped. Never executed — spawn resumeArgv() instead.
export function resumeCommandString(session, options = {}) {
  const { command, args, cwd } = resumeArgv(session, options);
  const parts = [command, ...args.map(shellToken)].join(" ");
  return cwd ? `cd ${shellSingleQuote(cwd)} && ${parts}` : parts;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function timeAgo(iso, now = Date.now()) {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000]]) {
    if (ms >= size) return `${Math.floor(ms / size)}${unit} ago`;
  }
  return "just now";
}

export function tildify(target, home = os.homedir()) {
  return target && target.startsWith(home) ? `~${target.slice(home.length)}` : target || "";
}

const INTERACTIVE_ACTIONS = [
  { action: "terminal", label: "Resume in terminal", primary: true },
  { action: "fork", label: "Fork" },
  { action: "desktop", label: "Open in Desktop", claudeOnly: true },
];

function stat(label, value) {
  return `<div class="stat"><span class="eyebrow">${label}</span><b>${escapeHtml(String(value))}</b></div>`;
}

function sessionCard(session, interactive) {
  const ctx = session.ctx || {};
  const chips = [
    `<span class="chip chip--${session.provider === "codex" ? "teal" : "blue"}">${escapeHtml(session.provider)}</span>`,
    session.branch ? `<span class="chip">${escapeHtml(session.branch)}</span>` : "",
    session.possiblyOpen ? '<span class="chip chip--amber" title="Transcript changed in the last 5 minutes; it may be open elsewhere. Prefer Fork.">● possibly open</span>' : "",
  ].join("");
  const metrics = [
    ["edits", ctx.edits ?? 0, ""],
    ["failed", ctx.failedCommands ?? 0, (ctx.failedCommands ?? 0) > 0 ? " bad" : ""],
    ["notes", ctx.notes ?? 0, ""],
    ["decisions", ctx.decisions ?? 0, ""],
  ].map(([label, value, cls]) => `<span class="m${cls}"><b>${escapeHtml(String(value))}</b> ${label}</span>`).join("");
  const buttons = interactive
    ? `<div class="actions">${INTERACTIVE_ACTIONS
      .filter((item) => !item.claudeOnly || session.provider === "claude")
      .map((item) => `<button type="button" class="${item.primary ? "btn btn--primary" : "btn"}" data-id="${escapeHtml(session.id)}" data-action="${item.action}">${item.label}</button>`)
      .join("")}<span class="action-result" role="status" aria-live="polite"></span></div>`
    : "";
  const search = [session.title, session.cwd, session.provider, session.branch, session.id].filter(Boolean).join(" ").toLowerCase();
  return `<article class="card" data-search="${escapeHtml(search)}">
      <header><div class="chips">${chips}</div><time datetime="${escapeHtml(session.lastActive || "")}" title="${escapeHtml(session.lastActive || "")}">${escapeHtml(timeAgo(session.lastActive) || "—")}</time></header>
      <h2>${escapeHtml(session.title || session.id)}</h2>
      <p class="cwd mono" title="${escapeHtml(session.cwd || "")}">${escapeHtml(tildify(session.cwd) || "—")}</p>
      <div class="metrics">${metrics}</div>
      ${ctx.summary ? `<p class="summary" title="${escapeHtml(ctx.summary)}">${escapeHtml(ctx.summary)}</p>` : ""}
      <pre class="term" tabindex="0" aria-label="Resume command"><span class="d">$ </span>${escapeHtml(resumeCommandString(session))}</pre>${buttons}
    </article>`;
}

// Static (interactive null): script-free, fully escaped, strict CSP. When
// interactive = { token }, add per-card action buttons, a filter box, and ONE
// nonce-allowed inline script that POSTs {id, action} to /api/action with the token header.
// Styling mirrors the site's Bento design system (pages/bento.css); inlined because CSP forbids external styles.
export function renderSessionsHtml(sessions, { interactive = null } = {}) {
  const cards = sessions.length
    ? sessions.map((session) => sessionCard(session, interactive)).join("\n")
    : '<div class="empty card"><h2>No sessions found</h2><p>Run <code>agentify sessions --all</code> to include every project.</p></div>';
  const totals = sessions.reduce((acc, session) => {
    acc.open += session.possiblyOpen ? 1 : 0;
    acc.edits += session.ctx?.edits ?? 0;
    acc.failed += session.ctx?.failedCommands ?? 0;
    return acc;
  }, { open: 0, edits: 0, failed: 0 });
  const providers = [...new Set(sessions.map((session) => session.provider))].join(" · ") || "—";
  const nonce = interactive ? randomBytes(16).toString("base64") : null;
  const csp = interactive
    ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'`
    : "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'";
  const filter = interactive
    ? '<label class="filter"><span class="visually-hidden">Filter sessions</span><input id="q" type="search" placeholder="Filter by title, path, branch, agent…" autocomplete="off"></label>'
    : "";
  const script = interactive
    ? `\n  <script nonce="${nonce}">
  (function () {
    var token = ${JSON.stringify(String(interactive.token))};
    var cards = Array.prototype.slice.call(document.querySelectorAll("article[data-search]"));
    var q = document.getElementById("q");
    var shown = document.getElementById("shown");
    q.addEventListener("input", function () {
      var terms = q.value.toLowerCase().split(/\\s+/).filter(Boolean);
      var n = 0;
      cards.forEach(function (card) {
        var hay = card.getAttribute("data-search");
        var ok = terms.every(function (t) { return hay.indexOf(t) !== -1; });
        card.hidden = !ok;
        if (ok) n++;
      });
      shown.textContent = n + " shown";
    });
    document.addEventListener("click", function (event) {
      var button = event.target.closest("button[data-action]");
      if (!button) return;
      var result = button.parentNode.querySelector(".action-result");
      result.className = "action-result";
      result.textContent = "Launching…";
      fetch("/api/action", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agentify-token": token },
        body: JSON.stringify({ id: button.getAttribute("data-id"), action: button.getAttribute("data-action") }),
      }).then(function (response) {
        return response.json().catch(function () { return { ok: response.ok, message: response.statusText }; });
      }).then(function (data) {
        result.className = "action-result " + (data.ok ? "ok" : "bad");
        result.textContent = data.message || (data.ok ? "Done" : "Failed");
      }).catch(function (error) { result.className = "action-result bad"; result.textContent = String(error); });
    });
  })();
  </script>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="generator" content="Agentify sessions">
  <title>Sessions · Agentify</title>
  <style>
    :root {
      --bg: #0b0e12; --surface: #12181f; --glass: rgba(18, 24, 31, 0.72);
      --ink: #e8edf2; --muted: #93a0ad; --faint: #5d6a77; --line: #222b35; --line-2: #2d3844;
      --blue: #58a6ff; --teal: #3fd0c9; --amber: #e3b341; --red: #ff7b72; --green: #56d364;
      --blue-a: rgba(88, 166, 255, 0.16); --teal-a: rgba(63, 208, 201, 0.13); --amber-a: rgba(227, 179, 65, 0.12); --red-a: rgba(255, 123, 114, 0.14);
      --term: #070a0d; --term-ink: #dfe7ee;
      --display: "Geist", "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
      --mono: "Geist Mono", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
      color-scheme: dark;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f5f7fa; --surface: #ffffff; --glass: rgba(255, 255, 255, 0.78);
        --ink: #0f151c; --muted: #56616d; --faint: #8a95a1; --line: #dfe5eb; --line-2: #cfd7e0;
        --blue: #1f6feb; --teal: #0d8f88; --amber: #a36b00; --red: #c2402f; --green: #1a7f4b;
        --blue-a: rgba(31, 111, 235, 0.12); --teal-a: rgba(13, 143, 136, 0.10); --amber-a: rgba(163, 107, 0, 0.10); --red-a: rgba(194, 64, 47, 0.10);
        --term: #0d1117; --term-ink: #e6edf3; color-scheme: light;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; background: var(--bg); color: var(--ink); font-family: var(--display); font-size: 16px; line-height: 1.6; -webkit-font-smoothing: antialiased;
      background-image: radial-gradient(60rem 30rem at 12% -6%, var(--blue-a), transparent 60%), radial-gradient(44rem 26rem at 88% 2%, var(--teal-a), transparent 60%), radial-gradient(50rem 30rem at 50% 108%, var(--amber-a), transparent 60%);
      background-attachment: fixed;
    }
    h1, h2 { margin: 0; letter-spacing: -0.025em; text-wrap: balance; }
    p { margin: 0; }
    code, .mono { font-family: var(--mono); }
    :focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; border-radius: 8px; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .wrap { max-width: 1160px; margin: 0 auto; padding-inline: max(16px, env(safe-area-inset-left, 0px)); }
    .eyebrow { font: 500 0.72rem var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
    .grad { background: linear-gradient(92deg, var(--blue), var(--teal) 55%, var(--amber)); -webkit-background-clip: text; background-clip: text; color: transparent; }
    .nav { position: sticky; top: 0; z-index: 10; background: var(--glass); backdrop-filter: saturate(1.4) blur(14px); -webkit-backdrop-filter: saturate(1.4) blur(14px); border-bottom: 1px solid var(--line); }
    .nav .wrap { display: flex; align-items: center; gap: 0.75rem; height: 58px; }
    .brand { display: flex; align-items: center; gap: 0.55rem; font-weight: 700; }
    .logo { width: 22px; height: 22px; border-radius: 7px; background: conic-gradient(from 210deg, var(--blue), var(--teal), var(--amber), var(--blue)); position: relative; }
    .logo::after { content: ""; position: absolute; inset: 5px; border-radius: 3px; background: var(--bg); }
    .crumb { color: var(--muted); font-size: 0.9rem; }
    .spacer { flex: 1; }
    .pill { display: inline-flex; align-items: center; gap: 0.45rem; border: 1px solid var(--line-2); background: var(--glass); border-radius: 999px; padding: 0.25rem 0.75rem; font-size: 0.8rem; color: var(--muted); }
    .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 3px rgba(86, 211, 100, 0.18); }
    .phead { padding-block: 3rem 1.5rem; display: grid; gap: 0.8rem; }
    .phead h1 { font-size: clamp(2rem, 4.6vw, 3.2rem); font-weight: 800; line-height: 1.05; }
    .phead p { color: var(--muted); font-size: 1.05rem; max-width: 46rem; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.75rem; margin-bottom: 1.25rem; }
    .stat { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); padding: 0.85rem 1rem; display: grid; gap: 0.15rem; }
    .stat b { font: 700 1.5rem var(--mono); letter-spacing: -0.03em; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 1rem; }
    .filter { flex: 1; min-width: 220px; }
    .filter input { width: 100%; font: inherit; font-size: 0.95rem; color: var(--ink); background: var(--surface); border: 1px solid var(--line-2); border-radius: 11px; padding: 0.65rem 0.9rem; }
    .filter input:focus { outline: 2px solid var(--blue); outline-offset: 1px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 1rem; padding-bottom: 4rem; }
    .card { border: 1px solid var(--line); border-radius: 16px; background: var(--surface); padding: 1.1rem 1.2rem; display: grid; gap: 0.6rem; align-content: start; min-width: 0; transition: border-color 0.15s, transform 0.15s; }
    .card:hover { border-color: var(--line-2); }
    @media (prefers-reduced-motion: no-preference) { .card:hover { transform: translateY(-2px); } }
    .card[hidden] { display: none; }
    .card header { display: flex; align-items: center; gap: 0.5rem; justify-content: space-between; }
    .card time { font: 500 0.75rem var(--mono); color: var(--faint); white-space: nowrap; }
    .card h2 { font-size: 1.02rem; font-weight: 650; line-height: 1.3; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .chips { display: flex; flex-wrap: wrap; gap: 0.35rem; }
    .chip { font: 500 0.7rem var(--mono); border: 1px solid var(--line-2); border-radius: 999px; padding: 0.1rem 0.55rem; color: var(--muted); }
    .chip--blue { color: var(--blue); background: var(--blue-a); border-color: transparent; }
    .chip--teal { color: var(--teal); background: var(--teal-a); border-color: transparent; }
    .chip--amber { color: var(--amber); background: var(--amber-a); border-color: transparent; }
    .cwd { font-size: 0.78rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .metrics { display: flex; flex-wrap: wrap; gap: 0.9rem; font-size: 0.8rem; color: var(--muted); }
    .metrics b { color: var(--ink); font-family: var(--mono); }
    .metrics .bad b { color: var(--red); }
    .summary { font-size: 0.86rem; color: var(--muted); border-left: 2px solid var(--line-2); padding-left: 0.7rem; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .term { margin: 0; background: var(--term); color: var(--term-ink); border: 1px solid #1c242d; border-radius: 10px; padding: 0.6rem 0.75rem; font: 0.76rem/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
    .term .d { color: #6e7b88; user-select: none; }
    .actions { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
    .btn { font: 600 0.8rem var(--display); cursor: pointer; color: var(--ink); background: transparent; border: 1px solid var(--line-2); border-radius: 9px; padding: 0.4rem 0.75rem; }
    .btn:hover { border-color: var(--blue); }
    .btn--primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
    .btn--primary:hover { opacity: 0.9; }
    .action-result { font-size: 0.78rem; color: var(--muted); }
    .action-result.ok { color: var(--green); }
    .action-result.bad { color: var(--red); }
    .empty { text-align: center; padding: 2.5rem 1rem; }
    .empty p { color: var(--muted); margin-top: 0.4rem; }
    footer { color: var(--faint); font-size: 0.8rem; padding-bottom: 2rem; }
    @media (max-width: 560px) { .crumb, .pill { display: none; } .phead { padding-top: 2rem; } }
  </style>
</head>
<body>
  <nav class="nav" aria-label="Agentify">
    <div class="wrap">
      <span class="brand"><span class="logo" aria-hidden="true"></span>Agentify</span>
      <span class="crumb">/ sessions</span>
      <span class="spacer"></span>
      <span class="pill">${interactive ? '<span class="dot" aria-hidden="true"></span>live · 127.0.0.1 only' : "static snapshot · read-only"}</span>
    </div>
  </nav>
  <main class="wrap">
    <header class="phead">
      <span class="eyebrow">Session dashboard</span>
      <h1>Pick up <span class="grad">where you left off.</span></h1>
      <p>${interactive
    ? "Resume or fork a session in your own terminal, or hand it to Claude Desktop. Agentify only launches your installed CLI; it never proxies the model."
    : "Copy a resume command and run it in your terminal. Run <code>agentify sessions --serve</code> for one-click continue."}</p>
    </header>
    <section class="stats" aria-label="Totals">
      ${stat("Sessions", sessions.length)}${stat("Agents", providers)}${stat("Possibly open", totals.open)}${stat("Edits tracked", totals.edits)}${stat("Failed commands", totals.failed)}
    </section>
    ${interactive ? `<div class="toolbar">${filter}<span id="shown" class="eyebrow">${escapeHtml(String(sessions.length))} shown</span></div>` : ""}
    <section class="grid" aria-label="Sessions">
${cards}
    </section>
    <footer>Generated by <code>agentify sessions</code>. Sessions marked possibly open changed in the last 5 minutes; fork them instead of resuming.</footer>
  </main>${script}
</body>
</html>
`;
}
