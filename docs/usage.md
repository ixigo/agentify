# Agentify Usage

Agentify is installed once per repo (or once globally) and is then driven by your coding agent. This guide covers the human-facing setup and the small set of commands you might run yourself.

## Subscription requirement

Use Agentify only if your coding agents run on a **subscription plan**:

| Agent | Supported plans | Sign in with |
| --- | --- | --- |
| Claude Code | Pro, Max, Team, Enterprise | `claude` then `/login` (Claude account) |
| Codex | ChatGPT Plus, Pro, Business, Enterprise | `codex login` (ChatGPT account) |

`agentify delegate` and `agentify review` launch extra non-interactive model runs. On a
plan they count against usage you already pay for; on pay-per-token API keys each one is billed,
and Agentify is not designed or tuned for that. Routing therefore optimizes for which model does a
task best and fastest, not for per-token price.

Check before you start:

- `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are **not** exported in your shell. Headless `claude -p` runs
  (which `delegate` uses) bill an exported API key instead of your plan.
- `codex login status` reports a ChatGPT sign-in, not an API key.
- Dollar amounts in `agentify models`, delegation logs, and `agentify analyze` are API-equivalent
  list-price estimates used for ceilings and comparisons, never your actual bill.

## Install

For moving existing conversations without setting up repo tracking, see
[session migration](#session-migration).

Agentify is installed straight from GitHub:

```bash
curl -fsSL https://raw.githubusercontent.com/ixigo/agentify/main/install.sh | bash
```

The installer checks Node.js 22+ and git, runs `npm install -g` against the GitHub repo, and verifies the CLI. By default it installs the latest release tag (resolved with `git ls-remote`, no GitHub token required) and falls back to `main` when no release tag exists yet. Pin an explicit ref with `AGENTIFY_REF=<branch|tag|sha>`. Equivalent manual command: `npm install -g github:ixigo/agentify`.

Check whether your install is current at any time with `agentify version --check` (the only command that makes a network call; it reports "installed X, latest release Y", "up to date", or "no releases published yet", and never fails when offline).

Then wire up your repo:

```bash
cd /path/to/your/repo
agentify install
```

`agentify install` does four things:

1. Appends a managed guidance block to `CLAUDE.md` (created if missing) teaching the agent to use `agentify ctx`, `query`, and `risk`.
2. Adds Claude Code hooks to `.claude/settings.json`:
   - `SessionStart` runs `agentify ctx load --hook` and injects a context pointer (or digest) into the new session.
   - `UserPromptSubmit` runs `agentify ctx match --hook` to inject only context related to each prompt.
   - `PreToolUse` (Bash) runs `agentify ctx precheck --hook` to warn before repeating a previously-failed command.
   - `PreToolUse` (`Read`/`Grep`) runs `agentify ctx guard --hook` — **only when opted in** via `tokenSavings.rereadGuard` or `tokenSavings.searchRedirect` — to deny a redundant reread or redirect a whole-repo identifier search to the index (see Live token-saving guards).
   - `PreCompact` runs `agentify ctx precompact --hook` to write a dense per-session handoff that the next `SessionStart(compact)` injects in place of the full digest.
   - `PostToolUse` (file edits and Bash) runs `agentify ctx track --hook` to record activity and command failures.
   - `PostToolUse` (`ExitPlanMode`) runs `.claude/hooks/plan-to-html.mjs` to save approved plans as standalone files under `plans/`.
   - `SessionEnd` records the session close and triggers the background session summary.
3. Writes baseline repo files: `.agentify.yaml` (config), `.agentignore`, `.guardrails`, and the `.agentify/` runtime directory.
4. Updates a marker-delimited `.gitignore` block so newly created Agentify-owned artifacts stay local. Mixed-ownership files are added only when Agentify creates them, and project skills add their exact installed directory. `CLAUDE.md`, `AGENTS.md`, and `.gitignore` remain visible. Existing tracked files remain tracked; Agentify never stages removals from the Git index.
5. Prints next steps.

`agentify install --global` skips the repo files and instead writes the managed block and hooks into `~/.claude/CLAUDE.md`, `~/.claude/settings.json`, and `~/.claude/hooks/plan-to-html.mjs`, so every repo you work in gets context tracking and plan rendering.

### Codex

```bash
agentify install --provider codex            # project: writes the block into AGENTS.md
agentify install --provider codex --global   # global: ~/.codex/AGENTS.md
agentify install --provider all              # Claude Code + Codex together
```

On Codex versions that expose lifecycle hooks, `agentify install --provider codex` writes `.codex/hooks.json` wiring session-start load, prompt matching, pre-command precheck, and post-tool tracking of commands and `apply_patch` edits (`agentify status` reports which mode is active). These run automatically only after you review and trust the hooks — use `/hooks` in a Codex session — and Codex loads project hooks only once the project `.codex/` layer is trusted. Failed-command capture on Codex is best-effort: Codex reports a command's outcome through `PostToolUse` but does not document the result fields, so a failure is recorded only when those fields are present. On older Codex versions without hooks, the `AGENTS.md` block falls back to guidance: it instructs Codex to run `agentify ctx load` at session start, record decisions with `agentify ctx note`, and write `agentify ctx handoff` before ending long tasks. Either way the context store and every command are shared between agents — notes left by a Claude Code session show up in the next Codex session and vice versa.

Re-running install is safe: the managed block is replaced in place and hooks are deduplicated. `agentify uninstall [--global]` removes exactly what install added and nothing else.

## Daily use

You generally do not need to run anything — the agent does. Useful commands when you do:

```bash
agentify status                  # is the integration installed? how much context is tracked?
agentify ctx load                # see what the agent sees at session start
agentify ctx note "gotcha: ..."  # leave a note for the agent's next session
agentify ctx decision "chose X over Y because Z"   # record a durable decision
agentify ctx handoff "task"      # write a handoff summary markdown
agentify ctx explain "task"      # dry-run: what would be injected for this task, and why
agentify test --run              # run only the tests your current change affects
agentify stats                   # what the delegate traffic cost this month
```

## Context tracking

Events live in `.agentify/context/events.jsonl`, notes in `.agentify/context/notes.jsonl`, handoffs under `.agentify/context/handoffs/`. Events are compact single-line JSON records:

```json
{"ts":"2026-07-07T07:37:01Z","sid":"abc12345","type":"edit","path":"src/a.js"}
{"ts":"2026-07-07T07:37:04Z","sid":"abc12345","type":"cmd","cmd":"npm test","desc":"Run tests"}
```

The event log auto-compacts: past ~512 KB it is truncated to the most recent 1000 events. Command text is clipped to 200 characters and never includes command output. Hook-invoked commands (`--hook`) are designed to never fail and never block the agent.

## Token-budgeted context injection

Per-task context (`relevant` mode) is selected under an explicit token budget, not just item caps. The BM25 matcher proposes candidates; a deterministic selector then picks the highest value-per-token set that fits, so a long marginal note can never crowd out the task itself. Selection is explainable end to end:

```bash
agentify ctx explain "fix the payment gateway retries"   # dry run: policy, budget, every include/skip reason
```

`ctx explain` costs nothing (no provider call), never marks items as seen, and shows the governing profile, the effective budget with its source and reason, the gate decision, and each candidate's score, age, estimated tokens, and decision (`within_budget`, `truncated_to_fit`, `over_budget`, `stale_refs`, `seen_this_session`, `below_gate`, `followup_prompt`, `below_min_score`, `exceeds_max_age`).

**Per-prompt injection gate** (feature `injectionGate`, on by default): the first prompt of a session always sees full matching, but on *follow-up* prompts the bar rises so marginally-related items stop being re-injected every turn. A candidate must clear a fraction of the top candidate's score plus a small absolute floor, else it is dropped as `below_gate`; failures and decisions with strong lexical overlap are exempt. A follow-up that is a bare acknowledgement or continuation ("yes", "do it", "continue", "go ahead") skips injection entirely (`followup_prompt`). The saving (what would have been injected minus what was) is recorded as a `token_savings` value event and surfaced by `agentify value`. Disable with `tokenSavings.injectionGate: false` or `AGENTIFY_TOKEN_SAVINGS=off`.

```yaml
context:
  injection: relevant       # relevant (default) | digest | off
  maxInjectedTokens: 1200   # explicit pin; omit (null) to let the policy resolve it
  minScore: null            # optional relevance gate on match candidates
  maxAgeDays: null          # optional recency gate
  reserve:
    decisions: 250          # budget slices held for safety-critical classes so
    failures: 250           # bulky low-value items cannot crowd them out
