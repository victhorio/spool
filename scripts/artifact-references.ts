import { escapeAttribute } from "entities"
import { html as htmlNames, parse, type DefaultTreeAdapterTypes as Tree } from "parse5"

const whitespace = /[\t\n\f\r ]/
const trim = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
const renderLimit = 64 * 1024 * 1024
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
type Attribute = { name: string; value: string; location?: Location }

function visitHtml(source: string, locations: boolean, visit: (attribute: Attribute) => void) {
  const document = parse(source, { sourceCodeLocationInfo: locations })
  let hasBase = false
  let doctypeEnd = 0
  const nodes: Tree.ChildNode[] = [...document.childNodes].reverse()
  while (nodes.length) {
    const node = nodes.pop()!
    if (!("tagName" in node)) {
      if (node.nodeName === "#documentType") doctypeEnd = node.sourceCodeLocation?.endOffset ?? 0
      continue
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!)
    if (node.namespaceURI !== htmlNames.NS.HTML) continue
    const { tagName, attrs } = node
    if (tagName === "base" && attrs.some(attribute => attribute.name === "href")) hasBase = true
    const parent = node.parentNode
    const picture = parent && "tagName" in parent && parent.tagName === "picture" && parent.namespaceURI === htmlNames.NS.HTML
    const allowed = tagName === "img" ? ["src", "srcset"] : tagName === "a" ? ["href"]
      : tagName === "source" && picture ? ["srcset"] : []
    for (const { name, value } of attrs) {
      if (allowed.includes(name)) visit({ name, value, location: node.sourceCodeLocation?.attrs?.[name] })
    }
  }
  return { hasBase, doctypeEnd }
}

function markdownHtml(text: string): string {
  return Bun.markdown.html(text, { noHtmlBlocks: true, noHtmlSpans: true, autolinks: true })
}

export function referenceNames(text: string, media: string): string[] {
  if (media !== "text/html" && media !== "text/markdown") return []
  const html = media === "text/markdown" ? markdownHtml(text) : text
  const names = new Set<string>()
  const { hasBase } = visitHtml(html, false, ({ name, value }) => {
    for (const { start, end } of sources(value, name === "srcset")) {
      const reference = attachmentReference(value.slice(start, end))
      if (reference) names.add(reference.name)
    }
  })
  return hasBase ? [] : [...names]
}

// A null replacement erases an unsafe Markdown destination; undefined keeps a URL as written.
function rewriteHtml(html: string, destination: (url: string, attribute: string) => string | null | undefined,
  ready = ""): string {
  const edits: (Location & { text: string })[] = []
  let size = Buffer.byteLength(html)
  const { hasBase, doctypeEnd } = visitHtml(html, true, ({ name, value, location }) => {
    if (!location) return
    let endOfEdit = 0
    let replacement = ""
    let erase = false
    for (const { start, end } of sources(value, name === "srcset")) {
      const replacementUrl = destination(value.slice(start, end), name)
      if (replacementUrl === undefined) continue
      if (replacementUrl === null) { erase = true; break }
      replacement += value.slice(endOfEdit, start) + replacementUrl
      endOfEdit = end
    }
    if (!erase && !endOfEdit) return
    const attribute = erase ? "" : `${name}="${escapeAttribute(replacement + value.slice(endOfEdit))}"`
    size += Buffer.byteLength(attribute) - Buffer.byteLength(html.slice(location.startOffset, location.endOffset))
    if (size > renderLimit) throw Error("Artifact exceeds the render limit")
    edits.push({ ...location, text: attribute })
  })
  if (hasBase) edits.length = 0
  if (ready) edits.push({ startOffset: doctypeEnd, endOffset: doctypeEnd, text: ready })
  if (!edits.length) return html
  const output: string[] = []
  let offset = 0
  for (const { startOffset, endOffset, text } of edits.sort((left, right) => left.startOffset - right.startOffset)) {
    if (startOffset < offset) continue
    output.push(html.slice(offset, startOffset), text)
    offset = endOffset
  }
  output.push(html.slice(offset))
  return output.join("")
}

function scopedUrl(url: string, urls: ReadonlyMap<string, string>) {
  const reference = attachmentReference(url)
  const attachment = reference && urls.get(reference.name)
  return attachment ? attachment + reference.suffix : undefined
}

export function renderHtml(html: string, urls: ReadonlyMap<string, string>, reader: string, frame: boolean): string {
  if (!frame && !urls.size && !reader) return html
  const target = JSON.stringify(reader).replaceAll("<", "\\u003c")
  const ready = frame ? `<script>addEventListener("load", () => parent.postMessage({type:"spool-artifact-ready",path:location.pathname}, ${target}));</script>` : ""
  return rewriteHtml(html, (url, name) => scopedUrl(url, urls) ??
    (reader && name === "href" && /^\/(?:artifacts(?:\/|$)|sessions\/)/.test(url) ? reader + url : undefined), ready)
}

export function renderMarkdown(text: string, urls: ReadonlyMap<string, string>): string {
  const html = markdownHtml(text)
  if (!html.includes(" href=") && !html.includes(" src=")) return html
  return rewriteHtml(html, (value, name) => {
    const attachment = scopedUrl(value, urls)
    if (attachment) return attachment
    if (/%(?![0-9a-f]{2})/i.test(value)) return null
    if (name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i.test(value)) return
    try {
      const url = new URL(value, "https://spool.invalid")
      if (url.protocol === "https:" || url.protocol === "http:" || (name === "href" && url.protocol === "mailto:")) return
    } catch { /* Render malformed destinations as text. */ }
    return null
  })
}
