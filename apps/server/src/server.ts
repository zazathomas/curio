/**
 * HTTP + WebSocket server factory.
 *
 * `createApp` builds the Hono app; this module attaches the collaboration WebSocket endpoint
 * to a Node HTTP server so production, the e2e harness, and the test suite all exercise the
 * same upgrade path.
 */

import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { CurioApp } from './index.js';
import { attachCollabWebSocket } from './routes/ws.js';

export function createCurioServer(curio: CurioApp): Server {
  const server = createServer(getRequestListener(curio.app.fetch));
  attachCollabWebSocket(server, {
    config: curio.deps.config,
    auth: curio.deps.auth,
    identityPlugin: curio.deps.identityPlugin,
    identity: curio.deps.identity,
    policy: curio.deps.policy,
    repo: curio.deps.repo,
    collab: curio.deps.collab,
    logger: curio.deps.logger,
  });
  return server;
}
