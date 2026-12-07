// Column labels injected into stacked (narrow-container) tables. renderDoc() sets
// --label-N on each <table> from its <thead>; an unset label resolves to `content: normal`.
const stackedLabels = Array.from({ length: 10 }, (_, i) => `.prose td:nth-child(${i + 1})::before{content:var(--label-${i + 1}) ": "}`).join('');

/*
 * Theme note: the artifact runs in a sandboxed iframe. Chrome and Firefox resolve
 * `prefers-color-scheme` from the embedding frame's `color-scheme`, Safari resolves it from
 * the OS, so a Safari viewer whose Curio theme differs from the OS sees a mismatched frame.
 * Fixing that needs a host-to-iframe theme message (or `?theme=` param) from the viewer;
 * there is no such bridge yet, so this stylesheet follows `prefers-color-scheme` only.
 */
export const css = `
:root{color-scheme:light dark;--canvas:#fbfbfb;--surface:#fff;--weak:#f5f5f5;--hover:#eee;--line:#e0e0e0;--control-border:#767676;--ink:#161616;--body:#3a3a3a;--muted:#5c5c5c;--inverse:#fff;--link:#314cd0;--mark:#fff1a3;--note:#2f6fed;--tip:#1f8f4e;--important:#7c4dff;--warning:#c77800;--caution:#d12f2f;--dots:rgb(0 0 0 / .14);--shadow:rgb(0 0 0 / .18);--mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}
@media(prefers-color-scheme:dark){:root{--canvas:#0c0c0c;--surface:#161616;--weak:#1a1a1a;--hover:#242424;--line:#363636;--control-border:#8c8c8c;--ink:#fafafa;--body:#c7c7cc;--muted:#aaa;--inverse:#0c0c0c;--link:#8ab6ff;--mark:#5c4b00;--note:#6f9cff;--tip:#4cc27e;--important:#b08cff;--warning:#f0a83a;--caution:#ff6b6b;--dots:rgb(255 255 255 / .15);--shadow:rgb(0 0 0 / .7)}}
@layer reset{.docs-app,.docs-app :where(*,*::before,*::after){box-sizing:border-box}body{margin:0;background:var(--canvas)}}

.docs-app{position:relative;min-block-size:100vh;min-block-size:100dvh;color:var(--ink);font:1rem/1.65 Inter,ui-sans-serif,system-ui,sans-serif}
a{color:var(--link);text-underline-offset:.18em}
.docs-app :where(a,button,input,summary,[tabindex]):focus-visible{outline:2px solid var(--link);outline-offset:3px}
.docs-app :where(button){font:inherit;color:inherit;cursor:pointer}
.docs-app :where(button,.primary):active{scale:.97}
h1:focus,.prose [tabindex="-1"]:focus{outline:none}
input{font:inherit}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.muted{color:var(--muted)}
.skip-link{position:absolute;inset-block-start:-100%;inset-inline-start:1rem;z-index:20;padding:.6rem .9rem;background:var(--ink);color:var(--inverse);font:600 .85rem var(--mono);text-decoration:none}
.skip-link:focus-visible{inset-block-start:.5rem;outline-offset:2px}

.mast{border-block-end:1px solid var(--line);background:var(--surface)}
.head-inner{max-inline-size:88rem;margin:auto;display:grid;grid-template-columns:1fr minmax(12rem,26rem) 1fr;align-items:center;gap:1.2rem;padding:.7rem 1.25rem}
.wordmark{display:flex;align-items:center;gap:.45rem;color:var(--ink);text-decoration:none;font:650 1.05rem var(--mono);letter-spacing:-.04em}
.wordmark span{font-size:.8rem;color:var(--muted);font-weight:450}
.search{display:flex;align-items:center;gap:.35rem;padding:0 .35rem 0 .55rem;border:1px solid var(--control-border);background:var(--weak);color:var(--muted);min-inline-size:0}
.search:focus-within{border-color:var(--link)}
.search label{display:flex;align-items:center}
.search input{padding:.45rem .15rem;min-block-size:2.4rem;min-inline-size:0;flex:1;background:transparent;color:var(--ink);border:0;font-size:max(1rem,1em)}
.search input::-webkit-search-cancel-button,.search input::-webkit-search-decoration{-webkit-appearance:none;appearance:none}
.search-clear{display:inline-grid;place-items:center;min-inline-size:1.75rem;min-block-size:1.75rem;border:1px solid transparent;background:transparent;color:var(--muted);font-size:1.15rem;line-height:1;padding:0}
.search-clear:hover{color:var(--ink);background:var(--hover)}
.search-clear[hidden]{display:none}
.search kbd{font:.72rem var(--mono);border:1px solid var(--line);padding:.1rem .35rem}
.build{justify-self:end;text-align:end;color:var(--muted);font:.66rem var(--mono);letter-spacing:.045em;text-decoration:none}
.build:hover{color:var(--ink)}
.build b{display:inline-block;margin-inline-start:.35rem;color:var(--ink)}

.layout{max-inline-size:88rem;margin:auto;display:grid;grid-template-columns:13.6rem minmax(0,1fr);gap:clamp(1rem,3vw,2.4rem);padding:clamp(1rem,3vw,2rem) 1.25rem 3rem}
.layout>main{min-inline-size:0;container:main / inline-size}
.rail{min-inline-size:0}
.menu-button{display:none}
.index{position:sticky;inset-block-start:1rem;max-block-size:calc(100vh - 2rem);max-block-size:calc(100dvh - 2rem);overflow:auto;padding:.1rem .75rem .4rem .25rem;border-inline-end:1px solid var(--line);container-type:scroll-state}
.rail nav ul{list-style:none;margin:0;padding:0}
.rail nav>ul>li+li{margin-block-start:1.05rem}
.rail nav a{display:block;color:var(--body);text-decoration:none;font-size:.84rem;padding:.35rem .5rem;border-inline-start:2px solid transparent;line-height:1.35}
.rail nav a:hover,.toc a:hover{background:var(--hover)}
.rail nav a[aria-current=page]{border-color:var(--ink);background:var(--weak);color:var(--ink);font-weight:700}
.nav-group,.panel-top,.eyebrow,.page-foot,.diagram-card footer{font:550 .68rem/1.45 var(--mono);color:var(--muted);letter-spacing:.06em;text-transform:uppercase}
.nav-group{display:block;margin:.5rem}

.hero{border:1px solid var(--line);background:var(--surface)}
.panel-top{display:flex;justify-content:space-between;gap:.7rem;border-block-end:1px solid var(--line);background:var(--weak);padding:.6rem .9rem}
.hero-grid{display:grid;grid-template-columns:1.25fr 1fr}
.hero-copy{padding:clamp(1.2rem,4vw,3rem)}
h1,h2,h3{text-wrap:balance}
.hero h1,.doc-head h1,.results h1{font:650 clamp(2rem,1.2rem + 2.5vw,4rem)/1.07 var(--mono);letter-spacing:-.075em;margin:.2rem 0 .85rem}
.hero p,.lead{max-inline-size:54ch;color:var(--body);text-wrap:pretty;margin:0 0 1.2rem}
.primary{display:inline-flex;gap:.6rem;align-items:center;background:var(--ink);color:var(--inverse);border:1px solid transparent;padding:.6rem .85rem;font:600 .85rem/1.4 var(--mono);text-decoration:none}
.primary:hover{opacity:.82}
.diagram{display:grid;place-items:center;min-inline-size:0;min-block-size:12rem;background:radial-gradient(var(--dots) 1px,transparent 1px) 0 0 / 11px 11px,var(--weak);border-inline-start:1px solid var(--line);padding:1.15rem}
.diagram-card{inline-size:min(100%,15rem);border:1px solid var(--line);background:var(--surface);box-shadow:6px 6px 0 var(--dots),12px 12px 0 var(--dots);font:.75rem var(--mono)}
.diagram-card p,.diagram-card footer{display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding:.5rem .65rem;background:var(--weak);margin:0;font:.66rem var(--mono)}
.diagram-card p{justify-content:flex-start;border-block-end:1px solid var(--line)}
.diagram-card footer{border-block-start:1px solid var(--line);margin-block-start:.75rem}
.diagram-card strong,.diagram-card>span{display:block;padding:.16rem .75rem}
.diagram-card strong{margin-block-start:.65rem}
.diagram-card>span{color:var(--muted)}

.cards{display:flex;flex-wrap:wrap;gap:.7rem;margin:.85rem 0 0;padding:0;list-style:none}
.cards li{display:flex;flex:1 1 16rem;min-inline-size:0}
.card{position:relative;flex:1;padding:1rem;border:1px solid var(--control-border);background:var(--surface)}
.card:hover{background:var(--weak)}
.card:has(a:focus-visible){outline:2px solid var(--link);outline-offset:3px}
.card:has(a:active){scale:.98}
.card .arrow{position:absolute;inset:1rem 1rem auto auto;color:var(--ink)}
.card h2{font:650 1.05rem var(--mono);letter-spacing:-.04em;margin:.45rem 0}
.card h2 a{color:var(--ink);text-decoration:none}
.card h2 a::after{content:'';position:absolute;inset:0}
.card h2 a:focus-visible{outline:none}
.card p{font-size:.9rem;color:var(--body);margin:0;max-inline-size:48ch;text-wrap:pretty}
.card .eyebrow{margin:0}
.page-foot{margin-block-start:1.4rem;padding-block-start:.7rem;border-block-start:1px solid var(--line);display:flex;justify-content:space-between;flex-wrap:wrap;gap:.65rem}

.page-grid{display:grid;grid-template-columns:minmax(0,1fr) 12.5rem;grid-template-areas:"head toc" "body toc";column-gap:clamp(1rem,3vw,2rem);align-items:start}
.doc-head{grid-area:head;border-block-end:1px solid var(--line);margin-block-end:1.1rem;min-inline-size:0}
.doc-head h1{font-size:clamp(1.9rem,1.2rem + 2vw,3.3rem)}
.lead{font-size:1.05rem}
.archive{border-inline-start:2px solid var(--muted);background:var(--weak);padding:.6rem .75rem;color:var(--body);font-size:.86rem}
.doc-body{grid-area:body;min-inline-size:0}
.toc{grid-area:toc;position:sticky;inset-block-start:1rem;max-block-size:calc(100vh - 2rem);max-block-size:calc(100dvh - 2rem);overflow:auto;min-inline-size:0;container-type:scroll-state}
.toc ol{list-style:none;margin:0;padding:0}
.toc a{display:block;text-decoration:none;color:var(--body);font-size:.77rem;line-height:1.35;padding:.31rem .4rem;border-inline-start:2px solid transparent;overflow-wrap:anywhere}
.toc a.subheading{padding-inline-start:1rem}
.toc a[aria-current=true]{border-color:var(--ink);background:var(--weak);color:var(--ink);font-weight:700}
.toc .eyebrow{padding-inline:.4rem}
.toc-toggle{display:none}

.prose{color:var(--body);font-size:.96rem;overflow-wrap:break-word}
.prose :is(p,ul,ol,blockquote,details,h2,h3,h4,h5,h6){max-inline-size:68ch}
.prose :is(a,code){overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4,.prose h5,.prose h6{color:var(--ink);font-family:var(--mono);line-height:1.28;margin-block:1.65em .5em;scroll-margin-block-start:1rem}
.prose h2{font-size:1.45em;padding-block-end:.34em;border-block-end:1px solid var(--line)}
.prose h3{font-size:1.17em}
.section-permalink{display:inline-grid;place-items:center;min-inline-size:1.5rem;min-block-size:1.5rem;margin-inline-start:.1em;vertical-align:middle;color:var(--muted);opacity:.55;text-decoration:none}
.section-permalink svg{inline-size:max(.55em,.85rem);block-size:max(.55em,.85rem)}
.prose :is(h1,h2,h3,h4,h5,h6):hover .section-permalink,.section-permalink:hover,.section-permalink:focus-visible{opacity:1;color:var(--link)}
.prose p,.prose ul,.prose ol{margin-block:.75em}
.prose li+li{margin-block-start:.25em}
.prose p{text-wrap:pretty}
.prose code{font:.85em var(--mono);background:var(--weak);border:1px solid var(--line);padding:.04em .25em}
.prose kbd{font:.85em var(--mono);color:var(--ink);background:var(--surface);border:1px solid var(--control-border);border-block-end-width:2px;border-radius:.2em;padding:.05em .35em}
.prose pre{color-scheme:dark;display:flex;background:#161616;color:#fafafa;padding:.85rem;overflow:auto;line-height:1.65;scroll-padding-inline:.75rem}
.prose pre code{flex:none;background:transparent;border:0;padding:0}
.prose blockquote{margin-inline:0;padding:.1rem .9rem;border-inline-start:2px solid var(--line);background:var(--weak)}
.prose .alert{border-inline-start-width:3px}
.prose .alert-title{margin:.6em 0 .15em;font:600 .78rem/1.4 var(--mono);letter-spacing:.05em;text-transform:uppercase;color:var(--ink)}
.prose .alert-title+p{margin-block-start:0}
.prose .alert-note{border-color:var(--note)}
.prose .alert-tip{border-color:var(--tip)}
.prose .alert-important{border-color:var(--important)}
.prose .alert-warning{border-color:var(--warning)}
.prose .alert-caution{border-color:var(--caution)}
.prose details{border:1px solid var(--line);background:var(--surface);margin-block:.75em;padding:0 .9rem}
.prose summary{display:flex;align-items:center;gap:.5ch;list-style:none;cursor:pointer;color:var(--ink);font-weight:600;padding:.55rem 0}
.prose summary::-webkit-details-marker{display:none}
.prose summary::before{content:'';flex-shrink:0;inline-size:.55em;block-size:.55em;margin-inline:.15em .35em;border:solid currentColor;border-width:0 2px 2px 0;rotate:-45deg}
.prose details[open]>summary::before{rotate:45deg}
.prose details::details-content{interpolate-size:allow-keywords;overflow:clip;contain:layout}
.prose details:not([open])::details-content{block-size:0}
.prose details>:last-child{margin-block-end:.75em}
.prose hr{border:0;border-block-start:1px solid var(--line)}
.prose mark,.results mark{background:var(--mark);color:var(--ink);text-decoration:underline;text-decoration-thickness:.09em;text-underline-offset:.12em}
.doc-section.deferred{content-visibility:auto;contain-intrinsic-size:auto none auto 40rem}

.table-scroll{display:flex;overflow:auto;max-inline-size:100%;max-block-size:min(40rem,80vh);max-block-size:min(40rem,80dvh);margin-block:1rem;container:table / inline-size scroll-state}
.prose table{flex:none;min-inline-size:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--line);font-size:.86rem}
.prose th,.prose td{border-block-end:1px solid var(--line);border-inline-end:1px solid var(--line);padding:.45rem .6rem;text-align:start;vertical-align:top}
.prose tr>:last-child{border-inline-end:0}
.prose tbody tr:last-child>*{border-block-end:0}
.prose th{background:var(--weak);color:var(--ink)}
.prose thead th{position:sticky;inset-block-start:0;z-index:1}

/* Scrollability hints: shadows on the scroller's own ::before/::after (block-axis for
   the sticky indexes, inline-axis for tables and code). Hidden until that edge can scroll. */
.index::before,.index::after,.toc::before,.toc::after,.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{content:'';position:sticky;z-index:2;pointer-events:none;opacity:0;transition:opacity .2s}
.index::before,.index::after,.toc::before,.toc::after{display:block;block-size:.75rem}
.index::before,.toc::before{inset-block-start:0;margin-block-end:-.75rem;background:radial-gradient(farthest-side at 50% 0,var(--shadow),transparent)}
.index::after,.toc::after{inset-block-end:0;margin-block-start:-.75rem;background:radial-gradient(farthest-side at 50% 100%,var(--shadow),transparent)}
.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{flex:none;inline-size:.75rem;align-self:stretch}
.table-scroll::before,.prose pre::before{inset-inline-start:0;margin-inline-end:-.75rem;background:radial-gradient(farthest-side at 0 50%,var(--shadow),transparent)}
.table-scroll::after,.prose pre::after{inset-inline-end:0;margin-inline-start:-.75rem;background:radial-gradient(farthest-side at 100% 50%,var(--shadow),transparent)}
.prose pre::before,.prose pre::after{--shadow:rgb(0 0 0 / .75)}
@container scroll-state(scrollable:block-start){.index::before,.toc::before{opacity:1}}
@container scroll-state(scrollable:block-end){.index::after,.toc::after{opacity:1}}
@container scroll-state(scrollable:inline-start){.table-scroll::before,.prose pre::before{opacity:1}}
@container scroll-state(scrollable:inline-end){.table-scroll::after,.prose pre::after{opacity:1}}
@supports not (container-type:scroll-state){
  .index::before,.index::after,.toc::before,.toc::after{animation:show-shadow linear both;animation-timeline:scroll()}
  .table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{animation:show-shadow linear both;animation-timeline:scroll(inline)}
  .index::before,.toc::before,.table-scroll::before,.prose pre::before{animation-range:0 2rem}
  .index::after,.toc::after,.table-scroll::after,.prose pre::after{animation-direction:reverse;animation-range:calc(100% - 2rem) 100%}
}
@supports not ((container-type:scroll-state) or (animation-timeline:scroll())){
  .index,.toc{background:linear-gradient(var(--canvas) 30%,transparent) top / 100% 2.5rem no-repeat local,linear-gradient(transparent,var(--canvas) 70%) bottom / 100% 2.5rem no-repeat local,radial-gradient(farthest-side at 50% 0,var(--shadow),transparent) top / 100% .75rem no-repeat,radial-gradient(farthest-side at 50% 100%,var(--shadow),transparent) bottom / 100% .75rem no-repeat,var(--canvas)}
}
@keyframes show-shadow{to{opacity:1}}

.results ol{list-style:none;padding:0;margin:0}
.results li{border-block-start:1px solid var(--line);padding:.8rem 0}
.results li a{font-weight:700}
.results li .eyebrow{display:block;margin-block:.25rem}
.results li p{margin-block:.15rem;color:var(--body);font-size:.9rem}

.snippet{margin:1rem 0;border:1px solid var(--line);min-inline-size:0}
.snippet-bar{display:flex;flex-wrap:wrap;align-items:center;gap:.22rem .55rem;margin:0;padding:.27rem .5rem;background:var(--weak);font:.72rem/1.35 var(--mono)}
.snippet-language{color:var(--muted);text-transform:uppercase;margin-inline-end:auto}
.snippet-status{color:var(--ink)}
.snippet-copy{display:inline-flex;align-items:center;justify-content:center;min-block-size:2rem;min-inline-size:3.45rem;border:1px solid var(--control-border);background:var(--surface);color:var(--ink);font:inherit;padding:.25rem .55rem;cursor:pointer;margin-inline-start:auto}
.snippet-copy:hover,.snippet-copy[data-copy-state=done]{background:var(--hover)}
.snippet-copy[data-copy-state=done]::before{content:'✓';content:'✓' / '';margin-inline-end:.3em}
.snippet pre{margin:0}
.clipboard-field{position:fixed;inset:0 auto auto 0;inline-size:1px;block-size:1px;opacity:0;pointer-events:none}

@container main (inline-size < 44rem){
  .hero-grid{grid-template-columns:minmax(0,1fr)}
  .diagram{border-inline-start:0;border-block-start:1px solid var(--line);min-block-size:10rem}
}
@container table (inline-size < 30rem){
  .table-scroll{max-block-size:none}
  .prose :is(table,thead,tbody,tr,th,td){display:block}
  .prose thead{display:none}
  .prose table{min-inline-size:0;inline-size:100%;border:0}
  .prose tr{border:1px solid var(--line);margin-block-end:.75rem}
  .prose td{border-inline-end:0}
  .prose td::before{display:block;font:550 .68rem/1.45 var(--mono);color:var(--muted);letter-spacing:.06em;text-transform:uppercase}
  ${stackedLabels}
}
@media(max-width:70rem){
  .page-grid{grid-template-columns:minmax(0,1fr);grid-template-areas:"head" "toc" "body"}
  .toc{position:static;max-block-size:none;overflow:visible;margin-block-end:1rem;border:1px solid var(--control-border);background:var(--surface);container-type:normal}
  .toc::before,.toc::after{display:none}
  .toc .eyebrow{display:none}
  .toc-toggle{display:flex;align-items:center;gap:.5ch;inline-size:100%;min-block-size:2.75rem;padding:.6rem;border:0;background:var(--weak);font:550 .78rem var(--mono);color:var(--ink);text-align:start}
  .toc-toggle::before{content:'';flex-shrink:0;inline-size:.5em;block-size:.5em;margin-inline:.15em .35em;border:solid currentColor;border-width:0 2px 2px 0;rotate:-45deg}
  .toc-toggle[aria-expanded=true]::before{rotate:45deg}
  .toc ol{padding:.3rem .6rem}
  .toc ol[hidden]{display:none}
}
@media(max-width:52rem){
  .layout{grid-template-columns:minmax(0,1fr)}
  .menu-button{display:inline-flex;align-items:center;gap:.5ch;min-block-size:2.75rem;padding:.5rem .75rem;border:1px solid var(--control-border);background:var(--surface);font:550 .84rem var(--mono)}
  .index{position:static;max-block-size:none;overflow:visible;padding:0;border:0;container-type:normal}
  .index[popover]{position:fixed;inset:0 auto 0 0;inline-size:min(20rem,88vw);block-size:100vh;block-size:100dvh;max-block-size:none;margin:0;padding:1rem .75rem;border:0;border-inline-end:1px solid var(--line);background:var(--surface);color:var(--ink);overflow:auto;container-type:scroll-state}
  .index[popover]::backdrop{background:rgb(0 0 0 / .35)}
  .index::before,.index::after{display:none}
  .index[popover]::before,.index[popover]::after{display:block}
  .head-inner{grid-template-columns:auto minmax(0,1fr);gap:.65rem}
  .build{display:none}
}
@media(max-width:34rem){
  .layout,.head-inner{padding-inline:.85rem}
  .wordmark span{font-size:.65rem}
  .panel-top{font-size:.59rem}
  .prose pre{font-size:.85rem}
}
@media(hover:none),(pointer:coarse){.search kbd{display:none}}
@media(pointer:coarse){
  .rail nav a,.toc a{display:flex;align-items:center;min-block-size:2.75rem}
  .snippet-copy,.search-clear,.toc-toggle,.menu-button{min-block-size:2.75rem;min-inline-size:2.75rem}
  .section-permalink{min-inline-size:2rem;min-block-size:2.75rem}
}
@media(prefers-reduced-motion:no-preference){
  .prose summary::before,.toc-toggle::before{transition:rotate .2s}
  .prose details::details-content{transition:block-size .25s ease-in-out,content-visibility .25s;transition-behavior:allow-discrete}
}
@media(forced-colors:active){
  .rail nav a[aria-current=page],.toc a[aria-current=true]{outline:1px solid Highlight;outline-offset:-1px}
  .index::before,.index::after,.toc::before,.toc::after,.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{display:none}
  .prose mark,.results mark{forced-color-adjust:none;background:Mark;color:MarkText}
}
`;
