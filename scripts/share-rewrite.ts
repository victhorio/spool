import { createHmac } from "node:crypto"
import { decodeHTML } from "entities"
import { marked } from "marked"
import { SAXParser } from "parse5-sax-parser"

type Share = { origin: string; reader: string; token: string; secret: string; revision: string }
type Retention = { operation: "references"; id: string; media: string }
type Preview = { operation: "preview"; reader: string; images: string; frame: boolean }
type Reference = { id: string; start: number; end: number; relative: boolean; anchor: boolean; path: string }
type Edit = { start: number; end: number; text: string }

const artifact = /^art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$/
const space = /[\t\n\f\r ]/
const maxBytes = 64 * 1024 * 1024

function* sources(value: string, srcset: boolean) {
  if (!srcset) {
    const start = value.search(/[^\t\n\f\r ]/)
    if (start !== -1) yield { start, url: value.slice(start).replace(/[\t\n\f\r ]+$/, "") }
    return
  }
  let start = 0
  while (start < value.length) {
    while (start < value.length && (value[start] === "," || space.test(value[start]!))) start++
    const from = start
    while (start < value.length && !space.test(value[start]!)) start++
    const candidate = value.slice(from, start)
    const url = candidate.replace(/,+$/, "")
    if (url) yield { start: from, url }
    if (url.length !== candidate.length) continue
    let parens = false
    while (start < value.length) {
      const character = value[start++]
      if (character === "," && !parens) break
      if (character === "(") parens = true
      if (character === ")") parens = false
    }
  }
}

function visitImageAttributes(html: string, visit: (value: string, raw: string, start: number, srcset: boolean, anchor: boolean) => void) {
  const parser = new SAXParser({ sourceCodeLocationInfo: true })
  let base = false
  let doctypeEnd = 0
  let pictures = 0
  parser.on("doctype", ({ sourceCodeLocation }) => { doctypeEnd = sourceCodeLocation?.endOffset ?? 0 })
  parser.on("endTag", ({ tagName }) => {
    if (tagName === "picture" && pictures > 0) pictures--
  })
  parser.on("startTag", ({ tagName, attrs, sourceCodeLocation }) => {
    if (tagName === "picture") pictures++
    const attributes = (sourceCodeLocation as { attrs?: Record<string, { startOffset: number; endOffset: number }> } | null | undefined)?.attrs
    if (!attributes) return
    if (tagName === "base" && attributes.href) base = true
    const names = tagName === "img" ? ["src", "srcset"]
      : tagName === "source" && pictures > 0 ? ["srcset"]
      : tagName === "a" ? ["href"] : []
    for (const name of names) {
      const location = attributes[name]
      if (!location) continue
      const attribute = html.slice(location.startOffset, location.endOffset)
      const assignment = /^[^=]+=[\t\n\f\r ]*/.exec(attribute)
      if (!assignment) continue
      let offset = assignment[0].length
      let end = attribute.length
      if (attribute[offset] === '"' || attribute[offset] === "'") {
        offset++
        end--
      }
      visit(attrs.find(attr => attr.name === name)?.value ?? "", attribute.slice(offset, end),
        location.startOffset + offset, name === "srcset", tagName === "a")
    }
  })
  parser.resume()
  parser.end(html)
  return { base, doctypeEnd }
}

