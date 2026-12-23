# Contributing to Curio

Use the [Docker Compose quick start](README.md#from-a-source-checkout-docker-compose) to run Curio from a checkout. See [AGENTS.md](AGENTS.md) for architecture and security invariants, and [docs/PRD.md](docs/PRD.md) for the API and MCP contracts.

Keep pull requests focused and include regression tests for behavior changes. For ordinary bug reports, include the version or commit, the deployment mode, and steps to see the issue. Use the [private reporting process](SECURITY.md) for security issues.

The [CI workflow](.github/workflows/ci.yml) runs lint, type checks, SQLite and PostgreSQL tests, browser tests, and Docker and Helm checks. Check it on your pull request before merging. Do not commit `.env` files, local databases, artifact uploads, or test output.

## Local validation

After `pnpm install --frozen-lockfile`, use `pnpm test:sqlite` or `pnpm test:pg`. Both build the shared package first and accept a test file path. Use `pnpm test --project core` for the fast tests or `--project browser` for the ones that start Chromium; plain `pnpm test` runs both. The Postgres command needs a running local Docker daemon. It creates a private Postgres 16 container on a random loopback port and removes it after the suite; you do not need to export a database URL. Use `pnpm test:e2e:built` to build the browser assets before Playwright starts (install Chromium with `pnpm exec playwright install chromium` if needed).

## Publishing the Curio docs

The [hosted docs](https://curio.z3cyber.dev/a/noble-ridge-4b0185) mirror the Markdown under `docs/`. Edit the repository rather than the live artifact. The **Sync Curio docs** workflow publishes changes from `main`; to sync on demand, use **Actions → Sync Curio docs → Run workflow** on `main`.

For initial setup, add a GitHub Actions secret called `CURIO_DOCS_TOKEN`. Use a Curio token with only `curio:read` and `curio:write`, scoped to `noble-ridge-4b0185`, from an account that can edit the artifact. The workflow updates the existing artifact, so its URL and access settings stay the same.

Click `#` next to a heading and copy the browser address to share that section. Keep existing page IDs in `scripts/docs-artifact/pages.json` and published heading text stable to avoid breaking links. The Curio deployment must be running a build that supports artifact section links for these URLs to work.

## First publication (maintainers)

- Review the files for the first commit with `git status --short` and `git diff --cached --stat`. Check that they contain no local configuration or user data.
- The publish workflow targets `ghcr.io/zazathomas/curio` and runs on a push to `main`. Confirm the repository owner and GHCR package permissions before pushing there. For another namespace, update the image references and workflow first.
- Enable GitHub private vulnerability reporting for a public repository. If the repository stays private, make sure collaborators have a private route to a maintainer.
- Confirm CI passes and that intended users can pull the GHCR image.

## Publishing curio-mcp to npm

In the [`curio-mcp` package settings](https://www.npmjs.com/package/curio-mcp/access), add a [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/). Set the organization or user to `zazathomas`, the repository to `curio`, and the workflow filename to `publish.yml`. Leave the environment blank and enable **Allow npm publish**. The workflow uses OIDC and does not need an npm token.

After CI passes on `main`, tag the commit with a version that has not been published to npm. For example:

```sh
git tag -a v1.0.1 -m "Release curio-mcp 1.0.1"
git push origin v1.0.1
```

The [publish workflow](.github/workflows/publish.yml) builds the GHCR image and publishes `curio-mcp` with the version from the tag. The workflow sets the npm version itself. Before tagging, set the new version in the root `package.json`, then run `pnpm exec vitest run scripts/lib/release-version.test.mjs`: it lists every other file that still names the old release. Running code reads its version from `package.json`. Check the `Publish curio-mcp to npm` job and confirm the version on [npm](https://www.npmjs.com/package/curio-mcp).
