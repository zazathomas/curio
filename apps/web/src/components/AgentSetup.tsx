import { useId, useState } from 'react';
import { Copy } from 'lucide-react';
import { copyToClipboard } from '../lib/handoff';
import { HOST_GROUPS, HOSTS, hostSetup, needsRemoteEndpoint, skillCommand, VERIFY_PROMPT, type Host } from '../lib/onboarding';

const link = 'font-medium underline underline-offset-4';
const download = 'border border-[var(--color-line)] px-3 py-2 font-medium hover:bg-[var(--color-surface-hover)]';

export function Snippet({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-medium">{label}</span>
        <button type="button" className={`${download} inline-flex items-center gap-2`} aria-label={`Copy ${label.toLowerCase()}`} onClick={async () => {
          setFeedback(await copyToClipboard(value) ? 'Copied' : 'Select the text and copy it manually.');
        }}>
          <Copy size={14} aria-hidden="true" /> Copy
        </button>
      </div>
      <pre className="select-all whitespace-pre-wrap bg-[var(--color-code-bg)] p-3 font-mono text-xs leading-5 text-[var(--color-code-ink)] [overflow-wrap:anywhere]"><code>{value}</code></pre>
      <span role="status" className="text-xs">{feedback}</span>
    </div>
  );
}

// User-initiated navigation only. Never fetch these destinations to render the guide.
const destinations = {
  claudeConnectors: 'https://claude.ai/customize/connectors',
  claudeAdmin: 'https://claude.ai/admin-settings/connectors',
  chatgptPlugins: 'https://chatgpt.com/plugins',
  chatgptMcpHelp: 'https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt',
  claudeSkills: 'https://claude.ai/customize/skills/yours',
  claudeSettings: 'https://claude.ai/settings/capabilities',
  chatgptEditor: 'https://chatgpt.com/skills/editor',
  chatgptSkillsHelp: 'https://help.openai.com/en/articles/20001066-skills-in-chatgpt',
};

function External({ to, children }: { to: keyof typeof destinations; children: string }) {
  return <a href={destinations[to]} className={link} target="_blank" rel="noopener noreferrer">{children} ↗</a>;
}

function WebConnection({ host, base }: { host: Host; base: string }) {
  return (
    <>
      {needsRemoteEndpoint(base) ? (
        <p className="border-l-2 border-[var(--color-warning)] pl-3">
          This address looks local, private or non-HTTPS. {host} cannot use your browser’s localhost or VPN. Ask your administrator for an approved public HTTPS endpoint{host === 'ChatGPT Web' ? ' or Secure MCP Tunnel' : ''}. Never expose a local development login.
        </p>
      ) : null}
      {host === 'Claude Web' ? (
        <p>Open <External to="claudeConnectors">Claude Connectors</External>. On Team or Enterprise, an owner or authorized admin must add Curio in <External to="claudeAdmin">Organization settings</External> first.</p>
      ) : (
        <p>Open <External to="chatgptPlugins">ChatGPT Plugins</External>. Full MCP support requires an eligible Business, Enterprise or Edu workspace. Your admin may need to allow or publish the plugin. <External to="chatgptMcpHelp">Check workspace requirements</External>.</p>
      )}
    </>
  );
}

function SkillInstructions({ host }: { host: Host }) {
  if (host === 'Claude Web') return (
    <p>Open <External to="claudeSkills">Claude Skills</External> → Add → Upload skill (or Upload plugin). Choose <code>curio.zip</code> without unzipping it, upload and turn it on. In the older Customize menu, use Skills → + → Create skill → Upload a skill. If unavailable, check <External to="claudeSettings">Code execution and file creation</External> and organization policy.</p>
  );
  if (host === 'ChatGPT Web') return (
    <p>Open <External to="chatgptPlugins">ChatGPT Plugins</External> → Skills → Add → Upload from your computer. Choose <code>SKILL.md</code> or <code>curio.zip</code> if the picker accepts it. After scanning, check Installed. Alternatively, use <External to="chatgptEditor">Create with editor</External> and copy the name, description and instructions from SKILL.md. <External to="chatgptSkillsHelp">Skill permissions</External> are separate from MCP access.</p>
  );
  const command = skillCommand(host);
  if (!command) return <p>If your host supports Agent Skills, import the archive or extract its curio folder into the host’s skills directory. MCP alone does not install skills.</p>;
  return (
    <>
      <Snippet label="Install from GitHub" value={command} />
      <p>Run in your project and review the prompts. For this deployment’s exact version instead, extract the ZIP and put the folder at <code>{host === 'Claude Code' ? '.claude' : '.agents'}/skills/curio/</code>. Start a new session.</p>
      {host === 'pi' ? <Snippet label="Or load once from the extracted folder’s parent" value="pi --skill ./curio/SKILL.md" /> : null}
    </>
  );
}

