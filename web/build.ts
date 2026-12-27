import { cp, rm } from "node:fs/promises"

const directory = import.meta.dir
const outdir = `${directory}/dist`
await rm(outdir, { recursive: true, force: true })
await Bun.build({
  entrypoints: [`${directory}/index.html`],
  outdir,
  target: "browser",
  minify: true,
  publicPath: "/",
  naming: {
    entry: "[dir]/[name].[ext]",
    chunk: "assets/[name]-[hash].[ext]",
    asset: "assets/[name]-[hash].[ext]",
  },
})
await cp(`${directory}/public`, outdir, { recursive: true })
