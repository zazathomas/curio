/**
 * Extract and validate the `curio-mcp` CLI invocations shown in user-facing docs and
 * command strings. The core extraction and validation functions are pure so the Vitest
 * suite and `scripts/check-mcp-package.mjs` validate the same documented surface.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const PINNED_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HELP_NAMES = new Set(['help', '--help', '-h']);
const CLI_ENTRY = 'packages/curio-mcp/dist/cli.js';

/** Real docs currently contain ~100 invocations; keep a floor so a broken extractor cannot pass. */
export const MIN_DOCUMENTED_COMMANDS = 60;

/**
 * Recursively list Markdown files under `dir`, sorted by their repo-relative path.
 * Returns POSIX-style relative paths.
 */
async function listMarkdownFiles(repoRoot, relativeDir) {
  const absoluteDir = path.join(repoRoot, relativeDir);
  const entries = await readdir(absoluteDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.posix.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(repoRoot, relative)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(relative);
    }
  }
  return files.sort();
}

/** Read every document and UI command-string source that the docs check covers. */
export async function loadDocumentedSources(repoRoot) {
  const docs = await listMarkdownFiles(repoRoot, 'docs');
  const references = await listMarkdownFiles(repoRoot, 'packages/curio-mcp/references');
  const files = [
    'README.md',
    ...docs,
    'packages/curio-mcp/README.md',
    'packages/curio-mcp/SKILL.md',
    ...references,
    'apps/web/src/pages/SettingsPage.tsx',
    'apps/web/src/lib/onboarding.ts',
    'apps/web/src/pages/GalleryPage.tsx',
  ];
  return Promise.all(
    files.map(async (file) => ({
      file,
      kind: file.endsWith('.md') ? 'markdown' : 'typescript',
      text: await readFile(path.join(repoRoot, file), 'utf8'),
    })),
  );
}

/** Split shell-like text into tokens, dropping an unquoted trailing `#` comment. */
function tokenizeShell(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    const next = text[index + 1];
    if (quote) {
      if (ch === quote) {
        quote = null;
        started = true;
      } else if (ch === '\\' && quote === '"' && next !== undefined) {
        current += next;
        index += 1;
        started = true;
      } else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (ch === '#' && current === '' && (index === 0 || /\s/.test(text[index - 1]))) break;
    if (/\s/.test(ch)) {
      if (current !== '' || started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      current += next;
      index += 1;
      started = true;
      continue;
    }
    current += ch;
    started = true;
  }
  if (current !== '' || started) tokens.push(current);
  return tokens;
}

function normalizeFlagToken(token) {
  return token.replace(/^[\[(]+/, '').replace(/[\])},;.]+$/, '');
}

function flagNameFromToken(token) {
  const cleaned = normalizeFlagToken(token);
  if (!cleaned.startsWith('--')) return null;
  const name = cleaned.slice(2).split('=')[0];
  return name.length > 0 ? name : null;
}

function extractFlagsFromTokens(tokens) {
  const flags = [];
  for (const token of tokens) {
    const name = flagNameFromToken(token);
    if (name && !flags.includes(name)) flags.push(name);
  }
  return flags;
}

function extractFlagsFromHelpLine(line) {
  const flags = [];
  for (const match of line.matchAll(/--[a-z][a-z0-9-]*/gi)) {
    const name = match[0].slice(2);
    if (!flags.includes(name)) flags.push(name);
  }
  return new Set(flags);
}

/**
 * Parse a single logical invocation line. Returns null when the text does not start with a
 * recognised `curio-mcp` invocation (prose, another package path, `pnpm --filter`, ...).
 */
