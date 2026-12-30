# Spool

Spool archives coding-agent sessions across machines, starting with OpenCode.
The archive preserves sessions even when their machines disappear. The artifact
library keeps documents according to owner activity, favorites, shares and
embedded images. Delivery reaches online Spool daemons to message existing
sessions or start new ones on online machines.
The daemon can resume Antigravity sessions it started. Built-in reader-agent
orchestration remains out of scope.

## Architecture

`server-blood/` owns authentication, validation, and durable storage in
PostgreSQL. Keep applied SQL migrations in `server-blood/migrations/`
byte-for-byte intact. `client/` is the Blood daemon for capture, delivery, and
local archive access. `plugin/` exposes the daemon to OpenCode agents.
`transcript/` interprets original messages for the archive's indexing worker
and `web/`, the reader.
OpenCode's public exports, not its private SQLite schema, define what Spool
archives. SDK dependencies are pinned for reproducible builds, not to restrict
the host's OpenCode version.

One service hosts the machine API (`/v1/*`), the unauthenticated `/healthz`,
and the reader behind Cloudflare Access, which the server verifies itself.
The optional public share hostname serves shared artifacts and their embedded
images, scoped to the share UUID.
The backend runs on Railway and must not depend on a user's computer staying online.

Pushing to `main` deploys production. Run `bun run install-plugin` to update
the daemon and plugin on each machine. Coordinate breaking server and client
changes as one rollout.

Efficiency is part of the project's appeal: avoid unnecessary work, copies and
allocations, and use measured workloads to guide more involved optimizations.

Use synthetic sessions and an isolated Spool archive for tests. Keep personal
agent state out of the sandbox. Never commit real conversations or credentials.
Use live models to evaluate agent behavior and scripted models for repeatable
integration checks.

## Docs

- [Ingestion](docs/ingestion.md): sources and tokens, the snapshot consistency
  model, and capture.
- [Retrieval](docs/retrieval.md): agent search tools, repository identity and
  session references.
- [Browser](docs/browser.md): the reader and its access boundary.
- [Artifacts](docs/artifacts.md): documents agents publish for people to read.
- [Delivery](docs/messages.md): messaging and starting remote sessions.
- [CLI](docs/cli.md): searching, reading and messaging without OpenCode.
- [Development](docs/development.md): the isolated local stack and validation.
- [Deployment](docs/deployment.md): production on Railway and Cloudflare.
- [Client setup](docs/client-setup.md): installing the plugin on a machine.

## Checks

Run the checks relevant to the change from the repository root. See
[Development](docs/development.md#validation) for what each suite exercises.

```sh
bun install --frozen-lockfile
bun check
bun lint
bun test
bun run validate
bun run daemon:validate
bun run timeline:validate
bun run retrieval:validate
bun run web:validate
```

For changes to the packaged server, run the
[image validation](docs/development.md#blood-server) against a fresh build.
