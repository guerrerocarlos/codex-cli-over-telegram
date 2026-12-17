import type { Bot } from "grammy";
import type { Storage } from "./storage.js";
import type { WorkspaceMessage } from "./groupWorkspace.js";

export function hasWorkspaceAudio(message: WorkspaceMessage): boolean {
  return message.files.some(file => file.kind === "voice" || file.kind === "audio");
}

// Plain text avoids interpreting transcript content as Telegram markup. Keep Unicode
// code points intact and stay below Telegram's limit even for astral characters.
export function workspaceFeedbackParts(text: string): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < chars.length; i += 1900) parts.push(chars.slice(i, i + 1900).join(""));
  return parts;
}

export async function updateWorkspaceFeedback(
  bot: Bot, storage: Storage, chatId: number, message: WorkspaceMessage, text: string,
): Promise<void> {
  if (!hasWorkspaceAudio(message)) return;
  let locks = feedbackLocks.get(storage);
  if (!locks) { locks = new Map(); feedbackLocks.set(storage, locks); }
  const key = `${chatId}:${message.updateId}`;
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => writeFeedback(bot, storage, chatId, message, text));
  locks.set(key, current);
  try { await current; }
  finally { if (locks.get(key) === current) locks.delete(key); }
}

const feedbackLocks = new WeakMap<Storage, Map<string, Promise<void>>>();

async function writeFeedback(
  bot: Bot, storage: Storage, chatId: number, message: WorkspaceMessage, text: string,
): Promise<void> {
  const ids = storage.workspaceFeedbackIds(chatId, message.updateId);
  const parts = workspaceFeedbackParts(text);
  for (const [index, part] of parts.entries()) {
    if (ids[index]) {
      try { await bot.api.editMessageText(chatId, ids[index]!, part); }
      catch (error) {
        if (!String((error as { description?: string }).description ?? error).includes("message is not modified")) throw error;
      }
    } else {
      const sent = await bot.api.sendMessage(chatId, part, {
        ...(message.topicId > 0 ? { message_thread_id: message.topicId } : {}),
        reply_parameters: { message_id: message.messageId, allow_sending_without_reply: true },
        disable_notification: true,
      });
      ids.push(sent.message_id);
      storage.saveWorkspaceFeedbackIds(chatId, message.updateId, ids);
    }
  }
}
