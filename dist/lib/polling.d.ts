/**
 * Telegram polling runtime domain helpers
 * Zones: telegram transport, polling runtime
 * Owns polling request builders, stop conditions, and the long-poll loop runtime for Telegram updates
 */
type ProbeScope = {
    runtimeKey: string;
    recoveryKey: string;
    current: () => boolean;
    clearanceRevision?: () => number | undefined;
    withEmptyProbe?: (run: (journal: EmptyProbeJournal) => Promise<boolean>) => Promise<boolean>;
};
type EmptyProbeJournal = {
    current: () => boolean;
    readCursorSource: () => PollingSnapshot & {
        revision?: number;
        entries: readonly unknown[];
        sourceCompletions?: readonly unknown[];
        operatorDispositions?: readonly unknown[];
    };
    readLowCursorStop: () => TelegramPollingLowCursorStop | undefined;
    completeEmptyProbe: (stop: TelegramPollingLowCursorStop, revision: number, current: () => boolean) => void;
};
type PollingDigest = {
    updateId: number;
    sourceSha256: string;
};
type PollingAdmissionReceipt = {
    nonExcludedUpdateIds: readonly number[];
    addedUpdateIds?: readonly number[];
};
type DisjointCutover = ProbeScope & {
    revision: number;
    previous: PollingDigest[];
    offset: undefined;
};
type PollingGrant = {
    current: () => boolean;
    /** This exact port independently fences transport on ordinary polls only.
     * Bootstrap and low-cursor probes always retain their full local proof. */
    readonly ordinaryGuard?: {
        request: TelegramPollLoopTransportPorts<TelegramUpdate>["getUpdates"];
        assertGeneration: () => void;
    };
    assertBootstrap: (cursor: number | undefined) => void;
    bootstrap: (cursor: number | undefined) => Promise<void>;
};
type PollingSnapshot = {
    acceptedThroughUpdateId?: number;
    pollingBatch?: PollingDigest[];
    emptyProbeStop?: TelegramPollingLowCursorStop;
};
export declare function pollingDigest(update: TelegramUpdate): PollingDigest;
type MaybePromise<T> = T | Promise<T>;
/**
 * Structural port for run-collapsing diagnostics: a repeated identical failure extends its run instead of logging
 * again, and the closing success records one outcome. The composition root owns the collapsed implementation.
 */
