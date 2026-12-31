import { parseArgs } from "./cli-args.js";
import { VERSION, resolveVersionString } from "./version.js";

export { VERSION };

function hasColor() {
  return !process.env.NO_COLOR && process.stderr.isTTY;
}

function bold(msg) {
  return hasColor() ? `[1m${msg}[22m` : msg;
}

function cyan(msg) {
  return hasColor() ? `[36m${msg}[39m` : msg;
}

function dim(msg) {
  return hasColor() ? `[2m${msg}[22m` : msg;
}

export function isHelpRequest(args) {
  return args.includes("--help") || args.includes("-h") || args[0] === "help" || args.length === 0;
}

export function isVersionRequest(args) {
  return args.includes("--version") || args.includes("-v") || args.includes("-V");
}

export async function printHelp() {
  const c = (s) => bold(cyan(s));
  const d = (s) => dim(s);

  const lines = [
    `  ${bold("COMMANDS")}`,
    ``,
    `    ${c("install")}         ${d("Detect providers, register the MCP server, wire guidance + hooks, build the index, show a first-run win (alias: init)")}`,
    `    ${c("uninstall")}       ${d("Remove the Agentify agent integration")}`,
    `    ${c("status")}          ${d("Show integration and context-tracking status")}`,
    `    ${c("ctx")}             ${d("Context tracking: load, history, match, explain, precheck, note, decision(s), summarize, share, track, push, status, handoff, pause, resume, clear, capture-report")}`,
    `    ${c("migrate")}         ${d("Copy a folder's saved sessions to Claude: migrate [folder] [--open]")}`,
    `    ${c("sessions")}        ${d("List resumable Claude/Codex sessions with their resume command (--all, --json, --print, --html, --serve)")}`,
    `    ${c("delegate")}        ${d("Shell a task out to the right model: auto, quick, implement, heavy, review, research")}`,
    `    ${c("run")}             ${d("Run a command and print compacted output, saving the full log when elided: run [--compact|--raw] -- <cmd>")}`,
    `    ${c("route")}           ${d("Explain the routing decision for a task without running it: explain")}`,
    `    ${c("models")}          ${d("Show the model routing table, active profile, provider availability, and the provider model catalog: refresh")}`,
    `    ${c("eval")}            ${d("Paired Agentify+Claude vs plain-Claude benchmarks: init, run, report, compare, list")}`,
    `    ${c("loop")}            ${d("Autonomous build loop: implement a brief in a worktree, gate it, iterate, ship: init, run, status, report, list")}`,
    `    ${c("workflow")}        ${d("Prebuilt platform workflows for GitHub, GitLab, and Azure DevOps: list, install")}`,
    `    ${c("scan")}            ${d("Build the SQLite repository index")}`,
    `    ${c("up")}              ${d("Run scan -> check")}`,
    `    ${c("check")}           ${d("Validate index freshness and generated artifacts")}`,
    `    ${c("query")}           ${d("Query the repository index (owner, deps, changed, def, refs, callers, impacts)")}`,
    `    ${c("risk")}            ${d("Score PR blast radius and recommend regression tests")}`,
    `    ${c("test")}            ${d("Select and run only the tests affected by a change (--since, --run)")}`,
    `    ${c("web-test")}        ${d("Test a running web app in Chrome: web-test, responsive-test (--web, --mobile), form-test, api-test, crud-test <url> (--login, --run)")}`,
    `    ${c("serve")}           ${d("MCP server over stdio: ctx/query/risk/test tools for any MCP-capable agent")}`,
    `    ${c("acp")}             ${d("Agent Client Protocol pass-through proxy to a downstream agent (--provider, --command)")}`,
    `    ${c("stats")}           ${d("Machine-wide invocations plus session and delegation usage (--days)")}`,
    `    ${c("value")}           ${d("Evidence-backed impact report: context, guardrails, delegation, focused tests (--days, --format)")}`,
    `    ${c("analyze")}         ${d("Privacy-first local Claude/Codex usage report; writes HTML and opens it by default (--days, --scope, --format, --no-open, --yes)")}`,
    `    ${c("review")}          ${d("Cross-vendor review of a change (--diff <ref>, --push for outgoing commits)")}`,
    `    ${c("skill")}           ${d("Manage built-in agent skills")}`,
    `    ${c("hooks")}           ${d("Install/remove git hooks")}`,
    `    ${c("doctor")}          ${d("Check setup readiness, provider CLIs, and capability tier")}`,
    `    ${c("clean")}           ${d("Prune stale generated artifacts and dead Agentify folders")}`,
    `    ${c("completion")}      ${d("Generate shell completion scripts")}`,
    `    ${c("version")}         ${d("Print the installed version; --check compares it to the latest release (opt-in, network)")}`,
    ``,
    `  ${bold("OPTIONS")}`,
    ``,
    `    ${c("--global")}                    Install/uninstall against ~/.claude or ~/.codex instead of the project`,
    `    ${c("--provider")} ${d("<claude|codex|all>")}  Force an integration for install/uninstall/status (default: auto-detect installed providers)`,
    `    ${c("--mcp")}                        On install, register the MCP server for Claude Code/Codex (opt-in; hooks cover them by default); on uninstall, also unregister it`,
    `    ${c("--skip-mcp")}                   Skip MCP registration entirely on install (including the hookless-Codex fallback)`,
    `    ${c("--no-index")}                   Skip building the structural index on install`,
    `    ${c("--no-progress")}                Suppress interactive install/analyze progress`,
    `    ${c("--home")} ${d("<dir>")}                Home dir for MCP registration (install/uninstall/status; default: your home)`,
    `    ${c("--strict")} ${d("<true|false>")}         Fail closed on validation issues`,
    `    ${c("--languages")} ${d("<auto|ts|python|go|rust|dotnet|java|kotlin|swift>")}`,
    `    ${c("--dry-run")}                   Report planned changes without writing`,
    `    ${c("--ghost")}                     Route outputs to .current_session/`,
    `    ${c("--json")}                      Machine-readable JSON output only`,
    `    ${c("--format")} ${d("<text|json|html>")}     Report format (analyze default: html; value default: text)`,
    `    ${c("--output")} ${d("<path>")}              HTML output path`,
    `    ${c("--no-open")}                    Write analyze HTML without opening a browser`,
    `    ${c("--max-budget-usd")} ${d("<usd>")}      Per-run dollar ceiling for delegate/review (overrides the route limit)`,
    `    ${c("--max-turns")} ${d("<n>")}             Per-run agent-turn ceiling for delegate/review`,
    `    ${c("--effort")} ${d("<level>")}            Model effort level for delegate/review (provider-dependent)`,
    `    ${c("--profile")} ${d("<cost|balanced|performance>")}  Optimization profile for delegate/route (or AGENTIFY_PROFILE)`,
    `    ${c("--hook")}                      Hook mode: read stdin payloads, never fail (ctx), skip strict checks (check/up)`,
    `    ${c("--root")} ${d("<path>")}               Target repo root (default: cwd)`,
    `    ${c("--scope")} ${d("<project|user>")}      Skill install scope (skill command)`,
    `    ${c("--provider")} ${d("<name|all>")}       Skill install provider`,
    `    ${c("--planned")} / ${c("--sessions")} / ${c("--all")}  Optional clean groups`,
    `    ${c("--strays")} / ${c("--artifacts")} / ${c("--global")}  Clean stray stores, aged skill artifacts, or stale shared-cache stores (dry-run; ${c("--yes")} to apply)`,
    ``,
    `  ${bold("EXAMPLES")}`,
    ``,
    `    ${d("$")} agentify install`,
    `    ${d("$")} agentify install --global`,
    `    ${d("$")} agentify install --provider codex`,
    `    ${d("$")} agentify install --provider all`,
    `    ${d("$")} agentify status`,
    `    ${d("$")} agentify ctx load`,
    `    ${d("$")} agentify ctx history`,
    `    ${d("$")} agentify ctx note "payments retry logic lives in src/pay/retry.ts"`,
    `    ${d("$")} agentify ctx handoff "wrapping up checkout refactor"`,
    `    ${d("$")} agentify delegate quick "rename getUser to fetchUser in src/api.ts" --write`,
    `    ${d("$")} agentify delegate review --diff origin/main`,
    `    ${d("$")} agentify delegate auto "fix the failing checkout flow" --profile balanced`,
    `    ${d("$")} agentify route explain "design the migration" --profile performance`,
    `    ${d("$")} agentify models`,
    `    ${d("$")} agentify eval init sample`,
    `    ${d("$")} agentify eval run sample --repeat 2 --dry-run`,
    `    ${d("$")} agentify eval report --format md`,
    `    ${d("$")} agentify eval compare current.json baseline.json --fail-on "pass_rate_drop>0.02"`,
    `    ${d("$")} agentify value --days 7 --format html`,
    `    ${d("$")} agentify analyze --dry-run`,
    `    ${d("$")} agentify analyze --days 30 --yes`,
    `    ${d("$")} agentify analyze --days 30 --yes --no-open`,
    `    ${d("$")} agentify workflow install`,
    `    ${d("$")} agentify workflow install azure --provider claude`,
    `    ${d("$")} agentify scan`,
    `    ${d("$")} agentify query search --term checkout`,
    `    ${d("$")} agentify query def --symbol buildReport`,
    `    ${d("$")} agentify risk --since origin/main`,
    `    ${d("$")} agentify acp --provider claude`,
    `    ${d("$")} agentify acp --command ./my-acp-adapter`,
    `    ${d("$")} agentify skill list`,
    `    ${d("$")} agentify skill install grill-me --provider claude --scope project`,
    `    ${d("$")} agentify completion zsh`,
    ``,
  ];

  process.stderr.write(lines.join("\n") + "\n");
}

export async function handleFastPath(args) {
  if (isVersionRequest(args)) {
    process.stdout.write(`agentify v${resolveVersionString()}\n`);
    return true;
  }
  if (isHelpRequest(args)) {
    if (parseArgs(args)._[0] === "migrate") {
      const { MIGRATE_HELP } = await import("./cli-migrate.js");
      process.stdout.write(MIGRATE_HELP);
      return true;
    }
    if (parseArgs(args)._[0] === "sessions") {
      const { SESSIONS_HELP } = await import("./cli-sessions.js");
      process.stdout.write(SESSIONS_HELP);
      return true;
    }
    const { WEB_TEST_COMMANDS, WEB_TEST_HELP } = await import("./cli-webtest.js");
    if (WEB_TEST_COMMANDS.has(parseArgs(args)._[0])) {
      process.stdout.write(WEB_TEST_HELP);
      return true;
    }
    await printHelp();
    return true;
  }
  return false;
}
