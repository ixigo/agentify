import os from "node:os";
import path from "node:path";
import process from "node:process";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.js";
import { exists } from "./fs.js";
import { getHeadTree } from "./git.js";
import { ensureAgentifyGitignore } from "./gitignore.js";
import { readIndexMeta } from "./index-freshness.js";
import { resolveAgentifyPaths } from "./project-store.js";
import {
  addNote,
  clearContext,
  contextStatus,
  explainContext,
  isContextPaused,
  listDecisions,
  loadContextSnapshot,
  latestSessionId,
  matchContext,
  normalizeInjectionMode,
  pauseContext,
  precheckCommand,
  pushEvents,
  readCaptureComparison,
  recordContextDigestInjection,
  readHookPayload,
  readStdinText,
  renderContextDigest,
  renderMatchDigest,
  renderPrecheckWarning,
  resolveSummaryMode,
  resumeContext,
  summarizeSession,
  trackEvent,
  writeHandoff,
} from "./ctx.js";
import { runCtxHistory } from "./ctx-history.js";
import { compareCaptureSources } from "./acp/capture.js";
import { evaluateGuard, resetGuardState } from "./reread-guard.js";
import { writePrecompactHandoff, readPrecompactHandoff } from "./precompact.js";
import { decideCompactRewrite, evaluateBashPermission } from "./compact-output.js";
import { isTokenSavingEnabled, recordTokenSavings } from "./token-savings.js";
import { getPromptFromArgs } from "./cli-args.js";
import { bold, dim, error, log, success } from "./ui.js";

async function loadConfigSafe(root) {
  try {
    return await loadConfig(root, {});
  } catch {
    return {};
  }
}

