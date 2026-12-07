import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { docs, revision } from './docs';
import { css } from './styles';

type Doc = typeof docs[number];
type Heading = { id: string; text: string; level: number };
const groups = [...new Set(docs.map(doc => doc.group))];
const paths = new Map(docs.map(doc => [doc.path.toLowerCase(), doc.id]));
paths.set('skills/curio/skill.md', 'mcp-reference');
const cards: [string, string, string, string][] = [
  ['01', 'Start here', 'Create, edit, and share your first artifact.', 'quickstart'],
  ['02', 'Learn the concepts', 'Artifacts, versions, grants, proposals, scopes, and the sandbox.', 'concepts'],
  ['03', 'Connect an agent', 'Set up Curio with your MCP client and choose the right scopes.', 'agents'],
  ['04', 'Build a live artifact', 'Keep a dashboard up to date without reloading it.', 'live-artifacts'],
  ['05', 'Deploy Curio', 'Pick a deployment and configure sign-in and rendering.', 'deployment'],
  ['06', 'Explore use cases', 'See what teams can publish and maintain in Curio.', 'use-cases']
];
const repo = 'https://github.com/zazathomas/curio/blob/' + revision + '/';
const commitUrl = 'https://github.com/zazathomas/curio/commit/' + revision;
const SITE_TITLE = 'Curio Documentation';
const NARROW_NAV = '(max-width: 52rem)';
const NARROW_OUTLINE = '(max-width: 70rem)';
const SVG_NS = 'http://www.w3.org/2000/svg';
// Heading permalink icon, built from static author-controlled values (never user content).
function linkIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attributes: [string, string][] = [['aria-hidden','true'],['viewBox','0 0 16 16'],['fill','none'],['stroke','currentColor'],['stroke-width','1.8'],['stroke-linecap','round']];
  for (const [name, value] of attributes) svg.setAttribute(name, value);
  for (const d of ['M6.6 9.4a2.8 2.8 0 0 0 4 0l2.2-2.2a2.8 2.8 0 0 0-4-4l-1.1 1.1', 'M9.4 6.6a2.8 2.8 0 0 0-4 0L3.2 8.8a2.8 2.8 0 0 0 4 4l1.1-1.1']) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
