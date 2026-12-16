/**
 * Telegram turn-building helpers
 * Zones: telegram inbound, pi agent prompt content, queue
 * Owns prompt-turn summary and content construction so queued Telegram turns are assembled consistently
 */

import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  appendTelegramAttachmentSection,
  appendTelegramListSection,
  buildTelegramReplyContextBlock,
  collectTelegramFileInfos,
  collectTelegramMessageIds,
  downloadTelegramMessageFiles,
  extractTelegramForwardContextText,
  extractTelegramMessagesPromptText,
  extractTelegramMessagesText,
  extractTelegramMessageText,
  formatTelegramHistoryText,
  guessMediaType,
  type DownloadedTelegramMessageFile,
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

function formatTelegramTurnPrefix(
  _message: TelegramTurnMessage,
  basePrefix = TELEGRAM_PREFIX,
): string {
  return basePrefix;
}

export { truncateTelegramQueueSummary };

export function formatTelegramTurnStatusSummary(
  rawText: string,
  files: DownloadedTelegramTurnFile[],
  handlerOutputs: string[] = [],
): string {
  const textSummary = truncateTelegramQueueSummary(rawText);
  if (textSummary) return textSummary;
  const handlerSummary = truncateTelegramQueueSummary(handlerOutputs.join(" "));
  if (handlerSummary) return handlerSummary;
  if (files.length === 1) {
    const fileName = basename(
      files[0]?.fileName || files[0]?.path || "attachment",
    );
    return `📎 ${truncateTelegramQueueSummary(fileName, 4, 32) || "attachment"}`;
  }
  if (files.length > 1) return `📎 ${files.length} attachments`;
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
}): string {
  const metadata = options.context.replace(/:\s+/g, ":");
  const from = metadata.match(/^from:(.+)$/)?.[1];
  let block = `[forward|${metadata}]${options.text ? ` ${options.text}` : ""}`;
  if (options.files.length === 0) return block;
  const dirs = [...new Set(options.files.map((file) => dirname(file.path)))];
  const sameDir = dirs.length === 1;
  const header = `[attachments${from ? `|from:${from}` : ""}]${
    sameDir ? ` ${dirs[0]}` : ""
  }`;
  const items = sameDir
    ? options.files.map((file) => `/${basename(file.path)}`)
    : options.files.map((file) => file.path);
  block += `\n\n${header}\n${items.map((item) => `- ${item}`).join("\n")}`;
  return block;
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
  prompt = appendTelegramAttachmentSection(prompt, displayFiles);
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

function splitTelegramPromptAttachmentSuffix(prompt: string): {
  promptWithoutAttachments: string;
  attachmentSuffix: string;
  attachmentFiles: DownloadedTelegramTurnFile[];
} {
  const marker = "\n\n[attachments]";
  const markerIndex = prompt.indexOf(marker);
  if (markerIndex === -1) {
    return {
      promptWithoutAttachments: prompt,
      attachmentSuffix: "",
      attachmentFiles: [],
    };
  }
  const promptWithoutAttachments = prompt.slice(0, markerIndex);
  const attachmentSuffix = prompt.slice(markerIndex);
  const attachmentLines: string[] = [];
  let readingAttachments = false;
  let attachmentDir: string | undefined;
  for (const line of attachmentSuffix.split("\n")) {
    const trimmed = line.trim();
    const attachmentMatch = trimmed.match(/^\[attachments\](?:\s+(.+))?$/);
    if (attachmentMatch) {
      readingAttachments = true;
      attachmentDir = attachmentMatch[1]?.trim();
      continue;
    }
    if (readingAttachments && /^\[[^\]]+\](?:\s+.*)?$/.test(trimmed)) break;
    if (readingAttachments) attachmentLines.push(line);
  }
  const attachmentFiles = attachmentLines
    .map((line) => line.match(/^- (.+)$/)?.[1]?.trim())
    .filter((path): path is string => !!path)
    .map((path) =>
      attachmentDir ? join(attachmentDir, path.replace(/^\/+/, "")) : path,
    )
    .map((path) => ({
      path,
      fileName: basename(path),
      isImage: false,
      kind: "document" as const,
    }));
  return { promptWithoutAttachments, attachmentSuffix, attachmentFiles };
}

