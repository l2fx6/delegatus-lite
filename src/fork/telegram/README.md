# Telegram reports and topic commands

`LLV_TELEGRAM_COMMANDS=0` disables all command hooks. They are enabled by
default when the optional module is present. Set this in the private Viewer
and connector runtime environment, including relay workers. Removing
`src/fork/telegram/` and its `dist/telegram/` artifacts also restores ordinary
Delegatus behavior; there is no static core import of the fork. Disabling the
module restores the existing report-reply and owner-relay handling.

The existing Bot API poller and paired owner-relay intake answer `/tasks`,
`/status`, `/board`, `/help` and `/task <text>` before any agent launch or seat delivery.
Read commands accept no arguments. Telegram's `/command@bot` form is accepted only
for the receiving bot (the configured report bot for paired relay requests).
Supported commands addressed to another bot, unauthorized messages, ambiguous
topics and unmapped topics are consumed without a reply or an owner relay.
Ordinary messages retain their existing routing. No new poller or webhook is
registered.

Local updates require the active team owner's linked Telegram identity, or the
existing decision-form paired owner when there is no team owner record. An
unlinked or revoked team owner never falls back to the pairing. Both paths use
the numeric Telegram user id, never a username or the first incoming sender.
Messages must be ordinary unedited, unforwarded human messages in a forum topic. Relay requests
require the existing verified owner-tier check and the service's validated
owner-delivery chat and topic. Both resolve the current project report
destination, including inherited workspace settings and the step-1 topic map:
Delegatus-own → 2, Rings-sand-puzzle → 4, Rings-sand-editor-tool → 6.
A topic number alone never grants access in another chat. Conflicting project
mappings answer nothing. Authorization and destination are checked again after
asynchronous reads and capture, inside task-write admission and before replies.

`/task [!high] <title>` creates a task in the mapped project's Inbox using
`create_task`'s server-side task commands and store. The first line is the
human title; subsequent lines become the task's Details. When replying to a
message, its text (or Bot API caption) is appended to those Details, separated
by a blank line. Paired relays resolve the quoted message from their supplied
conversation. A standalone `!high` on the title line sets high priority and
is removed from the title. A title is required even when replying.

Titles accept 1–200 characters, command input up to 4000, and the combined
Details up to 20000. Empty or oversized input gets localized usage text and
creates nothing. Success replies briefly name the privacy-checked title.
The existing task note records “Created from Telegram”; no transcript engine
or shared source schema is invented. The task id and create receipt derive
from the numeric incoming chat and message id, independent of bot, relay,
request id or topic mapping. Replayed updates and concurrent deliveries use
that same task, including after a process restart or create-receipt eviction.
Failure to send a confirmation never rolls back or duplicates the task.

Replies use the operator's `en`/`uk` preference. `/tasks` and `/board` answer
with one message of open tasks grouped under Inbox, In Progress and Waiting
(blocked, held for the operator, or in a lane that needs a decision or review),
each line `KEY Title` with the task key (`docs/design/task-keys.md`), and
`(NN%)` on In Progress lines that record progress. The seat's own task is left
out. The Bot API answer is HTML with the key in `<code>`; the relay answer is
the same layout as plain text. A section shows at most fifteen lines and fewer
until the message fits 3800 visible characters (or the relay's answer limit),
ending with `+N more`. Titles pass the existing public-report privacy detectors
and known account, team, chat-author and local-name lists first, then stop at a
literal `\n` and clip to 80 characters. No task ids, details, account data or
paths are included. Other replies are plain text of at most 2400 UTF-16 units.
`/status` counts running/provisioning lanes, lanes waiting for a decision or
review, and live agents from the bounded liveness catalog. Incomplete agent
coverage is shown as unavailable.

`/board` sends the text first, then reuses the step-1 capture and media sender
for a photo replying to the command. Command captures crop to the board and
expose only privacy-checked task labels and task keys; other text and media
are hidden. Missing Chrome, absent media artifacts, send refusals and capture
failures send no photo and log their reason code. The photo goes through the
bot that posted the text (`sentBy` of the reply), the rule report media
follows; a reply that names no bot gets no photo. The existing bot allowlist,
file checks and durable send receipts still apply. Text and photo keys are
stable per incoming message; an uncertain send is never retried with a new key.

Set `LLV_TELEGRAM_REPORT_BOT` to the posting bot's username in the private
MCP runtime environment (report photos) and in the server's launch environment
(`/board` photos). Media attachments require a matching text receipt; missing
configuration or a mismatching bot leaves the answer text-only.

`build:mcp` packages the optional hook and the existing board capture case in
`dist/telegram`. The capture requires a locally available Chromium or Chrome.
It permits only GET requests to the configured loopback Viewer origin and
rejects redirects before following them. Removing the optional artifacts keeps
text report delivery available.

Each eligible report currently attaches one board PNG. Video, before/after
capture, free-text task triggers, decisions and task control remain deferred.