```

Rules the selector guarantees:

- The **full rendered block** (headers and footer included) never exceeds the budget beyond the documented tokenizer tolerance (~4 chars/token estimate; a render backstop enforces the estimate exactly).
- **Decisions and unresolved failures get reserved budget** but never bypass the hard total cap: an oversized decision/failure is truncated with provenance (`… [truncated from N chars]`); oversized items of other classes are skipped with a reason.
- Selection and rendering are **deterministic** — same state, same byte-identical block. Claude prompt caching is prefix-sensitive, so the stable Agentify instructions stay in the cacheable prefix (managed CLAUDE.md/settings blocks) while this bounded, task-varying block arrives as a per-prompt suffix via the `UserPromptSubmit` hook.
- **Zero matches emit nothing** — no context block, no ledger write, no telemetry event.
- Items skipped for budget are **not** marked as seen; they stay eligible for the next prompt.

With no explicit `maxInjectedTokens`, the documented default is **1200 tokens** — and the effective budget participates in the optimization profile (see `agentify models`): `cost` moves to the smallest evaluated budget that meets its quality floor, `balanced` to the best measured cost per pass, and `performance` to a larger budget only when ablation evidence shows a pass-rate gain. Evidence comes from local `agentify eval` runs with `context_ablations` (below); with insufficient evidence every profile keeps the default. `AGENTIFY_CTX_BUDGET` and `AGENTIFY_CTX_INJECTION` env vars override budget and mode per process (used by eval ablations).

Every injection records telemetry (`context_injection` value events): candidates, selected/skipped reasons, scores, ages, chars/tokens, suppression-as-seen, match latency, profile, and budget — surfaced by `agentify value` and eval reports.

`agentify value` also renders a **Token savings** ledger that aggregates `token_savings` value events by feature (events, total tokens before/after/saved), labelled "estimated (~4 chars/token)" when the totals rest on estimates, and says *none recorded* when no interventions fired. Savings appear in the text, JSON, and HTML outputs.

### Measuring context ROI (eval ablations)

Add `context_ablations` to an eval task manifest to turn context configurations into measurable arms:

```yaml
arms: [agentify, plain-safe]
context_ablations: [relevant, digest, off, relevant@600]   # budget variants: relevant@<tokens>
```

The agentify arm expands into one arm per ablation (`agentify`, `agentify-ctx-digest`, `agentify-ctx-off`, `agentify-ctx-relevant-600`), each pinned via env overrides in that attempt only. Ablation arms pair against the default `agentify` arm in `agentify eval report`, which also aggregates per-arm context metrics (injections, items, tokens, truncations, over-budget skips, match latency) into `context_metrics`. Tune `maxInjectedTokens` defaults only from these results.

### Second harness: Harbor container benchmarks

A portable 38-task dataset under `evals/harbor/` runs the same paired question through [Harbor](https://www.harborframework.com) (Terminal-Bench 2.0) with container isolation and Harbor's plain `claude-code` agent as the baseline — catching anything that only looks like a win inside Agentify's own runner. Harbor stays out of the npm runtime:

```bash
agentify eval harbor validate            # schema + fixture answer-leak checks (CI, token-free)
agentify eval harbor plan --suite smoke  # hard spend ceiling + launch/import commands
evals/harbor/run-smoke.sh                # plan → confirm → harbor run → import, one command
agentify eval harbor import evals/harbor/jobs/<job>   # trials become native runs
```

Imported runs are labeled `harness: harbor` in `eval report` (with dataset/Harbor/job provenance), cannot be resumed, and refuse `eval compare` against native runs without `--force`. Full prerequisites, cost math, the profile-matrix suite, and cleanup live in `docs/harbor.md`.

For external validity, the optional SWE-bench Verified arm runs identical cold
and Agentify-warm Claude Code sessions on a pinned, bounded sample, then defers
patch grading to the official Docker harness. It remains outside the npm
runtime and requires an explicit spend confirmation:

```sh
agentify eval swebench validate
agentify eval swebench plan --suite smoke
evals/swebench/run-swebench.sh smoke
agentify eval swebench import evals/swebench/jobs/<job>
```

Imported receipts are labeled `harness: swebench` and report resolved %,
cost/resolved, and turns-to-first-edit deltas. Protocol, contamination controls,
host requirements, and claim boundaries are in `docs/swebench.md`.

## Failure memory

**Why:** agents rediscover the same dead ends. A command that failed three sessions ago gets retried verbatim, fails the same way, and burns the same tokens.

**What happens:** command results are tracked, not just commands. A Bash tool call that exits non-zero is recorded with its exit code and an error snippet. Two things then use that record:

1. The digest and per-task matches get a *"Commands that failed and were not retried successfully"* section — only commands whose **most recent** run failed; one later success clears the failure.
2. A `PreToolUse` hook (`agentify ctx precheck --hook`, installed by `agentify install`) fires when the agent is about to run the *exact same command* that failed in a **previous** session, and injects a warning:

```text
Agentify: this exact command failed in a previous session (2026-07-07) (exit 1):
error: relation "orders" already exists. If the underlying cause was not fixed
since, try a different approach instead of retrying it as-is.
```

Warnings are deduplicated per session and never fire for failures the current session already saw (the agent was there). Check manually with `agentify ctx precheck "<command>"`.

**When to care:** you don't run anything — it's automatic once installed. It matters most for expensive commands (migrations, deploys, long test suites) where a doomed retry costs minutes.

## Live token-saving guards

Three `PreToolUse`/`PreCompact` interventions (Claude Code only) keep redundant content out of the context window. The PreCompact handoff is on by default. The reread guard and search redirect are **opt-in**: set `tokenSavings.rereadGuard: true` and/or `tokenSavings.searchRedirect: true` and re-run `agentify install`, which then adds the `Read|Grep` hook. They are off by default because that hook adds a process start (~170 ms) to every Read/Grep, and in measured real sessions they fired rarely (3 identical rereads in 329 reads; models mostly search with piped `grep … | head` or files-only Grep). The Bash `grep -r`/`rg` redirect rides on the existing Bash precheck hook and follows the same `searchRedirect` switch. Each is an independent kill switch under `tokenSavings` in `.agentify.yaml`, and `AGENTIFY_TOKEN_SAVINGS` overrides per process (`off` disables all, `on` enables all, or a comma list enables only those named) so `agentify eval` can measure each in isolation. Every intervention **fails open** — any error exits 0 with no output, so a guard can never block a tool call — and every denial is reversible by an **escape hatch**: repeating the exact same call once is always allowed.

- **Reread guard** (`rereadGuard`, `Read`): denies an identical re-read of a file that has not changed (mtime + size + SHA-1) since the agent read it earlier this session, with a reason pointing back to the content already in context. Reads are tracked per `(session, agent)`, so a subagent is never denied a file only its parent read, and tracking is reset on compaction/clear. Claude Code 2.1.332 does **not** stub unchanged rereads itself, so this is a real (if infrequent) saving and a guard against runaway reread loops.
- **Search redirect** (`searchRedirect`, `Grep` and standalone Bash `grep -r`/`rg`): when the structural index is fresh and a whole-repo `Grep` (content mode) searches for a plain identifier, Agentify answers from the index (def + refs, file:line) and denies the raw search **only** when that answer looks complete and is much smaller than the estimated grep output. On a measured sample this was ~82% fewer tokens with the same definition sites; otherwise the search runs untouched (adding context would cost tokens, not save them).
- **PreCompact handoff** (`precompactHandoff`): just before compaction, a dense per-session handoff (files touched with edit counts, commands and failures, notes/decisions, ~600 tokens) is written and the reread guard is reset. The next `SessionStart(compact)` injects that handoff **instead of** the full cross-session digest, so post-compaction context is focused and smaller.

Savings are recorded as `token_savings` value events (estimated, ~4 chars/token) and totalled by `agentify value`.

## Session summaries

When a session ends, Agentify compresses it into a short handoff — "Edited 3 file(s): src/pay/retry.ts (3x)… Ran 5 command(s), 1 failed… Open: `pnpm test` still failing" — and stores it in `.agentify/context/summaries.jsonl`. Summaries appear in the digest ("What recent sessions did") and are matched per task like notes. This happens in a detached background process, so the SessionEnd hook returns instantly; no-op sessions, sessions with fewer than 3 tracked events, duplicate sessions, and already-summarized sessions are skipped.

By default the summary is **extractive**: built deterministically from the tracked evidence (edited files, command outcomes, notes/decisions, unresolved failures) with zero model cost. An LLM-refined summary is an explicit, budgeted opt-in — it receives only the extractive summary (never the raw activity log), runs on the `quick` route under `context.summary.maxBudgetUsd`, and falls back to the extractive text on any failure:

```yaml
context:
  sessionSummaries: extractive   # extractive (default) | llm | off — legacy true/false still work
  summary:
    maxChars: 600
    llmMinEvents: 20             # llm mode only kicks in for sessions this large
    maxBudgetUsd: 0.03
```

Run one manually with `agentify ctx summarize [--session <id>]`; `agentify stats` shows summary counts, LLM spend, and how often summaries are later injected.

## Team-shared notes

By default all context is local to your checkout. `agentify ctx share` flips notes into committable team memory:

```bash
agentify ctx share        # .agentify/context/notes.jsonl becomes committable
git add .agentify/context/notes.jsonl && git commit -m "share agent notes"
agentify ctx share --off  # back to fully local
```

Once committed, every teammate's agent sees your notes in its digest and per-task matches — "don't regenerate idempotency keys per attempt" becomes shared knowledge instead of personal memory. Events, summaries, and handoffs always stay local; only `notes.jsonl` is shared, and re-running `agentify install` or `scan` preserves whichever mode is active.

## Stale-note flagging

**Why:** the biggest failure mode of persistent agent memory is the confidently-wrong stale note. "The vault code is in src/pay/vault-legacy.js" is helpful until that file moves — then it actively misleads.

**What happens:** whenever notes are injected (digest, per-task match, decisions list), any repo-relative file path mentioned in the note text is checked against the working tree. Paths that no longer exist get the note flagged in place:

```text
### Notes left for this session
- [2026-07-07] payment idempotency key logic lives in src/pay/retry.js — never regenerate per attempt
- [2026-07-07] legacy card vault code is in src/pay/vault-legacy.js, do not touch without
  compliance — STALE? references missing path(s): src/pay/vault-legacy.js; verify before trusting
```

The note isn't deleted — the knowledge may still be right, just relocated — but the agent is told to verify instead of trusting. `agentify ctx status` reports a `stale_note_count` so you can spot memory rot at a glance.

## Decision log

**Why:** "why did we choose X" gets relitigated every few weeks — by teammates and by agents, who will happily "improve" a settled trade-off they know nothing about.

**How:**

```bash
agentify ctx decision "chose idempotency keys stored client-side over server-side dedup \
  because the gateway retries before our server sees the request"

agentify ctx decisions                              # list all decisions
agentify ctx decisions "why client side idempotency keys"   # ranked query
agentify ctx decisions --all                         # include superseded decisions
```

Every note and decision now carries a short id (shown as `#ab12cd34` in listings and
the digest). When a later decision resolves an earlier one, record it with
`--supersedes`, and the old entry stops being injected (it stays visible under `--all`):

