import process from "node:process";

import { readHistoryItems } from "./ctx.js";
import { pickList } from "./tui.js";

// Scope toggles for `ctx history` (Tab cycles them in the TUI).
export const HISTORY_SCOPES = [
  { key: "all", label: "All" },
  { key: "commands", label: "Commands" },
  { key: "failures", label: "Failures" },
  { key: "edits", label: "Edits" },
  { key: "notes", label: "Notes" },
];

export function filterScope(items, scope) {
  switch (scope) {
    case "commands":
      return items.filter((i) => i.type === "cmd");
    case "failures":
      return items.filter((i) => i.type === "cmd" && i.fail);
    case "edits":
      return items.filter((i) => i.type === "edit");
    case "notes":
      return items.filter((i) => i.type === "note" || i.type === "decision");
    default:
      return items;
  }
}

// ISO timestamp → "MM-DD HH:MM:SS" for the list column.
function formatTime(ts) {
  const s = String(ts || "");
  return s ? s.slice(5, 19).replace("T", " ") : "";
}

const COLUMNS = [
  { key: (it) => formatTime(it.ts), label: "TIME", width: 14 },
  { key: (it) => it.type, label: "TYPE", width: 8 },
  { key: (it) => it.sid || "-", label: "SID", width: 8 },
  { key: (it) => it.text, label: "TEXT" },
];

export function historyLine(it) {
  return `${formatTime(it.ts)}  ${String(it.type).padEnd(8)}  ${(it.sid || "-").padEnd(8)}  ${it.text}`;
}

function wrapText(text, width) {
  const w = Math.max(10, width);
  const out = [];
  for (const para of String(text || "").split("\n")) {
    let line = para;
    while (line.length > w) {
      out.push(line.slice(0, w));
      line = line.slice(w);
    }
    out.push(line);
  }
  return out;
}

export async function collectHistory(root) {
  return readHistoryItems(root);
}

// `agentify ctx history`. Interactive TUI browser on a TTY; a plain list (or
// JSON with --json) otherwise. --limit bounds the non-interactive list
// (default 50); --scope picks the initial scope.
export async function runCtxHistory(root, config, args, { input = process.stdin, output = process.stdout } = {}) {
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50;
  const initialScope = HISTORY_SCOPES.some((s) => s.key === args.scope) ? args.scope : "all";
  const all = await collectHistory(root);
  const scoped = filterScope(all, initialScope);

  const interactive = !config.json && Boolean(input.isTTY) && Boolean(output.isTTY);
  if (!interactive) {
    const list = scoped.slice(0, limit);
    if (config.json) {
      output.write(`${JSON.stringify({ command: "ctx history", scope: initialScope, count: list.length, items: list }, null, 2)}\n`);
    } else if (list.length === 0) {
      output.write("No history recorded yet.\n");
    } else {
      output.write(`${list.map(historyLine).join("\n")}\n`);
    }
    return;
  }

  const result = await pickList({
    title: "agentify ctx history",
    items: scoped,
    columns: COLUMNS,
    filterText: (it) => `${it.type} ${it.sid || ""} ${it.text}`,
    scopes: HISTORY_SCOPES,
    initialScope,
    onScopeChange: async (key) => filterScope(all, key),
    actions: [
      { key: "enter", label: "print", id: "print" },
      { key: "y", label: "json", id: "json" },
    ],
    preview: (it) => wrapText(it.full || it.text, (output.columns || 80) - 2),
    input,
    output,
  });

  if (!result || !result.item) return;
  if (result.action === "json") {
    output.write(`${JSON.stringify(result.item.record)}\n`);
  } else {
    output.write(`${result.item.full || result.item.text}\n`);
  }
}
