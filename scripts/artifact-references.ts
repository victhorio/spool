import { escapeAttribute } from "entities"
import { parseArtifactTree } from "./artifact-html-tree"

const whitespace = /[\t\n\f\r ]/
const trim = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
export const artifactRenderLimit = 64 * 1024 * 1024
// eslint-disable-next-line no-control-regex -- Attachment names cannot contain controls.
const unsafeName = /[/\\:\x00-\x1f\x7f-\x9f]/

function attachmentReference(url: string) {
  const value = url.replace(trim, "")
  const path = value.split(/[?#]/, 1)[0]!
  const basename = path.replace(/^(?:\.\/)+/, "")
  if (!basename || unsafeName.test(basename)) return
  try {
    const name = decodeURIComponent(basename)
    if (name && name !== "." && name !== ".." && !unsafeName.test(name) && Buffer.byteLength(name) <= 255) {
      return { name, suffix: value.slice(path.length) }
    }
  } catch { /* Invalid URL encoding cannot refer to an uploaded name. */ }
}

type Source = { start: number; end: number }

function validDescriptors(value: string) {
  let width = false
  let height = false
  let density = false
  for (const descriptor of value.split(/[\t\n\f\r ]+/)) {
    if (!descriptor) continue
    if (/^[0-9]+w$/.test(descriptor) && parseInt(descriptor) > 0 && !width && !density) width = true
    else if (/^[0-9]+h$/.test(descriptor) && parseInt(descriptor) > 0 && !height && !density) height = true
    else if (/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?x$/.test(descriptor) &&
      Number.isFinite(Number(descriptor.slice(0, -1))) && !width && !height && !density) density = true
    else return false
  }
  return !height || width
}

function* sources(value: string, srcset: boolean): Generator<Source> {
  if (!srcset) {
    const start = value.search(/[^\t\n\f\r ]/)
    if (start !== -1) yield { start, end: value.replace(/[\t\n\f\r ]+$/, "").length }
    return
  }
  let offset = 0
  while (offset < value.length) {
    while (offset < value.length && (value[offset] === "," || whitespace.test(value[offset]!))) offset++
    const start = offset
    while (offset < value.length && !whitespace.test(value[offset]!)) offset++
    let end = offset
    while (end > start && value[end - 1] === ",") end--
    if (end !== offset) {
      if (end > start) yield { start, end }
      continue
    }
    let inParens = false
    while (offset < value.length) {
      const character = value[offset]
      if (character === "," && !inParens) break
      if (character === "(") inParens = true
      if (character === ")") inParens = false
      offset++
    }
    if (end > start && validDescriptors(value.slice(end, offset))) yield { start, end }
    offset++
  }
}

type Location = { startOffset: number; endOffset: number }
type Attribute = { name: string; value: string; location?: Location; download: boolean }
const referenceAttributes = new Map([
  ["a", ["href"]],
  ["img", ["src", "srcset"]],
  ["source", ["srcset"]],
])

function visitHtml(source: string, locations: boolean, visit: (attribute: Attribute) => void) {
  const tree = parseArtifactTree(source, locations, referenceAttributes)
  let hasBase = false
  for (const node of tree.elements()) {
    const tagName = tree.htmlTag(node)
    if (!tagName) continue
    if (tagName === "base" && tree.attrList(node).some(attribute => attribute.name === "href")) hasBase = true
    const allowed = referenceAttributes.get(tagName)
    if (!allowed) continue
    if (tagName === "source") {
      const parent = tree.parentOf(node)
      if (parent === null || tree.htmlTag(parent) !== "picture") continue
    }
    const attributes = tree.attrList(node)
    const download = locations && tagName === "a" && attributes.some(attribute => attribute.name === "download")
    for (const { name, value } of attributes) {
      if (allowed.includes(name)) visit({ name, value, location: locations ? tree.attributeRange(node, name) : undefined, download })
    }
  }
  return { hasBase, doctypeEnd: tree.doctypeEnd }
}

function markdownHtml(text: string): string {
  return Bun.markdown.html(text, { noHtmlBlocks: true, noHtmlSpans: true, autolinks: true })
}

function hasMarkdownDestinations(html: string) {
  return html.includes(" href=") || html.includes(" src=")
}

export function referenceNames(text: string, media: string): string[] {
  if (media !== "text/html" && media !== "text/markdown") return []
  const html = media === "text/markdown" ? markdownHtml(text) : text
  if (media === "text/markdown" && !hasMarkdownDestinations(html)) return []
  const names = new Set<string>()
  const { hasBase } = visitHtml(html, false, ({ name, value }) => {
    for (const { start, end } of sources(value, name === "srcset")) {
      const reference = attachmentReference(value.slice(start, end))
      if (reference) names.add(reference.name)
    }
  })
  return hasBase ? [] : [...names]
}

type Edit = Location & { text: string }
export type ArtifactOutput = string | Iterable<string>

function editSize(html: string, edit: Edit) {
  return Buffer.byteLength(edit.text) - Buffer.byteLength(html.slice(edit.startOffset, edit.endOffset))
}

// A null replacement erases an unsafe Markdown destination; undefined keeps a URL as written.
function rewriteHtml(html: string, destination: (url: string, attribute: Attribute) => string | null | undefined,
  ready = ""): ArtifactOutput {
  const edits: Edit[] = []
  let size = Buffer.byteLength(html)
  const { hasBase, doctypeEnd } = visitHtml(html, true, attribute => {
    const { name, value, location } = attribute
    if (!location) return
    let endOfEdit = 0
    let replacement = ""
    let erase = false
    for (const { start, end } of sources(value, name === "srcset")) {
      const replacementUrl = destination(value.slice(start, end), attribute)
      if (replacementUrl === undefined) continue
      if (replacementUrl === null) { erase = true; break }
      replacement += value.slice(endOfEdit, start) + replacementUrl
      endOfEdit = end
    }
    if (!erase && !endOfEdit) return
    const text = erase ? "" : `${name}="${escapeAttribute(replacement + value.slice(endOfEdit))}"`
    const edit = { ...location, text }
    size += editSize(html, edit)
    if (size > artifactRenderLimit) throw Error("Artifact exceeds the render limit")
    edits.push(edit)
  })
  if (hasBase) {
    edits.length = 0
    size = Buffer.byteLength(html)
  }
  if (ready) {
    edits.push({ startOffset: doctypeEnd, endOffset: doctypeEnd, text: ready })
    size += Buffer.byteLength(ready)
  }
  if (!edits.length) return html
  edits.sort((left, right) => left.startOffset - right.startOffset)
  let count = 0
  let offset = 0
  for (const edit of edits) {
    // HTML error recovery can reconstruct a node from the same source tag.
    if (edit.startOffset < offset) {
      size -= editSize(html, edit)
      continue
    }
    edits[count++] = edit
    offset = edit.endOffset
  }
  if (size > artifactRenderLimit) throw Error("Artifact exceeds the render limit")
  edits.length = count
  return editedHtml(html, edits)
}

function* editedHtml(html: string, edits: Edit[]) {
  let offset = 0
  for (const { startOffset, endOffset, text } of edits) {
    yield html.slice(offset, startOffset)
    yield text
    offset = endOffset
  }
  yield html.slice(offset)
}

function scopedUrl(url: string, urls: ReadonlyMap<string, string>, download = false) {
  const reference = attachmentReference(url)
  const attachment = reference && urls.get(reference.name)
  if (!attachment) return
  const suffix = reference.suffix
  if (!download) return attachment + suffix
  // An opaque sandbox origin needs an attachment response even for an HTML download link.
  return attachment + "?download=1" + (suffix.startsWith("?") ? "&" + suffix.slice(1) : suffix)
}

function readerUrl(url: string, name: string, reader: string) {
  if (reader && name === "href" && /^\/(?:artifacts(?:[/?#]|$)|sessions\/)/.test(url)) return reader + url
}

export function renderHtml(html: string, urls: ReadonlyMap<string, string>, reader: string, frame: boolean): ArtifactOutput {
  if (!frame && !urls.size && !reader) return html
  const target = JSON.stringify(reader).replaceAll("<", "\\u003c")
  const ready = frame ? `<script>addEventListener("load", () => parent.postMessage({type:"spool-artifact-ready",path:location.pathname}, ${target}));</script>` : ""
  return rewriteHtml(html, (url, { name, download }) => scopedUrl(url, urls, download) ?? readerUrl(url, name, reader), ready)
}

export function renderMarkdown(text: string, urls: ReadonlyMap<string, string>, reader: string): ArtifactOutput {
  const html = markdownHtml(text)
  if (!hasMarkdownDestinations(html)) return html
  return rewriteHtml(html, (value, { name }) => {
    const attachment = scopedUrl(value, urls)
    if (attachment) return attachment
    if (/%(?![0-9a-f]{2})/i.test(value)) return null
    if (name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i.test(value)) return
    try {
      const url = new URL(value, "https://spool.invalid")
      if (url.protocol === "https:" || url.protocol === "http:" || (name === "href" && url.protocol === "mailto:")) {
        return readerUrl(value, name, reader)
      }
    } catch { /* Render malformed destinations as text. */ }
    return null
  })
}
