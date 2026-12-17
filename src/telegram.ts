import { appendFileSync, mkdirSync, type Dirent } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { Agent as HttpsAgent } from "node:https";
import os from "node:os";
import path from "node:path";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { AppConfig } from "./config.js";
import type { BridgeRequest, BridgeResult } from "./health.js";
import type {
  CodexBackend,
  CodexRunEvent,
  InterruptedRunRecord,
  ModelProvider,
  RunRecord,
  SandboxMode,
  ThreadTokenUsageSnapshot,
  TopicBinding,
  WorkItemRecord,
  WorkItemStatus,
} from "./types.js";
import { Storage } from "./storage.js";
import { readTelegramAttachment } from "./telegramFile.js";
import { RunQueue } from "./runQueue.js";
import { runWithModelFallback } from "./modelFallback.js";
import { resolveAllowedRepoPath } from "./pathPolicy.js";
import { codeBlock, markdownV2Chunks, truncateText } from "./text.js";
import { commitAll, currentBranch, diffSummary, fullDiff, isGitRepository, pushHead, statusShort } from "./git.js";
import {
  listCodexModels,
  readCodexConfig,
  readCodexUsage,
  type CodexConfigSnapshot,
  type CodexModelInfo,
} from "./codexMetadata.js";
import { claudeModelOptions, providerFromAlias, providerLabel, xaiModelOptions } from "./modelProviders.js";
import { logger } from "./logger.js";
import { TelegramSendQueue } from "./telegramSendQueue.js";
import { nextCronRunAfter, validateCronExpression } from "./cron.js";
import { TelegramRichDraftStreamer } from "./telegramRichStream.js";
import {
  saveTelegramFileToContext,
  saveTranscriptForAudio,
  transcribeStoredAudio,
  type StoredContextFile,
  type TelegramFileRef,
} from "./telegramMedia.js";
import { archiveJournalMedia, formatTelegramAudioArchiveResult, isJournalMedia, journalEntryUrl, loadJournalConfig, type JournalConfig } from "./journal.js";
import { archiveWorkspaceMessage, archiveWorkspaceResponse, groupContextPrompt, loadGroupWorkspace,
  workspacePrompt, workspaceQueueKey, type WorkspaceMessage } from "./groupWorkspace.js";
import { updateWorkspaceFeedback } from "./workspaceFeedback.js";

export interface TopicRef {
  chatId: number;
  messageThreadId: number;
}

interface SendOptions {
  notify?: boolean;
  replyToMessageId?: number | null;
}

interface TelegramFileLike {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
  duration?: number;
}

interface TelegramPhotoLike extends TelegramFileLike {
  width?: number;
  height?: number;
}

interface TelegramMessageWithFiles {
  message_id?: number;
  caption?: string;
  photo?: TelegramPhotoLike[];
  document?: TelegramFileLike;
  audio?: TelegramFileLike;
  video?: TelegramFileLike;
  animation?: TelegramFileLike;
  video_note?: TelegramFileLike;
  voice?: TelegramFileLike;
  sticker?: TelegramFileLike;
}

interface HandlePromptOptions {
  forceQueue?: boolean;
  planMode?: boolean;
  contextFiles?: ContextFilePrompt[];
  includePendingContext?: boolean;
}

interface CreateTelegramBotOptions {
  queue?: RunQueue;
}

interface ContextFilePrompt {
  kind: string;
  relativePath: string;
  originalName: string | null;
  mimeType: string | null;
  fileSize: number;
}

const sendQueues = new WeakMap<AppConfig, TelegramSendQueue>();
const telegramApiAgent = new HttpsAgent({ keepAlive: true, family: 4 });