function rewrite(html: string, reader: string, imageUrl: (id: string) => string, preview?: Preview): string {
  const references: Reference[] = []
  const readerLinks: Edit[] = []
  const { base, doctypeEnd } = visitImageAttributes(html, (_value, raw, offset, srcset, anchor) => {
    for (const { start, url } of sources(raw, srcset)) {
      const path = url.split(/[?#]/, 1)[0]!
      if (preview && anchor && /^\/(?:artifacts(?:\/|$)|sessions\/)/.test(path) && !path.endsWith("/content")) {
        readerLinks.push({ start: offset + start, end: offset + start, text: reader })
      }
      const separator = path.indexOf("/artifacts/")
      if (separator < 0 || !path.endsWith("/content")) continue
      const origin = path.slice(0, separator)
      const id = path.slice(separator + "/artifacts/".length, -"/content".length)
      if (!artifact.test(id) || (origin && origin.toLowerCase() !== reader.toLowerCase())) continue
      const from = offset + start
      references.push({ id, start: from, end: from + path.length, relative: !origin, anchor, path })
    }
  })
  const urls = new Map<string, string>()
  for (const { id, relative, anchor } of references) {
    if (anchor || (base && relative) || urls.has(id)) continue
    urls.set(id, imageUrl(id))
  }
  const edits = base ? [] : readerLinks
  for (const reference of references) {
    if (base && reference.relative) continue
    const text = urls.get(reference.id) ?? (preview && reference.anchor && reference.relative ? reader + reference.path : undefined)
    if (text) edits.push({ ...reference, text })
  }
  const frame = preview?.frame
  if (!edits.length && !frame) return html
  const ready = frame ? `<script>
addEventListener("load", () => parent.postMessage(
  {type:"spool-artifact-ready",path:location.pathname}, ${JSON.stringify(reader)}));
</script>` : ""
  const output: string[] = frame ? [html.slice(0, doctypeEnd), ready] : []
  let offset = frame ? doctypeEnd : 0
  let size = Buffer.byteLength(html) + ready.length
  edits.sort((left, right) => left.start - right.start)
  for (const edit of edits) {
    if (edit.start < offset) continue
    size += Buffer.byteLength(edit.text) - Buffer.byteLength(html.slice(edit.start, edit.end))
    if (size > maxBytes) throw Error("Artifact exceeds the render limit")
    output.push(html.slice(offset, edit.start), edit.text)
    offset = edit.end
  }
  output.push(html.slice(offset))
  return output.join("")
}

function rewriteShare(html: string, share: Share) {
  const key = Buffer.from(share.secret.replaceAll("-", ""), "hex")
  const message = Buffer.alloc(40)
  Buffer.from(share.token.replaceAll("-", ""), "hex").copy(message)
  message.writeBigInt64BE(BigInt(share.revision), 16)
  return rewrite(html, share.reader, (id) => {
    message.write(id, 24, "ascii")
    const proof = createHmac("sha256", key).update(message).digest("base64url")
    return `${share.origin}/a/${share.token}/image/${id}/${proof}`
  })
}

function percentDecode(value: string) {
  return value.replace(/(?:%[a-f0-9]{2})+/gi, run => new TextDecoder().decode(Buffer.from(run.replaceAll("%", ""), "hex")))
}

function imageReferences(document: string, media: string, text: string) {
  const ids = new Map<string, boolean>()
  const decoded = percentDecode(decodeHTML(text))
  for (let at = decoded.indexOf("art_"); at !== -1; at = decoded.indexOf("art_", at + 4)) {
    const id = decoded.slice(at, at + 16)
    if (id !== document && artifact.test(id)) ids.set(id, false)
  }
  const embed = (url: string, requireContent: boolean) => {
    const path = percentDecode(url.replace(/[\t\r\n]/g, "")).trim()
    const separator = path.indexOf("/artifacts/")
    if (separator === -1) return
    const reference = path.slice(separator + "/artifacts/".length).split(/[?#]/, 1)[0]!
    if (requireContent && !reference.endsWith("/content")) return
    const id = reference.replace(/\/content$/, "")
    if (id !== document && artifact.test(id)) ids.set(id, true)
  }
  if (media === "text/markdown") {
    marked.walkTokens(marked.lexer(text, { gfm: true }), token => {
      if (token.type === "image") embed(decodeHTML(token.href), false)
    })
  } else {
    visitImageAttributes(text, (value, _raw, _offset, srcset, anchor) => {
      if (!anchor) for (const { url } of sources(value, srcset)) embed(url, true)
    })
  }
  return [...ids].map(([id, embedded]) => ({ id, embedded }))
}

try {
  const input = await Bun.stdin.text()
  const separator = input.indexOf("\n")
  const header = JSON.parse(input.slice(0, separator)) as Share | Retention | Preview
  const text = input.slice(separator + 1)
  const result = !("operation" in header) ? rewriteShare(text, header)
    : header.operation === "references" ? JSON.stringify(imageReferences(header.id, header.media, text))
    : rewrite(text, header.reader, (id) => header.images + id, header)
  await Bun.write(Bun.stdout, result)
} catch {
  // Input is private artifact content. Do not log parser errors.
  process.exitCode = 1
}
