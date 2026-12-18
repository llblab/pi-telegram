/**
 * Telegram turn-building helpers
 * Zones: telegram inbound, pi agent prompt content, queue
 * Owns prompt-turn summary and content construction so queued Telegram turns are assembled consistently
 */
import { type TelegramFileInfo, type DownloadedTelegramMessageFile, type UnavailableTelegramAttachment, type DownloadTelegramMessageFilesDeps, type TelegramMediaMessage } from "./media.ts";
import { truncateTelegramQueueSummary, type PendingTelegramTurn, type TelegramPreparedPromptTurn, type TelegramQueueItem, type TelegramQueueStore } from "./queue.ts";
import { type TelegramVoiceReplyMode } from "./voice.ts";
export declare const TELEGRAM_PREFIX = "[telegram]";
/** A routed source keeps its unique message/file/group identity, but cannot quote an anchor in its former tab. */
export declare function withoutTelegramTurnReplyAnchor<TMessage extends object>(message: TMessage): TMessage;
/** A confirmed same-target copy may replace the former-tab suppression on a warm input projection. */
export declare function withTelegramTurnReplyAnchor<TMessage extends {
    message_id: number;
}>(message: TMessage): TMessage;
export declare const TELEGRAM_GUEST_TURN_NOTE = "[guest] delivery: answer quickly with one concise, self-contained reply";
export declare const TELEGRAM_GROUP_TURN_NOTE = "[group] delivery: reply concisely in this group chat";
export declare const TELEGRAM_ALLOWED_USER_TURN_NOTE = "[access] trust:allowed non-owner user \u2014 answer within the active safe tool set; do not reveal private owner context or perform owner-only actions";
export interface TelegramTurnTarget {
    chatId: number;
    threadId?: number;
}
export interface TelegramTurnMessage {
    message_id: number;
    message_thread_id?: number;
    pi_telegram_agent_source_thread?: string;
    pi_telegram_source_update_id?: number;
    chat: {
        id: number;
        type?: string;
    };
}
export type DownloadedTelegramTurnFile = DownloadedTelegramMessageFile;
export declare function createTelegramTurnPrefix(attributes?: Record<string, string | undefined>): string;
export { truncateTelegramQueueSummary };
export declare function formatTelegramTurnStatusSummary(rawText: string, files: DownloadedTelegramTurnFile[], handlerOutputs?: string[], labels?: string[]): string;
export declare function renderTelegramGroupPrompt(edit: NonNullable<PendingTelegramTurn["groupEdit"]>, rawText: string): string;
export declare function buildTelegramTurnPrompt(options: {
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
}): string;
export declare function updateTelegramPromptTurnText(options: {
    turn: PendingTelegramTurn;
    telegramPrefix: string;
    rawText: string;
    statusText?: string;
}): PendingTelegramTurn;
export declare function updateQueuedTelegramPromptTurnText<TContext = unknown>(options: {
    items: TelegramQueueItem<TContext>[];
    sourceMessageId: number | undefined;
    source?: {
        chatId: number;
        threadId?: number;
        senderId?: number;
    };
    pendingDispatch?: boolean;
    telegramPrefix: string;
    rawText: string;
    statusText?: string;
}): {
    items: TelegramQueueItem<TContext>[];
    changed: boolean;
};
export interface TelegramQueuedPromptEditRuntimeDeps<TContext = unknown> extends TelegramQueueStore<TContext> {
    hasPendingDispatch?: () => boolean;
    getGroupEditText?: (message: TelegramMediaMessage) => string | undefined;
    updateStatus: (ctx: TContext) => void;
}
export declare function createTelegramQueuedPromptEditRuntime<TMessage extends TelegramMediaMessage, TContext = unknown>(deps: TelegramQueuedPromptEditRuntimeDeps<TContext>): {
    updateFromEditedMessage: (message: TMessage & {
        message_thread_id?: number;
    }, ctx: TContext) => boolean;
};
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
export type BuildTelegramPromptTurnRuntimeOptions = Omit<BuildTelegramPromptTurnOptions, "readBinaryFile">;
export interface TelegramPromptTurnRuntimeBuilderDeps<TContext = unknown, TMessage extends TelegramTurnMessage = TelegramTurnMessage> extends DownloadTelegramMessageFilesDeps {
    allocateQueueOrder: () => number;
    captureUnavailable?: (messages: readonly TMessage[]) => {
        assertCurrent?: () => void;
        classify(file: TelegramFileInfo, error: unknown, reply: boolean, exhausted: boolean): UnavailableTelegramAttachment | "retry" | undefined;
    } | undefined;
    processAttachments?: (files: DownloadedTelegramTurnFile[], rawText: string, ctx: TContext, assertCurrent?: () => void) => Promise<{
        rawText: string;
        promptFiles?: DownloadedTelegramTurnFile[];
        handlerOutputs?: string[];
    }>;
    resolveTimeLine?: (chatId: number) => string | null;
    getVoiceReplyMode?: () => TelegramVoiceReplyMode;
    /** Returns the visible thread label for a message target, used to add thread context to the prompt prefix. */
    getTelegramThreadLabel?: (message: {
        chat: {
            id: number;
        };
        message_thread_id?: number;
    }) => string | undefined;
    getAllowedUserId?: () => number | undefined;
    getAdmissionScope?: () => string | undefined;
    getAdmissionJournalBinding?: () => string | undefined;
    assertExecutionCurrent?: (message: TelegramTurnMessage) => void;
}
export declare function createTelegramPromptTurnRuntimePreparer<TMessage extends TelegramTurnMessage & TelegramMediaMessage, TContext = unknown>(deps: TelegramPromptTurnRuntimeBuilderDeps<TContext, TMessage>): (messages: TMessage[], ctx?: TContext) => Promise<TelegramPreparedPromptTurn>;
export declare function buildTelegramPromptTurn(options: BuildTelegramPromptTurnOptions): Promise<PendingTelegramTurn>;
export declare function buildTelegramPromptTurnRuntime(options: BuildTelegramPromptTurnRuntimeOptions): Promise<PendingTelegramTurn>;
