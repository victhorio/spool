import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { type Archive } from "./archive"
import { attachmentBatchType, maximumArtifactBytes } from "./artifact-api"
import { runArtifact } from "./artifacts"

const artifact_id = "art_abcdefghijkm"
const page_id = "page_abcdefghijkm"
const attachment_id = "att_abcdefghijkm"
const other_id = "att_23456789abcd"
const artifactRoute = `/v1/artifacts/${artifact_id}`
const pageRoute = `/v1/pages/${page_id}`
const pagesUrl = `/artifacts/${artifact_id}/pages/${page_id}`
const firstAttachment = `/v1/attachments/${attachment_id}/content`
const secondAttachment = `/v1/attachments/${other_id}/content`
const origin = "https://reader.example"

const receipt = { page_id, title: "Notes", revision: "1", url: pagesUrl }
const page = {
  ...receipt, artifact_id, type: "text/markdown", has_public_link: false,
  size: 4, content: "text", attachments: [], next_cursor: null,
}
const document = { artifact_id, title: "Plan", url: `/artifacts/${artifact_id}`, pages: [], attachments: [], next_cursor: null }
const file = { attachment_id, name: "café.txt", type: "text/plain", size: 4 }

function fake(answer: (route: string, init: RequestInit) => Response, base = origin) {
  const seen: { route: string; init: RequestInit }[] = []
  const archive: Archive = { url: base, async fetch(route, init) { seen.push({ route, init }); return answer(route, init) } }
  return {
    seen,
    async run(operation: Parameters<typeof runArtifact>[1], input: unknown) {
      return JSON.parse(await runArtifact(archive, operation, input, "ses_fixture"))
    },
  }
}

function raw(bytes: Uint8Array<ArrayBuffer>, size = bytes.byteLength, name?: string, type = "application/octet-stream") {
  return new Response(bytes, { headers: {
    "content-type": type, "content-length": String(size),
    ...(name ? { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : {}),
  } })
}

async function scratch(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "spool-artifact-test-"))
  const previous = process.env.TMPDIR
  process.env.TMPDIR = dir
  try { await run(dir) } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    await rm(dir, { recursive: true, force: true })
  }
}

test("artifact and page writes use distinct flat APIs; pagination and conflict details reach agents", async () => {
  const next = "opaque+index="
  const replies = [
    Response.json({ artifact_id }, { status: 201 }),
    Response.json(receipt, { status: 201 }),
    Response.json({ artifact_id, title: "Overview", url: document.url }),
    Response.json({ ...receipt, title: "Revised", revision: "2" }),
    Response.json({ error: { code: "page_title_conflict", title: "Notes" } }, { status: 409 }),
    Response.json({ error: { code: "edit_not_unique", edit: 0 } }, { status: 422 }),
    Response.json({ page_id }),
    Response.json({ ...document, pages: [{ ...receipt, type: page.type }], next_cursor: next, session: "0/3950" }),
    Response.json({ ...document, attachments: [file] }),
    Response.json({ artifacts: [{ artifact_id, title: "Plan", matching_pages: [{ page_id, title: receipt.title }] }], next_cursor: "next" }),
  ]
  const { run, seen } = fake(() => replies.shift()!)
  expect(await run("create_artifact", { title: "Plan" })).toEqual({ artifact_id })
  expect(await run("add_page", { artifact_id, title: "Notes", type: "markdown", content: "text" }))
    .toEqual({ ...receipt, url: origin + pagesUrl })
  expect(await run("update_artifact", { artifact_id, title: "Overview" }))
    .toEqual({ artifact_id, title: "Overview", url: origin + document.url })
  expect(await run("update_page", { page_id, expected_revision: "1", title: "Revised", content: "new", type: "text" })).toMatchObject({ revision: "2" })
  expect(await run("update_page", { page_id, expected_revision: "2", title: "Notes" }))
    .toEqual({ error: { code: "page_title_conflict", title: "Notes" } })
  const edits = [{ old: "n", new: "" }]
  expect(await run("update_page", { page_id, expected_revision: "2", title: "New", edits }))
    .toEqual({ error: { code: "edit_not_unique", edit: 0 } })
  expect(await run("update_page", { page_id, expected_revision: "2", delete: true })).toEqual({ page_id })
  expect(await run("read_artifact", { artifact_id })).toMatchObject({ next_cursor: next, session: "0/3950", pages: [{ url: origin + pagesUrl }] })
  expect(await run("read_artifact", { artifact_id, cursor: next })).toMatchObject({ next_cursor: null, attachments: [file] })
  expect(await run("find_artifacts", { query: "plan", limit: 4 })).toMatchObject({
    next_cursor: "next", artifacts: [{ artifact_id, url: origin + document.url, matching_pages: [{ page_id }] }],
  })
  expect(seen.map(({ route, init }) => [init.method ?? "GET", route])).toEqual([
    ["POST", "/v1/artifacts?session=ses_fixture"], ["POST", `${artifactRoute}/pages?title=Notes`],
    ["PATCH", artifactRoute], ["PUT", `${pageRoute}?expected_revision=1&title=Revised`],
    ["PATCH", pageRoute], ["PATCH", pageRoute], ["PATCH", pageRoute],
    ["GET", artifactRoute], ["GET", `${artifactRoute}?cursor=opaque%2Bindex%3D`],
    ["GET", "/v1/artifacts?query=plan&limit=4"],
  ])
  expect(seen[0]!.init.body).toBe(JSON.stringify({ title: "Plan" }))
  expect(seen[1]!.init.body).toBe("text")
  expect(seen[1]!.init.headers).toEqual({ "content-type": "text/markdown; charset=utf-8" })
  expect(JSON.parse(seen[5]!.init.body as string)).toEqual({ expected_revision: "2", title: "New", edits })
  expect(JSON.parse(seen[6]!.init.body as string)).toEqual({ expected_revision: "2", delete: true })
})

