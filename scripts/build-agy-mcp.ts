import path from "node:path"

export async function buildAgyMcp(output: string): Promise<void> {
  const build = Bun.spawn([
    process.execPath, "build", "--compile", path.join(import.meta.dir, "spool-agy-mcp.ts"),
    "--outfile", output,
  ], { stdout: "inherit", stderr: "inherit" })
  if (await build.exited !== 0) throw new Error("could not build the Spool Antigravity MCP server")
}