```bash
agentify ctx decision "chose websockets now that the proxy supports upgrade" \
  --supersedes ab12cd34
agentify ctx note "serve now uses the MCP SDK" --supersedes <old-id>
agentify ctx load --all                              # show superseded notes too, marked
```

```text
Decisions matching "why client side idempotency keys":
- [2026-07-07] chose idempotency keys stored client-side over server-side dedup
  because the gateway retries before our server sees the request
```

Decisions are notes with `type: decision` (`ctx note --type decision` is equivalent): they live in the same `notes.jsonl`, get their own *"Decisions on record"* digest section, match per-task like any note, and are staleness-checked. A note is flagged stale only when it references a file whose directory still exists but whose file is gone — version numbers, A/B file alternations, and error-message fragments are no longer mistaken for broken paths. Combined with `agentify ctx share`, the committed notes file doubles as a lightweight, queryable team ADR log — no separate docs/adr directory to maintain.

**When to record one:** any time the agent (or you) makes a choice a future session could plausibly reverse without context — library picks, storage formats, API shapes, deliberately-rejected alternatives. The managed guidance block teaches the agent to do this on its own.

## Browsing history

`agentify ctx history` is an interactive browser over the whole ctx store — tracked events (commands with their exit status, file edits, session ends), plus notes and decisions, newest first. On a terminal it opens a full-screen, type-to-filter list in the spirit of Atuin's search UI:

```bash
agentify ctx history                 # interactive TUI (on a TTY)
agentify ctx history --scope failures  # start filtered to failed commands
agentify ctx history --json           # machine-readable list (no TUI)
agentify ctx history --limit 100      # non-interactive: cap the printed list (default 50)
```

Key bindings in the TUI:

- **type** to filter (every space-separated term must match; ranked by match position)
- **↑ / ↓ / PgUp / PgDn / Home / End** — move the selection
- **Tab** — cycle scopes: *All → Commands → Failures → Edits → Notes*
- **Backspace** — edit the query
- **Enter** — print the selected item's full text (for a command, the command itself) to stdout and exit
- **Ctrl+Y** — print the selected item as JSON and exit
- **Esc / Ctrl-C**, or **q** while the query is empty — exit without printing

When stdout is not a TTY (piped, redirected, or `--json`), it prints a plain list — `--limit` bounds it, `--scope` picks the slice — so it composes in scripts. Respects `NO_COLOR`.

## Context injection modes

By default (`context.injection: relevant` in `.agentify.yaml`) context arrives only when it matters: the session starts with a one-line pointer, and each prompt you type is matched against the store — only related notes, session summaries, files, and past failures are injected, deduplicated per session, via the `UserPromptSubmit` hook. Asking about "payment retries" pulls the retry notes; a CSS question pulls nothing.

Matching is BM25-ranked over the whole context corpus with light plural stemming: a prompt about "payment **retries**" matches a note about the "**retry**" module, and rare distinctive terms outrank words that appear in every note — so long notes can't win by volume and boilerplate terms don't cause false matches.

```yaml
context:
  injection: relevant   # match context to each task (default)
  # injection: digest   # inject the full digest at every session start
  # injection: off      # never inject (tracking continues; use ctx load manually)
```

`agentify ctx match "<task>"` previews what a given prompt would pull in. `agentify ctx load` always shows the full digest regardless of mode.

## Continuing vs starting from scratch

Continuing is the default: every new session gets the digest injected and keeps accruing events. When you want a clean slate instead:

```bash
# one-off clean session — no digest, no tracking, nothing persisted
AGENTIFY_CTX=off claude

# switch tracking off until further notice (marker file in .agentify/context/)
agentify ctx pause
agentify ctx resume

# archive the store and start over (moved to .agentify/context/archive/<timestamp>/)
agentify ctx clear
agentify ctx clear --archive=false   # hard delete instead of archiving
```

- **Pause** stops both the session-start digest and event tracking, so scratch work doesn't pollute the history. `agentify ctx status` shows the paused state.
- **Clear** archives `events.jsonl` and `notes.jsonl` before resetting, so nothing is lost — restore by moving the files back.
- **Mid-conversation**, just tell the agent "ignore the previous context" — the managed guidance block instructs it to disregard the digest on request (and to offer `ctx pause` when you want tracking off too).

## Structural index (optional but recommended)

```bash
agentify scan     # build/refresh .agentify/index.db and docs/repo-map.md
agentify check    # verify the index matches HEAD
agentify up       # scan + check in one step
```

The index powers:

```bash
agentify query search --term checkout
agentify query def --symbol buildReport
agentify query refs --symbol buildReport
agentify query impacts --file src/pay/retry.ts
agentify query owner --file src/pay/retry.ts
agentify query deps --module payments
agentify query changed --since origin/main
agentify risk --since origin/main
```

All support `--json`. The CLAUDE.md block teaches the agent to run `agentify scan` itself when the index is stale.

When an index already exists, the `SessionStart` hook also keeps it current on its own: if the index is stale relative to HEAD it refreshes in a detached, index-only background scan (serialized by the index-refresh lock, no working-tree writes), so `query`/`risk`/`test_select` stop answering from an index that drifted since the last manual scan. It never builds an index where none exists. Disable it with `index.refreshOnStart: false` in `.agentify.yaml`.

## Impact-aware test selection

**Why:** agents run the full suite after every change because they can't tell which tests matter. On a suite that takes minutes, that's the slowest part of the loop.

**How:**

```bash
agentify test                        # select tests affected by working-tree changes
agentify test --since origin/main    # ...or by everything since a ref
agentify test --run                  # select and run them
```

`agentify test` walks the import graph in the structural index from your changed files and picks only the test files that (a) changed themselves, (b) import changed code directly or transitively, or (c) are recorded as covering a changed file. Verified example — a repo with two test files where only `src/pay/retry.js` changed:

```text
Selected tests: 1 file(s) from 1 changed file(s)
- test/retry.test.js (imports changed code)
Run:
- node --test test/retry.test.js
```

`test/dash.test.js` is untouched and not run. Selected files are grouped under the module's indexed test runner; `node --test` scripts are invoked directly (appending file args to `npm run test` breaks when the script pins its own paths), while jest/vitest/mocha-style runners get the files appended as filters. `--run` exits non-zero if any selected test fails. When changes have no related tests at all, the output says so and falls back to recommending the full suite — silence is never treated as coverage.

**When to use:** the guidance block teaches the agent to run `agentify test --since <ref> --run` before finishing a change instead of the full suite. Requires `agentify scan` (the index).

## Agentify usage: agentify stats

**Why:** adoption and model routing only become useful signals when you can see them. Stats show how often Agentify is invoked across the machine, plus delegate traffic and what it costs.

**How:** every CLI dispatch records one aggregated daily count by command and source (`cli` or `hook`); every MCP tool call records one `mcp` count by tool name. The machine-wide store is `$XDG_CACHE_HOME/agentify/invocations.json` when `XDG_CACHE_HOME` is absolute, otherwise `~/.cache/agentify/invocations.json`. It contains counts only — never arguments, task text, paths, repo names, or repo identifiers — and is atomically rewritten as a private file. A symlink-aware containment guard disables the store if that path would land inside any Git repository. The report therefore shows the same invocation totals from every working directory.

Delegation details remain repo-local: every `agentify delegate` run is logged to `.agentify/context/delegations.jsonl` as a versioned `delegation-v2` record with fresh input, cache-read, cache-write, and output tokens kept separate; provider-reported cost (never fabricated); the requested alias versus resolved model ID; latency phases; and the active budget ceiling. Prompts are stored only as a hash. Claude delegations run with `--output-format json`, while Codex runs with `--json`; anything unreported gets ~4 chars/token estimates, and estimated rows are labeled as such. Old `stats-v1` lines still count in totals and are marked as legacy aggregates.

The report uses one inclusive UTC calendar-day window for every section. It includes invocation totals split by source and top command; an MCP adoption block (`serve` starts, total tool calls, calls per server start, and per-tool counts with an explicit `0` for every exposed-but-unused tool); plus delegation P50/P95 latency, cache read/write/fresh ratios, daily cost trend, cost-reporting coverage, fallback reasons, budget-stopped runs, and a session-summary maintenance view (count, LLM spend, injection rate).

```bash
agentify stats            # last 30 days
agentify stats --days 7
```

Real output after one Haiku research delegation and one Codex review in a demo repo:

```text
Agentify stats — last 30 day(s)

Invocations (machine-wide):
- 184 total (37 cli, 139 hook, 8 mcp)
- top commands:
  - ctx.track: 92 (92 hook)
  - ctx.match: 31 (31 hook)
  - query: 8 (8 mcp)

MCP adoption (serve starts vs. tool calls):
- 92 serve start(s), 8 tool call(s) (0.09 per start)
- by tool: query 8, ctx_load 0, ctx_note 0, ctx_match 0, ctx_decisions 0, ctx_handoff 0, risk 0, test_select 0

Sessions:
- 1 session(s), 0 edit(s), 1 command(s) (1 failed), 4 note(s)

Delegations:
- total: 2 run(s), 50.1k in / 530 out, cost $0.0212 (1/2 reported)

By kind:
- research: 1 run(s), 49.9k in / 301 out, cost $0.0212
- review: 1 run(s), 199 in / 229 out, cost n/a

By model:
- claude/haiku: 1 run(s), 49.9k in / 301 out, cost $0.0212
- codex: 1 run(s), 199 in / 229 out, cost n/a

Note: token counts for 1 run(s) are estimates (~4 chars/token); the provider
CLI reported no usage.
```

Failures and cross-vendor fallbacks are counted per bucket, so a route whose CLI keeps falling back stands out.

