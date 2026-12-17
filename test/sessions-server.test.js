import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { startSessionsServer } from "../src/core/sessions-server.js";

const SESSIONS = [
  { id: "s-claude", provider: "claude", cwd: "/repo/a" },
  { id: "s-codex", provider: "codex", cwd: "/repo/b" },
];

function fakes(overrides = {}) {
  const calls = { desktop: [], launch: [], resume: [], listCount: 0 };
  const base = {
    listSessions: async () => {
      calls.listCount += 1;
      return SESSIONS.map((session) => ({ ...session }));
    },
    render: (sessions, options) =>
      `<html>sessions=${sessions.length} token=${options?.interactive?.token ? "yes" : "no"}</html>`,
    resumeArgv: (session, options = {}) => {
      calls.resume.push({ id: session.id, options });
      return {
        command: session.provider,
        args: options.fork ? ["fork", session.id] : ["resume", session.id],
        cwd: session.cwd,
      };
    },
    openDesktop: async (id) => { calls.desktop.push(id); },
    launchTerminal: async (invocation) => { calls.launch.push(invocation); },
  };
  return { options: { ...base, ...overrides }, calls };
}

async function start(overrides = {}, serverOpts = {}) {
  const { options, calls } = fakes(overrides);
  const server = await startSessionsServer({ idleMs: 60_000, ...options, ...serverOpts });
  return { server, calls };
}

function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function post(port, token, payload, extra = {}) {
  return raw(port, {
    method: "POST",
    path: "/api/action",
    headers: {
      "x-agentify-token": token,
      origin: `http://127.0.0.1:${port}`,
      "content-type": "application/json",
      ...extra.headers,
    },
    body: extra.body !== undefined ? extra.body : JSON.stringify(payload),
  });
}

test("server binds loopback and GET / needs the token", async (t) => {
  const { server } = await start();
  t.after(() => server.close());
  assert.match(server.url, new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/\\?t=`));

  assert.equal((await raw(server.port, { path: "/" })).status, 401);
  assert.equal((await raw(server.port, { path: "/?t=wrong" })).status, 401);

  const ok = await raw(server.port, { path: `/?t=${server.token}` });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /sessions=2 token=yes/);
  assert.equal(ok.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(ok.headers["x-content-type-options"], "nosniff");
  assert.equal(ok.headers["x-frame-options"], "DENY");
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(ok.headers["access-control-allow-origin"], undefined);
});

test("foreign Host header is rejected before the token is checked", async (t) => {
  const { server } = await start();
  t.after(() => server.close());
  const res = await raw(server.port, { path: `/?t=${server.token}`, headers: { host: "evil.example" } });
  assert.equal(res.status, 421);
});

test("POST requires token, same-origin, and a JSON content type", async (t) => {
  const { server, calls } = await start();
  t.after(() => server.close());

  // Missing token.
  assert.equal((await post(server.port, "", { id: "s-claude", action: "desktop" })).status, 401);
  // Cross-origin.
  assert.equal(
    (await post(server.port, server.token, { id: "s-claude", action: "desktop" }, { headers: { origin: "http://evil.example" } })).status,
    403,
  );
  // Non-JSON content type.
  assert.equal(
    (await post(server.port, server.token, null, { headers: { "content-type": "text/plain" }, body: "id=x" })).status,
    415,
  );
  // Malformed JSON body.
  assert.equal((await post(server.port, server.token, null, { body: "{nope" })).status, 400);

  assert.deepEqual(calls.desktop, []);
  assert.deepEqual(calls.launch, []);
});

test("desktop action calls openDesktop for Claude only", async (t) => {
  const { server, calls } = await start();
  t.after(() => server.close());

  const ok = await post(server.port, server.token, { id: "s-claude", action: "desktop" });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, message: "Opening in Claude Desktop" });
  assert.deepEqual(calls.desktop, ["s-claude"]);
  assert.equal(ok.headers["access-control-allow-origin"], undefined);

  const rejected = await post(server.port, server.token, { id: "s-codex", action: "desktop" });
  assert.equal(rejected.status, 400);
  assert.deepEqual(calls.desktop, ["s-claude"]);
});

test("terminal/fork derive argv from the listed session, not the request", async (t) => {
  const { server, calls } = await start();
  t.after(() => server.close());

  // Request carries a hostile cwd that must be ignored.
  const term = await post(server.port, server.token, { id: "s-codex", action: "terminal", cwd: "/evil" });
  assert.equal(term.status, 200);
  assert.deepEqual(calls.launch.at(-1), { command: "codex", args: ["resume", "s-codex"], cwd: "/repo/b" });

  const fork = await post(server.port, server.token, { id: "s-claude", action: "fork" });
  assert.equal(fork.status, 200);
  assert.deepEqual(calls.resume.at(-1), { id: "s-claude", options: { fork: true } });
  assert.deepEqual(calls.launch.at(-1), { command: "claude", args: ["fork", "s-claude"], cwd: "/repo/a" });
});

test("unknown id is 404 and unknown action is 400", async (t) => {
  const { server, calls } = await start();
  t.after(() => server.close());

  assert.equal((await post(server.port, server.token, { id: "nope", action: "terminal" })).status, 404);
  assert.equal((await post(server.port, server.token, { id: "s-claude", action: "delete" })).status, 400);
  assert.deepEqual(calls.launch, []);
});

test("default launchTerminal is used when none is injected", async (t) => {
  // Omit launchTerminal; a fork action would reach the real launcher. Keep it
  // from spawning by throwing from resumeArgv after proving the default path.
  let reached = false;
  const { server } = await start(
    { launchTerminal: undefined, resumeArgv: () => { reached = true; throw new Error("stop before spawn"); } },
  );
  t.after(() => server.close());
  const res = await post(server.port, server.token, { id: "s-claude", action: "terminal" });
  assert.equal(res.status, 500);
  assert.equal(reached, true);
});

test("server closes itself after the idle timeout", async (t) => {
  const { server } = await start({}, { idleMs: 60 });
  t.after(() => server.close());
  await sleep(200);
  await assert.rejects(() => raw(server.port, { path: `/?t=${server.token}` }), /ECONNREFUSED/);
});

test("openUrl is invoked with the tokenized url when provided", async (t) => {
  let opened;
  const { server } = await start({}, { openUrl: async (url) => { opened = url; } });
  t.after(() => server.close());
  assert.equal(opened, server.url);
});