function buildEditedTelegramPromptText(options: {
  existingPrompt: string;
  telegramPrefix: string;
  rawText: string;
}): { text: string; attachmentFiles: DownloadedTelegramTurnFile[] } {
  const { promptWithoutAttachments, attachmentSuffix, attachmentFiles } =
    splitTelegramPromptAttachmentSuffix(options.existingPrompt);
  const currentMessageMarker = "Current Telegram message:";
  const currentMessageIndex =
    promptWithoutAttachments.lastIndexOf(currentMessageMarker);
  if (currentMessageIndex !== -1) {
    const prefix = promptWithoutAttachments.slice(
      0,
      currentMessageIndex + currentMessageMarker.length,
    );
    const separator = options.rawText.length > 0 ? "\n" : "";
    return {
      text: `${prefix}${separator}${options.rawText}${attachmentSuffix}`,
      attachmentFiles,
    };
  }
  return {
    text: `${appendTelegramPromptText(
      options.telegramPrefix,
      options.rawText,
    )}${attachmentSuffix}`,
    attachmentFiles,
  };
}

/** Messages already folded into this prompt, read back from its own history block. */
function readTelegramFoldedHistory(turn: PendingTelegramTurn): string {
  const block = turn.content[0];
  if (block?.type !== "text") return "";
  const opening = `\n\n${TELEGRAM_FOLDED_HISTORY_HEADER}\n\n1. `;
  const start = block.text.indexOf(opening);
  const end = block.text.lastIndexOf("\n\nCurrent Telegram message:");
  return start === -1 || end <= start
    ? ""
    : block.text.slice(start + opening.length, end);
}

interface TelegramPrivatePromptEditMetadata {
  readonly telegramPrefix: string;
  readonly historyTurns: readonly Pick<PendingTelegramTurn, "historyText">[];
  readonly files: readonly DownloadedTelegramTurnFile[];
  readonly promptFiles?: readonly DownloadedTelegramTurnFile[];
  readonly displayFiles?: readonly DownloadedTelegramTurnFile[];
  readonly handlerOutputs?: readonly string[];
  readonly sourceContext?: string;
  readonly timeLine?: string | null;
  readonly voiceContext?: Record<string, string>;
  readonly voicePromptContribution?: string;
}

/**
 * Process-local edit template keyed on the turn's content array so queue metadata copies
 * preserve exact prefix/attachments/reply/quote framing without altering queue-handoff-v1 wire data.
 */
const privatePromptEditMetadata = new WeakMap<
  TelegramPromptContent[],
  TelegramPrivatePromptEditMetadata
>();

function formatTelegramTurnPromptWithContribution(
  options: Parameters<typeof buildTelegramTurnPrompt>[0],
  voicePromptContribution?: string,
): string {
  const base = buildTelegramTurnPrompt(options);
  const contribution = voicePromptContribution?.trim();
  return contribution ? `${base}\n\n${contribution}` : base;
}

