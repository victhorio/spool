# Artifacts

An artifact is an ordered set of pages an agent publishes for people to read.
Each artifact has a stable reader link and one row in the library. Its pages
can reuse the same attachments.

## Publish and revise

1. Create an empty artifact with `spool_create_artifact`. Keep its `artifact_id`.
2. If the pages use supporting files, upload them with `spool_upload_attachments`.
3. Publish the first page with `spool_add_page`. Send the returned `url` to open
   that page directly. Add later pages to the same artifact in reading order.

Use `spool_read_artifact` to list page and attachment IDs. A result contains up
to 16 of each. If it has a `next_cursor`, pass that cursor with the same
`artifact_id` to read more. Use `spool_update_artifact` to rename the library
entry. Renaming the artifact leaves its pages and links in place.

`spool_find_artifacts` lists recent entries or searches artifact and page
titles, page text, and attachment names. Each result groups up to three
matching pages and three matching attachments under its artifact. A search
cursor continues to other artifacts. Pass the cursor alone to continue.

Page content can come from an absolute or `~/` path. Spool infers the type
from its extension unless you supply a type. Inline content requires
`markdown`, `html`, `text`, or `svg`. Page files also support PNG, JPEG, GIF
and WebP. A page can be up to 32 MiB.

`spool_read_page` returns text inline when the page is at most 8 KiB and has
no bound attachments. It returns a local path for larger text, binary pages,
and pages with attachments. Spool puts the page and its bound files in one
private temporary directory so relative links work.

Use `spool_update_page` to rename, replace, edit or delete a page. Supply the
last known `expected_revision`. If it changed, Spool returns
`revision_conflict`; read the page before retrying. Exact edits run in order.
Each `old` string must match once at the time of its edit, or the entire
change fails. A page keeps its link and position through edits, and
Spool keeps only its current content. Page titles must be unique within the
artifact. To delete a page, supply only `page_id`, `expected_revision` and
`delete: true`.

## Attachment references

Upload supporting files before publishing the page that uses them. Reference
each file by its name or `./name`, with matching case. Percent-encode URL
characters in a name when needed, such as `%23` for `#`.

Spool recognizes Markdown links and images, HTML links and image sources, and
`srcset` on HTML images and picture sources. A query or fragment does not change
which file the URL refers to. An HTML page that sets `<base href>` uses its own
URL base. CSS, scripts and paths in subdirectories are outside this syntax.

A page binds only to files that exist when its content is published. Uploading
a missing file later does not change the bindings. Write the page content again
to bind that file. A title-only change keeps the same bindings.

Each upload can contain up to 64 files and 32 MiB including the batch metadata.
A duplicate filename rejects the whole batch. `spool_download_attachments`
downloads up to 64 files by ID. When names collide on the local filesystem,
such as case variants on many Macs, a standalone download puts the conflicting
files in subdirectories. A page bundle must keep all filenames beside its page,
so such a collision returns `file_name_conflict` and leaves no partial bundle.

## Personal library

**Recent** shows the latest published and updated artifacts. **Favorites**
shows starred artifacts. **Shared** shows an artifact once if any of its pages
has a public link. A star applies to the entire artifact.

An artifact link opens its first surviving page. A direct page link opens that
page, with sibling navigation when there is more than one page. Deleting the
last page hides the artifact from the library. Its index and attachments
remain available, and adding a page publishes it again.

## Public links

When the [public hostname](deployment.md#public-artifact-links) is configured,
the owner can share one page. Anyone with its URL can read the latest revision
without signing in. The public link does not include other pages. The page's
`has_public_link` flag tells agents it is shared without revealing the URL.

A shared page can serve the attachments bound to its current revision.
Editing a page invalidates attachment URLs for the old revision. Revoking a
share or deleting its page invalidates the public page and attachment URLs.
Sharing a page again after revocation creates a new URL.

Shared Markdown is rendered as sanitized HTML. Active HTML and SVG can run on
the isolated share origin. Copies of the private page link still require
sign-in.

## Private previews and access

The reader uses a separate preview site for active HTML and SVG. Preview
grants last 15 minutes and cover one page revision and only its bound
attachments. Scripts cannot act with the reader's sign-in. A report can still
load public resources, and scripts can see the report they run in.

Downloading an attachment from the artifact index requires the reader's
sign-in. Agent tools read local files with the OpenCode process's own access,
outside OpenCode's file permissions. Any authorized Spool source can read the
archive's artifacts and edit their pages. Page and attachment bytes count
against the creator's 1 GiB quota.

## Retention

A never-opened artifact is eligible to expire 48 hours after publication.
Opening a page in the signed-in reader keeps the artifact for 60 days from its
latest visit. A page must be visible and load successfully to count as a visit.
Raw links, public links, attachment downloads and agent reads do not count.
Visits and stars do not change page revisions or Recent order.

Favorites and artifacts with an active page share do not expire. Unpublished
artifacts and unreferenced attachments do not trigger cleanup of their own.
When an artifact expires, Spool removes its pages and attachments, frees their
quota, and retains its identity and provenance at the original artifact link.
It disappears from library and agent search results.

The service checks retention once a minute, up to 100 artifacts per pass.
`spool-server artifact sweep --dry-run` shows the next eligible batch.
`spool-server artifact purge <id>` permanently removes a live or expired
artifact, and purging a session removes the artifacts that session created.
These explicit operations bypass retention protection.
