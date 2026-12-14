#!/usr/bin/env bash
# GitHub's Ubuntu runners also have unrelated third-party feeds. Playwright
# runs apt-get update under sudo, so APT_CONFIG in the job environment is lost.
set -euo pipefail

# Limit this one install to Ubuntu's existing signed repositories. Keep the
# original sources, signing keys and verification settings intact.
sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then
  echo "Expected Ubuntu 24.04 runner sources at $sources" >&2
  exit 1
fi

config=$(sudo mktemp /etc/apt/apt.conf.d/99curio-XXXXXXXX)
trap 'sudo rm -f -- "$config"' EXIT
printf 'Dir::Etc::sourcelist "%s";\nDir::Etc::sourceparts "-";\n' "$sources" | sudo tee "$config" >/dev/null
pnpm exec playwright install-deps chromium
