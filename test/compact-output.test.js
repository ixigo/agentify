import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compactOutput,
  detectCommandFamily,
  unwrapShellCommand,
  decideCompactRewrite,
  evaluateBashPermission,
  isSingleSegmentCommand,
  shellSingleQuote,
  estimateTokens,
} from "../src/core/compact-output.js";

// In bypassPermissions/auto modes the rewrite is unconditional (beyond the
// conservative noisy-command gate); most decision tests use "auto".
const AUTO = { env: {}, permissionMode: "auto" };

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(path.join(here, "fixtures", "compact", name), "utf8");

// --- compaction engine -----------------------------------------------------

test("compaction never produces output longer than the raw input", () => {
  const tiny = "one\ntwo\nthree\n";
  const result = compactOutput(tiny, { family: "generic" });
  assert.equal(result.text, tiny);
  assert.equal(result.elided, false);
  assert.ok(result.compactedChars <= result.rawChars);
});

test("failing node --test output keeps every failure and the fail summary", () => {
  const raw = fixture("node-test-fail.txt");
  const result = compactOutput(raw, { command: "node --test failing.test.js" });
  assert.equal(result.family, "node-test");
  // The error thrown deep in the stack must survive.
  assert.ok(result.text.includes("boom from inner"), "failure message preserved");
  // The TAP summary counts must survive.
  assert.ok(/fail 2/.test(result.text), "fail count preserved");
  assert.ok(/pass 21/.test(result.text), "pass count preserved");
  // And it should actually be shorter.
  assert.ok(result.compactedChars < result.rawChars);
});

test("install output collapses progress lines but keeps warnings and the summary", () => {
  const raw = fixture("pnpm-install.txt");
  const result = compactOutput(raw, { command: "pnpm install" });
  assert.equal(result.family, "install");
  assert.ok(result.text.includes("Done in 3.2s"), "summary kept");
  assert.ok(/deprecated eslint/.test(result.text), "deprecation warning kept");
  // The noisy intermediate progress lines are gone.
  assert.ok(!result.text.includes("resolved 142"), "intermediate progress elided");
  assert.ok(result.elided);
});

test("eslint output keeps all problems and the problem total", () => {
  const raw = fixture("eslint.txt");
  const result = compactOutput(raw, { command: "npx eslint ." });
  assert.equal(result.family, "typecheck-lint");
  assert.ok(result.text.includes("no-unused-vars"), "error rule kept");
  assert.ok(result.text.includes("no-console"), "warning kept");
  assert.ok(result.text.includes("3 problems"), "summary kept");
});

test("consecutive repeated lines are deduped with a repeat count", () => {
  const raw = `${Array(10).fill("downloading chunk").join("\n")}\nDone\n`;
  const result = compactOutput(raw, { family: "generic" });
  assert.ok(/downloading chunk \[x\d+\]/.test(result.text), "repeat collapsed");
  assert.ok(result.text.includes("Done"));
});

test("long stack traces collapse to the first frames plus a count", () => {
  const frames = Array.from({ length: 60 }, (_, i) => `    at frame${i} (/app/file${i}.js:${i}:1)`);
  const raw = ["Error: kaboom", ...frames, "done"].join("\n");
  const result = compactOutput(raw, { family: "node-test" });
  assert.ok(result.text.includes("Error: kaboom"), "error header kept");
  assert.ok(/more stack frames/.test(result.text), "frames collapsed");
  assert.ok(result.text.split("\n").length < raw.split("\n").length);
});

test("ANSI escapes and carriage-return progress are stripped", () => {
  const raw = "\u001b[32mPASS\u001b[0m\r\rfinal line only\nplain\n";
  const result = compactOutput(raw, { family: "generic" });
  assert.ok(!result.text.includes("\u001b["), "ANSI removed");
  assert.ok(result.text.includes("final line only"));
});

test("large git log output is reduced sharply and never grows", () => {
  const raw = fixture("git-log.txt");
  const result = compactOutput(raw, { command: "git log --stat" });
  assert.equal(result.family, "git-log");
  assert.ok(result.compactedChars < result.rawChars);
  assert.ok(result.compactedChars <= raw.length);
});

// --- family + command classification --------------------------------------

