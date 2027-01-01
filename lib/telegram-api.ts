/**
 * Telegram API transport helpers
 * Zones: telegram transport, filesystem, runtime diagnostics
 *
 * Wraps bot API calls, file uploads/downloads (including voice messages),
 * multipart sending, runtime transport binding, and Telegram temp-file lifecycle.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream, openAsBlob, } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request as requestHttps } from "node:https";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { captureTelegramDrainObserver } from "./machine.ts";
import {
  type TelegramAttachmentRequestCandidate,
  type TelegramAttachmentSource,
  type TelegramExternalReplyInfo,
  type TelegramMessageForwardOrigin,
  type TelegramTextQuote,
} from "./media.ts";
import { resolveTelegramAttachmentsDir } from "./paths.ts";
import { TELEGRAM_ARTIFACT_MAX_BYTES } from "./wire.ts";
import { getTelegramWorkspaceAdmissionPhase, type TelegramWorkspaceAdmissionLedger, type TelegramWorkspaceAdmissionScope } from "./workspace-admission.ts";

const TELEGRAM_API_BASE = "https://api.telegram.org";

export const TELEGRAM_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** First positive safe-integer byte limit among ordered env names, else the caller's default. */
export function getTelegramByteLimitFromEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  defaultValue: number,
): number {
  for (const name of names) {
    const rawValue = env[name]?.trim();
    if (!rawValue) continue;
    const parsed = Number(rawValue);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return defaultValue;
}

function getTelegramApiTempDir(): string {
  return resolveTelegramAttachmentsDir();
}
const TELEGRAM_TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TELEGRAM_DOWNLOAD_RENAME_MAX_ATTEMPTS = 6;
const activeTelegramApiWorkspaceAdmissionOperationIds = new Set<string>();
const TELEGRAM_INBOUND_FILE_MAX_BYTES = getTelegramByteLimitFromEnv(
  process.env,
  ["PI_TELEGRAM_INBOUND_FILE_MAX_BYTES", "TELEGRAM_MAX_FILE_SIZE_BYTES"],
  TELEGRAM_FILE_MAX_BYTES,
);

export type TelegramNetworkFamilyPolicy =
  "auto" | "ipv4" | "ipv6" | "ipv4-fallback";

const TELEGRAM_NETWORK_FAMILY_ENV = "PI_TELEGRAM_NETWORK_FAMILY";
const TELEGRAM_NETWORK_FAMILY_VALUES = new Set<TelegramNetworkFamilyPolicy>([
  "auto",
  "ipv4",
  "ipv6",
  "ipv4-fallback",
]);
type TelegramNetworkFamily = 4 | 6;

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVideo {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudio {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVoice {
  file_id: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAnimation {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramSticker {
  file_id: string;
  emoji?: string;
}

export interface TelegramRichMessage {
  blocks?: unknown[];
  is_rtl?: boolean;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: true;
  date?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  forward_origin?: TelegramMessageForwardOrigin;
  text?: string;
  caption?: string;
  rich_message?: TelegramRichMessage;
  reply_to_message?: TelegramMessage;
  external_reply?: TelegramExternalReplyInfo;
  quote?: TelegramTextQuote;
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  audio?: TelegramAudio;
  voice?: TelegramVoice;
  animation?: TelegramAnimation;
  sticker?: TelegramSticker;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramReactionTypeEmoji {
  type: "emoji";
  emoji: string;
}

export interface TelegramReactionTypeCustomEmoji {
  type: "custom_emoji";
  custom_emoji_id: string;
}

export interface TelegramReactionTypePaid {
  type: "paid";
}

export type TelegramReactionType =
  | TelegramReactionTypeEmoji
  | TelegramReactionTypeCustomEmoji
  | TelegramReactionTypePaid;

export interface TelegramMessageReactionUpdated {
  chat: TelegramChat;
  message_id: number;
  user?: TelegramUser;
  actor_chat?: TelegramChat;
  old_reaction: TelegramReactionType[];
  new_reaction: TelegramReactionType[];
  date: number;
}

export interface TelegramGuestMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  rich_message?: TelegramRichMessage;
  guest_query_id: string;
  guest_bot_caller_user?: TelegramUser;
  guest_bot_caller_chat?: TelegramChat;
  reply_to_message?: TelegramMessage;
  external_reply?: TelegramExternalReplyInfo;
  quote?: TelegramTextQuote;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  message_reaction?: TelegramMessageReactionUpdated;
  guest_message?: TelegramGuestMessage;
  deleted_business_messages?: { message_ids?: unknown };
}

export interface TelegramSentMessage {
  message_id: number;
}

export interface TelegramSentGuestMessage {
  inline_message_id?: string;
}

export interface TelegramReplyParameters {
  message_id: number;
  allow_sending_without_reply?: boolean;
  chat_id?: number;
  message_thread_id?: number;
}

export interface TelegramLinkPreviewOptions {
  is_disabled?: boolean;
}

export type TelegramSendMessageBody = Record<string, unknown> & {
  chat_id: number;
  text: string;
  parse_mode?: "HTML";
  link_preview_options?: TelegramLinkPreviewOptions;
  reply_markup?: unknown;
  reply_parameters?: TelegramReplyParameters;
};

export interface TelegramInputMediaPhoto extends Record<string, unknown> {
  type: "photo";
  media: string;
  has_spoiler?: boolean;
}

export interface TelegramInputMediaVideo extends Record<string, unknown> {
  type: "video";
  media: string;
  thumbnail?: string;
  width?: number;
  height?: number;
  duration?: number;
  supports_streaming?: boolean;
  has_spoiler?: boolean;
}

export interface TelegramInputMediaAnimation extends Record<string, unknown> {
  type: "animation";
  media: string;
  thumbnail?: string;
  width?: number;
  height?: number;
  duration?: number;
  has_spoiler?: boolean;
}

export interface TelegramInputMediaAudio extends Record<string, unknown> {
  type: "audio";
  media: string;
  thumbnail?: string;
  duration?: number;
  performer?: string;
  title?: string;
}

export interface TelegramInputMediaVoiceNote extends Record<string, unknown> {
  type: "voice_note";
  media: string;
  caption?: string;
  parse_mode?: string;
  caption_entities?: unknown[];
  duration?: number;
}

export type TelegramInputRichMessageMediaValue =
  | TelegramInputMediaAnimation
  | TelegramInputMediaAudio
  | TelegramInputMediaPhoto
  | TelegramInputMediaVideo
  | TelegramInputMediaVoiceNote;

export interface TelegramInputRichMessageMedia {
  id: string;
  media: TelegramInputRichMessageMediaValue;
}

type TelegramInputRichMessageCommon = {
  is_rtl?: boolean;
  skip_entity_detection?: boolean;
};

export type TelegramRichText =
  | string
  | TelegramRichText[]
  | { type: "bold" | "code"; text: TelegramRichText };

export type TelegramInputRichBlock =
  | { type: "heading"; text: TelegramRichText; size?: 1 | 2 | 3 }
  | { type: "pre"; text: TelegramRichText; language?: string }
  | {
      type: "details";
      summary: TelegramRichText;
      blocks: TelegramInputRichBlock[];
      is_open?: true;
    };

export type TelegramInputRichDraftBlock =
  TelegramInputRichBlock | { type: "thinking"; text: TelegramRichText };

export type TelegramInputRichMessage = TelegramInputRichMessageCommon &
  (
    | {
        markdown: string;
        html?: never;
        blocks?: never;
        media?: TelegramInputRichMessageMedia[];
      }
    | {
        html: string;
        markdown?: never;
        blocks?: never;
        media?: TelegramInputRichMessageMedia[];
      }
    | {
        blocks: TelegramInputRichBlock[];
        markdown?: never;
        html?: never;
        media?: never;
      }
  );

export type TelegramSendRichMessageBody = Record<string, unknown> & {
  chat_id: number;
  rich_message: TelegramInputRichMessage;
  reply_markup?: unknown;
  reply_parameters?: TelegramReplyParameters;
};

export type TelegramEditMessageTextBody = Record<string, unknown> & {
  chat_id: number;
  message_id: number;
  text?: string;
  rich_message?: TelegramInputRichMessage;
  parse_mode?: "HTML";
  link_preview_options?: TelegramLinkPreviewOptions;
  reply_markup?: unknown;
};

export type TelegramSendMessageDraftBody = Record<string, unknown> & {
  chat_id: number;
  draft_id: number;
  text?: string;
  parse_mode?: string;
  entities?: unknown[];
  message_thread_id?: number;
};

export type TelegramSendRichMessageDraftBody = Record<string, unknown> & {
  chat_id: number;
  draft_id: number;
  rich_message:
    | TelegramInputRichMessage
    | (TelegramInputRichMessageCommon & {
        blocks: TelegramInputRichDraftBlock[];
        markdown?: never;
        html?: never;
        media?: never;
      });
  message_thread_id?: number;
};

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export interface TelegramApiRetryWait {
  method: string;
  delayMs: number;
  attempt: number;
  retryAfterSeconds?: number;
}

/** Process-local resource ownership only; never an execution/transport grant. */
export interface TelegramArtifactReservation { release: () => void }

class TelegramArtifactObserverError extends AggregateError {
  constructor(original: unknown, secondary: unknown[]) {
    super([original, ...secondary], "Artifact observers failed.", { cause: original });
  }
}

type TelegramGuardedIssuance = (loan: import("./locks.ts").TelegramRuntimeStateTransaction, issue: () => void) => void;

export interface TelegramApiCallOptions {
  artifactReservation?: TelegramArtifactReservation;
  /** Local per-call effect authority; independent of source completion and transport ownership. */
  assertAuthority?: () => void;
  signal?: AbortSignal;
  /** Origin-local synchronous guard around request issuance only, not the response lifetime. */
  withRequestIssuance?: (issue: () => Promise<Response>) => Promise<Response>;
  /** Worker-only: finalize a one-shot permit under the elected State loan at native issuance. */
  issueTemporaryDelete?: TelegramGuardedIssuance;
  /** Local, one-shot Workspace registration only. Temporary chooser creation never borrows this grant. */
  issueWorkspaceProvision?: TelegramGuardedIssuance;
  issueRoutingAnswer?: TelegramGuardedIssuance;
  issueTemporaryRouting?: (...args: Parameters<TelegramGuardedIssuance>) => "source-busy" | void;
  /** Local one-shot binding of the initial chooser's exact wire body to its confirmed copy. */
  initialRoutingChooser?: (encoded: string) => TelegramApiCallOptions["issueTemporaryRouting"];
  /** Origin-local observation at the actual HTTP boundary; never transported as authority. */
  onRequestIssued?: () => void;
  /** Private origin-local positive identity observation before late authority checks. */
  onArtifactMessageId?: (messageId: number) => void;
  maxAttempts?: number;
  retryRateLimit?: boolean;
  retrySafety?: "safe" | "non-idempotent";
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Observability hook fired before a 429 retry wait, never for 5xx waits. */
  onRetryWait?: (wait: TelegramApiRetryWait) => void;
  /** Caller-owned expected failure: still thrown, but the caller records the outcome instead of the API log. */
  isExpectedError?: (error: unknown) => boolean;
}

export class TelegramApiAuthorityError extends Error {
  readonly requestIssued: boolean;
  constructor(requestIssued: boolean, options?: ErrorOptions) {
    super("Telegram API call authority is unavailable.", options);
    this.name = "TelegramApiAuthorityError";
    this.requestIssued = requestIssued;
  }
}

/** Recheck caller authority, classifying refusal by whether a Bot API request was already issued. */
export function assertTelegramApiCallAuthority(
  assertAuthority: (() => void) | undefined,
  requestIssued: boolean,
  errorOptions?: ErrorOptions,
): void {
  try {
    assertAuthority?.();
  } catch {
    // Only an observed API failure is a cause; an expired caller is not a transport outcome.
    throw new TelegramApiAuthorityError(requestIssued, errorOptions);
  }
}

interface TelegramGetFileResult {
  file_path: string;
  file_size?: number;
}

/** Only the elected transport may lend State through synchronous native issuance. */
type TelegramStateIssuance = (issue: (loan?: import("./locks.ts").TelegramRuntimeStateTransaction, sourceUnavailable?: () => void) => void, signal?: AbortSignal) => void | Promise<void>;
type TelegramApiRequestAuthority = Required<Pick<TelegramApiCallOptions, "assertAuthority" | "withRequestIssuance">> & {
  runStateIssuance?: TelegramStateIssuance;
};

export interface TelegramFileDownloadOptions extends Pick<TelegramApiCallOptions, "signal" | "assertAuthority" | "withRequestIssuance"> {
  maxFileSizeBytes?: number;
}

export type TelegramGuestCachedMediaResult =
  | {
      type: "document";
      id: string;
      title: string;
      document_file_id: string;
      caption?: string;
      parse_mode?: string;
    }
  | {
      type: "photo";
      id: string;
      photo_file_id: string;
      caption?: string;
      parse_mode?: string;
    }
  | {
      type: "audio";
      id: string;
      audio_file_id: string;
      caption?: string;
      parse_mode?: string;
    }
  | {
      type: "voice";
      id: string;
      voice_file_id: string;
      title: string;
      caption?: string;
      parse_mode?: string;
    };

export interface TelegramAnswerGuestQueryOptions {
  parseMode?: string;
  richMessage?: TelegramInputRichMessage;
  result?: TelegramGuestCachedMediaResult;
}

export interface TelegramEditGuestInlineMessageContent {
  /** Cached media only: inline edits cannot upload a new local file. */
  media?: { type: "photo" | "document" | "audio"; media: string; caption?: string };
  text?: string;
  richMessage?: TelegramInputRichMessage;
  parseMode?: "HTML";
}

export interface TelegramAnswerCallbackQueryOptions extends Pick<
  TelegramApiCallOptions,
  "assertAuthority" | "withRequestIssuance"
> {
  recordRuntimeEvent?: (
    kind: "api",
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramApiClient {
  reserveArtifact?: () => TelegramArtifactReservation | undefined;
  call: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  callArtifactBytes?: <TResponse>(
    fields: Record<string, string>, bytes: Uint8Array, fileName: string, options: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  callMultipart: <TResponse>(
    method: string,
    fields: Record<string, string>,
    fileField: string,
    filePath: string,
    fileName: string,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  downloadFile: (
    fileId: string,
    suggestedName: string,
    tempDir: string,
    options?: TelegramFileDownloadOptions,
  ) => Promise<string>;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  answerGuestQuery?: (
    guestQueryId: string,
    text?: string,
    options?: TelegramAnswerGuestQueryOptions,
  ) => Promise<void>;
}

export interface TelegramApiTargetActivityRuntime {
  begin: (method: string, body: Record<string, unknown>) => () => void;
  hasPendingTarget: (target: { chatId: number; threadId?: number }) => boolean;
  listPendingTargets: () => { chatId: number; threadId: number }[];
  listPendingChats: () => number[];
}

function parseTelegramApiTargetInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d+$/u.test(value)
        ? Number(value)
        : undefined;
  return parsed !== undefined && Number.isSafeInteger(parsed)
    ? parsed
    : undefined;
}

export function createTelegramApiTargetActivityRuntime(deps: {
  captureDrain?: () => (() => void) | undefined;
} = {}): TelegramApiTargetActivityRuntime {
  const pending = new Map<
    string,
    {
      target: { chatId: number; threadId: number };
      count: number;
    }
  >();
  const pendingChats = new Map<number, number>();
  const messageScopedMethods = new Set([
    "deleteMessage",
    "editMessageCaption",
    "editMessageReplyMarkup",
    "editMessageText",
  ]);
  return {
    begin(method, body) {
      const chatId = parseTelegramApiTargetInteger(body.chat_id);
      const threadId = parseTelegramApiTargetInteger(body.message_thread_id);
      const messageId = parseTelegramApiTargetInteger(body.message_id);
      const chatScoped =
        chatId !== undefined &&
        threadId === undefined &&
        messageId !== undefined &&
        messageScopedMethods.has(method);
      if (chatId === undefined || (threadId === undefined && !chatScoped)) {
        return () => undefined;
      }
      const key = threadId === undefined ? undefined : `${chatId}:${threadId}`;
      if (key) {
        const existing = pending.get(key);
        if (existing) existing.count += 1;
        else
          pending.set(key, {
            target: { chatId, threadId: threadId! },
            count: 1,
          });
      } else {
        pendingChats.set(chatId, (pendingChats.get(chatId) ?? 0) + 1);
      }
      const notifyDrained = captureTelegramDrainObserver(deps.captureDrain);
      let completed = false;
      return () => {
        if (completed) return;
        completed = true;
        if (!key) {
          const count = pendingChats.get(chatId);
          if (!count || count <= 1) { pendingChats.delete(chatId); notifyDrained(); }
          else pendingChats.set(chatId, count - 1);
          return;
        }
        const current = pending.get(key);
        if (!current || current.count <= 1) { pending.delete(key); notifyDrained(); }
        else current.count -= 1;
      };
    },
    hasPendingTarget(target) {
      return (
        pendingChats.has(target.chatId) ||
        (target.threadId !== undefined &&
          pending.has(`${target.chatId}:${target.threadId}`))
      );
    },
    listPendingTargets() {
      return Array.from(pending.values(), ({ target }) => ({ ...target }));
    },
    listPendingChats() {
      return Array.from(pendingChats.keys());
    },
  };
}

export function createTelegramApiTargetTrackingClient(
  client: TelegramApiClient,
  activity: TelegramApiTargetActivityRuntime,
): TelegramApiClient {
  const track = async <T>(
    method: string,
    body: Record<string, unknown>,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const end = activity.begin(method, body);
    try {
      return await operation();
    } finally {
      end();
    }
  };
  return {
    call: (method, body, options) =>
      track(method, body, () => client.call(method, body, options)),
    ...(client.reserveArtifact ? { reserveArtifact: client.reserveArtifact } : {}),
    ...(client.callArtifactBytes ? { callArtifactBytes: <T>(fields: Record<string, string>, bytes: Uint8Array, name: string, options: TelegramApiCallOptions) =>
      track("sendDocument", fields, () => client.callArtifactBytes!<T>(fields, bytes, name, options)) } : {}),
    callMultipart: (method, fields, fileField, filePath, fileName, options) =>
      track(method, fields, () =>
        client.callMultipart(
          method,
          fields,
          fileField,
          filePath,
          fileName,
          options,
        ),
      ),
    downloadFile: client.downloadFile,
    answerCallbackQuery: client.answerCallbackQuery,
    ...(client.answerGuestQuery
      ? { answerGuestQuery: client.answerGuestQuery }
      : {}),
  };
}

export type TelegramApiWorkspaceAdmissionPort = Pick<
  TelegramWorkspaceAdmissionLedger,
  "acquireAdmission" | "releaseAdmission"
>;

export class TelegramApiWorkspaceAdmissionError extends Error {
  readonly code:
    "blocked" | "unavailable" | "release-lost" | "duplicate-operation";

  constructor(
    code: TelegramApiWorkspaceAdmissionError["code"],
    message: string,
  ) {
    super(message);
    this.name = "TelegramApiWorkspaceAdmissionError";
    this.code = code;
  }
}

export function isTelegramTypingChatAction(
  method: string,
  body: Record<string, unknown>,
): boolean {
  return method === "sendChatAction" && body.action === "typing";
}

export function getTelegramApiWorkspaceAdmissionScope(
  body: Record<string, unknown>,
): TelegramWorkspaceAdmissionScope | undefined {
  if (!("chat_id" in body)) return undefined;
  const chatId = parseTelegramApiTargetInteger(body.chat_id);
  if (chatId === undefined || chatId === 0) return { kind: "profile" };
  if (!("message_thread_id" in body) || body.message_thread_id === undefined) {
    return { kind: "chat", chatId };
  }
  const threadId = parseTelegramApiTargetInteger(body.message_thread_id);
  if (threadId === undefined || threadId <= 0) return { kind: "profile" };
  return { kind: "target", target: { chatId, threadId } };
}

export function createTelegramApiWorkspaceAdmissionClient(
  client: TelegramApiClient,
  admission:
    | TelegramApiWorkspaceAdmissionPort
    | (() => TelegramApiWorkspaceAdmissionPort | undefined),
  options: {
    captureAuthority?: () => (() => boolean) | undefined;
    onReleaseError?: (error: unknown, method: string) => void;
    createOperationId?: () => string;
  } = {},
): TelegramApiClient {
  const admit = async <T, B extends Record<string, unknown>>(
    method: string,
    body: B,
    callOptions: TelegramApiCallOptions | undefined,
    operation: (payload: B, options: TelegramApiCallOptions | undefined, bytes?: Uint8Array) => Promise<T>,
    bytes?: Uint8Array,
  ): Promise<T> => {
    if (!("chat_id" in body)) return operation(body, callOptions, bytes);
    const currentAdmission =
      typeof admission === "function" ? admission() : admission;
    if (!currentAdmission) {
      throw new TelegramApiWorkspaceAdmissionError(
        "unavailable",
        "Telegram API Workspace admission authority is unavailable.",
      );
    }
    const operationId = `api:${(options.createOperationId ?? randomUUID)()}`;
    if (activeTelegramApiWorkspaceAdmissionOperationIds.has(operationId)) {
      throw new TelegramApiWorkspaceAdmissionError(
        "duplicate-operation",
        "Telegram API Workspace admission operation is already active.",
      );
    }
    activeTelegramApiWorkspaceAdmissionOperationIds.add(operationId);
    try {
      const phase = getTelegramWorkspaceAdmissionPhase(currentAdmission);
      const current = phase && options.captureAuthority?.();
      const assertOwner = () => {
        if (!current?.() || (typeof admission === "function" && admission() !== currentAdmission))
          throw new TelegramApiAuthorityError(false);
      };
      // Never run the caller's full authority proof inside the State transaction.
      if (current) body = structuredClone(body);
      const scope = getTelegramApiWorkspaceAdmissionScope(body);
      if (!scope) throw new TelegramApiAuthorityError(false);
      const acquire = (ports: TelegramApiWorkspaceAdmissionPort) => ports.acquireAdmission({
        operationId, operationKind: `api.${method}`, scope,
      });
      let acquired: ReturnType<typeof acquire> | undefined;
      if (phase && current) {
        const original = callOptions?.assertAuthority;
        callOptions = { ...callOptions, assertAuthority() { assertOwner(); original?.(); } };
        if (bytes) {
          if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > TELEGRAM_ARTIFACT_MAX_BYTES)
            throw new TypeError("Artifact bytes must be bounded and nonempty.");
          bytes = new Uint8Array(bytes);
        }
        const waiting = phase(ports => { assertOwner(); acquired = acquire(ports); });
        if (waiting) await waiting;
      } else acquired = acquire(currentAdmission);
      if (!acquired) throw new TelegramApiAuthorityError(false);
      if (acquired.kind === "blocked") {
        throw new TelegramApiWorkspaceAdmissionError(
          "blocked",
          acquired.reason === "retirement-fenced"
            ? "Telegram API target is temporarily unavailable during Workspace retirement."
            : `Telegram API Workspace admission blocked: ${acquired.reason}.`,
        );
      }
      try {
        if (current) {
          assertOwner();
          callOptions?.signal?.throwIfAborted();
          assertTelegramApiCallAuthority(callOptions?.assertAuthority, false);
        }
        return await operation(body, callOptions, bytes);
      } finally {
        try {
          const { lease } = acquired;
          let released = false;
          const release = (ports: TelegramApiWorkspaceAdmissionPort) => { released = ports.releaseAdmission(lease); };
          const waiting = phase ? phase(release) : release(currentAdmission);
          if (waiting) await waiting;
          if (!released) {
            throw new TelegramApiWorkspaceAdmissionError(
              "release-lost",
              "Telegram API Workspace admission lease disappeared before release.",
            );
          }
        } catch (error) {
          try {
            options.onReleaseError?.(error, method);
          } catch {
            // Diagnostics cannot convert an already-settled API request into replay.
          }
        }
      }
    } finally {
      activeTelegramApiWorkspaceAdmissionOperationIds.delete(operationId);
    }
  };
  return {
    call: (method, body, callOptions) =>
      isTelegramTypingChatAction(method, body)
        ? client.call(method, body, callOptions)
        : admit(method, body, callOptions, (payload, opts) => client.call(method, payload, opts)),
    ...(client.reserveArtifact ? { reserveArtifact: client.reserveArtifact } : {}),
    ...(client.callArtifactBytes ? { callArtifactBytes: <T>(fields: Record<string, string>, bytes: Uint8Array, name: string, options: TelegramApiCallOptions) =>
      admit("sendDocument", fields, options, (payload, opts, data) => client.callArtifactBytes!<T>(payload, data!, name, opts!), bytes) } : {}),
    callMultipart: (
      method,
      fields,
      fileField,
      filePath,
      fileName,
      callOptions,
    ) =>
      admit(method, fields, callOptions, (payload, opts) =>
        client.callMultipart(method, payload, fileField, filePath, fileName, opts),
      ),
    downloadFile: client.downloadFile,
    answerCallbackQuery: client.answerCallbackQuery,
    ...(client.answerGuestQuery
      ? { answerGuestQuery: client.answerGuestQuery }
      : {}),
  };
}

export interface TelegramBridgeApiRuntimeDeps {
  captureRequestErrorHandler?: (
    body: Record<string, unknown>,
  ) => ((error: unknown) => Promise<void>) | undefined;
  client: TelegramApiClient;
  tempDir: string;
  maxFileSizeBytes: number;
  tempFileMaxAgeMs: number;
  /** Bot `@username` (or numeric id) naming private-chat attachments. */
  getBotScope?: () => string | undefined;
  recordRuntimeEvent: (
    kind: "api" | "multipart" | "download",
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
  now?: () => number;
  chatActionMinIntervalMs?: number;
  chatActionMaxGates?: number;
}

/** UI caller-lifetime checks may fence IPC issuance/ACK; they are never remote execution grants. */
export type TelegramApiUiAuthorityOptions = (
  | { assertAuthority?: TelegramApiCallOptions["assertAuthority"]; assertLocalAuthority?: never }
  | { assertAuthority?: never; assertLocalAuthority: NonNullable<TelegramApiCallOptions["assertAuthority"]> }
) & {
  /** @internal Original group source, independent of visible reply-header deduplication. */
  groupReplySourceId?: number;
  /** @internal Data from this original native edit only, never a publication or execution grant. */
  onNativeEditResult?: (result: unknown) => void;
};

/** @internal Capture callable identity before ownership observations or asynchronous work. */
export function captureTelegramUiAuthorityOptions(options?: TelegramApiUiAuthorityOptions): TelegramApiUiAuthorityOptions | undefined {
  const authority = options?.assertAuthority, local = options?.assertLocalAuthority;
  if (authority && local) throw new TypeError("UI authority scope must be explicit.");
  return authority ? { assertAuthority: authority } : local ? { assertLocalAuthority: local } : undefined;
}

/** The single caller-lifetime fence of a captured UI authority scope, whichever kind it carries. */
export function getTelegramUiAuthorityAssertion(options?: TelegramApiUiAuthorityOptions): (() => void) | undefined {
  return options?.assertAuthority ?? options?.assertLocalAuthority;
}

function captureNativeEditObserver(options?: TelegramApiUiAuthorityOptions): ((result: unknown) => void) | undefined {
  const field = options && Object.getOwnPropertyDescriptor(options, "onNativeEditResult");
  if (field && (!("value" in field) || field.value !== undefined && typeof field.value !== "function"))
    throw new TypeError("Native edit observer must be a data function or omitted.");
  return field?.value as ((result: unknown) => void) | undefined;
}

function telegramUiCallOptions(options?: TelegramApiUiAuthorityOptions): TelegramApiCallOptions | undefined {
  const captured = captureTelegramUiAuthorityOptions(options);
  return captured?.assertLocalAuthority
    ? { assertAuthority: captured.assertLocalAuthority, maxAttempts: 1, retrySafety: "non-idempotent" }
    : captured;
}

/** Typing issuance guard is local authority, never Bot API body or IPC data. */
export interface TelegramTypingActionOptions extends Pick<TelegramApiCallOptions, "assertAuthority"> {
  message_thread_id?: number;
  /** Diagnostic observation only: an ended loop does not grant issuance, success or retry. */
  isCancelled?: () => boolean;
}

export interface TelegramArtifactTransport {
  isCurrent: () => boolean;
  send: (input: { bytes: Uint8Array; fileName: string; caption?: string; expiresAt: number; signal: AbortSignal; assertAuthority: () => void }) => Promise<{
    effect: "sent" | "not-issued" | "rejected" | "unknown"; reason: string; messageId?: number;
  }>;
}

export interface TelegramBridgeApiRuntime extends Pick<
  TelegramApiClient,
  "call" | "callMultipart" | "callArtifactBytes" | "reserveArtifact"
> {
  /** Original local direct publisher; unavailable follower provenance never enables common question coordination. */
  captureQuestionAuthority?: () => (() => void) | undefined;
  captureArtifactTransport?: (target: { chatId: number; threadId?: number }) => TelegramArtifactTransport | undefined;
  downloadFile: (
    fileId: string,
    suggestedName: string,
    source?: TelegramAttachmentSource,
  ) => Promise<string>;
  deleteWebhook: (signal?: AbortSignal) => Promise<boolean>;
  getUpdates: (
    body: Record<string, unknown>,
    signal?: AbortSignal,
    assertAuthority?: () => void,
  ) => Promise<TelegramUpdate[]>;
  setMyCommands: (
    commands: readonly { command: string; description: string }[],
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<boolean>;
  sendChatAction: (
    chatId: number,
    action: string,
    options?: Pick<TelegramTypingActionOptions, "message_thread_id" | "assertAuthority">,
  ) => Promise<boolean>;
  sendTypingAction: (
    chatId: number,
    options?: TelegramTypingActionOptions,
  ) => Promise<unknown>;
  sendRecordVoiceAction: (
    chatId: number,
    options?: { message_thread_id?: number },
  ) => Promise<unknown>;
  sendMessageDraft: (
    chatId: number,
    draftId: number,
    text?: string,
    options?: {
      parse_mode?: string;
      entities?: unknown[];
      message_thread_id?: number;
    },
  ) => Promise<boolean>;
  sendMessage: (
    body: TelegramSendMessageBody,
    options?: TelegramApiUiAuthorityOptions,
  ) => Promise<TelegramSentMessage>;
  sendRichMessage: (
    body: TelegramSendRichMessageBody,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<TelegramSentMessage>;
  sendRichMessageDraft: (
    body: TelegramSendRichMessageDraftBody,
  ) => Promise<boolean>;
  editMessageText: (
    body: TelegramEditMessageTextBody,
    options?: TelegramApiUiAuthorityOptions,
  ) => Promise<"edited" | "unchanged">;
  editMessageReplyMarkup: (
    chatId: number,
    messageId: number,
    replyMarkup: unknown,
    options?: TelegramApiUiAuthorityOptions,
  ) => Promise<void | "edited">;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
    options?: TelegramApiUiAuthorityOptions,
  ) => Promise<void>;
  answerGuestQuery: (
    guestQueryId: string,
    text?: string,
    options?: TelegramAnswerGuestQueryOptions,
  ) => Promise<void>;
  /**
   * Answers the guest query and retains the sent inline message id for final
   * text or cached-media replacement. Requires direct transport ownership;
   * actual guest-media rendering remains live-client gated.
   */
  answerGuestQueryForInlineMessage: (
    guestQueryId: string,
    text?: string,
    options?: TelegramAnswerGuestQueryOptions,
  ) => Promise<string | undefined>;
  editGuestInlineMessage: (
    inlineMessageId: string,
    content: TelegramEditGuestInlineMessageContent,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  deleteMessage: (chatId: number, messageId: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
  prepareTempDir: () => Promise<number>;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

/** Names follow `<kind>-<scope>-<messageId>[-<index>][-<name>|.<ext>]`. */
/**
 * `scope` is the bot `@username` (id fallback) in a private chat and the public chat `@username` (id fallback) elsewhere.
 * A negative chat id loses its sign, so the name never contains two adjacent dashes.
 */
export function createTelegramAttachmentFileName(
  source: TelegramAttachmentSource,
  generatedName: string,
  botScope?: string,
): string {
  const chat = source.chat;
  const clean = (value: string): string =>
    sanitizeFileName(value.replace(/^@/u, "")).replace(/^[-.]+/u, "");
  const scope = source.scope
    ? clean(source.scope)
    : chat?.type === "private" || !chat
      ? botScope
        ? clean(botScope)
        : chat
          ? String(Math.abs(chat.id))
          : ""
      : chat.username
        ? clean(chat.username)
        : String(Math.abs(chat.id));
  const dot = generatedName.lastIndexOf(".");
  const extension = dot > 0 ? sanitizeFileName(generatedName.slice(dot)) : "";
  const tail = source.userFileName
    ? `-${clean(source.userFileName)}`
    : extension;
  return (
    [sanitizeFileName(source.kind), scope, String(source.messageId)]
      .filter(Boolean)
      .join("-") +
    (source.index !== undefined ? `-${source.index}` : "") +
    tail
  );
}

class TelegramApiMalformedSuccessError extends Error {
  constructor(method: string, detail: string) {
    super(`Telegram API ${method} ${detail}`);
    this.name = "TelegramApiMalformedSuccessError";
  }
}

export class TelegramApiCommitUnknownError extends Error {
  readonly kind = "commit-unknown" as const;
  readonly method: string;
  override readonly cause: unknown;

  constructor(method: string, cause: unknown) {
    super(`Telegram API ${method} may have committed before transport failed.`);
    this.name = "TelegramApiCommitUnknownError";
    this.method = method;
    this.cause = cause;
  }
}

export function isTelegramApiCommitUnknownError(
  error: unknown,
): error is TelegramApiCommitUnknownError {
  return error instanceof TelegramApiCommitUnknownError;
}

interface TelegramApiStructuredRejection {
  readonly method: string;
  readonly httpStatus: number;
  readonly errorCode: number;
  readonly description: string;
}

class TelegramApiHttpError extends Error {
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly rejectedRequestMethod: string | undefined;
  readonly structuredRejection: TelegramApiStructuredRejection | undefined;
  requestTarget?: { chatId: number; threadId: number };
  constructor(
    message: string,
    status: number | undefined,
    retryAfterSeconds: number | undefined,
    rejectedRequestMethod?: string,
    structuredRejection?: TelegramApiStructuredRejection,
  ) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.rejectedRequestMethod = rejectedRequestMethod;
    this.structuredRejection = structuredRejection;
  }
}

function attachTelegramApiRequestTarget(
  error: unknown,
  body: Record<string, unknown> | Record<string, string>,
): void {
  if (!(error instanceof TelegramApiHttpError)) return;
  const chatId = Number(body.chat_id);
  const threadId = Number(body.message_thread_id);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(threadId)) return;
  error.requestTarget = { chatId, threadId };
}

export class TelegramApiStaleTargetError extends Error {
  readonly requestTarget: { chatId: number; threadId: number };

  constructor(
    message: string,
    requestTarget: { chatId: number; threadId: number },
  ) {
    super(message);
    this.name = "TelegramApiStaleTargetError";
    this.requestTarget = { ...requestTarget };
  }
}

/** A follower API refusal; legacy text alone does not prove the request was rejected before execution. */
export class TelegramApiFollowerNotAllowedError extends Error {
  readonly requestTarget: { chatId: number; threadId: number } | undefined;
  /** Present only after a structured pre-execution refusal matches the requested API method. */
  readonly rejectedRequestMethod: string | undefined;

  constructor(
    message: string,
    requestTarget?: { chatId: number; threadId: number },
    rejectedRequestMethod?: string,
  ) {
    super(message);
    this.name = "TelegramApiFollowerNotAllowedError";
    this.requestTarget = requestTarget ? { ...requestTarget } : undefined;
    this.rejectedRequestMethod = rejectedRequestMethod;
  }
}

/** Deterministic local inbound limit: a valid known byte count exceeds the configured cap. */
export class TelegramInboundFileSizeLimitError extends Error {
  readonly kind = "inbound-file-size-limit" as const;
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    super(`Telegram file exceeds size limit (${sizeBytes} bytes > ${maxBytes} bytes)`);
    this.name = "TelegramInboundFileSizeLimitError";
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

export function isTelegramInboundFileSizeLimitError(
  error: unknown,
): error is TelegramInboundFileSizeLimitError {
  return (
    error instanceof TelegramInboundFileSizeLimitError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { kind?: unknown }).kind === "inbound-file-size-limit")
  );
}

/** Only a non-success response from the file body endpoint, never getFile or local I/O. */
export class TelegramFileContentHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Failed to download Telegram file: ${status}`);
    this.status = status;
    this.name = "TelegramFileContentHttpError";
  }
}

/** Telegram refused getFile because its cloud-side file exceeds the Bot API download limit. */
export class TelegramCloudFileTooBigError extends Error {
  readonly kind = "cloud-file-too-big" as const;

  constructor() {
    super("Telegram API getFile failed: HTTP 400: Bad Request: file is too big");
    this.name = "TelegramCloudFileTooBigError";
  }
}

export function isTelegramCloudFileTooBigError(
  error: unknown,
): error is TelegramCloudFileTooBigError {
  return (
    error instanceof TelegramCloudFileTooBigError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { kind?: unknown }).kind === "cloud-file-too-big")
  );
}

/**
 * Telegram permanently rejected getFile because a nonempty file_id could not be
 * decoded and validated locally by TDLib (pinned tdlib/telegram-bot-api@5df614c
 * Client.cpp L7989-8007, L9576, L17810 and tdlib/td@f10611e Requests.cpp L3005).
 */
export class TelegramFileIdInvalidError extends Error {
  readonly kind = "file-id-invalid" as const;

  constructor() {
    super("Telegram API getFile failed: HTTP 400: Bad Request: invalid file_id");
    this.name = "TelegramFileIdInvalidError";
  }
}

export function isTelegramFileIdInvalidError(
  error: unknown,
): error is TelegramFileIdInvalidError {
  return error instanceof TelegramFileIdInvalidError;
}

export function getTelegramApiErrorRequestTarget(
  error: unknown,
): { chatId: number; threadId: number } | undefined {
  const target =
    error instanceof TelegramApiHttpError ||
    error instanceof TelegramApiStaleTargetError
      ? error.requestTarget
      : undefined;
  return target ? { ...target } : undefined;
}

export function isTelegramStaleTargetHttpError(error: unknown): boolean {
  if (!(error instanceof TelegramApiHttpError) || error.status !== 400)
    return false;
  return /^Telegram API \w+ failed: HTTP 400: Bad Request: (message thread not found|thread not found|topic not found|topic deleted|topic closed|thread closed|forum topic closed|message thread closed|topic_id_invalid|topic_closed)$/i.test(
    error.message,
  );
}

/** Reconstitute only a method-bound negative ACK from the guarded shared-host broker. */
export function telegramSharedRequestRejection(method: "editMessageText" | "editMessageMedia" | "sendMessage", message: string): Error {
  return new TelegramApiHttpError(message, undefined, undefined, method);
}

/** Only a parsed Telegram rejection of this method proves a request had no effect. */
export function isTelegramApiRequestRejected(
  error: unknown,
  method: string,
): boolean {
  if (error instanceof TelegramArtifactObserverError) error = error.cause;
  return (
    error instanceof TelegramApiHttpError &&
    error.rejectedRequestMethod !== undefined &&
    error.rejectedRequestMethod === method
  );
}

export function isTelegramMessageNotModifiedError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes("message is not modified")
  );
}

/** Telegram refused the answer because the tap is too old or its ID is unknown; the toast can never be shown. */
export function isTelegramCallbackQueryExpiredError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /query is too old|query ID is invalid/u.test(error.message)
  );
}

const TELEGRAM_RETRY_SAFE_METHODS = new Set([
  "answerCallbackQuery",
  "closeForumTopic",
  "deleteForumTopic",
  "deleteMessage",
  "deleteWebhook",
  "editForumTopic",
  "editMessageCaption",
  "editMessageReplyMarkup",
  "editMessageText",
  "getChat",
  "getFile",
  "getMe",
  "getUpdates",
  "sendChatAction",
  "sendMessageDraft",
  "sendRichMessageDraft",
  "setMyCommands",
]);

export function isTelegramApiMethodRetrySafe(method: string): boolean {
  return TELEGRAM_RETRY_SAFE_METHODS.has(method);
}

export function isRetryableTelegramApiError(error: unknown): boolean {
  return (
    error instanceof TelegramApiHttpError &&
    (error.status === 429 ||
      (error.status !== undefined && error.status >= 500))
  );
}

export function getTelegramApiRetryAfterMs(error: unknown): number | undefined {
  return error instanceof TelegramApiHttpError &&
    error.retryAfterSeconds !== undefined
    ? Math.max(0, error.retryAfterSeconds * 1000)
    : undefined;
}

/**
 * A rate-limit response asking for longer than this is surfaced at once instead of
 * holding the caller, its Workspace lease and its pending reply for hours.
 */
export const TELEGRAM_API_MAX_RETRY_AFTER_MS = 120_000;

export function isTelegramMessageUnavailableError(error: unknown): boolean {
  return (
    error instanceof TelegramApiHttpError &&
    error.status === 400 &&
    /Bad Request: (message to edit not found|message not found|message_id_invalid)/iu.test(
      error.message,
    )
  );
}

function getTelegramRetryDelayMs(
  error: unknown,
  attempt: number,
  baseDelayMs: number,
): number {
  if (
    error instanceof TelegramApiHttpError &&
    error.retryAfterSeconds !== undefined
  ) {
    return Math.max(0, error.retryAfterSeconds * 1000);
  }
  return Math.max(0, baseDelayMs * 2 ** attempt);
}

function getTelegramApiAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function throwIfTelegramApiCallAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw getTelegramApiAbortReason(signal);
}

function sleepTelegramRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(getTelegramApiAbortReason(signal));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(getTelegramApiAbortReason(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function assertTelegramFileSizeWithinLimit(
  size: number | undefined,
  maxFileSizeBytes: number | undefined,
): void {
  if (size === undefined || maxFileSizeBytes === undefined) return;
  if (size <= maxFileSizeBytes) return;
  if (
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    Number.isSafeInteger(maxFileSizeBytes) &&
    maxFileSizeBytes >= 0
  ) {
    throw new TelegramInboundFileSizeLimitError(size, maxFileSizeBytes);
  }
  throw new Error(
    `Telegram file exceeds size limit (${size} bytes > ${maxFileSizeBytes} bytes)`,
  );
}

function createTelegramDownloadLimitTransform(
  maxFileSizeBytes: number | undefined,
): Transform {
  let downloadedBytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloadedBytes += chunk.byteLength;
      try {
        assertTelegramFileSizeWithinLimit(downloadedBytes, maxFileSizeBytes);
        callback(undefined, chunk);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
}

async function writeTelegramDownloadResponse(
  response: Response,
  targetPath: string,
  maxFileSizeBytes: number | undefined,
): Promise<void> {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    assertTelegramFileSizeWithinLimit(buffer.byteLength, maxFileSizeBytes);
    await writeFile(targetPath, buffer, { mode: 0o600 });
    return;
  }
  await pipeline(
    Readable.from(response.body, { objectMode: false }),
    createTelegramDownloadLimitTransform(maxFileSizeBytes),
    createWriteStream(targetPath, { mode: 0o600 }),
  );
}

async function publishTelegramDownload(
  partPath: string,
  targetPath: string,
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    throwIfTelegramApiCallAborted(signal);
    try {
      await rename(partPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // Windows may briefly deny replacement while another publisher/scanner holds the file.
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES") ||
        attempt + 1 >= TELEGRAM_DOWNLOAD_RENAME_MAX_ATTEMPTS
      )
        throw error;
      await sleepTelegramRetry(50 * 2 ** attempt, signal);
    }
  }
}

async function removeTelegramPartialDownload(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // ignore
  }
}

async function parseTelegramApiResponse<TResponse>(
  response: Response,
  method: string,
): Promise<TelegramApiResponse<TResponse>> {
  let data: TelegramApiResponse<TResponse> | undefined;
  try {
    if (typeof response.text === "function") {
      const text = await response.text();
      data = text
        ? (JSON.parse(text) as TelegramApiResponse<TResponse>)
        : undefined;
    } else {
      data = (await response.json()) as TelegramApiResponse<TResponse>;
    }
  } catch {
    data = undefined;
  }
  if (response.ok === false) {
    const status = `HTTP ${response.status}`;
    const description = data?.description ? `: ${data.description}` : "";
    const retryAfterHeader = response.headers?.get("retry-after");
    const retryAfterSeconds =
      data?.parameters?.retry_after ??
      (retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : undefined);
    const structuredRejection =
      data?.ok === false &&
      typeof data.error_code === "number" &&
      typeof data.description === "string"
        ? {
            method,
            httpStatus: response.status,
            errorCode: data.error_code,
            description: data.description,
          }
        : undefined;
    throw new TelegramApiHttpError(
      `Telegram API ${method} failed: ${status}${description}`,
      response.status,
      Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined,
      data?.ok === false &&
        data.error_code === response.status &&
        [400, 401, 403, 404, 429].includes(response.status)
        ? method
        : undefined,
      structuredRejection,
    );
  }
  if (!data) {
    throw new TelegramApiMalformedSuccessError(method, "returned invalid JSON");
  }
  return data;
}

function unwrapTelegramApiResult<TResponse>(
  method: string,
  data: TelegramApiResponse<TResponse>,
): TResponse {
  if (data.ok && data.result === undefined) {
    throw new TelegramApiMalformedSuccessError(method, "returned no result");
  }
  if (!data.ok) {
    throw new Error(data.description || `Telegram API ${method} failed`);
  }
  return data.result as TResponse;
}

function getTelegramNetworkFamilyPolicy(
  env: NodeJS.ProcessEnv = process.env,
): TelegramNetworkFamilyPolicy {
  const value = env[TELEGRAM_NETWORK_FAMILY_ENV]?.trim().toLowerCase();
  if (
    TELEGRAM_NETWORK_FAMILY_VALUES.has(value as TelegramNetworkFamilyPolicy)
  ) {
    return value as TelegramNetworkFamilyPolicy;
  }
  return "ipv4-fallback";
}

function getTelegramNetworkFamily(
  policy: TelegramNetworkFamilyPolicy,
): TelegramNetworkFamily | undefined {
  if (policy === "ipv4") return 4;
  if (policy === "ipv6") return 6;
  return undefined;
}

function isTelegramTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
    return true;
  }
  if (error instanceof AggregateError) return true;
  const code = getErrorCode(error);
  if (
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH" ||
    code === "ECONNRESET" ||
    code === "EAI_AGAIN"
  ) {
    return true;
  }
  return isTelegramTransportFailure(error.cause);
}

function getTelegramRequestBodyBuffer(
  body: BodyInit | null | undefined,
): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new Error("Unsupported Telegram HTTPS request body");
}

async function buildTelegramMultipartBody(
  fields: Record<string, string>,
  fileField: string,
  fileBlob: Blob,
  fileName: string,
): Promise<{ body: Buffer; contentType: string }> {
  const boundary = `pi-telegram-${randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"\r\nContent-Type: ${fileBlob.type || "application/octet-stream"}\r\n\r\n`,
    ),
    Buffer.from(await fileBlob.arrayBuffer()),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function telegramHttpsFetch(
  input: string | URL | Request,
  init: RequestInit,
  family: TelegramNetworkFamily,
): Promise<Response> {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  const body = getTelegramRequestBodyBuffer(init.body);
  const headers = new Headers(init.headers);
  if (body && !headers.has("content-length")) {
    headers.set("content-length", String(body.byteLength));
  }
  return new Promise<Response>((resolve, reject) => {
    const req = requestHttps(
      url,
      {
        method: init.method ?? "GET",
        family,
        headers: Object.fromEntries(headers.entries()),
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) responseHeaders.set(key, value.join(", "));
          else if (value !== undefined) responseHeaders.set(key, String(value));
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status: res.statusCode ?? 200,
            statusText: res.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );
    req.on("error", reject);
    if (init.signal) {
      if (init.signal.aborted)
        req.destroy(new DOMException("Aborted", "AbortError"));
      else {
        init.signal.addEventListener(
          "abort",
          () => req.destroy(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }
    }
    req.end(body);
  });
}

let telegramHttpsFetchForTesting: typeof telegramHttpsFetch | undefined;

export function setTelegramApiHttpsFetchForTesting(
  fetchImpl: typeof telegramHttpsFetch | undefined,
): () => void {
  const previous = telegramHttpsFetchForTesting;
  telegramHttpsFetchForTesting = fetchImpl;
  return () => {
    telegramHttpsFetchForTesting = previous;
  };
}

async function telegramFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  family?: TelegramNetworkFamily,
): Promise<Response> {
  if (!family) return fetch(input, init);
  return (telegramHttpsFetchForTesting ?? telegramHttpsFetch)(
    input,
    init,
    family,
  );
}

async function callTelegramTransportRequest(
  request: (family?: TelegramNetworkFamily) => Promise<Response>,
  allowFallback = true,
): Promise<Response> {
  const policy = getTelegramNetworkFamilyPolicy();
  if (policy === "auto") return request();
  const family = getTelegramNetworkFamily(policy);
  if (family) return request(family);
  if (!allowFallback) return request();
  try {
    return await request();
  } catch (error) {
    if (!isTelegramTransportFailure(error)) throw error;
    return request(4);
  }
}

function getErrorCode(error: Error): string | undefined {
  const maybeCode = (error as { code?: unknown }).code;
  return typeof maybeCode === "string" ? maybeCode : undefined;
}

function getErrorAddress(error: Error): string | undefined {
  const maybeAddress = (error as { address?: unknown }).address;
  return typeof maybeAddress === "string" ? maybeAddress : undefined;
}

function getErrorPort(error: Error): number | undefined {
  const maybePort = (error as { port?: unknown }).port;
  return typeof maybePort === "number" ? maybePort : undefined;
}

function getErrorFamily(error: Error): number | string | undefined {
  const maybeFamily = (error as { family?: unknown }).family;
  if (typeof maybeFamily === "number" || typeof maybeFamily === "string") {
    return maybeFamily;
  }
  return undefined;
}

function describeTelegramErrorSummary(error: Error): {
  name: string;
  message: string;
  code?: string;
} {
  return {
    name: error.name,
    message: error.message,
    ...(getErrorCode(error) ? { code: getErrorCode(error) } : {}),
  };
}

function describeTelegramTransportAttempt(error: Error): {
  name: string;
  code?: string;
  address?: string;
  port?: number;
  family?: number | string;
} {
  return {
    name: error.name,
    ...(getErrorCode(error) ? { code: getErrorCode(error) } : {}),
    ...(getErrorAddress(error) ? { address: getErrorAddress(error) } : {}),
    ...(getErrorPort(error) ? { port: getErrorPort(error) } : {}),
    ...(getErrorFamily(error) ? { family: getErrorFamily(error) } : {}),
  };
}

function describeTelegramTransportError(error: unknown):
  | {
      error: { name: string; message: string; code?: string };
      cause?: { name: string; message: string; code?: string };
      attempts?: Array<{
        name: string;
        code?: string;
        address?: string;
        port?: number;
        family?: number | string;
      }>;
    }
  | undefined {
  if (!isTelegramTransportFailure(error) || !(error instanceof Error)) {
    return undefined;
  }
  const cause = error.cause instanceof Error ? error.cause : undefined;
  const aggregate =
    error instanceof AggregateError
      ? error
      : cause instanceof AggregateError
        ? cause
        : undefined;
  const attempts = aggregate?.errors
    .filter((attempt): attempt is Error => attempt instanceof Error)
    .map(describeTelegramTransportAttempt);
  return {
    error: describeTelegramErrorSummary(error),
    ...(cause ? { cause: describeTelegramErrorSummary(cause) } : {}),
    ...(attempts && attempts.length > 0 ? { attempts } : {}),
  };
}

function withTelegramTransportDiagnostics(
  error: unknown,
  details: Record<string, unknown>,
): Record<string, unknown> {
  const transport = describeTelegramTransportError(error);
  return transport ? { ...details, transport } : details;
}

function createTelegramApiRequestIssuer(
  options: TelegramApiCallOptions | undefined, statePhase?: TelegramStateIssuance,
) {
  const assertAuthority = options?.assertAuthority;
  const withRequestIssuance = options?.withRequestIssuance;
  if (statePhase && (!withRequestIssuance || !assertAuthority)) throw new TelegramApiAuthorityError(false);
  let issuedRequest = false;
  const assertCurrent = (cause?: unknown) => assertTelegramApiCallAuthority(
    assertAuthority, issuedRequest, cause === undefined ? undefined : { cause },
  );
  const issueRequest = async (issue: () => Promise<Response>): Promise<Response> => {
    assertCurrent();
    const issueNow = () => {
      issuedRequest = true;
      options?.onRequestIssued?.();
      return issue();
    };
    if (!withRequestIssuance) return issueNow();
    let open = true, entered = false, issued: Promise<Response> | undefined;
    const enter = () => {
      if (!open || entered) throw new TelegramApiAuthorityError(issuedRequest);
      entered = true;
      if (statePhase) {
        // Recheck the original cursor and signal after waiting, immediately before native issuance.
        options?.signal?.throwIfAborted();
        assertCurrent();
      }
      return issued = issueNow();
    };
    try {
      if (statePhase) {
        const waiting = statePhase((loan, sourceUnavailable) => {
          const guarded = options?.issueTemporaryDelete ?? options?.issueWorkspaceProvision ?? options?.issueRoutingAnswer;
          if (options?.issueTemporaryRouting) {
            if (!loan) return;
            let active = true;
            try {
              const result = options.issueTemporaryRouting(loan, () => {
                if (!active) throw new TelegramApiAuthorityError(issuedRequest);
                enter();
              });
              if (result === "source-busy" && !entered) sourceUnavailable?.();
            } finally { active = false; }
          } else if (!guarded) enter();
          else if (loan) guarded(loan, () => { enter(); });
        }, options?.signal);
        if (waiting) await waiting;
        if (!issued) throw new TelegramApiAuthorityError(issuedRequest);
        return issued;
      }
      const returned = withRequestIssuance(enter);
      if (!issued || returned !== issued) {
        void Promise.resolve(returned).catch(() => {});
        throw new TelegramApiAuthorityError(issuedRequest);
      }
      return issued;
    } catch (error) {
      void issued?.catch(() => {});
      throw new TelegramApiAuthorityError(issuedRequest, { cause: error });
    } finally { open = false; }
  };
  return { issueRequest, assertCurrent };
}

async function callTelegramWithRetry<TResponse>(
  method: string,
  request: (
    family: TelegramNetworkFamily | undefined,
    issueRequest: (issue: () => Promise<Response>) => Promise<Response>,
  ) => Promise<Response>,
  options: TelegramApiCallOptions | undefined,
  statePhase?: TelegramStateIssuance,
  encodedChooser?: string,
): Promise<TResponse> {
  if (options?.issueRoutingAnswer && (method !== "answerCallbackQuery" || !statePhase || !options.signal ||
      options.maxAttempts !== 1 || options.retrySafety !== "non-idempotent"))
    throw new TelegramApiAuthorityError(false);
  const chooser = options?.initialRoutingChooser;
  if (chooser !== undefined && (typeof chooser !== "function" || method !== "sendMessage" || options?.issueTemporaryRouting))
    throw new TelegramApiAuthorityError(false);
  if ((chooser || options?.issueTemporaryRouting) && (!statePhase || options?.issueTemporaryDelete || options?.issueWorkspaceProvision ||
      options?.maxAttempts !== 1 || options.retrySafety !== "non-idempotent" ||
      (!chooser && !["createForumTopic", "forwardMessage", "forwardMessages"].includes(method))))
    throw new TelegramApiAuthorityError(false);
  if (options?.issueTemporaryDelete && (method !== "deleteForumTopic" || !statePhase || options.maxAttempts !== 1))
    throw new TelegramApiAuthorityError(false);
  if (options?.issueWorkspaceProvision && (method !== "createForumTopic" || !statePhase || options.maxAttempts !== 1))
    throw new TelegramApiAuthorityError(false);
  if (chooser) {
    const grant = encodedChooser !== undefined && chooser(encodedChooser);
    if (!grant) throw new TelegramApiAuthorityError(false);
    options = { ...options, issueTemporaryRouting: grant };
  }
  const { issueRequest, assertCurrent } = createTelegramApiRequestIssuer(options,
    method === "getUpdates" || options?.issueTemporaryDelete || options?.issueWorkspaceProvision ||
      options?.issueTemporaryRouting || options?.issueRoutingAnswer ? statePhase : undefined);
  const retrySafe =
    options?.retrySafety === "safe" ||
    (options?.retrySafety !== "non-idempotent" &&
      isTelegramApiMethodRetrySafe(method));
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const retryBaseDelayMs = options?.retryBaseDelayMs ?? 500;
  const waitBeforeRetry = async (
    error: unknown,
    attempt: number,
  ): Promise<void> => {
    const retryAfterMs = getTelegramApiRetryAfterMs(error);
    if (
      error instanceof TelegramApiHttpError &&
      error.status === 429 &&
      retryAfterMs !== undefined &&
      retryAfterMs > TELEGRAM_API_MAX_RETRY_AFTER_MS
    )
      throw error;
    const ms = getTelegramRetryDelayMs(error, attempt, retryBaseDelayMs);
    if (
      !options?.signal?.aborted &&
      error instanceof TelegramApiHttpError &&
      error.status === 429
    ) {
      options?.onRetryWait?.({
        method,
        delayMs: ms,
        attempt,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    }
    if (options?.sleep) await options.sleep(ms);
    else await sleepTelegramRetry(ms, options?.signal);
    throwIfTelegramApiCallAborted(options?.signal);
  };
  for (let attempt = 0; ; attempt += 1) {
    throwIfTelegramApiCallAborted(options?.signal);
    assertCurrent();
    try {
      const result = unwrapTelegramApiResult(
        method,
        await parseTelegramApiResponse<TResponse>(
          await callTelegramTransportRequest(
            (family) => request(family, issueRequest),
            retrySafe,
          ),
          method,
        ),
      );
      const messageId = result && typeof result === "object" ? (result as { message_id?: unknown }).message_id : undefined;
      if (method === "sendDocument" && typeof messageId === "number" && Number.isSafeInteger(messageId) && messageId > 0)
        options?.onArtifactMessageId?.(messageId);
      assertCurrent();
      return result;
    } catch (error) {
      // Authority refusal is never a transport failure, retry grant or acknowledged success.
      if (error instanceof TelegramApiAuthorityError) throw error;
      assertCurrent(error);
      const retryable =
        isRetryableTelegramApiError(error) &&
        !(
          options?.retryRateLimit === false &&
          error instanceof TelegramApiHttpError &&
          error.status === 429
        );
      if (!retrySafe) {
        if (error instanceof TelegramApiHttpError && error.status === 429) {
          if (attempt >= maxAttempts - 1) throw error;
          await waitBeforeRetry(error, attempt);
          continue;
        }
        if (
          error instanceof TelegramApiMalformedSuccessError ||
          isTelegramTransportFailure(error) ||
          (error instanceof TelegramApiHttpError &&
            error.status !== undefined &&
            error.status >= 500)
        ) {
          throw new TelegramApiCommitUnknownError(method, error);
        }
        throw error;
      }
      if (attempt >= maxAttempts - 1 || !retryable) throw error;
      await waitBeforeRetry(error, attempt);
    }
  }
}

export async function cleanupTelegramTempFiles(
  tempDir: string,
  maxAgeMs: number,
  now = Date.now(),
): Promise<number> {
  let removedCount = 0;
  let entries: Array<{ isFile(): boolean; name: string }>;
  try {
    entries = await readdir(tempDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    // The directory holds only attachment scratch files, so age alone decides.
    if (!entry.isFile()) continue;
    const path = join(tempDir, entry.name);
    try {
      const stats = await stat(path);
      if (now - stats.mtimeMs <= maxAgeMs) continue;
      await unlink(path);
      removedCount += 1;
    } catch {
      // ignore
    }
  }
  return removedCount;
}

export async function prepareTelegramTempDir(
  tempDir: string,
  maxAgeMs: number,
): Promise<number> {
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  return cleanupTelegramTempFiles(tempDir, maxAgeMs);
}

function assertTelegramBotTokenConfigured(
  botToken: string | undefined,
): string {
  if (!botToken) throw new Error("Telegram bot token is not configured");
  return botToken;
}

export async function callTelegram<TResponse>(
  botToken: string | undefined,
  method: string,
  body: Record<string, unknown>,
  options?: TelegramApiCallOptions,
  statePhase?: TelegramStateIssuance,
): Promise<TResponse> {
  const configuredBotToken = assertTelegramBotTokenConfigured(botToken);
  try {
    const encodedChooser = options?.initialRoutingChooser ? JSON.stringify(body) : undefined;
    return await callTelegramWithRetry(
      method,
      async (family, issueRequest) => {
        const encodedBody = encodedChooser ?? JSON.stringify(body);
        return issueRequest(() => telegramFetch(
          `${TELEGRAM_API_BASE}/bot${configuredBotToken}/${method}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodedBody,
            signal: options?.signal,
          },
          family,
        ));
      },
      options, statePhase, encodedChooser,
    );
  } catch (error) {
    attachTelegramApiRequestTarget(error, body);
    throw error;
  }
}

export type TelegramBotIdentityResponse = Pick<
  TelegramApiResponse<TelegramUser>,
  "ok" | "result" | "description"
>;

export async function fetchTelegramBotIdentity(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TelegramBotIdentityResponse> {
  const url = `${TELEGRAM_API_BASE}/bot${botToken}/getMe`;
  const response = await callTelegramTransportRequest((family) =>
    fetchImpl === fetch ? telegramFetch(url, {}, family) : fetchImpl(url),
  );
  return response.json() as Promise<TelegramBotIdentityResponse>;
}

/**
 * Low-level helper to send a multipart/form-data request to the Telegram Bot API.
 * This is the core implementation used for uploading voice messages, photos,
 * documents, animations, etc. It handles FormData construction, retry logic
 * (via callTelegramWithRetry), and error recording under the "multipart" category.
 */
export async function callTelegramMultipart<TResponse>(
  botToken: string | undefined,
  method: string,
  fields: Record<string, string>,
  fileField: string,
  filePath: string,
  fileName: string,
  options?: TelegramApiCallOptions,
): Promise<TResponse> {
  const configuredBotToken = assertTelegramBotTokenConfigured(botToken);
  options = options && { ...options };
  assertTelegramApiCallAuthority(options?.assertAuthority, false);
  const fileBlob = await openAsBlob(filePath);
  return callTelegramBlobMultipart(configuredBotToken, method, fields, fileField, fileBlob, fileName, options);
}

async function callTelegramBlobMultipart<TResponse>(
  configuredBotToken: string, method: string, fields: Record<string, string>, fileField: string,
  fileBlob: Blob, fileName: string, options?: TelegramApiCallOptions,
): Promise<TResponse> {
  try {
    return await callTelegramWithRetry(
      method,
      async (family, issueRequest) => {
        if (family) {
          const multipart = await buildTelegramMultipartBody(
            fields,
            fileField,
            fileBlob,
            fileName,
          );
          return issueRequest(() => telegramFetch(
            `${TELEGRAM_API_BASE}/bot${configuredBotToken}/${method}`,
            {
              method: "POST",
              headers: { "content-type": multipart.contentType },
              body: multipart.body as unknown as BodyInit,
              signal: options?.signal,
            },
            family,
          ));
        }
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) {
          form.set(key, value);
        }
        form.set(fileField, fileBlob, fileName);
        return issueRequest(() => telegramFetch(
          `${TELEGRAM_API_BASE}/bot${configuredBotToken}/${method}`,
          {
            method: "POST",
            body: form,
            signal: options?.signal,
          },
        ));
      },
      options,
    );
  } catch (error) {
    attachTelegramApiRequestTarget(error, fields);
    throw error;
  }
}

/** @internal */
export interface TelegramAttachmentCapturedFile {
  readonly metadata: Readonly<TelegramAttachmentRequestCandidate>;
  readonly path: string;
  readonly byteLength: number;
}
/** @internal Native lease accounting only; no producer/source execution or settlement grant. */
export interface TelegramAttachmentConsumerLease {
  readonly files: readonly (TelegramAttachmentCapturedFile & { readonly expiresAt: number })[];
  readonly expiresAt: number;
  /** Consumer lifetime ended, not evidence that source pins cleared or files were deleted. */
  readonly ended: Promise<void>;
}
function isTelegramGetFileCloudTooBigError(
  error: unknown,
): error is TelegramApiHttpError {
  if (!(error instanceof TelegramApiHttpError)) return false;
  const rejection = error.structuredRejection;
  return (
    error.status === 400 &&
    rejection !== undefined &&
    rejection.method === "getFile" &&
    rejection.httpStatus === 400 &&
    rejection.errorCode === 400 &&
    rejection.description === "Bad Request: file is too big"
  );
}

function isTelegramGetFileInvalidFileIdError(
  error: unknown,
  fileId: string,
): error is TelegramApiHttpError {
  if (fileId.length === 0 || !(error instanceof TelegramApiHttpError)) return false;
  const rejection = error.structuredRejection;
  return (
    error.status === 400 &&
    rejection !== undefined &&
    rejection.method === "getFile" &&
    rejection.httpStatus === 400 &&
    rejection.errorCode === 400 &&
    rejection.description === "Bad Request: invalid file_id"
  );
}

export async function downloadTelegramFile(
  botToken: string | undefined,
  fileId: string,
  suggestedName: string,
  tempDir: string,
  options?: TelegramFileDownloadOptions,
): Promise<string> {
  const configuredBotToken = assertTelegramBotTokenConfigured(botToken);
  let file: TelegramGetFileResult;
  try {
    file = await callTelegram<TelegramGetFileResult>(
      configuredBotToken,
      "getFile",
      { file_id: fileId },
      options,
    );
  } catch (error) {
    if (isTelegramGetFileCloudTooBigError(error)) {
      throw new TelegramCloudFileTooBigError();
    }
    if (isTelegramGetFileInvalidFileIdError(error, fileId)) {
      throw new TelegramFileIdInvalidError();
    }
    throw error;
  }
  assertTelegramFileSizeWithinLimit(file.file_size, options?.maxFileSizeBytes);
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  // Names carry scope and message id, so the same message maps to the same path; publish by rename.
  const targetPath = join(tempDir, sanitizeFileName(suggestedName));
  const partPath = `${targetPath}.${randomUUID()}.part`;
  const { issueRequest, assertCurrent } = createTelegramApiRequestIssuer(options);
  const response = await callTelegramTransportRequest((family) =>
    issueRequest(() => telegramFetch(
      `${TELEGRAM_API_BASE}/file/bot${configuredBotToken}/${file.file_path}`,
      { signal: options?.signal },
      family,
    )),
  );
  try { assertCurrent(); }
  catch (error) {
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  if (!response.ok) {
    throw new TelegramFileContentHttpError(response.status);
  }
  const contentLength = response.headers?.get("content-length");
  assertTelegramFileSizeWithinLimit(
    contentLength ? Number.parseInt(contentLength, 10) : undefined,
    options?.maxFileSizeBytes,
  );
  try {
    await writeTelegramDownloadResponse(
      response,
      partPath,
      options?.maxFileSizeBytes,
    );
    assertCurrent();
    await publishTelegramDownload(partPath, targetPath, options?.signal);
  } catch (error) {
    await removeTelegramPartialDownload(partPath);
    throw error;
  }
  return targetPath;
}

export async function answerTelegramCallbackQuery(
  botToken: string | undefined,
  callbackQueryId: string,
  text?: string,
  options: TelegramAnswerCallbackQueryOptions = {},
): Promise<void> {
  try {
    await callTelegram<boolean>(
      botToken,
      "answerCallbackQuery",
      text
        ? { callback_query_id: callbackQueryId, text }
        : { callback_query_id: callbackQueryId },
      { assertAuthority: options.assertAuthority, withRequestIssuance: options.withRequestIssuance },
    );
  } catch (error) {
    options.recordRuntimeEvent?.(
      "api",
      error,
      withTelegramTransportDiagnostics(error, {
        method: "answerCallbackQuery",
      }),
    );
    if (error instanceof TelegramApiAuthorityError) throw error;
  }
}

export function createTelegramChatActionSender<TAction extends string>(
  sendChatAction: (
    chatId: number,
    action: TAction,
    options?: TelegramTypingActionOptions,
  ) => Promise<unknown>,
  action: TAction,
): (
  chatId: number,
  options?: TelegramTypingActionOptions,
) => Promise<unknown> {
  return (chatId, options) => sendChatAction(chatId, action, options);
}

export function createTelegramNativeMarkdownDraftSender(deps: {
  sendMessageDraft: TelegramBridgeApiRuntime["sendMessageDraft"];
  sendRichMessageDraft: TelegramBridgeApiRuntime["sendRichMessageDraft"];
}): TelegramBridgeApiRuntime["sendMessageDraft"] {
  return (chatId, draftId, text, options) => {
    if (text === undefined) {
      return deps.sendMessageDraft(chatId, draftId, text, options);
    }
    return deps.sendRichMessageDraft({
      chat_id: chatId,
      draft_id: draftId,
      rich_message: { markdown: text },
      ...(options?.message_thread_id !== undefined
        ? { message_thread_id: options.message_thread_id }
        : {}),
    });
  };
}

export function createTelegramAssistantDraftSender(deps: {
  getAssistantRenderingMode: () => "rich" | "html";
  renderMarkdownToHtmlDraft: (markdown: string) => string;
  sendMessageDraft: TelegramBridgeApiRuntime["sendMessageDraft"];
  sendRichMessageDraft: TelegramBridgeApiRuntime["sendRichMessageDraft"];
}): TelegramBridgeApiRuntime["sendMessageDraft"] {
  const sendNativeDraft = createTelegramNativeMarkdownDraftSender(deps);
  return (chatId, draftId, text, options) => {
    if (text === undefined || deps.getAssistantRenderingMode() === "rich") {
      return sendNativeDraft(chatId, draftId, text, options);
    }
    return deps.sendMessageDraft(
      chatId,
      draftId,
      deps.renderMarkdownToHtmlDraft(text),
      {
        ...options,
        parse_mode: "HTML",
      },
    );
  };
}

export function buildTelegramAnswerGuestQueryBody(
  guestQueryId: string,
  text?: string,
  options?: TelegramAnswerGuestQueryOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = { guest_query_id: guestQueryId };
  if (options?.result) {
    body.result = options.result;
  } else if (text !== undefined || options?.richMessage) {
    const inputContent: Record<string, unknown> = options?.richMessage
      ? { rich_message: options.richMessage }
      : { message_text: text };
    if (!options?.richMessage && options?.parseMode) {
      inputContent.parse_mode = options.parseMode;
    }
    body.result = {
      type: "article",
      id: "1",
      title: "Response",
      input_message_content: inputContent,
    };
  }
  return body;
}

export type TelegramWorkspaceThreadDeletionTransport = (
  authorize: () => { chatId: number; threadId: number },
) => Promise<void>;

export function createDefaultTelegramBridgeApiRuntime(deps: {
  getBotToken: () => string | undefined;
  getBotScope?: () => string | undefined;
  isThreadedMode?: () => boolean;
  tempDir?: string;
  requestAuthority?: TelegramApiRequestAuthority;
  recordRuntimeEvent: TelegramBridgeApiRuntimeDeps["recordRuntimeEvent"];
  captureRequestErrorHandler?: TelegramBridgeApiRuntimeDeps["captureRequestErrorHandler"];
  targetActivity?: TelegramApiTargetActivityRuntime;
  captureWorkspaceAuthority?: () => (() => boolean) | undefined;
  workspaceAdmission?:
    | TelegramApiWorkspaceAdmissionPort
    | (() => TelegramApiWorkspaceAdmissionPort | undefined);
}): TelegramBridgeApiRuntime & {
  deleteWorkspaceThread: TelegramWorkspaceThreadDeletionTransport;
} {
  const client = createTelegramApiClient(deps.getBotToken, {
    recordRuntimeEvent: deps.recordRuntimeEvent,
    isThreadedMode: deps.isThreadedMode,
    requestAuthority: deps.requestAuthority,
  });
  const admittedClient = deps.workspaceAdmission
    ? createTelegramApiWorkspaceAdmissionClient(
        client,
        deps.workspaceAdmission,
        {
          captureAuthority: deps.captureWorkspaceAuthority,
          onReleaseError(error, method) {
            deps.recordRuntimeEvent("api", error, {
              phase: "workspace-admission-release",
              method,
            });
          },
        },
      )
    : client;
  const runtime = createTelegramBridgeApiRuntime({
    client: deps.targetActivity
      ? createTelegramApiTargetTrackingClient(
          admittedClient,
          deps.targetActivity,
        )
      : admittedClient,
    tempDir: deps.tempDir ?? getTelegramApiTempDir(),
    maxFileSizeBytes: TELEGRAM_INBOUND_FILE_MAX_BYTES,
    tempFileMaxAgeMs: TELEGRAM_TEMP_FILE_MAX_AGE_MS,
    ...(deps.getBotScope ? { getBotScope: deps.getBotScope } : {}),
    recordRuntimeEvent: deps.recordRuntimeEvent,
    captureRequestErrorHandler: deps.captureRequestErrorHandler,
  });
  return {
    ...runtime,
    async deleteWorkspaceThread(authorize) {
      // The exclusive deletion permit replaces ordinary target admission.
      const target = authorize();
      const deleted = await client.call<boolean>(
        "deleteForumTopic",
        {
          chat_id: target.chatId,
          message_thread_id: target.threadId,
        },
        { maxAttempts: 1, retrySafety: "non-idempotent" },
      );
      if (deleted !== true)
        throw new Error(
          "Telegram Workspace Thread deletion was not confirmed.",
        );
    },
  };
}

export function createTelegramBridgeApiRuntime(
  deps: TelegramBridgeApiRuntimeDeps,
): TelegramBridgeApiRuntime {
  const recoverRequestError = async (
    handler: ((error: unknown) => Promise<void>) | undefined,
    error: unknown,
  ): Promise<void> => {
    try {
      await handler?.(error);
    } catch (recoveryError) {
      deps.recordRuntimeEvent("api", recoveryError, {
        phase: "stale-target-recovery",
      });
    }
  };
  const now = deps.now ?? Date.now;
  const chatActionMinIntervalMs = Math.max(
    0,
    deps.chatActionMinIntervalMs ?? 2_000,
  );
  const chatActionMaxGates = Math.max(1, deps.chatActionMaxGates ?? 256);
  type ChatActionGate = {
    inFlight?: Promise<unknown>;
    notBeforeMs: number;
  };
  const chatActionGates = new Map<string, ChatActionGate>();
  // Pin shared cooldowns until every concurrent Thread settles; this state never owns their sends.
  const chatActionChatGates = new Map<string, { pendingRequests: number; notBeforeMs: number }>();
  const getChatActionKeys = (
    method: string,
    body: Record<string, unknown>,
  ): { action: string; chat: string } | undefined => {
    if (method !== "sendChatAction") return undefined;
    const chatId = body.chat_id;
    const action = body.action;
    if (
      (typeof chatId !== "number" && typeof chatId !== "string") ||
      typeof action !== "string"
    ) {
      return undefined;
    }
    const chat = String(chatId);
    const threadId = body.message_thread_id;
    return {
      action: `${chat}:${
        typeof threadId === "number" || typeof threadId === "string"
          ? String(threadId)
          : "all"
      }:${action}`,
      chat,
    };
  };
  const callRecorded = async <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ): Promise<TResponse> => {
    const recoverError = isTelegramTypingChatAction(method, body)
      ? undefined
      : deps.captureRequestErrorHandler?.(body);
    const chatActionKeys = getChatActionKeys(method, body);
    if (chatActionKeys) {
      const nowMs = now();
      for (const [key, candidate] of chatActionGates) {
        if (!candidate.inFlight && nowMs >= candidate.notBeforeMs) {
          chatActionGates.delete(key);
        }
      }
      for (const [key, candidate] of chatActionChatGates) {
        if (candidate.pendingRequests === 0 && nowMs >= candidate.notBeforeMs) {
          chatActionChatGates.delete(key);
        }
      }
      let gate = chatActionGates.get(chatActionKeys.action);
      if (!gate) {
        if (chatActionGates.size >= chatActionMaxGates)
          return true as TResponse;
        gate = { notBeforeMs: 0 };
        chatActionGates.set(chatActionKeys.action, gate);
      }
      let chatGate = chatActionChatGates.get(chatActionKeys.chat);
      if (!chatGate) {
        if (chatActionChatGates.size >= chatActionMaxGates) {
          return true as TResponse;
        }
        chatGate = { pendingRequests: 0, notBeforeMs: 0 };
        chatActionChatGates.set(chatActionKeys.chat, chatGate);
      }
      if (gate.inFlight) return (await gate.inFlight) as TResponse;
      if (nowMs < gate.notBeforeMs || nowMs < chatGate.notBeforeMs) {
        return true as TResponse;
      }
      let request: Promise<TResponse>;
      request = Promise.resolve()
        .then(() =>
          deps.client.call<TResponse>(method, body, {
            ...options,
            // Presence is replaceable, not a queued body to replay after its session/loop owner ends.
            ...(body.action === "typing" ? { maxAttempts: 1, retrySafety: "non-idempotent" as const } : {}),
            retryRateLimit: false,
          }),
        )
        .then((result) => {
          gate.notBeforeMs = now() + chatActionMinIntervalMs;
          return result;
        })
        .catch(async (error: unknown) => {
          await recoverRequestError(recoverError, error);
          if (error instanceof TelegramApiHttpError && error.status === 429) {
            const retryAfterMs = Math.max(
              chatActionMinIntervalMs,
              (error.retryAfterSeconds ?? 0) * 1_000,
            );
            const notBeforeMs = now() + retryAfterMs;
            gate.notBeforeMs = notBeforeMs;
            chatGate.notBeforeMs = Math.max(chatGate.notBeforeMs, notBeforeMs);
            deps.recordRuntimeEvent(
              "api",
              error,
              withTelegramTransportDiagnostics(error, {
                method,
                rateLimited: true,
                retryAfterMs,
              }),
            );
            return true as TResponse;
          }
          const diagnosticError = error instanceof TelegramApiAuthorityError && Object.hasOwn(error, "cause")
            ? error.cause : error;
          if (!options?.isExpectedError?.(error))
            deps.recordRuntimeEvent(
              "api",
              diagnosticError,
              withTelegramTransportDiagnostics(diagnosticError, { method }),
            );
          throw error;
        })
        .finally(() => {
          if (gate.inFlight === request) gate.inFlight = undefined;
          chatGate.pendingRequests--;
        });
      gate.inFlight = request;
      chatGate.pendingRequests++;
      return request;
    }
    try {
      return await deps.client.call<TResponse>(method, body, options);
    } catch (error) {
      await recoverRequestError(recoverError, error);
      if (
        method === "deleteMessage" &&
        error instanceof TelegramApiHttpError &&
        error.status === 400 &&
        error.message ===
          "Telegram API deleteMessage failed: HTTP 400: Bad Request: message to delete not found"
      ) {
        return true as TResponse;
      }
      if (!options?.isExpectedError?.(error))
        deps.recordRuntimeEvent(
          "api",
          error,
          withTelegramTransportDiagnostics(error, { method }),
        );
      throw error;
    }
  };
  return {
    call: callRecorded,
    ...(deps.client.reserveArtifact ? { reserveArtifact: deps.client.reserveArtifact } : {}),
    ...(deps.client.callArtifactBytes ? { callArtifactBytes: async <T>(fields: Record<string, string>, bytes: Uint8Array, name: string, options: TelegramApiCallOptions): Promise<T> => {
      const recoverError = deps.captureRequestErrorHandler?.(fields);
      try { return await deps.client.callArtifactBytes!<T>(fields, bytes, name, options); }
      catch (error) {
        // Observer failures retain exact causes locally, never replace native provenance.
        const secondary: unknown[] = [];
        try { await recoverError?.(error); }
        catch (recoveryError) {
          secondary.push(recoveryError);
          try { deps.recordRuntimeEvent("api", recoveryError, { phase: "stale-target-recovery" }); }
          catch (diagnosticError) { secondary.push(diagnosticError); }
        }
        try { deps.recordRuntimeEvent("multipart", error, withTelegramTransportDiagnostics(error, { method: "sendDocument" })); }
        catch (diagnosticError) { secondary.push(diagnosticError); }
        throw secondary.length ? new TelegramArtifactObserverError(error, secondary) : error;
      }
    } } : {}),

    /**
     * Sends a multipart/form-data request (used for sending voice messages,
     * photos, documents, animations, etc.).
     * Errors are recorded under the "multipart" category for diagnostics.
     */
    callMultipart: async (
      method,
      fields,
      fileField,
      filePath,
      fileName,
      options,
    ) => {
      const recoverError = deps.captureRequestErrorHandler?.(fields);
      try {
        return await deps.client.callMultipart(
          method,
          fields,
          fileField,
          filePath,
          fileName,
          options,
        );
      } catch (error) {
        await recoverRequestError(recoverError, error);
        deps.recordRuntimeEvent(
          "multipart",
          error,
          withTelegramTransportDiagnostics(error, { method, fileName }),
        );
        throw error;
      }
    },

    /**
     * Downloads a file from the Telegram servers into the local temp directory.
     * Used for inbound voice messages, photos, documents, etc.
     */
    downloadFile: async (fileId, suggestedName, source) => {
      try {
        return await deps.client.downloadFile(
          fileId,
          source
            ? createTelegramAttachmentFileName(
                source,
                suggestedName,
                deps.getBotScope?.(),
              )
            : suggestedName,
          deps.tempDir,
          {
            maxFileSizeBytes: deps.maxFileSizeBytes,
          },
        );
      } catch (error) {
        deps.recordRuntimeEvent(
          "download",
          error,
          withTelegramTransportDiagnostics(error, { suggestedName }),
        );
        throw error;
      }
    },
    deleteWebhook: (signal) =>
      callRecorded<boolean>(
        "deleteWebhook",
        { drop_pending_updates: false },
        { signal },
      ),
    getUpdates: (body, signal, assertAuthority) =>
      callRecorded<TelegramUpdate[]>("getUpdates", body, {
        signal, assertAuthority,
        // A negative offset forgets earlier updates. A retry can select a newer head.
        ...(typeof body.offset === "number" && body.offset < 0
          ? { maxAttempts: 1, retrySafety: "non-idempotent" as const }
          : {}),
      }),
    setMyCommands: (commands, options) =>
      callRecorded<boolean>("setMyCommands", { commands }, options),
    sendChatAction: (chatId, action, options) =>
      callRecorded<boolean>("sendChatAction", {
        chat_id: chatId,
        action,
        ...(options?.message_thread_id !== undefined
          ? { message_thread_id: options.message_thread_id }
          : {}),
      }, options?.assertAuthority ? { assertAuthority: options.assertAuthority } : undefined),
    sendTypingAction: createTelegramChatActionSender(
      (chatId, action, options) => {
        const isCancelled = options?.isCancelled;
        return callRecorded<boolean>("sendChatAction", {
          chat_id: chatId,
          action,
          ...(options?.message_thread_id !== undefined
            ? { message_thread_id: options.message_thread_id }
            : {}),
        }, {
          assertAuthority: options?.assertAuthority,
          ...(isCancelled ? {
            isExpectedError: (error: unknown) => error instanceof TelegramApiAuthorityError && !Object.hasOwn(error, "cause") && isCancelled() === true,
          } : {}),
        });
      },
      "typing",
    ),
    sendRecordVoiceAction: createTelegramChatActionSender(
      (chatId, action, options) =>
        callRecorded<boolean>("sendChatAction", {
          chat_id: chatId,
          action,
          ...(options?.message_thread_id !== undefined
            ? { message_thread_id: options.message_thread_id }
            : {}),
        }),
      "record_voice",
    ),
    sendMessageDraft: (chatId, draftId, text, options) => {
      const body: Record<string, unknown> = {
        chat_id: chatId,
        draft_id: draftId,
      };
      if (text !== undefined) body.text = text;
      if (options?.parse_mode !== undefined)
        body.parse_mode = options.parse_mode;
      if (options?.entities !== undefined) body.entities = options.entities;
      if (options?.message_thread_id !== undefined)
        body.message_thread_id = options.message_thread_id;
      return callRecorded<boolean>("sendMessageDraft", body);
    },
    sendMessage: (body, options) =>
      callRecorded<TelegramSentMessage>("sendMessage", body, telegramUiCallOptions(options)),
    sendRichMessage: (body, options) =>
      callRecorded<TelegramSentMessage>("sendRichMessage", body, options),
    sendRichMessageDraft: (body) =>
      callRecorded<boolean>("sendRichMessageDraft", body),
    editMessageText: async (body, options) => {
      const captured = captureTelegramUiAuthorityOptions(options), observe = captureNativeEditObserver(options);
      const recoverError = deps.captureRequestErrorHandler?.(body);
      let result: unknown;
      try {
        result = await deps.client.call("editMessageText", body, telegramUiCallOptions(captured));
      } catch (error) {
        if (isTelegramMessageNotModifiedError(error)) return "unchanged";
        await recoverRequestError(recoverError, error);
        deps.recordRuntimeEvent(
          "api",
          error,
          withTelegramTransportDiagnostics(error, {
            method: "editMessageText",
          }),
        );
        throw error;
      }
      if (observe) {
        assertTelegramApiCallAuthority(getTelegramUiAuthorityAssertion(captured), true);
        observe(result);
        assertTelegramApiCallAuthority(getTelegramUiAuthorityAssertion(captured), true);
      }
      return "edited";
    },
    editMessageReplyMarkup: async (chatId, messageId, replyMarkup, options) => {
      const captured = captureTelegramUiAuthorityOptions(options), observe = captureNativeEditObserver(options);
      // Positional reassembly must retain its original route through recovery capture and JSON encoding.
      // Only this internally owned top level is frozen, not caller-owned markup internals.
      // The client's shallow snapshot must retain the sentinel; JSON omits its undefined value.
      const body = Object.freeze(Object.defineProperty({ chat_id: chatId, message_id: messageId, reply_markup: replyMarkup }, "toJSON", { value: undefined, enumerable: true }));
      const result = await callRecorded<unknown>("editMessageReplyMarkup", body, telegramUiCallOptions(captured));
      const message = result as { message_id?: unknown; chat?: { id?: unknown } } | null;
      if (!message || typeof message !== "object" || Array.isArray(message) || message.message_id !== messageId || message.chat?.id !== chatId) {
        const error = new Error("Telegram reply-markup edit acknowledgement is unavailable.");
        try { deps.recordRuntimeEvent("api", error, { method: "editMessageReplyMarkup" }); } catch { /* Diagnostics cannot certify an unknown issued result. */ }
        throw error;
      }
      if (observe) {
        assertTelegramApiCallAuthority(getTelegramUiAuthorityAssertion(captured), true);
        observe(result);
        assertTelegramApiCallAuthority(getTelegramUiAuthorityAssertion(captured), true);
      }
      return "edited";
    },
    answerCallbackQuery: async (callbackQueryId, text, options) => {
      const callOptions = telegramUiCallOptions(options);
      if (callOptions?.assertAuthority) {
        try {
          await callRecorded<boolean>(
            "answerCallbackQuery",
            text
              ? { callback_query_id: callbackQueryId, text }
              : { callback_query_id: callbackQueryId },
            callOptions,
          );
        } catch (error) {
          if (error instanceof TelegramApiAuthorityError) throw error;
        }
        return;
      }
      try {
        await deps.client.answerCallbackQuery(callbackQueryId, text);
      } catch (error) {
        deps.recordRuntimeEvent(
          "api",
          error,
          withTelegramTransportDiagnostics(error, {
            method: "answerCallbackQuery",
          }),
        );
        if (error instanceof TelegramApiAuthorityError) throw error;
      }
    },
    answerGuestQuery: (
      guestQueryId: string,
      text: string | undefined,
      options: TelegramAnswerGuestQueryOptions | undefined,
    ) =>
      callRecorded<void>(
        "answerGuestQuery",
        buildTelegramAnswerGuestQueryBody(guestQueryId, text, options),
      ),
    answerGuestQueryForInlineMessage: async (
      guestQueryId: string,
      text: string | undefined,
      options: TelegramAnswerGuestQueryOptions | undefined,
    ) => {
      const sent = await callRecorded<TelegramSentGuestMessage | undefined>(
        "answerGuestQuery",
        buildTelegramAnswerGuestQueryBody(guestQueryId, text, options),
      );
      return sent?.inline_message_id;
    },
    editGuestInlineMessage: async (
      inlineMessageId: string,
      content: TelegramEditGuestInlineMessageContent,
      options?: Pick<TelegramApiCallOptions, "assertAuthority">,
    ) => {
      if (content.media) {
        try {
          const result = await callRecorded("editMessageMedia", {
            inline_message_id: inlineMessageId,
            media: content.media,
          }, { ...options, maxAttempts: 1, retryRateLimit: false });
          if (result !== true) throw new Error("Missing inline edit acknowledgement.");
        } catch (error) {
          // Only a parsed rejection permits replacing this attempt with a failure notice.
          if (isTelegramApiRequestRejected(error, "editMessageMedia")) throw error;
          throw new TelegramApiCommitUnknownError("editMessageMedia", error);
        }
        return;
      }
      await callRecorded("editMessageText", {
        inline_message_id: inlineMessageId,
        ...(content.richMessage
          ? { rich_message: content.richMessage }
          : { text: content.text }),
        ...(content.parseMode ? { parse_mode: content.parseMode } : {}),
      }, options);
    },
    prepareTempDir: () =>
      prepareTelegramTempDir(deps.tempDir, deps.tempFileMaxAgeMs),
    deleteMessage: (chatId, messageId, options) =>
      callRecorded<boolean>("deleteMessage", {
        chat_id: chatId,
        message_id: messageId,
      }, options).then(() => {}),
  };
}

/**
 * Creates a low-level Telegram Bot API client.
 * This is the main entry point for all direct Bot API communication
 * (both JSON calls and multipart uploads for files/voice).
 */
export function createTelegramApiClient(
  getBotToken: () => string | undefined,
  options: TelegramAnswerCallbackQueryOptions & {
    now?: () => number;
    isThreadedMode?: () => boolean;
    requestAuthority?: TelegramApiRequestAuthority;
  } = {},
): TelegramApiClient {
  const now = options.now ?? Date.now;
  const recordRuntimeEvent = options.recordRuntimeEvent;
  const isThreadedMode = options.isThreadedMode;
  const transport = options.requestAuthority && { ...options.requestAuthority };
  const fenceRequest = (local?: TelegramApiCallOptions): TelegramApiCallOptions | undefined => {
    if (!transport) return local;
    const assertLocal = local?.assertAuthority;
    // Two independently acquired issuance scopes can invert the State → source lock order.
    if (local?.withRequestIssuance) throw new TelegramApiAuthorityError(false);
    return {
      ...local,
      assertAuthority() { transport.assertAuthority(); assertLocal?.(); },
      withRequestIssuance: transport.withRequestIssuance,
    };
  };
  const fenceOutput = (
    method: string,
    body: Record<string, unknown>,
    callOptions?: TelegramApiCallOptions,
  ): TelegramApiCallOptions | undefined => {
    callOptions = fenceRequest(callOptions);
    if (!isThreadedMode || !/^(send[A-Z]|copyMessages?$|forwardMessages?$)/.test(method)) return callOptions;
    const assertAuthority = () => {
      const chatId = typeof body.chat_id === "number" || typeof body.chat_id === "string"
        ? Number(body.chat_id) : undefined;
      const thread = body.message_thread_id;
      const threadId = typeof thread === "number" || (typeof thread === "string" && /^[1-9][0-9]*$/.test(thread))
        ? Number(thread) : undefined;
      // Business connections and channels are distinct from the bot's private-chat All namespace.
      if (
        isThreadedMode() && chatId !== undefined && Number.isSafeInteger(chatId) && chatId > 0 &&
        !(typeof body.business_connection_id === "string" && body.business_connection_id.length > 0) &&
        (threadId === undefined || !Number.isSafeInteger(threadId) || threadId <= 0)
      ) throw new Error("Telegram All is input-only in Threaded Mode; an explicit Thread target is required.");
      callOptions?.assertAuthority?.();
    };
    assertAuthority();
    return { ...callOptions, assertAuthority };
  };
  const draftRetryNotBeforeByTarget = new Map<string, number>();
  let artifactSlot: { permit: TelegramArtifactReservation; running: boolean; consumed: boolean; released: boolean } | undefined;
  const reserveArtifact = (): TelegramArtifactReservation | undefined => {
    if (artifactSlot) return undefined;
    const slot = { permit: { release() {
      slot.released = true;
      if (!slot.running && artifactSlot === slot) artifactSlot = undefined;
    } }, running: false, consumed: false, released: false };
    artifactSlot = slot;
    return slot.permit;
  };
  return {
    reserveArtifact,
    call: async <TResponse>(
      method: string,
      body: Record<string, unknown>,
      options?: TelegramApiCallOptions,
    ): Promise<TResponse> => {
      body = { ...body };
      options = fenceOutput(method, body, options);
      const token = getBotToken();
      // Cooldown keys retain only the public bot-id prefix, not the credential.
      const botId = token?.match(/^(\d+):/)?.[1];
      const isDraft =
        method === "sendMessageDraft" || method === "sendRichMessageDraft";
      const draftKey =
        isDraft && botId
          ? `${botId}:${String(body.chat_id)}:${String(body.message_thread_id ?? "all")}`
          : undefined;
      if (draftKey) {
        const nowMs = now();
        for (const [key, deadline] of draftRetryNotBeforeByTarget) {
          if (nowMs >= deadline) draftRetryNotBeforeByTarget.delete(key);
        }
        if (draftRetryNotBeforeByTarget.has(draftKey))
          return false as TResponse;
      }
      try {
        // A draft is a replaceable snapshot, not a body to replay after backoff.
        const retryWaitOptions: TelegramApiCallOptions = recordRuntimeEvent
          ? {
              onRetryWait: (wait) => {
                recordRuntimeEvent(
                  "api",
                  new Error(
                    `Telegram API rate limit: waiting ${wait.delayMs} ms before retrying ${wait.method}`,
                  ),
                  {
                    phase: "retry-wait",
                    method: wait.method,
                    waitMs: wait.delayMs,
                    attempt: wait.attempt,
                    ...(wait.retryAfterSeconds !== undefined
                      ? { retryAfterSeconds: wait.retryAfterSeconds }
                      : {}),
                  },
                );
              },
            }
          : {};
        return await callTelegram<TResponse>(token, method, body, {
          ...(isDraft ? { ...options, maxAttempts: 1 } : options),
          ...retryWaitOptions,
        }, transport?.runStateIssuance);
      } catch (error) {
        if (draftKey && isRetryableTelegramApiError(error)) {
          draftRetryNotBeforeByTarget.set(
            draftKey,
            Math.max(
              draftRetryNotBeforeByTarget.get(draftKey) ?? 0,
              now() +
                getTelegramRetryDelayMs(
                  error,
                  0,
                  options?.retryBaseDelayMs ?? 500,
                ),
            ),
          );
        }
        throw error;
      }
    },
    callArtifactBytes: async <T>(fields: Record<string, string>, bytes: Uint8Array, fileName: string, options: TelegramApiCallOptions): Promise<T> => {
      const permit = options.artifactReservation ?? reserveArtifact();
      const slot = artifactSlot;
      if (!permit || slot?.permit !== permit || slot.released || slot.consumed) throw new TelegramApiAuthorityError(false);
      slot.consumed = true;
      slot.running = true;
      try {
        if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > TELEGRAM_ARTIFACT_MAX_BYTES)
          throw new TypeError("Artifact bytes must be bounded and nonempty.");
        fields = { ...fields };
        options = fenceOutput("sendDocument", fields, { ...options, maxAttempts: 1, retryRateLimit: false, retrySafety: "non-idempotent" })!;
        assertTelegramApiCallAuthority(options.assertAuthority, false);
        const blob = new Blob([new Uint8Array(bytes)]);
        return await callTelegramBlobMultipart<T>(assertTelegramBotTokenConfigured(getBotToken()), "sendDocument", fields, "document", blob, fileName, options);
      } finally {
        slot.running = false;
        if (!options.artifactReservation || slot.released) permit.release();
      }
    },
    callMultipart: async (
      method,
      fields,
      fileField,
      filePath,
      fileName,
      options,
    ) => {
      fields = { ...fields };
      options = fenceOutput(method, fields, options);
      return callTelegramMultipart(
        getBotToken(),
        method,
        fields,
        fileField,
        filePath,
        fileName,
        options,
      );
    },
    downloadFile: async (fileId, suggestedName, tempDir, options) => {
      return downloadTelegramFile(
        getBotToken(),
        fileId,
        suggestedName,
        tempDir,
        { ...options, ...fenceRequest(options) },
      );
    },
    answerCallbackQuery: async (callbackQueryId, text, authorityOptions) => {
      const assertAuthority = authorityOptions?.assertAuthority;
      const callbackOptions = { ...options, ...fenceRequest(assertAuthority ? { ...options, assertAuthority } : options) };
      await answerTelegramCallbackQuery(
        getBotToken(),
        callbackQueryId,
        text,
        callbackOptions,
      );
    },
  };
}
