/** Fixed (never templated) transport for the single-host renderer. about:srcdoc inherits its
 * embedding document's CSP. It must inherit the render policy, not the trusted SPA policy.
 * Both frames are opaque; only the innermost document receives authored HTML and the bridge. */
export const SRCDOC_HOST = `<!doctype html><html><head><meta charset="utf-8"><title>Artifact preview</title>
<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;overflow:hidden}</style></head>
<body><script>
function mount(event) {
  if (parent === window || event.source !== parent || event.origin !== new URL(location.href).origin ||
      event.data?.type !== 'curio:mount' || typeof event.data.html !== 'string' || event.ports.length !== 1) return;
  window.removeEventListener('message', mount);
  const port = event.ports[0];
  const frame = document.createElement('iframe');
  frame.title = 'Artifact content';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.addEventListener('load', () => frame.contentWindow.postMessage({type:'curio:init'}, '*', [port]), {once:true});
  frame.srcdoc = event.data.html;
  document.body.append(frame);
}
window.addEventListener('message', mount);
</script></body></html>`;
