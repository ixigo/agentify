# Agentify

[![npm version](https://img.shields.io/npm/v/agentify)](https://www.npmjs.com/package/agentify)
[![version](https://img.shields.io/github/package-json/v/ixigo/agentify?label=version)](./package.json)
[![tests](https://img.shields.io/github/actions/workflow/status/ixigo/agentify/test.yml?branch=main&label=tests)](https://github.com/ixigo/agentify/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![docs](https://img.shields.io/badge/docs-ixigo.github.io%2Fagentify-8A2BE2)](https://ixigo.github.io/agentify/)

> **Switch agents. Keep the repo's working memory.**

<p align="center">
  <a href="https://youtu.be/s1txFMSDjcU" title="Watch: Agentify in 40 seconds">
    <img src="https://i.ytimg.com/vi/s1txFMSDjcU/maxresdefault.jpg" alt="Watch: Agentify in 40 seconds. Install once, then your agent handles it" width="900" />
  </a>
  <br>
  <sub>▶ <a href="https://youtu.be/s1txFMSDjcU">Watch the 40-second explainer</a> · <a href="https://ixigo.github.io/agentify/">Website</a></sub>
</p>

Agentify keeps durable working context — decisions, notes, session summaries, command failures, hot files — with the repository instead of inside one agent harness. Install it once and the agent drives it: Claude Code and Codex through lifecycle hooks (Codex falls back to installed guidance on versions without hooks), everything else over MCP.

It does not replay a provider's hidden conversation state or copy private chain-of-thought. It carries forward explicit, compact project evidence that should survive the switch.

## Before you install: use a subscription, not API billing

Agentify is built for agents signed in on a **subscription plan** — Claude Pro, Max, Team, or
Enterprise for Claude Code, and ChatGPT Plus, Pro, Business, or Enterprise for Codex. `delegate`
and `review` start extra model runs on your behalf; on a plan those draw on usage you
already pay for, on pay-per-token API keys every one of them is billed.

**Use Agentify only if your agent CLIs are on a subscription.** Sign in with `claude` (`/login`)
and `codex login`, and make sure `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` are not exported in the
shell you work from: headless `claude -p` runs use an exported API key over your plan login.
Dollar figures Agentify shows are API-equivalent estimates, not your bill.

## Install

One line installs the CLI from GitHub — no npm-registry release required. It checks your
toolchain, installs the latest release tag, and prints next steps:

```bash
curl -fsSL https://raw.githubusercontent.com/ixigo/agentify/main/install.sh | bash
```

Then wire it into a repo:

```bash
cd /path/to/your/repo
agentify install            # guidance + hooks + index (MCP for CC/Codex is opt-in: --mcp)
agentify status             # what is wired
```

**Prerequisites**

| Tool | Version | Why |
| --- | --- | --- |
| Node.js | ≥ 22 | runs the CLI (ESM) |
| Git | any recent | repo detection + the installer resolves the release tag |
| npm | ships with Node | performs the global install |
| Claude Code / Codex | optional | automatic lifecycle hooks; any other agent uses the CLI or MCP |

**Other ways to install**

```bash
# npm global, pinned to a tag or branch
npm install -g "git+https://github.com/ixigo/agentify.git#v0.6.0"

# pnpm global
pnpm add -g "git+https://github.com/ixigo/agentify.git"

# from source (for development)
git clone https://github.com/ixigo/agentify.git && cd agentify
pnpm install && pnpm link --global
```

The installer honours `NO_COLOR` and skips colour when output is not a terminal. Pin a ref
with `AGENTIFY_REF=<branch|tag|sha>` or install from a fork with `AGENTIFY_REPO=owner/repo`.

**Verify**

```bash
agentify --version
agentify doctor             # toolchain + provider readiness
```

**Upgrade** — re-run the one-liner, or `agentify version --check` to compare against the
latest release first.

**Uninstall**

```bash
agentify uninstall          # removes only Agentify's managed blocks and hooks from a repo
npm uninstall -g agentify   # removes the CLI itself
```

**Troubleshooting**

- `agentify: command not found` after install — your npm global bin is not on `PATH`. Add
  the directory from `npm bin -g` to `PATH`, or set a user-writable prefix:
  `npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH"`, then re-run.
- `EACCES` / permission denied on global install — use the user-prefix fix above instead of
  `sudo`.
- Node too old — the installer stops if Node is below 22; install a current Node and re-run.

Prefer a walkthrough? The [HTML install guide](https://ixigo.github.io/agentify/pages/install.html)
has copy buttons, per-manager tabs, and the full first-run flow.

## How it works

```
agentify install
  |-- CLAUDE.md / AGENTS.md  <- agent guidance
  |-- .claude/settings.json  <- Claude Code lifecycle hooks
  `-- .agentify/             <- JSONL context store + optional repo index
```

1. **Session starts** — the digest is injected (lifecycle hook on Claude Code and Codex; guidance on Codex versions without hooks).
2. **Agent works** — edits, commands, and failures are tracked automatically; a repeat of a previously failed command is flagged before it runs.
3. **Agent learns something** — `agentify ctx note "…"` / `agentify ctx decision "chose X over Y because Z"`.
4. **Session ends** — a short extractive handoff is written from tracked evidence, at zero model cost.

No daemon, no database server, no per-command wrapping.

<p align="center">
  <img src="./assets/agentify-demo.gif" alt="Agentify demo: record a decision and a note, load them in a new session, query impact, score risk, and select only the affected tests" width="900" />
</p>

## Commands you'll actually type

| Command | What it does |
| --- | --- |
| `agentify ctx load` | Digest of recent activity, notes, hot files |
| `agentify ctx note "<text>"` | Record a note for future sessions |
| `agentify ctx decision "<text>"` | Record a decision; query it later with `ctx decisions` |
| `agentify web-test <url>` | Test a running web app: layout (`--web`, `--mobile`), forms, API failures; `crud-test` for create/read/update/delete. [Step-by-step guide](https://ixigo.github.io/agentify/pages/web-test.html) |
| `agentify risk --since <ref>` | Blast radius + suggested regression tests |
| `agentify test --since <ref> --run` | Run only the tests a change affects |
| `agentify delegate <kind> "<task>"` | Shell work out to the model routed for it |
| `agentify loop run --task "<task>"` | Build it in a worktree, gate it, iterate until the gates pass |
| `agentify serve` | MCP server for any MCP-capable agent |
| `agentify migrate /path/to/project --open` | Copy Codex threads from a folder and its subfolders into Claude Desktop (macOS) |
| `agentify migrate --from chatgpt --input ./conversations.json --to claude-desktop` | Prepare ChatGPT conversations for Claude app’s Code tab |

Every command takes `--json`. Full reference and the other 28 commands: **[docs/README.md](./docs/README.md)**.

Switching subscriptions? `agentify migrate` works from local saved history without
running either model or initializing Agentify in your projects. It also supports
`--from claude --to codex`. Start with `--dry-run`; see
[session migration](./docs/usage.md#session-migration) for scope and recovery details.
The [HTML migration guide](./pages/migrate.html) covers installation, prerequisites,
and continuing threads in Claude Desktop.

## Does it help?

Measured, with committed receipts under `evals/results/` and CI that fails if the code stops reproducing them. Against the same agent with no memory layer the effect is large and consistent (28/0 discordant pairs, p = 7.5e-9 on a 180-trial matrix in August; re-run on v0.5.0 in November: 32/0, p = 4.7e-10); against a hand-maintained `CLAUDE.md` memory bank holding the same knowledge, two campaigns found **no significant difference** — published rather than buried. No leaderboard claims.

Full tables, caveats, and the corrections log: **[docs/benchmarks.md](./docs/benchmarks.md)**.

## Requirements

Node.js 22+, Git, and Claude Code (automatic hooks) or Codex (guidance-driven). Any other agent can call the CLI or connect over MCP.

## Documentation

- **[docs/README.md](./docs/README.md)** — command reference, integrations, and where everything else lives
- [docs/usage.md](./docs/usage.md) — the full guide
- [docs/loop.md](./docs/loop.md) — the autonomous build loop: gates, ceilings, candidates
- [docs/benchmarks.md](./docs/benchmarks.md) — what has actually been measured

## Development

```bash
git clone https://github.com/ixigo/agentify.git && cd agentify
pnpm install && node --test
pnpm link --global
```

The demo GIF above is scripted with [vhs](https://github.com/charmbracelet/vhs) against a throwaway repo — re-render it after CLI output changes:

```bash
cd "$(assets/demo/setup.sh)" && vhs "$OLDPWD/assets/demo/demo.tape" && mv agentify-demo.gif "$OLDPWD/assets/"
```

## License

MIT
