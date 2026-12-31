import os from "node:os";
import path from "node:path";
import process from "node:process";

import { loadConfig } from "./core/config.js";
import { runScan, runUpdate, runValidate } from "./core/commands.js";
import { installHooks, removeHooks, statusHooks } from "./core/hooks.js";
import {
  MCP_REGISTRABLE_PROVIDERS,
  MCP_SERVER_ALIAS,
  integrationStatus,
  mcpRegistrationStatus,
  resolveIntegrationProviders,
  uninstallIntegration,
  unregisterMcpServer,
} from "./core/integrations.js";
import { runOneCommandInstall } from "./core/install.js";
import { contextStatus, summarizeSession } from "./core/ctx.js";
import { runCtxCommand, runCtxHook } from "./core/cli-ctx.js";
import {
  getPromptFromArgs,
  getSearchTerm,
  hasOwn,
  normalizeOptionalSince,
  parseArgs,
} from "./core/cli-args.js";
import {
  queryCallers,
  queryChanged,
  queryDef,
  queryDeps,
  queryImpacts,
  queryOwner,
  queryRefs,
  querySearch,
} from "./core/query.js";
import { buildRiskReport, renderRiskReport } from "./core/risk.js";
import { buildTestSelection, renderTestSelection, runTestSelection } from "./core/test-select.js";
import { runMcpServer } from "./core/mcp-server.js";
import { buildStatsReport, renderStatsReport } from "./core/stats.js";
import { defaultValueReportPath, buildValueReport, renderValueHtml, renderValueReport } from "./core/value-report.js";
import {
  buildAnalysisManifest,
  buildSessionAnalysis,
  defaultAnalysisReportPath,
  parseSourceRoots,
  resolveAnalyzeProviders,
  resolveContentMode,
} from "./core/session-analysis/index.js";
import { renderAnalysisHtml, renderAnalysisText } from "./core/session-analysis/report.js";
import { createProgressRenderer } from "./core/session-analysis/progress.js";
import { detectToolInventory } from "./core/session-analysis/tool-inventory.js";
import {
  DEFAULT_INSIGHTS_BUDGET_USD,
  DEFAULT_INSIGHTS_TIMEOUT_S,
  buildInsightInvocation,
  buildInsightsPacket,
  packetPreview,
  resolveInsightsMode,
  resolveInsightsProviders,
  runCliInsights,
} from "./core/session-analysis/insights.js";
import { getUpstreamRef, hasDiffSince } from "./core/git.js";
import { describeModelRoutes, explainRoute, refreshModelCatalogIfNeeded, runDelegate } from "./core/models.js";
import { runCompactCommand, splitRunArgv } from "./core/compact-run.js";
import { capDelegateText, saveDelegateOutput } from "./core/delegate-cap.js";
import { isTokenSavingEnabled, recordTokenSavings } from "./core/token-savings.js";
import { defaultReadinessExec } from "./core/provider-readiness.js";
import { classifyTaskIntent, loadRouteEvidence } from "./core/profiles.js";
import { initEvalTask, listEvals, runEval } from "./core/eval.js";
import { listLoops, loadLoopRun, runLoop } from "./core/loop.js";
import { initLoopBrief } from "./core/loop-brief.js";
import { LOOP_REPORT_FORMATS, buildLoopReport, renderLoopReport } from "./core/loop-report.js";
import { importHarborJob, planHarborRun, validateHarborDataset } from "./core/harbor.js";
import { importSwebenchJob, planSwebenchRun, validateSwebenchDataset } from "./core/swebench.js";
import {
  COMPARE_EXIT_ERROR,
  EVAL_EXPORT_FORMATS,
  EVAL_GRID_FORMATS,
  buildEvalGrid,
  buildEvalReport,
  buildPromptfooExport,
  compareEvalReports,
  renderEvalGridMarkdown,
  renderEvalReportHtml,
  renderEvalReportMarkdown,
} from "./core/eval-report.js";
import fs from "node:fs/promises";
import { describeWorkflows, installWorkflow } from "./core/workflows.js";
import { runDoctor } from "./core/toolchain.js";
import { runClean, runCleanArtifacts, runCleanGlobal, runCleanStrays } from "./core/cleanup.js";
import { STATUS_BUDGET, agentifyOwnedNames, formatBytes, measureStore } from "./core/store-size.js";
import { generateCompletionScript, printCompletionValues } from "./core/completion.js";
import { buildSkillInstallHint, installAllBuiltinSkills, installBuiltinSkill, listBuiltinSkills } from "./core/skills.js";
import { printHelp } from "./core/cli-fast-paths.js";
import { WEB_TEST_COMMANDS } from "./core/cli-webtest.js";
import { checkForUpdate, resolveVersionString } from "./core/version.js";
import { resolveAgentifyPaths } from "./core/project-store.js";
import { writePrivateText } from "./core/fs.js";
import { openInBrowser } from "./core/browser.js";
import { createStatusLoader, withSilent, bold, dim, green, yellow, red, success, warn, log } from "./core/ui.js";
import { resolveStoreRoot } from "./core/project-store.js";

export { parseArgs };

// Human rendering shared by `route explain` and `delegate --dry-run`: the
// full routing decision — profile, signals, tier, limits, fallback chain,
// and the eval evidence behind it — without running anything.
function printRouteExplanation(result) {
  const policy = result.policy;
  const profile = policy.profile;
  log(`Profile: ${bold(profile.name)} (${profile.source}) — ${profile.objective} ${dim(`· ${policy.policy_version}`)}`);
  if (result.intent) {
    log(`Intent: ${result.intent.kind} ${dim(`(rule: ${result.intent.matched_rule}${result.intent.matched_text ? `, matched "${result.intent.matched_text}"` : ""})`)}`);
  } else {
    log(`Route: ${policy.kind} ${dim("(explicit)")}`);
  }
  const selected = policy.selected;
  log(`Selected: ${bold(`${selected.provider}${selected.model ? `/${selected.model}` : ""}`)} ${dim(`tier ${selected.tier} — ${selected.reason}`)}`);
  if (result.resolves_to) {
    const resolved = result.resolves_to;
    log(`Resolves to: ${resolved.provider}${resolved.model ? `/${resolved.model}` : ""}${resolved.fallback ? ` (fallback: ${resolved.fallback_reason})` : ""}`);
  } else {
    log("Resolves to: unavailable (no provider CLI installed for this chain)");
  }
  const limits = result.limits;
  const limitParts = [
    limits.max_budget_usd !== null ? `$${limits.max_budget_usd}/run` : "no $ cap",
    limits.max_turns !== null ? `${limits.max_turns} turns` : "no turn cap",
    limits.timeout_seconds !== null ? `${limits.timeout_seconds}s timeout` : null,
    ...(limits.effort ? [`effort ${limits.effort}`] : []),
  ].filter(Boolean).join(" · ");
  log(`Limits: ${limitParts} ${dim(`(source: ${result.budget_source})`)}`);
  if (Array.isArray(result.unsupported_controls) && result.unsupported_controls.length > 0) {
    log(dim(`Not enforced in-flight by this provider: ${result.unsupported_controls.join(", ")} — covered by the pre-run rolling budget check and the wall-clock timeout.`));
  }
  if (result.signals.remaining_budget_usd !== null && result.signals.remaining_budget_usd !== undefined) {
    log(`Remaining rolling budget: $${result.signals.remaining_budget_usd.toFixed(4)}`);
  }
  log(`Fallback chain ${dim(`(max tier ${policy.fallback_chain.max_tier})`)}:`);
  policy.fallback_chain.entries.forEach((entry, index) => {
    log(`  ${index + 1}. ${entry.provider}${entry.model ? `/${entry.model}` : dim("/(cli default)")} ${dim(`tier ${entry.tier} — ${entry.reason}`)}`);
  });
  const evidence = policy.evidence_summary;
  if (evidence.runs_scanned > 0 && evidence.considered.some((candidate) => candidate.evidence)) {
    log("Evidence:");
    for (const candidate of evidence.considered) {
      const stats = candidate.evidence;
      const detail = stats
        ? `${stats.passes}/${stats.attempts} pass (${stats.pass_rate !== null ? `${(stats.pass_rate * 100).toFixed(1)}%` : "n/a"})${stats.cost_per_pass_usd !== null ? ` · $${stats.cost_per_pass_usd}/pass` : ""}${stats.sufficient ? "" : " · underpowered"}`
        : "no recorded attempts";
      log(`  ${candidate.provider}${candidate.model ? `/${candidate.model}` : "/(cli default)"} (${candidate.role}): ${detail}`);
    }
  } else {
    log(dim(`Evidence: ${evidence.runs_scanned} eval run(s) scanned — no sufficient evidence, using configured defaults.`));
  }
  if (policy.alias_drift.requested_is_alias || policy.alias_drift.selected_is_alias) {
    log(dim("Alias drift: this route uses a version-independent alias or the provider CLI default; the resolved model can change across provider releases. Pin full model IDs under models.routes to remove drift."));
  }
}

function isMissingIndexError(error) {
  return error instanceof Error && /missing index database at /.test(error.message);
}

function isInvalidIndexDatabaseError(error) {
  return error instanceof Error && (
    error.code === "AGENTIFY_INDEX_DATABASE_INVALID"
    || /invalid index database at /.test(error.message)
  );
}

function throwWithIndexGuidance(error, root) {
  if (isMissingIndexError(error)) {
    throw new Error(
      `Agentify index missing for ${root}. Run "agentify scan --root ${root}" before using query/risk commands.`
    );
  }
  if (isInvalidIndexDatabaseError(error)) {
    throw new Error(
      `Agentify index unreadable for ${root}. Run "agentify scan --root ${root}" to rebuild it before using query/risk commands.`
    );
  }
  throw error;
}

function renderMcpAction(registration) {
  if (registration.error) {
    return red(`not registered — ${registration.error}`);
  }
  if (!registration.changed) {
    return dim("already registered");
  }
  if (registration.dry_run) {
    return yellow(`${registration.action} (dry run)`);
  }
  return green(registration.action);
}

