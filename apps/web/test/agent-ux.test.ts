import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, type ConnectedAgentView } from '../src/lib/api';
import { offlineAgentNotice } from '../src/components/CommentRail';

/**
 * Always-on agent UX (web): the offline-agent composer notice and the API client calls the
 * settings page and run summaries use. The settings panel and composer wiring are covered by
 * the browser suite (`e2e/settings.spec.ts`, `e2e/agent-step-feed.spec.ts`,
 * `e2e/board-artifact.spec.ts`, `e2e/review-inbox.spec.ts`).
 */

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