export function createTelegramBot(
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  options: CreateTelegramBotOptions = {},
): Bot {
  const bot = new Bot(config.telegramBotToken, {
    client: {
      baseFetchConfig: {
        compress: true,
        agent: telegramApiAgent,
      },
      timeoutSeconds: 60,
    },
  });
  const queue = options.queue ?? new RunQueue(config.maxParallelRuns);
  const sendQueue = sendQueueFor(config);

  bot.use(async (ctx, next) => {
    const fromId = ctx.from?.id;
    const chatId = ctx.chat?.id;

    if (!fromId || !chatId) {
      return;
    }

    if (config.allowedTelegramUserIds.size === 0 || config.allowedTelegramChatIds.size === 0) {
      storage.audit({
        telegramUserId: fromId,
        chatId,
        messageThreadId: ctx.message?.message_thread_id ?? null,
        eventType: "bootstrap_setup_message",
        details: { username: ctx.from?.username ?? null },
      });
      await reply(ctx, bootstrapSetupText(ctx, config), config, sendQueue);
      return;
    }

    if (!config.allowedTelegramUserIds.has(fromId)) {
      storage.audit({
        telegramUserId: fromId,
        chatId,
        messageThreadId: ctx.message?.message_thread_id ?? null,
        eventType: "unauthorized_message",
        details: { username: ctx.from?.username ?? null },
      });
      await sendUserApprovalRequest(bot, config, storage, ctx, sendQueue);
      await reply(
        ctx,
        [
          "Your access to this agent has not been approved yet.",
          "",
          "An approval request was sent to the bot management topic.",
        ].join("\n"),
        config,
        sendQueue,
      );
      return;
    }

    if (!config.allowedTelegramChatIds.has(chatId)) {
      storage.audit({
        telegramUserId: fromId,
        chatId,
        messageThreadId: ctx.message?.message_thread_id ?? null,
        eventType: "unauthorized_chat",
        details: { username: ctx.from?.username ?? null },
      });
      await sendChatApprovalRequest(bot, config, storage, ctx, sendQueue);
      await reply(
        ctx,
        [
          "This chat is not authorized.",
          "",
          "An approval request was sent to the main bot management topic.",
        ].join("\n"),
        config,
        sendQueue,
      );
      return;
    }

    await next();
  });

  bot.use(async (ctx, next) => {
    const general = ctx.chat && storage.getBinding(ctx.chat.id, 0);
    const workspace = general && loadGroupWorkspace(general.repoPath, general.chatId);
    if (workspace && general) {
      const rawId = (ctx.message ?? ctx.editedMessage ?? ctx.callbackQuery?.message)?.message_thread_id ?? 0;
      sharedTopicRefs.set(ctx, { chatId: general.chatId, messageThreadId: rawId === 1 ? 0 : rawId });
    }
    const message = ctx.message ?? ctx.editedMessage;
    if (!workspace || !general || !message) return next();
    if (ctx.from?.is_bot || !ctx.from) return;
    const topicId = message.message_thread_id === 1 ? 0 : message.message_thread_id ?? 0;
    const title = message.forum_topic_created?.name ?? message.forum_topic_edited?.name ?? null;
    let binding = storage.getBinding(general.chatId, topicId);
    if (binding && binding.repoPath !== general.repoPath) {
      await reply(ctx, "This topic has a conflicting repository binding. Shared-workspace migration needs an explicit review.", config);
      return;
    }
    if (!binding || title) {
      binding = storage.upsertBinding({ chatId: general.chatId, messageThreadId: topicId,
        topicName: title ?? (topicId === 0 ? "General" : `Topic ${topicId}`), repoPath: general.repoPath,
        createdByUserId: ctx.from.id, sandboxMode: general.sandboxMode, modelProvider: general.modelProvider });
    }
    storage.updateBindingMentionOnly(binding.id, topicId !== 0);
    const text = ("text" in message ? message.text : "caption" in message ? message.caption : "") ?? "";
    const control = text.match(/^\/([\w]+)(?:@([\w]+))?(?:\s|$)/);
    const payload: WorkspaceMessage = {
      updateId: ctx.update.update_id, messageId: message.message_id, topicId, topicName: title,
      date: message.date, edited: Boolean(ctx.editedMessage), authorId: ctx.from.id,
      authorName: ctx.from.username ?? ctx.from.first_name ?? null,
      replyToMessageId: message.reply_to_message?.message_id ?? null,
      text, files: extractTelegramFileRefs(ctx), prompt: null,
      service: message.forum_topic_created ? "topic_created" : message.forum_topic_edited ? "topic_edited"
        : message.forum_topic_closed ? "topic_closed" : message.forum_topic_reopened ? "topic_reopened"
        : !text && !extractTelegramFileRefs(ctx).length ? "service_message" : null,
    };
    const task = workspacePrompt(payload, bot.botInfo.username);
    payload.prompt = task ? requesterAwareTaskPrompt(ctx, task) : null;
    const inserted = storage.enqueueWorkspaceUpdate(general.chatId, payload.updateId, binding.id, JSON.stringify(payload));
    if (inserted) {
      try { await updateWorkspaceFeedback(bot, storage, general.chatId, payload, "👀 Received, queued for processing…"); }
      catch { logger.warn("workspace receipt feedback failed", { updateId: payload.updateId }); }
    }
    recoverGroupWorkspaceMessages(bot, config, storage, codex, queue);
    if (!inserted) return;
    if (ctx.editedMessage || !control || ["ask", "queue"].includes(control[1]!)) return;
    if (control[2] && control[2].toLowerCase() !== bot.botInfo.username.toLowerCase()) return;
    if (control[1] === "workspace") {
      if (/\sretry\s*$/i.test(text)) {
        storage.retryWorkspaceUpdates(general.chatId);
        recoverGroupWorkspaceMessages(bot, config, storage, codex, queue);
      }
      const status = storage.workspaceInboxStatus(general.chatId);
      await reply(ctx, `Shared workspace: ${general.repoPath}\nGeneral: normal text. Other topics: mentions only.\nPending archive jobs: ${status.pending}; failed: ${status.failed}.\nUse /workspace retry to retry failed jobs.`, config);
      return;
    }
    if (["bind", "unbind", "topic", "mention", "restrict", "commit", "push"].includes(control[1]!)) {
      await reply(ctx, "This group uses one shared workspace with automatic topic routing and backups. Use /workspace for status; ask the agent explicitly for repository changes.", config);
      return;
    }
    await next();
  });

  bot.command("help", async (ctx) => {
    await reply(ctx, helpText(), config, sendQueue);
  });

  bot.command("bind", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "This chat has no topic id. Use this command inside a Telegram forum topic.", config);
      return;
    }

    const requestedPath = ctx.match.trim();
    if (!requestedPath) {
      await reply(ctx, "Usage: /bind /absolute/path or /bind ~/path", config);
      return;
    }

    try {
      const repoPath = await resolveAllowedRepoPath(requestedPath, config.allowedRepoRoots);
      const topicName = topicNameForPath(repoPath);
      const isRepo = await isGitRepository(repoPath);

      const binding = storage.upsertBinding({
        chatId: topic.chatId,
        messageThreadId: topic.messageThreadId,
        topicName,
        repoPath,
        createdByUserId: ctx.from?.id ?? 0,
        sandboxMode: effectiveSandboxMode(config, config.defaultSandboxMode),
        modelProvider: config.defaultModelProvider,
      });
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: topic.chatId,
        messageThreadId: topic.messageThreadId,
        eventType: "bind",
        details: { repoPath },
      });

      const branch = isRepo ? await currentBranch(repoPath) : "(not a git repository)";
      const renameResult = await renameForumTopicForBinding(ctx, binding, topicName);
      await reply(
        ctx,
        [
          `Bound this topic to:`,
          codeBlock(binding.repoPath),
          "",
          `Branch:\n${codeBlock(branch)}`,
          `Model:\n${codeBlock(await modelLabel(config, binding))}`,
          `Plan mode:\n${codeBlock(formatPlanMode(binding.planMode))}`,
          `Reasoning (next run): ${binding.reasoningEffort ?? "Codex default"}`,
          `Mention-only:\n${codeBlock(formatMentionOnly(binding.mentionOnly))}`,
          `Text-only:\n${codeBlock(formatPlainTextOnly(binding.plainTextOnly))}`,
          `Mode:\n${codeBlock(effectiveRunSandboxMode(config, binding))}`,
          `Folder restriction:\n${codeBlock(formatFolderRestriction(binding))}`,
          isRepo ? null : "Git commands are unavailable until this path is initialized as a repo.",
          renameResult,
        ]
          .filter(Boolean)
          .join("\n"),
        config,
      );
    } catch (error) {
      await reply(ctx, error instanceof Error ? error.message : String(error), config);
    }
  });

  bot.command("create", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "Use /create inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
      return;
    }

    const requestedFolder = ctx.match.trim();
    if (!requestedFolder) {
      await reply(ctx, "Usage: /create folder-name", config);
      return;
    }

    try {
      const general = storage.getBinding(topic.chatId, 0);
      if (general && loadGroupWorkspace(general.repoPath, general.chatId)) {
        const result = await createSharedWorkspaceTopic(bot, storage, general, requestedFolder, ctx.from?.id ?? general.createdByUserId);
        recoverGroupWorkspaceMessages(bot, config, storage, codex, queue);
        await reply(ctx, `Created topic ${result.topicName} (#${result.messageThreadId}) in the shared workspace.`, config);
        return;
      }
      const repoPath = resolveNewWorkspacePath(requestedFolder, config.allowedRepoRoots);
      const topicName = topicNameForPath(repoPath);
      const directoryState = await ensureWorkspaceDirectory(repoPath);

      const createdTopic = await ctx.api.createForumTopic(topic.chatId, topicName);
      const binding = storage.upsertBinding({
        chatId: topic.chatId,
        messageThreadId: createdTopic.message_thread_id,
        topicName,
        repoPath,
        createdByUserId: ctx.from?.id ?? 0,
        sandboxMode: effectiveSandboxMode(config, config.defaultSandboxMode),
        modelProvider: config.defaultModelProvider,
      });

      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: topic.chatId,
        messageThreadId: createdTopic.message_thread_id,
        eventType: "create_workspace_topic",
        details: { repoPath, topicName },
      });

      await reply(
        ctx,
        [
          "Created folder and topic:",
          codeBlock(repoPath),
          "",
          directoryState === "existed" ? "Folder already existed; topic and binding were created." : null,
          `Topic: ${topicName}`,
          `message_thread_id: ${createdTopic.message_thread_id}`,
        ]
          .filter(Boolean)
          .join("\n"),
        config,
      );
      await sendText(
        bot,
        config,
        binding,
        [
          "This topic is ready.",
          "",
          directoryState === "existed" ? "Bound existing folder:" : "Bound new folder:",
          codeBlock(repoPath),
          "",
          "Send a normal message here to start working in this folder.",
        ].join("\n"),
        { notify: true },
      );
    } catch (error) {
      await reply(ctx, `Could not create workspace topic:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("where", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const isRepo = await isGitRepository(binding.repoPath);
    const branch = isRepo ? await currentBranch(binding.repoPath) : "(not a git repository)";
    const status = isRepo ? await statusShort(binding.repoPath) : "not a git repository";
    await reply(
      ctx,
      [
        `Repo: ${binding.repoPath}`,
        codeBlock(binding.repoPath),
        `Branch:\n${codeBlock(branch)}`,
        `Model:\n${codeBlock(await modelLabel(config, binding))}`,
        `Plan mode:\n${codeBlock(formatPlanMode(binding.planMode))}`,
        `Reasoning (next run): ${binding.reasoningEffort ?? "Codex default"}`,
        `Mention-only:\n${codeBlock(formatMentionOnly(binding.mentionOnly))}`,
        `Text-only:\n${codeBlock(formatPlainTextOnly(binding.plainTextOnly))}`,
        `Mode:\n${codeBlock(effectiveRunSandboxMode(config, binding))}`,
        `Folder restriction:\n${codeBlock(formatFolderRestriction(binding))}`,
        `Codex session:\n${codeBlock(binding.codexThreadId ?? "(new)")}`,
        `Status:\n${codeBlock(binding.status)}`,
        "",
        `Git status:\n${codeBlock(status)}`,
      ].join("\n"),
      config,
    );
  });

  bot.command("models", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    try {
      const models = await listAllModelOptions(config);
      if (models.length === 0) {
        await reply(ctx, "No models are configured.", config);
        return;
      }
      await replyWithModelKeyboard(
        ctx,
        config,
        [
          "Available models:",
          "",
          `Current: ${await modelLabel(config, binding)}`,
          "Tap a button to set this topic's provider and model.",
        ].join("\n"),
        modelKeyboard(models, binding.modelProvider, binding.model, binding.modelServiceTier),
      );
    } catch (error) {
      await reply(ctx, `Could not list models:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("model", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const requestedModel = ctx.match.trim();
    if (!requestedModel) {
      await sendModelSwitcher(ctx, config, binding);
      return;
    }

    if (requestedModel === "default" || requestedModel === "clear" || requestedModel === "reset") {
      storage.updateBindingModelSelection(binding.id, config.defaultModelProvider, null);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "model",
        details: { modelProvider: config.defaultModelProvider, model: null },
      });
      await reply(ctx, `Topic model reset to Codex config default:\n${codeBlock(await globalModelLabel(config, binding.repoPath))}`, config);
      return;
    }

    try {
      const requested = parseRequestedModel(binding.modelProvider, requestedModel);
      const models = requested.explicitProvider
        ? await listModelOptions(config, requested.provider)
        : await listAllModelOptions(config);
      const match = findModelMatch(models, requested.model, binding.modelProvider, requested.serviceTier);
      if (!match) {
        await reply(
          ctx,
          [`Unknown model:`, codeBlock(requested.model), "", "Use /models to list available models."].join("\n"),
          config,
        );
        return;
      }

      storage.updateBindingModelSelection(binding.id, match.provider, match.model, match.serviceTier ?? null);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "model",
        details: { modelProvider: match.provider, model: match.model, serviceTier: match.serviceTier ?? null },
      });
      await reply(
        ctx,
        [`Topic model set to:`, codeBlock(modelSelectionLabel(match)), "", "The next run will use the new model in this thread."].join("\n"),
        config,
      );
    } catch (error) {
      await reply(ctx, `Could not set model:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("reasoning", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) return;
    if (binding.modelProvider !== "openai") {
      await reply(ctx, "Per-topic reasoning is currently supported for OpenAI/Codex topics only.", config);
      return;
    }
    const value = ctx.match.trim().toLowerCase();
    if (!value) {
      const inherited = binding.reasoningEffort === null
        ? (await readCodexConfig(config.codexBin, binding.repoPath)).reasoningEffort
        : null;
      await reply(ctx, `Reasoning: ${binding.reasoningEffort ?? `default (${inherited ?? "model default"})`}\nUsage: /reasoning low|medium|high|xhigh|minimal|none|default\nSupported levels depend on the selected model. Changes apply to the next run.`, config);
      return;
    }
    if (!["none", "minimal", "low", "medium", "high", "xhigh", "default"].includes(value)) {
      await reply(ctx, "Usage: /reasoning low|medium|high|xhigh|minimal|none|default", config);
      return;
    }
    const reasoningEffort = value === "default" ? null : value;
    storage.updateBindingReasoningEffort(binding.id, reasoningEffort);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null, chatId: binding.chatId,
      messageThreadId: binding.messageThreadId, eventType: "reasoning",
      details: { reasoningEffort },
    });
    await reply(ctx, `Topic reasoning set to ${value}. Applies to the next run; an active run keeps its current effort.`, config);
  });

  bot.command("provider", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const requestedProvider = ctx.match.trim();
    if (!requestedProvider) {
      await reply(
        ctx,
        [
          `Current provider:\n${codeBlock(providerLabel(binding.modelProvider))}`,
          "",
          "Use `/provider openai`, `/provider xai`, or `/provider claude`.",
        ].join("\n"),
        config,
      );
      return;
    }

    const provider = providerFromAlias(requestedProvider);
    if (!provider) {
      await reply(ctx, `Unknown provider:\n${codeBlock(requestedProvider)}\n\nUse openai, xai, or claude.`, config);
      return;
    }

    storage.updateBindingModelSelection(binding.id, provider, null);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "provider",
      details: { modelProvider: provider, model: null },
    });
    await reply(
      ctx,
      [`Topic provider set to:`, codeBlock(providerLabel(provider)), "", "Topic model was reset. Use /models to choose a model."].join("\n"),
      config,
    );
  });

  bot.callbackQuery(/^model:(default|set:.+)$/, async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      await ctx.answerCallbackQuery({ text: "This topic is not bound.", show_alert: true });
      return;
    }

    const data = ctx.callbackQuery.data;
    if (data === "model:default") {
      storage.updateBindingModelSelection(binding.id, config.defaultModelProvider, null);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "model",
        details: { modelProvider: config.defaultModelProvider, model: null },
      });
      await ctx.answerCallbackQuery({ text: "Model reset to default." });
      await reply(ctx, `Topic model reset to Codex config default:\n${codeBlock(await globalModelLabel(config, binding.repoPath))}`, config);
      return;
    }

    const requested = parseRequestedModel(binding.modelProvider, data.slice("model:set:".length));
    try {
      const models = await listModelOptions(config, requested.provider);
      const match = findModelMatch(models, requested.model, binding.modelProvider, requested.serviceTier);
      if (!match) {
        await ctx.answerCallbackQuery({ text: "Unknown model.", show_alert: true });
        await sendModelSwitcher(ctx, config, binding);
        return;
      }

      storage.updateBindingModelSelection(binding.id, match.provider, match.model, match.serviceTier ?? null);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "model",
        details: { modelProvider: match.provider, model: match.model, serviceTier: match.serviceTier ?? null },
      });
      await ctx.answerCallbackQuery({ text: `Model set to ${match.model}.` });
      await reply(
        ctx,
        [`Topic model set to:`, codeBlock(modelSelectionLabel(match)), "", "The next run will use the new model in this thread."].join("\n"),
        config,
      );
    } catch (error) {
      await ctx.answerCallbackQuery({ text: "Could not set model.", show_alert: true });
      await reply(ctx, `Could not set model:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.callbackQuery(/^chatapprove:-?\d+$/, async (ctx) => {
    const fromId = ctx.from?.id;
    if (!fromId || !config.allowedTelegramUserIds.has(fromId)) {
      await ctx.answerCallbackQuery({ text: "Not authorized.", show_alert: true });
      return;
    }

    const chatId = Number(ctx.callbackQuery.data.slice("chatapprove:".length));
    if (!Number.isSafeInteger(chatId)) {
      await ctx.answerCallbackQuery({ text: "Invalid chat id.", show_alert: true });
      return;
    }

    const alreadyAllowed = config.allowedTelegramChatIds.has(chatId);
    persistAllowedTelegramChat(config, chatId);
    storage.audit({
      telegramUserId: fromId,
      chatId,
      messageThreadId: null,
      eventType: "chat_approved",
      details: { approvedBy: fromId, alreadyAllowed },
    });
    await ctx.answerCallbackQuery({ text: alreadyAllowed ? "Chat was already approved." : "Chat approved." });
    await reply(
      ctx,
      [
        alreadyAllowed ? "Chat was already approved:" : "Approved Telegram chat:",
        codeBlock(String(chatId)),
      ].join("\n"),
      config,
    );
  });

  bot.callbackQuery(/^userapprove:\d+$/, async (ctx) => {
    const fromId = ctx.from?.id;
    if (!fromId || !config.allowedTelegramUserIds.has(fromId)) {
      await ctx.answerCallbackQuery({ text: "Not authorized.", show_alert: true });
      return;
    }

    const userId = Number(ctx.callbackQuery.data.slice("userapprove:".length));
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      await ctx.answerCallbackQuery({ text: "Invalid user id.", show_alert: true });
      return;
    }

    const alreadyAllowed = config.allowedTelegramUserIds.has(userId);
    persistAllowedTelegramUser(config, userId);
    storage.audit({
      telegramUserId: fromId,
      chatId: ctx.callbackQuery.message?.chat.id ?? null,
      messageThreadId: ctx.callbackQuery.message?.message_thread_id ?? null,
      eventType: "user_approved",
      details: { approvedUserId: userId, approvedBy: fromId, alreadyAllowed },
    });
    await ctx.answerCallbackQuery({ text: alreadyAllowed ? "User was already approved." : "User approved." });
    await reply(
      ctx,
      [
        alreadyAllowed ? "Telegram user was already approved:" : "Approved Telegram user:",
        codeBlock(String(userId)),
      ].join("\n"),
      config,
    );
  });

  bot.callbackQuery(/^perm:(turn|session|deny):[A-Za-z0-9_-]+$/, async (ctx) => {
    const fromId = ctx.from?.id;
    if (!fromId || !config.allowedTelegramUserIds.has(fromId)) {
      await ctx.answerCallbackQuery({ text: "Not authorized.", show_alert: true });
      return;
    }

    const match = ctx.callbackQuery.data.match(/^perm:(turn|session|deny):(.+)$/);
    const scope = match?.[1] as "turn" | "session" | "deny" | undefined;
    const approvalId = match?.[2];
    if (!scope || !approvalId || !codex.resolvePermissionApproval) {
      await ctx.answerCallbackQuery({ text: "Permission approval is unavailable.", show_alert: true });
      return;
    }

    const resolved = codex.resolvePermissionApproval(approvalId, scope);
    if (!resolved) {
      await ctx.answerCallbackQuery({ text: "This permission request is no longer pending.", show_alert: true });
      return;
    }

    const topic = getTopicRef(ctx, config);
    storage.audit({
      telegramUserId: fromId,
      chatId: topic?.chatId ?? ctx.callbackQuery.message?.chat.id ?? null,
      messageThreadId: topic?.messageThreadId ?? null,
      eventType: "permission_approval_resolved",
      details: { approvalId, scope },
    });

    try {
      await ctx.editMessageReplyMarkup();
    } catch (error) {
      logger.warn("failed to clear permission approval keyboard", { error: errorMessage(error) });
    }

    await ctx.answerCallbackQuery({ text: permissionApprovalCallbackText(scope) });
    await reply(
      ctx,
      permissionApprovalResultText(scope),
      config,
    );
  });

  bot.callbackQuery(/^elicit:(turn|session|deny):[A-Za-z0-9_-]+$/, async (ctx) => {
    const fromId = ctx.from?.id;
    if (!fromId || !config.allowedTelegramUserIds.has(fromId)) {
      await ctx.answerCallbackQuery({ text: "Not authorized.", show_alert: true });
      return;
    }

    const match = ctx.callbackQuery.data.match(/^elicit:(turn|session|deny):(.+)$/);
    const scope = match?.[1] as "turn" | "session" | "deny" | undefined;
    const approvalId = match?.[2];
    if (!scope || !approvalId || !codex.resolveElicitationApproval) {
      await ctx.answerCallbackQuery({ text: "App approval is unavailable.", show_alert: true });
      return;
    }

    const resolved = codex.resolveElicitationApproval(approvalId, scope);
    if (!resolved) {
      await ctx.answerCallbackQuery({ text: "This app approval is no longer pending.", show_alert: true });
      return;
    }

    const topic = getTopicRef(ctx, config);
    storage.audit({
      telegramUserId: fromId,
      chatId: topic?.chatId ?? ctx.callbackQuery.message?.chat.id ?? null,
      messageThreadId: topic?.messageThreadId ?? null,
      eventType: "elicitation_approval_resolved",
      details: { approvalId, scope },
    });

    try {
      await ctx.editMessageReplyMarkup();
    } catch (error) {
      logger.warn("failed to clear app approval keyboard", { error: errorMessage(error) });
    }

    await ctx.answerCallbackQuery({ text: appApprovalCallbackText(scope) });
    await reply(ctx, appApprovalResultText(scope), config);
  });

  bot.command("plan", async (ctx) => {
    const text = ctx.match.trim();
    if (!text) {
      await reply(ctx, "Usage: /plan what you want the agent to plan", config);
      return;
    }
    const requestedState = parsePlanToggle(text);
    if (requestedState !== null) {
      await setTopicPlanMode(ctx, config, storage, requestedState);
      return;
    }
    await handlePrompt(ctx, config, storage, codex, bot, queue, text, { planMode: true, forceQueue: true });
  });

  bot.command("planon", async (ctx) => {
    await setTopicPlanMode(ctx, config, storage, true);
  });

  bot.command("planoff", async (ctx) => {
    await setTopicPlanMode(ctx, config, storage, false);
  });

  bot.command("mode", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const mode = parseMode(ctx.match.trim());
    if (!mode) {
      await reply(ctx, "Usage: /mode read or /mode write", config);
      return;
    }

    storage.updateBindingMode(binding.id, mode);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "mode",
      details: { mode },
    });
    await reply(
      ctx,
      binding.restrictedToRepo
        ? `Mode saved as ${mode}. Folder restriction is enabled, so write-capable runs stay inside this topic folder.`
        : config.alwaysYoloMode
          ? `Mode saved as ${mode}, but CODEX_ALWAYS_YOLO is enabled. Runs will use danger-full-access.`
          : `Mode set to ${mode}.`,
      config,
    );
  });

  bot.command("restrict", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const requested = parseRestrictionToggle(ctx.match.trim());
    if (requested === null) {
      await reply(ctx, "Usage: /restrict on or /restrict off", config);
      return;
    }

    storage.updateBindingRestriction(binding.id, requested);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "restrict",
      details: { restrictedToRepo: requested },
    });
    await reply(
      ctx,
      requested
        ? [
            "Folder restriction enabled.",
            "",
            "Runs in this topic will ignore CODEX_ALWAYS_YOLO, use the topic folder as the write boundary, and will not receive Telegram manager MCP tools.",
          ].join("\n")
        : "Folder restriction disabled. Runs will use the normal topic mode and global yolo setting.",
      config,
    );
  });

  bot.command("mention", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const requested = parseBooleanToggle(ctx.match.trim());
    if (requested === null) {
      await reply(ctx, "Usage: /mention on or /mention off", config);
      return;
    }

    storage.updateBindingMentionOnly(binding.id, requested);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "mention_only",
      details: { mentionOnly: requested },
    });
    await reply(
      ctx,
      requested
        ? "Mention-only mode enabled. Ordinary messages in this topic will start Codex only when they mention this bot."
        : "Mention-only mode disabled. Ordinary messages in this topic will start Codex normally.",
      config,
    );
  });

  bot.command("textonly", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const requested = parseBooleanToggle(ctx.match.trim());
    if (requested === null) {
      await reply(ctx, "Usage: /textonly on or /textonly off", config);
      return;
    }

    storage.updateBindingPlainTextOnly(binding.id, requested);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "plain_text_only",
      details: { plainTextOnly: requested },
    });
    await reply(
      ctx,
      requested
        ? "Text-only mode enabled. The agent will hide command output, changed-file notices, and diffs while keeping plain-language updates."
        : "Text-only mode disabled. Agent messages can include code blocks. Execution logs follow TELEGRAM_TOOL_OUTPUT.",
      config,
    );
  });

  bot.command("topic", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    const topicName = topicNameForPath(binding.repoPath);
    const renameResult = await renameForumTopicForBinding(ctx, binding, topicName);
    await reply(ctx, renameResult || `No forum topic to rename for ${binding.repoPath}.`, config);
  });

  bot.command("new", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    if (!(await ensureNoActiveRun(ctx, config, storage, binding))) return;
    codex.closeSession?.(binding.id);
    storage.updateBindingThread(binding.id, null);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "new_thread",
      details: { bindingId: binding.id },
    });
    await reply(ctx, "Started a fresh agent thread for this topic. The next prompt will use clean context.", config);
  });

  bot.command("close", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding || !(await ensureNoActiveRun(ctx, config, storage, binding))) return;
    const closed = codex.closeSession?.(binding.id) ?? false;
    storage.audit({ telegramUserId: ctx.from?.id ?? null, chatId: binding.chatId,
      messageThreadId: binding.messageThreadId, eventType: "session_closed",
      details: { bindingId: binding.id, closed } });
    await reply(ctx, closed
      ? "Closed the app-server connection. Your conversation is saved and will resume on the next prompt."
      : "No open app-server connection for this topic. Your conversation is unchanged.", config);
  });

  bot.command("compact", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    if (!(await ensureNoActiveRun(ctx, config, storage, binding))) {
      return;
    }
    if (!binding.codexThreadId) {
      await reply(ctx, "No agent thread exists for this topic yet. Send a prompt first, or use /new for clean context.", config);
      return;
    }
    if (binding.modelProvider !== "openai") {
      await reply(
        ctx,
        `${providerLabel(binding.modelProvider)} ACP sessions do not support Telegram-triggered compaction yet. Use /new for a fresh session.`,
        config,
      );
      return;
    }
    if (!codex.compactThread) {
      await reply(ctx, "This Codex backend does not support thread compaction.", config);
      return;
    }

    await reply(ctx, `Compacting Codex thread:\n${codeBlock(binding.codexThreadId)}`, config);
    try {
      await codex.compactThread(binding.codexThreadId);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "thread_compacted",
        details: { bindingId: binding.id, threadId: binding.codexThreadId },
      });
      await reply(ctx, "Compacted this topic's Codex thread.", config);
    } catch (error) {
      await reply(ctx, `Compact failed:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("dashboard", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
      return;
    }
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: topic.chatId,
      messageThreadId: topic.messageThreadId,
      eventType: "manager_dashboard",
      details: {},
    });
    await reply(ctx, managerDashboardText(storage, topic.chatId), config);
  });

  bot.command("topics", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
      return;
    }
    await reply(ctx, managerTopicsText(storage, topic.chatId), config);
  });

  bot.command("todo", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
      return;
    }
    await reply(ctx, managerTodoText(storage, topic.chatId), config);
  });

  bot.command("work", async (ctx) => {
    const topic = getTopicRef(ctx, config);
    if (!topic) {
      await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
      return;
    }
    await reply(ctx, workItemsText(storage, topic.chatId, /^all$/i.test(ctx.match.trim())), config);
  });

  bot.command("work_add", async (ctx) => {
    await handleWorkAddCommand(ctx, config, storage, ctx.match.trim());
  });

  bot.command("work_done", async (ctx) => {
    await handleWorkStatusCommand(ctx, config, storage, ctx.match.trim(), "done");
  });

  bot.command("work_blocked", async (ctx) => {
    await handleWorkStatusCommand(ctx, config, storage, ctx.match.trim(), "blocked");
  });

  bot.command("work_cancel", async (ctx) => {
    await handleWorkStatusCommand(ctx, config, storage, ctx.match.trim(), "canceled");
  });

  bot.command("queue_topic", async (ctx) => {
    await handleManagerQueueTopicCommand(ctx, config, storage, codex, bot, queue, ctx.match.trim());
  });

  bot.command("assign", async (ctx) => {
    await handleManagerQueueTopicCommand(ctx, config, storage, codex, bot, queue, ctx.match.trim());
  });

  bot.command("cron", async (ctx) => {
    await handleCronCommand(ctx, config, storage, ctx.match.trim());
  });

  bot.command("status", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    const active = storage.getActiveRun(binding.id);
    const usage = await readStatusText(config);
    if (!active) {
      await reply(
        ctx,
        [
          `Idle.`,
          `Repo:\n${codeBlock(binding.repoPath)}`,
          `Model:\n${codeBlock(await modelLabel(config, binding))}`,
          `Plan mode:\n${codeBlock(formatPlanMode(binding.planMode))}`,
          `Reasoning (next run): ${binding.reasoningEffort ?? "Codex default"}`,
          `Mention-only:\n${codeBlock(formatMentionOnly(binding.mentionOnly))}`,
          `Text-only:\n${codeBlock(formatPlainTextOnly(binding.plainTextOnly))}`,
          `Mode:\n${codeBlock(effectiveRunSandboxMode(config, binding))}`,
          `Folder restriction:\n${codeBlock(formatFolderRestriction(binding))}`,
          `Context:\n${codeBlock(formatThreadTokenUsage(binding.tokenUsage))}`,
          usage,
        ].join("\n"),
        config,
      );
      return;
    }
    await reply(
      ctx,
      [
        `Run #${active.id} is ${active.status}.`,
        `Model:\n${codeBlock(await modelLabel(config, binding))}`,
        `Plan mode:\n${codeBlock(formatPlanMode(active.planMode))}`,
        `Reasoning (next run): ${binding.reasoningEffort ?? "Codex default"}`,
        `Mention-only:\n${codeBlock(formatMentionOnly(binding.mentionOnly))}`,
        `Text-only:\n${codeBlock(formatPlainTextOnly(binding.plainTextOnly))}`,
        `Mode:\n${codeBlock(effectiveRunSandboxMode(config, binding))}`,
        `Folder restriction:\n${codeBlock(formatFolderRestriction(binding))}`,
        `Context:\n${codeBlock(formatThreadTokenUsage(binding.tokenUsage))}`,
        `Prompt:\n${codeBlock(truncateText(active.prompt, 700))}`,
        usage,
      ].join("\n"),
      config,
    );
  });

  bot.command("stop", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }

    const active = storage.getActiveRun(binding.id);
    const interrupted = await codex.interrupt(binding.id);
    if (active) {
      storage.stopRun(active.id);
      storage.updateBindingStatus(binding.id, "idle");
    }
    await reply(ctx, interrupted ? "Stopped active Codex run." : "No active Codex process found.", config);
  });

  bot.command("diff", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    if (!(await ensureGitRepository(ctx, config, binding))) {
      return;
    }
    if (binding.plainTextOnly) {
      await reply(ctx, "Diff output is hidden while text-only mode is enabled. Use /textonly off to view it.", config);
      return;
    }
    const summary = await diffSummary(binding.repoPath);
    await reply(ctx, `Diff summary:\n${codeBlock(summary, "diff")}`, config);

    const diff = await fullDiff(binding.repoPath);
    if (diff.length > config.maxTelegramMessageChars) {
      await ctx.api.sendDocument(
        binding.chatId,
        new InputFile(Buffer.from(diff), "diff.patch"),
        { message_thread_id: binding.messageThreadId, disable_notification: true },
      );
    } else if (diff.trim()) {
      await reply(ctx, codeBlock(diff, "diff"), config);
    }
  });

  bot.command("commit", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    if (!(await ensureNoActiveRun(ctx, config, storage, binding))) {
      return;
    }
    if (!(await ensureGitRepository(ctx, config, binding))) {
      return;
    }
    const message = ctx.match.trim();
    if (!message) {
      await reply(ctx, "Usage: /commit Commit message", config);
      return;
    }

    try {
      const output = await commitAll(binding.repoPath, message);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "commit",
        details: { message },
      });
      await reply(ctx, binding.plainTextOnly ? "Committed the requested changes." : codeBlock(output), config);
    } catch (error) {
      await reply(ctx, binding.plainTextOnly ? "The commit failed. Turn off text-only mode to view the technical error." : `Commit failed:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("push", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    if (!(await ensureNoActiveRun(ctx, config, storage, binding))) {
      return;
    }
    if (!(await ensureGitRepository(ctx, config, binding))) {
      return;
    }

    try {
      const output = await pushHead(binding.repoPath);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "push",
        details: {},
      });
      await reply(ctx, binding.plainTextOnly ? "Pushed the current branch." : codeBlock(output), config);
    } catch (error) {
      await reply(ctx, binding.plainTextOnly ? "The push failed. Turn off text-only mode to view the technical error." : `Push failed:\n${codeBlock(errorMessage(error))}`, config);
    }
  });

  bot.command("unbind", async (ctx) => {
    const binding = await requireBinding(ctx, config, storage);
    if (!binding) {
      return;
    }
    storage.deleteBinding(binding.id);
    await reply(ctx, "Unbound this topic.", config);
  });

  bot.command("ask", async (ctx) => {
    const text = ctx.match.trim();
    if (!text) {
      await reply(ctx, "Usage: /ask what you want Codex to do", config);
      return;
    }
    await handlePrompt(ctx, config, storage, codex, bot, queue, text);
  });

  bot.command("queue", async (ctx) => {
    const text = ctx.match.trim();
    if (!text) {
      await reply(ctx, "Usage: /queue what Codex should do after the current run", config);
      return;
    }
    await handlePrompt(ctx, config, storage, codex, bot, queue, text, { forceQueue: true });
  });

  bot.on("message:file", async (ctx) => {
    await handleFileMessage(ctx, config, storage, codex, bot, queue);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text) {
      return;
    }
    recordIncomingMessage(ctx, config, storage, text);
    if (text.startsWith("/")) {
      return;
    }
    const binding = getBindingForContext(ctx, config, storage);
    const gatedText = mentionGatedPromptText(ctx, storage, binding, bot, text);
    if (gatedText === null) {
      return;
    }
    if (!gatedText) {
      await reply(ctx, "Mention me with an instruction to start Codex in this topic.", config);
      return;
    }
    await handlePrompt(ctx, config, storage, codex, bot, queue, gatedText);
  });

  bot.catch((error) => {
    logger.error("telegram bot error", { error: String(error.error) });
  });

  return bot;
}

function sendQueueFor(config: AppConfig): TelegramSendQueue {
  const existing = sendQueues.get(config);
  if (existing) {
    return existing;
  }

  const queue = new TelegramSendQueue(config.telegramSendIntervalMs);
  sendQueues.set(config, queue);
  return queue;
}

async function handleFileMessage(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  bot: Bot,
  queue: RunQueue,
): Promise<void> {
  const binding = await requireBinding(ctx, config, storage);
  if (!binding) {
    return;
  }

  const fileRefs = extractTelegramFileRefs(ctx);
  if (fileRefs.length === 0) {
    return;
  }

  let journalConfig: JournalConfig | null;
  try {
    journalConfig = await loadJournalConfig(binding.repoPath);
  } catch (error) {
    await reply(ctx, `Could not load journal configuration:\n${codeBlock(errorMessage(error))}`, config);
    return;
  }
  const journalFiles = journalConfig ? fileRefs.filter((fileRef) => isJournalMedia(fileRef, journalConfig)) : [];
  if (journalConfig && journalFiles.length > 0) {
    const mentionPrompt = journalMediaMentionPrompt(ctx, bot);
    await handleJournalMediaMessage(ctx, config, storage, bot, binding, journalConfig, journalFiles);
    if (mentionPrompt) {
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "telegram_journal_media_mention_prompt",
        details: {
          telegramMessageId: ctx.message?.message_id ?? null,
        },
      });
      await handlePrompt(ctx, config, storage, codex, bot, queue, mentionPrompt);
    }
    return;
  }

  const instruction = captionInstruction(ctx);
  if (instruction.unsupportedCommand) {
    await reply(ctx, "Send bot commands as text messages. Use a plain caption as the instruction for uploaded files.", config);
    return;
  }

  const gatedInstructionText = instruction.explicitCommand
    ? instruction.text
    : mentionGatedPromptText(ctx, storage, binding, bot, instruction.text);
  if (gatedInstructionText === null) {
    return;
  }
  const effectiveInstruction = { ...instruction, text: gatedInstructionText };

  if (fileRefs.length === 1 && fileRefs[0]?.kind === "voice") {
    await handleVoiceMessage(ctx, config, storage, codex, bot, queue, binding, fileRefs[0]);
    return;
  }

  try {
    const storedFiles: StoredContextFile[] = [];
    for (const fileRef of fileRefs) {
      const storedFile = await saveTelegramFileToContext(
        bot,
        config,
        binding.repoPath,
        fileRef,
        ctx.message?.message_id ?? null,
      );
      storedFiles.push(storedFile);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "telegram_file_saved",
        details: {
          kind: storedFile.kind,
          path: storedFile.relativePath,
          size: storedFile.fileSize,
          mimeType: storedFile.mimeType,
        },
      });
    }

    if (!effectiveInstruction.text) {
      storage.addPendingContextFiles(binding.id, ctx.message?.message_id ?? null, storedFiles);
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "telegram_file_staged",
        details: {
          count: storedFiles.length,
          paths: storedFiles.map((file) => file.relativePath),
        },
      });
      await reply(ctx, stagedFilesSavedText(storedFiles), config);
      return;
    }

    await reply(ctx, uploadedFilesSavedText(storedFiles), config);
    await handlePrompt(
      ctx,
      config,
      storage,
      codex,
      bot,
      queue,
      effectiveInstruction.text,
      { contextFiles: storedFiles },
    );
  } catch (error) {
    await reply(ctx, `Could not save Telegram upload:\n${codeBlock(errorMessage(error))}`, config);
  }
}

async function handleJournalMediaMessage(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  bot: Bot,
  binding: TopicBinding,
  journalConfig: JournalConfig,
  fileRefs: TelegramFileRef[],
): Promise<void> {
  await reply(ctx, "Journal media received. Archiving it now. Audio and video will also be transcribed.", config);
  const telegramMessageId = ctx.message?.message_id ?? null;
  if (telegramMessageId === null) {
    await reply(ctx, "Could not archive journal media because the Telegram message ID is missing.", config);
    return;
  }
  const capturedAt = new Date((ctx.message?.date ?? Math.floor(Date.now() / 1000)) * 1000);
  const authorUsername = ctx.from?.username ? `@${ctx.from.username}` : null;

  for (const fileRef of fileRefs) {
    let storedFile: StoredContextFile | null = null;
    try {
      storedFile = await saveTelegramFileToContext(
        bot,
        config,
        binding.repoPath,
        fileRef,
        telegramMessageId,
      );
      const result = await archiveJournalMedia({
        appConfig: config,
        journalConfig,
        repoPath: binding.repoPath,
        storedFile,
        fileRef,
        telegramMessageId,
        capturedAt,
        authorUsername,
      });
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: result.duplicate ? "telegram_journal_media_duplicate" : "telegram_journal_media_archived",
        details: {
          kind: fileRef.kind,
          entryPath: result.entryPath,
          transcriptPath: result.transcriptPath,
          commitHash: result.commitHash,
          pushed: result.pushed,
          transcriptionError: result.transcriptionError,
          pushError: result.pushError,
        },
      });

      const directAudio = ["voice", "audio", "audio-document"].includes(fileRef.kind);
      const entryUrl = directAudio && result.pushed ? await journalEntryUrl(binding.repoPath, result.entryPath) : null;
      const lines = directAudio && entryUrl
        ? formatTelegramAudioArchiveResult(result, entryUrl).split("\n")
        : result.duplicate
        ? ["Journal media was already archived.", "", `Entry: ${result.entryPath}`]
        : [
            "Journal media archived.",
            "",
            `Entry: ${result.entryPath}`,
            result.transcriptPath
              ? `Transcript: ${result.transcriptPath}`
              : result.transcriptionStatus === "not_applicable"
                ? "Transcript: not applicable for image media"
                : "Transcript: unavailable",
            result.commitHash ? `Commit: ${result.commitHash}` : null,
            result.pushed ? "GitHub: pushed" : "GitHub: push pending",
          ].filter((line): line is string => line !== null);
      if (result.transcriptionError) {
        lines.push("", `Transcription failed and can be retried: ${result.transcriptionError}`);
      }
      if (result.pushError) {
        lines.push("", `Push failed and the local commit was retained: ${result.pushError}`);
      }
      await reply(ctx, lines.join("\n"), config);
    } catch (error) {
      storage.audit({
        telegramUserId: ctx.from?.id ?? null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "telegram_journal_media_failed",
        details: {
          kind: fileRef.kind,
          stagedPath: storedFile?.relativePath ?? null,
          error: errorMessage(error),
        },
      });
      await reply(
        ctx,
        [
          "Could not archive journal media.",
          storedFile ? `The raw upload remains staged at ${storedFile.relativePath}.` : null,
          codeBlock(errorMessage(error)),
        ].filter((line): line is string => line !== null).join("\n"),
        config,
      );
    }
  }
}

async function handleVoiceMessage(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  bot: Bot,
  queue: RunQueue,
  binding: TopicBinding,
  fileRef: TelegramFileRef,
): Promise<void> {
  try {
    await reply(ctx, "Voice message received. Saving and transcribing it now.", config);
    const storedAudio = await saveTelegramFileToContext(
      bot,
      config,
      binding.repoPath,
      fileRef,
      ctx.message?.message_id ?? null,
    );
    const transcript = await transcribeStoredAudio(config, storedAudio);
    if (!transcript) {
      await reply(ctx, `Saved voice message to ${codeBlock(storedAudio.relativePath)} but transcription was empty.`, config);
      return;
    }

    const storedTranscript = await saveTranscriptForAudio(binding.repoPath, storedAudio, transcript);
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "telegram_voice_transcribed",
      details: {
        audioPath: storedAudio.relativePath,
        transcriptPath: storedTranscript.relativePath,
        audioSize: storedAudio.fileSize,
        transcriptSize: storedTranscript.fileSize,
      },
    });

    await reply(
      ctx,
      [
        "Voice message transcribed.",
        "",
        "Transcript:",
        codeBlock(transcript.trim()),
      ].join("\n"),
      config,
    );
    await handlePrompt(
      ctx,
      config,
      storage,
      codex,
      bot,
      queue,
      voiceTranscriptPrompt(transcript),
    );
  } catch (error) {
    await reply(ctx, `Could not transcribe Telegram voice message:\n${codeBlock(errorMessage(error))}`, config);
  }
}

async function handleManagerQueueTopicCommand(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  bot: Bot,
  queue: RunQueue,
  input: string,
): Promise<void> {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
    return;
  }

  const result = await queueManagerTopicRun({
    storage,
    bot,
    config,
    codex,
    queue,
    managerTopic: topic,
    telegramUserId: ctx.from?.id ?? null,
    input,
    replyToMessageId: null,
  });
  await reply(ctx, result.message, config);
}

export interface QueueManagerTopicRunInput {
  storage: Storage;
  bot: Bot;
  config: AppConfig;
  codex: CodexBackend;
  queue: RunQueue;
  managerTopic: TopicRef;
  telegramUserId: number | null;
  input: string;
  replyToMessageId: number | null;
  notify?: boolean;
  source?: string;
}

export interface QueueManagerTopicRunResult {
  ok: boolean;
  message: string;
  runId?: number;
  topicId?: number;
  topicName?: string;
  repoPath?: string;
  queuedBehind?: number;
}

export async function queueManagerTopicRun(input: QueueManagerTopicRunInput): Promise<QueueManagerTopicRunResult> {
  const { storage, bot, config, codex, queue, managerTopic, telegramUserId } = input;
  const request = parseManagerQueueTopicRequest(input.input);
  if (!request) {
    return { ok: false, message: "Usage: /queue_topic <topic-id-or-name> <prompt>" };
  }

  const binding = findManagerTargetBinding(storage, managerTopic.chatId, request.selector);
  if (!binding) {
    return {
      ok: false,
      message: [
        `Could not find managed topic: ${request.selector}`,
        "",
        "Known topics:",
        codeBlock(managerTopicSelectorList(storage, managerTopic.chatId)),
      ].join("\n"),
    };
  }

  const key = workspaceQueueKey(binding);
  const queuedBehind = queue.depth(key);
  let run = storage.createRun(binding.id, null, request.prompt);
  storage.audit({
    telegramUserId,
    chatId: managerTopic.chatId,
    messageThreadId: managerTopic.messageThreadId,
      eventType: "manager_queue_topic",
      details: {
        source: input.source ?? "manager",
        targetMessageThreadId: binding.messageThreadId,
        targetTopicName: topicDisplayName(binding),
        runId: run.id,
      queuedBehind,
    },
  });

  const taskMessageId = await sendText(
    bot,
    config,
    binding,
    [
      `Manager queued run #${run.id}.`,
      "",
      "Prompt:",
      codeBlock(request.prompt),
    ].join("\n"),
    { notify: input.notify ?? true, replyToMessageId: input.replyToMessageId },
  );
  if (taskMessageId !== null) {
    storage.updateRunTelegramMessageId(run.id, taskMessageId);
    run = { ...run, telegramMessageId: taskMessageId };
  }

  queue.enqueue(key, async () => {
    const freshBinding = storage.getBindingById(binding.id);
    if (!freshBinding) {
      storage.failRun(run.id, "topic binding was removed before the manager-queued run started");
      return;
    }
    await executeRun(bot, config, storage, codex, { ...freshBinding, planMode: run.planMode }, run, request.prompt);
  });

  return {
    ok: true,
    message: [
      `Queued run #${run.id} in ${topicDisplayName(binding)}.`,
      `Topic: ${binding.messageThreadId}`,
      queuedBehind > 0 ? `Behind ${queuedBehind} active/queued run(s).` : "It will start when a worker slot is available.",
    ].join("\n"),
    runId: run.id,
    topicId: binding.messageThreadId,
    topicName: topicDisplayName(binding),
    repoPath: binding.repoPath,
    queuedBehind,
  };
}

