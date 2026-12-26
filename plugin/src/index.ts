import { Plugin } from "@opencode/plugin"
import { daemonSocket, repair } from "./archive"
import path from "node:path"
import { registerTools } from "./register"

export default Plugin.define({
  id: "spool",
  async setup(ctx) {
    const socket = process.env.SPOOL_SOCKET ?? daemonSocket()
    if (!path.isAbsolute(socket)) throw new Error("Spool requires an absolute socket path")
    await registerTools(ctx, socket)
    await ctx.command.transform((editor) => editor.add({
      name: "spool-repair",
      description: "Re-export all local sessions to repair missed archive changes; runs in the background without a model call",
      execute: () => repair(socket),
    }))
  },
})
