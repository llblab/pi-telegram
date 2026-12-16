/**
 * Ephemeral RAM ring buffer and scoped read-only tool for opt-in Telegram group history
 * Zones: telegram inbound, pi agent tool
 * Owns bounded in-memory group message buffering, deny-list filtering, privacy-mode inference, and turn-locked history queries
 */

import { Type } from "@sinclair/typebox";

import {
  TELEGRAM_DEFAULT_PROFILE_NAME,
  TELEGRAM_GROUP_HISTORY_TOOL_NAME,
  type TelegramProfileAccessConfig,
} from "./config.ts";
import {
  extractTelegramQuoteText,
  formatTelegramExternalReplyOrigin,
  type TelegramExternalReplyInfo,
  type TelegramTextQuote,
} from "./media.ts";
import type { ExtensionAPI } from "./pi.ts";

export const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_MESSAGES = 512;
export const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_AGE_MS = 60 * 60 * 1_000;
export const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_BYTES = 256 * 1024;
export const TELEGRAM_GROUP_HISTORY_QUERY_DEFAULT_LIMIT = 50;
export const TELEGRAM_GROUP_HISTORY_QUERY_MAX_LIMIT = 200;
const TELEGRAM_GROUP_HISTORY_MAX_TEXT_CHARS = 2_000;
const TELEGRAM_GROUP_HISTORY_ENTRY_OVERHEAD_BYTES = 96;
const TELEGRAM_GROUP_HISTORY_MAX_BUCKETS = 128;

export interface TelegramGroupEntityLike {
  type?: string;
  offset?: number;
  length?: number;
}

export interface TelegramGroupMessageAddressingLike {
  text?: string;
  caption?: string;
  entities?: readonly TelegramGroupEntityLike[];
  caption_entities?: readonly TelegramGroupEntityLike[];
  reply_to_message?: {
    from?: { id?: number; is_bot?: boolean; username?: string };
  };
}

/**
 * Determines whether a group/supergroup message explicitly addresses this bot via
 * `@bot_username` mention or direct reply to a bot-authored message, and strips a
 * leading `@bot_username` prefix from the prompt text when present.
 */
export function isTelegramGroupMessageAddressedToBot(
  message: TelegramGroupMessageAddressingLike,
  identity: { botId?: number; botUsername?: string },
): { addressed: boolean; strippedText?: string } {
  const rawText = (message.text ?? message.caption ?? "").trim();
  const normalizedUsername = identity.botUsername
    ?.trim()
    .replace(/^@/u, "")
    .toLowerCase();
  const stripLeadingMention = (value: string): string => {
    if (!normalizedUsername || !value) return value;
    const escaped = normalizedUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return value
      .replace(new RegExp(`^@${escaped}(?:[:,])?\\s*`, "iu"), "")
      .trim();
  };

  const replyFrom = message.reply_to_message?.from;
  if (replyFrom?.is_bot) {
    const idMatches =
      identity.botId !== undefined && replyFrom.id === identity.botId;
    const usernameMatches =
      !!normalizedUsername &&
      typeof replyFrom.username === "string" &&
      replyFrom.username.trim().replace(/^@/u, "").toLowerCase() ===
        normalizedUsername;
    if (idMatches || usernameMatches) {
      return { addressed: true, strippedText: stripLeadingMention(rawText) };
    }
  }

  if (normalizedUsername) {
    const entityText = message.text ?? message.caption ?? "";
    const entities = message.text ? message.entities : message.caption_entities;
    if (Array.isArray(entities) && entityText) {
      for (const entity of entities) {
        if (
          entity.type === "mention" &&
          typeof entity.offset === "number" &&
          typeof entity.length === "number" &&
          entity.offset >= 0 &&
          entity.length > 1
        ) {
          const slice = entityText
            .slice(entity.offset, entity.offset + entity.length)
            .toLowerCase();
          if (slice === `@${normalizedUsername}`) {
            return {
              addressed: true,
              strippedText: stripLeadingMention(rawText),
            };
          }
        }
      }
    }
    const escaped = normalizedUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(`(?:^|\\s)@${escaped}(?=$|[\\s:,!?.])`, "iu").test(rawText)
    ) {
      return { addressed: true, strippedText: stripLeadingMention(rawText) };
    }
  }

  return { addressed: false };
}

