import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  evaluateRereadGuard,
  evaluateSearchRedirect,
  evaluateGuard,
  parseBashSearch,
  resetGuardState,
} from "../src/core/reread-guard.js";

async function tmpRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentify-guard-"));
}

function readPayload(filePath, extra = {}) {
  return { tool_name: "Read", session_id: "sess1234abcd", tool_input: { file_path: filePath }, ...extra };
}

// The guard features are opt-in; tests enable them explicitly.
const ON = { tokenSavings: { rereadGuard: true, searchRedirect: true } };

test("reread guard: first read allowed, identical reread denied, retry allowed, then denied again", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "a.txt");
    await fs.writeFile(file, "hello\nworld\n", "utf8");

    // 1) First read — allowed.
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);

    // 2) Identical reread — denied.
    const denied = await evaluateRereadGuard(root, ON, readPayload(file));
    assert.ok(denied && denied.decision === "deny");
    assert.match(denied.reason, /unchanged since you read it/i);

    // 3) Immediate identical retry — allowed (escape hatch).
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);

    // 4) Yet another identical read — denied again (escape is once-per-denial).
    const denied2 = await evaluateRereadGuard(root, ON, readPayload(file));
    assert.ok(denied2 && denied2.decision === "deny");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: a changed file is allowed on reread (mtime/size/hash detection)", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "b.txt");
    await fs.writeFile(file, "one\n", "utf8");
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);

    // Change the content, same path+range → must be allowed, not denied.
    await fs.writeFile(file, "one\ntwo\nthree\n", "utf8");
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);

    // And now an identical reread of the new content IS denied.
    const denied = await evaluateRereadGuard(root, ON, readPayload(file));
    assert.ok(denied && denied.decision === "deny");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: different offset/limit is a distinct read, not a repeat", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "c.txt");
    await fs.writeFile(file, Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"), "utf8");
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, offset: 1, limit: 10 } })), null);
    // Different range of the same file — allowed.
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, offset: 20, limit: 10 } })), null);
    // Repeat of the first range — denied.
    const denied = await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, offset: 1, limit: 10 } }));
    assert.ok(denied && denied.decision === "deny");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: a different PDF page range is a distinct read", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "doc.pdf");
    await fs.writeFile(file, "%PDF-1.4 fake\n", "utf8");
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, pages: "1-5" } })), null);
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, pages: "6-10" } })), null);
    const denied = await evaluateRereadGuard(root, ON, readPayload(file, { tool_input: { file_path: file, pages: "1-5" } }));
    assert.ok(denied && denied.decision === "deny");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: a subagent is never denied a file only the parent read", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "d.txt");
    await fs.writeFile(file, "parent-read\n", "utf8");
    // Parent reads twice: second is denied.
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);
    assert.ok((await evaluateRereadGuard(root, ON, readPayload(file)))?.decision === "deny");

    // A subagent (agent_id present) reads the same file — different key, allowed.
    const sub = readPayload(file, { agent_id: "agent-xyz-1" });
    assert.equal(await evaluateRereadGuard(root, ON, sub), null);
    // The subagent's own reread IS denied (isolation is per-agent, not disabled).
    assert.ok((await evaluateRereadGuard(root, ON, sub))?.decision === "deny");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: resetGuardState (compact/clear) re-allows a previously tracked read", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "e.txt");
    await fs.writeFile(file, "x\n", "utf8");
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);
    assert.ok((await evaluateRereadGuard(root, ON, readPayload(file)))?.decision === "deny");

    await resetGuardState(root, "sess1234abcd");
    // Tracking was wiped: the read is fresh again → allowed.
    assert.equal(await evaluateRereadGuard(root, ON, readPayload(file)), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard: disabled via config is a no-op", async () => {
  const root = await tmpRoot();
  try {
    const file = path.join(root, "f.txt");
    await fs.writeFile(file, "y\n", "utf8");
    const off = { tokenSavings: { rereadGuard: false } };
    assert.equal(await evaluateRereadGuard(root, off, readPayload(file)), null);
    assert.equal(await evaluateRereadGuard(root, off, readPayload(file)), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("parseBashSearch recognizes eligible whole-repo identifier searches only", () => {
  // Eligible
  assert.equal(parseBashSearch("grep -rn myFunction"), "myFunction");
  assert.equal(parseBashSearch("grep -r 'parseConfig' ."), "parseConfig");
  assert.equal(parseBashSearch("rg handleClick"), "handleClick");
  assert.equal(parseBashSearch('rg "renderDigest"'), "renderDigest");
  // Not eligible
  assert.equal(parseBashSearch("grep myFunction"), null, "grep without -r is not whole-tree");
  assert.equal(parseBashSearch("grep -rl myFunction"), null, "list-only mode");
  assert.equal(parseBashSearch("grep -rc myFunction"), null, "count-only mode");
  assert.equal(parseBashSearch("rg myFunction src/"), null, "narrowed to a path");
  assert.equal(parseBashSearch("rg 'foo.*bar'"), null, "regex, not a plain identifier");
  assert.equal(parseBashSearch("grep -rn foo src | head"), null, "piped/narrowed");
  assert.equal(parseBashSearch("cat file.txt"), null, "not a search");
  assert.equal(parseBashSearch("grep -rn myFunction | head -5"), null, "whole-repo search feeding a pipe");
  assert.equal(parseBashSearch("cd src && rg myFunction"), null, "chained command");
  assert.equal(parseBashSearch("rg myFunction > out.txt"), null, "redirected output");
  assert.equal(parseBashSearch("grep -rni myFunction"), null, "case-insensitive");
  assert.equal(parseBashSearch("rg -v myFunction"), null, "inverted");
  assert.equal(parseBashSearch("rg --files-with-matches myFunction"), null, "list mode");
  assert.equal(parseBashSearch("rg --count myFunction"), null, "count mode");
});

test("search redirect: denies with the index answer, then allows the identical retry", async () => {
  const root = await tmpRoot();
  try {
    const payload = {
      tool_name: "Grep",
      session_id: "sessSEARCH01",
      cwd: root,
      tool_input: { pattern: "doThing", output_mode: "content", path: root },
    };
    const deps = {
      getFreshness: async () => ({ index_status: "warm" }),
      query: async () => ({
        def: { definitions: [{ file_path: "src/core/thing.js", start_line: 10 }] },
        refs: { granularity: "call-site", references: [{ kind: "call", file_path: "src/app.js", line: 3 }] },
      }),
      estimateGrep: async () => 1200, // large raw grep output
    };
    const denied = await evaluateSearchRedirect(root, ON, payload, deps);
    assert.ok(denied && denied.decision === "deny");
    assert.match(denied.reason, /Agentify index/);
    assert.match(denied.reason, /src\/core\/thing\.js:10/);
    assert.match(denied.reason, /repeat the same search/);

    // Escape hatch: identical search right after the denial is allowed.
    assert.equal(await evaluateSearchRedirect(root, ON, payload, deps), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("search redirect: allows silently when the index is stale or the answer is not much smaller", async () => {
  const root = await tmpRoot();
  try {
    const payload = {
      tool_name: "Grep",
      session_id: "sessSEARCH02",
      cwd: root,
      tool_input: { pattern: "doThing", output_mode: "content", path: root },
    };
    // Stale index → allow.
    assert.equal(await evaluateSearchRedirect(root, ON, payload, {
      getFreshness: async () => ({ index_status: "stale" }),
      query: async () => ({ def: { definitions: [{ file_path: "a.js", start_line: 1 }] }, refs: { references: [] } }),
      estimateGrep: async () => 1200,
    }), null);

    // Fresh, but grep output is tiny → not worth redirecting → allow.
    assert.equal(await evaluateSearchRedirect(root, ON, payload, {
      getFreshness: async () => ({ index_status: "warm" }),
      query: async () => ({ def: { definitions: [{ file_path: "a.js", start_line: 1 }] }, refs: { references: [] } }),
      estimateGrep: async () => 30,
    }), null);

    // Unknown symbol (no definitions) → allow.
    assert.equal(await evaluateSearchRedirect(root, ON, payload, {
      getFreshness: async () => ({ index_status: "warm" }),
      query: async () => ({ def: { definitions: [] }, refs: { references: [] } }),
      estimateGrep: async () => 1200,
    }), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("search redirect: a non-identifier pattern or narrowed Grep is left alone", async () => {
  const root = await tmpRoot();
  try {
    const deps = {
      getFreshness: async () => ({ index_status: "warm" }),
      query: async () => ({ def: { definitions: [{ file_path: "a.js", start_line: 1 }] }, refs: { references: [] } }),
      estimateGrep: async () => 1200,
    };
    // files_with_matches mode → not a content search.
    assert.equal(await evaluateSearchRedirect(root, ON, {
      tool_name: "Grep", session_id: "s", cwd: root,
      tool_input: { pattern: "doThing", output_mode: "files_with_matches", path: root },
    }, deps), null);
    // narrowing path → not whole-repo.
    assert.equal(await evaluateSearchRedirect(root, ON, {
      tool_name: "Grep", session_id: "s", cwd: root,
      tool_input: { pattern: "doThing", output_mode: "content", path: path.join(root, "src") },
    }, deps), null);
    // regex, not a plain identifier.
    assert.equal(await evaluateSearchRedirect(root, ON, {
      tool_name: "Grep", session_id: "s", cwd: root,
      tool_input: { pattern: "do.*thing", output_mode: "content", path: root },
    }, deps), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("evaluateGuard dispatches by tool and never throws on a bad payload", async () => {
  const root = await tmpRoot();
  try {
    assert.equal(await evaluateGuard(root, ON, null), null);
    assert.equal(await evaluateGuard(root, ON, { tool_name: "Write" }), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reread guard and search redirect are off by default (opt-in)", async () => {
  const { isTokenSavingEnabled } = await import("../src/core/token-savings.js");
  const { buildManagedHooks } = await import("../src/core/integrations.js");
  assert.equal(isTokenSavingEnabled({}, "rereadGuard", {}), false);
  assert.equal(isTokenSavingEnabled({}, "searchRedirect", {}), false);
  assert.equal(isTokenSavingEnabled({}, "compactOutput", {}), true);
  assert.equal(isTokenSavingEnabled({ tokenSavings: { rereadGuard: true } }, "rereadGuard", {}), true);
  // The Read|Grep hook is only part of the managed set when opted in.
  assert.ok(!buildManagedHooks().PreToolUse.some((entry) => entry.matcher === "Read|Grep"));
  assert.ok(buildManagedHooks({ guard: true }).PreToolUse.some((entry) => entry.matcher === "Read|Grep"));
});
