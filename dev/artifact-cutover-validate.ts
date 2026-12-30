import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { renderHtml } from "../scripts/artifact-references"
import { loadLegacyHtml } from "../scripts/artifact-cutover/legacy-html"
import { plan, sha256, type DocumentRow, type ImageRow, type Snapshot } from "../scripts/artifact-cutover/plan"

const reader = "https://reader.example"
const origins = { reader, shareReader: reader }
const source = "11111111-1111-1111-1111-111111111111"
const otherSource = "22222222-2222-2222-2222-222222222222"
const share = "33333333-3333-3333-3333-333333333333"
const alphabet = "abcdefghijkmnpqrstuvwxyz23456789"
const legacyHtml = await loadLegacyHtml(fileURLToPath(new URL("..", import.meta.url)))

function id(number: number) {
  let suffix = ""
  for (let i = 0; i < 12; i++) {
    suffix = alphabet[number % alphabet.length]! + suffix
    number = Math.floor(number / alphabet.length)
  }
  return `art_${suffix}`
}

const path = (id: string) => `/artifacts/${id}/content`
const markdown = "text/markdown"
const html = "text/html"
const png = "image/png"
const webp = "image/webp"

function document(number: number, text: string, mediaType: string = html, token: string | null = null): DocumentRow {
  return { document_id: id(number), source_id: source, old_revision: "42", old_media_type: mediaType, old_share_token: token,
    old_sha256: sha256(text), text }
}

function image(number: number, sourceId = source): ImageRow {
  return { image_id: id(number), source_id: sourceId, old_revision: "13", old_media_type: number % 2 ? png : webp,
    old_share_token: null, old_sha256: sha256("synthetic bytes"), size: 15 }
}

function snapshot(documents: DocumentRow[], images: ImageRow[], liveNonImages: string[] = []): Snapshot {
  return { documents, images, live_ids: [...documents.map(doc => doc.document_id), ...images.map(pic => pic.image_id), ...liveNonImages],
    edges: [], pending: 0, references_sha256: sha256("") }
}