Invocation counting is usage telemetry, not repo context: `agentify ctx pause` and `AGENTIFY_CTX=off` do not stop it, and `agentify ctx clear` does not remove it. To reset the counter, delete the resolved global `invocations.json` file (normally `~/.cache/agentify/invocations.json`). Recording is always fail-open, so an unavailable or unsafe cache never changes a CLI command or MCP tool result.

## Session history analysis: agentify analyze

**Why:** `stats` and `value` report Agentify-owned telemetry. `analyze` looks at the other side — the local Claude Code and Codex session history you already have — and shows usage, tool patterns, and concrete, evidence-backed places where Agentify capabilities would have helped. Plus exactly one roast, because the data earned it.

**How:** `agentify analyze` streams the JSONL session stores (`~/.claude/projects`, `~/.codex/sessions`) in metadata-only mode. It is consent-gated: the first thing it does is disclose the resolved roots, file counts, and bytes, and ask before scanning (pass `--yes` non-interactively, or `--dry-run` to preview without parsing any record bodies). Transcript bodies are never analyzed, retained, or uploaded; shell commands are classified in memory into pattern counts (grep storms, full-suite test runs, repeated failures matched by irreversible fingerprint) and the command text never appears in any output. No model is started and AI spend is $0.

```bash
agentify analyze --dry-run                  # what would be read, nothing parsed
agentify analyze                            # current repo HTML; prompts, writes, and opens it
agentify analyze --days 7 --yes             # writes + opens agentify-session-analysis.html
agentify analyze --scope global --yes       # global HTML, names pseudonymized, opens it
agentify analyze --provider codex --json    # full auditable schema
agentify analyze --yes --no-open            # write HTML without opening (CI/headless)
agentify analyze --no-cache                 # re-parse everything, skip the cache
agentify analyze --source-root codex=./fixtures/codex --yes   # custom store; repeatable per provider
agentify analyze --content local-extractive --yes             # opt-in: classify prompt text in memory
agentify analyze --include-config --yes                       # opt-in: structural audit of global config
agentify analyze --insights cli --insights-dry-run --yes      # preview the sanitized packet, invoke nothing
agentify analyze --insights cli --insights-provider both --yes # paid opt-in: CLI-assisted insights
```

HTML is the default output. After the report is written, Agentify launches the platform's default browser. If the browser launcher is unavailable, the report remains on disk and Agentify prints its absolute path so you can open it manually. Explicit `--format text`, `--format json`, or `--json` output never launches a browser.

`--insights cli` is a separate, paid opt-in layered on the deterministic analysis: the locally installed Claude and/or Codex CLI is asked to interpret a **sanitized packet** built exclusively from the report's normalized counts, coverage, rule ids, and model/tool names — raw transcripts, prompts, commands, paths, and config values never reach it. `--insights-dry-run` prints the exact packet and provider invocations without calling anything. Runs are tool-less, persistence-free, config-isolated in an empty temp workspace with an env guard so they are never re-imported as user work; Claude enforces `--max-insights-budget-usd` natively, Codex is bounded by read-only sandbox + ephemeral mode + wall-clock timeout (no native USD cap — stated in the plan). Output must match a strict schema and every insight must cite the packet fields it is grounded in, or it is rejected. Insight spend is recorded separately in the privacy receipt and badged "CLI-assisted" in the report.

`--include-config` adds a structural audit of allowlisted global configuration: per-provider sizes and always-loaded token estimates of `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (plus a cross-provider duplicated-line count), permission/hook/env **counts** from `settings.json`, a handful of allowlisted keys from `config.toml`, and the names of installed skills/agents/commands. Only identifier-like values (model names, approval policies) pass a safe-value gate — any custom string under an allowlisted key is shown as `(value withheld)`. Instruction text and env values are never reproduced; `auth.json`, credentials, caches, backups, and databases are never opened. Both the consent disclosure and `--dry-run` list the exact allowlisted sources, and the privacy receipt records what was read.

`--content local-extractive` is an explicit opt-in that sharpens work-type classification: prompt text is matched against deterministic keyword rules **in memory during the streaming parse** — only rule-match counts and a category label survive; the text itself is never persisted, cached, rendered, or uploaded, and no model is started. The consent disclosure names the mode, sessions classified this way carry `work_type_source: "content-hint"`, and the privacy receipt records that transcript bodies were analyzed in memory. Default remains `metadata-only`.

Repeated scans are incremental: normalized session metadata (never transcript or command content) is cached privately (mode 0600) under the Agentify store, keyed by file size, mtime, and parser version, so unchanged session files are not re-parsed. Cache hits and misses are reported under `coverage.cache` in JSON output; `--no-cache` re-parses everything. In a TTY, a single self-overwriting progress line on stderr shows per-provider files/bytes/sessions during the scan (JSON stdout stays valid); with `--no-progress` or a non-TTY stderr nothing is emitted at all.

The report also carries a **usage scorecard**: each session is classified by tool mix into a work type (`conversation`, `research`, `quick-fix`, `implementation`, `debugging`, or an honest `mixed`), matched against the weight class of the model that ran it, and scored 0–100 from token generation per turn, failure hygiene, cache efficiency, and search discipline. Sessions where a heavyweight model did featherweight work are flagged `overkill` — the report calls the matchup ("a gun at a fist fight") and lists them as delegation candidates for `agentify delegate quick|research`. The verdicts are labeled heuristics for orientation and entertainment: an overkill flag is a candidate, never proof a cheaper model would have succeeded. In the HTML report the per-session table is filterable by provider, work type, and matchup using CSS-only controls, so the page still contains no script tag at all.

The report contains headline totals (sessions, active time, token dimensions with cache split, tool calls), models observed, per-session rows with work type, matchup, score, and turns, structured file activity (observed reads only — opaque shell calls are counted, never mined for paths), and recommendation cards. Every recommendation states what was observed, why the alternative is better for that pattern, the exact command to run, its confidence, a verification step, and a caveat; rules that did not fire are listed with the reason. Local stores carry no billed cost, so the HTML labels cost as an **expected API-equivalent list-price estimate**, never spend: an auditable table shows the exact model, token type, tokens used, versioned USD rate per million, and expected subtotal, alongside pricing coverage and assumptions. Models or dates without an exact rate stay unpriced. The HTML output is self-contained, Agentify-themed, and ends with a privacy receipt of exactly what was read.

## Session dashboard: agentify sessions

**Why:** your Claude Code and Codex session history is already on disk, and Agentify already knows what happened in each session (edits, failed commands, notes, decisions, summary). `agentify sessions` lists resumable sessions next to that context and gives you the exact command to continue one. "Continue" always launches **your own unmodified `claude`/`codex` binary** with your own subscription — Agentify never proxies the model, so this stays inside Anthropic's carve-out for the native CLI.

**How:** `agentify sessions` reuses `migrate`'s discovery of local Claude/Codex sessions and joins each to this repo's `.agentify/context` store by the 8-character session-id prefix. By default it scopes to the current git repository; `--all` lists every project. Sessions whose transcript changed in the last 5 minutes are flagged "possibly open" (Anthropic warns that resuming one session in two places corrupts the transcript — prefer **fork** there).

```bash
agentify sessions                       # TTY: interactive picker; otherwise a plain table
agentify sessions --all                 # every project, not just this repo
agentify sessions --json                # machine-readable list
agentify sessions --print <id>          # print `cd '<cwd>' && claude --resume <id>`
agentify sessions --print <id> --fork   # fork template instead (claude --fork-session / codex fork)
agentify sessions --html                # write a static HTML page and open it
agentify sessions --html page.html --no-open   # write without launching a browser
agentify sessions --serve               # token-gated localhost dashboard with one-click continue
```

In a TTY the picker binds Enter to resume, `f` to fork, `p` to print the command, and `d` to hand off to Claude Desktop, with a this-repo/all scope toggle. The `--html` page is self-contained and script-free with a strict CSP. `--serve` starts a loopback server (bound to `127.0.0.1`, random per-launch token) whose only write action launches your own binary in a terminal or Claude Desktop; the session cwd always comes from the server's own enumeration, never from the request.

Resume commands use documented CLI surfaces (`claude --resume`, `codex resume`, `codex fork`). Per-provider template overrides via the `sessions.resume.<provider>` config key are not yet wired, because the command dispatches before config load.

## Testing a web app: agentify web-test

**Why:** an agent that changes a web app needs to see how it behaves, not only whether it builds. These commands drive a real Chrome through `webcmd` (`webcmd doctor` must be green) and return findings an agent can act on.

### From scratch, step by step

You need Node.js 22+, Git and Google Chrome.

**1. Install Agentify and webcmd** (webcmd is what drives Chrome):

```bash
curl -fsSL https://raw.githubusercontent.com/ixigo/agentify/main/install.sh | bash
npm install -g @agentrhq/webcmd
```

**2. Check both:**

```bash
webcmd doctor             # should end with "Everything looks good!"
agentify web-test --help  # should start with "Usage: agentify <command> <url>"
```

If the second command prints the general Agentify help instead, your version is older than this feature (0.6.0 does not have it). Upgrade by running the install line again; until a newer release is out, put the latest code on your machine with `curl -fsSL https://raw.githubusercontent.com/ixigo/agentify/main/install.sh | AGENTIFY_REF=main bash`.

**3. Set up your project**, so Claude knows the commands:

```bash
cd /path/to/your/app
agentify install
agentify skill install web-test --provider claude --scope project
```

**4. Run a first test.** This public demo app needs no setup:

```bash
agentify responsive-test https://demo.playwright.dev/todomvc --mobile
```

```text
responsive (mobile only): FAILED (3 checks)
  FAIL  320px  viewport-meta: No width=device-width viewport tag, so phones show the zoomed-out desktop page
  ...
  3 screenshot(s)
Report: .../.agentify/web-test/<run>/report.json
```

