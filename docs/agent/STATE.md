# Agent State

- 2026-12-17: implemented automatic shared-workspace voice/audio transcript replies,
  with 👀 receipt/processing status, ✔️ completion, and ⚠️ failure guidance.
  Feedback IDs persist for retry/restart reuse. Live health confirms deployment
  `acf90e4dcf78b714e83a77857d58c584037c5acd` at `2026-12-17T14:21:47Z`.
  A voice receipt recovered automatically after one failed attempt: archived
  transcript, completed delivery and matching private GitHub/local HEAD verified.
  All seven current workspace receipts are complete. Initial failure cause is
  unknown because the archive catch currently logs only a generic failure.

- 2026-12-17: implemented opt-in shared group workspaces with a durable incoming
  SQLite inbox, automatic same-folder topic bindings, mechanical message/media
  records, voice/audio transcription, General text triggers and mentions elsewhere.
  Runs and archive writes serialize per workspace; backups verify a private origin.
  See [workspace operations](../group-workspaces.md). User performed the guarded
  restart; live health confirms `5fde2daf685e682f9b125ef949aef9bdd8165383`, deployed
  at `2026-12-17T13:37:10Z`, with the bot started and system service active.
  Workspace configuration is enabled; subsequent live voice acceptance is recorded
  in the feedback release entry above.
  The service env now selects the repository Codex binary. Pending Telegram updates
  are retained on startup whenever a shared workspace is enabled.

- 2026-11-24: implemented quiet execution output by default (`TELEGRAM_TOOL_OUTPUT=false`),
  retained per-topic OpenAI connections, `/close`, guarded `/new`, compaction reuse and
  connection cleanup. Pinned and installed repository CLI 0.172.0. All 30 regression
  tests and a real two-turn same-connection smoke test passed. The live service still
  selects `/usr/bin/codex` 0.163.0; activation requires the host-shell env switch and
  guarded update in RUNBOOK because `NoNewPrivileges` blocks elevation here.
  Question buttons and native goal continuation remain unimplemented.

- 2026-11-24: audited installed Codex 0.163.0 against stable 0.172.0. Questions
  are currently empty-answered or dropped; native goals need multi-turn session
  support. See [feature audit](CODEX_FEATURE_AUDIT_2026-11-24.md) for the proposed
  integration and acceptance plan. No upgrade or runtime changes made.

- 2026-11-21: implemented explicit `telegram_manager.send_file` delivery for regular
  repo files up to 20 MiB, with captions, destination binding validation, queued
  sends, and Telegram message ID confirmation. Deployment pending external-shell
  update because the running system service has NoNewPrivileges enabled.

## Current Runtime

- 2026-10-21: the manager MCP app-server arguments require one `-c` flag for every override. Two missing flags made manager-topic runs exit immediately with code 2 after the 0.163.0 Codex CLI upgrade. Regression coverage now verifies the complete argument sequence.

- 2026-10-22: a nightly `codex-cli-over-telegram-cli-update.timer` updates the Codex CLI only when no non-superseded run is queued or running. A changed CLI version causes a second run check, guarded bridge restart, and health verification. OpenAI unavailable-model rejections retry once before work with the current configured default model and persist that selection for later runs.

- 2026-11-17: automatic media journaling is live on deployed commit `cc36e93bb440fc2f718e86dc2930276e56f70a0e`, deployed at `2026-11-17T14:28:23Z`. Health reported `ok: true` and `telegramBotStarted: true`; startup recovery confirmed the LIFE `Journal` repository was clean and pushed. The deployed source archives voice/audio/video messages with raw media, transcript, metadata, and indexes, then creates one regular Git commit per media message and pushes it. Journal media is mechanical and never becomes agent context. Standalone text starts Codex normally, while a media caption starts it only when it explicitly mentions the bot. Pushed source now adds Telegram photos and image documents, storing them with a `not_applicable` transcription status. Image activation awaits a safe bridge restart after the active Journal run completes. A fresh post-deployment image remains the manual end-to-end acceptance check.

- 2026-11-17: pushed source also recognizes audio named `DJI_07_YYYYMMDD_HHMMSS.WAV` and archives it as `YYYYMMDD_HHMMSS.WAV`. This naming rule awaits the same guarded deployment as image ingestion.

