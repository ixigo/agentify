import readline from "node:readline";
import process from "node:process";
import pc from "picocolors";

// A small, dependency-free interactive list picker in the spirit of Atuin's
// search UI: a full-screen alternate buffer, type-to-filter, arrow-key
// navigation, and a one-key scope toggle. Rendering is split out into a pure
// `renderFrame(state, { width, height, color })` so it is unit-testable without
// a real terminal; `pickList` owns only the stdin/stdout lifecycle.
//
// Key scheme (documented so callers stay in sync):
//   - typing              filters the list (every space-separated term must match)
//   - Up/Down/PgUp/PgDn/Home/End  move the selection
//   - Backspace           edits the query
//   - Tab                 cycles scopes (calls onScopeChange)
//   - Enter               the default action (the one declared with key "enter")
//   - Ctrl+<char>         a declared single-char action (e.g. Ctrl+Y)
//   - Esc / Ctrl-C        return null; so does `q` when the query is empty

const ELLIPSIS = "\u2026";

export function truncate(str, width) {
  const s = String(str ?? "");
  if (width <= 0) return "";
  if (s.length <= width) return s;
  if (width === 1) return ELLIPSIS;
  return s.slice(0, width - 1) + ELLIPSIS;
}

function pad(str, width) {
  const s = String(str ?? "");
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function cellValue(col, item) {
  const raw = typeof col.key === "function" ? col.key(item) : item?.[col.key];
  return String(raw ?? "");
}

// Width each column gets: declared `width` is fixed; the rest share what's left.
function layoutColumns(columns, width) {
  const gap = 2;
  const gaps = gap * Math.max(0, columns.length - 1);
  let fixed = 0;
  let flexCount = 0;
  for (const col of columns) {
    if (col.width) fixed += col.width;
    else flexCount += 1;
  }
  const remaining = Math.max(0, width - gaps - fixed - 2 /* row marker */);
  const flexWidth = flexCount > 0 ? Math.max(4, Math.floor(remaining / flexCount)) : 0;
  return columns.map((col) => ({ ...col, _w: col.width || flexWidth }));
}

function helpHints(state) {
  const hints = [];
  for (const action of state.actions || []) {
    hints.push(action.key === "enter" ? `\u21b5 ${action.label}` : `^${action.key.toUpperCase()} ${action.label}`);
  }
  if (state.scopes && state.scopes.length > 1) hints.push("\u21b9 scope");
  hints.push("\u2191\u2193 move", "esc quit");
  return hints.join("  \u00b7  ");
}

// Pure: given the picker state and terminal geometry, produce the full frame
// text. No I/O, no colour auto-detection — `color` decides styling.
export function renderFrame(state, { width = 80, height = 24, color = false } = {}) {
  const c = pc.createColors(Boolean(color));
  const lines = [];

  lines.push(c.bold(truncate(state.title || "", width)));

  if (state.scopes && state.scopes.length) {
    const scopeLine = state.scopes
      .map((s) => (s.key === state.scopeKey ? c.inverse(` ${s.label} `) : c.dim(` ${s.label} `)))
      .join("");
    lines.push(scopeLine);
  }

  lines.push(c.dim(truncate(helpHints(state), width)));

  const loading = state.loading ? c.dim(" (loading\u2026)") : "";
  lines.push(`${c.cyan(">")} ${state.query || ""}${c.dim("\u258f")}${loading}`);
  lines.push("");

  const cols = layoutColumns(state.columns || [], width);
  const headerRow = "  " + cols.map((col) => pad(truncate(col.label, col._w), col._w)).join("  ");
  lines.push(c.dim(truncate(headerRow, width)));

  const filtered = state.filtered || [];
  const previewLines = state.previewLines || [];
  const previewBlock = previewLines.length ? previewLines.length + 1 : 0;
  const avail = Math.max(1, height - lines.length - previewBlock);

  let start = 0;
  if (filtered.length > avail) {
    start = Math.min(
      Math.max(0, (state.selected || 0) - Math.floor(avail / 2)),
      filtered.length - avail,
    );
    start = Math.max(0, start);
  }

  if (filtered.length === 0) {
    lines.push(c.dim("  (no matches)"));
  }
  const visible = filtered.slice(start, start + avail);
  visible.forEach((item, i) => {
    const idx = start + i;
    const marker = idx === state.selected ? "> " : "  ";
    const row = cols.map((col) => pad(truncate(cellValue(col, item), col._w), col._w)).join("  ");
    const line = truncate(marker + row, width);
    lines.push(idx === state.selected ? c.inverse(line) : line);
  });

  if (previewLines.length) {
    lines.push(c.dim("\u2500".repeat(Math.min(width, 48))));
    for (const pl of previewLines) lines.push(truncate(pl, width));
  }

  return lines.join("\n");
}

// Filter + rank: case-insensitive, every space-separated term must be a
// substring; rank by summed match position (earlier matches first), stable on
// ties. Exported for unit testing.
export function filterItems(items, filterText, query) {
  const list = items || [];
  const q = String(query || "").trim().toLowerCase();
  if (!q) return list.slice();
  const terms = q.split(/\s+/);
  const scored = [];
  list.forEach((item, i) => {
    const text = String(filterText ? filterText(item) : "").toLowerCase();
    let score = 0;
    let ok = true;
    for (const term of terms) {
      const idx = text.indexOf(term);
      if (idx === -1) {
        ok = false;
        break;
      }
      score += idx;
    }
    if (ok) scored.push({ item, score, i });
  });
  scored.sort((a, b) => a.score - b.score || a.i - b.i);
  return scored.map((s) => s.item);
}

export async function pickList({
  title,
  items,
  columns,
  filterText,
  scopes,
  initialScope,
  onScopeChange,
  actions,
  preview,
  input = process.stdin,
  output = process.stdout,
}) {
  if (!input || !input.isTTY) {
    throw new Error("pickList requires an interactive TTY (stdin is not a TTY)");
  }

  const resolvedActions = actions && actions.length
    ? actions
    : [{ key: "enter", label: "select", id: "select" }];

  const state = {
    title,
    columns: columns || [],
    actions: resolvedActions,
    scopes: scopes && scopes.length ? scopes : null,
    scopeKey: initialScope || (scopes && scopes[0] && scopes[0].key) || null,
    query: "",
    items: items || [],
    filtered: [],
    selected: 0,
    loading: false,
    previewLines: [],
  };

  function recompute() {
    state.filtered = filterItems(state.items, filterText, state.query);
    if (state.selected >= state.filtered.length) state.selected = Math.max(0, state.filtered.length - 1);
    if (state.selected < 0) state.selected = 0;
    const current = state.filtered[state.selected];
    state.previewLines = preview && current ? preview(current) : [];
  }

  function dims() {
    return {
      width: output.columns || 80,
      height: output.rows || 24,
      color: !process.env.NO_COLOR && Boolean(output.isTTY),
    };
  }

  function render() {
    recompute();
    output.write("\x1b[2J\x1b[H" + renderFrame(state, dims()));
  }

  readline.emitKeypressEvents(input);
  const wasRaw = Boolean(input.isRaw);
  if (input.setRawMode) input.setRawMode(true);
  // Alternate screen buffer + hide cursor.
  output.write("\x1b[?1049h\x1b[?25l");

  return await new Promise((resolve, reject) => {
    let done = false;

    function cleanup() {
      if (done) return;
      done = true;
      input.removeListener("keypress", onKey);
      if (typeof output.removeListener === "function") output.removeListener("resize", onResize);
      process.removeListener("SIGINT", onSigint);
      if (input.setRawMode) input.setRawMode(wasRaw);
      // Show cursor + leave alternate screen. Always runs, even on error.
      output.write("\x1b[?25h\x1b[?1049l");
      if (typeof input.pause === "function") input.pause();
    }

    function finish(value) {
      cleanup();
      resolve(value);
    }

    function fail(err) {
      cleanup();
      reject(err);
    }

    function onSigint() {
      finish(null);
    }

    function onResize() {
      if (!done) render();
    }

    function selectedItem() {
      return state.filtered[state.selected] || null;
    }

    function onKey(str, keyArg) {
      const key = keyArg || {};
      try {
        if (key.ctrl && key.name === "c") {
          finish(null);
          return;
        }
        if (key.ctrl && key.name) {
          const action = state.actions.find((a) => a.key !== "enter" && String(a.key).toLowerCase() === key.name);
          if (action) {
            finish({ action: action.id, item: selectedItem() });
            return;
          }
        }
        switch (key.name) {
          case "escape":
            finish(null);
            return;
          case "return":
          case "enter": {
            const def = state.actions.find((a) => a.key === "enter") || state.actions[0];
            const item = selectedItem();
            finish(item ? { action: def.id, item } : null);
            return;
          }
          case "up":
            state.selected = Math.max(0, state.selected - 1);
            render();
            return;
          case "down":
            state.selected = Math.min(state.filtered.length - 1, state.selected + 1);
            render();
            return;
          case "pageup":
            state.selected = Math.max(0, state.selected - 10);
            render();
            return;
          case "pagedown":
            state.selected = Math.min(state.filtered.length - 1, state.selected + 10);
            render();
            return;
          case "home":
            state.selected = 0;
            render();
            return;
          case "end":
            state.selected = Math.max(0, state.filtered.length - 1);
            render();
            return;
          case "backspace":
            state.query = state.query.slice(0, -1);
            state.selected = 0;
            render();
            return;
          case "tab": {
            if (!state.scopes || !onScopeChange) return;
            const i = state.scopes.findIndex((s) => s.key === state.scopeKey);
            const next = state.scopes[(i + 1) % state.scopes.length];
            state.scopeKey = next.key;
            state.loading = true;
            render();
            Promise.resolve(onScopeChange(next.key))
              .then((newItems) => {
                if (done) return;
                state.items = newItems || [];
                state.loading = false;
                state.selected = 0;
                render();
              })
              .catch(fail);
            return;
          }
          default:
            break;
        }
        // `q` quits only when the query is empty; otherwise it is a normal char.
        if (str === "q" && state.query === "") {
          finish(null);
          return;
        }
        // Printable character → extend the query (excludes control bytes).
        if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
          state.query += str;
          state.selected = 0;
          render();
        }
      } catch (err) {
        fail(err);
      }
    }

    input.on("keypress", onKey);
    if (typeof output.on === "function") output.on("resize", onResize);
    process.on("SIGINT", onSigint);
    if (typeof input.resume === "function") input.resume();
    render();
  });
}