const docHref = (id: string, anchor?: string) => '#' + id + (anchor ? '/' + encodeURIComponent(anchor) : '');
const headingSlug = (text: string) => text.toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
const cssString = (text: string) => '"' + text.replace(/[\u0000-\u001f]/g, ' ').replace(/["\\]/g, '\\$&') + '"';
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// IME-safe key check: Safari can deliver the confirming keydown after compositionend (keyCode 229).
const composing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;
type FragmentBridge = { subscribe(listener: (fragment: string) => void): () => void; set(fragment: string): void };
const fragmentBridge = (window as Window & { curio?: { fragment?: FragmentBridge } }).curio?.fragment;
function routeFor(fragment: string) {
  const [id = '', ...rest] = fragment.split('/');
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
function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}
const copyTimers = new WeakMap<HTMLButtonElement, number>();
let lastCopyMessage = '';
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
  let copied = false;
  // A missing navigator.clipboard, an insecure context, or a denied permission all throw here.
  try { await navigator.clipboard.writeText(text); copied = true; }
  catch { copied = legacyCopy(text); }
  window.clearTimeout(copyTimers.get(button));
  if (!copied) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(code);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  let message = copied ? 'Copied' : 'Selected. Use Ctrl+C or ⌘C to copy.';
  // VoiceOver skips a message identical to the previous one; the bubble is cleared after the
  // timeout, so track the last message here instead of reading the DOM.
  if (message === lastCopyMessage) message += '\u00a0';
  lastCopyMessage = message;
  button.dataset.copyState = copied ? 'done' : 'manual';
  status.textContent = message;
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
  }) ?? document.createDocumentFragment();
  const headings: Heading[] = [];
  const used = new Set<string>();
  const first = fragment.firstElementChild;
  if (first?.tagName === 'H1') first.remove();
  const permalinks = new Set<HTMLAnchorElement>();
  const headingText = new Map<Element, string>();
  for (const heading of fragment.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const text = heading.textContent ?? '';
    headingText.set(heading, text);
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
    permalink.append(linkIcon());
    heading.append(' ', permalink);
  }
  // GitHub-style alerts: > [!NOTE] … becomes a titled, colour-coded blockquote.
  for (const quote of fragment.querySelectorAll('blockquote')) {
    const paragraph = quote.firstElementChild;
    const lead = paragraph?.firstChild;
    if (paragraph?.tagName !== 'P' || !(lead instanceof Text)) continue;
    const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(lead.data);
    const kind = match?.[1]?.toLowerCase();
    if (!match || !kind) continue;
    lead.data = lead.data.slice(match[0].length);
    if (!paragraph.textContent?.trim()) paragraph.remove();
    quote.classList.add('alert', 'alert-' + kind);
    const title = document.createElement('p');
    title.className = 'alert-title';
    title.textContent = kind.charAt(0).toUpperCase() + kind.slice(1);
    quote.prepend(title);
  }
  for (const [index, code] of Array.from(fragment.querySelectorAll<HTMLElement>('pre > code')).entries()) {
    if (!code.textContent?.trim()) continue;
    const pre = code.parentElement!;
    code.id = 'code-snippet-' + (index + 1);
    const figure = document.createElement('figure');
    figure.className = 'snippet';
    const bar = document.createElement('figcaption');
    bar.className = 'snippet-bar';
    const language = document.createElement('span');
    language.className = 'snippet-language';
    language.id = 'code-snippet-' + (index + 1) + '-label';
    const name = code.className.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1] ?? 'Code';
    language.textContent = name;
    const languageDetail = document.createElement('span');
    languageDetail.className = 'sr';
    languageDetail.textContent = ' snippet ' + (index + 1);
    language.append(languageDetail);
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
    detail.textContent = ' ' + name + ' snippet ' + (index + 1);
    button.append(detail);
    bar.append(language,status,button);
    figure.setAttribute('aria-labelledby', language.id);
    // Keyboard users scroll long lines with the arrow keys once the block can take focus.
    pre.tabIndex = 0;
    pre.setAttribute('role','region');
    pre.setAttribute('aria-labelledby', language.id);
    pre.before(figure);
    figure.append(bar,pre);
  }
  const tableNames = new Map<string, number>();
  for (const table of fragment.querySelectorAll('table')) {
    let label = doc.title;
    for (let node = table.previousElementSibling; node; node = node.previousElementSibling) {
      const text = headingText.get(node);
      if (text !== undefined) { label = text; break; }
    }
    const count = (tableNames.get(label) ?? 0) + 1;
    tableNames.set(label, count);
    const wrap = document.createElement('div'); wrap.className = 'table-scroll'; wrap.tabIndex = 0;
    wrap.setAttribute('role','region'); wrap.setAttribute('aria-label', label + ' table' + (count > 1 ? ' ' + count : ''));
    table.before(wrap); wrap.append(table);
    for (const [column, th] of Array.from(table.querySelectorAll('thead th')).entries()) {
      th.setAttribute('scope','col');
      table.style.setProperty('--label-' + (column + 1), cssString(th.textContent?.trim() ?? ''));
    }
  }
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (permalinks.has(link)) continue;
    const href = link.getAttribute('href') ?? '';
    const [url = '',...hash] = href.split('#');
    const destination = paths.get(pathFor(doc,url).toLowerCase());
    const target = hash.join('#');
    if (!url && target) link.href = docHref(doc.id,target).replace(/%25/g,'%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && destination) link.href = docHref(destination,target).replace(/%25/g,'%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && url) { link.href = repo + pathFor(doc,url) + (target ? '#'+target : ''); link.rel = 'noreferrer'; }
    else if (/^(https?:\/\/|mailto:)/i.test(href)) link.rel = 'noreferrer';
    else link.removeAttribute('href');
  }
  // Long pages: group content by h2 so sections well below the fold skip layout until scrolled near.
  if (doc.body.length > 30_000) {
    const sections: HTMLElement[] = [];
    let current: HTMLElement | null = null;
    for (const node of Array.from(fragment.childNodes)) {
      if (node instanceof Element && node.tagName === 'H2') {
        current = document.createElement('section');
        current.className = 'doc-section';
        sections.push(current);
        fragment.insertBefore(current, node);
      }
      if (current) current.append(node);
    }
    sections.forEach((section, index) => { if (index >= 2) section.classList.add('deferred'); });
  }
  return {fragment,headings};
}

