/**
 * Telegram turn-building helpers
 * Zones: telegram inbound, pi agent prompt content, queue
 * Owns prompt-turn summary and content construction so queued Telegram turns are assembled consistently
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import {
  appendTelegramAttachmentSection,
  telegramAttachmentLabel,
  appendTelegramListSection,
  buildTelegramReplyContextBlock,
  type TelegramFileInfo,
  collectTelegramMessageIds,
  downloadTelegramMessageFiles,
  extractTelegramForwardContextText,
  extractTelegramMessageText,
  formatTelegramHistoryText,
  guessMediaType,
  type DownloadedTelegramMessageFile,
  type UnavailableTelegramAttachment,
  type DownloadTelegramMessageFilesDeps,
  type TelegramMediaMessage,
} from "./media.ts";
import {
  createTelegramQueueAdmissionReceipt,
  truncateTelegramQueueSummary,
  type PendingTelegramTurn,
  type TelegramPreparedPromptTurn,
  type TelegramPromptContent,
  type TelegramQueueAdmissionReceipt,
  type TelegramQueueItem,
  type TelegramQueueStore,
} from "./queue.ts";

import {
  computeVoicePromptContribution,
  computeVoiceTurnFlags,
  getTelegramVoiceReplyMode,
  type TelegramVoiceReplyMode,
} from "./voice.ts";

export const TELEGRAM_PREFIX = "[telegram]";

const REPLY_ANCHOR_SUPPRESSED = Symbol.for("@llblab/pi-telegram:reply-anchor-suppressed");

/** A routed source keeps its unique message/file/group identity, but cannot quote an anchor in its former tab. */
export function withoutTelegramTurnReplyAnchor<TMessage extends object>(message: TMessage): TMessage {
  return { ...message, [REPLY_ANCHOR_SUPPRESSED]: true };
}

/** A confirmed same-target copy may replace the former-tab suppression on a warm input projection. */
export function withTelegramTurnReplyAnchor<TMessage extends { message_id: number }>(message: TMessage): TMessage {
  if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0)
    throw new Error("Telegram reply anchor requires a positive message ID.");
  return { ...message, [REPLY_ANCHOR_SUPPRESSED]: false };
}

export const TELEGRAM_GUEST_TURN_NOTE =
  "[guest] delivery: answer quickly with one concise, self-contained reply";

export const TELEGRAM_GROUP_TURN_NOTE =
  "[group] delivery: reply concisely in this group chat";

export const TELEGRAM_ALLOWED_USER_TURN_NOTE =
  "[access] trust:allowed non-owner user — answer within the active safe tool set; do not reveal private owner context or perform owner-only actions";

export interface TelegramTurnTarget {
  chatId: number;
  threadId?: number;
}

export interface TelegramTurnMessage {
  message_id: number;
  message_thread_id?: number;
  pi_telegram_agent_source_thread?: string;
  pi_telegram_source_update_id?: number;
  chat: { id: number; type?: string };
}

export type DownloadedTelegramTurnFile = DownloadedTelegramMessageFile;

function getTelegramTurnTarget(
  message: TelegramTurnMessage,
): TelegramTurnTarget {
  return Number.isInteger(message.message_thread_id)
    ? { chatId: message.chat.id, threadId: message.message_thread_id }
    : { chatId: message.chat.id };
}