`FAILED` means the test worked and found a problem in the page. `FAIL` lines are problems, `warn` lines need a look, and the screenshots are next to the report.

**5. Test your own app.** Start it, then use its URL:

```bash
agentify web-test http://localhost:3000
```

**6. Or ask Claude.** Open Claude Code in the project and say what you want:

- "Test http://localhost:3000 on mobile only"
- "Check the form validation on http://localhost:3000/signup"
- "Run a CRUD test on http://localhost:3000/products"
- "What does http://localhost:3000/orders show when the orders API returns 500 or an empty list?"
- "Test https://staging.example.com/account, it needs an OTP login"

Claude picks the command, writes the CRUD, API or login script when one is needed, and reports what it found.

#### Example: create, read, update, delete

Save this as `crud.js`. `marker` is a unique name, so only the test's own record is touched:

```js
const row = () => page.getByRole("listitem").filter({ hasText: marker });

await step("create", async () => {
  await page.getByPlaceholder("What needs to be done?").fill(marker);
  await page.keyboard.press("Enter");
  await row().waitFor();
});
cleanup("test item", async () => {
  await reload();
  if (await row().count()) {
    await row().hover();
    await row().getByRole("button", { name: "Delete" }).click();
  }
});
await step("read after reload", async () => {
  await reload();
  check(await row().count() === 1, "the new item is gone after a reload");
});
await step("update", async () => {
  await row().getByRole("checkbox").check();
  await reload();
  check(await row().getByRole("checkbox").isChecked(), "the change was not saved");
});
await step("delete", async () => {
  await row().hover();
  await row().getByRole("button", { name: "Delete" }).click();
  await reload();
  check(await row().count() === 0, "the item came back after a reload");
});
```

```bash
agentify crud-test https://demo.playwright.dev/todomvc --run crud.js --allow-writes
# crud: PASSED (4 checks)
```

`--allow-writes` is needed because the site is not localhost. This demo keeps its data in your browser; on a real site, use it only where changing data is safe.

#### Example: a page behind a login

```bash
# 1. Without a login the test stops: "Sign-in needed", exit code 2
agentify responsive-test https://the-internet.herokuapp.com/secure

# 2. A browser window opens. Sign in there (this practice site shows its test login on the page)
agentify responsive-test https://the-internet.herokuapp.com/secure --login --profile demo

# 3. Test the page as a signed-in user
agentify responsive-test https://the-internet.herokuapp.com/secure --profile demo
```

For an OTP that an API returns, see "OTP sign-in" below.

#### If something goes wrong

| You see | Do this |
| --- | --- |
| `webcmd is not installed or not on PATH` | Repeat step 1, then `webcmd doctor` |
| `Sign-in needed` | Run the `--login` command it prints, sign in, then run the test again |
| `NOT-TESTED` | The page has no form, or makes no API call from the browser. Try the page that does |
| `This scenario would change data on a site that is not localhost` | Add `--allow-writes`, only on a safe test site |

### Commands

```bash
agentify responsive-test <url>            # 320, 375, 768, 1024, 1440px
agentify responsive-test <url> --web      # desktop only: 1024, 1280, 1440, 1920px
agentify responsive-test <url> --mobile   # phones only: 320, 375, 414px
agentify form-test <url>                  # bad input in every form
agentify api-test <url>                   # each API call as 500, 401, offline, slow, empty, null fields
agentify web-test <url>                   # the three above together (--web/--mobile also work)
agentify crud-test <url>                  # list the page's buttons, fields and API calls
agentify crud-test <url> --run crud.js    # run a create/read/update/delete scenario
agentify api-test <url> --run cases.js    # run your own changed API responses
```

**Exit codes:** 0 passed, 1 problems found, 2 could not test. A page with no forms or no API calls is "not tested", never a pass. Reports and screenshots go to `.agentify/web-test/<run>/`, which Git ignores.

**Sites that need sign-in:** run `agentify web-test <url> --login --profile myapp`, sign in yourself in the window that opens, then run any test with `--profile myapp`. Agentify does not store the password. Use one profile per role. If the login has expired and the site redirects to sign-in, the test stops with exit code 2 instead of testing the sign-in page. A login kept only in `sessionStorage` belongs to one tab and is not reused.

**OTP sign-in:** type the code in that window, or let a script do it when an API returns the code (common on staging):

```js
// login.js
await page.getByLabel("Mobile").fill(env("PHONE")); // AGENTIFY_LOGIN_PHONE
const code = await otp({
  send: () => page.getByRole("button", { name: "Send OTP" }).click(),
  from: "**/api/send-otp", // the page's own call returns the code
  // or a backend API:
  // from: { url: "https://staging.example.com/test/otp?phone=" + env("PHONE"), headers: { "x-api-key": env("KEY") } },
  // pick: (data) => data.result.code, // when the field is not called otp
});
await page.getByLabel("OTP").fill(code);
await page.getByRole("button", { name: "Verify" }).click();
```

```bash
export AGENTIFY_LOGIN_PHONE=...
agentify web-test <url> --login --run login.js --profile myapp
```

`otp()` finds fields such as `otp`, `otpCode` or `verificationCode` by itself. With a backend API it waits up to 30 seconds and skips the previous code. The login counts only if the sign-in wall is gone afterwards or the script's own `check(condition, message)` passed. Phone numbers, keys and codes are left out of error messages. The script can send writes to any host, so use a test account.

**What gets sent:** `form-test` stops writes and page navigations from the moment it submits a form. Requests the page makes while loading still go through, as on a normal visit. Scenarios can write only to localhost unless you pass `--allow-writes`; this is checked on each request, so a localhost page cannot change data in a remote API either.

**Scenarios** are the body of an async JavaScript function using Playwright's `page`, plus `step(name, fn)`, `check(condition, message)`, `mock(urlPattern, answer)`, `reload()`, `cleanup(name, fn)`, `marker` (a unique name for test records) and `url`. See the `web-test` skill for examples.

**Limits:** Chrome only. Mobile means screen width, not touch or a phone's user agent. API changes cannot affect data rendered on the server. `form-test` reads rules from the page's HTML (`required`, `type`, `min`, `max`, `minlength`, `pattern`), so rules that exist only in JavaScript need a scenario.

## Model routing

Install writes a `models.routes` table into `.agentify.yaml` mapping kinds of work to models. The agent (or you) can shell tasks out:

```bash
agentify models                                       # routing table + which CLIs are installed
agentify delegate quick "fix the typo in README"      # small work → fast, cheap model
agentify delegate quick "rename X to Y" --write       # allow the delegated model to edit files
agentify delegate review --diff origin/main           # post-change review by the other vendor
agentify delegate heavy "design the retry strategy"
agentify delegate research "summarize how auth works here"
```

Defaults: `quick`/`research` → Claude Haiku, `implement` → Claude Sonnet, `heavy` → Claude Fable (the `fable` alias, Fable 5.1 as of September 2026), `review` → Codex (its CLI default model, GPT-6 Astra on current Codex CLIs). If a route's CLI is missing, Agentify falls back to the other vendor at the same capability tier. Delegations are non-interactive and read-only unless `--write` is passed (`claude -p --permission-mode acceptEdits` / `codex exec --full-auto`). Override routes:

A long delegate result is capped inline so it does not flood the calling agent's context: when the output exceeds `tokenSavings.delegateResultMaxChars` (default 4000) the inline copy keeps the head and tail, the full text is written to a private `.agentify/delegate-output/<run-id>.txt` (prompts are stored only as hashes, so the text lives outside `delegations.jsonl`), and a pointer line names the file. `--json` is never capped: it prints the full structured output. Pass `--full` to return everything inline, or set `tokenSavings.delegateResultMaxChars: 0` to disable.

```yaml
models:
  routes:
    review:
      provider: codex
      model: null          # null = the codex CLI's configured default
    quick:
      provider: claude
      model: haiku
```

### Capability tiers and the provider catalog

Cross-vendor fallback and profile-driven tier moves work on three vendor-neutral capability tiers — `economy`, `balanced`, `frontier` — each mapped to a model per provider. The defaults are kept current across vendor releases without a code change:

| Provider | economy | balanced | frontier | How it stays current |
| --- | --- | --- | --- | --- |
| `claude` | `haiku` | `sonnet` | `fable` | Claude Code aliases resolve to the latest generation inside Claude Code (`fable` → Fable 5.1, `opus` → Opus 5, `sonnet` → Sonnet 5 today). Nothing to probe. |
| `codex` | `gpt-5.6-luna` | `gpt-5.6-terra` | `gpt-6-astra` | Read from the installed CLI's own ranked catalog (`codex debug models`): the top-ranked listed model becomes `frontier`; a pinned model the vendor marks for retirement follows the vendor's named replacement. A pinned model that merely disappears is kept and flagged, never guessed. |

`agentify models` probes the installed CLIs when the cached catalog is missing or older than 24 hours and shows where each tier model came from (`[catalog]` = derived from the provider CLI, `[config]` = pinned by you). `agentify models refresh` forces a re-probe and prints the lineup plus any tier changes. Delegate runs only read the cache — they never pay for a probe. The cache lives at `$XDG_CACHE_HOME/agentify/model-catalog.json` (default `~/.cache/agentify/`). Like aliases, a catalog-derived tier moves when the vendor ships — that is the point; freeze it with an explicit pin, which always wins.

Tier models govern cross-vendor fallback and profile-driven tier moves. A route's own `model` still wins at the route's own tier, so to keep a route itself on a different model, pin the route as well as the tier:

```yaml
models:
  routes:
    heavy:
      provider: claude
      model: opus           # the heavy route itself stays on Opus…
  tiers:
    claude:
      frontier: opus        # …and so does any frontier-tier fallback/escalation
    codex:
      frontier: gpt-6-astra # pin; the catalog no longer moves this tier
  catalog:
    enabled: true           # false = no probe, adapter defaults + pins only
```

