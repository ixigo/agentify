#!/usr/bin/env bash
#
# Agentify installer — installs the CLI straight from GitHub (no npm registry
# release required).
#
#   curl -fsSL https://raw.githubusercontent.com/ixigo/agentify/main/install.sh | bash
#
# By default this installs the latest published release tag (the highest
# vX.Y.Z), resolved with `git ls-remote` — no GitHub token or `gh` required. If
# no release tag exists yet, or resolution fails, it falls back to `main` and
# says so.
#
# Options via environment variables:
#   AGENTIFY_REF=<branch|tag|sha>  pin an explicit ref (overrides tag resolution)
#   AGENTIFY_REPO=ixigo/agentify   GitHub repo to install from
#
set -euo pipefail

REPO="${AGENTIFY_REPO:-ixigo/agentify}"
REF="${AGENTIFY_REF:-}"
REPO_URL="https://github.com/${REPO}.git"

# Colour and animation only on a terminal with NO_COLOR unset (https://no-color.org).
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  BOLD=$(printf '\033[1m')
  DIM=$(printf '\033[2m')
  GREEN=$(printf '\033[32m')
  RED=$(printf '\033[31m')
  CYAN=$(printf '\033[36m')
  RESET=$(printf '\033[0m')
  ANIM=1
else
  BOLD=""; DIM=""; GREEN=""; RED=""; CYAN=""; RESET=""; ANIM=""
fi

info()  { printf "%s\n" "$1"; }
ok()    { printf "${GREEN}✔${RESET} %s\n" "$1"; }
fail()  { printf "${RED}✖${RESET} %s\n" "$1" >&2; exit 1; }

# Block-letter "A", revealed line by line on a cyan→blue 256-colour gradient.
banner() {
  local lines=("    ████" "  ██    ██" "  ████████" "  ██    ██" "  ██    ██")
  local shades=(51 45 39 33 27) i
  printf "\n"
  for i in "${!lines[@]}"; do
    if [ -n "$ANIM" ]; then
      printf '\033[38;5;%sm%s\033[0m\n' "${shades[$i]}" "${lines[$i]}"
      sleep 0.06
    else
      printf "%s\n" "${lines[$i]}"
    fi
  done
  printf "\n  ${BOLD}Agentify Installer${RESET}\n"
  printf "  ${DIM}Memory and repo intelligence for your coding agent${RESET}\n\n"
}

# run_step "<label>" cmd...: spinner while cmd runs; its output is shown only on failure.
run_step() {
  local label=$1 log pid rc i=0
  shift
  log=$(mktemp)
  if [ -z "$ANIM" ]; then
    info "$label ..."
    if "$@" >"$log" 2>&1; then rm -f "$log"; return 0; fi
    cat "$log" >&2; rm -f "$log"; return 1
  fi
  local frames=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  "$@" >"$log" 2>&1 &
  pid=$!
  printf '\033[?25l'
  while kill -0 "$pid" 2>/dev/null; do
    printf '\r\033[K%s %s' "${CYAN}${frames[i++ % 10]}${RESET}" "$label"
    sleep 0.08
  done
  if wait "$pid"; then rc=0; else rc=$?; fi
  printf '\r\033[K\033[?25h'
  if [ "$rc" -ne 0 ]; then
    printf "${RED}✖${RESET} %s\n" "$label" >&2
    cat "$log" >&2
  fi
  rm -f "$log"
  return "$rc"
}
trap '[ -n "$ANIM" ] && printf "\033[?25h"' EXIT

# Print the highest vX.Y.Z release tag for a repo, or nothing. Peeled annotated
# refs (`^{}`) and non-release tags are filtered out, and the sort is numeric
# per component so v0.10.0 ranks above v0.9.0.
resolve_latest_tag() {
  git ls-remote --tags --refs "$1" 2>/dev/null \
    | awk -F/ '{print $NF}' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
    | sed 's/^v//' \
    | sort -t. -k1,1n -k2,2n -k3,3n \
    | tail -n1 \
    | sed 's/^/v/'
}

banner

command -v git >/dev/null 2>&1 || fail "git is required. Install git and re-run."
command -v node >/dev/null 2>&1 || fail "Node.js 22+ is required. Install it from https://nodejs.org and re-run."

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ]; then
  fail "Node.js 22+ is required (found $(node --version))."
