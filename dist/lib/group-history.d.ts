/**
 * Ephemeral RAM ring buffer and scoped read-only tool for opt-in Telegram group history
 * Zones: telegram inbound, pi agent tool
 * Owns bounded in-memory group message buffering, deny-list filtering, privacy-mode inference, and turn-locked history queries
 */
import { type TelegramProfileAccessConfig } from "./config.ts";
import { type TelegramExternalReplyInfo, type TelegramTextQuote } from "./media.ts";
import type { ExtensionAPI } from "./pi.ts";
export declare const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_MESSAGES = 512;
export declare const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_AGE_MS: number;
export declare const TELEGRAM_GROUP_HISTORY_DEFAULT_MAX_BYTES: number;
export declare const TELEGRAM_GROUP_HISTORY_QUERY_DEFAULT_LIMIT = 50;
export declare const TELEGRAM_GROUP_HISTORY_QUERY_MAX_LIMIT = 200;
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
        from?: {
            id?: number;
            is_bot?: boolean;
            username?: string;
        };
    };
}
/**
 * Determines whether a group/supergroup message explicitly addresses this bot via
 * `@bot_username` mention or direct reply to a bot-authored message, and strips a
 * leading `@bot_username` prefix from the prompt text when present.
 */
export declare function isTelegramGroupMessageAddressedToBot(message: TelegramGroupMessageAddressingLike, identity: {
    botId?: number;
    botUsername?: string;
}): {
    addressed: boolean;
    strippedText?: string;
};
export interface TelegramGroupHistoryMessageLike extends TelegramGroupMessageAddressingLike {
    message_id?: number;
    message_thread_id?: number;
    date?: number;
    edit_date?: number;
    chat?: {
        id?: number;
        type?: string;
        title?: string;
    };
    from?: {
        id?: number;
        is_bot?: boolean;
        username?: string;
        first_name?: string;
        last_name?: string;
    };
    reply_to_message?: {
        message_id?: number;
        from?: {
            id?: number;
            is_bot?: boolean;
            username?: string;
        };
    };
    external_reply?: TelegramExternalReplyInfo;
    quote?: TelegramTextQuote;
    photo?: unknown;
    voice?: unknown;
    video_note?: unknown;
    video?: unknown;
    audio?: unknown;
    document?: {
        file_name?: string;
    };
    sticker?: {
        emoji?: string;
    };
    animation?: unknown;
    poll?: {
        question?: string;
    };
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
/**
 * Builds lightweight text + media-type placeholders for RAM buffering without
 * downloading any files or touching disk.
 */
export declare function extractTelegramGroupHistoryContent(message: TelegramGroupHistoryMessageLike): string | undefined;
/**
 * Creates an in-memory, non-durable RAM ring buffer for opt-in Telegram groups.
 * Never persists to disk, never downloads media, excludes `denyUsers`, and clears on reload/disconnect/shutdown.
 */
export declare function createTelegramGroupHistoryBuffer(options?: {
    now?: () => number;
}): TelegramGroupHistoryBuffer;
export interface TelegramGroupHistoryBatchFilterDeps {
    buffer: Pick<TelegramGroupHistoryBuffer, "recordMessage">;
    getActiveProfileName: () => string | undefined;
    getProfileAccess: () => TelegramProfileAccessConfig | undefined;
    getAllowedUserId: () => number | undefined;
    getBotIdentity: () => {
        botId?: number;
        botUsername?: string;
    };
    wantsGroupMessages?: (chatId: number) => boolean;
    isOwnerAccessCommand?: (text: string, botUsername?: string) => boolean;
}
/**
 * Buffers opt-in group messages into RAM before durable journal persistence and omits pure
 * unaddressed background chatter from journal custody when no raw update handlers are registered.
 */
export declare function createTelegramGroupHistoryBatchFilter(deps: TelegramGroupHistoryBatchFilterDeps): <TUpdate extends {
    update_id?: number;
    message?: TelegramGroupHistoryMessageLike;
    edited_message?: TelegramGroupHistoryMessageLike;
}>(updates: readonly TUpdate[]) => readonly TUpdate[];
export interface TelegramGroupHistoryToolDeps {
    buffer: {
        query(input: Parameters<TelegramGroupHistoryBuffer["query"]>[0]): TelegramGroupHistoryQueryResult | Promise<TelegramGroupHistoryQueryResult>;
    };
    getActiveTurn: () => {
        chatId: number;
        target?: {
            chatId: number;
            threadId?: number;
        };
        surface?: "private" | "guest" | "group";
    } | undefined;
    getActiveProfileName: () => string | undefined;
    getProfileAccess?: () => TelegramProfileAccessConfig | undefined;
}
/**
 * Registers the read-only `telegram_group_history` tool (`defaultActive: false`),
 * activated only during group turns and strictly locked to the active turn's `(chatId, threadId?)`.
 */
export declare function registerTelegramGroupHistoryTool(pi: ExtensionAPI, deps: TelegramGroupHistoryToolDeps): void;
