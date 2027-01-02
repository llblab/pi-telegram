/**
 * Telegram settings menu UI helpers
 * Zones: telegram ui, settings controls, menu composition
 * Owns hidden settings-menu rendering, settings callbacks, and persisted toggle wiring
 */
import type { TelegramActivityVerbosity, TelegramAssistantRenderingMode, TelegramProfileAccessConfig, TelegramProfileAccessControls, TelegramThreadDisplayMode, TelegramTimeMode } from "./config.ts";
import type { TelegramInlineKeyboardMarkup } from "./keyboard.ts";
import { type TelegramMenuMessageRuntimeDeps, type TelegramModelMenuState } from "./menu-model.ts";
import type { MenuModel } from "./model.ts";
import { type TelegramSectionRegistry } from "./sections.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import type { TelegramInactiveThreadCleanupReview } from "./thread-cleanup-manager.ts";
import type { TelegramVoiceReplyMode } from "./voice.ts";
export type TelegramSettingsMenuReplyMarkup = TelegramInlineKeyboardMarkup;
export interface TelegramSettingsStateDeps {
    getThreadDisplayMode?: () => TelegramThreadDisplayMode | undefined;
    isThreadDisplayCustom?: () => boolean;
    areDraftPreviewsEnabled: () => boolean;
    getAssistantRenderingMode: () => TelegramAssistantRenderingMode;
    getActivityVerbosity: () => TelegramActivityVerbosity;
    getTimeInjectionMode: () => TelegramTimeMode;
    getVoiceReplyMode: () => TelegramVoiceReplyMode;
    isVoiceReplyModeConfigured: () => boolean;
    isAutomaticThreadCleanupEnabled: () => boolean;
    getProfileAccess?: () => TelegramProfileAccessConfig;
}
export interface TelegramSettingsMutationDeps extends TelegramSettingsStateDeps {
    setThreadDisplayMode?: (mode: TelegramThreadDisplayMode) => Promise<void>;
    setDraftPreviewsEnabled: (enabled: boolean) => Promise<void>;
    setAssistantRenderingMode: (mode: TelegramAssistantRenderingMode) => Promise<void>;
    setActivityVerbosity: (verbosity: TelegramActivityVerbosity) => Promise<void>;
    setVoiceReplyMode: (mode: TelegramVoiceReplyMode | undefined) => Promise<void>;
    setTimeInjectionMode: (mode: TelegramTimeMode) => Promise<void>;
    setAutomaticThreadCleanupEnabled: (enabled: boolean) => Promise<void>;
    allowAccessUser?: TelegramProfileAccessControls["allowAccessUser"];
    blockAccessUser?: TelegramProfileAccessControls["blockAccessUser"];
    revokeAccessUser?: TelegramProfileAccessControls["revokeAccessUser"];
    unblockAccessUser?: TelegramProfileAccessControls["unblockAccessUser"];
    setAccessGuestEnabled?: TelegramProfileAccessControls["setAccessGuestEnabled"];
    setAccessGroupEnabled?: TelegramProfileAccessControls["setAccessGroupEnabled"];
    assertCurrent?: () => void;
    reviewInactiveThreads?: () => Promise<TelegramInactiveThreadCleanupReview>;
    cleanInactiveThreads?: (operationId: string) => Promise<{
        deleted: number;
        outcomeUnknown: number;
        blocked?: number;
        recovery?: "commit-ready" | "deletion-outcome-unknown" | "authority-blocked";
    }>;
}
export interface TelegramSettingsMenuOpenDeps<TModel extends MenuModel = MenuModel> extends TelegramSettingsStateDeps {
    getModelMenuState: () => Promise<TelegramModelMenuState<TModel>>;
    sendSettingsMenu: (state: TelegramModelMenuState<TModel>, text: string, replyMarkup: TelegramSettingsMenuReplyMarkup) => Promise<number | undefined>;
    storeModelMenuState: (state: TelegramModelMenuState<TModel>) => void;
}
export interface TelegramSettingsMenuCallbackDeps extends TelegramSettingsMutationDeps {
    updateSettingsMessage: (text: string, replyMarkup: TelegramSettingsMenuReplyMarkup) => Promise<void>;
    answerCallbackQuery: (callbackQueryId: string, text?: string) => Promise<void>;
    sectionRegistry?: TelegramSectionRegistry;
}
export interface TelegramSettingsMenuRuntime<TContext> {
    openSettingsMenu: (chatId: number, replyToMessageId: number | undefined, ctx: TContext, threadId?: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
    handleCallbackQuery: (query: {
        id: string;
        data?: string;
        message?: {
            message_id?: number;
            message_thread_id?: number;
            chat?: {
                id?: number;
            };
        };
    }, ctx: TContext, assertCurrent?: () => void) => Promise<boolean>;
    updateSettingsMenuMessage: (state: TelegramModelMenuState, ctx: TContext) => Promise<void>;
}
export interface TelegramSettingsMenuMessageUpdateDeps extends TelegramSettingsStateDeps {
    updateSettingsMessage: (text: string, replyMarkup: TelegramSettingsMenuReplyMarkup) => Promise<void>;
}
export interface TelegramSettingsMenuRuntimeDeps<TContext, TModel extends MenuModel = MenuModel> extends TelegramSettingsMutationDeps {
    reloadConfig?: () => Promise<void>;
    getModelMenuState: (chatId: number, ctx: TContext, threadId?: number) => Promise<TelegramModelMenuState<TModel>>;
    getStoredModelMenuState: (messageId: number | undefined, chatId?: number) => TelegramModelMenuState<TModel> | undefined;
    storeModelMenuState: (state: TelegramModelMenuState<TModel>) => void;
    editInteractiveMessage: (chatId: number, messageId: number, text: string, mode: "markdown" | "html" | "plain", replyMarkup: TelegramSettingsMenuReplyMarkup) => Promise<void>;
    sendInteractiveMessage: TelegramMenuMessageRuntimeDeps["sendInteractiveMessage"];
    answerCallbackQuery: (callbackQueryId: string, text?: string) => Promise<void>;
}
export declare function buildTelegramSettingsMenuText(): string;
export declare function buildThreadDisplaySettingsText(mode: TelegramThreadDisplayMode, custom?: boolean): string;
export declare function buildAutomaticThreadCleanupSettingsText(enabled: boolean): string;
export declare function buildInactiveThreadReviewReplyMarkup(operationId?: string, canCleanInactiveThreads?: boolean): TelegramSettingsMenuReplyMarkup;
export declare function buildDraftPreviewsSettingsText(enabled: boolean): string;
export declare function buildAssistantRenderingSettingsText(mode: TelegramAssistantRenderingMode): string;
export declare function buildActivityVerbositySettingsText(verbosity: TelegramActivityVerbosity): string;
export declare function buildVoiceReplyModeSettingsText(mode: TelegramVoiceReplyMode, configured?: boolean): string;
export declare function buildTimeInjectionModeSettingsText(mode: TelegramTimeMode): string;
type AccessList = "groups" | "allowed" | "blocked";
export declare function buildAccessSettingsPage(access: TelegramProfileAccessConfig, panel?: AccessList | "root" | number, page?: number, label?: string, publicGroup?: boolean, surface?: "group" | "guest"): {
    text: string;
    markup: {
        inline_keyboard: {
            text: string;
            callback_data: string;
        }[][];
    };
};
export declare function handleAccessPanel(data: string, deps: Pick<TelegramSettingsMutationDeps, "getProfileAccess" | "allowAccessUser" | "blockAccessUser" | "revokeAccessUser" | "unblockAccessUser" | "setAccessGroupEnabled" | "setAccessGuestEnabled" | "assertCurrent">, group?: {
    id: number;
    title?: string;
}): Promise<{
    text: string;
    markup: {
        inline_keyboard: {
            text: string;
            callback_data: string;
        }[][];
    };
    feedback: string | undefined;
} | undefined>;
export declare function buildTelegramSettingsMenuReplyMarkup(draftPreviewsEnabled: boolean, assistantRenderingModeOrVoiceReplyMode: TelegramAssistantRenderingMode | TelegramVoiceReplyMode, voiceReplyModeOrTimeInjectionMode: TelegramVoiceReplyMode | TelegramTimeMode, timeInjectionModeOrSectionRegistry?: TelegramTimeMode | TelegramSectionRegistry, sectionRegistryOrVoiceReplyModeConfigured?: TelegramSectionRegistry | boolean, voiceReplyModeConfigured?: boolean, automaticThreadCleanupEnabled?: boolean, activityVerbosity?: TelegramActivityVerbosity, threadDisplayMode?: TelegramThreadDisplayMode, threadDisplayCustom?: boolean, profileAccess?: TelegramProfileAccessConfig): TelegramSettingsMenuReplyMarkup;
export declare function buildThreadDisplaySettingsReplyMarkup(mode: TelegramThreadDisplayMode, custom?: boolean): TelegramSettingsMenuReplyMarkup;
export declare function buildAutomaticThreadCleanupSettingsReplyMarkup(enabled: boolean, canReviewInactiveThreads?: boolean): TelegramSettingsMenuReplyMarkup;
export declare function buildDraftPreviewsSettingsReplyMarkup(enabled: boolean): TelegramSettingsMenuReplyMarkup;
export declare function buildAssistantRenderingSettingsReplyMarkup(mode: TelegramAssistantRenderingMode): TelegramSettingsMenuReplyMarkup;
export declare function buildActivityVerbositySettingsReplyMarkup(verbosity: TelegramActivityVerbosity): TelegramSettingsMenuReplyMarkup;
export declare function buildTimeInjectionModeSettingsReplyMarkup(mode: TelegramTimeMode): TelegramSettingsMenuReplyMarkup;
export declare function buildVoiceReplyModeSettingsReplyMarkup(mode: TelegramVoiceReplyMode, configured?: boolean): TelegramSettingsMenuReplyMarkup;
export declare function handleTelegramSettingsMenuCallbackAction(callbackQueryId: string, data: string | undefined, deps: TelegramSettingsMenuCallbackDeps): Promise<boolean>;
export declare function createTelegramSettingsMenuRuntime<TContext, TModel extends MenuModel = MenuModel>(deps: TelegramSettingsMenuRuntimeDeps<TContext, TModel>, sectionRegistry?: TelegramSectionRegistry): TelegramSettingsMenuRuntime<TContext>;
export {};
