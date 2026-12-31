import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFixture } from "./fixtures/web-app/server.mjs";

// Needs webcmd and Chrome: AGENTIFY_WEBTEST_LIVE=1 node --test test/webtest-live.test.js
const live = { skip: process.env.AGENTIFY_WEBTEST_LIVE !== "1", concurrency: 3 };
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/web-app/", import.meta.url));

test("web tests against the fixture app", live, async (t) => {
  const app = await startFixture();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-webtest-live-"));
  t.after(() => app.close());
  const run = (command, route, ...flags) => new Promise((resolve) => {
    execFile(process.execPath, [cli, command, `${app.url}${route}`, ...flags, "--json", "--root", root], { maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      let report;
      try { report = JSON.parse(stdout); } catch { report = { unparsed: stdout + stderr }; }
      resolve({ code: error ? error.code : 0, report, result: report.results?.[0], checks: (report.results || []).flatMap((item) => item.findings.map((finding) => `${finding.level}:${finding.check}`)) });
    });
  });
  const say = (value) => JSON.stringify(value.report, null, 1);

  await Promise.all([
    t.test("responsive: good page passes in every mode", async () => {
      for (const flags of [[], ["--web"], ["--mobile"]]) {
        const good = await run("responsive-test", "/good", ...flags);
        assert.equal(good.code, 0, say(good));
        assert.deepEqual(good.checks, [], say(good));
        assert.equal(good.result.screenshots.length, good.result.widths.length);
      }
    }),
    t.test("responsive: bugs show on phones and not on desktop", async () => {
      const mobile = await run("responsive-test", "/bad", "--mobile");
      assert.equal(mobile.code, 1, say(mobile));
      assert.ok(mobile.checks.includes("fail:sideways-scroll") && mobile.checks.includes("fail:viewport-meta"), say(mobile));
      assert.match(mobile.result.findings.find((item) => item.check === "sideways-scroll").detail, /#wide/);
      const web = await run("responsive-test", "/bad", "--web");
      assert.equal(web.code, 0, say(web));
    }),
    t.test("forms: bad input is caught and nothing reaches the server", async () => {
      // The CRUD test writes in parallel, so counting writes needs a separate app.
      const own = await startFixture();
      try {
        const at = (route) => new Promise((resolve) => execFile(process.execPath, [cli, "form-test", own.url + route, "--json", "--root", root], (error, stdout) => resolve({ code: error ? error.code : 0, report: JSON.parse(stdout) })));
        const good = await at("/good");
        assert.equal(good.code, 0, say(good));
        assert.deepEqual(good.report.results[0].cases.map((item) => item.outcome), ["sent", "blocked", "blocked", "blocked"]);
        const bad = await at("/bad");
        assert.equal(bad.code, 1, say(bad));
        assert.equal(bad.report.results[0].findings.filter((item) => item.check === "invalid-sent").length, 3);
        const custom = await at("/custom");
        assert.deepEqual(custom.report.results[0].findings.map((item) => [item.where.split(" ")[0], item.check]), [["local", "invalid-accepted"], ["silent", "no-error-shown"]], say(custom));
        assert.ok(custom.report.results[0].cases.some((item) => item.case === "Password (left empty)" && item.outcome === "blocked"), say(custom));
        assert.deepEqual(custom.report.results[0].cases.filter((item) => item.form === "tricky").map((item) => item.outcome), ["sent", "blocked", "blocked"], say(custom));
        assert.deepEqual(own.writes, []);
      } finally {
        await own.close();
      }
    }),
    t.test("api: failures are handled on the good page and caught on the bad one", async () => {
      const good = await run("api-test", "/good");
      assert.equal(good.code, 0, say(good));
      assert.equal(good.result.checked, 6, say(good));
      assert.deepEqual(good.checks, [], say(good));
      const bad = await run("api-test", "/bad");
      assert.equal(bad.code, 1, say(bad));
      assert.ok(bad.checks.includes("fail:crash") && bad.checks.includes("warn:no-loading-state"), say(bad));
    }),
    t.test("api: scenario can edit a real response", async () => {
      const result = await run("api-test", "/good", "--run", path.join(fixtures, "api-cases.js"));
      assert.equal(result.code, 0, say(result));
      assert.equal(result.result.checked, 3);
    }),
    t.test("crud: works on the good app, finds the unsaved update, cleans up", async () => {
      const seen = await run("crud-test", "/good");
      assert.equal(seen.code, 0, say(seen));
      assert.ok(seen.result.inventory.buttons.includes("Add"));
      const good = await run("crud-test", "/good", "--run", path.join(fixtures, "crud.js"));
      assert.equal(good.code, 0, say(good));
      assert.deepEqual(good.result.cases.map((item) => item.outcome), ["passed", "passed", "passed", "passed"]);
      const bad = await run("crud-test", "/bad", "--run", path.join(fixtures, "crud.js"));
      assert.equal(bad.code, 1, say(bad));
      assert.deepEqual(bad.result.cases.map((item) => item.outcome), ["passed", "passed", "failed", "skipped"]);
      assert.deepEqual(app.items.bad.map((item) => item.name), ["Seed"], "the test record was cleaned up");
    }),
    t.test("login: stops at the wall, then reuses the browser's login", async () => {
      const wall = await run("responsive-test", "/private");
      assert.equal(wall.code, 2, say(wall));
      assert.match(wall.report.error, /Sign-in needed/);
      // /do-login sets the cookie a person's sign-in would.
      const login = await run("web-test", "/do-login", "--login");
      assert.equal(login.code, 0, say(login));
      const inside = await run("responsive-test", "/private", "--mobile");
      assert.equal(inside.code, 0, say(inside));
    }),
    t.test("a page with nothing to test is not a pass", async () => {
      const result = await run("form-test", "/plain");
      assert.equal(result.code, 2, say(result));
      assert.equal(result.result.status, "not-tested");
      const noRules = await run("form-test", "/login");
      assert.equal(noRules.code, 2, say(noRules));
    }),
  ]);
  // Alone: any test that finishes closes the profile's open login windows.
  await t.test("login: a script signs in with a code from the page's API or a backend API", async () => {
    const script = async (name, from, before = "", after = "") => {
      const file = path.join(root, `${name}.js`);
      await fs.writeFile(file, `${before}await page.getByLabel("Mobile").fill(env("PHONE"));
const code = await otp({ send: () => page.getByRole("button", { name: "Send OTP" }).click(), ${from} });
await page.getByLabel("Code").fill(code);
await page.getByRole("button", { name: "Verify" }).click();${after}`);
      return file;
    };
    const backend = (key) => `from: { url: url.replace("/members", "/test/otp"), headers: { "x-api-key": ${key} } }, pick: (data) => data.result.value`;
    const cases = [
      ["page", "5550001", await script("page", "from: '**/api/send-otp'"), 0],
      ["backend", "5550002", await script("backend", backend("env('KEY')")), 0],
      ["wrong", "5550001", await script("wrong", "from: '**/api/send-otp', pick: () => '000000'"), /still asks for sign-in/],
      ["leak", "5550001", await script("leak", "from: '**/api/send-otp', pick: (data) => { leaked = data.data.otp; return leaked; }", "let leaked;", "check(false, `code ${leaked} phone ${env('PHONE')}`);"), /: code \*\*\* phone \*\*\*$/],
      ["unset", "", await script("unset", "from: '**/api/send-otp'"), /AGENTIFY_LOGIN_PHONE/],
    ];
    for (const [name, phone, file, expected] of cases) {
      const own = await startFixture();
      const at = (...flags) => new Promise((resolve) => execFile(process.execPath, [cli, "responsive-test", `${own.url}/members`, "--mobile", ...flags, "--json", "--root", root], { env: { ...process.env, AGENTIFY_LOGIN_PHONE: phone, AGENTIFY_LOGIN_KEY: "key-77" } }, (error, stdout) => resolve({ code: error ? error.code : 0, report: JSON.parse(stdout) })));
      try {
        const login = await at("--login", "--run", file);
        if (expected === 0) {
          assert.equal(login.code, 0, name + say(login));
          assert.equal((await at()).code, 0, name);
        } else {
          assert.equal(login.code, 2, name);
          assert.match(login.report.error, expected);
        }
      } finally {
        await own.close();
      }
    }
  });
});
