#!/usr/bin/env bash
set -euo pipefail

HYPR_CONFIG="${HYPR_CONFIG:-${HOME}/.config/hypr/hyprland.lua}"

BEGIN_MARKER="-- BEGIN dotmuse-acp"
END_MARKER="-- END dotmuse-acp"

if [[ ! -f "${HYPR_CONFIG}" ]]; then
  echo "Error: Hyprland Lua config not found at ${HYPR_CONFIG}" >&2
  exit 1
fi

if ! grep -Fqx -- "${BEGIN_MARKER}" "${HYPR_CONFIG}"; then
  echo "dotmuse-acp rules are not present in ${HYPR_CONFIG}. Nothing to remove."
  exit 0
fi

if ! grep -Fqx -- "${END_MARKER}" "${HYPR_CONFIG}"; then
  echo "Error: found '${BEGIN_MARKER}' without matching '${END_MARKER}' in ${HYPR_CONFIG}." >&2
  echo "Refusing to modify the file automatically." >&2
  exit 1
fi

BACKUP_PATH="${HYPR_CONFIG}.bak.$(date +%Y%m%d-%H%M%S)"
cp -p "${HYPR_CONFIG}" "${BACKUP_PATH}"
echo "Backup created: ${BACKUP_PATH}"

TMP_FILE="$(mktemp "${HYPR_CONFIG}.tmp.XXXXXX")"
trap 'rm -f "${TMP_FILE}"' EXIT

awk -v begin="${BEGIN_MARKER}" -v end="${END_MARKER}" '
  $0 == begin { skip = 1; next }
  $0 == end   { skip = 0; next }
  !skip       { print }
' "${HYPR_CONFIG}" > "${TMP_FILE}"

mv "${TMP_FILE}" "${HYPR_CONFIG}"
trap - EXIT

echo "Removed dotmuse-acp rules from ${HYPR_CONFIG}."

if [[ "${DOTMUSE_SKIP_RELOAD:-0}" == "1" ]]; then
  exit 0
fi

if command -v hyprctl >/dev/null 2>&1 && [[ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]]; then
  echo "Reloading Hyprland configuration..."
  hyprctl reload
  ERRORS="$(hyprctl configerrors 2>&1 || true)"
  if [[ -n "${ERRORS}" ]]; then
    echo "Warning: hyprctl configerrors reported issues:" >&2
    echo "${ERRORS}" >&2
    echo "You can restore the backup with: cp \"${BACKUP_PATH}\" \"${HYPR_CONFIG}\"" >&2
    exit 1
  fi
  echo "Hyprland reloaded with no config errors."
else
  echo "Hyprland is not active in this session. Run 'hyprctl reload && hyprctl configerrors' to apply and validate."
fi