export interface TelegramGroupHistoryMessageLike extends TelegramGroupMessageAddressingLike {
  message_id?: number;
  message_thread_id?: number;
  date?: number;
  edit_date?: number;
  chat?: { id?: number; type?: string; title?: string };
  from?: {
    id?: number;
    is_bot?: boolean;
    username?: string;
    first_name?: string;
    last_name?: string;
  };
  reply_to_message?: {
    message_id?: number;
    from?: { id?: number; is_bot?: boolean; username?: string };
  };
  external_reply?: TelegramExternalReplyInfo;
  quote?: TelegramTextQuote;
  photo?: unknown;
  voice?: unknown;
  video_note?: unknown;
  video?: unknown;
  audio?: unknown;
  document?: { file_name?: string };
  sticker?: { emoji?: string };
  animation?: unknown;
  poll?: { question?: string };
  location?: unknown;
  contact?: unknown;
}

export interface TelegramGroupHistoryEntry {
  messageId: number;
  timestampMs: number;
  senderId?: number;
  senderLabel: string;
  isBot?: boolean;
  replyToMessageId?: number;
  externalReplyFrom?: string;
  quotedText?: string;
  text: string;
  edited?: boolean;
}

export interface TelegramGroupHistoryQuery {
  limit?: number;
  since_minutes?: number;
  before_message_id?: number;
  query?: string;
}

export interface TelegramGroupHistoryQueryResult {
  chatId: number;
  threadId?: number;
  entries: TelegramGroupHistoryEntry[];
  truncated: boolean;
  bufferSinceMs: number | null;
  privacyModeMayHideMessages: boolean;
}

export interface TelegramGroupHistoryRecordInput {
  profileName?: string;
  message: TelegramGroupHistoryMessageLike;
  access?: TelegramProfileAccessConfig;
  edited?: boolean;
  updateId?: number;
}

export interface TelegramGroupHistoryBuffer {
  recordMessage: (input: TelegramGroupHistoryRecordInput) => boolean;
  reconcile: (profile: string | undefined, access?: TelegramProfileAccessConfig) => void;
  observeVisibility: (profile: string | undefined, visible: boolean) => void;
  query: (input: {
    profileName?: string;
    chatId: number;
    threadId?: number;
    access?: TelegramProfileAccessConfig;
    params?: TelegramGroupHistoryQuery;
  }) => TelegramGroupHistoryQueryResult;
  clearProfile: (profileName: string) => void;
  clearAll: () => void;
}

interface StoredHistoryEntry extends TelegramGroupHistoryEntry {
  editDate?: number;
  updateId?: number;
  quotedSenderId?: number;
}

interface TelegramGroupHistoryBucket {
  entries: StoredHistoryEntry[];
  bytes: number;
  chatId: number;
  evicted: boolean;
}

function normalizeProfileName(profileName: string | undefined): string {
  const trimmed = profileName?.trim();
  return trimmed || TELEGRAM_DEFAULT_PROFILE_NAME;
}

function makeBucketKey(
  profileName: string,
  chatId: number,
  threadId: number | undefined,
): string {
  return `${profileName}:${chatId}:${threadId ?? ""}`;
}

function formatHistorySenderLabel(
  from: TelegramGroupHistoryMessageLike["from"],
): string {
  if (!from) return "unknown";
  if (typeof from.username === "string" && from.username.trim()) {
    return `@${from.username.trim().replace(/^@/u, "")}`;
  }
  const fullName = [from.first_name, from.last_name]
    .filter(
      (part): part is string => typeof part === "string" && part.trim().length > 0,
    )
    .map((part) => part.trim())
    .join(" ");
  if (fullName) return fullName;
  return typeof from.id === "number" ? String(from.id) : "unknown";
}

function truncateHistoryText(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= TELEGRAM_GROUP_HISTORY_MAX_TEXT_CHARS) return trimmed;
  return `${trimmed.slice(0, TELEGRAM_GROUP_HISTORY_MAX_TEXT_CHARS - 1)}…`;
}

/**
 * Builds lightweight text + media-type placeholders for RAM buffering without
 * downloading any files or touching disk.
 */
