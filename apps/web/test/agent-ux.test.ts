import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, type ConnectedAgentView } from '../src/lib/api';
import { offlineAgentNotice } from '../src/components/CommentRail';

/**
 * Always-on agent UX (web): the offline-agent composer notice, the two API client calls the
 * settings page and the run summaries use, the "Connect an agent" panel, and the wiring that
 * renders the notice under every composer without ever blocking a post.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string): string => readFileSync(`${webRoot}${relative}`, 'utf8');

const apiSource = read('src/lib/api.ts');
const rail = read('src/components/CommentRail.tsx');
const board = read('src/components/viewers/BoardViewer.tsx');
const settings = read('src/pages/SettingsPage.tsx');

/* ------------------------------------------------------------------ */
/* offlineAgentNotice (pure helper)                                    */
/* ------------------------------------------------------------------ */

const agent = (patch: Partial<ConnectedAgentView>): ConnectedAgentView => ({
  handle: 'zee',
  runner: 'pi',
  description: null,
  catch_all: false,
  token_name: null,
  online: true,
  first_seen_at: 1_000,
  last_seen_at: 2_000,
  ...patch,
});

const OFFLINE_MENTION = '@pi-sec is offline — it will pick this up once reconnected.';
const NO_AGENTS =
  'No agent is connected yet. Connect one under Settings → Connected agents before sending work to an agent.';
const CATCH_ALL_OFFLINE =
  'No catch-all agent is online right now. "Send to agent" is picked up once one reconnects.';
const NO_CATCH_ALL =
  'No catch-all agent is connected, so "Send to agent" reaches no one. @mention an agent by handle instead.';

describe('offlineAgentNotice', () => {
  it('says nothing until the agent list has loaded, or for a blank draft', () => {
    // Still fetching, a failed request, or an older server that does not list agents.
    expect(offlineAgentNotice('@pi-sec please check this', undefined)).toBeNull();
    expect(offlineAgentNotice('@pi-sec please check this', null)).toBeNull();
    // An untouched composer has nothing to hint about, even with no agents connected.
    expect(offlineAgentNotice('', [])).toBeNull();
    expect(offlineAgentNotice('   \n  ', [])).toBeNull();
  });

  it('names an offline agent the draft @mentions, case-insensitively, with or without punctuation', () => {
    const agents = [agent({ handle: 'pi-sec', online: false }), agent({})];
    expect(offlineAgentNotice('@pi-sec please check this', agents)).toBe(OFFLINE_MENTION);
    expect(offlineAgentNotice('FYI (@Pi-Sec, take a look)', agents)).toBe(OFFLINE_MENTION);
    expect(offlineAgentNotice('thanks @pi-sec!', agents)).toBe(OFFLINE_MENTION);
    // A repeated mention is reported once.
    expect(offlineAgentNotice('@pi-sec @pi-sec and @pi-sec again', agents)).toBe(OFFLINE_MENTION);
  });

  it('lists several offline agents once each, in order of first mention', () => {
    const agents = [
      agent({ handle: 'zee', online: false }),
      agent({ handle: 'pi-sec', online: false }),
      agent({ handle: 'a', online: false }),
      agent({ handle: 'online-agent' }),
    ];
    expect(offlineAgentNotice('@zee @pi-sec review please', agents)).toBe(
      '@zee and @pi-sec are offline — they will pick this up once reconnected.',
    );
    expect(offlineAgentNotice('ping @a, @online-agent, @zee and @pi-sec', agents)).toBe(
      '@a, @zee and @pi-sec are offline — they will pick this up once reconnected.',
    );
  });

  it('is quiet when every mentioned agent is online, even with nothing online to answer generic sends', () => {
    const agents = [agent({ handle: 'pi-sec' }), agent({ handle: 'offline-one', online: false })];
    // `offline-one` is not mentioned, so there is nothing to say about it.
    expect(offlineAgentNotice('@pi-sec please check this', agents)).toBeNull();
    expect(offlineAgentNotice('@pi-sec and @zee both look', [agent({ handle: 'zee' })])).toBeNull();
  });

  it('treats an unknown @token as a person or the generic trigger, never as a specific agent', () => {
    const onlineCatchAll = [agent({ handle: 'worker', catch_all: true })];
    // People, unknown handles, and the generic `@agent` / `@pi` triggers are not agent mentions…
    expect(offlineAgentNotice('ask @dan about this', onlineCatchAll)).toBeNull();
    expect(offlineAgentNotice('@agent please fix this', onlineCatchAll)).toBeNull();
    expect(offlineAgentNotice('hey @pi, take a look', onlineCatchAll)).toBeNull();
    // …and neither is the local part of an email address.
    expect(offlineAgentNotice('mail me at pi-sec@example.com', onlineCatchAll)).toBeNull();
    // An agent whose handle really is `agent` is a specific mention, as on the server.
    expect(offlineAgentNotice('@agent please fix this', [agent({ handle: 'agent', online: false })])).toBe(
      '@agent is offline — it will pick this up once reconnected.',
    );
  });

  it('hints about "Send to agent" only while no online catch-all agent could answer it', () => {
    // One online catch-all answers generic sends: nothing to say.
    expect(offlineAgentNotice('fix the login bug', [agent({ handle: 'worker', catch_all: true })])).toBeNull();
    // A catch-all that is offline picks the comment up once it reconnects (the inbox replays it).
    expect(
      offlineAgentNotice('fix the login bug', [
        agent({ handle: 'worker', catch_all: true, online: false }),
        agent({ handle: 'pi-sec' }),
      ]),
    ).toBe(CATCH_ALL_OFFLINE);
    // Agents without catch-all never take generic requests.
    expect(offlineAgentNotice('fix the login bug', [agent({ handle: 'pi-sec' })])).toBe(NO_CATCH_ALL);
    expect(offlineAgentNotice('fix the login bug', [agent({ handle: 'pi-sec', online: false })])).toBe(NO_CATCH_ALL);
    // No agents at all.
    expect(offlineAgentNotice('fix the login bug', [])).toBe(NO_AGENTS);
    expect(offlineAgentNotice('@agent please fix this', [])).toBe(NO_AGENTS);
  });
});