function extractInvocationFromText(text, file, line) {
  const normalized = text.replace(/\\\r?\n\s*/g, ' ').trim();
  if (!normalized) return null;
  const tokens = tokenizeShell(normalized);
  let cursor = 0;
  if (tokens[cursor] === '$') cursor += 1;
  while (cursor < tokens.length && ENV_ASSIGNMENT.test(tokens[cursor])) cursor += 1;

  let pinnedVersion = null;
  let invalidPackage = null;

  const consumeCurioMcp = (token) => {
    if (token === 'curio-mcp') return true;
    const match = /^curio-mcp@(.+)$/.exec(token);
    if (!match) return false;
    if (PINNED_VERSION.test(match[1])) {
      pinnedVersion = match[1];
    } else {
      invalidPackage = token;
    }
    return true;
  };

  let matched = false;
  if (tokens[cursor] === 'npx') {
    let nextIndex = cursor + 1;
    if (tokens[nextIndex] === '-y' || tokens[nextIndex] === '--yes') nextIndex += 1;
    if (tokens[nextIndex] !== undefined && consumeCurioMcp(tokens[nextIndex])) {
      cursor = nextIndex + 1;
      matched = true;
    }
  } else if (tokens[cursor] === 'node' && tokens[cursor + 1] === CLI_ENTRY) {
    cursor += 2;
    matched = true;
  } else if (tokens[cursor] !== undefined && consumeCurioMcp(tokens[cursor])) {
    cursor += 1;
    matched = true;
  }
  if (!matched) return null;

  const rest = tokens.slice(cursor);
  let command = null;
  let agentSubcommand = null;
  let serviceAction = null;
  let flags = [];
  if (invalidPackage !== null) {
    command = invalidPackage;
  } else if (rest.length > 0) {
    // Plain-text architecture diagrams sometimes start a line with `curio-mcp <arrow>`.
    if (/^[-=<>|]{2,}$/.test(rest[0])) return null;
    command = rest[0];
    if (command === 'agent') {
      const sub = rest[1];
      if (sub !== undefined && !sub.startsWith('-')) {
        agentSubcommand = normalizeFlagToken(sub);
        if (agentSubcommand === 'service') {
          const action = rest[2];
          if (action !== undefined && !action.startsWith('-') && !action.startsWith('[')) {
            serviceAction = normalizeFlagToken(action);
          }
        }
      }
    }
    flags = extractFlagsFromTokens(rest.slice(1));
  }

  return { file, line, text: normalized, command, agentSubcommand, serviceAction, flags, pinnedVersion };
}

function pushInvocation(invocation, commands, pinned) {
  if (!invocation) return;
  if (invocation.pinnedVersion) pinned.push(invocation);
  else commands.push(invocation);
}

function processFenceLines(fenceLines, file, commands, pinned) {
  for (let index = 0; index < fenceLines.length; index += 1) {
    const first = fenceLines[index];
    const startLine = first.line;
    let logical = first.text;
    while (/\\\s*$/.test(logical) && index + 1 < fenceLines.length) {
      logical = `${logical.replace(/\\\s*$/, ' ')}${fenceLines[index + 1].text.trimStart()}`;
      index += 1;
    }
    const trimmed = logical.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    pushInvocation(extractInvocationFromText(trimmed, file, startLine), commands, pinned);
  }
}