export interface TelegramRepeatedFailureLogPort {
    record: (error: unknown, details?: Record<string, unknown>) => void;
    settled: () => void;
    reset: () => void;
}
export interface TelegramPollingConfig {
    botToken?: string;
}
export interface TelegramUpdate {
    update_id: number;
}
export declare const TELEGRAM_GET_UPDATES_CONFLICT_STOP_LIMIT = 10;
export declare const TELEGRAM_ALLOWED_UPDATES: readonly ["message", "edited_message", "callback_query", "message_reaction", "guest_message"];
export declare function buildTelegramInitialSyncRequest(): {
    offset: number;
    limit: number;
    timeout: number;
};
export declare function buildTelegramLongPollRequest(lastUpdateId?: number): {
    offset?: number;
    limit: number;
    timeout: number;
    allowed_updates: readonly string[];
};
export declare function getLatestTelegramUpdateId(updates: readonly TelegramUpdate[]): number | undefined;
export declare class TelegramPersistentGetUpdatesConflictError extends Error {
    readonly count: number;
    constructor(count: number);
}
/** Exponential backoff for non-conflict polling/admission failures. */
export declare function getTelegramPollingRetryDelayMs(consecutiveFailures: number): number;
export declare class TelegramGetUpdatesTimeoutError extends Error {
    readonly timeoutMs: number;
    constructor(timeoutMs: number);
}
export declare function getTelegramGetUpdatesRequestBudgetMs(body: Record<string, unknown>, graceMs?: number): number;
export declare function shouldStopTelegramPolling(signalAborted: boolean, error: unknown): boolean;
export interface TelegramPollingStartState {
    hasBotToken: boolean;
    hasPollingPromise: boolean;
}
export type TelegramPollingWorkPhase = "long-poll" | "persisting-journal" | "persisting-offset" | "retrying";
export type TelegramPollingPhase = "stopped" | "starting" | TelegramPollingWorkPhase;
export type TelegramPollingStopReason = "not-started" | "requested" | "completed" | "failed" | "persistent-conflict";
export interface TelegramPollingStateSnapshot {
    phase: TelegramPollingPhase;
    phaseStartedAtMs?: number;
    currentUpdateId?: number;
    startedAtMs?: number;
    stoppedAtMs?: number;
    lastSuccessfulResponseAtMs?: number;
    lastSuccessfulResponseUpdateCount?: number;
    stopReason?: TelegramPollingStopReason;
}
export interface TelegramPollingControllerState extends TelegramPollingStateSnapshot {
    pollingPromise?: Promise<void>;
    pollingController?: AbortController;
}
export declare function createTelegramPollingControllerState(): TelegramPollingControllerState;
export declare function createTelegramPollingStateReader(state: TelegramPollingControllerState): () => TelegramPollingStateSnapshot;
export declare function isTelegramPollingControllerActive(state: TelegramPollingControllerState): boolean;
export declare function createTelegramPollingActivityReader(state: TelegramPollingControllerState): () => boolean;
export interface TelegramPollingRuntimeDeps<TContext> extends TelegramRuntimeEventRecorderPort {
    hasBotToken: () => boolean;
    getPollingPromise: () => Promise<void> | undefined;
    setPollingPromise: (promise: Promise<void> | undefined) => void;
    getPollingController: () => AbortController | undefined;
    setPollingController: (controller: AbortController | undefined) => void;
    stopTypingLoop: () => unknown;
    runPollLoop: (ctx: TContext, signal: AbortSignal) => Promise<void>;
    updateStatus: (ctx: TContext, message?: string) => void;
    createAbortController?: () => AbortController;
    getNowMs?: () => number;
    onPollingStateChange?: () => void;
    onPersistentConflict?: (ctx: TContext, count: number) => MaybePromise<void>;
    onPollingStarted?: () => void;
    onPollingStopped?: (reason: TelegramPollingStopReason) => void;
}
export type TelegramPollingControllerDeps<TContext> = Omit<TelegramPollingRuntimeDeps<TContext>, "getPollingPromise" | "setPollingPromise" | "getPollingController" | "setPollingController"> & {
    state?: TelegramPollingControllerState;
};
export interface TelegramPollingController<TContext> {
    isActive: () => boolean;
    start: (ctx: TContext) => void;
    stop: () => Promise<void>;
}
export interface TelegramPollingAdmissionRuntime<TContext> {
    isActive: () => boolean;
    start: (ctx: TContext) => Promise<void>;
    stop: () => Promise<void>;
}
export declare function createTelegramPollingAdmissionRuntime<TContext>(deps: {
    polling: TelegramPollingController<TContext>;
    prepareStart?: (isCurrent: () => boolean, isPending: () => boolean) => MaybePromise<void>;
    canStart?: (ctx: TContext) => boolean;
    validateStart?: () => void;
    worker: {
        onSessionStart: (ctx: TContext) => Promise<void>;
    };
}): TelegramPollingAdmissionRuntime<TContext>;
export interface TelegramDurablePollingRuntimeAssembly<TContext> {
    controller: TelegramPollingController<TContext>;
    admission: TelegramPollingAdmissionRuntime<TContext>;
}
export type TelegramDurablePollingRuntimeAssemblyDeps<TUpdate extends TelegramUpdate, TContext> = Omit<TelegramPollingControllerRuntimeDeps<TUpdate, TContext>, "appendUpdateBatch" | "getJournalEntryCount" | "signalUpdateWorker"> & {
    canStart?: (ctx: TContext) => boolean;
    /** Optional ephemeral pre-journal filter (e.g. RAM-only group background chatter); monotonic cursor still advances. */
    filterEphemeralUpdates?: (updates: readonly TUpdate[]) => readonly TUpdate[];
    /** A duplicate can be prepared for grouping, but cannot confer fresh first-contact authority. */
    prepareUpdateBatch?: (updates: readonly TUpdate[], addedUpdateIds?: readonly number[]) => void;
    journal: {
        appendBatch: (updates: readonly TUpdate[], acceptedThroughUpdateId?: number, pollingBatch?: PollingDigest[], cutover?: DisjointCutover) => PollingAdmissionReceipt;
        capturePollingAppend?: (current: () => boolean) => PollingGrant & {
            append: (updates: readonly TUpdate[], polling: {
                expectedCursor: number | undefined;
                cursor: number;
                evidence?: PollingDigest[];
                cutover?: DisjointCutover;
                preventRetry: () => void;
                prepare: (result: PollingAdmissionReceipt) => void;
            }) => Promise<void>;
        };
        getPollingSnapshot?: () => PollingSnapshot;
        getAcceptedThroughUpdateId: () => number | undefined;
        readLowCursorStop: () => TelegramPollingLowCursorStop | undefined;
        recordLowCursorStop: (input: TelegramPollingLowCursorStopInput) => TelegramPollingLowCursorStop;
        prepareCursorCutover?: (isCurrent: () => boolean, isPending: () => boolean) => MaybePromise<void>;
        getEntryCount: () => number;
        signalWorker: () => void;
        getBootstrapEntryCount: () => number;
        onSessionStart: (ctx: TContext) => Promise<void>;
    };
};
/** Own journal-first polling assembly and cursor bootstrap validation. */
export declare function createTelegramDurablePollingRuntimeAssembly<TUpdate extends TelegramUpdate, TContext>(deps: TelegramDurablePollingRuntimeAssemblyDeps<TUpdate, TContext>): TelegramDurablePollingRuntimeAssembly<TContext>;
export type TelegramPollingControllerRuntimeDeps<TUpdate extends TelegramUpdate, TContext = unknown> = Omit<TelegramPollLoopRunnerDeps<TUpdate, TContext>, "onPhaseChange" | "onSuccessfulResponse"> & {
    state?: TelegramPollingControllerState;
    hasBotToken: () => boolean;
    stopTypingLoop: () => unknown;
    createAbortController?: () => AbortController;
    getNowMs?: () => number;
    onPollingStateChange?: () => void;
    onPersistentConflict?: (ctx: TContext, count: number) => MaybePromise<void>;
};
export declare function createTelegramPollingControllerRuntime<TUpdate extends TelegramUpdate, TContext = unknown>(deps: TelegramPollingControllerRuntimeDeps<TUpdate, TContext>): TelegramPollingController<TContext>;
export declare function createTelegramPollingController<TContext>(deps: TelegramPollingControllerDeps<TContext>): TelegramPollingController<TContext>;
export declare function shouldStartTelegramPolling(state: TelegramPollingStartState): boolean;
export declare function stopTelegramPollingRuntime<TContext>(deps: TelegramPollingRuntimeDeps<TContext>): Promise<void>;
export declare function startTelegramPollingRuntime<TContext>(ctx: TContext, deps: TelegramPollingRuntimeDeps<TContext>): void;
export interface TelegramRuntimeEventRecorderPort {
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export type TelegramThreadCapabilityMode = "enabled" | "disabled" | "unknown";
export interface TelegramThreadCapabilityState {
    threadMode?: TelegramThreadCapabilityMode;
    updatedAtMs?: number;
    lastSlot?: string;
    lastReconcileAction?: string;
}
export interface TelegramThreadCapabilityRecordView {
    status?: string;
    target?: {
        chatId?: number;
        threadId?: number;
    };
}
export interface TelegramThreadCapabilityStore {
    load: () => Promise<void>;
    refresh?: () => Promise<void>;
    persist: () => Promise<void>;
    getBotState: () => TelegramThreadCapabilityState;
    setBotState: (state: TelegramThreadCapabilityState) => void;
    list?: () => TelegramThreadCapabilityRecordView[];
}
export interface TelegramThreadCapabilityReaderDeps {
    observeGroupVisibility?: (canReadAll: boolean) => void;
    getAllowedUserId: () => number | undefined;
    callApi: <TResponse>(method: string, body: Record<string, unknown>) => Promise<TResponse>;
}
interface TelegramThreadCapabilityLifecycle {
    capture: () => () => boolean;
    invalidate: () => void;
}
export interface TelegramStartupThreadCapabilityProbeDeps extends TelegramThreadCapabilityReaderDeps {
    topicTargetStore: TelegramThreadCapabilityStore;
    recordEvent: (category: string, message: unknown, details?: Record<string, unknown>) => void;
    setTopicModeUnavailable: (unavailable: boolean) => void;
    getNowMs?: () => number;
}
export interface TelegramThreadCapabilityRuntimeDeps<TContext> extends TelegramThreadCapabilityReaderDeps {
    /** Collapses one sustained probe failure run; the caller supplies its owner. */
    failureLog: TelegramRepeatedFailureLogPort;
    lifecycle?: TelegramThreadCapabilityLifecycle;
    topicTargetStore: TelegramThreadCapabilityStore;
    ownsLock: (ctx: TContext) => boolean;
    isFollowerRegistered?: () => boolean;
    /** Fresh capability relayed by the leader; a registered follower consults it before probing Telegram itself. */
    getRelayedThreadCapability?: () => boolean | undefined;
    getPollingStartedWithTelegramBus: () => boolean;
    setPollingStartedWithTelegramBus: (started: boolean) => void;
    setTopicModeUnavailable: (unavailable: boolean) => void;
    suspendLiveThreadTarget?: () => void;
    stopFollowerRegistration: () => void;
    startClassicPolling: (ctx: TContext) => MaybePromise<void>;
    stopClassicPolling: () => MaybePromise<void>;
    startBusPolling: (ctx: TContext) => MaybePromise<void>;
    stopBusPolling: () => MaybePromise<void>;
    startLeaderHealth: () => void;
    stopLeaderHealth: () => void;
    isTopicModeUnavailableError?: (error: unknown) => boolean;
    updateStatus: (ctx: TContext) => void;
    recordEvent: (category: string, message: unknown, details?: Record<string, unknown>) => void;
    getNowMs?: () => number;
    intervalMs?: number;
}
export interface TelegramThreadCapabilityMonitor<TContext> {
    start: (ctx: TContext) => void;
    stop: () => void;
}
export interface TelegramThreadCapabilityStateRuntime {
    isBusPollingStarted(): boolean;
    setBusPollingStarted(started: boolean): void;
    isTopicModeUnavailable(): boolean;
    setTopicModeUnavailable(unavailable: boolean): void;
    isBusRuntimeEnabled(): boolean;
    shouldForceFreshLeaderThread(): boolean;
    setForceFreshLeaderThread(forceFresh: boolean): void;
    getRequestedThreadName(): string | undefined;
    setRequestedThreadName(threadName: string | undefined): void;
}
export type TelegramThreadTargetObservationHandler<TContext> = (ctx: TContext) => Promise<void>;
export interface TelegramThreadTargetObservationBinding<TContext> {
    handle: TelegramThreadTargetObservationHandler<TContext>;
    set(handler: TelegramThreadTargetObservationHandler<TContext>): void;
}
export declare function createTelegramThreadTargetObservationBinding<TContext>(): TelegramThreadTargetObservationBinding<TContext>;
/** Local registration observation: pending capability is neither classic fallback nor acknowledged membership. */
export type TelegramFollowerRegistrationResult = boolean | undefined | "pending" | "readiness-expired";
/** One original observation/connection budget; never applies to an issued request's ACK. */
export interface TelegramFollowerReadiness {
    remainingMs: () => number;
    wait: () => Promise<boolean>;
}
/** Process-local original-attempt evidence; never sent in registration packets. */
export interface TelegramFollowerRegistrationOptions {
    recoverConnection?: boolean;
    assertAuthority?: () => void;
    readiness?: TelegramFollowerReadiness;
}
/** Cancellation is not failed membership, endpoint unresponsiveness or takeover evidence. */
export declare class TelegramFollowerRegistrationCancelledError extends Error {
    constructor();
}
/** A compatible Classic Worker refused the demand probe before registration. */
export declare class TelegramClassicOnlyError extends Error {
    constructor();
}
/** A native pre-issuance deadline is not membership failure or takeover proof. */
export declare class TelegramFollowerReadinessExpiredError extends Error {
    constructor();
}
export type TelegramAutomaticStartup = "same-cwd" | "exact-thread";
interface TelegramPollingStartOptions {
    forceFreshLeaderThread?: boolean;
    automaticStartup?: TelegramAutomaticStartup;
}
export interface TelegramThreadAwarePollingPorts<TContext, TOwner> {
    startPolling: (ctx: TContext, options?: TelegramPollingStartOptions) => Promise<void>;
    stopPolling: () => Promise<void>;
    canAutoStartSession: (ctx: TContext, mode?: TelegramAutomaticStartup) => Promise<boolean>;
    registerFollowerWithOwner: (ctx: TContext, owner: TOwner, options?: TelegramFollowerRegistrationOptions) => Promise<TelegramFollowerRegistrationResult>;
    restoreFollowerWithOwner: (ctx: TContext, owner: TOwner) => Promise<boolean | undefined>;
    stopFollowerRegistration: () => void;
}
/** Classic/leader polling and follower registration controls that thread-aware polling switches between. */
export interface TelegramThreadAwarePollingControls<TContext, TOwner> {
    startClassicPolling: (ctx: TContext) => MaybePromise<void>;
    stopClassicPolling: () => Promise<void>;
    startBusLeaderPolling: (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true) => Promise<void>;
    stopBusLeaderPolling: () => Promise<void>;
    startLeaderHealth: () => void;
    stopLeaderHealth: () => void;
    registerFollowerWithLeader: (ctx: TContext, owner: TOwner, options?: {
        recoverConnection?: boolean;
        assertAuthority?: () => void;
        connectionReadiness?: TelegramFollowerReadiness;
    }) => Promise<boolean | undefined>;
    restoreFollowerWithLeader?: (ctx: TContext, owner: TOwner) => Promise<boolean | undefined>;
    hasRememberedWorkspaceBinding?: (ctx: TContext) => boolean;
    stopFollowerRegistration: () => void;
    isBusRuntimeEnabled: () => boolean;
    isTopicModeUnavailableError: (error: unknown) => boolean;
}
export interface TelegramThreadAwarePollingDeps<TContext, TOwner> extends TelegramStartupThreadCapabilityProbeDeps, TelegramThreadAwarePollingControls<TContext, TOwner> {
    lifecycle?: TelegramThreadCapabilityLifecycle;
    getPollingStartedWithTelegramBus: () => boolean;
    setPollingStartedWithTelegramBus: (started: boolean) => void;
    setForceFreshLeaderThreadOnNextStart: (forceFresh: boolean) => void;
}
export interface TelegramThreadCapabilityOrchestrationDeps<TContext, TOwner> extends TelegramThreadCapabilityReaderDeps, TelegramThreadAwarePollingControls<TContext, TOwner> {
    /** Collapses one sustained probe failure run; the composition root supplies its owner. */
    failureLog: TelegramRepeatedFailureLogPort;
    state: TelegramThreadCapabilityStateRuntime;
    topicTargetStore: TelegramThreadCapabilityStore;
    ownsLock: (ctx: TContext) => boolean;
    isFollowerRegistered?: () => boolean;
    getRelayedThreadCapability?: () => boolean | undefined;
    suspendLiveThreadTarget?: () => void;
    updateStatus: (ctx: TContext) => void;
    recordEvent: (category: string, message: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramThreadCapabilityOrchestration<TContext, TOwner> {
    monitor: TelegramThreadCapabilityMonitor<TContext>;
    observeTarget: TelegramThreadTargetObservationHandler<TContext>;
    pollingPorts: TelegramThreadAwarePollingPorts<TContext, TOwner>;
}
export declare function createTelegramThreadCapabilityStateRuntime(): TelegramThreadCapabilityStateRuntime;
export declare function createTelegramThreadCapabilityOrchestration<TContext, TOwner>(deps: TelegramThreadCapabilityOrchestrationDeps<TContext, TOwner>): TelegramThreadCapabilityOrchestration<TContext, TOwner>;
export declare function getTelegramPrivateThreadCapability(bot: {
    has_topics_enabled?: unknown;
}): boolean | undefined;
export declare function applyTelegramThreadCapability<TContext>(ctx: TContext, threadModeEnabled: boolean, phase: string, deps: TelegramThreadCapabilityRuntimeDeps<TContext>, isCurrent?: () => boolean): Promise<void>;
export declare function createTelegramThreadAwarePollingPorts<TContext, TOwner>(deps: TelegramThreadAwarePollingDeps<TContext, TOwner>): TelegramThreadAwarePollingPorts<TContext, TOwner>;
export declare function canProbeTelegramThreadCapability<TContext>(ctx: TContext, deps: Pick<TelegramThreadCapabilityRuntimeDeps<TContext>, "ownsLock" | "isFollowerRegistered">): boolean;
export declare function createTelegramThreadCapabilityMonitor<TContext>(deps: TelegramThreadCapabilityRuntimeDeps<TContext>): TelegramThreadCapabilityMonitor<TContext>;
export declare class TelegramPollingBatchValidationError extends Error {
    constructor(message: string);
}
/**
 * The saved cursor changed while the request was in flight. This is an ordinary validation/stale
 * refusal, not a low-cursor anomaly: no batch classification, journal append or worker signal runs.
 */
export declare class TelegramPollingBatchStaleCursorError extends TelegramPollingBatchValidationError {
    readonly requestedCursor: number | undefined;
    readonly currentCursor: number | undefined;
    constructor(requestedCursor: number | undefined, currentCursor: number | undefined);
}
/**
 * A structurally valid, strictly increasing response whose first update is at or below the exact
 * saved cursor used for the request. Carries only redacted numeric evidence for guarded diagnosis.
 */
export declare class TelegramPollingBatchCursorRegressionError extends TelegramPollingBatchValidationError {
    readonly first: number;
    readonly last: number;
    readonly count: number;
    readonly savedCursor: number;
    constructor(first: number, last: number, count: number, savedCursor: number);
}
/** Bounded, redacted evidence that polling stopped at the exact saved cursor; never a reset or replay grant. */
export interface TelegramPollingLowCursorStop {
    savedCursor: number;
    first: number;
    last: number;
    count: number;
}
export interface TelegramPollingLowCursorStopInput extends TelegramPollingLowCursorStop {
    /** Caller proves the exact current polling owner still holds authority through publication. */
    isCurrent: () => boolean;
}
export type TelegramPollingLowCursorStopFailureReason = "existing-stop" | "unreadable-stop-evidence" | "unconfirmed-reopen" | "record-failed";
/** Terminal low-cursor stop refusal; the underlying journal or regression error stays available as `cause`. */
export declare class TelegramPollingLowCursorStopError extends Error {
    readonly reason: TelegramPollingLowCursorStopFailureReason;
    readonly savedCursor: number | undefined;
    readonly first: number | undefined;
    readonly last: number | undefined;
    readonly count: number | undefined;
    constructor(reason: TelegramPollingLowCursorStopFailureReason, message: string, options?: {
        stop?: TelegramPollingLowCursorStop;
        cause?: unknown;
    });
}
export declare class TelegramPollingCursorBootstrapError extends Error {
    constructor(message: string);
}
export interface TelegramPollingCursorCutoverDeps {
    getLegacyCursor: () => number | undefined;
    readJournal: () => {
        acceptedThroughUpdateId?: number;
        entries: readonly {
            updateId: number;
        }[];
    };
    publishJournalCursor: (acceptedThroughUpdateId: number) => MaybePromise<void>;
    removeLegacyCursor: (confirm: () => void) => MaybePromise<void>;
    assertCurrent?: () => void;
}
/** Transfer one legacy config cursor into journal authority before deleting it. */
export declare function cutOverTelegramPollingCursor(deps: TelegramPollingCursorCutoverDeps): Promise<void>;
export interface TelegramPollingBatchAdmissionResult {
    updateCount: number;
    latestUpdateId?: number;
}
export interface TelegramPollingBatchAdmissionDeps<TUpdate extends TelegramUpdate> extends TelegramRuntimeEventRecorderPort {
    updates: readonly TUpdate[];
    appendBatch: (updates: readonly TUpdate[], acceptedThroughUpdateId?: number) => MaybePromise<unknown>;
    getAcceptedThroughUpdateId?: () => number | undefined;
    /** Exact saved cursor captured before the request await; the live cursor must still match it. */
    getRequestedSavedCursor?: () => number | undefined;
    signalWorker: () => void;
    onPhaseChange?: (phase: TelegramPollingWorkPhase, currentUpdateId?: number) => void;
}
export declare function admitTelegramPollingUpdateBatch<TUpdate extends TelegramUpdate>(deps: TelegramPollingBatchAdmissionDeps<TUpdate>): Promise<TelegramPollingBatchAdmissionResult>;
/** @internal One native incoming response only, not historical freshness, cursor ACK or execution authority. */
export interface TelegramPollingFirstObservation<TUpdate extends TelegramUpdate> {
    readonly requestedAfterUpdateId: number;
    readonly updates: readonly Readonly<TUpdate>[];
    /** A supplied update must be this exact scoped record, never a decoded/copied DTO. */
    readonly assertCurrent: (update?: Readonly<TUpdate>) => void;
}
/** Bot API, journal and progress ports shared by one poll loop and its restartable runner. */
export interface TelegramPollLoopTransportPorts<TUpdate extends TelegramUpdate> extends TelegramRuntimeEventRecorderPort {
    deleteWebhook: (signal: AbortSignal) => Promise<unknown>;
    getUpdates: (body: Record<string, unknown>, signal: AbortSignal, assertAuthority?: () => void) => Promise<TUpdate[]>;
    getUpdatesRequestBudgetMs?: (body: Record<string, unknown>) => number;
    /** @internal Opt-in, synchronous and fail-closed; runs before response/cursor/phase/append callbacks. No scope may escape. */
    onFirstUpdateBatch?: (scope: Readonly<TelegramPollingFirstObservation<TUpdate>>) => void;
    appendUpdateBatch: (updates: readonly TUpdate[], acceptedThroughUpdateId?: number, evidence?: PollingDigest[]) => MaybePromise<unknown>;
    capturePollingAdmission?: (current: () => boolean) => PollingGrant & {
        append: (updates: readonly TUpdate[], cursor: number, expectedCursor: number | undefined, evidence: PollingDigest[] | undefined, preventRetry: () => void, cutover?: DisjointCutover) => Promise<void>;
    };
    getPollingSnapshot?: () => PollingSnapshot;
    captureProbeScope?: () => ProbeScope | undefined;
    /** Clearance is revalidated after State admission, before the synchronous journal CAS. */
    admitDisjointProbe?: (input: {
        scope?: ProbeScope;
        updates: readonly TUpdate[];
        previous: PollingDigest[];
        received: PollingDigest[];
        offset: undefined;
        isCurrent: () => boolean;
        publish?: (cutover: DisjointCutover, received: PollingDigest[]) => Promise<void>;
    }) => MaybePromise<boolean>;
    getAcceptedThroughUpdateId?: () => number | undefined;
    /** Strict write-once stop evidence for this source scope; unreadable evidence stops polling. */
    readLowCursorStop?: () => TelegramPollingLowCursorStop | undefined;
    /** Publish stop evidence once, fenced by the exact current polling generation; failures stop polling. */
    recordLowCursorStop?: (input: TelegramPollingLowCursorStopInput) => TelegramPollingLowCursorStop;
    getJournalEntryCount: () => number;
    signalUpdateWorker: () => void;
    onPhaseChange?: (phase: TelegramPollingWorkPhase, currentUpdateId?: number) => void;
    onSuccessfulResponse?: (updateCount: number) => void;
}
export interface TelegramPollLoopDeps<TUpdate extends TelegramUpdate, TContext = unknown> extends TelegramPollLoopTransportPorts<TUpdate> {
    ctx: TContext;
    signal: AbortSignal;
    config: TelegramPollingConfig;
    onErrorStatus: (message: string) => void;
    onStatusReset: () => void;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export interface TelegramPollLoopRunnerDeps<TUpdate extends TelegramUpdate, TContext = unknown> extends TelegramPollLoopTransportPorts<TUpdate> {
    getConfig: () => TelegramPollingConfig;
    updateStatus: (ctx: TContext, message?: string) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export declare function sleepTelegramPollingRetry(ms: number, signal?: AbortSignal): Promise<void>;
export declare function createTelegramPollLoopRunner<TUpdate extends TelegramUpdate, TContext = unknown>(deps: TelegramPollLoopRunnerDeps<TUpdate, TContext>): (ctx: TContext, signal: AbortSignal) => Promise<void>;
export declare function isTelegramGetUpdatesConflictError(error: unknown): boolean;
export declare function runTelegramPollLoop<TUpdate extends TelegramUpdate, TContext = unknown>(deps: TelegramPollLoopDeps<TUpdate, TContext>): Promise<void>;
export {};
