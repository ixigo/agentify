import test from "node:test";
import assert from "node:assert/strict";

import { terminalLaunchInvocation, launchInTerminal } from "../src/core/terminal-launch.js";

const invocation = { command: "claude", args: ["--resume", "abc"], cwd: "/tmp/it's here/x" };

test("macOS writes a .command script that cds and escapes the single-quoted cwd", () => {
  const plan = terminalLaunchInvocation(invocation, { platform: "darwin", env: {} });
  assert.equal(plan.command, "open");
  assert.deepEqual(plan.args, ["-a", "Terminal", plan.file.path]);
  assert.equal(plan.file.mode, 0o700);
  assert.match(plan.file.path, /\.command$/);
  // The cwd's quote is escaped with the '\'' dance, and every token is quoted.
  assert.match(plan.file.contents, /cd '\/tmp\/it'\\''s here\/x' \|\| exit 1/);
  assert.match(plan.file.contents, /exec 'claude' '--resume' 'abc'/);
});

test("Linux passes cwd and argv as positional args, no shell interpolation", () => {
  const plan = terminalLaunchInvocation(invocation, { platform: "linux", env: { TERMINAL: "alacritty" } });
  assert.equal(plan.command, "alacritty");
  assert.deepEqual(plan.args, [
    "-e", "sh", "-c", 'cd "$1" && shift && exec "$@"', "sh",
    "/tmp/it's here/x", "claude", "--resume", "abc",
  ]);
  assert.equal(plan.file, undefined);
});

test("Linux falls back to x-terminal-emulator without $TERMINAL", () => {
  const plan = terminalLaunchInvocation(invocation, { platform: "linux", env: {} });
  assert.equal(plan.command, "x-terminal-emulator");
});

test("Windows uses wt.exe -d with the cwd as its own argument", () => {
  const plan = terminalLaunchInvocation(invocation, { platform: "win32", env: {} });
  assert.equal(plan.command, "wt.exe");
  assert.deepEqual(plan.args, ["-d", "/tmp/it's here/x", "claude", "--resume", "abc"]);
});

test("tmux wins over the platform branch when $TMUX is set", () => {
  const plan = terminalLaunchInvocation(invocation, { platform: "darwin", env: { TMUX: "/tmp/tmux-1/default,1,0" } });
  assert.equal(plan.command, "tmux");
  assert.deepEqual(plan.args, ["new-window", "-c", "/tmp/it's here/x", "claude", "--resume", "abc"]);
});

test("launchInTerminal spawns detached/unref'd and returns the plan", async () => {
  let spawned;
  let unreffed = false;
  const plan = { command: "echo", args: ["hi"] };
  const returned = await launchInTerminal(plan, {
    spawnImpl: (command, args, options) => {
      spawned = { command, args, options };
      return { unref: () => { unreffed = true; } };
    },
  });
  assert.equal(returned, plan);
  assert.equal(spawned.command, "echo");
  assert.deepEqual(spawned.args, ["hi"]);
  assert.equal(spawned.options.detached, true);
  assert.equal(spawned.options.stdio, "ignore");
  assert.equal(unreffed, true);
});
