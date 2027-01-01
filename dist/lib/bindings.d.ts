/**
 * Telegram bridge binding composition
 * Zones: telegram, pi agent, orchestration
 * Owns pi-facing tool, command, and lifecycle hook registration for the entrypoint
 */
import * as ActivityVerbosity from "./activity-verbosity.ts";
import * as Activity from "./activity.ts";
import type { TelegramActiveToolFence } from "./active-tools.ts";
import type { TelegramBusFollowerCommandOwner } from "./bus-follower.ts";
import type { TelegramBusLiveRebindWorkState, TelegramBusSelectedMenuDeliveryObservation, TelegramBusSelectedMenuTextEffect } from "./bus.ts";
import * as ChannelPosts from "./channel-posts.ts";
import * as Commands from "./commands.ts";
import * as Config from "./config.ts";
import * as Delivery from "./delivery.ts";
import * as GenerativeApps from "./generative-apps.ts";
import * as GroupHistory from "./group-history.ts";
import * as Keyboard from "./keyboard.ts";
import * as Lifecycle from "./lifecycle.ts";
import * as Locks from "./locks.ts";
import * as Menu from "./menu.ts";
import * as Model from "./model.ts";
import * as OutboundAttachments from "./outbound-attachments.ts";
import * as OutboundHandlers from "./outbound.ts";
import type { TelegramMessageOwnershipRecord, TelegramMessageOwnershipStore } from "./ownership.ts";
import * as Pi from "./pi.ts";
import * as Preview from "./preview.ts";
import * as Prompts from "./prompts.ts";
import * as Queue from "./queue.ts";
import * as Replies from "./replies.ts";
import * as Routing from "./routing.ts";
import * as Runtime from "./runtime.ts";
import * as Setup from "./setup.ts";
import * as Status from "./status.ts";
import { type TelegramTarget } from "./target.ts";
import * as TelegramApi from "./telegram-api.ts";
import type { TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
/** Compose any registered held command over captured recipient effects; no ordinary follower API fallback. */
export declare function createTelegramFollowerSelectedCommandBinding<TContext, TModel extends Model.MenuModel = Model.MenuModel>(deps: {
    ctx: TContext;
    operationId: string;
    registrationGeneration: string;
    name: string;
    target: TelegramTarget & {
        threadId: number;
    };
    recipient: Pick<TelegramBusFollowerCommandOwner<TContext>, "isCurrent" | "assertRecipientCurrent" | "assertRecipientCurrentBounded">;
    command: Pick<ReturnType<typeof Commands.createTelegramCommandHandlerTargetRuntime<Commands.TelegramCommandRuntimeMessage, TContext>>, "prepareHeldCommand" | "canPrepareHeldCommand">;
    menu?: Omit<Menu.TelegramMenuActionRuntimeDeps<TContext, TModel>, "sendTextReply" | "sendInteractiveMessage" | "editInteractiveMessage">;
    deliver(effect: TelegramBusSelectedMenuTextEffect, assertAuthority: () => void, assertValidatedRecipient?: TelegramBusFollowerCommandOwner<TContext>["assertRecipientCurrentBounded"]): Promise<TelegramBusSelectedMenuDeliveryObservation>;
    recordOwnership: (receipt: Parameters<Replies.TelegramReplyOwnershipRecorder["record"]>[0]) => TelegramMessageOwnershipRecord | void;
    isCurrentMenuOwnership?: TelegramMessageOwnershipStore["isCurrent"];
}): TelegramBusFollowerCommandOwner<TContext> | undefined;
type ActivePiModel = NonNullable<Pi.ExtensionContext["model"]>;
type TelegramRuntimeEventRecorder = (category: string, error: unknown, details?: Record<string, unknown>) => void;
type TelegramBridgeStatusUpdater = Status.TelegramStatusRuntime<Pi.ExtensionContext>["updateStatus"];
type TelegramAgentTargetResolver = NonNullable<OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["resolveAgentTarget"]>;
type TelegramAgentMessageRouter = NonNullable<OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["routeAgentMessage"]>;
export interface TelegramQueueBindingRuntime<TContext> {
    mutation: Queue.TelegramQueueMutationController<TContext>;
    dispatchNext: (ctx: TContext) => void;
    requestNextDispatchAnnouncement: () => void;
    cancelNextDispatchAnnouncement: () => void;
    watchdog: Queue.TelegramQueueDispatchWatchdogRuntime<TContext>;
    releaseNativeSteerProtection: (capturedGeneration: number) => void;
    onTurnEnd: (event: Pick<Pi.TurnEndEvent, "turnIndex" | "outcome">, ctx: TContext) => Pi.TurnEndEventResult | undefined;
}
export declare function createTelegramQueueBindingRuntime<TContext>(deps: {
    store: Queue.TelegramQueueStateStore<TContext>;
    queue: Pick<Runtime.TelegramBridgeRuntime["queue"], "allocateItemOrder">;
    lifecycle: Pick<Runtime.TelegramBridgeRuntime["lifecycle"], "isCompactionInProgress" | "hasDispatchPending"> & Partial<Pick<Runtime.TelegramBridgeRuntime["lifecycle"], "getActiveToolExecutions">>;
    activeTurn: Pick<Queue.TelegramActiveTurnStore, "has"> & Partial<Pick<Queue.TelegramActiveTurnStore, "get">>;
    admission: {
        getSettlement: () => {
            onItemsDiscarded: (items: readonly Queue.TelegramQueueItem<TContext>[], ctx: TContext) => boolean;
            isItemReady: (item: Queue.TelegramQueueItem<TContext>) => boolean;
            onPromptHandedOff?: (item: Pick<Queue.PendingTelegramTurn, "admissionReceipts">, ctx: TContext) => boolean;
            onControlSettled: (item: Queue.PendingTelegramControlItem<TContext>, ctx: TContext) => void;
        } | undefined;
        hasPendingQueueMutationForItem: (item: Queue.TelegramQueueItem<TContext>) => boolean;
    };
    transportStamp: Pick<Queue.TelegramTransportStampRuntime, "isActive">;
    deferredDispatch: Pick<Queue.TelegramDeferredQueueDispatchRuntime<TContext>, "isBound" | "getGeneration" | "isGenerationActive">;
    promptDispatch: Runtime.TelegramPromptDispatchRuntime<TContext>;
    followerTurnProtection?: {
        captureRegistrationAuthority: (target: TelegramTarget, prompts: readonly Queue.PendingTelegramTurn[]) => (() => boolean) | undefined;
        getLedger: () => Pick<TelegramWorkspaceAdmissionLedger, "acquireActiveTurn"> | undefined;
    };
    isIdle: (ctx: TContext) => boolean;
    hasPendingMessages: (ctx: TContext) => boolean;
    isContextCurrent?: (ctx: TContext) => boolean;
    isContextAborted?: (ctx: TContext) => boolean;
    isShutdownRequested?: () => boolean;
    updateStatus: (ctx: TContext, error?: string) => void;
    sendTextReply: Queue.TelegramQueueDispatchRuntimeDeps<TContext>["sendTextReply"];
    sendUserMessage: Queue.TelegramQueueDispatchRuntimeDeps<TContext>["sendUserMessage"];
    reconcileNextDispatchAnnouncementReplyOwnership?: (item: Queue.PendingTelegramTurn) => void;
    activeToolFence?: TelegramActiveToolFence;
    dismissGroupPlaceholder?: Replies.TelegramGroupPlaceholderRuntime["dismiss"];
    recordRuntimeEvent?: TelegramRuntimeEventRecorder;
}): TelegramQueueBindingRuntime<TContext>;
export interface TelegramGenerativeAppLiveSurfaceBinding {
    get: () => GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle> | undefined;
    set: (runtime: GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle> | undefined) => void;
    shutdown: () => void;
}
export declare function createTelegramGenerativeAppLiveSurfaceBinding(): TelegramGenerativeAppLiveSurfaceBinding;
export declare function createTelegramGenerativeAppBoundButtonActionInvoker<TQuery extends {
    message?: {
        chat?: {
            id?: number;
        };
        message_id?: number;
        message_thread_id?: number;
    };
}>(deps: {
    agentDir: string;
    /** @internal Native callback-worker ownership only; no disposition or successor permission. */
    callbackWorkerDrain?: true;
    /** @internal Only an originally bound callback can supply an app predecessor. */
    callbackSuccessor?: "bound";
    /** @internal Qualified mode joins issued native origins without requiring provenance for legacy execution. */
    callbackDispatch?: "qualified";
    onOwnerObserved?: GenerativeApps.GenerativeAppRuntimeOptions["onOwnerObserved"];
    assertExecutionCurrent: (query: TQuery) => void;
    getExecutionFence: (query: TQuery) => GenerativeApps.GenerativeAppExecutionFence | undefined;
    getActiveProfileName?: () => string | undefined;
    getLiveSurfaceRuntime?: () => GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle> | undefined;
    planOutput: ReturnType<typeof OutboundHandlers.createTelegramOutboundReplyPlanner>;
    sendMarkdownReply: (chatId: number, replyToMessageId: number, markdown: string, options?: {
        replyMarkup?: OutboundHandlers.TelegramOutboundButtonMarkup;
        target?: TelegramTarget;
    }) => Promise<unknown>;
    editInteractiveMessage?: (chatId: number, messageId: number, markdown: string, mode: "markdown", replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup) => Promise<void>;
    /** App output uses its configured Markdown carrier; harness-owned interactive menus stay HTML. */
    editMarkdownMessage?: (chatId: number, messageId: number, markdown: string, replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup, options?: Parameters<typeof Replies.editTelegramSingleMarkdownMessage>[6]) => Promise<void>;
    recordRuntimeEvent: TelegramRuntimeEventRecorder;
}): (action: OutboundHandlers.TelegramOutboundButtonAction, query: TQuery) => Promise<false | "new" | "edit">;
export interface TelegramAgentMessageToolRoutingRuntime {
    resolveAgentTarget: TelegramAgentTargetResolver;
    routeAgentMessage: TelegramAgentMessageRouter;
    canSendDirect: () => boolean;
}
export declare function createTelegramAgentMessageToolRoutingRuntime(deps: {
    ownsLeader: () => boolean;
    ownsDirectDelivery: () => boolean;
    isFollowerRegistered: () => boolean;
    getSourceTarget: () => TelegramTarget | undefined;
    getSourceThreadName: () => string | undefined;
    local: {
        resolveTarget: (selector: Parameters<TelegramAgentTargetResolver>[0], sourceTarget?: TelegramTarget) => Awaited<ReturnType<TelegramAgentTargetResolver>> | undefined;
        route: (input: {
            sourceTarget?: TelegramTarget;
            sourceThreadName?: string;
            message: Parameters<TelegramAgentMessageRouter>[0];
        }) => Promise<void>;
    };
    follower: {
        resolveTarget: TelegramAgentTargetResolver;
        routeMessage: TelegramAgentMessageRouter;
    };
}): TelegramAgentMessageToolRoutingRuntime;
export interface TelegramAssistantOutputBindingRuntime<TTransportStamp> {
    runtime: Activity.TelegramAssistantOutputRuntime;
    observeEvent: (event: Activity.TelegramActivityEvent) => void;
    authority: Routing.TelegramAssistantOutputAuthorityRuntime<TTransportStamp>;
}
export declare function createTelegramAssistantOutputBindingRuntime<TTransportStamp>(deps: {
    authority: {
        getPreferredTarget: () => OutboundAttachments.TelegramQueuedOutboundAttachmentTurnView["target"] | undefined;
        getFallbackChatId: () => number | undefined;
        getTransportStamp: () => TTransportStamp;
        isTransportStampActive: (stamp: TTransportStamp) => boolean;
        ownsDirect: () => boolean;
        getDirectEpoch: () => number | string | undefined;
        isFollowerRegistered: () => boolean;
        getFollowerGeneration: () => string | undefined;
    };
    sender: Parameters<typeof OutboundHandlers.createTelegramAssistantOutputSender<TTransportStamp>>[0];
    waitForActivityIdle?: () => Promise<void>;
    prepareTelegramPreview?: () => Activity.TelegramAssistantOutputPreparation | undefined;
    getActiveGuestQueryId?: () => string | undefined;
    getActiveTurn?: () => Queue.PendingTelegramTurn | undefined;
    enqueue?: Activity.TelegramActivityPublicationRuntime["enqueue"];
    recordRuntimeEvent: TelegramRuntimeEventRecorder;
}): TelegramAssistantOutputBindingRuntime<TTransportStamp>;
type TelegramAssistantOutputAuthority<TTransportStamp> = ReturnType<Routing.TelegramAssistantOutputAuthorityRuntime<TTransportStamp>["captureAuthority"]>;
export interface TelegramBridgePublicationRuntime {
    enqueue: Activity.TelegramActivityPublicationRuntime["enqueue"];
    reserve: Activity.TelegramActivityPublicationRuntime["reserve"];
    hasPending: Activity.TelegramActivityPublicationRuntime["hasPending"];
    beginWork: Activity.TelegramActivityPublicationRuntime["beginWork"];
    hasUnconfirmed: Activity.TelegramActivityPublicationRuntime["hasUnconfirmed"];
    capture: () => {
        target?: Queue.TelegramQueueTarget;
        isCurrent: () => boolean;
    };
}
export interface TelegramActivityBindingRuntime {
    publicationRuntime: TelegramBridgePublicationRuntime;
    activityRuntime: Activity.TelegramActivityRuntime;
    activityVerbosityRuntime: ActivityVerbosity.TelegramActivityVerbosityRuntime;
    assistantOutputRuntime: Activity.TelegramAssistantOutputRuntime;
}
/** Compose public activity fanout, verbosity, and assistant output ordering. */
export declare function createTelegramActivityBindingRuntime<TTransportStamp>(deps: {
    generation: string;
    captureDrain?: () => (() => void) | undefined;
    assistantOutput: Omit<Parameters<typeof createTelegramAssistantOutputBindingRuntime<TTransportStamp>>[0], "waitForActivityIdle" | "enqueue">;
    activityVerbosity: Omit<Parameters<typeof ActivityVerbosity.createTelegramActivityVerbosityRuntime<TelegramAssistantOutputAuthority<TTransportStamp>>>[0], "captureAuthority" | "isAuthorityActive" | "recordFailure" | "enqueue">;
}): TelegramActivityBindingRuntime;
/** Fresh current work projection; a snapshot is not a cleanup grant or target-application ACK. */
export declare function createTelegramLiveTargetWorkObserver<TContext>(deps: {
    queue: Pick<Queue.TelegramQueueStateStore<TContext>, "getQueuedItems">;
    activeTurn: Pick<Queue.TelegramActiveTurnStore, "get">;
    lifecycle: Pick<Runtime.TelegramBridgeRuntime["lifecycle"], "hasDispatchPending" | "isCompactionInProgress" | "getActiveToolExecutions">;
    isIdle(ctx: TContext): boolean;
    hasPendingMessages(ctx: TContext): boolean;
    hasPendingControl(): boolean;
    publication: Pick<TelegramBridgePublicationRuntime, "hasPending" | "hasUnconfirmed">;
    activity: Pick<Activity.TelegramActivityRuntime, "hasPending">;
    delivery: Pick<ReturnType<typeof Delivery.createTelegramDeliveryLifecycleHooks>, "hasPendingTarget">;
    api: Pick<TelegramApi.TelegramApiTargetActivityRuntime, "hasPendingTarget">;
}): (target: TelegramTarget & {
    threadId: number;
}, ctx: TContext) => TelegramBusLiveRebindWorkState;
interface TelegramCommandsAndToolsBindingDeps {
    pi: Pi.ExtensionAPI;
    handleInternalAction: Commands.TelegramSessionActionRuntime["handleInternalAction"];
    agentDir: string;
    configStore: Config.TelegramConfigStore;
    persistConfig: (config?: Config.TelegramConfig) => Promise<void>;
    setup: Setup.TelegramSetupGuard;
    activeTurnRuntime: Queue.TelegramActiveTurnStore<Queue.PendingTelegramTurn>;
    lockedPollingRuntime: Locks.TelegramLockedPollingRuntime<Pi.ExtensionContext>;
    stopPolling?: () => Promise<void | string>;
    getDisconnectThreadName?: () => string | undefined;
    onTransportChanged?: () => Promise<void> | void;
    /** Read the selected profile's canonical projection only after this connect published an approved envelope reset. */
    refreshProfileStateAfterReset?: () => Promise<void>;
    getStatusLines: (options?: Status.TelegramBridgeStatusLineOptions) => string[];
    buttonActionStore: OutboundHandlers.TelegramButtonActionStore;
    sendMarkdownReply: (chatId: number, replyToMessageId: number | undefined, markdown: string, options?: {
        replyMarkup?: unknown;
        target?: {
            chatId: number;
            threadId?: number;
        };
    }) => Promise<number | undefined>;
    sendChannelMarkdownMessage: NonNullable<OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["sendChannelMarkdownMessage"]>;
    sendChannelMediaMessage: NonNullable<OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["sendChannelMediaMessage"]>;
    listChannelPosts: ChannelPosts.TelegramChannelPostJournalStore["list"];
    mutateChannelPost(input: {
        action: "edit" | "delete";
        operationId: string;
        mutationId: string;
        markdown?: string;
    }): Promise<ChannelPosts.TelegramChannelPostRecord>;
    callMultipart: OutboundHandlers.TelegramVoiceReplySenderDeps["sendMultipart"];
    getDefaultChatId: () => number | undefined;
    getDefaultTarget?: () => OutboundAttachments.TelegramQueuedOutboundAttachmentTurnView["target"];
    resolveAgentTarget?: OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["resolveAgentTarget"];
    routeAgentMessage?: OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["routeAgentMessage"];
    canSendDirect: () => boolean;
    authorizeOutboundTarget?: (chatId: number, threadId?: number) => OutboundAttachments.TelegramOutboundTargetVerdict;
    authorizeOutboundChannel?: (channel: number | string) => OutboundAttachments.TelegramOutboundTargetVerdict;
    setGenerativeAppLiveSurfaceRuntime?: (runtime: GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle> | undefined) => void;
    updateStatus: TelegramBridgeStatusUpdater;
    isStorageReady?: () => boolean;
    isContextCurrent: (ctx: Pi.ExtensionContext) => boolean;
    getSessionGeneration: () => number;
    connectionIntent: NonNullable<Commands.TelegramBridgeCommandRegistrationDeps["connectionIntent"]>;
    leadership?: Pick<Commands.TelegramBridgeCommandRegistrationDeps, "isConnected" | "requestLeadership">;
    connectThreadName?: Commands.TelegramBridgeCommandRegistrationDeps["connectThreadName"];
    groupHistory?: {
        buffer: GroupHistory.TelegramGroupHistoryToolDeps["buffer"];
        getActiveProfileName: () => string | undefined;
        getProfileAccess?: () => Config.TelegramProfileAccessConfig | undefined;
    };
    recordRuntimeEvent: TelegramRuntimeEventRecorder;
}
export declare function registerTelegramCommandsAndTools({ pi, handleInternalAction, agentDir, configStore, persistConfig, setup, activeTurnRuntime, lockedPollingRuntime, stopPolling, getDisconnectThreadName, onTransportChanged, refreshProfileStateAfterReset, getStatusLines, buttonActionStore, sendMarkdownReply, sendChannelMarkdownMessage, sendChannelMediaMessage, listChannelPosts, mutateChannelPost, callMultipart, getDefaultChatId, getDefaultTarget, resolveAgentTarget, routeAgentMessage, canSendDirect, authorizeOutboundTarget, authorizeOutboundChannel, setGenerativeAppLiveSurfaceRuntime, recordRuntimeEvent, updateStatus, isStorageReady, isContextCurrent, getSessionGeneration, connectionIntent, connectThreadName, leadership, groupHistory, }: TelegramCommandsAndToolsBindingDeps): void;
interface TelegramLifecycleBindingDeps {
    pi: Pi.ExtensionAPI;
    publicationRuntime: TelegramBridgePublicationRuntime;
    activityRuntime: Activity.TelegramActivityRuntime;
    activityVerbosityRuntime?: ActivityVerbosity.TelegramActivityVerbosityRuntime;
    diagnostics?: {
        onSessionStart(): void;
        onSessionShutdown(): Promise<void>;
    };
    assistantOutputRuntime: Pick<Activity.TelegramAssistantOutputRuntime, "start" | "beginTurn" | "hasAdmittedTelegramIntermediate" | "waitForIdle" | "stop">;
    sessionLifecycleRuntime: Lifecycle.TelegramSessionLifecycleHooks & Pick<Lifecycle.TelegramLifecycleRegistrationDeps, "onModelSelect">;
    configStore: Pick<Config.TelegramConfigStore, "get" | "getOutboundHandlers" | "hasBotToken" | "load">;
    abort: Runtime.TelegramRuntimeAbortPort;
    typing: Runtime.TelegramRuntimeTypingPort;
    lifecycle: Runtime.TelegramRuntimeLifecyclePort;
    activeTurnRuntime: Queue.TelegramActiveTurnStore<Queue.PendingTelegramTurn>;
    telegramQueueStore: Queue.TelegramQueueStore<Pi.ExtensionContext>;
    modelSwitchController: Model.TelegramModelSwitchController<Pi.ExtensionContext, Model.ScopedTelegramModel<ActivePiModel>>;
    previewRuntime: Preview.TelegramAssistantPreviewRuntime<Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>;
    promptDispatchRuntime: Runtime.TelegramPromptDispatchRuntime<Pi.ExtensionContext>;
    deferredQueueDispatchRuntime: Queue.TelegramDeferredQueueDispatchRuntime<Pi.ExtensionContext>;
    modelContextAvailabilityRuntime: Prompts.TelegramModelContextAvailabilityRuntime;
    disconnectOnQuit?: () => Promise<unknown>;
    shutdownGenerativeAppLiveSurfaces?: () => void;
    resolveAutomaticThreadCleanupEnabled?: () => boolean | Promise<boolean>;
    buttonActionStore: OutboundHandlers.TelegramButtonActionStore;
    callMultipart: (...args: Parameters<TelegramApi.TelegramBridgeApiRuntime["callMultipart"]>) => Promise<unknown>;
    sendChatAction: NonNullable<OutboundHandlers.TelegramVoiceReplySenderDeps["sendChatAction"]>;
    sendRecordVoiceAction: NonNullable<OutboundHandlers.TelegramVoiceReplySenderDeps["sendRecordVoiceAction"]>;
    sendMarkdownReply: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["sendMarkdownReply"];
    sendAgentNotice: Replies.TelegramRenderedMessageRuntime<Keyboard.TelegramInlineKeyboardMarkup>["sendTextReply"];
    sendTextReply: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["sendTextReply"] & NonNullable<OutboundHandlers.TelegramVoiceReplySenderDeps["sendTextReply"]>;
    dispatchNextQueuedTelegramTurn: (ctx: Pi.ExtensionContext) => void;
    onSteerTurnEnd?: TelegramQueueBindingRuntime<Pi.ExtensionContext>["onTurnEnd"];
    releaseNativeSteerProtection?: TelegramQueueBindingRuntime<Pi.ExtensionContext>["releaseNativeSteerProtection"];
    onPromptHandedOff?: (turn: Queue.PendingTelegramTurn, ctx: Pi.ExtensionContext) => void;
    answerGuestQuery: TelegramApi.TelegramBridgeApiRuntime["answerGuestQuery"];
    editGuestInlineMessage?: TelegramApi.TelegramBridgeApiRuntime["editGuestInlineMessage"];
    deleteMessage: TelegramApi.TelegramBridgeApiRuntime["deleteMessage"];
    sendGuestReply: NonNullable<Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["sendGuestReply"]>;
    editGuestReply?: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["editGuestReply"];
    stopGuestPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["stopGuestPlaceholder"];
    stopGroupPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["stopGroupPlaceholder"];
    deleteGroupPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["deleteGroupPlaceholder"];
    activeToolFence?: TelegramActiveToolFence;
    preparePreviewDelivery?: Queue.TelegramAgentEndRuntimeDeps<Queue.PendingTelegramTurn>["preparePreviewDelivery"];
    finalizeMarkdownPreview: Queue.TelegramAgentEndHookRuntimeDeps<Queue.PendingTelegramTurn, Pi.ExtensionContext, Pi.AgentEndEvent["messages"][number], Keyboard.TelegramInlineKeyboardMarkup>["finalizeMarkdownPreview"];
    proactivePushTargetGetter: () => Queue.TelegramQueueTarget | undefined;
    getAssistantRenderingMode: () => "rich" | "html";
    recordMessageOwnership?: (input: {
        chatId: number;
        messageId: number;
        target?: Queue.TelegramQueueTarget;
    }) => void;
    isStorageReady?: () => boolean;
    canSendAgentActivity: (ctx: Pi.ExtensionContext) => boolean;
    isSessionContextActive: (ctx: Pi.ExtensionContext) => boolean;
    getSessionGeneration?: () => number;
    isTurnTransportActive?: (turn: Queue.PendingTelegramTurn) => boolean;
    updateStatus: TelegramBridgeStatusUpdater;
    recordRuntimeEvent: TelegramRuntimeEventRecorder;
    /** Settled-session hint for owners that wait on agent idleness, such as old-tab cleanup after a live rebind. */
    onSessionSettled?: (ctx: Pi.ExtensionContext) => void;
}
export declare function registerTelegramLifecycleRuntimeHooks({ pi, publicationRuntime, activityRuntime, activityVerbosityRuntime, diagnostics, assistantOutputRuntime, sessionLifecycleRuntime, configStore, abort, typing, lifecycle, activeTurnRuntime, telegramQueueStore, modelSwitchController, previewRuntime, promptDispatchRuntime, deferredQueueDispatchRuntime, modelContextAvailabilityRuntime, disconnectOnQuit, shutdownGenerativeAppLiveSurfaces, resolveAutomaticThreadCleanupEnabled, buttonActionStore, callMultipart, sendChatAction, sendRecordVoiceAction, sendMarkdownReply, sendTextReply, sendAgentNotice, dispatchNextQueuedTelegramTurn, onSteerTurnEnd, releaseNativeSteerProtection, onPromptHandedOff, answerGuestQuery, editGuestInlineMessage, deleteMessage, sendGuestReply, editGuestReply, stopGuestPlaceholder, stopGroupPlaceholder, deleteGroupPlaceholder, activeToolFence, preparePreviewDelivery, finalizeMarkdownPreview, proactivePushTargetGetter, getAssistantRenderingMode, recordMessageOwnership, canSendAgentActivity, isStorageReady, isSessionContextActive, getSessionGeneration, isTurnTransportActive, updateStatus, recordRuntimeEvent, onSessionSettled, }: TelegramLifecycleBindingDeps): void;
export {};
