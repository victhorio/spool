import assert from "node:assert/strict"
import { copyFile, mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

const mark = /\[SPOOL-([A-Z-]+)\]/g
const spoolTools = ["send_message", "start_session", "list_machines", "delivery_status"]

interface GeminiPart {
  text?: string
  functionResponse?: { name: string; response: unknown }
}

export function scriptedGemini(opencode: { machine: string; directory: string }) {
  const observations: { marker: string; tools: string[]; response?: unknown }[] = []
  const hold = Promise.withResolvers<void>()
  const heldConnectionClosed = Promise.withResolvers<void>()
  const releaseHold = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      server.timeout(request, 0)
      const pathname = new URL(request.url).pathname
      if (request.method === "GET") return Response.json({ models: [] })
      if (pathname.endsWith(":countTokens")) return Response.json({ totalTokens: 10 })
      assert.match(pathname, /:streamGenerateContent$|:generateContent$/)
      const input = await request.json() as {
        contents: { parts: GeminiPart[] }[]
        tools?: { functionDeclarations?: { name: string }[] }[]
      }
      const parts = input.contents.flatMap(content => content.parts)
      const tools = input.tools?.flatMap(tool => tool.functionDeclarations?.map(item => item.name) ?? []) ?? []
      const prompt = parts.findLastIndex(part => part.text?.match(mark))
      const promptText = parts[prompt]?.text ?? ""
      const marker = promptText.match(mark)?.at(-1)?.slice(7, -1)
      const response = parts.slice(prompt + 1).findLast(part => part.functionResponse)?.functionResponse
      let output: object = { text: tools.length ? `Scripted Antigravity response: ${marker}` : "Synthetic Antigravity" }
      const scoped = tools.filter(name => spoolTools.some(tool => name === `mcp_spool_${tool}`))
      if (marker) observations.push({ marker, tools: scoped, response: response?.response })
      if (marker && tools.length) {
        if (!response && (marker === "FIRST-A" || marker === "FIRST-B")) {
          const address = /<spool(?: delivery="[0-9a-f-]{36}")?>From agent (\S+)(?: on [^,]+)?, not the user\.<\/spool>/.exec(promptText)?.[1]
          assert.ok(address, "The starting prompt must carry a return address")
          assert.ok(scoped.includes("mcp_spool_send_message"), "Managed session is missing its reply tool")
          output = {
            functionCall: {
              name: "mcp_spool_send_message",
              args: { session: address, text: `[SPOOL-REPLY-${marker.at(-1)}]`, toolSummary: "Reply to the originating session." },
            },
          }
        } else if (!response && marker === "REVERSE") {
          assert.ok(scoped.includes("mcp_spool_start_session"), "Managed session is missing its start tool")
          output = {
            functionCall: {
              name: "mcp_spool_start_session",
              args: { ...opencode, text: "[SPOOL-REVERSE-START]", toolSummary: "Start an isolated OpenCode session." },
            },
          }
        } else if (!response && marker === "HOLD") {
          request.signal.addEventListener("abort", () => heldConnectionClosed.resolve(), { once: true })
          hold.resolve()
          await Promise.race([releaseHold.promise, heldConnectionClosed.promise])
        }
      }
      const result = {
        candidates: [{ content: { role: "model", parts: [output] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
        modelVersion: "loopback-fixture",
      }
      return pathname.endsWith(":streamGenerateContent")
        ? new Response(`data: ${JSON.stringify(result)}\r\n\r\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(result)
    },
  })
  return { server, observations, heldPrompt: hold.promise, heldConnectionClosed: heldConnectionClosed.promise, releaseHold: releaseHold.resolve }
}

export async function isolateAgy(root: string, home: string, project: string, provider: string) {
  const agy = Bun.which("agy")
  assert.ok(agy, "Antigravity CLI (agy) must be on PATH")
  const executable = path.join(root, "agy-bin")
  const wrapper = path.join(root, "agy")
  const profile = path.join(root, "agy-fixture.sb")
  await copyFile(await realpath(agy), executable)
  const settings = path.join(home, ".gemini/antigravity-cli")
  await mkdir(settings, { recursive: true, mode: 0o700 })
  await writeFile(path.join(settings, "settings.json"), JSON.stringify({
    modelProvider: "gemini",
    auth: { type: "gemini-api-key" },
    trustedWorkspaces: [project],
    permissions: { allow: spoolTools.map(tool => `mcp(spool/${tool})`) },
  }), { mode: 0o600 })
  await Bun.write(profile, `(version 1)
(allow default)
(deny file-read* (subpath "/Users"))
(deny file-write*)
(allow file-write* (subpath (param "ROOT")) (subpath "/dev"))
(deny network*)
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.secd") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath (param "ROOT"))))
`)
  // Resolve paths from the wrapper rather than quoting paths into shell arguments.
  await writeFile(wrapper, `#!/bin/sh
set -eu
root=\${0%/*}
exec /usr/bin/sandbox-exec -D "ROOT=$root" -f "$root/agy-fixture.sb" "$root/agy-bin" "$@"
`, { mode: 0o700 })
  return {
    executable: wrapper, settings,
    env: {
      GEMINI_API_KEY: "synthetic-noncredential-placeholder",
      GOOGLE_GEMINI_BASE_URL: provider,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    },
  }
}
