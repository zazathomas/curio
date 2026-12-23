import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deploymentUrl, hostSetup, HOST_GROUPS, HOSTS, needsRemoteEndpoint, skillCommand } from '../src/lib/onboarding';
import {
  connectionPollDelay,
  guideChecklist,
  markSetupAction,
  readSetupActions,
  setupActionsKey,
  type SetupActions,
} from '../src/components/GettingStarted';

describe('first-run host setup', () => {
  it('uses the configured deployment path in every host and in CLI diagnostics', () => {
    const base = deploymentUrl('https://curio.example/team/');
    expect(base).toBe('https://curio.example/team');
    for (const host of HOSTS) {
      const { value, login, doctor } = hostSetup(host, base!);
      expect(value).toContain(host === 'Stdio host' ? base! : `${base}/mcp`);
      expect(value).not.toMatch(/CURIO_TOKEN|Bearer|curio:share|curio:delete/);
      expect(login).toBe(`npx -y curio-mcp login --url ${base}`);
      expect(doctor).toBe(`npx -y curio-mcp doctor --url ${base}`);
    }
    expect(JSON.parse(hostSetup('opencode', base!).value)).toMatchObject({ mcp: { curio: { type: 'remote', url: `${base}/mcp` } } });
    expect(JSON.parse(hostSetup('Stdio host', base!).value)).toMatchObject({ mcpServers: { curio: { env: { CURIO_URL: base } } } });
  });

  it('targets each CLI explicitly and suggests no unverified installer', () => {
    for (const [host, id] of [['Claude Code', 'claude-code'], ['Codex', 'codex'], ['pi', 'pi'], ['opencode', 'opencode']] as const) {
      expect(skillCommand(host)).toBe(`npx skills add zazathomas/curio --skill curio --agent ${id}`);
    }
    for (const host of ['Claude Web', 'ChatGPT Web'] as const) {
      expect(skillCommand(host)).toBeNull();
      expect(hostSetup(host, 'https://example.com/team').value).toBe('https://example.com/team/mcp');
    }
    for (const host of ['Cursor', 'VS Code (Copilot)', 'Gemini CLI'] as const) {
      expect(skillCommand(host)).toBeNull();
    }
  });

  it('groups Cursor, VS Code (Copilot) and Gemini CLI with the coding agents and uses their documented configs', () => {
    const coding = HOST_GROUPS.find((group) => group.label === 'Coding agents')?.hosts;
    expect(coding).toEqual(expect.arrayContaining(['Cursor', 'VS Code (Copilot)', 'Gemini CLI']));
    expect(HOST_GROUPS.flatMap((group) => [...group.hosts])).toHaveLength(11);

    const base = 'https://curio.example/team';
    const cursor = hostSetup('Cursor', base);
    expect(JSON.parse(cursor.value)).toEqual({ mcpServers: { curio: { url: `${base}/mcp` } } });
    expect(cursor.value).not.toContain('tools');
    expect(cursor.next).toContain('MCP settings');

    const vscode = hostSetup('VS Code (Copilot)', base);
    expect(JSON.parse(vscode.value)).toEqual({ mcpServers: { curio: { type: 'http', url: `${base}/mcp`, tools: ['*'] } } });
    expect(vscode.next).toContain('Chat: Open Customizations');
    expect(vscode.next).toContain('approvals still apply');
    expect(vscode.value).not.toContain('servers');

    const gemini = hostSetup('Gemini CLI', base);
    expect(gemini.value).toBe(`gemini mcp add --transport http -s user curio ${base}/mcp`);
    expect(gemini.next).toContain('/mcp auth curio');
    expect(gemini.next).toContain('current project only');
  });

  it('warns about local and private addresses even with HTTPS', () => {
    for (const host of ['localhost', 'curio.localhost', 'curio.home.ts.net', '[::1]', '127.0.0.1', '10.0.0.2', '192.168.2.4', '172.31.0.4', '100.87.1.2', '[fd00::1]']) {
      expect(needsRemoteEndpoint(`https://${host}:3000`)).toBe(true);
    }
    expect(needsRemoteEndpoint('http://example.com')).toBe(true);
    expect(needsRemoteEndpoint('https://curio.example.com')).toBe(false);
  });

  it('refuses credentials, fragments, query strings and non-HTTP destinations', () => {
    for (const value of [undefined, '/relative', 'file:///tmp', 'https://user@example.org', 'https://example.org?query', 'https://example.org#hash']) {
      expect(deploymentUrl(value)).toBeNull();
    }
  });

  it('quotes shell metacharacters without changing the server path in JSON', () => {
    const base = "https://example.org/it'$";
    expect(hostSetup('pi', base).value).toContain("'https://example.org/it'\\''$/mcp'");
    expect(JSON.parse(hostSetup('opencode', base).value).mcp.curio.url).toBe(`${base}/mcp`);
    expect(hostSetup('Gemini CLI', base).value).toContain("curio 'https://example.org/it'\\''$/mcp'");
  });
});

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('getting started step ticks', () => {
  const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  function useStorage(storage: Storage): void {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });
  }

  beforeEach(() => {
    useStorage(createMemoryStorage());
  });

  afterEach(() => {
    if (originalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalStorageDescriptor);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  const NOTHING_CLICKED: SetupActions = { review: false, share: false };

  it('remembers clicked review and share actions per account', () => {
    expect(setupActionsKey('user-a')).toBe('curio:setup-actions:user-a');
    expect(readSetupActions('user-a')).toEqual(NOTHING_CLICKED);

    expect(markSetupAction('user-a', 'review')).toEqual({ review: true, share: false });
    // A second click merges instead of replacing the first.
    expect(markSetupAction('user-a', 'share')).toEqual({ review: true, share: true });
    expect(readSetupActions('user-a')).toEqual({ review: true, share: true });

    // Another account on the same browser starts from scratch.
    expect(readSetupActions('user-b')).toEqual(NOTHING_CLICKED);
  });

  it('survives malformed storage and unavailable storage', () => {
    localStorage.setItem(setupActionsKey('user-a'), '{not json');
    expect(readSetupActions('user-a')).toEqual(NOTHING_CLICKED);
    localStorage.setItem(setupActionsKey('user-a'), JSON.stringify({ review: 'yes', share: 1 }));
    expect(readSetupActions('user-a')).toEqual(NOTHING_CLICKED);

    useStorage({
      ...createMemoryStorage(),
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    } as Storage);
    expect(readSetupActions('user-a')).toEqual(NOTHING_CLICKED);
    // The tick still applies for this page load when the write is refused.
    expect(markSetupAction('user-a', 'share')).toEqual({ review: false, share: true });
  });

  it('ticks connected and published steps from live state', () => {
    expect(guideChecklist({ connected: false, published: false, reviewed: false, invited: false, actions: NOTHING_CLICKED }))
      .toEqual([false, false, false, false]);
    // An OAuth authorization or a token on its own is not a connection; a live check is.
    expect(guideChecklist({ connected: true, published: true, reviewed: undefined, invited: undefined, actions: NOTHING_CLICKED }))
      .toEqual([true, true, false, false]);
  });

  it('keeps a clicked step ticked alongside server-derived progress', () => {
    expect(guideChecklist({ connected: true, published: true, reviewed: true, invited: true, actions: NOTHING_CLICKED }))
      .toEqual([true, true, true, true]);
    expect(guideChecklist({ connected: true, published: true, reviewed: false, invited: false, actions: { review: true, share: false } }))
      .toEqual([true, true, true, false]);
    // The persisted click alone is enough while the progress request is still in flight.
    expect(guideChecklist({ connected: false, published: false, reviewed: undefined, invited: undefined, actions: { review: true, share: true } }))
      .toEqual([false, false, true, true]);
  });

  it('polls briskly at first and then backs off instead of stalling', () => {
    expect(connectionPollDelay(0)).toBe(5_000);
    expect(connectionPollDelay(59)).toBe(5_000);
    expect(connectionPollDelay(60)).toBe(60_000);
    expect(connectionPollDelay(600)).toBe(60_000);
  });
});
