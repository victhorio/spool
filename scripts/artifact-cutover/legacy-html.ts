export type LegacyEdit = { id: string; start: number; end: number; anchor: boolean }
export type LegacyHtml = (html: string, reader: string, preview: boolean) => LegacyEdit[]

const revision = "5dd8e15b2d083a5eb75786313a328a74e730eae2"
const workerDigest = "1609a688fc80578ffbbd6f4d18bc285fdedd95c9d4cacd91c610e969a3a5730f"
const path = "scripts/share-rewrite.ts"
// Bound the old worker's URL expansion with a maximum DNS host and port,
// original route shapes, and inert placeholders for the UUID and signature.
const longOrigin = `https://${"x".repeat(253)}:65535`
const token = "00000000-0000-0000-0000-000000000000"

// Load only the pinned, byte-verified legacy renderer, instrumented to report
// its actual URL replacements. No share key, parser CLI or HTML is evaluated.
export async function loadLegacyHtml(repository: string): Promise<LegacyHtml> {
  const extracted = Bun.spawnSync(["git", "-C", repository, "show", `${revision}:${path}`], {
    stderr: "ignore",
    env: {
      PATH: Bun.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow", GIT_CONFIG_VALUE_0: "never",
    },
  })
  if (!extracted.success || new Bun.CryptoHasher("sha256").update(extracted.stdout).digest("hex") !== workerDigest) {
    throw new Error("legacy renderer unavailable")
  }
  const source = extracted.stdout.toString()
  const core = source.slice(source.indexOf("\ntype Share"), source.indexOf("\nfunction rewriteShare"))
    .replace("function rewrite(", "export function rewrite(")
    .replace("preview?: Preview): string", "preview: Preview | undefined, observe: (edit: Edit) => void): string")
    .replace("    output.push(html.slice(offset, edit.start), edit.text)", "    observe(edit)\n    output.push(html.slice(offset, edit.start), edit.text)")
  const imports = `import { SAXParser } from ${JSON.stringify(import.meta.resolve("parse5-sax-parser"))}\n`
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(imports + core)
  const { rewrite } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`) as {
    rewrite: (html: string, reader: string, expose: (id: string) => string,
      preview: { operation: "preview"; reader: string; images: string; frame: boolean } | undefined,
      observe: (edit: LegacyEdit & { text: string }) => void) => string
  }
  return (html, reader, preview) => {
    if (!html.includes("/artifacts/")) return []
    const captured: LegacyEdit[] = []
    const prefix = `${longOrigin}/${preview ? "p" : "a"}/${token}/image/`
    const expose = (id: string) => prefix + id + (preview ? "" : "/" + "x".repeat(43))
    const settings = preview ? { operation: "preview" as const, reader, images: prefix, frame: false } : undefined
    rewrite(html, reader, expose, settings, edit => {
      if (edit.id && edit.text === expose(edit.id)) captured.push(edit)
    })
    return captured
  }
}
