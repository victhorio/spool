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
Antigravity sessions are read-only. `--no-antigravity` stops capture while
keeping the token and archive.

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