function SkillSetup({ host, storageKey, base }: { host: Host; storageKey: string; base: string }) {
  const [confirmed, setConfirmed] = useState(() => {
    try { return localStorage.getItem(storageKey) === 'yes'; } catch { return false; }
  });
  const path = new URL(base).pathname.replace(/^\/+/, '/').replace(/\/$/, '');
  return (
    <div className="space-y-2 border-t border-[var(--color-line)] pt-3">
      <h4 className="font-semibold">2. Install the Curio skill (optional)</h4>
      <p>MCP grants access. The skill teaches your agent when to publish, patch or ask for review. These downloads match this server. The ZIP includes the reference guides.</p>
      <div className="flex flex-wrap gap-2">
        <a download="curio.zip" className={download} href={`${path}/skills/curio.zip`}>Download curio.zip</a>
        <a download="SKILL.md" className={download} href={`${path}/skills/SKILL.md`}>Download SKILL.md</a>
      </div>
      <SkillInstructions host={host} />
      <label className="flex items-center gap-2 py-1">
        <input type="checkbox" checked={confirmed} onChange={(event) => {
          const value = event.currentTarget.checked;
          setConfirmed(value);
          try {
            if (value) localStorage.setItem(storageKey, 'yes');
            else localStorage.removeItem(storageKey);
          } catch { /* Keep the choice in this view only. */ }
        }} />
        I confirmed the skill is installed in {host} (manual)
      </label>
    </div>
  );
}

export function AgentSetup({ base, email, userId }: { base: string; email: string; userId: string }) {
  const groupId = useId();
  const key = `curio:setup-host:${userId}`;
  const [host, setHost] = useState<Host>(() => {
    try {
      const saved = localStorage.getItem(key);
      return HOSTS.find((name) => name === saved) ?? 'Claude Code';
    } catch { return 'Claude Code'; }
  });
  const setup = hostSetup(host, base);
  const web = host === 'Claude Web' || host === 'ChatGPT Web';
  return (
    <>
      <fieldset className="grid min-w-0 gap-2 xl:grid-cols-[1fr_2fr_1fr]">
        <legend className="sr-only">Choose your host</legend>
        {HOST_GROUPS.map(({ label, hosts }) => (
          <div key={label} className="min-w-0">
            <div className="mb-1 text-xs text-[var(--color-muted)]">{label}</div>
            <div className={`grid grid-cols-2 gap-1 ${hosts.length === 4 ? '' : 'xl:grid-cols-1'}`}>
              {hosts.map((name) => (
                <label key={name} className="flex cursor-pointer items-center gap-2 border border-[var(--color-line)] p-2 font-medium transition-colors duration-150 has-[:checked]:border-[var(--color-primary)] has-[:checked]:bg-[var(--color-tint)] has-[:checked]:text-[var(--color-ink)]">
                  <input type="radio" name={groupId} value={name} checked={name === host} onChange={() => {
                    setHost(name);
                    try { localStorage.setItem(key, name); } catch { /* In-memory only. */ }
                  }} />
                  {name}
                </label>
              ))}
            </div>
          </div>
        ))}
      </fieldset>
      <div key={host} className="curio-step-enter space-y-2">
        <h4 className="font-semibold">1. Connect Curio to {host}</h4>
        {web ? <WebConnection host={host} base={base} /> : null}
        {host === 'Stdio host' ? (
          <p>In Curio → Settings → API tokens, create a token with only the permissions needed. Keep it out of prompts and configuration files. This example requires Node.js and npx.</p>
        ) : null}
        <Snippet label={setup.label} value={setup.value} />
        <p>{setup.next}</p>
        {host === 'Codex' ? <Snippet label="Only if sign-in did not start" value="codex mcp login curio" /> : null}
        <p>Use the Curio account <strong>{email}</strong>. Review the requested permissions. For setup and publishing, allow read and write. Only connect data you may share with this provider.</p>
        {!web ? (
          <details>
            <summary className={`cursor-pointer ${link}`}>Having trouble connecting?</summary>
            <p>Check the account, URL and tool permissions. For CLI diagnostics, run these commands from a built Curio checkout (after pnpm install and pnpm build). The published 1.0.0 package lacks this doctor command. Doctor checks its own credentials, not your host’s saved OAuth session.</p>
            <Snippet label="CLI sign-in (skip if using CURIO_TOKEN)" value={setup.login} />
            <Snippet label="Run diagnostics" value={setup.doctor} />
          </details>
        ) : null}
      </div>
      <SkillSetup key={`skill:${host}`} host={host} storageKey={`${key}:skill:${host}`} base={base} />
      <div className="space-y-2 border-t border-[var(--color-line)] pt-3">
        <h4 className="font-semibold">3. Verify your setup</h4>
        <Snippet label="Verification prompt" value={VERIFY_PROMPT} />
        <p>Compare the returned account and server. Curio shows the last successful check on this account across all hosts for ten minutes, not a live session or proof of skill installation. For a tokenless gateway, check the response in your host.</p>
      </div>
    </>
  );
}