// Mirror the inventory shape; all strings and bytes are synthetic.
const all = snapshot([], [])
const unchanged: string[] = []
let number = 1
let publicAnchors = 0
for (const [index, count] of [7, 7, 6, 6, 6, 6, 6, 6, 6, 6, 5, 5, 5, 4, 3, 3].entries()) {
  const media = index < 13 ? html : markdown
  const shared = index < 3
  let text = media === html ? "<!doctype html>\r\n雪 <style>.x { color: blue }</style><script>const path = '/other/page'</script>" : "# 雪\n\n"
  const documentId = id(200 + index)
  for (let i = 0; i < count; i++) {
    const pic = image(number, number <= 5 ? otherSource : source)
    number++
    all.images.push(pic)
    all.edges.push({ document_id: documentId, image_id: pic.image_id, embedded: true })
    const relative = path(pic.image_id)
    const destination = (i % 2 ? reader : "") + relative
    if (media === html) {
      text += `<img src='${destination}?v=1&amp;x=2#image' alt="synthetic">`
      if (shared && publicAnchors < 18) {
        text += `<a href="${relative}" target="_blank">View image</a>`
        publicAnchors++
      }
    } else {
      text += i % 2 ? `![image][pic-${i}]\r\n\r\n[pic-${i}]: <${destination}> "reference"\r\n\r\n` : `![image](${relative})\n\n`
    }
  }
  if (index >= 3 && index <= 9) {
    for (let i = 0; i < [3, 3, 2, 2, 2, 1, 1][index - 3]!; i++) {
      const pic = image(100 + index * 3 + i)
      all.images.push(pic)
      all.edges.push({ document_id: documentId, image_id: pic.image_id, embedded: false })
      const literal = `<a href="${path(pic.image_id)}">Standalone</a>`
      text += literal
      unchanged.push(literal)
    }
    if (index < 7) {
      const pic = image(140 + index)
      all.images.push(pic)
      all.edges.push({ document_id: documentId, image_id: pic.image_id, embedded: false })
      const literal = `<a href="/artifacts/${pic.image_id}">Reader page</a>`
      text += literal
      unchanged.push(literal)
    }
  }
  if (index >= 13) {
    for (let i = 0; i < 7; i++) {
      const item = id(300 + index * 7 + i)
      all.live_ids.push(item)
      const literal = `[other](${path(item)})\n\n`
      text += literal
      unchanged.push(literal)
    }
    for (let i = 0; i < (index === 15 ? 6 : 5); i++) {
      const literal = `[missing](${path(id(500 + index * 6 + i))})\n\n`
      text += literal
      unchanged.push(literal)
    }
  }
  all.documents.push(document(200 + index, text, media, shared ? share : null))
}
const other = id(350)
all.documents.push(document(220, path(other), "text/plain"))
all.live_ids.push(other, ...all.documents.map(doc => doc.document_id), ...all.images.map(pic => pic.image_id))
const converted = plan(all, origins, legacyHtml)
assert.deepEqual(converted.errors, {})
assert.deepEqual(converted.counts, {
  text_rows: 17, image_rows: 105, changed: 16, bindings: 87, html_bindings: 77, markdown_bindings: 10,
  cross_source: 5, nonembedded_pairs: 18, public_documents: 3, public_embeds: 20, public_anchors: 18,
  live_other_raw_mentions: 22, missing_raw_mentions: 16, changed_html_with_style_or_script: 13, residual_mentions: {},
})
const rewritten = converted.manifest.documents.map(doc => doc.new_text ?? "").join("\n")
for (const literal of unchanged) assert(rewritten.includes(literal))
for (const original of converted.originals) {
  const prior = all.documents.find(doc => doc.document_id === original.document_id)!
  assert.equal(original.text, prior.text)
  assert.equal(sha256(original.text), prior.old_sha256)
}
const pic = image(187)
const raw = path(pic.image_id)
const safe = `<!doctype html>\r\n雪 <picture><source srcset="${reader}${raw}?x=1&amp;y=2 1x, /other.png 2x"><img src='${raw}'></picture>`
function single(text: string, mediaType = html, token: string | null = share, embedded = true, settings = origins, reviewedDigest?: string) {
  const doc = document(222, text, mediaType, token)
  const input = snapshot([doc], [pic])
  input.edges.push({ document_id: doc.document_id, image_id: pic.image_id, embedded })
  return plan(input, settings, legacyHtml, reviewedDigest)
}
assert.equal(single(safe).manifest.documents[0]!.new_text, safe.replaceAll(reader + raw, pic.image_id + ".png").replaceAll(raw, pic.image_id + ".png"))
const download = safe + `<a download="figure.png" href="${raw}?v=2&amp;other=3#image">Save image</a>`
const result = single(download)
assert.deepEqual(result.errors, {})
assert(result.manifest.documents[0]?.new_text?.includes(`href="${pic.image_id}.png?v=2&amp;other=3#image"`))
assert.equal(result.counts.public_anchors, 1)
const active = single(`<img src="${raw}"><script>const raw="${raw}"</script><b style="background:url(${raw})">x</b>`)
assert.deepEqual(active.errors, { unclassified_destination: 1 })
assert.deepEqual(active.counts.residual_mentions, { style: 1, script: 1 })
const inert = `<p id="${pic.image_id}">${raw}</p><!-- ${raw} --><a href="/artifacts/${pic.image_id}">Standalone</a>`
const withMentions = single(`<img src="${raw}">${inert}`)
assert.deepEqual(withMentions.errors, {})
assert(withMentions.manifest.documents[0]?.new_text?.endsWith(inert))
assert.deepEqual(withMentions.counts.residual_mentions, { reader_anchor: 1, comment: 1, descriptive_attribute: 1, text: 1 })
const recovered = single(`<body><img src="${raw}">before<body data-note="${pic.image_id}">after`)
assert.deepEqual(recovered.errors, { unclassified_destination: 1 })
assert.deepEqual(recovered.counts.residual_mentions, { unparsed: 1 })
assert.deepEqual(single(`<img src="${raw}"><template><img src="${raw.replace("art_", "%61rt_")}"></template>`).counts.residual_mentions,
  { template_or_noscript: 1 })
