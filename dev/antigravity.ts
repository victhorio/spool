export const conversation = "00000000-1111-4222-8333-444444444444"

export function logSteps(...steps: object[]) {
  return steps.map((step, index) => JSON.stringify({
    step_index: index, status: "DONE", created_at: `2026-11-01T09:00:0${index}Z`, source: "MODEL", ...step,
  })).join("\n") + "\n"
}

export const conversationLog = logSteps(
  { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Check the launch sequence</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden-metadata</ADDITIONAL_METADATA>" },
  { type: "PLANNER_RESPONSE", thinking: "hidden-thinking", tool_calls: [
    { name: "read_file", args: { path: "launch.ts" } },
    { name: "run_command", args: { command: "bun test" } },
  ] },
  { type: "GENERIC", step_index: 3, content: "Orbital tests passed", exit_code: 0 },
  { type: "GENERIC", step_index: 2, content: "const launchWindow = 42" },
  { type: "PLANNER_RESPONSE", model: "synthetic", content: "Ready for liftoff. 🚀" },
)

/** An archive fixture for reader tests. The daemon's JSONL reader is exercised separately. */
export function flightTranscript(id: string) {
  const created = Date.parse("2026-11-01T09:00:00Z")
  const at = (step: number) => ({ id: `step-${step}`, time: { created: created + step * 1000 } })
  return {
    info: { id, title: "Check the launch sequence", location: { directory: "/synthetic/projects/flight" },
      time: { created, updated: created + 5000 } },
    messages: [
      { ...at(0), type: "user", text: "Check the launch sequence" },
      { ...at(1), type: "assistant", agent: "Antigravity", content: [
        { type: "tool", name: "read_file", state: { input: { path: "launch.ts" }, status: "done", content: [{ type: "text", text: "const launchWindow = 42" }] } },
        { type: "tool", name: "run_command", state: { input: { command: "bun test" }, status: "done", content: [{ type: "text", text: "Orbital tests passed" }], exitCode: 0 } },
      ] },
      { ...at(4), type: "assistant", agent: "Antigravity", model: "synthetic", content: [{ type: "text", text: "Ready for liftoff. 🚀" }] },
      { ...at(5), type: "system", description: "Error", text: "Flight interrupted.", status: "ERROR" },
    ],
  }
}
