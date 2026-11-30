// Native command-output compaction. Pure, unit-testable filters that shrink the
// largest token sink in an agent session — test/build/install/lint/git output —
// while PRESERVING every failure. The dispatcher picks a per-family filter; each
// shares one engine (engineCompact) and only tunes importance patterns and the
// head/tail window. Hard guarantees for every family:
//   - every failure/error line is kept;
//   - summary lines (pass/fail counts, problem totals) are kept;
//   - the last TAIL lines are kept verbatim;
//   - the result is NEVER longer (in chars) than the raw input.
//
// Nothing here does I/O, so the filters can be exercised directly against
// captured fixtures.

// ---------------------------------------------------------------------------
// Shell quoting + command classification (shared with the precheck rewrite).
// ---------------------------------------------------------------------------

// POSIX single-quote a string so `sh -c <quoted>` runs it verbatim. Every char
// is literal inside single quotes except `'` itself, closed-escaped-reopened.
export function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// Strip leading `VAR=value` env assignments and a leading `env`/`time`/`nice`
// wrapper so the family + allowlist see the real program. Returns the remainder.
function stripLeadingEnv(command) {
  let rest = String(command).trimStart();
  for (;;) {
    const envMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)/.exec(rest);
    if (envMatch) {
      rest = rest.slice(envMatch[0].length).trimStart();
      continue;
    }
    const wrapMatch = /^(?:env|time|nice)\s+/.exec(rest);
    if (wrapMatch) {
      rest = rest.slice(wrapMatch[0].length).trimStart();
      continue;
    }
    return rest;
  }
}

