## What is Curio?

Curio is a self-hostable platform for keeping AI-generated work where people and agents can find it again. An artifact is a document or interactive page with a browser URL, permissions, and version history. You don't need an agent to open or edit supported formats in the web app.

## 1. Make a small artifact

1. Open your Curio deployment and sign in.
2. In the gallery, create a new artifact. Choose Markdown and write a short guide for your team.
3. Open its preview and copy its link. The main link points to the latest version; version history lets you inspect retained snapshots.

Use Markdown for documentation, HTML or React for interactive pages, Mermaid or Excalidraw for diagrams, CSV for tables, Markdown slides for a talk, and boards for lightweight task tracking.

## 2. Review one change

Edit a sentence, save, and compare the versions. If you're working with an agent, ask for a targeted patch rather than a full rewrite. Use a proposal when someone should review a change before it goes live.

## 3. Share with the right people

Artifacts are private by default. Invite one person as a viewer and ask them to review the result. Grant editing only when they need it. A public link is a separate choice and can broaden access.

## 4. Try the same flow with an agent

Use [Agent & MCP setup](docs/agents.md) to connect your client. Ask: “Publish a short Markdown onboarding guide in Curio and give me its URL.” Then ask the agent to read the artifact, update one section, and show you the diff. MCP tool names include `curio_create`, `curio_get`, `curio_patch`, and `curio_diff`.

## Where to go next

- [Learn the concepts](docs/concepts.md) if you want the vocabulary before going further.
- [Build a live artifact](docs/live-artifacts.md) if you want to make a dashboard.
- [Deploy Curio](docs/deployment.md) if you need to run an instance. Use a separate HTTPS render origin in production.
- [Read the MCP tool reference](packages/curio-mcp/SKILL.md) for tool behavior, scopes, and supported formats.