- 2026-11-23: the Journal Daemon multipart endpoint at `/journal-daemon/v1/imports` trusts the private Tailscale network rather than a bearer token. It validates the configured bound Telegram group/topic, posts audio there, and archives it through the Journal pipeline. It must remain localhost-bound behind Tailscale Serve, never Funnel or a public proxy.
- 2026-11-23: a canonical multipart import from `air15` was accepted with HTTP `201` after Tailscale Serve activation. The bridge streams raw Journal Daemon multipart uploads to temporary disk, validates the source digest, converts audio to 64 kbps MP3 with ffmpeg, then sends and archives the MP3. Raw uploads have no application byte cap; temporary disk capacity and Telegram's MP3 upload limit remain operational bounds.
- 2026-11-23: end-to-end live acceptance completed from Air15. The bridge processed 36 durable DJI WAV spool entries through the tailnet-only endpoint, converted each to MP3, sent it to the bound LIFE Journal topic, and completed Journal archival. Tailscale Serve must run with `--bg` on the installed CLI so the HTTPS route persists after the command exits.
- 2026-11-24: Journal Daemon successful imports post a quiet `USB Drive Audio received.` result in the same Journal topic after archival, followed by a direct GitHub URL to the entry when the Journal origin is GitHub. Notification delivery is best effort, so it cannot invalidate an otherwise completed import.
- 2026-11-24: successful Journal audio received directly through Telegram uses the same compact result, labeled `Telegram Audio received.`, with a direct GitHub entry URL. Video and image reports retain their existing archive details.
- 2026-11-24: the compact URL responses for USB imports and direct Telegram audio were deployed on `cd97a05931f1470d6806cc1085e8f798b84c2bc7`. Health confirmed the service was active and Telegram-ready after the guarded restart.

- Per-topic `/reasoning` overrides are stored in `topic_bindings.reasoning_effort` (NULL inherits Codex config), passed to exec and app-server, and included in fleet exports. Active turns are unchanged. Implementation verified on 2026-10-16; deployment requires an external shell because the running service has NoNewPrivileges enabled.

- Service: `codex-cli-over-telegram`
- Workspace: `/home/gnu/codex-cli-over-telegram`
- Backend: Codex app-server by default
- Health readiness requires both the local HTTP health server and Telegram long-polling startup. `/health` returns HTTP `503` with `telegramBotStarted: false` while the process is not yet receiving Telegram updates.
- 2026-08-19 incident: after an operator-requested restart, the service process restarted but remained not Telegram-ready because authenticated Telegram Bot API calls such as `getMe` timed out from this host. `/health` correctly returned HTTP `503` with `telegramBotStarted: false`; do not treat the process as recovered until `getMe` and `/health` both succeed.
- Telegram topic bindings and run state are stored in `data/state.sqlite`.
- Dynamic Telegram chat/user allowlists are stored under `data/` and complement the static environment allowlists.
- Topic bindings can opt into folder restriction with `/restrict on`; restricted runs ignore global YOLO, stay within the bound folder write boundary, and do not receive the Telegram manager MCP bridge.
- Topic bindings can opt into mention-only triggering with `/mention on`; ordinary text and uploads are ignored unless they mention the bot, while explicit commands still work.
- App-server runs forward `MANAGER_BRIDGE_URL`, `MANAGER_BRIDGE_TOKEN`, and `MANAGER_BRIDGE_CHAT_ID` into the `telegram_manager` MCP server via `env_vars`, so bridge tools stay scoped to the current Telegram chat.
- Telegram outbound sends use bounded retries. Repeated transient send failures are logged and dropped so one failed message cannot block later bot replies forever.
- The Telegram API client forces IPv4 for Bot API requests because this host can reach `api.telegram.org` over IPv4 while IPv6 can fail, which previously left the service half-started with only `/health` listening.
- Topic bindings support text-only mode for non-technical audiences. It suppresses command output, changed-file notices, fenced code, and diffs while preserving plain-language agent responses.
- Unknown Telegram users can request access through the same approval-topic workflow as new chats. Approved user IDs are persisted in the configured allow-list file and take effect without a service restart.
- New Telegram task prompts include a validated requester username, so the agent can address completion to the person who asked rather than always to the workspace owner.
- Source now treats dropped Telegram send-queue results as run-output delivery failures, so future deployments should not silently appear successful when the final reply was not accepted by Telegram. This source change was not live-deployed during the 2026-08-19 incident because authenticated Telegram Bot API calls from the host were timing out.
- Codex app-server plugin permission requests, such as installing Google Drive functionality, are surfaced in the run's bound Telegram topic with Approve for this turn, Approve for session, and Deny buttons. Session approval is the longest app-server-supported permission scope.
- Codex app-server MCP app approval elicitations are also surfaced in the active Telegram topic. This is the path used by app and connector prompts such as Google Drive install/connect approvals.
- Generated images can arrive two ways: changed image files inside the bound repo, or Codex imagegen cache files under `~/.codex/generated_images/<thread-id>/`. Telegram delivery must watch both because imagegen-created previews may never appear as repo file changes.
- 2026-09-16 LIFE `home-printer` topic runs failed on `Reconnecting... 2/5` while the bridge treated an app-server `error` notification as terminal. The bridge now reports these notices as progress and waits for `turn/completed`; unexpected app-server exit still fails the run. Commit `b1157f7ee1e21493c1488ce375005c02a2321394` was deployed and diagnostic run `#74` completed with `LIFE CONNECTED`.

