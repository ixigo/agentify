import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { parseArgs } from "../src/core/cli-args.js";
import { normalizeUrl, runWebTestCommand } from "../src/core/cli-webtest.js";
import { buildProgram, findOtp, formProgram, installBuffer, isLocalHost, looksLikeLogin, sameSite } from "../src/core/webtest-programs.js";

// Runs a command against a fake webcmd. `answer` maps a program to its result.
async function run(line, answer = () => ({ findings: [], checked: 1 }), sessions = []) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-webtest-"));
  const calls = [];
  const programs = [];
  const webcmd = async (argv, input) => {
    calls.push(argv.join(" "));
    const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    if (argv.includes("create") && argv.includes("session")) return ok({ id: `${argv[argv.indexOf("create") + 1]}-x1` });
    if (argv.includes("list")) return ok(sessions);
    if (argv.includes("run")) {
      programs.push(input);
      try {
        return ok({ result: answer(input), artifacts: [] });
      } catch (error) {
        return { code: 1, stdout: JSON.stringify({ error: { message: `QuickJS promise rejected: ${error.message}` } }), stderr: "" };
      }
    }
    return ok({});
  };
  const args = parseArgs([...line.split(" "), "--json", "--root", root]);
  let text = "";
  const previous = process.exitCode;
  await runWebTestCommand(args._[0], args, { webcmd, out: (chunk) => { text += chunk; } });
  const exitCode = process.exitCode;
  process.exitCode = previous;
  return { exitCode, report: JSON.parse(text), calls, programs, root };
}

const widthsOf = (program) => JSON.parse(/const params = (.*);/.exec(program)[1]).widths;

test("responsive-test has web-only, mobile-only and full-range modes", async () => {
  const [web, mobile, full] = await Promise.all(["--web ", "--mobile ", ""].map((mode) => run(`responsive-test ${mode}localhost:3000`)));
  assert.ok(widthsOf(web.programs[0]).every((width) => width >= 1024));
  assert.ok(widthsOf(mobile.programs[0]).every((width) => width < 768));
  assert.deepEqual(widthsOf(full.programs[0]), [320, 375, 768, 1024, 1440]);
  assert.equal(full.exitCode, 0);
});

test("exit codes separate app problems from tests that could not run", async () => {
  const failing = await run("responsive-test localhost:3000", () => ({ checked: 1, findings: [{ level: "fail", check: "x", where: "y", detail: "z" }] }));
  assert.equal(failing.exitCode, 1);
  const nothing = await run("form-test localhost:3000", () => ({ checked: 0, findings: [], cases: [] }));
  assert.equal(nothing.exitCode, 2);
  assert.equal(nothing.report.results[0].status, "not-tested");
  const broken = await run("form-test localhost:3000", () => { throw new Error("browser gone"); });
  assert.equal(broken.exitCode, 2);
  assert.match(broken.report.error, /browser gone/);
  assert.ok(broken.calls.some((call) => call.startsWith("session close")), "the session is closed after an error");
});

test("one broken test in web-test is not hidden by the others passing", async () => {
  const result = await run("web-test localhost:3000", (program) => {
    if (program.includes("return await formProgram(")) throw new Error("form run died");
    return { findings: [], checked: 1, calls: [] };
  });
  assert.equal(result.exitCode, 2);
  assert.equal(result.report.results.find((item) => item.kind === "form").status, "error");
});

test("a sign-in redirect stops the test and prints the login command", async () => {
  const result = await run("web-test https://app.example.com --profile admin", () => { throw new Error("AGENTIFY_LOGIN_REQUIRED https://app.example.com/login"); });
  assert.equal(result.exitCode, 2);
  assert.match(result.report.error, /--login --profile admin/);
});

test("--login leaves the window open, and a later test closes only that session", async () => {
  const login = await run("web-test https://app.example.com --login --profile admin");
  assert.equal(login.exitCode, 0);
  assert.ok(!login.calls.some((call) => call.includes("session close")));
  const later = await run("responsive-test https://app.example.com --profile admin", undefined, [{ id: "agentify-login-a1" }, { id: "my-own-work-b2" }]);
  assert.ok(later.calls.includes("--profile admin session close agentify-login-a1 --force"));
  assert.ok(!later.calls.some((call) => call.includes("my-own-work")));
});

