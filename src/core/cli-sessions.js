import { spawn } from "node:child_process";
import path from "node:path";

import { openInBrowser } from "./browser.js";
import { writePrivateText } from "./fs.js";
import { listSessions, renderSessionsHtml, resumeArgv, resumeCommandString, tildify, timeAgo } from "./sessions.js";

export const SESSIONS_HELP = `Usage: agentify sessions [options]

List resumable Claude/Codex sessions, joined to this repo's Agentify context
(edits, failed commands, notes, decisions, summary). "Continue" always launches
your own unmodified claude/codex binary — Agentify never proxies the model.

  --all                 List sessions from every project (default: this repo)
  --json                Print the session list as JSON
  --print <id>          Print the resume command for a session (--fork to fork)
  --fork                With --print or the picker: fork instead of resume
  --html [path]         Write a static HTML page and open it (default: ./agentify-sessions.html)
  --serve               Start a token-gated localhost dashboard with one-click continue
  --no-open             With --html or --serve: don't open a browser
  --codex-home <path>   Codex data directory (default: CODEX_HOME or ~/.codex)
  --claude-home <path>  Claude data directory (default: CLAUDE_CONFIG_DIR or ~/.claude)
  --root <path>         Repo root to scope "this repo" against (default: cwd)
  --help                Show this help

With no output flag in a TTY, an interactive picker opens: Enter resumes, "f"
forks, "p" prints the command, "d" hands off to Claude Desktop. Otherwise a
plain table is printed.
`;

const ALLOWED_OPTIONS = new Set([
  "_", "all", "json", "print", "fork", "html", "serve", "noOpen", "root", "codexHome", "claudeHome", "help",
]);

function findSession(sessions, wanted) {
  const exact = sessions.find((session) => session.id === wanted);
  if (exact) return exact;
  const matches = sessions.filter((session) => session.id.startsWith(wanted));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`No session found matching "${wanted}"`);
  throw new Error(`Ambiguous session id "${wanted}" matches ${matches.length}; use more characters`);
}

function plainTable(sessions) {
  if (!sessions.length) return "No sessions found.\n";
  const lines = sessions.map((session) => {
    const flag = session.possiblyOpen ? " [possibly open]" : "";
    const where = session.cwd || "—";
    return `${session.provider.padEnd(6)}  ${String(session.lastActive || "—").padEnd(24)}  ${session.title || session.id}${flag}\n`
      + `        ${where}\n`
      + `        ${resumeCommandString(session)}\n`;
  });
  return `${sessions.length} session(s):\n${lines.join("")}`;
}

