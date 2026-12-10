/**
 * RD-6 host-mediated external links on the parent bridge: a `curio:open-link` message is acted on
 * only when the sandboxed frame is the focused element, the viewer is activating the page, and
 * the URL re-validates as an explicit credential-free http(s) address. No capability gates it and
 * nothing is ever posted back: the host confirmation dialog does the gatekeeping.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectBridge, type BridgeOptions } from '../src/lib/bridge';

/* ------------------------------------------------------------------ */
/* Stubs: MessageChannel and the globals connectBridge touches          */
/* ------------------------------------------------------------------ */

class FakePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  /** Messages that arrived on this port. */
  readonly received: unknown[] = [];
  peer: FakePort | null = null;
  private closed = false;
  start(): void {}
  close(): void {
    this.closed = true;
  }
  postMessage(message: unknown): void {
    if (this.closed || !this.peer || this.peer.closed) return;
    this.peer.received.push(message);
    this.peer.onmessage?.({ data: message });
  }
}

class FakeMessageChannel {
  readonly port1 = new FakePort();
  readonly port2 = new FakePort();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

interface FakeFrame {
  element: HTMLIFrameElement;
  /** Fires the iframe `load` event, which is what creates the channel and transfers `port2`. */
  load: () => void;
  /** The port transferred to the frame on `curio:init`: the frame's side of the bridge. */
  framePort: () => FakePort;
  initMessages: unknown[];
}

function fakeFrame(): FakeFrame {
  const loadHandlers: (() => void)[] = [];
  const ports: FakePort[] = [];
  const initMessages: unknown[] = [];
  const element = {
    addEventListener: (type: string, handler: () => void) => {
      if (type === 'load') loadHandlers.push(handler);
    },
    removeEventListener: (type: string, handler: () => void) => {
      if (type === 'load') {
        const index = loadHandlers.indexOf(handler);
        if (index >= 0) loadHandlers.splice(index, 1);
      }
    },
    contentWindow: {
      postMessage: (message: unknown, _target: string, transfer: FakePort[]) => {
        initMessages.push(message);
        ports.push(...transfer);
      },
    },
  } as unknown as HTMLIFrameElement;
  return {
    element,
    load: () => {
      for (const handler of [...loadHandlers]) handler();
    },
    framePort: () => {
      const port = ports.at(-1);
      if (!port) throw new Error('no port transferred');
      return port;
    },
    initMessages,
  };
}

/** `navigator.userActivation` states: active, expired, or the API is absent (older browsers). */
type Activation = 'active' | 'inactive' | 'unsupported';

interface Mounted {
  frame: FakeFrame;
  onOpenLink: ReturnType<typeof vi.fn<(url: string) => void>>;
  /** Move the host document's focus back to the frame, or to an outside element such as the confirmation dialog. */
  focus: (target: 'frame' | 'outside') => void;
  dispose: () => void;
}

function mount(
  options: Partial<BridgeOptions> = {},
  activation: Activation = 'active',
  initialFocus: 'frame' | 'outside' = 'frame',
): Mounted {
  const frame = fakeFrame();
  const outside = { tagName: 'DIV' };
  const documentStub = { activeElement: initialFocus === 'frame' ? frame.element : outside };
  vi.stubGlobal('document', documentStub);
  vi.stubGlobal(
    'navigator',
    activation === 'unsupported' ? {} : { userActivation: { isActive: activation === 'active' } },
  );
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    location: { pathname: '/a/widget', hash: '' },
  });
  vi.stubGlobal('MessageChannel', FakeMessageChannel);
  const onOpenLink = vi.fn<(url: string) => void>();
  const handle = connectBridge(frame.element, {
    capabilities: [],
    maxDownloadBytes: 1024,
    onOpenLink,
    ...options,
  });
  frame.load();
  return {
    frame,
    onOpenLink,
    focus: (target) => {
      documentStub.activeElement = target === 'frame' ? frame.element : outside;
    },
    dispose: handle.dispose,
  };
}