export function updateTelegramPromptTurnText(options: {
  turn: PendingTelegramTurn;
  telegramPrefix: string;
  rawText: string;
  editedText?: string;
  statusText?: string;
}): PendingTelegramTurn {
  const metadata = privatePromptEditMetadata.get(options.turn.content);
  if (metadata) {
    const editedRawText = options.editedText ?? options.rawText;
    const displayFiles = [
      ...(metadata.displayFiles ?? metadata.promptFiles ?? metadata.files),
    ];
    const handlerOutputs = metadata.handlerOutputs
      ? [...metadata.handlerOutputs]
      : undefined;
    const nextText = formatTelegramTurnPromptWithContribution(
      {
        telegramPrefix: metadata.telegramPrefix,
        rawText: editedRawText,
        files: [...metadata.files],
        promptFiles: metadata.promptFiles
          ? [...metadata.promptFiles]
          : undefined,
        displayFiles,
        handlerOutputs,
        sourceContext: metadata.sourceContext,
        historyTurns: [...metadata.historyTurns],
        timeLine: metadata.timeLine,
        voiceContext: metadata.voiceContext,
      },
      metadata.voicePromptContribution,
    );
    const nextContent = options.turn.content.map((block, index) =>
      index === 0 && block.type === "text" ? { ...block, text: nextText } : block,
    );
    privatePromptEditMetadata.set(nextContent, metadata);
    return {
      ...options.turn,
      content: nextContent,
      historyText: [
        ...metadata.historyTurns.map((turn) => turn.historyText),
        appendTelegramSourceContext(
          formatTelegramHistoryText(
            editedRawText,
            displayFiles,
            handlerOutputs,
          ),
          metadata.sourceContext,
        ),
      ]
        .filter(Boolean)
        .join("\n\n"),
      statusSummary: formatTelegramTurnStatusSummary(
        options.statusText ?? editedRawText,
        displayFiles,
        handlerOutputs,
      ),
    };
  }
  let attachmentFiles: DownloadedTelegramTurnFile[] = [];
  let effectiveHistoryRawText = options.rawText;
  const nextContent = options.turn.content.map((block, index) => {
    if (index !== 0 || block.type !== "text") return block;
    const hasAttachmentSuffix = block.text.includes("\n\n[attachments]");
    const nextRawText =
      hasAttachmentSuffix && options.editedText !== undefined
        ? options.editedText
        : options.rawText;
    effectiveHistoryRawText = nextRawText;
    const updated = buildEditedTelegramPromptText({
      existingPrompt: block.text,
      telegramPrefix: options.telegramPrefix,
      rawText: nextRawText,
    });
    attachmentFiles = updated.attachmentFiles;
    return {
      ...block,
      text: updated.text,
    };
  });
  return {
    ...options.turn,
    content: nextContent,
    historyText: [
      readTelegramFoldedHistory(options.turn),
      formatTelegramHistoryText(effectiveHistoryRawText, attachmentFiles),
    ]
      .filter(Boolean)
      .join("\n\n"),
    statusSummary: formatTelegramTurnStatusSummary(
      options.statusText ?? effectiveHistoryRawText,
      attachmentFiles,
    ),
  };
}

export function updateQueuedTelegramPromptTurnText<
  TContext = unknown,
