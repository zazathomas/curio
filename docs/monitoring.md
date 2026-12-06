# Monitoring, Logging & Audit Guide

## Table of Contents

- [1. Health & Readiness Probes](#1-health--readiness-probes)
- [2. Prometheus Metrics (`/metrics`)](#2-prometheus-metrics-metrics)
  - [2.1 Available Metrics](#21-available-metrics)
  - [2.2 Prometheus Scrape Config & Kubernetes `ServiceMonitor`](#22-prometheus-scrape-config--kubernetes-servicemonitor)
  - [2.3 Starter Alert Rules](#23-starter-alert-rules)
- [3. Structured JSON Logs](#3-structured-json-logs)
- [4. Hash-Chained Audit Log & SIEM Export](#4-hash-chained-audit-log--siem-export)

---

## 1. Health & Readiness Probes

Curio exposes two unauthenticated probe endpoints on `BASE_URL` (never on `RENDER_ORIGIN`):

| Endpoint | Purpose | Healthy response | Unhealthy response |
|---|---|---|---|
| `GET /healthz` | Process liveness | `200` `{"status":"ok","uptime_seconds":...}` | Process unreachable |
| `GET /readyz` | Database connectivity and structural health | `200` `{"status":"ok","checks":{"database":"ok","dialect":"postgres"}}` | `503` `{"status":"unavailable","checks":{"database":"fail"}}` (unreachable), `{"database":"corrupt"}` (SQLite reported `SQLITE_CORRUPT` or failed `quick_check`), or `{"status":"draining"}` during shutdown |

- **Docker / Compose**: The container image includes `docker/healthcheck.mjs` polling `/healthz` every 30 s.
- **Kubernetes (`charts/curio`)**: `livenessProbe` targets `/healthz` and `readinessProbe` targets `/readyz` by default.
- Keep `/healthz`, `/readyz`, and `/metrics` outside any upstream OIDC browser-redirect policy (see [`docs/authentication.md`](./authentication.md)). Restrict `/metrics` to internal cluster/monitoring networks at your ingress or proxy.

---

## 2. Prometheus Metrics (`/metrics`)

`GET /metrics` serves Prometheus text exposition (`text/plain; version=0.0.4; charset=utf-8`) with no artifact-level label cardinality.

### 2.1 Available Metrics

| Metric | Type | Description |
|---|---|---|
| `curio_up` | Gauge | Always `1` while the server process is running. |
| `curio_uptime_seconds` | Gauge | Seconds since server startup. |
| `curio_http_requests_total` | Counter | Total HTTP requests handled since startup. |
| `curio_http_5xx_total` | Counter | Total HTTP 5xx responses since startup. |

### 2.2 Prometheus Scrape Config & Kubernetes `ServiceMonitor`

**Standalone Prometheus (`prometheus.yml`):**

```yaml
scrape_configs:
  - job_name: curio
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ["curio.internal:3000"]
```

**Kubernetes (`ServiceMonitor` for Prometheus Operator):**

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: curio
  namespace: curio
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: curio
  endpoints:
    - port: http
      path: /metrics
      interval: 15s
```

### 2.3 Starter Alert Rules

```yaml
groups:
  - name: curio
    rules:
      - alert: CurioDown
        expr: up{job="curio"} == 0 or curio_up == 0
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "Curio server is unreachable"

      - alert: CurioHigh5xxRate
        expr: |
          (rate(curio_http_5xx_total[5m]) / clamp_min(rate(curio_http_requests_total[5m]), 1)) > 0.02
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "Curio 5xx error rate exceeds 2% over 5 minutes"

      - alert: CurioFrequentRestarts
        expr: changes(curio_uptime_seconds[15m]) > 0 and curio_uptime_seconds < 120
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "Curio server restarted recently"
```

---

## 3. Structured JSON Logs

Curio writes one JSON object per line to `stdout` (`debug`, `info`) and `stderr` (`warn`, `error`):

```json
{"ts":"2026-12-02T06:38:31.243Z","level":"info","msg":"server_started","url":"https://curio.example.com","port":3000,"host":"0.0.0.0","render_origin":"https://render.curio.example.com","dialect":"postgres","auth_mode":"oidc"}
```

- **Request ids**: every HTTP request gets a correlation id — the incoming `X-Request-Id` when it is 1–128 characters of `[A-Za-z0-9._:-]`, otherwise a generated UUID. It is echoed as the `X-Request-Id` response header, added as `request_id` to every log line written while handling the request, stamped into `details.request_id` of every audit row the request writes, and returned in the body of `500 internal_error` responses so a user can quote it. Rows written outside a request (sweeps, schedulers) carry none.
- **Log level**: Set `LOG_LEVEL=debug|info|warn|error|silent` (default `info`).
- **Built-in redaction (`apps/server/src/logger.ts`)**: Field keys are matched by normalized name (lower-cased, `_`/`-` removed) against a fixed list and replaced with `[redacted]`, recursively, in log fields *and* in `logger.child()` bindings: credentials (`token`, `curio_token`, `authorization`, `proxy_authorization`, `bearer`, `bearer_token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `x_api_key`, `private_key`, `hmac`, `signature`), OAuth/PKCE/confirmation material (`client_secret`, `code_verifier`, `code`), sessions (`cookie`, `set_cookie`, `session_secret`, `session_cookie`, `curio_session`, `password`, `secret`), user content (`content`, `body`, `files`, `prompt`), and magic-link material (`token_hash`, `magic_link`, `magic_link_token`, `url_token`). Matching is exact, so `token_id`, `token_name`, and `next_token` stay visible. Values deeper than 4 levels are replaced with `[truncated]`, arrays are cut to 20 items, and strings longer than 500 chars are truncated.
- **Collection**:
  - Docker Compose: `docker compose logs -f app export-worker` (or ship container stdout via Fluent Bit / Vector / Promtail).
  - Kubernetes: standard container stdout/stderr log collectors parse JSON lines directly without multiline rules.

---

## 4. Hash-Chained Audit Log & SIEM Export

Every security-relevant and mutating event (logins, grants, shares, revocations, versions, deletes, `HL-2` confirmations, token mints/replays, SCIM mutations, exports) is recorded in the append-only `audit_log` table with a SHA-256 `prev_hash` chain and resolved `actor_email`.

All audit endpoints require an **operator** account (`OPERATOR_EMAILS`) and, when called with an API token, the `admin` scope.

### Daily Integrity Check

Schedule a daily check against `/api/v1/admin/audit/verify` and alert if `ok !== true`:

```bash
curl -sf -H "Authorization: Bearer ${CURIO_ADMIN_TOKEN}" \
  https://curio.example.com/api/v1/admin/audit/verify
# Expected:
# {"ok":true,"rows":1420,"firstBadId":null,"chain_head":"..."}
```

### SIEM Export (JSONL)

Pull incremental audit events as newline-delimited JSON for Splunk, Datadog, Chronicle, or OpenSearch:

```bash
curl -sf -H "Authorization: Bearer ${CURIO_ADMIN_TOKEN}" \
  "https://curio.example.com/api/v1/admin/audit/export?from=1733097600000" \
  > curio-audit.jsonl
```

You can also browse, filter by `actor_email` / action, and run chain verification directly in **Operator → Audit log** (`/admin`).
