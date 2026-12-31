import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ensureDir, writeJson, writeText } from "./fs.js";
import { resolveStoreRoot } from "./project-store.js";
import {
  apiFaultProgram, apiObserveProgram, buildProgram, formProgram, hostOf, inspectProgram,
  isLocalHost, loginProgram, responsiveProgram, scenarioProgram,
} from "./webtest-programs.js";

export const WEB_TEST_COMMANDS = new Set(["web-test", "responsive-test", "form-test", "api-test", "crud-test"]);

export const WEB_TEST_HELP = `Usage: agentify <command> <url> [options]

Test a running web app in a real Chrome through webcmd.

  responsive-test <url>   Layout at several screen widths, with screenshots
  form-test <url>         Invalid input in every form; nothing is sent to the server
  api-test <url>          Page behaviour when its API calls fail, are slow, or return bad data
  crud-test <url>         List what is on the page, so a create/read/update/delete scenario can be written
  crud-test <url> --run <file>   Run that scenario
  web-test <url>          responsive-test, form-test and api-test together

  --web                 responsive-test/web-test: desktop widths only (1024, 1280, 1440, 1920)
  --mobile              responsive-test/web-test: phone widths only (320, 375, 414)
                        (default: the full range, 320 to 1440)
  --run <file>          crud-test/api-test: run a scenario file
  --allow-writes        With --run: allow writes to hosts other than localhost
  --login               Open the page so you can sign in, then stop
  --login --run <file>  Sign in with a script instead; it can read a one-time code from
                        an API, and values from AGENTIFY_LOGIN_* environment variables
  --profile <name>      webcmd browser profile that holds the login
  --root <path>         Project to store reports in (default: this repo)
  --json                Print the report as JSON

Exit codes: 0 passed, 1 problems found, 2 could not test.
Reports and screenshots go to .agentify/web-test/<run>/.
`;

const WIDTHS = {
  web: [1024, 1280, 1440, 1920],
  mobile: [320, 375, 414],
  responsive: [320, 375, 768, 1024, 1440],
};
const FAULTS = ["500", "401", "offline", "slow"];
const JSON_FAULTS = ["empty", "null-fields"];
const MAX_API_CALLS = 6;
const MAX_FORM_CASES = 25;
const API_LANES = 3;
const LOGIN_SESSION = "agentify-login";
const ALLOWED_OPTIONS = new Set(["_", "web", "mobile", "run", "allowWrites", "login", "profile", "root", "json", "help"]);

export function normalizeUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) throw new Error("A URL is required, for example: agentify web-test http://localhost:3000");
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(text)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") throw new Error(`Only http and https URLs can be tested, not ${scheme}`);
  const url = new URL(scheme ? text : `${isLocalHost(hostOf(`http://${text}`)) ? "http" : "https"}://${text}`);
  if (url.username || url.password) throw new Error("Do not put credentials in the URL; use --login instead");
  return url.href;
}

function execWebcmd(argv, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("webcmd", argv, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => reject(error.code === "ENOENT"
      ? new Error("webcmd is not installed or not on PATH. Install it, then check it with `webcmd doctor`")
      : error));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input || "");
  });
}

function parseReply(reply) {
  let data = null;
  try {
    data = JSON.parse(reply.stdout);
  } catch {
    // Not JSON: reported below with whatever webcmd printed.
  }
  if (reply.code === 0 && data && !data.error) return data;
  const message = data?.error?.message || reply.stderr.trim() || reply.stdout.trim() || `webcmd exited with ${reply.code}`;
  throw new Error(message.split("\n").slice(0, 3).join(" "));
}

function createBrowser(exec, profile) {
  const base = profile ? ["--profile", profile] : [];
  const call = async (argv, input) => parseReply(await exec([...base, ...argv], input));
  const open = async (name) => (await call(["session", "create", name, "--json"])).id;
  // Without --force webcmd keeps a dead record of every session in its list.
  const close = (id) => exec([...base, "session", "close", id, "--force"]).catch(() => {});
  const run = (id, program, timeout) => call(["--session", id, "browser", "run", "--stdin", "--no-snapshot-diff", "--timeout", String(timeout), "--max-output", "200000"], program);
  return {
    call,
    open,
    close,
    run,
    async once(name, program, timeout) {
      const id = await open(name);
      try {
        return await run(id, program, timeout);
      } finally {
        await close(id);
      }
    },
  };
}

