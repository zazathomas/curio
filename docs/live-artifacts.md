# Building Live Artifacts & Living Dashboards

Curio lets you build **live-updating dashboards and interactive apps** where fresh data streams into an already-mounted sandboxed iframe **without reloading the page, losing filters/scroll state, or exhausting version limits**.

## Table of Contents

- [1. How Live Artifacts Work](#1-how-live-artifacts-work)
- [2. Prerequisites & Operator Settings](#2-prerequisites--operator-settings)
- [3. Method 1 — Zero-Reload Live Dashboard via Shared Storage (Recommended)](#3-method-1--zero-reload-live-dashboard-via-shared-storage-recommended)
  - [3.1 Write the React Artifact (`window.curio.storage.onChange`)](#31-write-the-react-artifact-windowcuriostorageonchange)
  - [3.2 Publish with Shared Storage Enabled](#32-publish-with-shared-storage-enabled)
  - [3.3 Feed Data Automatically via a Scheduled MCP Connector](#33-feed-data-automatically-via-a-scheduled-mcp-connector)
  - [3.4 Or Push Data from Any Agent or Cron Script](#34-or-push-data-from-any-agent-or-cron-script)
- [4. Method 2 — Snapshot-Based `bundle_file` Refresh](#4-method-2--snapshot-based-bundle_file-refresh)
- [5. Resilience, Multi-Replica Safety & Security](#5-resilience-multi-replica-safety--security)
- [6. Troubleshooting](#6-troubleshooting)

---

## 1. How Live Artifacts Work

Curio separates **UI code** from **live data**:

```text
Upstream MCP Connector / Agent / Script
        │
        ▼  writes JSON to shared KV key (or bundle_file)
   Curio Server ──► Broker (in-process + Postgres LISTEN/NOTIFY across pods)
        │
        ▼  SSE event: `storage_updated` (metadata only — never raw values)
   Browser Parent Frame ──► MessageChannel port (`curio:storage:updated`)
        │
        ▼  invokes `window.curio.storage.onChange(cb)`
   Mounted Sandboxed Iframe ──► calls `window.curio.storage.get(key)` and re-renders in place
```

Because the iframe stays mounted:
- Active filters, selected tabs, chart zoom, and scroll position are preserved across updates.
- Viewer storage consent (`(browser, slug, version)`) is granted once and never re-prompted on data refreshes.
- Artifact version history stays clean (only code changes mint new versions).

---

## 2. Prerequisites & Operator Settings

Enable the required capabilities in environment variables or live in **Operator (`/admin`) → Policies**:

| Setting | Default | Description |
|---|---|---|
| `CAP_STORAGE` | `false` | Enables `window.curio.storage.*` KV persistence for artifacts. |
| `CAP_CONNECTORS` | `false` | Enables operator-registered upstream MCP connectors and scheduled refreshes. |
| `MAX_STORAGE_VALUE_BYTES` | `262144` (256 KiB) | Maximum byte size per stored KV value (configurable `1 KiB`–`1 MiB` via env, Operator policy, or Helm). |
| `MAX_STORAGE_BYTES` | `5242880` (5 MiB) | Total KV storage quota per artifact namespace. |
| `REFRESH_MIN_INTERVAL_SECONDS` | `60` | Minimum allowed scheduled refresh interval. |
| `REFRESH_SCHEDULER_ENABLED` | `true` | Runs the background refresh scheduler loop. |

---

## 3. Method 1 — Zero-Reload Live Dashboard via Shared Storage (Recommended)

### 3.1 Write the React Artifact (`window.curio.storage.onChange`)

Create an `application/vnd.curio.react` artifact that reads its initial data with `window.curio.storage.get(key)` and subscribes to live updates with `window.curio.storage.onChange(cb)` (which returns an unsubscribe function):

```tsx
import { useEffect, useState } from 'react';
import { Badge, Card, CardContent, CardHeader, CardTitle, StatCard } from '@curio/ui';

interface MetricsSnapshot {
  activeUsers: number;
  requestsPerSec: number;
  errorRate: string;
  updatedAt: string;
}

export default function App() {
  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [filter, setFilter] = useState('all'); // Preserved across live refreshes!

  useEffect(() => {
    let active = true;
    const load = async () => {
      const value = (await window.curio.storage.get('metrics')) as MetricsSnapshot | null;
      if (active && value) setMetrics(value);
    };
    void load();

    // Fires whenever a scheduled refresh or agent updates 'metrics' (zero iframe reload).
    const unsubscribe = window.curio.storage.onChange(({ key }) => {
      if (key === 'metrics') void load();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return (
    <div className="space-y-4 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">Service Health</h1>
        <Badge variant="success">Live</Badge>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Active Users" value={metrics?.activeUsers ?? '—'} />
        <StatCard label="Req / sec" value={metrics?.requestsPerSec ?? '—'} />
        <StatCard label="Error Rate" value={metrics?.errorRate ?? '—'} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Local UI State Check (filter: {filter})</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center gap-2 text-xs">
          <button type="button" onClick={() => setFilter('prod')} className="rounded border px-2 py-1">
            Filter: prod
          </button>
          <span className="text-neutral-500">
            Last snapshot: {metrics?.updatedAt ?? 'Waiting for first refresh…'}
          </span>
        </CardContent>
      </Card>
    </div>
  );
}
```

*(You can also listen via standard DOM events: `window.addEventListener('curio:storage:updated', (e) => ...)` where `e.detail` is `{ key, updated_at }`.)*

### 3.2 Publish with Shared Storage Enabled

Declare `capabilities: ["storage"]` and `storage_mode: "shared"` (required so all viewers read the same live dataset):

**Via MCP (`curio_create`):**
```json
{
  "title": "Service Health Dashboard",
  "type": "application/vnd.curio.react",
  "capabilities": ["storage"],
  "storage_mode": "shared",
  "content": "...App.tsx..."
}
```

**Via REST:**
```bash
curl -X POST http://localhost:3000/api/v1/artifacts \
  -H "Authorization: Bearer ${CURIO_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Service Health Dashboard",
    "type": "application/vnd.curio.react",
    "capabilities": ["storage"],
    "storage_mode": "shared",
    "content": "..."
  }'
```

### 3.3 Feed Data Automatically via a Scheduled MCP Connector

1. **Register a read-only connector** in **Operator (`/admin`) → MCP connectors**:
   - Name (e.g. `prometheus`), Streamable HTTP URL, auth (`none`, `bearer` env var, or `forward_user_jwt`), and allowlisted tools.
   - Click **Probe tools** — scheduled refreshes only accept tools whose MCP annotation explicitly sets `readOnlyHint: true`.
2. **Attach a refresh schedule** to your artifact (`PUT /api/v1/artifacts/<slug>/refresh`):

```bash
curl -X PUT http://localhost:3000/api/v1/artifacts/<slug>/refresh \
  -H "Authorization: Bearer ${CURIO_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "connector_tool": "prometheus/get_service_metrics",
    "args": { "env": "prod" },
    "target_kind": "storage_key",
    "target_key": "metrics",
    "interval_seconds": 60,
    "enabled": true
  }'
```

3. **Trigger an immediate refresh** anytime from the artifact top bar (**Refresh now**) or via `POST /api/v1/artifacts/<slug>/refresh/run` (rate-limited to once per 15 seconds per artifact).

### 3.4 Or Push Data from Any Agent or Cron Script

If you don't need an upstream MCP connector, any agent (with the opt-in `curio:storage_write` scope) or external script can push fresh JSON straight into shared storage:

**Via MCP (`curio_storage_write`):**
```json
{
  "artifact": "<slug>",
  "key": "metrics",
  "value": {
    "activeUsers": 1284,
    "requestsPerSec": 412,
    "errorRate": "0.08%",
    "updatedAt": "2026-12-02T10:00:00Z"
  }
}
```

**Via REST:**
```bash
curl -X PUT http://localhost:3000/api/v1/artifacts/<slug>/storage/metrics \
  -H "Authorization: Bearer ${CURIO_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"value": {"activeUsers": 1284, "requestsPerSec": 412, "errorRate": "0.08%", "updatedAt": "2026-12-02T10:00:00Z"}}'
```

---

## 4. Method 2 — Snapshot-Based `bundle_file` Refresh

If you want each refresh captured as a diffable file inside a multi-file HTML/React bundle (for example `data.json` imported by `App.tsx`):

```bash
curl -X PUT http://localhost:3000/api/v1/artifacts/<slug>/refresh \
  -H "Authorization: Bearer ${CURIO_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "connector_tool": "prometheus/get_service_metrics",
    "target_kind": "bundle_file",
    "target_key": "data.json",
    "interval_seconds": 300,
    "enabled": true
  }'
```

- **Rolling version pruning**: When the artifact reaches its version cap (default `5`, max `20`), scheduled `bundle_file` refreshes automatically prune the oldest `'Data refresh...'` version before committing the new one, so scheduled dashboards run indefinitely without hitting `422 version_limit_reached`.
- **Stale-while-revalidate**: Open viewers keep the previous render visible while fetching the updated version (no `"Loading sandbox…"` flash).
- **Proposal lock compatibility**: Scheduled refreshes bypass `agent_proposal_lock` (because the owner explicitly authorized the read-only schedule).

---

## 5. Resilience, Multi-Replica Safety & Security

- **Fail-closed `readOnlyHint: true` guard**: Curio refuses to schedule any connector tool that does not explicitly advertise `annotations.readOnlyHint === true`.
- **Multi-replica Postgres lease claiming**: In multi-pod Kubernetes deployments, `claimDueRefreshSchedules()` uses `SELECT ... FOR UPDATE SKIP LOCKED` to atomically claim due schedules and advance `next_run_at`, preventing duplicate upstream calls.
- **Cross-pod SSE fanout**: On Postgres, `Broker` uses `LISTEN/NOTIFY` (`curio_events`) with per-pod UUID deduplication so `storage_updated`, `refresh_status`, and `version_updated` reach open browsers regardless of which replica ran the refresh.
- **Exponential backoff with jitter & circuit breaker**:
  - Successful runs add small jitter (`0–10%`) to avoid thundering herds.
  - Transient failures back off exponentially (`min(interval * 2^failures, 3600s)` ± 20% jitter).
  - After **10 consecutive failures** (or a permanent `403`/`422` error), the schedule pauses with `last_status: "paused_error"` and stops hammering the upstream server. Clicking **Refresh now** acts as a half-open probe and automatically re-enables the schedule on success.
- **Zero leakage**: SSE events carry metadata only (`key`, `updated_at`, `status`) — never payload values. Anonymous public-link visitors never receive storage, `storage_updated`, or `refresh_status` events.

---

## 6. Troubleshooting

| Symptom / Error | Cause & Fix |
|---|---|
| `422 storage_mode_incompatible` | `storage_key` refreshes require `storage_mode: "shared"` (not `"personal"`). Recreate or update the artifact with `storage_mode: "shared"`. |
| `413 storage_quota_exceeded` | Payload exceeded `MAX_STORAGE_VALUE_BYTES` (default 256 KiB). Trim the connector output or raise `MAX_STORAGE_VALUE_BYTES` (up to 1 MiB) in **Operator → Policies**. |
| `REFRESH PAUSED` / `paused_error` | Circuit breaker tripped after 10 consecutive failures or a `403`/`422` error. Fix the upstream connector/credentials and click **Refresh now** to verify and re-enable. |
| Viewer doesn't see live updates | Ensure the viewer is signed in and clicked **Allow** on the storage consent prompt once; confirm the artifact subscribes via `window.curio.storage.onChange(...)`. |
