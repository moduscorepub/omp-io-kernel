#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OMP_AGENT_DIR="${OMP_AGENT_DIR:-$HOME/.omp/agent}"
EXT_DIR="$OMP_AGENT_DIR/extensions"
EXT_FILE="$EXT_DIR/io-kernel.ts"
CONFIG_FILE="$OMP_AGENT_DIR/config.yml"
CONFIG_ENTRY="${OMP_AGENT_DIR/#$HOME/~}/extensions/io-kernel.ts"

REGISTER_CONFIG=1
UNINSTALL=0

for arg in "$@"; do
  case "$arg" in
    --no-config)
      REGISTER_CONFIG=0
      ;;
    --uninstall)
      UNINSTALL=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./scripts/install.sh [--no-config] [--uninstall]

Installs the omp-io-kernel extension wrapper into ~/.omp/agent/extensions/io-kernel.ts
and registers it in ~/.omp/agent/config.yml.

Options:
  --no-config   Write the extension wrapper file without editing config.yml
  --uninstall   Remove the extension wrapper and its entry from config.yml
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$UNINSTALL" -eq 1 ]; then
  rm -f "$EXT_FILE"
  if [ -f "$CONFIG_FILE" ]; then
    TMP_FILE="$(mktemp "${CONFIG_FILE}.XXXXXX")"
    grep -vF "extensions/io-kernel.ts" "$CONFIG_FILE" | awk '
      /^extensions:[[:space:]]*$/ { pending_ext = 1; next }
      pending_ext {
        if ($0 ~ /^[[:space:]]*-/) {
          print "extensions:"
          print $0
        } else {
          print "extensions: []"
          print $0
        }
        pending_ext = 0
        next
      }
      { print }
      END {
        if (pending_ext) print "extensions: []"
      }
    ' > "$TMP_FILE"
    mv "$TMP_FILE" "$CONFIG_FILE"
  fi
  echo "Removed $EXT_FILE and cleaned $CONFIG_FILE"
  exit 0
fi

mkdir -p "$EXT_DIR"

cat > "$EXT_FILE" <<EOF
/**
 * OMP live extension entrypoint for omp-io-kernel.
 * Re-exports the canonical zero-dependency Anthropic+OpenAI IO-Kernel extension.
 */
export { default } from "$REPO_DIR/src/omp-extension.ts";
EOF

echo "Wrote extension wrapper: $EXT_FILE -> $REPO_DIR/src/omp-extension.ts"

if [ "$REGISTER_CONFIG" -eq 0 ]; then
  echo "Skipped config.yml update (--no-config). Add '$CONFIG_ENTRY' under extensions: manually."
  exit 0
fi

if [ ! -f "$CONFIG_FILE" ]; then
  cat > "$CONFIG_FILE" <<EOF
extensions:
  - $CONFIG_ENTRY
EOF
  echo "Created $CONFIG_FILE with $CONFIG_ENTRY"
  exit 0
fi

if grep -qF "extensions/io-kernel.ts" "$CONFIG_FILE"; then
  echo "Extension already registered in $CONFIG_FILE"
  exit 0
fi

TMP_FILE="$(mktemp "${CONFIG_FILE}.XXXXXX")"
if grep -qE '^extensions:[[:space:]]*\[\][[:space:]]*$' "$CONFIG_FILE"; then
  awk -v entry="$CONFIG_ENTRY" '
    /^extensions:[[:space:]]*\[\][[:space:]]*$/ {
      print "extensions:"
      print "  - " entry
      next
    }
    { print }
  ' "$CONFIG_FILE" > "$TMP_FILE"
elif grep -qE '^extensions:[[:space:]]*$' "$CONFIG_FILE"; then
  awk -v entry="$CONFIG_ENTRY" '
    { print }
    /^extensions:[[:space:]]*$/ && !inserted {
      print "  - " entry
      inserted = 1
    }
  ' "$CONFIG_FILE" > "$TMP_FILE"
else
  cat "$CONFIG_FILE" > "$TMP_FILE"
  printf '\nextensions:\n  - %s\n' "$CONFIG_ENTRY" >> "$TMP_FILE"
fi
mv "$TMP_FILE" "$CONFIG_FILE"
echo "Registered $CONFIG_ENTRY in $CONFIG_FILE"
echo "Done. Start omp and run /io-kernel status to confirm."