fi
ok "Node $(node --version), git $(git --version | awk '{print $3}')"

command -v npm >/dev/null 2>&1 || fail "npm is required (it ships with Node.js)."

# Already installed: ask what to do. Piped installs read the answer from the
# terminal; with no terminal at all, default to reinstalling.
if EXISTING="$(command -v agentify 2>/dev/null)"; then
  info ""
  info "Agentify is already installed at:"
  info ""
  info "  ${CYAN}${EXISTING}${RESET}"
  info ""
  info "Choose an action:"
  info ""
  info "  ${BOLD}y${RESET}    Reinstall Agentify ${DIM}(default)${RESET}"
  info "  ${BOLD}u${RESET}    Uninstall Agentify"
  info "  ${BOLD}n${RESET}    Do nothing"
  info ""
  CHOICE=""
  if [ -r /dev/tty ]; then
    printf "> "
    read -r CHOICE </dev/tty || CHOICE=""
  fi
  case "$CHOICE" in
    u|U)
      info ""
      run_step "Uninstalling agentify" npm uninstall -g agentify --loglevel=error \
        || fail "npm uninstall -g agentify failed"
      ok "Agentify was uninstalled. Repo hooks and CLAUDE.md blocks stay until you run 'agentify uninstall' in each repo."
      exit 0
      ;;
    n|N) info "Nothing changed."; exit 0 ;;
    *) info "" ;;
  esac
fi

if [ -n "$REF" ]; then
  info "Using pinned ref ${BOLD}${REF}${RESET} (AGENTIFY_REF)."
else
  REF="$(resolve_latest_tag "$REPO_URL" || true)"
  if [ -n "$REF" ]; then
    info "Latest release is ${BOLD}${REF}${RESET}."
  else
    REF="main"
    info "No release tag found; falling back to ${BOLD}main${RESET}."
  fi
fi

if ! run_step "Installing agentify ${DIM}${REF}${RESET}" npm install -g "git+${REPO_URL}#${REF}" --loglevel=error; then
  info ""
  info "Global install failed. If this was a permissions error, either:"
  info "  - configure a user-writable npm prefix:  ${DIM}npm config set prefix ~/.local && export PATH=\"\$HOME/.local/bin:\$PATH\"${RESET}"
  info "  - or re-run with sudo:                   ${DIM}curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | sudo bash${RESET}"
  fail "npm install -g failed"
fi

# Record the installed ref next to the package so `agentify --version` can tell
# a release build from a tracking build. npm/pnpm strip git metadata from the
# installed package.json unreliably, so this file is the dependable signal.
# Best-effort: a read-only global prefix just leaves it absent.
PKG_DIR="$(npm root -g 2>/dev/null)/agentify"
if [ -d "$PKG_DIR" ]; then
  COMMIT="$(git ls-remote "$REPO_URL" "$REF" "${REF}^{}" 2>/dev/null | awk 'END{print $1}')"
  printf '{"ref":"%s","commit":"%s","repo":"%s"}\n' "$REF" "$COMMIT" "$REPO" \
    > "$PKG_DIR/.agentify-build-info.json" 2>/dev/null || true
fi

if ! command -v agentify >/dev/null 2>&1; then
  fail "agentify installed but is not on PATH. Check 'npm bin -g' is in your PATH, then run: agentify --version"
fi

ok "Installed $(agentify --version)"
info ""
info "${BOLD}Next steps${RESET}"
info "  cd /path/to/your/repo"
info "  agentify install                  ${DIM}# wire up Claude Code (CLAUDE.md + hooks)${RESET}"
info "  agentify install --provider codex ${DIM}# or Codex (AGENTS.md guidance)${RESET}"
info "  agentify install --provider all   ${DIM}# or both${RESET}"
info "  agentify scan                     ${DIM}# optional: structural index for query/risk${RESET}"
info "  agentify status                   ${DIM}# verify what is wired${RESET}"
info "  agentify doctor                   ${DIM}# check toolchain and provider readiness${RESET}"
info "  agentify sessions                 ${DIM}# browse past sessions (TUI; --serve for a local dashboard)${RESET}"
