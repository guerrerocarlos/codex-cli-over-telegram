# Agent Decisions

## 2026-12-17: Visible Mechanical Voice Intake

Shared-workspace voice/audio intake posts status and transcript replies without
starting an agent. Use 👀 while queued/processing and ✔️ only after archive/backup
succeeds. Persist reply IDs to edit instead of reposting, split long plain text,
and leave failed delivery pending for the existing bounded retry path. Status
replies use the exact requested emoji without depending on allowed chat reactions.
Do not backfill completed historical receipts or change ordinary/Journal routing.

## 2026-12-17: Shared Workspace, Separate Topic Context

Opt in through the General binding's `group-workspace.json`. Use stable numeric
topic directories within one private repository, retaining distinct agent threads.
General text invokes the agent; other topics require a mention or explicit command.
Passive messages and media are mechanically archived without model invocations,
apart from configured audio transcription. Preserve edit revisions and provenance.

Persist incoming receipts before work and atomically finish receipts/create runs.
Serialize archive and agent work per repository. Retry failures at most three times
before manual retry. Verify private GitHub visibility before automatic pushes and
commit only owned archive paths. Treat historical content as data; explicitly
requested tasks alone authorize agent work. Enforce repository restriction for
shared group runs. Keep human-maintained summaries outside the mechanical archive.

Final assistant text archival is best-effort and audited on failure. Control
commands deduplicate replay but are not a transactional execution outbox. Telegram
deletions/history backfill and automatic retention policies are out of scope.

## 2026-11-24: Quiet Output and Explicit Session Lifetime

Hide raw execution messages by default without stripping code from agent-to-human
messages. Keep the existing text-only filter separate; a global `TELEGRAM_TOOL_OUTPUT`
opt-in restores technical run messages. Preserve approvals, failures and generated media.

Retain one app-server client per binding after successful turns. Do not share a process
across chat scopes because manager MCP environment and permission context are per session.
Reuse only when thread and launch/settings fingerprints match; otherwise reconnect.
There is no idle eviction: `/close`, `/new`, errors, settings changes and shutdown own
disposal. Idle sessions release execution slots. This does not yet provide native goal
continuation or asynchronous question delivery between turns.

Pin the bridge CLI as an exact npm dependency for reproducible deployments, retaining
explicit `CODEX_BIN` overrides. Do not silently replace a host-wide CLI installation.

## Explicit File Delivery

Deliver arbitrary requested documents through an explicit manager MCP `send_file`
action, not automatic scanning of changed files. Scope reads to the destination
binding's real repo path and snapshot at most 20 MiB before queuing. Reuse the
existing sendDocument queue and return failure when retries do not deliver a
message. Keep Telegram group/topic destination explicit within the current chat.

## Per-Topic Reasoning

Store a nullable effort override on the binding rather than changing global Codex config.
Resolve inherited app-server effort on each run and pass it explicitly to turn/start so
resumed threads pick up resets. Steering does not change an active turn's effort.

## 2026-07-08: Quiet Run-Start Feedback

Normal Telegram prompts should not produce a verbose start dialog with repo, model, plan mode, and sandbox mode.

The runtime now uses Telegram-native feedback for immediate acknowledgement:

- Send a typing chat action when a non-queued run is accepted.
- Keep the existing silent pin of the originating message when the worker starts.
- Keep the explicit queued message when a run is behind another active or queued run.

This keeps topic history focused on user prompts, command/tool output, and final answers while still showing that the bot received the prompt.

## 2026-07-09: Batch Small Assistant Prose Messages

Telegram should not forward every tiny `agent_message` event as its own message. App-server can emit multiple assistant message items during a single turn, and forwarding each small item creates noisy short Telegram bubbles and increases rate-limit pressure.

Keep intermediate assistant prose visible, but batch consecutive short assistant messages before sending them. Substantial assistant messages should still send immediately. Tool/command/file-change messages may still be sent separately because they are operational progress, not prose chunks.

## 2026-07-13: Pack Markdown Segments Before Sending

Long assistant messages with many inline-code spans should be split by Telegram-safe size, not by individual Markdown segments. `markdownV2Chunks()` must pack rendered text, bold, inline-code, and code-block segments into full chunks before sending. Otherwise schema-like replies can become dozens of tiny bubbles such as one table name, dash, or field name per message.

## 2026-07-08: InglesConLiza Service Group Scope

The `CODEX INGLESCONLIZA.COM` Telegram group should contain only InglesConLiza.com service repos and direct service dependencies.

Use the current app/API/admin/auth/sync/drive/templates/mailer/media/meet/support/worker/public-blog surface. Do not add deprecated repos, experiments, empty placeholders, or generic marketing/content workspaces unless the scope changes explicitly.

## 2026-08-03: Per-Topic Folder Restriction

Some Telegram topics need a hard write boundary around the bound folder even when the service is globally configured with `CODEX_ALWAYS_YOLO=true`.

