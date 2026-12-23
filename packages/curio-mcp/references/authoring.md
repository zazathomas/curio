# Types, Visual Craft, and Offline Libraries

## Choose the right MIME type

| Use case | MIME type | Notes |
| --- | --- | --- |
| Interactive dashboard, app, prototype, calculator | `application/vnd.curio.react` | TSX (`content` or `files` with `App.tsx`); must `export default`. |
| Bespoke visual page, editorial essay, canvas/SVG art | `text/html` | Single HTML or `files` with `index.html`. |
| Slide deck | `application/vnd.curio.slides` | Marp-compatible Markdown separated by `---`; speaker notes in `<!-- ... -->`. |
| Report, spec, RFC, runbook | `text/markdown` | GFM, tables, KaTeX `$...$`/`$$...$$`, Mermaid fences, `> [!NOTE]` callouts. |
| Architecture / freehand diagram | `application/vnd.excalidraw+json` | Co-editable canvas; great for system diagrams. |
| Flow / sequence / ER / Gantt diagram | `application/vnd.curio.mermaid` | Crisp auto-laid-out diagrams. |
| Task / roadmap tracker | `application/vnd.curio.board+json` | Structured Kanban board (schema below). |
| Tabular dataset | `text/csv` | Co-editable grid + formula-safe XLSX export. |
| Source snippet / config / raw | `application/vnd.curio.code` (`language`), `application/json`, `image/svg+xml`, `text/plain` | Line-numbered viewer with syntax highlighting. |

MCP tools accept canonical MIME types or short names: `react`, `html`, `slides`, `markdown` (`md`), `excalidraw`, `mermaid`, `board`, `csv`, `json`, `text` (`plain`), `svg`, `code`. Results and REST always return canonical types. MCP arguments are strict: a wrong key returns `validation_error` with a close-name suggestion.

**`curio_create` arguments:**

```json
{"title":"Release notes","type":"text/html","content":"<h1>Draft notes</h1>"}
```

**`curio_patch` arguments:**

```json
{"artifact":"quiet-harbor-4f2a","parent_version":1,"patches":[{"search":"<h1>Draft notes</h1>","replace":"<h1>Release notes</h1>"}]}
```

Each patch hunk accepts only `file`, `search` and `replace`.

## Visual craft & layout patterns

Design artifacts that feel like a flagship product or print-grade publication:

- **Palette & surfaces:** pick one intentional mood (e.g. warm editorial alabaster `#faf9f7` + deep charcoal `#18181b`, crisp studio white `#ffffff` + hairline `#e4e4e7`, or deep graphite `#0b0d10` + `#14181f` surfaces). Use **one** primary accent color; reserve emerald/amber/rose strictly for positive/warning/negative semantics. Maintain ≥ 4.5:1 text contrast.
- **Typography & hierarchy:** pair a tight, confident title (`tracking-tight`, strong weight or crisp editorial serif stack `Georgia, 'Iowan Old Style', serif` / system geometric sans) with quiet uppercase metadata labels (`text-[11px] uppercase tracking-[0.12em]`) and `tabular-nums` on every number, currency, delta, and table column.
- **Composition over clutter:** establish a clear visual rhythm—(1) concise header with verdict/status + key controls, (2) compact KPI strip (3–5 high-signal metrics, not 12 boxes), (3) dominant focal chart/table/interactive canvas, (4) progressive disclosure (tabs, segmented filters, slide-over drawers, accordions) for secondary detail.
- **Data visualization craft:** style `recharts` / `d3` / `chart.js` with quiet gridlines (`strokeDasharray="3 3"`, low opacity), crisp custom tooltips, direct annotations or concise legends, formatted units (`$1.4M`, `99.4%`), and explicit wrapper heights (`<div className="h-72 w-full min-w-0">`) around `<ResponsiveContainer width="100%" height="100%">`.
- **Responsive & overflow-proof:** use `min-w-0`, `overflow-x-auto` on wide tables, and mobile-first grids (`grid-cols-1 md:grid-cols-2 lg:grid-cols-4`) so mobile browser checks (390px) never fail horizontal overflow.
- **Motion with restraint:** use `motion/react` only for purposeful state transitions (tab indicator, drawer entrance, subtle staggered reveal ≤ 250ms); never add distracting loops or bounce animations.
- **Print & PDF readiness:** avoid trapping essential content inside tiny inner scroll boxes when an artifact may be exported to PDF.

## Vendored offline libraries

