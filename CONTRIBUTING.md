# Contributing to Curio

Use the [Docker Compose quick start](README.md#from-a-source-checkout-docker-compose) to run Curio from a checkout. See [AGENTS.md](AGENTS.md) for architecture and security invariants, and [docs/PRD.md](docs/PRD.md) for the API and MCP contracts.

Keep pull requests focused and include regression tests for behavior changes. For ordinary bug reports, include the version or commit, the deployment mode, and steps to see the issue. Use the [private reporting process](SECURITY.md) for security issues.

The [CI workflow](.github/workflows/ci.yml) runs lint, type checks, SQLite and PostgreSQL tests, browser tests, and Docker and Helm checks. Check it on your pull request before merging. Do not commit `.env` files, local databases, artifact uploads, or test output.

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

The [publish workflow](.github/workflows/publish.yml) builds the GHCR image and publishes `curio-mcp` with the version from the tag. There is no need to bump `packages/curio-mcp/package.json` by hand. Check the `Publish curio-mcp to npm` job and confirm the version on [npm](https://www.npmjs.com/package/curio-mcp).