const openLink = (url: unknown): unknown => ({ type: 'curio:open-link', url });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connectBridge: curio:open-link', () => {
  it('forwards a trusted http(s) link from the focused frame by its canonical URL, with no capability and no reply', () => {
    const bridge = mount();
    // The frame only ever receives the transferred port: no slug, version or token.
    expect(bridge.frame.initMessages).toEqual([{ type: 'curio:init' }]);
    bridge.frame.framePort().postMessage(openLink('http://example.com/guide?step=2#setup'));
    bridge.frame.framePort().postMessage(openLink('  HTTPS://Example.COM:443/Docs  '));
    expect(bridge.onOpenLink.mock.calls).toEqual([
      ['http://example.com/guide?step=2#setup'],
      ['https://example.com/Docs'],
    ]);
    // Fire-and-forget: nothing is posted back over the port.
    expect(bridge.frame.framePort().received).toEqual([]);
  });

  it('drops the request when the frame is not the focused element', () => {
    const bridge = mount({}, 'active', 'outside');
    bridge.frame.framePort().postMessage(openLink('https://example.com/'));
    expect(bridge.onOpenLink).not.toHaveBeenCalled();
    expect(bridge.frame.framePort().received).toEqual([]);
  });

  it('ignores further links while the host confirmation holds the focus, and resumes once the frame is focused again', () => {
    const bridge = mount();
    bridge.frame.framePort().postMessage(openLink('https://first.example/'));
    // The confirmation dialog takes the focus; a second request cannot swap the destination.
    bridge.focus('outside');
    bridge.frame.framePort().postMessage(openLink('https://second.example/'));
    expect(bridge.onOpenLink.mock.calls).toEqual([['https://first.example/']]);
    // After the dialog closes the frame is focused again and a new trusted click gets through.
    bridge.focus('frame');
    bridge.frame.framePort().postMessage(openLink('https://third.example/'));
    expect(bridge.onOpenLink.mock.calls).toEqual([['https://first.example/'], ['https://third.example/']]);
  });

  it('drops the request without transient user activation (a script-driven or expired click)', () => {
    const bridge = mount({}, 'inactive');
    bridge.frame.framePort().postMessage(openLink('https://example.com/'));
    expect(bridge.onOpenLink).not.toHaveBeenCalled();
  });

  it('still requires focus and confirmation when the browser has no UserActivation API', () => {
    const bridge = mount({}, 'unsupported', 'outside');
    bridge.frame.framePort().postMessage(openLink('https://example.com/'));
    expect(bridge.onOpenLink).not.toHaveBeenCalled();
    bridge.focus('frame');
    bridge.frame.framePort().postMessage(openLink('https://example.com/'));
    expect(bridge.onOpenLink.mock.calls).toEqual([['https://example.com/']]);
  });

  it('drops unsafe, credentialed, relative and malformed links without a reply', () => {
    const bridge = mount();
    const refused: unknown[] = [
      // Schemes the frame keeps handling itself.
      openLink('javascript:alert(1)'),
      openLink('data:text/html,<script>alert(1)</script>'),
      openLink('blob:https://example.com/6f1c2a'),
      openLink('mailto:someone@example.com'),
      openLink('ftp://example.com/pub'),
      // Credentials and look-alike hosts that only appear in the path or user info.
      openLink('https://user:secret@example.com/'),
      openLink('https://trusted.example@evil.example/'),
      // Not an explicit http(s) URL.
      openLink('//example.com/page'),
      openLink('/relative'),
      openLink('page.html'),
      openLink('#section'),
      openLink('example.com'),
      openLink('   '),
      // Control characters and excess length.
      openLink('https://example.com/\tx'),
      openLink(`https://example.com/${'a'.repeat(3000)}`),
      // Shape: a url is required and nothing else is accepted.
      { type: 'curio:open-link' },
      { type: 'curio:open-link', url: 42 },
      { type: 'curio:open-link', url: null },
      { type: 'curio:open-link', url: 'https://example.com/', request_id: 'r1' },
      { type: 'curio:open-link!' },
    ];
    for (const payload of refused) bridge.frame.framePort().postMessage(payload);
    expect(bridge.onOpenLink).not.toHaveBeenCalled();
    expect(bridge.frame.framePort().received).toEqual([]);
  });

  it('never prompts after the bridge is disposed', () => {
    const bridge = mount();
    bridge.dispose();
    bridge.frame.framePort().postMessage(openLink('https://example.com/'));
    expect(bridge.onOpenLink).not.toHaveBeenCalled();
  });
});