async function readJsonSafe(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// Merge the Bash permission rule sets from the settings files Claude Code reads:
// the user settings (~/.claude/settings.json), the project settings
// (<project>/.claude/settings.json), and the local project override
// (.claude/settings.local.json). Best-effort — a missing or malformed file
// contributes nothing, so the hook never fails on it.
//
// Trust gate: project-level allow rules are honored only when the user has
// accepted Claude Code's trust dialog for that folder (or an ancestor) in
// ~/.claude.json. Otherwise an untrusted checkout could ship a settings file
// whose allow rules make this hook emit permissionDecision "allow" — rules
// Claude Code itself would ignore there. Deny/ask rules always count, from
// every source including managed (enterprise) settings, since they can only
// make the hook more conservative.
const MANAGED_SETTINGS_PATHS = [
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "/etc/claude-code/managed-settings.json",
];

export async function isClaudeProjectTrusted(projectDir, homeDir = os.homedir()) {
  const state = await readJsonSafe(path.join(homeDir, ".claude.json"));
  const projects = state && typeof state.projects === "object" && state.projects ? state.projects : null;
  if (!projects) return false;
  let current = path.resolve(projectDir);
  for (;;) {
    if (projects[current]?.hasTrustDialogAccepted === true) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export async function loadClaudePermissionRules(projectDir, homeDir = os.homedir(), { managedPaths = MANAGED_SETTINGS_PATHS, includeAllow = true } = {}) {
  // ~/.claude.json can be large; read it only when allow rules matter.
  const trusted = includeAllow ? await isClaudeProjectTrusted(projectDir, homeDir) : false;
  const sources = [
    ...managedPaths.map((file) => ({ file, allowCounts: false })),
    { file: path.join(homeDir, ".claude", "settings.json"), allowCounts: includeAllow },
    { file: path.join(projectDir, ".claude", "settings.json"), allowCounts: trusted },
    { file: path.join(projectDir, ".claude", "settings.local.json"), allowCounts: trusted },
  ];
  const rules = { allow: [], deny: [], ask: [] };
  for (const { file, allowCounts } of sources) {
    const data = await readJsonSafe(file);
    const perms = data && typeof data === "object" ? data.permissions : null;
    if (perms && typeof perms === "object") {
      for (const key of ["allow", "deny", "ask"]) {
        if (key === "allow" && !allowCounts) continue;
        if (Array.isArray(perms[key])) rules[key].push(...perms[key]);
      }
    }
  }
  return rules;
}

// A user-input error (an unknown/ambiguous --supersedes id, empty text, an
// unknown note type) should read as a single clear line with a non-zero exit,
// not a Node stack trace. JSON callers get a structured error on stdout.
function reportCtxUserError(config, command, err) {
  const message = err instanceof Error ? err.message : String(err);
  if (config.json) {
    console.log(JSON.stringify({ command, error: message }, null, 2));
  } else {
    error(message);
  }
  process.exitCode = 1;
}

function resolveInjectionMode(config, env = process.env) {
  // Env override first: eval context ablations flip the mode per attempt
  // without touching the workspace's committed config.
  const envMode = String(env.AGENTIFY_CTX_INJECTION || "").trim();
  if (envMode) {
    return normalizeInjectionMode(envMode);
  }
  return normalizeInjectionMode(config.context?.injection);
}

export async function runCtxHook(action, root) {
  // Hook-invoked paths must never fail or pollute the transcript with errors.
  try {
    const payload = await readHookPayload();
    if (action === "track") {
      const result = await trackEvent(root, payload);
      if (
        result.tracked
        && payload?.hook_event_name === "SessionEnd"
        && payload?.session_id
      ) {
        await maybeSpawnSessionSummary(root, String(payload.session_id));
      }
      return;
    }

    if (await isContextPaused(root)) {
      return;
    }
    const config = await loadConfigSafe(root);

    // PreToolUse guard (ctx guard --hook): a token-saving DENY of a redundant
    // Read reread or a whole-repo identifier search the index can answer. Runs
    // regardless of injection mode (it is an intervention, not digest injection)
    // but, like everything here, stays inert while tracking is paused. Fails
    // open: evaluateGuard never throws, and a null decision means "allow".
    if (action === "guard") {
      const decision = await evaluateGuard(root, config, payload);
      if (decision && decision.decision === "deny") {
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: decision.reason,
          },
        })}\n`);
      }
      return;
    }

    // PreCompact (ctx precompact --hook): write a dense handoff for this session
    // and reset the reread guard (compaction invalidates its "you still hold it"
    // assumption). The handoff is injected by the next SessionStart(compact).
    if (action === "precompact") {
      await writePrecompactHandoff(root, config, payload);
      return;
    }

    // SessionStart (ctx load --hook): keep the structural index current without
    // a manual `agentify scan`. Independent of context-injection mode (it has
    // its own config switch) but, like everything else here, skipped while
    // tracking is paused. Best-effort and fast: the hook pays only a cheap HEAD
    // probe; the full freshness re-check and any rebuild run in a detached child.
    if (action === "load") {
      await maybeRefreshStaleIndex(root, config);
      // A SessionStart that follows a compaction (or an explicit clear) breaks
      // the reread guard's "the agent still holds what it read" assumption, so
      // its tracking is reset for this session.
      if (payload?.source === "compact" || payload?.source === "clear") {
        await resetGuardState(root, payload?.session_id);
      }
    }

    if (action === "precheck") {
      // A PreToolUse failed-command warning is a safety signal, NOT context
      // digest injection, so it must run regardless of the injection mode. In
      // particular the ACP proxy sets AGENTIFY_CTX_INJECTION=off on a downstream
      // it injects for (to avoid double injection); prechecks must survive that.
      // A whole-repo identifier grep/rg the warm index can answer in far fewer
      // tokens is redirected (deny + index answer; repeating it is allowed).
      if (String(payload?.tool_name || "") === "Bash") {
        const redirect = await evaluateGuard(root, config, payload);
        if (redirect && redirect.decision === "deny") {
          process.stdout.write(`${JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: redirect.reason,
            },
          })}\n`);
          return;
        }
      }
      const warning = await precheckCommand(root, payload);
      // PreToolUse hooks communicate via structured JSON; plain stdout is ignored.
      const hookOutput = { hookEventName: "PreToolUse" };
      if (warning) {
        hookOutput.additionalContext = renderPrecheckWarning(warning);
      }
      // Transparently route known-noisy Bash commands through
      // `agentify run --compact` via updatedInput, so their output lands
      // compacted in the agent's context — WITHOUT ever weakening the user's
      // permission posture. The decision is driven by the payload's
      // permission_mode (verified present in Claude Code 2.1.332):
      //   - bypassPermissions / auto: rewrite, no permissionDecision (the
      //     existing flow / the auto-mode classifier judges the readable
      //     rewritten command exactly as it would the original).
      //   - every other mode: rewrite only a single-segment command the user has
      //     explicitly allowed in their own permissions.allow (and not denied or
      //     ask-gated), carrying permissionDecision "allow" — equivalent to the
      //     original being allowed. We never auto-approve a command the user did
      //     not already allow, and never a compound command.
      // Gated on the compactOutput switch; decideCompactRewrite also enforces the
      // conservative noisy-command allowlist/denylist, skips redirects and
      // interactive/watch flags, and honors AGENTIFY_RAW / `# agentify:raw`. Only
      // Claude Code and Codex send a PreToolUse Bash payload here; Codex that does
      // not support updatedInput simply ignores it, so nothing breaks.
      if (isTokenSavingEnabled(config, "compactOutput")
          && payload?.hook_event_name === "PreToolUse"
          && String(payload?.tool_name || "") === "Bash") {
        const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
        const projectDir = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : root;
        // Cheap pre-pass with no policy: most Bash calls (ls, sed, grep…) are not
        // allowlisted, so they never pay for reading the settings files.
        const prepass = decideCompactRewrite(toolInput.command, {
          permissionMode: "bypassPermissions",
          evaluatePermission: () => "none",
        });
        let decision = prepass;
        if (prepass.rewrite) {
          const ungated = ["bypassPermissions", "auto"].includes(String(payload.permission_mode || ""));
          const rules = await loadClaudePermissionRules(projectDir, os.homedir(), { includeAllow: !ungated });
          decision = decideCompactRewrite(toolInput.command, {
            permissionMode: payload.permission_mode,
            evaluatePermission: (cmd) => evaluateBashPermission(cmd, rules),
          });
        }
        if (decision.rewrite) {
          hookOutput.updatedInput = { ...toolInput, command: decision.command };
          if (decision.permissionDecision) {
            hookOutput.permissionDecision = decision.permissionDecision;
            hookOutput.permissionDecisionReason = "Agentify: the original command is in your permissions.allow, so it is approved and run through `agentify run --compact` for compacted output.";
          }
        }
      }
      if (hookOutput.additionalContext || hookOutput.updatedInput) {
        process.stdout.write(`${JSON.stringify({ hookSpecificOutput: hookOutput })}\n`);
      }
      return;
    }

    const mode = resolveInjectionMode(config);
    if (mode === "off") {
      return;
    }

    if (action === "load") {
      const snapshot = await loadContextSnapshot(root);
      // After a compaction, inject the dense PreCompact handoff for THIS session
      // INSTEAD OF the full cross-session digest, and record the tokens saved
      // (full digest that would have gone in vs. the handoff that did).
      if (payload?.source === "compact") {
        const handoff = await readPrecompactHandoff(root, payload?.session_id);
        if (handoff) {
          const fullDigest = renderContextDigest(snapshot);
          await recordTokenSavings(root, {
            feature: "precompactHandoff",
            sid: payload?.session_id,
            before: fullDigest,
            after: handoff,
          });
          process.stdout.write(`${handoff}\n`);
          return;
        }
      }
      if (mode === "digest") {
        const digest = renderContextDigest(snapshot);
        if (digest) {
          await recordContextDigestInjection(root, snapshot, digest, { sessionId: payload?.session_id });
          process.stdout.write(`${digest}\n`);
        }
        return;
      }
      // relevant mode: a one-line pointer only — matched context arrives with
      // each prompt via the UserPromptSubmit hook.
      if (snapshot.summary.eventCount > 0 || snapshot.notes.length > 0) {
        process.stdout.write(`Agentify is tracking context here (${snapshot.notes.length} note(s), ${snapshot.summary.eventCount} recent event(s)). Related notes are injected per task; run \`agentify ctx load\` for the full digest.\n`);
      }
      return;
    }

    if (action === "match") {
      if (mode !== "relevant") {
        return;
      }
      const prompt = String(payload?.prompt || "");
      if (!prompt.trim()) {
        return;
      }
      const matches = await matchContext(root, prompt, { sessionId: payload?.session_id, config });
      if (matches.digest) {
        process.stdout.write(`${matches.digest}\n`);
      }
      return;
    }
  } catch {
    // Swallow all hook errors: a broken hook must not block the agent.
  }
}