async function saveScreenshots(artifacts, outDir, prefix) {
  const cache = path.join(process.env.WEBCMD_CACHE_DIR || path.join(os.homedir(), ".webcmd", "cache"), "browser-run");
  const saved = [];
  for (const artifact of artifacts || []) {
    const target = path.join(outDir, `${prefix}-${path.basename(artifact.filename)}`);
    try {
      await fs.copyFile(path.join(cache, path.basename(artifact.artifactId), path.basename(artifact.filename)), target);
      saved.push(target);
    } catch {
      // A missing screenshot must not discard the findings it illustrates.
    }
  }
  return saved;
}

function finish(kind, data, screenshots) {
  const findings = [...(data.findings || [])];
  if (data.asksSignIn && kind !== "form") {
    findings.push({ level: "warn", check: "maybe-signed-out", where: "page", detail: "The page shows a password field. If this is a sign-in screen, run again with --login first" });
  }
  const status = findings.some((item) => item.level === "fail") ? "failed" : data.checked > 0 ? "passed" : "not-tested";
  return { kind, status, checked: data.checked || 0, findings, cases: data.cases || [], screenshots, ...(data.extra || {}) };
}

async function testResponsive({ browser, url, outDir, mode }) {
  const widths = WIDTHS[mode];
  const reply = await browser.once("agentify-responsive", buildProgram(responsiveProgram, { url, widths }), 180);
  return finish("responsive", { ...reply.result, extra: { mode, widths } }, await saveScreenshots(reply.artifacts, outDir, "responsive"));
}

async function testForms({ browser, url }) {
  const reply = await browser.once("agentify-form", buildProgram(formProgram, { url, maxCases: MAX_FORM_CASES }), 300);
  const result = reply.result;
  return finish("form", { ...result, extra: result.cases.length ? {} : { reason: "No visible <form> with fields on this page" } }, []);
}

async function testApi({ browser, url, outDir }) {
  const seen = (await browser.once("agentify-api", buildProgram(apiObserveProgram, { url }), 90)).result;
  const calls = seen.calls.filter((call) => call.status < 400).slice(0, MAX_API_CALLS);
  const findings = seen.calls.filter((call) => call.status >= 400).map((call) => ({
    level: "warn", check: "already-failing", where: `${call.method} ${call.url}`, detail: `Returned HTTP ${call.status} on a normal visit`,
  }));
  const working = seen.calls.length - findings.length;
  if (working > calls.length) {
    findings.push({ level: "warn", check: "not-all-tested", where: "page", detail: `Tested ${calls.length} of ${working} API calls` });
  }
  const cases = [];
  const screenshots = [];
  const queue = [...calls.entries()];
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [index, call] = next;
      const faults = call.json ? [...FAULTS, ...JSON_FAULTS] : FAULTS;
      const reply = await browser.once("agentify-api", buildProgram(apiFaultProgram, { url, call, faults, index: index + 1 }), 180);
      findings.push(...reply.result.findings);
      cases.push(...reply.result.cases);
      screenshots.push(...await saveScreenshots(reply.artifacts, outDir, "fault"));
    }
  };
  await Promise.all(Array.from({ length: Math.min(API_LANES, queue.length) }, lane));
  return finish("api", {
    ...seen, findings, cases,
    checked: cases.filter((item) => item.outcome !== "not tested").length,
    extra: calls.length ? {} : { reason: "The page made no working API calls from the browser; its data may be rendered on the server" },
  }, screenshots);
}

