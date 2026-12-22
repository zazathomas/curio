/**
 * One parity suite, run twice: against the real Streamable HTTP endpoint and against the
 * spawned `curio-mcp` stdio connector. Both peers must pass initialize, create/patch/read,
 * notifications, inline approve/deny, elicitation timeout, the allowlist fallback,
 * cancellation, reconnect, and concurrent calls (see `transport-harness.ts`).
 *
 * A second suite drives the official MCP v2 client over both transports on the 2026-07-28
 * era: auto negotiation and pin, tools, resources, inline `input_required` approval and
 * denial, listen + update + revoke, cancellation, 20 parallel calls with 3 listens open,
 * cancel during listen, and the 401 refresh retry.
 */

import {
  defineModernTransportParitySuite,
  defineTransportParitySuite,
  HttpParityClient,
  modernHttpAdapter,
  modernStdioAdapter,
  StdioParityClient,
} from './transport-harness.js';

defineTransportParitySuite({
  label: 'Streamable HTTP',
  createClient: (server) => new HttpParityClient(server),
});

defineTransportParitySuite({
  label: 'stdio connector',
  createClient: (server) => new StdioParityClient(server),
});

defineModernTransportParitySuite({
  label: 'Streamable HTTP',
  transport: modernHttpAdapter,
});

defineModernTransportParitySuite({
  label: 'stdio connector',
  transport: modernStdioAdapter,
});