assert.deepEqual(single(`<base href="${reader}/"><img src="${reader}${raw}">`).errors, { new_renderer_did_not_bind: 1 })
assert.deepEqual(single(`<img src="${reader}${raw}">`, html, share, true, { ...origins, shareReader: "" }).errors, { public_image_scope_differs: 1 })
assert.deepEqual(single(`<img src="${raw}">`, html, share, false).errors, { public_image_scope_differs: 1 })
assert.deepEqual(single(`![image](${raw})`, markdown).errors, { shared_markdown_would_expose_image: 1 })
assert.deepEqual(single(`![image][r] [standalone][r]\n\n[r]: ${raw}`, markdown, null).errors, { markdown_destination_disagrees: 1 })
assert.deepEqual(single(`![one](${raw}) ![two](${reader}${raw.replace("/artifacts/", "/ARTIFACTS/")})`, markdown, null).errors, { unclassified_destination: 1 })
assert.deepEqual(single(`![legacy maps an absolute URL](https://elsewhere.example${raw})`, markdown, null).errors, {})
assert.deepEqual(single(`![external stays external](https://elsewhere.example${raw}#image)`, markdown, null).errors, { markdown_original_destination_disagrees: 1 })
assert.deepEqual(single(`<img src="${raw}"><a href="${pic.image_id}.png">unrelated</a>`).errors, { name_collision: 1 })

// The authored reader URL stays both the dynamic image source and the
// navigation target. Only the separate static embed follows the attachment.
const script = (url: string) => `<script>\r\nconst figures = { example: "${url}" };\r\n` +
  `const key = "example"; document.getElementById("photo").src = figures[key];\r\n` +
  `document.getElementById("view").href = figures[key];\r\n</script>`
const staticEmbed = `<img id="photo" src="${raw}"><a id="view">Open</a>`
const reviewed = staticEmbed + script(reader + raw)
const convertedScript = (text: string, token: string | null = null) => single(text, html, token, true, origins, sha256(text))
const approved = convertedScript(reviewed)
assert.deepEqual(approved.errors, {})
assert.deepEqual(approved.counts.residual_mentions, { reviewed_script_raw_url: 1 })
assert.equal(approved.manifest.reviewed_script_document_sha256, sha256(reviewed))
const changed = approved.manifest.documents[0]!.new_text!
assert.equal(changed, `<img id="photo" src="${pic.image_id}.png"><a id="view">Open</a>` + script(reader + raw))
const attachment = "https://preview.example/p/synthetic/attachments/att_aaaaaaaaaaaa"
const parts = renderHtml(changed, new Map([[`${pic.image_id}.png`, attachment]]), reader, false)
const delivered = typeof parts === "string" ? parts : [...parts].join("")
assert(delivered.includes(`src="${attachment}"`) && delivered.endsWith(script(reader + raw)))
assert.deepEqual(legacyHtml(reviewed, reader, true).map(edit => edit.id), [pic.image_id])
assert.deepEqual(single(reviewed, html, null).errors, { unclassified_destination: 1 })
assert.deepEqual(single(reviewed + " ", html, null, true, origins, sha256(reviewed)).errors,
  { reviewed_script_document_mismatch: 1, unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed, share).errors, { reviewed_script_document_mismatch: 1, unclassified_destination: 1 })
