import React, { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Blocks,
  BookOpen,
  Bot,
  ChevronRight,
  Contrast,
  GitCommitHorizontal,
  Layers,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Rocket,
  Search,
  Server,
  Sparkles,
  Sun,
  X,
  type LucideIcon,
} from 'lucide-react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { docs, revision } from './docs';
import { css } from './styles';

type Doc = typeof docs[number];
type Heading = { id: string; text: string; level: number };
type ThemePreference = 'system' | 'light' | 'dark' | 'high-contrast';

const groups = [...new Set(docs.map(doc => doc.group))];
const paths = new Map(docs.map(doc => [doc.path.toLowerCase(), doc.id]));
paths.set('skills/curio/skill.md', 'mcp-reference');

const cards: { num: string; name: string; summary: string; id: string; Icon: LucideIcon }[] = [
  { num: '01', name: 'Start here', summary: 'Create, edit, and share your first artifact.', id: 'quickstart', Icon: Rocket },
  { num: '02', name: 'Learn the concepts', summary: 'Artifacts, versions, grants, proposals, scopes, and the sandbox.', id: 'concepts', Icon: Blocks },
  { num: '03', name: 'Connect an agent', summary: 'Set up Curio with your MCP client and choose the right scopes.', id: 'agents', Icon: Bot },
  { num: '04', name: 'Build a live artifact', summary: 'Keep a dashboard up to date without reloading it.', id: 'live-artifacts', Icon: Activity },
  { num: '05', name: 'Deploy Curio', summary: 'Pick a deployment and configure sign-in and rendering.', id: 'deployment', Icon: Server },
  { num: '06', name: 'Explore use cases', summary: 'See what teams can publish and maintain in Curio.', id: 'use-cases', Icon: Sparkles },
];

const repo = 'https://github.com/zazathomas/curio/blob/' + revision + '/';
const commitUrl = 'https://github.com/zazathomas/curio/commit/' + revision;
const SITE_TITLE = 'Curio Documentation';
const THEME_STORAGE_KEY = 'curio-docs:theme';
const NARROW_NAV = '(max-width: 56.25rem)';
const NARROW_OUTLINE = '(max-width: 74rem)';
const SVG_NS = 'http://www.w3.org/2000/svg';

const THEME_OPTIONS: { value: ThemePreference; label: string; Icon: LucideIcon }[] = [
  { value: 'system', label: 'System', Icon: Monitor },
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'high-contrast', label: 'High contrast', Icon: Contrast },
];

const LANG_ALIASES: Record<string, string> = {
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  html: 'xml',
  svg: 'xml',
  md: 'markdown',
};

type HljsModule = {
  getLanguage(name: string): object | undefined;
  highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
};
function isHljsModule(value: unknown): value is HljsModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { getLanguage?: unknown }).getLanguage === 'function' &&
    typeof (value as { highlight?: unknown }).highlight === 'function'
  );
}
let hljsLoader: Promise<HljsModule | null> | null = null;
function loadHljs(): Promise<HljsModule | null> {
  return hljsLoader ??= import('highlight.js')
    .then(mod => {
      const candidate = (mod as { default?: unknown }).default ?? mod;
      return isHljsModule(candidate) ? candidate : null;
    })
    .catch(() => null);
}

// Heading permalink icon, built from static author-controlled values (never user content).
function linkIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attributes: [string, string][] = [
    ['aria-hidden', 'true'],
    ['viewBox', '0 0 16 16'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke-width', '1.8'],
    ['stroke-linecap', 'round'],
  ];
  for (const [name, value] of attributes) svg.setAttribute(name, value);
  for (const d of [
    'M6.6 9.4a2.8 2.8 0 0 0 4 0l2.2-2.2a2.8 2.8 0 0 0-4-4l-1.1 1.1',
    'M9.4 6.6a2.8 2.8 0 0 0-4 0L3.2 8.8a2.8 2.8 0 0 0 4 4l1.1-1.1',
  ]) {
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

function readStoredTheme(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'high-contrast') return raw;
  } catch {
    /* Sandboxed opaque-origin iframe: storage is unavailable, keep session state. */
  }
  return 'system';
}