External CDNs, Google Fonts, and remote images are blocked by default CSP. Use bare imports from Curio's local import map (Tailwind's runtime is preloaded—no import needed):

- **Core & UI:** `react`, `react-dom`, `lucide-react`, `clsx`, `tailwind-merge`, `motion/react` (alias `framer-motion`), `@curio/ui` (`cn`, `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`, `StatCard`, `Badge`, `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`, `Dialog`, `Drawer`, `Accordion`, `AccordionItem`, `Tooltip`, `Select`, `CopyButton`, `EmptyState`, `DataTable`, `Markdown`).
- **Charts, diagrams & tables:** `recharts`, `chart.js`, `d3`, `@tanstack/react-table`, `@xyflow/react` (alias `reactflow`, CSS auto-loaded when imported), `mermaid`.
- **Content & data:** `marked`, `dompurify`, `katex`, `highlight.js`, `date-fns`, `papaparse`.

## Reliability checklist (HTML & React)

- React entry (`App.tsx` or single `content`) **must** `export default` a component.
- Never import Node built-ins or unvendored npm packages; keep helper modules relative (`./data.ts`) inside `files`.
- Use CSS/SVG or vendored `lucide-react` icons—never external `https://` image URLs or remote fonts.
- Guard optional/empty datasets so charts and tables render clean empty states rather than throwing on `undefined`.
- Always return cleanup functions when subscribing to `window.curio.storage.onChange` or `window.curio.fragment.subscribe`.

## Live dashboards & deep links

- **Persistent state:** declare `capabilities: ["storage"]` and `storage_mode: "shared"` or `"personal"`. Read with `await window.curio.storage.get(key)` and subscribe with `window.curio.storage.onChange(listener)` (call the returned unsubscribe on unmount).
- **Connectors & refresh:** declare `capabilities: ["connectors"]` and only the approved `connector_tools` needed. Owners configure scheduled read-only refreshes in the UI; agents do not configure or trigger refreshes over MCP.
- **Durable section links:** call `window.curio.fragment.set('section-id')` on tab/view changes and `window.curio.fragment.subscribe(listener)` to restore deep links. Keep IDs stable across versions.

## Visual inspection of what you build

When the deployment enables `INSPECTION_ENABLED` and the connection carries `curio:inspect`, `curio_inspect` renders an exact published version, a proposal side, or an ephemeral draft (no version created). It accepts HTML/React (single `content` or `files` bundles with `index.html` / `App.tsx`), Markdown, slides (`slide` is 1-based), SVG, Mermaid, Excalidraw, CSV, JSON, `text/plain`, code and boards. Drafts use the same validation/secret-scanning/transpile pipeline as publishing; a React draft bundle needs `export default` and multipart HTML needs an `index.html`.

Offline inspection is bounded and deliberately not pixel-identical to every browser: Mermaid requires a visible diagram from the vendored renderer (no source-text fallback), Excalidraw uses a simplified SVG projection of unrotated rectangles, ellipses, diamonds and text, and slides render only the selected slide. Unsupported scenes (including arrows or freehand strokes) return `unavailable` without images. Review styling and unsupported scenes in the editor. HTML/React run with a strict CSP, local vendored libs/assets and no external network or real capabilities (`storage`, `ai.complete`, `connectors`, `downloads` are disabled and listed in `capability_limitations`). Use desktop/mobile viewports, optional dark/light theme, full-page/segmented capture and accessible steps (role+name or label locators only; no selectors/scripts/URLs) to inspect responsive layout, overflow, scrolling and interactive states. Keep total captures at 4 or fewer across viewports (initial, segmented tiles, capture steps and comparison composites all count).

## Task boards & limits

Pass board JSON as `content` (1–20 columns, ≤ 500 cards). Required per card: `id`, `column_id`, `title`. Optional: `type` (`epic` | `task` | `subtask`), acyclic `parent_id`, `description`, `assignee`, `priority` (`urgent` | `high` | `medium` | `low`), `tags`, validated `links`. Concurrent non-conflicting board edits may reconcile automatically, but always handle conflicts cleanly.

```json
{"version":1,"columns":[{"id":"todo","title":"To Do"}],"cards":[{"id":"check","column_id":"todo","title":"Verify the figures"}]}
```

Default rolling retention is 25 versions (`curio_set_governance` supports `max_versions` 1–100 or `null`; lowering may require explicit truncation; legal hold blocks pruning; automatic snapshots/refreshes are pruned before ordinary and protected versions). Default size caps are 10 MiB source, 16 MiB rendered, 50 bundle files—check `curio_whoami` for active instance limits.