export function extractTelegramGroupHistoryContent(
  message: TelegramGroupHistoryMessageLike,
): string | undefined {
  const placeholders: string[] = [];
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    placeholders.push("[photo]");
  }
  if (message.voice) placeholders.push("[voice]");
  if (message.video_note) placeholders.push("[video_note]");
  if (message.video) placeholders.push("[video]");
  if (message.audio) placeholders.push("[audio]");
  if (message.document) {
    const fileName =
      typeof message.document.file_name === "string" &&
      message.document.file_name.trim()
        ? message.document.file_name.trim()
        : undefined;
    placeholders.push(fileName ? `[document: ${fileName}]` : "[document]");
  }
  if (message.sticker) {
    const emoji =
      typeof message.sticker.emoji === "string" && message.sticker.emoji.trim()
        ? message.sticker.emoji.trim()
        : undefined;
    placeholders.push(emoji ? `[sticker ${emoji}]` : "[sticker]");
  }
  if (message.animation) placeholders.push("[animation]");
  if (message.poll) {
    const question =
      typeof message.poll.question === "string" && message.poll.question.trim()
        ? message.poll.question.trim()
        : undefined;
    placeholders.push(question ? `[poll: ${question}]` : "[poll]");
  }
  if (message.location) placeholders.push("[location]");
  if (message.contact) placeholders.push("[contact]");

  const text = (message.text ?? message.caption ?? "").trim();
  const combined = [...placeholders, ...(text ? [text] : [])].join(" ").trim();
  return combined ? truncateHistoryText(combined) : undefined;
}

function estimateEntryBytes(entry: TelegramGroupHistoryEntry): number {
  return (
    TELEGRAM_GROUP_HISTORY_ENTRY_OVERHEAD_BYTES +
    Buffer.byteLength(entry.text, "utf8") +
    Buffer.byteLength(entry.senderLabel, "utf8") +
    (entry.quotedText ? Buffer.byteLength(entry.quotedText, "utf8") : 0) +
    (entry.externalReplyFrom ? Buffer.byteLength(entry.externalReplyFrom, "utf8") : 0)
  );
}

function resolveGroupHistoryCaps(
  access: TelegramProfileAccessConfig | undefined,
  chatId: number,
):
  | { enabled: true; maxMessages: number; maxAgeMs: number; maxBytes: number }
  | { enabled: false } {
  const group = access?.groups?.find((entry) => entry.chatId === chatId);
  if (!group?.enabled) return { enabled: false };
  if (group.history?.enabled === false) return { enabled: false };
  const maxMessages =
    typeof group.history?.maxMessages === "number" &&
    Number.isSafeInteger(group.history.maxMessages) &&
    group.history.maxMessages > 0
      ? group.history.maxMessages
      : TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_MESSAGES;
  const maxAgeMs =
    typeof group.history?.maxAgeMs === "number" &&
    Number.isSafeInteger(group.history.maxAgeMs) &&
    group.history.maxAgeMs > 0
      ? group.history.maxAgeMs
      : TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_AGE_MS;
  const maxBytes =
    typeof group.history?.maxBytes === "number" &&
    Number.isSafeInteger(group.history.maxBytes) &&
    group.history.maxBytes > 0
      ? group.history.maxBytes
      : TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_BYTES;
  return { enabled: true, maxMessages, maxAgeMs, maxBytes };
}

function pruneBucket(
  bucket: TelegramGroupHistoryBucket,
  nowMs: number,
  caps: { maxMessages: number; maxAgeMs: number; maxBytes: number },
): void {
  const cutoff = nowMs - caps.maxAgeMs;
  while (
    bucket.entries.length > 0 &&
    (bucket.entries[0]!.timestampMs < cutoff ||
      bucket.entries.length > caps.maxMessages ||
      bucket.bytes > caps.maxBytes)
  ) {
    const removed = bucket.entries.shift()!;
    bucket.bytes = Math.max(0, bucket.bytes - estimateEntryBytes(removed));
    bucket.evicted = true;
  }
}

/**
 * Creates an in-memory, non-durable RAM ring buffer for opt-in Telegram groups.
 * Never persists to disk, never downloads media, excludes `denyUsers`, and clears on reload/disconnect/shutdown.
 */
