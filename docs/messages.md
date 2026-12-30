# Delivery

Spool delivers prompts to reachable OpenCode sessions and Antigravity CLI
sessions Spool starts and controls. An agent with a return route can start a
remote session or message an existing reachable session. The recipient can reply
using the sender's address in the prompt.

## Start a remote session

The destination must be online. Use the machine alias for OpenCode or its
[Antigravity alias](client-setup.md#optional-antigravity-cli-integration)
for Antigravity.

1. `spool_list_machines` shows other machines, whether they are online, and
   their delivery capabilities.
2. Call `spool_start_session` with `machine` and the task as `text`. Optionally
   supply an existing absolute `directory` or `~/path` on the destination.
   With no directory, the session starts in the destination user's home.
   If the machine advertises `start_with_model`, you can also specify
   `model` as `provider/model` or `provider/model#variant`.
3. Once the destination accepts the task, Spool returns the session reference
   and reader link. Use either with `spool_send_message` immediately. The
   reader and `spool_read_messages` can show the transcript once it is captured.

Both runtimes use the requested directory and the destination's permissions.
Antigravity uses the ACP default model, which can differ from the interactive
CLI selection. Antigravity starts do not accept `model`. ACP can run repository
hooks without a trust prompt, so use directories you trust. Spool denies
interactive permission requests. Antigravity 1.6.5 can end the turn on denial.

For example, `{"machine":"home","model":"openai/gpt-6.2-sol#low","text":"Run ls ~ and send back the output."}`
starts one OpenCode session directly on `home`. Omitting `model` uses the
destination's default. An older destination returns `model_selection_unsupported` for an
explicit selection. The destination checks its chat models in the requested
directory. A start can stay `queued` while the Location's catalog loads.
If the selection is still missing after the catalog has had time to load,
the destination reports `model_unavailable` without creating a session.
Spool never retries with a different model. Acceptance confirms prompt
submission; provider errors can still occur during execution.

## Message an existing session

Agents use `spool_send_message`. The owner can send from the reader or
[the CLI](cli.md#send-a-message).
Messages start a turn in an idle session or steer a running turn in OpenCode
and managed Antigravity sessions. Antigravity can finish its current step
before it reads the message. Spool offers messages in order for each session.
Once the daemon reports that it has a message, Spool can send the next one
while the first receipt is pending. Requests have ten minutes for delivery.

Agent tasks and follow-ups start with a line such as
`<spool>From agent 0/39501 on home-m4, not the user.</spool>`.
Antigravity's opening tag also includes the delivery request ID. The original
task or message follows the closing `</spool>` tag.
Use `0/39501` to reply. When the address has a live return route, replies can
arrive before its first capture. An Antigravity start reserves its reply
address before submitting the first prompt. Owner messages have no agent
reply address.

## Antigravity session lifetime

Keep using the same session address after a daemon restart. The next message
wakes the native conversation on its original machine. Spool only resumes
sessions it started. Independently opened Antigravity sessions are searchable
and read-only. Messages to them return `session_unmanaged`.

The daemon keeps the process for ten minutes after the last turn finishes
and all prompt receipts settle. A silent turn stays active. Closing the
process can stop background tasks and subagents that outlive the turn.
Restarting the daemon does not restart interrupted work.

On wake, the daemon looks up the conversation's working directory with ACP
`session/list` and calls `session/resume` with the same UUID and current
messaging tools. If the conversation or directory is missing, the directory
resolves elsewhere, or the CLI cannot resume it, delivery fails with
`session_resume_failed`. Spool never substitutes a new conversation. After
restoring the workspace, send a new request to the same address.

Managed sessions receive messaging tools from the session-scoped
`spool_delivery` MCP server. It can coexist with a global `spool` MCP
server that provides artifact tools.

## Online status and outcomes

A machine is online for one minute after its last delivery poll. `idle`
includes sleeping sessions whose daemon supports resume. Spool checks native
availability when a message arrives. An offline machine returns
`session_offline` for managed sessions. Only a live, registered session can
send as that agent.

Agent delivery tools return a `request` ID. A start waits briefly for
acceptance; use `spool_delivery_status` if the result is still `queued` or
the tool returns `delivery_outcome_unknown`.

| State | Meaning |
| --- | --- |
| `queued` | Spool accepted the request and the destination hasn't reported an outcome. |
| `accepted` | The destination admitted the prompt. The agent may still be working. |
| `failed` | The destination reported a rejection, with a reason. |
| `cancelled` | A session was purged or a source revoked before handoff. |
| `expired` | Spool never offered the request before its delivery deadline. |
| `uncertain` | Spool cannot confirm what happened after offering the request. A start includes the possible session reference. |

The daemon uses stable OpenCode session and prompt IDs when replaying a
command after a transient failure or a lost acknowledgement. For Antigravity,
it records prompt submission intent and will not repeat a possibly submitted
prompt. Outcomes are available for about an hour; Spool clears prompt text
when a delivery ends.

To check an uncertain submission, use `spool_delivery_status` with the original
`request`, or resubmit the identical arguments and request ID to get the existing
receipt. A fresh request ID is a new prompt or task. The reader and CLI
confirm queuing only. If you lose the response, check the target before sending
again.