test("a login script gets only AGENTIFY_LOGIN_ values and must confirm the login", async (t) => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "agentify-webtest-")), "login.js");
  await fs.writeFile(file, "await page.getByLabel('Mobile').fill(env('PHONE'));");
  process.env.AGENTIFY_LOGIN_PHONE = "5550001";
  process.env.OTHER_SECRET_FOR_TEST = "do-not-send";
  t.after(() => { delete process.env.AGENTIFY_LOGIN_PHONE; delete process.env.OTHER_SECRET_FOR_TEST; });
  const line = `web-test https://app.example.com --login --run ${file}`;
  const done = await run(line, () => ({ confirmed: true }));
  assert.equal(done.exitCode, 0);
  assert.equal(done.report.status, "signed-in");
  assert.ok(done.programs[0].includes("5550001") && !done.programs[0].includes("do-not-send"));
  assert.ok(!done.calls.join().includes("5550001"), "values stay out of the process list");
  const unsure = await run(line, () => ({ confirmed: false }));
  assert.equal(unsure.exitCode, 2);
  assert.ok(unsure.calls.some((call) => call.startsWith("session close")));
});

test("findOtp takes the code and nothing that only looks like one", () => {
  assert.equal(findOtp({ code: 2000, otpExpiresIn: 1800, otpRequestId: 123456, data: { otp: 4321 } }), "4321");
  assert.equal(findOtp({ code: 2000 }), null);
  assert.throws(() => findOtp([{ otp: "1111" }, { otp: "2222" }]), /pick/);
});

test("crud scenarios need --allow-writes away from localhost", async () => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "agentify-webtest-")), "crud.js");
  await fs.writeFile(file, "await step('create', async () => {});");
  const answer = () => ({ findings: [], cases: [{ case: "create", outcome: "passed" }], leftovers: [], blockedWrites: [], checked: 1 });
  const refused = await run(`crud-test https://app.example.com --run ${file}`, answer);
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.programs.length, 0);
  const allowed = await run(`crud-test https://app.example.com --run ${file} --allow-writes`, answer);
  assert.equal(allowed.exitCode, 0);
  assert.match(allowed.report.results[0].findings[0].detail, /read, update, delete/);
});

test("reports leave out the query string and are ignored by Git", async () => {
  const result = await run("responsive-test https://app.example.com/a?token=secret");
  const saved = await fs.readFile(result.report.reportPath, "utf8");
  assert.ok(!saved.includes("secret"));
  assert.equal(await fs.readFile(path.join(result.root, ".agentify", "web-test", ".gitignore"), "utf8"), "*\n");
});

test("bad options and URLs are refused", async () => {
  for (const line of ["responsive-test --web --mobile localhost:3000", "form-test --mobile localhost:3000", "web-test", "web-test file:///etc/passwd", "web-test https://user:pw@example.com", "web-test localhost:3000 --nope"]) {
    const result = await run(line);
    assert.equal(result.exitCode, 2, line);
    assert.equal(result.calls.length, 0, line);
  }
  assert.equal(normalizeUrl("localhost:3000/a"), "http://localhost:3000/a");
  assert.equal(normalizeUrl("example.com"), "https://example.com/");
});

test("host rules", () => {
  assert.ok(isLocalHost("localhost") && isLocalHost("127.0.0.1") && isLocalHost("app.localhost"));
  assert.ok(!isLocalHost("localhost.evil.com") && !isLocalHost("127.0.0.1.evil.com"));
  assert.ok(sameSite("http://localhost:3000", "http://127.0.0.1:8080"));
  assert.ok(sameSite("https://app.example.com", "https://api.example.com"));
  assert.ok(!sameSite("https://app.example.com", "https://analytics.com"));
  assert.ok(looksLikeLogin("https://a.com/login?next=1") && looksLikeLogin("https://sso.a.com/") && looksLikeLogin("https://a.com/otp-login") && !looksLikeLogin("https://a.com/authors"));
});

test("programs parse, and the Buffer stand-in matches Node", () => {
  assert.doesNotThrow(() => new vm.Script(`(async () => {${buildProgram(formProgram, { url: "x" }, "await step('a', async () => {});")}})`));
  const context = vm.createContext({ TextEncoder, TextDecoder });
  vm.runInContext(`(${installBuffer})()`, context);
  for (const text of ["", "a", "ab", "abc", "Fé✓ long enough to need several base64 groups ".repeat(20)]) {
    context.text = text;
    const encoded = vm.runInContext("Buffer.from(text).toString('base64')", context);
    assert.equal(encoded, Buffer.from(text).toString("base64"));
    context.encoded = encoded;
    assert.equal(vm.runInContext("Buffer.from(encoded, 'base64').toString()", context), text);
  }
});
