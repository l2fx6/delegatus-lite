# The MCP server

The MCP server gives any agent the same board, tasks, pipelines and
conversations you see in the browser. This page covers registering it for your
own sessions, what it exposes, and how to repeat a call safely.

## Register it for your own sessions

Agents that Delegatus starts get it on their own. To use it from a Claude
Code or Codex session you started yourself, register it once. The package
ships `delegatus-mcp`, a local stdio server that works on the same state as
the web app. Install the package with `bun add -g delegatus-cli` and
register the server under the name `viewer`. The name predates the rename,
and keeping it means tool names (`mcp__viewer__*`) and the permission lists
that name them still match.

```bash
# Claude Code
claude mcp add viewer -s user -- delegatus-mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.viewer]
command = "delegatus-mcp"
```

From a clone, point the command at `bin/mcp-server.mjs`, or run
`scripts/install-mcp.sh`. The script registers the server in your Claude
Code and Codex configurations and in every account Delegatus manages.

Delegatus checks the engine's connected Viewer tool catalog before a new seat
or stage can accept work. A missing server, an empty catalog or failed discovery
appears as a launch failure on its card. The generated server definition pins
the launching installation's state directory, including when an account's
registered environment contains an older path. A separate `claude mcp list`
probe describes its own connection; the launch check reads the running agent's
connection.

## Large reads run in Delegatus

For agents Delegatus launches, large reads (pipelines, transcripts, prototype
reviews, activity and lifecycle events) run in Delegatus itself, so each
agent's MCP server returns the same answers without keeping its own copy of
the data. These reads need Delegatus running. See
[the memory replay](../investigations/mcp-memory-retention.md).

## Your own MCP servers in launched agents