function extractMarkdownCommands(file, text) {
  const commands = [];
  const pinned = [];
  let line = 1;
  let index = 0;
  while (index < text.length) {
    const atLineStart = index === 0 || text[index - 1] === '\n';
    if (atLineStart) {
      const lineEnd = text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index);
      const lineText = text.slice(index, lineEnd);
      const fence = /^(\s*)(`{3,}|~{3,})/.exec(lineText);
      if (fence) {
        const marker = fence[2][0];
        const minLength = fence[2].length;
        index = lineEnd < text.length ? lineEnd + 1 : lineEnd;
        line += 1;
        const fenceLines = [];
        while (index < text.length) {
          const end = text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index);
          const currentLineText = text.slice(index, end);
          if (new RegExp(`^\\s*${marker}{${minLength},}\\s*$`).test(currentLineText)) {
            index = end < text.length ? end + 1 : end;
            line += 1;
            break;
          }
          fenceLines.push({ text: currentLineText, line });
          index = end < text.length ? end + 1 : end;
          line += 1;
        }
        processFenceLines(fenceLines, file, commands, pinned);
        continue;
      }
    }
    if (text[index] === '`') {
      let run = 0;
      while (text[index + run] === '`') run += 1;
      const close = text.indexOf('`'.repeat(run), index + run);
      if (close !== -1) {
        const content = text.slice(index + run, close);
        const firstNonWhitespace = content.search(/\S/);
        if (firstNonWhitespace !== -1) {
          const leading = content.slice(0, firstNonWhitespace);
          const startLine = line + (leading.match(/\n/g) ?? []).length;
          const normalized = content.replace(/\\\r?\n\s*/g, ' ').trim();
          pushInvocation(extractInvocationFromText(normalized, file, startLine), commands, pinned);
        }
        const consumed = text.slice(index, close + run);
        line += (consumed.match(/\n/g) ?? []).length;
        index = close + run;
        continue;
      }
      index += run;
      continue;
    }
    if (text[index] === '\n') line += 1;
    index += 1;
  }
  commands.sort((a, b) => a.line - b.line);
  pinned.sort((a, b) => a.line - b.line);
  return { commands, pinned };
}

function readQuotedLiteral(text, start, quote) {
  let index = start + 1;
  let value = '';
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      const escaped = text[index + 1];
      value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
      index += 2;
      continue;
    }
    if (ch === quote) {
      index += 1;
      break;
    }
    value += ch;
    index += 1;
  }
  const source = text.slice(start, index);
  return { value, end: index, newlines: (source.match(/\n/g) ?? []).length };
}

function readTemplateLiteral(text, start) {
  let index = start + 1;
  let value = '';
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      const escaped = text[index + 1];
      value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
      index += 2;
      continue;
    }
    if (ch === '`') {
      index += 1;
      break;
    }
    if (ch === '$' && text[index + 1] === '{') {
      value += '${';
      index += 2;
      let depth = 1;
      while (index < text.length && depth > 0) {
        const nested = text[index];
        if (nested === '{') depth += 1;
        else if (nested === '}') depth -= 1;
        value += nested;
        index += 1;
      }
      continue;
    }
    value += ch;
    index += 1;
  }
  const source = text.slice(start, index);
  return { value, end: index, newlines: (source.match(/\n/g) ?? []).length };
}

function collectConstStrings(text) {
  const values = new Map();
  const pattern = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?=['"`])/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const quoteIndex = match.index + match[0].length;
    const quote = text[quoteIndex];
    const read = quote === '`' ? readTemplateLiteral(text, quoteIndex) : readQuotedLiteral(text, quoteIndex, quote);
    const trailing = /^\s*(?:;|\r?\n|$)/.test(text.slice(read.end));
    if (trailing && !read.value.includes('${')) values.set(match[1], read.value);
  }
  return values;
}

function substituteConstStrings(value, constStrings) {
  return value.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, name) =>
    constStrings.has(name) ? constStrings.get(name) : whole,
  );
}

function scanTypeScriptText(text) {
  const literals = [];
  const masked = text.split('');
  let index = 0;
  let line = 1;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === '\n') {
      line += 1;
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index);
      for (let position = index; position < end; position += 1) masked[position] = ' ';
      index = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', index + 2);
      const stop = close === -1 ? text.length : close + 2;
      for (let position = index; position < stop; position += 1) {
        if (text[position] !== '\n') masked[position] = ' ';
      }
      line += (text.slice(index, stop).match(/\n/g) ?? []).length;
      index = stop;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const read = readQuotedLiteral(text, index, ch);
      literals.push({ value: read.value, line });
      for (let position = index; position < read.end; position += 1) {
        if (text[position] !== '\n') masked[position] = ' ';
      }
      line += read.newlines;
      index = read.end;
      continue;
    }
    if (ch === '`') {
      const read = readTemplateLiteral(text, index);
      literals.push({ value: read.value, line });
      for (let position = index; position < read.end; position += 1) {
        if (text[position] !== '\n') masked[position] = ' ';
      }
      line += read.newlines;
      index = read.end;
      continue;
    }
    index += 1;
  }
  return { literals, masked: masked.join('') };
}

