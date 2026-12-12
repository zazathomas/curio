/**
 * Proposal comparison metadata (Phase 3.3): a bounded, payload-bound description of what a
 * proposal changes, computed from the exact base version and the exact staged payload.
 *
 * The comparison never re-reads or substitutes the artifact's live content for a side. It adds
 * three independent layers beside the unified diff:
 * - inferred: literal `window.curio.*` runtime references and `curio.connectors.call("…")` tool
 *   names found in the two payloads. This is a heuristic over authored source, so every entry is
 *   labelled `inferred` and the client never presents it as a declaration.
 * - inherited: the declarations and grants a merged version inherits from the live artifact.
 *   Proposals carry no grants and cannot add, remove, or request permissions.
 * - live: the current version and hash as context only. It is never used as either frame.
 *
 * All reads are bounded: files and bytes scanned, file names listed, and connector tools kept
 * are capped so a very large bundle cannot turn a review into an unbounded transfer.
 */

import type { Capability } from '@curio/shared';
import type { Artifact, ArtifactVersion, Grant } from '../db/types.js';

/** Files scanned per side. */
export const MAX_COMPARISON_FILES = 200;
/** UTF-8 bytes scanned per file. */
export const MAX_COMPARISON_FILE_BYTES = 64 * 1024;
/** UTF-8 bytes scanned per side across all files. */
export const MAX_COMPARISON_TOTAL_BYTES = 512 * 1024;
/** Connector tool names kept per side. */
export const MAX_COMPARISON_CONNECTOR_TOOLS = 32;
/** Source file names kept per inferred runtime API. */
export const MAX_COMPARISON_API_FILES = 12;
/** Changed file entries listed per comparison. */
export const MAX_COMPARISON_CHANGED_FILES = 100;

export type InferredRuntimeApi = 'storage' | 'ai.complete' | 'connectors.call' | 'downloads';

/** One runtime API inferred from authored source, with the files that mention it. */
export interface InferredRuntimeUse {
  api: InferredRuntimeApi;
  /** The capability that must be declared for the API to exist at runtime. */
  capability: Capability;
  /** Bounded, sorted source file names that contain the literal reference. */
  files: string[];
  /** Always inferred: source heuristics cannot prove execution. */
  confidence: 'inferred';
}

/** Inferred connector tool references, compared across the two exact payloads. */
export interface InferredConnectorTools {
  base: string[];
  staged: string[];
  /** Referenced by the staged payload only. */
  added: string[];
  /** Referenced by the base payload only. */
  removed: string[];
  /** Declared on the live artifact (inherited across a merge). */
  declared: string[];
  /** Added references the artifact does not declare, so a merge would not grant them. */
  undeclared_added: string[];
  /** A `connectors.call` was found without a literal tool argument (or with a truncated scan). */
  uncertain: boolean;
  truncated: boolean;
}

export interface ProposalComparisonSourceFile {
  file: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged';
}

export interface ProposalComparison {
  source: {
    base: { version: number; content_sha256: string; bytes: number };
    staged: { version: number; content_sha256: string; bytes: number };
    additions: number;
    deletions: number;
    changed: boolean;
    files: ProposalComparisonSourceFile[];
    files_truncated: boolean;
  };
  inferred: {
    /** Referenced by the base only (removed by the proposal). */
    base_only: InferredRuntimeUse[];
    /** Referenced by the staged payload only (new in the proposal). */
    staged_only: InferredRuntimeUse[];
    /** Referenced by both exact payloads. */
    unchanged: InferredRuntimeUse[];
    connector_tools: InferredConnectorTools;
    /** True when any scan hit a bound; the lists above are then partial. */
    truncated: boolean;
    note: string;
  };
  inherited: {
    capabilities: Capability[];
    connector_tools: string[];
    grants: { active: number; pending: number; public: boolean };
    /** Always false: a proposal cannot change grants. */
    changes_access: false;
  };
  live: {
    version: number;
    content_sha256: string | null;
    base_is_live: boolean;
    updated_at: number;
  };
}

export interface ProposalComparisonInput {
  base: ArtifactVersion;
  staged: ArtifactVersion;
  live: Pick<
    Artifact,
    'currentVersion' | 'updatedAt' | 'public' | 'capabilities' | 'connectorTools'
  >;
  liveContentSha256: string | null;
  grants: Pick<Grant, 'status'>[];
  additions: number;
  deletions: number;
}