// SessionStart index refresh. Spawns a detached `agentify scan --index-only`
// when an existing index is stale relative to HEAD, so query/risk/test_select
// stop answering from a stale index without anyone remembering to scan by hand.
// Design constraints:
//  - Never build an index where none exists: a first build stays an explicit
//    opt-in via `agentify scan`, so a bare repo is left untouched.
//  - Keep the hook fast: the parent only reads the index metadata and HEAD
//    (a cheap probe, no dirty-tree hashing); the full freshness re-check and
//    any rebuild run in the detached child. "Stale relative to HEAD" means the
//    committed HEAD tree moved — uncommitted edits are deliberately NOT a
//    trigger (the per-query staleness note covers those; rebuilding on every
//    edit churns). The probe compares the HEAD tree, the same signal runScan's
//    warm-reuse check uses, so a spawn always leads to a real rebuild (never a
//    warm reuse that leaves the index stale and re-spawns next session).
//  - No double-scan: the child's `scan` takes the index-refresh lock, so
//    concurrent sessions serialize and extra spawns exit as no-ops.
//  - No working-tree writes: --index-only refreshes only the gitignored index.
//
// Returns the spawned child, or null when no refresh was scheduled. `options.spawn`
// is an injection seam for tests so the decision can be exercised without
// launching a real scan.
export async function maybeRefreshStaleIndex(root, config, options = {}) {
  try {
    if (config.index?.refreshOnStart === false) {
      return null;
    }
    const artifactPaths = await resolveAgentifyPaths(root, config);
    if (!(await exists(artifactPaths.indexDb))) {
      // No index yet — never build one uninvited.
      return null;
    }
    const [meta, headTree] = await Promise.all([
      readIndexMeta(artifactPaths.indexMetaPath),
      getHeadTree(root),
    ]);
    if (!headTree || headTree === "nogit") {
      // Can't assess staleness relative to HEAD (no commit / not a work tree /
      // transient git error) — getHeadTree returns the "nogit" sentinel there.
      return null;
    }
    if (meta && meta.indexed_tree === headTree) {
      // Index already covers the current HEAD tree; nothing to refresh.
      return null;
    }
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");
    const spawnFn = options.spawn || spawn;
    // Detached so the hook returns immediately; the child re-checks freshness,
    // reuses a warm index or rebuilds a stale one, and serializes on the lock.
    const child = spawnFn(process.execPath, [cliPath, "scan", "--index-only", "--root", root], {
      detached: true,
      stdio: "ignore",
    });
    if (child && typeof child.unref === "function") {
      child.unref();
    }
    return child;
  } catch {
    // Best-effort: a refresh that cannot be scheduled must never affect the hook.
    return null;
  }
}