const INVOCATION_START =
  /(?<![\w./@-])(?:npx\s+(?:(?:-y|--yes)\s+)?curio-mcp(?:@[^\s`'"]*)?|node\s+packages\/curio-mcp\/dist\/cli\.js|curio-mcp(?:@[^\s`'"]*)?)/g;

function extractTypeScriptCommands(file, text) {
  const commands = [];
  const pinned = [];
  const constStrings = collectConstStrings(text);
  const { literals, masked } = scanTypeScriptText(text);

  for (const literal of literals) {
    const candidate = substituteConstStrings(literal.value, constStrings).replace(/\\\r?\n\s*/g, ' ').trim();
    if (/^curio-mcp@\S+$/.test(candidate)) continue;
    pushInvocation(
      extractInvocationFromText(candidate, file, literal.line),
      commands,
      pinned,
    );
  }

  const lines = masked.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineText = lines[lineIndex];
    INVOCATION_START.lastIndex = 0;
    const match = INVOCATION_START.exec(lineText);
    if (!match) continue;
    let end = lineText.length;
    for (const delimiter of ['<', '`', '"', "'"]) {
      const position = lineText.indexOf(delimiter, match.index + match[0].length);
      if (position !== -1 && position < end) end = position;
    }
    const candidate = lineText.slice(match.index, end).trim();
    pushInvocation(
      extractInvocationFromText(candidate, file, lineIndex + 1),
      commands,
      pinned,
    );
  }

  commands.sort((a, b) => a.line - b.line);
  pinned.sort((a, b) => a.line - b.line);
  return { commands, pinned };
}

/**
 * Extract documented invocations from `sources` (`{ file, kind, text }`).
 * Pinned package versions (for example `curio-mcp@1.0.0`) are returned separately.
 */
export function extractDocumentedCommands(sources) {
  const commands = [];
  const pinned = [];
  for (const source of sources) {
    const kind = source.kind ?? (source.file.endsWith('.md') ? 'markdown' : 'typescript');
    const extracted =
      kind === 'markdown'
        ? extractMarkdownCommands(source.file, source.text)
        : extractTypeScriptCommands(source.file, source.text);
    commands.push(...extracted.commands);
    pinned.push(...extracted.pinned);
  }
  return { commands, pinned };
}

function parseUsageLines(text, model) {
  for (const rawLine of text.split(/\r?\n/)) {
    if (!/^\s+curio-mcp(?:\s|$)/.test(rawLine)) continue;
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    const tokens = line.split(/\s+/);
    if (tokens.length === 1) {
      model.proxy = true;
      continue;
    }
    const commandToken = tokens[1];
    if (commandToken === 'agent') {
      const subToken = tokens[2];
      if (!subToken) continue;
      const subcommands = subToken.split('|').filter(Boolean);
      if (subcommands.includes('service') && tokens[3]?.includes('|')) {
        const actions = new Set(tokens[3].split('|').filter(Boolean));
        const serviceFlags = extractFlagsFromHelpLine(tokens.slice(4).join(' '));
        for (const subcommand of subcommands) {
          const existing = model.agent.subcommands.get(subcommand) ?? { flags: new Set(), service: null };
          if (subcommand === 'service') existing.service = { actions, flags: serviceFlags };
          model.agent.subcommands.set(subcommand, existing);
        }
      } else {
        const flags = extractFlagsFromHelpLine(tokens.slice(3).join(' '));
        for (const subcommand of subcommands) {
          const existing = model.agent.subcommands.get(subcommand) ?? { flags: new Set(), service: null };
          for (const flag of flags) existing.flags.add(flag);
          model.agent.subcommands.set(subcommand, existing);
        }
      }
      continue;
    }
    model.commands.set(commandToken, { flags: extractFlagsFromHelpLine(tokens.slice(2).join(' ')) });
  }
}

/**
 * Parse the `curio-mcp help` and `curio-mcp agent help` usage lines into commands,
 * subcommands, service actions and per-command flags.
 */
export function parseHelpUsage(helpText, agentHelpText = '') {
  const model = {
    proxy: false,
    commands: new Map(),
    agent: { subcommands: new Map() },
  };
  parseUsageLines(helpText, model);
  parseUsageLines(agentHelpText, model);
  return model;
}

function locationOf(invocation) {
  return `${invocation.file}:${invocation.line} \`${invocation.text}\``;
}

function missingFlags(invocation, allowed, label) {
  const errors = [];
  for (const flag of invocation.flags) {
    if (!allowed.has(flag)) {
      errors.push(`${locationOf(invocation)}: unknown flag "--${flag}" for ${label}; not on its usage line`);
    }
  }
  return errors;
}

/**
 * Validate extracted invocations against the parsed help model. Pinned invocations are
 * skipped and counted. Every non-pinned invocation must resolve to a real command,
 * agent subcommand, service action and usage-line flags.
 */
export function validateDocumentedCommands(commands, usage) {
  const errors = [];
  let checked = 0;
  let skippedPinned = 0;

  for (const invocation of commands) {
    if (invocation.pinnedVersion) {
      skippedPinned += 1;
      continue;
    }
    checked += 1;

    if (invocation.command === null) {
      if (!usage.proxy) {
        errors.push(`${locationOf(invocation)}: bare curio-mcp invocation is not listed in help`);
      }
      continue;
    }

    if (HELP_NAMES.has(invocation.command)) {
      errors.push(...missingFlags(invocation, new Set(), `"curio-mcp ${invocation.command}"`));
      continue;
    }

    if (invocation.command === 'agent') {
      const subcommand = invocation.agentSubcommand;
      if (subcommand === null) {
        if (invocation.flags.length > 0) {
          errors.push(`${locationOf(invocation)}: agent takes a subcommand before flags`);
        }
        continue;
      }
      if (HELP_NAMES.has(subcommand)) {
        errors.push(...missingFlags(invocation, new Set(), `"curio-mcp agent ${subcommand}"`));
        continue;
      }
      const entry = usage.agent.subcommands.get(subcommand);
      if (!entry) {
        errors.push(`${locationOf(invocation)}: unknown agent subcommand "${subcommand}"`);
        continue;
      }
      if (subcommand === 'service' && invocation.serviceAction !== null) {
        const action = invocation.serviceAction;
        if (HELP_NAMES.has(action)) {
          errors.push(...missingFlags(invocation, new Set(), `"curio-mcp agent service ${action}"`));
          continue;
        }
        if (!entry.service) {
          errors.push(`${locationOf(invocation)}: agent service actions are not listed in help`);
          continue;
        }
        if (!entry.service.actions.has(action)) {
          errors.push(`${locationOf(invocation)}: unknown agent service action "${action}"`);
          continue;
        }
        errors.push(
          ...missingFlags(
            invocation,
            new Set([...entry.flags, ...entry.service.flags]),
            `"curio-mcp agent service ${action}"`,
          ),
        );
        continue;
      }
      const allowed = subcommand === 'service' && entry.service ? new Set([...entry.flags, ...entry.service.flags]) : entry.flags;
      errors.push(...missingFlags(invocation, allowed, `"curio-mcp agent ${subcommand}"`));
      continue;
    }

    const entry = usage.commands.get(invocation.command);
    if (!entry) {
      errors.push(`${locationOf(invocation)}: unknown command "${invocation.command}"`);
      continue;
    }
    errors.push(...missingFlags(invocation, entry.flags, `"curio-mcp ${invocation.command}"`));
  }

  return { errors, checked, skippedPinned };
}
