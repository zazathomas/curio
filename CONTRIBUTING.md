# Contributing to Curio

Use the [Docker Compose quick start](README.md#from-a-source-checkout-docker-compose) to run Curio from a checkout. See [AGENTS.md](AGENTS.md) for architecture and security invariants, and [docs/PRD.md](docs/PRD.md) for the API and MCP contracts.

Keep pull requests focused and include regression tests for behavior changes. For ordinary bug reports, include the version or commit, the deployment mode, and steps to see the issue. Use the [private reporting process](SECURITY.md) for security issues.

The [CI workflow](.github/workflows/ci.yml) runs lint, type checks, SQLite and PostgreSQL tests, browser tests, and Docker and Helm checks. Check it on your pull request before merging. Do not commit `.env` files, local databases, artifact uploads, or test output.

## First publication (maintainers)

- Review the files for the first commit with `git status --short` and `git diff --cached --stat`. Check that they contain no local configuration or user data.
- The publish workflow targets `ghcr.io/zazathomas/curio` and runs on a push to `main`. Confirm the repository owner and GHCR package permissions before pushing there. For another namespace, update the image references and workflow first.
- Enable GitHub private vulnerability reporting for a public repository. If the repository stays private, make sure collaborators have a private route to a maintainer.
- Confirm CI passes and that intended users can pull the GHCR image. Version tags matching `v*.*.*` also trigger publication of `curio-mcp` to npm; confirm package ownership and the `NPM_TOKEN` release secret before pushing a tag.