test("absolute page links use the configured reader prefix once", async () => {
  const base = `${origin}/prefix`
  const { run } = fake(() => Response.json({ ...page, url: `https://unused.example/prefix${pagesUrl}` }), base)
  expect(await run("read_page", { page_id })).toMatchObject({ url: base + pagesUrl })
})

test("incompatible success responses fail instead of producing broken links", async () => {
  const { run } = fake(route => route.endsWith("/pages") ? Response.json({})
    : Response.json({ artifacts: [{ id: artifact_id, title: "Old shape" }] }))
  expect(await run("add_page", { artifact_id, title: "Notes", type: "markdown", content: "text" }))
    .toEqual({ error: { code: "archive_unavailable" } })
  expect(await run("find_artifacts", {})).toEqual({ error: { code: "archive_unavailable" } })
})

test("preserve the server edit budget and raw download busy errors", async () => {
  const { run } = fake(route => route === pageRoute
    ? Response.json({ error: { code: "page_edit_limit_exceeded" } }, { status: 422 })
    : Response.json({ error: { code: "export_busy" } }, { status: 503 }))
  expect(await run("update_page", { page_id, expected_revision: "1", edits: [{ old: "x", new: "" }] }))
    .toEqual({ error: { code: "page_edit_limit_exceeded" } })
  await scratch(async dir => {
    expect(await run("download_attachments", { attachment_ids: [attachment_id] }))
      .toEqual({ error: { code: "export_busy" } })
    expect(await readdir(dir)).toEqual([])
  })
})

test("file uploads transmit exact binary, empty data and the complete UTF-8 batch frame", async () => {
  await scratch(async dir => {
    const first = path.join(dir, "café.PNG")
    const empty = path.join(dir, "empty.unrecognized-spool-test")
    const large = path.join(dir, "large.dat")
    const bytes = Uint8Array.of(0x89, 0x50, 0xff, 0x00)
    await Promise.all([writeFile(first, bytes), writeFile(empty, ""), writeFile(large, "")])
    await truncate(large, maximumArtifactBytes)
    const { run, seen } = fake(route => route.endsWith("/attachments")
      ? Response.json({ attachments: [file] }, { status: 201 }) : Response.json(receipt))

    await run("add_page", { artifact_id, title: "Image", path: first })
    expect(seen[0]!.init.headers).toEqual({ "content-type": "image/png" })
    expect(seen[0]!.init.body).toEqual(bytes)
    await run("upload_attachments", { artifact_id, paths: [empty, first] })
    expect(seen[1]!.route).toBe(`${artifactRoute}/attachments`)
    expect(seen[1]!.init.headers).toEqual({ "content-type": attachmentBatchType })
    const frame = seen[1]!.init.body as Uint8Array
    const newline = frame.indexOf(10)
    expect(JSON.parse(Buffer.from(frame.subarray(0, newline)).toString())).toEqual([
      { name: path.basename(empty), type: "application/octet-stream", size: 0 },
      { name: path.basename(first), type: "image/png", size: bytes.length },
    ])
    expect(frame.subarray(newline + 1)).toEqual(bytes)
    expect(await run("upload_attachments", { artifact_id, paths: [first, first] }))
      .toEqual({ error: { code: "attachment_name_conflict", name: path.basename(first) } })
    expect(await run("upload_attachments", { artifact_id, paths: [large] })).toEqual({ error: { code: "payload_too_large" } })
    expect(await run("add_page", { artifact_id, title: "Gone", path: `${first}.missing`, type: "png" }))
      .toEqual({ error: { code: "file_unreadable", path: `${first}.missing` } })
    expect(seen.length).toBe(2)
  })
})

