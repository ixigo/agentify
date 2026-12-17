import crypto from "node:crypto";
import http from "node:http";
import process from "node:process";

import { launchInTerminal, terminalLaunchInvocation } from "./terminal-launch.js";

const MAX_BODY_BYTES = 4096;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  // Compare against a fixed-length digest so length never leaks via timing.
  const ha = crypto.createHash("sha256").update(ab).digest();
  const hb = crypto.createHash("sha256").update(bb).digest();
  return crypto.timingSafeEqual(ha, hb) && ab.length === bb.length;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Token-gated loopback dashboard server. Only ever binds 127.0.0.1, never runs a
 * shell, and never trusts client-supplied cwd/command: every action re-reads the
 * session list and derives argv from the matched session.
 */
export async function startSessionsServer({
  listSessions,
  render,
  resumeArgv,
  openDesktop,
  launchTerminal,
  openUrl,
  host = "127.0.0.1",
  port = 0,
  idleMs = 30 * 60 * 1000,
  tokenBytes = 32,
} = {}) {
  const token = crypto.randomBytes(tokenBytes).toString("base64url");
  const launch = launchTerminal
    || ((invocation) => launchInTerminal(terminalLaunchInvocation(invocation, { platform: process.platform, env: process.env })));

  let actualPort = 0;
  let closed = false;
  let idleTimer = null;

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end("Internal error");
    });
  });

  function allowedHosts() {
    return new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  }
  function allowedOrigins() {
    return new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
  }

  function bumpIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { close(); }, idleMs);
    idleTimer.unref?.();
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    await new Promise((resolve) => server.close(() => resolve()));
  }

  async function handle(req, res) {
    bumpIdle();

    // Reject DNS-rebinding / foreign Host headers before anything else.
    if (!allowedHosts().has(req.headers.host)) {
      res.writeHead(421);
      res.end("Misdirected request");
      return;
    }

    const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);

    if (req.method === "GET" && url.pathname === "/") {
      if (!timingSafeEqualStr(url.searchParams.get("t") || "", token)) {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      const html = render(await listSessions(), { interactive: { token } });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      });
      res.end(html);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/action") {
      if (!timingSafeEqualStr(req.headers["x-agentify-token"] || "", token)) {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      if (!allowedOrigins().has(req.headers.origin)) {
        res.writeHead(403);
        res.end("Forbidden origin");
        return;
      }
      if ((req.headers["content-type"] || "").split(";")[0].trim() !== "application/json") {
        res.writeHead(415);
        res.end("Unsupported media type");
        return;
      }
      const raw = await readBody(req, MAX_BODY_BYTES);
      if (raw === null) {
        res.writeHead(413, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, message: "Request body too large" }));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, message: "Invalid JSON body" }));
        return;
      }
      const { id, action } = payload || {};
      // Re-read sessions every time: never trust a client-supplied cwd/command.
      const session = (await listSessions()).find((candidate) => candidate.id === id);
      if (!session) {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, message: "Unknown session" }));
        return;
      }

      let result;
      if (action === "desktop") {
        if (session.provider !== "claude") {
          res.writeHead(400, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, message: "Desktop handoff is Claude-only" }));
          return;
        }
        await openDesktop(session.id);
        result = { ok: true, message: "Opening in Claude Desktop" };
      } else if (action === "terminal") {
        await launch(resumeArgv(session));
        result = { ok: true, message: "Opening in a terminal" };
      } else if (action === "fork") {
        await launch(resumeArgv(session, { fork: true }));
        result = { ok: true, message: "Opening a fork in a terminal" };
      } else {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, message: "Unknown action" }));
        return;
      }

      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  actualPort = server.address().port;
  bumpIdle();

  const url = `http://127.0.0.1:${actualPort}/?t=${token}`;
  if (openUrl) await openUrl(url);

  return { url, token, port: actualPort, close };
}
