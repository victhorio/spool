import { decodeHTML } from "entities"
import { Marked } from "marked"
import { html, parse, serialize, type DefaultTreeAdapterTypes } from "parse5"
import { parseArtifactTree } from "../artifact-html-tree"
import { referenceNames, renderHtml, renderMarkdown } from "../artifact-references"
import type { LegacyHtml } from "./legacy-html"
import { inspectResidualHtml } from "./residual-html"

export type DocumentRow = {
  document_id: string
  source_id: string
  old_revision: string
  old_media_type: string
  old_share_token: string | null
  old_sha256: string
  text: string
}
export type ImageRow = {
  image_id: string
  source_id: string
  old_revision: string
  old_media_type: string
  old_share_token: string | null
  old_sha256: string | null
  size: number
}
export type Edge = { document_id: string; image_id: string; embedded: boolean }
type Binding = { document_id: string; image_id: string; name: string }
export type Snapshot = {
  documents: DocumentRow[]; images: ImageRow[]; edges: Edge[]; live_ids: string[]; pending: number; references_sha256: string
}
export type Origins = { reader: string; shareReader: string }
type Edit = { id: string; start: number; end: number }

const limit = 32 * 1024 * 1024
const privateMarkdownLimit = 2 * 1024 * 1024
const artifactId = "art_[abcdefghijkmnpqrstuvwxyz23456789]{12}"
const proofOrigin = "https://spool-cutover.invalid"
const proof = (id: string) => `${proofOrigin}/${id}`
const suffixes = new Map([["image/png", "png"], ["image/webp", "webp"]])
const attributeNames = new Map([["img", ["src"]]])

export function sha256(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex")
}

class Blocked extends Error {}
function requireProof(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Blocked(code)
}

function sourceWithEdits(text: string, edits: Edit[], replacement: (id: string) => string) {
  const parts: string[] = []
  let offset = 0
  for (const edit of edits) {
    requireProof(edit.start >= offset, "overlapping_destinations")
    parts.push(text.slice(offset, edit.start), replacement(edit.id))
    offset = edit.end
  }
  parts.push(text.slice(offset))
  return parts.join("")
}

function decodedText(text: string) {
  return decodeHTML(text).replace(/(?:%[a-f0-9]{2})+/gi, run =>
    Buffer.from(run.replaceAll("%", ""), "hex").toString())
}

function collectImageMentions(decoded: string, images: { has(id: string): boolean }) {
  const mentions = new Set<string>()
  // Find overlapping IDs as well as bare or URL-embedded mentions.
  for (let at = decoded.indexOf("art_"); at >= 0; at = decoded.indexOf("art_", at + 4)) {
    const id = decoded.slice(at, at + 16)
    if (images.has(id)) mentions.add(id)
  }
  return mentions
}

function outputText(output: string | Iterable<string>) {
  return typeof output === "string" ? output : [...output].join("")
}