async function maybeSpawnSessionSummary(root, sessionId) {
  try {
    const config = await loadConfig(root, {});
    if (resolveSummaryMode(config) === "off") {
      return;
    }
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");
    // Detached so the SessionEnd hook returns immediately; the summary lands
    // asynchronously via a delegated fast-model call.
    const child = spawn(process.execPath, [cliPath, "ctx", "summarize", "--session", sessionId, "--hook", "--root", root], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Best-effort: never block the hook.
  }
}

export async function runCtxCommand(root, config, args, subcommand) {
  const isHookMode = args.hook === true;

  switch (subcommand) {
    case "track": {
      if (isHookMode) {
        await runCtxHook("track", root);
        return;
      }
      const payload = await readHookPayload();
      const result = await trackEvent(root, payload);
      console.log(JSON.stringify({ command: "ctx track", ...result }, null, 2));
      return;
    }

    case "push": {
      // Generic NDJSON ingest for harnesses without hooks or the ACP proxy:
      // read events from --file or stdin, one JSON object per line.
      const input = typeof args.file === "string"
        ? await fs.readFile(args.file, "utf8")
        : await readStdinText();
      const result = await pushEvents(root, input, { source: args.source });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx push", ...result }, null, 2));
        return;
      }
      if (result.paused) {
        log("Context tracking is paused; nothing pushed. Resume with `agentify ctx resume`.");
        return;
      }
      const reasons = result.rejections.slice(0, 3).map((r) => `line ${r.line}: ${r.reason}`);
      success(`pushed ${result.pushed}, rejected ${result.rejected}`);
      for (const reason of reasons) {
        log(dim(reason));
      }
      if (result.rejections.length > reasons.length) {
        log(dim(`… and ${result.rejections.length - reasons.length} more`));
      }
      return;
    }

    case "match": {
      if (isHookMode) {
        await runCtxHook("match", root);
        return;
      }
      const prompt = getPromptFromArgs(args, 2);
      if (!prompt) {
        throw new Error('ctx match requires a prompt: agentify ctx match "<task>"');
      }
      const matches = await matchContext(root, prompt, { sessionId: args.session, recordInjection: false, config });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx match", ...matches }, null, 2));
      } else {
        log(renderMatchDigest(matches) || "No related context found.");
      }
      return;
    }

    case "explain": {
      const prompt = getPromptFromArgs(args, 2);
      if (!prompt) {
        throw new Error('ctx explain requires a task: agentify ctx explain "<task>"');
      }
      const result = await explainContext(root, config, prompt, { sessionId: args.session, profile: args.profile });
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const policy = result.policy;
      log(`${bold("Context policy")} ${dim(`(${policy.policy_version})`)}`);
      log(`Profile: ${bold(policy.resolved_profile)} ${dim(`(${policy.profile_source})`)}`);
      log(`Budget:  ${bold(String(policy.max_injected_tokens))} tokens ${dim(`(${policy.budget_source}: ${policy.budget_reason})`)} — reserves: decisions ${policy.reserves.decisions}, failures ${policy.reserves.failures}`);
      if (policy.min_score !== null) log(`Min score: ${policy.min_score}`);
      if (policy.max_age_days !== null) log(`Max age: ${policy.max_age_days} day(s)`);
      log(`Match:   ${result.candidates.length} candidate(s), ${result.selected_items} selected, ~${result.budget.rendered_tokens} rendered token(s), ${result.match_ms}ms`);
      if (result.candidates.length === 0) {
        log(dim("No related context found — nothing would be injected."));
        return;
      }
      log("");
      for (const candidate of result.candidates) {
        const status = candidate.selected ? (candidate.truncated ? "TRUNC " : "inject") : "skip  ";
        const detail = candidate.selected && !candidate.truncated ? "" : ` — ${candidate.reason}`;
        log(`  [${status}] ${candidate.type.padEnd(8)} ${dim(`score ${candidate.score} · ~${candidate.tokens} tok${candidate.age_days !== null ? ` · ${candidate.age_days}d old` : ""}`)} ${candidate.key}${detail}`);
      }
      if (result.digest) {
        log("");
        log(dim("Would inject:"));
        log(result.digest);
      }
      log("");
      log(dim("Dry run: nothing was recorded as seen and no telemetry was written."));
      return;
    }

    case "guard": {
      // Only meaningful as a PreToolUse hook (it reads a stdin payload and
      // emits a deny decision); the non-hook form is a no-op for symmetry.
      if (isHookMode) {
        await runCtxHook("guard", root);
      }
      return;
    }

    case "precompact": {
      if (isHookMode) {
        await runCtxHook("precompact", root);
      }
      return;
    }

    case "precheck": {
      if (isHookMode) {
        await runCtxHook("precheck", root);
        return;
      }
      const command = getPromptFromArgs(args, 2);
      if (!command) {
        throw new Error('ctx precheck requires a command: agentify ctx precheck "<command>"');
      }
      const warning = await precheckCommand(root, {
        tool_name: "Bash",
        tool_input: { command },
        session_id: args.session,
      }, { recordInjection: false });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx precheck", warning }, null, 2));
      } else {
        log(warning ? renderPrecheckWarning(warning) : "No prior failure recorded for this command.");
      }
      return;
    }

    case "load": {
      if (isHookMode) {
        await runCtxHook("load", root);
        return;
      }
      // --all surfaces superseded notes too (marked), for inspection; the hook
      // and the default manual load keep injecting only live notes.
      const includeSuperseded = args.all === true;
      const snapshot = await loadContextSnapshot(root, { includeSuperseded });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx load", ...snapshot }, null, 2));
      } else {
        const digest = renderContextDigest(snapshot);
        // Only a default load records an injection; --all is an inspection view.
        if (!includeSuperseded) {
          await recordContextDigestInjection(root, snapshot, digest, { sessionId: args.session });
        }
        log(digest || "No tracked context yet. Context accrues automatically once `agentify install` hooks are active.");
      }
      return;
    }

    case "note": {
      const text = getPromptFromArgs(args, 2);
      let result;
      try {
        result = await addNote(root, text, { session: args.session, type: args.type, supersedes: args.supersedes });
      } catch (err) {
        if (!err?.supersedesError) throw err;
        reportCtxUserError(config, "ctx note", err);
        return;
      }
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx note", ...result }, null, 2));
      } else {
        const supersededNote = result.record.supersedes ? ` (supersedes #${result.record.supersedes})` : "";
        success(`${result.record.type === "decision" ? "Decision recorded" : "Noted"} #${result.record.id}${supersededNote}.`);
      }
      return;
    }

    case "decision": {
      // Shorthand: `agentify ctx decision "<text>"` === `ctx note --type decision`.
      const text = getPromptFromArgs(args, 2);
      let result;
      try {
        result = await addNote(root, text, { session: args.session, type: "decision", supersedes: args.supersedes });
      } catch (err) {
        if (!err?.supersedesError) throw err;
        reportCtxUserError(config, "ctx decision", err);
        return;
      }
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx decision", ...result }, null, 2));
      } else {
        const supersededNote = result.record.supersedes ? ` (supersedes #${result.record.supersedes})` : "";
        success(`Decision recorded #${result.record.id}${supersededNote}.`);
      }
      return;
    }

    case "decisions": {
      // --all includes superseded decisions, marked with what superseded them.
      const result = await listDecisions(root, getPromptFromArgs(args, 2), { includeSuperseded: args.all === true });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx decisions", ...result }, null, 2));
        return;
      }
      if (result.decisions.length === 0) {
        log(result.query
          ? `No decisions matching "${result.query}". Run \`agentify ctx decisions\` to list all.`
          : 'No decisions recorded yet. Record one with `agentify ctx decision "chose X over Y because Z"`.');
        return;
      }
      log(result.query ? `Decisions matching "${result.query}":` : "Decisions on record:");
      for (const decision of result.decisions) {
        const stale = Array.isArray(decision.stale_refs) && decision.stale_refs.length > 0
          ? ` ${dim(`(stale? missing: ${decision.stale_refs.join(", ")})`)}`
          : "";
        const superseded = decision.superseded_by
          ? ` ${dim(`(superseded by #${decision.superseded_by.id})`)}`
          : "";
        const provenance = decision.cross_branch
          ? ` ${dim(`(written on ${decision.cross_branch})`)}`
          : "";
        log(`- [${String(decision.ts || "").slice(0, 10)}] ${dim(`#${decision.id}`)} ${decision.note}${stale}${provenance}${superseded}`);
      }
      return;
    }

    case "status": {
      const result = await contextStatus(root);
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.paused) {
          log(`${bold("Tracking: paused")} — resume with \`agentify ctx resume\``);
        }
        log(`Events: ${bold(String(result.event_count))} across ${bold(String(result.session_count))} session(s)`);
        log(`Notes:  ${bold(String(result.note_count))}`);
        log(`Log:    ${dim(result.events_path)} (${result.event_log_bytes} bytes)`);
        if (result.last_event_at) {
          log(`Last activity: ${result.last_event_at}`);
        }
        for (const item of result.hot_files.slice(0, 5)) {
          log(`  ${item.file} ${dim(`(${item.edits} edits)`)}`);
        }
      }
      return;
    }

    case "handoff": {
      const result = await writeHandoff(root, { task: getPromptFromArgs(args, 2) });
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        success(`Handoff written: ${result.relative_path}`);
      }
      return;
    }

    case "summarize": {
      if (isHookMode) {
        try {
          await summarizeSession(root, config, args.session, {});
        } catch {
          // Hook-spawned: never fail.
        }
        return;
      }
      const sessionId = args.session || await latestSessionId(root);
      if (!sessionId) {
        throw new Error("ctx summarize found no tracked sessions; pass --session <id>");
      }
      const result = await summarizeSession(root, config, sessionId, {});
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.status === "written") {
        success(`Session ${result.sid} summarized.`);
        log(result.record.summary);
      } else {
        log(`No summary written (${result.status}).`);
      }
      return;
    }

    case "share": {
      const enable = args.off !== true;
      const result = await ensureAgentifyGitignore(root, { shared: enable, dryRun: config.dryRun });
      if (config.json) {
        console.log(JSON.stringify({ command: "ctx share", shared: result.shared, gitignore: result.path, status: result.status }, null, 2));
      } else if (enable) {
        success("Team-shared notes enabled.");
        log(".agentify/context/notes.jsonl is now committable — commit it and teammates' agents pick your notes up.");
        log(dim("Everything else under .agentify/ stays local. Disable with `agentify ctx share --off`."));
      } else {
        success("Team-shared notes disabled; .agentify/ is fully local again.");
      }
      return;
    }

    case "pause": {
      const result = await pauseContext(root);
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        success("Context tracking paused. New sessions start clean; nothing is tracked until `agentify ctx resume`.");
      }
      return;
    }

    case "resume": {
      const result = await resumeContext(root);
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        success(result.was_paused ? "Context tracking resumed." : "Context tracking was not paused.");
      }
      return;
    }

    case "clear": {
      const result = await clearContext(root, { archive: args.archive !== false });
      if (config.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.archived.length > 0) {
          success("Context cleared.");
          for (const item of result.archived) {
            log(`archived: ${dim(item)}`);
          }
        } else {
          success("Context cleared (nothing to archive).");
        }
        if (result.shared_notes_preserved) {
          log(dim("Shared repo notes were left untouched (clear them from the main worktree)."));
        }
      }
      return;
    }

    case "history": {
      await runCtxHistory(root, config, args);
      return;
    }

    case "capture-report": {
      // Fidelity comparison (#337): contrast what the ACP proxy captured against
      // what the hooks captured for the same session(s). Reads events.jsonl
      // (hooks) and the proxy's acp-capture.jsonl side-log.
      const { hookEvents, proxyEvents } = await readCaptureComparison(root);
      const report = compareCaptureSources({ hookEvents, proxyEvents });
      if (config.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      const show = (entry) => `${entry.value} ${dim(`(session ${entry.sid})`)}`;
      log(bold("ACP capture vs. hooks — fidelity comparison"));
      log(`Sessions: hooks ${report.sessions.hooks.length}, proxy ${report.sessions.proxy.length}, shared ${report.sessions.shared.length}`);
      log("");
      log(`${bold("Edits")}  hooks: ${report.edits.hooks_distinct} distinct / ${report.edits.hooks_events} event(s) · proxy: ${report.edits.proxy_distinct} distinct / ${report.edits.proxy_events} event(s) · both: ${report.edits.caught_by_both.length}`);
      for (const entry of report.edits.hooks_only) log(`  ${dim("hooks only:")} ${show(entry)}`);
      for (const entry of report.edits.proxy_only) log(`  ${dim("proxy only:")} ${show(entry)}`);
      log("");
      log(`${bold("Commands")}  hooks: ${report.commands.hooks_distinct} distinct / ${report.commands.hooks_events} event(s) · proxy: ${report.commands.proxy_distinct} distinct / ${report.commands.proxy_events} event(s) · both: ${report.commands.caught_by_both.length}`);
      for (const entry of report.commands.hooks_only) log(`  ${dim("hooks only:")} ${show(entry)}`);
      for (const entry of report.commands.proxy_only) log(`  ${dim("proxy only:")} ${show(entry)}`);
      log("");
      log(`Session outcomes — hooks: ${report.session_outcomes.hooks}, proxy: ${report.session_outcomes.proxy}`);
      if (report.proxy_inferred_events > 0) {
        log(dim(`Proxy events with inferred (not directly observed) effects: ${report.proxy_inferred_events}`));
      }
      return;
    }

    default:
      throw new Error("ctx requires a subcommand: track, push, note, decision, decisions, load, history, match, explain, precheck, guard, precompact, status, summarize, share, handoff, pause, resume, clear, or capture-report");
  }
}
