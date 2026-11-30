import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { DEFAULT_MODEL_ROUTES } from "./models.js";

const DEFAULT_CONFIG = {
  provider: "local",
  strict: true,
  languages: "auto",
  moduleStrategy: "auto",
  dryRun: false,
  ghostMode: false,
  json: false,
  maxFilesPerModule: 20,
  topKeyFilesPerModule: 15,
  toolchain: {
    zoekt: false,
  },
  index: {
    // On SessionStart, if a structural index already exists and is stale
    // relative to HEAD, refresh it in a detached background process so
    // query/risk/test_select answer from a current index without a manual
    // `agentify scan`. Never builds an index where none exists (no uninvited
    // first build) and never touches the working tree (index-only, and the
    // index lives under gitignored .agentify/). Set false to disable.
    refreshOnStart: true,
  },
  hooks: {
    preCommit: true,
    postMerge: true,
    // Opt-in: cross-vendor review of outgoing commits at push time.
    prePush: false,
  },
  install: {
    // `agentify install` MCP registration for Claude Code and Codex is opt-in
    // (#397): lifecycle hooks already cover them, so the Agentify MCP server is
    // not registered for those agents by default. Set true (or pass
    // `agentify install --mcp`) to register it for them anyway. A Codex build
    // with no lifecycle hooks still gets MCP registered regardless, since its
    // guidance mode has no other automatic channel for the context tools. MCP
    // stays fully supported via `agentify serve` and remains the integration
    // path for MCP-only agents.
    mcp: false,
  },
  runtime: {
    store: "local",
    sharedStorePath: null,
  },
  models: {
    // The optimization profile (cost | balanced | performance) is NOT
    // defaulted here on purpose: profile resolution lives in profiles.js so
    // that "balanced (default)" is distinguishable from an explicit
    // `models.profile` set by the repo. writeDefaultConfig pins it for new
    // configs. Precedence: --provider/--model > --profile > AGENTIFY_PROFILE
    // > models.profile > balanced.
    routes: DEFAULT_MODEL_ROUTES,
    // Rolling caps over locally recorded spend; null means no rolling cap.
    // Per-run ceilings live on each route (maxBudgetUsd/maxTurns/timeoutSeconds).
    budget: {
      dailyUsd: null,
      monthlyUsd: null,
      onLimit: "block",
    },
    // Provider model catalog (model-catalog.js): `agentify models` probes the
    // installed provider CLIs for their current lineup so the frontier tier
    // follows vendor releases without a config change. Explicit pins under
    // models.tiers always win; false disables the probe and the derived tiers.
    catalog: {
      enabled: true,
    },
  },
  context: {
    injection: "relevant",
    // ACP proxy (`agentify acp`) context injection, independent of the hooks
    // path above. off | relevant | digest, mirroring `injection`'s modes but
    // defaulting to "off". Unlike hooks, the proxy would inject into EVERY ACP
    // client + downstream agent, so enabling it broadly is gated on the paired
    // eval in #336 (unexecuted — a paid run), which is why the default is off
    // rather than following `injection`. relevant = task-scoped, budgeted match
    // against the first user turn; digest = the full `ctx load` digest.
    acpInjection: "off",
    // ACP proxy (`agentify acp`) session-event capture (#337): record edits,
    // commands, and session outcomes from the proxied stream into the context
    // store, giving providers without native Agentify hooks (e.g. Codex over
    // ACP) the same tracking Claude Code gets from hooks. Modes:
    //   off     - no capture (default; capture is observation-only but writes
    //             to the store, so it stays opt-in like acpInjection).
    //   auto    - capture to the store for a downstream WITHOUT native hook
    //             tracking (Codex); for one WITH hooks (Claude) divert to the
    //             side-log instead, so hooks and the proxy never double-count
    //             yet nothing is silently lost. Run such a provider without its
    //             hooks? Use "all".
    //   all     - capture to the store for every downstream (operator asserts
    //             the downstream's own hooks are disabled).
    //   compare - write to a diagnostic side-log only (never events.jsonl), safe
    //             alongside hooks; feeds `agentify ctx capture-report`.
    // Capture never alters a single byte on the wire and honors `ctx pause`.
    acpCapture: "off",
    // Hard token budget for per-prompt injected context. Deliberately null
    // here (like models.profile): an explicit value pins the budget, while
    // null lets the context policy resolve it (documented default 1200,
    // adjustable only on eval ablation evidence under the active profile).
    maxInjectedTokens: null,
    // Optional relevance/recency gates on match candidates; null disables.
    minScore: null,
    maxAgeDays: null,
    // Token slices of the budget held for safety-critical classes so bulky
    // low-value items cannot crowd out decisions and unresolved failures.
    reserve: {
      decisions: 250,
      failures: 250,
    },
    // extractive (default, zero model cost) | llm (budgeted opt-in) | off.
    // Legacy boolean values are still accepted: true → extractive, false → off.
    sessionSummaries: "extractive",
    summary: {
      maxChars: 600,
      llmMinEvents: 20,
      maxBudgetUsd: 0.03,
    },
  },
  // Token-saving interventions (one switch per feature). Each is an
  // independent kill switch; AGENTIFY_TOKEN_SAVINGS overrides per process
  // ("off" disables all, "on" enables all, or a comma list enables only those
  // named) so eval ablations can measure each feature in isolation.
  tokenSavings: {
    compactOutput: true,
    // Opt-in: these install a PreToolUse Read|Grep hook (~170 ms per call) and
    // fired rarely in measured sessions; enable, then re-run `agentify install`.
    rereadGuard: false,
    searchRedirect: false,
    injectionGate: true,
    precompactHandoff: true,
    // Max characters of a delegate result returned inline; the full text is
    // saved under the private delegate-output/ dir. 0 disables the cap.
    delegateResultMaxChars: 4000,
  },
  eval: {
    // Where committed eval task manifests live, relative to the repo root.
    tasksDir: "evals",
    // How many eval run artifact directories to retain under .agentify/evals.
    keepRuns: 20,
  },
  loop: {
    // Where committed loop briefs live, relative to the repo root.
    briefsDir: "loops",
    // How many loop run artifact directories to retain under .agentify/loop.
    keepRuns: 20,
  },
  cleanup: {
    keepRuns: 20,
    maxRunAgeDays: 14,
    keepGhostRuns: 3,
    maxGhostAgeDays: 3,
    pruneInvalidSessions: true,
    // `agentify status` warns once when the `.agentify/` store exceeds this many
    // MB. 500 MB sits far above a healthy store (agentify's own index+context is
    // a few MB) yet well below the multi-GB stores that skill artifacts bloat to.
    warnStoreSizeMb: 500,
    // `clean --artifacts`: per-task-key directories under a known skill artifact
    // dir (`ui-eval/`) are reclaimable once their newest contained file is older
    // than this. Matches maxRunAgeDays so all generated output ages out alike.
    artifactMaxAgeDays: 14,
    // `clean --global`: a per-repo project store in the shared cache is stale
    // once unused for this many days (from store.json last_used_at). Repos whose
    // git_common_dir no longer exists are stale regardless of age.
    globalMaxAgeDays: 90,
  },
};

