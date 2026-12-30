/**
 * Telegram inbound routing composition
 * Zones: telegram inbound, orchestration, queue/menu/command composition
 * Wires authorized updates into known private SDK collection, menus, commands, media grouping, and prompt queueing; owns exact assistant-output target/route authority capture
 */
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import * as Delivery from "./delivery.ts";
import { isTelegramGroupMessageAddressedToBot } from "./group-history.ts";
import type { TelegramInboundHandlerRuntime } from "./inbound.ts";
import * as Media from "./media.ts";
import * as Menu from "./menu.ts";
import * as Model from "./model.ts";
import * as OutboundHandlers from "./outbound.ts";
import type { TelegramMessageOwnershipOrigin, TelegramOriginalForwardOwnership } from "./ownership.ts";
import * as PromptTemplates from "./prompt-templates.ts";
import * as Queue from "./queue.ts";
import type { TelegramBridgeRuntime } from "./runtime.ts";
import type { TelegramSectionRegistry } from "./sections.ts";
import type { TelegramApiCallOptions, TelegramInputRichMessage } from "./telegram-api.ts";
import * as TelegramApi from "./telegram-api.ts";
import * as TextGroups from "./text-groups.ts";
import * as ThreadLiveRebind from "./thread-live-rebind.ts";
import type { TelegramRoutedMessage } from "./thread-live-rebind.ts";
export type { TelegramRoutedMessage };
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as ThreadReroute from "./thread-reroute.ts";
import type { TelegramRoutedCallbackQuery } from "./thread-reroute.ts";
export type { TelegramRoutedCallbackQuery };
import type { TelegramInstanceThreadIdentityCandidate, TelegramTopicTargetRecord } from "./threads.ts";
interface TelegramPromptPeerView {
    id?: unknown;
    is_bot?: unknown;
    username?: unknown;
    first_name?: unknown;
    last_name?: unknown;
    title?: unknown;
}
export declare function resolveTelegramGuestPromptPeer(input: {
    chatType?: string;
    chat?: TelegramPromptPeerView;
    from?: TelegramPromptPeerView;
    replyFrom?: TelegramPromptPeerView;
    guestBotCallerUser?: TelegramPromptPeerView;
    guestBotCallerChat?: TelegramPromptPeerView;
    ownerUserId?: number;
}): string | undefined;
/** Stable file scope of the remote Guest Mode peer: username, else numeric id; never the bot's own scope. */
export declare function resolveTelegramGuestFileScope(input: Parameters<typeof resolveTelegramGuestPromptPeer>[0]): string;
import * as Threads from "./threads.ts";
import * as Updates from "./updates.ts";
export declare function isTelegramAllTabCommandExpired(message: {
    date?: number;
    message_thread_id?: number;
}, nowMs?: number): boolean;
export interface TelegramInboundBusProjectionRuntime {
    getTargetOwnership: Updates.TelegramTargetOwnershipLookup;
    getLiveThreadTargets(): Queue.TelegramQueueTarget[];
    getLocalThreadLabelForTarget(target: Queue.TelegramQueueTarget): string | undefined;
}
export declare function createTelegramInboundBusProjectionRuntime(deps: {
    instanceId: string;
    listFollowers(): readonly Bus.TelegramBusFollowerView[];
    listThreadRecords(): readonly TelegramTopicTargetRecord[];
    getLeaderTarget(): Queue.TelegramQueueTarget | undefined;
    isFollowerRegistered(): boolean;
    getFollowerTarget(): Queue.TelegramQueueTarget | undefined;
    getCurrentIdentity(target?: Queue.TelegramQueueTarget): TelegramInstanceThreadIdentityCandidate;
}): TelegramInboundBusProjectionRuntime;
/** Known SDK sources only; unknown-reply/history and foreign custody remain publication gates. */
export interface TelegramPrivateDeliveryReplyPorts {
    getBotId: () => number | undefined;
    getOriginalOwnership: (chatId: number, messageId: number) => TelegramMessageOwnershipOrigin | undefined;
    captureOriginalOwnership: (chatId: number, messageId: number) => TelegramOriginalForwardOwnership | undefined;
}
/** Reject-only privacy fence. Attachment input cannot certify disposition through the Text/ordinary lanes. */
export declare function createTelegramAttachmentReplyPrivacyGuard(ports: Pick<TelegramPrivateDeliveryReplyPorts, "getBotId">): (message: TelegramRoutedMessage) => void;
export declare function createTelegramPrivateTextReplyClassifier(ports: TelegramPrivateDeliveryReplyPorts, getCurrentInstanceId: () => string | undefined): Updates.TelegramPrivateTextReplyClassifier;
export declare function createTelegramLocalTextInputReplyHandler(ports: TelegramPrivateDeliveryReplyPorts, getCurrentInstanceId: () => string | undefined): (message: TelegramRoutedMessage, edited: boolean) => boolean;
export interface TelegramInboundRouteRuntimeDeps<TMessage extends TelegramRoutedMessage, TCallbackQuery extends TelegramRoutedCallbackQuery, TContext, TModel extends Model.MenuModel> extends ThreadReroute.TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext> {
    privateDeliveryReplies?: TelegramPrivateDeliveryReplyPorts;
    /** Explicit reset action from the name dialog, never a text command. */
    resetCurrentThreadName?: Commands.TelegramThreadDisplayNameResetPort;
    notifyRoutingHold?: (ctx: TContext, message: string) => void;
    /** Only a proven unrelated recipient may fall through to unbound routing; missing authority must retry. */
    captureRecreatedFollowerStartRecipient?: (source: Updates.TelegramFollowerStartSource, ctx: TContext) => (() => boolean) | "unchanged" | "unrelated" | "unavailable";
    getCommandReplyTarget?: Commands.TelegramCommandTargetRuntimeDeps<TContext>["getReplyTarget"];
    getMessageOwnership?: Updates.TelegramMessageOwnershipLookup;
    recordMessageOwnership?: Updates.TelegramMessageOwnershipRecorder;
    getLocalThreadLabelForTarget?: (target: Queue.TelegramQueueTarget) => string | undefined;
    handleTelegramTopicLifecycleUpdate?: (lifecycle: Updates.TelegramTopicLifecycleUpdate<TMessage>, ctx: TContext) => Promise<void> | void;
    handleTelegramThreadTargetObserved?: (target: Threads.TelegramTopicTargetRecord["target"], ctx: TContext) => Promise<void> | void;
    bridgeRuntime: TelegramBridgeRuntime;
    mediaGroupRuntime: Media.TelegramMediaGroupController<TMessage, TContext>;
    textGroupRuntime: TextGroups.TelegramTextGroupController<TMessage, TContext>;
    queueMutationRuntime: Queue.TelegramQueueMutationController<TContext>;
    modelMenuRuntime: Menu.TelegramModelMenuRuntime<TModel>;
    currentModelRuntime: Model.CurrentModelRuntime<TContext, TModel>;
    modelSwitchController: Model.TelegramModelSwitchController<TContext, Model.ScopedTelegramModel<TModel>>;
    menuActions: Menu.TelegramMenuActionRuntime<TContext, TModel>;
    /** Thinking controls refuse while the active Telegram turn expects a voice reply. */
    isVoiceReplyActive?: () => boolean;
    updateSettingsMenuMessage?: (state: Menu.TelegramModelMenuState<TModel>, ctx: TContext) => Promise<void>;
    openQueueMenu: (chatId: number, replyToMessageId: number, ctx: TContext, threadId?: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
    settingsMenuCallbackHandler?: (query: TCallbackQuery, ctx: TContext, assertCurrent?: () => void) => Promise<boolean>;
    queueMenuCallbackHandler: (query: TCallbackQuery, ctx: TContext) => Promise<boolean>;
    buttonActionStore?: OutboundHandlers.TelegramButtonActionStore;
    invokeBoundButtonAction?: (action: OutboundHandlers.TelegramOutboundButtonAction, query: TCallbackQuery, ctx: TContext) => Promise<false | "new" | "edit">;
    inboundHandlerRuntime: TelegramInboundHandlerRuntime<TContext>;
    updateStatus: (ctx: TContext, error?: string) => void;
    dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
    requestNextDispatchAnnouncement?: () => void;
    requestDeferredDispatchNextQueuedTelegramTurn?: (dispatch: (ctx: TContext) => void) => void;
    hasDeferredDispatchContext?: () => boolean;
    startTypingLoop?: (ctx: TContext, chatId?: number, options?: {
        target?: {
            chatId: number;
            threadId?: number;
        };
    }) => void;
    stopTypingLoop?: () => void;
    editSelectionMessage?: (chatId: number, messageId: number, markdown: string, rendering: "rich" | "html", replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup, options: TelegramApi.TelegramApiUiAuthorityOptions) => Promise<void>;
    editMessageReplyMarkup?: (chatId: number, messageId: number, replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup, options?: TelegramApi.TelegramApiUiAuthorityOptions) => Promise<void>;
    answerGuestQuery: (guestQueryId: string, text?: string, options?: {
        parseMode?: "HTML";
    }) => Promise<void>;
    /** Answers the guest query immediately and returns its inline message id. */
    answerGuestQueryForInlineMessage?: (guestQueryId: string, text: string, options?: {
        parseMode?: "HTML";
    }) => Promise<string | undefined>;
    /** Starts the animated placeholder on an answered guest inline message. */
    startGuestPlaceholder?: (inlineMessageId: string) => void;
    /** Starts the animated working placeholder on a reply-anchored group message. */
    startGroupPlaceholder?: (chatId: number, messageId: number, target?: {
        chatId: number;
        threadId?: number;
    }) => void;
    dismissGroupPlaceholder?: (chatId: number, messageId: number, isCurrent: () => boolean) => Promise<void>;
    accessControls?: Commands.TelegramCommandRuntimeDeps<TMessage, TContext>["accessControls"];
    setMyCommands: Commands.TelegramBotCommandRegistrationDeps["setMyCommands"];
    validateThreadName?: (threadName: string) => string | undefined;
    getCommands: () => Parameters<typeof PromptTemplates.getTelegramPromptTemplateCommands>[0];
    getPromptTemplateMenuEntries: ReturnType<typeof PromptTemplates.createTelegramPromptTemplateMenuGetter>;
    downloadFile: Media.DownloadTelegramMessageFilesDeps["downloadFile"];
    captureFollowerRegistrationAuthority?: () => (() => void) | undefined;
    getRegisteredFollowerTarget?: () => Queue.TelegramQueueTarget | undefined;
    isPublishedRecipientCurrent?: (ctx: TContext, target: Queue.TelegramQueueTarget) => boolean;
    resolveTimeLine?: (chatId: number) => string | null;
    getThinkingLevel: () => Model.ThinkingLevel;
    setThinkingLevel: (level: Model.ThinkingLevel) => void;
    persistScopedModelPatterns?: (patterns: string[], ctx: TContext) => Promise<void>;
    setModel: (model: TModel) => Promise<boolean>;
    sendUserMessage?: (message: string, options?: Queue.TelegramPromptDeliveryOptions) => void;
    hasPendingMessages: (ctx: TContext) => boolean;
    requestNewSession?: (source: unknown) => void;
    captureReload?: (source: unknown) => (() => void) | undefined;
    requestQuit?: (source: unknown) => void;
    confirmations?: Delivery.TelegramDeliveryConfirmationPort & Partial<Delivery.TelegramDeliveryChoicePort & Delivery.TelegramDeliveryTaskViewPort>;
    compact: (ctx: TContext, callbacks: {
        onComplete: () => void;
        onError: (error: unknown) => void;
    }) => void;
    beginCommandEffectWork?: Commands.TelegramCommandRuntimeDeps<TMessage, TContext>["beginCommandEffectWork"];
    sectionRegistry?: TelegramSectionRegistry;
    sendSectionRichMessage?: (chatId: number, message: TelegramInputRichMessage, options?: {
        target?: {
            chatId: number;
            threadId?: number;
        };
    }) => Promise<number | undefined>;
}
export { isTelegramGroupMessageAddressedToBot };
export declare function createTelegramInboundRouteRuntime<TUpdate extends Updates.TelegramUpdateFlow & {
    message?: TMessage;
    edited_message?: TMessage;
    callback_query?: TCallbackQuery;
}, TMessage extends TelegramRoutedMessage, TCallbackQuery extends TelegramRoutedCallbackQuery, TContext, TModel extends Model.MenuModel>(deps: TelegramInboundRouteRuntimeDeps<TMessage, TCallbackQuery, TContext, TModel>): Updates.TelegramUpdateRuntimeController<TContext, TUpdate> & {
    expireRoutingInput: NonNullable<Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["expireRoutingInput"]>;
    shouldReviewHistoricalInput: NonNullable<Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["shouldReviewHistoricalInput"]>;
    shouldHoldPendingInput: NonNullable<Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["shouldHoldPendingInput"]>;
    forgetPreviousWorld(input: Updates.TelegramHeldSourcePreparation<TContext>, captureTransport?: (ctx: TContext) => (() => boolean) | undefined): Promise<{
        forgotten: number;
        deleted: number;
    }>;
    prepareHeldQueueReceipt: NonNullable<Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["beforeQueueReceiptPublished"]>;
    onTemporaryInputCompleted(updateIds: readonly number[], ctx: TContext, journalBindingKey?: string): void;
    waitForRestoreSettlement(): Promise<void>;
    /** Commands-owned registry port for dormant scoped recipient assembly, not ordinary update replay. */
    prepareHeldCommand: ReturnType<typeof Commands.createTelegramCommandHandlerTargetRuntime<TMessage, TContext>>["prepareHeldCommand"];
    canPrepareHeldCommand: ReturnType<typeof Commands.createTelegramCommandHandlerTargetRuntime<TMessage, TContext>>["canPrepareHeldCommand"];
    /** Agent-settled hint: wakes waiting leader cleanup retries early; every readiness gate is still sampled fresh. */
    onSessionSettled(ctx: TContext): void;
    /** Lifetime-fenced hint from drained publication/activity/delivery/API owners; never a cleanup grant. */
    onDeliverySettled(ctx: TContext): void;
    /** Fresh body-free recipient observation only; never reconstructs an attempt or grants cleanup. */
    observeLiveRebindLeaderWork(intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext): Promise<Bus.TelegramBusLiveRebindWorkObservation | undefined>;
    /** Fresh non-destructive candidate only; no retained idle, cleanup action or deletion grant. */
    prepareLiveRebindLeaderCleanup(intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext): Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    /** Requires the authenticated peer's exact retained released carrier; never recreates save/apply/release. */
    prepareLiveRebindFollowerCleanup(intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext): Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    /**
     * One cleanup attempt under fresh admission: a fresh clear sample, then the durable issue marker, one unretried
     * deletion and the terminal record. `not-ready` leaves the released row unissued; `undefined` is lost authority.
     */
    issueLiveRebindLeaderCleanup(intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext): Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
    issueLiveRebindFollowerCleanup(intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext): Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
    /** Coordinator-only prompt admission; caller retains Workspace/canonical and exact recipient authority. */
    continueLiveRebindPrompt(messages: readonly TMessage[], ctx: TContext, target: Queue.TelegramQueueTarget & {
        threadId: number;
    }, isCurrent: () => boolean): Promise<boolean>;
};
export interface TelegramAssistantOutputAuthority<TTransportStamp> {
    transportStamp: TTransportStamp;
    route: "direct" | "follower" | "none";
    directEpoch?: number | string;
    followerGeneration?: string;
    target?: Queue.TelegramQueueTarget;
}
export interface TelegramAssistantOutputAuthorityRuntime<TTransportStamp> {
    captureAuthority: () => TelegramAssistantOutputAuthority<TTransportStamp>;
    isAuthorityActive: (authority: TelegramAssistantOutputAuthority<TTransportStamp>) => boolean;
    canDeliver: () => boolean;
}
export declare function createTelegramAssistantOutputAuthorityRuntime<TTransportStamp>(deps: {
    getPreferredTarget: () => Queue.TelegramQueueTarget | undefined;
    getFallbackChatId: () => number | undefined;
    getTransportStamp: () => TTransportStamp;
    isTransportStampActive: (stamp: TTransportStamp) => boolean;
    ownsDirect: () => boolean;
    getDirectEpoch: () => number | string | undefined;
    isFollowerRegistered: () => boolean;
    getFollowerGeneration: () => string | undefined;
}): TelegramAssistantOutputAuthorityRuntime<TTransportStamp>;