/* ------------------------------------------------------------------ */
/* API client                                                          */
/* ------------------------------------------------------------------ */

function stubJsonResponse(status: number, payload: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api client: connected agents and run retry', () => {
  it('keeps the new presence and telemetry fields optional so the UI degrades on older servers', () => {
    const connectedAgentView = apiSource.slice(
      apiSource.indexOf('export interface ConnectedAgentView {'),
      apiSource.indexOf('export type AgentProgressPhase'),
    );
    for (const field of ['model?: string | null;', 'host?: string | null;', 'active_runs?: number;', 'daemon_version?: string | null;']) {
      expect(connectedAgentView).toContain(field);
    }
    const runSummaryView = apiSource.slice(
      apiSource.indexOf('export interface AgentRunSummaryView {'),
      apiSource.indexOf('export interface CommentView {'),
    );
    for (const field of [
      'model?: string | null;',
      'input_tokens?: number | null;',
      'output_tokens?: number | null;',
      'cache_read_tokens?: number | null;',
    ]) {
      expect(runSummaryView).toContain(field);
    }
    // Nothing that was there before changes: the existing fields keep their required shape.
    for (const field of ['handle: string;', 'status: \'done\' | \'error\' | \'cancelled\';', 'duration_ms: number;', 'step_count: number;', 'error: string | null;']) {
      expect(runSummaryView).toContain(field);
    }
  });

  it('forgets a connected agent with DELETE /api/v1/agents/:handle, encoding the handle', async () => {
    const fetchMock = stubJsonResponse(200, { removed: true });
    await expect(api.disconnectAgent('pi-sec')).resolves.toEqual({ removed: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/agents/pi-sec');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('DELETE');
    // Same-origin, cookie-authenticated like every other request.
    expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe('same-origin');

    stubJsonResponse(200, { removed: false });
    await expect(api.disconnectAgent('pi sec/1')).resolves.toEqual({ removed: false });
    const second = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(second[0]).toBe('/api/v1/agents/pi%20sec%2F1');
    expect(second[1]?.method).toBe('DELETE');
  });

  it('reports a refused removal as the server\'s ApiError instead of a silent success', async () => {
    stubJsonResponse(403, { error: 'access_denied', message: 'You do not own this agent.' });
    const failure = await api.disconnectAgent('pi-sec').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 403, code: 'access_denied', message: 'You do not own this agent.' });
  });

  it('re-queues a comment run with POST …/comments/:id/retry, encoding slug and comment id', async () => {
    const fetchMock = stubJsonResponse(200, { ok: true, ts: 1_700_000_000_000 });
    await expect(api.retryCommentAgentRun('quiet-harbor', 'c-1')).resolves.toEqual({ ok: true, ts: 1_700_000_000_000 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/artifacts/quiet-harbor/comments/c-1/retry');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe('same-origin');
    // The POST carries no body: the server decides who retries from the comment itself.
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();

    stubJsonResponse(200, { ok: true, ts: 1 });
    await api.retryCommentAgentRun('Qūiet Harbor', 'c/1');
    const second = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(second[0]).toBe('/api/v1/artifacts/Q%C5%ABiet%20Harbor/comments/c%2F1/retry');
    expect(second[1]?.method).toBe('POST');
  });

  it('surfaces a refused retry (another user\'s comment, a live run) as an ApiError', async () => {
    stubJsonResponse(409, { error: 'run_in_progress', message: 'A run is already in progress.' });
    const failure = await api.retryCommentAgentRun('quiet-harbor', 'c-1').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: 'run_in_progress' });
  });
});

