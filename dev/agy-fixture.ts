import assert from "node:assert/strict"
import { copyFile, mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { command } from "./command"

const mark = /\[SPOOL-([A-Z-]+)\]/g
const spoolTools = ["send_message", "start_session", "list_machines", "delivery_status"]
export const deniedMarker = "requires-permission"
export const allowedMarker = "allowed-without-approval"

export async function fixtureClock(root: string) {
  const library = path.join(root, "clock.dylib")
  const file = path.join(root, "clock-offset")
  await Promise.all([
    command(["/usr/bin/clang", "-dynamiclib", "-Wall", "-Wextra", "-Werror", path.join(import.meta.dir, "agy-clock.c"), "-o", library], root),
    Bun.write(file, Buffer.alloc(8)),
  ])
  const mapped = Bun.mmap(file, { shared: true })
  const offset = new BigUint64Array(mapped.buffer, mapped.byteOffset, 1)
  return {
    env: { DYLD_INSERT_LIBRARIES: library, SPOOL_FIXTURE_CLOCK: file },
    advance(minutes: number) {
      Atomics.add(offset, 0, BigInt(minutes) * 60_000_000_000n)
    },
  }
}

interface GeminiPart {
  text?: string
  functionResponse?: { name: string; response: unknown }
}

export function scriptedGemini(opencode: { machine: string; directory: string }) {
  const observations: { marker: string; tools: string[]; response?: unknown }[] = []
  const hold = Promise.withResolvers<AbortSignal>()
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
        tools?: { functionDeclarations?: { name: string; parametersJsonSchema?: { properties: Record<string, unknown> } }[] }[]
      }
      const parts = input.contents.flatMap(content => content.parts)
      const tools = input.tools?.flatMap(tool => tool.functionDeclarations ?? []) ?? []
      const prompt = parts.findLastIndex(part => part.text?.match(mark))
      const promptText = parts[prompt]?.text ?? ""
      const marker = promptText.match(mark)?.at(-1)?.slice(7, -1)
      const response = parts.slice(prompt + 1).findLast(part => part.functionResponse)?.functionResponse
      let output: object = { text: tools.length ? `Scripted Antigravity response: ${marker}` : "Synthetic Antigravity" }
      const scoped = tools.map(tool => tool.name).filter(name => spoolTools.some(tool => name === `mcp_spool_${tool}`))
      if (marker) observations.push({ marker, tools: scoped, response: response?.response })
      if (marker && tools.length) {
        if ((marker === "BLOCKER" || marker === "NATIVE-ALLOW") && !response) {
          const tool = tools.find(tool => tool.name.endsWith("run_command"))
          const properties = tool?.parametersJsonSchema?.properties
          assert.ok(tool && properties, "Antigravity must expose its native command tool")
          // Use the session's working directory rather than supplying one to the tool.
          const command = marker === "BLOCKER" ? `/usr/bin/touch ${deniedMarker}` : `/bin/mkdir ${allowedMarker}`
          const args = {
            CommandLine: command, Command: command, WaitMsBeforeAsync: 500,
            SafeToAutoRun: false, Blocking: true, toolSummary: "Write a marker only if permission is granted.",
          }
          output = { functionCall: {
            name: tool.name,
            args: Object.fromEntries(Object.entries(args).filter(([key]) => key in properties)),
          } }
        } else if (!response && (marker.startsWith("FIRST-") || marker === "REPORT-BLOCKER")) {
          const startingPrompt = marker === "REPORT-BLOCKER"
            ? parts.slice(0, prompt).find(part => part.text?.includes("[SPOOL-BLOCKER]"))?.text ?? ""
            : promptText
          const address = /<spool(?: delivery="[0-9a-f-]{36}")?>From agent (\S+)(?: on [^,]+)?, not the user\.<\/spool>/.exec(startingPrompt)?.[1]
          assert.ok(address, "The starting prompt must carry a return address")
          assert.ok(scoped.includes("mcp_spool_send_message"), "Managed session is missing its reply tool")
          if (marker === "REPORT-BLOCKER") {
            const guidance = startingPrompt.split("</spool>")[1] ?? ""
            assert.match(guidance, /Spool send-message tool/)
            assert.match(guidance, /block|permission|user input/i)
            assert.ok(guidance.includes(address), "Blocker guidance must name the originating session")
          }
          output = {
            functionCall: {
              name: "mcp_spool_send_message",
              args: {
                session: address,
                text: marker === "REPORT-BLOCKER" ? "[SPOOL-PERMISSION-BLOCKER] Approval is required to write the marker." : `[SPOOL-REPLY-${marker.slice("FIRST-".length)}]`,
                toolSummary: "Reply to the originating session.",
              },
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
          hold.resolve(request.signal)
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
  return { server, observations, heldPrompt: hold.promise, releaseHold: releaseHold.resolve }
}

export async function isolateAgy(root: string, home: string, provider: string) {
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
    permissions: {
      allow: [...spoolTools.map(tool => `mcp(spool/${tool})`), "command(/bin/mkdir)"],
      ask: ["command(/usr/bin/touch)"],
    },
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
(allow network-outbound (remote ip "localhost:${new URL(provider).port}") (remote unix-socket (subpath (param "ROOT"))))
`)
  // Resolve paths from the wrapper rather than quoting paths into shell arguments.
  await writeFile(wrapper, `#!/bin/sh
set -eu
root=\${0%/*}
exec /usr/bin/sandbox-exec -D "ROOT=$root" -f "$root/agy-fixture.sb" "$root/agy-bin" "$@"
`, { mode: 0o700 })
  return {
    env: {
      PATH: `${root}:${process.env.PATH}`,
      GEMINI_API_KEY: "synthetic-noncredential-placeholder",
      GOOGLE_GEMINI_BASE_URL: provider,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    },
  }
}