interface CreateCronInput {
  chatId: number;
  currentMessageThreadId: number;
  telegramUserId: number | null;
  input: string;
}

interface CreateCronResult {
  ok: boolean;
  message: string;
  cronId?: number;
  topicId?: number;
  topicName?: string;
  repoPath?: string;
  nextRunAt?: string;
}

async function handleCronCommand(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  input: string,
): Promise<void> {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
    return;
  }

  const trimmed = input.trim();
  if (!trimmed || /^list$/i.test(trimmed)) {
    await reply(ctx, cronListText(storage, topic.chatId), config);
    return;
  }

  const offMatch = trimmed.match(/^(?:off|disable)\s+#?(\d+)\s*$/i);
  if (offMatch) {
    const cronId = Number.parseInt(offMatch[1] ?? "", 10);
    const changed = storage.setCronJobEnabledForChat(topic.chatId, cronId, false);
    await reply(ctx, changed ? `Disabled cron #${cronId}.` : `Could not find cron #${cronId}.`, config);
    return;
  }

  const result = createCronForTopic(storage, {
    chatId: topic.chatId,
    currentMessageThreadId: topic.messageThreadId,
    telegramUserId: ctx.from?.id ?? null,
    input: trimmed,
  });
  await reply(ctx, result.message, config);
}

function createCronForTopic(storage: Storage, input: CreateCronInput): CreateCronResult {
  const parsed = parseCronCommandInput(storage, input.chatId, input.currentMessageThreadId, input.input);
  if (!parsed.ok) {
    return { ok: false, message: parsed.message };
  }

  const nextRunAt = nextCronRunAfter(parsed.cronExpression, new Date()).toISOString();
  const job = storage.createCronJob({
    chatId: input.chatId,
    bindingId: parsed.binding.id,
    createdByUserId: input.telegramUserId,
    cronExpression: parsed.cronExpression,
    prompt: parsed.prompt,
    nextRunAt,
  });
  storage.audit({
    telegramUserId: input.telegramUserId,
    chatId: input.chatId,
    messageThreadId: input.currentMessageThreadId,
    eventType: "cron_created",
    details: {
      cronId: job.id,
      targetMessageThreadId: parsed.binding.messageThreadId,
      cronExpression: parsed.cronExpression,
      nextRunAt,
    },
  });

  return {
    ok: true,
    message: [
      `Created cron #${job.id} for ${topicDisplayName(parsed.binding)}.`,
      `Schedule: ${codeBlock(parsed.cronExpression)}`,
      `Next run: ${codeBlock(nextRunAt)}`,
      "Prompt:",
      codeBlock(parsed.prompt),
    ].join("\n"),
    cronId: job.id,
    topicId: parsed.binding.messageThreadId,
    topicName: topicDisplayName(parsed.binding),
    repoPath: parsed.binding.repoPath,
    nextRunAt,
  };
}

type ParsedCronCommand =
  | { ok: true; binding: TopicBinding; cronExpression: string; prompt: string }
  | { ok: false; message: string };

function parseCronCommandInput(
  storage: Storage,
  chatId: number,
  currentMessageThreadId: number,
  input: string,
): ParsedCronCommand {
  const tokens = input.trim().split(/\s+/);
  if (tokens.length < 6) {
    return {
      ok: false,
      message: [
        "Usage:",
        codeBlock([
          "/cron <minute> <hour> <day> <month> <weekday> <prompt>",
          "/cron <topic-id-or-name> <minute> <hour> <day> <month> <weekday> <prompt>",
          "/cron list",
          "/cron off <id>",
        ].join("\n")),
      ].join("\n"),
    };
  }

  const currentBinding = storage.getBinding(chatId, currentMessageThreadId);
  const currentTopicCron = parseCronAt(tokens, 0);
  if (currentTopicCron && currentBinding) {
    return { ok: true, binding: currentBinding, ...currentTopicCron };
  }

  const selector = tokens[0] ?? "";
  const targetCron = parseCronAt(tokens, 1);
  if (!targetCron) {
    return { ok: false, message: "Could not parse cron expression. Use 5 fields like `0 * * * *`." };
  }

  const binding = findManagerTargetBinding(storage, chatId, selector);
  if (!binding) {
    return {
      ok: false,
      message: [
        `Could not find managed topic: ${selector}`,
        "",
        "Known topics:",
        codeBlock(managerTopicSelectorList(storage, chatId)),
      ].join("\n"),
    };
  }
  return { ok: true, binding, ...targetCron };
}

function parseCronAt(tokens: string[], offset: number): { cronExpression: string; prompt: string } | null {
  if (tokens.length < offset + 6) {
    return null;
  }
  const expression = tokens.slice(offset, offset + 5).join(" ");
  let cronExpression: string;
  try {
    cronExpression = validateCronExpression(expression);
  } catch {
    return null;
  }

  const prompt = tokens.slice(offset + 5).join(" ").trim();
  return prompt ? { cronExpression, prompt } : null;
}

function cronListText(storage: Storage, chatId: number): string {
  const jobs = storage.listCronJobsForChat(chatId);
  if (jobs.length === 0) {
    return "No cron jobs in this chat yet.";
  }

  return [
    "Cron jobs:",
    codeBlock(
      jobs
        .map((job) => {
          const binding = storage.getBindingById(job.bindingId);
          const target = binding ? `${topicDisplayName(binding)} (#${binding.messageThreadId})` : `removed binding ${job.bindingId}`;
          return [
            `#${job.id} ${job.enabled ? "enabled" : "disabled"} ${job.cronExpression}`,
            `  target: ${target}`,
            `  next: ${job.nextRunAt}`,
            `  runs: ${job.runCount}${job.lastRunId ? `, last run #${job.lastRunId}` : ""}`,
            job.lastError ? `  last error: ${job.lastError}` : null,
            `  prompt: ${truncateText(job.prompt, 140)}`,
          ]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n\n"),
    ),
  ].join("\n");
}

async function handleWorkAddCommand(ctx: Context, config: AppConfig, storage: Storage, input: string): Promise<void> {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
    return;
  }

  const result = createWorkItemForTopic(storage, {
    chatId: topic.chatId,
    currentMessageThreadId: topic.messageThreadId,
    telegramUserId: ctx.from?.id ?? null,
    input,
  });
  await reply(ctx, result.message, config);
}

async function handleWorkStatusCommand(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  input: string,
  status: WorkItemStatus,
): Promise<void> {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
    return;
  }

  const parsed = parseWorkItemIdAndText(input);
  if (!parsed) {
    const command = status === "canceled" ? "cancel" : status === "done" ? "done" : status;
    await reply(ctx, `Usage: /work_${command} <id> <note>`, config);
    return;
  }

  const item = storage.updateWorkItemForChat(topic.chatId, parsed.workItemId, {
    status,
    evidence: parsed.text || null,
  });
  if (!item) {
    await reply(ctx, `Could not find work item #${parsed.workItemId}.`, config);
    return;
  }

  storage.audit({
    telegramUserId: ctx.from?.id ?? null,
    chatId: topic.chatId,
    messageThreadId: topic.messageThreadId,
    eventType: "work_item_status",
    details: { workItemId: item.id, status, evidence: parsed.text || null },
  });
  await reply(ctx, `Updated work item #${item.id} to ${item.status}.`, config);
}

