/**
 * Artifact lifecycle service (LC-1..LC-5, CM-1..CM-6, VS-1..VS-3).
 *
 * Both REST routes and MCP tool handlers call these functions (AI-8); no validation,
 * authorization, or writes are duplicated in route handlers.
 */

import { createHash } from 'node:crypto';
import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  applyPatches,
  artifactKindLabel,
  CODE_LANGUAGES,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
  diffTargets,
  extensionForMime,
  generateSlug,
  hasRole,
  isBundleCapable,
  isValidSlug,
  maxRole,
  MIME,
  MISSING_PARENT_VERSION,
  boardDocumentSchema,
  mergeBoardDocuments,
  validateExcalidraw,
  validateBundle,
  validateBundlePath,
  validateTextEncoding,
  utf8ByteSize,
  type Capability,
  type CreateArtifactInput,
  type ListQuery,
  type PatchArtifactInput,
  type Role,
  type UpdateArtifactInput,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactAsset, ArtifactVersion } from '../db/types.js';
import { decodeCursor, type ArtifactSummaryRow, type Repo, type VersionCommitHook } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import {
  ServiceError,
  accessDenied,
  capabilityBlocked,
  invalidRequest,
  notFound,
  payloadTooLarge,
  unprocessable,
  versionConflict,
} from './errors.js';
import type { PolicyService, PolicyValues } from './policy.js';
import { resolveAccess, assertCan, folderRoleMap, groupIdsForActor, loadVersion, loadVersionMetadata, type Access } from './sharing.js';
import { sanitizeSvg, validateSvgWellFormedness } from './sanitize.js';
import { describeFindings, scanForSecrets, type SecretFinding, type SecretScanMode } from './secretScan.js';
import { transpile } from './transpile.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { aggregateReactions, type ReactionView } from './reactions.js';
import type { AssetStore } from './assetStore.js';
import { toAgentRunView } from './comments.js';
import { IdempotencyService } from './idempotency.js';

export interface ArtifactServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  logger: Logger;
  /** Public origin used to build canonical URLs returned to agents. */
  baseUrl: string;
  /** Publish-time secret scanning policy (CM-8); defaults to `off` for direct construction. */
  secretScan?: { mode: SecretScanMode } | undefined;
  /** Optional asset blob store for cleanup on permanent artifact purge. */
  assetStore?: AssetStore | undefined;
}

/** `SECRET_SCAN_MODE=warn` findings or publish-time notices (e.g. HTML external CDN URLs). */
export type PublishWarning = SecretFinding | string;

export interface CreateResult {
  slug: string;
  url: string;
  version: number;
  capabilities: Capability[];
  resource_uri: string;
  title: string;
  type: string;
  sanitized: boolean;
  transpiled: boolean;
  /** Optional non-fatal publish notice (e.g. unrecognized code language). */
  note?: string;
  /** `SECRET_SCAN_MODE=warn` findings and/or publish-time warnings (e.g. external CDN URLs in HTML). */
  warnings?: PublishWarning[];
}

/** Fields added to a write result when the action was queued for human approval (HL-2). */
export interface PendingCapabilityFields {
  pending_confirmation?: true;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  expires_at?: number;
}

export type ForkResult = CreateResult & {
  forked_from: string;
  forked_from_slug: string;
  forked_from_version: number;
};

export interface UpdateResult extends CreateResult, PendingCapabilityFields, ProposalRoutedFields {
  change_note: string | null;
  /** Set when an update or restore matched the current version and was short-circuited. */
  no_op?: boolean;
}

export interface PatchResult extends CreateResult, PendingCapabilityFields, ProposalRoutedFields {
  applied_hunks: number;
  change_note: string | null;
  /** Set when a patch matched the current version and was short-circuited. */
  no_op?: boolean;
  /** Set by a metadata-only PATCH: no version was minted and `version` is unchanged. */
  metadata_updated?: true;
  /** Echoed for metadata-only PATCHes. */
  description?: string | null;
  icon?: string | null;
}

/**
 * M24 `agent_proposal_lock`: instead of committing a version, the write is staged as a
 * reviewable proposal and the caller gets back where to review it.
 */
export interface ProposalRoutedFields {
  status?: 'proposal_created';
  proposal_id?: string;
  proposal_url?: string;
  base_version?: number;
}

/** The candidate payload a locked artifact hands to the proposal router. */
export interface ProposalCandidate {
  content: string | null;
  files: Record<string, string> | null;
  /** Version the change was authored against. */
  baseVersion: number;
  title?: string | undefined;
  changeNote?: string | null | undefined;
  change_note?: string | undefined;
  source: 'update' | 'patch';
}

export type ProposalRouter = (
  actor: Actor,
  artifact: Artifact,
  candidate: ProposalCandidate,
) => Promise<{ proposalId: string; baseVersion: number }>;

/**
 * RT-5 / HL-2: adding a privileged capability to an artifact other people can already
 * reach needs a human confirmation. The service hands the queued write to this callback
 * and returns the pending decision instead of committing a new version.
 */
export interface CapabilityGateRequest {
  action: 'update' | 'patch';
  artifact: Artifact;
  /** Capabilities not present on the artifact before this call. */
  added: Capability[];
  /** Full capability set the queued version would carry. */
  capabilities: Capability[];
  /** Full `connector_tools` set the queued version would carry (RT-7). */
  connectorTools?: string[];
  /** Connector tools this change adds, for the exact privilege delta shown at approval. */
  addedConnectorTools?: string[];
  /** Version payload the executor replays after approval. */
  payload: Record<string, unknown>;
}

/** RT-5: capabilities whose addition to an already-shared artifact needs a human confirmation. */
const PRIVILEGED_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'storage',
  'ai.complete',
  'connectors',
]);

export type CapabilityGate = (
  actor: Actor,
  request: CapabilityGateRequest,
) => Promise<{ id: string; confirmation_url: string; code: string; expires_at: number } | null>;

export interface WriteOptions {
  /** Set only by the HL-2 executor replaying an approved capability change. */
  skipCapabilityGate?: boolean;
  /** Set by automated writers (e.g. scheduled refreshes) to bypass agent_proposal_lock. */
  skipProposalLock?: boolean;
  /** When at the version cap, prune the oldest data-refresh version before committing. */
  pruneOldestDataRefresh?: boolean;
  /**
   * Hooks into the version-commit transaction (proposal merge retries). They run inside the same
   * transaction as the version row, under the artifact row lock, so a mutation that must stay in
   * step with the publish — a retry claim, a proposal resolution — commits or rolls back with it.
   */
  versionCommit?: VersionCommitHook;
}

/** A committed version mirrored into an active collaboration room (ED-3). */
export interface CommittedVersionPayload {
  content: string | null;
  files: Record<string, string> | null;
}

/**
 * LC-3: every versioned write names the version it was authored against. REST and MCP
 * schemas require `parent_version`; this guard covers internal callers (refresh schedules,
 * confirmation replays, tests) that build the input themselves and must fail before any write.
 */
function assertParentVersion<T extends { parent_version?: number | undefined }>(
  input: T,
): asserts input is T & { parent_version: number } {
  if (input.parent_version === undefined) {
    throw new ServiceError(
      400,
      MISSING_PARENT_VERSION,
      'Provide parent_version: the version this change was authored against.',
    );
  }
}

export interface VersionPayload {
  title?: string | undefined;
  content?: string | null | undefined;
  files?: Record<string, string> | null | undefined;
  capabilities?: Capability[] | undefined;
  change_note?: string | undefined;
  language?: string | null | undefined;
}

interface PreparedPayload {
  content: string | null;
  files: Record<string, string> | null;
  compiledJs: string | null;
  contentSha256: string;
  byteSize: number;
  capabilities: Capability[];
  sanitized: boolean;
  transpiled: boolean;
  language: string | null;
  note?: string;
}

export interface ArtifactView {
  slug: string;
  url: string;
  resource_uri: string;
  id: string;
  title: string;
  type: string;
  icon: string | null;
  description: string | null;
  capabilities: Capability[];
  connector_tools: string[];
  storage_mode: 'shared' | 'personal' | null;
  public: boolean;
  public_notice_enabled: boolean;
  focus_mode_default: boolean;
  agent_share_lock: boolean;
  /** M24: agent edits are staged as proposals while this is on. */
  agent_proposal_lock: boolean;
  /** M27: discoverable as an organization template. */
  is_template: boolean;
  template_category: string | null;
  template_visibility: 'workspace' | 'shared';
  /** Retention hold state (CM-8): surfaced in the Inspect drawer (UI-UX U5). */
  legal_hold: boolean;
  folder_id: string | null;
  forked_from: string | null;
  forking_disabled: boolean;
  tags: string[];
  starred: boolean;
  /** Per-artifact configured version cap (null = default 10, ceiling 20). */
  max_versions: number | null;
  /** Active version cap applied to this artifact (1..20). */
  effective_max_versions: number;
  current_version: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  owned: boolean;
  role: string | null;
  version: VersionView | null;
  comments?: CommentView[];
}

export interface VersionView {
  version: number;
  title: string;
  type: string;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  content_sha256: string;
  byte_size: number;
  capabilities: Capability[];
  change_note: string | null;
  author_id: string | null;
  client: string;
  session_id: string | null;
  created_at: number;
}

const HOUR_MS = 60 * 60 * 1000;

function resolveArtifactExpiry(
  input: { expires_in_hours?: number | null | undefined; expires_at?: number | null | undefined },
  now: number,
): number | null {
  if (input.expires_at === null || input.expires_in_hours === null) return null;
  if (typeof input.expires_at === 'number') {
    if (input.expires_at <= now) {
      throw invalidRequest('expires_at must be a future timestamp.');
    }
    return input.expires_at;
  }
  if (typeof input.expires_in_hours === 'number') {
    return now + input.expires_in_hours * HOUR_MS;
  }
  return null;
}

export interface CommentView {
  id: string;
  author_email: string | null;
  author_label: string | null;
  author_via: string;
  agent_name: string | null;
  body: string;
  parent_id: string | null;
  version: number;
  sent_to_agent: boolean;
  created_at: number;
  resolved_at: number | null;
  anchor_kind: string | null;
  anchor: Record<string, unknown> | null;
  /** M25: allowlisted emoji reactions, aggregated per emoji. */
  reactions?: ReactionView[];
  /** M25: resolved `@mention` principals (metadata only). */
  mentions?: { principal_kind: 'email' | 'group'; principal: string }[];
}

export function versionView(version: ArtifactVersion): VersionView {
  return {
    version: version.version,
    title: version.title,
    type: version.type,
    language: version.language,
    content: version.content,
    files: version.files,
    content_sha256: version.contentSha256,
    byte_size: version.byteSize,
    capabilities: version.capabilities,
    change_note: version.changeNote,
    author_id: version.createdBy,
    client: version.createdVia,
    session_id: version.sessionId,
    created_at: version.createdAt,
  };
}

export function artifactUrl(baseUrl: string, slug: string): string {
  return `${baseUrl}/a/${slug}`;
}

export function resourceUri(slug: string): string {
  return `curio://${slug}`;
}

/** Canonical content hash: single content or a stable serialization of a bundle. */
export function contentSha256(content: string | null, files: Record<string, string> | null): string {
  const hash = createHash('sha256');
  if (files) {
    const keys = Object.keys(files).sort();
    hash.update('bundle\n');
    for (const key of keys) {
      hash.update(`${key}\n${files[key] ?? ''}\n`);
    }
  } else {
    hash.update('single\n');
    hash.update(content ?? '');
  }
  return hash.digest('hex');
}

/**
 * CM-5: JSON-submitted text goes through the same encoding gate as raw uploads. A string that
 * already contains U+FFFD, encodes to one (a lone surrogate), or carries a NUL byte is rejected
 * with the line/column of the first offense (AI-7). The shared validator owns the wording.
 */
export function assertValidText(text: string, label: string): void {
  const result = validateTextEncoding(new TextEncoder().encode(text));
  if (result.ok) return;
  throw unprocessable('encoding_invalid', result.message.replace(/^Content\b/, label), {
    line: result.line,
    column: result.column,
  });
}

/**
 * REST-8: every user-supplied metadata string on a write path (title, description, change
 * note, proposal summary) passes the encoding gate before anything is persisted or queued
 * for approval. Each entry is checked when it is a string; `undefined` (field omitted) and
 * `null` (field cleared) are skipped. The object key is the label named in the error.
 */
function assertValidMetadata(fields: Record<string, string | null | undefined>): void {
  for (const [label, value] of Object.entries(fields)) {
    if (typeof value === 'string') assertValidText(value, label);
  }
}

/** Cap on publish-time markup warnings per write so a large bundle cannot flood the response. */
const MAX_PUBLISH_WARNINGS = 20;

