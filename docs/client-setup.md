# Set up Spool on a Mac

Spool runs as a per-user background service on Apple Silicon macOS. It starts
at login, starts OpenCode's shared service if needed, and keeps capture and
remote delivery available with no project open. The OpenCode plugin and the
CLI connect to Spool through a private local socket.

## Install or upgrade

Use an up-to-date checkout of a commit on GitHub. You need Bun 1.5.0, Git access to
the repository, OpenCode on `PATH`, Blood 0.0.22, and the Clang command-line
tools. On a machine upgrading from the old collector plugin, stop OpenCode
once active sessions finish (`opencode service stop`) before running the
installer.

```sh
bun install --frozen-lockfile
bun run install-plugin --url https://spool.example.com --source-alias work-laptop
```

The installer builds the executable, installs the `app.spool.daemon` login
service, and pins the OpenCode plugin to the checkout commit. It preserves
the user's other OpenCode settings. Run it again to upgrade. `--dry-run`
previews the changes without logging in.

On the first installation, approve [device login](ingestion.md#device-login)
in the reader. Upgrades reuse your source and its token. The archive URL,
token-file paths, and capture settings are in `~/.config/spool/config.json`.
The default OpenCode token file is `~/.config/spool/source.token`. Use the
machine's existing alias on upgrades; aliases are permanent.

## Optional Antigravity CLI sync

Use a separate alias for the Antigravity source:

```sh
bun run install-plugin --antigravity work-laptop-agy
```

After device approval, Spool captures existing and future `agy` conversations,
including tool arguments and output. The Antigravity token lives in
`~/.config/spool/antigravity.token`. Capture works even if OpenCode is down, and
sessions opened outside Spool are read-only. `--no-antigravity` stops capture and
managed delivery while keeping the token and archive.

## Allow managed Antigravity delivery

Install `agy` on `PATH` and sign in locally. The ACP integration was tested
with Antigravity CLI 1.6.5. Enable this on a destination only after updating
the Spool server and enabling Antigravity sync:

```sh
bun run install-plugin --allow-antigravity-delivery \
  --antigravity-workspace /absolute/path/to/project
```

Repeat `--antigravity-workspace` for each directory to allow. Spool checks the
exact resolved directory; a parent directory does not allow its subdirectories
or other worktrees. Antigravity's ACP mode can run repository hooks without a
trust prompt. List only workspaces you trust. Updating the workspace list
replaces the previous list.
The destination uses the Antigravity alias from sync setup. OpenCode remote
starts are a separate setting.

Spool starts Antigravity with its configured default model and permission rules.
It cancels permission requests that require an operator. It installs the
messaging tools only in sessions it starts and controls. Each daemon can keep
four Antigravity sessions live. A session becomes read-only after 30 minutes
idle, or if the daemon loses its connection.

Remove `~/.config/spool/allow-antigravity-delivery` to stop managed delivery
without restarting the daemon. This disconnects managed sessions and leaves
capture running. `bun run install-plugin --no-antigravity-delivery` also clears
the installation's managed-delivery configuration.

## Allow remote OpenCode starts

```sh
bun run install-plugin --allow-remote-starts
```

On first install, also supply the URL and source alias. Enabling remote starts
lets any valid Spool source start a session in a directory accessible to the
OpenCode user, using that project's agent, permissions, and model catalog.
Remove `~/.config/spool/allow-remote-starts` to disable starts.

## Check the service

Run `bun run spool find` with `{}` on stdin. To check the plugin, ask an
OpenCode agent with permission to call `spool_find_sessions`. Both should
return the same archive.

If they report `daemon_unavailable`, check the login service and logs:

```sh
launchctl print "gui/$(id -u)/app.spool.daemon"
tail -n 50 ~/.config/spool/daemon.log
```

If the archive doesn't reflect a local edit, `/spool-repair` queues an audit
of both configured sources. It doesn't recover locally deleted sessions.