test("home-relative file paths preserve symlink traversal before dot-dot", async () => {
  await scratch(async dir => {
    const target = path.join(dir, "target")
    await mkdir(path.join(target, "nested"), { recursive: true })
    await symlink(path.join(target, "nested"), path.join(dir, "link"))
    await writeFile(path.join(target, "notes.txt"), "selected")
    await writeFile(path.join(dir, "notes.txt"), "different")
    const child = Bun.spawn([process.execPath, "-e", `
      import { runArtifact } from ${JSON.stringify(new URL("./artifacts.ts", import.meta.url).href)}
      const archive = { url: ${JSON.stringify(origin)}, async fetch(_route, init) {
        console.log(Buffer.from(init.body).toString())
        return Response.json(${JSON.stringify(receipt)})
      } }
      console.log(await runArtifact(archive, "add_page", {
        artifact_id: ${JSON.stringify(artifact_id)}, title: "Notes", path: "~/link/../notes.txt",
      }))
    `], { env: { HOME: dir, TMPDIR: dir }, stdout: "pipe", stderr: "inherit" })
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(0)
    const [selected, result] = output.trim().split("\n")
    expect(selected).toBe("selected")
    expect(JSON.parse(result!)).toMatchObject({ page_id })
  })
})

test("only short complete unbound text returns inline, including exact UTF-8 boundary and empty content", async () => {
  await scratch(async () => {
    const content = "🎨".repeat(2048)
    const unicode = new TextEncoder().encode(content + "!")
    const full = [
      { ...page, content, size: 8192 },
      { ...page, content: "", size: 0 },
      { ...page, content: null, size: 8193 },
      { ...page, content: null, type: "image/png", size: 2 },
    ]
    const { run, seen } = fake((route) => route === pageRoute ? Response.json(full.shift())
      : full.length === 1 ? raw(unicode) : raw(Uint8Array.of(0, 255)))
    expect(await run("read_page", { page_id })).toMatchObject({ content, revision: "1", url: origin + pagesUrl })
    expect(await run("read_page", { page_id })).toMatchObject({ content: "" })
    const long = await run("read_page", { page_id })
    expect(long).not.toHaveProperty("content")
    expect(await readFile(long.path, "utf8")).toBe(content + "!")
    const binary = await run("read_page", { page_id })
    expect(path.extname(binary.path)).toBe(".png")
    expect(await readFile(binary.path)).toEqual(Buffer.from([0, 255]))
    expect(seen.map(x => x.route)).toEqual([pageRoute, pageRoute, pageRoute, `${pageRoute}/content?revision=1`, pageRoute, `${pageRoute}/content?revision=1`])
  })
})

test("complete page bundle spans manifest continuations and reserves its filename beside attachments", async () => {
  await scratch(async () => {
    const contents = Uint8Array.of(1, 2, 3, 4)
    const ordinary = { ...file, name: "page.md" }
    const secondary = { ...file, attachment_id: other_id, name: "observé.txt" }
    const attachmentBytes = Uint8Array.of(4, 3, 2, 1)
    const pinnedRoute = `${pageRoute}/content?revision=1`
    const { run, seen } = fake(route => {
      if (route === pageRoute) return Response.json({ ...page, content: null, attachments: [ordinary], next_cursor: "opaque" })
      if (route === `${pageRoute}?cursor=opaque`) return Response.json({ ...page, content: null, attachments: [secondary] })
      if (route === firstAttachment) return raw(attachmentBytes, 4, ordinary.name, file.type)
      if (route === secondAttachment) return raw(contents, 4, secondary.name, file.type)
      expect(route).toBe(pinnedRoute)
      return raw(contents)
    })
    const result = await run("read_page", { page_id })
    const dir = path.dirname(result.path)
    expect(path.extname(result.path)).toBe(".md")
    expect(path.basename(result.path)).not.toBe(ordinary.name)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(result.path)).mode & 0o777).toBe(0o600)
    expect((await readdir(dir)).sort()).toEqual([secondary.name, ordinary.name, path.basename(result.path)].sort())
    expect(await readFile(result.path)).toEqual(Buffer.from(contents))
    expect(await readFile(path.join(dir, ordinary.name))).toEqual(Buffer.from(attachmentBytes))
    expect(await readFile(path.join(dir, secondary.name))).toEqual(Buffer.from(contents))
    expect(seen.map(x => x.route)).toEqual([pageRoute, pinnedRoute, firstAttachment, `${pageRoute}?cursor=opaque`, secondAttachment])
  })
})