export function createTelegramGroupHistoryBuffer(options?: {
  now?: () => number;
}): TelegramGroupHistoryBuffer {
  const now = options?.now ?? Date.now;
  const buckets = new Map<string, TelegramGroupHistoryBucket>();
  let visibleProfile: string | undefined;

  // Reconcile on policy changes and on reads, so undoing a block cannot revive removed text.
  const reconcile = (profile: string | undefined, access?: TelegramProfileAccessConfig) => {
    if (!access && visibleProfile === normalizeProfileName(profile)) visibleProfile = undefined;
    const prefix = `${normalizeProfileName(profile)}:`;
    const denied = new Set(access?.denyUsers?.map(entry => entry.userId));
    const time = now();
    for (const [key, bucket] of buckets) {
      if (!key.startsWith(prefix)) continue;
      const caps = resolveGroupHistoryCaps(access, bucket.chatId);
      if (!caps.enabled) {
        buckets.delete(key);
        continue;
      }
      if (denied.size) {
        const retained: StoredHistoryEntry[] = [];
        for (const entry of bucket.entries) {
          if (entry.senderId !== undefined && denied.has(entry.senderId)) {
            bucket.bytes = Math.max(0, bucket.bytes - estimateEntryBytes(entry));
            continue;
          }
          if (
            entry.quotedSenderId !== undefined &&
            denied.has(entry.quotedSenderId) &&
            (entry.quotedText !== undefined || entry.externalReplyFrom !== undefined)
          ) {
            bucket.bytes = Math.max(0, bucket.bytes - estimateEntryBytes(entry));
            const {
              quotedText: _quotedText,
              externalReplyFrom: _externalReplyFrom,
              quotedSenderId: _quotedSenderId,
              ...redacted
            } = entry;
            bucket.bytes += estimateEntryBytes(redacted);
            retained.push(redacted);
            continue;
          }
          retained.push(entry);
        }
        bucket.entries = retained;
      }
      pruneBucket(bucket, time, caps);
      if (!bucket.entries.length) buckets.delete(key);
    }
  };

  const upsertEntry = (
    bucket: TelegramGroupHistoryBucket,
    entry: StoredHistoryEntry,
    nowMs: number,
    caps: { maxMessages: number; maxAgeMs: number; maxBytes: number },
    quotedAuthorDenied = false,
  ): void => {
    const existingIndex = bucket.entries.findIndex(
      (item) => item.messageId === entry.messageId,
    );
    if (existingIndex !== -1) {
      const previous = bucket.entries[existingIndex]!;
      if (previous.edited) {
        if (!entry.edited) return;
        // Telegram edit dates have second precision. The poll update orders ties
        // and retries; neither clock changes the original history/expiry date.
        if (previous.editDate !== undefined && entry.editDate !== undefined && previous.editDate !== entry.editDate) {
          if (entry.editDate < previous.editDate) return;
        } else if (previous.updateId !== undefined && entry.updateId !== undefined) {
          if (entry.updateId <= previous.updateId) return;
        } else if (previous.editDate !== undefined && entry.editDate === undefined) return;
      }
      bucket.bytes = Math.max(0, bucket.bytes - estimateEntryBytes(previous));
      const {
        quotedText: previousQuotedText,
        externalReplyFrom: previousExternalReplyFrom,
        quotedSenderId: previousQuotedSenderId,
        ...previousBase
      } = previous;
      const nextQuotedText = quotedAuthorDenied ? undefined : (entry.quotedText ?? previousQuotedText);
      const nextExternalReplyFrom = quotedAuthorDenied ? undefined : (entry.externalReplyFrom ?? previousExternalReplyFrom);
      const nextQuotedSenderId = quotedAuthorDenied ? undefined : (entry.quotedSenderId ?? previousQuotedSenderId);
      const updated: StoredHistoryEntry = {
        ...previousBase,
        editDate: entry.editDate ?? previous.editDate,
        updateId: entry.updateId ?? previous.updateId,
        text: entry.text,
        ...(nextQuotedText ? { quotedText: nextQuotedText } : {}),
        ...(nextExternalReplyFrom ? { externalReplyFrom: nextExternalReplyFrom } : {}),
        ...(nextQuotedSenderId !== undefined ? { quotedSenderId: nextQuotedSenderId } : {}),
        ...(entry.edited ? { edited: true } : {}),
      };
      bucket.entries[existingIndex] = updated;
      bucket.bytes += estimateEntryBytes(updated);
    } else {
      // Late edits retain the original date. Keep the oldest at the head for all three caps.
      const later = bucket.entries.findIndex(other => other.timestampMs > entry.timestampMs ||
        (other.timestampMs === entry.timestampMs && other.messageId > entry.messageId));
      if (later < 0) bucket.entries.push(entry);
      else bucket.entries.splice(later, 0, entry);
      bucket.bytes += estimateEntryBytes(entry);
    }
    pruneBucket(bucket, nowMs, caps);
  };

  return {
    reconcile,
    observeVisibility(profile, visible) {
      visibleProfile = visible ? normalizeProfileName(profile) : undefined;
    },
    recordMessage(input) {
      const { message, access } = input;
      const chatId = message.chat?.id;
      const chatType = message.chat?.type;
      const messageId = message.message_id;
      if (
        typeof chatId !== "number" ||
        !Number.isSafeInteger(chatId) ||
        chatId >= 0 ||
        (chatType !== "group" && chatType !== "supergroup") ||
        typeof messageId !== "number" ||
        !Number.isSafeInteger(messageId) ||
        messageId <= 0
      ) {
        return false;
      }
      const caps = resolveGroupHistoryCaps(access, chatId);
      if (!caps.enabled) return false;
      const senderId = message.from?.id;
      if (
        typeof senderId === "number" &&
        access?.denyUsers?.some((entry) => entry.userId === senderId)
      ) {
        return false;
      }
      const content = extractTelegramGroupHistoryContent(message);
      if (!content) return false;
      const currentMs = now();
      const timestampMs =
        typeof message.date === "number" && Number.isFinite(message.date) && message.date > 0
          ? Math.trunc(message.date * 1_000)
          : currentMs;
      const threadId =
        typeof message.message_thread_id === "number" &&
        Number.isSafeInteger(message.message_thread_id)
          ? message.message_thread_id
          : undefined;
      const key = makeBucketKey(
        normalizeProfileName(input.profileName),
        chatId,
        threadId,
      );
      const bucket = buckets.get(key) ?? { entries: [], bytes: 0, chatId, evicted: false };
      buckets.delete(key);
      // Least recently written topic first; no per-topic expiry timers.
      if (buckets.size >= TELEGRAM_GROUP_HISTORY_MAX_BUCKETS) {
        reconcile(input.profileName, access);
        if (buckets.size >= TELEGRAM_GROUP_HISTORY_MAX_BUCKETS) buckets.delete(buckets.keys().next().value!);
      }
      buckets.set(key, bucket);
      const replyToMessageId =
        typeof message.reply_to_message?.message_id === "number" &&
        Number.isSafeInteger(message.reply_to_message.message_id)
          ? message.reply_to_message.message_id
          : undefined;
      const rawQuotedSenderId =
        message.reply_to_message?.from?.id ??
        message.external_reply?.origin?.sender_user?.id;
      const quotedSenderId =
        typeof rawQuotedSenderId === "number" &&
        Number.isSafeInteger(rawQuotedSenderId)
          ? rawQuotedSenderId
          : undefined;
      const quotedAuthorDenied =
        quotedSenderId !== undefined &&
        (access?.denyUsers?.some((entry) => entry.userId === quotedSenderId) ??
          false);
      const quotedText = quotedAuthorDenied
        ? undefined
        : extractTelegramQuoteText(message.quote) || undefined;
      const externalOrigin =
        !quotedAuthorDenied &&
        replyToMessageId === undefined &&
        message.external_reply
          ? formatTelegramExternalReplyOrigin(message.external_reply, {
              formatUser: (user) =>
                user ? formatHistorySenderLabel(user) : undefined,
            })
          : undefined;
      const externalReplyFrom = externalOrigin?.from
        ? externalOrigin.chat
          ? `${externalOrigin.from} (${externalOrigin.chat})`
          : externalOrigin.from
        : externalOrigin?.chat;
      upsertEntry(
        bucket,
        {
          messageId,
          timestampMs,
          ...(typeof senderId === "number" ? { senderId } : {}),
          senderLabel: formatHistorySenderLabel(message.from),
          ...(message.from?.is_bot ? { isBot: true } : {}),
          ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
          ...(externalReplyFrom ? { externalReplyFrom } : {}),
          ...(quotedText ? { quotedText } : {}),
          ...(!quotedAuthorDenied &&
          quotedSenderId !== undefined &&
          (quotedText !== undefined || externalReplyFrom !== undefined)
            ? { quotedSenderId }
            : {}),
          text: content,
          ...(input.edited ? {
            edited: true,
            editDate: Number.isSafeInteger(message.edit_date) ? message.edit_date : undefined,
            updateId: Number.isSafeInteger(input.updateId) ? input.updateId : undefined,
          } : {}),
        },
        currentMs,
        caps,
        quotedAuthorDenied,
      );
      return true;
    },

    query(input) {
      const currentMs = now();
      const profileName = normalizeProfileName(input.profileName);
      const key = makeBucketKey(profileName, input.chatId, input.threadId);
      const previous = buckets.get(key);
      reconcile(profileName, input.access);
      const bucket = buckets.get(key);
      const requestedLimit = input.params?.limit;
      const limit =
        typeof requestedLimit === "number" &&
        Number.isSafeInteger(requestedLimit) &&
        requestedLimit > 0
          ? Math.min(requestedLimit, TELEGRAM_GROUP_HISTORY_QUERY_MAX_LIMIT)
          : TELEGRAM_GROUP_HISTORY_QUERY_DEFAULT_LIMIT;
      const sinceMinutes = input.params?.since_minutes;
      const sinceCutoffMs =
        typeof sinceMinutes === "number" &&
        Number.isFinite(sinceMinutes) &&
        sinceMinutes > 0
          ? currentMs - sinceMinutes * 60 * 1_000
          : undefined;
      const beforeMessageId = input.params?.before_message_id;
      const queryText = input.params?.query?.trim().toLowerCase();

      const allEntries = bucket?.entries ?? [];
      const filtered = allEntries.filter((entry) => {
        if (sinceCutoffMs !== undefined && entry.timestampMs < sinceCutoffMs) {
          return false;
        }
        if (
          typeof beforeMessageId === "number" &&
          Number.isSafeInteger(beforeMessageId) &&
          entry.messageId >= beforeMessageId
        ) {
          return false;
        }
        if (
          queryText &&
          !entry.text.toLowerCase().includes(queryText) &&
          !entry.senderLabel.toLowerCase().includes(queryText) &&
          !(entry.quotedText?.toLowerCase().includes(queryText) ?? false) &&
          !(entry.externalReplyFrom?.toLowerCase().includes(queryText) ?? false)
        ) {
          return false;
        }
        return true;
      });

      const clippedByLimit = filtered.length > limit;
      const entries = clippedByLimit
        ? filtered.slice(filtered.length - limit)
        : filtered;
      const truncated = clippedByLimit || (previous?.evicted ?? false);
      const privacyModeMayHideMessages = visibleProfile !== profileName;

      return {
        chatId: input.chatId,
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        entries: entries.map(({ editDate: _date, updateId: _id, quotedSenderId: _quotedSenderId, ...entry }) => entry),
        truncated,
        bufferSinceMs: bucket?.entries[0]?.timestampMs ?? null,
        privacyModeMayHideMessages,
      };
    },
    clearProfile(profileName) {
      if (visibleProfile === normalizeProfileName(profileName)) visibleProfile = undefined;
      const prefix = `${normalizeProfileName(profileName)}:`;
      for (const key of buckets.keys()) {
        if (key.startsWith(prefix)) buckets.delete(key);
      }
    },
    clearAll() {
      visibleProfile = undefined;
      buckets.clear();
    },
  };
}