## 2026-08-08 W7S Topic Repair

- User attempted to bootstrap `/home/gnu/account-w7s-io` from the W7S group.
- The repo/deploy run completed, but the agent-reported topic creation failed because the `telegram_manager` MCP bridge did not receive the W7S chat id reliably.
- Live repair created and bound topic `account-w7s-io` as topic `#2208` in chat `-1004477958494`.

## 2026-07-07 Check

- Local health endpoint responded successfully on `http://127.0.0.1:8787/health`.
- Reported deployment metadata:
  - Branch: `main`
  - Commit: `4260140e23f5ab9ad0d71d91ce4391b6df9d07a2`
  - Deployed at: `2026-07-07T01:33:23Z`
- The service process was active under systemd.
- The ICL CODEX group was accepting incoming messages and creating runs.

## Known Operational Notes

- `topic_messages` currently records incoming Telegram messages used by manager tools; outbound bot replies are not stored there.
- Telegram may echo bot-authored messages as updates from the bot account, which can create noisy `unauthorized_message` audit entries for the bot user.
- The production unit is the system service `codex-cli-over-telegram.service`, not the inactive user unit with the same name.

## Telegram Groups

- `ROOT CODEX`: `-1004391890477`
- `ICL CODEX (old)`: `-1003947953517`
- `CODEX INGLESCONLIZA.COM`: `-1003696100403`

`CODEX INGLESCONLIZA.COM` was first observed as temporary group id `-5310780057`, then migrated by Telegram to forum supergroup id `-1003696100403`. Keep the supergroup id in the dynamic chat allowlist.

## 2026-07-08 Telegram Restart Loop

- Incident: the bot entered a restart loop while resuming LIFE cron run `#1095`.
- Cause: the LIFE group had migrated from chat id `-5568898498` to supergroup chat id `-1004361900873`; Telegram returned `migrate_to_chat_id`, and the send error was previously fatal.
- Recovery: cron job `#1` and current run `#1095` now point to binding `#32` / chat `-1004361900873`; stale duplicate run `#1048` was marked failed.
- Code fix: Telegram sends now retry once against Telegram's returned migrated chat id instead of crashing the process.

## 2026-07-09 Omattic Topic Correction

- `coach-omattic-com` was accidentally created in the InglesConLiza CODEX group as topic `559`.
- The accidental topic was deleted from chat `-1003696100403`.
- The correct OMATTIC CODEX topic is chat `-1003996402615`, topic `1407`, stored as binding `#101`.
- Root cause: `managerBridgeMcp` could infer `MANAGER_BRIDGE_CHAT_ID` from an arbitrary running Codex app-server process when the current tool process lacked a chat id, which is unsafe during concurrent multi-group runs.
- Guardrail: bridge tools now get their chat id only from the current run environment or the current repo path's binding, never from another running process.

## 2026-07-15 Server Restart Recovery

- Symptom: after host restart, the system unit was enabled and active, but the service repeatedly restarted during interrupted-run recovery.
- Verified systemd state: `codex-cli-over-telegram.service` was loaded from `/etc/systemd/system/codex-cli-over-telegram.service`, enabled, and active after systemd restarted it.
- Verified health before the fix: `http://127.0.0.1:8787/health` returned `branch=main`, `commitHash=475ec01eb49d214df9fcb14995dc7382afef8af2`, and `deployedAt=2026-07-13T16:52:07Z`.
- Immediate crash cause: queued cron run `#1252` for binding `#57` / topic `inglesconliza-manager` targeted chat `-1003996402615`, thread `515`; Telegram returned `400: Bad Request: message thread not found` when the restart notice was sent.
- Code fix: restart-resume notices are now best-effort, and unexpected run-queue task errors are logged instead of escaping the queue chain.

## 2026-10-20 unsupported ChatGPT model fallback

- Added a narrow fallback for the exact unsupported-model ChatGPT rejection, including stale resumed-thread models. It retries once using the effective configured model explicitly, persists the topic selection and records an `unsupported_model_fallback` audit event.
- Any observed work, output, tool activity, approvals, usage or unknown progress prevents automatic replay. Unrelated errors and unavailable/same fallback models remain failures.
- Source is implemented and tested; activation requires a safe bridge restart after active workers drain. Do not describe a pushed commit as live behavior.
