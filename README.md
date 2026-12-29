<p align="center">
  <img src="web/src/spool.svg" width="72" height="72" alt="">
</p>

<h1 align="center">Spool</h1>

<p align="center">
  <b>Every coding-agent session, from every machine, in one place.</b><br>
  An archive your agents can search, and you can read.
</p>

<p align="center">
  <img src="docs/assets/reader.png" width="820" alt="An HTML report open beside the Favorites list in the Spool reader">
</p>

Agent sessions pile up on whichever laptop they ran on, then vanish. Spool
captures them from [OpenCode](https://opencode.ai) as they happen and keeps
them on a server you run. The same background service can
[archive Antigravity CLI conversations](docs/client-setup.md#optional-antigravity-cli-sync)
and [deliver messages](docs/client-setup.md#allow-managed-antigravity-delivery)
to Antigravity sessions it starts.

- **Archive.** Sessions from all your machines, grouped by repository, kept
  even after they're deleted locally.
- **Recall.** Agents search and read past sessions with native tools, so
  "what did we decide last week?" has an answer.
- **Read.** A quiet web reader, with links straight to a single message.
- **Keep.** Agents publish plans, reports and charts to your [artifact
  library](docs/artifacts.md). Star anything you want to keep. Unopened
  documents expire after 48 hours, others 60 days after your last visit.
  Favorites and documents with public links stay available.
- **Steer.** Send a message to a running or idle session from the reader or
  another agent. Agents can also [start a session](docs/messages.md) on
  another online machine that accepts remote starts.

## How it fits together

```text
OpenCode + plugin ◀─▶ Spool daemon ◀─▶ Spool server ◀─▶ reader
                         Blood         Blood · Postgres  (your browser)
```

The daemon runs at login and connects out to one Blood service with PostgreSQL.
Model calls and tool execution stay in OpenCode or Antigravity on the target machine.

## Get started

1. [Deploy the server](docs/deployment.md).
2. [Install Spool](docs/client-setup.md) on each Apple Silicon Mac:

   ```sh
   bun run install-plugin --url https://spool.example.com --source-alias work-laptop
   ```

   It prints a code; approve it in the reader, and capture starts.

Use the [Spool CLI](docs/cli.md) to search and read the archive, or send a
message as the owner.

More in [client setup](docs/client-setup.md) and
[local development](docs/development.md).
