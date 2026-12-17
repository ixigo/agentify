import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { renderFrame, filterItems, pickList } from "../src/core/tui.js";

const COLUMNS = [
  { key: (it) => it.time, label: "TIME", width: 8 },
  { key: (it) => it.text, label: "TEXT" },
];

function baseState(overrides = {}) {
  return {
    title: "History",
    columns: COLUMNS,
    actions: [
      { key: "enter", label: "print", id: "print" },
      { key: "y", label: "json", id: "json" },
    ],
    scopes: [
      { key: "all", label: "All" },
      { key: "cmd", label: "Commands" },
    ],
    scopeKey: "all",
    query: "",
    filtered: [
      { time: "09:00:00", text: "first item" },
      { time: "09:01:00", text: "second item" },
    ],
    selected: 0,
    loading: false,
    previewLines: [],
    ...overrides,
  };
}

test("renderFrame truncates cells to terminal width with an ellipsis", () => {
  const state = baseState({
    filtered: [{ time: "09:00:00", text: "x".repeat(200) }],
  });
  const frame = renderFrame(state, { width: 30, height: 24, color: false });
  for (const line of frame.split("\n")) {
    assert.ok(line.length <= 30, `line exceeds width: ${JSON.stringify(line)}`);
  }
  assert.ok(frame.includes("\u2026"), "expected an ellipsis for truncated content");
});

test("renderFrame marks the selected row and inverts it when colour is on", () => {
  const colored = renderFrame(baseState({ selected: 1 }), { width: 60, height: 24, color: true });
  assert.ok(colored.includes("\u001b[7m"), "selected row should use the inverse SGR code");

  const plain = renderFrame(baseState({ selected: 1 }), { width: 60, height: 24, color: false });
  const selectedLine = plain.split("\n").find((l) => l.includes("second item"));
  assert.ok(selectedLine.startsWith("> "), `selected row should carry the '> ' marker: ${selectedLine}`);
  const unselectedLine = plain.split("\n").find((l) => l.includes("first item"));
  assert.ok(unselectedLine.startsWith("  "), "unselected row should be indented, not marked");
});

test("renderFrame emits no ANSI escapes when colour is off (NO_COLOR path)", () => {
  const frame = renderFrame(baseState(), { width: 60, height: 24, color: false });
  assert.ok(!frame.includes("\u001b["), "no-colour frame must not contain SGR escapes");
});

test("renderFrame help line lists the action key bindings", () => {
  const frame = renderFrame(baseState(), { width: 120, height: 24, color: false });
  const help = frame.split("\n").find((l) => l.includes("print"));
  assert.ok(help.includes("\u21b5 print"), "Enter default action should be shown");
  assert.ok(help.includes("^Y json"), "Ctrl+Y action should be shown as ^Y");
  assert.ok(help.includes("scope"), "scope toggle should be listed when scopes exist");
});

test("renderFrame shows a loading marker during a scope change", () => {
  const frame = renderFrame(baseState({ loading: true }), { width: 60, height: 24, color: false });
  assert.ok(frame.includes("loading"), "loading marker expected");
});

test("filterItems requires every term and ranks by match position", () => {
  const items = [
    { t: "alpha beta" },
    { t: "beta alpha" },
    { t: "gamma" },
  ];
  const filterText = (it) => it.t;

  // All terms must match: "gamma" is excluded.
  const both = filterItems(items, filterText, "alpha beta");
  assert.equal(both.length, 2);

  // Ranked by earliest match position: a single term "beta" ranks the item
  // where it appears first ("beta alpha", index 0) ahead of "alpha beta" (6).
  const byBeta = filterItems(items, filterText, "beta");
  assert.equal(byBeta[0].t, "beta alpha");
  assert.equal(byBeta[1].t, "alpha beta");

  // Empty query returns everything unchanged.
  assert.equal(filterItems(items, filterText, "").length, 3);

  // Case-insensitive.
  assert.equal(filterItems(items, filterText, "GAMMA").length, 1);
});

// --- pickList end-to-end with fake TTY streams ---

