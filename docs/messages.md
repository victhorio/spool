# Delivery

Spool delivers prompts to reachable OpenCode sessions and Antigravity CLI
sessions Spool starts and controls. An agent with a return route can start a
session on a machine that allows remote starts, or message an existing reachable
session. The recipient can reply using the sender's address in the prompt.

## Start a remote session

The destination must be online and allow [OpenCode remote
starts](client-setup.md#allow-remote-opencode-starts) or [managed Antigravity
delivery](client-setup.md#allow-managed-antigravity-delivery). It does not need an
open terminal or an existing session.

1. `spool_list_machines` shows other machines, whether they are online, and
   their delivery capabilities.
2. Call `spool_start_session` with `machine` and the task as `text`. Optionally
   supply an existing absolute `directory` or `~/path` on the destination.
   With no directory, OpenCode starts in the destination user's home.
   If the machine advertises `start_with_model`, you can also specify
   `model` as `provider/model` or `provider/model#variant`.
3. Once the destination accepts the task, Spool returns the session reference
   and reader link. Use either with `spool_send_message` immediately. The
   reader and `spool_read_messages` can show the transcript once it is captured.

An opted-in OpenCode source can start in any directory accessible to the
OpenCode user. An opted-in Antigravity source needs an explicit allowed
workspace and uses the destination's default model. It rejects `model` with
`model_selection_unsupported`. Each runtime checks consent and directory locally,
and uses its normal permissions.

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

Agents use `spool_send_message`. The owner can send from the reader or
[the CLI](cli.md#send-a-message).
OpenCode admits the message as a prompt or as steering for a running turn.
Antigravity handles follow-ups in order on the same connection, after the
current turn finishes. Spool can offer a message to a managed Antigravity
session for up to 40 minutes after queueing it. Other requests have ten minutes.
Agent tasks and follow-ups start with a line such as
`<spool>From agent 0/39501 on home-m4, not the user.</spool>`.
Antigravity's opening tag also includes the delivery request ID.
Use `0/39501` to reply. When the address has a live return route, replies can
arrive before its first capture. An Antigravity start reserves its reply
address before submitting the first prompt. Owner messages have no agent
reply address.

Independently opened Antigravity sessions are searchable and read-only.
Messages to them return `session_unmanaged`. A managed session becomes read-only
when its connection closes and returns `session_offline`. Spool doesn't resume
these sessions or save messages for a later launch.

## Online status and outcomes

A machine is online for one minute after its last delivery poll. An
Antigravity session also needs live presence for its own UUID. Spool checks the
target at submission. The destination checks that its Antigravity connection
still owns the session before delivering the prompt.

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
