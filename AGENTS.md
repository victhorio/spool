# Spool

Spool archives coding-agent sessions across machines, starting with OpenCode.
The archive preserves sessions even when their machines disappear. The artifact
library keeps documents according to owner activity, favorites, shares and
embedded images. Delivery reaches online OpenCode plugins to message existing
sessions or start new ones on machines that allow remote starts.
Built-in reader-agent orchestration and session resume remain out of scope.

## Architecture

`server/` is the Rust service. It owns authentication, validation and durable
storage in PostgreSQL, with migrations in `server/migrations/`. `plugin/` is the
TypeScript OpenCode plugin. It owns capture, repository discovery, OpenCode text
projections, uploads, and tool and skill registration. `web/` is the reader.
Keep OpenCode-specific parsing in the plugin and reader, not the database.
OpenCode's public exports, not its private SQLite schema, define what Spool
archives. SDK dependencies are pinned for reproducible builds, not to restrict
the host's OpenCode version.

One service hosts the machine API (`/v1/*`), the unauthenticated `/healthz`,
and the reader behind Cloudflare Access, which the server verifies itself.
The optional public share hostname serves shared artifacts and their embedded
images, scoped to the share UUID.
The backend must not depend on a user's computer staying online. Railway is
the initial host; keep the service ordinary Rust and Postgres.

Pushing to `main` deploys production. Each machine keeps running the plugin
commit it installed until `bun run install-plugin` runs there again, so server
changes that plugins depend on must deploy first.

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
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
bun install --frozen-lockfile
bun run typecheck
bun test plugin scripts
bun run validate
bun run retrieval:validate
bun run web:validate
```

Plain `cargo test` skips the PostgreSQL tests; `bun run validate` runs them.