const RUNTIME_APIS: readonly {
  api: InferredRuntimeApi;
  capability: Capability;
  pattern: RegExp;
}[] = [
  { api: 'storage', capability: 'storage', pattern: /\bcurio\s*\.\s*storage\b/g },
  { api: 'ai.complete', capability: 'ai.complete', pattern: /\bcurio\s*\.\s*ai\s*\.\s*complete\b/g },
  { api: 'connectors.call', capability: 'connectors', pattern: /\bcurio\s*\.\s*connectors\s*\.\s*call\b/g },
  { api: 'downloads', capability: 'downloads', pattern: /\bcurio\s*\.\s*download\b/g },
];

/** A quoted literal first argument to `curio.connectors.call(...)`. */
const CONNECTOR_TOOL_PATTERN =
  /\bcurio\s*\.\s*connectors\s*\.\s*call\s*\(\s*(['"`])([^'"`\r\n]{1,128})\1/g;
const CONNECTOR_CALL_PATTERN = /\bcurio\s*\.\s*connectors\s*\.\s*call\b/;

interface SideScan {
  uses: Map<InferredRuntimeApi, Set<string>>;
  connectorTools: Set<string>;
  connectorCall: boolean;
  truncated: boolean;
}

interface SourceEntry {
  file: string;
  text: string;
}

/** The bounded source entries of one exact payload: bundle files, or the single content body. */
function sourceEntries(version: ArtifactVersion): { entries: SourceEntry[]; totalBytes: number; truncated: boolean } {
  const entries: SourceEntry[] = [];
  const raw = version.files
    ? Object.entries(version.files).map(([file, text]) => ({ file, text }))
    : [{ file: 'content', text: version.content ?? '' }];
  let totalBytes = 0;
  let truncated = false;
  const ordered = raw.slice(0, MAX_COMPARISON_FILES).sort((left, right) => left.file.localeCompare(right.file));
  if (raw.length > MAX_COMPARISON_FILES) truncated = true;
  for (const entry of ordered) {
    const remaining = MAX_COMPARISON_TOTAL_BYTES - totalBytes;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const budget = Math.min(MAX_COMPARISON_FILE_BYTES, remaining);
    const bytes = Buffer.byteLength(entry.text, 'utf8');
    if (bytes <= budget) {
      entries.push(entry);
      totalBytes += bytes;
      continue;
    }
    entries.push({ file: entry.file, text: Buffer.from(entry.text, 'utf8').subarray(0, budget).toString('utf8') });
    totalBytes += budget;
    truncated = true;
  }
  return { entries, totalBytes, truncated };
}

function scanSide(version: ArtifactVersion): SideScan {
  const scan: SideScan = { uses: new Map(), connectorTools: new Set(), connectorCall: false, truncated: false };
  const source = sourceEntries(version);
  scan.truncated = source.truncated;
  for (const entry of source.entries) {
    for (const descriptor of RUNTIME_APIS) {
      descriptor.pattern.lastIndex = 0;
      if (!descriptor.pattern.test(entry.text)) continue;
      const files = scan.uses.get(descriptor.api) ?? new Set<string>();
      if (files.size < MAX_COMPARISON_API_FILES) files.add(entry.file);
      scan.uses.set(descriptor.api, files);
    }
    if (CONNECTOR_CALL_PATTERN.test(entry.text)) {
      scan.connectorCall = true;
      CONNECTOR_TOOL_PATTERN.lastIndex = 0;
      let match = CONNECTOR_TOOL_PATTERN.exec(entry.text);
      while (match !== null) {
        const tool = match[2]?.trim() ?? '';
        if (tool.length > 0 && scan.connectorTools.size < MAX_COMPARISON_CONNECTOR_TOOLS) {
          scan.connectorTools.add(tool);
        } else if (scan.connectorTools.size >= MAX_COMPARISON_CONNECTOR_TOOLS) {
          scan.truncated = true;
        }
        match = CONNECTOR_TOOL_PATTERN.exec(entry.text);
      }
    }
  }
  return scan;
}

function inferredUses(scan: SideScan): Map<InferredRuntimeApi, InferredRuntimeUse> {
  const uses = new Map<InferredRuntimeApi, InferredRuntimeUse>();
  for (const descriptor of RUNTIME_APIS) {
    const files = scan.uses.get(descriptor.api);
    if (!files || files.size === 0) continue;
    uses.set(descriptor.api, {
      api: descriptor.api,
      capability: descriptor.capability,
      files: [...files].sort(),
      confidence: 'inferred',
    });
  }
  return uses;
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function changedFiles(base: ArtifactVersion, staged: ArtifactVersion): {
  files: ProposalComparisonSourceFile[];
  truncated: boolean;
} {
  const files: ProposalComparisonSourceFile[] = [];
  const baseFiles = base.files;
  const stagedFiles = staged.files;
  const names = new Set<string>([
    ...(baseFiles ? Object.keys(baseFiles) : ['content']),
    ...(stagedFiles ? Object.keys(stagedFiles) : ['content']),
  ]);
  const ordered = [...names].sort();
  if (ordered.length > MAX_COMPARISON_CHANGED_FILES) {
    return {
      files: ordered.slice(0, MAX_COMPARISON_CHANGED_FILES).map((file) => ({
        file,
        status: statusOfFile(base, staged, file),
      })),
      truncated: true,
    };
  }
  for (const file of ordered) {
    files.push({ file, status: statusOfFile(base, staged, file) });
  }
  return { files, truncated: false };
}

function statusOfFile(base: ArtifactVersion, staged: ArtifactVersion, file: string): ProposalComparisonSourceFile['status'] {
  const inBase = base.files ? Object.hasOwn(base.files, file) : file === 'content';
  const inStaged = staged.files ? Object.hasOwn(staged.files, file) : file === 'content';
  if (inBase && !inStaged) return 'removed';
  if (!inBase && inStaged) return 'added';
  if (inBase && inStaged) {
    const before = base.files ? base.files[file] : (base.content ?? '');
    const after = staged.files ? staged.files[file] : (staged.content ?? '');
    if (before === undefined || after === undefined) return 'modified';
    return before === after ? 'unchanged' : 'modified';
  }
  return 'modified';
}

function grantsSummary(grants: Pick<Grant, 'status'>[], publicLink: boolean): ProposalComparison['inherited']['grants'] {
  let active = 0;
  let pending = 0;
  for (const grant of grants) {
    if (grant.status === 'active') active += 1;
    else if (grant.status === 'pending') pending += 1;
  }
  return { active, pending, public: publicLink };
}

/**
 * Build the bounded comparison metadata. Every input is already authorized and exact; this
 * function performs no I/O and never reaches for the live payload of either side.
 */
export function buildProposalComparison(input: ProposalComparisonInput): ProposalComparison {
  const baseScan = scanSide(input.base);
  const stagedScan = scanSide(input.staged);
  const baseUses = inferredUses(baseScan);
  const stagedUses = inferredUses(stagedScan);
  const stagedOnly: InferredRuntimeUse[] = [];
  const unchanged: InferredRuntimeUse[] = [];
  const baseOnly: InferredRuntimeUse[] = [];
  for (const [api, use] of stagedUses) {
    if (baseUses.has(api)) unchanged.push(use);
    else stagedOnly.push(use);
  }
  for (const [api, use] of baseUses) {
    if (!stagedUses.has(api)) baseOnly.push(use);
  }
  const sortUses = (uses: InferredRuntimeUse[]): InferredRuntimeUse[] =>
    uses.sort((left, right) => left.api.localeCompare(right.api));
  const baseTools = sorted(baseScan.connectorTools);
  const stagedTools = sorted(stagedScan.connectorTools);
  const addedTools = stagedTools.filter((tool) => !baseTools.includes(tool));
  const declaredTools = sorted(new Set(input.live.connectorTools));
  const changed = changedFiles(input.base, input.staged);
  return {
    source: {
      base: { version: input.base.version, content_sha256: input.base.contentSha256, bytes: input.base.byteSize },
      staged: { version: input.staged.version, content_sha256: input.staged.contentSha256, bytes: input.staged.byteSize },
      additions: input.additions,
      deletions: input.deletions,
      changed: input.base.contentSha256 !== input.staged.contentSha256,
      files: changed.files,
      files_truncated: changed.truncated,
    },
    inferred: {
      base_only: sortUses(baseOnly),
      staged_only: sortUses(stagedOnly),
      unchanged: sortUses(unchanged),
      connector_tools: {
        base: baseTools,
        staged: stagedTools,
        added: addedTools,
        removed: baseTools.filter((tool) => !stagedTools.includes(tool)),
        declared: declaredTools,
        undeclared_added: addedTools.filter((tool) => !declaredTools.includes(tool)),
        uncertain:
          baseScan.truncated ||
          stagedScan.truncated ||
          (baseScan.connectorCall && baseTools.length === 0) ||
          (stagedScan.connectorCall && stagedTools.length === 0),
        truncated: baseScan.truncated || stagedScan.truncated,
      },
      truncated: baseScan.truncated || stagedScan.truncated,
      note:
        'Inferred from literal window.curio references in the exact source, not from execution or declarations. Comments, strings, aliases and dynamic tool names can make this incomplete; the inherited declarations below are authoritative.',
    },
    inherited: {
      capabilities: [...input.live.capabilities],
      connector_tools: declaredTools,
      grants: grantsSummary(input.grants, input.live.public),
      changes_access: false,
    },
    live: {
      version: input.live.currentVersion,
      content_sha256: input.liveContentSha256,
      base_is_live: input.base.version === input.live.currentVersion,
      updated_at: input.live.updatedAt,
    },
  };
}
