/**
 * Telegram media and text extraction helpers
 * Zones: telegram inbound, media groups, filesystem paths
 * Normalizes inbound Telegram messages into reusable file, text, id, history, and media-group metadata
 */

import { basename, dirname } from "node:path";

import * as Machine from "./machine.ts";

export const TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS = 1200;
const TELEGRAM_REPLY_CONTEXT_MAX_LENGTH = 4096;

export interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
}

export type TelegramVideo = TelegramDocument;
export type TelegramAudio = TelegramDocument;
export type TelegramAnimation = TelegramDocument;

export interface TelegramVoice {
  file_id: string;
  mime_type?: string;
}

export interface TelegramVideoNote {
  file_id: string;
}

export interface TelegramRichMessage {
  blocks?: unknown[];
}

export interface TelegramMessageUser {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramOriginChat {
  title?: string;
  username?: string;
  id?: number;
}

export interface TelegramMessageForwardOrigin {
  type?: string;
  sender_user?: TelegramMessageUser;
  sender_user_name?: string;
  sender_chat?: TelegramOriginChat;
  chat?: TelegramOriginChat;
  author_signature?: string;
}

export interface TelegramTextQuote {
  text?: string;
  entities?: unknown[];
  rich_texts?: unknown[];
  position?: number;
  is_manual?: boolean;
}

export interface TelegramExternalReplyInfo {
  origin?: TelegramMessageForwardOrigin;
  chat?: TelegramOriginChat;
  message_id?: number;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  audio?: TelegramAudio;
  voice?: TelegramVoice;
  animation?: TelegramAnimation;
  sticker?: TelegramSticker;
  poll?: { question?: string };
  location?: unknown;
  contact?: unknown;
  venue?: { title?: string };
  checklist?: { title?: string };
  story?: unknown;
}

export interface TelegramReplyToMessage {
  message_id?: number;
  from?: TelegramMessageUser;
  text?: string;
  caption?: string;
  rich_message?: TelegramRichMessage;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  audio?: TelegramAudio;
  voice?: TelegramVoice;
  animation?: TelegramAnimation;
  sticker?: TelegramSticker;
}

export interface TelegramSticker {
  file_id: string;
  emoji?: string;
  is_video?: boolean;
  is_animated?: boolean;
}

export interface TelegramMediaMessage {
  message_id: number;
  chat?: { id: number; type?: string; username?: string };
  from?: TelegramMessageUser;
  forward_origin?: TelegramMessageForwardOrigin;
  forward_from?: TelegramMessageUser;
  forward_sender_name?: string;
  text?: string;
  caption?: string;
  rich_message?: TelegramRichMessage;
  reply_to_message?: TelegramReplyToMessage;
  external_reply?: TelegramExternalReplyInfo;
  quote?: TelegramTextQuote;
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  audio?: TelegramAudio;
  voice?: TelegramVoice;
  animation?: TelegramAnimation;
  sticker?: TelegramSticker;
}

// A chooser selects a prompt destination, not a command. Album membership already
// proves that restriction; only standalone copies need a separate durable marker.
export const TELEGRAM_REROUTED_FILE_FIELD = "pi_telegram_rerouted_file";
// Symbols survive local message spreads but not the raw handler's structured clone.
const forwardedAlbum = Symbol("telegram.forwarded-album");
const reroutedFile = Symbol("telegram.rerouted-file");

export function bindTelegramReroutedFile<T extends object>(message: T) {
  return { ...message, [reroutedFile]: true };
}

export function isTelegramReroutedMedia(message: object): boolean {
  return reroutedFile in message || forwardedAlbum in message;
}

export function bindTelegramForwardedAlbum<T extends object>(message: T, ids: unknown) {
  if (!("media_group_id" in message) ||
      typeof message.media_group_id !== "string" || !message.media_group_id.trim() ||
      !Array.isArray(ids) || ids.length < 2 || ids.length > 10 ||
      !ids.every((id, i) => Number.isSafeInteger(id) && id > (i ? ids[i - 1] : 0)) ||
      !("message_id" in message) || !ids.includes(message.message_id))
    throw new Error("Invalid Telegram forwarded album membership.");
  return { ...message, [forwardedAlbum]: Object.freeze<number[]>([...ids]) };
}

export interface TelegramMediaGroupMessage {
  readonly [forwardedAlbum]?: readonly number[];
  message_id: number;
  chat: { id: number };
  message_thread_id?: number;
  media_group_id?: string;
}

export interface TelegramMediaGroupController<
  TMessage extends TelegramMediaGroupMessage,
  TContext = unknown,
> {
  queueMessage: (options: {
    message: TMessage;
    context?: TContext;
    dispatchMessages: (
      messages: TMessage[],
      ctx?: TContext,
    ) => unknown | Promise<unknown>;
  }) => boolean;
  removeMessages: (messageIds: number[]) => number;
  flushMessage: (messageId: number) => Promise<boolean>;
  suspend: () => void;
  resume: (context: TContext) => void;
  clear: () => void;
}

export interface TelegramMediaGroupDispatchRuntimeDeps<
  TMessage extends TelegramMediaGroupMessage,
  TContext,
> {
  mediaGroups: TelegramMediaGroupController<TMessage, TContext>;
  dispatchMessages: (messages: TMessage[], ctx: TContext) => Promise<void>;
  onDeferredMessage?: (message: TMessage) => void;
}

export interface TelegramMediaGroupDispatchRuntime<
  TMessage extends TelegramMediaGroupMessage,
  TContext,
> {
  handleMessage: (message: TMessage, ctx: TContext) => Promise<void>;
}

export interface TelegramMediaGroupControllerOptions {
  debounceMs?: number;
  setTimer?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export type TelegramAttachmentKind =
  "photo" | "document" | "video" | "audio" | "voice" | "animation" | "sticker";

/** @internal Metadata only: no receiver, source-custody, actual-byte or download grant. */
export interface TelegramAttachmentRequestCandidate {
  readonly messageId: number;
  readonly kind: TelegramAttachmentKind;
  readonly fileId: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly reportedBytes?: number;
}
const ATTACHMENT_MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;

function attachmentString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !!value.trim() && value.isWellFormed() &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}

/** @internal Shared bounded producer metadata; never a receiver, actual-byte or file-use grant. */
export function normalizeTelegramAttachmentRequestConstraints(constraints: {
  readonly accept: readonly string[]; readonly maxBytes: number;
}): { readonly accept: readonly string[]; readonly maxBytes: number } {
  const maxBytes = constraints?.maxBytes, accept = constraints?.accept;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 20_971_520 ||
    !Array.isArray(accept) || accept.length < 1 || accept.length > 16) throw new TypeError("Invalid attachment preflight constraints.");
  const filters = Array.from({ length: accept.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(accept, String(index));
    const filter: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
    if (!attachmentString(filter, 128)) throw new TypeError("Invalid attachment MIME filter.");
    const mime = filter.trim().toLowerCase();
    if (mime !== "*/*" && !ATTACHMENT_MIME.test(mime) &&
      !(mime.endsWith("/*") && ATTACHMENT_MIME.test(`${mime.slice(0, -1)}x`))) throw new TypeError("Invalid attachment MIME filter.");
    return mime;
  });
  if (new Set(filters).size !== filters.length) throw new TypeError("Duplicate attachment MIME filter.");
  return Object.freeze({ accept: Object.freeze(filters), maxBytes });
}

