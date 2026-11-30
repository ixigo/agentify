import path from "node:path";
import fs from "node:fs/promises";

import { resolveLocalAgentifyPaths } from "./project-store.js";
import { ensurePrivateDir, writePrivateText } from "./fs.js";

const MAX_SAVED_OUTPUTS = 50;

// Cap an inline delegate result to `maxChars`, keeping the head (most of the
// budget) and the tail so both the opening and the conclusion survive. Pure:
// returns { truncated, text, originalChars, cappedChars }. The caller appends
// the pointer notice (which references the saved full text), so the budget here
// is for the content only.
export function capDelegateText(output, maxChars) {
  const text = String(output ?? "");
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) {
    return { truncated: false, text, originalChars: text.length, cappedChars: text.length };
  }
  // 80% head / 20% tail: delegate answers lead with the result and close with
  // caveats, so keep a slice of each rather than a single head window.
  const headBudget = Math.max(1, Math.floor(limit * 0.8));
  const tailBudget = Math.max(0, limit - headBudget);
  const head = text.slice(0, headBudget).replace(/\s+\S*$/, "");
  const tail = tailBudget > 0 ? text.slice(text.length - tailBudget).replace(/^\S*\s+/, "") : "";
  const capped = tail ? `${head}\n\n[... middle elided ...]\n\n${tail}` : head;
  return {
    truncated: true,
    text: capped,
    originalChars: text.length,
    cappedChars: capped.length,
  };
}

async function pruneSavedOutputs(dir) {
  try {
    const entries = await fs.readdir(dir);
    const files = entries.filter((name) => name.endsWith(".txt")).sort();
    if (files.length <= MAX_SAVED_OUTPUTS) return;
    const excess = files.slice(0, files.length - MAX_SAVED_OUTPUTS);
    await Promise.all(excess.map((name) => fs.unlink(path.join(dir, name)).catch(() => {})));
  } catch {
    // Best-effort.
  }
}

// Persist the full delegate result text to a private per-run file so the capped
// inline version can point at it. Prompts are stored only as hashes in
// delegations.jsonl, so the result text lives here, outside the jsonl. Returns
// the absolute path, or null if it could not be written.
export async function saveDelegateOutput(root, runId, text) {
  try {
    const paths = resolveLocalAgentifyPaths(root);
    const dir = path.join(paths.runtimeRoot, "delegate-output");
    await ensurePrivateDir(dir);
    const safeId = String(runId || "run").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "run";
    const file = path.join(dir, `${safeId}.txt`);
    await writePrivateText(file, String(text ?? ""));
    await pruneSavedOutputs(dir);
    return file;
  } catch {
    return null;
  }
}
