/**
 * Telegram live Thread rebinding
 * Zones: telegram routing, thread ownership, cross-instance transfer
 * Owns leader-side Live Rebind selection, transfer coordination, recipient work inspection and old-Thread cleanup
 */
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import type { TelegramConfigStore } from "./config.ts";
import * as Media from "./media.ts";
import * as Menu from "./menu.ts";
import * as Queue from "./queue.ts";
import * as Replies from "./replies.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Turns from "./turns.ts";
import * as Threads from "./threads.ts";
import * as Updates from "./updates.ts";
export type TelegramRoutedMessage = {
    date?: number;
} & Updates.TelegramUpdateMessage & Media.TelegramMediaMessage & Media.TelegramMediaGroupMessage & Commands.TelegramCommandRuntimeMessage & Turns.TelegramTurnMessage;
type LocalLiveRebindCommand = {
    kind: "template";
    command: Commands.ParsedTelegramCommand;
    expandedSha256: string;
} | {
    kind: "continue" | "menu" | "abort" | "next" | "stop" | "help" | "name" | "confirmation" | "extension";
    command: Commands.ParsedTelegramCommand;
};
type LiveRebindChoice = LocalLiveRebindCommand | {
    kind: "prompt";
} | {
    kind: "follower";
    command: Commands.ParsedTelegramCommand;
};
export interface TelegramLiveRebindSelection<TMessage> {
    record: Threads.TelegramTopicTargetRecord;
    messages: TMessage[];
    readonly choice: LiveRebindChoice;
    readonly pollingChooser?: TelegramPollingRebindChooser;
    readonly pollingCallback?: string;
    extensionKind?: Commands.PreparedSelectedCommand["kind"];
    coordinator?: ReturnType<typeof createTelegramLiveRebindCoordinator>;
    commandCompletionWaited?: true;
    isCurrent?: () => boolean;
}
/** The part of one pending reroute chooser that Live Rebind reads. */
export interface TelegramLiveRebindPendingView<TMessage> {
    messages: TMessage[];
    dispatchKind: "prompt" | "command";
    liveRebind?: TelegramLiveRebindSelection<TMessage>;
}
/** Prepare the selected leader's exact retained originals; no copy, adoption, acceptance proof or dispatch. */
export declare function prepareTelegramLiveLeaderOriginal(input: {
    request: Threads.TelegramWorkspaceRestoreRequest;
    messages: readonly unknown[];
    isCurrent(): boolean;
}): Updates.TelegramLiveDeferredInputPreparation | undefined;
export type TelegramLiveRebindCleanupIssue = {
    status: "not-ready";
} | {
    status: "finished";
    operationId: string;
    cleanup: ThreadReconciler.TelegramLiveRebindCleanupOutcome;
    recorded: boolean;
};
/**
 * Default live-rebind cleanup pacing: quick early attempts, then minutely, within a 15-minute window. The first
 * delay is not cosmetic: a leader's detached command reply still needs the released, cleanup-free row.
 */
