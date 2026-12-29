import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { antigravityOptions, configure, configureAntigravity } from "./client-config"

test("installed Antigravity config keeps its identity and drops legacy delivery settings", () => {
  const primary = { sourceAlias: "work", tokenFile: "/synthetic/source.token" }
  const source = { sourceAlias: "work-agy", tokenFile: "/synthetic/antigravity.token" }
  expect(antigravityOptions(source, primary)).toEqual(source)
  expect(antigravityOptions({
    ...source,
    managedDelivery: {
      executable: "/old/bin/agy",
      mcpExecutable: "/old/spool-agy-mcp",
      workspaces: ["/old/workspace"],
    },
  }, primary)).toEqual(source)
  expect(antigravityOptions({ ...source, enabled: false }, primary)).toEqual({ ...source, enabled: false })
  expect(() => antigravityOptions({ ...source, tokenFile: primary.tokenFile }, primary)).toThrow("separate")
})

test("different token files cannot enroll the same source twice", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "spool-source-"))
  try {
    const primaryToken = path.join(directory, "source.token")
    const agyToken = path.join(directory, "antigravity.token")
    const token = (id: string) => `spool_v1.${id}.${"A".repeat(43)}\n`
    const primaryID = "11111111-1111-4111-8111-111111111111"
    const agyID = "22222222-2222-4222-8222-222222222222"
    await writeFile(primaryToken, token(primaryID), { mode: 0o600 })
    await writeFile(agyToken, token(primaryID), { mode: 0o600 })
    const primary = await configure({ url: "http://127.0.0.1", sourceAlias: "work", tokenFile: primaryToken })
    const agy = antigravityOptions({ sourceAlias: "work-agy", tokenFile: agyToken, enabled: false }, {
      sourceAlias: primary.sourceAlias, tokenFile: primaryToken,
    })
    await expect(configureAntigravity(primary, agy)).rejects.toThrow("separate Spool source")
    await writeFile(agyToken, token(agyID))
    expect((await configureAntigravity(primary, agy)).sourceID).toBe(agyID)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