function fakeStreams() {
  const input = new PassThrough();
  input.isTTY = true;
  const rawCalls = [];
  input.setRawMode = (value) => {
    rawCalls.push(value);
    input.isRaw = value;
    return input;
  };

  const output = new EventEmitter();
  output.columns = 80;
  output.rows = 24;
  output.isTTY = true;
  output.buf = "";
  output.write = (chunk) => {
    output.buf += chunk;
    return true;
  };

  return { input, output, rawCalls };
}

const E2E_OPTS = (input, output) => ({
  title: "pick",
  items: [
    { id: 1, text: "apple pie" },
    { id: 2, text: "banana split" },
    { id: 3, text: "cherry tart" },
  ],
  columns: [{ key: (it) => it.text, label: "TEXT" }],
  filterText: (it) => it.text,
  actions: [
    { key: "enter", label: "print", id: "print" },
    { key: "y", label: "json", id: "json" },
  ],
  input,
  output,
});

test("pickList throws when stdin is not a TTY", async () => {
  const input = new PassThrough();
  input.isTTY = false;
  await assert.rejects(
    () => pickList({ title: "x", items: [], columns: [], filterText: () => "", input, output: new EventEmitter() }),
    /not a TTY/,
  );
});

test("pickList: Down then Enter returns the default action on the moved selection", async () => {
  const { input, output, rawCalls } = fakeStreams();
  const promise = pickList(E2E_OPTS(input, output));
  input.emit("keypress", undefined, { name: "down" });
  input.emit("keypress", "\r", { name: "return" });
  const result = await promise;
  assert.deepEqual(result, { action: "print", item: { id: 2, text: "banana split" } });

  // Terminal state is entered and fully restored.
  assert.ok(output.buf.includes("\u001b[?1049h"), "should enter the alternate screen");
  assert.ok(output.buf.includes("\u001b[?25l"), "should hide the cursor");
  assert.ok(output.buf.includes("\u001b[?25h"), "should show the cursor on exit");
  assert.ok(output.buf.includes("\u001b[?1049l"), "should leave the alternate screen on exit");
  assert.deepEqual(rawCalls, [true, false], "raw mode on then off");
});

test("pickList: typing filters the list and Enter returns the match", async () => {
  const { input, output } = fakeStreams();
  const promise = pickList(E2E_OPTS(input, output));
  for (const ch of "cher") input.emit("keypress", ch, { name: ch });
  input.emit("keypress", "\r", { name: "return" });
  const result = await promise;
  assert.equal(result.item.id, 3);
});

test("pickList: Ctrl+Y returns the declared action id", async () => {
  const { input, output } = fakeStreams();
  const promise = pickList(E2E_OPTS(input, output));
  input.emit("keypress", "\u0019", { name: "y", ctrl: true });
  const result = await promise;
  assert.equal(result.action, "json");
  assert.equal(result.item.id, 1);
});

test("pickList: Esc returns null", async () => {
  const { input, output } = fakeStreams();
  const promise = pickList(E2E_OPTS(input, output));
  input.emit("keypress", "\u001b", { name: "escape" });
  assert.equal(await promise, null);
});

test("pickList: q on an empty query returns null", async () => {
  const { input, output } = fakeStreams();
  const promise = pickList(E2E_OPTS(input, output));
  input.emit("keypress", "q", { name: "q" });
  assert.equal(await promise, null);
});

test("pickList: Tab cycles scope and swaps items via onScopeChange", async () => {
  const { input, output } = fakeStreams();
  const scopeKeys = [];
  const promise = pickList({
    title: "pick",
    items: [{ id: 1, text: "all-item" }],
    columns: [{ key: (it) => it.text, label: "TEXT" }],
    filterText: (it) => it.text,
    scopes: [
      { key: "all", label: "All" },
      { key: "cmd", label: "Commands" },
    ],
    initialScope: "all",
    onScopeChange: async (key) => {
      scopeKeys.push(key);
      return [{ id: 9, text: "cmd-item" }];
    },
    actions: [{ key: "enter", label: "print", id: "print" }],
    input,
    output,
  });
  input.emit("keypress", "\t", { name: "tab" });
  // Let the onScopeChange promise settle before selecting.
  await new Promise((r) => setImmediate(r));
  input.emit("keypress", "\r", { name: "return" });
  const result = await promise;
  assert.deepEqual(scopeKeys, ["cmd"]);
  assert.equal(result.item.id, 9, "selection should come from the swapped-in scope items");
});