assert.deepEqual(convertedScript(staticEmbed + script(raw)).counts.residual_mentions, { script_relative_raw_url: 1 })
assert.deepEqual(convertedScript(staticEmbed + script("https://other.example" + raw)).counts.residual_mentions, { script_other_origin: 1 })
assert.deepEqual(convertedScript(staticEmbed + script(reader + raw + "?v=2")).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed.replace("<script>", '<script type="module">')).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed.replace("<script>", '<script type=" text/javascript">')).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed.replace("<script>", '<script language="vbscript">')).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(staticEmbed + `<script>/* {x: "${reader}${raw}"} */</script>`).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed.replace("</script>", `const other = "${reader}${path(id(188))}";</script>`)).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed + script(reader + raw)).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(staticEmbed + `<template>${script(reader + raw)}</template>`).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed + script(reader + path(id(188)))).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(reviewed + script(reader + path(id(188)).replace("/artifacts", "/\\u0061rtifacts"))).errors, { unclassified_destination: 1 })
assert.deepEqual(convertedScript(script(reader + raw)).errors, { old_preview_did_not_embed: 1 })

const secondary = image(188)
const secondaryRaw = path(secondary.image_id)
const twoUrls = script(reader + raw).replace(`"${reader}${raw}" }`, `"${reader}${raw}", alternate: '${reader}${secondaryRaw}' }`)
function withStandalone(text: string, image: ImageRow = secondary, indexed = true) {
  const doc = document(222, text)
  const input = snapshot([doc], [pic, image])
  input.edges.push({ document_id: doc.document_id, image_id: pic.image_id, embedded: true })
  if (indexed) input.edges.push({ document_id: doc.document_id, image_id: image.image_id, embedded: false })
  return plan(input, origins, legacyHtml, sha256(text))
}
const approvedPair = withStandalone(staticEmbed + twoUrls)
assert.deepEqual(approvedPair.errors, {})
assert.deepEqual(approvedPair.manifest.bindings, [
  { document_id: id(222), image_id: pic.image_id, name: pic.image_id + ".png" },
])
assert.equal(approvedPair.counts.nonembedded_pairs, 1)
assert(approvedPair.manifest.documents[0]!.new_text!.endsWith(twoUrls))
assert.deepEqual(withStandalone(staticEmbed + twoUrls, secondary, false).errors, { unindexed_live_image_mention: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls, { ...secondary, old_share_token: share }).errors, { unclassified_destination: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls, { ...secondary, old_media_type: "image/gif" }).errors, { unclassified_destination: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls, { ...secondary, source_id: otherSource }).errors, { unclassified_destination: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls + `<img src="${secondaryRaw}">`).errors, { unclassified_destination: 1 })
const extraPoster = withStandalone(staticEmbed + twoUrls + `<video poster="${reader}${secondaryRaw}"></video>`)
assert.deepEqual(extraPoster.errors, { unclassified_destination: 1 })
assert.deepEqual(extraPoster.counts.residual_mentions, { resource_attribute: 1, reviewed_script_raw_url: 1 })
const extraStyle = withStandalone(staticEmbed + twoUrls + `<style>main { background-image: url('${reader}${secondaryRaw}') }</style>`)
assert.deepEqual(extraStyle.errors, { unclassified_destination: 1 })
assert.deepEqual(extraStyle.counts.residual_mentions, { style: 1, reviewed_script_raw_url: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls.replace(reader + secondaryRaw, secondaryRaw)).counts.residual_mentions, { script_relative_raw_url: 1 })
assert.deepEqual(withStandalone(staticEmbed + twoUrls.replace(reader + secondaryRaw, "https://other.example" + secondaryRaw)).counts.residual_mentions, { script_other_origin: 1 })
const separateObject = twoUrls.replace(`, alternate: '${reader}${secondaryRaw}'`, "")
  .replace("</script>", `const standalone = { alternate: '${reader}${secondaryRaw}' };</script>`)
assert.deepEqual(withStandalone(staticEmbed + separateObject).errors, { unclassified_destination: 1 })
const extraLiteral = twoUrls.replace(`' }`, `', duplicate: '${reader}${secondaryRaw}' }`)
assert.deepEqual(withStandalone(staticEmbed + extraLiteral).errors, { unclassified_destination: 1 })
console.log("Synthetic artifact image conversion and stop conditions passed.")