function renderInstallReceipt(result, config) {
  if (result.ok === false) {
    warn(`Agentify installed with issues (${result.scope} scope) — one or more MCP registrations did not complete; see below.`);
  } else {
    success(`Agentify installed (${result.scope} scope)${result.dry_run ? " — dry run, nothing written" : ""}`);
  }

  log("");
  log(bold("Detected"));
  for (const info of result.detected.providers) {
    const status = info.installed
      ? green(`installed${info.version ? ` v${info.version}` : ""}`)
      : dim("not installed");
    let auth = "";
    if (info.installed) {
      auth = info.auth.state === "ready"
        ? ` · ${green("authenticated")}`
        : info.auth.state === "missing"
          ? ` · ${yellow("login required")}`
          : ` · ${dim(info.auth.state)}`;
    }
    log(`  ${bold(info.provider)}: ${status}${auth}`);
  }
  log(`  ACP clients: ${dim("none — " + result.acp.note)}`);

  log("");
  log(bold("Registered (MCP server)"));
  if (result.mcp.skipped) {
    log(`  ${dim("skipped (--skip-mcp)")}`);
  } else if (result.mcp.registrations.length === 0) {
    if (result.mcp.opt_in) {
      log(`  ${dim("no installed provider to register — pass --provider claude|codex to force")}`);
    } else {
      log(`  ${dim("opt-in — hooks cover Claude Code and Codex; pass --mcp to register the MCP server for them")}`);
    }
  } else {
    for (const registration of result.mcp.registrations) {
      log(`  ${bold(registration.provider)} → ${dim(registration.path)}: ${renderMcpAction(registration)}`);
      if (registration.backup) {
        log(`    ${dim(`backup: ${registration.backup}`)}`);
      }
    }
  }

  log("");
  log(bold("Guidance & hooks"));
  for (const integration of result.integrations) {
    log(`  ${bold(integration.provider)} guidance: ${dim(integration.memory.path)} (${integration.memory.action})`);
    if (integration.settings.path) {
      log(`  ${bold(integration.provider)} hooks:    ${dim(integration.settings.path)} (${integration.settings.changed ? "updated" : "already current"})`);
    } else {
      log(`  ${bold(integration.provider)} hooks:    ${dim("n/a — guidance-driven tracking")}`);
    }
  }

  log("");
  log(bold("Index"));
  if (result.index.built) {
    log(`  ${green(result.index.status)}${(result.index.wrote || []).length ? ` — ${dim((result.index.wrote || []).join(", "))}` : ""}`);
  } else if (result.index.status === "error") {
    log(`  ${yellow("not built")} — ${dim(result.index.error)}. Run ${dim("agentify scan")} to build it.`);
  } else {
    log(`  ${dim(result.index.status)} — run ${dim("agentify scan")} to build the structural index.`);
  }

  log("");
  log(bold(result.first_run.headline));
  if (result.first_run.source === "history") {
    for (const line of result.first_run.digest.split("\n")) {
      log(`  ${line}`);
    }
  } else {
    const findings = result.first_run.findings || [];
    if (findings.length === 0) {
      log(`  ${dim("No setup issues found — your global config looks lean.")}`);
    } else {
      for (const finding of findings) {
        log(`  ${yellow("•")} ${finding}`);
      }
    }
    const tokens = result.first_run.always_loaded_token_estimate || {};
    log(`  ${dim(`Always-loaded instruction cost — claude ~${tokens.claude || 0} tok, codex ~${tokens.codex || 0} tok (rough estimate).`)}`);
  }

  if (result.warnings.length > 0) {
    log("");
    for (const message of result.warnings) {
      warn(message);
    }
  }

  log("");
  log(bold("Receipt"));
  log(`  Read: ${dim(result.read.join(", "))}`);
  log(`  Wrote: ${dim(result.wrote.length ? result.wrote.join(", ") : "nothing")}`);
  log("");
  log(`Re-running ${dim("agentify install")} is safe: existing registrations are detected and left unchanged.`);
  if (result.scope !== "global") {
    log(buildSkillInstallHint(config.provider, "project").message);
  }
}

async function runInstall(root, config, args) {
  const isGlobal = args.global === true;
  const homeDir = args.home ? path.resolve(String(args.home)) : os.homedir();
  const requestedProviders = args.provider ? resolveIntegrationProviders(args.provider) : null;
  const skipMcp = args.skipMcp === true || args.noMcp === true;
  // MCP registration for Claude Code and Codex is opt-in (#397): --mcp on the
  // command line or install.mcp in .agentify.yaml. A hookless Codex is still
  // registered by default regardless (see runOneCommandInstall).
  const mcpOptIn = args.mcp === true || config.install?.mcp === true;
  const buildIndex = args.noIndex !== true;
  const suppressProgress = args.noProgress === true || config._suppressProgress === true;
  const loader = suppressProgress ? createStatusLoader({ enabled: false }) : createStatusLoader();

  const onProgress = (event) => {
    if (!loader.enabled) return;
    if (event.status === "start") {
      loader.start(event.message);
      return;
    }
    const duration = event.duration_ms < 1000
      ? `${event.duration_ms}ms`
      : `${(event.duration_ms / 1000).toFixed(1)}s`;
    const message = `${event.message} ${dim(`(${duration})`)}`;
    if (event.status === "warning") loader.warn(message);
    else if (event.status === "error") loader.error(message);
    else loader.success(message);
  };

  let result;
  try {
    result = await runOneCommandInstall(root, config, {
      homeDir,
      global: isGlobal,
      providers: requestedProviders,
      skipMcp,
      mcp: mcpOptIn,
      buildIndex,
      onProgress,
    });
  } catch (error) {
    if (loader.active) loader.error("Installation failed");
    throw error;
  }

  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    renderInstallReceipt(result, config);
  }

  // A registration that did not take is a failure of install's primary job:
  // reflect it in the exit code so automation does not treat it as success.
  if (result.ok === false) {
    process.exitCode = 1;
  }
}

async function runUninstall(root, config, args) {
  const providers = resolveIntegrationProviders(args.provider, { fallback: "all" });
  const homeDir = args.home ? path.resolve(String(args.home)) : os.homedir();
  // The MCP registration is user-scoped and shared across every repo, so a
  // project uninstall must NOT tear it down by default. Remove it only on an
  // explicit --global (the scope that owns it) or an opt-in --mcp; --skip-mcp
  // forces it off. Otherwise it is left in place and reported as such.
  const removeMcp = (args.global === true || args.mcp === true) && args.skipMcp !== true && args.noMcp !== true;
  const results = [];
  for (const provider of providers) {
    results.push(await uninstallIntegration(root, {
      provider,
      global: args.global === true,
      homeDir,
      dryRun: config.dryRun,
    }));
  }
  const mcp = [];
  if (removeMcp) {
    for (const provider of providers) {
      if (MCP_REGISTRABLE_PROVIDERS.includes(provider)) {
        mcp.push(await unregisterMcpServer({ provider, root, homeDir, dryRun: config.dryRun }));
      }
    }
  }
  const mcpErrors = mcp.filter((entry) => entry.error);
  const result = { command: "uninstall", integrations: results, mcp, mcp_removed: removeMcp };
  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
    if (mcpErrors.length > 0) {
      process.exitCode = 1;
    }
    return;
  }
  const dry = config.dryRun === true;
  success(`Agentify integration ${dry ? "would be removed" : "removed"} (${results[0].scope} scope)${dry ? " — dry run, nothing written" : ""}`);
  for (const item of results) {
    log(`${bold(item.provider)} guidance: ${dim(item.memory.path)} (${item.memory.changed ? (dry ? "would clean" : "cleaned") : "no managed block"})`);
    if (item.settings.path) {
      log(`${bold(item.provider)} hooks:    ${dim(item.settings.path)} (${item.settings.changed ? (dry ? "would clean" : "cleaned") : "no managed hooks"})`);
    }
  }
  if (removeMcp) {
    for (const entry of mcp) {
      const note = entry.error ? red(entry.error) : (entry.changed ? (dry ? "would unregister" : "unregistered") : "no registration");
      log(`${bold(entry.provider)} MCP:      ${dim(entry.path)} (${note})`);
    }
  } else {
    log(dim("MCP registration is user-scoped and shared across repos; left in place. Use `agentify uninstall --global` or `--mcp` to remove it."));
  }
  for (const message of mcpErrors) {
    warn(`MCP unregister for ${message.provider} did not complete: ${message.error}`);
  }
  if (mcpErrors.length > 0) {
    process.exitCode = 1;
  }
}

async function runStatus(root, config, args) {
  const providers = resolveIntegrationProviders(args.provider, { fallback: "all" });
  const homeDir = args.home ? path.resolve(String(args.home)) : os.homedir();
  const integrations = [];
  for (const provider of providers) {
    integrations.push(await integrationStatus(root, { provider, global: args.global === true, homeDir }));
  }
  const mcp = [];
  for (const provider of providers) {
    if (MCP_REGISTRABLE_PROVIDERS.includes(provider)) {
      mcp.push(await mcpRegistrationStatus({ provider, root, homeDir }));
    }
  }
  const context = await contextStatus(root);

  // Store size + breakdown. Not on any hook path — `status` is interactive — and
  // bounded/symlink-safe inside measureStore so a multi-GB store stays snappy.
  const agentifyPaths = config._agentifyPaths || {};
  const runtimeRoot = agentifyPaths.runtimeRoot || path.join(root, ".agentify");
  const measured = await measureStore(runtimeRoot, { ownedNames: agentifyOwnedNames(root), ...STATUS_BUDGET });
  const warnBytes = (config.cleanup?.warnStoreSizeMb ?? 500) * 1024 * 1024;
  const overThreshold = measured.exists && measured.totalBytes > warnBytes;
  const store = {
    path: runtimeRoot,
    exists: measured.exists,
    total_bytes: measured.totalBytes,
    // A lower bound when any entry was not walked to completion.
    truncated: measured.truncated,
    threshold_bytes: warnBytes,
    over_threshold: overThreshold,
    entries: measured.entries.map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      size_bytes: entry.sizeBytes,
      // "exact" | "partial" (size_bytes is a lower bound) | "unmeasured" (no figure).
      measured: entry.measured,
      is_symlink: entry.isSymlink,
    })),
  };

  const result = { command: "status", integrations, mcp, context, store };
  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const state = (installed) => (installed ? green("installed") : dim("not installed"));
  log(`Scope:   ${bold(integrations[0].scope)}`);
  for (const integration of integrations) {
    const memoryNote = integration.memory.installed && !integration.memory.current
      ? " (outdated block — rerun agentify install)"
      : "";
    const hooksNote = integration.settings.supported === false
      ? dim("guidance-driven")
      : state(integration.settings.installed);
    log(`${bold(integration.provider)}: guidance ${state(integration.memory.installed)}${memoryNote}, hooks ${hooksNote}`);
  }
  for (const entry of mcp) {
    // A non-current entry is one Agentify did not author; install preserves it
    // rather than overwriting, so the fix is manual removal/edit, not a rerun.
    const staleNote = entry.provider === "claude"
      ? `registered (a different entry — \`claude mcp remove ${MCP_SERVER_ALIAS}\` or edit it, then rerun install)`
      : "registered (a table Agentify did not author — edit ~/.codex/config.toml, then rerun install)";
    const mcpState = entry.registered
      ? (entry.current ? green("registered") : yellow(staleNote))
      : dim("not registered (opt-in)");
    log(`${bold(entry.provider)}: MCP server ${mcpState}`);
  }
  log(`Context: ${bold(String(context.event_count))} event(s), ${bold(String(context.note_count))} note(s)`);

  if (store.exists) {
    const total = store.truncated ? `at least ${formatBytes(store.total_bytes)}` : formatBytes(store.total_bytes);
    log(`Store:   ${bold(total)} in .agentify`);
    const labels = { agentify: dim("agentify"), "skill-artifact": yellow("skill artifact"), unknown: red("unknown") };
    // Size column: exact → "426.3 MB"; partial → "≥ 426.3 MB" (lower bound);
    // unmeasured → "not measured" (no figure, never a misleading 0 B).
    const sizeCell = (entry) => {
      if (entry.measured === "unmeasured") {
        return "not measured";
      }
      const prefix = entry.measured === "partial" ? "≥ " : "";
      return `${prefix}${formatBytes(entry.size_bytes)}`;
    };
    for (const entry of store.entries.slice(0, 8)) {
      if (entry.size_bytes === 0 && entry.measured === "exact" && !entry.is_symlink) {
        continue;
      }
      const symlinkTag = entry.is_symlink ? dim(" (symlink, not counted)") : "";
      const label = labels[entry.kind] || entry.kind;
      log(`  ${sizeCell(entry).padStart(12)}  ${entry.name}  ${label}${symlinkTag}`);
    }
    if (store.truncated) {
      log(dim("Some entries exceeded the status budget; run 'agentify clean --artifacts' for exact sizes."));
    }
    if (store.over_threshold) {
      const amount = store.truncated ? `at least ${formatBytes(store.total_bytes)}` : formatBytes(store.total_bytes);
      warn(`.agentify store is ${amount} (over the ${formatBytes(store.threshold_bytes)} threshold). `
        + "Review with 'agentify clean --artifacts' and 'agentify clean --dry-run'.");
    }
  }
}

