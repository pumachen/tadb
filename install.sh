#!/usr/bin/env bash
set -euo pipefail

# tadb installer
# Usage:
#   ./install.sh [--dir <path>] [--no-plugin] [--link-plugin] [--uninstall]

TADB_REPO="${TADB_REPO:-pumachen/tadb}"
TADB_REF="${TADB_REF:-main}"
TADB_INSTALL_DIR="${TADB_INSTALL_DIR:-$HOME/.local/bin}"
TADB_SKIP_PLUGIN="${TADB_SKIP_PLUGIN:-0}"
LINK_PLUGIN=0
UNINSTALL=0

info()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m!\033[0m %s\n' "$*"; }
error() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      shift
      [ $# -gt 0 ] || { error "--dir requires a path argument"; exit 1; }
      TADB_INSTALL_DIR="$1"
      ;;
    --no-plugin)
      TADB_SKIP_PLUGIN=1
      ;;
    --link-plugin)
      LINK_PLUGIN=1
      ;;
    --uninstall)
      UNINSTALL=1
      ;;
    -h|--help)
      cat <<'EOF'
tadb installer

Usage:
  ./install.sh [options]

Options:
  --dir <path>    Install directory for tadb binary (default: ~/.local/bin)
  --no-plugin     Skip installing the Tern Luau host plugin
  --link-plugin   Use `tern plugin link` instead of `install` (local checkout only)
  --uninstall     Remove installed tadb binary and Tern plugin
  -h, --help      Show this help message

Environment variables:
  TADB_REPO         GitHub repo (default: pumachen/tadb)
  TADB_REF          Git branch or tag (default: main)
  TADB_INSTALL_DIR  Target bin directory (default: ~/.local/bin)
  TADB_SKIP_PLUGIN  Set to 1 to skip Tern plugin installation
EOF
      exit 0
      ;;
    *)
      error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

# Augment PATH for macOS Homebrew / Bun / Android SDK locations
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/Android/sdk/platform-tools:$PATH"

find_tern() {
  if command -v tern >/dev/null 2>&1; then
    command -v tern
    return 0
  fi
  if [ -x "/Applications/Tern.app/Contents/MacOS/tern" ]; then
    printf '%s\n' "/Applications/Tern.app/Contents/MacOS/tern"
    return 0
  fi
  return 1
}

if [ "$UNINSTALL" -eq 1 ]; then
  TARGET="$TADB_INSTALL_DIR/tadb"
  if [ -f "$TARGET" ]; then
    rm -f "$TARGET"
    ok "Removed $TARGET"
  else
    warn "No binary found at $TARGET"
  fi

  if [ "$TADB_SKIP_PLUGIN" != "1" ] && TERN_BIN="$(find_tern)"; then
    "$TERN_BIN" plugin unlink tadb >/dev/null 2>&1 || true
    "$TERN_BIN" plugin remove tadb >/dev/null 2>&1 || true
    ok "Removed Tern plugin (tadb)"
  fi
  exit 0
fi

# Ensure Bun is available
if ! command -v bun >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    info "Bun not found. Installing via Homebrew (oven-sh/bun/bun)..."
    brew install oven-sh/bun/bun
  else
    error "Bun is required to build tadb. Install it first (https://bun.sh) and re-run this script."
    exit 1
  fi
fi
ok "Using bun $(bun --version)"

# Determine whether running from a local tadb checkout or remotely
TMP_DIR=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

SRC_DIR=""
IS_LOCAL=0
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$SCRIPT_DIR/package.json" ] && [ -f "$SCRIPT_DIR/src/index.ts" ]; then
    SRC_DIR="$SCRIPT_DIR"
    IS_LOCAL=1
  fi
fi

if [ -z "$SRC_DIR" ]; then
  if ! command -v git >/dev/null 2>&1; then
    error "git is required for remote installation."
    exit 1
  fi
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tadb-install.XXXXXX")"
  info "Cloning https://github.com/${TADB_REPO}.git (${TADB_REF})..."
  git clone --depth 1 --branch "$TADB_REF" "https://github.com/${TADB_REPO}.git" "$TMP_DIR/tadb"
  SRC_DIR="$TMP_DIR/tadb"
fi

info "Installing dependencies..."
(
  cd "$SRC_DIR"
  bun install --frozen-lockfile >/dev/null 2>&1 || bun install
)

info "Building standalone tadb binary..."
mkdir -p "$TADB_INSTALL_DIR"
STAGE_BIN="$TADB_INSTALL_DIR/.tadb.tmp.$$"
(
  cd "$SRC_DIR"
  bun build src/index.ts --compile --outfile "$STAGE_BIN"
)
chmod 755 "$STAGE_BIN"
mv -f "$STAGE_BIN" "$TADB_INSTALL_DIR/tadb"
ok "Installed tadb to $TADB_INSTALL_DIR/tadb"

# Install Tern host plugin if available
if [ "$TADB_SKIP_PLUGIN" != "1" ] && [ -d "$SRC_DIR/tern-plugin" ]; then
  if TERN_BIN="$(find_tern)"; then
    if [ "$LINK_PLUGIN" -eq 1 ] && [ "$IS_LOCAL" -eq 1 ]; then
      info "Linking Tern host plugin from $SRC_DIR/tern-plugin..."
      if "$TERN_BIN" plugin link "$SRC_DIR/tern-plugin"; then
        ok "Linked Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
      else
        warn "Failed to link Tern plugin; you can run: tern plugin link \"$SRC_DIR/tern-plugin\""
      fi
    else
      info "Installing Tern host plugin..."
      if "$TERN_BIN" plugin install "$SRC_DIR/tern-plugin" --force; then
        ok "Installed Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
      else
        warn "Failed to install Tern plugin; you can run: tern plugin install \"$SRC_DIR/tern-plugin\" --force"
      fi
    fi
  else
    warn "Tern CLI not found; skipped host plugin installation."
  fi
fi

# Check adb & PATH hints
if ! command -v adb >/dev/null 2>&1; then
  warn "adb not found in PATH. Install Android Platform Tools (e.g. brew install --cask android-platform-tools)."
fi

case ":$PATH:" in
  *":$TADB_INSTALL_DIR:"*) ;;
  *)
    warn "$TADB_INSTALL_DIR is not in your shell PATH. Add this to your ~/.zshrc or ~/.bashrc:"
    printf '  export PATH="%s:$PATH"\n' "$TADB_INSTALL_DIR"
    ;;
esac

printf '\n'
ok "tadb installation complete! Run 'tadb' inside Tern (or 'tadb devices' in any terminal)."
