/**
 * Telegram unbound-Thread rerouting
 * Zones: telegram routing, thread ownership, temporary tabs
 * Owns the pending reroute chooser, temporary-tab lifecycle and cleanup, cancellation and historical-input review and reroute callbacks
 * Excludes command, prompt, guest and topic-lifecycle routing, which stay in the inbound route
 */
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import type { TelegramForwardedTabJournalScope, TelegramUpdateJournalAbandonedPendingEvidence } from "./journal.ts";
import * as Menu from "./menu.ts";
import * as PromptTemplates from "./prompt-templates.ts";
import * as Queue from "./queue.ts";
import * as Replies from "./replies.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import * as TelegramApi from "./telegram-api.ts";
import * as ThreadLiveRebind from "./thread-live-rebind.ts";
import type { TelegramRoutedMessage } from "./thread-live-rebind.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Threads from "./threads.ts";
import * as Updates from "./updates.ts";
export declare function getLeaderTopicProfileKey(ctx: unknown, instanceId: string | undefined): string | undefined;
export declare function isCurrentLeaderTopicRecord(record: Threads.TelegramTopicTargetRecord, profileKey: string | undefined, instanceId: string | undefined): boolean;
export declare const TELEGRAM_UNBOUND_REROUTE_CALLBACK_PREFIX = "reroute:";
export declare const TELEGRAM_UNBOUND_REROUTE_CANCEL_CALLBACK_PREFIX = "reroutecancel:";
export declare function parseTelegramUnboundRerouteRestoreMenuCallbackData(data: string | undefined): {
    rerouteId: string;
    restore: boolean;
    root: boolean;
} | undefined;
export declare function getTelegramThreadRecordLabel(record: Threads.TelegramTopicTargetRecord, getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"]): string;
export declare function getTelegramRoutableThreadRecords(records: readonly Threads.TelegramTopicTargetRecord[], liveTargets: readonly Queue.TelegramQueueTarget[] | undefined): Threads.TelegramTopicTargetRecord[];
/** Failure retains the source for recovery; Threaded Mode never emits a fallback answer into All. */
export declare const TELEGRAM_THREADED_ROUTING_UNAVAILABLE_ERROR = "All is input-only in Threaded Mode; a routing Thread could not be prepared.";
export declare function formatTelegramTargetKey(target: Queue.TelegramQueueTarget): string;
export declare const TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS: number;
/** The toast for expired or previous-process routing controls; the chooser notice is written separately. */
export declare const TELEGRAM_ROUTING_CHOICE_EXPIRED = "Routing choice expired";
interface TelegramTemporaryThreadSourceScope {
    target: Queue.TelegramQueueTarget & {
        threadId: number;
    };
    required: readonly string[];
    ownInputs: readonly Threads.TelegramTemporaryThreadInput[];
    forwardedTab?: TelegramForwardedTabJournalScope;
}
/** Fenced temporary-Thread authority; see `captureTemporaryThreadAuthority`. */
interface TemporaryThreadAuthority {
    store: Threads.TelegramWorkspaceRestore;
    operatorUserId: number;
    journalBindingKey: string;
    epoch: number | string;
    generation: number | undefined;
    authority: Threads.TelegramWorkspaceRestoreAuthority;
    isCurrent: () => boolean;
    adopt: (entry: Threads.TelegramTemporaryThreadEntry) => Threads.TelegramTemporaryThreadEntry | undefined;
}
export type TelegramRoutedCallbackQuery = Updates.TelegramCallbackQuery & Menu.MenuCallbackQuery;
export interface TelegramThreadRerouteRuntimeDeps<TMessage extends TelegramRoutedMessage, TCallbackQuery extends TelegramRoutedCallbackQuery, TContext> extends ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<TContext> {
    getTargetOwnership?: Updates.TelegramTargetOwnershipLookup;
    getLiveThreadTargets?: () => Queue.TelegramQueueTarget[];
    getThreadReconciliationMachineState?: () => ThreadReconciler.ThreadReconciliationMachineState | undefined;
    recordThreadReconciliationPlan?: (plan: ThreadReconciler.ThreadReconciliationPlan) => void;
    foreignOwnedUpdateForwarder?: Updates.TelegramForeignOwnedUpdateForwarder<TContext, Updates.TelegramMessageReactionUpdated, TCallbackQuery, TMessage>;
    /** Original native whole-roster codec compatibility only; caller still needs live leader/Cancel/profile admission. */
    captureOrphanIntentReaderCompatibility?: () => (() => boolean) | undefined;
    /** V2 codec compatibility, freshly captured per admitted orphan cleanup attempt. */
    captureOrphanCleanupReaderCompatibility?: () => (() => boolean) | undefined;
    /** Strict committed abandonment plus retained original for temporary-input cancellation. */
    inspectRestoreSourceAbandonment?: (updateId: number, journalBindingKey: string) => (Threads.TelegramTemporaryThreadCancellationEvidence & Partial<Pick<TelegramUpdateJournalAbandonedPendingEvidence, "retainedPath" | "originalTarget">>) | undefined;
    inspectRoutingInputGroupExpiry?: (input: Threads.TelegramTemporaryThreadInput) => readonly Threads.TelegramTemporaryThreadCancellationEvidence[] | undefined;
    hasWorkspaceRestoreAuthority?: () => boolean;
    /** Strict complete namespace plus exact current/historical references; only an empty result clears journal protection. */
    inspectTemporaryThreadSources?: (target: Queue.TelegramQueueTarget, requiredJournalBindingKeys: readonly string[], ownInputs?: readonly Threads.TelegramTemporaryThreadInput[], forwardedTab?: TelegramForwardedTabJournalScope) => readonly number[] | undefined;
    /** Consumes a fresh census under source serialization. `blocked` proves this census did not enter issuance. */
    withTemporaryThreadSourceClearance?: (scope: TelegramTemporaryThreadSourceScope, issue: () => Promise<Response>) => Promise<Response> | "blocked";
    /** Explicit cleanup-only recovery; never called by a read-only protection observer. */
    recoverTemporaryThreadDeadQueueOwners?: (target: Queue.TelegramQueueTarget, requiredJournalBindingKeys: readonly string[], ownInputs: readonly Threads.TelegramTemporaryThreadInput[], isCurrent: () => boolean) => number;
    /** Quiet period after the last cancelled input before one cleanup attempt; defaults to 0 ms. */
    temporaryThreadCleanupDelayMs?: number;
    /** Live-rebind cleanup attempt pacing; the bounded window ends in `not-issued`, never a time-based deletion. */
    /** Bounded ACK observation inside the original chooser admission, independent from menu/reply delivery. */
    liveRebindCommandCompletionTimeoutMs?: number;
    activeTurnRuntime: Queue.TelegramActiveTurnStore;
    answerCallbackQuery: (callbackQueryId: string, text?: string, options?: TelegramApi.TelegramApiUiAuthorityOptions) => Promise<void>;
    editInteractiveMessage?: (chatId: number, messageId: number, text: string, mode: "markdown" | "html" | "plain", replyMarkup: Menu.TelegramReplyMarkup, options?: Replies.TelegramUiReplyTargetOptions) => Promise<void>;
    deleteMessage?: (chatId: number, messageId: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
    sendTextReply: (chatId: number, replyToMessageId: number | undefined, text: string, options?: {
        parseMode?: "HTML";
        target?: Queue.TelegramQueueTarget;
        assertAuthority?: TelegramApiCallOptions["assertAuthority"];
    } & TelegramApi.TelegramInternalDirectOversizeNoticeIntent) => Promise<number | undefined>;
}
export interface TelegramThreadRerouteRuntimePorts<TMessage extends TelegramRoutedMessage, TContext> {
    readonly commandHandler: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["commandHandler"];
    continueLiveRebindInput: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["continueLiveRebindInput"];
    expandPromptTemplateCommand: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["expandPromptTemplateCommand"];
    promptEnqueue(messages: TMessage[], ctx: TContext): Promise<Queue.PendingTelegramTurn>;
    getPromptTemplateCommands(): ReturnType<typeof PromptTemplates.getTelegramPromptTemplateCommands>;
    reservedCommandNames(): Set<string>;
    dispatchCommandOrPrompt(messages: TMessage[], ctx: TContext): Promise<void>;
    /** Local operator surface for unroutable input; Threaded Mode never writes this into All. */
    reportHeldRoutingInput?: (ctx: TContext, input: {
        reason: "temporary-thread-unconfirmed";
        updateIds: readonly number[];
        forwarded: boolean;
    }) => void;
}
type RecoverySource = Updates.TelegramDeferredAbandonmentRecoveryPage["sources"][number];
export declare function createTelegramThreadRerouteRuntime<TContext, TMessage extends TelegramRoutedMessage, TCallbackQuery extends TelegramRoutedCallbackQuery>(deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>, links: TelegramThreadRerouteRuntimePorts<TMessage, TContext>): {
    handleCancellationReview: (query: TCallbackQuery, ctx: TContext) => Promise<boolean>;
    handleUnboundRerouteCancelCallback: (query: TCallbackQuery, ctx: TContext) => Promise<boolean>;
    withPendingRerouteSelection: (rerouteId: string, query: TCallbackQuery, operation: () => Promise<boolean>) => Promise<boolean>;
    executeUnboundRerouteRestoreMenuCallback: (query: TCallbackQuery, _ctx: TContext) => Promise<boolean>;
    handleUnboundRerouteCallback: (query: TCallbackQuery, ctx: TContext) => Promise<boolean>;
    implicitThreadCreations: Map<string, {
        ctx: TContext;
        updateId: number;
        operatorUserId: number;
        journalBindingKey: string;
        executor: Threads.TelegramWorkspaceRestoreExecutor;
        generation: number | undefined;
        scope: string | undefined;
        target: {
            chatId: number;
            threadId: number;
        };
        name: string;
        createdAtSec: number;
    }>;
    captureTemporaryThreadAuthority: (ctx: TContext, extra?: (() => boolean) | undefined) => TemporaryThreadAuthority | undefined;
    getKnownTelegramAllTabCommand: (messages: readonly TelegramRoutedMessage[]) => Commands.ParsedTelegramCommand | undefined;
    sendAllTabTemporaryInputChooser: (command: Commands.ParsedTelegramCommand | undefined, commandText: string, messages: readonly TMessage[], ctx: TContext) => Promise<boolean>;
    routeAllTabAlbum: (messages: TMessage[], ctx: TContext) => Promise<void>;
    reviewMessage: (entry: RecoverySource["original"], anyKind?: boolean) => Partial<TMessage> | undefined;
    isReviewText: (message: Partial<TMessage> | undefined, anyKind?: boolean) => boolean;
    needsHistoricalReview: (message: Partial<TMessage>) => boolean;
    sendUnboundRerouteChooser: (message: TMessage, ctx: TContext) => Promise<void>;
    expireRoutingInput: (source: Updates.TelegramRoutingInputExpirySource, ctx: TContext, signal: AbortSignal) => Promise<void>;
    shouldReviewHistoricalInput: (entry: RecoverySource["original"], ctx: TContext, signal: AbortSignal) => Promise<Updates.TelegramHistoricalReviewVerdict>;
    shouldHoldPendingInput: (entry: RecoverySource["original"], ctx: TContext, signal: AbortSignal) => Promise<boolean>;
    forgetPreviousWorld: (input: Updates.TelegramHeldSourcePreparation<TContext>, captureTransport?: ((ctx: TContext) => (() => boolean) | undefined) | undefined) => Promise<{
        forgotten: number;
        deleted: number;
    }>;
    retireCompletedTemporaryThread: (updateId: number, ctx: TContext, journalBindingKey: string) => void;
    onSessionSettled: (ctx: TContext) => void;
    onDeliverySettled: (ctx: TContext) => void;
    observeLiveRebindLeaderWork: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<Bus.TelegramBusLiveRebindWorkObservation | undefined>;
    prepareLiveRebindLeaderCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    prepareLiveRebindFollowerCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    issueLiveRebindLeaderCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
    issueLiveRebindFollowerCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
    restoreSettlementTasks: Set<Promise<void>>;
};
export {};