Existing `.agentify.yaml` files written by `agentify install` pin `heavy` to `model: opus`; change it to `fable` (or delete the route to inherit the default) to move the heavy route to the Fable line.

### Budgets

On a subscription plan (the [supported setup](#subscription-requirement)) these ceilings act as
runaway guards on turns and wall-clock; the dollar figures are API-equivalent estimates, not spend.

Every route carries a hard per-run ceiling — dollars, agent turns, and wall-clock — so no Agentify-initiated paid run is ever unbounded. Claude delegations receive `--max-budget-usd`/`--max-turns` natively (plus `--no-session-persistence` for one-shot runs); providers without an in-flight dollar stop (Codex) are covered by the pre-run rolling check and the timeout — `agentify models` shows which limits each route can enforce natively. Cross-vendor fallback keeps the original ceiling; it never resets or raises the budget. Invalid budgets fail before any provider process starts.

```yaml
models:
  budget:
    dailyUsd: 5            # rolling caps over locally recorded spend (null = no cap)
    monthlyUsd: 50
    onLimit: block         # block (default) or warn
  routes:
    quick:
      maxBudgetUsd: 0.10   # per-run ceilings
      maxTurns: 4
      timeoutSeconds: 120
      effort: null
```

Per-run overrides: `agentify delegate quick "…" --max-budget-usd 0.05 --max-turns 2 --effort low` (also on `agentify review`). Budget-stopped runs are reported distinctly from provider failures and timeouts, in both human and `--json` output.

## Compact command output

Test, build, install, lint, and `git log`/`diff` output is the largest token sink in an agent session. `agentify run` runs a command, prints a **compacted** version of its combined stdout+stderr, and exits with the child's exit code (signals map to `128+signal`):

```
agentify run --compact -- node --test test/*.test.js
agentify run --raw     -- pnpm install        # verbatim, no compaction
```

Compaction keeps **every failure/error block**, the pass/fail summary lines, and the last ~30 lines; it dedupes repeated lines, collapses progress bars/spinners/ANSI and long stack traces, collapses runs of passing-test lines to a count, and elides low-signal middles with `[agentify: N lines elided]`. It is never longer than the raw output. When anything is elided the full stream is saved to a private `.agentify/output/<ts>-<hash>.log` (last ~50 kept) and the final line names it. Measured reductions on real commands: `git log` ~90%, `git diff` ~95%, a passing `node --test` suite ~85%, build logs ~45% — with every error line retained.

When `tokenSavings.compactOutput` is enabled, the Claude Code / Codex `PreToolUse` Bash hook transparently rewrites a conservative allowlist of noisy commands (`npm|pnpm|yarn test|build|lint|install|ci`, `node --test`, `npx jest|vitest|tsc|eslint`, `jest`, `vitest`, `pytest`, `go test`, `cargo test|build`, `mvn`, `gradle`/`./gradlew`, `make`, un-limited `git log`) to run through `agentify run --compact`. It is skipped for watch/dev/start/interactive flags, output redirects, already-wrapped commands, and when `AGENTIFY_RAW=1` or the command contains `# agentify:raw`.

The rewrite **never weakens your permission posture** — it preserves your existing policy exactly, keyed off the hook payload's `permission_mode`:

- `bypassPermissions` / `auto`: the rewrite is applied with no `permissionDecision`, so your existing permission flow (or auto-mode's classifier) judges the readable rewritten command just as it would the original.
- every other mode (`default`, `acceptEdits`, `plan`, …): the rewrite is applied only when the **original** command is a single segment (no `&&`, `||`, `;`, `|`, redirects, subshells) **and** it is explicitly allowed by a `Bash(...)` rule in your settings (`~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`) with no matching `deny`/`ask` rule. Project-level allow rules count only when you have accepted Claude Code's trust dialog for that folder (recorded in `~/.claude.json`), so an untrusted checkout cannot ship its own allow rules to get a command approved; deny/ask rules always count, including managed (enterprise) settings. In that case the hook emits `permissionDecision: "allow"`, equivalent to the original already being allowed. Otherwise the command is not rewritten and runs as-is. Agentify never auto-approves a command you did not already allow, and never a compound command.

Disable per process with `AGENTIFY_TOKEN_SAVINGS=off` or globally with `tokenSavings.compactOutput: false`.

## Platform workflows

`agentify workflow install` sets up a board-to-draft-PR workflow for your platform, delivered as a skill bundle the agent drives:

```bash
agentify workflow list               # bundles + CLI availability, detects your platform
agentify workflow install            # auto-detects gh / glab / azure from the git remote
agentify workflow install glab --provider claude --scope project
```

The flow on every platform: **triage** the board with an opt-in label (`agentify-ready`), **pick up** an item (the autopilot skill resolves full context with `gh`/`glab`/`az`), **implement in isolation** (`worktree-autopilot` creates a fresh branch + git worktree, verifies with the repo's tests, commits), and **raise a draft PR/MR** (`pr-creator`; the Azure bundle adds `pr-convention-learner`, which checks reviewer conventions learned from past PRs).

### Do I have to invoke the workflow?

No. The bundle installs as agent skills (`.claude/skills/` for Claude Code, `.codex/skills/` for Codex), and skills are matched to your request automatically — each skill declares when it applies (triage requests, issue/PR URLs, "pick up work", parallel fan-out). You talk to the agent normally; it picks the right skill. The only command a human ever runs is the one-time `agentify workflow install`.

### A day with the workflow (GitHub example)

```text
9:05  you:   "triage the new issues"
      agent: → github-triage: classifies each issue, applies the label state
              machine, marks two small ones agentify-ready

9:20  you:   "pick up issue 231"
      agent: → gh-autopilot reads the issue + comments with gh
             → worktree-autopilot: branch issue/231-retry-bug in a fresh
               worktree, implements, runs the repo tests, commits
             → agentify delegate review --diff origin/main  (Codex gives an
               independent second opinion before the PR)
             → pr-creator opens a draft PR
             → agentify ctx note "231: retry bug was a stale idempotency key;
               fix in src/pay/retry.ts, PR #232 draft"

10:15 you:   "we should rate-limit the webhook endpoint — file an issue"
      agent: → grill-me interviews you one question at a time (each with a
              recommended answer) until scope and acceptance criteria are
              concrete, then files it with gh issue create and labels it

11:40 you:   "kill everything labeled agentify-ready"
      agent: → issue-killer: one tmux pane + one worktree per issue, each
               running its own agent toward a draft PR
      you:   tmux attach -t issue-killer   # watch them work

next morning, new session:
      SessionStart hook injects the digest — yesterday's notes, the in-flight
      fan-out, hot files — so you can just say "continue with the review
      feedback on #232".
```

The same day works verbatim on GitLab ("triage the new issues" → gitlab-triage, draft MRs) and Azure DevOps ("pick up work item 4512" → ado-autopilot over `az boards`).

### Worktrees and parallel issue-solving

- One task → `worktree-autopilot`: isolated worktree, verified change, merge-back commands returned to you.
- Many opted-in issues → `issue-killer`: one tmux pane + one worktree per issue, each running an interactive agent that ends in a draft PR. Supervise with `tmux attach -t issue-killer`.
- Context is per-checkout: each worktree has its own `.agentify/` store, so tracking never bleeds between parallel tasks. The fan-out itself is recorded with `agentify ctx note` so the next session knows what's in flight.
- Guardrails: issues are only picked up via opt-in labels or explicit URLs, PRs stay drafts, and nothing force-pushes or merges without an explicit ask.

## Git hooks (optional)

```bash
agentify hooks install   # pre-commit: agentify check --hook; post-merge: agentify scan
agentify hooks status
agentify hooks remove
```

### Cross-vendor review on push (opt-in)

**Why:** the model that wrote the code reviews it with the same blind spots. A different vendor's model catches different things — and the cheapest moment to catch them is before the push, not in PR review.

**How:** set `hooks.prePush: true` in `.agentify.yaml`, then `agentify hooks install`. From then on every `git push` runs `agentify review --push`: the outgoing commits are diffed against upstream and sent to the `review` route (Codex by default, i.e. not the vendor that wrote them). Real Codex output for a commit that added `ts: Date.now()` to a payment-retry payload:

```text
cross-vendor review by codex — diff since origin/main

**Findings**
- Medium: src/pay/retry.js now adds `ts: Date.now()` to the retry return value.
  This makes retryPayment(2, "k1") non-deterministic and changes the public
  shape from { attempt, key } to { attempt, key, ts }. For payment
  retry/idempotency code, that is risky: callers that serialize, compare,
  dedupe, cache, or sign the retry payload can now see different values for
  the same attempt/key.
```

The review is **advisory**: it prints findings and the push proceeds regardless (`|| true` in the hook), stays silent when there is no upstream or nothing to review, and can be run manually any time with `agentify review --diff <ref>`. It's opt-in because a model review at push time costs real seconds and tokens — enable it on repos where a second opinion is worth that.

## Skills (optional)

Agentify bundles a catalog of agent skills (TDD, PR workflows, triage, and more):

```bash
agentify skill list
agentify skill install grill-me --provider claude --scope project
agentify skill install all --provider claude --scope project
```

## Housekeeping

```bash
agentify doctor              # toolchain + provider CLI readiness
agentify status              # integrations, context, and .agentify store size + breakdown
agentify clean --dry-run     # preview pruning of stale run artifacts
agentify clean --all         # prune legacy planned/session artifacts too
agentify clean --artifacts   # dry-run: aged artifacts (ui-eval, web-test); --yes to delete
agentify clean --global      # dry-run: stale per-repo stores in ~/.cache/agentify; --yes to delete
```

`agentify status` reports the `.agentify/` store size with a per-top-level-entry breakdown — each labelled agentify-owned, skill artifact, or unknown — and warns once the total passes `cleanup.warnStoreSizeMb` (default 500). Sizes are logical bytes (the sum of file sizes, `st.size`), which can be below `du`'s block usage on a tree of many small files. To stay responsive on a multi-GB store, `status` shares a short time budget fairly across top-level entries (walked concurrently): an entry it could not finish is shown as a lower bound (`≥ 28.2 MB`) or `not measured`, the total reads `at least X`, and a line points at `clean --artifacts` for exact sizes. `clean --artifacts` and `clean --global` always walk fully, so their sizes are exact. `clean --artifacts` prunes per-task-key directories under known artifact dirs (`ui-eval/`, `web-test/`) older than `cleanup.artifactMaxAgeDays` (default 14) and reports unknown directories without ever deleting them; a directory it could not fully measure is never deleted. `clean --global` lists per-repo project stores in the shared cache whose repo is gone or that are unused for `cleanup.globalMaxAgeDays` (default 90). `--strays`, `--artifacts`, and `--global` are dry-run by default; pass `--yes` to apply. `--all` covers only the legacy planned/session groups, never skill artifacts.

## Shell completion

```bash
# zsh
source <(agentify completion zsh)
# bash
source <(agentify completion bash)
# fish
agentify completion fish | source
```

## Configuration

`.agentify.yaml` is created on install with defaults; the interesting knobs:

```yaml
strict: true          # check fails closed
languages: auto       # scanner language selection
moduleStrategy: auto  # module clustering strategy
hooks:
  preCommit: true     # managed git hooks (agentify hooks install)
  postMerge: true
  prePush: false      # opt-in: cross-vendor review of outgoing commits
install:
  mcp: false          # opt-in: register the MCP server for Claude Code/Codex on install
cleanup:
  keepRuns: 20
  maxRunAgeDays: 14
  warnStoreSizeMb: 500    # agentify status warns above this store size
  artifactMaxAgeDays: 14  # clean --artifacts retention for ui-eval/ and web-test/ dirs
  globalMaxAgeDays: 90    # clean --global retention for unused shared-cache stores
```

## Other agents: MCP server

Automatic hook tracking targets Claude Code; Codex is supported through `AGENTS.md` guidance (`--provider codex`). For everything else — Cursor, Zed, Windsurf, Claude Desktop, Gemini CLI, any MCP-capable client — Agentify speaks MCP:

```bash
agentify serve       # stdio MCP server; register it in your client
```

```bash
# Claude Code (as an alternative or complement to hooks; opt-in)
claude mcp add agentify -- agentify serve
# or let install do it: agentify install --mcp
```

For Claude Code and Codex the MCP server is **not** registered by default — their lifecycle hooks already call the same tools, so registration there is opt-in (`agentify install --mcp`, or `install.mcp: true` in `.agentify.yaml`). A Codex build with no hooks support is still registered automatically, because its guidance mode has no other channel for the tools. MCP remains the default integration path for every MCP-only agent.

The server exposes eight tools, all backed by the same store and index the hooks use: `ctx_load` (session digest), `ctx_note` (record a note or decision), `ctx_match` (context related to a described task), `ctx_decisions` (read the decision log by topic before re-proposing a direction that may already be settled), `ctx_handoff` (write a handoff summary at the end of a long task), `query` (structural queries), `risk` (blast radius), `test_select` (impact-aware test selection). Tool descriptions teach the client when to call each, so an MCP-connected agent gets the whole workflow — load context at start, check decisions before relitigating them, note decisions, select tests before finishing, hand off at the end — without any hook support. The server is bundled with the CLI, holds no protocol session state between calls, and serves both legacy 2025-era clients and MCP `2026-07-28` clients. Modern clients get `server/discover`, per-request metadata validation, deterministic cacheable tool lists, and spec-shaped results; existing clients keep the initialization flow they already use.

**When to use hooks vs MCP:** hooks are better in Claude Code (tracking is automatic and per-prompt injection is free); MCP is for clients without lifecycle hooks. Running both in Claude Code is fine — the note/query tools complement automatic tracking.

Any other agent can still use the plain CLI with `--json` output: `agentify ctx load`, `agentify ctx note`, `agentify query ...`, `agentify risk`. Add equivalent guidance to that agent's instruction file and, if it supports lifecycle hooks, wire `agentify ctx track --hook` the same way.

A harness with no lifecycle hooks and no ACP adapter can still feed events in with `agentify ctx push`: a generic NDJSON ingest, one event per line on stdin (or `--file <path>`). Accepted types are `edit`, `cmd`, and `session_end`, each keyed by `session_id`; lines route through the same path the hooks use, so command redaction, clipping, and session-id derivation apply identically.

```bash
# Pipe events from another harness (tag them so they're distinguishable)
my-harness --emit-events | agentify ctx push --source my-harness
# {"type":"cmd","session_id":"abc123","command":"npm test","exit_code":1}
# {"type":"edit","session_id":"abc123","file":"src/pay/retry.ts"}
# {"type":"session_end","session_id":"abc123"}
```

Each line is validated at the ingest boundary: a line with an unknown type, bad JSON, a missing required field, or over 64 KiB is counted as rejected (with its line number) without sinking the rest of the batch, and events that exactly duplicate an earlier line in the same push are skipped. `ctx push` honors `agentify ctx pause`, and `--json` reports `pushed`, `rejected`, and per-line rejection reasons.

## Full-agent sessions: ACP proxy

MCP gives an existing agent Agentify tools. [ACP](https://agentclientprotocol.com/) carries the whole agent session between an ACP-capable client and a downstream agent. Configure the client to launch Agentify from the repository root:

```bash
# Codex adapter
npm install -g @agentclientprotocol/codex-acp
agentify acp --provider codex

# Claude adapter (currently requires Node 22+)
npm install -g @agentclientprotocol/claude-agent-acp
agentify acp --provider claude

# Any compatible adapter binary
agentify acp --command ./my-acp-adapter
```

The proxy is deliberately transparent: it forwards ACP frames byte-for-byte, including extension methods Agentify does not understand; owns and terminates the downstream process; and closes the connection rather than leaving requests hanging if the adapter fails.

Context injection and capture are separate, opt-in controls:

```yaml
context:
  acpInjection: relevant  # off (default) | relevant | digest
  acpCapture: auto        # off (default) | auto | all | compare
```

- `acpInjection: relevant` matches the first user turn against the same token-budgeted context store used by hooks. `digest` injects the full session digest. Injection happens once per ACP session and suppresses downstream hook injection to prevent duplicates.
- `acpCapture: auto` writes edits, commands, failures, and outcomes to the main store for hookless agents such as Codex. For Claude, its hooks remain the one writer and proxy events go to a diagnostic side-log instead.
- `all` makes the proxy authoritative even when the downstream can run hooks. Use it only when those hooks are disabled.
- `compare` never touches the main event store. Run `agentify ctx capture-report` to compare proxy fidelity with hook capture.

Both paths honor `agentify ctx pause`. A session may use the repository root or any real subdirectory, but symlink escapes and paths outside the workspace are rejected before context is injected or captured.

`AGENTIFY_ACP_INJECTION` and `AGENTIFY_ACP_CAPTURE` provide one-process overrides. `AGENTIFY_CTX=off` disables both. The default remains `off` for both features, so adding the proxy alone preserves pure pass-through behavior.

`agentify install` does not yet register editor-specific ACP client configuration. Its receipt reports that honestly; configure the ACP launch command in the client yourself.

## One-command install: registration, index, and a first-run win

`agentify install` performs the full setup in one pass and prints a receipt of everything it did — what it **detected**, **registered**, **wrote to disk**, and **read**.

What it does, in order:

1. **Detect** installed provider CLIs (Claude Code, Codex) and whether each is authenticated.
2. **Wire guidance and hooks** for the installed providers (`CLAUDE.md` / `AGENTS.md`, Claude Code lifecycle hooks).
3. **Register the Agentify MCP server — opt-in for Claude Code and Codex.** Lifecycle hooks already cover those agents, so by default install does **not** register the server for them; pass `--mcp` (or set `install.mcp: true` in `.agentify.yaml`) to register it anyway. A Codex build with no hooks support is the exception — it is registered automatically, because guidance mode has no other channel for the tools. When a provider is registered, install edits that provider's own config file directly (never by shelling out to `claude mcp add` / `codex mcp add`):
   - Claude Code → `~/.claude.json`, a `stdio` entry under `mcpServers.agentify`.
   - Codex → `~/.codex/config.toml`, a `[mcp_servers.agentify]` table.
   Registration is **idempotent** (a byte-identical entry is a no-op), **backs up** the config to a timestamped copy before any change, and **preserves every unrelated key**. Running twice yields exactly one registration. MCP stays fully supported via `agentify serve` and remains the default integration path for MCP-only agents.
4. **Keep new Agentify-owned project files local** through the managed `.gitignore` block. Mixed-ownership paths are ignored only when this run creates them, and exact project-skill directories are added individually. `CLAUDE.md`, `AGENTS.md`, and `.gitignore` remain visible. Existing tracked files stay tracked; `ctx share` is the explicit opt-in that re-includes `notes.jsonl`.
5. **Build the structural index** (`agentify scan` under the hood) so `query` / `risk` / `test_select` work immediately.
6. **Show a first-run win**: the digest of recent local sessions (hot files, unresolved failed commands) when there is history, or a setup audit of your global provider config on a repo with no Agentify history yet.

Flags:

```bash
agentify install                       # detect everything present, wire guidance + hooks, index, show the win
agentify install --provider claude     # force a provider (even if that CLI is absent)
agentify install --mcp                 # opt in to MCP registration for Claude Code/Codex
agentify install --skip-mcp            # skip MCP registration entirely (incl. the hookless-Codex fallback)
agentify install --no-index            # skip the structural index build
agentify install --no-progress         # suppress the interactive progress display
agentify install --global              # global-scope guidance (no project baseline)
agentify install --home <dir>          # override the home used for MCP registration (tests/CI; never your real config)
agentify install --json                # machine-readable receipt (single payload)
```

Interactive installs show the live phase (provider checks, project setup,
integrations, MCP registration, indexing, and first-run summary), then retain a
completed line with elapsed time for each phase. The display is TTY-only and can
be disabled with `--no-progress`; JSON stdout remains a single clean payload and
records the same durations in `timings`.

A provider that is installed but **not authenticated** produces a warning and the install continues — when that provider is being registered, the MCP registration is written regardless (auth is a separate concern), and the receipt prints the login command to run when you are ready.

**ACP client registration is not part of install yet.** The `agentify acp` proxy is available, while the receipt reports registration as unavailable and does not claim an editor config was changed.

### Manual fallback for every automated step

| Automated step | Do it by hand |
| --- | --- |
| MCP registration, Claude Code | `claude mcp add --scope user agentify -- agentify serve` (matches the user-scoped `~/.claude.json` entry the automated path writes; Claude's default scope is project-local) |
| MCP registration, Codex | `codex mcp add agentify -- agentify serve`, or add to `~/.codex/config.toml`:<br>`[mcp_servers.agentify]`<br>`command = "agentify"`<br>`args = ["serve"]` |
| Guidance + hooks only (the default for Claude Code/Codex) | `agentify install` (add `--skip-mcp` to also skip the hookless-Codex MCP fallback) |
| Register MCP for Claude Code/Codex | `agentify install --mcp`, or `install.mcp: true` in `.agentify.yaml` |
| Structural index | `agentify scan` |
| First-run win, later | `agentify ctx load` (session digest); `agentify analyze --include-config` (setup audit) |
| Confirm what is registered | `claude mcp list`; inspect `~/.codex/config.toml`; `agentify status` reports MCP registration state |
| Undo | `agentify uninstall` removes guidance and hooks. The MCP registration is user-scoped and shared across repos, so it is removed only with `agentify uninstall --global` or `--mcp`; manually, `claude mcp remove agentify` / delete the `[mcp_servers.agentify]` table |

The output stays honest about scope: Claude Code tracking is automatic through hooks; Codex tracking is automatic through hooks once you trust them, on versions that expose hooks, and guidance-driven otherwise (with best-effort failed-command capture); and hidden provider transcripts are never replayed.


## Session migration

See the [HTML migration guide](../pages/migrate.html) for prerequisites and a
step-by-step Desktop walkthrough.

`agentify migrate` migrates saved sessions independently of repo tracking.
It copies saved conversations into new, resumable sessions in the other CLI.
It does not need `agentify install`, a source-provider subscription, authentication,
network access, or a model call.
From a source checkout, use `node src/cli.js migrate`.

```bash
# Copy this folder's Codex sessions, including all subfolders, to Claude.
agentify migrate /path/to/project

# Preview the selection without writing anything.
agentify migrate /path/to/project --dry-run

# Copy and open the selected threads in Claude Desktop's Code tab.
agentify migrate /path/to/project --open

# From inside a project, use the current folder.
agentify migrate . --open

# Preview all saved Codex projects, including global memory/instructions.
agentify migrate --all --include-global --dry-run

# Save them into Claude Code and print each thread's resume command.
agentify migrate --all --include-global

# Find a specific Codex thread across projects.
agentify migrate --session <codex-session-id>

# Migrate only one project, or move from Claude Code back to Codex.
agentify migrate --root /path/to/project
agentify migrate --from claude --to codex --all
```

The folder argument (or `--root`) selects sessions whose saved working directory
is that folder or any descendant, excluding similarly named sibling folders.
Without a folder, `--all`, or `--session`, the current directory and its nested
projects are selected. `--session` searches across projects unless a folder or
`--root` is also supplied. Codex's archived sessions are included. Logs with no recorded
working directory cannot be assigned to a project and are skipped; `--all`
reports their count. Thread IDs change on import. Codex titles from
`session_index.jsonl` and Claude custom titles are preserved when available;
otherwise the first saved user prompt supplies a label.

The command writes:

- New Claude Code JSONL sessions under `~/.claude/projects/`, with linked
  message IDs and thread titles. Open one using its printed `claude --resume`
  command, or use Claude Code's session picker.
- In the reverse direction, new native Codex rollouts under `~/.codex/sessions/`.
  Codex discovers and indexes these itself; Agentify does not edit its SQLite
  database. The source title is retained in the initial conversation message.
- A private archive under the destination provider's
  `agentify/migrations/<project-key>/<timestamp>/`: original JSONL files,
  readable transcripts, a `HANDOFF.md` index, and a `manifest.json` with source
  IDs, destination IDs, and resume commands.
- Project root instructions, source-provider project Markdown, Claude project
  memory, and Agentify notes, decisions, events, summaries, and prior handoffs.
  Linked Agentify context stores are included. `--include-global` also includes
  Codex's global instructions/memories or Claude's global instructions/rules.

Existing source and destination conversations are preserved. Imported threads
contain historical tool calls/results as text, not executable tool calls.
Codex channel names are preserved as text labels. Claude rewinds import the
active parent chain; discarded branches remain in the original JSONL and
readable archive. Malformed JSONL records are counted and reported, with their
original bytes retained. The command snapshots active files, so finish the
source conversation first to capture its final updates.

Provider settings, credential files, skills outside the project, unsaved editor
or shell state, externally referenced files/attachments, and model internals are
not transferred. Raw transcripts retain whatever content they originally
contained. Non-text records remain in the archive rather than being recreated as
native images/tools. Long histories still have the destination model's context
limits. The default target is **Claude Desktop's Code tab**, backed by local Claude
Code conversations. Use `--open` to send the selected threads to the installed
app via `claude --desktop --resume` (Claude Code 2.1.285+; on older macOS builds
it falls back to Claude Desktop's local resume link). Opening requires Claude
Desktop and its default `~/.claude` storage; it does not send a model prompt. An open
request is not confirmation that the app displayed the conversation. Without
`--open`, use the app's `/resume` picker as described below. `--dry-run --open`
does not launch the app. Use `--to claude` for CLI-only instructions, or
`--from claude` to migrate back to Codex. Regular Chat tab history, provider sidebar grouping,
and channel integrations are not recreated.

`--codex-home` and `--claude-home` override data directories; otherwise
`CODEX_HOME` and `CLAUDE_CONFIG_DIR` are respected. `--output` selects a **new**
archive directory; with `--all`, each project gets a subdirectory. `--json`
returns the migration manifest. Newly created archive directories use mode
`0700` and files use `0600`.

Re-running skips already imported destination threads, including ones continued
in the destination CLI; it does not synchronize newer source turns. On an import
failure, the completed archive is retained and its path appears in the error.
Retry with a new `--output` path or omit `--output`. A killed process can leave
an incomplete temporary file; it is not recognized as a session. Codex import
locks contain the owning PID so a stopped import can be distinguished from a
concurrent one.

Native formats can change. Compatibility was checked locally against Claude
Agent SDK 0.3.278 (session listing and full message-chain reading) and Codex CLI
0.154.0 (thread listing, history reading, and resume), using isolated fixture
homes without inference or changes to real user history.

### ChatGPT and Codex app conversations in Claude's Code tab

```bash
# Saved local Codex app threads use the same Codex session store.
agentify migrate --from codex --to claude-desktop --all --dry-run
agentify migrate --from codex --to claude-desktop --all

# ChatGPT: download and extract your data export first.
agentify migrate --from chatgpt --input ./conversations.json \
  --to claude-desktop --root /path/to/project --dry-run
agentify migrate --from chatgpt --input ./conversations.json \
  --to claude-desktop --root /path/to/project
```

For ChatGPT, use **Settings → Data Controls → Export Data**, download the export,
and extract `conversations.json`. An extracted export directory is also accepted
by `--input`. The command does not access your ChatGPT login or app cache. See
[OpenAI's export instructions](https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data).

ChatGPT conversations have no local project directory, so `--root` assigns one;
the current directory is used if omitted. Every conversation in the export is
selected by default; `--session <conversation-id>` selects one. Titles, visible
text, timestamps, and the active edit/regeneration branch are converted. Other
branches and hidden metadata remain in the per-conversation JSON backup.
Non-text attachments are represented by labels, not copied from the export's
attachment folders. ZIP files must be extracted first. JSON inputs over 256 MiB
must be split into smaller conversation arrays. `--include-global` applies to
local Codex/Claude memory and is not applicable to ChatGPT exports.

After migration:

1. Open **Claude → Code**, choose **Local**, and select the project folder.
2. Type **`/resume`** in the prompt box.
3. Search for the printed title, such as `[chatgpt] Checkout discussion` or
   `[codex] Checkout fix`, and select it to view and continue the conversation.

The archive includes `OPEN-IN-CLAUDE.md` with titles, IDs, project folders, and
terminal fallback commands. Its manifest records `target_surface: "desktop"`
and `ready-for-desktop-resume`, which means the local transcript is prepared;
it does **not** mean the app has already added the thread to its sidebar.
Claude Desktop maintains its own session list and brings a CLI session into
that list when selected through `/resume`. Alternatively, resume it in the CLI
using the printed command and run `/desktop`. This is Claude's documented
[CLI-to-Desktop workflow](https://code.claude.com/docs/en/desktop#coming-from-the-cli).

Use an up-to-date Claude app with Code-tab access. Desktop must read the same
Claude data directory as the migration command; a custom `--claude-home` used
only by your terminal will not automatically appear in the app. Codex cloud-only
threads that have no local saved history are outside this reader's scope.
This flow does not import conversations into Claude's regular Chat tab.
