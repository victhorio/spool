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
