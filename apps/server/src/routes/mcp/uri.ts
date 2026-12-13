/**
 * Artifact references accepted by every MCP argument (`ARTIFACT_PROP`): a bare slug,
 * `curio://{slug}[/...]`, or a browser URL containing `/a/{slug}`.
 */
export function slugFrom(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith('curio://')) return trimmed.slice('curio://'.length).split('/')[0] ?? '';
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const parts = new URL(trimmed).pathname.split('/').filter(Boolean);
    const index = parts.indexOf('a');
    return index === -1 ? '' : parts[index + 1] ?? '';
  }
  return trimmed;
}