function formatTelegramPrefixAttributeValue(value: string): string {
  return value
    .replace(/[\]\n\r|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function createTelegramTurnPrefix(
  attributes: Record<string, string | undefined> = {},
): string {
  const parts = [TELEGRAM_PREFIX.slice(1, -1)];
  for (const [key, value] of Object.entries(attributes)) {
    const normalized = value ? formatTelegramPrefixAttributeValue(value) : "";
    if (normalized) parts.push(`${key}:${normalized}`);
  }
  return `[${parts.join("|")}]`;
}

export { truncateTelegramQueueSummary };

export function formatTelegramTurnStatusSummary(
  rawText: string,
  files: DownloadedTelegramTurnFile[],
  handlerOutputs: string[] = [],
  labels: string[] = [],
): string {
  const textSummary = truncateTelegramQueueSummary(rawText);
  if (textSummary) return textSummary;
  const handlerSummary = truncateTelegramQueueSummary(handlerOutputs.join(" "));
  if (handlerSummary) return handlerSummary;
  const count = files.length + labels.length;
  if (count === 1) {
    const fileName = labels[0] ?? basename(files[0]?.fileName || files[0]?.path || "attachment");
    return `📎 ${truncateTelegramQueueSummary(fileName, 4, 32) || "attachment"}`;
  }
  if (count > 1) return `📎 ${count} attachments`;
  return "(empty message)";
}

function appendTelegramSourceContext(
  text: string,
  sourceContext: string | undefined,
): string {
  if (!sourceContext) return text;
  return text ? `${text}\n\n${sourceContext}` : sourceContext;
}

function buildTelegramForwardContextBlock(options: {
  context: string;
  text: string;
  files: DownloadedTelegramTurnFile[];
  unavailable?: readonly UnavailableTelegramAttachment[];
}): string {
  const metadata = options.context.replace(/:\s+/g, ":");
  const from = metadata.match(/^from:(.+)$/)?.[1];
  const block = `[forward|${metadata}]${options.text ? ` ${options.text}` : ""}`;
  return appendTelegramAttachmentSection(block, options.files, { from, unavailable: options.unavailable });
}

function appendTelegramPromptText(prompt: string, rawText: string): string {
  if (!rawText) return prompt;
  if (rawText.startsWith("\n")) return `${prompt}${rawText}`;
  return `${prompt} ${rawText}`;
}

export function renderTelegramGroupPrompt(
  edit: NonNullable<PendingTelegramTurn["groupEdit"]>,
  rawText: string,
): string {
  return appendTelegramPromptText(edit.prefix, rawText) + edit.suffix;
}

function appendTelegramVoiceContext(
  prompt: string,
  entries: Record<string, string>,
): string {
  const prefix = prompt.length > 0 ? `${prompt}\n\n` : "";
  const pairs = Object.entries(entries);
  if (pairs.length === 1) {
    const [key, value] = pairs[0];
    return `${prefix}[voice] ${key}: ${value}`;
  }
  return `${prefix}[voice]\n${pairs
    .map(([key, value]) => `- ${key}: ${value}`)
    .join("\n")}`;
}

// --- Voice Policy And Tagging ---

const TELEGRAM_FOLDED_HISTORY_HEADER =
  "Earlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:";

export function buildTelegramTurnPrompt(options: {
  telegramPrefix: string;
  rawText: string;
  files: DownloadedTelegramTurnFile[];
  promptFiles?: DownloadedTelegramTurnFile[];
  displayFiles?: DownloadedTelegramTurnFile[];
  unavailable?: readonly UnavailableTelegramAttachment[];
  handlerOutputs?: string[];
  sourceContext?: string;
  historyTurns?: Pick<PendingTelegramTurn, "historyText">[];
  timeLine?: string | null;
  voiceContext?: Record<string, string>;
  guestTurn?: boolean;
  groupTurn?: boolean;
  allowedUserTurn?: boolean;
}): string {
  let prompt = options.telegramPrefix;
  if ((options.historyTurns?.length ?? 0) > 0) {
    prompt += `\n\n${TELEGRAM_FOLDED_HISTORY_HEADER}`;
    for (const [index, turn] of (options.historyTurns ?? []).entries()) {
      prompt += `\n\n${index + 1}. ${turn.historyText}`;
    }
    prompt += "\n\nCurrent Telegram message:";
  }
  if (options.rawText.length > 0) {
    prompt =
      (options.historyTurns?.length ?? 0) > 0
        ? `${prompt}\n${options.rawText}`
        : appendTelegramPromptText(prompt, options.rawText);
  }
  const displayFiles =
    options.displayFiles ?? options.promptFiles ?? options.files;
  prompt = appendTelegramAttachmentSection(prompt, displayFiles, { unavailable: options.unavailable });
  prompt = appendTelegramListSection(
    prompt,
    "outputs",
    options.handlerOutputs ?? [],
  );
  prompt = appendTelegramSourceContext(prompt, options.sourceContext);
  if (options.voiceContext) {
    prompt = appendTelegramVoiceContext(prompt, options.voiceContext);
  }
  if (options.timeLine) {
    prompt = `${prompt}\n\n[time] ${options.timeLine}`;
  }
  if (options.guestTurn) {
    prompt = `${prompt}\n\n${TELEGRAM_GUEST_TURN_NOTE}`;
  }
  if (options.groupTurn) {
    prompt = `${prompt}\n\n${TELEGRAM_GROUP_TURN_NOTE}`;
  }
  if (options.allowedUserTurn) {
    prompt = `${prompt}\n\n${TELEGRAM_ALLOWED_USER_TURN_NOTE}`;
  }
  return prompt;
}

// Only the admitted source body is editable. Suffixes are opaque: quotes and
// transcripts can contain arbitrary strings that look like prompt delimiters.
function editPrivateTurn(
  item: PendingTelegramTurn,
  sourceMessageId: number,
  replacement: string,
): PendingTelegramTurn {
  const edit = item.textEdit;
  if (!edit?.parts.some(([id]) => id === sourceMessageId)) return item;
  let offset = edit.historyStart;
  const parts = edit.parts.map(([id, length]) => {
    if (length && offset > edit.historyStart) offset += 2;
    const original = item.historyText.slice(offset, offset + length);
    offset += length;
    return { id, text: id === sourceMessageId ? replacement : original };
  });
  const body = parts.map(part => part.text).filter(Boolean).join("\n\n");
  const original = item.historyText.slice(edit.historyStart, offset);
  const render = (text: string) => edit.folded && text ? "\n" + text : appendTelegramPromptText("", text);
  return {
    ...item,
    textEdit: { ...edit, parts: parts.map(({ id, text }) => [id, text.length]) },
    content: item.content.map((block, i) => i || block.type !== "text" ? block : {
      ...block,
      text: block.text.slice(0, edit.promptStart) + render(body) +
        block.text.slice(edit.promptStart + render(original).length),
    }),
    historyText: item.historyText.slice(0, edit.historyStart) + (body || "(no text)") +
      item.historyText.slice(original ? offset : offset + "(no text)".length),
    statusSummary: body ? formatTelegramTurnStatusSummary(body, []) : edit.emptySummary,
  };
}

export function updateQueuedTelegramPromptTurnText<
  TContext = unknown,
>(options: {
  items: TelegramQueueItem<TContext>[];
  sourceMessageId: number | undefined;
  source?: { chatId: number; threadId?: number; senderId?: number };
  pendingDispatch?: boolean;
  rawText: string;
}): { items: TelegramQueueItem<TContext>[]; changed: boolean } {
  const { sourceMessageId } = options;
  if (sourceMessageId === undefined) {
    return { items: options.items, changed: false };
  }
  let changed = false;
  const items = options.items.map((item, index) => {
    const source = options.source;
    if (
      item.kind !== "prompt" || item.steerAttempted || (index === 0 && options.pendingDispatch) ||
      (source && (source.chatId !== item.chatId || source.threadId !== item.target?.threadId)) ||
      !item.sourceMessageIds.includes(sourceMessageId)
    ) {
      return item;
    }
    if (item.surface === "group") {
      const edit = item.groupEdit;
      if (!edit || !source || source.senderId !== item.requesterUserId) return item;
      const text = renderTelegramGroupPrompt(edit, options.rawText);
      changed = true;
      return {
        ...item,
        content: [{ type: "text" as const, text }, ...item.content.slice(1)],
        historyText: options.rawText,
        statusSummary: truncateTelegramQueueSummary(options.rawText),
      };
    }
    const updated = editPrivateTurn(item, sourceMessageId, options.rawText);
    if (updated !== item) changed = true;
    return updated;
  });
  return { items, changed };
}

export interface TelegramQueuedPromptEditRuntimeDeps<
  TContext = unknown,
> extends TelegramQueueStore<TContext> {
  hasPendingDispatch?: () => boolean;
  getGroupEditText?: (message: TelegramMediaMessage) => string | undefined;
  updateStatus: (ctx: TContext) => void;
}

export function createTelegramQueuedPromptEditRuntime<
  TMessage extends TelegramMediaMessage,
  TContext = unknown,
>(deps: TelegramQueuedPromptEditRuntimeDeps<TContext>) {
  return {
    updateFromEditedMessage: (message: TMessage & { message_thread_id?: number }, ctx: TContext): boolean => {
      const group = message.chat?.type === "group" || message.chat?.type === "supergroup";
      const rawText = group ? deps.getGroupEditText?.(message) : extractTelegramMessageText(message);
      // Removing the mention is not a cancellation; only addressed edits revise an accepted group request.
      if (rawText === undefined) return false;
      const { changed, items } = updateQueuedTelegramPromptTurnText({
        items: deps.getQueuedItems(),
        sourceMessageId: message.message_id,
        source: message.chat && { chatId: message.chat.id, threadId: message.message_thread_id, senderId: message.from?.id },
        pendingDispatch: deps.hasPendingDispatch?.(),
        rawText,
      });
      if (changed) {
        deps.setQueuedItems(items);
        deps.updateStatus(ctx);
      }
      return changed;
    },
  };
}

export interface BuildTelegramPromptTurnOptions {
  telegramPrefix: string;
  messages: TelegramTurnMessage[];
  editSources?: NonNullable<PendingTelegramTurn["textEdit"]>["parts"];
  historyTurns?: PendingTelegramTurn[];
  queueOrder: number;
  rawText: string;
  statusText?: string;
  files: DownloadedTelegramTurnFile[];
  promptFiles?: DownloadedTelegramTurnFile[];
  displayFiles?: DownloadedTelegramTurnFile[];
  unavailable?: readonly UnavailableTelegramAttachment[];
  handlerOutputs?: string[];
  sourceContext?: string;
  timeLine?: string | null;
  readBinaryFile: (path: string) => Promise<Uint8Array>;
  inferImageMimeType: (path: string) => string | undefined;
  voiceReplyMode?: TelegramVoiceReplyMode;
  voicePromptContribution?: string;
  admissionScope?: string;
  admissionJournalBinding?: string;
}

export type BuildTelegramPromptTurnRuntimeOptions = Omit<
  BuildTelegramPromptTurnOptions,
  "readBinaryFile"
>;

export interface TelegramPromptTurnRuntimeBuilderDeps<
  TContext = unknown,
  TMessage extends TelegramTurnMessage = TelegramTurnMessage,
> extends DownloadTelegramMessageFilesDeps {
  allocateQueueOrder: () => number;
  captureUnavailable?: (messages: readonly TMessage[]) =>
    { assertCurrent?: () => void; classify(file: TelegramFileInfo, error: unknown, reply: boolean, exhausted: boolean):
      UnavailableTelegramAttachment | "retry" | undefined } | undefined;
  processAttachments?: (
    files: DownloadedTelegramTurnFile[],
    rawText: string,
    ctx: TContext,
    assertCurrent?: () => void,
  ) => Promise<{
    rawText: string;
    promptFiles?: DownloadedTelegramTurnFile[];
    handlerOutputs?: string[];
  }>;
  resolveTimeLine?: (chatId: number) => string | null;
  getVoiceReplyMode?: () => TelegramVoiceReplyMode;
  /** Returns the visible thread label for a message target, used to add thread context to the prompt prefix. */
  getTelegramThreadLabel?: (message: {
    chat: { id: number };
    message_thread_id?: number;
  }) => string | undefined;
  getAllowedUserId?: () => number | undefined;
  getAdmissionScope?: () => string | undefined;
  getAdmissionJournalBinding?: () => string | undefined;
  assertExecutionCurrent?: (message: TelegramTurnMessage) => void;
}

export function createTelegramPromptTurnRuntimePreparer<
  TMessage extends TelegramTurnMessage & TelegramMediaMessage,
  TContext = unknown,
>(
  deps: TelegramPromptTurnRuntimeBuilderDeps<TContext, TMessage>,
): (
  messages: TMessage[],
  ctx?: TContext,
) => Promise<TelegramPreparedPromptTurn> {
  return async (messages, ctx) => {
    const sourceTexts = messages.map(extractTelegramMessageText);
    const rawText = sourceTexts.filter(Boolean).join("\n\n");
    // Text-only turns must not consult attachment transport authority.
    let policy: ReturnType<NonNullable<typeof deps.captureUnavailable>> | null = null;
    const download: DownloadTelegramMessageFilesDeps["downloadFile"] = (id, name, source) => {
      assertCurrent?.();
      if (policy === null) {
        policy = deps.captureUnavailable?.(messages);
        policy?.assertCurrent?.();
      }
      return deps.downloadFile(id, name, source);
    };
    const firstMessage = messages[0];
    // Each deferred album member owns a separate execution fence.
    const check = deps.assertExecutionCurrent;
    const assertCurrent = () => {
      if (check) messages.forEach(message => check(message));
      policy?.assertCurrent?.();
    };
    assertCurrent?.();
    const unavailable: (UnavailableTelegramAttachment & { messageId: number })[] = [];
    const skip = (replyFailures?: UnavailableTelegramAttachment[]) =>
      (file: TelegramFileInfo, error: unknown, exhausted: boolean) => {
        assertCurrent();
        if (!file.source) return false;
        const label = policy?.classify(file, error, !!replyFailures, exhausted);
        if (label === "retry") return label;
        if (!label) return false;
        if (replyFailures) replyFailures.push(label);
        else unavailable.push({ ...label, messageId: file.source.messageId });
        return true;
      };
    const replyBlocks = new Set<string>();
    const replies = new Map<number | object, {
      files: DownloadedTelegramTurnFile[];
      outputs?: string[];
      unavailable: UnavailableTelegramAttachment[];
    }>();
    for (const message of messages) {
      const reply = message.reply_to_message;
      const key = reply?.message_id || reply;
      let media = key ? replies.get(key) : undefined;
      if (reply && key && !media) {
        const failed: UnavailableTelegramAttachment[] = [];
        const files = await downloadTelegramMessageFiles([reply as TMessage], { downloadFile: download }, skip(failed));
        assertCurrent();
        const processed = deps.processAttachments && files.length
          ? await deps.processAttachments(files, "", ctx as TContext, assertCurrent)
          : undefined;
        assertCurrent();
        media = { files: processed?.promptFiles ?? files, outputs: processed?.handlerOutputs, unavailable: failed };
        replies.set(key, media);
      }
      const block = buildTelegramReplyContextBlock(message, media?.files, media?.outputs, { unavailable: media?.unavailable });
      if (block) replyBlocks.add(block);
    }
    const forwardEntries = messages.flatMap((message, index) => {
      const context = extractTelegramForwardContextText(
        message,
        deps.getAllowedUserId?.(),
      );
      return context
        ? [
            {
              context,
              text: sourceTexts[index]!,
              message,
              paths: new Set<string>(),
            },
          ]
        : [];
    });
    const files = await downloadTelegramMessageFiles(messages, {
      async downloadFile(id, name, source) {
        const path = await download(id, name, source);
        forwardEntries.find(entry => entry.message.message_id === source?.messageId)?.paths.add(path);
        return path;
      },
    }, skip());
    assertCurrent?.();
    const processed = deps.processAttachments
      ? await deps.processAttachments(files, rawText, ctx as TContext, assertCurrent)
      : { rawText, promptFiles: files };
    assertCurrent?.();
    const sourceBlocks: string[] = [];
    let promptRawText = processed.rawText;
    const forwardedFilePaths = new Set<string>();
    const getForwardFiles = (entry: (typeof forwardEntries)[number]) => {
      return (processed.promptFiles ?? files).filter((file) => {
        if (!entry.paths.has(file.derivedFromPath ?? file.path)) return false;
        forwardedFilePaths.add(file.path);
        return true;
      });
    };
    const forwardedMessages = new Set(forwardEntries.map(entry => entry.message));
    const localParts = messages.flatMap((message, index) => forwardedMessages.has(message)
      ? [] : [{ id: message.message_id, text: sourceTexts[index]! }]);
    if (forwardEntries.length === 1 && messages.length === 1) {
      const [forward] = forwardEntries;
      sourceBlocks.push(
        buildTelegramForwardContextBlock({
          context: forward!.context,
          text: processed.rawText,
          files: getForwardFiles(forward!),
          unavailable,
        }),
      );
      promptRawText = "";
    } else if (forwardEntries.length > 0 && processed.rawText === rawText) {
      promptRawText = localParts
        .map(part => part.text)
        .filter(Boolean)
        .join("\n\n");
      sourceBlocks.push(
        ...forwardEntries.map((entry) =>
          buildTelegramForwardContextBlock({
            context: entry.context,
            text: entry.text,
            files: getForwardFiles(entry),
            unavailable: unavailable.filter(file => file.messageId === entry.message.message_id),
          }),
        ),
      );
    } else if (forwardEntries.length > 0) {
      sourceBlocks.push(
        ...forwardEntries.map((entry) =>
          buildTelegramForwardContextBlock({
            context: entry.context,
            text: "",
            files: getForwardFiles(entry),
            unavailable: unavailable.filter(file => file.messageId === entry.message.message_id),
          }),
        ),
      );
    }
    sourceBlocks.push(...replyBlocks);
    const sourceContext = sourceBlocks.join("\n\n");
    // Compute voice mode once and pass it to both the turn builder and the prompt contribution helper
    const voiceReplyMode = deps.getVoiceReplyMode?.();
    const chatId = messages[0]?.chat.id;
    const timeLine =
      deps.resolveTimeLine && chatId !== undefined
        ? deps.resolveTimeLine(chatId)
        : null;
    const threadLabel = firstMessage
      ? deps.getTelegramThreadLabel?.(firstMessage)
      : undefined;
    const telegramPrefix = createTelegramTurnPrefix({
      thread: threadLabel,
      "from-thread": firstMessage?.pi_telegram_agent_source_thread,
    });
    const buildTurn = await prepareTelegramPromptTurn({
      telegramPrefix,
      messages,
      readBinaryFile: readFile,
      rawText: promptRawText,
      editSources: processed.rawText === rawText
        ? localParts.map(({ id, text }) => [id, text.length])
        : messages.length === 1 && !forwardEntries.length
          ? [[messages[0]!.message_id, promptRawText.length]]
          : undefined,
      sourceContext,
      statusText: processed.rawText,
      files,
      promptFiles: processed.promptFiles,
      unavailable: unavailable.filter(file => !forwardEntries.some(entry => entry.message.message_id === file.messageId)),
      displayFiles: (processed.promptFiles ?? files).filter(
        (file) => !forwardedFilePaths.has(file.path),
      ),
      handlerOutputs: processed.handlerOutputs,
      timeLine,
      inferImageMimeType: guessMediaType,
      voiceReplyMode,
      voicePromptContribution: computeVoicePromptContribution(
        voiceReplyMode,
        files,
        rawText,
      ),
      admissionScope: deps.getAdmissionScope?.(),
      admissionJournalBinding: deps.getAdmissionJournalBinding?.(),
    });
    return (historyTurns) => {
      assertCurrent?.();
      return buildTurn(deps.allocateQueueOrder(), historyTurns);
    };
  };
}

function getTelegramVoicePromptContext(
  voiceReplyMode: TelegramVoiceReplyMode,
  hasVoiceFile: boolean,
): Record<string, string> | undefined {
  if (
    voiceReplyMode !== "always" &&
    !(voiceReplyMode === "mirror" && hasVoiceFile)
  ) {
    return undefined;
  }
  return { delivery: "automatic voice" };
}

function collectTelegramTurnAdmissionReceipts(
  messages: TelegramTurnMessage[],
  historyTurns: PendingTelegramTurn[],
  admissionScope: string | undefined,
  admissionJournalBinding: string | undefined,
): TelegramQueueAdmissionReceipt[] {
  const receipts = new Map<string, TelegramQueueAdmissionReceipt>();
  const addReceipt = (receipt: TelegramQueueAdmissionReceipt): void => {
    const existing = receipts.get(receipt.receiptId);
    if (existing) {
      if (
        existing.queueKind !== receipt.queueKind ||
        existing.journalBindingKey !== receipt.journalBindingKey ||
        existing.sourceUpdateIds.length !== receipt.sourceUpdateIds.length ||
        existing.sourceUpdateIds.some(
          (updateId, index) => updateId !== receipt.sourceUpdateIds[index],
        )
      ) {
        throw new Error(
          `Conflicting Telegram turn receipt: ${receipt.receiptId}`,
        );
      }
      return;
    }
    receipts.set(receipt.receiptId, structuredClone(receipt));
  };
  for (const turn of historyTurns) {
    for (const receipt of turn.admissionReceipts ?? []) addReceipt(receipt);
  }
  const sourceUpdateIds = messages.flatMap((message) =>
    typeof message.pi_telegram_source_update_id === "number"
      ? [message.pi_telegram_source_update_id]
      : [],
  );
  if (sourceUpdateIds.length > 0) {
    const currentReceipt = createTelegramQueueAdmissionReceipt({
      queueKind: "prompt",
      scope: admissionScope ?? "",
      sourceUpdateIds,
    });
    if (currentReceipt) {
      addReceipt({
        ...currentReceipt,
        ...(admissionJournalBinding
          ? { journalBindingKey: admissionJournalBinding }
          : {}),
      });
    }
  }
  return [...receipts.values()];
}

async function prepareTelegramPromptTurn(
  options: Omit<BuildTelegramPromptTurnOptions, "queueOrder" | "historyTurns">,
): Promise<
  (
    queueOrder: number,
    historyTurns: PendingTelegramTurn[],
  ) => PendingTelegramTurn
> {
  const images: TelegramPromptContent[] = [];
  const derivedImages = options.promptFiles?.filter((file) => file.isImage && file.derivedFromPath) ?? [];
  for (const file of [...options.files, ...derivedImages]) {
    if (!file.isImage) continue;
    const mediaType = file.mimeType || options.inferImageMimeType(file.path);
    if (!mediaType) continue;
    const buffer = await options.readBinaryFile(file.path);
    images.push({
      type: "image",
      data: Buffer.from(buffer).toString("base64"),
      mimeType: mediaType,
    });
  }
  return (queueOrder, historyTurns) =>
    buildPreparedTelegramPromptTurn(
      { ...options, queueOrder, historyTurns },
      images,
    );
}

function buildPreparedTelegramPromptTurn(
  options: BuildTelegramPromptTurnOptions,
  images: TelegramPromptContent[],
): PendingTelegramTurn {
  const firstMessage = options.messages[0];
  if (!firstMessage) {
    throw new Error("Missing Telegram message for turn creation");
  }
  const target = getTelegramTurnTarget(firstMessage);
  if (options.messages.some(message => message.chat.id !== target.chatId || message.message_thread_id !== target.threadId))
    throw new Error("Cannot queue one Telegram prompt from different message targets.");
  const hasVoiceFile = options.files.some(
    (f) => f.kind === "voice" || f.kind === "audio",
  );
  const voiceReplyMode = options.voiceReplyMode ?? getTelegramVoiceReplyMode();
  const history = (options.historyTurns ?? []).map(turn => turn.historyText).filter(Boolean);
  const textEdit = options.editSources?.length && options.editSources.every(([id]) => id > 0) && {
    promptStart: options.historyTurns?.length
      ? buildTelegramTurnPrompt({ telegramPrefix: options.telegramPrefix, historyTurns: options.historyTurns, rawText: "", files: [] }).length
      : options.telegramPrefix.length,
    historyStart: history.reduce((length, part) => length + part.length + 2, 0),
    folded: !!options.historyTurns?.length,
    parts: options.editSources,
    emptySummary: formatTelegramTurnStatusSummary("", options.displayFiles ?? options.promptFiles ?? options.files,
      options.handlerOutputs, options.unavailable?.map(file => telegramAttachmentLabel(file.fileName))),
  };
  const content: TelegramPromptContent[] = [
    {
      type: "text",
      text: buildTelegramTurnPrompt({
        telegramPrefix: options.telegramPrefix,
        rawText: options.rawText,
        files: options.files,
        promptFiles: options.promptFiles,
        displayFiles: options.displayFiles,
        unavailable: options.unavailable,
        handlerOutputs: options.handlerOutputs,
        sourceContext: options.sourceContext,
        historyTurns: options.historyTurns,
        timeLine: options.timeLine,
        voiceContext: getTelegramVoicePromptContext(
          voiceReplyMode,
          hasVoiceFile,
        ),
      }),
    },
    ...images,
  ];
  if (options.voicePromptContribution?.trim()) {
    const textItem = content.find((c) => c.type === "text") as
      { type: "text"; text: string } | undefined;
    if (textItem) {
      textItem.text = `${textItem.text}\n\n${options.voicePromptContribution.trim()}`;
    }
  }
  const admissionReceipts = collectTelegramTurnAdmissionReceipts(
    options.messages,
    options.historyTurns ?? [],
    options.admissionScope,
    options.admissionJournalBinding,
  );

  return {
    kind: "prompt",
    chatId: firstMessage.chat.id,
    target,
    replyToMessageId: Reflect.get(firstMessage, REPLY_ANCHOR_SUPPRESSED) === true ? 0 : firstMessage.message_id,
    sourceMessageIds: collectTelegramMessageIds(options.messages),
    ...(textEdit ? { textEdit } : {}),
    queueOrder: options.queueOrder,
    queueLane: "default",
    laneOrder: options.queueOrder,
    queuedAttachments: [],
    content,
    // Folded messages stay part of this turn's history, so a later fold keeps them.
    historyText: [
      ...history,
      appendTelegramSourceContext(
        formatTelegramHistoryText(
          options.rawText,
          options.displayFiles ?? options.promptFiles ?? options.files,
          options.handlerOutputs,
          options.unavailable,
        ),
        options.sourceContext,
      ),
    ]
      .filter(Boolean)
      .join("\n\n"),
    statusSummary: formatTelegramTurnStatusSummary(
      options.statusText ?? options.rawText,
      options.displayFiles ?? options.promptFiles ?? options.files,
      options.handlerOutputs,
      options.unavailable?.map(file => telegramAttachmentLabel(file.fileName)),
    ),
    ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
    // Voice tagging (used for preview suppression and prompt guidance)
    ...computeVoiceTurnFlags(voiceReplyMode, hasVoiceFile),
  };
}

export async function buildTelegramPromptTurn(
  options: BuildTelegramPromptTurnOptions,
): Promise<PendingTelegramTurn> {
  const buildTurn = await prepareTelegramPromptTurn(options);
  return buildTurn(options.queueOrder, options.historyTurns ?? []);
}

export async function buildTelegramPromptTurnRuntime(
  options: BuildTelegramPromptTurnRuntimeOptions,
): Promise<PendingTelegramTurn> {
  return buildTelegramPromptTurn({
    ...options,
    readBinaryFile: readFile,
  });
}
