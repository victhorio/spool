import { decodeHTML } from "entities"
import { html, parse, type DefaultTreeAdapterTypes } from "parse5"

type Category = "comment" | "text" | "reader_anchor" | "descriptive_attribute" |
  "script" | "style" | "template_or_noscript" | "resource_attribute" | "other_attribute" | "unparsed"
type Range = { startOffset: number; endOffset: number }

const knownSafe = new Set<Category>(["comment", "text", "reader_anchor", "descriptive_attribute"])
const descriptions = new Set(["id", "class", "title", "alt", "role"])
const resources = new Set(["href", "src", "srcset", "poster", "background", "action", "formaction", "ping", "srcdoc"])

function readerAnchor(value: string, origins: readonly string[]) {
  const path = value.trim().split(/[?#]/, 1)[0]!
  const readerPath = /^\/artifacts\/art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$/
  return readerPath.test(path) || origins.some(origin => origin && path.startsWith(origin) && readerPath.test(path.slice(origin.length)))
}

// This parses a temporary copy with the proved source destinations masked.
// No text found here is removed or edited in the document being migrated.
export function inspectResidualHtml(
  source: string,
  origins: readonly string[],
  hasMention: (part: string) => boolean,
  count: (category: Category) => void,
) {
  const nodes: { node: DefaultTreeAdapterTypes.Node; context?: Category }[] = [
    { node: parse(source, { sourceCodeLocationInfo: true }) },
  ]
  const recognized: Range[] = []
  let blocked = false
  function account(range: Range | null | undefined, category: Category) {
    if (!range || !hasMention(source.slice(range.startOffset, range.endOffset))) return
    recognized.push(range)
    count(category)
    if (!knownSafe.has(category)) blocked = true
  }
  while (nodes.length) {
    const { node, context } = nodes.pop()!
    if ("tagName" in node) {
      const tag = node.tagName
      const childContext = tag === "script" || tag === "style" ? tag
        : tag === "noscript" || tag === "template" ? "template_or_noscript" : context
      for (const attribute of node.attrs) {
        const name = attribute.name
        const descriptive = descriptions.has(name) || name.startsWith("aria-")
        const category = context ?? (tag === "a" && node.namespaceURI === html.NS.HTML &&
          name === "href" && readerAnchor(attribute.value, origins) ? "reader_anchor"
          : descriptive ? "descriptive_attribute" : name === "style" ? "style"
          : resources.has(name) ? "resource_attribute" : "other_attribute")
        account(node.sourceCodeLocation?.attrs?.[name], category)
      }
      if (tag === "template" && "content" in node) {
        nodes.push({ node: node.content as DefaultTreeAdapterTypes.DocumentFragment, context: childContext })
      }
      for (const child of node.childNodes) nodes.push({ node: child, context: childContext })
    } else if ("childNodes" in node) {
      for (const child of node.childNodes) nodes.push({ node: child, context })
    } else if ("value" in node) {
      const range = node.sourceCodeLocation
      // Tree recovery can merge text across markup that it then omits. Only
      // classify the range as inert text when all of it belongs to this node.
      const category = context ?? (range && node.value === decodeHTML(
        source.slice(range.startOffset, range.endOffset).replace(/\r\n?/g, "\n"),
      ) ? "text" : "unparsed")
      account(range, category)
    } else if ("data" in node) account(node.sourceCodeLocation, context ?? "comment")
  }
  // Parser recovery can omit an attribute or a tag entirely. Do not infer
  // safety for a mention unless its actual source range was accounted for.
  const pieces: string[] = []
  let cursor = 0
  for (const { startOffset, endOffset } of recognized.sort((a, b) => a.startOffset - b.startOffset)) {
    if (startOffset >= cursor) pieces.push(source.slice(cursor, startOffset), " ")
    cursor = Math.max(cursor, endOffset)
  }
  pieces.push(source.slice(cursor))
  if (hasMention(pieces.join(""))) {
    count("unparsed")
    blocked = true
  }
  return !blocked
}