/** Where an inbound attachment came from; the download layer turns it into a scoped file name. */
export interface TelegramAttachmentSource {
  kind: string;
  messageId: number;
  index?: number;
  /** Sender-chosen file name, kept as a trailing readable segment. */
  userFileName?: string;
  chat?: { id: number; type?: string; username?: string };
  /** Explicit source scope, e.g. a Guest Mode peer whose message IDs are not the bot chat's. */
  scope?: string;
}

export interface TelegramFileInfo {
  file_id: string;
  fileName: string;
  /** Present only when the sender chose the name. */
  userFileName?: string;
  /** Position inside a rich message. */
  index?: number;
  source?: TelegramAttachmentSource;
  mimeType?: string;
  kind: TelegramAttachmentKind;
  isImage: boolean;
}

export interface DownloadedTelegramFile {
  path: string;
  fileName?: string;
  isImage?: boolean;
  mimeType?: string;
  kind?: TelegramAttachmentKind;
}

export interface DownloadedTelegramMessageFile {
  path: string;
  fileName: string;
  isImage: boolean;
  mimeType?: string;
  kind?: TelegramAttachmentKind;
  derivedFromPath?: string;
}

export interface DownloadTelegramMessageFilesDeps {
  downloadFile: (
    fileId: string,
    fileName: string,
    source?: TelegramAttachmentSource,
  ) => Promise<string>;
}

function guessExtensionFromMime(
  mimeType: string | undefined,
  fallback: string,
): string {
  if (!mimeType) return fallback;
  const normalized = mimeType.toLowerCase();
  if (normalized === "image/jpeg") return ".jpg";
  if (normalized === "image/png") return ".png";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/gif") return ".gif";
  if (normalized === "audio/ogg") return ".ogg";
  if (normalized === "audio/mpeg") return ".mp3";
  if (normalized === "audio/wav") return ".wav";
  if (normalized === "video/mp4") return ".mp4";
  if (normalized === "application/pdf") return ".pdf";
  return fallback;
}

export function guessMediaType(path: string): string | undefined {
  const normalized = path.toLowerCase();
  if (normalized.endsWith(".jpg") || normalized.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (normalized.endsWith(".png")) return "image/png";
  if (normalized.endsWith(".webp")) return "image/webp";
  if (normalized.endsWith(".gif")) return "image/gif";
  return undefined;
}

function isImageMimeType(mimeType: string | undefined): boolean {
  return mimeType?.toLowerCase().startsWith("image/") ?? false;
}

function getObjectField(value: unknown, field: string): unknown {
  if (typeof value !== "object" || value === null || !(field in value)) {
    return undefined;
  }
  return Reflect.get(value, field);
}

function joinRichTextParts(parts: string[], separator = ""): string {
  return parts.filter(Boolean).join(separator).trim();
}

function extractTelegramRichText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    // Inline arrays may have significant whitespace even at nested boundaries.
    return value.map(extractTelegramRichText).join("");
  }
  if (typeof value !== "object" || value === null) return "";
  const text = getObjectField(value, "text");
  if (text !== undefined) return extractTelegramRichText(text);
  const expression = getObjectField(value, "expression");
  if (typeof expression === "string") return expression;
  const alternativeText = getObjectField(value, "alternative_text");
  if (typeof alternativeText === "string") return alternativeText;
  return "";
}

function extractTelegramRichBlockText(block: unknown): string {
  if (typeof block !== "object" || block === null) return "";
  const directText = extractTelegramRichText(block);
  const credit = extractTelegramRichText(getObjectField(block, "credit"));
  if (directText) return credit ? `${directText}\n${credit}` : directText;
  const summary = extractTelegramRichText(getObjectField(block, "summary"));
  const nestedBlocks = extractTelegramRichMessageBlocksText(
    getObjectField(block, "blocks"),
  );
  const items = getObjectField(block, "items");
  const itemText = Array.isArray(items)
    ? items
        .map((item) => {
          const label = getObjectField(item, "label");
          const body = extractTelegramRichMessageBlocksText(
            getObjectField(item, "blocks"),
          );
          return typeof label === "string" && body ? `${label} ${body}` : body;
        })
        .filter(Boolean)
        .join("\n")
    : "";
  const cells = getObjectField(block, "cells");
  const cellText = Array.isArray(cells)
    ? cells
        .map((row) =>
          Array.isArray(row)
            ? row
                .map((cell) =>
                  extractTelegramRichText(getObjectField(cell, "text")),
                )
                .filter(Boolean)
                .join(" | ")
            : "",
        )
        .filter(Boolean)
        .join("\n")
    : "";
  const caption = extractTelegramRichText(getObjectField(block, "caption"));
  return joinRichTextParts(
    [summary, nestedBlocks, itemText, cellText, caption, credit],
    "\n",
  );
}

function extractTelegramRichMessageBlocksText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return joinRichTextParts(blocks.map(extractTelegramRichBlockText), "\n\n");
}

function extractTelegramRichMessageText(
  richMessage: TelegramRichMessage | undefined,
): string {
  return extractTelegramRichMessageBlocksText(richMessage?.blocks);
}