/* ------------------------------------------------------------------ */
/* Settings → Connected agents                                         */
/* ------------------------------------------------------------------ */

describe('settings: connect-an-agent panel and connected agent rows', () => {
  it('lists ready-to-copy commands for this Curio origin', () => {
    // One line each, pre-filled with the origin the page is served from.
    expect(settings).toMatch(/function agentConnectCommands\(origin: string\): string\[\]/);
    expect(settings).toMatch(/`npx -y curio-mcp login --url \$\{origin\}`/);
    expect(settings).toMatch(/`npx -y curio-mcp agent init --url \$\{origin\}`/);
    expect(settings).toMatch(/'npx -y curio-mcp agent start'/);
    expect(settings).toContain('const agentOrigin = window.location.origin;');
    expect(settings).toContain('const agentCommands = agentConnectCommands(agentOrigin);');
    // Every command has its own Copy button with "Copied" feedback that fades again.
    expect(settings).toMatch(
      /data-testid=\{`copy-agent-command-\$\{index\}`\}[\s\S]{0,400}\{copiedCommand === index \? 'Copied' : 'Copy'\}/,
    );
    expect(settings).toMatch(/copyToClipboard\(command\)\.then\(\(ok\) => setCopiedCommand\(ok \? index : null\)\)/);
    expect(settings).toContain('window.setTimeout(() => setCopiedCommand(null), 2000)');
    expect(settings).toMatch(/<span aria-live="polite">[\s\S]{0,200}data-testid=\{`copy-agent-command-\$\{index\}`\}/);
  });

  it('expands the panel by itself only once an empty list has loaded, and keeps the viewer\'s choice after', () => {
    // Closed while loading; open when the list has loaded empty; `null` hands the choice back.
    expect(settings).toContain(
      'const connectPanelOpen = connectPanelOverride ?? (connectedAgents !== null && connectedAgents.length === 0);',
    );
    expect(settings).toContain('useState<boolean | null>(null)');
    expect(settings).toMatch(/aria-expanded=\{connectPanelOpen\}/);
    expect(settings).toMatch(/aria-controls="connect-agent-steps"/);
    expect(settings).toMatch(/onClick=\{\(\) => setConnectPanelOverride\(!connectPanelOpen\)\}/);
    expect(settings).toMatch(/data-testid="connect-agent-toggle"[\s\S]{0,200}Connect an agent/);
    // The steps render only while open, under the id the toggle controls.
    expect(settings).toMatch(/\{connectPanelOpen \? \(\s*<div\s+id="connect-agent-steps"/);
    // The pre-existing empty-state hint stays.
    expect(settings).toContain('No always-on agents connected yet.');
  });

  it('pre-selects exactly the three daemon scopes and a suggested label, then jumps to the token form', () => {
    expect(settings).toContain(
      "const AGENT_TOKEN_SCOPES: readonly string[] = ['curio:read', 'curio:write', 'curio:comment'];",
    );
    expect(settings).toContain("const AGENT_TOKEN_LABEL = 'agent-daemon';");
    const handler = settings.slice(settings.indexOf('const prepareAgentToken = (): void => {'), settings.indexOf('const exportLibrary'));
    // Scopes are replaced, not added to whatever was checked.
    expect(handler).toContain('setScopes([...AGENT_TOKEN_SCOPES]);');
    // A label the viewer already typed is kept.
    expect(handler).toContain('setName((current) => (current.trim() ? current : AGENT_TOKEN_LABEL));');
    // Jump: the section scrolls below the sticky chrome, the label field takes focus without scrolling again.
    expect(handler).toContain("document.getElementById(SECTION_IDS.tokens)?.scrollIntoView({ block: 'start' });");
    expect(handler).toContain("document.getElementById('token-name')?.focus({ preventScroll: true });");
    expect(settings).toMatch(/onClick=\{prepareAgentToken\}[\s\S]{0,200}data-testid="prepare-agent-token"/);
  });

  it('removes a connected agent through the API with in-flight and error handling, then refreshes the list', () => {
    expect(apiSource).toMatch(
      /disconnectAgent: \(handle: string\): Promise<\{ removed: boolean \}> =>\s*request\(`\/api\/v1\/agents\/\$\{encodeURIComponent\(handle\)\}`, \{ method: 'DELETE' \}\),/,
    );
    const handler = settings.slice(settings.indexOf('const removeAgent = async (handle: string)'), settings.indexOf('const copyAgentCommand ='));
    expect(handler).toContain('if (removingAgent !== null) return;');
    expect(handler).toContain('setRemovingAgent(handle);');
    expect(handler).toContain('await api.disconnectAgent(handle);');
    // The outcome is reported inline in the agents section; so is a failure, with the server's message.
    expect(handler).toContain("reportOutcome(\n        'agents',\n        'Agent removed.',");
    expect(handler).toContain("reportFailure('agents', 'Agent not removed.', describeError(err, 'Could not remove the agent.'));");
    expect(handler).toContain('await loadAgents();');
    expect(handler).toContain('setRemovingAgent(null);');
    expect(settings).toContain("type FeedbackKey = 'agents' | 'aliases'");
    expect(settings).toContain('<SectionFeedback feedback={feedback.agents} testId="agents-feedback" />');
    // The row's Remove button is disabled while any removal is in flight and labels the wait.
    expect(settings).toMatch(
      /disabled=\{removingAgent !== null\}\s+onClick=\{\(\) => void removeAgent\(agent\.handle\)\}[\s\S]{0,200}data-testid="remove-connected-agent"/,
    );
    expect(settings).toContain("{removingAgent === agent.handle ? 'Removing…' : 'Remove'}");
  });

  it('shows the optional model, host, and a busy badge for running work on each row', () => {
    const row = settings.slice(settings.indexOf('{connectedAgents?.map((agent) => ('), settings.indexOf('{connectedAgents?.length === 0 ? ('));
    expect(row).toContain('data-testid="connected-agent-row"');
    expect(row).toMatch(/\{\(agent\.active_runs \?\? 0\) > 0 \? \([\s\S]{0,400}data-testid="agent-busy-badge"[\s\S]{0,200}\{agent\.active_runs\} running/);
    expect(row).toMatch(/\{agent\.model \? \([\s\S]{0,400}data-testid="agent-model"[\s\S]{0,200}\{agent\.model\}/);
    expect(row).toMatch(/\{agent\.host \? \([\s\S]{0,200}data-testid="agent-host"[\s\S]{0,100}on \{agent\.host\}/);
    // Nothing new replaces the existing handle, online state, runner, catch-all, and description.
    for (const kept of ['@{agent.handle}', "agent.online ? 'online' : 'offline'", '{agent.runner}', 'catch-all', '{agent.description}']) {
      expect(row).toContain(kept);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Composer wiring                                                    */
/* ------------------------------------------------------------------ */

describe('offline-agent notice under the composers', () => {
  it('renders the notice under the comment rail composer without ever blocking the post', () => {
    expect(rail).toContain('const agentNotice = offlineAgentNotice(body, mentionables.agents);');
    expect(rail).toMatch(/<p\s+className="[^"]*"\s+data-testid="offline-agent-notice"\s*>\s*\{agentNotice\}/);
    // The notice sits inside the composer form, between the textarea and the buttons.
    const formStart = rail.indexOf('<form\n          className="border-t border-[var(--color-line)] p-3"');
    const formEnd = rail.indexOf('</form>', formStart);
    const form = rail.slice(formStart, formEnd);
    expect(form.indexOf('id="comment-body"')).toBeLessThan(form.indexOf('offline-agent-notice'));
    expect(form.indexOf('offline-agent-notice')).toBeLessThan(form.indexOf('data-testid="send-to-agent"'));
    // Posting controls are untouched: neither submit nor "Send to agent" consults the notice.
    expect(form).not.toMatch(/disabled=\{[^}]*agentNotice/);
    expect(form).toContain('<button type="submit" disabled={busy}');
    expect(form).toContain('onClick={() => void submit(replyTo, true)}');
  });

  it('does not guess about agent presence before the mentionables have loaded', () => {
    // `agents` starts `undefined` and stays so on a failed request or an older server that omits the key.
    expect(rail).toContain('agents: ConnectedAgentView[] | undefined;');
    expect(rail).toMatch(/const \[mentionables, setMentionables\] = useState<\{[\s\S]*?agents: ConnectedAgentView\[\] \| undefined;\s*\}>\(\{\s*emails: \[\],\s*groups: \[\],\s*agents: undefined,\s*\}\);/);
    expect(rail).toContain('setMentionables({ emails: result.emails, groups: result.groups, agents: result.agents });');
    expect(rail).toContain('setMentionables({ emails: [], groups: [], agents: undefined });');
    // Autocomplete still works from whatever the server did list.
    expect(rail).toContain('...(mentionables.agents ?? []).map((agent) => ({');
  });

  it('renders the notice on the board drawer\'s three agent-facing controls, each from its own draft', () => {
    expect(board).toContain('const commentNotice = offlineAgentNotice(commentBody, connectedAgents);');
    expect(board).toContain('const replyNotice = offlineAgentNotice(replyBody, connectedAgents);');
    // "Send card to agent" is addressed to the assignee when that is an agent handle, else `@agent`.
    expect(board).toContain('const dispatchNotice = offlineAgentNotice(dispatchHandle, connectedAgents);');
    expect(board).toContain("function dispatchHandleFor(assignee: string | null | undefined): string");
    expect(board).toContain("return isAgentAssignee(assignee) ? assignee.trim() : '@agent';");
    expect(board).toContain('const dispatchHandle = dispatchHandleFor(activeAssignee);');
    expect(board).toContain("const handle = dispatchHandleFor(draftsRef.current.assignee.trim() || card.assignee);");
    expect(board).toContain('Notifies {dispatchHandle} to work on this card.');
    // Each composer shows its notice below its own textarea, before its buttons.
    const rootComposer = board.slice(board.indexOf('aria-label="Comment on card"'), board.indexOf('data-testid="board-card-comment-error"'));
    expect(rootComposer.indexOf('board-card-comment-input')).toBeLessThan(rootComposer.indexOf('board-offline-agent-notice'));
    expect(rootComposer.indexOf('board-offline-agent-notice')).toBeLessThan(rootComposer.indexOf('onClick={() => void postCardComment(commentBody, true)}'));
    const replyComposer = board.slice(board.indexOf('aria-label="Reply in thread"'), board.indexOf('board-reply-send-agent-'));
    expect(replyComposer.indexOf('board-reply-input-')).toBeLessThan(replyComposer.indexOf('board-offline-agent-notice'));
    // Dispatch box: under the "Notifies …" line, above the Send button.
    expect(board).toMatch(/Notifies \{dispatchHandle\} to work on this card\.<\/p>\s*\{dispatchNotice \? \([\s\S]{0,300}data-testid="board-offline-agent-notice"/);
    expect(board.match(/data-testid="board-offline-agent-notice"/g)?.length).toBe(3);
  });

  it('never disables posting on the board because of the notice', () => {
    expect(board).not.toMatch(/disabled=\{[^}]*(commentNotice|replyNotice|dispatchNotice)/);
    // The existing gates are the only ones on these controls.
    expect(board).toContain('disabled={posting || !commentBody.trim()}');
    expect(board).toContain('disabled={posting || !replyBody.trim()}');
    expect(board).toContain('disabled={posting}');
  });

  it('loads the board\'s agent list only on editable boards and treats "not loaded" as unknown', () => {
    expect(board).toContain('const [connectedAgents, setConnectedAgents] = useState<ConnectedAgentView[] | undefined>(undefined);');
    expect(board).toMatch(/useEffect\(\(\) => \{\s*if \(!editable\) \{\s*setConnectedAgents\(undefined\);/);
    expect(board).toContain('if (!cancelled) setConnectedAgents(res.agents);');
    // The assignee picker still lists whatever is loaded.
    expect(board).toContain('const EMPTY_AGENTS: ConnectedAgentView[] = [];');
    expect(board).toContain('{(connectedAgents ?? EMPTY_AGENTS).map((a) => (');
  });
});