test("detectCommandFamily recognizes the main families", () => {
  assert.equal(detectCommandFamily("node --test test/x.test.js"), "node-test");
  assert.equal(detectCommandFamily("npx vitest run"), "node-test");
  assert.equal(detectCommandFamily("pnpm install"), "install");
  assert.equal(detectCommandFamily("npx tsc --noEmit"), "typecheck-lint");
  assert.equal(detectCommandFamily("eslint ."), "typecheck-lint");
  assert.equal(detectCommandFamily("git log --oneline"), "git-log");
  assert.equal(detectCommandFamily("git diff HEAD~3"), "git-diff");
  assert.equal(detectCommandFamily("pytest -q"), "pytest");
  assert.equal(detectCommandFamily("go test ./..."), "go-test");
  assert.equal(detectCommandFamily("cargo build"), "cargo");
  assert.equal(detectCommandFamily("ls -la"), "generic");
});

test("unwrapShellCommand unwraps sh -c and detects the inner family", () => {
  assert.equal(unwrapShellCommand("sh -c 'npm test'"), "npm test");
  assert.equal(detectCommandFamily("sh -c 'node --test test/a.js'"), "node-test");
});

test("estimateTokens is ~4 chars per token", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("a".repeat(40)), 10);
});

// --- precheck rewrite decision --------------------------------------------

test("auto/bypass modes rewrite allowlisted noisy commands with no permissionDecision", () => {
  for (const cmd of [
    "npm test",
    "pnpm run build",
    "yarn run lint",
    "npm ci",
    "node --test test/x.test.js",
    "npx jest",
    "pytest",
    "go test ./...",
    "cargo test",
    "make",
    "git log",
    "./gradlew build",
  ]) {
    for (const permissionMode of ["auto", "bypassPermissions"]) {
      const decision = decideCompactRewrite(cmd, { env: {}, permissionMode });
      assert.equal(decision.rewrite, true, `expected rewrite for: ${cmd} (${permissionMode})`);
      assert.ok(decision.command.startsWith("agentify run --compact -- sh -c "));
      assert.equal(decision.permissionDecision, undefined, "no decision in ungated modes");
    }
  }
});

test("env-prefixed allowlisted commands are still rewritten in auto mode", () => {
  const decision = decideCompactRewrite("CI=1 FORCE_COLOR=0 npm test", AUTO);
  assert.equal(decision.rewrite, true);
});

test("the rewrite is skipped for the denylist and edge cases regardless of mode", () => {
  const skip = (cmd, extra = {}) => assert.equal(decideCompactRewrite(cmd, { ...AUTO, ...extra }).rewrite, false, cmd);
  skip("npm run dev");
  skip("vitest --watch");
  skip("jest -w");
  skip("npm start");
  skip("ls -la");
  skip("git log -n 5");
  skip("git log --max-count=10");
  skip("npm test > out.txt");
  skip("npm test | tee log.txt");
  skip("agentify run --compact -- npm test");
  skip("npm test # agentify:raw");
  skip("npm test", { env: { AGENTIFY_RAW: "1" } });
});

// --- permission-preserving rewrite (conservative modes) --------------------

test("isSingleSegmentCommand rejects shell operators but allows env prefixes", () => {
  assert.equal(isSingleSegmentCommand("npm test"), true);
  assert.equal(isSingleSegmentCommand("CI=1 npm test"), true);
  assert.equal(isSingleSegmentCommand("npm test && echo x"), false);
  assert.equal(isSingleSegmentCommand("npm test || true"), false);
  assert.equal(isSingleSegmentCommand("npm test; ls"), false);
  assert.equal(isSingleSegmentCommand("npm test | cat"), false);
  assert.equal(isSingleSegmentCommand("echo $(whoami)"), false);
  assert.equal(isSingleSegmentCommand("(npm test)"), false);
  assert.equal(isSingleSegmentCommand("npm test > out"), false);
});

