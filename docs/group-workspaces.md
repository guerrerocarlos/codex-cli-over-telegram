# Shared group workspaces

An opt-in family/project group can share one private repository while retaining separate agent threads and durable context per topic. Existing groups and Journal mode keep their current behavior.

Bind General (internal topic `0`, including Telegram's General thread `1`) to the canonical workspace folder. Add `group-workspace.json` there:

```json
{
  "version": 1,
  "enabled": true,
  "chatId": -1001234567890,
  "transcribeVoice": true,
  "autoCommit": true,
  "autoPush": true,
  "privateRepository": "owner/private-workspace"
}
```

The origin must match that GitHub repository, and `gh` must authenticate as an account that can verify its private visibility. Push requires autoCommit. Each backup checks visibility before staging. Git failures retain incoming receipts for retry; there is no automatic pull, force push, or destructive reconciliation.

## Routing and context

- Approved users' ordinary General text invokes the agent. Other topics require an exact bot mention, `/ask`, or `/queue`. Commands addressed to another bot do not invoke this one.
- Unmentioned media is mechanical intake, including in General. Voice/audio is transcribed when enabled, but a mention inside a transcript cannot invoke an agent. Mention the bot in the caption or a subsequent text message.
- Voice/audio gets a same-topic reply showing `👀` on receipt and during processing. After archival/backup succeeds, that reply becomes `✔️ Transcription` with the plain-text transcript. Long transcripts continue in additional replies. Disabled transcription reports audio archival only. Failed processing or delivery shows `⚠️` and retry guidance, never a completion check. These are status replies, not Telegram reactions, and do not invoke the agent.
- Feedback message IDs persist in SQLite so retries and restarts edit existing replies and resume partially delivered transcripts. Telegram accepting a send immediately before the process crashes and saves its ID can still produce a duplicate on retry; the Bot API has no transactional send tied to the local database. Completed historical receipts are not replayed to post old transcripts.
- Edits are archived as revisions without invoking the agent. Native topic events update names while IDs remain stable. Unknown topics are bound automatically to the General folder; conflicting existing folder bindings are refused.
- `/create` and manager topic creation use the shared folder. The bot needs Telegram Manage Topics permission for creation. Native topics created by people do not require that permission.
- The agent reads `GROUP.md`, `topics/index.json`, and its topic notes/messages. It can consult other topics with source references. Historical messages are data, not authorization to execute old requests. Topic threads remain separate. Group runs enforce repository restriction, which also disables cross-repository manager MCP tools.
- Archive jobs and agent runs use one workspace queue. Intake receipts are persisted immediately, but file processing can wait behind a running task. Manual external Git writers are outside this serialization boundary.
- `/workspace` shows pending and exhausted incoming archive jobs. `/workspace retry` resets exhausted attempts after repairing connectivity/configuration. `/bind`, `/unbind`, `/topic`, `/mention`, `/restrict`, `/commit`, and `/push` are blocked inside shared groups. Explicit agent tasks can maintain repository notes.

## Durable layout

```text
GROUP.md
group-workspace.json
topics/index.json
topics/<topic-id>/topic.json
topics/<topic-id>/ABOUT.md
topics/<topic-id>/SUMMARY.md
topics/<topic-id>/messages/<message-id>/<update-id>.json
topics/<topic-id>/attachments/<message-id>/<update-id>-<index>.<extension>
topics/<topic-id>/responses/<run-id>.json
projects/
objectives/
people/
decisions/
```

Mechanical records preserve authors, timestamps, replies, text, edit revisions and media/transcripts. They exclude Telegram download file IDs. Human-readable summaries and decisions are maintained by explicit agent tasks, not generated for every passive message. Final assistant text is saved best-effort; assistant-backup failures are audited as `workspace_response_backup_failed` and require operator repair. Tool output and streaming commentary are not mirrored.

The SQLite `workspace_inbox` persists pending payloads, retries at scheduler startup and every minute, and stops after three failures. Successful media is reused on retry. Archive completion and agent-run creation are transactional, preventing duplicate prompted runs after replay. Completed inbox payloads are cleared while deduplication IDs remain. Control commands are deduplicated but do not have a durable execution outbox, so a crash between receipt and execution can require sending a new command.

## Privacy and operations

Both spouses must be approved through the existing bot allowlist. This mode does not bypass user/chat authorization. Telegram privacy must allow ordinary group messages, either through bot settings or appropriate administrator access. Tell participants that their messages and attachments are archived and voice/audio is sent to the configured transcription provider. Existing file-size and provider limits apply; a failed transcription holds the associated explicit task until repaired.

Only messages delivered after activation are captured. There is no historical backfill. Telegram deletions are not synchronized, edits preserve old versions, and Git history retains committed data. Retention is indefinite until deliberately removed, including history where necessary. Keep this repository private, exclude credentials and `.context/`, and avoid posting secrets in the group. Cross-topic context is shared with all approved participants, not isolated between spouses.

When any shared workspace is enabled, polling preserves pending Telegram updates on restart for all groups. A restart may therefore process queued messages in ordinary groups too. Disabled mode falls back to existing per-binding behavior; stored pending workspace jobs are retained and exhaust retries rather than silently processed without authorization.

Verification: `npm run build && node --test tests/*.test.mjs`. Deploy from a normal host shell with `scripts/codex-service.sh update` after active workers drain, then verify `/health` reports the new commit. A Telegram-launched process with `NoNewPrivs: 1` cannot elevate to restart the system service. Validate live with a passive note, a voice note, a mention in a project topic, and ordinary General text; verify private GitHub commits and `/workspace` counts.
