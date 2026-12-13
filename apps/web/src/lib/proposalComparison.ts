import { z } from 'zod';

/**
 * Local view of the bounded comparison metadata returned beside a proposal diff (Phase 3.3).
 *
 * The server owns this contract; the web deliberately keeps its own schema instead of widening
 * the shared API types so an older server simply hides the comparison instead of breaking the
 * review. Everything here is payload-bound metadata about the exact base and staged snapshots —
 * never live artifact content and never a capability grant.
 */

const capabilitySchema = z.enum(['downloads', 'storage', 'ai.complete', 'connectors']);
const runtimeApiSchema = z.enum(['storage', 'ai.complete', 'connectors.call', 'downloads']);

const runtimeUseSchema = z.object({
  api: runtimeApiSchema,
  capability: capabilitySchema,
  files: z.array(z.string().max(512)).max(12),
  total_files: z.number().int().nonnegative().optional(),
  files_truncated: z.boolean().optional(),
  confidence: z.literal('inferred'),
});

const connectorToolsSchema = z.object({
  base: z.array(z.string().max(200)).max(50),
  staged: z.array(z.string().max(200)).max(50),
  added: z.array(z.string().max(200)).max(50),
  removed: z.array(z.string().max(200)).max(50),
  declared: z.array(z.string().max(200)).max(50),
  undeclared_added: z.array(z.string().max(200)).max(50),
  uncertain: z.boolean(),
  truncated: z.boolean(),
});

const sourceFileSchema = z.object({
  file: z.string().max(512),
  status: z.enum(['added', 'removed', 'modified', 'unchanged']),
});

export const proposalComparisonSchema = z.object({
  source: z.object({
    base: z.object({ version: z.number().int(), content_sha256: z.string(), bytes: z.number().int() }),
    staged: z.object({ version: z.number().int(), content_sha256: z.string(), bytes: z.number().int() }),
    additions: z.number().int(),
    deletions: z.number().int(),
    changed: z.boolean(),
    files: z.array(sourceFileSchema).max(100),
    file_totals: z.object({
      modified: z.number().int().nonnegative(), added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(), unchanged: z.number().int().nonnegative(),
    }).optional(),
    files_truncated: z.boolean(),
  }),
  inferred: z.object({
    base_only: z.array(runtimeUseSchema).max(4),
    staged_only: z.array(runtimeUseSchema).max(4),
    unchanged: z.array(runtimeUseSchema).max(4),
    connector_tools: connectorToolsSchema,
    truncated: z.boolean(),
    note: z.string(),
  }),
  inherited: z.object({
    capabilities: z.array(capabilitySchema),
    connector_tools: z.array(z.string().max(200)).max(50),
    grants: z.literal('inherited'),
    public_link: z.boolean(),
    changes_access: z.literal(false),
  }),
  live: z.object({
    version: z.number().int(),
    base_is_live: z.boolean(),
    updated_at: z.number().int(),
    refresh: z.object({
      state: z.enum(['no_schedule', 'not_run', 'ok', 'error', 'paused', 'disabled']),
      last_run_at: z.number().int().nullable(),
      last_success_at: z.number().int().nullable(),
      next_run_at: z.number().int().nullable(),
    }),
  }),
});

export type ProposalComparison = z.infer<typeof proposalComparisonSchema>;
export type InferredRuntimeUse = z.infer<typeof runtimeUseSchema>;
export type InferredConnectorTools = z.infer<typeof connectorToolsSchema>;
export type ProposalSourceFile = z.infer<typeof sourceFileSchema>;
export type ProposalLiveRefresh = ProposalComparison['live']['refresh'];

/** Read `comparison` from a diff response, or null when the server did not send one. */
export function readProposalComparison(result: unknown): ProposalComparison | null {
  const parsed = z.object({ comparison: proposalComparisonSchema }).safeParse(result);
  return parsed.success ? parsed.data.comparison : null;
}

/** Short digest for a frame caption; the full hash still travels in the descriptor. */
export function shortDigest(hash: string | null | undefined): string {
  if (typeof hash !== 'string' || hash.length < 12) return 'unknown digest';
  return hash.slice(0, 12);
}

/** Human label for an inferred runtime API (not a declaration). */
export function runtimeApiLabel(api: InferredRuntimeUse['api']): string {
  switch (api) {
    case 'storage':
      return 'window.curio.storage';
    case 'ai.complete':
      return 'window.curio.ai.complete';
    case 'connectors.call':
      return 'window.curio.connectors.call';
    case 'downloads':
      return 'window.curio.download';
  }
}

/** Human label for the safe live-refresh state (no connector names, values or errors). */
export function refreshStateLabel(state: ProposalLiveRefresh['state']): string {
  switch (state) {
    case 'no_schedule':
      return 'No refresh schedule: live data is not refreshed automatically.';
    case 'not_run':
      return 'Refresh configured; it has not run yet.';
    case 'ok':
      return 'Refresh configured; the last run succeeded.';
    case 'error':
      return 'Refresh configured; the last run failed and a retry is scheduled.';
    case 'paused':
      return 'Refresh paused after failures; no automatic run is scheduled.';
    case 'disabled':
      return 'Refresh configured but disabled; no automatic run is scheduled.';
  }
}

/** One-line label for a changed source file. */
export function sourceFileLabel(file: ProposalSourceFile): string {
  switch (file.status) {
    case 'added':
      return 'added';
    case 'removed':
      return 'removed';
    case 'modified':
      return 'modified';
    case 'unchanged':
      return 'unchanged';
  }
}