// Unwrap `sh -c '<inner>'` / `bash -lc "<inner>"` to the inner command line so
// family detection reads the real tool. Returns the command unchanged when it is
// not a shell-wrapped single string.
export function unwrapShellCommand(command) {
  const trimmed = String(command).trim();
  const match = /^(?:\/bin\/)?(?:sh|bash|zsh)\s+-[a-z]*c\s+(.*)$/s.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  let arg = match[1].trim();
  if ((arg.startsWith("'") && arg.endsWith("'")) || (arg.startsWith('"') && arg.endsWith('"'))) {
    arg = arg.slice(1, -1);
    if (command.includes("'\\''")) {
      arg = arg.replace(/'\\''/g, "'");
    }
  }
  return arg.trim();
}

// The output "family" a command belongs to. Drives filter selection; "generic"
// is always a safe fallback.
export function detectCommandFamily(command) {
  const logical = unwrapShellCommand(command);
  const core = stripLeadingEnv(logical);
  const lower = core.toLowerCase();
  const first = core.split(/\s+/)[0] || "";
  const base = first.split("/").pop();

  if (/\bnode\s+(?:--test|--experimental-test)/.test(core)) return "node-test";
  if (/^(?:npx\s+)?(?:jest|vitest|mocha)\b/.test(core) || /\b(?:jest|vitest|mocha)\b/.test(lower) && /\btest\b/.test(lower)) return "node-test";
  if (/^(?:npm|pnpm|yarn)\b/.test(base) && /\b(?:install|ci|i|add)\b/.test(lower)) return "install";
  if (/^(?:npx\s+)?(?:tsc|eslint)\b/.test(core) || base === "tsc" || base === "eslint") return "typecheck-lint";
  if (base === "git" && /\blog\b/.test(lower)) return "git-log";
  if (base === "git" && /\bdiff\b/.test(lower)) return "git-diff";
  if (base === "git" && /\bstatus\b/.test(lower)) return "git-status";
  if (base === "pytest" || /\bpython\s+-m\s+pytest\b/.test(core)) return "pytest";
  if (base === "go" && /\btest\b/.test(lower)) return "go-test";
  if (base === "cargo") return "cargo";
  if (/^(?:npm|pnpm|yarn)\b/.test(base)) return "node-test";
  return "generic";
}

// ---------------------------------------------------------------------------
// Precheck rewrite decision (allowlist / denylist). Pure: no I/O.
// ---------------------------------------------------------------------------

// First-segment allowlist of known-noisy commands worth compacting. Anything
// else is left untouched, so the rewrite stays conservative.
const ALLOWLIST_PATTERNS = [
  /^(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build|lint)\b/,
  /^(?:npm|pnpm|yarn)\s+(?:install|ci|i)\b/,
  /^node\s+--(?:experimental-)?test\b/,
  /^npx\s+(?:jest|vitest|tsc|eslint)\b/,
  /^(?:jest|vitest|pytest)\b/,
  /^python\s+-m\s+pytest\b/,
  /^go\s+test\b/,
  /^cargo\s+(?:test|build)\b/,
  /^(?:mvn|gradle)\b/,
  /^\.\/gradlew\b/,
  /^make\b/,
  /^git\s+log\b/,
];

// Flags/subcommands that mean "long-running / interactive / incremental" — never
// capture these: compaction would hide a live stream or never terminate.
const DENY_PATTERNS = [
  // --watch, --watchAll, --watch=true (but not an explicit --watch[All]=false).
  /(?:^|\s)--watch(?:All)?(?!(?:All)?=false\b)(?:\s|=|$)/,
  /(?:^|\s)-w(?:\s|$)/,
  /(?:^|\s)(?:dev|start|serve|watch)(?:\s|$)/,
  // Build-tool targets that start a long-lived app (make run, gradle bootRun).
  /^(?:make|gradle|\.\/gradlew|mvn)\b.*\s(?:run|serve|start|bootRun|exec:java)(?:\s|$)/,
  // npm/pnpm/yarn script variants such as test:watch, build:dev, dev:serve.
  /(?:^|\s)[\w-]*:(?:watch|dev|serve|start)\b/,
  /\bspring-boot:run\b/,
  /(?:^|\s)--inspect(?:-brk)?(?:\s|=|$)/,
];

// A command is a single segment when it contains no shell control operators —
// no &&, ||, |, ;, &, redirects, subshells, backticks, or command substitution.
// Env assignments (`CI=1 npm test`) are still a single segment. Used to gate the
// auto-approve path: we only ever vouch for a command whose semantics are
// exactly its one program invocation.
export function isSingleSegmentCommand(command) {
  return !/&&|\|\||[|;&<>()`]|\$\(|\n/.test(String(command || ""));
}

// Match a Claude Code `Bash(...)` rule body against a command string. Supports
// the exact form `Bash(cmd)`, the `:*` wildcard (`Bash(npm run test:*)`), the
// trailing-space form (`Bash(npm run test *)`), and a bare trailing `*`. Prefix
// forms match the exact prefix or the prefix followed by a space, never a longer
// word (so `npm test:*` does not match `npm testx`).
function ruleMatchesCommand(inner, command) {
  const cmd = String(command || "").trim();
  const body = String(inner || "").trim();
  if (body.endsWith(":*") || body.endsWith(" *")) {
    const prefix = body.slice(0, -2).trim();
    return cmd === prefix || cmd.startsWith(`${prefix} `);
  }
  if (body.endsWith("*")) {
    const prefix = body.slice(0, -1);
    return cmd.startsWith(prefix);
  }
  return cmd === body;
}

function bashRuleBodies(rules) {
  const bodies = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const match = /^Bash\((.*)\)$/s.exec(String(rule).trim());
    if (match) bodies.push(match[1]);
  }
  return bodies;
}

// Evaluate a Bash command against Claude Code permission rule sets, honoring the
// deny > ask > allow precedence Claude Code itself uses. Returns one of
// "deny" | "ask" | "allow" | "none". Pure: the caller loads the rule sets.
export function evaluateBashPermission(command, rules = {}) {
  const cmd = String(command || "").trim();
  if (bashRuleBodies(rules.deny).some((body) => ruleMatchesCommand(body, cmd))) return "deny";
  if (bashRuleBodies(rules.ask).some((body) => ruleMatchesCommand(body, cmd))) return "ask";
  if (bashRuleBodies(rules.allow).some((body) => ruleMatchesCommand(body, cmd))) return "allow";
  return "none";
}

// Permission modes under which the agent's own permission flow approves every
// command (bypassPermissions) or an interactive classifier judges each command
// as it is (auto). In both, the readable rewritten command is approved the same
// way the original would be, so we rewrite WITHOUT a permissionDecision and let
// that flow run. Every other mode (default/acceptEdits/plan/manual/dontAsk/
// unknown/missing) is treated conservatively.
const UNGATED_PERMISSION_MODES = new Set(["bypassPermissions", "auto"]);

// Decide whether a Bash command should be transparently rewritten to run through
// `agentify run --compact`. Conservative pre-checks (allowlisted noisy command,
// no denied flags, no redirect, not already wrapped, no raw opt-out) gate every
// mode. The permission policy then decides HOW to rewrite, so the rewrite never
// weakens the user's permission posture:
//   - bypassPermissions / auto: rewrite, no permissionDecision.
//   - everything else: rewrite ONLY if the ORIGINAL is a single segment AND an
//     explicit permissions.allow Bash rule matches it with no deny/ask match; in
//     that case emit permissionDecision "allow" (equivalent to the original being
//     allowed). We never set "allow" for a command the user did not already allow,
//     and never for a compound command.
// Returns { rewrite:false, reason } or
// { rewrite:true, command, family, permissionDecision?: "allow" }.
export function decideCompactRewrite(command, { env = process.env, permissionMode = null, evaluatePermission = null } = {}) {
  const raw = String(command || "");
  const trimmed = raw.trim();
  if (!trimmed) return { rewrite: false, reason: "empty" };

  if (/\bagentify\s+run\b/.test(trimmed)) return { rewrite: false, reason: "already-wrapped" };
  if (/#\s*agentify:raw\b/.test(trimmed)) return { rewrite: false, reason: "raw-marker" };
  if (String(env.AGENTIFY_RAW || "") === "1" || String(env.AGENTIFY_RAW || "").toLowerCase() === "true") {
    return { rewrite: false, reason: "raw-env" };
  }
  // Output redirection to a file (or a tee pipe) means the caller already wants
  // the full stream captured elsewhere; do not interpose.
  // File-descriptor duplication (`2>&1`, `>&2`, `1>&2`) only merges streams —
  // agents append `2>&1` to most commands — so it is not a file redirect.
  // Discarding stderr (`2>/dev/null`) likewise captures nothing to a file.
  const withoutFdDup = trimmed.replace(/\d*>&\d+/g, " ").replace(/\b2>\s*\/dev\/null\b/g, " ");
  if (/(?:^|[^>|])>>?\s*\S/.test(withoutFdDup) || /\|\s*tee\b/.test(withoutFdDup)) {
    return { rewrite: false, reason: "redirect" };
  }

  // A leading `cd <dir> &&` only picks the working directory; judge the command
  // after it. (In conservative permission modes the compound form is still
  // rejected below by the single-segment rule.)
  const core = stripLeadingEnv(trimmed.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/, ""));
  if (!ALLOWLIST_PATTERNS.some((pattern) => pattern.test(core))) {
    return { rewrite: false, reason: "not-allowlisted" };
  }
  if (DENY_PATTERNS.some((pattern) => pattern.test(core))) {
    return { rewrite: false, reason: "interactive-or-watch" };
  }
  // `git log` with an explicit small -n / --max-count / -<N> is already short.
  if (/^git\s+log\b/.test(core)) {
    const limitMatch = /(?:^|\s)(?:-n\s*(\d+)|--max-count[=\s](\d+)|-(\d+))(?:\s|$)/.exec(core);
    if (limitMatch) {
      const n = Number(limitMatch[1] ?? limitMatch[2] ?? limitMatch[3]);
      if (Number.isFinite(n) && n <= 50) {
        return { rewrite: false, reason: "git-log-small-limit" };
      }
    }
  }

  // In every mode, a deny/ask rule matching the whole command or ANY of its
  // segments vetoes the rewrite: once wrapped in `sh -c '…'`, Claude Code would
  // match its rules against the outer `agentify run …` string and could no
  // longer see an inner `git push` that a rule denies or gates.
  if (typeof evaluatePermission === "function") {
    const segments = [trimmed, ...trimmed.split(/\s*(?:&&|\|\||;|\||&|\n)\s*/)]
      .map((part) => stripLeadingEnv(part.trim()))
      .filter(Boolean);
    for (const segment of segments) {
      const verdict = evaluatePermission(segment);
      if (verdict === "deny" || verdict === "ask") {
        return { rewrite: false, reason: `permission-${verdict}` };
      }
    }
  } else if (!isSingleSegmentCommand(trimmed.replace(/\d*>&\d+/g, " ").replace(/\b2>\s*\/dev\/null\b/g, " "))) {
    // Without a policy we cannot rule out a gated inner command; stay out.
    return { rewrite: false, reason: "compound-without-policy" };
  }

  const rewritten = `agentify run --compact -- sh -c ${shellSingleQuote(trimmed)}`;
  const family = detectCommandFamily(trimmed);
  const mode = String(permissionMode || "").trim();

  // bypassPermissions / auto: the existing permission flow approves the readable
  // rewritten command the same way it would the original. Rewrite without a
  // decision and let it run.
  if (UNGATED_PERMISSION_MODES.has(mode)) {
    return { rewrite: true, command: rewritten, family };
  }

  // Conservative modes: only rewrite a single-segment command the user has
  // explicitly allowed, carrying an "allow" decision equivalent to that policy.
  if (!isSingleSegmentCommand(trimmed)) {
    return { rewrite: false, reason: "compound-command" };
  }
  if (typeof evaluatePermission !== "function") {
    return { rewrite: false, reason: "no-permission-policy" };
  }
  const verdict = evaluatePermission(trimmed);
  if (verdict !== "allow") {
    return { rewrite: false, reason: `not-explicitly-allowed:${verdict}` };
  }
  return { rewrite: true, command: rewritten, family, permissionDecision: "allow" };
}

// ---------------------------------------------------------------------------
// Compaction engine.
// ---------------------------------------------------------------------------

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(line) {
  return line.replace(ANSI_RE, "");
}

// A line that overwrote itself with carriage returns (spinners, progress bars):
// keep only the final segment, which is what a human terminal would show.
function collapseCarriageReturns(line) {
  if (!line.includes("\r")) return line;
  const segments = line.split("\r");
  return segments[segments.length - 1];
}

const FAILURE_RE = /(?:\b\w*(?:Error|Exception)\b|\berror\b|\bfailed\b|\bfailing\b|\bfailure\b|\bexception\b|\bpanic\b|\btraceback\b|\bcannot\b|\brefused\b|\bnot ok\b|\bassert|\bFAIL\b|\bERR!|✗|✕|×|❌|\berror\[)/i;
const SUMMARY_RE = /(?:\d+\s+(?:passing|failing|passed|failed|pending|skipped|todo|tests?|problems?|errors?|warnings?)\b|\b(?:tests?|pass|fail|cancelled|skipped|todo|duration_ms|suites?)\s+\d+\b|\bTests?:\s|\bTest Suites?:\s|\bSuites?:\s|\btests? passed\b|\bBUILD (?:SUCCESS|FAILURE)\b|\bcoverage\b|✖|\bdone in\b|\badded\s+\d+|\bremoved\s+\d+|\bchanged\s+\d+|\bpackages? in\b|\bup to date\b)/i;
// A single passing-test line (✔ name, ok 12 name, PASS src/x). Runs of these are
// pure noise once the final pass/fail summary is kept, so they collapse to a
// count — but only passes: anything matching FAILURE_RE is classified first.
const PASS_LINE_RE = /^\s*(?:[✓✔√]|ok\s+\d+\b|PASS\b)/;
const STACK_FRAME_RE = /^\s+(?:at\s|File ".*", line |\.{3}\s|# )/;
const WARN_RE = /(?:\bwarn(?:ing)?\b|\bdeprecat|\bWARN\b)/i;
// Progress/spinner chatter that overwrites itself in a real terminal. A run of
// these collapses to its final line regardless of position, since only the last
// state matters. Kept deliberately narrow so real log lines are not swallowed.
const PROGRESS_RE = /^\s*(?:Progress:|Resolving|Downloading|Fetching|downloading|resolving|fetching|Compiling|\[\d+\/\d+\]|\d{1,3}%|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷])/;

function isProgressLine(line) {
  return line.trim().length > 0 && PROGRESS_RE.test(line);
}

function classifyImportance(line) {
  const text = line.trim();
  if (!text) return "blank";
  if (FAILURE_RE.test(line)) return "failure";
  if (SUMMARY_RE.test(line)) return "summary";
  if (WARN_RE.test(line)) return "warn";
  if (PASS_LINE_RE.test(line)) return "pass";
  if (STACK_FRAME_RE.test(line)) return "stack";
  return "normal";
}

// Shared engine. options: { head, tail, maxStackFrames, keepWarnings }.
function engineCompact(raw, options = {}) {
  const head = options.head ?? 12;
  const tail = options.tail ?? 30;
  const maxStackFrames = options.maxStackFrames ?? 3;
  const keepWarnings = options.keepWarnings !== false;

  const rawText = String(raw ?? "");
  const rawLines = rawText.split("\n");

  // Pass 1: normalize (ANSI, carriage returns) and dedupe consecutive repeats.
  const normalized = [];
  let prev = null;
  let repeat = 0;
  const flushRepeat = () => {
    if (repeat > 1 && prev !== null) {
      normalized[normalized.length - 1] = `${prev} [x${repeat}]`;
    }
    repeat = 0;
  };
  for (const original of rawLines) {
    const line = collapseCarriageReturns(stripAnsi(original)).replace(/\s+$/, "");
    if (line === prev) {
      repeat += 1;
      continue;
    }
    // Collapse a run of progress/spinner lines to its latest state: only the
    // final value is meaningful, so overwrite the previous progress line.
    if (isProgressLine(line) && prev !== null && isProgressLine(prev)) {
      flushRepeat();
      normalized[normalized.length - 1] = line;
      prev = line;
      repeat = 1;
      continue;
    }
    flushRepeat();
    normalized.push(line);
    prev = line;
    repeat = 1;
  }
  flushRepeat();

  const tags = normalized.map(classifyImportance);

  // Pass 2: mark lines to keep. Head + tail verbatim, every failure/summary
  // (plus one trailing context line after a failure), warnings when kept, and a
  // bounded number of consecutive stack frames.
  const keep = new Array(normalized.length).fill(false);
  for (let i = 0; i < normalized.length; i += 1) {
    if (i < head || i >= normalized.length - tail) keep[i] = true;
  }
  let stackRun = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const tag = tags[i];
    if (tag === "failure" || tag === "summary") {
      keep[i] = true;
      // Keep the immediately following line for context (often the detail).
      if (i + 1 < normalized.length && tags[i + 1] !== "stack") keep[i + 1] = true;
    } else if (tag === "warn" && keepWarnings) {
      keep[i] = true;
    }
    if (tag === "stack") {
      stackRun += 1;
      if (stackRun <= maxStackFrames) keep[i] = true;
    } else {
      stackRun = 0;
    }
  }

  // Pass 3: emit, collapsing maximal runs of dropped lines into one marker. A run
  // of dropped stack frames is labelled as frames; anything else as lines.
  const out = [];
  let i = 0;
  while (i < normalized.length) {
    if (keep[i]) {
      out.push(normalized[i]);
      i += 1;
      continue;
    }
    let j = i;
    let allStack = true;
    let allPass = true;
    while (j < normalized.length && !keep[j]) {
      if (tags[j] !== "stack") allStack = false;
      if (tags[j] !== "pass") allPass = false;
      j += 1;
    }
    const count = j - i;
    if (count === 1) {
      // A single dropped line costs less kept than its marker; keep it.
      out.push(normalized[i]);
    } else if (allStack) {
      out.push(`    [... ${count} more stack frames]`);
    } else if (allPass) {
      out.push(`[agentify: ${count} passing checks elided]`);
    } else {
      out.push(`[agentify: ${count} lines elided]`);
    }
    i = j;
  }

  const compacted = out.join("\n");
  // Never emit more than the raw input.
  const text = compacted.length >= rawText.length ? rawText : compacted;
  const elided = text !== rawText;
  return {
    text,
    elided,
    rawLineCount: rawLines.length,
    compactedLineCount: text.split("\n").length,
    rawChars: rawText.length,
    compactedChars: text.length,
  };
}

// Per-family tuning. Install/log output tolerates a smaller tail; stack-heavy
// test output keeps a slightly larger head.
const FAMILY_OPTIONS = {
  "node-test": { head: 15, tail: 30, maxStackFrames: 3 },
  pytest: { head: 12, tail: 35, maxStackFrames: 4 },
  "go-test": { head: 10, tail: 30, maxStackFrames: 3 },
  cargo: { head: 12, tail: 30, maxStackFrames: 4 },
  install: { head: 8, tail: 20, maxStackFrames: 2 },
  "typecheck-lint": { head: 6, tail: 30, maxStackFrames: 1, keepWarnings: true },
  "git-log": { head: 20, tail: 10, maxStackFrames: 1, keepWarnings: false },
  "git-diff": { head: 20, tail: 20, maxStackFrames: 1, keepWarnings: false },
  "git-status": { head: 40, tail: 10, maxStackFrames: 1, keepWarnings: false },
  generic: { head: 12, tail: 30, maxStackFrames: 3 },
};

// Compact raw combined output. Pass `command` to auto-detect the family, or
// `family` directly. Returns the engine result plus the resolved family.
export function compactOutput(raw, { command, family } = {}) {
  const resolvedFamily = family || (command ? detectCommandFamily(command) : "generic");
  const options = FAMILY_OPTIONS[resolvedFamily] || FAMILY_OPTIONS.generic;
  const result = engineCompact(raw, options);
  return { ...result, family: resolvedFamily };
}

// ~4 chars/token, matching value-telemetry's estimateContextTokens so the
// recorded before/after and the eval ablation numbers line up.
export function estimateTokens(text) {
  const length = String(text ?? "").length;
  if (length === 0) return 0;
  return Math.max(1, Math.round(length / 4));
}