/** Bundle files scanned for active markup (inline scripts, handlers, SVG references, DTD entities). */
const MARKUP_FILE_RE = /\.(?:html?|xhtml|svg|xml)$/i;
/** `<script type>` values a browser executes; anything else (`application/json`, `importmap`, ...) is an inert data block. */
const EXECUTABLE_SCRIPT_TYPES = new Set([
  '',
  'module',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'text/jscript',
  'text/livescript',
]);
const SCRIPT_TAG_RE = /<script\b([^>]*)>/gi;
const SCRIPT_SRC_ATTR_RE = /\bsrc\s*=/i;
const SCRIPT_TYPE_ATTR_RE = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const TAG_RE = /<[a-zA-Z][^>]*>/g;
const HANDLER_ATTR_RE = /\s(on[a-z]+)\s*=/gi;
const SVG_REGION_RE = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi;
const SVG_HREF_ATTR_RE = /\b(xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const EXTERNAL_URL_RE = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const DOCTYPE_RE = /<!DOCTYPE\b[^>[]*(?:\[[^\]]*\])?[^>[]*>/gi;
const ENTITY_RE = /<!ENTITY\b/i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/** Highlight.js 11.11.1 grammar names and aliases + Curio CODE_LANGUAGES. */
const KNOWN_CODE_LANGUAGES = new Set<string>([
  ...CODE_LANGUAGES,
  '1c', 'abnf', 'accesslog', 'actionscript', 'ada', 'ado', 'adoc', 'ahk', 'angelscript', 'apache',
  'apacheconf', 'applescript', 'arcade', 'arduino', 'arm', 'armasm', 'as', 'asc', 'asciidoc',
  'aspectj', 'atom', 'autohotkey', 'autoit', 'avrasm', 'awk', 'axapta', 'bash', 'basic', 'bat',
  'batch', 'bf', 'bind', 'bnf', 'brainfuck', 'c', 'c#', 'c++', 'cal', 'capnp', 'capnproto', 'cc',
  'ceylon', 'cjs', 'clean', 'clj', 'clojure', 'clojure-repl', 'cls', 'cmake', 'cmake.in', 'cmd',
  'coffee', 'coffeescript', 'console', 'coq', 'cos', 'cpp', 'cr', 'craftcms', 'crm', 'crmsh',
  'crystal', 'cs', 'csharp', 'cson', 'csp', 'css', 'cts', 'cxx', 'd', 'dart', 'dcl', 'delphi',
  'desktop', 'dfm', 'diff', 'django', 'dns', 'do', 'docker', 'dockerfile', 'dos', 'dpr',
  'dsconfig', 'dst', 'dts', 'dust', 'ebnf', 'edn', 'elixir', 'elm', 'erb', 'erl', 'erlang',
  'erlang-repl', 'ex', 'excel', 'exs', 'f#', 'f90', 'f95', 'feature', 'fix', 'flix', 'fortran',
  'freedesktop', 'fs', 'fsharp', 'gams', 'gauss', 'gcode', 'gemspec', 'gherkin', 'glsl', 'gml',
  'gms', 'go', 'golang', 'golo', 'gql', 'gradle', 'graph', 'graphql', 'groovy', 'gss', 'gyp',
  'h', 'h++', 'haml', 'handlebars', 'haskell', 'haxe', 'hbs', 'hh', 'hpp', 'hs', 'hsp', 'html',
  'html.handlebars', 'html.hbs', 'htmlbars', 'http', 'https', 'hx', 'hxx', 'hy', 'hylang', 'i7',
  'iced', 'icl', 'inform7', 'ini', 'ino', 'instances', 'ipython', 'irb', 'irpf90', 'isbl', 'java',
  'javascript', 'jboss-cli', 'jinja', 'jldoctest', 'js', 'json', 'json5', 'jsonc', 'jsp', 'jsx',
  'julia', 'julia-repl', 'k', 'kdb', 'kotlin', 'kt', 'ktm', 'kts', 'ktx', 'lasso', 'lassoscript',
  'latex', 'ldif', 'leaf', 'less', 'lisp', 'livecodeserver', 'livescript', 'llvm', 'ls', 'lsl',
  'lua', 'm', 'mak', 'make', 'makefile', 'markdown', 'mathematica', 'matlab', 'maxima', 'md',
  'mel', 'mercury', 'mikrotik', 'mips', 'mipsasm', 'mizar', 'mjs', 'mk', 'mkd', 'mkdown', 'ml',
  'mm', 'mma', 'mojolicious', 'monkey', 'moo', 'moon', 'moonscript', 'mts', 'n1ql', 'nc',
  'nestedtext', 'nginx', 'nginxconf', 'nim', 'nix', 'nixos', 'node-repl', 'nsis', 'nt', 'obj-c',
  'obj-c++', 'objc', 'objective-c++', 'objectivec', 'ocaml', 'openscad', 'osascript', 'oxygene',
  'p21', 'parser3', 'pas', 'pascal', 'patch', 'pb', 'pbi', 'pcmk', 'pde', 'perl', 'pf',
  'pf.conf', 'pgsql', 'php', 'php-template', 'pl', 'plaintext', 'plist', 'pluto', 'pm',
  'podspec', 'pony', 'postgres', 'postgresql', 'powershell', 'pp', 'processing', 'profile',
  'prolog', 'properties', 'proto', 'protobuf', 'ps', 'ps1', 'puppet', 'purebasic', 'pwsh', 'py',
  'pycon', 'python', 'python-repl', 'q', 'qml', 'qt', 'r', 'rb', 're', 'reasonml', 'rib',
  'roboconf', 'routeros', 'rs', 'rsl', 'rss', 'ruby', 'ruleslanguage', 'rust', 'sas', 'scad',
  'scala', 'scheme', 'sci', 'scilab', 'scm', 'scss', 'sh', 'shell', 'shellsession', 'smali',
  'smalltalk', 'sml', 'sqf', 'sql', 'st', 'stan', 'stanfuncs', 'stata', 'step', 'step21', 'stp',
  'styl', 'stylus', 'subunit', 'sv', 'svg', 'svh', 'swift', 'systemd', 'taggerscript', 'tao',
  'tap', 'tcl', 'tex', 'text', 'thor', 'thrift', 'tk', 'toml', 'tp', 'ts', 'tsx', 'twig', 'txt',
  'typescript', 'v', 'vala', 'vb', 'vbnet', 'vbs', 'vbscript', 'vbscript-html', 'verilog',
  'vhdl', 'vim', 'wasm', 'wildfly-cli', 'wl', 'wren', 'wsf', 'x++', 'x86asm', 'xhtml', 'xjb',
  'xl', 'xls', 'xlsx', 'xml', 'xpath', 'xq', 'xqm', 'xquery', 'xsd', 'xsl', 'yaml', 'yml',
  'zep', 'zephir', 'zone', 'zsh',
]);

function validateCsv(content: string): { ok: true } | { ok: false; message: string; line: number } {
  let inQuotes = false;
  let line = 1;
  let quoteStartLine = 1;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (ch === '\n') {
        line += 1;
      }
    } else if (ch === '"') {
      inQuotes = true;
      quoteStartLine = line;
    } else if (ch === '\n') {
      line += 1;
    }
  }
  if (inQuotes) {
    return {
      ok: false,
      message: `Invalid CSV: unterminated quoted field starting at line ${quoteStartLine}.`,
      line: quoteStartLine,
    };
  }
  return { ok: true };
}

const MERMAID_HEADER_RE =
  /^(?:graph|flowchart(?:-[a-z0-9]+)?|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|mindmap|timeline|zenuml|sankey(?:-beta)?|xychart(?:-beta)?|block(?:-beta)?|packet(?:-beta)?|kanban|architecture(?:-beta)?|radar(?:-beta)?|treemap(?:-beta)?|info)(?=$|[\s;{:])/i;

function validateMermaid(content: string): { ok: true } | { ok: false; message: string } {
  let rest = content.replace(/\r\n/g, '\n');
  let strippedFrontmatter = false;
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    if (!strippedFrontmatter && /^---[ \t]*\n/.test(rest)) {
      const afterOpen = rest.replace(/^---[ \t]*\n/, '');
      const closeMatch = afterOpen.match(/(?:^|\n)---(?=[ \t]*(?:\n|$))/);
      if (!closeMatch || closeMatch.index === undefined) {
        return { ok: false, message: 'Invalid Mermaid diagram: unterminated YAML frontmatter ("---").' };
      }
      rest = afterOpen.slice(closeMatch.index + closeMatch[0].length);
      strippedFrontmatter = true;
      continue;
    }
    if (rest.startsWith('%%{')) {
      const closeIdx = rest.indexOf('}%%', 3);
      if (closeIdx === -1) {
        return { ok: false, message: 'Invalid Mermaid diagram: unterminated directive ("%%{...}%%").' };
      }
      rest = rest.slice(closeIdx + 3);
      continue;
    }
    if (rest.startsWith('%%')) {
      const nl = rest.indexOf('\n');
      rest = nl === -1 ? '' : rest.slice(nl + 1);
      continue;
    }
    break;
  }
  if (rest.length === 0) {
    return {
      ok: false,
      message: 'Invalid Mermaid diagram: expected a Mermaid diagram header (e.g. flowchart, sequenceDiagram, graph).',
    };
  }
  const firstLine = rest.split('\n', 1)[0]?.trim() ?? '';
  if (!MERMAID_HEADER_RE.test(firstLine)) {
    return {
      ok: false,
      message: `Invalid Mermaid diagram header "${firstLine.slice(0, 60)}": expected a recognized Mermaid diagram type (e.g. flowchart, sequenceDiagram, graph, erDiagram, gantt, classDiagram, stateDiagram, pie, mindmap).`,
    };
  }
  return { ok: true };
}

export class ArtifactService {
  private pendingDeleteGate:
    | ((actor: Actor, artifact: Artifact) => Promise<{ id: string; confirmation_url: string; code: string; expires_at: number } | null>)
    | null = null;

  private pendingCapabilityGate: CapabilityGate | null = null;

  /** Wired by index.ts: RT-7 publish-time connector tool validation. */
  private connectorToolsValidator: ((tools: string[]) => Promise<void>) | null = null;

  /** Wired by index.ts: mirrors every committed version into an active Yjs room (ED-3). */
  private versionObserver:
    | ((artifact: Artifact, version: CommittedVersionPayload) => Promise<void>)
    | null = null;

  /** Wired by index.ts: M24 `agent_proposal_lock` staging. */
  private proposalRouter: ProposalRouter | null = null;

  /** Wired by index.ts: M27 `curio://` backlink indexing on every publish. */
  private backlinkSyncer:
    | ((source: { id: string; slug: string }, content: string | null, files: Record<string, string> | null) => Promise<number>)
    | null = null;

  setBacklinkSyncer(
    syncer: NonNullable<ArtifactService['backlinkSyncer']>,
  ): void {
    this.backlinkSyncer = syncer;
  }

  setProposalRouter(router: ProposalRouter): void {
    this.proposalRouter = router;
  }

  setVersionObserver(observer: NonNullable<ArtifactService['versionObserver']>): void {
    this.versionObserver = observer;
  }

  /** Wired by the confirmation service in Milestone 5 (HL-2 delete-with-grantees). */
  setDeleteGate(gate: NonNullable<ArtifactService['pendingDeleteGate']>): void {
    this.pendingDeleteGate = gate;
  }

  /** Wired by the confirmation service in Milestone 5 (RT-5 privileged capabilities). */
  setCapabilityGate(gate: CapabilityGate): void {
    this.pendingCapabilityGate = gate;
  }

  /** RT-7: validate declared connector tools against enabled connectors at publish time. */
  setConnectorToolsValidator(validator: (tools: string[]) => Promise<void>): void {
    this.connectorToolsValidator = validator;
  }

  private readonly idempotency: IdempotencyService;

  constructor(private readonly deps: ArtifactServiceDeps) {
    this.idempotency = new IdempotencyService(deps.repo);
  }

  get repo(): Repo {
    return this.deps.repo;
  }

  get policy(): PolicyService {
    return this.deps.policy;
  }

  get broker(): Broker {
    return this.deps.broker;
  }

  /* ----------------------------- validation ----------------------------- */

  private checkCapabilities(capabilities: Capability[], storageMode: string | null, policy: PolicyValues): void {
    for (const capability of capabilities) {
      if (capability === 'downloads') {
        if (!policy.CAP_DOWNLOADS) {
          throw capabilityBlocked('downloads', 'CAP_DOWNLOADS is disabled by operator policy.');
        }
      }
      if (capability === 'storage' && !policy.CAP_STORAGE) {
        throw capabilityBlocked('storage', 'CAP_STORAGE is disabled by operator policy.');
      }
      if (capability === 'ai.complete' && !policy.CAP_AI_COMPLETE) {
        throw capabilityBlocked('ai.complete', 'CAP_AI_COMPLETE is disabled by operator policy.');
      }
      // RT-2: a capability that cannot work on this deployment is refused at publish time.
      if (capability === 'ai.complete' && !policy.AI_COMPLETE_AVAILABLE) {
        throw capabilityBlocked(
          'ai.complete',
          'No model endpoint is configured: set MODEL_BASE_URL + MODEL_API_KEY, or ALLOW_VIEWER_BYOK=true to let viewers supply their own key.',
        );
      }
      if (capability === 'connectors' && !policy.CAP_CONNECTORS) {
        throw capabilityBlocked('connectors', 'CAP_CONNECTORS is disabled by operator policy.');
      }
    }
    if (storageMode && !capabilities.includes('storage')) {
      throw invalidRequest('storage_mode requires the "storage" capability.');
    }
  }

  /**
   * RT-7: a `connectors` artifact must declare at least one `"<connector>/<tool>"` and every
   * declaration must resolve to an enabled connector tool. Declarations without the
   * capability are rejected so the manifest never drifts from what the sandbox can call.
   */
  private async checkConnectorTools(
    capabilities: Capability[],
    connectorTools: string[],
  ): Promise<void> {
    const declaresConnectors = capabilities.includes('connectors');
    if (!declaresConnectors) {
      if (connectorTools.length > 0) {
        throw invalidRequest(
          'connector_tools requires the "connectors" capability. Add "connectors" to capabilities or remove the tool declarations.',
        );
      }
      return;
    }
    if (connectorTools.length === 0) {
      throw invalidRequest(
        'An artifact that declares the "connectors" capability must list at least one connector_tools entry ("<connector>/<tool>").',
      );
    }
    await this.connectorToolsValidator?.(connectorTools);
  }

