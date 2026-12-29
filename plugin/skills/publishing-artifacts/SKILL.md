---
name: publishing-artifacts
description: Use to create or revise a Spool artifact, or for a finished document the user will revisit or share when they haven't chosen another destination or format.
---

# Publishing artifacts

Keep progress, routine validation and short plans in the conversation. For finished documents, give the user the artifact link and a brief summary.

Create the artifact with `spool_create_artifact`. Upload any screenshots or other supporting files to it with `spool_upload_attachments` before adding pages that reference them. Use the returned filenames as relative references, for example `![Result](result.png)`. Pages in the same artifact can reuse these files.

Use `spool_add_page` to publish each page. Markdown suits most documents. Use HTML when layout or interaction matters. The artifact opens on its first page; use the returned page link when directing the reader to a specific page.

Revise existing pages in place to preserve their links. `spool_read_artifact` lists the pages and attachments; `spool_read_page` returns the page's content or a local copy and its revision. Pass that revision as `expected_revision` to `spool_update_page`. If the revision changed, read the page again before applying the edit. If `has_public_link` is true, anyone with that link can see the latest revision. Keep changes appropriate for that audience.