interface CreateWorkItemInput {
  chatId: number;
  currentMessageThreadId: number;
  telegramUserId: number | null;
  input: string;
  selector?: string;
  title?: string;
  detail?: string | null;
  priority?: string | null;
  dueAt?: string | null;
}

interface CreateWorkItemResult {
  ok: boolean;
  message: string;
  workItemId?: number;
  topicId?: number;
  topicName?: string;
  repoPath?: string;
  workItem?: WorkItemRecord;
}

function createWorkItemForTopic(storage: Storage, input: CreateWorkItemInput): CreateWorkItemResult {
  const parsed = parseWorkAddInput(storage, input.chatId, input.currentMessageThreadId, input.input, input.selector, input.title);
  if (!parsed.ok) {
    return { ok: false, message: parsed.message };
  }

  const item = storage.createWorkItem({
    chatId: input.chatId,
    bindingId: parsed.binding.id,
    createdByUserId: input.telegramUserId,
    title: parsed.title,
    detail: input.detail ?? null,
    priority: input.priority ?? null,
    dueAt: input.dueAt ?? null,
  });
  storage.audit({
    telegramUserId: input.telegramUserId,
    chatId: input.chatId,
    messageThreadId: input.currentMessageThreadId,
    eventType: "work_item_created",
    details: {
      workItemId: item.id,
      targetMessageThreadId: parsed.binding.messageThreadId,
      title: parsed.title,
    },
  });

  return {
    ok: true,
    message: [
      `Created work item #${item.id} for ${topicDisplayName(parsed.binding)}.`,
      `Status: ${item.status}`,
      `Title: ${item.title}`,
    ].join("\n"),
    workItemId: item.id,
    topicId: parsed.binding.messageThreadId,
    topicName: topicDisplayName(parsed.binding),
    repoPath: parsed.binding.repoPath,
    workItem: item,
  };
}

type ParsedWorkAddInput =
  | { ok: true; binding: TopicBinding; title: string }
  | { ok: false; message: string };

function parseWorkAddInput(
  storage: Storage,
  chatId: number,
  currentMessageThreadId: number,
  input: string,
  explicitSelector?: string,
  explicitTitle?: string,
): ParsedWorkAddInput {
  if (explicitSelector || explicitTitle) {
    const selector = explicitSelector?.trim() ?? "";
    const title = explicitTitle?.trim() ?? "";
    if (!selector || !title) {
      return { ok: false, message: "create_work_item requires topic and title." };
    }
    const binding = findManagerTargetBinding(storage, chatId, selector);
    return binding
      ? { ok: true, binding, title }
      : { ok: false, message: `Could not find managed topic: ${selector}` };
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: [
        "Usage:",
        codeBlock(["/work_add <title>", "/work_add <topic-id-or-name> <title>"].join("\n")),
      ].join("\n"),
    };
  }

  const currentBinding = storage.getBinding(chatId, currentMessageThreadId);
  const routed = parseManagerQueueTopicRequest(trimmed);
  if (routed) {
    const target = findManagerTargetBinding(storage, chatId, routed.selector);
    if (target) {
      return { ok: true, binding: target, title: routed.prompt };
    }
  }

  if (currentBinding) {
    return { ok: true, binding: currentBinding, title: trimmed };
  }

  return { ok: false, message: "Use /work_add inside a bound topic or provide a topic selector." };
}

function parseWorkItemIdAndText(input: string): { workItemId: number; text: string } | null {
  const match = input.trim().match(/^#?(\d+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return null;
  }
  const workItemId = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(workItemId) ? { workItemId, text: (match[2] ?? "").trim() } : null;
}

export async function handleTelegramBridgeRequest(input: {
  storage: Storage;
  bot: Bot;
  config: AppConfig;
  codex: CodexBackend;
  queue: RunQueue;
  request: BridgeRequest;
}): Promise<BridgeResult> {
  const { storage, bot, config, codex, queue, request } = input;

  if (request.action === "send_file") {
    if (!config.allowedTelegramChatIds.has(request.chatId)) return { ok: false, message: "Chat is not authorized." };
    const binding = findManagerTargetBinding(storage, request.chatId, request.selector?.trim() ?? "");
    if (!binding) return { ok: false, message: "Destination topic is not bound." };
    if (!request.filePath?.trim()) return { ok: false, message: "send_file requires filePath." };
    if ((request.caption?.length ?? 0) > 1024) return { ok: false, message: "Caption must be at most 1024 characters." };
    try {
      const file = await readTelegramAttachment(binding.repoPath, request.filePath);
      const sent = await sendQueueFor(config).sendDocument(bot.api, binding.chatId,
        new InputFile(file.data, file.name), {
          ...(binding.messageThreadId > 0 ? { message_thread_id: binding.messageThreadId } : {}),
          ...(request.caption ? { caption: request.caption } : {}),
        }, file.name);
      if (!sent) return { ok: false, message: "Telegram did not accept the file. Delivery failed." };
      storage.audit({ telegramUserId: null, chatId: binding.chatId,
        messageThreadId: binding.messageThreadId, eventType: "agent_file_sent",
        details: { fileName: file.name, size: file.data.length, messageId: sent.message_id } });
      return { ok: true, message: `Sent ${file.name} to Telegram.`, messageId: sent.message_id, topicId: binding.messageThreadId };
    } catch (error) {
      return { ok: false, message: `Could not send file: ${errorMessage(error)}` };
    }
  }

  if (request.action === "list_topics") {
    const topics = storage.listBindingsForChat(request.chatId).map((binding) => {
      const active = storage.getActiveRun(binding.id);
      const latest = storage.getLatestRun(binding.id);
      return {
        topicId: binding.messageThreadId,
        topicName: topicDisplayName(binding),
        repoPath: binding.repoPath,
        status: binding.status,
        sandboxMode: binding.sandboxMode,
        effectiveSandboxMode: effectiveRunSandboxMode(config, binding),
        modelProvider: binding.modelProvider,
        model: binding.model,
        modelServiceTier: binding.modelServiceTier,
        activeRunId: active?.id ?? null,
        latestRunId: latest?.id ?? null,
        latestRunStatus: latest?.status ?? null,
      };
    });
    return {
      ok: true,
      message: topics.length > 0 ? `Found ${topics.length} bound topic(s).` : "No bound topics found.",
      topics,
    };
  }

  if (request.action === "set_topic_mode") {
    const binding = findManagerTargetBinding(storage, request.chatId, request.selector?.trim() ?? "");
    if (!binding) return { ok: false, message: "Could not find a bound topic in this chat." };
    const mode = request.sandboxMode;
    if (mode !== "read-only" && mode !== "workspace-write") {
      return { ok: false, message: "Mode must be read-only or workspace-write." };
    }
    storage.updateBindingMode(binding.id, mode);
    storage.audit({
      telegramUserId: null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "manager_bridge_set_mode",
      details: { mode, previousMode: binding.sandboxMode, source: "telegram_manager_mcp" },
    });
    return {
      ok: true,
      message: `Topic ${topicDisplayName(binding)} mode set to ${mode}; it applies to future runs.`,
      topicId: binding.messageThreadId,
      topicName: topicDisplayName(binding),
      repoPath: binding.repoPath,
    };
  }

  if (request.action === "set_topic_model") {
    const binding = findManagerTargetBinding(storage, request.chatId, request.selector?.trim() ?? "");
    if (!binding) return { ok: false, message: "Could not find a bound topic in this chat." };
    const provider = request.modelProvider;
    const requestedModel = request.model?.trim() ?? "";
    if (provider !== "openai" && provider !== "xai" && provider !== "claude") {
      return { ok: false, message: "Provider must be openai, xai, or claude." };
    }
    if (!requestedModel) return { ok: false, message: "Model is required." };
    if (requestedModel.toLowerCase() === "default") {
      storage.updateBindingModelSelection(binding.id, config.defaultModelProvider, null);
      storage.audit({
        telegramUserId: null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "manager_bridge_set_model",
        details: { modelProvider: config.defaultModelProvider, model: null, source: "telegram_manager_mcp" },
      });
      return {
        ok: true,
        message: "Topic model override cleared; the configured default will be used.",
        topicId: binding.messageThreadId,
        topicName: topicDisplayName(binding),
        repoPath: binding.repoPath,
      };
    }
    const options = await listModelOptions(config, provider);
    const match = findModelMatch(options, requestedModel, binding.modelProvider, request.modelServiceTier ?? null);
    if (!match) return { ok: false, message: `Model '${requestedModel}' is not in the configured ${provider} model catalog.` };
    storage.updateBindingModelSelection(binding.id, match.provider, match.model, match.serviceTier ?? null);
    storage.audit({
      telegramUserId: null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "manager_bridge_set_model",
      details: {
        modelProvider: match.provider,
        model: match.model,
        serviceTier: match.serviceTier ?? null,
        source: "telegram_manager_mcp",
      },
    });
    return {
      ok: true,
      message: `Topic model set to ${match.provider}/${match.model}; it applies to future runs.`,
      topicId: binding.messageThreadId,
      topicName: topicDisplayName(binding),
      repoPath: binding.repoPath,
    };
  }

  if (request.action === "list_crons") {
    const crons = storage.listCronJobsForChat(request.chatId).map((job) => {
      const binding = storage.getBindingById(job.bindingId);
      return {
        cronId: job.id,
        enabled: job.enabled,
        cron: job.cronExpression,
        prompt: job.prompt,
        nextRunAt: job.nextRunAt,
        lastRunAt: job.lastRunAt,
        lastRunId: job.lastRunId,
        lastError: job.lastError,
        runCount: job.runCount,
        topicId: binding?.messageThreadId ?? null,
        topicName: binding ? topicDisplayName(binding) : null,
        repoPath: binding?.repoPath ?? null,
      };
    });
    return {
      ok: true,
      message: crons.length > 0 ? `Found ${crons.length} cron job(s).` : "No cron jobs found.",
      crons,
    };
  }

  if (request.action === "delete_cron") {
    if (!request.cronId) {
      return { ok: false, message: "delete_cron requires cronId." };
    }
    const changed = storage.setCronJobEnabledForChat(request.chatId, request.cronId, false);
    return {
      ok: changed,
      message: changed ? `Disabled cron #${request.cronId}.` : `Could not find cron #${request.cronId}.`,
    };
  }

  if (request.action === "list_work_items") {
    const workItems = storage.listWorkItemsForChat(request.chatId, {
      includeClosed: request.includeClosed ?? false,
      limit: request.limit ?? 50,
    });
    return {
      ok: true,
      message: workItems.length > 0 ? `Found ${workItems.length} work item(s).` : "No work items found.",
      workItems: workItems.map((item) => formatWorkItemForBridge(storage, item)),
    };
  }

  if (request.action === "create_work_item") {
    const selector = request.selector?.trim() ?? "";
    const title = request.title?.trim() ?? "";
    if (!selector || !title) {
      return { ok: false, message: "create_work_item requires topic and title." };
    }
    return createWorkItemForTopic(storage, {
      chatId: request.chatId,
      currentMessageThreadId: 0,
      telegramUserId: null,
      input: "",
      selector,
      title,
      detail: request.detail?.trim() || null,
      priority: request.priority?.trim() || null,
      dueAt: request.dueAt?.trim() || null,
    });
  }

  if (request.action === "update_work_item" || request.action === "complete_work_item") {
    if (!request.workItemId) {
      return { ok: false, message: `${request.action} requires workItemId.` };
    }
    const status: WorkItemStatus | undefined =
      request.action === "complete_work_item"
        ? "done"
        : request.status
          ? normalizeWorkItemStatus(request.status) ?? undefined
          : undefined;
    if (request.status && !status) {
      return { ok: false, message: "status must be one of open, in_progress, blocked, done, canceled." };
    }
    const update: {
      status?: WorkItemStatus;
      detail?: string | null;
      priority?: string;
      evidence?: string | null;
      dueAt?: string | null;
    } = {};
    if (status) {
      update.status = status;
    }
    if (request.detail !== undefined) {
      update.detail = request.detail;
    }
    if (request.priority !== undefined) {
      update.priority = request.priority;
    }
    if (request.evidence !== undefined) {
      update.evidence = request.evidence;
    }
    if (request.dueAt !== undefined) {
      update.dueAt = request.dueAt;
    }
    const item = storage.updateWorkItemForChat(request.chatId, request.workItemId, update);
    if (!item) {
      return { ok: false, message: `Could not find work item #${request.workItemId}.` };
    }
    return {
      ok: true,
      message: `Updated work item #${item.id} to ${item.status}.`,
      workItemId: item.id,
      workItem: formatWorkItemForBridge(storage, item),
    };
  }

  if (request.action === "create_cron") {
    const selector = request.selector?.trim() ?? "";
    const cron = request.cron?.trim() ?? "";
    const prompt = request.prompt?.trim() ?? "";
    if (!selector || !cron || !prompt) {
      return { ok: false, message: "create_cron requires topic, cron, and prompt." };
    }
    return createCronForTopic(storage, {
      chatId: request.chatId,
      currentMessageThreadId: 0,
      telegramUserId: null,
      input: `${selector} ${cron} ${prompt}`,
    });
  }

  if (request.action === "read_topic_messages") {
    const selector = request.selector?.trim() ?? "";
    if (!selector) {
      return { ok: false, message: "read_topic_messages requires a topic selector." };
    }
    const binding = findManagerTargetBinding(storage, request.chatId, selector);
    if (!binding) {
      return { ok: false, message: `Could not find topic: ${selector}` };
    }

    const messages = storage.listTopicMessages(request.chatId, binding.messageThreadId, request.limit ?? 25);
    return {
      ok: true,
      message:
        messages.length > 0
          ? `Found ${messages.length} stored message(s) for ${topicDisplayName(binding)}.`
          : `No stored messages for ${topicDisplayName(binding)} yet. Only messages observed after this feature was deployed are available.`,
      topicId: binding.messageThreadId,
      topicName: topicDisplayName(binding),
      repoPath: binding.repoPath,
      messages,
    };
  }

  if (request.action === "create_topic") {
    const requestedFolder = request.selector?.trim() ?? "";
    if (!requestedFolder) {
      return { ok: false, message: "create_topic requires a folder name or path." };
    }

    try {
      const general = storage.getBinding(request.chatId, 0);
      if (general && loadGroupWorkspace(general.repoPath, general.chatId)) {
        const binding = await createSharedWorkspaceTopic(bot, storage, general, requestedFolder, general.createdByUserId);
        recoverGroupWorkspaceMessages(bot, config, storage, codex, queue);
        return { ok: true, message: "Created topic in the shared workspace.", topicId: binding.messageThreadId,
          topicName: binding.topicName ?? requestedFolder, repoPath: binding.repoPath };
      }
      const repoPath = resolveNewWorkspacePath(requestedFolder, config.allowedRepoRoots);
      const topicName = topicNameForPath(repoPath);
      const directoryState = await ensureWorkspaceDirectory(repoPath);
      const createdTopic = await bot.api.createForumTopic(request.chatId, topicName);
      const binding = storage.upsertBinding({
        chatId: request.chatId,
        messageThreadId: createdTopic.message_thread_id,
        topicName,
        repoPath,
        createdByUserId: 0,
        sandboxMode: effectiveSandboxMode(config, config.defaultSandboxMode),
        modelProvider: config.defaultModelProvider,
      });
      storage.audit({
        telegramUserId: null,
        chatId: request.chatId,
        messageThreadId: createdTopic.message_thread_id,
        eventType: "bridge_create_topic",
        details: { repoPath, topicName, directoryState },
      });
      await sendText(bot, config, binding, [`Created topic for:`, codeBlock(repoPath)].join("\n"), {
        notify: false,
      });
      return {
        ok: true,
        message: `${directoryState === "existed" ? "Reused existing folder and c" : "C"}reated topic ${topicName} (#${createdTopic.message_thread_id}).`,
        topicId: createdTopic.message_thread_id,
        topicName,
        repoPath,
      };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  }

  const selector = request.selector?.trim() ?? "";
  const prompt = request.prompt?.trim() ?? "";
  if (!selector || !prompt) {
    return { ok: false, message: "queue_topic requires topic and prompt." };
  }

  return queueManagerTopicRun({
    storage,
    bot,
    config,
    codex,
    queue,
    managerTopic: { chatId: request.chatId, messageThreadId: 0 },
    telegramUserId: null,
    input: `${selector} ${prompt}`,
    replyToMessageId: null,
  });
}

interface ManagerQueueTopicRequest {
  selector: string;
  prompt: string;
}

function parseQueueTopicAlias(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  const idAlias = trimmed.match(/^#\s*([0-9]+)\s*[:\-]?\s*([\s\S]+)$/);
  if (idAlias) {
    const selector = idAlias[1] ?? "";
    const prompt = (idAlias[2] ?? "").trim();
    return prompt ? `${selector} ${prompt}` : null;
  }

  const quotedAlias = trimmed.match(/^(?:topic|to)\s+"([^"]+)"\s*[:\-]?\s*([\s\S]+)$/i);
  if (quotedAlias) {
    const selector = (quotedAlias[1] ?? "").trim();
    const prompt = (quotedAlias[2] ?? "").trim();
    return prompt ? `"${selector}" ${prompt}` : null;
  }

  const simpleAlias = trimmed.match(/^(?:topic|to)\s+([A-Za-z0-9._-]+)\s*[:\-]?\s*([\s\S]+)$/i);
  if (simpleAlias) {
    const selector = (simpleAlias[1] ?? "").trim();
    const prompt = (simpleAlias[2] ?? "").trim();
    return prompt ? `${selector} ${prompt}` : null;
  }

  return null;
}

function parseManagerQueueTopicRequest(input: string): ManagerQueueTopicRequest | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  const quoted = trimmed.match(/^"([^"]+)"\s+([\s\S]+)\s*$/);
  if (quoted) {
    const selector = (quoted[1] ?? "").trim();
    const prompt = (quoted[2] ?? "").trim();
    return prompt ? { selector, prompt } : null;
  }

  const split = trimmed.match(/^(\S+)\s+([\s\S]+)\s*$/);
  if (!split) {
    return null;
  }

  const selector = (split[1] ?? "").trim();
  const prompt = (split[2] ?? "").trim();
  if (!selector || !prompt) {
    return null;
  }

  return { selector, prompt };
}

function parseEmbeddedManagerQueueCommand(text: string): string | null {
  const match = text.match(/(?:^|\s)\/(assign|queue_topic)\s+([\s\S]+)$/i);
  if (!match) {
    return null;
  }

  const extracted = (match[2] ?? "").trim();
  return extracted.length > 0 ? extracted : null;
}

