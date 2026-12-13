/**
 * Publish preparation and validation.
 *
 * Everything here runs before a version row exists: capability/connector policy checks,
 * payload size and encoding gates, bundle path validation, transpilation, sanitization,
 * per-type schema validation, and the secret/markup scans. Both the publish path and the
 * proposal path (`prepareAndScan`) use these functions, so a staged proposal is subject to
 * exactly the same checks as a direct write.
 */

import {
  CODE_LANGUAGES,
  MIME,
  boardDocumentSchema,
  isBundleCapable,
  validateBundle,
  validateBundlePath,
  validateExcalidraw,
  utf8ByteSize,
  type Capability,
} from '@curio/shared';
import type { Actor } from '../../context.js';
import type { Artifact } from '../../db/types.js';
import { recordAudit } from '../audit.js';
import {
  ServiceError,
  capabilityBlocked,
  invalidRequest,
  payloadTooLarge,
  unprocessable,
} from '../errors.js';
import type { PolicyValues } from '../policy.js';
import { sanitizeSvg, validateSvgWellFormedness } from '../sanitize.js';
import { describeFindings, scanForSecrets, type SecretFinding } from '../secretScan.js';
import { transpile } from '../transpile.js';
import type { ArtifactContext } from './context.js';
import {
  assertValidText,
  contentSha256,
  type PreparedPayload,
  type PublishWarning,
  type VersionPayload,
} from './types.js';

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

/** Capability set that operator policy still allows (RT-1, RT-2). */
export function permittedCapabilities(capabilities: Capability[], policy: PolicyValues): Capability[] {
  const enabled: Record<Capability, boolean> = {
    downloads: policy.CAP_DOWNLOADS,
    storage: policy.CAP_STORAGE,
    'ai.complete': policy.CAP_AI_COMPLETE,
    connectors: policy.CAP_CONNECTORS,
  };
  return capabilities.filter((capability) => enabled[capability] !== false);
}

export class ArtifactPublishing {
  constructor(private readonly ctx: ArtifactContext) {}

  checkCapabilities(capabilities: Capability[], storageMode: string | null, policy: PolicyValues): void {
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
  async checkConnectorTools(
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
    await this.ctx.hooks.connectorToolsValidator?.(connectorTools);
  }

  /**
   * CM-8: scan the payload that would be persisted. `block` rejects the write, `warn`
   * publishes and audits the finding, `off` skips scanning entirely.
   */
  async scanSecrets(
    actor: Actor,
    artifact: Artifact | null,
    prepared: { content: string | null; files: Record<string, string> | null },
  ): Promise<SecretFinding[]> {
    const mode = this.ctx.secretScan?.mode ?? 'off';
    if (mode === 'off') return [];
    const findings = scanForSecrets({ content: prepared.content, files: prepared.files });
    if (findings.length === 0) return [];
    // Never store the raw secret: audit rows and errors carry the redacted snippet only.
    await recordAudit(this.ctx.repo, {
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
    this.ctx.logger.warn('secret_detected_published', { rule: findings[0]?.rule, count: findings.length });
    return findings;
  }

  /**
   * Publish-time notices for markup the sandbox or sanitizer constrains. Scans the submitted
   * (pre-sanitize) `text/html` or `image/svg+xml` content and the markup files of an HTML
   * bundle for external `<script src>`/`<link href>` and known CDN URLs, inline `<script>`
   * blocks and `on*=` handlers, `<script>` and external `href`/`xlink:href` inside SVG, and
   * `<!DOCTYPE ... ENTITY>` declarations. Warnings only: nothing here blocks a publish.
   */
  scanHtmlWarnings(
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
        this.ctx.logger.warn('svg_sanitized', { removed: result.removed });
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
    const policy = await this.ctx.policy.get();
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
}
