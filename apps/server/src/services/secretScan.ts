/**
 * Publish-time secret scanning (CM-8).
 *
 * Deterministic, low-false-positive rules for common credential formats, run on every
 * create/update/patch across single-file content and every bundle file. Matches are
 * reported with rule + position + a **redacted** snippet; the raw secret never reaches an
 * HTTP response, a log line, or an audit row.
 */

export interface SecretFinding {
  rule: string;
  file: string | null;
  line: number;
  column: number;
  /** Masked match (prefix preserved, rest replaced) — never the full secret. */
  redacted_match: string;
}

export interface SecretScanInput {
  content: string | null;
  files: Record<string, string> | null;
}

export const MAX_SECRET_FINDINGS = 50;

interface SecretRule {
  id: string;
  description: string;
  pattern: RegExp;
  /** Characters of the match to keep visible for operator triage. */
  keep?: number;
}

export const SECRET_RULES: SecretRule[] = [
  {
    id: 'aws_access_key_id',
    description: 'AWS access key id',
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g,
    keep: 4,
  },
  {
    id: 'aws_secret_access_key',
    description: 'AWS secret access key',
    pattern:
      /\b(?:aws[_-]?)?secret[_-]?access[_-]?key\b["']?\s*[:=]\s*(?:["'][A-Za-z0-9_\-/+=]{20,}["']|[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=]))/gi,
    keep: 0,
  },
  {
    id: 'github_token',
    description: 'GitHub personal access token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
    keep: 4,
  },
  {
    id: 'gitlab_token',
    description: 'GitLab personal access token',
    pattern: /\bglpat-[A-Za-z0-9_-]{20,255}\b/g,
    keep: 6,
  },
  {
    id: 'anthropic_key',
    description: 'Anthropic API key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,200}\b/g,
    keep: 7,
  },
  {
    id: 'openai_key',
    description: 'OpenAI API key',
    pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,200}\b/g,
    keep: 3,
  },
  {
    id: 'slack_token',
    description: 'Slack token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,200}\b/g,
    keep: 5,
  },
  {
    id: 'curio_token',
    description: 'Curio API token',
    pattern: /\bcurio_[A-Za-z0-9]{4,12}_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    keep: 8,
  },
  {
    id: 'private_key',
    description: 'PEM private key block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    keep: 20,
  },
  {
    id: 'bearer_literal',
    description: 'Hard-coded bearer token',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/g,
    keep: 7,
  },
  {
    id: 'generic_credential_assignment',
    description: 'Hard-coded credential assignment',
    pattern:
      /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|client[_-]?secret|password|passwd)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-/+=]{20,}["']/gi,
    keep: 0,
  },
];

/** Mask a match so the response proves detection without leaking the credential. */
export function redactSecret(match: string, keep = 4): string {
  const visible = Math.max(0, Math.min(keep, match.length));
  return `${match.slice(0, visible)}${'*'.repeat(Math.min(24, Math.max(4, match.length - visible)))}`;
}

/** 1-based line/column of a match offset. */
function positionOf(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/** Scan one text blob; findings are ordered by position, de-duplicated by span, and capped. */
export function scanText(text: string, file: string | null): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seenOffsets = new Set<number>();
  for (const rule of SECRET_RULES) {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`);
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      const offset = match.index ?? 0;
      if (seenOffsets.has(offset)) continue;
      seenOffsets.add(offset);
      const { line, column } = positionOf(text, offset);
      findings.push({
        rule: rule.id,
        file,
        line,
        column,
        redacted_match: redactSecret(value, rule.keep ?? 4),
      });
    }
  }
  return findings
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .slice(0, MAX_SECRET_FINDINGS);
}

/** Scan an artifact payload (single content or every bundle file). */
export function scanForSecrets(input: SecretScanInput): SecretFinding[] {
  if (input.files) {
    const findings: SecretFinding[] = [];
    for (const [path, text] of Object.entries(input.files)) {
      findings.push(...scanText(text, path));
      if (findings.length >= MAX_SECRET_FINDINGS) {
        return findings.slice(0, MAX_SECRET_FINDINGS);
      }
    }
    return findings;
  }
  if (input.content === null || input.content.length === 0) return [];
  return scanText(input.content, null);
}

export type SecretScanMode = 'block' | 'warn' | 'off';

/** Human-readable, non-leaking summary for an HTTP error. */
export function describeFindings(findings: SecretFinding[], action = 'Publishing'): string {
  const first = findings[0];
  if (!first) return 'A secret was detected.';
  const formatOne = (finding: SecretFinding): string => {
    const where = finding.file ? `file "${finding.file}" ` : '';
    return `${where}line ${finding.line}, column ${finding.column} (${finding.rule}: ${finding.redacted_match})`;
  };
  if (findings.length === 1) {
    const where = first.file ? `file "${first.file}" ` : '';
    return (
      `${action} was blocked because ${where}line ${first.line}, column ${first.column} looks like a ${first.rule} ` +
      `(${first.redacted_match}). ` +
      'Remove the credential, load it from the environment, and try again. To allow anyway, an operator can set SECRET_SCAN_MODE=warn.'
    );
  }
  const preview = findings.slice(0, 10).map(formatOne).join('; ');
  const extra = findings.length > 10 ? `; plus ${findings.length - 10} more` : '';
  return (
    `${action} was blocked because ${findings.length} potential secrets were detected: ${preview}${extra}. ` +
    'Remove the credentials, load them from the environment, and try again. To allow anyway, an operator can set SECRET_SCAN_MODE=warn.'
  );
}