test("a stale or invalid pinned page leaves no files and skips all 64 attachment downloads", async () => {
  await scratch(async dir => {
    const data = Uint8Array.of(1, 2, 3, 4)
    const alphabet = "abcdefghijkmnpqrstuvwxyz23456789"
    const attachments = Array.from({ length: 64 }, (_, i) => ({
      ...file, attachment_id: `att_${alphabet[i % 32]}${alphabet[i >> 5]}abcdefghij`, name: `asset-${i}.txt`,
    }))
    const pinnedRoute = `${pageRoute}/content?revision=1`
    for (const failure of ["revision_conflict", "short", "oversized", "header"] as const) {
      const { run, seen } = fake(route => {
        if (route === pageRoute) return Response.json({ ...page, content: null, attachments })
        expect(route).toBe(pinnedRoute)
        if (failure === "revision_conflict") return Response.json({ error: { code: failure, current_revision: "2" } }, { status: 409 })
        if (failure === "short") return raw(data.subarray(0, 3), 4)
        if (failure === "oversized") return new Response(new ReadableStream({
          start(stream) {
            stream.enqueue(data)
            stream.enqueue(Uint8Array.of(5))
            stream.close()
          },
        }), { headers: { "content-type": "application/octet-stream", "content-length": "4" } })
        return raw(data, 4, undefined, "image/png")
      })
      const result = await run("read_page", { page_id })
      const expected = failure === "revision_conflict" ? { code: failure, current_revision: "2" }
        : { code: "download_incomplete" }
      expect(result).toEqual({ error: expected })
      expect(seen.map(x => x.route)).toEqual([pageRoute, pinnedRoute])
      expect(await readdir(dir)).toEqual([])
    }
  })
})

test("a local attachment collision removes the page bundle and preserves only page metadata", async () => {
  await scratch(async dir => {
    const probe = path.join(dir, file.name)
    const alias = "cafe\u0301.txt"
    await writeFile(probe, "")
    // Exercise a distinct alias on normalization-insensitive filesystems.
    const name = await Bun.file(path.join(dir, alias)).exists() ? alias : file.name
    await rm(probe)
    const other = { ...file, name, attachment_id: other_id }
    const data = Uint8Array.of(1, 2, 3, 4)
    const pinnedRoute = `${pageRoute}/content?revision=1`
    const { run, seen } = fake(route => {
      if (route === pageRoute) return Response.json({ ...page, has_public_link: true, content: null, attachments: [file, other] })
      if (route === pinnedRoute) return raw(data)
      return raw(data, 4, route === firstAttachment ? file.name : other.name, file.type)
    })
    expect(await run("read_page", { page_id })).toEqual({
      error: {
        code: "file_name_conflict", name, artifact_id, page_id, title: page.title, type: page.type,
        url: origin + pagesUrl, revision: page.revision, has_public_link: true,
      },
    })
    expect(seen.map(x => x.route)).toEqual([pageRoute, pinnedRoute, firstAttachment, secondAttachment])
    expect(await readdir(dir)).toEqual([])
  })
})

