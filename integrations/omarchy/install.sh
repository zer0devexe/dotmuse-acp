#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULES_FILE="${SCRIPT_DIR}/rules.lua"
HYPR_CONFIG="${HYPR_CONFIG:-${HOME}/.config/hypr/hyprland.lua}"

BEGIN_MARKER="-- BEGIN dotmuse-acp"
END_MARKER="-- END dotmuse-acp"

if [[ ! -f "${RULES_FILE}" ]]; then
  echo "Error: rules file not found at ${RULES_FILE}" >&2
  exit 1
fi

if [[ ! -f "${HYPR_CONFIG}" ]]; then
  echo "Error: Hyprland Lua config not found at ${HYPR_CONFIG}" >&2
  echo "If you use classic hyprland.conf, see ${SCRIPT_DIR}/rules.conf" >&2
  exit 1
fi

if grep -Fqx -- "${BEGIN_MARKER}" "${HYPR_CONFIG}"; then
  echo "dotmuse-acp rules are already installed in ${HYPR_CONFIG}."
  exit 0
fi

BACKUP_PATH="${HYPR_CONFIG}.bak.$(date +%Y%m%d-%H%M%S)"
cp -p "${HYPR_CONFIG}" "${BACKUP_PATH}"
echo "Backup created: ${BACKUP_PATH}"

{
  printf '\n%s\n' "${BEGIN_MARKER}"
  cat "${RULES_FILE}"
  printf '%s\n' "${END_MARKER}"
} >> "${HYPR_CONFIG}"

echo "Installed dotmuse-acp rules into ${HYPR_CONFIG}."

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
