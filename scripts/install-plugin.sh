#!/usr/bin/env bash
#
# Install the Vault Dashboards Obsidian plugin into a vault.
#
# Usage: install-plugin.sh <vault-path>
#
# Copies manifest.json, main.js, and styles.css from the repository's
# plugin/ directory into <vault>/.obsidian/plugins/vault-dashboards/.
# Only code files are copied: an existing data.json (your plugin settings)
# is never touched, so re-running this script upgrades the plugin without
# losing your configuration.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$SCRIPT_DIR/../plugin"
PLUGIN_FILES=(manifest.json main.js styles.css)

usage() {
  echo "Usage: $(basename "$0") <vault-path>"
  echo
  echo "  <vault-path>  Path to the Obsidian vault root (the folder that contains .obsidian/)."
}

die() {
  echo "error: $*" >&2
  exit 1
}

[ $# -eq 1 ] || { usage >&2; exit 1; }

case "$1" in
  -h|--help)
    usage
    exit 0
    ;;
esac

VAULT="$1"

[ -d "$VAULT" ] || die "vault path does not exist: $VAULT"
[ -d "$VAULT/.obsidian" ] || die "not an Obsidian vault (no .obsidian/ inside): $VAULT"

for f in "${PLUGIN_FILES[@]}"; do
  [ -f "$SRC_DIR/$f" ] || die "missing $SRC_DIR/$f — run this script from inside the repository"
done

DEST="$VAULT/.obsidian/plugins/vault-dashboards"
mkdir -p "$DEST"

for f in "${PLUGIN_FILES[@]}"; do
  cp "$SRC_DIR/$f" "$DEST/$f"
  echo "installed: $DEST/$f"
done

echo
echo "Done. Enable the plugin in Obsidian: Settings > Community plugins > Vault Dashboards."
echo "An existing data.json and your theme settings were left untouched."