export interface TelegramGroupHistoryBatchFilterDeps {
  buffer: Pick<TelegramGroupHistoryBuffer, "recordMessage">;
  getActiveProfileName: () => string | undefined;
  getProfileAccess: () => TelegramProfileAccessConfig | undefined;
  getAllowedUserId: () => number | undefined;
  getBotIdentity: () => { botId?: number; botUsername?: string };
  wantsGroupMessages?: (chatId: number) => boolean;
  isOwnerAccessCommand?: (text: string, botUsername?: string) => boolean;
}

/**
 * Buffers opt-in group messages into RAM before durable journal persistence and omits pure
 * unaddressed background chatter from journal custody when no raw update handlers are registered.
 */
export function createTelegramGroupHistoryBatchFilter(
  deps: TelegramGroupHistoryBatchFilterDeps,
) {
  return <TUpdate extends {
    update_id?: number;
    message?: TelegramGroupHistoryMessageLike;
    edited_message?: TelegramGroupHistoryMessageLike;
  }>(updates: readonly TUpdate[]): readonly TUpdate[] => {
    const durable: TUpdate[] = [];
    const profileName = deps.getActiveProfileName();
    const access = deps.getProfileAccess();
    const ownerUserId = deps.getAllowedUserId();
    const botIdentity = deps.getBotIdentity();

    for (const update of updates) {
      const isEdited = !update.message && !!update.edited_message;
      const message = update.message ?? update.edited_message;
      if (
        !message ||
        !message.chat ||
        (message.chat.type !== "group" && message.chat.type !== "supergroup") ||
        typeof message.chat.id !== "number" ||
        message.chat.id >= 0
      ) {
        durable.push(update);
        continue;
      }

      const rawText = (message.text ?? message.caption ?? "").trim();
      const isOwnerSender =
        ownerUserId !== undefined && message.from?.id === ownerUserId;
      const isOwnerCommand =
        isOwnerSender &&
        !!deps.isOwnerAccessCommand?.(rawText, botIdentity.botUsername);
      const addressing = isTelegramGroupMessageAddressedToBot(
        message,
        botIdentity,
      );
      const addressedToBot = addressing.addressed || isOwnerCommand;

      deps.buffer.recordMessage({
        profileName,
        message,
        access,
        edited: isEdited,
        updateId: update.update_id,
      });

      if (!addressedToBot && !deps.wantsGroupMessages?.(message.chat.id)) {
        // Pure background group chatter stays strictly in ephemeral RAM and never enters durable journal custody.
        continue;
      }
      durable.push(update);
    }

    return durable;
  };
}