Use `/restrict on` to persist `restricted_to_repo=1` on the topic binding. Restricted topics ignore global YOLO for run sandbox selection: read-only bindings stay `read-only`, and write-capable bindings run as `workspace-write` with the topic folder as the workspace. Restricted app-server runs also omit the `telegram_manager` MCP bridge, so the agent cannot indirectly queue work, create topics, or edit work items in other topics through that bridge.

Use `/restrict off` to restore the normal `/mode` plus global YOLO behavior.

## 2026-08-08: Forward Manager Bridge Env To MCP

The app-server process injects `MANAGER_BRIDGE_URL`, `MANAGER_BRIDGE_TOKEN`, and `MANAGER_BRIDGE_CHAT_ID` per run. Codex stdio MCP servers do not reliably inherit arbitrary process environment unless the server config declares `env_vars`.

The `telegram_manager` MCP config must include `env_vars = ["MANAGER_BRIDGE_URL", "MANAGER_BRIDGE_TOKEN", "MANAGER_BRIDGE_CHAT_ID"]` for each app-server run. This keeps `create_topic`, `list_topics`, and queue tools scoped to the current Telegram chat even if the agent changes directories into a newly created, not-yet-bound workspace.

## 2026-08-16: Bound Telegram Send Retries

Telegram send failures must not block the global bot send queue forever. A single `sendMessage` network failure previously retried without a limit, which could keep later messages and run completion notices stuck behind it.

Transient send failures and repeated rate limits are now bounded. When the retry limit is reached, the bot logs the chat id, topic id, error, and a short message preview, drops that outbound message, and continues processing later sends.

## 2026-08-21: Surface App Permission Requests In Topic

Codex app-server `item/permissions/requestApproval` requests should not be silently denied. Plugin permission requests, including Google Drive functionality installs, are now sent to the active bound Telegram topic with Approve for this turn, Approve for session, and Deny inline buttons.

Turn approval returns the requested permission profile with `scope: "turn"`. Session approval returns it with `scope: "session"`, which is the longest app-server-supported permission grant. Denying or timing out returns an empty permission profile with `scope: "turn"`. This keeps plugin permission escalation visible to the topic while avoiding claims of permanent grants that the protocol does not support.

Connector install/connect approval prompts may arrive as `mcpServer/elicitation/request` rather than `item/permissions/requestApproval`. Non-`telegram_manager` elicitations must be surfaced in Telegram as app approvals instead of being auto-declined. Approving once returns `action: "accept"` for the current prompt; approving for session includes supported persist metadata when the elicitation advertises it.

## 2026-10-20: bounded unsupported-model recovery

Use the existing effective configured model, rather than a hard-coded model list, for one automatic retry of the exact ChatGPT account/model rejection. Persist and audit that explicit selection so a resumed thread cannot silently retain the rejected model. Treat all work signals conservatively; never automatically replay after work or for generic failures. This improves recoverability without retrying customer side effects.

## 2026-11-17: Repository-Owned Automatic Media Journaling

Automatic journal ingestion is an explicit repository opt-in through a validated `journal.config.json`, not a hard-coded topic exception. Configured voice, audio, video, video-note, and audio/video document messages are data, never agent instructions. The required `agentTrigger: "text-or-mention"` setting means standalone text retains the normal Codex behavior, while media is processed mechanically unless its caption explicitly mentions the bot. Media is never passed into the agent as task context.

Each media message uses its Telegram timestamp in the repository timezone, stores the original raw file plus metadata, updates deterministic indexes, and creates one commit. Audio and video also receive a transcription. Images are stored without speech transcription and have `not_applicable` status. File unique ID and SHA-256 checks provide idempotency. Regular Git is used for now, without Git LFS. The hosted Telegram Bot API's 20 MB download limit is the current size boundary.

For audio named `DJI_07_YYYYMMDD_HHMMSS.WAV`, archive the raw file as `YYYYMMDD_HHMMSS.WAV`, preserving the timestamp and extension from the original name.

## 2026-11-18: Journal Daemon ingress

Journal Daemon audio reaches the bridge through a multipart endpoint published only with Tailscale Serve. The tailnet access policy is the authorization boundary, so the endpoint must remain localhost-bound behind Serve and must never be exposed using Funnel or a public proxy. The request must name an existing bound Telegram group/topic, and the destination must opt into Journal media. The bridge streams raw uploads to temporary disk and converts them to MP3 before sending and archiving, preserving the source digest as the idempotency key. It persists digest delivery state so completed retries are idempotent; the unavoidable network failure during Telegram's non-idempotent send call remains at-least-once and is recorded before archive completion.

The multipart reader must accept the daemon wire format as an explicit contract, including CRLF delimiters and standard quoted content-disposition fields, while streaming the raw file instead of buffering it in process memory. Keep a narrow automated streaming test for that contract. Use 64 kbps MP3 as the delivery and archive format so large uncompressed WAV recordings fit Telegram's upload constraints where practical.