type Row = { title: string; anchor?: string; text: string; doc: Doc; haystack: string };
let searchIndex: Row[] | null = null;
// Strip Markdown syntax so result excerpts read as prose.
function plainText(markdown: string) {
  return markdown
    .replace(/^\s*(`{3,}|~{3,}).*$/gm, '')
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, '')
    .replace(/^\s*>\s?\[![A-Z]+\]\s*/gim, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_]/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/^(\s*·\s*)+|(\s*·\s*)+$/gm, '');
}
// Built on first search rather than at module load.
function getSearchIndex() {
  return searchIndex ??= docs.flatMap(doc => {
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
        const title = (head[2] ?? '').replace(/[`*]/g,'').trim();
        const base = headingSlug(title) || 'section'; let anchor = base, n = 1;
        while (sections.some(s => s.anchor === anchor)) anchor = base + '-' + n++;
        sections.push({title,anchor,text:''});
      } else sections[sections.length-1]!.text += '\n'+line;
    }
    return sections.map(section => {
      const text = plainText(section.text).trim().replace(/\s+/g,' ');
      return {...section,text,doc,haystack:(doc.title+' '+section.title+' '+text).toLowerCase()};
    });
  });
}
function snippet(text:string, words:string[]) {
  const lower = text.toLowerCase();
  const term = words.find(word => lower.includes(word)) ?? words[0] ?? '';
  const index = Math.max(0,lower.indexOf(term));
  const start = Math.max(0,index-45);
  return (start ? '…' : '')+text.slice(start,start+150)+(text.length>start+150 ? '…':'');
}
function Highlight({text,words}:{text:string;words:string[]}) {
  if (!words.length) return <>{text}</>;
  const pattern = new RegExp('(' + words.map(escapeRegExp).join('|') + ')', 'gi');
  return <>{text.split(pattern).map((part,index)=>index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}
function Mark(){return <svg aria-hidden="true" viewBox="0 0 32 32" width="21" height="21" fill="none"><polygon points="16,4.5 28.5,11 16,17.5 3.5,11" fill="currentColor"/><polyline points="4.5,16.75 16,22.75 27.5,16.75" stroke="currentColor" strokeWidth="2.4" opacity=".88"/><polyline points="4.5,22 16,28 27.5,22" stroke="currentColor" strokeWidth="2.4" opacity=".52"/></svg>}
export default function App() {
  const [route,setRoute] = useState(currentRoute);
  const [query,setQuery] = useState('');
  const [active,setActive] = useState('');
  const [outlineOpen,setOutlineOpen] = useState(false);
  const [announced,setAnnounced] = useState('');
  const narrowNav = useMedia(NARROW_NAV);
  const narrowOutline = useMedia(NARROW_OUTLINE);
  const title = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const article = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const toc = useRef<HTMLElement>(null);
  const doc = docs.find(item=>item.id===route.id);
  const rendered = useMemo(()=>doc ? renderDoc(doc) : null,[doc]);
  // Search follows the input at lower priority so typing stays responsive on the full corpus.
  const deferredQuery = useDeferredValue(query);
  const words = useMemo(()=>deferredQuery.toLowerCase().trim().split(/\s+/).filter(Boolean),[deferredQuery]);
  const searching = words.length > 0;
  const matches = useMemo(()=>!searching ? [] : getSearchIndex().filter(row=>words.every(w=>row.haystack.includes(w))).map(row=>({row,score:words.reduce((n,w)=>n+(row.title.toLowerCase().includes(w)?4:0),0)+(row.anchor?0:1)})).sort((a,b)=>b.score-a.score),[words,searching]);
  const statusText = !searching ? '' : matches.length ? matches.length+' matching sections'+(matches.length>24?' · showing first 24':'') : 'No sections match. Try a broader term.';
  function closeMenu() {
    const element = menu.current;
    if (!element?.hasAttribute('popover')) return;
    try { if (element.matches(':popover-open')) element.hidePopover(); } catch { /* no popover support */ }
  }
  function select() { setQuery(''); setOutlineOpen(false); closeMenu(); }
  useEffect(()=>{
    const navigate = (fragment: string) => { setRoute(routeFor(fragment)); select(); };
    const onHash = () => navigate(window.location.hash.slice(1));
    const unsubscribe = fragmentBridge?.subscribe(navigate);
    const onKey = (e:KeyboardEvent)=>{if(e.key==='/'&&!composing(e)&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!(e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))){e.preventDefault();search.current?.focus();}};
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
    if(route.anchor){
      const target=document.getElementById(route.anchor);
      if(target&&article.current?.contains(target)){
        target.focus({preventScroll:true});
        target.scrollIntoView();
        // Deferred sections near the target render after the first scroll; settle on the heading again.
        requestAnimationFrame(()=>target.scrollIntoView());
        return;
      }
    }
    window.scrollTo(0,0);
    if (route.id !== 'home' || window.location.hash) title.current?.focus({preventScroll:true});
  },[route,rendered]);
  useEffect(()=>{
    document.title = searching ? 'Search: ' + deferredQuery.trim() + ' | ' + SITE_TITLE : doc ? doc.nav + ' | ' + SITE_TITLE : SITE_TITLE;
  },[doc,searching,deferredQuery]);
  // Debounce the screen-reader announcement so each keystroke does not interrupt the previous one.
  useEffect(()=>{
    const timer = window.setTimeout(()=>setAnnounced(statusText), 500);
    return ()=>window.clearTimeout(timer);
  },[statusText]);
  // Scrollspy: outline links use compound #doc/anchor routes, so :target-current cannot apply.
  useEffect(()=>{
    setActive('');
    const root = article.current;
    if (!rendered || searching || !root || !('IntersectionObserver' in window)) return;
    const targets = rendered.headings.map(heading=>document.getElementById(heading.id)).filter((el): el is HTMLElement => !!el && root.contains(el));
    if (!targets.length) return;
    const visible = new Set<Element>();
    const observer = new IntersectionObserver(entries=>{
      for (const entry of entries) { if (entry.isIntersecting) visible.add(entry.target); else visible.delete(entry.target); }
      let current = targets.find(target=>visible.has(target));
      if (!current) for (const target of targets) { if (target.getBoundingClientRect().top <= 1) current = target; else break; }
      setActive(current?.id ?? '');
    },{rootMargin:'0px 0px -60% 0px'});
    for (const target of targets) observer.observe(target);
    return ()=>observer.disconnect();
  },[rendered,searching]);
  useEffect(()=>{
    const nav = toc.current;
    if (!nav || !active || narrowOutline || nav.scrollHeight <= nav.clientHeight) return;
    const link = nav.querySelector<HTMLElement>('a[aria-current="true"]');
    if (!link) return;
    const top = link.offsetTop, bottom = top + link.offsetHeight;
    if (top < nav.scrollTop || bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = top - nav.clientHeight / 2;
  },[active,narrowOutline]);
  function followLink(event: React.MouseEvent<HTMLDivElement>) {
    if (!fragmentBridge || event.defaultPrevented || event.button !== 0 || event.metaKey ||
      event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const href = event.target.closest('a')?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    const fragment = href.slice(1);
    const target = routeFor(fragment);
    if (target.id === 'home' && fragment !== 'home') return;
    event.preventDefault();
    select();
    setRoute(target);
    fragmentBridge.set(fragment === 'home' ? '' : fragment);
  }
  function skipToContent(event: React.MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    (title.current ?? document.getElementById('main'))?.focus();
  }
  function onSearchKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && !composing(event.nativeEvent)) setQuery('');
  }
  return <div className="docs-app" onClick={followLink}><meta name="color-scheme" content="light dark"/><meta name="text-scale" content="scale"/><style>{css}</style>
    <a className="skip-link" href="#main" onClick={skipToContent}>Skip to content</a>
    <header className="mast"><div className="head-inner"><a href="#home" className="wordmark" onClick={select}><Mark/> Curio <span>/ docs</span></a><search className="search"><label htmlFor="docs-search"><span className="sr">Search the documentation</span><span aria-hidden="true">⌕</span></label><input id="docs-search" ref={search} type="search" value={query} onChange={event=>setQuery(event.target.value)} onKeyDown={onSearchKey} placeholder="Search docs…" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"/><button type="button" className="search-clear" hidden={!query} onClick={()=>{setQuery('');search.current?.focus();}} aria-label="Clear search"><span aria-hidden="true">×</span></button><kbd aria-hidden="true">/</kbd><p role="status" className="sr">{announced}</p></search><a className="build" href={commitUrl} rel="noreferrer">DOCS SNAPSHOT <b>{revision.slice(0,7)}</b></a></div></header>
    <div className="layout"><div className="rail"><button type="button" className="menu-button" popoverTarget="site-menu" aria-controls="site-menu"><span aria-hidden="true">☰</span> Browse documentation</button><div id="site-menu" className="index" ref={menu} {...(narrowNav ? {popover:'auto' as const} : {})}><Navigation id={route.id} onSelect={select}/></div></div>
      <main id="main" tabIndex={-1}>
        {searching ? <section className="results"><p className="eyebrow">DOCUMENTATION / SEARCH</p><h1 ref={title} tabIndex={-1}>Search results</h1><p className="muted" aria-hidden="true">{statusText}</p><ol role="list">{matches.slice(0,24).map(({row})=><li key={row.doc.id+'/'+(row.anchor??'')}><a href={docHref(row.doc.id,row.anchor)} onClick={select}><Highlight text={row.title} words={words}/></a><span className="eyebrow">{row.doc.group} / {row.doc.title}</span><p><Highlight text={snippet(row.text||row.doc.summary,words)} words={words}/></p></li>)}</ol></section> : !doc ? <>
          <section className="hero"><div className="panel-top"><span>CURIO / DOCUMENTATION</span><span>REPOSITORY SNAPSHOT</span></div><div className="hero-grid"><div className="hero-copy"><h1 ref={title} tabIndex={-1}>Curio documentation</h1><p>Learn how to publish, review, and share artifacts. Connect an AI agent, build a live dashboard, or run Curio for your team.</p><a className="primary" href="#quickstart">Start here <span aria-hidden="true">↗</span></a></div><div className="diagram" aria-hidden="true"><div className="diagram-card"><p><Mark/> CURIO / ARTIFACT</p><strong>rollout-plan.md</strong><span>01&nbsp; Publish</span><span>02&nbsp; Review</span><span>03&nbsp; Hand off</span><footer>VERSIONED <b>v3</b></footer></div></div></div></section>
          <ul className="cards" role="list">{cards.map(([n,name,summary,id])=><li key={id}><article className="card"><p className="eyebrow">{n} / GUIDE</p><span className="arrow" aria-hidden="true">↗</span><h2><a href={docHref(id)}>{name}</a></h2><p>{summary}</p></article></li>)}</ul>
          <footer className="page-foot"><span>Source: Curio repository</span><span>{docs.length} documents · {revision.slice(0,7)}</span></footer>
        </> : <article className="page-grid">
          <header className="doc-head"><p className="eyebrow">DOCUMENTATION / {doc.group}</p><h1 ref={title} tabIndex={-1}>{doc.title}</h1>{doc.summary && <p className="lead">{doc.summary}</p>}{doc.id === 'spec' && <p className="archive">Product specification. Requirements and phase labels describe intended behavior; availability varies by release and deployment.</p>}</header>
          <Outline doc={doc} headings={rendered?.headings??[]} active={active} collapsed={narrowOutline} open={outlineOpen} onToggle={()=>setOutlineOpen(open=>!open)} onSelect={select} navRef={toc}/>
          <div className="doc-body">
            <div className="prose" ref={article}/>
            <footer className="page-foot"><span>Source: {doc.path || 'Getting started overview'}</span><a href="#home">Documentation home ↑</a></footer>
          </div>
        </article>}
      </main>
    </div>
  </div>;
}
function Navigation({id,onSelect}:{id:string;onSelect:()=>void}){
  return <nav aria-label="Documentation"><ul role="list">
    <li><a href="#home" aria-current={id==='home'?'page':undefined} onClick={onSelect}>Documentation home</a></li>
    {groups.map(group=>{const labelId='nav-group-'+headingSlug(group);return <li key={group}><span className="nav-group" id={labelId}>{group}</span><ul role="list" aria-labelledby={labelId}>{docs.filter(doc=>doc.group===group).map(doc=><li key={doc.id}><a href={docHref(doc.id)} aria-current={doc.id===id?'page':undefined} onClick={onSelect}>{doc.nav}</a></li>)}</ul></li>;})}
  </ul></nav>;
}
function Outline({doc,headings,active,collapsed,open,onToggle,onSelect,navRef}:{doc:Doc;headings:Heading[];active:string;collapsed:boolean;open:boolean;onToggle:()=>void;onSelect:()=>void;navRef:React.RefObject<HTMLElement | null>}){
  if (!headings.length) return null;
  return <nav className="toc" aria-label="On this page" ref={navRef}>
    <button type="button" className="toc-toggle" aria-expanded={open} aria-controls="toc-list" onClick={onToggle}>On this page</button>
    <p className="eyebrow" aria-hidden="true">ON THIS PAGE</p>
    <ol id="toc-list" role="list" hidden={collapsed && !open}>{headings.map(heading=><li key={heading.id}><a className={heading.level===3?'subheading':undefined} href={docHref(doc.id,heading.id)} aria-current={active===heading.id?'true':undefined} onClick={onSelect}>{heading.text}</a></li>)}</ol>
  </nav>;
}