test("evaluateBashPermission honors deny > ask > allow precedence and prefix forms", () => {
  const rules = {
    allow: ["Bash(npm test)", "Bash(npm run test:*)", "Bash(pnpm build *)", "Bash(eslint*)"],
    ask: ["Bash(npm run deploy:*)"],
    deny: ["Bash(npm test --prod)"],
  };
  // Exact allow.
  assert.equal(evaluateBashPermission("npm test", rules), "allow");
  // Prefix :* allow — exact prefix and prefix + space, not a longer word.
  assert.equal(evaluateBashPermission("npm run test", rules), "allow");
  assert.equal(evaluateBashPermission("npm run test --watch", rules), "allow");
  assert.equal(evaluateBashPermission("npm run testing", rules), "none");
  // Trailing " *" form.
  assert.equal(evaluateBashPermission("pnpm build dist", rules), "allow");
  // Bare trailing "*".
  assert.equal(evaluateBashPermission("eslint .", rules), "allow");
  // deny wins over a would-be allow prefix.
  assert.equal(evaluateBashPermission("npm test --prod", rules), "deny");
  // ask wins over nothing (and over allow when both match — none here).
  assert.equal(evaluateBashPermission("npm run deploy prod", rules), "ask");
  // No rule at all.
  assert.equal(evaluateBashPermission("rm -rf /", rules), "none");
});

test("default mode rewrites only an explicitly-allowed single-segment command, with permissionDecision allow", () => {
  const rules = { allow: ["Bash(npm test)"], deny: [], ask: [] };
  const evaluatePermission = (cmd) => evaluateBashPermission(cmd, rules);
  const base = { env: {}, permissionMode: "default", evaluatePermission };

  const allowed = decideCompactRewrite("npm test", base);
  assert.equal(allowed.rewrite, true);
  assert.equal(allowed.permissionDecision, "allow");
  assert.ok(allowed.command.startsWith("agentify run --compact -- sh -c "));
});

test("default mode refuses to rewrite a command the user has not allowed", () => {
  const rules = { allow: ["Bash(npm test)"], deny: [], ask: [] };
  const evaluatePermission = (cmd) => evaluateBashPermission(cmd, rules);
  const base = { env: {}, permissionMode: "default", evaluatePermission };

  // Not in the allow list (go test is allowlisted-noisy but not user-allowed).
  assert.equal(decideCompactRewrite("go test ./...", base).rewrite, false);
  // Compound command is rejected even though its first segment is allowed.
  assert.equal(decideCompactRewrite("npm test && rm -rf build", base).rewrite, false);
  // No evaluator supplied at all → no rewrite.
  assert.equal(decideCompactRewrite("npm test", { env: {}, permissionMode: "default" }).rewrite, false);
});

test("default mode never rewrites when the command is denied or ask-gated", () => {
  const evaluatePermission = (cmd) => evaluateBashPermission(cmd, {
    allow: ["Bash(npm test:*)"],
    deny: ["Bash(npm test --prod)"],
    ask: ["Bash(npm test --slow)"],
  });
  const base = { env: {}, permissionMode: "default", evaluatePermission };
  assert.equal(decideCompactRewrite("npm test", base).rewrite, true);
  assert.equal(decideCompactRewrite("npm test --prod", base).rewrite, false);
  assert.equal(decideCompactRewrite("npm test --slow", base).rewrite, false);
});

test("unknown/missing permission mode is treated conservatively (no auto-approve)", () => {
  // No mode, no evaluator: must not rewrite.
  assert.equal(decideCompactRewrite("npm test", { env: {} }).rewrite, false);
  assert.equal(decideCompactRewrite("npm test", { env: {}, permissionMode: "manual" }).rewrite, false);
});

// --- quoting round-trip ----------------------------------------------------

test("the single-quote wrapper round-trips arbitrary command text through a shell", () => {
  for (const original of [
    "echo hello && echo world",
    "echo a | cat",
    "FOO=bar sh -c 'echo $FOO'",
    "printf 'tab\\there'",
    "echo \"double\" 'single'",
  ]) {
    const wrapped = `sh -c ${shellSingleQuote(original)}`;
    const viaWrap = execFileSync("sh", ["-c", wrapped], { encoding: "utf8" });
    const direct = execFileSync("sh", ["-c", original], { encoding: "utf8" });
    assert.equal(viaWrap, direct, `round-trip mismatch for: ${original}`);
  }
});