export async function runSessionsCommand(args, runtime = {}) {
  if (args.help) {
    (runtime.out || ((text) => process.stdout.write(text)))(SESSIONS_HELP);
    return;
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED_OPTIONS.has(key)) throw new Error(`Unknown sessions option: ${key}; use --help`);
  }
  const out = runtime.out || ((text) => process.stdout.write(text));
  const scope = args.all ? "all" : "repo";
  const cwd = path.resolve(String(args.root || process.cwd()));
  const listOpts = { scope, cwd, codexHome: args.codexHome, claudeHome: args.claudeHome };
  const loadSessions = runtime.listSessions || (() => listSessions(listOpts));

  if (args.print !== undefined) {
    const wanted = args.print === true ? String(args._[1] || "") : String(args.print);
    if (!wanted) throw new Error("sessions --print requires a session id");
    const session = findSession(await loadSessions(), wanted);
    out(`${resumeCommandString(session, { fork: args.fork === true })}\n`);
    return;
  }

  if (args.json) {
    out(`${JSON.stringify(await loadSessions(), null, 2)}\n`);
    return;
  }

  if (args.html !== undefined) {
    const sessions = await loadSessions();
    const target = typeof args.html === "string" ? path.resolve(cwd, args.html) : path.join(cwd, "agentify-sessions.html");
    await (runtime.writePrivateText || writePrivateText)(target, renderSessionsHtml(sessions), { privateDir: false });
    out(`Agentify sessions page written: ${target}\n`);
    if (args.noOpen !== true) {
      try {
        await (runtime.openBrowser || openInBrowser)(target);
      } catch (error) {
        out(`Could not open a browser (${error?.code || error?.message || "opener failed"}); open ${target} manually\n`);
      }
    }
    return;
  }

  if (args.serve) {
    const start = runtime.startSessionsServer
      || (async (options) => (await import("./sessions-server.js")).startSessionsServer(options));
    const openDesktop = runtime.openInClaudeDesktop
      || (async (id) => (await import("./migration-desktop.js")).openInClaudeDesktop(id));
    const server = await start({
      listSessions: () => listSessions(listOpts),
      render: renderSessionsHtml,
      resumeArgv,
      openDesktop,
      openUrl: args.noOpen === true ? undefined : runtime.openBrowser || openInBrowser,
    });
    out(`Agentify sessions dashboard: ${server.url}\n`);
    return server;
  }

  const sessions = await loadSessions();
  const isTty = runtime.isTTY !== undefined ? runtime.isTTY : Boolean(process.stdout.isTTY);
  if (!isTty) {
    out(plainTable(sessions));
    return;
  }

  const pickList = runtime.pickList
    || (async (config) => (await import("./tui.js")).pickList(config));
  const picked = await pickList({
    title: "Agentify sessions",
    items: sessions,
    columns: [
      { key: "title", label: "Title" },
      { key: "provider", label: "Agent", width: 6 },
      { key: (item) => tildify(item.cwd), label: "Repo / cwd" },
      { key: (item) => `${item.possiblyOpen ? "● " : ""}${timeAgo(item.lastActive)}`, label: "Active", width: 10 },
    ],
    preview: (item) => [
      `${item.provider} · ${item.id}${item.branch ? ` · ${item.branch}` : ""}${item.possiblyOpen ? " · possibly open elsewhere (fork instead)" : ""}`,
      `edits ${item.ctx.edits} · failed commands ${item.ctx.failedCommands} · notes ${item.ctx.notes} · decisions ${item.ctx.decisions}`,
      ...(item.ctx.summary ? [`summary: ${item.ctx.summary}`] : []),
      resumeCommandString(item),
    ],
    filterText: (item) => `${item.title || ""} ${item.cwd || ""} ${item.provider} ${item.branch || ""}`,
    scopes: [{ key: "repo", label: "this repo" }, { key: "all", label: "all" }],
    initialScope: scope,
    onScopeChange: (scopeKey) => listSessions({ ...listOpts, scope: scopeKey === "all" ? "all" : "repo" }),
    actions: [
      { key: "enter", label: "resume", id: "resume" },
      { key: "f", label: "fork", id: "fork" },
      { key: "p", label: "print command", id: "print" },
      { key: "d", label: "open in Claude Desktop", id: "desktop" },
    ],
  });
  if (!picked) return;
  const { action, item } = picked;
  if (action === "print") {
    out(`${resumeCommandString(item)}\n`);
    return;
  }
  if (action === "desktop") {
    if (item.provider !== "claude") {
      out(`Claude Desktop handoff is Claude-only; run: ${resumeCommandString(item)}\n`);
      return;
    }
    const openDesktop = runtime.openInClaudeDesktop
      || (async (id) => (await import("./migration-desktop.js")).openInClaudeDesktop(id));
    await openDesktop(item.id);
    out(`Opening ${item.id} in Claude Desktop\n`);
    return;
  }
  // resume / fork: launch the user's own unmodified binary in the session cwd.
  const argv = resumeArgv(item, { fork: action === "fork" });
  const spawnFn = runtime.spawn || spawn;
  process.exitCode = await new Promise((resolve) => {
    const child = spawnFn(argv.command, argv.args, { cwd: argv.cwd || cwd, stdio: "inherit" });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 0));
  });
}
