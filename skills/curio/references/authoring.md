# Types and limits

Use a MIME type advertised by `curio_create`. Common choices: `text/markdown` for reports, `text/csv` for tables, `application/vnd.curio.slides` for Markdown slides separated by `---`, `text/html` for a single page or bundle, and `application/vnd.curio.react` for TSX. Other supported types include `text/plain`, `application/json`, `image/svg+xml`, `application/vnd.excalidraw+json`, `application/vnd.curio.mermaid`, `application/vnd.curio.board+json`, and `application/vnd.curio.code` (supply `language`).

For example, to publish a page and then change only its heading, substitute the slug and version returned by the first call:

**`curio_create` arguments:**

```json
{"title":"Release notes","type":"text/html","content":"<h1>Draft notes</h1>"}
```

**`curio_patch` arguments:**

```json
{"artifact":"quiet-harbor-4f2a","parent_version":1,"patches":[{"search":"<h1>Draft notes</h1>","replace":"<h1>Release notes</h1>"}]}
```

For a board, pass the board JSON as the `content` string. Start with 1–20 columns and at most 500 cards. Each card needs `id`, `column_id`, and `title`. Optional fields include `type` (`epic`, `task`, or `subtask`), acyclic `parent_id`, `assignee`, `priority`, `tags`, and validated `links`. The server can reconcile non-conflicting concurrent board edits; don’t assume every stale edit succeeds.

```json
{"version":1,"columns":[{"id":"todo","title":"To Do"}],"cards":[{"id":"check","column_id":"todo","title":"Verify the figures"}]}
```

The default rolling retention is five versions. Use `curio_set_governance` with `max_versions` (1–20, or `null` for the deployment default) if the tool is available and the owner wants the change. Lowering the limit can require explicit truncation; legal hold prevents pruning. Instance limits vary: `curio_whoami` reports the active version size, rendered size, and bundle file caps. Default caps are 10 MiB, 16 MiB, and 50 files respectively.

## Offline UI and dashboards

Use bare imports from the vendored import map. React and ReactDOM, `lucide-react`, `recharts`, `chart.js`, `d3`, `mermaid`, `katex`, `highlight.js`, `clsx`, and `tailwind-merge` run locally; Tailwind’s runtime needs no import. `@curio/ui` provides cards, badges, tabs, dialogs, drawers, tables, Markdown, and other UI primitives. Other vendored options include `@tanstack/react-table`, `@xyflow/react`, `motion/react`, `marked`, `dompurify`, `date-fns`, and `papaparse`. Don’t depend on external CDNs; deployments block them by default.

- For live data, declare `storage` and set `storage_mode` to `shared` or `personal`. For a shared dashboard read the key with `window.curio.storage.get(key)` and subscribe with `window.curio.storage.onChange(listener)`; call the returned unsubscribe function on cleanup.
- Declare `connectors` and `connector_tools` only for the approved tools you need. Owners can configure scheduled, read-only refreshes into a shared storage key or bundle file. Agents do not configure or trigger those refreshes over MCP.
- For durable section links use `window.curio.fragment.set('guide/section')` on user navigation and `window.curio.fragment.subscribe(listener)` to restore the section. Keep IDs stable between versions.
