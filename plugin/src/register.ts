import type { Plugin } from "@opencode/plugin"
import type { Archive } from "./archive"
import { artifactTools } from "./artifacts"
import { messageTools } from "./messages"
import { retrievalTools } from "./retrieval"
import { bundledSkill } from "./skills"
import { transcriptTool } from "./transcript"

/** Registers every spool tool under one namespace, with the skills that explain them. */
export async function registerTools(ctx: Plugin.Context, archive: Archive): Promise<void> {
  const skills = await Promise.all(["searching-sessions", "publishing-artifacts"].map(bundledSkill))
  await ctx.tool.transform((tools) => {
    tools.namespace({ name: "spool", description: "Search archived sessions, message and start OpenCode sessions on online machines, and publish artifacts." })
    for (const tool of [...retrievalTools(archive), transcriptTool(archive), ...artifactTools(archive), ...messageTools(archive)]) {
      tools.add({
        name: tool.name,
        options: { namespace: "spool", codemode: false },
        description: tool.description,
        input: tool.input,
        execute: async (input, context) => ({ content: await tool.run(input, context) }),
      })
    }
  })
  await ctx.skill.transform((editor) => { for (const skill of skills) editor.add(skill) })
}
