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
  --set inspectionWorker.enabled=true \
  --set inspectionWorker.storeSummaries=true \
  --set inspectionWorker.autoPublish=true \
  > /tmp/curio-helm-full.yaml

if helm template "${RELEASE}" "${CHART}" --set inspectionWorker.enabled=true \
  --set inspectionWorker.autoPublish=true >/dev/null 2>&1; then
  echo '[helm-verify] automatic inspection must require summary storage' >&2
  exit 1
fi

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

# Default installs must not create the opt-in inspection worker or its policy.
if grep -q 'inspection-worker' /tmp/curio-helm-default.yaml; then
  echo "[helm-verify] inspection-worker must stay disabled by default" >&2
  exit 1
fi

# Model --reuse-values offline: old release defaults entirely replace the new
# chart defaults. Also exercise first opt-in with only the enabled override.
(
  legacy=$(mktemp -d)
  trap 'rm -rf "$legacy"' EXIT
  cp -R "$CHART" "$legacy/curio"
  awk '/^inspectionWorker:/ { skip=1; next } /^[[:alnum:]]/ { skip=0 } !skip' \
    "$CHART/values.yaml" > "$legacy/curio/values.yaml"
  helm template "$RELEASE" "$legacy/curio" --is-upgrade > "$legacy/off"
  for key in INSPECTION_ENABLED INSPECTION_STORE_SUMMARIES INSPECTION_AUTO_PUBLISH; do
    grep -q "${key}: \"false\"" "$legacy/off"
  done
  if grep -q 'inspection-worker' "$legacy/off"; then exit 1; fi
  helm template "$RELEASE" "$legacy/curio" --is-upgrade --set inspectionWorker.enabled=true > "$legacy/on"
  grep -q 'INSPECTION_ENABLED: "true"' "$legacy/on"
  grep -q 'deployment-inspection-worker.yaml' "$legacy/on"
  grep -q 'networkpolicy-inspection-worker.yaml' "$legacy/on"
  grep -q 'sizeLimit: 256Mi' "$legacy/on"
)

# Rendering with the deny-all policy disabled must fail closed.
if helm template "${RELEASE}" "${CHART}" \
  --set inspectionWorker.enabled=true \
  --set inspectionWorker.networkPolicy.enabled=false >/dev/null 2>&1; then
  echo "[helm-verify] inspection worker must not render without its deny-all NetworkPolicy" >&2
  exit 1
fi

# The inspection queue must be shared through persistence; pod-local emptyDir cannot.
if helm template "${RELEASE}" "${CHART}" \
  --set inspectionWorker.enabled=true \
  --set persistence.enabled=false >/dev/null 2>&1; then
  echo "[helm-verify] inspection worker must require persistence.enabled=true" >&2
  exit 1
fi

# Queue paths must match the shared inspection-queue subPath on /data.
for bad_queue in /data/other-queue /tmp/inspection-queue /data/export-queue; do
  if helm template "${RELEASE}" "${CHART}" \
    --set inspectionWorker.enabled=true \
    --set "inspectionWorker.queueDir=${bad_queue}" >/dev/null 2>&1; then
    echo "[helm-verify] inspection worker must reject mismatched queueDir ${bad_queue}" >&2
    exit 1
  fi
done

# Extract a single rendered manifest by its Helm source comment.
extract_manifest() {
  local file="$1"
  local source="$2"
  local out="$3"
  awk -v marker="# Source: ${source}" '
    $0 == marker { capture = 1; next }
    capture && /^---$/ { exit }
    capture && /^# Source: / { exit }
    capture { print }
  ' "${file}" > "${out}"
  if [[ ! -s "${out}" ]]; then
    echo "[helm-verify] missing rendered manifest: ${source}" >&2
    exit 1
  fi
}

inspect_deploy=/tmp/curio-helm-inspection-deploy.yaml
inspect_netpol=/tmp/curio-helm-inspection-netpol.yaml
extract_manifest /tmp/curio-helm-full.yaml 'curio/templates/deployment-inspection-worker.yaml' "${inspect_deploy}"
extract_manifest /tmp/curio-helm-full.yaml 'curio/templates/networkpolicy-inspection-worker.yaml' "${inspect_netpol}"

inspect_require() {
  if ! grep -q -- "$2" "$1"; then
    echo "[helm-verify] MISSING in $1: $2" >&2
    exit 1
  fi
}
inspect_forbid() {
  if grep -Eq -- "$2" "$1"; then
    echo "[helm-verify] FORBIDDEN in $1: $2" >&2
    exit 1
  fi
}

# Hardened, credential-free inspection worker: non-root Chromium sandbox with bounded
# tmpfs and no credentials or service account token.
inspect_require "${inspect_deploy}" 'automountServiceAccountToken: false'
inspect_require "${inspect_deploy}" 'args:'
inspect_forbid "${inspect_deploy}" 'command:' # keep image PID 1 (dumb-init)
inspect_require "${inspect_deploy}" 'runAsNonRoot: true'
inspect_require "${inspect_deploy}" 'allowPrivilegeEscalation: false'
inspect_require "${inspect_deploy}" 'privileged: false'
inspect_require "${inspect_deploy}" 'readOnlyRootFilesystem: true'
inspect_require "${inspect_deploy}" 'type: RuntimeDefault'
inspect_require "${inspect_deploy}" 'medium: Memory'
inspect_require "${inspect_deploy}" 'sizeLimit:'
for key in INSPECTION_STORE_SUMMARIES INSPECTION_AUTO_PUBLISH; do
  inspect_require /tmp/curio-helm-default.yaml "${key}: \"false\""
  inspect_require /tmp/curio-helm-full.yaml "${key}: \"true\""
  inspect_forbid "${inspect_deploy}" "${key}"
done
inspect_require "${inspect_deploy}" 'subPath: inspection-queue'
inspect_require "${inspect_deploy}" 'mountPath: /data/inspection-queue$'
inspect_forbid "${inspect_deploy}" 'mountPath: /data$'
[[ $(grep -c 'mountPath:' "${inspect_deploy}") -eq 3 ]] # queue plus memory-backed tmp and shm only
inspect_require "${inspect_deploy}" 'INSPECTION_NO_NETWORK'
inspect_require "${inspect_deploy}" '- /data/inspection-queue'
inspect_require "${inspect_deploy}" 'claimName:'
if ! grep -q 'INSPECTION_QUEUE_DIR: "/data/inspection-queue"' /tmp/curio-helm-full.yaml; then
  echo "[helm-verify] server must use the shared /data/inspection-queue path" >&2
  exit 1
fi
inspect_forbid "${inspect_deploy}" 'serviceAccountName:'
inspect_forbid "${inspect_deploy}" 'envFrom:'
inspect_forbid "${inspect_deploy}" 'secretKeyRef:'
inspect_forbid "${inspect_deploy}" 'secretRef:'
inspect_forbid "${inspect_deploy}" 'valueFrom:'
inspect_forbid "${inspect_deploy}" 'hostNetwork: true'
inspect_forbid "${inspect_deploy}" 'hostPID: true'
inspect_forbid "${inspect_deploy}" '--no-sandbox'
inspect_forbid "${inspect_deploy}" 'privileged: true'
inspect_require "${inspect_netpol}" 'kind: NetworkPolicy'
inspect_require "${inspect_netpol}" 'ingress: \[\]'
inspect_require "${inspect_netpol}" 'egress: \[\]'
if grep -q -- '--no-sandbox' /tmp/curio-helm-full.yaml; then
  echo "[helm-verify] rendered chart must never disable the Chromium sandbox" >&2
  exit 1
fi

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