export declare const TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE: Readonly<{
    delaysMs: readonly number[];
    intervalMs: 60000;
    windowMs: number;
}>;
/** Chooser-scoped saved command reference; it is never retained after the chooser record. */
type TelegramLiveRebindSelectedCommandReference = {
    operationId: string;
    preparedSource: Bus.TelegramBusPreparedCommandSource;
    selectedCommand: Bus.TelegramBusSelectedCommandInput;
};
/** Only correlation data lives on the Worker chooser, never the command carrier or coordinator. */
export interface TelegramPollingRebindChooser {
    readonly chooser: {
        chatId: number;
        threadId?: number;
        messageId: number;
    };
    readonly selected?: number;
    readonly choices: {
        matchesCommandRestore(data: string, name: string, threadId: number, incarnation: string): boolean;
    };
    readonly sources: readonly {
        updateId: number;
    }[];
    commandReference?: TelegramLiveRebindSelectedCommandReference;
}
/** One warm live attempt with independent leader input/cleanup grants and exact peer donor settlement; no startup recovery or legacy Restore ACK. */
type RebindStateEntry = (commit: (loan: NonNullable<Threads.TelegramWorkspaceRestoreAuthority["stateLoan"]>) => void, current: () => boolean) => void | Promise<void>;
export declare function createTelegramLiveRebindCoordinator(input: {
    enterState?: RebindStateEntry;
    /** Only the shared polling command path can confirm a late ACK outside the original admission. */
    lateAdmission?: TelegramLiveRebindRuntimeDeps<unknown>["runWorkspaceOperation"];
    request: Threads.TelegramWorkspaceRestoreRequest;
    /** Captures caller source/reference, admission, profile, transport and Pi lifetime. */
    authority: Threads.TelegramWorkspaceRestoreAuthority;
    messages: readonly unknown[];
    restoreStore: Threads.TelegramWorkspaceRestore;
    threadStore: Pick<Threads.TelegramTopicTargetStore, "withWorkspaceRestoreSnapshot" | "withBoundedWorkspaceRestoreSnapshot" | "withWorkspaceLiveRebindSnapshot">;
    getRecipient(): (Threads.TelegramWorkspaceRestoreRecipient & {
        bindingKey: string;
    }) | undefined;
    leader?: {
        apply(intent: Threads.TelegramWorkspaceLiveRebindIntent, mode: "apply" | "inspect", isCurrent: () => boolean): Promise<void>;
        /** Synchronous local identity only; safe inside a Workspace publication fence. */
        isApplied(intent: Threads.TelegramWorkspaceLiveRebindIntent): boolean;
    } & ({
        /** Confirm ordinary queue admission of these same bound messages, never handler replay. */
        continue(messages: readonly unknown[], isCurrent: () => boolean): Promise<boolean>;
        /** Observe only the same issued admission through its existing receipt owner; never re-enqueue. */
        observeAdmission?(): boolean;
        complete?: never;
    } | {
        /** Issue one semantic completion; the adapter owns detached delivery and errors, not a removal ACK. */
        complete(messages: readonly unknown[], isCurrent: () => boolean): void;
        continue?: never;
    });
    follower?: {
        run: ReturnType<typeof Bus.createTelegramBusLiveRebindController>;
        /** Explicit staged singleton command branch; absence preserves ordinary live input behavior. */
        selectedCommand?: Bus.TelegramBusSelectedCommandInput;
    };
    /** Existing profile admission spans the applied recipient, fresh cleanup decision and one native input grant. */
    cleanupBeforeRelease?(intent: Threads.TelegramWorkspaceLiveRebindIntent, isCurrent: () => boolean): Promise<boolean>;
    /** Restore moves the tab to its new owner: once applied, show that owner's title (best-effort, never blocking). */
    retitle?: (isCurrent: () => boolean) => Promise<void>;
    recordRuntimeEvent?: (category: string, error: unknown, details: Record<string, unknown>) => void;
}): {
    /** Correlation only; a later cleanup attempt rereads and revalidates the canonical row itself. */
    operationId: string;
    /** Body-free copy of the authenticated saved command reference: correlation only, never authority, an ACK or a cleanup permit. */
    selectedCommandReference(): TelegramLiveRebindSelectedCommandReference | undefined;
    /** Observe only an already-issued leader command; never prepares, relocates or executes input. */
    observeCommandCompletion(): "unknown" | "released" | undefined;
    /** One warm observation chain, never a new command, release attempt or admission fallback. */
    observeLateCommand(): Promise<boolean>;
    advance(): Promise<"protected" | "unknown" | "released">;
};
/** Routing ports shared with Live Rebind; the inbound route dependencies extend this contract. */
export interface TelegramLiveRebindRuntimeDeps<TContext> {
    enterState?: RebindStateEntry;
    configStore: Pick<TelegramConfigStore, "get" | "getAllowedUserId" | "persistAllowedUserId" | "persist"> & {
        set?: TelegramConfigStore["set"];
    };
    callApi?: <TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) => Promise<TResponse>;
    getCurrentInstanceId?: () => string | undefined;
    getAdmissionScope?: () => string | undefined;
    getAdmissionJournalBinding?: () => string | undefined;
    getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"];
    getCurrentLeaderEpoch?: () => number | string | undefined;
    setCurrentLeaderIdentity?: (identity: {
        target: Queue.TelegramQueueTarget;
        slot?: string;
        threadName?: string;
    }) => void;
    getWorkspaceRestoreStore?: () => Threads.TelegramWorkspaceRestore | undefined;
    /** Present when this composition supports Live Rebind. Its result checks current transport ownership, not protocol support. */
    hasWorkspaceLiveRebindAuthority?: () => boolean;
    canUsePreDispatchRebind?: (recipient?: Threads.TelegramWorkspaceRestoreRecipient) => boolean;
    liveRebindCleanupSchedule?: {
        delaysMs: readonly number[];
        intervalMs: number;
        windowMs: number;
    };
    getSessionGeneration?: () => number;
    workspaceRestoreRecipient?: {
        getSessionId: (ctx: TContext) => string | undefined;
        getCwd: (ctx: TContext) => string | undefined;
        getLeaderIdentity: Threads.TelegramLeaderThreadStateRuntime["getIdentity"];
        /** Read-only current leader work; source/chooser lifetime is not recipient authority. */
        observeLeaderWork?: (oldTarget: Queue.TelegramQueueTarget & {
            threadId: number;
        }, ctx: TContext) => Bus.TelegramBusLiveRebindWorkState;
        followerRegistry: Pick<Bus.TelegramBusFollowerRegistry, "get" | "register">;
        liveFollower?: {
            /** Pure trusted assembly availability (Commands/native/menu and local protocol), never future target activation. */
            isSelectedCommandAvailable?(follower: Readonly<Bus.TelegramBusFollowerView>, name: string): boolean;
            /** Exact session journal identity from the existing registration/journal owners, never the profile routing key. */
            getJournalBindingKey(follower: Bus.TelegramBusFollowerView): string | undefined;
            run: ReturnType<typeof Bus.createTelegramBusLiveRebindController>;
        };
    };
    telegramQueueStore: Queue.TelegramQueueStateStore<TContext>;
    openSettingsMenu?: (chatId: number, replyToMessageId: number | undefined, ctx: TContext, threadId?: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
    threadStore?: Threads.TelegramTopicTargetStore;
    runWorkspaceOperation?: <T>(input: {
        assertCurrent?: () => void;
        operationId: string;
        operationKind: string;
        scopes: readonly [{
            kind: "profile";
        }];
    }, operation: () => Promise<T>) => Promise<T>;
    isContextActive?: (ctx: TContext) => boolean;
    cancelNextDispatchAnnouncement?: () => void;
    sendInteractiveMessage?: (chatId: number, text: string, mode: "markdown" | "html" | "plain", replyMarkup: Menu.TelegramReplyMarkup, options?: Replies.TelegramUiReplyTargetOptions) => Promise<number | undefined>;
    /** Captures independent recipient authority, never the source execution or dialog handle. */
    captureThreadNameRecipientAuthority?: (target: Queue.TelegramQueueTarget, ctx: TContext) => (() => void) | undefined;
    renameCurrentThread?: Commands.TelegramThreadDisplayNameRenamePort;
    isIdle: (ctx: TContext) => boolean;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramLiveRebindRuntimePorts<TMessage extends TelegramRoutedMessage, TContext> {
    readonly commandHandler: ReturnType<typeof Commands.createTelegramCommandHandlerTargetRuntime<TMessage, TContext>>;
    continueLiveRebindInput(originals: readonly TMessage[], ctx: TContext, selectedTarget: Queue.TelegramQueueTarget & {
        threadId: number;
    }, isCurrent: () => boolean, generated?: {
        prompt: string;
        assertRegistrationCurrent(): void;
        onQueued(turn: Queue.PendingTelegramTurn): void;
    }): Promise<boolean>;
    expandPromptTemplateCommand(name: string, args: string): string | undefined;
    pendingUnboundReroutes: ReadonlyMap<string, TelegramLiveRebindPendingView<TMessage>>;
    restoreSettlementTasks: Set<Promise<void>>;
}
type RebindDeps<C> = Omit<TelegramLiveRebindRuntimeDeps<C>, "configStore" | "telegramQueueStore" | "isIdle"> & {
    isIdle?: (ctx: C) => boolean;
    configStore: Pick<TelegramConfigStore, "getAllowedUserId">;
    telegramQueueStore?: Queue.TelegramQueueStateStore<C>;
};
type RebindPorts<M extends TelegramRoutedMessage, C> = TelegramLiveRebindRuntimePorts<M, C> | {
    pollingChoosers: ReadonlyMap<number, {
        expiresAtMs: number;
        view?: TelegramPollingRebindChooser;
    }>;
    restoreSettlementTasks: Set<Promise<void>>;
};
export declare function createTelegramLiveRebindRuntime<TContext, TMessage extends TelegramRoutedMessage>(deps: RebindDeps<TContext>, links: RebindPorts<TMessage, TContext>): {
    classifyStagedMenu: (action: Commands.TelegramCommandAction) => "menu" | "help" | undefined;
    chooseLiveRebind: (pending: TelegramLiveRebindPendingView<TMessage>, record: Threads.TelegramTopicTargetRecord) => LiveRebindChoice | undefined;
    prepareLiveSelection: (selection: TelegramLiveRebindSelection<TMessage>, selectedTarget: Queue.TelegramQueueTarget & {
        threadId: number;
    }, ctx: TContext) => Promise<ReturnType<typeof createTelegramLiveRebindCoordinator> | undefined>;
    observeLiveRebindLeaderWork: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<Bus.TelegramBusLiveRebindWorkObservation | undefined>;
    prepareLiveRebindLeaderCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    prepareLiveRebindFollowerCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
    issueLiveRebindLeaderCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<TelegramLiveRebindCleanupIssue | undefined>;
    issueLiveRebindFollowerCleanup: (intent: Threads.TelegramWorkspaceLiveRebindIntent, ctx: TContext) => Promise<TelegramLiveRebindCleanupIssue | undefined>;
    scheduleLiveRebindCleanup: (operationId: string, role: "leader" | "follower", ctx: TContext, startedAtMs?: number, attempt?: number, current?: () => boolean) => void;
    wakeLiveRebindCleanup: (ctx: TContext, reason: "session-settled" | "delivery-drained") => void;
};
export {};
