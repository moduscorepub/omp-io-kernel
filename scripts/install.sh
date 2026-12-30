#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OMP_AGENT_DIR="${OMP_AGENT_DIR:-$HOME/.omp/agent}"

REGISTER_CONFIG=1
UNINSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --agent-dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "--agent-dir requires a path argument" >&2
        exit 1
      fi
      OMP_AGENT_DIR="$2"
      shift 2
      ;;
    --agent-dir=*)
      OMP_AGENT_DIR="${1#*=}"
      shift
      ;;
    --no-config)
      REGISTER_CONFIG=0
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./scripts/install.sh [--agent-dir <path>] [--no-config] [--uninstall]

Installs the omp-io-kernel extension wrapper into <agent-dir>/extensions/io-kernel.ts
(default: ~/.omp/agent, or $OMP_AGENT_DIR), binds <agent-dir>/io-kernel-gateway-caps.json,
and registers the extension in <agent-dir>/config.yml.

Options:
  --agent-dir <path>  Target agent config directory (default: ~/.omp/agent)
  --no-config         Write the extension wrapper file without editing config.yml
  --uninstall         Remove the extension wrapper and its entry from config.yml
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

OMP_AGENT_DIR="${OMP_AGENT_DIR/#\~/$HOME}"
EXT_DIR="$OMP_AGENT_DIR/extensions"
EXT_FILE="$EXT_DIR/io-kernel.ts"
CAPS_FILE="$OMP_AGENT_DIR/io-kernel-gateway-caps.json"
CONFIG_FILE="$OMP_AGENT_DIR/config.yml"
CONFIG_ENTRY="${OMP_AGENT_DIR/#$HOME/~}/extensions/io-kernel.ts"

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
 * Re-exports the canonical zero-dependency Anthropic+OpenAI IO-Kernel extension
 * bound explicitly to this agent directory's gateway capabilities profile.
 */
import { createIoKernelExtension } from "$REPO_DIR/src/omp-extension.ts";

export default createIoKernelExtension({
  gatewayCapsPath: "$CAPS_FILE",
});
EOF

echo "Wrote extension wrapper: $EXT_FILE -> $REPO_DIR/src/omp-extension.ts (caps: $CAPS_FILE)"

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
