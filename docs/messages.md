# Delivery

Spool delivers prompts to online OpenCode machines. An agent can start a new
session on another machine that allows remote starts, or message an existing
session. Local subagents still use OpenCode's native tools. Antigravity is
archive-only.

## Start a remote session

The destination must [enable remote starts](client-setup.md#allow-remote-opencode-starts)
and be online. Its Spool daemon starts the shared OpenCode service when needed.
It doesn't need a session or an open window in that checkout.

1. `spool_list_machines` shows other machines, whether they are online, and
   their delivery capabilities.
2. Call `spool_start_session` with `machine` and the task as `text`. Optionally
   supply an existing absolute `directory` or `~/path` on the destination.
   With no directory, OpenCode starts in the destination user's home.
   If the machine advertises `start_with_model`, you can also specify
   `model` as `provider/model` or `provider/model#variant`.
3. Once OpenCode accepts the task, Spool returns the session reference
   and reader link. Use either with `spool_send_message` immediately. The
   reader and `spool_read_messages` can show the transcript once it is captured.

Any valid source token can start in any directory accessible to the user running
OpenCode on a machine that's opted in. The destination checks consent and the
directory locally before starting. The session uses its normal OpenCode agent
and permissions. The prompt names the sending session, and a request
grants no additional user authorization.

For example, `{"machine":"home","model":"openai/gpt-6.2-sol#low","text":"Run ls ~ and send back the output."}`
starts one session directly on `home`. Omitting `model` uses the destination's
default. An older destination returns `model_selection_unsupported` for an
explicit selection. The destination checks its chat models in the requested
directory. A start can stay `queued` while the Location's catalog loads.
If the selection is still missing after the catalog has had time to load,
the destination reports `model_unavailable` without creating a session.
Spool never retries with a different model. Acceptance confirms prompt
submission; provider errors can still occur during execution.

## Message an existing session

Agents use `spool_send_message`; the owner can send a message from the reader.
It arrives as a prompt, starting the agent if idle or steering it if running.
Agent tasks and follow-ups start with a line such as
`<spool>From agent 0/39501 on home-m4, not the user.</spool>`.
Use `0/39501` to reply. A sender that has yet to upload its first capture can
only receive messages if it has a recent accepted start.
The sender can read the receiving session once Spool archives it. The owner's text is unchanged.
Any valid source token can message an online OpenCode session.

## Online status and outcomes

A machine is online for one minute after its last delivery poll. Each poll
reports running sessions and whether the machine allows starts.
An offline or unsupported target is rejected at submission.

Agent delivery tools return a `request` ID. A start waits briefly for
acceptance; use `spool_delivery_status` if the result is still `queued` or
the tool returns `delivery_outcome_unknown`.

| State | Meaning |
| --- | --- |
| `queued` | Spool accepted the request and OpenCode hasn't reported an outcome. |
| `accepted` | OpenCode accepted the prompt. The agent may still be working. |
| `failed` | The destination reported a rejection, with a reason. |
| `cancelled` | A session was purged or a source revoked before handoff. |
| `expired` | Spool never offered the request before its ten-minute deadline. |
| `uncertain` | Spool cannot confirm what happened after offering the request. A start includes the possible session reference. |

The daemon uses stable OpenCode session and prompt IDs when replaying a
command after a transient failure or a lost acknowledgement. New commands are offered before retries,
which wait at least five seconds between offers. Outcomes are available for
about an hour; Spool clears prompt text when a delivery ends.
To retry an uncertain submission within an hour, reuse the original `request`
and identical arguments, including the same spelling of the session reference.
A fresh request ID is a new prompt or task.

The reader and CLI message commands confirm queuing only. If one loses the
response, check the target before sending again.
