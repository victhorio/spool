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

Online OpenCode sources support remote starts. Any valid source on your
archive can start a session in a directory accessible to the destination user.

<a id="optional-antigravity-cli-sync"></a>

## Optional Antigravity CLI integration

Install `agy` on `PATH`, sign in locally, and use a separate alias for the
Antigravity source:

```sh
bun run install-plugin --antigravity work-laptop-agy
```

After device approval, Spool archives existing and future conversations,
including tool arguments and output. It also accepts remote starts at this
alias and provides messaging tools in sessions it starts. Capture works when
OpenCode is down. Independently opened Antigravity sessions are read-only.

Upgrades reuse the Antigravity alias and token and enable delivery for existing
sync installations. When Antigravity is active, the installer requires `agy`
in an absolute directory on `PATH`, including for an upgrade from sync-only
settings. It stops before changing the installation if `agy` is missing.
Former opt-in markers and workspace lists have no effect.
Run `bun run install-plugin --no-antigravity` to stop capture and delivery
while keeping the alias, token, and archive. Use `--antigravity` with the same
alias to re-enable the integration.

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