export interface TelegramGroupHistoryToolDeps {
  buffer: Pick<TelegramGroupHistoryBuffer, "query">;
  getActiveTurn: () =>
    | {
        chatId: number;
        target?: { chatId: number; threadId?: number };
        surface?: "private" | "guest" | "group";
      }
    | undefined;
  getActiveProfileName: () => string | undefined;
  getProfileAccess?: () => TelegramProfileAccessConfig | undefined;
}

const TELEGRAM_GROUP_HISTORY_PROMPT_SNIPPET =
  "Read recent ephemeral in-memory messages from the current opt-in Telegram group or topic";

const TELEGRAM_GROUP_HISTORY_PROMPT_GUIDELINES = [
  "Use telegram_group_history only when you need recent background context from the current Telegram group chat or forum topic.",
  "Respect privacyModeMayHideMessages: when true, non-mention chatter may not have been delivered to the bot.",
];

/**
 * Registers the read-only `telegram_group_history` tool (`defaultActive: false`),
 * activated only during group turns and strictly locked to the active turn's `(chatId, threadId?)`.
 */
export function registerTelegramGroupHistoryTool(
  pi: ExtensionAPI,
  deps: TelegramGroupHistoryToolDeps,
): void {
  pi.registerTool({
    name: TELEGRAM_GROUP_HISTORY_TOOL_NAME,
    label: "Telegram Group History",
    description:
      "Read recent ephemeral in-memory messages from the current opt-in Telegram group or forum topic. Strictly scoped to the active group turn; never reads other chats or disk.",
    defaultActive: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    promptSnippet: TELEGRAM_GROUP_HISTORY_PROMPT_SNIPPET,
    promptGuidelines: [...TELEGRAM_GROUP_HISTORY_PROMPT_GUIDELINES],
    parameters: Type.Object({
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: TELEGRAM_GROUP_HISTORY_QUERY_MAX_LIMIT,
          description: "Maximum number of recent messages to return (default 50, max 200).",
        }),
      ),
      since_minutes: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description: "Only return messages received within the last N minutes.",
        }),
      ),
      before_message_id: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Only return messages strictly older than this Telegram message_id.",
        }),
      ),
      query: Type.Optional(
        Type.String({
          description: "Optional case-insensitive substring filter over message text, sender labels, quoted text, and external reply attribution.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const turn = deps.getActiveTurn();
      if (!turn || turn.surface !== "group") {
        throw new Error(
          "telegram_group_history is only available during an active Telegram group turn.",
        );
      }
      const result = deps.buffer.query({
        profileName: deps.getActiveProfileName(),
        chatId: turn.chatId,
        threadId: turn.target?.threadId,
        access: deps.getProfileAccess?.(),
        params,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
        details: result,
      };
    },
  });
}