async function runScenario({ browser, url, outDir, kind, file, allowWrites, runId }) {
  const source = await fs.readFile(file, "utf8");
  if (kind === "crud" && !allowWrites && !isLocalHost(hostOf(url))) {
    throw new Error("This scenario would change data on a site that is not localhost. Add --allow-writes if that is a safe test environment");
  }
  const params = { url, allowWrites, stopOnFailure: kind === "crud", marker: `agentify-${runId}` };
  const reply = await browser.once(`agentify-${kind}`, buildProgram(scenarioProgram, params, source), 300);
  const result = reply.result;
  const findings = [...result.findings];
  if (kind === "crud") {
    const missing = ["create", "read", "update", "delete"].filter((name) => !result.cases.some((item) => item.case.toLowerCase().startsWith(name)));
    if (missing.length) findings.push({ level: "warn", check: "not-covered", where: "scenario", detail: `No step for: ${missing.join(", ")}` });
  }
  if (result.blockedWrites.length) {
    findings.push({ level: "warn", check: "write-blocked", where: "network", detail: `Stopped writes to other hosts: ${result.blockedWrites.slice(0, 5).join(", ")}` });
  }
  return finish(kind, { ...result, findings, extra: { marker: result.marker, leftovers: result.leftovers } }, await saveScreenshots(reply.artifacts, outDir, kind));
}

async function startLogin({ browser, url, profile, file }) {
  const source = file && await fs.readFile(file, "utf8");
  if (profile) {
    // Creating an existing profile fails, and that is fine; a real problem
    // surfaces when the session is opened.
    await browser.call(["profile", "create", profile, "--json"]).catch(() => {});
  }
  const id = await browser.open(LOGIN_SESSION);
  try {
    if (file) {
      const prefix = "AGENTIFY_LOGIN_";
      const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => key.startsWith(prefix) && value).map(([key, value]) => [key.slice(prefix.length), value]));
      const { confirmed } = (await browser.run(id, buildProgram(loginProgram, { url, env }, source), 180)).result;
      if (!confirmed) throw new Error("The login script finished, but this page also opens without signing in, so the login is not confirmed. End the script with check(...) on something only a signed-in user sees");
      return;
    }
    await browser.run(id, `await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.bringToFront(); return true;`, 60);
  } catch (error) {
    await browser.close(id);
    throw error;
  }
}

// Called only after a test reached the page, so a sign-in still in progress
// is never closed under the user.
async function closeLoginSessions(browser) {
  const sessions = await browser.call(["session", "list", "--json"]).catch(() => []);
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (String(session.id).startsWith(`${LOGIN_SESSION}-`)) await browser.close(session.id);
  }
}

export function renderReport(report) {
  const lines = [];
  for (const result of report.results) {
    const title = result.mode && result.mode !== "responsive" ? `${result.kind} (${result.mode} only)` : result.kind;
    lines.push(`${title}: ${result.status.toUpperCase()}${result.checked ? ` (${result.checked} checks)` : ""}${result.reason ? ` - ${result.reason}` : ""}`);
    for (const item of [...result.findings].sort((a, b) => a.level.localeCompare(b.level))) {
      lines.push(`  ${item.level === "fail" ? "FAIL" : "warn"}  ${item.where}  ${item.check}: ${item.detail}`);
    }
    if (result.inventory) lines.push(JSON.stringify(result.inventory, null, 2));
    if (result.next) lines.push(result.next);
    if (result.screenshots?.length) lines.push(`  ${result.screenshots.length} screenshot(s)`);
  }
  lines.push(`Report: ${report.reportPath}`);
  return `${lines.join("\n")}\n`;
}

function exitCodeFor(results) {
  if (results.some((item) => item.status === "failed")) return 1;
  if (results.some((item) => item.status === "error")) return 2;
  return results.some((item) => item.status === "passed" || item.status === "inspected") ? 0 : 2;
}

function explain(error, command, url, profile) {
  const message = String(error.message || error);
  const login = /AGENTIFY_LOGIN_REQUIRED (\S+)/.exec(message);
  if (login) {
    return `Sign-in needed: the site sent us to ${login[1]}. Run: agentify ${command} ${url} --login${profile ? ` --profile ${profile}` : ""}`;
  }
  return message.replace(/^.*AGENTIFY_BAD_PAGE /, "");
}

