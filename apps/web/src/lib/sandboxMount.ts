/** Only this fixed transport document is navigated to on the app origin. The authored
 * document is mounted as a nested opaque srcdoc, never served as navigable app HTML. */
export const SRCDOC_HOST_PATH = '/sandbox/srcdoc-host';

export function initSandboxFrame(frame: HTMLIFrameElement, port: MessagePort, html?: string): void {
  // Both delivery modes use opaque frames. The static host passes this port directly to
  // the inner frame on its first load; it does not proxy or authorize capability calls.
  frame.contentWindow?.postMessage(html === undefined ? { type: 'curio:init' } : { type: 'curio:mount', html }, '*', [port]);
}