function findManagerTargetBinding(storage: Storage, chatId: number, selector: string): TopicBinding | null {
  const bindings = storage.listBindingsForChat(chatId);
  if (bindings.length === 0) {
    return null;
  }

  const normalizedSelector = selector.trim().toLowerCase();
  const numericMatch = normalizedSelector.match(/^\s*#?(\d+)\s*$/);
  if (numericMatch) {
    const targetThreadId = Number.parseInt(numericMatch[1] ?? "", 10);
    return bindings.find((binding) => binding.messageThreadId === targetThreadId) ?? null;
  }

  const topicNameMatch = bindings.find((binding) =>
    topicDisplayName(binding).toLowerCase() === normalizedSelector,
  );
  if (topicNameMatch) {
    return topicNameMatch;
  }

  const repoNameMatch = bindings.find((binding) =>
    path.basename(binding.repoPath).toLowerCase() === normalizedSelector,
  );
  if (repoNameMatch) {
    return repoNameMatch;
  }

  const startsWithMatches = bindings.filter(
    (binding) =>
      topicDisplayName(binding).toLowerCase().startsWith(normalizedSelector) ||
      path.basename(binding.repoPath).toLowerCase().startsWith(normalizedSelector),
  );
  if (startsWithMatches.length === 1) {
    return startsWithMatches[0] ?? null;
  }

  return null;
}

function managerTopicSelectorList(storage: Storage, chatId: number): string {
  const bindings = storage.listBindingsForChat(chatId);
  if (bindings.length === 0) {
    return "No worker topics are currently bound.";
  }

  return bindings
    .map(
      (binding) =>
        `#${binding.messageThreadId}: ${topicDisplayName(binding)} (${path.basename(binding.repoPath)})`,
    )
    .join("\n");
}

async function sendChatApprovalRequest(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  ctx: Context,
  sendQueue: TelegramSendQueue,
): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId || !config.approvalTelegramChatId) {
    return;
  }

  const from = ctx.from;
  const title = "title" in (ctx.chat ?? {}) ? String(ctx.chat.title ?? "") : "";
  const text = [
    "Telegram chat approval requested.",
    "",
    `Chat:\n${codeBlock(title ? `${title} (${chatId})` : String(chatId))}`,
    `Requested by:\n${codeBlock(formatTelegramUser(from))}`,
    "",
    "Approve this chat so authorized users can use the bot there.",
  ].join("\n");

  const keyboard = new InlineKeyboard().text("Approve chat", `chatapprove:${chatId}`);
  const chunks = markdownV2Chunks(text, config.maxTelegramMessageChars);
  const [first, ...rest] = chunks;
  if (!first) {
    return;
  }

  await sendQueue.sendMessage(bot.api, config.approvalTelegramChatId, first, {
    ...(config.approvalTelegramMessageThreadId > 0 ? { message_thread_id: config.approvalTelegramMessageThreadId } : {}),
    link_preview_options: { is_disabled: true },
    parse_mode: "MarkdownV2",
    disable_notification: false,
    reply_markup: keyboard,
  });

  for (const chunk of rest) {
    await sendQueue.sendMessage(bot.api, config.approvalTelegramChatId, chunk, {
      ...(config.approvalTelegramMessageThreadId > 0 ? { message_thread_id: config.approvalTelegramMessageThreadId } : {}),
      link_preview_options: { is_disabled: true },
      parse_mode: "MarkdownV2",
      disable_notification: true,
    });
  }

  storage.audit({
    telegramUserId: from?.id ?? null,
    chatId,
    messageThreadId: ctx.message?.message_thread_id ?? null,
    eventType: "chat_approval_requested",
    details: {
      username: from?.username ?? null,
      approvalChatId: config.approvalTelegramChatId,
      approvalMessageThreadId: config.approvalTelegramMessageThreadId,
    },
  });
}

async function sendUserApprovalRequest(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  ctx: Context,
  sendQueue: TelegramSendQueue,
): Promise<void> {
  const user = ctx.from;
  if (!user || !config.approvalTelegramChatId) {
    return;
  }

  const chatId = ctx.chat?.id ?? null;
  const text = [
    "Telegram user approval requested.",
    "",
    `User:\n${codeBlock(formatTelegramUser(user))}`,
    chatId === null ? null : `Requested from chat:\n${codeBlock(String(chatId))}`,
    "",
    "Approve this user so they can use the bot in authorized chats.",
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
  const keyboard = new InlineKeyboard().text("Approve user", `userapprove:${user.id}`);
  const chunks = markdownV2Chunks(text, config.maxTelegramMessageChars);
  const [first, ...rest] = chunks;
  if (!first) {
    return;
  }

  await sendQueue.sendMessage(bot.api, config.approvalTelegramChatId, first, {
    ...(config.approvalTelegramMessageThreadId > 0 ? { message_thread_id: config.approvalTelegramMessageThreadId } : {}),
    link_preview_options: { is_disabled: true },
    parse_mode: "MarkdownV2",
    disable_notification: false,
    reply_markup: keyboard,
  });
  for (const chunk of rest) {
    await sendQueue.sendMessage(bot.api, config.approvalTelegramChatId, chunk, {
      ...(config.approvalTelegramMessageThreadId > 0 ? { message_thread_id: config.approvalTelegramMessageThreadId } : {}),
      link_preview_options: { is_disabled: true },
      parse_mode: "MarkdownV2",
      disable_notification: true,
    });
  }

  storage.audit({
    telegramUserId: user.id,
    chatId,
    messageThreadId: ctx.message?.message_thread_id ?? null,
    eventType: "user_approval_requested",
    details: {
      username: user.username ?? null,
      approvalChatId: config.approvalTelegramChatId,
      approvalMessageThreadId: config.approvalTelegramMessageThreadId,
    },
  });
}

function persistAllowedTelegramChat(config: AppConfig, chatId: number): void {
  if (config.allowedTelegramChatIds.has(chatId)) {
    return;
  }
  mkdirSync(path.dirname(config.allowedTelegramChatIdsFile), { recursive: true });
  appendFileSync(config.allowedTelegramChatIdsFile, `${chatId}\n`, "utf8");
  config.allowedTelegramChatIds.add(chatId);
}

function persistAllowedTelegramUser(config: AppConfig, userId: number): void {
  if (config.allowedTelegramUserIds.has(userId)) {
    return;
  }
  mkdirSync(path.dirname(config.allowedTelegramUserIdsFile), { recursive: true });
  appendFileSync(config.allowedTelegramUserIdsFile, `${userId}\n`, "utf8");
  config.allowedTelegramUserIds.add(userId);
}

function formatTelegramUser(user: Context["from"]): string {
  if (!user) {
    return "unknown";
  }
  const parts = [
    user.username ? `@${user.username}` : null,
    [user.first_name, user.last_name].filter(Boolean).join(" ") || null,
    String(user.id),
  ].filter(Boolean);
  return parts.join(" / ");
}

function requesterAwareTaskPrompt(ctx: Context, taskText: string): string {
  const username = ctx.from?.username?.trim();
  const requesterMention = username && /^[A-Za-z0-9_]{5,32}$/.test(username) ? `@${username}` : null;
  const completionInstruction = requesterMention
    ? [
        "Telegram requester metadata:",
        `The requester is ${requesterMention}.`,
        `When this task is complete, address the completion to ${requesterMention}, rather than a default owner mention.`,
      ].join("\n")
    : [
        "Telegram requester metadata:",
        "The requester has no valid Telegram username.",
        "When this task is complete, address the requester in plain language without using a default owner mention.",
      ].join("\n");

  return `${completionInstruction}\n\nTask:\n${taskText}`;
}

async function setTopicPlanMode(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  planMode: boolean,
): Promise<void> {
  const binding = await requireBinding(ctx, config, storage);
  if (!binding) {
    return;
  }

  storage.updateBindingPlanMode(binding.id, planMode);
  storage.audit({
    telegramUserId: ctx.from?.id ?? null,
    chatId: binding.chatId,
    messageThreadId: binding.messageThreadId,
    eventType: "plan_mode",
    details: { planMode },
  });
  await reply(
    ctx,
    [
      `Plan mode ${planMode ? "enabled" : "disabled"} for ordinary prompts in this topic.`,
      "Use /plan <prompt> for a one-shot plan-mode request.",
    ].join("\n"),
    config,
  );
}

async function handlePrompt(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  bot: Bot,
  queue: RunQueue,
  text: string,
  options: HandlePromptOptions = {},
): Promise<void> {
  const binding = await requireBinding(ctx, config, storage);
  if (!binding) {
    return;
  }

  const promptContextFiles = [
    ...(options.includePendingContext === false ? [] : storage.consumePendingContextFiles(binding.id)),
    ...(options.contextFiles ?? []),
  ];
  const taskText = promptContextFiles.length > 0 ? uploadedFilesPrompt(promptContextFiles, text) : text;

  const active = storage.getActiveRun(binding.id);
  if (!options.forceQueue && active && active.status === "running" && codex.steer) {
    try {
      const steered = await codex.steer(binding.id, taskText);
      if (steered) {
        storage.audit({
          telegramUserId: ctx.from?.id ?? null,
          chatId: binding.chatId,
          messageThreadId: binding.messageThreadId,
          eventType: "run_steered",
          details: { runId: active.id, contextFileCount: promptContextFiles.length },
        });
        await reply(ctx, `Sent steering note to run #${active.id}.`, config);
        return;
      }
    } catch (error) {
      await reply(ctx, `Could not steer active run; queued as a follow-up.\n${codeBlock(errorMessage(error))}`, config);
    }
  }

  const key = workspaceQueueKey(binding);
  const queuedBehind = queue.depth(key);
  const planMode = options.planMode ?? binding.planMode;
  const promptText = requesterAwareTaskPrompt(ctx, taskText);
  const run = storage.createRun(binding.id, ctx.message?.message_id ?? null, promptText, planMode);

  if (queuedBehind > 0) {
    await reply(ctx, `Queued run #${run.id} behind ${queuedBehind} active/queued run(s).`, config);
  } else {
    await sendChatAction(bot, binding);
  }

  queue.enqueue(key, async () => {
    const freshBinding = storage.getBindingById(binding.id);
    if (!freshBinding) {
      storage.failRun(run.id, "topic binding was removed before the run started");
      return;
    }
    await executeRun(bot, config, storage, codex, { ...freshBinding, planMode: run.planMode }, run, promptText);
  });
}

async function createSharedWorkspaceTopic(bot: Bot, storage: Storage, general: TopicBinding, name: string, authorId: number): Promise<TopicBinding> {
  if (!name.trim() || name.length > 128 || /[\r\n]/.test(name)) throw new Error("Topic name must be 1-128 characters on one line.");
  const created = await bot.api.createForumTopic(general.chatId, name.trim());
  const binding = storage.upsertBinding({ chatId: general.chatId, messageThreadId: created.message_thread_id,
    topicName: name.trim(), repoPath: general.repoPath, createdByUserId: authorId,
    sandboxMode: general.sandboxMode, modelProvider: general.modelProvider });
  storage.updateBindingMentionOnly(binding.id, true);
  // Negative inbox update IDs are reserved for bot-created topic receipts, not Telegram updates.
  const receipt: WorkspaceMessage = { updateId: 0, messageId: created.message_thread_id,
    topicId: created.message_thread_id, topicName: name.trim(), date: Math.floor(Date.now() / 1000),
    edited: false, authorId, authorName: null, replyToMessageId: null, text: "",
    files: [], prompt: null, service: "topic_created_by_bridge" };
  storage.enqueueWorkspaceUpdate(general.chatId, -created.message_thread_id, binding.id, JSON.stringify(receipt));
  return binding;
}

const workspaceJobs = new WeakMap<Storage, Set<number>>();
const sharedTopicRefs = new WeakMap<Context, TopicRef>();

export function recoverGroupWorkspaceMessages(
  bot: Bot, config: AppConfig, storage: Storage, codex: CodexBackend, queue: RunQueue,
): void {
  let scheduled = workspaceJobs.get(storage);
  if (!scheduled) { scheduled = new Set(); workspaceJobs.set(storage, scheduled); }
  const pending = scheduled;
  for (const row of storage.pendingWorkspaceUpdates()) {
    if (pending.has(row.id)) continue;
    const binding = storage.getBindingById(row.binding_id);
    if (!binding) { storage.failWorkspaceUpdate(row.id); continue; }
    pending.add(row.id);
    queue.enqueue(`workspace:${path.resolve(binding.repoPath)}`, async () => {
      try {
        const workspace = loadGroupWorkspace(binding.repoPath, binding.chatId);
        const message = JSON.parse(row.payload) as WorkspaceMessage;
        if (!workspace || binding.chatId !== row.chat_id || message.topicId !== binding.messageThreadId ||
            !config.allowedTelegramChatIds.has(binding.chatId) || !config.allowedTelegramUserIds.has(message.authorId)) {
          throw new Error("Workspace intake no longer authorized.");
        }
        try { await updateWorkspaceFeedback(bot, storage, binding.chatId, message, "👀 Processing…"); }
        catch { logger.warn("workspace progress feedback failed", { inboxId: row.id }); }
        const transcripts = await archiveWorkspaceMessage({ repoPath: binding.repoPath, config: workspace, appConfig: config, message,
          download: (ref) => saveTelegramFileToContext(bot, config, binding.repoPath, ref, message.messageId),
          transcribe: (file) => transcribeStoredAudio(config, file) });
        await updateWorkspaceFeedback(bot, storage, binding.chatId, message,
          transcripts.length ? `✔️ Transcription\n\n${transcripts.join("\n\n")}` : "✔️ Audio archived. Transcription is disabled for this workspace.");
        const run = storage.finishWorkspaceUpdate(row.id, message.prompt, message.messageId, binding.planMode);
        if (run) {
          const fresh = storage.getBindingById(binding.id);
          if (fresh) await executeRun(bot, config, storage, codex, fresh, run, run.prompt);
          else storage.failRun(run.id, "Shared workspace binding was removed.");
        }
      } catch {
        storage.failWorkspaceUpdate(row.id);
        try {
          const message = JSON.parse(row.payload) as WorkspaceMessage;
          if (config.allowedTelegramChatIds.has(binding.chatId) && config.allowedTelegramUserIds.has(message.authorId)) {
            await updateWorkspaceFeedback(bot, storage, binding.chatId, message,
              "⚠️ Processing or transcript delivery failed. Automatic retries are limited to three attempts. Use /workspace for status and /workspace retry after fixing the issue.");
          }
        } catch { /* Keep the durable receipt pending even when Telegram is unavailable. */ }
        storage.audit({ telegramUserId: null, chatId: binding.chatId, messageThreadId: binding.messageThreadId,
          eventType: "workspace_archive_failed", details: { inboxId: row.id } });
        logger.warn("workspace archive failed; use /workspace retry after repairing configuration or connectivity", { inboxId: row.id });
      } finally { pending.delete(row.id); }
    });
  }
}

export async function resumeInterruptedRuns(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  queue: RunQueue,
  runs: InterruptedRunRecord[],
): Promise<void> {
  for (const run of runs) {
    const binding = storage.getBindingById(run.bindingId);
    if (!binding) {
      storage.failRun(run.id, "topic binding was removed before the service could resume the run");
      continue;
    }

    const key = workspaceQueueKey(binding);
    queue.enqueue(key, async () => {
      const freshBinding = storage.getBindingById(run.bindingId);
      if (!freshBinding) {
        storage.failRun(run.id, "topic binding was removed before the service could resume the run");
        return;
      }

      storage.audit({
        telegramUserId: null,
        chatId: freshBinding.chatId,
        messageThreadId: freshBinding.messageThreadId,
        eventType: "run_resumed_after_restart",
        details: { runId: run.id, repoPath: freshBinding.repoPath },
      });

      try {
        await sendText(
          bot,
          config,
          freshBinding,
          resumeNoticeText(run),
          { notify: true },
        );
      } catch (error) {
        logger.warn("failed to send restart resume notice", {
          runId: run.id,
          chatId: freshBinding.chatId,
          messageThreadId: freshBinding.messageThreadId,
          error: errorMessage(error),
        });
      }
      await executeRun(bot, config, storage, codex, { ...freshBinding, planMode: run.planMode }, run, resumePromptForRun(run));
    });
  }
}

function resumeNoticeText(run: InterruptedRunRecord): string {
  if (run.interruptedStatus === "running") {
    return [
      `Service restarted while run #${run.id} was running.`,
      "Resuming the saved agent thread with a continue prompt.",
    ].join("\n");
  }

  return [
    `Service restarted while run #${run.id} was queued.`,
    "Starting the saved prompt now.",
  ].join("\n");
}

function resumePromptForRun(run: InterruptedRunRecord): string {
  if (run.interruptedStatus === "queued") {
    return run.prompt;
  }

  return [
    "The Codex CLI over Telegram service restarted while the previous turn was running.",
    "Continue the interrupted work from the existing agent thread and current workspace state.",
    "Do not restart from scratch unless that is necessary to recover safely.",
    "",
    "Original saved prompt for reference:",
    run.prompt,
  ].join("\n");
}

function terminalRunSendOptions(run: RunRecord): SendOptions {
  return {
    notify: true,
    replyToMessageId: run.telegramMessageId,
  };
}

const agentMessageBatchMinChars = 600;
const agentMessageBatchMaxChars = 1200;
const agentMessageBatchMaxCount = 4;
const telegramPhotoMaxBytes = 10 * 1024 * 1024;
const telegramPhotoExtensions = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const telegramImageExtensions = new Set([
  ...telegramPhotoExtensions,
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".svg",
  ".avif",
  ".heic",
  ".heif",
]);

async function executeRun(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  codex: CodexBackend,
  binding: TopicBinding,
  run: RunRecord,
  prompt: string,
): Promise<void> {
  let sharedWorkspace = false;
  let lockAcquired = false;
  let finalMessage = "";
  let lastSentAgentMessage = "";
  const pendingAgentMessages: string[] = [];
  let lastProgressAt = 0;
  let richStreamer: TelegramRichDraftStreamer | null = null;
  const changedImagePaths = new Set<string>();
  let runCodexThreadId = binding.codexThreadId;
  let codexGeneratedImagesBeforeRun = new Set<string>();
  let runStartedAtMs = Date.now();

  const flushAgentMessages = async (options: SendOptions = {}): Promise<void> => {
    const text = pendingAgentMessages.join("\n\n").trim();
    pendingAgentMessages.length = 0;
    if (!text || text === lastSentAgentMessage) {
      return;
    }
    await sendText(bot, config, binding, text, options);
    lastSentAgentMessage = text;
  };

  const flushAgentMessagesBeforeProgress = async (): Promise<void> => {
    await flushAgentMessages();
  };

  try {
    sharedWorkspace = Boolean(loadGroupWorkspace(binding.repoPath, binding.chatId));
    if (sharedWorkspace) {
      binding = { ...binding, restrictedToRepo: true };
      prompt = groupContextPrompt(binding, prompt);
    }
    codexGeneratedImagesBeforeRun = await snapshotCodexGeneratedImages(runCodexThreadId);
    runStartedAtMs = Date.now();
    const sandboxMode = effectiveRunSandboxMode(config, binding);

    if (isWriteSandbox(sandboxMode)) {
      lockAcquired = storage.acquireWriteLock(binding.repoPath, run.id);
      if (!lockAcquired) {
        const lock = storage.getRepoLock(binding.repoPath);
        const message = lock
          ? `Repo is busy. Write lock is held by run #${lock.runId} since ${lock.acquiredAt}.`
          : "Repo is busy.";
        storage.failRun(run.id, message);
        await sendText(bot, config, binding, message, terminalRunSendOptions(run));
        return;
      }
    }

    storage.updateRunStarted(run.id);
    storage.updateBindingStatus(binding.id, "running");
    await pinRunMessage(bot, binding, run);
    storage.audit({
      telegramUserId: null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "run_started",
      details: { runId: run.id, repoPath: binding.repoPath, sandboxMode },
    });

    for await (const event of runWithModelFallback(codex, {
      bindingId: binding.id,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      repoPath: binding.repoPath,
      prompt,
      codexThreadId: binding.codexThreadId,
      sandboxMode,
      approvalPolicy: binding.approvalPolicy,
      modelProvider: binding.modelProvider,
      model: binding.model,
      modelServiceTier: binding.modelServiceTier,
      reasoningEffort: binding.reasoningEffort,
      planMode: binding.planMode,
      restrictedToRepo: binding.restrictedToRepo,
    }, async () => (await readCodexConfig(config.codexBin, binding.repoPath)).model,
    async (model, rejectedModel) => {
      storage.updateBindingModelSelection(binding.id, "openai", model, null);
      storage.audit({
        telegramUserId: null,
        chatId: binding.chatId,
        messageThreadId: binding.messageThreadId,
        eventType: "unsupported_model_fallback",
        details: { runId: run.id, rejectedModel, model, attempt: 1 },
      });
    })) {
      if (event.type === "started" && event.threadId) {
        runCodexThreadId = event.threadId;
        storage.updateBindingThread(binding.id, event.threadId);
        storage.updateRunCodexId(run.id, event.threadId);
        continue;
      }

      if (event.type === "token_usage") {
        storage.updateBindingTokenUsage(binding.id, event.tokenUsage);
        continue;
      }

      if (event.type === "agent_message") {
        finalMessage = event.text;
        const text = event.text.trim();
        if (!text) {
          continue;
        }

        if (text.length >= agentMessageBatchMinChars) {
          await flushAgentMessagesBeforeProgress();
          if (text !== lastSentAgentMessage) {
            await sendText(bot, config, binding, text);
            lastSentAgentMessage = text;
          }
          continue;
        }

        pendingAgentMessages.push(text);
        const batchText = pendingAgentMessages.join("\n\n");
        if (
          pendingAgentMessages.length >= agentMessageBatchMaxCount ||
          batchText.length >= agentMessageBatchMaxChars
        ) {
          await flushAgentMessagesBeforeProgress();
        }
        continue;
      }

      if (event.type === "agent_message_delta") {
        if (
          !binding.plainTextOnly &&
          config.telegramAgentStreaming &&
          binding.modelProvider !== "openai" &&
          supportsTelegramRichDraft(binding)
        ) {
          richStreamer ??= new TelegramRichDraftStreamer(config, binding);
          richStreamer.append(event.text);
          await richStreamer.flush();
        }
        continue;
      }

      if (event.type === "command_started") {
        await flushAgentMessagesBeforeProgress();
        if (config.telegramToolOutput && !binding.plainTextOnly) {
          await sendText(bot, config, binding, codeBlock(truncateText(event.text, 900), "bash"));
        }
        continue;
      }

      if (event.type === "command_completed") {
        await flushAgentMessagesBeforeProgress();
        if (config.telegramToolOutput && !binding.plainTextOnly && event.text.trim()) {
          await sendText(bot, config, binding, codeBlock(truncateText(event.text, 1200)));
        }
        continue;
      }

      if (event.type === "file_changed") {
        await flushAgentMessagesBeforeProgress();
        for (const changedPath of event.paths ?? [event.text]) {
          const imagePath = resolveGeneratedImagePath(binding.repoPath, changedPath);
          if (imagePath) {
            changedImagePaths.add(imagePath);
          }
        }
        if (config.telegramToolOutput && !binding.plainTextOnly) {
          await sendText(bot, config, binding, `Changed:\n${codeBlock(event.text)}`);
        }
        continue;
      }

      if (event.type === "permission_request") {
        await flushAgentMessagesBeforeProgress();
        await sendPermissionApprovalRequest(bot, config, storage, binding, run, event);
        continue;
      }

      if (event.type === "elicitation_request") {
        await flushAgentMessagesBeforeProgress();
        await sendElicitationApprovalRequest(bot, config, storage, binding, run, event);
        continue;
      }

      if (event.type === "progress") {
        const nowMs = Date.now();
        if (nowMs - lastProgressAt > 20_000) {
          lastProgressAt = nowMs;
          await sendChatAction(bot, binding);
        }
        continue;
      }

      if (event.type === "failed") {
        await flushAgentMessagesBeforeProgress();
        storage.failRun(run.id, event.error, event.exitCode ?? null);
        await sendText(
          bot,
          config,
          binding,
          `Run #${run.id} failed:\n${codeBlock(truncateText(event.error, 2500))}`,
          terminalRunSendOptions(run),
        );
        return;
      }

      if (event.type === "completed") {
        finalMessage = event.finalMessage || finalMessage;
      }
    }

    const completionMessage = finalMessage || "Codex completed without a final message.";
    storage.completeRun(run.id, completionMessage);
    if (richStreamer && (await richStreamer.finish(completionMessage))) {
      pendingAgentMessages.length = 0;
      lastSentAgentMessage = completionMessage;
    } else if (pendingAgentMessages.length > 0 && pendingAgentMessages.at(-1) === completionMessage.trim()) {
      await flushAgentMessages(terminalRunSendOptions(run));
    } else {
      await flushAgentMessagesBeforeProgress();
      await sendText(
        bot,
        config,
        binding,
        completionMessage === lastSentAgentMessage ? "Done." : completionMessage,
        terminalRunSendOptions(run),
      );
    }
    for (const imagePath of await codexGeneratedImagesAfterRun(codexGeneratedImagesBeforeRun, runStartedAtMs, runCodexThreadId)) {
      changedImagePaths.add(imagePath);
    }
    await sendGeneratedImages(bot, config, binding, run, changedImagePaths);
    if (sharedWorkspace) {
      try { await archiveWorkspaceResponse(binding, run.id, completionMessage); }
      catch {
        storage.audit({ telegramUserId: null, chatId: binding.chatId, messageThreadId: binding.messageThreadId,
          eventType: "workspace_response_backup_failed", details: { runId: run.id } });
        logger.warn("workspace response backup failed", { runId: run.id });
      }
    }
  } catch (error) {
    const message = errorMessage(error);
    storage.failRun(run.id, message);
    await sendText(bot, config, binding, `Run #${run.id} failed:\n${codeBlock(truncateText(message, 2500))}`, {
      notify: true,
      replyToMessageId: run.telegramMessageId,
    });
  } finally {
    if (lockAcquired) {
      storage.releaseLock(binding.repoPath, run.id);
    }
    storage.updateBindingStatus(binding.id, "idle");
  }
}

async function sendGeneratedImages(
  bot: Bot,
  config: AppConfig,
  binding: TopicBinding,
  run: RunRecord,
  imagePaths: Set<string>,
): Promise<void> {
  const sendQueue = sendQueueFor(config);
  for (const imagePath of imagePaths) {
    const file = await generatedImageFile(imagePath);
    if (!file) {
      continue;
    }

    const caption = truncateText(`Generated image: ${displayGeneratedImagePath(binding.repoPath, imagePath)}`, 1024);
    const options = {
      message_thread_id: binding.messageThreadId,
      caption,
      disable_notification: false,
      ...(run.telegramMessageId
        ? {
            reply_parameters: {
              message_id: run.telegramMessageId,
              allow_sending_without_reply: true,
            },
          }
        : {}),
    };
    const inputFile = new InputFile(imagePath);

    if (telegramPhotoExtensions.has(file.extension) && file.size <= telegramPhotoMaxBytes) {
      const sent = await sendQueue.sendPhoto(bot.api, binding.chatId, inputFile, options, imagePath);
      if (sent) {
        continue;
      }
    }

    await sendQueue.sendDocument(bot.api, binding.chatId, new InputFile(imagePath), options, imagePath);
  }
}

async function generatedImageFile(imagePath: string): Promise<{ extension: string; size: number; mtimeMs: number } | null> {
  const extension = path.extname(imagePath).toLowerCase();
  if (!telegramImageExtensions.has(extension)) {
    return null;
  }

  try {
    const fileStat = await stat(imagePath);
    if (!fileStat.isFile() || fileStat.size <= 0) {
      return null;
    }
    return { extension, size: fileStat.size, mtimeMs: fileStat.mtimeMs };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function resolveGeneratedImagePath(repoPath: string, changedPath: string): string | null {
  const trimmed = changedPath.trim();
  if (!trimmed) {
    return null;
  }

  const resolvedPath = path.resolve(repoPath, trimmed);
  const relativePath = path.relative(repoPath, resolvedPath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return null;
  }

  return telegramImageExtensions.has(path.extname(resolvedPath).toLowerCase()) ? resolvedPath : null;
}

async function snapshotCodexGeneratedImages(threadId: string | null): Promise<Set<string>> {
  return new Set(await listCodexGeneratedImages(threadId));
}

async function codexGeneratedImagesAfterRun(
  beforeRun: Set<string>,
  runStartedAtMs: number,
  threadId: string | null,
): Promise<string[]> {
  const candidates = await listCodexGeneratedImages(threadId);
  const minMtimeMs = runStartedAtMs - 1000;
  const results: string[] = [];

  for (const imagePath of candidates) {
    if (beforeRun.has(imagePath)) {
      continue;
    }
    const file = await generatedImageFile(imagePath);
    if (file && file.mtimeMs >= minMtimeMs) {
      results.push(imagePath);
    }
  }

  return results;
}

async function listCodexGeneratedImages(threadId: string | null): Promise<string[]> {
  const root = codexGeneratedImagesRoot();
  const start = threadId ? path.join(root, threadId) : root;
  return listImagesRecursive(start);
}

async function listImagesRecursive(directory: string): Promise<string[]> {
  let entries: Dirent<string>[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const images: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      images.push(...(await listImagesRecursive(entryPath)));
    } else if (entry.isFile() && telegramImageExtensions.has(path.extname(entryPath).toLowerCase())) {
      images.push(entryPath);
    }
  }
  return images;
}

function codexGeneratedImagesRoot(): string {
  return path.join(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "generated_images");
}

function displayGeneratedImagePath(repoPath: string, imagePath: string): string {
  const repoRelativePath = path.relative(repoPath, imagePath);
  if (repoRelativePath && !repoRelativePath.startsWith("..") && !path.isAbsolute(repoRelativePath)) {
    return repoRelativePath;
  }

  const homeRelativePath = path.relative(os.homedir(), imagePath);
  if (homeRelativePath && !homeRelativePath.startsWith("..") && !path.isAbsolute(homeRelativePath)) {
    return `~/${homeRelativePath}`;
  }

  return imagePath;
}

function supportsTelegramRichDraft(binding: TopicBinding): boolean {
  return binding.chatId > 0 && binding.messageThreadId <= 0;
}

function getTopicRef(ctx: Context, config: AppConfig): TopicRef | null {
  const sharedTopic = sharedTopicRefs.get(ctx);
  if (sharedTopic) return sharedTopic;
  const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id;
  if (!chatId) {
    return null;
  }

  const messageThreadId = ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id;
  if (typeof messageThreadId === "number") {
    return { chatId, messageThreadId };
  }

  if (config.allowUnthreadedChats) {
    return { chatId, messageThreadId: 0 };
  }

  return null;
}

async function requireBinding(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
): Promise<TopicBinding | null> {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    await reply(ctx, "Use this inside a Telegram forum topic, or enable ALLOW_UNTHREADED_CHATS.", config);
    return null;
  }

  const binding = storage.getBinding(topic.chatId, topic.messageThreadId);
  if (!binding) {
    await reply(ctx, "This topic is not bound. Use /bind /absolute/path/to/repo first.", config);
    return null;
  }

  return binding;
}

function getBindingForContext(ctx: Context, config: AppConfig, storage: Storage): TopicBinding | null {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    return null;
  }
  return storage.getBinding(topic.chatId, topic.messageThreadId);
}