function writeStoredTheme(pref: ThemePreference) {
  try {
    if (pref === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    /* Sandboxed opaque-origin iframe: theme still applies to the live document. */
  }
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
    if (prior instanceof HTMLElement) prior.focus({ preventScroll: true });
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
  const fragment = DOMPurify.sanitize(marked.parse(doc.body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''), { async: false }), {
    ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'a', 'span', 'table', 'thead', 'tbody', 'th', 'td', 'tr', 'blockquote', 'hr', 'br', 'details', 'summary', 'del', 'kbd'],
    ALLOWED_ATTR: ['href', 'title', 'class', 'start'],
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
    if (level <= 3) headings.push({ id, text, level });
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
    status.setAttribute('role', 'status');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'snippet-copy';
    button.setAttribute('command', '--copy-snippet');
    button.setAttribute('commandfor', code.id);
    button.textContent = 'Copy';
    const detail = document.createElement('span');
    detail.className = 'sr';
    detail.textContent = ' ' + name + ' snippet ' + (index + 1);
    button.append(detail);
    bar.append(language, status, button);
    figure.setAttribute('aria-labelledby', language.id);
    // Keyboard users scroll long lines with the arrow keys once the block can take focus.
    pre.tabIndex = 0;
    pre.setAttribute('role', 'region');
    pre.setAttribute('aria-labelledby', language.id);
    pre.before(figure);
    figure.append(bar, pre);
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
    const wrap = document.createElement('div');
    wrap.className = 'table-scroll curio-scroll';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', label + ' table' + (count > 1 ? ' ' + count : ''));
    table.before(wrap);
    wrap.append(table);
    for (const [column, th] of Array.from(table.querySelectorAll('thead th')).entries()) {
      th.setAttribute('scope', 'col');
      table.style.setProperty('--label-' + (column + 1), cssString(th.textContent?.trim() ?? ''));
    }
  }
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (permalinks.has(link)) continue;
    const href = link.getAttribute('href') ?? '';
    const [url = '', ...hash] = href.split('#');
    const destination = paths.get(pathFor(doc, url).toLowerCase());
    const target = hash.join('#');
    if (!url && target) link.href = docHref(doc.id, target).replace(/%25/g, '%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && destination) link.href = docHref(destination, target).replace(/%25/g, '%');
    else if (!/^(?:[\w+.-]+:|\/\/)/.test(url) && url) { link.href = repo + pathFor(doc, url) + (target ? '#' + target : ''); link.rel = 'noreferrer'; }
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
  return { fragment, headings };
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
    const sections: { title: string; anchor?: string; text: string }[] = [{ title: doc.title, text: doc.summary }];
    let fence = '', inIntro = true;
    for (const line of doc.body.split('\n')) {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker && !fence) fence = marker;
      else if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      const head = !fence && /^(#{1,6})\s+(.+)/.exec(line);
      if (head) {
        if (inIntro && head[1] === '#') { inIntro = false; continue; }
        inIntro = false;
        const title = (head[2] ?? '').replace(/[`*]/g, '').trim();
        const base = headingSlug(title) || 'section';
        let anchor = base, n = 1;
        while (sections.some(s => s.anchor === anchor)) anchor = base + '-' + n++;
        sections.push({ title, anchor, text: '' });
      } else sections[sections.length - 1]!.text += '\n' + line;
    }
    return sections.map(section => {
      const text = plainText(section.text).trim().replace(/\s+/g, ' ');
      return { ...section, text, doc, haystack: (doc.title + ' ' + section.title + ' ' + text).toLowerCase() };
    });
  });
}

function snippet(text: string, words: string[]) {
  const lower = text.toLowerCase();
  const term = words.find(word => lower.includes(word)) ?? words[0] ?? '';
  const index = Math.max(0, lower.indexOf(term));
  const start = Math.max(0, index - 45);
  return (start ? '…' : '') + text.slice(start, start + 160) + (text.length > start + 160 ? '…' : '');
}

function Highlight({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>;
  const pattern = new RegExp('(' + words.map(escapeRegExp).join('|') + ')', 'gi');
  return <>{text.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}

function BrandMark({ onSelect }: { onSelect: () => void }) {
  return (
    <a href="#home" className="brand" onClick={onSelect} aria-label="Curio documentation home">
      <span className="brand-tile" aria-hidden="true">
        <Layers strokeWidth={2} />
      </span>
      <span className="brand-word">curio</span>
      <span className="brand-tag">/ docs</span>
    </a>
  );
}

function ThemeSwitcher({
  pref,
  systemDark,
  onChange,
}: {
  pref: ThemePreference;
  systemDark: boolean;
  onChange: (next: ThemePreference) => void;
}) {
  const modeLabel = pref === 'system'
    ? `System · ${systemDark ? 'Dark' : 'Light'}`
    : pref === 'high-contrast'
      ? 'High contrast'
      : pref === 'dark'
        ? 'Dark'
        : 'Light';
  return (
    <div className="theme-block">
      <div className="theme-block-head">
        <span className="eyebrow">Theme</span>
        <span className="theme-mode-label">{modeLabel}</span>
      </div>
      <div className="segmented" role="group" aria-label="Color theme">
        {THEME_OPTIONS.map(({ value, label, Icon }) => {
          const fullLabel = value === 'system' ? `System (currently ${systemDark ? 'dark' : 'light'})` : label;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={pref === value}
              aria-label={fullLabel}
              title={fullLabel}
              onClick={() => onChange(value)}
            >
              <Icon aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function useThemePreference() {
  const [themePref, setThemePref] = useState<ThemePreference>(readStoredTheme);
  const systemDark = useMedia('(prefers-color-scheme: dark)');

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (themePref === 'system') root.removeAttribute('data-theme');
    else root.dataset.theme = themePref;
    writeStoredTheme(themePref);
  }, [themePref]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) setThemePref(readStoredTheme());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemePref(current => {
      const order: ThemePreference[] = ['system', 'light', 'dark', 'high-contrast'];
      return order[(order.indexOf(current) + 1) % order.length] ?? 'system';
    });
  }, []);

  const metaColorScheme = themePref === 'dark' ? 'dark' : themePref === 'light' || themePref === 'high-contrast' ? 'light' : 'light dark';
  return { themePref, setThemePref, systemDark, cycleTheme, metaColorScheme };
}

function useMobileDrawer(enabled: boolean) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const openDrawer = useCallback(async () => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer || !scroller || drawer.open) return;
    drawer.showModal();
    if (!CSS.supports('scroll-initial-target', 'nearest')) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'instant' as ScrollBehavior });
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
    scroller.scrollTo({ left: 0, behavior: 'auto' });
  }, []);

  const closeDrawer = useCallback(() => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer?.open || !scroller) return;
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'auto' });
  }, []);

  useEffect(() => {
    if (!enabled) {
      if (drawerRef.current?.open) drawerRef.current.close();
      setDrawerOpen(false);
      return;
    }
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!drawer || !scroller || !sheet) return;

    const visibleThreshold = Math.min(0.05, 1 / Math.max(window.innerWidth, 1));
    const observer = new IntersectionObserver(
      entries => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        if (entry.intersectionRatio < visibleThreshold) {
          if (drawer.open) drawer.close();
          setDrawerOpen(false);
        } else if (entry.intersectionRatio >= 0.99) {
          setDrawerOpen(true);
        }
      },
      { root: drawer, threshold: [visibleThreshold, 1] },
    );
    observer.observe(sheet);

    const onBackdropClick = (event: MouseEvent) => {
      if (!sheet.contains(event.target as Node)) closeDrawer();
    };
    const onCancel = (event: Event) => {
      if (event.cancelable) {
        event.preventDefault();
        closeDrawer();
      }
    };
    const onClose = () => setDrawerOpen(false);

    let onScroll: (() => void) | null = null;
    if (!CSS.supports('animation-timeline: scroll()')) {
      onScroll = () => {
        const width = sheet.offsetWidth || 1;
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / width));
        drawer.style.setProperty('--drawer-backdrop', String(ratio));
      };
      scroller.addEventListener('scroll', onScroll, { passive: true });
    }

    drawer.addEventListener('click', onBackdropClick);
    drawer.addEventListener('cancel', onCancel);
    drawer.addEventListener('close', onClose);
    return () => {
      observer.disconnect();
      drawer.removeEventListener('click', onBackdropClick);
      drawer.removeEventListener('cancel', onCancel);
      drawer.removeEventListener('close', onClose);
      if (onScroll) scroller.removeEventListener('scroll', onScroll);
    };
  }, [enabled, closeDrawer]);

  return { drawerOpen, drawerRef, scrollerRef, sheetRef, openDrawer, closeDrawer };
}

function HomeView({ titleRef }: { titleRef: React.RefObject<HTMLHeadingElement | null> }) {
  return (
    <>
      <section className="hero">
        <div className="hero-top">
          <span>CURIO / DOCUMENTATION</span>
          <span className="hero-top-meta">{docs.length} DOCUMENTS · {revision.slice(0, 7)}</span>
        </div>
        <div className="hero-grid">
          <div className="hero-copy">
            <span className="status-pill">
              <BookOpen aria-hidden="true" />
              Guides &amp; Reference
            </span>
            <h1 ref={titleRef} tabIndex={-1}>Curio documentation</h1>
            <p className="hero-lead">
              Learn how to publish, review, and share artifacts. Connect an AI agent, build a live dashboard, or run Curio for your team.
            </p>
            <div className="hero-actions">
              <a className="btn btn-primary" href="#quickstart">
                Start here
                <ArrowUpRight aria-hidden="true" />
              </a>
              <a className="btn btn-soft" href="#agents">Connect an agent</a>
            </div>
          </div>

          <div className="hero-stage" aria-hidden="true">
            <div className="preview-card">
              <div className="preview-bar">
                <span className="preview-tile"><Layers strokeWidth={2.2} /></span>
                <span className="preview-name">rollout-plan.md</span>
                <span className="preview-ver">v3</span>
                <span className="status-pill status-pill--success">Live</span>
              </div>
              <ul className="preview-steps">
                <li>
                  <span className="preview-step-num">01</span>
                  <span className="preview-step-title">Publish</span>
                  <span className="preview-step-sub">curio_create</span>
                </li>
                <li>
                  <span className="preview-step-num">02</span>
                  <span className="preview-step-title">Review</span>
                  <span className="preview-step-sub">proposals</span>
                </li>
                <li>
                  <span className="preview-step-num">03</span>
                  <span className="preview-step-title">Hand off</span>
                  <span className="preview-step-sub">scoped link</span>
                </li>
              </ul>
              <div className="preview-foot">
                <span>sandboxed</span>
                <span>versioned</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="section-topline">
        <div className="section-topline-meta">
          <span className="eyebrow">Core guides</span>
          <span className="section-count">6 starting points</span>
        </div>
        <a className="section-link" href="#spec">
          Product specification
          <ArrowRight aria-hidden="true" />
        </a>
      </div>

      <ul className="cards" role="list">
        {cards.map(({ num, name, summary, id, Icon }) => (
          <li key={id}>
            <article className="card">
              <div className="card-head">
                <span className="card-icon" aria-hidden="true"><Icon /></span>
                <span className="card-num">{num}</span>
                <span className="card-arrow" aria-hidden="true"><ArrowUpRight /></span>
              </div>
              <h2><a href={docHref(id)}>{name}</a></h2>
              <p>{summary}</p>
            </article>
          </li>
        ))}
      </ul>

      <footer className="page-foot">
        <span>Source: Curio repository</span>
        <span>{docs.length} documents · <a href={commitUrl} rel="noreferrer">{revision.slice(0, 7)}</a></span>
      </footer>
    </>
  );
}

function SearchResults({
  titleRef,
  query,
  words,
  matches,
  statusText,
  onSelect,
  onClear,
}: {
  titleRef: React.RefObject<HTMLHeadingElement | null>;
  query: string;
  words: string[];
  matches: { row: Row; score: number }[];
  statusText: string;
  onSelect: () => void;
  onClear: () => void;
}) {
  return (
    <section className="results">
      <div className="results-head">
        <div>
          <p className="eyebrow">Documentation / Search</p>
          <h1 ref={titleRef} tabIndex={-1}>Search results</h1>
        </div>
        <span className="section-count" aria-hidden="true">{statusText}</span>
      </div>

      {matches.length ? (
        <ol className="results-list" role="list">
          {matches.slice(0, 24).map(({ row }) => (
            <li key={row.doc.id + '/' + (row.anchor ?? '')} className="result-card">
              <a className="result-title" href={docHref(row.doc.id, row.anchor)} onClick={onSelect}>
                <Highlight text={row.title} words={words} />
              </a>
              <span className="eyebrow">{row.doc.group} / {row.doc.title}</span>
              <p><Highlight text={snippet(row.text || row.doc.summary, words)} words={words} /></p>
            </li>
          ))}
        </ol>
      ) : (
        <div className="empty-state">
          <span className="empty-icon" aria-hidden="true"><Search size={18} /></span>
          <h2>No matching sections</h2>
          <p>No documents matched “{query.trim()}”. Try a shorter keyword or browse the guides in the sidebar.</p>
          <button type="button" className="btn btn-soft" onClick={onClear}>Clear search</button>
        </div>
      )}
    </section>
  );
}

export default function App() {
  const [route, setRoute] = useState(currentRoute);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [announced, setAnnounced] = useState('');

  const { themePref, setThemePref, systemDark, cycleTheme, metaColorScheme } = useThemePreference();
  const narrowNav = useMedia(NARROW_NAV);
  const narrowOutline = useMedia(NARROW_OUTLINE);
  const { drawerOpen, drawerRef, scrollerRef, sheetRef, openDrawer, closeDrawer } = useMobileDrawer(narrowNav);

  const title = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const article = useRef<HTMLDivElement>(null);
  const toc = useRef<HTMLElement>(null);

  const docIndex = docs.findIndex(item => item.id === route.id);
  const doc = docIndex >= 0 ? docs[docIndex] : undefined;
  const prevDoc = docIndex > 0 ? docs[docIndex - 1] : undefined;
  const nextDoc = docIndex >= 0 && docIndex < docs.length - 1 ? docs[docIndex + 1] : undefined;

  const rendered = useMemo(() => (doc ? renderDoc(doc) : null), [doc]);
  const deferredQuery = useDeferredValue(query);
  const words = useMemo(() => deferredQuery.toLowerCase().trim().split(/\s+/).filter(Boolean), [deferredQuery]);
  const searching = words.length > 0;
  const matches = useMemo(
    () =>
      !searching
        ? []
        : getSearchIndex()
            .filter(row => words.every(w => row.haystack.includes(w)))
            .map(row => ({
              row,
              score: words.reduce((n, w) => n + (row.title.toLowerCase().includes(w) ? 4 : 0), 0) + (row.anchor ? 0 : 1),
            }))
            .sort((a, b) => b.score - a.score),
    [words, searching],
  );
  const statusText = !searching
    ? ''
    : matches.length
      ? matches.length + ' matching section' + (matches.length === 1 ? '' : 's') + (matches.length > 24 ? ' · showing first 24' : '')
      : 'No sections match. Try a broader term.';

  const select = useCallback(() => {
    setQuery('');
    setOutlineOpen(false);
    closeDrawer();
  }, [closeDrawer]);

  useEffect(() => {
    const navigate = (fragment: string) => { setRoute(routeFor(fragment)); select(); };
    const onHash = () => navigate(window.location.hash.slice(1));
    const unsubscribe = fragmentBridge?.subscribe(navigate);
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !composing(e) &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !(e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))
      ) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    const supportsCommands = 'CommandEvent' in window && 'commandForElement' in HTMLButtonElement.prototype;
    const onCommand = (event: Event) => {
      const command = event as Event & { command?: string; source?: Element };
      if (
        command.command === '--copy-snippet' &&
        command.source instanceof HTMLButtonElement &&
        event.target instanceof HTMLElement &&
        article.current?.contains(command.source) &&
        article.current.contains(event.target)
      ) {
        void copyCode(command.source, event.target);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>('button.snippet-copy');
      if (!button || !article.current?.contains(button)) return;
      const code = document.getElementById(button.getAttribute('commandfor') ?? '');
      if (code && article.current.contains(code)) void copyCode(button, code);
    };
    if (supportsCommands) document.addEventListener('command', onCommand, true);
    else document.addEventListener('click', onClick);
    window.addEventListener('hashchange', onHash);
    window.addEventListener('keydown', onKey);
    return () => {
      unsubscribe?.();
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('command', onCommand, true);
      document.removeEventListener('click', onClick);
    };
  }, [select]);

  // Mount sanitized prose and progressively apply vendored highlight.js syntax colors.
  useEffect(() => {
    const root = article.current;
    if (!root) return;
    root.replaceChildren(...(rendered ? [rendered.fragment.cloneNode(true)] : []));
    if (!rendered || searching) return;
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code'));
    if (!blocks.length) return;
    let cancelled = false;
    void loadHljs().then(hljs => {
      if (cancelled || !hljs) return;
      for (const code of blocks) {
        const raw = code.textContent ?? '';
        const declared = code.className.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1]?.toLowerCase() ?? '';
        const lang = LANG_ALIASES[declared] ?? declared;
        if (!raw || !lang || !hljs.getLanguage(lang)) continue;
        try {
          const highlighted = hljs.highlight(raw, { language: lang, ignoreIllegals: true });
          const clean = DOMPurify.sanitize(highlighted.value, {
            ALLOWED_TAGS: ['span'],
            ALLOWED_ATTR: ['class'],
            RETURN_DOM_FRAGMENT: true,
          });
          code.replaceChildren(clean);
        } catch {
          /* Keep plain text code block if highlighting fails for an unusual snippet. */
        }
      }
    });
    return () => { cancelled = true; };
  }, [rendered, searching]);

  useEffect(() => {
    if (query.trim()) return;
    if (route.anchor) {
      const target = document.getElementById(route.anchor);
      if (target && article.current?.contains(target)) {
        target.focus({ preventScroll: true });
        target.scrollIntoView();
        // Deferred sections near the target render after the first scroll; settle on the heading again.
        requestAnimationFrame(() => target.scrollIntoView());
        return;
      }
    }
    window.scrollTo(0, 0);
    if (route.id !== 'home' || window.location.hash) title.current?.focus({ preventScroll: true });
  }, [route, rendered]);

  useEffect(() => {
    document.title = searching
      ? 'Search: ' + deferredQuery.trim() + ' | ' + SITE_TITLE
      : doc
        ? doc.nav + ' | ' + SITE_TITLE
        : SITE_TITLE;
  }, [doc, searching, deferredQuery]);

  // Debounce the screen-reader announcement so each keystroke does not interrupt the previous one.
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounced(statusText), 500);
    return () => window.clearTimeout(timer);
  }, [statusText]);

  // Scrollspy: outline links use compound #doc/anchor routes, so :target-current cannot apply.
  useEffect(() => {
    setActive('');
    const root = article.current;
    if (!rendered || searching || !root || !('IntersectionObserver' in window)) return;
    const targets = rendered.headings
      .map(heading => document.getElementById(heading.id))
      .filter((el): el is HTMLElement => !!el && root.contains(el));
    if (!targets.length) return;
    const visible = new Set<Element>();
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target);
          else visible.delete(entry.target);
        }
        let current = targets.find(target => visible.has(target));
        if (!current) {
          for (const target of targets) {
            if (target.getBoundingClientRect().top <= 1) current = target;
            else break;
          }
        }
        setActive(current?.id ?? '');
      },
      { rootMargin: '0px 0px -60% 0px' },
    );
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [rendered, searching]);

  useEffect(() => {
    const nav = toc.current;
    if (!nav || !active || narrowOutline || nav.scrollHeight <= nav.clientHeight) return;
    const link = nav.querySelector<HTMLElement>('a[aria-current="true"]');
    if (!link) return;
    const top = link.offsetTop, bottom = top + link.offsetHeight;
    if (top < nav.scrollTop || bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = top - nav.clientHeight / 2;
  }, [active, narrowOutline]);

  function followLink(event: React.MouseEvent<HTMLDivElement>) {
    if (
      !fragmentBridge ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      !(event.target instanceof Element)
    ) return;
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

  const ActiveThemeIcon = themePref === 'system' ? Monitor : themePref === 'dark' ? Moon : themePref === 'high-contrast' ? Contrast : Sun;
  const activeThemeLabel = themePref === 'system'
    ? `Theme: System (${systemDark ? 'dark' : 'light'}). Click to switch.`
    : `Theme: ${themePref === 'high-contrast' ? 'High contrast' : themePref}. Click to switch.`;

  return (
    <div className="docs-app" onClick={followLink}>
      <meta name="color-scheme" content={metaColorScheme} />
      <meta name="text-scale" content="scale" />
      <style>{css}</style>
      <a className="skip-link" href="#main" onClick={skipToContent}>Skip to content</a>

      <div className="shell">
        {/* Compact mobile bar (< 900px), matching Curio's responsive Layout.tsx */}
        <header className="mobile-bar">
          <BrandMark onSelect={select} />
          <div className="mobile-bar-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label={activeThemeLabel}
              title={activeThemeLabel}
              onClick={cycleTheme}
            >
              <ActiveThemeIcon aria-hidden="true" />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label="Open documentation navigation"
              aria-expanded={drawerOpen}
              aria-controls="mobile-nav-drawer"
              onClick={() => void openDrawer()}
            >
              <Menu aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Full-height desktop navigation rail (>= 900px), matching Curio's Refined rail */}
        {!narrowNav && (
          <aside className="rail" data-collapsed={railCollapsed || undefined}>
            <div className="rail-head">
              <BrandMark onSelect={select} />
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-expanded={!railCollapsed}
                aria-label={railCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                title={railCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                onClick={() => setRailCollapsed(c => !c)}
              >
                {railCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
              </button>
            </div>

            <div className="rail-scroll curio-scroll rail-body-expanded">
              <Navigation id={route.id} onSelect={select} />
            </div>

            <div className="rail-collapsed-nav">
              <a
                href="#home"
                className="btn btn-ghost btn-icon"
                aria-label="Documentation home"
                aria-current={route.id === 'home' ? 'page' : undefined}
                title="Documentation home"
                onClick={select}
              >
                <BookOpen aria-hidden="true" />
              </a>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="Focus search"
                title="Search docs (/)"
                onClick={() => search.current?.focus()}
              >
                <Search aria-hidden="true" />
              </button>
            </div>

            <div className="rail-foot rail-foot-expanded">
              <ThemeSwitcher pref={themePref} systemDark={systemDark} onChange={setThemePref} />
              <a className="build-link" href={commitUrl} rel="noreferrer" title="View repository commit on GitHub">
                <span className="build-link-left">
                  <GitCommitHorizontal aria-hidden="true" />
                  <span>Snapshot</span>
                </span>
                <span className="build-sha">{revision.slice(0, 7)}</span>
              </a>
            </div>

            <div className="rail-collapsed-foot">
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label={activeThemeLabel}
                title={activeThemeLabel}
                onClick={cycleTheme}
              >
                <ActiveThemeIcon aria-hidden="true" />
              </button>
            </div>
          </aside>
        )}

        {/* Mobile swipeable <dialog> navigation drawer (< 900px) */}
        {narrowNav && (
          <dialog ref={drawerRef} id="mobile-nav-drawer" className="nav-drawer" aria-label="Documentation navigation">
            <div ref={scrollerRef} className="nav-drawer-scroller">
              <div ref={sheetRef} className="nav-drawer-sheet">
                <div className="nav-drawer-head">
                  <BrandMark onSelect={select} />
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    aria-label="Close documentation navigation"
                    autoFocus
                    onClick={closeDrawer}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
                <div className="rail-scroll curio-scroll">
                  <Navigation id={route.id} onSelect={select} />
                </div>
                <div className="rail-foot">
                  <ThemeSwitcher pref={themePref} systemDark={systemDark} onChange={setThemePref} />
                  <a className="build-link" href={commitUrl} rel="noreferrer">
                    <span className="build-link-left">
                      <GitCommitHorizontal aria-hidden="true" />
                      <span>Snapshot</span>
                    </span>
                    <span className="build-sha">{revision.slice(0, 7)}</span>
                  </a>
                </div>
              </div>
            </div>
          </dialog>
        )}

        <div className="stage">
          <main id="main" tabIndex={-1} className="main-stage">
            {/* Refined crumb + finder header bar */}
            <div className="stage-bar">
              <nav className="crumb" aria-label="Breadcrumb">
                <span>curio</span>
                <span className="crumb-sep" aria-hidden="true">/</span>
                {searching || doc ? (
                  <>
                    <a href="#home" onClick={select}>documentation</a>
                    <span className="crumb-sep" aria-hidden="true">/</span>
                    <span aria-current="page">{searching ? 'search' : doc!.group.toLowerCase()}</span>
                  </>
                ) : (
                  <span aria-current="page">documentation</span>
                )}
              </nav>

              <search className="finder">
                <label htmlFor="docs-search">
                  <span className="sr">Search the documentation</span>
                  <Search aria-hidden="true" />
                </label>
                <input
                  id="docs-search"
                  ref={search}
                  type="search"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  onKeyDown={onSearchKey}
                  placeholder="Search docs…"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                />
                <button
                  type="button"
                  className="finder-clear"
                  hidden={!query}
                  onClick={() => { setQuery(''); search.current?.focus(); }}
                  aria-label="Clear search"
                >
                  <X aria-hidden="true" />
                </button>
                <kbd className="curio-kbd" aria-hidden="true">/</kbd>
                <p role="status" className="sr">{announced}</p>
              </search>
            </div>

            {searching ? (
              <SearchResults
                titleRef={title}
                query={deferredQuery}
                words={words}
                matches={matches}
                statusText={statusText}
                onSelect={select}
                onClear={() => { setQuery(''); search.current?.focus(); }}
              />
            ) : !doc ? (
              <HomeView titleRef={title} />
            ) : (
              <article className="page-grid">
                <header className="doc-head">
                  <p className="eyebrow">Documentation / {doc.group}</p>
                  <h1 ref={title} tabIndex={-1}>{doc.title}</h1>
                  {doc.summary && <p className="lead">{doc.summary}</p>}
                  {doc.id === 'spec' && (
                    <p className="archive">
                      Product specification. Requirements and phase labels describe intended behavior; availability varies by release and deployment.
                    </p>
                  )}
                </header>

                <Outline
                  doc={doc}
                  headings={rendered?.headings ?? []}
                  active={active}
                  collapsed={narrowOutline}
                  open={outlineOpen}
                  onToggle={() => setOutlineOpen(open => !open)}
                  onSelect={select}
                  navRef={toc}
                />

                <div className="doc-body">
                  <div className="prose" ref={article} />

                  {(prevDoc || nextDoc) && (
                    <nav className="pager" aria-label="Document pagination">
                      {prevDoc && (
                        <a className="pager-card" href={docHref(prevDoc.id)} onClick={select}>
                          <span className="pager-label"><ArrowLeft aria-hidden="true" /> Previous</span>
                          <span className="pager-title">{prevDoc.nav}</span>
                        </a>
                      )}
                      {nextDoc && (
                        <a className="pager-card pager-card--next" href={docHref(nextDoc.id)} onClick={select}>
                          <span className="pager-label">Next <ArrowRight aria-hidden="true" /></span>
                          <span className="pager-title">{nextDoc.nav}</span>
                        </a>
                      )}
                    </nav>
                  )}

                  <footer className="page-foot">
                    <span>Source: {doc.path || 'Getting started overview'}</span>
                    <a href="#home" onClick={select}>
                      Documentation home <ArrowUp size={12} style={{ verticalAlign: '-1px' }} aria-hidden="true" />
                    </a>
                  </footer>
                </div>
              </article>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}

function Navigation({ id, onSelect }: { id: string; onSelect: () => void }) {
  return (
    <nav className="rail-nav" aria-label="Documentation">
      <ul role="list">
        <li>
          <a href="#home" aria-current={id === 'home' ? 'page' : undefined} onClick={onSelect}>
            <BookOpen aria-hidden="true" />
            <span>Documentation home</span>
          </a>
        </li>
        {groups.map(group => {
          const labelId = 'nav-group-' + headingSlug(group);
          return (
            <li key={group} className="rail-nav-group">
              <span className="eyebrow" id={labelId}>{group}</span>
              <ul className="rail-nav-list" role="list" aria-labelledby={labelId}>
                {docs.filter(doc => doc.group === group).map(doc => (
                  <li key={doc.id}>
                    <a href={docHref(doc.id)} aria-current={doc.id === id ? 'page' : undefined} onClick={onSelect}>
                      <span>{doc.nav}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function Outline({
  doc,
  headings,
  active,
  collapsed,
  open,
  onToggle,
  onSelect,
  navRef,
}: {
  doc: Doc;
  headings: Heading[];
  active: string;
  collapsed: boolean;
  open: boolean;
  onToggle: () => void;
  onSelect: () => void;
  navRef: React.RefObject<HTMLElement | null>;
}) {
  if (!headings.length) return null;
  return (
    <nav className="toc curio-scroll" aria-label="On this page" ref={navRef}>
      <button
        type="button"
        className="toc-toggle"
        aria-expanded={open}
        aria-controls="toc-list"
        onClick={onToggle}
      >
        <span>On this page</span>
        <ChevronRight aria-hidden="true" />
      </button>
      <p className="eyebrow" aria-hidden="true">On this page</p>
      <ol id="toc-list" role="list" hidden={collapsed && !open}>
        {headings.map(heading => (
          <li key={heading.id}>
            <a
              className={heading.level === 3 ? 'subheading' : undefined}
              href={docHref(doc.id, heading.id)}
              aria-current={active === heading.id ? 'true' : undefined}
              onClick={onSelect}
            >
              {heading.text}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
