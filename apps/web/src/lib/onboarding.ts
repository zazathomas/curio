export const HOST_GROUPS = [
  { label: 'Web applications', hosts: ['Claude Web', 'ChatGPT Web'] },
  { label: 'Coding agents', hosts: ['Claude Code', 'Codex', 'pi', 'opencode', 'Cursor', 'VS Code (Copilot)', 'Gemini CLI'] },
  { label: 'Other', hosts: ['Other HTTP host', 'Stdio host'] },
] as const;
export const HOSTS = HOST_GROUPS.flatMap((group) => [...group.hosts]);
export type Host = typeof HOSTS[number];

const installers: Partial<Record<Host, string>> = {
  'Claude Code': 'claude-code', Codex: 'codex', pi: 'pi', opencode: 'opencode',
};

export function skillCommand(host: Host): string | null {
  const agent = installers[host];
  return agent ? `npx skills add zazathomas/curio --skill curio --agent ${agent}` : null;
}

/** A warning, not a network probe. Public-looking names may also resolve privately. */
export function needsRemoteEndpoint(base: string): boolean {
  const { hostname, protocol } = new URL(base);
  const host = hostname.replace(/\.$/, '');
  if (protocol !== 'https:') return true;
  if (host.startsWith('[')) return /^\[(?:::|fc|fd|fe[89ab])/.test(host);
  if (!host.includes('.') || /\.(localhost|local|internal|ts\.net)$/.test(host)) return true;
  return /^(?:127|10|0|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host);
}

export const VERIFY_PROMPT = 'Call curio_whoami and report only the account, server URL and available Curio tools, including whether curio_create is available. Check separately whether you can load the curio skill. Say if you cannot tell. Do not create, edit or share anything.';

/** Use the server's public URL, including any deployment prefix, never a route or query parameter. */
export function deploymentUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

// Account for paths containing shell metacharacters in a copied terminal command.
function shellArg(value: string): string {
  return /^[a-zA-Z0-9.:/_-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function hostSetup(host: Host, base: string) {
  const url = `${base}/mcp`;
  const endpoint = shellArg(url);
  const cli = 'npx -y curio-mcp';
  const doctor = `${cli} doctor --url ${shellArg(base)}`;
  const login = `${cli} login --url ${shellArg(base)}`;
  const instructions: Record<Host, { label: string; value: string; next: string }> = {
    'Claude Web': {
      label: 'MCP server URL', value: url,
      next: 'Choose Add → Add custom connector (Web if asked). Enter the URL and continue. Name it Curio. Choose OAuth and Automatic registration (DCR) if asked, then Add → Connect. In a new chat, enable Curio under + → Connectors or Plugins.',
    },
    'ChatGPT Web': {
      label: 'MCP server URL', value: url,
      next: 'Choose + → Add custom MCP server. Name it Curio. Under Connection use the URL or an approved tunnel. Choose OAuth, review the warning, then Create as a plugin. Sign in when prompted, review the tools and install. In a new chat, type @ and select Curio.',
    },
    'Claude Code': {
      label: 'Run in your terminal', value: `claude mcp add --transport http curio ${endpoint}`,
      next: 'Run this in your project. In Claude Code, run /mcp and select curio to authenticate.',
    },
    Codex: {
      label: 'Run in your terminal', value: `codex mcp add curio --url ${endpoint}`,
      next: 'If Codex detects OAuth it starts sign-in automatically. Complete sign-in in your browser, then start a new session.',
    },
    pi: {
      label: 'Run in your terminal', value: `pi mcp add curio --url ${endpoint}\npi mcp login curio`,
      next: 'Requires a pi version with built-in MCP (check pi mcp --help). This sets the user-wide curio server. Sign in, then reopen pi.',
    },
    opencode: {
      label: 'Merge into opencode.jsonc',
      value: JSON.stringify({ mcp: { curio: { type: 'remote', url, oauth: { scope: 'curio:read curio:write' } } } }, null, 2),
      next: 'Run opencode mcp auth curio in your terminal to sign in.',
    },
    Cursor: {
      label: 'Merge into ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project)',
      value: JSON.stringify({ mcpServers: { curio: { url } } }, null, 2),
      next: 'Cursor handles OAuth and dynamic client registration itself. After saving, open Cursor’s MCP settings and sign in to curio.',
    },
    'VS Code (Copilot)': {
      label: 'Merge into .mcp.json in the workspace root or ~/.copilot/mcp-config.json',
      value: JSON.stringify({ mcpServers: { curio: { type: 'http', url, tools: ['*'] } } }, null, 2),
      next: 'Or run Chat: Open Customizations → MCP Servers → Add Server in VS Code. "tools": ["*"] makes the tools available; tool approvals still apply. Sign in to Curio when prompted.',
    },
    'Gemini CLI': {
      label: 'Run in your terminal', value: `gemini mcp add --transport http -s user curio ${endpoint}`,
      next: 'Run /mcp auth curio inside Gemini CLI. Without -s user the server is saved for the current project only. Sign-in needs a local browser.',
    },
    'Other HTTP host': {
      label: 'MCP server URL', value: url,
      next: 'Add this Streamable HTTP server to your host and choose OAuth to sign in.',
    },
    'Stdio host': {
      label: 'For hosts using mcpServers JSON',
      value: JSON.stringify({ mcpServers: { curio: { command: 'npx', args: ['-y', 'curio-mcp@1.0.1'], env: { CURIO_URL: base } } } }, null, 2),
      next: 'Set CURIO_TOKEN in the host’s secret store so the child process receives it alongside CURIO_URL. Or leave it out and sign in once with the CLI sign-in command below. Restart the host.',
    },
  };
  return { ...instructions[host], login, doctor };
}

export const FIRST_PROMPT = 'Use curio_create to publish a private Markdown release brief in Curio with a launch date, three milestones and sample data. Give me the browser link. Do not share it.';

export const SAMPLE = {
  title: 'Release brief · Sample',
  type: 'text/markdown',
  content: `# Release brief\n\nOur new dashboard launches on 15 May.\n\n## Milestones\n\n- 6 May: Test the charts with sample data.\n- 9 May: Review the mobile layout.\n- 15 May: Publish the dashboard.\n`,
};

export const SAMPLE_CHANGE = {
  title: 'Add a release readiness check',
  summary: 'Include a review of the underlying data before launch.',
  patches: [{ search: '- 15 May: Publish the dashboard.', replace: '- 13 May: Verify the dashboard totals against the source data.\n- 15 May: Publish the dashboard.' }],
};