function mentionGatedPromptText(
  ctx: Context,
  storage: Storage,
  binding: TopicBinding | null,
  bot: Bot,
  text: string,
): string | null {
  if (!binding?.mentionOnly) {
    return text;
  }

  const username = bot.botInfo.username;
  if (!messageMentionsBot(text, username)) {
    storage.audit({
      telegramUserId: ctx.from?.id ?? null,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      eventType: "mention_only_ignored",
      details: {
        telegramMessageId: ctx.message?.message_id ?? null,
        hasText: text.length > 0,
      },
    });
    return null;
  }

  return stripBotMention(text, username).trim();
}

export function journalMediaMentionPrompt(ctx: Context, bot: Bot): string | null {
  const message = ctx.message as TelegramMessageWithFiles | undefined;
  const caption = message?.caption?.trim() ?? "";
  if (!caption || !messageMentionsBot(caption, bot.botInfo.username)) {
    return null;
  }
  return stripBotMention(caption, bot.botInfo.username).trim() || null;
}

function messageMentionsBot(text: string, username: string): boolean {
  return botMentionPattern(username).test(text);
}

function stripBotMention(text: string, username: string): string {
  return text.replace(botMentionPattern(username), " ");
}

function botMentionPattern(username: string): RegExp {
  return new RegExp(`(^|\\s)@${escapeRegExp(username)}\\b`, "gi");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function recordIncomingMessage(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  text: string,
): void {
  const topic = getTopicRef(ctx, config);
  if (!topic) {
    return;
  }

  storage.addTopicMessage({
    chatId: topic.chatId,
    messageThreadId: topic.messageThreadId,
    telegramMessageId: ctx.message?.message_id ?? null,
    direction: "in",
    authorId: ctx.from?.id ?? null,
    authorName: ctx.from?.username ?? ctx.from?.first_name ?? null,
    text,
  });
}

async function ensureNoActiveRun(
  ctx: Context,
  config: AppConfig,
  storage: Storage,
  binding: TopicBinding,
): Promise<boolean> {
  const active = storage.getActiveRun(binding.id);
  if (!active) {
    return true;
  }

  await reply(
    ctx,
    `Run #${active.id} is ${active.status}. Use /status or /stop before git write operations.`,
    config,
  );
  return false;
}

async function ensureGitRepository(
  ctx: Context,
  config: AppConfig,
  binding: TopicBinding,
): Promise<boolean> {
  if (await isGitRepository(binding.repoPath)) {
    return true;
  }

  await reply(
    ctx,
    [
      `This path is not a git repository:`,
      codeBlock(binding.repoPath),
      "",
      "Codex can still work here. Ask it to initialize git if that is what you want:",
      "",
      codeBlock("/ask initialize this directory as a git repository"),
    ].join("\n"),
    config,
  );
  return false;
}

function bootstrapSetupText(ctx: Context, config: AppConfig): string {
  const userId = ctx.from?.id;
  const chatId = ctx.chat?.id;
  const messageThreadId = ctx.message?.message_thread_id;
  const missing = [
    config.allowedTelegramUserIds.size === 0 ? "ALLOWED_TELEGRAM_USER_IDS" : null,
    config.allowedTelegramChatIds.size === 0 ? "ALLOWED_TELEGRAM_CHAT_IDS" : null,
  ].filter(Boolean);

  return [
    "Bot setup is incomplete.",
    "",
    `Missing: ${missing.join(", ")}`,
    "",
    "Add these values to .env, then restart the bot:",
    "",
    codeBlock(
      [
        `ALLOWED_TELEGRAM_USER_IDS=${userId ?? ""}`,
        `ALLOWED_TELEGRAM_CHAT_IDS=${chatId ?? ""}`,
        typeof messageThreadId === "number" ? `# Current topic message_thread_id=${messageThreadId}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    "",
    "For forum groups, the chat ID authorizes the whole group. Topic IDs are discovered per message and do not go in ALLOWED_TELEGRAM_CHAT_IDS.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

async function reply(
  ctx: Context,
  text: string,
  config: AppConfig,
  sendQueue = sendQueueFor(config),
): Promise<void> {
  const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id;
  if (!chatId) {
    return;
  }
  const messageThreadId = ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id;
  const replyToMessageId = ctx.message?.message_id ?? ctx.callbackQuery?.message?.message_id;
  for (const [index, chunk] of markdownV2Chunks(text, config.maxTelegramMessageChars).entries()) {
    const options =
      typeof messageThreadId === "number"
        ? {
            message_thread_id: messageThreadId,
            link_preview_options: { is_disabled: true },
            parse_mode: "MarkdownV2" as const,
            disable_notification: true,
            ...(index === 0 && replyToMessageId
              ? {
                  reply_parameters: {
                    message_id: replyToMessageId,
                    allow_sending_without_reply: true,
                  },
                }
              : {}),
          }
        : {
            link_preview_options: { is_disabled: true },
            parse_mode: "MarkdownV2" as const,
            disable_notification: true,
            ...(index === 0 && replyToMessageId
              ? {
                  reply_parameters: {
                    message_id: replyToMessageId,
                    allow_sending_without_reply: true,
                  },
                }
              : {}),
          };
    await sendQueue.sendMessage(ctx.api, chatId, chunk, options);
  }
}

async function replyWithModelKeyboard(
  ctx: Context,
  config: AppConfig,
  text: string,
  keyboard: InlineKeyboard,
  sendQueue = sendQueueFor(config),
): Promise<void> {
  const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id;
  if (!chatId) {
    return;
  }
  const messageThreadId = ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id;
  const replyToMessageId = ctx.message?.message_id ?? ctx.callbackQuery?.message?.message_id;
  const chunks = markdownV2Chunks(text, config.maxTelegramMessageChars);
  const first = chunks[0] ?? "";
  const options = {
    ...(typeof messageThreadId === "number" ? { message_thread_id: messageThreadId } : {}),
    link_preview_options: { is_disabled: true },
    parse_mode: "MarkdownV2" as const,
    disable_notification: true,
    ...(replyToMessageId
      ? {
          reply_parameters: {
            message_id: replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
    reply_markup: keyboard,
  };
  await sendQueue.sendMessage(ctx.api, chatId, first, options);

  for (const chunk of chunks.slice(1)) {
    const followupOptions = {
      ...(typeof messageThreadId === "number" ? { message_thread_id: messageThreadId } : {}),
      link_preview_options: { is_disabled: true },
      parse_mode: "MarkdownV2" as const,
      disable_notification: true,
    };
    await sendQueue.sendMessage(ctx.api, chatId, chunk, followupOptions);
  }
}

async function sendText(
  bot: Bot,
  config: AppConfig,
  binding: TopicBinding,
  text: string,
  options: SendOptions = {},
): Promise<number | null> {
  const visibleText = binding.plainTextOnly ? stripCodeBlocks(text) : text;
  if (!visibleText.trim()) {
    return null;
  }
  return sendTextToTopic(bot, config, binding.chatId, binding.messageThreadId, visibleText, options);
}

async function sendPermissionApprovalRequest(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  binding: TopicBinding,
  run: RunRecord,
  event: Extract<CodexRunEvent, { type: "permission_request" }>,
): Promise<void> {
  const keyboard = new InlineKeyboard()
    .text("Approve for this turn", `perm:turn:${event.approvalId}`)
    .row()
    .text("Approve for session", `perm:session:${event.approvalId}`)
    .row()
    .text("Deny", `perm:deny:${event.approvalId}`);
  const text = [
    "Permission requested.",
    "",
    event.reason ? `Reason:\n${codeBlock(truncateText(event.reason, 700))}` : null,
    `Requested permissions:\n${codeBlock(describePermissionRequest(event.permissions))}`,
    "",
    `Run: #${run.id}`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  await sendTextToTopicWithKeyboard(
    bot,
    config,
    binding.chatId,
    binding.messageThreadId,
    text,
    keyboard,
    terminalRunSendOptions(run),
  );

  storage.audit({
    telegramUserId: null,
    chatId: binding.chatId,
    messageThreadId: binding.messageThreadId,
    eventType: "permission_approval_requested",
    details: {
      approvalId: event.approvalId,
      runId: run.id,
      permissionSummary: describePermissionRequest(event.permissions),
    },
  });
}

async function sendElicitationApprovalRequest(
  bot: Bot,
  config: AppConfig,
  storage: Storage,
  binding: TopicBinding,
  run: RunRecord,
  event: Extract<CodexRunEvent, { type: "elicitation_request" }>,
): Promise<void> {
  const keyboard = new InlineKeyboard()
    .text("Approve once", `elicit:turn:${event.approvalId}`)
    .row()
    .text("Approve for session", `elicit:session:${event.approvalId}`)
    .row()
    .text("Deny", `elicit:deny:${event.approvalId}`);
  const text = [
    "App approval requested.",
    "",
    `Request:\n${codeBlock(truncateText(event.title, 700))}`,
    `Details:\n${codeBlock(truncateText(event.description, 1400))}`,
    "",
    `Run: #${run.id}`,
  ].join("\n");

  await sendTextToTopicWithKeyboard(
    bot,
    config,
    binding.chatId,
    binding.messageThreadId,
    text,
    keyboard,
    terminalRunSendOptions(run),
  );

  storage.audit({
    telegramUserId: null,
    chatId: binding.chatId,
    messageThreadId: binding.messageThreadId,
    eventType: "elicitation_approval_requested",
    details: {
      approvalId: event.approvalId,
      runId: run.id,
      title: event.title,
    },
  });
}

async function sendTextToTopicWithKeyboard(
  bot: Bot,
  config: AppConfig,
  chatId: number,
  messageThreadId: number,
  text: string,
  keyboard: InlineKeyboard,
  options: SendOptions = {},
): Promise<number | null> {
  const chunks = markdownV2Chunks(text, config.maxTelegramMessageChars);
  let firstMessageId: number | null = null;
  const [first, ...rest] = chunks;
  if (!first) {
    return null;
  }

  const firstMessage = await sendQueueFor(config).sendMessage(bot.api, chatId, first, {
    link_preview_options: { is_disabled: true },
    parse_mode: "MarkdownV2",
    disable_notification: options.notify !== true,
    ...(messageThreadId > 0 ? { message_thread_id: messageThreadId } : {}),
    ...(options.replyToMessageId
      ? {
          reply_parameters: {
            message_id: options.replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
    reply_markup: keyboard,
  });
  if (!firstMessage) {
    throw new Error("Telegram send queue dropped permission approval message after retry limit");
  }
  firstMessageId = firstMessage.message_id;

  for (const chunk of rest) {
    const message = await sendQueueFor(config).sendMessage(bot.api, chatId, chunk, {
      link_preview_options: { is_disabled: true },
      parse_mode: "MarkdownV2",
      disable_notification: true,
      ...(messageThreadId > 0 ? { message_thread_id: messageThreadId } : {}),
    });
    if (!message) {
      throw new Error("Telegram send queue dropped permission approval follow-up after retry limit");
    }
  }

  return firstMessageId;
}

async function sendTextToTopic(
  bot: Bot,
  config: AppConfig,
  chatId: number,
  messageThreadId: number,
  text: string,
  options: SendOptions = {},
): Promise<number | null> {
  const chunks = markdownV2Chunks(text, config.maxTelegramMessageChars);
  let firstMessageId: number | null = null;
  for (const [index, chunk] of chunks.entries()) {
    const sendOptions = {
      link_preview_options: { is_disabled: true },
      parse_mode: "MarkdownV2",
      disable_notification: !(options.notify === true && index === 0),
      ...(messageThreadId > 0 ? { message_thread_id: messageThreadId } : {}),
      ...(options.replyToMessageId
        ? {
            reply_parameters: {
              message_id: options.replyToMessageId,
              allow_sending_without_reply: true,
            },
          }
        : {}),
    } as const;
    const message = await sendQueueFor(config).sendMessage(bot.api, chatId, chunk, sendOptions);
    if (!message) {
      throw new Error("Telegram send queue dropped message after retry limit");
    }
    if (index === 0 && message) {
      firstMessageId = message.message_id;
    }
  }
  return firstMessageId;
}

function describePermissionRequest(permissions: unknown): string {
  if (!permissions || typeof permissions !== "object") {
    return "No permission details were provided.";
  }

  const record = permissions as Record<string, unknown>;
  const lines = [
    describePermissionSection("network", record.network),
    describePermissionSection("fileSystem", record.fileSystem),
  ].filter(Boolean);
  return truncateText(lines.length > 0 ? lines.join("\n") : JSON.stringify(record, null, 2), 1400);
}

function describePermissionSection(label: string, value: unknown): string | null {
  if (!value) {
    return null;
  }
  if (typeof value !== "object") {
    return `${label}: ${String(value)}`;
  }

  const record = value as Record<string, unknown>;
  const parts = Object.entries(record)
    .filter(([, item]) => item !== null && item !== undefined)
    .map(([key, item]) => `${key}: ${permissionValuePreview(item)}`);
  return parts.length > 0 ? `${label}: ${parts.join("; ")}` : `${label}: requested`;
}

function permissionValuePreview(value: unknown): string {
  if (Array.isArray(value)) {
    const sample = value.slice(0, 5).map((item) => permissionValuePreview(item));
    return `${sample.join(", ")}${value.length > sample.length ? ` (+${value.length - sample.length} more)` : ""}`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 4);
    const suffix = Object.keys(value as Record<string, unknown>).length > entries.length ? ", ..." : "";
    return `{ ${entries.map(([key, item]) => `${key}: ${permissionValuePreview(item)}`).join(", ")}${suffix} }`;
  }
  return String(value);
}

function permissionApprovalCallbackText(scope: "turn" | "session" | "deny"): string {
  if (scope === "session") {
    return "Permission approved for session.";
  }
  if (scope === "turn") {
    return "Permission approved for this turn.";
  }
  return "Permission denied.";
}

function permissionApprovalResultText(scope: "turn" | "session" | "deny"): string {
  if (scope === "session") {
    return "Permission approved for this Codex session.";
  }
  if (scope === "turn") {
    return "Permission approved for this turn.";
  }
  return "Permission denied.";
}

function appApprovalCallbackText(scope: "turn" | "session" | "deny"): string {
  if (scope === "session") {
    return "App approval granted for session.";
  }
  if (scope === "turn") {
    return "App approval granted once.";
  }
  return "App approval denied.";
}

function appApprovalResultText(scope: "turn" | "session" | "deny"): string {
  if (scope === "session") {
    return "App approval granted for this Codex session.";
  }
  if (scope === "turn") {
    return "App approval granted once.";
  }
  return "App approval denied.";
}

async function sendChatAction(bot: Bot, binding: TopicBinding): Promise<void> {
  try {
    await bot.api.sendChatAction(binding.chatId, "typing", {
      message_thread_id: binding.messageThreadId,
    });
  } catch (error) {
    logger.warn("failed to send chat action", { error: errorMessage(error) });
  }
}

async function sendModelSwitcher(ctx: Context, config: AppConfig, binding: TopicBinding): Promise<void> {
  try {
    const models = await listAllModelOptions(config);
    if (models.length === 0) {
      await reply(ctx, "No models are configured.", config);
      return;
    }

    await replyWithModelKeyboard(
      ctx,
      config,
      [
        "Choose model for this topic.",
        "",
        `Current: ${await modelLabel(config, binding)}`,
        "The next run will use the selected provider and model in this thread.",
      ].join("\n"),
      modelKeyboard(models, binding.modelProvider, binding.model, binding.modelServiceTier),
    );
  } catch (error) {
    await reply(ctx, `Could not list models:\n${codeBlock(errorMessage(error))}`, config);
  }
}

interface ModelOption {
  provider: ModelProvider;
  id: string;
  model: string;
  serviceTier: string | null;
  displayName: string;
}

async function listModelOptions(config: AppConfig, provider: ModelProvider): Promise<ModelOption[]> {
  if (provider === "xai") {
    return xaiModelOptions(config);
  }
  if (provider === "claude") {
    return claudeModelOptions(config);
  }

  const models = await listCodexModels(config.codexBin);
  return models.flatMap((model) => {
    const baseOption = {
      provider: "openai" as const,
      id: model.id,
      model: model.model,
      serviceTier: null,
      displayName: model.displayName || model.model,
    };
    if (!config.openaiTieredModels.includes(model.model)) {
      return [baseOption];
    }
    return [
      baseOption,
      ...config.openaiServiceTiers.map((serviceTier) => ({
        ...baseOption,
        id: `openai:${model.model}:${serviceTier}`,
        serviceTier,
        displayName: `${baseOption.displayName} (${serviceTier})`,
      })),
    ];
  });
}

async function listAllModelOptions(config: AppConfig): Promise<ModelOption[]> {
  const [openaiModels, xaiModels, claudeModels] = await Promise.all([
    listModelOptions(config, "openai").catch(() => []),
    listModelOptions(config, "xai").catch(() => []),
    listModelOptions(config, "claude").catch(() => []),
  ]);
  return [...openaiModels, ...xaiModels, ...claudeModels];
}

function parseRequestedModel(
  currentProvider: ModelProvider,
  input: string,
): { provider: ModelProvider; model: string; serviceTier: string | null; explicitProvider: boolean } {
  const [prefix, ...rest] = input.split(":");
  if (prefix && rest.length > 0) {
    const provider = providerFromAlias(prefix);
    if (provider) {
      const [model, serviceTier] = rest.join(":").split(/\s+/, 2);
      return {
        provider,
        model: (model ?? "").trim(),
        serviceTier: serviceTier?.trim() || null,
        explicitProvider: true,
      };
    }
  }
  const [model, serviceTier] = input.split(/\s+/, 2);
  return {
    provider: currentProvider,
    model: (model ?? "").trim(),
    serviceTier: serviceTier?.trim() || null,
    explicitProvider: false,
  };
}

function findModelMatch(
  models: ModelOption[],
  requestedModel: string,
  currentProvider: ModelProvider,
  requestedServiceTier: string | null,
): ModelOption | undefined {
  const matchesRequested = (model: ModelOption) =>
    (model.model === requestedModel || model.id === requestedModel) &&
    (!requestedServiceTier || model.serviceTier === requestedServiceTier);
  return (
    models.find(
      (model) => model.provider === currentProvider && matchesRequested(model),
    ) ?? models.find(matchesRequested)
  );
}

function modelKeyboard(
  models: ModelOption[],
  currentProvider: ModelProvider,
  currentModel: string | null,
  currentServiceTier: string | null,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  keyboard.text(`${currentModel === null ? "Default (current)" : "Default"}`, "model:default").row();

  for (const model of models) {
    const callbackData = `model:set:${model.provider}:${model.model}${model.serviceTier ? ` ${model.serviceTier}` : ""}`;
    if (callbackData.length > 64) {
      continue;
    }
    const isCurrent =
      currentProvider === model.provider &&
      currentModel === model.model &&
      currentServiceTier === model.serviceTier;
    const label = `${providerLabel(model.provider)}: ${model.displayName || model.model}${isCurrent ? " (current)" : ""}`;
    keyboard.text(label.slice(0, 56), callbackData).row();
  }

  return keyboard;
}

function modelSelectionLabel(model: ModelOption): string {
  return `${providerLabel(model.provider)} / ${model.model}${model.serviceTier ? ` (${model.serviceTier})` : ""}`;
}

async function pinRunMessage(bot: Bot, binding: TopicBinding, run: RunRecord): Promise<void> {
  if (run.telegramMessageId === null) {
    return;
  }

  try {
    await bot.api.pinChatMessage(binding.chatId, run.telegramMessageId, {
      disable_notification: true,
    });
  } catch (error) {
    logger.warn("failed to pin telegram run message", {
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      runId: run.id,
      telegramMessageId: run.telegramMessageId,
      error: errorMessage(error),
    });
  }
}

function parseMode(input: string): SandboxMode | null {
  if (input === "read" || input === "read-only") {
    return "read-only";
  }
  if (input === "write" || input === "workspace-write") {
    return "workspace-write";
  }
  return null;
}

function formatPlanMode(planMode: boolean): string {
  return planMode ? "on" : "off";
}

function formatMentionOnly(mentionOnly: boolean): string {
  return mentionOnly ? "on" : "off";
}

function formatPlainTextOnly(plainTextOnly: boolean): string {
  return plainTextOnly ? "on" : "off";
}

function stripCodeBlocks(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parsePlanToggle(input: string): boolean | null {
  return parseBooleanToggle(input);
}

function parseBooleanToggle(input: string): boolean | null {
  const normalized = input.trim().toLowerCase();
  if (["on", "true", "yes", "1"].includes(normalized)) {
    return true;
  }
  if (["off", "false", "no", "0"].includes(normalized)) {
    return false;
  }
  return null;
}

function parseRestrictionToggle(input: string): boolean | null {
  const normalized = input.trim().toLowerCase();
  if (["restricted", "restrict"].includes(normalized)) {
    return true;
  }
  if (["unrestricted"].includes(normalized)) {
    return false;
  }
  return parseBooleanToggle(input);
}

function effectiveSandboxMode(config: AppConfig, sandboxMode: SandboxMode): SandboxMode {
  return config.alwaysYoloMode ? "danger-full-access" : sandboxMode;
}

function effectiveRunSandboxMode(config: AppConfig, binding: TopicBinding): SandboxMode {
  if (binding.restrictedToRepo) {
    return binding.sandboxMode === "read-only" ? "read-only" : "workspace-write";
  }
  return effectiveSandboxMode(config, binding.sandboxMode);
}

function formatFolderRestriction(binding: TopicBinding): string {
  return binding.restrictedToRepo ? "on" : "off";
}

function isWriteSandbox(sandboxMode: SandboxMode): boolean {
  return sandboxMode === "workspace-write" || sandboxMode === "danger-full-access";
}

function extractTelegramFileRefs(ctx: Context): TelegramFileRef[] {
  const message = (ctx.message ?? ctx.editedMessage) as TelegramMessageWithFiles | undefined;
  if (!message) {
    return [];
  }

  const refs: TelegramFileRef[] = [];
  if (message.photo?.length) {
    const photo = [...message.photo].sort((left, right) => {
      const leftPixels = (left.width ?? 0) * (left.height ?? 0);
      const rightPixels = (right.width ?? 0) * (right.height ?? 0);
      return rightPixels - leftPixels;
    })[0];
    if (photo) {
      refs.push(fileRef("photo", photo, "telegram-photo.jpg"));
    }
  }

  pushFileRef(refs, "document", message.document);
  pushFileRef(refs, "audio", message.audio);
  pushFileRef(refs, "video", message.video);
  pushFileRef(refs, "animation", message.animation);
  pushFileRef(refs, "video_note", message.video_note, "telegram-video-note.mp4");
  pushFileRef(refs, "voice", message.voice, "telegram-voice.oga");
  pushFileRef(refs, "sticker", message.sticker, "telegram-sticker.webp");

  return refs;
}

function pushFileRef(
  refs: TelegramFileRef[],
  kind: string,
  value: TelegramFileLike | undefined,
  fallbackName: string | null = null,
): void {
  if (!value) {
    return;
  }
  refs.push(fileRef(kind, value, fallbackName));
}

function fileRef(kind: string, value: TelegramFileLike, fallbackName: string | null): TelegramFileRef {
  return {
    kind,
    fileId: value.file_id,
    fileUniqueId: value.file_unique_id,
    originalName: value.file_name ?? fallbackName,
    mimeType: value.mime_type ?? null,
    fileSize: value.file_size ?? null,
    durationSeconds: value.duration ?? null,
  };
}

function captionInstruction(ctx: Context): { text: string; unsupportedCommand: boolean; explicitCommand: boolean } {
  const message = ctx.message as TelegramMessageWithFiles | undefined;
  const caption = message?.caption?.trim() ?? "";
  if (!caption) {
    return { text: "", unsupportedCommand: false, explicitCommand: false };
  }

  const askMatch = caption.match(/^\/ask(?:@\w+)?(?:\s+([\s\S]*))?$/);
  if (askMatch) {
    return { text: askMatch[1]?.trim() ?? "", unsupportedCommand: false, explicitCommand: true };
  }

  return { text: caption, unsupportedCommand: caption.startsWith("/"), explicitCommand: false };
}

function uploadedFilesSavedText(files: StoredContextFile[]): string {
  return ["Saved Telegram upload to:", codeBlock(files.map((file) => file.relativePath).join("\n"))].join("\n");
}

function stagedFilesSavedText(files: ContextFilePrompt[]): string {
  return [
    "Saved Telegram upload for the next prompt:",
    codeBlock(files.map((file) => file.relativePath).join("\n")),
    "",
    "Send text in this topic, or send another upload with a caption, to include the saved file(s).",
  ].join("\n");
}

function uploadedFilesPrompt(files: ContextFilePrompt[], instruction: string): string {
  const lines = [
    "Telegram uploaded file(s) were saved under this repository's .context folder.",
    "",
    "Saved file(s):",
    files
      .map((file) =>
        [
          `- ${file.relativePath}`,
          `kind=${file.kind}`,
          file.mimeType ? `mime=${file.mimeType}` : null,
          `size=${file.fileSize} bytes`,
          file.originalName ? `original=${file.originalName}` : null,
        ]
          .filter(Boolean)
          .join(" "),
      )
      .join("\n"),
  ];

  if (instruction) {
    lines.push("", "User caption/instructions:", instruction);
  } else {
    lines.push(
      "",
      "No explicit caption/instructions were included. Inspect the saved file(s) if useful, summarize what is available, and ask what the user wants done next if the next action is unclear.",
    );
  }

  lines.push("", "Use these local paths as context. Copy or move files only if the user asked for that.");
  return lines.join("\n");
}

function voiceTranscriptPrompt(transcript: string): string {
  return [
    "A Telegram voice message was transcribed.",
    "",
    "Transcript:",
    "",
    transcript,
  ].join("\n");
}

function managerDashboardText(storage: Storage, chatId: number): string {
  const bindings = storage.listBindingsForChat(chatId);
  const actionable = storage.listActionableRunsForChat(chatId, 12);
  const workItems = storage.listWorkItemsForChat(chatId, { limit: 12 });
  const running = actionable.filter((item) => item.run.status === "running").length;
  const queued = actionable.filter((item) => item.run.status === "queued").length;
  const failed = actionable.filter((item) => item.run.status === "failed").length;

  return [
    "Topic dashboard",
    "",
    "Summary:",
    codeBlock(
      [
        `bound topics: ${bindings.length}`,
        `running: ${running}`,
        `queued: ${queued}`,
        `failed needing review: ${failed}`,
        `open work items: ${workItems.length}`,
      ].join("\n"),
    ),
    "Work items:",
    workItems.length > 0
      ? codeBlock(workItems.map((item) => formatWorkItemLine(storage, item)).join("\n"))
      : codeBlock("none"),
    "",
    "Active work:",
    actionable.length > 0
      ? codeBlock(actionable.map(({ binding, run }) => formatManagerRunLine(binding, run)).join("\n"))
      : codeBlock("none"),
    "",
    "Use /topics for all bindings and /todo for actionable runs.",
  ].join("\n");
}

function managerTopicsText(storage: Storage, chatId: number): string {
  const bindings = storage.listBindingsForChat(chatId);
  if (bindings.length === 0) {
    return "No bound topics in this chat yet. Use /create to create a new topic or /bind inside an existing topic.";
  }

  return [
    "Managed topics:",
    codeBlock(
      bindings
        .map((binding) => {
          const active = storage.getActiveRun(binding.id);
          const latest = storage.getLatestRun(binding.id);
          const runLabel = active
            ? `active #${active.id} ${active.status}`
            : latest
              ? `latest #${latest.id} ${latest.status}`
              : "no runs";
          return [
            `topic ${binding.messageThreadId}: ${topicDisplayName(binding)}`,
            `  status: ${binding.status}; ${runLabel}`,
            `  repo: ${binding.repoPath}`,
          ].join("\n");
        })
        .join("\n\n"),
    ),
  ].join("\n");
}

function managerTodoText(storage: Storage, chatId: number): string {
  const workItems = storage.listWorkItemsForChat(chatId, { limit: 30 });
  const actionable = storage.listActionableRunsForChat(chatId, 20);
  if (workItems.length === 0 && actionable.length === 0) {
    return [
      "Topic todo:",
      codeBlock("No open work items, queued runs, running runs, or failed runs found."),
    ].join("\n");
  }

  const grouped = [
    ["Running", actionable.filter((item) => item.run.status === "running")],
    ["Queued", actionable.filter((item) => item.run.status === "queued")],
    ["Needs review", actionable.filter((item) => item.run.status === "failed")],
  ] as const;

  return [
    "Topic todo:",
    workItems.length > 0
      ? ["", "Work items:", codeBlock(workItems.map((item) => formatWorkItemLine(storage, item)).join("\n"))].join("\n")
      : "",
    ...grouped.flatMap(([label, items]) =>
      items.length > 0
        ? [
            "",
            `${label}:`,
            codeBlock(items.map(({ binding, run }) => formatManagerRunLine(binding, run)).join("\n")),
          ]
        : [],
    ),
  ].join("\n");
}

function workItemsText(storage: Storage, chatId: number, includeClosed: boolean): string {
  const workItems = storage.listWorkItemsForChat(chatId, { includeClosed, limit: 50 });
  if (workItems.length === 0) {
    return includeClosed ? "No work items in this chat yet." : "No open work items in this chat yet.";
  }
  return [
    includeClosed ? "Work items:" : "Open work items:",
    codeBlock(workItems.map((item) => formatWorkItemLine(storage, item)).join("\n")),
  ].join("\n");
}

function formatWorkItemLine(storage: Storage, item: WorkItemRecord): string {
  const binding = item.bindingId ? storage.getBindingById(item.bindingId) : null;
  const target = binding ? topicDisplayName(binding) : "unassigned";
  const due = item.dueAt ? ` due:${item.dueAt}` : "";
  const evidence = item.evidence ? ` - ${oneLine(item.evidence, 70)}` : "";
  return `#${item.id} ${item.status.padEnd(11)} ${item.priority.padEnd(7)} ${target}${due} - ${oneLine(item.title, 90)}${evidence}`;
}

function formatWorkItemForBridge(storage: Storage, item: WorkItemRecord): Record<string, unknown> {
  const binding = item.bindingId ? storage.getBindingById(item.bindingId) : null;
  return {
    workItemId: item.id,
    status: item.status,
    priority: item.priority,
    title: item.title,
    detail: item.detail,
    evidence: item.evidence,
    dueAt: item.dueAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
    topicId: binding?.messageThreadId ?? null,
    topicName: binding ? topicDisplayName(binding) : null,
    repoPath: binding?.repoPath ?? null,
    lastRunId: item.lastRunId,
  };
}

function normalizeWorkItemStatus(value: string): WorkItemStatus | null {
  const normalized = value.trim().toLowerCase().replace(/-/g, "_");
  return normalized === "open" ||
    normalized === "in_progress" ||
    normalized === "blocked" ||
    normalized === "done" ||
    normalized === "canceled"
    ? normalized
    : null;
}

function formatManagerRunLine(binding: TopicBinding, run: RunRecord): string {
  return `#${run.id} ${run.status.padEnd(9)} ${topicDisplayName(binding)} - ${oneLine(run.prompt, 90)}`;
}

function topicDisplayName(binding: TopicBinding): string {
  return binding.topicName || path.basename(binding.repoPath) || `topic ${binding.messageThreadId}`;
}

function oneLine(value: string, maxLength: number): string {
  return truncateText(value.replace(/\s+/g, " ").trim(), maxLength);
}

async function modelLabel(config: AppConfig, binding: TopicBinding): Promise<string> {
  if (binding.model) {
    return `${providerLabel(binding.modelProvider)} / ${binding.model}${binding.modelServiceTier ? ` (${binding.modelServiceTier})` : ""} (topic)`;
  }
  if (binding.modelProvider === "xai") {
    return `${providerLabel(binding.modelProvider)} / (provider default)`;
  }
  if (binding.modelProvider === "claude") {
    return `${providerLabel(binding.modelProvider)} / (provider default)`;
  }
  return globalModelLabel(config, binding.repoPath, binding.reasoningEffort);
}

async function globalModelLabel(config: AppConfig, cwd?: string, reasoningEffort?: string | null): Promise<string> {
  if (config.defaultModelProvider === "xai" || config.defaultModelProvider === "claude") {
    return `${providerLabel(config.defaultModelProvider)} / (provider default)`;
  }
  try {
    const snapshot = await readCodexConfig(config.codexBin, cwd);
    if (reasoningEffort) snapshot.reasoningEffort = reasoningEffort;
    return `${providerLabel("openai")} / ${formatConfigModel(snapshot)}`;
  } catch {
    return `${providerLabel("openai")} / (Codex config default)`;
  }
}

function formatConfigModel(snapshot: CodexConfigSnapshot): string {
  const parts = [snapshot.model ?? "(Codex config default)"];
  if (snapshot.reasoningEffort) {
    parts.push(`effort=${snapshot.reasoningEffort}`);
  }
  if (snapshot.serviceTier) {
    parts.push(`tier=${snapshot.serviceTier}`);
  }
  return parts.join(" ");
}

async function readStatusText(config: AppConfig): Promise<string> {
  try {
    const usage = await readCodexUsage(config.codexBin);
    return [
      "Account:",
      codeBlock([formatRateLimits(usage.rateLimits), formatTokenUsage(usage.usage)].filter(Boolean).join("\n")),
    ].join("\n");
  } catch (error) {
    return `Account:\n${codeBlock(`unavailable: ${errorMessage(error)}`)}`;
  }
}

function formatThreadTokenUsage(tokenUsage: ThreadTokenUsageSnapshot | null): string {
  if (!tokenUsage) {
    return "unavailable until Codex reports token usage for this thread";
  }

  const totalTokens = tokenUsage.total.totalTokens;
  const contextWindow = tokenUsage.modelContextWindow;
  const lines = [
    contextWindow
      ? `used: ${formatNumber(totalTokens)} / ${formatNumber(contextWindow)} tokens (${formatPercent((totalTokens / contextWindow) * 100)})`
      : `used: ${formatNumber(totalTokens)} tokens`,
  ];

  if (contextWindow) {
    lines.push(`remaining: ${formatNumber(Math.max(0, contextWindow - totalTokens))} tokens`);
  }

  lines.push(
    `last turn: ${formatNumber(tokenUsage.last.totalTokens)} total, ${formatNumber(tokenUsage.last.inputTokens)} input, ${formatNumber(tokenUsage.last.outputTokens)} output`,
  );
  if (tokenUsage.last.reasoningOutputTokens > 0) {
    lines.push(`last reasoning output: ${formatNumber(tokenUsage.last.reasoningOutputTokens)}`);
  }
  if (tokenUsage.last.cachedInputTokens > 0) {
    lines.push(`last cached input: ${formatNumber(tokenUsage.last.cachedInputTokens)}`);
  }

  return lines.join("\n");
}

function formatRateLimits(response: any): string {
  const snapshot = response?.rateLimits ?? response?.rate_limits ?? response;
  if (!snapshot) {
    return "rate limits unavailable";
  }

  const lines = [
    snapshot.planType || snapshot.plan_type ? `plan: ${snapshot.planType ?? snapshot.plan_type}` : null,
    snapshot.limitName || snapshot.limit_name || snapshot.limitId || snapshot.limit_id
      ? `limit: ${snapshot.limitName ?? snapshot.limit_name ?? snapshot.limitId ?? snapshot.limit_id}`
      : null,
    snapshot.rateLimitReachedType || snapshot.rate_limit_reached_type
      ? `reached: ${snapshot.rateLimitReachedType ?? snapshot.rate_limit_reached_type}`
      : null,
    formatRateLimitWindow("primary", snapshot.primary),
    formatRateLimitWindow("secondary", snapshot.secondary),
    formatCredits(snapshot.credits),
    formatSpendLimit(snapshot.individualLimit ?? snapshot.individual_limit),
  ].filter(Boolean);

  return lines.length > 0 ? lines.join("\n") : "rate limits unavailable";
}

function formatRateLimitWindow(label: string, window: any): string | null {
  if (!window) {
    return null;
  }
  const used = typeof window.usedPercent === "number" ? window.usedPercent : window.used_percent;
  const duration = window.windowDurationMins ?? window.window_duration_mins;
  const resetsAt = typeof window.resetsAt === "number" ? window.resetsAt : window.resets_at;
  const parts = [`${label}: ${formatPercent(used)} used`];
  if (duration) {
    parts.push(`${duration}m window`);
  }
  if (resetsAt) {
    parts.push(`resets ${formatUnixSeconds(resetsAt)}`);
  }
  return parts.join(", ");
}

function formatCredits(credits: any): string | null {
  if (!credits) {
    return null;
  }
  if (credits.unlimited) {
    return "credits: unlimited";
  }
  if (credits.balance !== null && credits.balance !== undefined) {
    return `credits: ${credits.balance}`;
  }
  return typeof credits.hasCredits === "boolean" ? `credits: ${credits.hasCredits ? "available" : "none"}` : null;
}

function formatSpendLimit(limit: any): string | null {
  if (!limit) {
    return null;
  }
  const lines = [`spend remaining: ${formatPercent(limit.remainingPercent ?? limit.remaining_percent)}`];
  if (limit.resetsAt ?? limit.resets_at) {
    lines.push(`resets ${formatUnixSeconds(limit.resetsAt ?? limit.resets_at)}`);
  }
  return lines.join(", ");
}

function formatTokenUsage(response: any): string {
  const summary = response?.summary;
  if (!summary) {
    return "usage unavailable";
  }
  const lines = [
    `lifetime tokens: ${formatNumber(summary.lifetimeTokens ?? summary.lifetime_tokens)}`,
    summary.peakDailyTokens ?? summary.peak_daily_tokens
      ? `peak daily tokens: ${formatNumber(summary.peakDailyTokens ?? summary.peak_daily_tokens)}`
      : null,
    summary.currentStreakDays ?? summary.current_streak_days
      ? `current streak: ${formatNumber(summary.currentStreakDays ?? summary.current_streak_days)}d`
      : null,
  ].filter(Boolean);
  return lines.join("\n");
}

function formatPercent(value: unknown): string {
  return typeof value === "number" ? `${Math.round(value)}%` : "unknown";
}

function formatNumber(value: unknown): string {
  if (value === null || value === undefined) {
    return "unknown";
  }
  const numberValue = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isFinite(numberValue) ? new Intl.NumberFormat("en-US").format(numberValue) : String(value);
}

function formatUnixSeconds(value: unknown): string {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) {
    return "unknown";
  }
  return new Date(numberValue * 1000).toISOString();
}

function helpText(): string {
  return [
    "Codex over Telegram commands:",
    "",
    "/bind <absolute_repo_path> - bind this topic to a git repo",
    "/create <folder> - create a folder, topic, and binding",
    "/where - show repo, branch, mode, and git status",
    "/provider - show or set this topic's provider: openai, xai, or claude",
    "/models - list available models for this topic's provider",
    "/model - show or set this topic's model",
    "/reasoning [level|default] - show or set this topic's Codex reasoning effort",
    "/plan <prompt> - run one agent turn in plan mode",
    "/planon - enable plan mode for ordinary prompts in this topic",
    "/planoff - disable plan mode for ordinary prompts in this topic",
    "/mode read - use read-only Codex sandbox",
    "/mode write - allow Codex workspace edits",
    "/restrict on - force runs to stay inside this topic folder",
    "/restrict off - use the normal topic mode and global yolo setting",
    "/mention on - trigger ordinary prompts only when this bot is mentioned",
    "/mention off - trigger ordinary prompts normally",
    "/textonly on - hide command output and diffs in this topic",
    "/textonly off - show technical output normally",
    "/topic - rename this Telegram topic to the bound folder name",
    "/new - start a fresh agent thread with clean context",
    "/compact - compact this topic's Codex thread when using OpenAI",
    "/close - close the idle app-server connection, keeping conversation history",
    "/workspace - shared-group archival status; /workspace retry retries failed jobs",
    "/dashboard - show all topic activity",
    "/topics - list all bound topics",
    "/todo - show open work items plus running, queued, and failed runs",
    "/work - list open work items",
    "/work all - list open and closed work items",
    "/work_add <title> - create a work item for this topic",
    "/work_add <topic-id-or-name> <title> - create a work item for another topic",
    "/work_done <id> <evidence> - mark a work item done",
    "/work_blocked <id> <reason> - mark a work item blocked",
    "/work_cancel <id> <reason> - cancel a work item",
    "/status - show active task and context usage",
    "/stop - stop the active Codex process",
    "/diff - show diff summary and attach full diff when large",
    "/commit <message> - commit repo changes",
    "/push - push current HEAD to origin",
    "/unbind - remove this topic binding",
    "/ask <prompt> - send an agent prompt as a command",
    "/queue <prompt> - queue the next agent turn instead of steering the active run",
    "/queue_topic <topic-id-or-name> <prompt> - queue prompt for a worker topic",
    "/assign <topic-id-or-name> <prompt> - alias for /queue_topic",
    "/cron <5-field-cron> <prompt> - schedule a recurring prompt for this topic",
    "/cron <topic-id-or-name> <5-field-cron> <prompt> - schedule another topic",
    "/cron list - list scheduled prompts in this chat",
    "/cron off <id> - disable a scheduled prompt",
    "",
    "Any ordinary message in a bound topic is sent to the selected agent if Telegram privacy mode allows it. During an active OpenAI app-server run, ordinary messages steer the current turn. Use /queue to force a follow-up turn, or /ask when privacy mode is enabled.",
  ].join("\n");
}

export function telegramCommandMenu(): Array<{ command: string; description: string }> {
  return [
    { command: "bind", description: "Bind this topic to a folder" },
    { command: "create", description: "Create a folder and topic" },
    { command: "where", description: "Show this topic binding and status" },
    { command: "provider", description: "Set model provider" },
    { command: "models", description: "List available provider models" },
    { command: "model", description: "Show or set this topic model" },
    { command: "reasoning", description: "Show or set topic reasoning effort" },
    { command: "plan", description: "Run one turn in plan mode" },
    { command: "planon", description: "Enable topic plan mode" },
    { command: "planoff", description: "Disable topic plan mode" },
    { command: "mode", description: "Set read or write sandbox mode" },
    { command: "restrict", description: "Restrict runs to topic folder" },
    { command: "mention", description: "Require bot mentions for prompts" },
    { command: "textonly", description: "Hide technical output in this topic" },
    { command: "topic", description: "Rename this Telegram topic" },
    { command: "new", description: "Start a fresh agent thread" },
    { command: "close", description: "Close idle Codex connection, keep history" },
    { command: "workspace", description: "Shared workspace archive status or retry" },
    { command: "compact", description: "Compact OpenAI thread" },
    { command: "dashboard", description: "Show topic activity" },
    { command: "topics", description: "List managed topic bindings" },
    { command: "todo", description: "Show work items and run state" },
    { command: "work", description: "List work items" },
    { command: "work_add", description: "Create a work item" },
    { command: "work_done", description: "Mark work item done" },
    { command: "work_blocked", description: "Mark work item blocked" },
    { command: "work_cancel", description: "Cancel a work item" },
    { command: "status", description: "Show task and context usage" },
    { command: "stop", description: "Stop the active Codex process" },
    { command: "diff", description: "Show git diff summary" },
    { command: "commit", description: "Commit repo changes" },
    { command: "push", description: "Push current HEAD" },
    { command: "unbind", description: "Remove this topic binding" },
    { command: "ask", description: "Send an agent prompt as a command" },
    { command: "queue", description: "Queue the next agent turn" },
    { command: "queue_topic", description: "Queue a prompt for a worker topic" },
    { command: "assign", description: "Alias for /queue_topic" },
    { command: "cron", description: "Create or list scheduled prompts" },
  ];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const maybe = error as Error & { stderr?: string; stdout?: string };
    return [error.message, maybe.stderr, maybe.stdout].filter(Boolean).join("\n");
  }
  return String(error);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function resolveNewWorkspacePath(requestedFolder: string, allowedRoots: string[]): string {
  if (allowedRoots.length === 0) {
    throw new Error("ALLOWED_REPO_ROOTS must contain at least one root.");
  }

  const expanded = expandCreateWorkspacePath(requestedFolder);
  const repoPath = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(allowedRoots[0] ?? "", path.normalize(expanded));

  const insideAllowedRoot = allowedRoots.some((root) => {
    const relative = path.relative(root, repoPath);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (!insideAllowedRoot) {
    throw new Error(`Folder must stay inside allowed roots: ${allowedRoots.join(", ")}`);
  }

  return repoPath;
}

function expandCreateWorkspacePath(requestedFolder: string): string {
  if (requestedFolder === "~") {
    return os.homedir();
  }
  if (requestedFolder.startsWith("~/")) {
    return path.join(os.homedir(), requestedFolder.slice(2));
  }
  if (requestedFolder.startsWith("~")) {
    throw new Error("Only ~ and ~/ paths are supported; ~user expansion is not supported.");
  }

  const normalized = path.normalize(requestedFolder);
  if (normalized === "." || normalized.startsWith("..")) {
    throw new Error("Use a folder path inside an allowed root.");
  }

  return normalized;
}

async function ensureWorkspaceDirectory(repoPath: string): Promise<"created" | "existed"> {
  try {
    await mkdir(repoPath);
    return "created";
  } catch (error) {
    const maybeNodeError = error as NodeJS.ErrnoException;
    if (maybeNodeError.code !== "EEXIST") {
      throw error;
    }

    const existing = await stat(repoPath);
    if (!existing.isDirectory()) {
      throw new Error(`Path already exists and is not a directory: ${repoPath}`);
    }
    return "existed";
  }
}

function topicNameForPath(repoPath: string): string {
  const trimmedPath = repoPath.replace(/\/+$/, "");
  const folderName = trimmedPath.split("/").filter(Boolean).pop() ?? trimmedPath;
  return (folderName || repoPath).slice(0, 128);
}

async function renameForumTopicForBinding(
  ctx: Context,
  binding: TopicBinding,
  topicName: string,
): Promise<string | null> {
  if (binding.messageThreadId <= 0) {
    return null;
  }

  try {
    await ctx.api.editForumTopic(binding.chatId, binding.messageThreadId, { name: topicName });
    return `Topic renamed to: ${topicName}`;
  } catch (error) {
    logger.warn("failed to rename telegram topic", {
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      topicName,
      error: errorMessage(error),
    });
    return `Topic rename failed: ${errorMessage(error)}`;
  }
}