// `loop run --dry-run`: the full contract of an unattended run — what will be
// built, what will judge it, what it may cost, and what it may not touch —
// printed before anything is spawned or spent.
function printLoopPlan(plan) {
  const brief = plan.brief;
  log(`Brief: ${bold(brief.id)}${plan.brief_path ? dim(` (${plan.brief_path})`) : dim(" (synthesized from CLI flags)")}`);
  log(`Title: ${brief.title}`);
  log(`Source: ${brief.source.kind}${brief.source.jira_key ? ` ${brief.source.jira_key}` : ""}${brief.source.figma_url ? ` ${brief.source.figma_url}` : ""}`);
  if (brief.source.figma_images.length > 0) {
    log(dim(`Design references: ${brief.source.figma_images.join(", ")}`));
  }
  log(`Base: ${plan.base_sha.slice(0, 12)} · route ${brief.route} · ${plan.candidates.length} candidate(s)`);
  log("");
  log(bold("Gates (in order, blocking failure short-circuits the rest):"));
  for (const gate of plan.gates) {
    log(`  ${gate.blocking ? "*" : " "} ${gate.id} ${dim(`[${gate.kind}]${gate.run ? ` ${gate.run}` : ""}`)}`);
  }
  for (const note of plan.inferred_gate_notes || []) {
    log(dim(`  note: ${note}`));
  }
  log("");
  log(`Ceilings: ${brief.limits.max_iterations} iteration(s) · $${brief.limits.iteration_budget_usd}/iteration to the agent · ${brief.limits.max_turns} turns · ${brief.limits.timeout_seconds}s`);
  log(`Maximum possible spend: ${bold(`$${plan.max_spend_usd}`)} ${dim(`(${plan.candidates.length} candidate(s) x ${brief.limits.max_iterations} iteration(s) x $${plan.per_iteration_usd}, review gates included)`)}`);
  log(`Never edited: ${dim(brief.forbidden_paths.join(", "))}`);
  log(`Ship: ${brief.ship.commit ? "commit on pass" : "no commit"}${brief.ship.pr === "draft" ? " · push branch and open a draft PR" : " · no PR"}`);
  if (plan.needs_server && !brief.serve) {
    log(yellow("A gate needs a running app but the brief has no `serve` block; pass --serve \"<command>\" --serve-url <url> or those gates will fail."));
  }
}

