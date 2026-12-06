import React, { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { docs, revision } from './docs';
import { css } from './styles';

type Doc = typeof docs[number];
const groups = [...new Set(docs.map(doc => doc.group))];
const paths = new Map(docs.map(doc => [doc.path.toLowerCase(), doc.id]));
paths.set('skills/curio/skill.md', 'mcp-reference');
const cards = [
  ['01', 'Start here', 'Create, edit, and share your first artifact.', 'quickstart'],
  ['02', 'Connect an agent', 'Set up Curio with your MCP client and choose the right scopes.', 'agents'],
  ['03', 'Deploy Curio', 'Pick a deployment and configure sign-in and rendering.', 'deployment'],
  ['04', 'Build a live artifact', 'Keep a dashboard up to date without reloading it.', 'live-artifacts'],
  ['05', 'Explore use cases', 'See what teams can publish and maintain in Curio.', 'use-cases']
];
const repo = 'https://github.com/zazathomas/curio/blob/' + revision + '/';
const docHref = (id: string, anchor?: string) => '#' + id + (anchor ? '/' + encodeURIComponent(anchor) : '');
const headingSlug = (text: string) => text.toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
type FragmentBridge = { subscribe(listener: (fragment: string) => void): () => void; set(fragment: string): void };
const fragmentBridge = (window as Window & { curio?: { fragment?: FragmentBridge } }).curio?.fragment;
function routeFor(fragment: string) {
  const [id, ...rest] = fragment.split('/');
  let anchor = rest.join('/');
  try { anchor = decodeURIComponent(anchor); } catch { /* malformed fragment */ }
  return { id: docs.some(doc => doc.id === id) ? id : 'home', anchor };
}
function currentRoute() { return routeFor(window.location.hash.slice(1)); }
function pathFor(doc: Doc, source: string) {
  const parts = (source.startsWith('/') ? [] : doc.path.split('/').slice(0, -1)).concat(source.split('/'));
  const out: string[] = [];
  for (const part of parts) { if (part === '..') out.pop(); else if (part && part !== '.') out.push(part); }
  return out.join('/');
}
const copyTimers = new WeakMap<HTMLButtonElement, number>();
function legacyCopy(text: string) {
  const prior = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.className = 'clipboard-field';
  document.body.append(field);
  try {
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (prior instanceof HTMLElement) prior.focus({preventScroll:true});
  }
}
async function copyCode(button: HTMLButtonElement, code: HTMLElement) {
  const text = code.textContent ?? '';
  const status = button.previousElementSibling;
  if (!text || !status) return;
  const policy = (document as Document & { featurePolicy?: { allowsFeature(name: string): boolean } }).featurePolicy;
  let copied = false;
  if (navigator.clipboard?.writeText && policy?.allowsFeature('clipboard-write') !== false) {
    try { await navigator.clipboard.writeText(text); copied = true; }
    catch { copied = legacyCopy(text); }
  } else {
    copied = legacyCopy(text);
  }
  window.clearTimeout(copyTimers.get(button));
  if (!copied) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(code);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  const message = copied ? 'Copied' : 'Selected. Use Ctrl+C or ⌘C to copy.';
  button.dataset.copyState = copied ? 'done' : 'manual';
  status.textContent = status.textContent === message ? message + '\u00a0' : message;
  copyTimers.set(button, window.setTimeout(() => {
    delete button.dataset.copyState;
    status.textContent = '';
  }, copied ? 2200 : 6500));
}

function renderDoc(doc: Doc) {
  const fragment = DOMPurify.sanitize(marked.parse(doc.body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''), {async:false}), {
    ALLOWED_TAGS:['h1','h2','h3','h4','h5','h6','p','ul','ol','li','pre','code','em','strong','a','span','table','thead','tbody','th','td','tr','blockquote','hr','br','details','summary','del','kbd'],
    ALLOWED_ATTR:['href','title','class','start'],
    RETURN_DOM_FRAGMENT: true,
  });
  const headings: {id:string; text:string; level:number}[] = [];
  const used = new Set<string>();
  const first = fragment.firstElementChild;
  if (first?.tagName === 'H1') first.remove();
  const permalinks = new Set<HTMLAnchorElement>();
  for (const heading of fragment.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const text = heading.textContent ?? '';
    const base = headingSlug(text) || 'section';
    let id = base, n = 1;
    while (used.has(id)) id = base + '-' + n++;
    used.add(id);
    heading.id = id;
    heading.tabIndex = -1;
    const level = Number(heading.tagName[1]);
    if (level <= 3) headings.push({id,text,level});
    const permalink = document.createElement('a');
    permalinks.add(permalink);
    permalink.className = 'section-permalink';
    permalink.setAttribute('href', docHref(doc.id, id));
    permalink.setAttribute('aria-label', 'Permalink to ' + text);
    permalink.textContent = '#';
    heading.append(' ', permalink);
  }
  for (const [index, code] of Array.from(fragment.querySelectorAll('pre > code')).entries()) {
    if (!code.textContent?.trim()) continue;
    const pre = code.parentElement!;
    code.id = 'code-snippet-' + (index + 1);
    const figure = document.createElement('div');
    figure.className = 'snippet';
    const bar = document.createElement('div');
    bar.className = 'snippet-bar';
    const language = document.createElement('span');
    language.className = 'snippet-language';
    language.textContent = code.className.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1] ?? 'Code';
    const status = document.createElement('span');
    status.className = 'snippet-status';
    status.setAttribute('role','status');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'snippet-copy';
    button.setAttribute('command','--copy-snippet');
    button.setAttribute('commandfor',code.id);
    button.textContent = 'Copy';
    const detail = document.createElement('span');
    detail.className = 'sr';
    detail.textContent = ' ' + language.textContent + ' snippet ' + (index + 1);
    button.append(detail);
    bar.append(language,status,button);
    pre.before(figure);
    figure.append(bar,pre);
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrap = document.createElement('div'); wrap.className = 'table-scroll'; wrap.tabIndex = 0;
    wrap.setAttribute('role','region'); wrap.setAttribute('aria-label','Scrollable table');
    table.before(wrap); wrap.append(table);
  }
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (permalinks.has(link)) continue;
    const href = link.getAttribute('href') ?? '';
    const [url,...hash] = href.split('#');
    const destination = paths.get(pathFor(doc,url).toLowerCase());
    const target = hash.join('#');
    if (!url && target) link.href = docHref(doc.id,target).replace(/%25/g,'%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && destination) link.href = docHref(destination,target).replace(/%25/g,'%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && url) { link.href = repo + pathFor(doc,url) + (target ? '#'+target : ''); link.rel = 'noreferrer'; }
    else if (/^(https?:\/\/|mailto:)/i.test(href)) link.rel = 'noreferrer';
    else link.removeAttribute('href');
  }
  return {fragment,headings};
}

