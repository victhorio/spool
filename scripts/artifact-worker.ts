import { renderHtml, renderMarkdown, referenceNames } from "./artifact-references"

type AttachmentLinks = [name: string, url: string][]
type Request =
  | { operation: "references"; media: string }
  | { operation: "render_html"; reader: string; frame: boolean; attachments: AttachmentLinks }
  | { operation: "render_markdown"; attachments: AttachmentLinks }

try {
  // Each request has a JSON header line followed by the original page text.
  const input = await Bun.stdin.text()
  const separator = input.indexOf("\n")
  const header = JSON.parse(input.slice(0, separator)) as Request
  const text = input.slice(separator + 1)
  let output: string
  switch (header.operation) {
    case "references":
      output = JSON.stringify(referenceNames(text, header.media))
      break
    case "render_html":
      output = renderHtml(text, new Map(header.attachments), header.reader, header.frame)
      break
    case "render_markdown":
      output = renderMarkdown(text, new Map(header.attachments))
      break
    default:
      throw Error("Unknown artifact worker operation")
  }
  if (Buffer.byteLength(output) > 64 * 1024 * 1024) throw Error("Artifact exceeds the render limit")
  await Bun.write(Bun.stdout, output)
} catch {
  // Input is private artifact content.
  process.exitCode = 1
}
