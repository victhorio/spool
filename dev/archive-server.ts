import { homedir } from "node:os"
import path from "node:path"
import { command } from "./command"

export async function buildArchiveServer(repository: string, output: string) {
  const source = path.join(repository, "server-blood")
  const blood = Bun.which("blood") ?? path.join(homedir(), ".blood/bin/blood")
  const env = {
    ...process.env,
    ...(process.platform === "darwin" && !process.env.BLOOD_CC && { BLOOD_CC: path.join(source, "macos-clang") }),
  }
  await command([blood, "pkg", "fetch"], source, env)
  await command([blood, "build", "-o", output], source, env)
  return output
}