  /**
   * CM-8: scan the payload that would be persisted. `block` rejects the write, `warn`
   * publishes and audits the finding, `off` skips scanning entirely.
   */
  private async scanSecrets(
    actor: Actor,
    artifact: Artifact | null,
    prepared: { content: string | null; files: Record<string, string> | null },
  ): Promise<SecretFinding[]> {
    const mode = this.deps.secretScan?.mode ?? 'off';
    if (mode === 'off') return [];
    const findings = scanForSecrets({ content: prepared.content, files: prepared.files });
    if (findings.length === 0) return [];
    // Never store the raw secret: audit rows and errors carry the redacted snippet only.
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: mode === 'block' ? 'secret.blocked' : 'secret.detected',
      artifactId: artifact?.id ?? null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        mode,
        count: findings.length,
        findings: findings.slice(0, 10).map((finding) => ({
          rule: finding.rule,
          file: finding.file,
          line: finding.line,
          column: finding.column,
          redacted_match: finding.redacted_match,
        })),
      },
    });
    if (mode === 'block') {
      throw new ServiceError(422, 'secret_detected', describeFindings(findings), {
        findings,
      });
    }
    this.deps.logger.warn('secret_detected_published', { rule: findings[0]?.rule, count: findings.length });
    return findings;
  }

  /**
   * Publish-time notices for markup the sandbox or sanitizer constrains. Scans the submitted
   * (pre-sanitize) `text/html` or `image/svg+xml` content and the markup files of an HTML
   * bundle for external `<script src>`/`<link href>` and known CDN URLs, inline `<script>`
   * blocks and `on*=` handlers, `<script>` and external `href`/`xlink:href` inside SVG, and
   * `<!DOCTYPE ... ENTITY>` declarations. Warnings only: nothing here blocks a publish.
   */
  private scanHtmlWarnings(
    type: string,
    content: string | null,
    files: Record<string, string> | null,
    policy: PolicyValues,
  ): string[] {
    const standaloneSvg = type === MIME.SVG;
    if (type !== MIME.HTML && !standaloneSvg) return [];
    const allowlist = new Set(policy.CDN_ALLOWLIST.map((entry) => entry.toLowerCase()));
    const isAllowlisted = (rawUrl: string): boolean => {
      if (allowlist.size === 0) return false;
      const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
      try {
        const origin = new URL(normalized).origin.toLowerCase();
        return allowlist.has(origin) || allowlist.has(new URL(normalized).hostname.toLowerCase());
      } catch {
        return false;
      }
    };

    const warnings: string[] = [];
    const seen = new Set<string>();
    /** Dedupe by key and hold the list at MAX_PUBLISH_WARNINGS entries. */
    const push = (key: string, message: string): void => {
      if (warnings.length >= MAX_PUBLISH_WARNINGS || seen.has(key)) return;
      seen.add(key);
      warnings.push(message);
    };

    const SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
    const LINK_HREF_RE = /<link\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
    const CDN_URL_RE =
      /\bhttps?:\/\/(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh|cdn\.skypack\.dev|cdn\.tailwindcss\.com|ajax\.googleapis\.com|code\.jquery\.com|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com|ga\.jspm\.io|fonts\.googleapis\.com|fonts\.gstatic\.com)[^\s"'<>`)]*/gi;

    const scanOne = (text: string, file: string | null): void => {
      const where = file ? `file "${file}"` : standaloneSvg ? 'SVG content' : 'HTML content';
      for (const match of text.matchAll(SCRIPT_SRC_RE)) {
        const url = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (/^(?:https?:)?\/\//i.test(url) && !isAllowlisted(url)) {
          push(
            `${file ?? ''}:script:${url}`,
            `External <script src="${url}"> in ${where} will be blocked by Curio's offline sandbox CSP (default-src 'none') unless its origin is in CDN_ALLOWLIST. Use vendored libraries or inline/bundle your script.`,
          );
        }
      }
      for (const match of text.matchAll(LINK_HREF_RE)) {
        const url = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (/^(?:https?:)?\/\//i.test(url) && !isAllowlisted(url)) {
          push(
            `${file ?? ''}:cdn:${url}`,
            `External CDN URL "${url}" in ${where} will be blocked by Curio's offline sandbox CSP (default-src 'none') unless its origin is in CDN_ALLOWLIST. Bundle assets locally or use vendored libraries.`,
          );
        }
      }
      for (const match of text.matchAll(CDN_URL_RE)) {
        if (isAllowlisted(match[0])) continue;
        push(
          `${file ?? ''}:cdn:${match[0]}`,
          `External CDN URL "${match[0]}" in ${where} will be blocked by Curio's offline sandbox CSP (default-src 'none') unless its origin is in CDN_ALLOWLIST. Bundle assets locally or use vendored libraries.`,
        );
      }

      // Active-content checks are markup-only, so a `querySelector('onclick=')` in a script
      // or an `onClick` prop in a React component never trips them.
      const markup = file === null || MARKUP_FILE_RE.test(file);
      if (!markup) return;
      // HTML comments are not active content; drop them so commented-out markup is not reported.
      const active = text.replace(HTML_COMMENT_RE, '');
      // SVG ranges: the whole document for a standalone SVG or `.svg` bundle file, otherwise
      // each `<svg>...</svg>` block embedded in the HTML.
      const wholeSvg = standaloneSvg || (file !== null && /\.svg$/i.test(file));
      const svgRanges: Array<[number, number]> = wholeSvg ? [[0, active.length]] : [];
      if (!wholeSvg) {
        for (const region of active.matchAll(SVG_REGION_RE)) {
          svgRanges.push([region.index ?? 0, (region.index ?? 0) + region[0].length]);
        }
      }
      const inSvg = (index: number): boolean =>
        svgRanges.some(([start, end]) => index >= start && index < end);

      for (const match of active.matchAll(SCRIPT_TAG_RE)) {
        const attrs = match[1] ?? '';
        // A `src` attribute is external or bundled and handled above.
        if (SCRIPT_SRC_ATTR_RE.test(attrs)) continue;
        const typeAttr = attrs.match(SCRIPT_TYPE_ATTR_RE);
        const scriptType = (typeAttr?.[1] ?? typeAttr?.[2] ?? typeAttr?.[3] ?? '').trim().toLowerCase();
        if (!EXECUTABLE_SCRIPT_TYPES.has(scriptType)) continue;
        if (inSvg(match.index ?? 0)) {
          push(
            `${file ?? ''}:svg-script`,
            standaloneSvg
              ? `SVG <script> in ${where} is removed by Curio's SVG sanitizer and will not run. SVG artifacts are static images; put interactive content in an HTML artifact instead.`
              : `SVG <script> in ${where} is not sanitized and runs inside Curio's sandboxed frame when the SVG is embedded or inlined, with network access blocked (connect-src 'none').`,
          );
        } else {
          push(
            `${file ?? ''}:inline-script`,
            `Inline <script> block in ${where} runs inside Curio's sandboxed frame with connect-src 'none', so fetch, XHR, and WebSocket calls from it are blocked. Keep the data it needs inside the artifact.`,
          );
        }
      }

      for (const tag of active.matchAll(TAG_RE)) {
        for (const handler of tag[0].matchAll(HANDLER_ATTR_RE)) {
          const name = (handler[1] ?? '').toLowerCase();
          push(
            `${file ?? ''}:handler:${name}`,
            standaloneSvg
              ? `Inline event handler ${name}= in ${where} is removed by Curio's SVG sanitizer and will not run.`
              : `Inline event handler ${name}= in ${where} runs inside Curio's sandboxed frame with connect-src 'none', so network calls from it are blocked.`,
          );
        }
      }

      for (const match of active.matchAll(SVG_HREF_ATTR_RE)) {
        if (!inSvg(match.index ?? 0)) continue;
        const url = (match[2] ?? match[3] ?? match[4] ?? '').trim();
        if (!EXTERNAL_URL_RE.test(url)) continue;
        if (!standaloneSvg && isAllowlisted(url)) continue;
        const attribute = (match[1] ?? '').toLowerCase();
        push(
          `${file ?? ''}:svg-href:${attribute}:${url}`,
          standaloneSvg
            ? `External ${attribute}="${url}" in ${where} is removed by Curio's SVG sanitizer, which keeps only #fragment references.`
            : `External ${attribute}="${url}" inside <svg> in ${where} will be blocked by Curio's offline sandbox CSP (default-src 'none') unless its origin is in CDN_ALLOWLIST.`,
        );
      }

      for (const match of active.matchAll(DOCTYPE_RE)) {
        if (!ENTITY_RE.test(match[0])) continue;
        push(
          `${file ?? ''}:entity`,
          standaloneSvg
            ? `<!DOCTYPE> declaration with <!ENTITY> in ${where} is stripped by Curio's SVG sanitizer; entity declarations are never expanded and external entities are not resolved.`
            : `<!DOCTYPE> declaration with <!ENTITY> in ${where} is ignored by the HTML parser: entity declarations are never expanded and external entities are not resolved. Inline the content instead.`,
        );
        break;
      }
    };

    if (files) {
      for (const [path, value] of Object.entries(files)) {
        scanOne(value, path);
        if (warnings.length >= MAX_PUBLISH_WARNINGS) break;
      }
    } else if (content) {
      scanOne(content, null);
    }
    return warnings;
  }

  /** Validate, size-check, transpile and sanitize a version payload. */
  async preparePayload(
    type: string,
    language: string | null,
    input: VersionPayload,
    policy: PolicyValues,
  ): Promise<PreparedPayload> {
    const hasFiles = input.files !== undefined && input.files !== null;
    const files = hasFiles ? (input.files as Record<string, string>) : null;
    const content = hasFiles ? null : (input.content ?? null);

    if (hasFiles && content !== null) {
      throw invalidRequest('Provide either content or files, not both.');
    }
    if (!hasFiles && (content === null || content.length === 0)) {
      throw invalidRequest('Provide content or files for this version.');
    }
    if (type === MIME.CODE && !language) {
      throw invalidRequest('Code artifacts require a language.');
    }

    if (files) {
      if (!isBundleCapable(type)) {
        throw invalidRequest(`Artifact type "${type}" does not support multi-file bundles.`);
      }
      const bundleCheck = validateBundle(type, files, { maxFiles: policy.MAX_BUNDLE_FILES });
      if (!bundleCheck.ok) {
        throw unprocessable('bundle_invalid', bundleCheck.message, {
          ...(bundleCheck.path ? { path: bundleCheck.path } : {}),
          ...(bundleCheck.limit !== undefined ? { limit: bundleCheck.limit } : {}),
          ...(bundleCheck.observed !== undefined ? { observed: bundleCheck.observed } : {}),
        });
      }
      let total = 0;
      for (const [path, value] of Object.entries(files)) {
        const pathCheck = validateBundlePath(path);
        if (!pathCheck.ok) throw unprocessable('bundle_invalid', pathCheck.message, { path });
        assertValidText(value, `File "${path}"`);
        total += utf8ByteSize(value);
      }
      if (total > policy.MAX_CONTENT_BYTES) {
        throw payloadTooLarge(
          `Bundle is ${total} bytes, exceeding the configured limit of ${policy.MAX_CONTENT_BYTES} bytes (MAX_CONTENT_BYTES).`,
          { limit: policy.MAX_CONTENT_BYTES, observed: total },
        );
      }
    } else if (content !== null) {
      assertValidText(content, 'Content');
      const bytes = utf8ByteSize(content);
      if (bytes > policy.MAX_CONTENT_BYTES) {
        throw payloadTooLarge(
          `Content is ${bytes} bytes, exceeding the configured limit of ${policy.MAX_CONTENT_BYTES} bytes (MAX_CONTENT_BYTES).`,
          { limit: policy.MAX_CONTENT_BYTES, observed: bytes },
        );
      }
    }

    let preparedContent = content;
    const preparedFiles = files;
    let compiledJs: string | null = null;
    let transpiled = false;
    let sanitized = false;

    if (type === MIME.REACT) {
      const result = await transpile({
        content: preparedContent,
        files: preparedFiles,
      });
      if (!result.ok) {
        throw unprocessable('transpile_failed', result.message, {
          file: result.file,
          line: result.line,
          column: result.column,
          snippet: result.snippet,
        });
      }
      compiledJs = result.js;
      transpiled = true;
      const renderedBytes = utf8ByteSize(result.js);
      if (renderedBytes > policy.MAX_RENDERED_BYTES) {
        throw payloadTooLarge(
          `Compiled output is ${renderedBytes} bytes, exceeding the configured limit of ${policy.MAX_RENDERED_BYTES} bytes (MAX_RENDERED_BYTES).`,
          { limit: policy.MAX_RENDERED_BYTES, observed: renderedBytes },
        );
      }
    }

    if (type === MIME.SLIDES) {
      if (preparedFiles) throw invalidRequest('Slide decks are single-file Markdown.');
      if ((preparedContent ?? '').trim().length === 0) throw invalidRequest('Provide Markdown content for the slide deck.');
    }

    if (type === MIME.EXCALIDRAW) {
      if (preparedFiles) throw invalidRequest('Excalidraw boards are single-file JSON.');
      const check = validateExcalidraw(preparedContent ?? '');
      if (!check.ok) {
        throw unprocessable('excalidraw_invalid', check.message, { type });
      }
      preparedContent = JSON.stringify(check.scene);
    }

    if (type === MIME.JSON) {
      if (preparedFiles) throw invalidRequest('JSON documents are single-file.');
      try {
        JSON.parse(preparedContent ?? '');
      } catch (err) {
        throw new ServiceError(400, 'json_invalid', `Invalid JSON content: ${(err as Error).message}`, { type });
      }
    }

    if (type === MIME.CSV) {
      if (preparedFiles) throw invalidRequest('CSV tables are single-file.');
      const check = validateCsv(preparedContent ?? '');
      if (!check.ok) {
        throw new ServiceError(400, 'csv_invalid', check.message, { type, line: check.line });
      }
    }

    if (type === MIME.MERMAID) {
      if (preparedFiles) throw invalidRequest('Mermaid diagrams are single-file.');
      const check = validateMermaid(preparedContent ?? '');
      if (!check.ok) {
        throw new ServiceError(400, 'mermaid_invalid', check.message, { type });
      }
    }

    if (type === MIME.BOARD) {
      if (preparedFiles) throw invalidRequest('Task boards are single-file JSON.');
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(preparedContent ?? '');
      } catch (err) {
        throw unprocessable('board_invalid', `Invalid board JSON: ${(err as Error).message}`, { type });
      }
      const checked = boardDocumentSchema.safeParse(rawParsed);
      if (!checked.success) {
        const first = checked.error.issues[0];
        const pathStr = first?.path?.length ? ` (${first.path.join('.')})` : '';
        throw unprocessable(
          'board_invalid',
          `Invalid task board schema${pathStr}: ${first?.message ?? 'validation failed'}`,
          { type, issues: checked.error.issues.slice(0, 5) },
        );
      }
      preparedContent = JSON.stringify(checked.data, null, 2);
    }

    if (type === MIME.SVG) {
      if (preparedFiles) throw invalidRequest('SVG artifacts are single-file.');
      const result = sanitizeSvg(preparedContent ?? '');
      const wellFormed = validateSvgWellFormedness(result.svg, result.removed);
      if (!wellFormed.ok) {
        throw new ServiceError(400, 'svg_invalid', wellFormed.message, { type });
      }
      if (result.removed.length > 0) {
        preparedContent = result.svg;
        sanitized = true;
        this.deps.logger.warn('svg_sanitized', { removed: result.removed });
      } else {
        preparedContent = result.svg;
      }
    }

    let note: string | undefined;
    if (type === MIME.CODE && language) {
      const normalizedLang = language.trim().toLowerCase();
      if (!KNOWN_CODE_LANGUAGES.has(normalizedLang)) {
        note = `Unknown code language "${language}"; syntax highlighting may fall back to plain text.`;
      }
    }

    const capabilities = input.capabilities ?? [];
    const byteSize = preparedFiles
      ? Object.values(preparedFiles).reduce((sum, value) => sum + utf8ByteSize(value), 0)
      : utf8ByteSize(preparedContent ?? '');

    return {
      content: preparedFiles ? null : preparedContent,
      files: preparedFiles,
      compiledJs,
      contentSha256: contentSha256(preparedFiles ? null : preparedContent, preparedFiles),
      byteSize,
      capabilities,
      sanitized,
      transpiled,
      language: type === MIME.CODE ? language : null,
      ...(note ? { note } : {}),
    };
  }

  /* ------------------------------- create ------------------------------- */

  async create(actor: Actor, input: CreateArtifactInput, idempotencyKey?: string): Promise<CreateResult> {
    if (!actor.userId) throw accessDenied();
    const idempotency = {
      principalId: actor.userId,
      operation: 'artifact.create',
      key: idempotencyKey,
      target: null,
      input,
    };
    // A lost-response retry must not re-run prep-time audit or notifications.
    const replayed = await this.idempotency.replay<CreateResult>(idempotency, (reference) =>
      this.replayCreate(actor, reference),
    );
    if (replayed !== null) return replayed;

    assertValidMetadata({ Title: input.title, Description: input.description, 'Change note': input.change_note });
    const policy = await this.policy.get();
    const capabilities = (input.capabilities ?? []) as Capability[];
    const storageMode = input.storage_mode ?? null;
    this.checkCapabilities(capabilities, storageMode, policy);
    const connectorTools = input.connector_tools ?? [];
    await this.checkConnectorTools(capabilities, connectorTools);

    const prepared = await this.preparePayload(
      input.type,
      input.language ?? null,
      {
        content: input.content ?? null,
        files: input.files ?? null,
        capabilities,
        change_note: input.change_note,
      },
      policy,
    );
    const secretWarnings = await this.scanSecrets(actor, null, prepared);
    // Warnings describe what the publisher submitted, before the SVG sanitizer strips anything.
    const htmlWarnings = this.scanHtmlWarnings(input.type, input.content ?? null, input.files ?? null, policy);
    const warnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const now = Date.now();
    const expiresAt = resolveArtifactExpiry(input, now);
    let slug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await this.repo.findArtifactBySlugAnyState(slug);
      if (!existing) break;
      slug = generateSlug();
    }
    if (!isValidSlug(slug)) throw new Error('Generated slug was invalid.');

    const artifactId = uuid();
    const result: CreateResult = {
      slug,
      url: artifactUrl(this.deps.baseUrl, slug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(slug),
      title: input.title,
      type: input.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(prepared.note ? { note: prepared.note } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    const outcome = await this.idempotency.commit<CreateResult>(
      idempotency,
      async (tx) => {
        await tx.insertArtifact({
          id: artifactId,
          slug,
          ownerId: actor.userId as string,
          type: input.type,
          title: input.title,
          icon: input.icon ?? null,
          description: input.description ?? null,
          capabilities,
          connectorTools,
          storageMode,
          sessionId: actor.clientSessionId,
          maxVersions: input.max_versions ?? null,
          expiresAt,
          createdAt: now,
        });
        await tx.insertVersion({
          id: uuid(),
          artifactId,
          version: 1,
          title: input.title,
          type: input.type,
          language: prepared.language,
          content: prepared.content,
          files: prepared.files,
          compiledJs: prepared.compiledJs,
          contentSha256: prepared.contentSha256,
          byteSize: prepared.byteSize,
          capabilities,
          changeNote: input.change_note ?? 'Initial version',
          createdBy: actor.userId,
          createdVia: actor.via === 'agent' ? actor.clientName : 'web',
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        return {
          result,
          reference: {
            artifact_id: artifactId,
            slug,
            version: 1,
            sanitized: prepared.sanitized,
            transpiled: prepared.transpiled,
            note: prepared.note ?? null,
          },
        };
      },
      (reference) => this.replayCreate(actor, reference),
    );

    if (!outcome.replayed) {
      await this.indexBacklinks({ id: artifactId, slug } as Artifact, prepared.content, prepared.files);
      await recordAudit(this.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'artifact.created',
        artifactId,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug,
          type: input.type,
          bytes: prepared.byteSize,
          capabilities,
          connector_tools: connectorTools,
          bundle: prepared.files !== null,
          transpiled: prepared.transpiled,
          sanitized: prepared.sanitized,
          client: actor.clientName,
        },
      });
    }
    return outcome.result;
  }

  /** Artifact-scoped credentials may only replay artifacts their allowlist names. */
  private assertReplayScope(actor: Actor, slugs: (string | null | undefined)[]): void {
    if (!actor.artifactScope) return;
    for (const slug of slugs) {
      if (!slug || actor.artifactScope.includes(slug)) continue;
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
        { allowed: actor.artifactScope },
      );
    }
  }

  /** Reauthorize and rebuild a create result from its minimal stored reference. */
  private async replayCreate(actor: Actor, reference: Record<string, unknown>): Promise<CreateResult> {
    const slug = typeof reference.slug === 'string' ? reference.slug : '';
    const artifactId = typeof reference.artifact_id === 'string' ? reference.artifact_id : '';
    const versionNumber = typeof reference.version === 'number' ? reference.version : 0;
    if (!slug || !artifactId || versionNumber < 1) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertReplayScope(actor, [slug]);
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (access.artifact.id !== artifactId) throw accessDenied();
    const version = await this.repo.findVersion(artifactId, versionNumber);
    if (!version) throw notFound();
    const note = typeof reference.note === 'string' ? reference.note : null;
    return {
      slug,
      url: artifactUrl(this.deps.baseUrl, slug),
      version: version.version,
      capabilities: version.capabilities,
      resource_uri: resourceUri(slug),
      title: version.title,
      type: version.type,
      sanitized: reference.sanitized === true,
      transpiled: reference.transpiled === true,
      ...(note ? { note } : {}),
    };
  }

  /* -------------------------------- read -------------------------------- */

  private async toView(access: Access, version: ArtifactVersion | null, actor?: Actor): Promise<ArtifactView> {
    const { artifact } = access;
    const [tags, policy] = await Promise.all([this.repo.listTags(artifact.id), this.policy.get()]);
    const starred = actor?.userId ? await this.repo.isStarred(actor.userId, artifact.id) : false;
    const effectiveMaxVersions = this.effectiveVersionLimit(artifact, policy);
    return {
      slug: artifact.slug,
      url: `/a/${artifact.slug}`,
      resource_uri: resourceUri(artifact.slug),
      id: artifact.id,
      title: artifact.title,
      type: artifact.type,
      icon: artifact.icon,
      description: artifact.description,
      capabilities: artifact.capabilities,
      connector_tools: artifact.connectorTools,
      storage_mode: artifact.storageMode,
      public: artifact.public,
      public_notice_enabled: artifact.publicNoticeEnabled,
      focus_mode_default: artifact.focusModeDefault,
      agent_share_lock: artifact.agentShareLock,
      agent_proposal_lock: artifact.agentProposalLock,
      is_template: artifact.isTemplate,
      template_category: artifact.templateCategory,
      template_visibility: artifact.templateVisibility,
      // UI-UX U5: governance status in the Inspect drawer (retention must skip holds).
      legal_hold: artifact.legalHold,
      folder_id: artifact.folderId,
      forked_from: artifact.forkedFrom,
      forking_disabled: artifact.forkingDisabled,
      tags,
      starred,
      max_versions: artifact.maxVersions,
      effective_max_versions: effectiveMaxVersions,
      current_version: artifact.currentVersion,
      created_at: artifact.createdAt,
      updated_at: artifact.updatedAt,
      expires_at: artifact.expiresAt,
      owned: hasRole(access.role, 'owner'),
      role: access.role,
      version: version ? versionView(version) : null,
    };
  }

  async get(
    actor: Actor,
    slug: string,
    options: {
      version?: number | undefined;
      includeContent?: boolean;
      includeComments?: boolean;
    } = {},
  ): Promise<ArtifactView> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    let versionNumber = options.version ?? access.artifact.currentVersion;
    if (access.anonymous && versionNumber !== access.artifact.currentVersion) {
      // Public-link visitors only ever see the current version (AC-4).
      versionNumber = access.artifact.currentVersion;
    }
    // A metadata-only read projects the row without its payload columns instead of loading
    // content, bundle JSON and compiled JS only to drop them.
    const version =
      options.includeContent === false
        ? await loadVersionMetadata(this.repo, access.artifact, versionNumber, policy)
        : await loadVersion(this.repo, access.artifact, versionNumber, policy);
    const view = await this.toView(access, version, actor);

    if (options.includeComments) {
      const canReadComments = !access.anonymous && (access.role !== null || !access.artifact.public);
      if (canReadComments && !access.artifact.public) {
        view.comments = await this.listComments(access, actor.userId);
      }
    }
    return view;
  }

  private async listComments(access: Access, viewerId: string | null = null): Promise<CommentView[]> {
    const comments = await this.repo.listComments(access.artifact.id);
    if (comments.length === 0) return [];
    const commentIds = comments.map((comment) => comment.id);
    const uniqueAuthorIds = [...new Set(comments.map((comment) => comment.authorId))];
    const [reactions, allMentions, authorUsers, agentRuns] = await Promise.all([
      this.repo.listReactions(commentIds),
      this.repo.listMentionsForComments(commentIds),
      this.repo.findUsersByIds(uniqueAuthorIds),
      this.repo.listAgentRuns(commentIds),
    ]);
    const reactionsByComment = new Map<string, typeof reactions>();
    for (const reaction of reactions) {
      const bucket = reactionsByComment.get(reaction.commentId);
      if (bucket) bucket.push(reaction);
      else reactionsByComment.set(reaction.commentId, [reaction]);
    }
    const authors = new Map<string, string | null>(authorUsers.map((user) => [user.id, user.email]));

    const mentionedGroupIds = [
      ...new Set(allMentions.filter((m) => m.principalKind === 'group').map((m) => m.principal)),
    ];
    const groupsById = new Map(
      (await this.repo.findGroupsByIds(mentionedGroupIds)).map((group) => [group.id, group.name]),
    );
    const mentionsByComment = new Map<string, { principal_kind: 'email' | 'group'; principal: string }[]>();
    for (const row of allMentions) {
      const list = mentionsByComment.get(row.commentId) ?? [];
      list.push({
        principal_kind: row.principalKind === 'group' ? 'group' : 'email',
        principal: row.principalKind === 'group' ? (groupsById.get(row.principal) ?? row.principal) : row.principal,
      });
      mentionsByComment.set(row.commentId, list);
    }

    return comments.map((comment) => {
      const email = authors.get(comment.authorId) ?? null;
      let anchor: Record<string, unknown> | null = null;
      if (comment.anchorJson) {
        try {
          anchor = JSON.parse(comment.anchorJson) as Record<string, unknown>;
        } catch {
          anchor = null;
        }
      }
      return {
        id: comment.id,
        author_email: email,
        author_label: email ? (comment.authorVia === 'agent' ? `agent via ${email}` : email) : comment.authorVia,
        author_via: comment.authorVia,
        agent_name: comment.agentName,
        body: comment.body,
        parent_id: comment.parentId,
        version: comment.version,
        sent_to_agent: comment.sentToAgent,
        created_at: comment.createdAt,
        resolved_at: comment.resolvedAt,
        anchor_kind: comment.anchorKind,
        anchor,
        reactions: aggregateReactions(reactionsByComment.get(comment.id) ?? [], viewerId),
        mentions: mentionsByComment.get(comment.id) ?? [],
        // Latest persisted daemon run per handle (Live agent step feed); the step feed itself is ephemeral.
        agent_runs: agentRuns.filter((run) => run.commentId === comment.id).map(toAgentRunView),
      };
    });
  }

  async list(actor: Actor, query: ListQuery): Promise<{ items: ArtifactSummaryRow[]; nextCursor: string | null }> {
    // The repository ignores a cursor it cannot decode (returning the first page); reject it instead.
    if (query.cursor !== undefined && decodeCursor(query.cursor) === null) {
      throw invalidRequest('cursor is malformed; pass the next_cursor returned by a previous page.');
    }
    const policy = await this.policy.get();
    if (query.scope === 'public' && !policy.POLICY_PUBLIC_LINKS) {
      return { items: [], nextCursor: null };
    }
    if (query.scope === 'templates' && !actor.userId) {
      // Anonymous visitors may browse public templates when public links are enabled.
      if (!policy.POLICY_PUBLIC_LINKS) return { items: [], nextCursor: null };
      return this.repo.listArtifacts({
        scope: 'templates',
        userId: null,
        publicAllowed: true,
        ...(query.category ? { category: query.category } : {}),
        limit: query.limit,
        cursor: query.cursor,
      });
    }
    if (!actor.userId) {
      if (query.scope !== 'public') throw accessDenied();
      return this.repo.listArtifacts({
        scope: 'public',
        userId: null,
        query: query.query,
        type: query.type,
        limit: query.limit,
        cursor: query.cursor,
        ...(query.tag ? { tag: query.tag } : {}),
      });
    }
    const emails = await this.repo.allEmailsForUser(actor.userId);
    const groupIds = await groupIdsForActor(this.repo, actor);
    const folderMap = await folderRoleMap(this.repo, emails, Date.now(), groupIds);

    // `scope: "folder"` lists one folder; the caller must reach it directly or by grant.
    if (query.scope === 'folder') {
      if (!query.folder_id) throw invalidRequest('folder_id is required when scope is "folder".');
      const folder = await this.repo.findFolderById(query.folder_id);
      if (!folder) throw notFound('Folder not found.');
      if (folder.ownerId !== actor.userId && !folderMap.has(folder.id)) throw accessDenied();
    }

    const result = await this.repo.listArtifacts({
      scope: query.scope,
      userId: actor.userId,
      emails,
      sessionId: actor.clientSessionId ?? actor.sessionId,
      query: query.query,
      type: query.type,
      limit: query.limit,
      cursor: query.cursor,
      ...(query.scope === 'folder' && query.folder_id ? { folderId: query.folder_id } : {}),
      ...(query.scope === 'shared' || query.scope === 'templates' ? { folderIds: [...folderMap.keys()] } : {}),
      ...(query.scope === 'shared' || query.scope === 'templates' ? { groupIds } : {}),
      ...(query.starred ? { starredBy: actor.userId } : {}),
      ...(query.tag ? { tag: query.tag } : {}),
      ...(query.scope === 'templates' && query.category ? { category: query.category } : {}),
      ...(query.scope === 'templates' ? { publicAllowed: policy.POLICY_PUBLIC_LINKS } : {}),
      ...(actor.artifactScope ? { slugs: actor.artifactScope } : {}),
    });

    const items: ArtifactSummaryRow[] = result.items.map((item) => {
      if (item.ownerId === actor.userId) return { ...item, role: 'owner' };
      const folderRole = item.folderId ? (folderMap.get(item.folderId) ?? null) : null;
      const merged = maxRole(item.role as Role, folderRole);
      return { ...item, role: merged ?? item.role };
    });

    // Attach library metadata (tags + star state) for the gallery in one round trip.
    const tagRows = await this.repo.listTagRows(items.map((item) => item.id));
    const tagMap = new Map<string, string[]>();
    for (const row of tagRows) {
      const list = tagMap.get(row.artifactId) ?? [];
      list.push(row.tag);
      tagMap.set(row.artifactId, list);
    }
    const starredIds = new Set(await this.repo.listStarredArtifactIds(actor.userId));
    return {
      items: items.map((item) => ({
        ...item,
        tags: tagMap.get(item.id) ?? [],
        starred: starredIds.has(item.id),
      })),
      nextCursor: result.nextCursor,
    };
  }

  /* --------------------------- library (M9) --------------------------- */

  /** Star/unstar an artifact for the current user (WEB-1). Requires read access. */
  async star(actor: Actor, slug: string, starred: boolean): Promise<{ slug: string; starred: boolean }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    if (starred) await this.repo.addStar(actor.userId, access.artifact.id, Date.now());
    else await this.repo.removeStar(actor.userId, access.artifact.id);
    return { slug, starred };
  }

  /** Replace the tag set on an artifact (editors and above). */
  async setTags(actor: Actor, slug: string, tags: string[]): Promise<{ slug: string; tags: string[] }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const unique = [...new Set(tags)].slice(0, 20).sort();
    await this.repo.replaceTags(access.artifact.id, unique, Date.now());
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.tags_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, tags: unique },
    });
    return { slug, tags: unique };
  }

  /** File an artifact into a folder the caller owns, or unfile it (AC-7). */
  async setFolder(actor: Actor, slug: string, folderId: string | null): Promise<{ slug: string; folder_id: string | null }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (folderId) {
      const folder = await this.repo.findFolderById(folderId);
      if (!folder) throw notFound('Folder not found.');
      if (folder.ownerId !== actor.userId) throw accessDenied();
    }
    await this.repo.setArtifactFolder(access.artifact.id, folderId, Date.now());
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: folderId ? 'artifact.filed' : 'artifact.unfiled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug, folder_id: folderId },
    });
    return { slug, folder_id: folderId };
  }

  /** Owner switch that blocks forking (LC-7). */
  async setForkingDisabled(actor: Actor, slug: string, disabled: boolean): Promise<{ slug: string; forking_disabled: boolean }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'manage_capabilities', policy);
    await this.repo.setArtifactForkingDisabled(access.artifact.id, disabled, Date.now());
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: disabled ? 'artifact.fork_disabled' : 'artifact.fork_enabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug },
    });
    return { slug, forking_disabled: disabled };
  }

  async versions(actor: Actor, slug: string): Promise<{ artifact: Artifact; versions: VersionView[] }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const versions = await this.repo.listVersionMetadata(access.artifact.id);
    return {
      artifact: access.artifact,
      versions: versions.map((version) => versionView(version as ArtifactVersion)),
    };
  }

  async diff(
    actor: Actor,
    slug: string,
    from: number,
    to?: number,
  ): Promise<{
    from: VersionView;
    to: VersionView;
    unified: string;
    files: { file: string; status: string; patch: string }[];
    additions: number;
    deletions: number;
  }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const target = to ?? access.artifact.currentVersion;
    if (access.anonymous && target !== access.artifact.currentVersion) {
      const fromVersion = await this.repo.findVersion(access.artifact.id, from);
      if (!fromVersion || from !== target) throw accessDenied();
    }
    const fromVersion = await loadVersion(this.repo, access.artifact, from, policy);
    const toVersion = await loadVersion(this.repo, access.artifact, target, policy);
    return this.buildDiff(fromVersion, toVersion);
  }

  buildDiff(fromVersion: ArtifactVersion, toVersion: ArtifactVersion): {
    from: VersionView;
    to: VersionView;
    unified: string;
    files: { file: string; status: string; patch: string }[];
    additions: number;
    deletions: number;
  } {
    const diff = diffTargets(
      fromVersion.files
        ? { kind: 'bundle', files: fromVersion.files }
        : { kind: 'single', content: fromVersion.content ?? '' },
      toVersion.files
        ? { kind: 'bundle', files: toVersion.files }
        : { kind: 'single', content: toVersion.content ?? '' },
      `content.${extensionForMime(toVersion.type)}`,
    );
    return {
      from: versionView(fromVersion),
      to: versionView(toVersion),
      unified: diff.patch,
      files: diff.files.map((file) => ({ file: file.file, status: file.status, patch: file.patch })),
      additions: diff.additions,
      deletions: diff.deletions,
    };
  }

  /** Authorize and load the exact version payload used to build a render document. */
  async loadForRender(
    actor: Actor,
    slug: string,
    version?: number | undefined,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    let versionNumber = version ?? access.artifact.currentVersion;
    if (access.anonymous && versionNumber !== access.artifact.currentVersion) {
      versionNumber = access.artifact.currentVersion;
    }
    const loaded = await loadVersion(this.repo, access.artifact, versionNumber, policy);
    return { artifact: access.artifact, version: loaded };
  }

  /* ------------------------- update / patch ---------------------------- */

  private async conflictIfStale(
    artifact: Artifact,
    parentVersion: number | undefined,
  ): Promise<void> {
    if (parentVersion === undefined) return;
    if (parentVersion === artifact.currentVersion) return;
    throw await this.lostRace(artifact, parentVersion);
  }

  /**
   * VS-3: another writer committed between the staleness check and `commitVersion`. The 409
   * names the version that won and carries the unified diff from the caller's base version to
   * it, exactly like the stale-parent path (AI-7), so the caller can rebase in one step.
   */
  private async lostRace(artifact: Artifact, basedOn: number): Promise<ServiceError> {
    const fresh = await this.repo.findArtifactById(artifact.id);
    // `commitVersion` also reports a lost race when the row was soft-deleted meanwhile; that
    // is answered like any other request for a deleted artifact (uniform, non-enumerating).
    if (!fresh) throw accessDenied();
    const base = await this.repo.findVersion(artifact.id, basedOn);
    const current = await this.repo.findVersion(artifact.id, fresh.currentVersion);
    const diff = base && current ? this.buildDiff(base, current).unified : '';
    return versionConflict(fresh.currentVersion, basedOn, diff);
  }

  /**
   * RT-5: queue the write when an agent would grant a privileged capability the artifact does
   * not have yet. `downloads` is not privileged, so adding it never queues. Returns the pending
   * fields, or null when nothing needs confirmation.
   */
  private async gateCapabilityChange(
    actor: Actor,
    request: CapabilityGateRequest,
    options: WriteOptions,
    connectorToolsExpanded = false,
  ): Promise<Required<Omit<PendingCapabilityFields, 'pending_confirmation'>> | null> {
    if (options.skipCapabilityGate || actor.via !== 'agent' || !this.pendingCapabilityGate) return null;
    // The confirmation summary, the queued payload, and the executor summary all list the
    // gated additions only.
    const added = request.added.filter((capability) => PRIVILEGED_CAPABILITIES.has(capability));
    if (added.length === 0 && !connectorToolsExpanded) return null;
    const pending = await this.pendingCapabilityGate(actor, { ...request, added });
    if (!pending) return null;
    return {
      confirmation_id: pending.id,
      confirmation_url: pending.confirmation_url,
      code: pending.code,
      expires_at: pending.expires_at,
    };
  }

  /**
   * M24: validate and secret-scan a candidate payload without writing anything. Proposal
   * submission and merge both go through this so a proposal is subject to the exact same
   * size, UTF-8, path-traversal, transpile, sanitize, and secret-scan checks as a publish
   * (PHASE-4-COLLAB-PLAN §1.3 item 2).
   */
  async prepareAndScan(
    actor: Actor,
    artifact: Artifact | null,
    type: string,
    language: string | null,
    input: VersionPayload,
  ): Promise<PreparedPayload & { warnings: PublishWarning[] }> {
    const policy = await this.policy.get();
    const prepared = await this.preparePayload(type, language, input, policy);
    const findings = await this.scanSecrets(actor, artifact, prepared);
    const htmlWarnings = this.scanHtmlWarnings(type, input.content ?? null, input.files ?? null, policy);
    return {
      ...prepared,
      warnings: [
        ...findings.map((finding) => ({
          rule: finding.rule,
          file: finding.file,
          line: finding.line,
          column: finding.column,
          redacted_match: finding.redacted_match,
        })),
        ...htmlWarnings,
      ],
    };
  }

  /**
   * M24: with `agent_proposal_lock` on, edits from agents or non-owner editors are staged
   * as proposals instead of committing version N+1. When off (default), editors and agents
   * with edit permission publish directly.
   */
  private async routeToProposal(
    actor: Actor,
    artifact: Artifact,
    role: Role | null,
    candidate: ProposalCandidate,
  ): Promise<{ proposalId: string; baseVersion: number } | null> {
    if (!artifact.agentProposalLock || !this.proposalRouter) return null;
    if (actor.via !== 'agent' && hasRole(role, 'owner')) return null;
    return this.proposalRouter(actor, artifact, candidate);
  }

  /** Result shape for a write that was staged instead of committed (M24). */
  private proposalRoutedResult(
    artifact: Artifact,
    routed: { proposalId: string; baseVersion: number },
  ): CreateResult & Required<Omit<ProposalRoutedFields, 'status'>> & { status: 'proposal_created' } {
    return {
      status: 'proposal_created',
      proposal_id: routed.proposalId,
      proposal_url: `${this.deps.baseUrl}/a/${artifact.slug}?proposals=1`,
      base_version: routed.baseVersion,
      slug: artifact.slug,
      url: artifactUrl(this.deps.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
    };
  }

  /** Shared shape for "queued for approval, nothing committed yet" write results. */
  private pendingWriteResult(
    artifact: Artifact,
    pending: Required<Omit<PendingCapabilityFields, 'pending_confirmation'>>,
  ): CreateResult & Required<PendingCapabilityFields> {
    return {
      ...pending,
      pending_confirmation: true,
      slug: artifact.slug,
      url: artifactUrl(this.deps.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
    };
  }

  /**
   * Resolve the effective per-artifact version cap:
   * - Defaults to 10 (or operator policy override if set > 0)
   * - Artifact-level `max_versions` overrides the default (lower or higher)
   * - Absolute ceiling is 20 versions per artifact.
   */
  private effectiveVersionLimit(artifact: Artifact, policy: PolicyValues): number {
    const base =
      artifact.maxVersions ??
      (policy.MAX_VERSIONS_PER_ARTIFACT > 0 ? policy.MAX_VERSIONS_PER_ARTIFACT : DEFAULT_MAX_VERSIONS_PER_ARTIFACT);
    return Math.min(Math.max(1, base), ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT);
  }

  /**
   * Prune older non-current versions down to the effective version cap after a rolling
   * commit succeeds. Running post-commit guarantees a losing CAS race never deletes history
   * and handles `effectiveLimit === 1` cleanly since the newly committed version is now live.
   */
  private async pruneRollingVersions(
    artifact: Artifact,
    currentVersion: number,
    policy: PolicyValues,
  ): Promise<void> {
    const limit = this.effectiveVersionLimit(artifact, policy);
    const versions = await this.repo.listVersionMetadata(artifact.id);
    if (versions.length <= limit) return;
    // Never prune the newly committed live version; prefer oldest "Data refresh..." version, else oldest non-current.
    const candidates = versions
      .filter((v) => v.version !== currentVersion)
      .sort((a, b) => a.version - b.version);
    let remaining = versions.length;
    while (remaining > limit && candidates.length > 0) {
      const refreshIndex = candidates.findIndex((v) => v.changeNote?.startsWith('Data refresh') ?? false);
      const target = refreshIndex >= 0 ? candidates.splice(refreshIndex, 1)[0]! : candidates.shift()!;
      const deleted = await this.repo.deleteVersion(artifact.id, target.version);
      if (deleted) {
        remaining -= 1;
        // Browser-check findings are version-keyed: they go with the pruned version.
        await this.repo.deleteCheckRunsForVersions(artifact.id, [target.version]);
      }
    }
  }

  /**
   * CM-8: enforce the effective per-artifact version cap (default 5, explicit 1..20,
   * absolute ceiling 20). The error names both the limit and the current version count.
   */
  private async assertVersionBudget(artifact: Artifact, policy: PolicyValues): Promise<void> {
    const limit = this.effectiveVersionLimit(artifact, policy);
    const storedCount = await this.repo.countVersions(artifact.id);
    if (storedCount < limit) return;
    const nextVersion = artifact.currentVersion + 1;
    throw unprocessable(
      'version_limit_reached',
      `"${artifact.title}" already has ${storedCount} version(s) and MAX_VERSIONS_PER_ARTIFACT / max_versions limit is ${limit} (ceiling ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT}), so v${nextVersion} cannot be created. Raise the limit or publish a new artifact.`,
      { limit, current_versions: storedCount, attempted_version: nextVersion },
    );
  }

  /**
   * Owner / co-owner: configure per-artifact max_versions (1..20, or null to reset to default 5).
   * If the artifact currently has more versions than the new limit, requires `truncate: true`
   * (otherwise returns 409 `truncation_required` listing the oldest versions that would be removed).
   */
  /** Owner / co-owner / operator: set, extend, or clear an artifact's auto-expiry (TTL). */
  async setExpiry(
    actor: Actor,
    slug: string,
    input: { expires_in_hours?: number | null | undefined; expires_at?: number | null | undefined },
  ): Promise<{ slug: string; expires_at: number | null }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    const operator = actor.user?.isOperator === true;
    if (!hasRole(access.role, 'owner') && !operator) throw accessDenied();
    const now = Date.now();
    const expiresAt = resolveArtifactExpiry(input, now);
    await this.repo.setArtifactExpiry(access.artifact.id, expiresAt, now);
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.expiry_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, expires_at: expiresAt, operator },
    });
    return { slug, expires_at: expiresAt };
  }

  async setFocusModeDefault(actor: Actor, slug: string, enabled: boolean): Promise<{ focus_mode_default: boolean }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    const now = Date.now();
    await this.repo.setArtifactFocusModeDefault(access.artifact.id, enabled, now);
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.focus_mode_default_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { focus_mode_default: enabled },
    });
    return { focus_mode_default: enabled };
  }

  async setMaxVersions(
    actor: Actor,
    slug: string,
    maxVersions: number | null,
    options: { truncate?: boolean } = {},
  ): Promise<{
    slug: string;
    max_versions: number | null;
    effective_max_versions: number;
    truncated_versions: number[];
  }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) {
      throw accessDenied();
    }
    if (maxVersions !== null) {
      if (!Number.isInteger(maxVersions) || maxVersions < 1 || maxVersions > ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT) {
        throw invalidRequest(
          `max_versions must be an integer between 1 and ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT} (or null for default ${DEFAULT_MAX_VERSIONS_PER_ARTIFACT}).`,
        );
      }
    }
    const updated: Artifact = { ...access.artifact, maxVersions };
    const effectiveLimit = this.effectiveVersionLimit(updated, policy);
    const existing = await this.repo.listVersionMetadata(access.artifact.id);
    let truncatedVersions: number[] = [];
    if (existing.length > effectiveLimit) {
      const toRemove = existing.slice(effectiveLimit).map((v) => v.version).sort((a, b) => a - b);
      if (options.truncate !== true) {
        throw new ServiceError(
          409,
          'truncation_required',
          `Lowering the version limit to ${effectiveLimit} will permanently delete ${toRemove.length} oldest version(s) (${toRemove.map((v) => `v${v}`).join(', ')}). Confirm with truncate=true to proceed.`,
          {
            current_count: existing.length,
            target_limit: effectiveLimit,
            excess_count: toRemove.length,
            versions_to_remove: toRemove,
          },
        );
      }
      truncatedVersions = await this.repo.truncateOldestVersions(access.artifact.id, effectiveLimit);
      await this.repo.deleteCheckRunsForVersions(access.artifact.id, truncatedVersions);
    }
    const now = Date.now();
    await this.repo.setArtifactMaxVersions(access.artifact.id, maxVersions, now);
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.max_versions_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        max_versions: maxVersions,
        effective_max_versions: effectiveLimit,
        ...(truncatedVersions.length > 0 ? { truncated_versions: truncatedVersions } : {}),
      },
    });
    return {
      slug,
      max_versions: maxVersions,
      effective_max_versions: effectiveLimit,
      truncated_versions: truncatedVersions,
    };
  }

  async update(
    actor: Actor,
    slug: string,
    input: UpdateArtifactInput,
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    assertParentVersion(input);
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    assertValidMetadata({ Title: input.title, 'Change note': input.change_note });
    const artifact = access.artifact;
    const current = await loadVersion(this.repo, artifact, artifact.currentVersion, policy);

    let effectiveContent = input.content ?? (input.files ? null : current.content);
    let effectiveParentVersion = input.parent_version;
    if (
      artifact.type === MIME.BOARD &&
      input.parent_version !== artifact.currentVersion &&
      typeof input.content === 'string' &&
      typeof current.content === 'string'
    ) {
      // Attempt 3-way card-level merge so concurrent disjoint card moves never 409.
      const baseRow = await this.repo.findVersion(artifact.id, input.parent_version);
      if (baseRow?.content) {
        try {
          const baseParsed = boardDocumentSchema.safeParse(JSON.parse(baseRow.content));
          const currentParsed = boardDocumentSchema.safeParse(JSON.parse(current.content));
          const incomingParsed = boardDocumentSchema.safeParse(JSON.parse(input.content));
          if (baseParsed.success && currentParsed.success && incomingParsed.success) {
            const merged = mergeBoardDocuments(baseParsed.data, currentParsed.data, incomingParsed.data);
            if (merged.ok) {
              effectiveContent = JSON.stringify(merged.merged, null, 2);
              effectiveParentVersion = artifact.currentVersion;
            }
          }
        } catch {
          // Fall through to standard conflict check.
        }
      }
    }
    await this.conflictIfStale(artifact, effectiveParentVersion);
    // M24: a locked artifact stages agent and non-owner editor writes as proposals instead of publishing.
    const routed = options.skipProposalLock
      ? null
      : await this.routeToProposal(actor, artifact, access.role, {
          content: effectiveContent,
          files: input.files ?? (input.content ? null : current.files),
          baseVersion: effectiveParentVersion,
          title: input.title,
          changeNote: input.change_note,
          source: 'update',
        });
    if (routed) return { ...this.proposalRoutedResult(artifact, routed), change_note: null };
    const capabilities = (input.capabilities ?? artifact.capabilities) as Capability[];
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    this.checkCapabilities(capabilities, effectiveStorageMode, policy);
    // Roll forward on all normal artifacts; never prune historical versions under legal hold.
    const rollingPrune = !artifact.legalHold;
    const connectorTools: string[] = input.connector_tools ?? artifact.connectorTools;
    await this.checkConnectorTools(capabilities, connectorTools);
    const addedConnectorTools = connectorTools.filter((tool) => !artifact.connectorTools.includes(tool));
    const title = input.title ?? artifact.title;
    const inputLanguage = (input as VersionPayload).language;
    const targetLanguage = inputLanguage !== undefined ? inputLanguage : current.language;

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'update',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        addedConnectorTools,
        payload: {
          title: title === artifact.title ? null : title,
          content: effectiveContent,
          files: input.files ?? null,
          capabilities,
          connector_tools: input.connector_tools ?? null,
          added_connector_tools: addedConnectorTools,
          parent_version: effectiveParentVersion,
          change_note: input.change_note ?? null,
        },
      },
      options,
      addedConnectorTools.length > 0,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), change_note: null };
    }

    const submittedFiles = input.files ?? (input.content ? null : current.files);
    const prepared = await this.preparePayload(
      artifact.type,
      targetLanguage,
      {
        content: effectiveContent,
        files: submittedFiles,
        capabilities,
        change_note: input.change_note,
      },
      policy,
    );
    const secretWarnings = await this.scanSecrets(actor, artifact, prepared);
    const htmlWarnings = this.scanHtmlWarnings(artifact.type, effectiveContent, submittedFiles, policy);
    const updateWarnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const connectorToolsUnchanged =
      connectorTools.length === artifact.connectorTools.length &&
      connectorTools.every((tool) => artifact.connectorTools.includes(tool));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    const languageUnchanged = prepared.language === current.language;
    if (
      prepared.contentSha256 === current.contentSha256 &&
      title === artifact.title &&
      languageUnchanged &&
      capabilitiesUnchanged &&
      storageModeUnchanged &&
      connectorToolsUnchanged
    ) {
      return {
        slug,
        url: artifactUrl(this.deps.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: prepared.sanitized,
        transpiled: prepared.transpiled,
        ...(prepared.note ? { note: prepared.note } : {}),
        ...(updateWarnings.length > 0 ? { warnings: updateWarnings } : {}),
        change_note: current.changeNote,
        no_op: true,
      };
    }

    if (!rollingPrune) {
      await this.assertVersionBudget(artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.repo.commitVersion(
      artifact.id,
      effectiveParentVersion,
      {
        id: uuid(),
        artifactId: artifact.id,
        version,
        title,
        type: artifact.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: input.change_note ?? null,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      },
      options.versionCommit,
    );
    if (!committed) {
      throw await this.lostRace(artifact, input.parent_version);
    }

    if (rollingPrune) {
      await this.pruneRollingVersions(artifact, version, policy);
    }

    this.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await this.indexBacklinks(artifact, prepared.content, prepared.files);

    if (connectorTools !== artifact.connectorTools) {
      await this.repo.setArtifactConnectorTools(artifact.id, connectorTools, now);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.repo.setArtifactStorageMode(artifact.id, null, now);
    }
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.updated',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version,
        bytes: prepared.byteSize,
        parent_version: input.parent_version,
        client: actor.clientName,
        transpiled: prepared.transpiled,
        sanitized: prepared.sanitized,
      },
    });

    return {
      slug,
      url: artifactUrl(this.deps.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(prepared.note ? { note: prepared.note } : {}),
      ...(updateWarnings.length > 0 ? { warnings: updateWarnings } : {}),
      change_note: input.change_note ?? null,
    };
  }

  async patch(
    actor: Actor,
    slug: string,
    input: PatchArtifactInput,
    options: WriteOptions = {},
  ): Promise<PatchResult> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const artifact = access.artifact;
    // Metadata-only PATCH: unversioned fields never mint a version.
    if (input.patches === undefined) return this.updateMetadata(actor, access, input);
    assertParentVersion(input);
    assertValidMetadata({ 'Change note': input.change_note });
    const current = await loadVersion(this.repo, artifact, artifact.currentVersion, policy);

    let effectiveParentVersion = input.parent_version;
    let patchContent: string | null = null;
    let patchFiles: Record<string, string> | null = null;
    let appliedHunks = 0;

    if (
      artifact.type === MIME.BOARD &&
      input.parent_version !== artifact.currentVersion &&
      typeof current.content === 'string'
    ) {
      const baseRow = await this.repo.findVersion(artifact.id, input.parent_version);
      if (baseRow && typeof baseRow.content === 'string') {
        const basePatched = applyPatches({ kind: 'single', content: baseRow.content }, input.patches);
        if (!basePatched.ok) {
          throw unprocessable('patch_failed', basePatched.message, {
            index: basePatched.index,
            reason: basePatched.reason,
            ...(basePatched.file ? { file: basePatched.file } : {}),
            ...(basePatched.candidates ? { candidates: basePatched.candidates } : {}),
            ...(basePatched.match_lines ? { match_lines: basePatched.match_lines } : {}),
          });
        }
        try {
          const baseParsed = boardDocumentSchema.safeParse(JSON.parse(baseRow.content));
          const currentParsed = boardDocumentSchema.safeParse(JSON.parse(current.content));
          const incomingRaw = basePatched.target.kind === 'single' ? basePatched.target.content : '';
          const incomingParsed = boardDocumentSchema.safeParse(JSON.parse(incomingRaw));
          if (baseParsed.success && currentParsed.success && incomingParsed.success) {
            const merged = mergeBoardDocuments(baseParsed.data, currentParsed.data, incomingParsed.data);
            if (merged.ok) {
              patchContent = JSON.stringify(merged.merged, null, 2);
              appliedHunks = basePatched.applied_hunks;
              effectiveParentVersion = artifact.currentVersion;
            }
          }
        } catch {
          // Fall through to standard conflict check.
        }
      }
      await this.conflictIfStale(artifact, effectiveParentVersion);
    } else {
      await this.conflictIfStale(artifact, input.parent_version);
      const target = current.files
        ? ({ kind: 'bundle', files: current.files } as const)
        : ({ kind: 'single', content: current.content ?? '' } as const);
      const patched = applyPatches(target, input.patches);
      if (!patched.ok) {
        throw unprocessable('patch_failed', patched.message, {
          index: patched.index,
          reason: patched.reason,
          ...(patched.file ? { file: patched.file } : {}),
          ...(patched.candidates ? { candidates: patched.candidates } : {}),
          ...(patched.match_lines ? { match_lines: patched.match_lines } : {}),
        });
      }
      patchContent = patched.target.kind === 'single' ? patched.target.content : null;
      patchFiles = patched.target.kind === 'bundle' ? patched.target.files : null;
      appliedHunks = patched.applied_hunks;
    }

    const capabilities = (input.capabilities ?? artifact.capabilities) as Capability[];
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    this.checkCapabilities(capabilities, effectiveStorageMode, policy);
    const connectorTools: string[] = input.connector_tools ?? artifact.connectorTools;
    await this.checkConnectorTools(capabilities, connectorTools);
    const rollingPatchPrune = !artifact.legalHold;
    const addedConnectorTools = connectorTools.filter((tool) => !artifact.connectorTools.includes(tool));

    // M24: stage the applied hunk result as a proposal when the artifact is locked.
    const routedPatch = await this.routeToProposal(actor, artifact, access.role, {
      content: patchContent,
      files: patchFiles,
      baseVersion: effectiveParentVersion,
      changeNote: input.change_note,
      source: 'patch',
    });
    if (routedPatch) {
      return {
        ...this.proposalRoutedResult(artifact, routedPatch),
        applied_hunks: appliedHunks,
        change_note: null,
      };
    }

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'patch',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        addedConnectorTools,
        payload: {
          patches: input.patches,
          capabilities: input.capabilities ?? null,
          connector_tools: input.connector_tools ?? null,
          added_connector_tools: addedConnectorTools,
          parent_version: input.parent_version,
          change_note: input.change_note ?? null,
        },
      },
      options,
      addedConnectorTools.length > 0,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), applied_hunks: 0, change_note: null };
    }

    const prepared = await this.preparePayload(
      artifact.type,
      current.language,
      { content: patchContent, files: patchFiles, capabilities, change_note: input.change_note },
      policy,
    );

    const secretWarnings = await this.scanSecrets(actor, artifact, prepared);
    const htmlWarnings = this.scanHtmlWarnings(artifact.type, patchContent, patchFiles, policy);
    const patchWarnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const connectorToolsUnchanged =
      connectorTools.length === artifact.connectorTools.length &&
      connectorTools.every((tool) => artifact.connectorTools.includes(tool));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    if (
      prepared.contentSha256 === current.contentSha256 &&
      capabilitiesUnchanged &&
      storageModeUnchanged &&
      connectorToolsUnchanged
    ) {
      return {
        slug,
        url: artifactUrl(this.deps.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: prepared.sanitized,
        transpiled: prepared.transpiled,
        ...(prepared.note ? { note: prepared.note } : {}),
        ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
        applied_hunks: appliedHunks,
        change_note: current.changeNote,
        no_op: true,
      };
    }

    if (!rollingPatchPrune) {
      await this.assertVersionBudget(artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.repo.commitVersion(artifact.id, effectiveParentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities,
      changeNote: input.change_note ?? `${appliedHunks} patch hunk(s)`,
      createdBy: actor.userId,
      createdVia: actor.via === 'agent' ? actor.clientName : 'web',
      sessionId: actor.clientSessionId,
      createdAt: now,
    });
    if (!committed) {
      throw await this.lostRace(artifact, input.parent_version);
    }

    if (rollingPatchPrune) {
      await this.pruneRollingVersions(artifact, version, policy);
    }

    this.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await this.indexBacklinks(artifact, prepared.content, prepared.files);

    if (connectorTools !== artifact.connectorTools) {
      await this.repo.setArtifactConnectorTools(artifact.id, connectorTools, now);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.repo.setArtifactStorageMode(artifact.id, null, now);
    }
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.patched',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version,
        parent_version: input.parent_version,
        applied_hunks: appliedHunks,
        bytes: prepared.byteSize,
        client: actor.clientName,
      },
    });

    return {
      slug,
      url: artifactUrl(this.deps.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
      applied_hunks: appliedHunks,
      change_note: input.change_note ?? null,
    };
  }

  /**
   * Metadata-only PATCH (title/description/icon). These fields are unversioned, so no
   * version is minted and `current_version` stays put. A supplied `parent_version` is still
   * honored as a lock so a client working from a stale copy gets the usual 409 instead of
   * overwriting blind. Legal hold is respected: no version is rewritten or pruned, and the
   * audit row records the hold state at the time of the edit.
   */
  private async updateMetadata(actor: Actor, access: Access, input: PatchArtifactInput): Promise<PatchResult> {
    const artifact = access.artifact;
    assertValidMetadata({ Title: input.title, Description: input.description, 'Change note': input.change_note });
    await this.conflictIfStale(artifact, input.parent_version);
    const title = input.title ?? artifact.title;
    const description = input.description === undefined ? artifact.description : input.description;
    const icon = input.icon === undefined ? artifact.icon : input.icon;
    const result: PatchResult = {
      slug: artifact.slug,
      url: artifactUrl(this.deps.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
      applied_hunks: 0,
      change_note: input.change_note ?? null,
      metadata_updated: true,
      description,
      icon,
    };
    if (title === artifact.title && description === artifact.description && icon === artifact.icon) {
      return { ...result, no_op: true };
    }

    const fields: ('title' | 'description' | 'icon')[] = [];
    if (input.title !== undefined) fields.push('title');
    if (input.description !== undefined) fields.push('description');
    if (input.icon !== undefined) fields.push('icon');
    const now = Date.now();
    await this.repo.updateArtifactMeta(artifact.id, {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.icon === undefined ? {} : { icon: input.icon }),
      updatedAt: now,
    });
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.metadata_updated',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: artifact.slug,
        fields,
        version: artifact.currentVersion,
        legal_hold: artifact.legalHold,
        ...(input.change_note ? { change_note: input.change_note } : {}),
      },
    });
    return result;
  }

  /* ------------------------- restore / fork (M9) ----------------------- */

  /**
   * Additive restore (VS-4): write version `N+1` whose payload equals version `K`.
   * History stays append-only, so the intermediate versions remain intact.
   */
  async restore(
    actor: Actor,
    slug: string,
    input: { version: number; change_note?: string | undefined },
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const artifact = access.artifact;
    const source = await loadVersion(this.repo, artifact, input.version, policy);
    assertValidMetadata({ 'Change note': input.change_note });
    const current = await loadVersion(this.repo, artifact, artifact.currentVersion, policy);
    const capabilities = source.capabilities;
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    if (
      source.version === artifact.currentVersion ||
      (source.contentSha256 === current.contentSha256 &&
        source.language === current.language &&
        capabilitiesUnchanged &&
        storageModeUnchanged)
    ) {
      return {
        slug,
        url: artifactUrl(this.deps.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: false,
        transpiled: false,
        change_note: current.changeNote,
        no_op: true,
      };
    }

    this.checkCapabilities(capabilities, effectiveStorageMode, policy);
    const connectorTools: string[] = artifact.connectorTools;
    await this.checkConnectorTools(capabilities, connectorTools);
    const rollingPrune = !artifact.legalHold;
    if (!rollingPrune) {
      await this.assertVersionBudget(artifact, policy);
    }
    const changeNote = input.change_note ?? `Restored from version ${source.version}`;

    // M24: honor agent_proposal_lock just like update() and patch().
    const routed = options.skipProposalLock
      ? null
      : await this.routeToProposal(actor, artifact, access.role, {
          content: source.content,
          files: source.files,
          baseVersion: artifact.currentVersion,
          changeNote,
          change_note: changeNote,
          source: 'update',
        });
    if (routed) return { ...this.proposalRoutedResult(artifact, routed), change_note: null };

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'update',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        // A restore restores content and capabilities only; connector tools stay artifact-level.
        addedConnectorTools: [],
        payload: {
          content: source.content,
          files: source.files,
          capabilities,
          added_connector_tools: [],
          parent_version: artifact.currentVersion,
          change_note: changeNote,
        },
      },
      options,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), change_note: null };
    }

    const prepared = await this.preparePayload(
      artifact.type,
      source.language,
      { content: source.content, files: source.files, capabilities, change_note: changeNote },
      policy,
    );
    const secretWarnings = await this.scanSecrets(actor, artifact, prepared);

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.repo.commitVersion(artifact.id, artifact.currentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities,
      changeNote,
      createdBy: actor.userId,
      createdVia: actor.via === 'agent' ? actor.clientName : 'web',
      sessionId: actor.clientSessionId,
      createdAt: now,
    });
    if (!committed) {
      // A restore is authored against the version that was current when it was requested.
      throw await this.lostRace(artifact, artifact.currentVersion);
    }

    if (rollingPrune) {
      await this.pruneRollingVersions(artifact, version, policy);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.repo.setArtifactStorageMode(artifact.id, null, now);
    }

    this.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await this.indexBacklinks(artifact, prepared.content, prepared.files);
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.restored',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, from_version: source.version, version, client: actor.clientName },
    });

    return {
      slug,
      url: artifactUrl(this.deps.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
      change_note: changeNote,
    };
  }

  /** Capability set that operator policy still allows (RT-1, RT-2). */
  private permittedCapabilities(capabilities: Capability[], policy: PolicyValues): Capability[] {
    const enabled: Record<Capability, boolean> = {
      downloads: policy.CAP_DOWNLOADS,
      storage: policy.CAP_STORAGE,
      'ai.complete': policy.CAP_AI_COMPLETE,
      connectors: policy.CAP_CONNECTORS,
    };
    return capabilities.filter((capability) => enabled[capability] !== false);
  }

  /**
   * Fork into a new artifact owned by the caller (LC-7). Anyone who can read the source may
   * fork unless the owner disabled forking; lineage is recorded in `forked_from`.
   */
  async fork(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
    idempotencyKey?: string,
  ): Promise<ForkResult> {
    if (!actor.userId) throw accessDenied();
    const idempotency = {
      principalId: actor.userId,
      operation: 'artifact.fork',
      key: idempotencyKey,
      target: slug,
      input,
    };
    const replayed = await this.idempotency.replay<ForkResult>(idempotency, (reference) =>
      this.replayFork(actor, reference),
    );
    if (replayed !== null) return replayed;

    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const source = access.artifact;
    if (source.forkingDisabled) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner disabled forking for this artifact, so it cannot be copied into your library.',
      );
    }
    assertValidMetadata({ Title: input.title, Description: input.description });

    const current = await loadVersion(this.repo, source, source.currentVersion, policy);
    const capabilities = this.permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // Forking is a publish: an existing secret must not multiply across the library.
    await this.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? source.title;
    const sourceTags = await this.repo.listTags(source.id);
    const artifactId = uuid();
    const result: ForkResult = {
      slug: newSlug,
      url: artifactUrl(this.deps.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: source.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      forked_from: source.id,
      forked_from_slug: source.slug,
      forked_from_version: source.currentVersion,
    };
    const outcome = await this.idempotency.commit<ForkResult>(
      idempotency,
      async (tx) => {
        await tx.insertArtifact({
          id: artifactId,
          slug: newSlug,
          ownerId: actor.userId as string,
          type: source.type,
          title,
          icon: input.icon ?? source.icon,
          description: input.description ?? source.description,
          capabilities,
          storageMode,
          sessionId: actor.clientSessionId,
          forkedFrom: source.id,
          createdAt: now,
        });
        await tx.insertVersion({
          id: uuid(),
          artifactId,
          version: 1,
          title,
          type: source.type,
          language: prepared.language,
          content: prepared.content,
          files: prepared.files,
          compiledJs: prepared.compiledJs,
          contentSha256: prepared.contentSha256,
          byteSize: prepared.byteSize,
          capabilities,
          changeNote: `Forked from ${source.slug} v${source.currentVersion}`,
          createdBy: actor.userId,
          createdVia: actor.via === 'agent' ? actor.clientName : 'web',
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        // Tags belong to the fork mutation: a replay finds them already committed.
        for (const tag of sourceTags) await tx.insertTag(artifactId, tag, now);
        return {
          result,
          reference: {
            artifact_id: artifactId,
            slug: newSlug,
            version: 1,
            sanitized: prepared.sanitized,
            transpiled: prepared.transpiled,
            source_artifact_id: source.id,
            source_slug: source.slug,
            source_version: source.currentVersion,
          },
        };
      },
      (reference) => this.replayFork(actor, reference),
    );

    if (!outcome.replayed) {
      await this.indexBacklinks({ id: artifactId, slug: newSlug } as Artifact, prepared.content, prepared.files);
      await recordAudit(this.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'artifact.forked',
        artifactId,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug: newSlug,
          from_slug: source.slug,
          from_artifact_id: source.id,
          from_version: source.currentVersion,
          client: actor.clientName,
        },
      });
    }
    return outcome.result;
  }

  /**
   * Reauthorize a fork replay against both the source (still readable, forkable) and the
   * created artifact (still readable, within an artifact-scoped credential's allowlist).
   */
  private async replayFork(actor: Actor, reference: Record<string, unknown>): Promise<ForkResult> {
    const sourceSlug = typeof reference.source_slug === 'string' ? reference.source_slug : '';
    const sourceId = typeof reference.source_artifact_id === 'string' ? reference.source_artifact_id : '';
    const sourceVersion = typeof reference.source_version === 'number' ? reference.source_version : 0;
    if (!sourceSlug || !sourceId || sourceVersion < 1) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertReplayScope(actor, [sourceSlug]);
    const policy = await this.policy.get();
    const sourceAccess = await resolveAccess(this.repo, actor, sourceSlug, { policy });
    assertCan(sourceAccess, 'read', policy);
    if (sourceAccess.artifact.id !== sourceId) throw accessDenied();
    if (sourceAccess.artifact.forkingDisabled) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner disabled forking for this artifact, so it cannot be copied into your library.',
      );
    }
    const created = await this.replayCreate(actor, reference);
    return {
      ...created,
      forked_from: sourceId,
      forked_from_slug: sourceSlug,
      forked_from_version: sourceVersion,
    };
  }

  /**
   * Duplicate an owned artifact into a brand-new artifact of the same owner (LC-7).
   *
   * Unlike `fork`, this is owner-only and carries the uploaded asset rows across so a
   * duplicated report still renders its images. Asset bytes are content-addressed, so the
   * clone reuses the existing `sha256` blobs in the `AssetStore` instead of re-uploading;
   * deleting the original therefore leaves the duplicate's images intact.
   */
  async duplicate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): Promise<
    CreateResult & {
      duplicated_from: string;
      duplicated_from_slug: string;
      duplicated_from_version: number;
      assets_copied: number;
    }
  > {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    // LC-7: duplicating copies ownership-scoped state (assets), so it stays owner-only.
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    if (!actor.userId) throw accessDenied();
    assertValidMetadata({ Title: input.title, Description: input.description });
    const source = access.artifact;

    const current = await loadVersion(this.repo, source, source.currentVersion, policy);
    const capabilities = this.permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // A duplicate is a publish: an existing secret must not multiply across the library.
    await this.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? `${source.title} (copy)`;
    const artifactId = uuid();
    const sourceAssets = await this.repo.listAssets(source.id);
    const copiedAssets: ArtifactAsset[] = sourceAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.repo.transaction(async (tx) => {
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: source.type,
        title,
        icon: input.icon ?? source.icon,
        description: input.description ?? source.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      await tx.insertVersion({
        id: uuid(),
        artifactId,
        version: 1,
        title,
        type: source.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: `Duplicated from ${source.slug} v${source.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      // Content-addressed rows only: the blobs are already in the store, so the clone
      // survives deletion of the original (assets.remove keeps shared blobs).
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.repo.listTags(source.id);
    if (tags.length > 0) await this.repo.replaceTags(artifactId, tags, now);
    await this.indexBacklinks({ id: artifactId, slug: newSlug } as Artifact, prepared.content, prepared.files);

    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.duplicated',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        from_slug: source.slug,
        from_artifact_id: source.id,
        from_version: source.currentVersion,
        assets_copied: copiedAssets.length,
        client: actor.clientName,
      },
    });

    return {
      slug: newSlug,
      url: artifactUrl(this.deps.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: source.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      duplicated_from: source.id,
      duplicated_from_slug: source.slug,
      duplicated_from_version: source.currentVersion,
      assets_copied: copiedAssets.length,
    };
  }

  /** ED-4: a new version answers every open edit request for this artifact. */
  private async closePendingEdits(artifact: Artifact, version: number, ts: number): Promise<void> {
    const closed = await this.repo.resolveOpenPendingEdits(artifact.id, version, ts);
    if (closed > 0) {
      this.broker.publish(artifact.id, { type: 'resource_updated', reason: 'pending_edit' });
    }
  }

  /* ---------------------------- snapshots ------------------------------ */

  /**
   * Materialize an immutable version from a collaboration room (VS-5). Identical content is
   * deduplicated against the current version so periodic snapshots never spam history.
   */
  async commitCollabSnapshot(
    artifact: Artifact,
    snapshot: {
      content: string;
      capabilities: Capability[];
      changeNote: string;
      createdBy: string | null;
      createdVia: string;
      actorType: 'human' | 'agent' | 'system';
    },
  ): Promise<number | null> {
    const policy = await this.policy.get();
    const prepared = await this.preparePayload(
      artifact.type,
      null,
      { content: snapshot.content, files: null, capabilities: snapshot.capabilities },
      policy,
    );
    const current = await this.repo.findVersion(artifact.id, artifact.currentVersion);
    // Identical content is deduplicated, so a capped artifact with no edits stays quiet.
    if (current && current.contentSha256 === prepared.contentSha256) return null;
    const rollingPrune = !artifact.legalHold;
    if (!rollingPrune) {
      await this.assertVersionBudget(artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.repo.commitVersion(artifact.id, artifact.currentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities: snapshot.capabilities,
      changeNote: snapshot.changeNote,
      createdBy: snapshot.createdBy,
      createdVia: snapshot.createdVia,
      sessionId: null,
      createdAt: now,
    });
    if (!committed) return null;

    if (rollingPrune) {
      await this.pruneRollingVersions(artifact, version, policy);
    }

    this.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: snapshot.createdVia,
    });
    await this.closePendingEdits(artifact, version, now);
    await this.indexBacklinks(artifact, prepared.content, prepared.files);
    await recordAudit(this.repo, {
      ts: now,
      actorType: snapshot.actorType,
      actorId: snapshot.createdBy,
      action: 'artifact.snapshot',
      artifactId: artifact.id,
      details: { slug: artifact.slug, version, note: snapshot.changeNote, via: snapshot.createdVia },
    });
    return version;
  }

  /* ----------------------- templates & backlinks (M27) ---------------------- */

  /** Re-index outgoing `curio://` references after a publish (never fails the publish). */
  private async indexBacklinks(
    artifact: Artifact,
    content: string | null,
    files: Record<string, string> | null,
  ): Promise<void> {
    if (!this.backlinkSyncer) return;
    try {
      await this.backlinkSyncer({ id: artifact.id, slug: artifact.slug }, content, files);
    } catch (error) {
      this.deps.logger.warn('backlink_index_failed', { slug: artifact.slug, message: (error as Error).message });
    }
  }

  /** M27: owner (or operator) marks an artifact as a reusable organization template. */
  async markTemplate(
    actor: Actor,
    slug: string,
    input: {
      is_template: boolean;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    },
  ): Promise<{
    slug: string;
    is_template: boolean;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
  }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    const operator = actor.user?.isOperator === true;
    if (!hasRole(access.role, 'owner') && !operator) throw accessDenied();
    const category = input.category === undefined ? access.artifact.templateCategory : input.category;
    const visibility: 'workspace' | 'shared' = input.is_template
      ? (input.visibility ?? access.artifact.templateVisibility ?? 'shared')
      : 'shared';
    if (input.is_template && visibility === 'workspace') {
      const assets = await this.repo.listAssets(access.artifact.id);
      if (assets.some((asset) => asset.scanState !== 'clean')) {
        throw new ServiceError(
          422,
          'asset_scan_pending',
          'All uploaded assets must finish security scanning before publishing a workspace-wide template.',
        );
      }
    }
    const now = Date.now();
    await this.repo.setArtifactTemplate(
      access.artifact.id,
      input.is_template,
      input.is_template ? (category ?? null) : null,
      now,
      visibility,
    );
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: input.is_template ? 'artifact.template_enabled' : 'artifact.template_disabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, category: input.is_template ? (category ?? null) : null, visibility, operator },
    });
    return {
      slug,
      is_template: input.is_template,
      template_category: input.is_template ? (category ?? null) : null,
      template_visibility: visibility,
    };
  }

  /**
   * Create a separate, decoupled template artifact copy from an existing readable artifact.
   * Editing the original artifact never affects the saved template.
   */
  async saveAsTemplate(
    actor: Actor,
    slug: string,
    input: {
      title?: string | undefined;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    } = {},
  ): Promise<
    CreateResult & {
      source_slug: string;
      source_version: number;
      is_template: true;
      template_category: string | null;
      template_visibility: 'workspace' | 'shared';
      assets_copied: number;
    }
  > {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    const source = access.artifact;
    if (source.forkingDisabled && !hasRole(access.role, 'owner')) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner of this artifact has disabled copying/forking it.',
      );
    }
    assertValidMetadata({ Title: input.title });

    const visibility: 'workspace' | 'shared' = input.visibility ?? 'workspace';
    const category = input.category?.trim() ? input.category.trim() : null;
    const sourceAssets = await this.repo.listAssets(source.id);
    if (visibility === 'workspace' && sourceAssets.some((asset) => asset.scanState !== 'clean')) {
      throw new ServiceError(
        422,
        'asset_scan_pending',
        'All uploaded assets must finish security scanning before publishing a workspace-wide template.',
      );
    }

    const current = await loadVersion(this.repo, source, source.currentVersion, policy);
    const capabilities = this.permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    await this.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title?.trim() || source.title;
    const artifactId = uuid();
    const copiedAssets: ArtifactAsset[] = sourceAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.repo.transaction(async (tx) => {
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: source.type,
        title,
        icon: source.icon,
        description: source.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
        forkedFrom: source.id,
        isTemplate: true,
        templateCategory: category,
        templateVisibility: visibility,
        createdAt: now,
      });
      await tx.insertVersion({
        id: uuid(),
        artifactId,
        version: 1,
        title,
        type: source.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: `Saved as template from ${source.slug} v${source.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.repo.listTags(source.id);
    if (tags.length > 0) await this.repo.replaceTags(artifactId, tags, now);
    await this.indexBacklinks({ ...source, id: artifactId, slug: newSlug }, prepared.content, prepared.files);

    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.save_as_template',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        source_slug: source.slug,
        source_artifact_id: source.id,
        source_version: source.currentVersion,
        category,
        visibility,
        assets_copied: copiedAssets.length,
        client: actor.clientName,
      },
    });

    return {
      slug: newSlug,
      url: artifactUrl(this.deps.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: source.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      source_slug: source.slug,
      source_version: source.currentVersion,
      is_template: true,
      template_category: category,
      template_visibility: visibility,
      assets_copied: copiedAssets.length,
    };
  }

  /**
   * M27: create a new artifact owned by the caller from a readable template, copying the
   * current version, uploaded assets, and tags, and recording lineage in `forked_from`.
   */
  async instantiate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): Promise<CreateResult & { forked_from: string; forked_from_slug: string; forked_from_version: number; assets_copied: number }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    const template = access.artifact;
    if (!template.isTemplate) {
      throw new ServiceError(
        400,
        'not_a_template',
        `"${template.title}" is not published as a template, so it cannot be instantiated. Ask its owner to enable the Template toggle in the Share dialog.`,
      );
    }
    assertValidMetadata({ Title: input.title, Description: input.description });

    const current = await loadVersion(this.repo, template, template.currentVersion);
    const capabilities = this.permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (template.storageMode ?? 'shared') : null;
    const prepared = await this.preparePayload(
      template.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // Instantiating is a publish: an existing secret must not multiply across the library.
    await this.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? template.title;
    const artifactId = uuid();
    const templateAssets = await this.repo.listAssets(template.id);
    const copiedAssets: ArtifactAsset[] = templateAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.repo.transaction(async (tx) => {
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: template.type,
        title,
        icon: input.icon ?? template.icon,
        description: input.description ?? template.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
        forkedFrom: template.id,
        createdAt: now,
      });
      await tx.insertVersion({
        id: uuid(),
        artifactId,
        version: 1,
        title,
        type: template.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: `Created from template ${template.slug} v${template.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.repo.listTags(template.id);
    if (tags.length > 0) await this.repo.replaceTags(artifactId, tags, now);
    await this.indexBacklinks({ ...template, id: artifactId, slug: newSlug }, prepared.content, prepared.files);

    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.instantiated',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        template_slug: template.slug,
        template_artifact_id: template.id,
        template_version: template.currentVersion,
        assets_copied: copiedAssets.length,
        client: actor.clientName,
      },
    });

    return {
      slug: newSlug,
      url: artifactUrl(this.deps.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: template.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      forked_from: template.id,
      forked_from_slug: template.slug,
      forked_from_version: template.currentVersion,
      assets_copied: copiedAssets.length,
    };
  }

  /* ------------------------------- delete ------------------------------ */

  async remove(
    actor: Actor,
    slug: string,
    options: { permanent?: boolean; skipDeleteGate?: boolean } = {},
  ): Promise<
    | { deleted: true; slug: string; permanent: boolean; purge_after: number | null; grace_days: number }
    | { deleted: false; pending_confirmation: true; confirmation_id: string; confirmation_url: string; code: string; expires_at: number }
  > {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    assertCan(access, 'delete', policy);
    const artifact = access.artifact;
    // CM-8 legal hold: deletion (manual or automated) is refused while the hold is active.
    if (artifact.legalHold) {
      throw new ServiceError(
        409,
        'legal_hold',
        `"${artifact.title}" is under legal hold (${artifact.legalHoldReason ?? 'no reason recorded'}), so it cannot be deleted. ` +
          'Ask an operator to release the hold first.',
        { slug: artifact.slug, legal_hold_reason: artifact.legalHoldReason },
      );
    }

    // `skipDeleteGate` is set only by the HL-2 executor replaying an approved confirmation.
    if (actor.via === 'agent' && this.pendingDeleteGate && !options.skipDeleteGate) {
      const pending = await this.pendingDeleteGate(actor, artifact);
      if (pending) {
        return {
          deleted: false,
          pending_confirmation: true,
          confirmation_id: pending.id,
          confirmation_url: pending.confirmation_url,
          code: pending.code,
          expires_at: pending.expires_at,
        };
      }
    }

    const now = Date.now();
    const graceDays = Math.max(0, policy.RETENTION_PURGE_GRACE_DAYS ?? 7);
    const permanent = options.permanent === true;
    if (permanent) {
      const assetShas = this.deps.assetStore
        ? [...new Set((await this.repo.listAssets(artifact.id)).map((a) => a.sha256))]
        : [];
      const purged = await this.repo.purgeArtifact(artifact.id);
      if (purged) {
        if (this.deps.assetStore && assetShas.length > 0) {
          for (const sha of assetShas) {
            if ((await this.repo.countAssetsBySha(sha)) === 0) {
              await this.deps.assetStore.delete(sha).catch((err: unknown) => {
                this.deps.logger.warn('artifact_purge_asset_delete_failed', { sha, message: (err as Error).message });
              });
            }
          }
        }
        this.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
        await recordAudit(this.repo, {
          ts: now,
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'artifact.purged',
          artifactId: artifact.id,
          ip: actor.ip,
          userAgent: actor.userAgent,
          sessionId: actor.sessionId,
          details: { slug, permanent: true, client: actor.clientName },
        });
      }
      return { deleted: true, slug, permanent: true, purge_after: null, grace_days: graceDays };
    }

    const purgeAfter = now + graceDays * 24 * 3600 * 1000;
    await this.repo.softDeleteArtifact(artifact.id, now, purgeAfter);
    this.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
    await recordAudit(this.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.deleted',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, permanent: false, purge_after: purgeAfter, grace_days: graceDays, client: actor.clientName },
    });
    return { deleted: true, slug, permanent: false, purge_after: purgeAfter, grace_days: graceDays };
  }

  /* ---------------------------- downloads ------------------------------ */

  async download(
    actor: Actor,
    slug: string,
    options: { version?: number | undefined } = {},
  ): Promise<{ filename: string; contentType: string; body: Uint8Array; bundling: boolean }> {
    const policy = await this.policy.get();
    const access = await resolveAccess(this.repo, actor, slug, { policy });
    const artifact = access.artifact;

    if (access.anonymous) {
      if (!artifact.capabilities.includes('downloads') || !policy.CAP_DOWNLOADS) {
        throw accessDenied();
      }
    } else {
      assertCan(access, 'download', policy);
    }

    const versionNumber = resolveDownloadVersion(access, options.version);
    const version = await loadVersion(this.repo, artifact, versionNumber, policy);

    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: access.anonymous ? 'anonymous' : actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.downloaded',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: {
        slug,
        version: versionNumber,
        bundle: version.files !== null,
        public_link: access.viaPublicLink,
      },
    });

    if (version.files) {
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      for (const [path, value] of Object.entries(version.files)) {
        const check = validateBundlePath(path);
        if (!check.ok) continue;
        zip.file(path, value);
      }
      const buffer = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
      const total = buffer.byteLength;
      if (total > policy.MAX_DOWNLOAD_BYTES) {
        throw payloadTooLarge(
          `Download would be ${total} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
          { limit: policy.MAX_DOWNLOAD_BYTES, observed: total },
        );
      }
      return {
        filename: `${slug}-v${versionNumber}.zip`,
        contentType: 'application/zip',
        body: buffer,
        bundling: true,
      };
    }

    const text = version.content ?? '';
    const body = new TextEncoder().encode(text);
    if (body.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Download is ${body.byteLength} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: body.byteLength },
      );
    }
    return {
      filename: `${slug}.${extensionForMime(artifact.type)}`,
      contentType: artifact.type === MIME.CODE ? 'text/plain' : artifact.type,
      body,
      bundling: false,
    };
  }

  /** Label used in audit entries and emails. */
  kindLabel(type: string): string {
    return artifactKindLabel(type);
  }
}

function resolveDownloadVersion(access: Access, requested: number | undefined): number {
  const current = access.artifact.currentVersion;
  if (requested === undefined) return current;
  if (access.anonymous && requested !== current) throw accessDenied();
  return requested;
}