Claude agents that Delegatus launches can use the MCP servers you registered
at your own user level (`claude mcp add -s user …`, the `mcpServers` table of
the account's `.claude.json`). Servers from a project's `.mcp.json` and
project-local entries are not passed on.

- Your orchestrator seat, and any session you start yourself, gets all of them.
  An explicit `mcpServers` list narrows that. "The seat" is the project's
  designated seat, however it was started: by you, by a rotation, or by the
  seat tick. A seat receives the servers when it is launched. A seat started
  before a server existed (or before Delegatus passed servers on) does not
  hold it, and naming it is refused with that reason. Rotate the seat
  (`rotate_orchestrator`) and the fresh seat holds every server.
- A worker gets only `viewer`, unless the seat names a server when it calls
  `spawn_agent` for its own child:
  `spawn_agent({ src: "<the seat's own transcript path>", role: "builder", mcpServers: ["trello"], … })`.
  The seat must make the call itself (a live deputy of the seat counts as the
  seat), and it can name only servers it holds. A seat that has been rotated
  away, or an orchestrator nobody designated, cannot grant any. A worker cannot name any, for
  itself or its children, even by passing the seat's transcript as `src`. An
  agent starting an orchestrator gets no operator servers. An unknown name is
  refused.
- Each launch copies the server's definition from your user-level config at
  that moment. A server you remove is gone from the next launch; a retry of a
  launch already admitted keeps what it was admitted with. Delegatus never
  copies or reads tokens: an OAuth server signs in from the token Claude keeps
  for that account's config dir. On macOS that is the keychain item
  `Claude Code-credentials-<first 8 hex of sha256(config dir)>`. The token is
  matched by the server's name, type, url and headers, so connect each server
  once under the account (`CLAUDE_CONFIG_DIR=<account dir> claude`, then
  `/mcp`). This follows Claude Code 2.1.330's own code and has not yet been
  run end to end.
- A definition passes only when it carries no literal secret. Every `env` and
  `headers` value must be a `${VAR}` reference; a header may put a scheme in
  front, as in `Bearer ${MY_TOKEN}`. A `${VAR:-default}` does not count. The
  `url` has no user name, password or literal query value. In `args`, an option's
  value is a reference, a number or a boolean word (`--port 3000`), and
  `-e NAME` passes an environment variable by name. The agent's environment must
  supply each referenced variable. Any other server is not passed on, and
  Delegatus names it with the reason. A seat that takes its servers by
  default sees it in the spawn answer (`mcpServerNotices`), and a launch
  writes it to its log. A request naming it is refused with the reason. A
  `.claude.json` that cannot be read is reported the same way.
- Codex and Copilot launches keep their own registries; these servers reach
  Claude launches only.

## The tools

One line per area:

- **Conversations.** Read, search, message and steer agents: `list_conversations`, `get_conversation`, `conversation_messages`, `search_transcripts`, `search_memory`, `send_message`, `message_receipt`, `conversation_deliverability`, `conversation_action`, `spawn_agent`.
- **Board and tasks.** `board_snapshot`, `create_task`, `list_tasks`, `get_task`, `update_task`. `publish_prototype_review`, `read_prototype_review` and `resend_prototype_review_telegram` post numbered variants for you to choose from and read your choice back.
- **Pipelines.** `create_pipeline`, `list_pipelines`, `get_pipeline`, `pipeline_action`, `link_task_to_pipeline`. A stage agent calls `stage_report` for its verdict and `leave_lesson` for the rule it leaves; `curate_rules` is the curator's.
- **Review flows.** `list_flows`, `get_flow`, `flow_action`.
- **The orchestrator seat.** `create_orchestrator`, `get_orchestrator`, `rotate_orchestrator`, `send_message_to_orchestrator`, `seat_tick_settings`, `bridge_report`, `bridge_directive`. See [work across projects](#work-across-projects).
- **Accounts.** `account_limits`, `account_project_binding`, `conversation_migration`.
- **Agents.** `list_agents` and `get_agent` show your agents: each one's description, level and how busy it is. `ask_agent` asks one a question. The ask runs in a fresh session of the agent's own, in its home, and never sees the asking conversation. It runs at `answer` (read files and search the web) or `analyse` (also create and edit files in its own run folder; commands only when the agent's sandbox is full). A caller can narrow the agent's level, never widen it. An agent set to work in projects (the default), asked without `level` from a conversation in a git checkout of your project, works in its own new worktree of that repository on its own `agent/…` branch, started from your checkout's commit; it cannot push, Delegatus commits what it leaves when its turn ends, and the answer names the branch, its commits and the changed files for you to merge, cherry-pick or drop. From a project without a git repository, or from the operator's own session, the ask runs in the agent's home at `analyse` and says why. The tool answers at once with the run's id and, when it is waiting, its place in the queue. The agent's answer arrives later as a message in the asking conversation, and an ask that ends without one sends a short notice naming the reason instead; send follow-ups to the run with `send_message`. Each agent runs as many asks at once as its concurrency allows, and the rest wait in order. Delegatus records who asked and from which project, and every refusal names its reason and is not remembered, so the same `clientRequestId` asks again once the cause is gone. `feed_agent` adds a title and markdown text (up to 1 MB) to an agent's knowledge shelf, as a new source or, with `source`, as the next version of one; `asOf` says which period it covers. The shelf is shared with every project in scope, so add nothing private to your project. Delegatus records who added each version, from which project, conversation and run, and the operator can make an earlier version current or remove everything one caller added. It takes text only, never a path or a URL. A conversation adds at most 20 times a day to any one agent, and an agent takes at most 50 additions a day from all tools; past that, and when the operator closed feeding (`agent_feed_closed`) or locked the source (`agent_feed_locked`), or when the text holds a credential (`agent_feed_credential`), it refuses by name and stores nothing. An agent's own run reaches only `leave_lesson`, `get_agent` and `feed_agent` (each for itself) and `conversation_messages` (its own runs), and cannot ask an agent. See [the agents design](../design/agents-entity.md#6-access-from-projects-and-orchestrators).
- **Roles.** `role_presets` reads which engine, model and effort each role runs on. The orchestrator seat and your own session can change them, as **Roles: engine and model** in Settings does.
- **Updates.** `auto_updates` reads the Update dialog's state. The Delegatus project's seat and your own session can turn automatic updates on or off.
- **Agent browser access.** `grant_agent_browser_access` lets a project's currently designated seat place Delegatus's existing browser-check member in the workspace holding that project, with role `member`. The server identifies the member from the live session in `$HOME/.local/share/delegatus-agent-login/state.json`. No member is created. Omit `workspaceId` to resolve the project's workspace automatically, or supply it as an assertion. Another member, workspace or role is refused, as are missing or expired logins and unassigned projects. Repeating the action keeps the existing membership; a change records the seat conversation, workspace and time in team activity on the operator's authority. An owner or workspace manager can remove it through the existing membership controls.
- **Bug reports.** `issue_report`. See [bug reports](#bug-reports).
- **GitHub App access.** A designated seat or the operator's session calls `github_app_connect` with `repository` and, when needed, a `permissions` map of GitHub keys to `read` or `write`. Delegatus publishes one decision form with the required GitHub links, polls for installation or permission approval, proves the credential, then declares the repository and reports to the project's current seat. A grant for the calling project's own repository completes without a second form answer; a different project's repository needs the person's choice in the form. Reuse `clientRequestId` to replay the first answer; use a fresh key to read the open request. The confirmation window lasts 24 hours. See [the connection design](../design/forge-app-connect-repository.md).
- **Telegram bot.** `telegram_bot_chats`, `telegram_bot_send`, `telegram_bot_send_document`, `telegram_bot_send_media` and `telegram_bot_messages` post to chats you allowed in the Telegram panel and read what the bot received.
- **You and the machine.** `operator_snapshot`, `request_attention`, `dismiss_attention`, `agent_activity`, `agent_fleet`, `lifecycle_events`, `resources`, `deployment_status`, `deploy_exact_sha`, `backfill_worktree_projects`.

### Work across projects

Work for another project goes from seat to seat. A seat's `create_task`,
`create_pipeline` or `spawn_agent` on another project is refused and points
to `send_message_to_orchestrator`, which designates that project's
orchestrator first when it has none. The exception is work you asked for:
the seat quotes your request in `crossProjectRequest`.

A project can be named by its key, display name or repository folder, in any
letter case. A name that fits several projects is refused with the
candidates, and an unknown one with the closest matches.

Seat creation uses the same resolver as pipeline creation, including
`POST /api/orchestrator/seat` and existing-conversation designation. Seat
answers carry the canonical `project` key and a separate `displayName`.
Legacy seats stored under a uniquely resolved display name acquire a project
alias, preserving their tasks, conversations and seat epoch across restarts.
Ambiguous legacy names remain separate until their identity can be proved.

### Bug reports

When an orchestrator hits a Delegatus failure, it asks you first. An
`issue-reporter` then writes the report and checks its privacy. The
orchestrator shows you the exact title and body in chat, and you decide last,
even when the privacy hints are not clean. It then asks in a decision form,
under the preview and in the **Decisions** tab. The approving option names the
whole text it approves, so an approval of an earlier wording does not carry
over. Only your own choice of that option publishes: taking the form's
recommendations, **Other** or a decision the orchestrator made on its own does
not. One preview is filed once.

## Moving your view and clearing a flag

`request_attention` moves your open Delegatus view to a conversation, task
or other target and returns once the browser gets there. It does not wait
for your reply, and a Return button takes you back. On a phone it shows a
notice and moves nothing. `dismiss_attention` clears a card's "needs you"
flag until something new comes up, the same as the card's Dismiss; called
without a target, it reads the project's **Needs you** list.

## Approving an external Claude session

A Claude session started outside Delegatus needs your explicit approval before
attributed mutations and receipt recovery. Its first call creates an association
request in **Waiting for you → Decisions**. Verify the displayed engine,
working directory, process start time and transcript against your terminal,
then approve that exact process and generation. The agent repeats its original
call with the same `clientRequestId`.

Web approval requires signing in through the linked Telegram account of the
installation's paired owner. An authorized explicit answer through that owner's
relay also works. Local access, the Viewer access key, a newly claimed owner
account and a local passkey session cannot approve an association. If paired-owner
authorization is unavailable, the session stays unidentified. Set up the owner
pairing and Telegram sign-in before approving it. Approvals saved before this
authorization requirement need fresh approval.

Approval belongs to that live process and transcript generation. A resumed
session in a new process needs its own approval before recovering an old key.
The approved record stays in the existing **Decisions** column. Press
**Revoke access** there to withdraw access; approved records add no waiting badge.
A sibling session's PID record cannot inherit another session's approval.

Native admission is supported on Linux over stdio. Merge these hooks into your
Claude settings alongside any existing hooks, then restart Claude. Keep them
synchronous; `PreToolUse` adds a fresh session proof automatically and changes
no tool permission decision. Session changes and process exit end the old
approval. Claude documents these lifecycle events and input replacement in its
[hooks reference](https://code.claude.com/docs/en/hooks).

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook" }] }],
    "PreToolUse": [{
      "matcher": "mcp__viewer__.*",
      "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook", "timeout": 30 }]
    }]
  }
}
```

Use the updated Delegatus package for both the stdio server and the hook.
Missing, expired, replayed or mismatched proof is refused with
`session-proof-unavailable`; repeat the original call through the configured
hook, or open the conversation in Delegatus and continue under its host.
Hook input is bounded to 4 MiB. Proof expires after five minutes and is used
once; a fresh proof on a retry retains the original `clientRequestId` and
logical arguments. Never copy a proof into another call.

## Repeating a call

Every call takes a `clientRequestId`. Repeat a call with the same id and
arguments and you get the first result back, with no second action. Calls to
the `viewer` server show in transcripts as cards, and the ids in them link to
the conversation, task or pipeline they name.