export function extractTelegramMessageText(
  message: Pick<TelegramMediaMessage, "rich_message" | "text" | "caption">,
): string {
  return (
    extractTelegramRichMessageText(message.rich_message) ||
    message.text ||
    message.caption ||
    ""
  ).trim();
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function truncateTelegramReplyContextText(text: string): string {
  if (text.length <= TELEGRAM_REPLY_CONTEXT_MAX_LENGTH) return text;
  return `${sliceUtf16Safe(text, TELEGRAM_REPLY_CONTEXT_MAX_LENGTH).trimEnd()}…`;
}

function formatTelegramMediaSummaryLabel(
  value: unknown,
  maxLength = 120,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .replace(/[\[\]\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxLength) return normalized;
  return `${sliceUtf16Safe(normalized, maxLength).trimEnd()}…`;
}

function isSyntheticForumTopicReply(reply: TelegramReplyToMessage): boolean {
  const record = reply as Record<string, unknown>;
  return (
    record.forum_topic_created !== undefined ||
    record.forum_topic_closed !== undefined ||
    record.forum_topic_reopened !== undefined
  );
}

/** An explicit selection travels as text, never as an old Thread's anchor or file source. */
export function stripCrossTabTelegramReplyContext<TMessage extends object>(
  message: TMessage,
): TMessage {
  const { reply_to_message: reply, external_reply: external, quote } =
    message as Partial<TelegramMediaMessage>;
  if (external) return { ...message, reply_to_message: undefined };
  const selected = quote?.is_manual === true && extractTelegramQuoteText(quote);
  return {
    ...message,
    reply_to_message: undefined,
    quote: selected ? quote : undefined,
    ...(selected && reply?.from
      ? { external_reply: { origin: { type: "user", sender_user: reply.from } } }
      : {}),
  };
}

function formatTelegramContextAttributeValue(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .replace(/[\]\n\r|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized || undefined;
}

/** A human-readable label without the numeric identity used by access commands. */
export function formatTelegramUserLabel(user: TelegramMessageUser): string | undefined {
  if (typeof user.username === "string" && user.username.trim()) {
    return `@${user.username.trim().replace(/^@/u, "")}`;
  }
  return [user.first_name, user.last_name]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map(part => part.trim())
    .join(" ") || undefined;
}

export function formatTelegramSenderLabel(user: TelegramMessageUser | undefined): string | undefined {
  if (!user) return undefined;
  return formatTelegramUserLabel(user) ?? (typeof user.id === "number" ? String(user.id) : undefined);
}

function formatTelegramUser(
  user: TelegramMessageUser | undefined,
): string | undefined {
  if (!user) return undefined;
  if (user.username) return user.username;
  if (typeof user.id === "number") return String(user.id);
  const name = [user.first_name, user.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  return name || undefined;
}

function formatTelegramOriginChat(
  chat: TelegramOriginChat | undefined,
  preferTitle = false,
): string | undefined {
  if (!chat) return undefined;
  if (typeof chat.username === "string" && chat.username.trim()) {
    return chat.username.trim();
  }
  if (preferTitle && typeof chat.title === "string" && chat.title.trim()) {
    return chat.title.trim();
  }
  if (typeof chat.id === "number") return String(chat.id);
  if (typeof chat.title === "string" && chat.title.trim()) {
    return chat.title.trim();
  }
  return undefined;
}

function formatTelegramOriginIdentifier(
  origin: TelegramMessageForwardOrigin | undefined,
  options?: {
    fallbackUser?: TelegramMessageUser;
    fallbackSenderName?: string;
    preferChatTitle?: boolean;
    formatUser?: (user: TelegramMessageUser | undefined) => string | undefined;
  },
): string | undefined {
  const formatUser = options?.formatUser ?? formatTelegramUser;
  const user = origin?.sender_user ?? options?.fallbackUser;
  const formattedUser = formatUser(user);
  if (formattedUser) return formattedUser;
  const chat = formatTelegramOriginChat(
    origin?.sender_chat ?? origin?.chat,
    options?.preferChatTitle,
  );
  if (chat) return chat;
  const senderName =
    origin?.sender_user_name?.trim() || options?.fallbackSenderName?.trim();
  if (senderName) return senderName;
  return origin?.author_signature?.trim() || undefined;
}

function formatTelegramForwardOriginIdentifier(
  message: TelegramMediaMessage,
): string | undefined {
  return formatTelegramOriginIdentifier(message.forward_origin, {
    fallbackUser: message.forward_from,
    fallbackSenderName: message.forward_sender_name,
  });
}

export function formatTelegramExternalReplyOrigin(
  externalReply: TelegramExternalReplyInfo | undefined,
  options?: {
    formatUser?: (user: TelegramMessageUser | undefined) => string | undefined;
  },
): { from?: string; chat?: string } {
  if (!externalReply) return {};
  const origin = externalReply.origin;
  const originFrom = formatTelegramContextAttributeValue(
    formatTelegramOriginIdentifier(origin, {
      preferChatTitle: true,
      formatUser: options?.formatUser,
    }),
  );
  const originChat = origin?.sender_chat ?? origin?.chat;
  const containerChat = externalReply.chat;
  const originChatLabel = formatTelegramContextAttributeValue(
    formatTelegramOriginChat(originChat, true),
  );
  const containerLabel = formatTelegramContextAttributeValue(
    formatTelegramOriginChat(containerChat, true),
  );
  if (!originFrom) {
    return containerLabel ? { from: containerLabel } : {};
  }
  const sameChat =
    originChat !== undefined &&
    containerChat !== undefined &&
    (typeof originChat.id === "number" && typeof containerChat.id === "number"
      ? originChat.id === containerChat.id
      : originChatLabel !== undefined &&
        containerLabel !== undefined &&
        originChatLabel.toLowerCase() === containerLabel.toLowerCase());
  return {
    from: originFrom,
    ...(containerLabel && !sameChat ? { chat: containerLabel } : {}),
  };
}

export function extractTelegramForwardContextText(
  message: TelegramMediaMessage,
  allowedUserId?: number,
): string {
  const originUser =
    message.forward_origin?.sender_user ?? message.forward_from;
  const isOwnerOrigin =
    typeof allowedUserId === "number" && originUser?.id === allowedUserId;
  const origin = formatTelegramForwardOriginIdentifier(message);
  if (!origin || isOwnerOrigin) return "";
  return `from: ${origin}`;
}

export function extractTelegramQuoteText(
  quote: TelegramTextQuote | undefined,
): string {
  if (!quote) return "";
  // Top-level Rich texts are separate selections (paragraphs, cells, etc.).
  // Position is approximate; the excerpt itself is authoritative.
  const rich = Array.isArray(quote.rich_texts)
    ? quote.rich_texts.map(extractTelegramRichText).join("\n")
    : "";
  const text = rich || (typeof quote.text === "string" ? quote.text : "");
  return quote.is_manual === true ? text : truncateTelegramReplyContextText(text.trim());
}

function extractTelegramReplyContextText(message: TelegramMediaMessage): string {
  const { quote, reply_to_message: reply } = message;
  const selection = extractTelegramQuoteText(quote);
  if (selection && quote?.is_manual === true) return selection;
  const original = reply && extractTelegramMessageText(reply);
  return original ? truncateTelegramReplyContextText(original) : selection;
}

function summarizeTelegramExternalReplyMedia(
  externalReply: TelegramExternalReplyInfo | undefined,
): string {
  if (!externalReply) return "";
  const labels: string[] = [];
  if (Array.isArray(externalReply.photo) && externalReply.photo.length > 0) {
    labels.push("[photo]");
  }
  if (externalReply.voice) labels.push("[voice]");
  if (externalReply.video_note) labels.push("[video_note]");
  if (externalReply.video) labels.push("[video]");
  if (externalReply.audio) labels.push("[audio]");
  if (externalReply.animation) {
    labels.push("[animation]");
  } else if (externalReply.document) {
    const fileName = formatTelegramMediaSummaryLabel(
      externalReply.document.file_name,
    );
    labels.push(fileName ? `[document: ${fileName}]` : "[document]");
  }
  if (externalReply.sticker) {
    const emoji = formatTelegramMediaSummaryLabel(
      externalReply.sticker.emoji,
      16,
    );
    labels.push(emoji ? `[sticker ${emoji}]` : "[sticker]");
  }
  if (externalReply.poll) {
    const question = formatTelegramMediaSummaryLabel(
      externalReply.poll.question,
    );
    labels.push(question ? `[poll: ${question}]` : "[poll]");
  }
  if (externalReply.checklist) {
    const title = formatTelegramMediaSummaryLabel(
      externalReply.checklist.title,
    );
    labels.push(title ? `[checklist: ${title}]` : "[checklist]");
  }
  if (externalReply.venue) {
    const title = formatTelegramMediaSummaryLabel(externalReply.venue.title);
    labels.push(title ? `[venue: ${title}]` : "[venue]");
  } else if (externalReply.location) {
    labels.push("[location]");
  }
  if (externalReply.contact) labels.push("[contact]");
  if (externalReply.story) labels.push("[story]");
  return labels.join(" ");
}

export function buildTelegramReplyContextBlock(
  message: TelegramMediaMessage,
  replyFiles: Pick<DownloadedTelegramFile, "path">[] = [],
  replyOutputs: readonly string[] = [],
  options?: {
    formatUser?: (user: TelegramMessageUser | undefined) => string | undefined;
    includeEmptyReplyHeader?: boolean;
    unavailable?: readonly UnavailableTelegramAttachment[];
  },
): string {
  const formatUser = options?.formatUser ?? formatTelegramUser;
  const externalOrigin =
    !message.reply_to_message && message.external_reply
      ? formatTelegramExternalReplyOrigin(message.external_reply, {
          formatUser,
        })
      : undefined;
  const from = message.reply_to_message
    ? formatTelegramContextAttributeValue(
        formatUser(message.reply_to_message.from),
      )
    : externalOrigin?.from;
  const text = extractTelegramReplyContextText(message);
  const media = !message.reply_to_message && summarizeTelegramExternalReplyMedia(message.external_reply);
  const attributionOnly = externalOrigin?.from ||
    (options?.includeEmptyReplyHeader && message.reply_to_message &&
      !isSyntheticForumTopicReply(message.reply_to_message));
  if (!text && !media && !attributionOnly && !replyFiles.length &&
      !options?.unavailable?.length && !replyOutputs.length) return "";

  const chat = externalOrigin?.chat;
  const header = `[reply${from ? `|from:${from}` : ""}${chat ? `|chat:${chat}` : ""}]`;
  const body = [text, media].filter(Boolean).join("\n");
  const sections = [appendTelegramAttachmentSection(
    body ? `${header} ${body}` : header,
    replyFiles,
    { from, unavailable: options?.unavailable },
  )];
  if (replyOutputs.length > 0) {
    const outputHeader = `[outputs${from ? `|from:${from}` : ""}]`;
    sections.push(
      `${outputHeader}\n${replyOutputs.map((output) => `- ${output}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

export function isTelegramForwardedMessage(message: Pick<TelegramMediaMessage, "forward_origin" | "forward_from" | "forward_sender_name">): boolean {
  return message.forward_origin !== undefined || message.forward_from !== undefined || typeof message.forward_sender_name === "string";
}

export function extractFirstTelegramMessageText(
  messages: readonly TelegramMediaMessage[],
): string {
  return messages.map(extractTelegramMessageText).find(Boolean) ?? "";
}

function hasTelegramMessagePromptContent(
  message: TelegramMediaMessage,
): boolean {
  return (
    !!extractTelegramMessageText(message) ||
    (Array.isArray(message.photo) && message.photo.length > 0) ||
    !!message.document ||
    !!message.video ||
    !!message.video_note?.file_id ||
    !!message.audio ||
    !!message.voice ||
    !!message.animation ||
    !!message.sticker
  );
}

export function hasTelegramMessagesPromptContent(
  messages: TelegramMediaMessage[],
): boolean {
  return messages.some(hasTelegramMessagePromptContent);
}

export function collectTelegramMessageIds(
  messages: TelegramMediaMessage[],
): number[] {
  return [...new Set(messages.map((message) => message.message_id))];
}

export function getTelegramMediaGroupKey(
  message: TelegramMediaGroupMessage,
): string | undefined {
  if (!message.media_group_id) return undefined;
  const threadKey =
    typeof message.message_thread_id === "number"
      ? `thread:${message.message_thread_id}`
      : "private";
  return `${message.chat.id}:${threadKey}:${message.media_group_id}`;
}

/** One pending input group; only `transitionTelegramPendingGroups` produces a new one. */
export interface TelegramPendingGroup<TMessage, TContext, TMeta = undefined> {
  readonly messages: readonly TMessage[];
  readonly context?: TContext;
  /** Domain data carried with the group, such as a text group's forward-comment pairing side. */
  readonly meta?: TMeta;
  readonly timerId: number | null;
  /** A known whole batch cannot dispatch a prefix, even on an explicit flush. */
  readonly expectedIds?: readonly number[];
  /** The batch in flight; its messages leave the group only once that exact dispatch succeeds. */
  readonly dispatch: {
    readonly id: number;
    readonly messageIds: readonly number[];
  } | null;
  readonly suspended: boolean;
  /** The next batch ends at this message, so later messages wait for the batch after it, whatever is in flight. */
  readonly boundaryId?: number;
}

export interface TelegramPendingGroupsState<TMessage, TContext, TMeta> {
  readonly groups: ReadonlyMap<
    string,
    TelegramPendingGroup<TMessage, TContext, TMeta>
  >;
  readonly nextTimerId: number;
  readonly nextDispatchId: number;
}

export interface TelegramPendingGroupsConfig {
  debounceMs: number;
  /** A group without a context waits (text) instead of dispatching without one (media). */
  requireContext: boolean;
}

export type TelegramPendingGroupsEvent<TMessage, TContext, TMeta> =
  | {
      type: "queued";
      key: string;
      message: TMessage;
      context?: TContext;
      meta?: TMeta;
      expectedIds?: readonly number[];
      delayMs: number;
      /** `always` restarts the debounce; `ifIdle` arms it only when no timer, dispatch or suspension holds it. */
      rearm: "always" | "ifIdle";
    }
  /** Ends the next batch at the group's current last message; later messages wait for the batch after it. */
  | { type: "batchClosed"; key: string }
  | { type: "timerFired"; key: string; timerId: number }
  | { type: "dispatchSettled"; key: string; dispatchId: number; ok: boolean }
  | { type: "flushRequested"; key: string }
  | { type: "suspended" }
  | { type: "resumed"; context: TContext }
  | { type: "removed"; messageIds: readonly number[] }
  | { type: "keyCleared"; key: string }
  | { type: "cleared" };

export type TelegramPendingGroupsEffect<TMessage, TContext> =
  | { type: "armTimer"; key: string; timerId: number; delayMs: number }
  | { type: "cancelTimer"; timerId: number }
  | {
      type: "dispatch";
      key: string;
      dispatchId: number;
      messages: TMessage[];
      context?: TContext;
    };

export interface TelegramPendingGroupsStep<
  TMessage,
  TContext,
  TMeta,
> extends Machine.TelegramMachineStep<
  TelegramPendingGroupsState<TMessage, TContext, TMeta>,
  TelegramPendingGroupsEffect<TMessage, TContext>
> {
  /** `removed`: how many groups were dropped. */
  result: number;
}

export function createTelegramPendingGroupsState<
  TMessage,
  TContext,
  TMeta = undefined,
>(): TelegramPendingGroupsState<TMessage, TContext, TMeta> {
  return { groups: new Map(), nextTimerId: 0, nextDispatchId: 0 };
}

/**
 * Pure transition for delayed input groups shared by media albums and split text. A group dispatches one batch at a
 * time; messages that arrive meanwhile wait for the next batch, a failure keeps the batch for a retry, and suspension
 * keeps every admitted message for the replacement context.
 */
export function transitionTelegramPendingGroups<
  TMessage extends { message_id: number },
  TContext,
  TMeta,
>(
  state: TelegramPendingGroupsState<TMessage, TContext, TMeta>,
  event: TelegramPendingGroupsEvent<TMessage, TContext, TMeta>,
  config: TelegramPendingGroupsConfig,
): TelegramPendingGroupsStep<TMessage, TContext, TMeta> {
  type Group = TelegramPendingGroup<TMessage, TContext, TMeta>;
  type Effect = TelegramPendingGroupsEffect<TMessage, TContext>;
  const groups = new Map(state.groups);
  const effects: Effect[] = [];
  let { nextTimerId, nextDispatchId } = state;
  let result = 0;
  const cancelTimer = (group: Group): Group => {
    if (group.timerId === null) return group;
    effects.push({ type: "cancelTimer", timerId: group.timerId });
    return { ...group, timerId: null };
  };
  const armTimer = (key: string, group: Group, delayMs: number): Group => {
    if (group.suspended || (group.expectedIds && group.messages.length !== group.expectedIds.length)) return group;
    nextTimerId += 1;
    effects.push({ type: "armTimer", key, timerId: nextTimerId, delayMs });
    return { ...group, timerId: nextTimerId };
  };
  const startDispatch = (key: string, group: Group): Group => {
    if (group.dispatch) return group;
    if (config.requireContext && group.context === undefined) return group;
    const boundary =
      group.boundaryId === undefined
        ? -1
        : group.messages.findIndex(
            (message) => message.message_id === group.boundaryId,
          );
    const batch =
      boundary < 0
        ? [...group.messages]
        : group.messages.slice(0, boundary + 1);
    if (group.expectedIds) {
      batch.sort((a, b) => a.message_id - b.message_id);
      if (batch.length !== group.expectedIds.length || group.expectedIds.some((id, i) => batch[i].message_id !== id))
        return group;
    }
    nextDispatchId += 1;
    effects.push({
      type: "dispatch",
      key,
      dispatchId: nextDispatchId,
      messages: batch,
      ...(group.context === undefined ? {} : { context: group.context }),
    });
    const { boundaryId: _consumed, ...rest } = group;
    return {
      ...rest,
      dispatch: {
        id: nextDispatchId,
        messageIds: batch.map((message) => message.message_id),
      },
    };
  };
  const drop = (key: string, group: Group): void => {
    cancelTimer(group);
    groups.delete(key);
  };
  switch (event.type) {
    case "queued": {
      let group: Group = groups.get(event.key) ?? {
        messages: [],
        ...(event.expectedIds && { expectedIds: event.expectedIds }),
        timerId: null,
        dispatch: null,
        suspended: false,
      };
      const duplicate = group.messages.findIndex(
        (message) => message.message_id === event.message.message_id,
      );
      group = {
        ...group,
        messages:
          duplicate < 0
            ? [...group.messages, event.message]
            : group.messages.map((message, index) =>
                index === duplicate ? event.message : message,
              ),
        context: event.context,
        meta: event.meta,
      };
      const held =
        group.suspended || group.dispatch !== null || group.timerId !== null;
      if (event.rearm === "always" || !held)
        group = armTimer(event.key, cancelTimer(group), event.delayMs);
      groups.set(event.key, group);
      break;
    }
    case "batchClosed": {
      const group = groups.get(event.key);
      const last = group?.messages.at(-1);
      if (group && last)
        groups.set(event.key, { ...group, boundaryId: last.message_id });
      break;
    }
    case "timerFired": {
      const group = groups.get(event.key);
      if (!group || group.timerId !== event.timerId) break;
      groups.set(
        event.key,
        startDispatch(event.key, { ...group, timerId: null }),
      );
      break;
    }
    case "dispatchSettled": {
      const group = groups.get(event.key);
      if (!group || group.dispatch?.id !== event.dispatchId) break;
      const sent = new Set(group.dispatch.messageIds);
      const remaining = event.ok
        ? group.messages.filter((message) => !sent.has(message.message_id))
        : group.messages;
      if (remaining.length === 0) {
        drop(event.key, group);
        break;
      }
      const settled: Group = { ...group, messages: remaining, dispatch: null };
      groups.set(
        event.key,
        settled.timerId === null
          ? armTimer(event.key, settled, config.debounceMs)
          : settled,
      );
      break;
    }
    case "flushRequested": {
      const group = groups.get(event.key);
      if (!group) break;
      groups.set(event.key, startDispatch(event.key, cancelTimer(group)));
      break;
    }
    case "suspended":
      for (const [key, group] of groups)
        groups.set(key, { ...cancelTimer(group), suspended: true });
      break;
    case "resumed":
      for (const [key, group] of groups) {
        const resumed: Group = {
          ...group,
          context: event.context,
          suspended: false,
        };
        groups.set(
          key,
          resumed.dispatch === null && resumed.timerId === null
            ? armTimer(key, resumed, config.debounceMs)
            : resumed,
        );
      }
      break;
    case "removed": {
      const removed = new Set(event.messageIds);
      for (const [key, group] of groups) {
        if (!group.messages.some((message) => removed.has(message.message_id)))
          continue;
        drop(key, group);
        result += 1;
      }
      break;
    }
    case "keyCleared": {
      const group = groups.get(event.key);
      if (group) drop(event.key, group);
      break;
    }
    case "cleared":
      for (const [key, group] of groups) drop(key, group);
      break;
  }
  return { state: { groups, nextTimerId, nextDispatchId }, effects, result };
}

export interface TelegramPendingGroups<TMessage, TContext, TMeta> {
  /** Read-only view of one group; it never grants mutation. */
  get: (
    key: string,
  ) => TelegramPendingGroup<TMessage, TContext, TMeta> | undefined;
  queue: (
    event: Omit<
      Extract<
        TelegramPendingGroupsEvent<TMessage, TContext, TMeta>,
        { type: "queued" }
      >,
      "type"
    > & {
      dispatchMessages: (
        messages: TMessage[],
        ctx?: TContext,
      ) => unknown | Promise<unknown>;
    },
  ) => void;
  clearKey: (key: string) => void;
  closeBatch: (key: string) => void;
  removeMessages: (messageIds: number[]) => number;
  /** Dispatches the group holding this message now; resolves once its batch settles, rejecting if it failed. */
  flushMessage: (messageId: number) => Promise<boolean>;
  suspend: () => void;
  resume: (context: TContext) => void;
  clear: () => void;
}

/**
 * The shell around `transitionTelegramPendingGroups`: it owns timer handles and each key's latest dispatcher, turns
 * every dispatch outcome, including a synchronous throw, into `dispatchSettled`, and keeps each batch's promise for
 * flush callers.
 */
export function createTelegramPendingGroups<
  TMessage extends { message_id: number },
  TContext,
  TMeta = undefined,
>(options: {
  debounceMs: number;
  requireContext: boolean;
  setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
}): TelegramPendingGroups<TMessage, TContext, TMeta> {
  const config: TelegramPendingGroupsConfig = {
    debounceMs: options.debounceMs,
    requireContext: options.requireContext,
  };
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const dispatchers = new Map<
    string,
    (messages: TMessage[], ctx?: TContext) => unknown | Promise<unknown>
  >();
  const batches = new Map<number, Promise<void>>();
  const machine = Machine.createTelegramMachineRunner<
    TelegramPendingGroupsState<TMessage, TContext, TMeta>,
    TelegramPendingGroupsEvent<TMessage, TContext, TMeta>,
    TelegramPendingGroupsEffect<TMessage, TContext>,
    TelegramPendingGroupsStep<TMessage, TContext, TMeta>
  >({
    initial: createTelegramPendingGroupsState<TMessage, TContext, TMeta>(),
    transition: (state, event) =>
      transitionTelegramPendingGroups(state, event, config),
    run(effect) {
      switch (effect.type) {
        case "armTimer": {
          const timer = options.setTimer(() => {
            timers.delete(effect.timerId);
            machine.dispatch({
              type: "timerFired",
              key: effect.key,
              timerId: effect.timerId,
            });
          }, effect.delayMs);
          timer.unref?.();
          timers.set(effect.timerId, timer);
          return;
        }
        case "cancelTimer": {
          const timer = timers.get(effect.timerId);
          timers.delete(effect.timerId);
          if (timer !== undefined) options.clearTimer(timer);
          return;
        }
        case "dispatch": {
          const settle = (ok: boolean): void => {
            batches.delete(effect.dispatchId);
            machine.dispatch({
              type: "dispatchSettled",
              key: effect.key,
              dispatchId: effect.dispatchId,
              ok,
            });
          };
          let outcome: unknown;
          try {
            // Synchronous on purpose: a fired timer hands its batch to admission in the same turn.
            outcome = dispatchers.get(effect.key)?.(
              effect.messages,
              effect.context,
            );
          } catch (error) {
            outcome = Promise.reject(error);
          }
          const batch = Promise.resolve(outcome).then(
            () => settle(true),
            (error: unknown) => {
              settle(false);
              throw error;
            },
          );
          batch.catch(() => undefined);
          batches.set(effect.dispatchId, batch);
          return;
        }
      }
    },
  });
  const dispatch = (
    event: TelegramPendingGroupsEvent<TMessage, TContext, TMeta>,
  ): number => {
    const step = machine.dispatch(event);
    for (const key of dispatchers.keys())
      if (!machine.state.groups.has(key)) dispatchers.delete(key);
    return step.result;
  };
  const keyOf = (messageId: number): string | undefined => {
    for (const [key, group] of machine.state.groups)
      if (group.messages.some((message) => message.message_id === messageId))
        return key;
    return undefined;
  };
  const awaitBatch = async (key: string): Promise<void> => {
    const group = machine.state.groups.get(key);
    // Let durable reaction handling retry instead of applying the reaction to an absent queue item.
    if (group?.expectedIds && !group.dispatch)
      throw new Error("Telegram album is not ready for a reaction.");
    if (group?.dispatch) await batches.get(group.dispatch.id);
  };
  return {
    get: (key) => machine.state.groups.get(key),
    queue({ dispatchMessages, ...event }) {
      dispatchers.set(event.key, dispatchMessages);
      dispatch({ type: "queued", ...event });
    },
    clearKey: (key) => {
      dispatch({ type: "keyCleared", key });
    },
    closeBatch: (key) => {
      dispatch({ type: "batchClosed", key });
    },
    removeMessages: (messageIds) => dispatch({ type: "removed", messageIds }),
    async flushMessage(messageId) {
      const key = keyOf(messageId);
      if (key === undefined) return false;
      dispatch({ type: "flushRequested", key });
      await awaitBatch(key);
      // The batch in flight may have predated this message; send what is left once it settles.
      if (
        keyOf(messageId) === key &&
        !machine.state.groups.get(key)?.dispatch
      ) {
        dispatch({ type: "flushRequested", key });
        await awaitBatch(key);
      }
      return true;
    },
    suspend: () => {
      dispatch({ type: "suspended" });
    },
    resume: (context) => {
      dispatch({ type: "resumed", context });
    },
    clear: () => {
      dispatch({ type: "cleared" });
    },
  };
}

export function createTelegramMediaGroupController<
  TMessage extends TelegramMediaGroupMessage,
  TContext = unknown,
>(
  options: TelegramMediaGroupControllerOptions = {},
): TelegramMediaGroupController<TMessage, TContext> {
  const debounceMs = options.debounceMs ?? TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS;
  const groups = createTelegramPendingGroups<TMessage, TContext>({
    debounceMs,
    requireContext: false,
    setTimer:
      options.setTimer ??
      ((callback: () => void, ms: number): ReturnType<typeof setTimeout> =>
        setTimeout(callback, ms)),
    clearTimer: options.clearTimer ?? clearTimeout,
  });
  return {
    queueMessage: ({ message, context, dispatchMessages }) => {
      const key = getTelegramMediaGroupKey(message);
      if (!key) return false;
      const ids = message[forwardedAlbum];
      groups.queue({
        ...(ids ? { key: JSON.stringify([key, ids]), expectedIds: ids } : { key }),
        message,
        ...(context === undefined ? {} : { context }),
        delayMs: debounceMs,
        rearm: "always",
        dispatchMessages,
      });
      return true;
    },
    removeMessages: groups.removeMessages,
    flushMessage: groups.flushMessage,
    suspend: groups.suspend,
    resume: groups.resume,
    clear: groups.clear,
  };
}

export function createTelegramMediaGroupDispatchRuntime<
  TMessage extends TelegramMediaGroupMessage,
  TContext,
>(
  deps: TelegramMediaGroupDispatchRuntimeDeps<TMessage, TContext>,
): TelegramMediaGroupDispatchRuntime<TMessage, TContext> {
  return {
    handleMessage: async (message, ctx) => {
      const queuedMediaGroup = deps.mediaGroups.queueMessage({
        message,
        context: ctx,
        dispatchMessages: (messages, queuedCtx) =>
          queuedCtx === undefined
            ? Promise.resolve()
            : deps.dispatchMessages(messages, queuedCtx),
      });
      if (queuedMediaGroup) {
        deps.onDeferredMessage?.(message);
        return;
      }
      await deps.dispatchMessages([message], ctx);
    },
  };
}

/** Pure `[title]` bullet section appended after a blank line; empty items leave text unchanged. */
export function appendTelegramListSection(
  text: string,
  title: string,
  items: string[],
): string {
  if (items.length === 0) return text;
  const prefix = text.length > 0 ? `${text}\n\n` : "";
  return `${prefix}[${title}]\n${items.map((item) => `- ${item}`).join("\n")}`;
}

export interface UnavailableTelegramAttachment {
  fileName: string;
  sizeBytes?: number;
  reason: "size limit exceeded" | "invalid file ID" | "download failed";
}

// Sender-provided labels must not introduce another path or prompt section.
export function telegramAttachmentLabel(fileName: string): string {
  return basename(fileName.replaceAll("\\", "/")).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim() || "attachment";
}

export function appendTelegramAttachmentSection(
  text: string,
  files: Pick<DownloadedTelegramFile, "path">[],
  options: { from?: string; unavailable?: readonly UnavailableTelegramAttachment[] } = {},
): string {
  if (!files.length && !options.unavailable?.length) return text;
  const dirs = [...new Set(files.map((file) => dirname(file.path)))];
  const sameDir = dirs.length === 1;
  const header = `[attachments${options.from ? `|from:${options.from}` : ""}]${sameDir ? ` ${dirs[0]}` : ""}`;
  const items = sameDir
    ? files.map((file) => `/${basename(file.path)}`)
    : files.map((file) => file.path);
  for (const { fileName, sizeBytes, reason } of options.unavailable ?? []) {
    const name = telegramAttachmentLabel(fileName);
    const size = sizeBytes === undefined ? "" : sizeBytes < 1024 ? `${sizeBytes} B, `
      : sizeBytes < 1048576 ? `${+(sizeBytes / 1024).toFixed(1)} KB, ` : `${+(sizeBytes / 1048576).toFixed(1)} MB, `;
    items.push(`${name} (${size}${reason})`);
  }
  const prefix = text.length > 0 ? `${text}\n\n` : "";
  return `${prefix}${header}\n${items.map((item) => `- ${item}`).join("\n")}`;
}

export function formatTelegramHistoryText(
  rawText: string,
  files: DownloadedTelegramFile[],
  handlerOutputs: string[] = [],
  unavailable?: readonly UnavailableTelegramAttachment[],
): string {
  let summary = rawText.length > 0 ? rawText : "(no text)";
  summary = appendTelegramAttachmentSection(summary, files, { unavailable });
  summary = appendTelegramListSection(summary, "outputs", handlerOutputs);
  return summary;
}

export async function downloadTelegramMessageFiles(
  messages: TelegramMediaMessage[],
  deps: DownloadTelegramMessageFilesDeps,
  onFailure?: (file: TelegramFileInfo, error: unknown, exhausted: boolean) => boolean | "retry",
): Promise<DownloadedTelegramMessageFile[]> {
  const downloaded: DownloadedTelegramMessageFile[] = [];
  for (const file of collectTelegramFileInfos(messages)) {
    // A composite turn has no single journal counter for this particular file.
    for (let attempt = 1; ; attempt++) {
      let path: string;
      try {
        path = await deps.downloadFile(file.file_id, file.fileName, file.source);
      } catch (error) {
        const exhausted = attempt >= 3;
        const action = onFailure?.(file, error, exhausted);
        if (action === true) break;
        if (action !== "retry" || exhausted) throw error;
        continue;
      }
      downloaded.push({ path, fileName: file.fileName, isImage: file.isImage, mimeType: file.mimeType, kind: file.kind });
      break;
    }
  }
  return downloaded;
}

function collectTelegramRichBlockFileInfos(
  blocks: unknown,
  messageId: number,
): TelegramFileInfo[] {
  if (!Array.isArray(blocks)) return [];
  const files: TelegramFileInfo[] = [];
  let mediaIndex = 0;
  const visit = (entries: unknown): void => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const type = getObjectField(entry, "type");
      if (
        type === "photo" ||
        type === "animation" ||
        type === "audio" ||
        type === "video" ||
        type === "voice_note"
      ) {
        mediaIndex += 1;
      }
      if (type === "photo") {
        const photos = getObjectField(entry, "photo");
        if (Array.isArray(photos)) {
          const photo = photos
            .filter(
              (value): value is TelegramPhotoSize =>
                typeof value === "object" &&
                value !== null &&
                typeof getObjectField(value, "file_id") === "string",
            )
            .sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0))
            .at(-1);
          if (photo) {
            files.push({
              file_id: photo.file_id,
              fileName: `photo-${messageId}-${mediaIndex}.jpg`,
              index: mediaIndex,
              mimeType: "image/jpeg",
              kind: "photo",
              isImage: true,
            });
          }
        }
      }
      const fileField =
        type === "animation"
          ? "animation"
          : type === "audio"
            ? "audio"
            : type === "video"
              ? "video"
              : type === "voice_note"
                ? "voice_note"
                : undefined;
      if (fileField) {
        const media = getObjectField(entry, fileField);
        const fileId = getObjectField(media, "file_id");
        const mimeType = getObjectField(media, "mime_type");
        const fileName = getObjectField(media, "file_name");
        if (typeof fileId === "string") {
          const kind =
            type === "voice_note" ? "voice" : (type as TelegramAttachmentKind);
          const fallbackExtension =
            kind === "voice" ? ".ogg" : kind === "audio" ? ".mp3" : ".mp4";
          files.push({
            file_id: fileId,
            index: mediaIndex,
            ...(typeof fileName === "string" ? { userFileName: fileName } : {}),
            fileName:
              typeof fileName === "string"
                ? fileName
                : `${kind}-${messageId}-${mediaIndex}${guessExtensionFromMime(
                    typeof mimeType === "string" ? mimeType : undefined,
                    fallbackExtension,
                  )}`,
            mimeType: typeof mimeType === "string" ? mimeType : undefined,
            kind,
            isImage: false,
          });
        }
      }
      visit(getObjectField(entry, "blocks"));
      const items = getObjectField(entry, "items");
      if (Array.isArray(items)) {
        for (const item of items) visit(getObjectField(item, "blocks"));
      }
    }
  };
  visit(blocks);
  return files;
}

export function collectTelegramFileInfos(
  messages: TelegramMediaMessage[],
): TelegramFileInfo[] {
  const files: TelegramFileInfo[] = [];
  for (const message of messages) {
    const firstOfMessage = files.length;
    files.push(
      ...collectTelegramRichBlockFileInfos(
        message.rich_message?.blocks,
        message.message_id,
      ),
    );
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const photo = [...message.photo]
        .sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0))
        .pop();
      if (photo) {
        files.push({
          file_id: photo.file_id,
          fileName: `photo-${message.message_id}.jpg`,
          mimeType: "image/jpeg",
          kind: "photo",
          isImage: true,
        });
      }
    }
    if (message.document) {
      const fileName =
        message.document.file_name ||
        `document-${message.message_id}${guessExtensionFromMime(
          message.document.mime_type,
          "",
        )}`;
      files.push({
        file_id: message.document.file_id,
        fileName,
        ...(message.document.file_name
          ? { userFileName: message.document.file_name }
          : {}),
        mimeType: message.document.mime_type,
        kind: "document",
        isImage: isImageMimeType(message.document.mime_type),
      });
    }
    if (message.video) {
      const fileName =
        message.video.file_name ||
        `video-${message.message_id}${guessExtensionFromMime(
          message.video.mime_type,
          ".mp4",
        )}`;
      files.push({
        file_id: message.video.file_id,
        fileName,
        ...(message.video.file_name
          ? { userFileName: message.video.file_name }
          : {}),
        mimeType: message.video.mime_type,
        kind: "video",
        isImage: false,
      });
    }
    if (typeof message.video_note?.file_id === "string" && message.video_note.file_id) {
      files.push({
        file_id: message.video_note.file_id,
        fileName: `video-note-${message.message_id}.mp4`,
        mimeType: "video/mp4",
        kind: "video",
        isImage: false,
      });
    }
    // Generic audio files (e.g. MP3 uploads) — can also trigger voice replies in "mirror" mode
    if (message.audio) {
      const fileName =
        message.audio.file_name ||
        `audio-${message.message_id}${guessExtensionFromMime(
          message.audio.mime_type,
          ".mp3",
        )}`;
      files.push({
        file_id: message.audio.file_id,
        fileName,
        ...(message.audio.file_name
          ? { userFileName: message.audio.file_name }
          : {}),
        mimeType: message.audio.mime_type,
        kind: "audio",
        isImage: false,
      });
    }

    // Voice messages (recorded via microphone) — primary trigger for "mirror" voice reply mode
    if (message.voice) {
      files.push({
        file_id: message.voice.file_id,
        fileName: `voice-${message.message_id}${guessExtensionFromMime(
          message.voice.mime_type,
          ".ogg",
        )}`,
        mimeType: message.voice.mime_type,
        kind: "voice",
        isImage: false,
      });
    }
    if (message.animation) {
      const fileName =
        message.animation.file_name ||
        `animation-${message.message_id}${guessExtensionFromMime(
          message.animation.mime_type,
          ".mp4",
        )}`;
      files.push({
        file_id: message.animation.file_id,
        fileName,
        ...(message.animation.file_name
          ? { userFileName: message.animation.file_name }
          : {}),
        mimeType: message.animation.mime_type,
        kind: "animation",
        isImage: false,
      });
    }
    if (message.sticker) {
      // Sticker format is defined by Bot API flags, not a documented MIME field.
      const video = message.sticker.is_video === true;
      const animated = message.sticker.is_animated === true;
      const extension = video ? ".webm" : animated ? ".tgs" : ".webp";
      files.push({
        file_id: message.sticker.file_id,
        fileName: `sticker-${message.message_id}${extension}`,
        mimeType: video
          ? "video/webm"
          : animated
            ? "application/x-tgsticker"
            : "image/webp",
        kind: "sticker",
        isImage: !video && !animated,
      });
    }
    for (const file of files.slice(firstOfMessage)) {
      file.source = {
        kind: file.kind,
        messageId: message.message_id,
        ...(file.index !== undefined ? { index: file.index } : {}),
        ...(file.userFileName ? { userFileName: file.userFileName } : {}),
        ...(message.chat ? { chat: message.chat } : {}),
      };
    }
  }
  const seenFileIds = new Set<string>();
  return files.filter((file) => {
    if (seenFileIds.has(file.file_id)) return false;
    seenFileIds.add(file.file_id);
    return true;
  });
}
