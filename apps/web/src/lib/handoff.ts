/**
 * Cross-agent handoff text builders (RD-8): "Copy error for your agent" and
 * "Continue in any agent".
 */

export interface HandoffContext {
  slug: string;
  url: string;
  version: number;
  title?: string;
}

export function continueInAgentPrompt(context: HandoffContext): string {
  return [
    `Fetch artifact ${context.slug} (${context.url}) at version ${context.version} using curio_get.`,
    `If you need the history first, call curio_diff on ${context.slug} to see what changed since the version you last saw, then apply changes with curio_patch (parent_version: ${context.version}) instead of rewriting the whole file.`,
    'Prefer small search-and-replace hunks with enough surrounding context to match exactly once.',
  ].join('\n');
}

export interface ErrorHandoffInput extends HandoffContext {
  message: string;
  stack?: string | undefined;
  source?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
}

export function copyErrorPrompt(input: ErrorHandoffInput): string {
  let location = '';
  if (input.source) {
    const lineSuffix = input.line === undefined ? '' : `:${input.line}`;
    const columnSuffix = input.column === undefined ? '' : `:${input.column}`;
    location = ` at ${input.source}${lineSuffix}${columnSuffix}`;
  }
  return [
    `Fix a runtime error in artifact ${input.slug} (${input.url}) at version ${input.version}.`,
    '',
    `Error${location}: ${input.message}`,
    input.stack ? `\nStack:\n${input.stack}` : '',
    '',
    `Use curio_get on ${input.slug} to read the current source, then curio_patch with parent_version: ${input.version} to fix it.`,
    'Vendored libraries available offline: react, react-dom, lucide-react, recharts, chart.js, d3, mermaid, katex, highlight.js, Tailwind. External CDN requests are blocked by CSP.',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
