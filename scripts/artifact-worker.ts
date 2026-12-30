import { artifactRenderLimit, renderHtml, renderMarkdown, referenceNames, type ArtifactOutput } from "./artifact-references"

type AttachmentLinks = [name: string, url: string][]
type Request =
  | { operation: "references"; media: string }
  | { operation: "render_html"; reader: string; frame: boolean; attachments: AttachmentLinks }
  | { operation: "render_markdown"; reader: string; attachments: AttachmentLinks }

try {
  // Each request has a JSON header line followed by the original page text.
  const input = await Bun.stdin.text()
  const separator = input.indexOf("\n")
  const header = JSON.parse(input.slice(0, separator)) as Request
  const text = input.slice(separator + 1)
  let output: ArtifactOutput
  switch (header.operation) {
    case "references":
      output = JSON.stringify(referenceNames(text, header.media))
      break
    case "render_html":
      output = renderHtml(text, new Map(header.attachments), header.reader, header.frame)
      break
    case "render_markdown":
      output = renderMarkdown(text, new Map(header.attachments), header.reader)
      break
    default:
      throw Error("Unknown artifact worker operation")
  }
  if (typeof output === "string") {
    if (Buffer.byteLength(output) > artifactRenderLimit) throw Error("Artifact exceeds the render limit")
    await Bun.write(Bun.stdout, output)
  } else {
    const writer = Bun.stdout.writer({ highWaterMark: 64 * 1024 })
    for (const part of output) {
      const written = writer.write(part)
      if (typeof written !== "number") await written
    }
    await writer.end()
  }
} catch {
  // Input is private artifact content.
  process.exitCode = 1
}
