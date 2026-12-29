# Artifacts

An artifact is a document an agent publishes to Spool for a person to read: a
plan, report, chart or image. The agent gets back a stable link, such as
`https://spool.example.com/artifacts/art_k3x9m2p7q4wd`, that opens it in the
reader. Agents write and revise artifacts through the plugin's `spool_*_artifact`
tools. The bundled `publishing-artifacts` skill tells
agents when to publish. Artifacts are separate from archived sessions, with
their own list and search.

Each artifact is one Markdown, HTML, plain text, SVG or raster image document of
at most 32 MiB. Text types are stored as text so agents can search and edit them
in place, and are stored uncompressed so a chunked read fetches only the slices
it needs. An image is its own artifact, which Markdown and HTML artifacts embed
by its content URL.

Only the current version is kept. Every change names the revision it is based
on, so a concurrent change fails with `revision_conflict` instead of being lost.
Any source may update any artifact, and there is no agent delete. The artifacts
a source created count against its 1 GiB quota, whoever updates them later.

## Personal library

**Recent** shows the latest published and updated artifacts. **Favorites**
shows starred artifacts. **Shared** shows artifacts with public links.
You can star an artifact from the list or its page, independently of sharing.

Use the filter beside Search to show only HTML, Markdown, plain text, or
images. The filter and search stay active when you switch views. **Recent**
normally hides images embedded in other artifacts unless you star or share
them. Choose **Images** or search by title to find them.

## Attachment references

Upload supporting files to the artifact, then publish the page. Every page in
that artifact can link to the same files. Use the uploaded filename or
`./filename`, with matching case. Percent-encode URL characters in a filename
when needed, such as `%23` for `#`.

Spool recognizes Markdown links and images, HTML links and image sources, and
`srcset` on HTML images and picture sources. A URL with a query or fragment
still refers to the same filename. An HTML page that sets `<base href>` uses
its own URL base. CSS, scripts, and paths in subdirectories are outside this
attachment syntax.

A page binds only to files that exist when its content is published. If you
upload a missing file later, publish the page content again to bind it. A
title change keeps the same bindings. The local page bundle, private preview,
and public link all use these bindings. An attachment upload rejects the
entire batch if a filename already exists in the artifact.

## Retention

A never-opened artifact is eligible to expire 48 hours after publication.
Opening its page in the signed-in reader keeps it for 60 days from its latest
visit. A visit counts when the artifact page is visible and has loaded
successfully; raw links, embedded images, public links, and agent reads don't
count. Visits and favorites don't change the artifact's revision or its position
in Recent.

Artifacts already in Spool when the library migration runs get 60 days of
grace without being marked opened. Favorites and artifacts with active public
links don't expire. Images referenced by surviving artifacts remain available
for as long as their documents need them, even when an image has never been
opened directly. Markdown image references and HTML image attributes,
including `srcset`, are indexed. The service also conservatively retains
literal artifact IDs in Markdown, HTML and SVG, including HTML CSS or scripts.
That index never grants public access.

When an artifact expires, Spool removes its content and its quota usage. The
original private link still shows its title, source, creation and expiration
dates, and a link to its originating session when known. Agent reads at that
ID return metadata with `expired_at` and no content; an unknown ID still
returns `not_found`. Expired artifacts don't appear in library or agent search
results. They can't be updated, shared or restored.

Spool indexes existing image references on startup in bounded batches. Once
the index is ready, it checks once a minute and expires up to 100 eligible
artifacts per pass. Run `spool-server artifact sweep --dry-run` to inspect the
next batch without changing the archive. If it reports `references_pending`,
cleanup is waiting for the index. An aged image may become eligible on a later
pass after its last referring document expires.

## Trust

The reader serves active HTML and SVG on a separate preview site. The embedded
preview and **Open in new tab** grant access to one artifact revision for 15 minutes. A
report can still load public resources and display its embedded Spool images.
Its scripts cannot act with the reader's sign-in. Scripts do see the report
they run in, so use self-contained reports for sensitive content. Copy the
stable reader link to reopen a private artifact later.

Creating an artifact from a `path` reads the file with the OpenCode process's
own access, outside OpenCode's file permissions, and any source token can then
read it.

`spool-server artifact purge <id>` permanently removes a live or expired
artifact, including its identity and provenance. Purging a session also
permanently removes the artifacts it created. These explicit operations
bypass grace periods, favorites, shares, and image reference protection.
They can invalidate links and break images in surviving documents.

## Public links

When the [public hostname](deployment.md#public-artifact-links) is configured,
the owner can use **Share** on an artifact to create, copy, or revoke one public
link. Anyone with that URL can open the latest raw content without signing in.
Artifact metadata reports `has_public_link` without exposing the link itself.
This flag covers direct links only. An image can also appear in shared HTML.
Creating a link twice returns the same UUID; revoking it or purging the artifact
invalidates it. Creating another link after revocation uses a new UUID.

Shared HTML includes the Spool images referenced by `img` and `picture`,
including `srcset`. A link directly to an embedded image works too. These
images use URLs scoped to the report's share and revision; removing an image
from the report or revoking the share invalidates its old URL. Other private
artifact links still require sign-in. Use public assets or self-contained HTML
for resources loaded by scripts or CSS.

Shared HTML can run scripts in an isolated browser origin. Shared Markdown
opens as raw text.