async function execute(command, args, runtime, out) {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_OPTIONS.has(key)) throw new Error(`Unknown ${command} option: ${key}; use --help`);
  }
  for (const key of ["run", "profile", "root"]) {
    if (args[key] === true) throw new Error(`--${key} requires a value`);
  }
  if (args.web && args.mobile) throw new Error("Use --web or --mobile, not both; leave both out for the full range");
  if ((args.web || args.mobile) && !["web-test", "responsive-test"].includes(command)) throw new Error("--web and --mobile only apply to responsive-test and web-test");
  if (args.run !== undefined && !args.login && !["crud-test", "api-test"].includes(command)) throw new Error("--run only applies to crud-test, api-test and --login");
  if (args.allowWrites && args.run === undefined) throw new Error("--allow-writes only applies with --run");

  const url = normalizeUrl(args._[1]);
  const profile = args.profile === undefined ? null : String(args.profile);
  const browser = createBrowser(runtime.webcmd || execWebcmd, profile);
  const again = `agentify ${command} ${url}${profile ? ` --profile ${profile}` : ""}`;
  try {
    if (args.login) {
      const file = args.run === undefined ? null : path.resolve(String(args.run));
      await startLogin({ browser, url, profile, file });
      out(args.json
        ? `${JSON.stringify({ status: file ? "signed-in" : "login-started", url, profile, next: again }, null, 2)}\n`
        : `${file ? "Signed in. Now run:" : "A browser window is open. Sign in there, then run:"}\n  ${again}\n`);
      return 0;
    }

    const cwd = process.cwd();
    const root = path.resolve(args.root ? String(args.root) : (await resolveStoreRoot(cwd)).root || cwd);
    const runId = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
    const outDir = path.join(root, ".agentify", "web-test", runId);
    // Screenshots can show a signed-in page, so Git must never pick them up.
    await ensureDir(outDir);
    await writeText(path.join(path.dirname(outDir), ".gitignore"), "*\n");

    const job = { browser, url, outDir, runId, mode: args.web ? "web" : args.mobile ? "mobile" : "responsive" };
    let results;
    if (args.run !== undefined) {
      results = [await runScenario({ ...job, kind: command.replace("-test", ""), file: path.resolve(String(args.run)), allowWrites: args.allowWrites === true })];
    } else if (command === "crud-test") {
      const seen = (await browser.once("agentify-crud", buildProgram(inspectProgram, { url }), 60)).result;
      results = [{ ...finish("crud", seen, []), status: "inspected", inventory: seen.inventory, next: `Next: write a scenario with create, read, update and delete steps, then run: ${again} --run <file>` }];
    } else {
      const tests = { "responsive-test": [testResponsive], "form-test": [testForms], "api-test": [testApi], "web-test": [testResponsive, testForms, testApi] }[command];
      const settled = await Promise.allSettled(tests.map((run) => run(job)));
      if (settled.every((item) => item.status === "rejected")) throw settled[0].reason;
      results = settled.map((item, index) => (item.status === "fulfilled" ? item.value : {
        kind: ["responsive", "form", "api"][index], status: "error", checked: 0, findings: [], cases: [], screenshots: [], reason: explain(item.reason, command, url, profile),
      }));
    }
    await closeLoginSessions(browser);
    const reportPath = path.join(outDir, "report.json");
    // The query string can carry tokens, so the saved report leaves it out.
    const report = { command, url: url.replace(/[?#].*$/, ""), profile, createdAt: new Date().toISOString(), exitCode: exitCodeFor(results), results, reportPath };
    await writeJson(reportPath, report);
    out(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
    return report.exitCode;
  } catch (error) {
    throw new Error(explain(error, command, url, profile), { cause: error });
  }
}

export async function runWebTestCommand(command, args, runtime = {}) {
  const out = runtime.out || ((text) => process.stdout.write(text));
  if (args.help) {
    out(WEB_TEST_HELP);
    return;
  }
  try {
    process.exitCode = await execute(command, args, runtime, out);
  } catch (error) {
    // Exit 2, not the CLI's generic 1: 1 means the app has problems.
    process.exitCode = 2;
    if (args.json) out(`${JSON.stringify({ status: "error", error: error.message }, null, 2)}\n`);
    else process.stderr.write(`Could not test: ${error.message}\n`);
  }
}