test("a conflicting manifest continuation removes the verified page and downloaded attachments", async () => {
  await scratch(async dir => {
    const data = Uint8Array.of(1, 2, 3, 4)
    const pinnedRoute = `${pageRoute}/content?revision=1`
    const cursorRoute = `${pageRoute}?cursor=opaque`
    for (const failure of ["revision_conflict", "wrong_revision", "wrong_page"] as const) {
      const { run, seen } = fake(route => {
        if (route === pageRoute) return Response.json({ ...page, content: null, attachments: [file], next_cursor: "opaque" })
        if (route === pinnedRoute) return raw(data)
        if (route === firstAttachment) return raw(data, 4, file.name, file.type)
        expect(route).toBe(cursorRoute)
        if (failure === "revision_conflict") return Response.json({ error: { code: failure, current_revision: "2" } }, { status: 409 })
        return Response.json({ ...page, content: null, ...(failure === "wrong_revision"
          ? { revision: "2" } : { page_id: "page_23456789abcd" }) })
      })
      const expected = failure === "revision_conflict" ? { code: failure, current_revision: "2" } : { code: "download_incomplete" }
      expect(await run("read_page", { page_id })).toEqual({ error: expected })
      expect(seen.map(x => x.route)).toEqual([pageRoute, pinnedRoute, firstAttachment, cursorRoute])
      expect(await readdir(dir)).toEqual([])
    }
  })
})

test("standalone attachment batches preserve duplicate filenames and roll back a partial download", async () => {
  await scratch(async dir => {
    const bytes = Uint8Array.of(1, 2, 3, 4)
    const ids = { attachment_ids: [attachment_id, other_id] }
    const failed = fake(route => raw(route === secondAttachment ? bytes.subarray(0, 3) : bytes, 4, file.name, file.type))
    expect(await failed.run("download_attachments", ids)).toEqual({ error: { code: "download_incomplete" } })
    expect(await readdir(dir)).toEqual([])

    const passed = fake(route => raw(route === firstAttachment ? bytes : new Uint8Array(), route === firstAttachment ? 4 : 0, file.name, file.type))
    const { attachments } = await passed.run("download_attachments", ids)
    expect(attachments.map((item: { attachment_id: string }) => item.attachment_id)).toEqual(ids.attachment_ids)
    expect(attachments.map((item: { path: string }) => path.basename(item.path))).toEqual([file.name, file.name])
    expect(path.dirname(path.dirname(attachments[1].path))).toBe(path.dirname(attachments[0].path))
    expect(await readFile(attachments[0].path)).toEqual(Buffer.from(bytes))
    expect((await stat(attachments[1].path)).size).toBe(0)
  })
})

test("standalone download cleans up when its path receipt cannot fit in the tool result", async () => {
  await scratch(async dir => {
    const deep = path.join(dir, "d".repeat(180), "d".repeat(180), "d".repeat(180))
    await mkdir(deep, { recursive: true })
    process.env.TMPDIR = deep
    const name = `"${"x".repeat(253)}"`
    const { run } = fake(() => raw(new Uint8Array(), 0, name, file.type))
    expect(await run("download_attachments", { attachment_ids: Array(64).fill(attachment_id) }))
      .toEqual({ error: { code: "response_too_large" } })
    expect(await readdir(deep)).toEqual([])
  })
})

test("invalid combinations never reach the archive", async () => {
  const { run, seen } = fake(() => { throw Error("Unexpected request") })
  for (const [operation, input] of [
    ["create_artifact", { title: "x", content: "old contract" }],
    ["find_artifacts", { cursor: "cursor", limit: 1 }],
    ["find_artifacts", { query: "é".repeat(257) }],
    ["read_artifact", { cursor: "cursor" }],
    ["add_page", { artifact_id, title: "x" }],
    ["add_page", { artifact_id, title: "x", type: "png", content: "x" }],
    ["add_page", { artifact_id, title: "x", path: "/notes.txt", content: "x", type: "text" }],
    ["update_page", { page_id, expected_revision: "0", title: "x" }],
    ["update_page", { page_id, expected_revision: "2" }],
    ["update_page", { page_id, expected_revision: "2", delete: true, title: "x" }],
    ["update_page", { page_id, expected_revision: "2", content: "x", type: "text", edits: [{ old: "a", new: "b" }] }],
    ["update_page", { page_id, expected_revision: "2", edits: [{ old: "", new: "b" }] }],
    ["update_page", { page_id, expected_revision: "2", edits: Array(257).fill({ old: "x", new: "y" }) }],
    ["upload_attachments", { artifact_id, paths: [] }],
    ["download_attachments", { attachment_ids: ["../not-an-id"] }],
    ["download_attachments", { attachment_ids: Array(65).fill(attachment_id) }],
  ] as const) expect(await run(operation, input)).toEqual({ error: { code: "malformed_request" } })
  expect(seen).toEqual([])
})