test("a rewritten allowlisted command executes exactly the original through a shell", () => {
  const original = "git log --format=%H && echo ROUNDTRIP_MARKER";
  // git log with && is allowlisted; a compound command only rewrites in the
  // ungated (auto/bypass) modes.
  // (A compound command needs a policy to rule out gated inner segments.)
  const decision = decideCompactRewrite(original, { env: {}, permissionMode: "auto", evaluatePermission: () => "none" });
  assert.equal(decision.rewrite, true);
  // Strip the `agentify run --compact -- ` prefix; the remainder is `sh -c '<original>'`.
  const tail = decision.command.replace(/^agentify run --compact -- /, "");
  const viaRewrite = execFileSync("sh", ["-c", tail], { encoding: "utf8", cwd: here });
  const direct = execFileSync("sh", ["-c", original], { encoding: "utf8", cwd: here });
  assert.equal(viaRewrite, direct);
  assert.ok(viaRewrite.includes("ROUNDTRIP_MARKER"));
});

test("decideCompactRewrite: stream merges, stderr discard and a cd prefix do not block the rewrite in auto mode", async () => {
  const { decideCompactRewrite } = await import("../src/core/compact-output.js");
  for (const command of [
    "npx jest -c jest.config.js 2>&1",
    "npm test 2>/dev/null",
    "cd packages/web && npm test 2>&1",
  ]) {
    const decision = decideCompactRewrite(command, { env: {}, permissionMode: "auto", evaluatePermission: () => "none" });
    assert.equal(decision.rewrite, true, command);
  }
  assert.equal(decideCompactRewrite("npm test > out.log", { env: {}, permissionMode: "auto" }).rewrite, false);
  assert.equal(decideCompactRewrite("npm test 2>&1 | tee out.log", { env: {}, permissionMode: "auto" }).rewrite, false);
  // Conservative modes still reject the compound cd form.
  const strict = decideCompactRewrite("cd web && npm test", { env: {}, permissionMode: "default", evaluatePermission: () => "allow" });
  assert.equal(strict.rewrite, false);
});

test("decideCompactRewrite: a deny/ask rule on ANY segment vetoes the rewrite in every mode", async () => {
  const { decideCompactRewrite, evaluateBashPermission } = await import("../src/core/compact-output.js");
  const rules = { allow: ["Bash(make)"], deny: ["Bash(git push:*)"], ask: ["Bash(npm publish:*)"] };
  const evaluatePermission = (cmd) => evaluateBashPermission(cmd, rules);
  for (const mode of ["auto", "bypassPermissions", "default"]) {
    assert.equal(decideCompactRewrite("make && git push origin main", { env: {}, permissionMode: mode, evaluatePermission }).rewrite, false, mode);
    assert.equal(decideCompactRewrite("npm test; npm publish --tag x", { env: {}, permissionMode: mode, evaluatePermission }).rewrite, false, mode);
  }
  // Without any policy, compound commands are left alone.
  assert.equal(decideCompactRewrite("make && git push", { env: {}, permissionMode: "auto" }).rewrite, false);
  // An ungated compound command with no matching deny/ask still rewrites.
  assert.equal(decideCompactRewrite("cd web && npm test 2>&1", { env: {}, permissionMode: "auto", evaluatePermission }).rewrite, true);
});

test("decideCompactRewrite: long-running variants are never wrapped", async () => {
  const { decideCompactRewrite } = await import("../src/core/compact-output.js");
  const opts = { env: {}, permissionMode: "auto", evaluatePermission: () => "none" };
  for (const command of ["npx jest --watchAll", "npm run test:watch", "pnpm run build:dev", "make run", "gradle bootRun", "./gradlew bootRun", "mvn spring-boot:run"]) {
    assert.equal(decideCompactRewrite(command, opts).rewrite, false, command);
  }
  for (const command of ["npx jest --watchAll=false", "npm run test", "make", "make test", "gradle test"]) {
    assert.equal(decideCompactRewrite(command, opts).rewrite, true, command);
  }
});

test("compactOutput keeps typed error lines such as TypeError and NullPointerException", async () => {
  const { compactOutput } = await import("../src/core/compact-output.js");
  const filler = Array.from({ length: 200 }, (_, i) => `info line ${i}`);
  const raw = [...filler.slice(0, 100), "TypeError: cannot read properties of undefined", "java.lang.NullPointerException at Foo.bar", ...filler.slice(100)].join("\n");
  const { text, elided } = compactOutput(raw, { family: "generic" });
  assert.equal(elided, true);
  assert.ok(text.includes("TypeError: cannot read properties of undefined"));
  assert.ok(text.includes("java.lang.NullPointerException at Foo.bar"));
});
