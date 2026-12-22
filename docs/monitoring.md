# Monitoring, Logging & Audit Guide

## Table of Contents

- [Health & Readiness Probes](#health--readiness-probes)
- [Prometheus Metrics (`/metrics`)](#prometheus-metrics-metrics)
  - [Available Metrics](#available-metrics)
  - [Review Measurements](#review-measurements)
  - [AI Usage Metering](#ai-usage-metering)
  - [Bounded Work and MCP Session Metrics (Phase 4)](#bounded-work-and-mcp-session-metrics-phase-4)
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

**Estimation accuracy.** The endpoint's chat-completion API offers no token count before a request, so the input is estimated at about four characters per token plus fixed framing per message. Tokenizers differ per model and non-English or code-heavy text packs fewer characters per token. The input side of the budget is therefore an estimate: a single request can exceed the daily limit by the difference between its real and its estimated input. The output side is a hard bound, because the `max_tokens` sent upstream is clamped to what the budget has left. Measure your own provider's accuracy from the audit rows (compare `prompt_tokens` with `estimated_input_tokens`). A rising `estimated` count means the provider is not reporting usage, and every such call is settled from the estimate.

### Bounded Work and MCP Session Metrics (Phase 4)

The Phase 4 admission controls publish one flat, content-free metric set per lane and per MCP state. Names below are the internal names; `/metrics` prefixes every line with `curio_` and appends `_total` to counters, so `work_<lane>_active` appears as `curio_work_<lane>_active` and `mcp_sessions_admitted` as `curio_mcp_sessions_admitted_total`. No artifact, slug, user, session, token or URI is ever a label or part of a name. Every series resets when that process restarts.

**Costly-work lanes** (`export`, `transpile`, `ai`, `connector`):

| Metric | Type | Meaning |
|---|---|---|
| `work_<lane>_active` | gauge | Operations of that lane currently holding a slot **on this process**. |
| `work_<lane>_queued` | gauge | Operations waiting for a slot on this process. |
| `work_<lane>_retained_bytes` | gauge | Bytes currently retained (for example an upstream response stream, or queue files for the export lane). Bounded by the lane limit. |
| `work_<lane>_wait_ms_max` | gauge | Longest wait for a slot since startup. |
| `work_<lane>_wait_ms` | counter | Total time operations have waited for a slot. |
| `work_<lane>_admitted`, `_completed`, `_failed`, `_cancelled` | counters | How the lane's work started and ended; aborts and exceptions still release the slot. |
| `work_<lane>_rejected_overloaded` | counter | Refused because every slot was busy and no queue position was available. |
| `work_<lane>_rejected_queue_full` | counter | Refused because the bounded wait queue was full. |
| `work_<lane>_rejected_queue_timeout` | counter | Waited the configured time without a slot becoming free. |

Defaults, all per process: export 4 concurrent / 8 queued / 15 s, transpile 4 / 16 / 10 s, AI 8 / 8 / 10 s, connector 8 / 16 / 10 s. Refusals are `503 work_overloaded` with `Retry-After`; see [production-readiness.md](production-readiness.md#bounded-work-and-mcp-state).

**MCP sessions and subscriptions:**

| Metric | Type | Meaning |
|---|---|---|
| `mcp_sessions_active` | gauge | Live sessions retained in this replica's memory. |
| `mcp_sessions_initializing` | gauge | `initialize` handshakes admitted but not yet assigned a session id. |
| `mcp_sessions_admitted`, `_closed`, `_expired`, `_revoked`, `_drained` | counters | Why sessions started and ended. `expired` includes TTL sweeps; `drained` counts sessions closed by shutdown. |
| `mcp_sessions_rejected` | counter | `initialize` refused by a per-replica or per-principal cap, or during drain. |
| `mcp_session_recoveries` | counter | Requests for a session id this replica no longer holds (the client must re-initialize). A rising rate after a deployment indicates replacement replicas. |
| `mcp_revocation_latency_ms` | gauge | Longest observed delay from credential revocation to closing its MCP sessions. |
| `mcp_subscriptions_active` | gauge | Live MCP subscriptions on this replica (legacy session subscriptions and modern `subscriptions/listen` URIs; also counted by the broker's artifact/user caps). |
| `mcp_subscriptions_initializing` | gauge | `resources/subscribe` and `subscriptions/listen` requests holding an admission reservation before authorization completes. |
| `mcp_subscriptions_desired` | gauge | URIs a session or modern listen stream currently wants, live or awaiting authorization, on this replica. |
| `mcp_subscriptions_rejected` | counter | Subscription refusals by the per-artifact, per-principal or per-replica cap (legacy and modern listen). |
| `mcp_requests_legacy` | counter | Authenticated `/mcp` requests served on the 2025-era protocol (`initialize` + `Mcp-Session-Id`). |
| `mcp_requests_modern` | counter | Authenticated `/mcp` requests served on the 2026-07-28 per-request envelope era. |

The export lane also covers portable imports and exports. The `asset_orphan_candidates` and `asset_orphan_bytes` gauges (under the standard metric prefix) reflect the same database-wide journal on each replica. Use the maximum, not the sum. The byte figure is recorded staging size, not a measured storage bill. Investigate `asset_inventory_failed` and use the [operator dry run](production-readiness.md#asset-orphan-cleanup) before deleting anything.

**Read process-local metrics per replica, then sum.** Sessions, subscriptions and lane slots are process-local; a deployment's capacity is the sum over scraped replicas. `mcp_sessions_active` near 1,000 or `mcp_subscriptions_active` near 2,000 on one pod means that pod is saturated even when the fleet has room. The export lane's `retained_bytes` also reflects the shared queue directory, so it can exceed one request's size. Metrics never include a title, slug, session id, token, prompt or URI; alert on rates and ceilings, not on names.

**Starter Phase 4 alerts:**

```yaml
      - alert: CurioWorkRejected
        expr: sum by (job) (rate({__name__=~"curio_work_.+_rejected_overloaded_total"}[5m])) > 0
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "A costly-work lane is refusing work on at least one replica"

      - alert: CurioMcpSessionsNearCap
        expr: curio_mcp_sessions_active / 1000 > 0.8
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "A Curio replica is near its 1,000-session cap"

      - alert: CurioExportQueueRetained
        expr: {__name__=~"curio_work_.+_retained_bytes"} > 200 * 1024 * 1024
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "Export queue files are approaching the 256 MiB cap"

      - alert: CurioMcpRevocationSlow
        expr: curio_mcp_revocation_latency_ms > 1000
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "Revoking a credential is not closing its MCP sessions within 1 second"

      - alert: CurioSessionChurn
        expr: rate(curio_mcp_session_recoveries_total[15m]) > 1
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "Clients keep requesting sessions this replica no longer holds"
```

A single `mcp_session_recoveries` increment after a rollout is expected; a sustained rate points at a proxy that strips `mcp-session-id`, a load balancer without ClientIP affinity, or a replica that keeps restarting. `mcp_revocation_latency_ms` is a high-water mark since startup, not a histogram: use it as a ceiling check, not as a latency distribution.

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
- **Inspection worker logs:** the optional inspection worker writes compact JSON logs to stderr containing only level, timestamp, identifiers/enums, limits and timings (for example `inspection_worker_crashed`); it never logs artifact content, diagnostics text, image bytes or URLs. On the server, manual and automatic inspections write a metadata-only `artifact.inspected` audit row (source kind, exact hashes, viewport/theme/capture counts, status, error code, step count, trigger) and never artifact text or image data. Automatic run failures log `inspection.auto_failed` / `inspection.auto_backlog_full` with slug/version/limit only and never affect publish/check/share outcomes. See [Visual inspection hardening](production-readiness.md#visual-inspection-hardening).
- **Collection**:
  - Docker Compose: `docker compose logs -f app export-worker` (or ship container stdout via Fluent Bit / Vector / Promtail).
  - Kubernetes: standard container stdout/stderr log collectors parse JSON lines directly without multiline rules.

---

## Hash-Chained Audit Log & SIEM Export

Every security-relevant and mutating event (logins, grants, shares, revocations, versions, deletes, `HL-2` confirmations, token mints/replays, SCIM mutations, exports, and `artifact.inspected` metadata-only records for visual inspection) is recorded in the append-only `audit_log` table with a SHA-256 `prev_hash` chain and resolved `actor_email`.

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
