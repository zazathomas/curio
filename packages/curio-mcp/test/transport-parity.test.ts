/**
 * One parity suite, run twice: against the real Streamable HTTP endpoint and against the
 * spawned `curio-mcp` stdio connector. Both peers must pass initialize, create/patch/read,
 * notifications, inline approve/deny, elicitation timeout, the allowlist fallback,
 * cancellation, reconnect, and concurrent calls (see `transport-harness.ts`).
 */

import { defineTransportParitySuite, HttpParityClient, StdioParityClient } from './transport-harness.js';

defineTransportParitySuite({
  label: 'Streamable HTTP',
  createClient: (server) => new HttpParityClient(server),
});

defineTransportParitySuite({
  label: 'stdio connector',
  createClient: (server) => new StdioParityClient(server),
});
