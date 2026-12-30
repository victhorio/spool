import { parse as parseScript, type Node as ScriptNode } from "acorn"
import { decodeHTML } from "entities"
import { html, parse, type DefaultTreeAdapterTypes } from "parse5"

type Category = "comment" | "text" | "reader_anchor" | "descriptive_attribute" |
  "script" | "style" | "template_or_noscript" | "resource_attribute" | "other_attribute" | "unparsed" |
  "reviewed_script_raw_url" | "script_relative_raw_url" | "script_other_origin"
type Range = { startOffset: number; endOffset: number }
type ReviewedScript = {
  reader: string
  staticImages: ReadonlySet<string>
  standaloneImages: ReadonlySet<string>
  spliceMarker: string
}

const knownSafe = new Set<Category>(["comment", "text", "reader_anchor", "descriptive_attribute", "reviewed_script_raw_url"])
const descriptions = new Set(["id", "class", "title", "alt", "role"])
const resources = new Set(["href", "src", "srcset", "poster", "background", "action", "formaction", "ping", "srcdoc"])
const rawArtifactPath = /\/artifacts\/art_[a-z0-9]{12}\/content/

function readerAnchor(value: string, origins: readonly string[]) {
  const path = value.trim().split(/[?#]/, 1)[0]!
  const readerPath = /^\/artifacts\/art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$/
  return readerPath.test(path) || origins.some(origin => origin && path.startsWith(origin) && readerPath.test(path.slice(origin.length)))
}

type JsNode = ScriptNode & Record<string, unknown>
function jsNode(value: unknown): value is JsNode {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
}

function scriptUrls(source: string, sourceType: "script" | "module" = "script") {
  const nodes: unknown[] = [parseScript(source, { ecmaVersion: "latest", sourceType })]
  const propertyObjects = new Map<JsNode, JsNode>()
  const destinations: JsNode[] = []
  while (nodes.length) {
    const node = nodes.pop()
    if (!jsNode(node)) continue
    if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
      for (const property of node.properties) {
        if (jsNode(property) && property.type === "Property" && property.kind === "init" &&
            !property.computed && jsNode(property.value)) propertyObjects.set(property.value, node)
      }
    }
    if (node.type === "Literal" && typeof node.value === "string" && rawArtifactPath.test(node.value)) destinations.push(node)
    if (node.type === "TemplateElement" && typeof node.value === "object" && node.value !== null &&
      "cooked" in node.value && typeof node.value.cooked === "string" && rawArtifactPath.test(node.value.cooked)) destinations.push(node)
    for (const value of Object.values(node)) {
      if (jsNode(value)) nodes.push(value)
      else if (Array.isArray(value)) for (const child of value) if (jsNode(child)) nodes.push(child)
    }
  }
  return { destinations, propertyObjects }
}

function reviewedUrl(
  source: string,
  review: ReviewedScript,
  hasMention: (part: string) => boolean,
  foundStandalone: (id: string) => void,
): Category {
  const count = source.match(new RegExp(rawArtifactPath, "g"))?.length
  if (source.includes(review.spliceMarker) || (count !== 1 && count !== 2)) return "script"
  // The operator reviewed this exact program. Verify its literal AST shape,
  // without interpreting the program or inferring its runtime branches.
  let bound: JsNode | undefined
  let standalone: string | undefined
  let remainder = source
  try {
    const { destinations, propertyObjects } = scriptUrls(source)
    const object = propertyObjects.get(destinations[0]!)
    if (destinations.length !== count || !object) return "script"
    for (const literal of destinations) {
      if (propertyObjects.get(literal) !== object || typeof literal.value !== "string") return "script"
      const url = literal.value
      const token = source.slice(literal.start, literal.end)
      if (token !== `"${url}"` && token !== `'${url}'`) return "script"
      const target = /(\/artifacts\/(art_[abcdefghijkmnpqrstuvwxyz23456789]{12})\/content)$/.exec(url)
      if (!target) return "script"
      if (url === target[1]) return "script_relative_raw_url"
      if (url !== review.reader + target[1]) return "script_other_origin"
      const id = target[2]!
      if (review.staticImages.has(id)) {
        if (bound) return "script"
        bound = literal
      } else {
        if (!review.standaloneImages.has(id)) return "script"
        standalone = id
      }
    }
    for (const literal of destinations.sort((a, b) => b.start - a.start)) {
      remainder = remainder.slice(0, literal.start) + " " + remainder.slice(literal.end)
    }
  } catch { return "script" }
  if (!bound || hasMention(remainder)) return "script"
  if (standalone) foundStandalone(standalone)
  return "reviewed_script_raw_url"
}

function scriptElement(node: DefaultTreeAdapterTypes.ParentNode | null): node is DefaultTreeAdapterTypes.Element {
  return !!node && "tagName" in node && node.namespaceURI === html.NS.HTML && node.tagName === "script"
}

function scriptAttribute(node: DefaultTreeAdapterTypes.Element, name: string) {
  return node.attrs.find(attribute => attribute.name === name)?.value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").toLowerCase()
}

function classicInline(node: DefaultTreeAdapterTypes.Element) {
  if (node.attrs.some(attribute => attribute.name === "src")) return false
  const media = scriptAttribute(node, "type")
  const language = scriptAttribute(node, "language")
  return (!language || language === "javascript") && (!media || media === "text/javascript" || media === "application/javascript")
}

function otherScriptUrl(source: string, node: DefaultTreeAdapterTypes.Element) {
  if (rawArtifactPath.test(source)) return true
  // A URL hidden by JavaScript string escaping still counts.
  if (!source.includes("\\")) return false
  try { return scriptUrls(source, scriptAttribute(node, "type") === "module" ? "module" : "script").destinations.length > 0 }
  catch { return true }
}

// This parses a temporary copy with the proved source destinations masked.
// No text found here is removed or edited in the document being migrated.
export function inspectResidualHtml(
  source: string,
  origins: readonly string[],
  hasMention: (part: string) => boolean,
  count: (category: Category) => void,
  review?: ReviewedScript,
) {
  const nodes: { node: DefaultTreeAdapterTypes.Node; context?: Category }[] = [
    { node: parse(source, { sourceCodeLocationInfo: true }) },
  ]
  const recognized: Range[] = []
  let blocked = false
  let usedReview = false
  let standalone: string | undefined
  function account(range: Range | null | undefined, category: Category, extraUrl = false) {
    if (!range || (!extraUrl && !hasMention(source.slice(range.startOffset, range.endOffset)))) return
    recognized.push(range)
    count(category)
    if (!knownSafe.has(category)) blocked = true
  }
  while (nodes.length) {
    const { node, context } = nodes.pop()!
    if ("tagName" in node) {
      const tag = node.tagName
      const childContext = context ?? (tag === "script" || tag === "style" ? tag
        : tag === "noscript" || tag === "template" ? "template_or_noscript" : undefined)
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
      const sourceText = range ? source.slice(range.startOffset, range.endOffset) : ""
      const normalized = sourceText.replace(/\r\n?/g, "\n")
      if (review && scriptElement(node.parentNode)) {
        if (context === "script" && !usedReview && classicInline(node.parentNode) &&
            node.value === normalized && hasMention(sourceText)) {
          const category = reviewedUrl(sourceText, review, hasMention, id => { standalone = id })
          usedReview = category === "reviewed_script_raw_url"
          account(range, category)
          continue
        }
        if (otherScriptUrl(sourceText, node.parentNode)) {
          account(range, context ?? "script", true)
          continue
        }
      }
      // Tree recovery can merge text across markup that it then omits. Only
      // classify the range as inert text when all of it belongs to this node.
      const category = context ?? (range && node.value === decodeHTML(normalized) ? "text" : "unparsed")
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
  return { safe: !blocked, standalone }
}