export async function runCli(argv, _runtime = {}) {
  const args = parseArgs(argv);
  const [command = "help", subcommand] = args._;

  if (command === "migrate") {
    const { runMigrateCommand } = await import("./core/cli-migrate.js");
    await runMigrateCommand(args);
    return;
  }

  if (command === "sessions") {
    const { runSessionsCommand } = await import("./core/cli-sessions.js");
    await runSessionsCommand(args, _runtime);
    return;
  }

  if (WEB_TEST_COMMANDS.has(command)) {
    const { runWebTestCommand } = await import("./core/cli-webtest.js");
    await runWebTestCommand(command, args, _runtime);
    return;
  }

  if (args.version) {
    process.stdout.write(`agentify v${resolveVersionString()}\n`);
    return;
  }

  if (command === "help" || args.help) {
    await printHelp();
    return;
  }

  if (command === "completion") {
    const root = path.resolve(String(args.root || process.cwd()));
    if (subcommand === "values") {
      const kind = args._[2];
      if (!kind) {
        throw new Error("completion values requires a kind: providers or skills");
      }
      await printCompletionValues(kind, { root });
      return;
    }
    process.stdout.write(generateCompletionScript(subcommand));
    return;
  }

  // Resolve the store root. An explicit --root always wins and is used verbatim.
  // Otherwise resolve upward from the current directory so a shell in a
  // subdirectory (or inside the store itself) writes to the real repo store
  // rather than spawning a stray one wherever it happens to be.
  //
  // Setup commands act on a specific directory's installation, so they stay
  // cwd-literal: `cd subproject && agentify install` must create a subproject
  // store (the documented way monorepo-subproject stores are made), and the same
  // reasoning applies to `uninstall` and `skill install --scope project`.
  const CWD_LITERAL_COMMANDS = new Set(["install", "init", "uninstall", "skill", "skills"]);
  const explicitRoot = args.root !== undefined && String(args.root).length > 0;
  let root = path.resolve(String(args.root || process.cwd()));
  let storeRootResolution = null;
  if (!explicitRoot && !CWD_LITERAL_COMMANDS.has(command)) {
    storeRootResolution = await resolveStoreRoot(process.cwd());
    if (storeRootResolution.root) {
      root = storeRootResolution.root;
    }
  }
  // No git repo and no existing store nearby: hook-mode ctx commands must not
  // create a store, so a background hook never leaves a stray behind.
  const hookWouldStrand = !explicitRoot
    && storeRootResolution !== null
    && storeRootResolution.root === null;

  // Hook-invoked ctx commands run before config loading so they stay fast and
  // never fail, even outside an initialized repo.
  if (command === "ctx" && args.hook === true && (subcommand === "track" || subcommand === "load" || subcommand === "match" || subcommand === "precheck" || subcommand === "guard" || subcommand === "precompact")) {
    if (hookWouldStrand) {
      return;
    }
    await runCtxHook(subcommand, root);
    return;
  }
  if (command === "ctx" && args.hook === true && subcommand === "summarize") {
    if (hookWouldStrand) {
      return;
    }
    try {
      const config = await loadConfig(root, {});
      await summarizeSession(root, config, args.session, {});
    } catch {
      // Detached hook child: never fail.
    }
    return;
  }

  const config = await loadConfig(root, args);
  config._agentifyPaths = await resolveAgentifyPaths(root, config);

  if (args.json) {
    config.json = true;
    config._suppressProgress = true;
  }
  if (args.ghost) {
    config.ghost = true;
  }

  const dispatch = async () => {
    switch (command) {
      case "install":
      case "init":
        await runInstall(root, config, args);
        return;

      case "uninstall":
        await runUninstall(root, config, args);
        return;

      case "status":
        await runStatus(root, config, args);
        return;

      case "ctx":
        await runCtxCommand(root, config, args, subcommand);
        return;

      case "scan":
        // --index-only refreshes just the structural index (no repo-map/policy
        // files), matching the non-dirtying footprint the SessionStart
        // background refresh (runCtxHook "load") relies on.
        await runScan(root, config, { commandName: "scan", indexOnly: args.indexOnly === true });
        return;

      case "up":
        await runUpdate(root, config, { skipCodeBodyChanges: args.hook === true });
        return;

      case "check":
        await runValidate(root, config, { skipCodeBodyChanges: args.hook === true });
        return;

      case "query": {
        let result;
        const queryOptions = { config, artifactPaths: config._agentifyPaths };
        try {
          if (subcommand === "owner") {
            if (!args.file) throw new Error("query owner requires --file <path>");
            result = await queryOwner(root, args.file, queryOptions);
          } else if (subcommand === "deps") {
            if (!args.module) throw new Error("query deps requires --module <id>");
            result = await queryDeps(root, args.module, queryOptions);
          } else if (subcommand === "changed") {
            if (!args.since) throw new Error("query changed requires --since <commit>");
            result = await queryChanged(root, args.since, queryOptions);
          } else if (subcommand === "search") {
            result = await querySearch(root, getSearchTerm(args, "query"), queryOptions);
          } else if (subcommand === "def") {
            if (!args.symbol) throw new Error("query def requires --symbol <name>");
            result = await queryDef(root, args.symbol, queryOptions);
          } else if (subcommand === "refs") {
            if (!args.symbol) throw new Error("query refs requires --symbol <name>");
            result = await queryRefs(root, args.symbol, queryOptions);
          } else if (subcommand === "callers") {
            if (!args.symbol) throw new Error("query callers requires --symbol <name>");
            result = await queryCallers(root, args.symbol, queryOptions);
          } else if (subcommand === "impacts") {
            if (!args.file) throw new Error("query impacts requires --file <path>");
            result = await queryImpacts(root, args.file, { ...queryOptions, depth: args.depth });
          } else {
            throw new Error("query requires a subcommand: owner, deps, changed, search, def, refs, callers, or impacts");
          }
        } catch (error) {
          throwWithIndexGuidance(error, root);
        }
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      case "workflow":
      case "workflows": {
        if (subcommand === "install") {
          const result = await installWorkflow(root, args._[2] || null, {
            provider: args.provider,
            scope: args.scope,
            force: args.force,
            dryRun: config.dryRun,
            defaultProvider: config.provider,
          });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            success(`${result.title} workflow ${config.dryRun ? "dry-run" : "installed"} (${result.skills.length} skills)`);
            if (!result.cli_available) {
              log(`${bold("note")}: ${result.cli_hint}`);
            }
            for (const item of result.skills) {
              for (const installed of item.results || []) {
                log(`${bold(item.skill)} ${installed.provider} ${installed.status} ${dim(installed.target_dir)}`);
              }
            }
            log("");
            log(bold("The flow:"));
            for (const step of result.flow) {
              log(`  - ${step}`);
            }
          }
          return;
        }

        if (!subcommand || subcommand === "list") {
          const result = await describeWorkflows(root);
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            if (result.detected) {
              log(`Detected platform from git remote: ${bold(result.detected)} ${dim(`(${result.remote_url})`)}`);
              log("");
            }
            for (const workflow of result.workflows) {
              const cliState = workflow.cli_available ? green(`${workflow.cli} available`) : dim(`${workflow.cli} missing`);
              log(`${bold(workflow.name.padEnd(6))} ${workflow.title}${workflow.detected ? green(" (detected)") : ""} — ${cliState}`);
              log(`       ${dim(workflow.skills.join(", "))}`);
            }
            log("");
            log(dim("Install one with: agentify workflow install [gh|glab|azure] (auto-detects from the git remote when omitted)"));
          }
          return;
        }

        throw new Error("workflow requires a subcommand: list or install");
      }

      case "models": {
        if (subcommand && subcommand !== "refresh") {
          throw new Error(`Unknown models subcommand "${subcommand}". Available: refresh`);
        }
        // The provider catalog is refreshed here (missing/stale, or forced by
        // `models refresh`) and only read everywhere else, so delegate runs
        // never pay for a probe.
        const refresh = await refreshModelCatalogIfNeeded(config, {}, { force: subcommand === "refresh" });
        if (subcommand === "refresh") {
          if (config.json) {
            console.log(JSON.stringify(refresh, null, 2));
            return;
          }
          if (!refresh.refreshed) {
            log(refresh.reason === "disabled"
              ? "Provider catalog is disabled (models.catalog.enabled: false); nothing refreshed."
              : `Provider catalog refresh failed: ${refresh.error}`);
            return;
          }
          const probed = Object.values(refresh.result.catalog.providers);
          success(`Provider catalog refreshed (${probed.length} CLI(s) probed) → ${refresh.result.path}`);
          for (const entry of probed) {
            const listed = entry.models.filter((model) => model.listed && model.api).map((model) => model.id);
            log(`${bold(entry.provider)} ${entry.ok ? `lists ${listed.length} model(s): ${listed.join(", ")}` : `probe failed: ${entry.error}`}`);
            if (entry.ok && entry.last_error) log(`  ${dim(`probe failed just now (${entry.last_error}); keeping the last successful lineup from ${String(entry.probed_at).slice(0, 10)}`)}`);
            for (const note of entry.notes) log(`  ${dim(note)}`);
          }
          for (const skip of refresh.result.skipped) log(dim(`${skip.provider}: skipped — ${skip.reason}`));
          if (refresh.result.changes.length > 0) {
            log("");
            for (const change of refresh.result.changes) {
              log(`tier change: ${change.provider} ${change.tier} ${change.from ?? "(none)"} → ${bold(change.to ?? "(none)")}`);
            }
          } else {
            log(dim("No tier changes."));
          }
          return;
        }
        const result = await describeModelRoutes(config, { readinessExec: defaultReadinessExec });
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const providerBits = result.provider_details.map((detail) => {
            // Readiness (#395): ready / logged out / broken / missing — shared
            // with doctor, so a crashing or logged-out CLI is never shown as
            // plainly "available".
            const state = detail.readiness === "ready" ? green("ready")
              : detail.readiness === "logged_out" ? yellow("logged out")
              : detail.readiness === "broken" ? red("broken")
              : detail.readiness === "unknown" && detail.installed ? yellow("installed (unverified)")
              : dim("missing");
            const optIn = detail.opt_in ? dim(detail.enabled_for_routing ? " (opt-in: enabled)" : " (opt-in)") : "";
            return `${detail.name} ${state}${optIn}`;
          });
          log(`Provider CLIs: ${providerBits.join(", ")}`);
          for (const entry of result.readiness_warnings || []) {
            log(yellow(`  route ${entry.kind}: ${entry.warning}`));
          }
          log(`Profile: ${bold(result.profile.name)} (${result.profile.source}) — ${result.profile.objective} ${dim(`· ${result.profile.policy_version}`)}`);
          if (result.budget.dailyUsd !== null || result.budget.monthlyUsd !== null) {
            const caps = [
              result.budget.dailyUsd !== null ? `daily $${result.budget.dailyUsd}` : null,
              result.budget.monthlyUsd !== null ? `monthly $${result.budget.monthlyUsd}` : null,
            ].filter(Boolean).join(", ");
            log(`Rolling caps: ${caps} (${result.budget.onLimit} at limit)`);
          }
          log("");
          for (const route of result.routes) {
            log(`${bold(route.kind.padEnd(10))} ${route.provider}${route.model !== "(cli default)" ? `/${route.model}` : ""} ${dim(`→ ${route.resolves_to}`)}`);
            log(`           ${dim(route.use)}`);
            const limits = route.limits;
            const limitParts = [
              limits.max_budget_usd !== null ? `$${limits.max_budget_usd}/run` : "no $ cap",
              limits.max_turns !== null ? `${limits.max_turns} turns` : "no turn cap",
              limits.timeout_seconds !== null ? `${limits.timeout_seconds}s timeout` : null,
              ...(limits.effort ? [`effort ${limits.effort}`] : []),
            ].filter(Boolean).join(" · ");
            const enforcement = route.unsupported_controls.length === 0
              ? "enforced natively"
              : `${route.unsupported_controls.join(" + ")} pre-run/timeout only (no in-flight stop on ${route.resolves_to.split("/")[0].replace(" (fallback)", "")})`;
            log(`           ${dim(`limits: ${limitParts} — ${enforcement}`)}`);
          }
          log("");
          log(`Tier models ${dim("(economy · balanced · frontier)")}:`);
          for (const detail of result.provider_details) {
            if (!detail.installed && detail.opt_in) continue;
            const cells = ["economy", "balanced", "frontier"].map((tier) => {
              const model = detail.tier_models[tier] ?? "(cli default)";
              const source = detail.tier_sources[tier];
              return source === "adapter" ? model : `${model} ${dim(`[${source}]`)}`;
            });
            log(`  ${bold(detail.name.padEnd(9))} ${cells.join(" · ")}`);
          }
          const catalog = result.catalog;
          if (catalog.enabled && catalog.refreshed_at) {
            const probed = Object.values(catalog.providers);
            log(dim(`Provider catalog: probed ${catalog.refreshed_at.slice(0, 16).replace("T", " ")} UTC — ${probed.map((entry) => `${entry.probe}${entry.ok ? "" : " (failed)"}`).join(", ") || "no probes"}${refresh.refreshed ? " (refreshed now)" : ""}`));
            for (const entry of probed) {
              for (const note of entry.notes) log(dim(`  ${note}`));
              if (!entry.ok) log(dim(`  ${entry.probe}: ${entry.error}`));
              else if (entry.last_error) log(dim(`  ${entry.probe} failed at ${String(entry.last_error_at).slice(0, 16).replace("T", " ")} UTC (${entry.last_error}); showing the last successful lineup from ${String(entry.probed_at).slice(0, 10)}`));
            }
          } else if (catalog.hint) {
            log(dim(`Provider catalog: ${catalog.hint}`));
          }
          const gaps = result.pricing_gaps;
          if (gaps) {
            log("");
            if (gaps.unpriced.length === 0 && gaps.retiring.length === 0) {
              log(dim(`Unpriced / retiring: none — every tier model and catalog-listed model has a price row and no pinned default is retiring (${gaps.pricing_table}).`));
            } else {
              log(bold("Unpriced / retiring:"));
              for (const gap of gaps.unpriced) {
                log(red(`  unpriced: ${gap.model} (${gap.provider}, ${gap.source}) has no row in ${gaps.pricing_table}`));
              }
              for (const gap of gaps.retiring) {
                log(yellow(`  retiring: ${gap.provider} ${gap.tier} ${gap.source} ${gap.model} → provider names ${gap.replacement}${gap.retirement_at ? ` (${String(gap.retirement_at).slice(0, 10)})` : ""}`));
              }
            }
          }
          if (result.alias_drift_warning) {
            log("");
            log(dim(`Alias drift: ${result.alias_drift_warning} Catalog-derived tiers [catalog] move with the provider's own lineup by design; pin them under models.tiers to freeze.`));
          }
          log("");
          log(dim("Override routes and per-route limits in .agentify.yaml under models.routes; tier models under models.tiers; rolling caps under models.budget; profile under models.profile. `agentify models refresh` re-probes the installed provider CLIs. Opt-in providers (gemini, opencode) join routing only via models.providers.<name>.enabled: true after the eval suite clears them."));
        }
        return;
      }

      case "route": {
        if (subcommand !== "explain") {
          throw new Error('route requires a subcommand: agentify route explain "<task>" [--kind <route>] [--profile <cost|balanced|performance>]');
        }
        const task = getPromptFromArgs(args, 2);
        if (!task && !hasOwn(args, "kind")) {
          throw new Error('route explain requires a task or --kind: agentify route explain "<task>"');
        }
        const result = await explainRoute(root, config, task, {
          kind: hasOwn(args, "kind") ? args.kind : undefined,
          profile: hasOwn(args, "profile") ? args.profile : undefined,
          write: args.write === true,
          diffRef: args.diff ? String(args.diff) : null,
          model: hasOwn(args, "model") ? args.model : undefined,
          provider: hasOwn(args, "provider") ? args.provider : undefined,
          maxBudgetUsd: hasOwn(args, "maxBudgetUsd") ? args.maxBudgetUsd : undefined,
          maxTurns: hasOwn(args, "maxTurns") ? args.maxTurns : undefined,
          effort: hasOwn(args, "effort") ? args.effort : undefined,
          timeoutSeconds: args.timeout ? Number(args.timeout) : undefined,
          runtime: { readinessExec: defaultReadinessExec },
        });
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          printRouteExplanation(result);
        }
        return;
      }

      case "run": {
        // Run a command through capture and print compacted output, saving the
        // full stream when anything was elided. parseArgs mangles `--`, so the
        // command after it is split from the untouched argv.
        const { flags, command: commandParts, hasSeparator } = splitRunArgv(argv);
        if (!hasSeparator) {
          throw new Error("agentify run requires a command after `--`: agentify run [--compact] [--raw] -- <cmd...>");
        }
        const summary = await runCompactCommand(root, config, commandParts, {
          compact: !flags.includes("--raw"),
          raw: flags.includes("--raw"),
          sid: args.session ? String(args.session) : null,
          silent: config.json === true,
          cwd: process.cwd(),
        });
        if (config.json) {
          console.log(JSON.stringify(summary, null, 2));
        }
        process.exitCode = summary.exitCode;
        return;
      }

      case "delegate": {
        let kind = subcommand;
        if (!kind) {
          throw new Error('delegate requires a kind: agentify delegate <auto|quick|implement|heavy|review|research> "task"');
        }
        const task = getPromptFromArgs(args, 2);
        let intent = null;
        if (kind === "auto") {
          if (!task) {
            throw new Error('delegate auto requires a task: agentify delegate auto "<task>"');
          }
          intent = classifyTaskIntent(task);
          kind = intent.kind;
        }
        const result = await runDelegate(root, config, kind, task, {
          diffRef: args.diff ? String(args.diff) : null,
          write: args.write === true,
          model: hasOwn(args, "model") ? args.model : undefined,
          provider: hasOwn(args, "provider") ? args.provider : undefined,
          timeoutMs: args.timeout ? Number(args.timeout) * 1000 : undefined,
          maxBudgetUsd: hasOwn(args, "maxBudgetUsd") ? args.maxBudgetUsd : undefined,
          maxTurns: hasOwn(args, "maxTurns") ? args.maxTurns : undefined,
          effort: hasOwn(args, "effort") ? args.effort : undefined,
          profile: hasOwn(args, "profile") ? args.profile : undefined,
          dryRun: args.dryRun === true,
          runtime: { readinessExec: defaultReadinessExec },
        });
        if (intent && result.dry_run) {
          // Auto-routing classified the kind before runDelegate; surface the
          // matched rule in the explanation (human and JSON alike).
          result.intent = intent;
        }
        // Delegate result cap: keep the inline result within the configured
        // budget. The full text is saved to a private file (prompts are stored
        // only as hashes, so the result text lives outside delegations.jsonl)
        // and the inline version points at it. --full bypasses.
        const delegateMaxChars = Number(config.tokenSavings?.delegateResultMaxChars ?? 4000);
        let delegateOutput = typeof result.output === "string" ? result.output : "";
        // --json prints the full structured output, so nothing is capped there
        // (and no saving is recorded).
        if (!result.dry_run && args.full !== true && config.json !== true && typeof result.output === "string"
            && delegateMaxChars > 0 && result.output.length > delegateMaxChars
            && isTokenSavingEnabled(config, "delegateResultCap")) {
          const cap = capDelegateText(result.output, delegateMaxChars);
          if (cap.truncated) {
            const fullPath = await saveDelegateOutput(root, result.run_id, result.output);
            result.truncated = true;
            if (fullPath) result.full_output_path = fullPath;
            const pointer = fullPath
              ? `\n\n[agentify: result truncated ${cap.originalChars}→${cap.cappedChars} chars; full text: ${fullPath}]`
              : `\n\n[agentify: result truncated ${cap.originalChars}→${cap.cappedChars} chars (pass --full to bypass)]`;
            delegateOutput = `${cap.text}${pointer}`;
            await recordTokenSavings(root, {
              feature: "delegateResultCap",
              before: result.output,
              after: delegateOutput,
              detail: { kind, run_id: result.run_id },
            });
          }
        }
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else if (result.dry_run) {
          printRouteExplanation(result);
        } else {
          if (result.status === "budget_blocked") {
            throw new Error(`delegate ${kind} was not started: ${result.error}`);
          }
          if (intent) {
            log(dim(`auto-routed to "${kind}" (rule: ${intent.matched_rule}${intent.matched_text ? `, matched "${intent.matched_text}"` : ""})`));
          }
          log(dim(`delegated to ${result.provider}${result.model ? `/${result.model}` : ""}${result.used_fallback ? ` (fallback: ${result.fallback_reason})` : ""} · profile ${result.profile} (${result.profile_source})`));
          if (Array.isArray(result.unsupported_controls) && result.unsupported_controls.length > 0) {
            log(dim(`limits not enforced in-flight by ${result.provider}: ${result.unsupported_controls.join(", ")} (pre-run budget check + timeout still apply)`));
          }
          if (result.budget_warning) {
            log(dim(`budget warning: ${result.budget_warning}`));
          }
          log("");
          log(delegateOutput || dim("(no output)"));
          if (result.status === "budget_stopped") {
            log("");
            log(`Run stopped by its budget ceiling (${result.budget_stop_reason}); the result above may be partial. Raise the route limit or pass --max-budget-usd/--max-turns to allow more.`);
          } else if (result.status === "timeout") {
            log("");
            log(`Run stopped by the wall-clock timeout, not by the provider. Raise timeoutSeconds on the route or pass --timeout.`);
          }
          if (result.exit_code !== 0 && result.status !== "budget_stopped") {
            throw new Error(`delegate ${kind} failed with exit code ${result.exit_code}${result.error ? `: ${result.error}` : ""}`);
          }
        }
        if (config.json && result.exit_code !== 0) {
          process.exitCode = 1;
        }
        return;
      }

      case "review": {
        // `review --push --hook` backs the opt-in pre-push git hook: review
        // outgoing commits against upstream, advisory, silent when there is
        // nothing to review.
        const isHook = args.hook === true;
        let diffRef = args.diff ? String(args.diff) : null;
        if (args.push === true) {
          diffRef = await getUpstreamRef(root);
          if (!diffRef) {
            if (!isHook) {
              log("No upstream configured; nothing to review against. Set one with `git push -u` or pass --diff <ref>.");
            }
            return;
          }
          if (!(await hasDiffSince(root, diffRef))) {
            if (!isHook) {
              log(`No changes since ${diffRef}; nothing to review.`);
            }
            return;
          }
        }
        const result = await runDelegate(root, config, "review", getPromptFromArgs(args, 1), {
          diffRef,
          maxBudgetUsd: hasOwn(args, "maxBudgetUsd") ? args.maxBudgetUsd : undefined,
          maxTurns: hasOwn(args, "maxTurns") ? args.maxTurns : undefined,
          effort: hasOwn(args, "effort") ? args.effort : undefined,
          runtime: { readinessExec: defaultReadinessExec },
        });
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          if (result.status === "budget_blocked") {
            if (isHook) return;
            throw new Error(`review was not started: ${result.error}`);
          }
          log(dim(`cross-vendor review by ${result.provider}${result.model ? `/${result.model}` : ""}${result.used_fallback ? " (fallback)" : ""}${diffRef ? ` — diff since ${diffRef}` : ""}`));
          log("");
          log(result.output || dim("(no output)"));
          if (result.status === "budget_stopped") {
            log("");
            log(`Review stopped by its budget ceiling (${result.budget_stop_reason}); findings above may be partial.`);
          }
          if (result.exit_code !== 0 && result.status !== "budget_stopped" && !isHook) {
            throw new Error(`review failed with exit code ${result.exit_code}${result.error ? `: ${result.error}` : ""}`);
          }
        }
        return;
      }

      case "eval": {
        if (subcommand === "init") {
          const result = await initEvalTask(root, args._[2] || "sample", config, { dryRun: config.dryRun });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            success(`Eval task ${config.dryRun ? "dry-run" : "created"}: ${path.relative(root, result.path)}`);
            log(`Edit the prompt, grader commands, and budgets, then preview with ${dim(`agentify eval run ${result.task.id} --dry-run`)}.`);
          }
          return;
        }

        if (subcommand === "run") {
          const taskRef = args._[2];
          // --resume reconstructs everything from the stored run; no task
          // argument is needed (or used).
          if (!taskRef && !hasOwn(args, "resume")) {
            throw new Error('eval run requires a task: agentify eval run <task-id-or-path> [--repeat N] [--dry-run], or agentify eval run --resume <run-id>');
          }
          const result = await runEval(root, config, taskRef, {
            repeat: hasOwn(args, "repeat") ? args.repeat : undefined,
            arms: hasOwn(args, "arms") ? String(args.arms) : undefined,
            dryRun: config.dryRun === true,
            resume: hasOwn(args, "resume") ? String(args.resume) : undefined,
            keepWorkspaces: args.keepWorkspaces === true,
          });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.dry_run) {
            log(`Eval dry-run for ${bold(result.task_id)} @ ${result.base_sha.slice(0, 12)} — no provider call was made.`);
            log(`Model ${bold(result.model)}, profile ${result.profile}, arms ${result.arms.join(" vs ")}, repeat ${result.repeat}.`);
            log(`Per-attempt ceiling: $${result.limits.max_budget_usd} / ${result.limits.max_turns} turns / ${result.limits.timeout_seconds}s.`);
            log(`Maximum possible spend: ${bold(`$${result.max_spend_usd}`)} (${result.attempts.length} attempt(s) × per-run cap).`);
            log("");
            for (const attempt of result.attempts) {
              log(`${bold(attempt.attempt_id.padEnd(18))} ${dim(attempt.argv.map((part) => (part.length > 60 ? `${part.slice(0, 57)}...` : part)).join(" "))}`);
            }
            return;
          }
          log(`Eval run ${bold(result.run_id)} — task ${result.task_id} @ ${result.base_sha.slice(0, 12)}, model ${result.model}.`);
          if (result.budget_warning) {
            log(dim(`budget warning: ${result.budget_warning}`));
          }
          if (result.version_warning) {
            log(dim(`version warning: ${result.version_warning}`));
          }
          log("");
          for (const [arm, bucket] of Object.entries(result.summary.by_arm)) {
            const passRate = bucket.pass_rate === null ? "n/a" : `${Math.round(bucket.pass_rate * 100)}%`;
            const cost = bucket.costed_attempts > 0 ? `$${bucket.cost_usd.toFixed(4)}` : "cost n/a";
            const costPerPass = bucket.cost_per_pass_usd !== null ? `, $${bucket.cost_per_pass_usd.toFixed(4)}/pass` : "";
            log(`${bold(arm.padEnd(14))} ${bucket.passes}/${bucket.attempts} passed (${passRate}), ${cost}${costPerPass}`);
          }
          log("");
          log(dim(`Artifacts: ${result.artifacts_root} (patches, provider output, per-attempt grades)`));
          return;
        }

        if (subcommand === "report") {
          const format = String(args.format || "json").trim().toLowerCase();
          if (!EVAL_EXPORT_FORMATS.includes(format)) {
            throw new Error(`eval report --format must be one of ${EVAL_EXPORT_FORMATS.join(", ")}, got "${args.format}"`);
          }
          const report = await buildEvalReport(root, config, args._[2]);
          const output = format === "md"
            ? renderEvalReportMarkdown(report)
            : format === "html"
              ? renderEvalReportHtml(report)
              : format === "promptfoo"
                ? JSON.stringify(buildPromptfooExport(report), null, 2)
                : JSON.stringify(report, null, 2);
          if (args.out && args.out !== true) {
            const outPath = path.resolve(root, String(args.out));
            await fs.writeFile(outPath, output, "utf8");
            log(`Report written to ${outPath}`);
          } else {
            console.log(output);
          }
          return;
        }

        if (subcommand === "grid") {
          // Model x difficulty frontier across many imported (task, model)
          // runs (#317). Positional args after "grid" are explicit run ids;
          // with none, every matrix run (a run carrying both a model and a
          // difficulty) is aggregated.
          const format = config.json ? "json" : String(args.format || "json").trim().toLowerCase();
          if (!EVAL_GRID_FORMATS.includes(format)) {
            throw new Error(`eval grid --format must be one of ${EVAL_GRID_FORMATS.join(", ")}, got "${args.format}"`);
          }
          const runIds = args._.slice(2).map((value) => String(value));
          const grid = await buildEvalGrid(root, config, runIds);
          const output = format === "md" ? renderEvalGridMarkdown(grid) : JSON.stringify(grid, null, 2);
          if (args.out && args.out !== true) {
            const outPath = path.resolve(root, String(args.out));
            await fs.writeFile(outPath, output, "utf8");
            log(`Grid written to ${outPath}`);
          } else {
            console.log(output);
          }
          return;
        }

        if (subcommand === "compare") {
          // Documented exit codes for CI: 0 gates passed, 1 gate violated,
          // 2 invalid input — so a pipeline can distinguish "regression"
          // from "misconfigured comparison".
          let result;
          try {
            const [currentPath, baselinePath] = [args._[2], args._[3]];
            if (!currentPath || !baselinePath) {
              throw new Error("eval compare requires two JSON reports: agentify eval compare <current.json> <baseline.json> --fail-on '<gate>><threshold>'");
            }
            const readReport = async (file) => JSON.parse(await fs.readFile(path.resolve(root, String(file)), "utf8"));
            result = compareEvalReports(await readReport(currentPath), await readReport(baselinePath), args.failOn, { force: args.force === true });
          } catch (error) {
            process.exitCode = COMPARE_EXIT_ERROR;
            if (config.json) {
              console.log(JSON.stringify({ command: "eval", action: "compare", error: String(error.message || error), exit_code: COMPARE_EXIT_ERROR }, null, 2));
              return;
            }
            log(`eval compare failed: ${error.message}`);
            return;
          }
          process.exitCode = result.exit_code;
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.forced) {
            log(dim(`forced past comparability issues: ${result.comparability_issues.join("; ")} — deltas may not be like-for-like`));
          }
          for (const gate of result.gates) {
            const detail = gate.status === "skipped"
              ? gate.reason
              : `baseline ${gate.baseline_value ?? "n/a"} -> current ${gate.current_value ?? "n/a"}${gate.delta !== undefined ? `, delta ${gate.delta}` : ""} (threshold ${gate.threshold})`;
            log(`${gate.status === "violated" ? bold("VIOLATED") : gate.status.padEnd(8)} ${gate.gate} [${gate.arm}] ${dim(detail)}`);
          }
          log("");
          log(result.passed ? green("All gates passed.") : `${result.violations.length} gate violation(s).`);
          return;
        }

        if (!subcommand || subcommand === "list") {
          const result = await listEvals(root, config);
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.tasks.length === 0) {
            log("No eval tasks found. Create one with `agentify eval init <name>`.");
          } else {
            log(bold("Tasks:"));
            for (const task of result.tasks) {
              if (task.invalid) {
                log(`- ${task.path}: invalid (${task.error})`);
              } else {
                log(`- ${bold(task.id)} ${dim(`${task.model}, ${task.arms.join(" vs ")}, $${task.max_budget_usd}/attempt`)}${task.description ? ` — ${task.description}` : ""}`);
              }
            }
          }
          if (result.runs.length > 0) {
            log("");
            log(bold("Runs:"));
            for (const run of result.runs.slice(0, 10)) {
              const armBits = Object.entries(run.summary.by_arm)
                .map(([arm, bucket]) => `${arm} ${bucket.passes}/${bucket.attempts}`)
                .join(", ");
              log(`- ${bold(run.run_id)} ${run.task_id} (${run.attempts_completed}/${run.attempts_planned} attempts) ${dim(armBits)}`);
            }
          }
          return;
        }

        if (subcommand === "harbor") {
          // Harbor never becomes a runtime dependency: validate and plan are
          // token-free checks over the committed dataset, and import only
          // reads artifacts a harbor CLI run already produced (#298).
          const harborAction = args._[2];
          if (harborAction === "validate") {
            const result = await validateHarborDataset(root, config);
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
            } else {
              log(`Harbor dataset ${bold(`${result.dataset.name}@${result.dataset.version}`)} — model ${result.dataset.model}, ${result.tasks.length} task(s).`);
              for (const task of result.tasks) {
                log(`${task.ok ? "ok      " : bold("invalid ")} ${task.id} ${dim(task.category)}${task.problems.length > 0 ? ` — ${task.problems.join("; ")}` : ""}`);
              }
              for (const problem of result.problems.filter((entry) => !result.tasks.some((task) => entry.startsWith(`${task.id}:`)))) {
                log(bold(`problem: ${problem}`));
              }
              log("");
              log(result.ok ? green("Dataset is valid.") : `${result.problems.length} problem(s) found.`);
            }
            if (!result.ok) {
              process.exitCode = 1;
            }
            return;
          }
          if (harborAction === "plan") {
            const result = await planHarborRun(root, config, { suite: hasOwn(args, "suite") ? String(args.suite) : undefined });
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            const multiModel = result.models_per_task > 1;
            log(`Harbor suite ${bold(result.suite)} — dataset ${result.dataset.name}@${result.dataset.version}, model ${result.model}.`);
            if (multiModel) {
              log(`Model ladder (${result.models_per_task} rungs): ${result.models.join(" → ")}.`);
            }
            const modelFactor = multiModel ? ` × ${result.models_per_task} model(s)` : "";
            log(`Agents: ${result.agents.join(", ")}${result.agents_per_task > result.agents.length ? ` (${result.agents_per_task} agent variants per task)` : ""} · ${result.tasks.length} task(s) × ${result.agents_per_task} agent(s) × ${result.attempts_per_agent} attempt(s)${modelFactor} = ${result.trials} trial(s).`);
            log(`Maximum possible spend: ${bold(`$${result.max_spend_usd}`)} (every trial capped by its task's max_cost_usd).`);
            log(dim(`Enforcement: ${result.enforcement}`));
            log("");
            log(`Launch with: ${dim(result.harbor_command)}`);
            log(`Then import: ${dim(result.import_command)}`);
            if (result.confirmation_required) {
              log(dim("Paid run: confirm the maximum spend above before launching (CI=true skips this reminder)."));
            }
            return;
          }
          if (harborAction === "import") {
            const result = await importHarborJob(root, config, args._[3]);
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            log(`Imported ${bold(String(result.runs.length))} run(s) from Harbor job ${result.job}${result.dataset ? ` (dataset ${result.dataset.name}@${result.dataset.version})` : ""}.`);
            for (const run of result.runs) {
              log(`- ${bold(run.run_id)} ${run.task_id} — ${run.attempts} attempt(s), arms ${run.arms.join(" vs ")} ${dim(`(${run.report_command})`)}`);
            }
            for (const entry of result.trials_skipped) {
              log(dim(`skipped ${entry.trial}: ${entry.reason}`));
            }
            return;
          }
          throw new Error("eval harbor requires a subcommand: validate, plan, or import (see docs/harbor.md)");
        }

        if (subcommand === "swebench") {
          // The official Python/Docker harness remains external. These verbs
          // validate pinned data, bound paid inference, and import its scored
          // artifacts into the native report schema (#320).
          const swebenchAction = args._[2];
          if (swebenchAction === "validate") {
            const result = await validateSwebenchDataset(root, config);
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
            } else {
              log(`SWE-bench ${bold(`${result.dataset.name}@${result.dataset.revision.slice(0, 12)}`)} — model ${result.model}, ${result.instances.length} pinned instance(s).`);
              for (const problem of result.problems) log(bold(`problem: ${problem}`));
              log("");
              log(result.ok ? green("SWE-bench protocol is valid.") : `${result.problems.length} problem(s) found.`);
            }
            if (!result.ok) process.exitCode = 1;
            return;
          }
          if (swebenchAction === "plan") {
            const result = await planSwebenchRun(root, config, { suite: hasOwn(args, "suite") ? String(args.suite) : undefined });
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            log(`SWE-bench suite ${bold(result.suite)} — ${result.instances.length} instance(s) across ${result.repos.length} repo(s), model ${result.model}.`);
            log(`${result.scored_trials} scored session(s) capped at $${result.scored_ceiling_usd}; ${result.warmup_runs} per-repo warm-up(s) capped at $${result.warmup_ceiling_usd}.`);
            log(`Maximum possible spend: ${bold(`$${result.max_spend_usd}`)} (warm-up ceiling amortizes to $${result.warmup_ceiling_per_instance_usd}/instance).`);
            log(dim(`Enforcement: ${result.enforcement}`));
            log("");
            log(`Run inference: ${dim(result.runner_command)}`);
            log(`Grade officially: ${dim(result.grade_command)}`);
            log(`Then import: ${dim(result.import_command)}`);
            if (result.confirmation_required) log(dim("Paid run: confirm the maximum spend above before passing --yes."));
            return;
          }
          if (swebenchAction === "import") {
            const result = await importSwebenchJob(root, config, args._[3]);
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
              return;
            }
            log(`Imported ${bold(String(result.attempts_imported))} scored attempt(s) from SWE-bench job ${result.job}.`);
            log(`- ${bold(result.run.run_id)} ${result.run.task_id} — arms ${result.run.arms.join(" vs ")} ${dim(`(${result.run.report_command})`)}`);
            for (const entry of result.attempts_skipped) log(dim(`skipped ${entry.attempt}: ${entry.reason}`));
            return;
          }
          throw new Error("eval swebench requires a subcommand: validate, plan, or import (see docs/swebench.md)");
        }

        throw new Error("eval requires a subcommand: init, run, report, grid, compare, list, harbor, or swebench");
      }

      case "loop": {
        if (subcommand === "init") {
          const result = await initLoopBrief(root, args._[2] || "sample", config, {
            dryRun: config.dryRun,
            ui: args.ui === true,
          });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            success(`Loop brief ${config.dryRun ? "dry-run" : "created"}: ${path.relative(root, result.path)}`);
            log(`Fill in the intent, replace the placeholder gate commands, then preview with ${dim(`agentify loop run ${result.brief.id} --dry-run`)}.`);
          }
          return;
        }

        if (subcommand === "list") {
          const result = await listLoops(root, config);
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.briefs.length === 0) {
            log("No loop briefs found. Create one with `agentify loop init <name>`, or run ad hoc with `agentify loop run --task \"...\"`.");
          } else {
            log(bold("Briefs:"));
            for (const brief of result.briefs) {
              log(brief.invalid
                ? `- ${brief.path}: invalid (${brief.error})`
                : `- ${bold(brief.id)} ${dim(`${brief.gates} gate(s), ${brief.candidates} candidate(s), $${brief.max_budget_usd}/candidate`)}${brief.title ? ` — ${brief.title}` : ""}`);
            }
          }
          if (result.runs.length > 0) {
            log("");
            log(bold("Runs:"));
            for (const run of result.runs.slice(0, 10)) {
              log(`- ${bold(run.run_id)} ${run.brief_id ?? "?"} — ${run.outcome}${run.winner ? ` (${run.winner})` : ""} ${dim(`${run.candidates} candidate(s)${run.spend_usd !== null ? `, $${run.spend_usd}` : ""}`)}`);
            }
          }
          return;
        }

        if (subcommand === "status" || subcommand === "report") {
          const view = await loadLoopRun(root, config, args._[2]);
          const report = buildLoopReport(view);
          const format = subcommand === "status"
            ? (config.json ? "json" : "text")
            : String(args.format || (config.json ? "json" : "text")).toLowerCase();
          if (!LOOP_REPORT_FORMATS.includes(format)) {
            throw new Error(`loop report --format must be one of ${LOOP_REPORT_FORMATS.join(", ")}, got "${args.format}"`);
          }
          const rendered = renderLoopReport(report, format);
          if (args.out) {
            const outPath = path.resolve(root, String(args.out));
            await fs.writeFile(outPath, rendered.endsWith("\n") ? rendered : `${rendered}\n`, "utf8");
            if (!config.json) {
              success(`Wrote ${format} report to ${path.relative(root, outPath)}`);
            }
            return;
          }
          if (format === "json") {
            console.log(rendered);
          } else {
            log(rendered);
          }
          return;
        }

        if (subcommand === "run") {
          const figmaImages = hasOwn(args, "figmaImage") ? [].concat(args.figmaImage).map(String) : [];
          const acceptance = hasOwn(args, "acceptance") ? [].concat(args.acceptance).map(String) : [];
          // A positional brief id is optional: `loop run --task "..."` and
          // friends synthesize one. `--resume` needs neither.
          const briefRef = args._[2] && !hasOwn(args, "resume") ? String(args._[2]) : null;
          const serve = hasOwn(args, "serve")
            ? {
              command: String(args.serve),
              url: String(args.serveUrl || "http://localhost:3000"),
              ready_timeout_seconds: hasOwn(args, "serveTimeout") ? Number(args.serveTimeout) : 120,
            }
            : null;

          const options = {
            task: hasOwn(args, "task") ? String(args.task) : undefined,
            jira: hasOwn(args, "jira") ? String(args.jira) : undefined,
            figma: hasOwn(args, "figma") ? String(args.figma) : undefined,
            figmaImages,
            bug: hasOwn(args, "bug") ? String(args.bug) : undefined,
            acceptance,
            serve,
            id: hasOwn(args, "id") ? String(args.id) : undefined,
            route: hasOwn(args, "route") ? String(args.route) : undefined,
            baseRef: hasOwn(args, "base") ? String(args.base) : undefined,
            scope: hasOwn(args, "scope") ? String(args.scope) : undefined,
            candidates: hasOwn(args, "candidates") ? Number(args.candidates) : undefined,
            maxIterations: hasOwn(args, "maxIterations") ? Number(args.maxIterations) : undefined,
            maxBudgetUsd: hasOwn(args, "maxBudgetUsd") ? Number(args.maxBudgetUsd) : undefined,
            maxTurns: hasOwn(args, "maxTurns") ? Number(args.maxTurns) : undefined,
            commit: args.noCommit === true ? false : undefined,
            // `--pr` with no value means the common case: open a draft.
            pr: hasOwn(args, "pr") ? (args.pr === true ? "draft" : String(args.pr)) : undefined,
            keepWorktrees: args.keepWorktrees === true,
            resume: hasOwn(args, "resume") ? String(args.resume) : undefined,
            dryRun: config.dryRun === true,
          };

          const result = await runLoop(root, config, briefRef, options);
          if (result.dry_run) {
            if (config.json) {
              console.log(JSON.stringify(result, null, 2));
            } else {
              printLoopPlan(result);
            }
            return;
          }
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            const view = await loadLoopRun(root, config, result.run_id);
            log(renderLoopReport(buildLoopReport(view), "text"));
          }
          if (result.outcome !== "passed") {
            process.exitCode = 1;
          }
          return;
        }

        throw new Error("loop requires a subcommand: init, run, status, report, or list");
      }

      case "risk": {
        let result;
        try {
          result = await buildRiskReport(root, {
            since: normalizeOptionalSince(args, "risk"),
            config,
            artifactPaths: config._agentifyPaths,
          });
        } catch (error) {
          throwWithIndexGuidance(error, root);
        }
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          log(renderRiskReport(result));
        }
        return;
      }

      case "stats": {
        const days = args.days !== undefined ? Number(args.days) : undefined;
        if (args.days !== undefined && (!Number.isInteger(days) || days <= 0)) {
          throw new Error("stats --days requires a positive integer");
        }
        const report = await buildStatsReport(root, { days });
        if (config.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          log(renderStatsReport(report));
        }
        return;
      }

      case "value": {
        const days = args.days !== undefined ? Number(args.days) : undefined;
        if (args.days !== undefined && (!Number.isInteger(days) || days <= 0)) {
          throw new Error("value --days requires a positive integer");
        }
        const requestedFormat = String(args.format || "text").toLowerCase();
        const format = config.json && requestedFormat !== "html" ? "json" : requestedFormat;
        if (!["text", "json", "html"].includes(format)) {
          throw new Error('value --format must be one of: text, json, html');
        }
        const report = await buildValueReport(root, { days, config });
        if (format === "html") {
          if (args.output === true) {
            throw new Error("value --output requires a file path");
          }
          const outputPath = args.output
            ? path.resolve(root, String(args.output))
            : defaultValueReportPath(root);
          await writePrivateText(outputPath, renderValueHtml(report, { projectName: path.basename(root) }), { privateDir: false });
          if (config.json) {
            console.log(JSON.stringify({ command: "value", format, path: outputPath, report }, null, 2));
          } else {
            success(`Agentify value report written: ${path.relative(root, outputPath) || outputPath}`);
          }
        } else if (format === "json") {
          console.log(JSON.stringify(report, null, 2));
        } else {
          log(renderValueReport(report));
        }
        return;
      }

      case "analyze": {
        const days = args.days !== undefined ? Number(args.days) : undefined;
        if (args.days !== undefined && (!Number.isInteger(days) || days <= 0)) {
          throw new Error("analyze --days requires a positive integer");
        }
        const scope = String(args.scope || "current-repo").toLowerCase();
        if (!["current-repo", "global"].includes(scope)) {
          throw new Error('analyze --scope must be one of: current-repo, global');
        }
        const requestedFormat = String(args.format || (config.json ? "json" : "html")).toLowerCase();
        const format = config.json && requestedFormat !== "html" ? "json" : requestedFormat;
        if (!["text", "json", "html"].includes(format)) {
          throw new Error('analyze --format must be one of: text, json, html');
        }
        const sourceRoots = parseSourceRoots(args.sourceRoot, { root });
        const contentMode = resolveContentMode(args.content);
        const analyzeOptions = {
          days,
          scope,
          contentMode,
          includeConfig: args.includeConfig === true,
          showProjectNames: args.showProjectNames === true,
          showPaths: args.showPaths === true,
          providers: resolveAnalyzeProviders(args.provider),
          claudeRoot: args.claudeRoot ? path.resolve(root, String(args.claudeRoot)) : null,
          codexRoot: args.codexRoot ? path.resolve(root, String(args.codexRoot)) : null,
          claudeRoots: sourceRoots.claude,
          codexRoots: sourceRoots.codex,
          cache: args.noCache !== true,
          cacheRoot: config._agentifyPaths?.cacheRoot
            ? path.join(config._agentifyPaths.cacheRoot, "session-analysis")
            : null,
        };
        const progress = createProgressRenderer({
          stream: process.stderr,
          enabled: args.noProgress === true ? false : undefined,
        });
        analyzeOptions.onProgress = (update) => progress.update(update);

        // --dry-run discloses roots, file counts, and bytes without parsing
        // any record bodies, so it never needs consent.
        if (config.dryRun) {
          const manifest = await buildAnalysisManifest(root, analyzeOptions);
          if (config.json) {
            console.log(JSON.stringify(manifest, null, 2));
          } else {
            log(`Agentify analyze dry-run — scope ${bold(manifest.scope)}, last ${manifest.window_days} day(s).`);
            for (const source of manifest.sources) {
              log(`${bold(source.provider.padEnd(7))} ${dim(source.root)} — ${source.missing ? "not found" : `${source.files} file(s), ${(source.bytes / 1_000_000).toFixed(1)} MB`}`);
            }
            if (Array.isArray(manifest.config_sources)) {
              log("Config audit (--include-config) would read only these allowlisted sources, structurally:");
              for (const source of manifest.config_sources) {
                log(`  ${dim(source)}`);
              }
            }
            log(dim(manifest.note));
          }
          return;
        }

        if (args.yes !== true) {
          const manifest = await buildAnalysisManifest(root, analyzeOptions);
          const disclosure = [
            "Agentify will read local session history to extract usage and tool metadata.",
            ...manifest.sources.map((source) => `  ${source.provider}: ${source.root} — ${source.missing ? "not found" : `${source.files} file(s), ${(source.bytes / 1_000_000).toFixed(1)} MB`}`),
            contentMode === "local-extractive"
              ? `Scope: ${manifest.scope}. Content mode: local-extractive — prompt text WILL be classified in memory by deterministic keyword rules; only match counts and a category label are kept, the text itself is never stored, cached, or uploaded. Nothing leaves this machine and no model is started.`
              : `Scope: ${manifest.scope}. JSONL bytes are read to parse envelopes; transcript bodies are not analyzed, retained, or uploaded. Nothing leaves this machine and no model is started.`,
            ...(args.includeConfig === true && Array.isArray(manifest.config_sources)
              ? ["Config audit (--include-config) reads ONLY these allowlisted sources, structurally:", ...manifest.config_sources.map((source) => `  ${source}`)]
              : []),
            "Routing evidence: this repository's own eval artifacts (.agentify/evals/runs) are read for aggregate pass/cost statistics to grade cheaper-route suggestions.",
          ];
          if (!process.stdin.isTTY || !process.stderr.isTTY) {
            throw new Error(`analyze needs explicit consent in non-interactive mode. ${disclosure.join(" ")} Re-run with --yes to consent, or --dry-run to preview.`);
          }
          for (const line of disclosure) {
            process.stderr.write(`${line}\n`);
          }
          const readlinePromises = await import("node:readline/promises");
          const prompt = readlinePromises.createInterface({ input: process.stdin, output: process.stderr });
          let answer;
          try {
            answer = await prompt.question("Continue? [y/N] ");
          } finally {
            prompt.close();
          }
          if (!/^y(es)?$/i.test(answer.trim())) {
            log("analyze cancelled — nothing was read beyond file names and sizes.");
            return;
          }
        }

        // Capability probes (tool versions, rtk gain summary, index
        // freshness) so recommendations only point at what exists. Version/
        // summary queries only — nothing from history is ever executed.
        analyzeOptions.toolInventory = await detectToolInventory({ root, artifactPaths: config._agentifyPaths });
        // Local eval-run evidence upgrades cheaper-route confidence tiers.
        analyzeOptions.routeEvidence = await loadRouteEvidence(root);
        let report;
        try {
          report = await buildSessionAnalysis(root, analyzeOptions);
        } finally {
          progress.finish();
        }

        // CLI-assisted insights: a separate, explicit paid opt-in on top
        // of the deterministic analysis. The exact sanitized packet and
        // provider plan are shown (and are the entire output under
        // --insights-dry-run) before anything is invoked.
        const insightsMode = resolveInsightsMode(args.insights);
        if (insightsMode === "cli") {
          const insightProviders = resolveInsightsProviders(args.insightsProvider);
          const packet = buildInsightsPacket(report);
          const preview = packetPreview(packet);
          if (args.maxInsightsBudgetUsd !== undefined
            && (typeof args.maxInsightsBudgetUsd === "boolean" || !Number.isFinite(Number(args.maxInsightsBudgetUsd)) || Number(args.maxInsightsBudgetUsd) <= 0)) {
            throw new Error("analyze --max-insights-budget-usd requires a positive dollar amount");
          }
          const budgetUsd = args.maxInsightsBudgetUsd !== undefined ? Number(args.maxInsightsBudgetUsd) : DEFAULT_INSIGHTS_BUDGET_USD;
          const timeoutSec = Number.isFinite(Number(args.insightsTimeout)) && Number(args.insightsTimeout) > 0 ? Number(args.insightsTimeout) : DEFAULT_INSIGHTS_TIMEOUT_S;
          const model = args.insightsModel ? String(args.insightsModel) : null;
          const plan = insightProviders.map((provider) => {
            const invocation = buildInsightInvocation(provider, { model, budgetUsd, timeoutSec, schemaPath: "<workspace>/schema.json" });
            return { provider, command: invocation.command, args: invocation.args.map((arg) => (arg === "__PROMPT__" ? "<packet prompt>" : arg === "__OUT__" ? "<workspace>/last-message.json" : arg)), enforcement: invocation.enforcement };
          });
          if (args.insightsDryRun === true) {
            console.log(JSON.stringify({ command: "analyze", insights_dry_run: true, packet, packet_preview: preview, budget_usd: budgetUsd, timeout_s: timeoutSec, plan }, null, 2));
            return;
          }
          const disclosureLines = [
            `Insights: sending the sanitized packet (${preview.bytes} bytes, ~${preview.token_estimate} tokens; fields: ${preview.fields.join(", ")}) to ${insightProviders.join(" and ")} via the local CLI.`,
            ...plan.map((entry) => `  ${entry.provider}: ${entry.command} — enforcement: ${entry.enforcement}`),
            `Budget: $${budgetUsd} enforced natively per claude run; codex is bounded by read-only sandbox + ephemeral mode + the ${timeoutSec}s timeout only (it has no native USD cap and reports no cost). This is report-generation spend, recorded separately.`,
          ];
          for (const line of disclosureLines) {
            process.stderr.write(`${line}\n`);
          }
          if (process.stdin.isTTY && process.stderr.isTTY) {
            const readlinePromises = await import("node:readline/promises");
            const prompt = readlinePromises.createInterface({ input: process.stdin, output: process.stderr });
            let answer;
            try {
              answer = await prompt.question("Send packet and spend up to the budget? [y/N] ");
            } finally {
              prompt.close();
            }
            if (!/^y(es)?$/i.test(answer.trim())) {
              log("insights cancelled — the deterministic report continues without them.");
              report.insights = null;
            } else {
              report.insights = await runCliInsights({ providers: insightProviders, packet, model, budgetUsd, timeoutSec });
            }
          } else {
            report.insights = await runCliInsights({ providers: insightProviders, packet, model, budgetUsd, timeoutSec });
          }
          if (report.insights) {
            report.privacy.ai_spend_usd = Number((report.insights.total_cost_usd || 0).toFixed(4));
            report.privacy.ai_spend_coverage = report.insights.cost_coverage;
            // One provider round trip per insight run: the CLI is local but
            // the model behind it is not.
            report.privacy.network_calls = report.insights.results.length;
            report.privacy.notes.push(`CLI-assisted insights were generated from the sanitized packet (${preview.bytes} bytes) via ${insightProviders.join(" and ")}; the packet contains normalized counts and identifiers only (no paths), and the run was tool-less, persistence-free, and config-isolated (claude --safe-mode / codex --ignore-user-config).`);
          }
          if (args.keepInsightsPacket === true) {
            const packetPath = path.join(root, ".agentify", `insights-packet-${Date.now()}.json`);
            await writePrivateText(packetPath, JSON.stringify(packet, null, 2), { privateDir: false });
            process.stderr.write(`Packet kept at ${packetPath} (private artifact, --keep-insights-packet)\n`);
          }
        }
        if (format === "html") {
          if (args.output === true) {
            throw new Error("analyze --output requires a file path");
          }
          const outputPath = args.output
            ? path.resolve(root, String(args.output))
            : defaultAnalysisReportPath(root);
          await writePrivateText(outputPath, renderAnalysisHtml(report, { projectName: path.basename(root) }), { privateDir: false });
          if (config.json) {
            console.log(JSON.stringify({ command: "analyze", format, path: outputPath, report }, null, 2));
          } else {
            success(`Agentify session analysis written: ${path.relative(root, outputPath) || outputPath}`);
          }
          if (args.noOpen !== true && config.json !== true) {
            try {
              const openBrowser = _runtime.openBrowser || openInBrowser;
              await openBrowser(outputPath);
              success("Opened the report in your default browser.");
            } catch (error) {
              warn(`Could not open the report automatically (${error?.code || error?.message || "browser opener failed"}). Open it manually: ${outputPath}`);
            }
          }
        } else if (format === "json") {
          console.log(JSON.stringify(report, null, 2));
        } else {
          log(renderAnalysisText(report));
        }
        return;
      }

      case "serve": {
        // MCP server over stdio: stdout is the protocol channel.
        await runMcpServer(root, config);
        return;
      }

      case "acp": {
        // ACP pass-through proxy over stdio: stdout is the protocol channel,
        // so all diagnostics go to stderr (#335). Lazily imported so the ACP
        // SDK (and its Zod dependency) never load for the far more frequent
        // ctx/query/hook invocations.
        const { runAcpProxyCommand } = await import("./core/acp/index.js");
        await runAcpProxyCommand(root, config, args);
        return;
      }

      case "test": {
        let selection;
        try {
          selection = await buildTestSelection(root, {
            since: normalizeOptionalSince(args, "test"),
            config,
            artifactPaths: config._agentifyPaths,
          });
        } catch (error) {
          throwWithIndexGuidance(error, root);
        }
        if (args.run === true && selection.run_groups.some((group) => group.command)) {
          const outcome = await runTestSelection(root, selection);
          if (config.json) {
            console.log(JSON.stringify({ ...selection, run: outcome }, null, 2));
          } else {
            log(renderTestSelection(selection));
            log(outcome.passed ? green("Selected tests passed.") : "Some selected tests failed.");
          }
          if (!outcome.passed) {
            process.exitCode = 1;
          }
          return;
        }
        if (config.json) {
          console.log(JSON.stringify(selection, null, 2));
        } else {
          log(renderTestSelection(selection));
          if (selection.run_groups.some((group) => group.command)) {
            log(dim("Run them now with `agentify test --run`."));
          }
        }
        return;
      }

      case "skill":
      case "skills": {
        if (subcommand === "list") {
          const skills = listBuiltinSkills();
          if (config.json) {
            console.log(JSON.stringify({ skills }, null, 2));
          } else if (skills.length === 0) {
            log("No built-in skills available.");
          } else {
            for (const skill of skills) {
              const aliases = skill.aliases.length > 0 ? ` aliases: ${skill.aliases.join(", ")}` : "";
              log(`${bold(skill.name)} ${dim(`[${skill.providers.join(", ")}]`)}${aliases ? ` ${dim(aliases)}` : ""}`);
              log(skill.description);
            }
          }
          return;
        }

        if (subcommand === "install") {
          const skillName = args._[2];
          if (!skillName) {
            throw new Error("skill install requires a skill name: agentify skill install <name|all>");
          }
          const installOptions = {
            provider: args.provider,
            scope: args.scope,
            force: args.force,
            dryRun: config.dryRun,
            defaultProvider: config.provider,
          };
          const installingAll = String(skillName).trim().toLowerCase() === "all";
          const result = installingAll
            ? await installAllBuiltinSkills(root, installOptions)
            : await installBuiltinSkill(root, {
              ...installOptions,
              name: skillName,
            });

          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            if (installingAll) {
              const label = config.dryRun ? "Skill install dry-run for all built-ins" : "All built-in skills ready";
              if (config.dryRun) {
                log(`${label} (${result.scope} scope).`);
              } else {
                success(`${label} (${result.scope} scope).`);
              }
              for (const skillResult of result.results) {
                for (const item of skillResult.results) {
                  log(`${bold(skillResult.skill.name)} ${bold(item.provider)} ${item.status} ${dim(item.target_dir)}`);
                }
              }
            } else {
              if (result.skill.requested_name !== result.skill.name) {
                log(`Resolved alias ${result.skill.requested_name} -> ${result.skill.name}`);
              }
              if (config.dryRun) {
                log(`Skill install dry-run for ${bold(result.skill.name)} (${result.scope} scope).`);
              } else {
                success(`Skill ready: ${result.skill.name}`);
              }
              for (const item of result.results) {
                log(`${bold(item.provider)} ${item.status} ${dim(item.target_dir)}`);
              }
            }
          }
          return;
        }

        throw new Error("skill requires a subcommand: list or install");
      }

      case "hooks": {
        if (subcommand === "install") {
          const { installed, removed } = await installHooks(root, config.hooks);
          if (installed.length > 0) {
            success(`Installed hooks: ${installed.join(", ")}`);
          }
          if (removed.length > 0) {
            success(`Removed disabled hooks: ${removed.join(", ")}`);
          }
          if (installed.length === 0 && removed.length === 0) {
            log("Enabled hooks already installed.");
          }
        } else if (subcommand === "remove") {
          const removed = await removeHooks(root);
          if (removed.length > 0) {
            success(`Removed hooks: ${removed.join(", ")}`);
          } else {
            log("No Agentify hooks found.");
          }
        } else if (subcommand === "status") {
          const status = await statusHooks(root);
          if (config.json) {
            console.log(JSON.stringify(status, null, 2));
          } else {
            for (const [hook, installed] of Object.entries(status)) {
              const st = installed ? green("installed") : dim("not installed");
              log(`${bold(hook)}: ${st}`);
            }
          }
        } else {
          throw new Error("hooks requires a subcommand: install, remove, or status");
        }
        return;
      }

      case "doctor":
        await runDoctor(root, config, { failOnStale: args.failOnStale === true });
        return;

      case "clean": {
        if (args.strays === true) {
          // Dry-run by default; apply only with --yes (and never under --dry-run).
          const apply = args.yes === true && config.dryRun !== true;
          const result = await runCleanStrays(root, config, { apply });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          if (result.repo_top_level === null) {
            log("clean --strays only runs inside a git repository.");
            return;
          }
          const skipped = result.skipped || [];
          if (result.strays.length === 0 && skipped.length === 0) {
            success("No stray stores found beneath this repository.");
            return;
          }
          if (result.strays.length > 0) {
            log(apply
              ? `Merged and removed ${result.applied} stray store(s):`
              : `Found ${result.strays.length} stray store(s) (dry run — re-run with --yes to merge and remove):`);
            for (const stray of result.strays) {
              const counts = `${stray.event_count} event(s), ${stray.note_count} note(s)`;
              const nestedTag = stray.nested ? dim(" [nested]") : "";
              log(`  ${stray.relative_path} → ${stray.owner_relative_path} ${dim(`(${counts})`)}${nestedTag}`);
            }
          }
          if (skipped.length > 0) {
            log(`Skipped ${skipped.length} store(s) that hold more than context events/notes (left untouched):`);
            for (const item of skipped) {
              const mb = (item.size_bytes / (1024 * 1024)).toFixed(1);
              log(`  ${item.relative_path} ${dim(`(${mb} MB — ${item.reason})`)}`);
            }
          }
          if (!apply && result.strays.length > 0) {
            log(dim("Nothing was changed. Merges dedupe identical lines and keep timestamp order."));
          }
          return;
        }
        if (args.artifacts === true) {
          const apply = args.yes === true && config.dryRun !== true;
          const result = await runCleanArtifacts(root, config, { apply });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          const staleItems = result.groups.flatMap((group) => group.items.filter((item) => item.stale));
          if (staleItems.length === 0 && result.unknown.length === 0) {
            success("No reclaimable skill artifacts or unknown directories found.");
            return;
          }
          if (staleItems.length > 0) {
            log(apply
              ? `Removed ${result.removed} artifact dir(s), reclaimed ${formatBytes(result.reclaimable_bytes)}:`
              : `Found ${staleItems.length} artifact dir(s) older than ${result.max_age_days}d — ${formatBytes(result.reclaimable_bytes)} reclaimable (dry run — re-run with --yes to delete):`);
            for (const item of staleItems) {
              log(`  ${formatBytes(item.size_bytes).padStart(9)}  ${item.path}`);
            }
          } else {
            log(`No skill artifacts older than ${result.max_age_days}d.`);
          }
          if (result.unknown.length > 0) {
            log(`Unknown directories (reported only, never deleted):`);
            for (const item of result.unknown) {
              const tag = item.is_symlink ? dim(" (symlink)") : "";
              const size = item.measured === "unmeasured"
                ? "not measured"
                : `${item.measured === "partial" ? "≥ " : ""}${formatBytes(item.size_bytes)}`;
              log(`  ${size.padStart(12)}  ${item.path}${tag}`);
            }
          }
          if (!apply && staleItems.length > 0) {
            log(dim("Nothing was changed."));
          }
          return;
        }
        if (args.global === true) {
          const apply = args.yes === true && config.dryRun !== true;
          const result = await runCleanGlobal(config, { apply });
          if (config.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          const staleStores = result.stores.filter((entry) => entry.stale);
          if (staleStores.length === 0 && result.unrecognized.length === 0) {
            success(`No stale project stores found in ${result.base}.`);
            return;
          }
          if (staleStores.length > 0) {
            log(apply
              ? `Removed ${result.removed} project store(s), reclaimed ${formatBytes(result.reclaimable_bytes)}:`
              : `Found ${staleStores.length} stale project store(s) — ${formatBytes(result.reclaimable_bytes)} reclaimable (dry run — re-run with --yes to delete):`);
            for (const entry of staleStores) {
              log(`  ${formatBytes(entry.size_bytes).padStart(9)}  ${entry.name}  ${dim(`(${entry.reason})`)}`);
            }
          } else {
            log(`No stale project stores in ${result.base}.`);
          }
          if (result.unrecognized.length > 0) {
            log(dim(`${result.unrecognized.length} unrecognised entr(y/ies) left untouched (e.g. invocations.json, model-catalog.json).`));
          }
          if (!apply && staleStores.length > 0) {
            log(dim("Nothing was changed."));
          }
          return;
        }
        const result = await runClean(root, config, {
          planned: args.planned === true,
          sessions: args.sessions === true,
          all: args.all === true,
        });
        if (config.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          if (config.dryRun) {
            log(`Cleanup dry-run: ${result.removed_count} item(s) would be pruned.`);
          } else {
            success(`Cleanup removed ${result.removed_count} item(s).`);
          }
          if (result.removed_paths.length > 0) {
            for (const item of result.removed_paths) {
              log(item);
            }
          }
          if (result.skipped.length > 0) {
            for (const item of result.skipped) {
              log(`Skipped ${item}`);
            }
          }
        }
        return;
      }

      case "version": {
        const installed = resolveVersionString();
        if (!args.check) {
          if (config.json) {
            console.log(JSON.stringify({ version: installed }, null, 2));
          } else {
            process.stdout.write(`agentify v${installed}\n`);
          }
          return;
        }
        // --check is the single opt-in network path: resolve the latest release
        // tag over `git ls-remote` and report whether this install is behind.
        const update = checkForUpdate({ env: process.env });
        if (config.json) {
          console.log(JSON.stringify({ version: installed, ...update }, null, 2));
          return;
        }
        if (!update.ok) {
          process.stdout.write(`agentify v${installed}\n`);
          process.stdout.write("could not check for updates (offline or git ls-remote failed)\n");
        } else if (update.status === "no_releases") {
          process.stdout.write(`agentify v${installed}\n`);
          process.stdout.write("no releases published yet\n");
        } else if (update.status === "up_to_date") {
          process.stdout.write(`agentify v${installed}\n`);
          process.stdout.write(`up to date (latest release ${update.latest})\n`);
        } else {
          process.stdout.write(`installed ${update.installed}, latest release ${update.latest}\n`);
        }
        return;
      }

      default:
        throw new Error(`unknown command "${command}"`);
    }
  };

  if (config.json) {
    return withSilent(true, dispatch);
  }

  return dispatch();
}
