# Monitoring, Logging & Audit Guide

## Table of Contents

- [Health & Readiness Probes](#health--readiness-probes)
- [Prometheus Metrics (`/metrics`)](#prometheus-metrics-metrics)
  - [Available Metrics](#available-metrics)
  - [Review Measurements](#review-measurements)
  - [AI Usage Metering](#ai-usage-metering)
  - [Prometheus Scrape Config & Kubernetes `ServiceMonitor`](#prometheus-scrape-config--kubernetes-servicemonitor)
  - [Starter Alert Rules](#starter-alert-rules)
- [Structured JSON Logs](#structured-json-logs)
- [Hash-Chained Audit Log & SIEM Export](#hash-chained-audit-log--siem-export)

---

## Health & Readiness Probes

Curio exposes two unauthenticated probe endpoints on `BASE_URL` (never on `RENDER_ORIGIN`):

| Endpoint | Purpose | Healthy response | Unhealthy response |
|---|---|---|---|
| `GET /healthz` | Process liveness | `200` `{"status":"ok","uptime_seconds":...}` | Process unreachable |
| `GET /readyz` | Database connectivity and structural health | `200` `{"status":"ok","checks":{"database":"ok","dialect":"postgres"}}` | `503` `{"status":"unavailable","checks":{"database":"fail"}}` (unreachable), `{"database":"corrupt"}` (SQLite reported `SQLITE_CORRUPT` or failed `quick_check`), or `{"status":"draining"}` during shutdown |

- **Docker / Compose**: The container image includes `docker/healthcheck.mjs` polling `/healthz` every 30 s.
- **Kubernetes (`charts/curio`)**: `livenessProbe` targets `/healthz` and `readinessProbe` targets `/readyz` by default.
- Keep `/healthz`, `/readyz`, and `/metrics` outside any upstream OIDC browser-redirect policy (see [`docs/authentication.md`](./authentication.md)). Restrict `/metrics` to internal cluster/monitoring networks at your ingress or proxy.

---

## Prometheus Metrics (`/metrics`)

`GET /metrics` serves Prometheus text exposition (`text/plain; version=0.0.4; charset=utf-8`) with no artifact-level label cardinality.

### Available Metrics

| Metric | Type | Description |
|---|---|---|
| `curio_up` | Gauge | Always `1` while the server process is running. |
| `curio_uptime_seconds` | Gauge | Seconds since server startup. |
| `curio_http_requests_total` | Counter | Total HTTP requests handled since startup. |
| `curio_http_5xx_total` | Counter | Total HTTP 5xx responses since startup. |

### Review Measurements

Two counter families describe what happens after a browser check. Both are in-process (they reset when the server restarts), carry no artifact, user, version, or proposal labels, publish their meaning as a `# HELP` line on `/metrics`, and pause entirely while `ARTIFACT_CHECKS_ENABLED=false`. A counter that has never fired has no line at all. Metrics are written as durable outcome rows keyed by the thing being counted, so a retry or a second attempt never counts the same version or proposal twice.

**Version checks — the `curio_checks_*_total` family** (RD-10):

| Counter | Counts |
|---|---|
| `failed_versions` | Distinct `(artifact, version)` pairs whose latest check was `error` and that have since been resolved — this is the denominator. |
| `corrected_before_share` | Failed versions resolved by a newer passing version before any effective share. |
| `uncorrected_at_share` | Failed versions still failing when the artifact was first effectively shared (a grant or a public link; repeated shares are not counted again). |
| `corrected_after_share` | The subset of uncorrected-at-share failures that later received a newer passing version. |

`corrected_before_share + uncorrected_at_share` always equals `failed_versions`, so `corrected_before_share / failed_versions` is the correction-before-share rate. Inconclusive runs never count.

**Proposal measurements — the `curio_proposals_*_total` family** (CO-7):

| Counter | Counts | Does not count |
|---|---|---|
| `corrected_by_revision` | Distinct proposals whose latest recorded startup check was `error` at the moment a revision that explicitly replaced them (`revises_proposal_id`, changed content) was merged. Counted once per original proposal. | A revision merged while the original's latest check was `pass` or `inconclusive`; identical resubmissions (refused before staging); a second revision of the same original; a merged proposal that merely has no recorded check. |
| `reapplied` | Distinct **superseded** proposals whose original search-and-replace hunks were later reapplied, each matching exactly once, onto a newer current version. Counted once per original, whatever happens to the new proposal afterwards. | A stale-but-*open* original that is reapplied; retries and second reapplications of the same original; failed attempts (`422 patch_failed`, nothing written); proposals staged without hunks. |

Neither proposal counter has a paired denominator on `/metrics`. To read them as rates, divide by the distinct proposals whose latest recorded run is `error` (the `proposal.check_recorded` audit rows with `status: "error"`, or the `edit_proposal_check_runs` table). A failure to record an outcome never fails the merge or the reapplication that earned it.

Interpretation: these are trends, not quality scores. A pass means one output started cleanly in one reviewer's browser; neither family measures prevented merges, visual quality, or correctness on other browsers.

### AI Usage Metering

`ai.complete` meters the **total** tokens of a call: every input token (the system prompt, each message's role and content, the framing of each message and the reply priming) plus every output token, against the viewer's daily budget (`USER_DAILY_TOKENS`). Before the upstream call starts, the server reserves the estimated input plus the permitted output in one atomic ledger update; a request is refused with `429 budget_exceeded` when not even one output token would fit. When the stream ends it settles the reservation exactly once and without a cap: reported usage replaces the reservation, so an over-estimate is refunded and an under-estimate or an output beyond its allowance is charged in full.

Two label-free counters, the `curio_ai_usage_*_total` family, describe how well the reservation predicts the settlement. Each carries a `# HELP` line, resets on restart and is never labelled by artifact, viewer or model:

| Counter | Counts |
|---|---|
| `discrepancies` | Streams whose settled usage differed from the tokens reserved before the upstream call. |
| `estimated` | Streams settled from the local estimate, because the upstream reported no usable usage block (missing, malformed, or cut off mid-stream). |

The per-call detail is in the `ai.complete` audit row, which holds counts only: `estimated_input_tokens`, `reserved_tokens`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `usage_discrepancy` (settled minus reserved, signed), `usage_source` (`upstream` or `estimated`), `remaining`, `byok`, `aborted`, the model name and the version. Prompts, completions and keys are never logged or audited.

**Estimation accuracy.** The endpoint's chat-completion API offers no token count before a request, so the input is estimated at about four characters per token plus fixed framing per message. Tokenizers differ per model and non-English or code-heavy text packs fewer characters per token. The input side of the budget is therefore an estimate: a single request can exceed the daily limit by the difference between its real and its estimated input. The output side is a hard bound, because the `max_tokens` sent upstream is clamped to what the budget has left. Measure your own provider's accuracy from the audit rows (compare `prompt_tokens` with `estimated_input_tokens`); [performance-baselines.md](performance-baselines.md#ai-metering) records the figures for a scripted upstream. A rising `estimated` count means the provider is not reporting usage, and every such call is settled from the estimate.

### Prometheus Scrape Config & Kubernetes `ServiceMonitor`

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

### Starter Alert Rules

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

## Structured JSON Logs

Curio writes one JSON object per line to `stdout` (`debug`, `info`) and `stderr` (`warn`, `error`):

```json
{"ts":"2026-12-02T06:38:31.243Z","level":"info","msg":"server_started","url":"https://curio.example.com","port":3000,"host":"0.0.0.0","render_origin":"https://render.curio.example.com","dialect":"postgres","auth_mode":"oidc"}
```

- **Request ids**: every HTTP request gets a correlation id — the incoming `X-Request-Id` when it is 1–128 characters of `[A-Za-z0-9._:-]`, otherwise a generated UUID. It is echoed as the `X-Request-Id` response header, added as `request_id` to every log line written while handling the request, stamped into `details.request_id` of every audit row the request writes, and returned in the body of `500 internal_error` responses so a user can quote it. Rows written outside a request (sweeps, schedulers) carry none.
- **Log level**: Set `LOG_LEVEL=debug|info|warn|error|silent` (default `info`).
- **Email**: messages spooled to the local mail sink are logged as `email_local_sink` with the delivery id, the kind and the status only; the recipient, subject, body and sign-in link stay in the sink file. Investigate `email_sink_cleanup_failed` warnings by checking the sink directory's ownership and filesystem permissions. Never include message contents in incident reports.
- **Built-in redaction (`apps/server/src/logger.ts`)**: Field keys are matched by normalized name (lower-cased, `_`/`-` removed) against a fixed list and replaced with `[redacted]`, recursively, in log fields *and* in `logger.child()` bindings: credentials (`token`, `curio_token`, `authorization`, `proxy_authorization`, `bearer`, `bearer_token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `x_api_key`, `private_key`, `hmac`, `signature`), OAuth/PKCE/confirmation material (`client_secret`, `code_verifier`, `code`), sessions (`cookie`, `set_cookie`, `session_secret`, `session_cookie`, `curio_session`, `password`, `secret`), user content (`content`, `body`, `files`, `prompt`), and magic-link material (`token_hash`, `magic_link`, `magic_link_token`, `url_token`). Matching is exact, so `token_id`, `token_name`, and `next_token` stay visible. Values deeper than 4 levels are replaced with `[truncated]`, arrays are cut to 20 items, and strings longer than 500 chars are truncated.
- **Collection**:
  - Docker Compose: `docker compose logs -f app export-worker` (or ship container stdout via Fluent Bit / Vector / Promtail).
  - Kubernetes: standard container stdout/stderr log collectors parse JSON lines directly without multiline rules.

---

## Hash-Chained Audit Log & SIEM Export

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