function canonicalExpected(source: string, attachments: ReadonlySet<string>) {
  const document = parse(source)
  const nodes: DefaultTreeAdapterTypes.Node[] = [document]
  while (nodes.length) {
    const node = nodes.pop()!
    if ("childNodes" in node) for (const child of node.childNodes) nodes.push(child)
    if (!("tagName" in node) || node.namespaceURI !== html.NS.HTML || node.tagName !== "a" ||
        !node.attrs.some(attribute => attribute.name === "download")) continue
    const href = node.attrs.find(attribute => attribute.name === "href")
    if (!href) continue
    const base = href.value.trim().split(/[?#]/, 1)[0]!
    if (!attachments.has(base)) continue
    const suffix = href.value.trim().slice(base.length)
    href.value = base + "?download=1" + (suffix.startsWith("?") ? "&" + suffix.slice(1) : suffix)
  }
  return serialize(document)
}

function htmlEdits(doc: DocumentRow, edges: Map<string, Edge>, images: Map<string, ImageRow>, origins: Origins, legacyHtml: LegacyHtml) {
  const preview = legacyHtml(doc.text, origins.reader, true)
  const approved = preview.filter(edit => edges.get(edit.id)?.embedded)
  for (const id of edges.keys()) {
    if (edges.get(id)!.embedded) {
      requireProof(approved.some(edit => edit.id === id && !edit.anchor), "old_preview_did_not_embed")
    }
  }
  if (doc.old_share_token) {
    const publicEdits = legacyHtml(doc.text, origins.shareReader, false).filter(edit => images.has(edit.id))
    requireProof(publicEdits.length === approved.length &&
      publicEdits.every((edit, index) => edit.start === approved[index]?.start && edit.end === approved[index]?.end &&
        edit.id === approved[index]?.id && edit.anchor === approved[index]?.anchor), "public_image_scope_differs")
  }
  return { approved, scoped: new Set(preview.map(edit => edit.id)) }
}

// Match the old private reader's Markdown tokenizer and image destinations.
const oldMarkdown = new Marked({ gfm: true })

function oldMarkdownImages(text: string, destination: (href: string) => string | undefined) {
  const counts = new Map<string, number>()
  oldMarkdown.walkTokens(oldMarkdown.lexer(text), token => {
    if (token.type !== "image") return
    const id = destination(token.href)
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
  })
  return counts
}

const oldMarkdownArtifactImage = new RegExp(`^(?:https?://[^/]+)?/artifacts/(${artifactId})(?:/content)?$`)
const rawImagePath = new RegExp(`^/artifacts/(${artifactId})/content$`)

function legacyMarkdownId(href: string, reader: string) {
  const mapped = oldMarkdownArtifactImage.exec(href)?.[1]
  if (mapped) return mapped
  try {
    const origin = reader || proofOrigin
    const url = new URL(href, origin)
    if (url.origin === origin) return rawImagePath.exec(url.pathname)?.[1]
  } catch { /* Invalid destinations did not load. */ }
}

function markdownImages(html: string) {
  const tree = parseArtifactTree(html, false, attributeNames)
  const counts = new Map<string, number>()
  for (const node of tree.elements()) {
    if (tree.htmlTag(node) !== "img") continue
    const src = tree.attrList(node).find(attr => attr.name === "src")?.value.split(/[?#]/, 1)[0]
    if (src) counts.set(src, (counts.get(src) ?? 0) + 1)
  }
  return counts
}

function markdownEdits(doc: DocumentRow, approved: Map<string, string>, reader: string) {
  requireProof(Buffer.byteLength(doc.text) <= privateMarkdownLimit, "markdown_reader_limit")
  const markerPrefix = "spool-cutover-probe-"
  requireProof(!decodedText(doc.text).includes(markerPrefix), "name_collision")
  const candidates = new RegExp(`(?:(?:https?:)?//[^/\\s"'<>()[\\]\`]+)?/artifacts/(${artifactId})/content`, "g")
  const edits: Edit[] = []
  const probes: Edit[] = []
  const urls = new Map<string, string>()
  for (const match of doc.text.matchAll(candidates)) {
    const id = match[1]!
    if (!approved.has(id)) continue
    const edit = { id, start: match.index, end: match.index + match[0].length }
    const marker = `${markerPrefix}${edits.length}.png`
    probes.push({ ...edit, id: marker })
    urls.set(marker, proof(marker))
    edits.push(edit)
  }
  const changed = sourceWithEdits(doc.text, probes, marker => marker)
  const output = outputText(renderMarkdown(changed, urls, ""))
  const rendered = markdownImages(output)
  const destinations = new Map<string, number>()
  for (const match of output.matchAll(/https:\/\/spool-cutover\.invalid\/spool-cutover-probe-\d+\.png/g)) {
    destinations.set(match[0], (destinations.get(match[0]) ?? 0) + 1)
  }
  const oldSource = oldMarkdownImages(doc.text, href => legacyMarkdownId(href, reader))
  const oldProbe = oldMarkdownImages(changed, href => href.split(/[?#]/, 1)[0])
  const migrated = new Map<string, number>()
  for (const [index, probe] of probes.entries()) {
    const actual = rendered.get(proof(probe.id))
    // A reference definition may serve several images, but must not also
    // replace an independent link or a destination that was previously broken.
    requireProof(actual && actual === oldProbe.get(probe.id) && actual === destinations.get(proof(probe.id)),
      "markdown_destination_disagrees")
    const id = edits[index]!.id
    migrated.set(id, (migrated.get(id) ?? 0) + actual)
  }
  requireProof([...migrated].every(([id, count]) => oldSource.get(id) === count), "markdown_original_destination_disagrees")
  return edits
}

function rewriteDocument(
  doc: DocumentRow,
  edges: Map<string, Edge>,
  images: Map<string, ImageRow>,
  origins: Origins,
  legacyHtml: LegacyHtml,
  countResidual: (category: string) => void,
  reviewedScript: boolean,
) {
  const names = new Map<string, string>()
  for (const edge of edges.values()) {
    if (!edge.embedded) continue
    const image = images.get(edge.image_id)!
    const extension = suffixes.get(image.old_media_type)
    requireProof(extension && image.old_sha256, "unsupported_image")
    names.set(edge.image_id, `${edge.image_id}.${extension}`)
  }
  if (!names.size) {
    if (doc.old_share_token && doc.old_media_type === "text/html") {
      requireProof(!legacyHtml(doc.text, origins.shareReader, false).some(edit => images.has(edit.id)), "public_image_scope_differs")
    }
    return { text: null, bindings: [], anchors: 0, embedded: 0 }
  }
  requireProof(doc.old_media_type === "text/html" || doc.old_media_type === "text/markdown", "unsupported_document")
  requireProof(!(doc.old_media_type === "text/markdown" && doc.old_share_token), "shared_markdown_would_expose_image")
  const occupied = new Set(referenceNames(doc.text, doc.old_media_type))
  const decoded = decodedText(doc.text)
  requireProof(!decoded.includes(proofOrigin), "name_collision")
  for (const name of names.values()) {
    requireProof(!occupied.has(name) && !decoded.includes(name), "name_collision")
  }
  const legacy = doc.old_media_type === "text/html" ? htmlEdits(doc, edges, images, origins, legacyHtml) : undefined
  const edits = legacy?.approved ?? markdownEdits(doc, names, origins.reader)
  const touched = new Set(edits.map(edit => edit.id))
  requireProof(touched.size === names.size && [...names.keys()].every(id => touched.has(id)), "missing_destination")
  const spliceMarker = proof("converted")
  const residual = sourceWithEdits(doc.text, edits, () => spliceMarker)
  const mentions = (targets: ReadonlySet<string>) => (part: string) => collectImageMentions(decodedText(part), targets).size !== 0
  if (mentions(touched)(residual)) {
    if (doc.old_media_type === "text/markdown") {
      countResidual("markdown")
      throw new Blocked("unclassified_destination")
    }
    const standaloneImages = new Set<string>()
    if (reviewedScript && legacy) {
      for (const edge of edges.values()) {
        const image = images.get(edge.image_id)!
        if (!edge.embedded && !legacy.scoped.has(edge.image_id) && image.source_id === doc.source_id &&
            image.old_share_token === null && suffixes.has(image.old_media_type)) standaloneImages.add(edge.image_id)
      }
    }
    const review = reviewedScript ? { reader: origins.reader, staticImages: touched, standaloneImages, spliceMarker } : undefined
    const categories: string[] = []
    const readers = [origins.reader, origins.shareReader]
    const count = (category: string) => categories.push(category)
    let inspection = inspectResidualHtml(residual, readers, mentions(touched), count, review)
    if (inspection.safe && inspection.standalone) {
      // Only the second URL proved inside the reviewed script extends the
      // context check. Other unrelated standalone links are outside this edit.
      const targets = new Set([...touched, inspection.standalone])
      categories.length = 0
      inspection = inspectResidualHtml(residual, readers, mentions(targets), count, review)
    }
    for (const category of categories) countResidual(category)
    requireProof(inspection.safe, "unclassified_destination")
  }
  const text = sourceWithEdits(doc.text, edits, id => names.get(id)!)
  requireProof(Buffer.byteLength(text) <= limit, "page_size_limit")
  const resolved = new Set(referenceNames(text, doc.old_media_type))
  requireProof([...names.values()].every(name => resolved.has(name)), "new_renderer_did_not_bind")
  const mapped = new Map([...names].map(([id, name]) => [name, proof(id)]))
  if (doc.old_media_type === "text/html") {
    const legacyScoped = sourceWithEdits(doc.text, edits, proof)
    // The current renderer rebases ordinary reader links onto the authenticated
    // reader. Apply only that same rebase to the otherwise legacy destinations.
    const attachmentUrls = new Set(mapped.values())
    const readers = new Set([origins.reader, ...(doc.old_share_token ? [origins.shareReader] : [])])
    for (const reader of readers) {
      const rebased = outputText(renderHtml(legacyScoped, new Map(), reader, false))
      const actual = serialize(parse(outputText(renderHtml(text, mapped, reader, false))))
      requireProof(actual === canonicalExpected(rebased, attachmentUrls), "html_destination_disagrees")
    }
  } else {
    const seen = markdownImages(outputText(renderMarkdown(text, mapped, "")))
    requireProof([...names.keys()].every(id => seen.has(proof(id))), "markdown_destination_disagrees")
  }
  const bindings = [...names].map(([image_id, name]) => ({ document_id: doc.document_id, image_id, name }))
  const anchors = edits.filter(edit => "anchor" in edit && edit.anchor).length
  return { text, bindings, anchors, embedded: edits.length - anchors }
}

export function plan(snapshot: Snapshot, origins: Origins, legacyHtml: LegacyHtml, reviewedHtmlSha256?: string) {
  const errors: Record<string, number> = {}
  const blocked = (code: string) => { errors[code] = (errors[code] ?? 0) + 1 }
  if (snapshot.pending) blocked("legacy_reference_backfill")
  const images = new Map(snapshot.images.map(image => [image.image_id, image]))
  const liveIds = new Set(snapshot.live_ids)
  const edges = new Map<string, Map<string, Edge>>()
  for (const edge of snapshot.edges) {
    if (!images.has(edge.image_id)) continue
    let document = edges.get(edge.document_id)
    if (!document) edges.set(edge.document_id, document = new Map())
    document.set(edge.image_id, edge)
  }
  const counts = {
    text_rows: snapshot.documents.length, image_rows: images.size, changed: 0,
    bindings: 0, html_bindings: 0, markdown_bindings: 0, cross_source: 0, nonembedded_pairs: 0,
    public_documents: 0, public_embeds: 0, public_anchors: 0,
    live_other_raw_mentions: 0, missing_raw_mentions: 0, changed_html_with_style_or_script: 0,
  }
  const residualMentions: Record<string, number> = {}
  const countResidual = (category: string) => { residualMentions[category] = (residualMentions[category] ?? 0) + 1 }
  let reviewedScriptId: string | undefined
  if (reviewedHtmlSha256) {
    const matching = snapshot.documents.filter(doc => doc.old_sha256 === reviewedHtmlSha256)
    const doc = matching[0]
    if (matching.length === 1 && doc?.old_media_type === "text/html" && doc.old_share_token === null && origins.reader) {
      reviewedScriptId = doc.document_id
    } else blocked("reviewed_script_document_mismatch")
  }
  const originals: Pick<DocumentRow, "document_id" | "old_revision" | "old_sha256" | "text">[] = []
  const bindings: Binding[] = []
  const documents = snapshot.documents.map(({ text, ...doc }) => {
    let new_text: string | null = null
    const indexed = edges.get(doc.document_id) ?? new Map<string, Edge>()
    counts.nonembedded_pairs += [...indexed.values()].filter(edge => !edge.embedded).length
    for (const match of text.matchAll(/\/artifacts\/(art_[a-z0-9]{12})\/content/g)) {
      const id = match[1]!
      if (!liveIds.has(id)) counts.missing_raw_mentions++
      else if (!images.has(id)) counts.live_other_raw_mentions++
    }
    try {
      requireProof(sha256(text) === doc.old_sha256, "text_fingerprint")
      const mentions = collectImageMentions(decodedText(text), images)
      requireProof(![...mentions].some(id => id !== doc.document_id && !indexed.has(id)), "unindexed_live_image_mention")
      const result = rewriteDocument({ ...doc, text }, indexed, images, origins, legacyHtml, countResidual,
        doc.document_id === reviewedScriptId)
      new_text = result.text
      if (new_text !== null) {
        const { document_id, old_revision, old_sha256 } = doc
        originals.push({ document_id, old_revision, old_sha256, text })
        bindings.push(...result.bindings)
        counts.changed++
        counts.bindings += result.bindings.length
        counts.cross_source += result.bindings.filter(binding => images.get(binding.image_id)!.source_id !== doc.source_id).length
        if (doc.old_media_type === "text/html") {
          counts.html_bindings += result.bindings.length
          if (/<(?:style|script)\b/i.test(text)) counts.changed_html_with_style_or_script++
        } else counts.markdown_bindings += result.bindings.length
        if (doc.old_share_token) {
          counts.public_documents++
          counts.public_embeds += result.embedded
          counts.public_anchors += result.anchors
        }
      }
    } catch (error) {
      blocked(error instanceof Blocked ? error.message : "renderer_error")
    }
    return { ...doc, new_text }
  })
  if (reviewedScriptId && !residualMentions.reviewed_script_raw_url && Object.keys(errors).length === 0) {
    blocked("reviewed_script_not_proved")
  }
  return {
    manifest: {
      version: 1, legacy_origins: origins, references_sha256: snapshot.references_sha256,
      ...(reviewedHtmlSha256 ? { reviewed_script_document_sha256: reviewedHtmlSha256 } : {}),
      documents, bindings, images: snapshot.images,
    },
    originals, counts: { ...counts, residual_mentions: residualMentions }, errors,
  }
}
