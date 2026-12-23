/**
 * Shared MCP contracts: the dependency bundle, tool result envelope and the per-call context
 * every grouped tool handler receives. These types are the seam between the `/mcp` route,
 * the registry, resources and the tool handlers.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CurioTool } from '@curio/shared';
import type { Actor } from '../../context.js';
import type { AppConfig } from '../../config.js';
import type { Repo } from '../../db/repo.js';
import type { ArtifactService } from '../../services/artifacts.js';
import type { SharingService } from '../../services/sharing.js';
import type { CommentService } from '../../services/comments.js';
import type { ConfirmationService } from '../../services/confirmations.js';
import type { PolicyService } from '../../services/policy.js';
import type { Broker } from '../../services/broker.js';
import type { StorageService } from '../../services/storage.js';
import type { PendingEditService } from '../../services/pendingEdits.js';
import type { ExportService } from '../../services/export.js';
import type { ProposalService } from '../../services/proposals.js';
import type { BrowserCheckService } from '../../services/browserChecks.js';
import type { HandoffService } from '../../services/handoff.js';
import type { InspectionService } from '../../services/inspection.js';
import type { Logger } from '../../logger.js';
import { CURIO_VERSION } from '../../version.js';

/** Server identity reported on `initialize` (legacy) and `server/discover` (modern). */
export const MCP_SERVER_INFO = { name: 'curio', version: CURIO_VERSION } as const;

export interface McpDeps {
  config: AppConfig;
  repo: Repo;
  policy: PolicyService;
  artifacts: ArtifactService;
  sharing: SharingService;
  comments: CommentService;
  confirmations: ConfirmationService;
  broker: Broker;
  storage: StorageService;
  pendingEdits: PendingEditService;
  exports: ExportService;
  /** M24 staged edit proposals. */
  proposals: ProposalService;
  /** Version-specific browser checks surfaced through `curio_get include_checks`. */
  checks: BrowserCheckService;
  /** Opt-in offline visual inspection (`curio_inspect`) and authorized summaries. */
  inspection: InspectionService;
  /** Compact `curio://{slug}/handoff` metadata projection for agents. */
  handoff: HandoffService;
  logger: Logger;
}

/** One text content block emitted by legacy/structured tools. */
export interface McpTextContent {
  type: 'text';
  text: string;
}

/** One native MCP image block (base64 data, bounded by the inspection contract). */
export interface McpImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export type McpContentBlock = McpTextContent | McpImageContent;

/** Unified tool result envelope: dispatch/handlers may return text or mixed text/image blocks. */
export type McpToolResult = CallToolResult & { content: McpContentBlock[] };

/** Text-only result shape for helpers and legacy/Apps projections that require text blocks. */
export type McpTextToolResult = CallToolResult & { content: McpTextContent[] };

export type McpToolName = CurioTool;

/**
 * Everything a tool handler may use. `actor` is the live session actor (mutated in place when
 * an OAuth access token rotates, so audit rows keep pointing at the current token row);
 * `clientName` and `appHost` are resolved per request from the negotiated MCP session.
 */
export interface ToolContext {
  deps: McpDeps;
  actor: Actor;
  /** Server-negotiated client name recorded on mutations (LC-6). */
  clientName: string;
  /** SEP-1865: the host negotiated the MCP Apps UI extension. */
  appHost: boolean;
  /** JSON-RPC request id, used to size byte-bounded responses exactly. */
  requestId: string | number;
  /** True on the 2026-07-28 era, whose wire result adds `resultType` and `_meta` serverInfo. */
  modern?: boolean | undefined;
}

export type ToolHandler = (ctx: ToolContext, args: Record<string, unknown>) => Promise<McpToolResult>;

export interface BuiltServer {
  server: Server;
  /** Unsubscribe every resource subscription (session closed). */
  dispose: () => void;
}