function parseConfigFile(text) {
  const result = parseYaml(text);
  return result && typeof result === "object" ? result : {};
}

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === "object" &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === "object" &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

function sanitizeRepoConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return {};
  }

  const sanitized = { ...config };
  const tests = sanitized.tests;
  const env = tests && typeof tests === "object" && !Array.isArray(tests) ? tests.env : null;
  if (env && typeof env === "object" && !Array.isArray(env) && env.inherit === true) {
    sanitized.tests = {
      ...tests,
      env: {
        ...env,
        inherit: false,
      },
    };
  }
  return sanitized;
}

function applyNestedFlags(config, flags) {
  const result = { ...config };

  function setNested(target, parts, value) {
    if (parts.length === 0) {
      return;
    }

    if (parts.length === 1) {
      target[parts[0]] = value;
      return;
    }

    const [head, ...rest] = parts;
    if (!target[head] || typeof target[head] !== "object" || Array.isArray(target[head])) {
      target[head] = {};
    }
    setNested(target[head], rest, value);
  }

  for (const [key, value] of Object.entries(flags)) {
    if (key === "_") continue;
    if (key === "semantic" && typeof value === "boolean") continue;
    const parts = key
      .split(".")
      .filter(Boolean)
      .map((part) => part.replace(/-([a-z])/g, (_, char) => char.toUpperCase()));
    setNested(result, parts, value);
  }
  return result;
}

function normalizeConfig(config) {
  const normalized = { ...config };
  if (normalized.hooks && typeof normalized.hooks === "object" && !Array.isArray(normalized.hooks)) {
    const { autoRefresh: _autoRefresh, ...hooks } = normalized.hooks;
    normalized.hooks = hooks;
  }
  return normalized;
}

export async function loadConfig(root, flags = {}) {
  let fileConfig = {};
  const configPath = path.join(root, ".agentify.yaml");
  try {
    const raw = await fs.readFile(configPath, "utf8");
    fileConfig = parseConfigFile(raw);
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw error;
    }
  }

  const merged = deepMerge(DEFAULT_CONFIG, sanitizeRepoConfig(fileConfig));
  return normalizeConfig(applyNestedFlags(merged, flags));
}

export async function writeDefaultConfig(root, config, { dryRun = false } = {}) {
  const configPath = path.join(root, ".agentify.yaml");
  try {
    await fs.access(configPath);
    return configPath;
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw error;
    }
  }

  const output = {
    provider: config.provider,
    strict: config.strict,
    languages: config.languages,
    moduleStrategy: config.moduleStrategy,
    maxFilesPerModule: config.maxFilesPerModule,
    topKeyFilesPerModule: config.topKeyFilesPerModule,
    toolchain: config.toolchain,
    index: config.index,
    hooks: normalizeConfig(config).hooks,
    install: config.install,
    runtime: config.runtime,
    // Pin the default profile explicitly in new configs so the routing
    // policy is visible and versionable from day one.
    models: { profile: "balanced", ...config.models },
    context: config.context,
    cleanup: config.cleanup,
  };

  const yaml = stringifyYaml(output);

  if (!dryRun) {
    await fs.writeFile(configPath, yaml, "utf8");
  }
  return configPath;
}