>(options: {
  items: TelegramQueueItem<TContext>[];
  sourceMessageId: number | undefined;
  source?: { chatId: number; threadId?: number; senderId?: number };
  pendingDispatch?: boolean;
  telegramPrefix: string;
  rawText: string;
  editedText?: string;
  statusText?: string;
}): { items: TelegramQueueItem<TContext>[]; changed: boolean } {
  if (options.sourceMessageId === undefined) {
    return { items: options.items, changed: false };
  }
  let changed = false;
  const items = options.items.map((item, index) => {
    const source = options.source;
    if (
      item.kind !== "prompt" || item.steerAttempted || (index === 0 && options.pendingDispatch) ||
      (source && (source.chatId !== item.chatId || source.threadId !== item.target?.threadId)) ||
      !item.sourceMessageIds.includes(options.sourceMessageId as number)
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
    changed = true;
    return updateTelegramPromptTurnText({
      turn: item,
      telegramPrefix: options.telegramPrefix,
      rawText: options.rawText,
      editedText: options.editedText,
      statusText: options.statusText,
    });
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
      const editedText = extractTelegramMessagesText([message]);
      const rawText = group ? deps.getGroupEditText?.(message) : extractTelegramMessagesPromptText([message]);
      // Removing the mention is not a cancellation; only addressed edits revise an accepted group request.
      if (rawText === undefined) return false;
      const { changed, items } = updateQueuedTelegramPromptTurnText({
        items: deps.getQueuedItems(),
        sourceMessageId: message.message_id,
        telegramPrefix: TELEGRAM_PREFIX,
        source: message.chat && { chatId: message.chat.id, threadId: message.message_thread_id, senderId: message.from?.id },
        pendingDispatch: deps.hasPendingDispatch?.(),
        rawText,
        ...(group ? {} : { editedText }),
        statusText: editedText,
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
  historyTurns?: PendingTelegramTurn[];
  queueOrder: number;
  rawText: string;
  statusText?: string;
  files: DownloadedTelegramTurnFile[];
  promptFiles?: DownloadedTelegramTurnFile[];
  displayFiles?: DownloadedTelegramTurnFile[];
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
> extends DownloadTelegramMessageFilesDeps {
  allocateQueueOrder: () => number;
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
  deps: TelegramPromptTurnRuntimeBuilderDeps<TContext>,
): (
  messages: TMessage[],
  ctx?: TContext,
) => Promise<TelegramPreparedPromptTurn> {
  return async (messages, ctx) => {
    const rawText = extractTelegramMessagesText(messages);
    const firstMessage = messages[0];
    const assertCurrent = firstMessage && deps.assertExecutionCurrent
      ? () => deps.assertExecutionCurrent?.(firstMessage)
      : undefined;
    assertCurrent?.();
    const replyResultsByKey = new Map<
      number | object,
      {
        files: DownloadedTelegramTurnFile[];
        outputs?: string[];
      }
    >();
    const seenReplyFileIds = new Set<string>();
    const seenReplyBlocks = new Set<string>();
    const replyContextBlocks: string[] = [];
    for (const message of messages) {
      let replyFiles: DownloadedTelegramTurnFile[] = [];
      let replyOutputs: string[] | undefined;
      if (message.reply_to_message) {
        const replyKey: number | object =
          typeof message.reply_to_message.message_id === "number" &&
          Number.isSafeInteger(message.reply_to_message.message_id) &&
          message.reply_to_message.message_id > 0
            ? message.reply_to_message.message_id
            : message.reply_to_message;
        const cached = replyResultsByKey.get(replyKey);
        if (cached) {
          replyFiles = cached.files;
          replyOutputs = cached.outputs;
        } else {
          const infos = collectTelegramFileInfos([
            message.reply_to_message as typeof message,
          ]).filter((file) => {
            if (seenReplyFileIds.has(file.file_id)) return false;
            seenReplyFileIds.add(file.file_id);
            return true;
          });
          const downloaded: DownloadedTelegramTurnFile[] = [];
          for (const file of infos) {
            downloaded.push({
              path: await deps.downloadFile(
                file.file_id,
                file.fileName,
                file.source,
              ),
              fileName: file.fileName,
              isImage: file.isImage,
              mimeType: file.mimeType,
              kind: file.kind,
            });
          }
          if (firstMessage) deps.assertExecutionCurrent?.(firstMessage);
          const processedReply =
            deps.processAttachments && downloaded.length > 0
              ? await deps.processAttachments(
                  downloaded,
                  "",
                  ctx as TContext,
                  assertCurrent,
                )
              : undefined;
          if (firstMessage) deps.assertExecutionCurrent?.(firstMessage);
          replyFiles = processedReply?.promptFiles ?? downloaded;
          replyOutputs = processedReply?.handlerOutputs;
          replyResultsByKey.set(replyKey, {
            files: replyFiles,
            outputs: replyOutputs,
          });
        }
      }
      const block = buildTelegramReplyContextBlock(
        message,
        replyFiles,
        replyOutputs,
      );
      if (block && !seenReplyBlocks.has(block)) {
        seenReplyBlocks.add(block);
        replyContextBlocks.push(block);
      }
    }
    const replyContext = replyContextBlocks.join("\n\n");
    const forwardEntries = messages.flatMap((message) => {
      const context = extractTelegramForwardContextText(
        message,
        deps.getAllowedUserId?.(),
      );
      return context
        ? [
            {
              context,
              text: extractTelegramMessageText(message),
              message,
              fileNames: new Set(
                collectTelegramFileInfos([message]).map(
                  (file) => file.fileName,
                ),
              ),
            },
          ]
        : [];
    });
    const files = await downloadTelegramMessageFiles(messages, {
      downloadFile: deps.downloadFile,
    });
    if (firstMessage) deps.assertExecutionCurrent?.(firstMessage);
    const processed = deps.processAttachments
      ? await deps.processAttachments(files, rawText, ctx as TContext, assertCurrent)
      : { rawText, promptFiles: files };
    if (firstMessage) deps.assertExecutionCurrent?.(firstMessage);
    const sourceBlocks: string[] = [];
    let promptRawText = processed.rawText;
    const forwardedFilePaths = new Set<string>();
    const getForwardFiles = (entry: (typeof forwardEntries)[number]) => {
      const sourcePaths = new Set(files.filter((file) => entry.fileNames.has(file.fileName)).map((file) => file.path));
      return (processed.promptFiles ?? files).filter((file) => {
        if (!entry.fileNames.has(file.fileName) &&
            !sourcePaths.has(file.derivedFromPath ?? file.path)) return false;
        forwardedFilePaths.add(file.path);
        return true;
      });
    };
    if (forwardEntries.length === 1 && messages.length === 1) {
      const [forward] = forwardEntries;
      sourceBlocks.push(
        buildTelegramForwardContextBlock({
          context: forward!.context,
          text: processed.rawText,
          files: getForwardFiles(forward!),
        }),
      );
      promptRawText = "";
    } else if (forwardEntries.length > 0 && processed.rawText === rawText) {
      const forwardedMessages = new Set(
        forwardEntries.map((entry) => entry.message),
      );
      promptRawText = messages
        .filter((message) => !forwardedMessages.has(message))
        .map(extractTelegramMessageText)
        .filter(Boolean)
        .join("\n\n");
      sourceBlocks.push(
        ...forwardEntries.map((entry) =>
          buildTelegramForwardContextBlock({
            context: entry.context,
            text: entry.text,
            files: getForwardFiles(entry),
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
          }),
        ),
      );
    }
    if (replyContext) sourceBlocks.push(replyContext);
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
      sourceContext,
      statusText: processed.rawText,
      files,
      promptFiles: processed.promptFiles,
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
      if (firstMessage) deps.assertExecutionCurrent?.(firstMessage);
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
  const telegramPrefix = formatTelegramTurnPrefix(
    firstMessage,
    options.telegramPrefix,
  );
  const voiceContext = getTelegramVoicePromptContext(
    voiceReplyMode,
    hasVoiceFile,
  );
  const content: TelegramPromptContent[] = [
    {
      type: "text",
      text: formatTelegramTurnPromptWithContribution(
        {
          telegramPrefix,
          rawText: options.rawText,
          files: options.files,
          promptFiles: options.promptFiles,
          displayFiles: options.displayFiles,
          handlerOutputs: options.handlerOutputs,
          sourceContext: options.sourceContext,
          historyTurns: options.historyTurns,
          timeLine: options.timeLine,
          voiceContext,
        },
        options.voicePromptContribution,
      ),
    },
    ...images,
  ];
  privatePromptEditMetadata.set(content, {
    telegramPrefix,
    historyTurns: [...(options.historyTurns ?? [])],
    files: [...options.files],
    promptFiles: options.promptFiles ? [...options.promptFiles] : undefined,
    displayFiles: options.displayFiles ? [...options.displayFiles] : undefined,
    handlerOutputs: options.handlerOutputs
      ? [...options.handlerOutputs]
      : undefined,
    sourceContext: options.sourceContext,
    timeLine: options.timeLine,
    voiceContext,
    voicePromptContribution: options.voicePromptContribution?.trim() || undefined,
  });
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
    queueOrder: options.queueOrder,
    queueLane: "default",
    laneOrder: options.queueOrder,
    queuedAttachments: [],
    content,
    // Folded messages stay part of this turn's history, so a later fold keeps them.
    historyText: [
      ...(options.historyTurns ?? []).map((turn) => turn.historyText),
      appendTelegramSourceContext(
        formatTelegramHistoryText(
          options.rawText,
          options.displayFiles ?? options.promptFiles ?? options.files,
          options.handlerOutputs,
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