const searchable = docs.flatMap(doc => {
  const sections: { title:string; anchor?:string; text:string }[] = [{title:doc.title,text:doc.summary}];
  let fence = '', inIntro = true;
  for (const line of doc.body.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = '';
    const head = !fence && /^(#{1,6})\s+(.+)/.exec(line);
    if (head) {
      if (inIntro && head[1] === '#') { inIntro = false; continue; }
      inIntro = false;
      const title = head[2].replace(/[`*]/g,'').trim();
      const base = headingSlug(title) || 'section'; let anchor = base, n = 1;
      while (sections.some(s => s.anchor === anchor)) anchor = base + '-' + n++;
      sections.push({title,anchor,text:''});
    } else sections[sections.length-1].text += '\n'+line;
  }
  return sections.map(section => ({...section,doc,haystack:(doc.title+' '+section.title+' '+section.text).toLowerCase()}));
});
function snippet(input:string, term:string) {
  const text = input.trim().replace(/\s+/g,' ');
  const index = Math.max(0,text.toLowerCase().indexOf(term));
  const start = Math.max(0,index-45);
  return (start ? '…' : '')+text.slice(start,start+150)+(text.length>start+150 ? '…':'');
}
function Mark(){return <svg aria-hidden="true" viewBox="0 0 32 32" width="21" height="21" fill="none"><polygon points="16,4.5 28.5,11 16,17.5 3.5,11" fill="currentColor"/><polyline points="4.5,16.75 16,22.75 27.5,16.75" stroke="currentColor" strokeWidth="2.4" opacity=".88"/><polyline points="4.5,22 16,28 27.5,22" stroke="currentColor" strokeWidth="2.4" opacity=".52"/></svg>}
export default function App() {
  const [route,setRoute] = useState(currentRoute);
  const [query,setQuery] = useState('');
  const title = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const article = useRef<HTMLDivElement>(null);
  const doc = docs.find(item=>item.id===route.id);
  const rendered = useMemo(()=>doc ? renderDoc(doc) : null,[doc]);
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const matches = !searching ? [] : searchable.filter(row=>words.every(w=>row.haystack.includes(w))).map(row=>({row,score:words.reduce((n,w)=>n+(row.title.toLowerCase().includes(w)?4:0),0)+(row.anchor?0:1)})).sort((a,b)=>b.score-a.score);
  useEffect(()=>{
    const navigate = (fragment: string) => { setRoute(routeFor(fragment)); setQuery(''); };
    const onHash = () => navigate(window.location.hash.slice(1));
    const unsubscribe = fragmentBridge?.subscribe(navigate);
    const onKey = (e:KeyboardEvent)=>{if(e.key==='/'&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!(e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))){e.preventDefault();search.current?.focus();}};
    const supportsCommands = 'CommandEvent' in window && 'commandForElement' in HTMLButtonElement.prototype;
    const onCommand = (event: Event) => {
      const command = event as Event & {command?:string;source?:Element};
      if (command.command === '--copy-snippet' && command.source instanceof HTMLButtonElement && event.target instanceof HTMLElement && article.current?.contains(command.source) && article.current.contains(event.target)) {
        void copyCode(command.source,event.target);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>('button.snippet-copy');
      if (!button || !article.current?.contains(button)) return;
      const code = document.getElementById(button.getAttribute('commandfor') ?? '');
      if (code && article.current.contains(code)) void copyCode(button,code);
    };
    if (supportsCommands) document.addEventListener('command',onCommand,true);
    else document.addEventListener('click',onClick);
    window.addEventListener('hashchange',onHash);window.addEventListener('keydown',onKey);
    return ()=>{unsubscribe?.();window.removeEventListener('hashchange',onHash);window.removeEventListener('keydown',onKey);document.removeEventListener('command',onCommand,true);document.removeEventListener('click',onClick);};
  },[]);
  useEffect(()=>{
    article.current?.replaceChildren(...(rendered ? [rendered.fragment.cloneNode(true)] : []));
  },[rendered, searching]);
  useEffect(()=>{
    if (query.trim()) return;
    if(route.anchor){const target=document.getElementById(route.anchor); if(target&&article.current?.contains(target)){target.focus({preventScroll:true});target.scrollIntoView();return;}}
    window.scrollTo(0,0);
    if (route.id !== 'home' || window.location.hash) title.current?.focus({preventScroll:true});
  },[route,rendered]);
  function followLink(event: React.MouseEvent<HTMLDivElement>) {
    if (!fragmentBridge || event.defaultPrevented || event.button !== 0 || event.metaKey ||
      event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const href = event.target.closest('a')?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    const fragment = href.slice(1);
    const target = routeFor(fragment);
    if (target.id === 'home' && fragment !== 'home') return;
    event.preventDefault();
    setQuery('');
    setRoute(target);
    fragmentBridge.set(fragment === 'home' ? '' : fragment);
  }
  return <div className="docs-app" onClick={followLink}><meta name="color-scheme" content="light dark"/><style>{css}</style>
    <header className="mast"><div className="head-inner"><a href="#home" className="wordmark" onClick={()=>setQuery('')}><Mark/> Curio <span>/ docs</span></a><label className="search"><span className="sr">Search the documentation</span><span aria-hidden="true">⌕</span><input ref={search} type="search" value={query} onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{if(event.key==='Escape')setQuery('');}} placeholder="Search docs…"/><kbd aria-hidden="true">/</kbd></label><span className="build" title={'Curio documentation snapshot '+revision}>DOCS SNAPSHOT <b>{revision.slice(0,7)}</b></span></div></header>
    <div className="layout"><aside className="rail"><details className="mobile-index"><summary>Browse documentation</summary><Navigation id={route.id} onSelect={()=>setQuery('')}/></details><div className="desktop-index"><Navigation id={route.id} onSelect={()=>setQuery('')}/></div></aside>
      <main id="main">
        {words.length ? <section className="results"><p className="eyebrow">DOCUMENTATION / SEARCH</p><h1>Search results</h1><p role="status" className="muted">{matches.length ? matches.length+' matching sections'+(matches.length>24?' · showing first 24':'') : 'No sections match. Try a broader term.'}</p><ol>{matches.slice(0,24).map(({row})=><li key={row.doc.id+'/'+(row.anchor??'')}><a href={docHref(row.doc.id,row.anchor)} onClick={()=>setQuery('')}>{row.title}</a><span className="eyebrow">{row.doc.group} / {row.doc.title}</span><p>{snippet(row.text||row.doc.summary,words[0])}</p></li>)}</ol></section> : !doc ? <>
          <section className="hero"><div className="panel-top"><span>CURIO / DOCUMENTATION</span><span>REPOSITORY SNAPSHOT</span></div><div className="hero-grid"><div className="hero-copy"><h1 ref={title} tabIndex={-1}>Curio documentation</h1><p>Learn how to publish, review, and share artifacts. Connect an AI agent, build a live dashboard, or run Curio for your team.</p><a className="primary" href="#quickstart">Start here <span aria-hidden="true">↗</span></a></div><div className="diagram" aria-hidden="true"><div className="diagram-card"><p><Mark/> CURIO / ARTIFACT</p><strong>rollout-plan.md</strong><span>01&nbsp; Publish</span><span>02&nbsp; Review</span><span>03&nbsp; Hand off</span><footer>VERSIONED <b>v3</b></footer></div></div></div></section>
          <div className="cards">{cards.map(([n,name,summary,id])=><a href={docHref(id)} key={id}><span className="eyebrow">{n} / GUIDE</span><span className="arrow" aria-hidden="true">↗</span><h2>{name}</h2><p>{summary}</p></a>)}</div>
          <footer className="page-foot"><span>Source: Curio repository</span><span>{docs.length} documents · {revision.slice(0,7)}</span></footer>
        </> : <div className="page-grid"><article>
          <header className="doc-head"><p className="eyebrow">DOCUMENTATION / {doc.group}</p><h1 ref={title} tabIndex={-1}>{doc.title}</h1><p className="lead">{doc.summary}</p>{doc.id === 'audit' && <p className="archive">Historical audit snapshot. Findings may already be resolved; use the Production Readiness guide for current checks.</p>}{doc.id === 'spec' && <p className="archive">Product specification. Requirements and phase labels describe intended behavior; availability varies by release and deployment.</p>}</header>
          <details className="mobile-outline"><summary>On this page</summary><Outline doc={doc} headings={rendered?.headings??[]}/></details>
          <div className="prose" ref={article}/>
          <footer className="page-foot"><span>Source: {doc.path || 'Getting started overview'}</span><a href="#home">Documentation home ↑</a></footer>
        </article><aside className="outline"><Outline doc={doc} headings={rendered?.headings??[]}/></aside></div>}
      </main>
    </div>
  </div>;
}
function Navigation({id,onSelect}:{id:string;onSelect:()=>void}){return <nav aria-label="Documentation"><a href="#home" aria-current={id==='home'?'page':undefined} onClick={onSelect}>Documentation home</a>{groups.map(group=><section key={group}><h2>{group}</h2>{docs.filter(doc=>doc.group===group).map(doc=><a key={doc.id} href={docHref(doc.id)} aria-current={doc.id===id?'page':undefined} onClick={event=>{onSelect();event.currentTarget.closest('details')?.removeAttribute('open');}}>{doc.nav}</a>)}</section>)}</nav>}
function Outline({doc,headings}:{doc:Doc;headings:{id:string;text:string;level:number}[]}){return headings.length ? <nav className="toc" aria-label="On this page"><p className="eyebrow">ON THIS PAGE</p>{headings.map(heading=><a key={heading.id} className={heading.level===3?'subheading':undefined} href={docHref(doc.id,heading.id)}>{heading.text}</a>)}</nav>:null}
