#!/usr/bin/env bash
# Phase 3 exit gate: lint and render the Helm chart and assert the hardened defaults.
# Fails closed: a missing helm binary, a lint error, or a missing security invariant is
# a non-zero exit so CI cannot silently skip the check.
set -euo pipefail

CHART="${1:-charts/curio}"
RELEASE="${2:-curio}"

if ! command -v helm >/dev/null 2>&1; then
  echo "[helm-verify] helm is not installed; install helm v3+ to run this gate" >&2
  exit 1
fi

echo "[helm-verify] helm lint ${CHART}"
helm lint "${CHART}" >/dev/null

echo "[helm-verify] helm template (defaults)"
helm template "${RELEASE}" "${CHART}" > /tmp/curio-helm-default.yaml

echo "[helm-verify] helm template (full feature set)"
helm template "${RELEASE}" "${CHART}" \
  --set secrets.create=true \
  --set secrets.sessionSecret=0123456789abcdef0123456789abcdef \
  --set config.oidcScopes="openid email profile groups" \
  --set config.oidcGroupPatterns="curio-*" \
  --set secrets.databaseUrl='postgres://curio:curio@db:5432/curio' \
  --set autoscaling.enabled=true \
  --set ingress.renderOrigin.enabled=true \
  --set tailscale.enabled=true \
  --set tailscale.authKeySecret=tailscale-auth \
  > /tmp/curio-helm-full.yaml

render_check() {
  local file="$1"
  local missing=0
  require() {
    if ! grep -q -- "$1" "${file}"; then
      echo "[helm-verify] MISSING in ${file}: $1" >&2
      missing=1
    fi
  }
  # Hardened pod/container security.
  require 'runAsNonRoot: true'
  require 'allowPrivilegeEscalation: false'
  require 'readOnlyRootFilesystem: true'
  require 'type: RuntimeDefault'
  require 'drop:'
  # Probes.
  require 'path: /healthz'
  require 'path: /readyz'
  # Export worker has zero network access in both directions.
  require 'kind: NetworkPolicy'
  require 'ingress: \[\]'
  require 'egress: \[\]'
  return "${missing}"
}

render_check /tmp/curio-helm-default.yaml
render_check /tmp/curio-helm-full.yaml

for key in OIDC_GROUP_CLAIM OIDC_GROUP_PATTERNS OIDC_FETCH_USERINFO OIDC_SCOPES; do
  if ! grep -q -- "  ${key}:" /tmp/curio-helm-full.yaml; then
    echo "[helm-verify] MISSING in /tmp/curio-helm-full.yaml: ${key}" >&2
    exit 1
  fi
done

if grep -q 'value: /api' /tmp/curio-helm-full.yaml; then
  echo "[helm-verify] RENDER_ORIGIN ingress must never expose /api" >&2
  exit 1
fi

if grep -q 'tailscale-init' /tmp/curio-helm-full.yaml; then
  echo "[helm-verify] tailscale-init wait loop deadlocks pod startup; use a native sidecar" >&2
  exit 1
fi
if ! grep -q 'restartPolicy: Always' /tmp/curio-helm-full.yaml; then
  echo "[helm-verify] tailscale sidecar must set restartPolicy: Always" >&2
  exit 1
fi

echo "[helm-verify] ok"
