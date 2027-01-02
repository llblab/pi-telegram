/**
 * Telegram bus follower runtime
 * Zones: multi-instance bus, follower lifecycle, manual registration
 * Owns this Pi instance's follower-side bus behavior: manual registration,
 * heartbeat, forwarded-update receiving, and follower-routed API calls.
 * It must not spawn Pi processes or create hidden Telegram-originated instances.
 */
import type { TelegramHeldCommandAdmission, TelegramPreparedHeldCommand } from "./commands.ts";
import type { TelegramTopicTargetStore, TelegramWorkspaceRestoreExecutor } from "./threads.ts";
import type { TelegramQueueAdmissionSettlementRuntime, TelegramLiveSourceCompletionReadiness, TelegramUpdateAdmissionLifecycleRuntime, TelegramFollowerStartSource } from "./updates.ts";
import { acceptTelegramHandoffForSettlement, recordTelegramDeadQueueOwnerCleanup } from "./updates.ts";
import { createTelegramBusLocalServer, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY, type TelegramBusAgentMessage, type TelegramBusAgentTargetSelector, type TelegramBusChannelOperation, type TelegramBusEnvelope, type TelegramBusFollowerDeliveryIdentity, type TelegramBusFollowerQueueHandoffOffer, type TelegramBusFollowerRegistry, type TelegramBusForwardOwnership, type TelegramBusLiveRebindApplyObservation, type TelegramBusLiveRebindCommandObservation, type TelegramBusLiveRebindSaveObservation, type TelegramBusLiveRebindSettlementObservation, type TelegramBusLiveRebindWorkObservation, type TelegramBusLiveRebindWorkState, type TelegramBusProtocolIdentity, type TelegramBusSelectedMenuDeliveryObservation, type TelegramBusSelectedMenuTextEffect, type TelegramBusSocketPathSource } from "./bus.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import { type TelegramUpdateJournalBindingRuntime, type TelegramUpdateJournalQueueOwnerIdentity, type TelegramUnifiedInputJournalViewOptions, type TelegramUnifiedInputJournalView, type TelegramJournaledUpdate, type TelegramUpdateJournalInputQueueGroupSource } from "./journal.ts";
import { type TelegramRuntimeStateTransaction, type TelegramLockEntry, type TelegramLockContext, type TelegramLockRuntime, type TelegramLockState } from "./locks.ts";
import * as Machine from "./machine.ts";
import { type TelegramFollowerReadiness } from "./polling.ts";
import type { PendingTelegramTurn, TelegramQueueHandoffStageResult, TelegramQueueHandoffStagingRuntime } from "./queue.ts";
import type { TelegramWorkspaceOperationRuntime } from "./workspace-retirement.ts";
import { type TelegramTarget } from "./target.ts";
import { type TelegramApiCallOptions } from "./telegram-api.ts";
import * as Threads from "./threads.ts";
import { type TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
import * as WorkspaceIdentity from "./workspace-identity.ts";
export declare const TELEGRAM_BUS_FOLLOWER_HEARTBEAT_TIMEOUT_MS = 8000;
export interface TelegramFollowerSessionHandoff {
    recipient?: {
        sessionId: string;
        originSessionId: string;
        parent: string;
    };
    pid: number;
    profileName?: string;
    instanceId: string;
    createdAtMs: number;
    target: TelegramTarget;
    slot?: string;
    threadName?: string;
}
export declare function getTelegramFollowerSessionHandoff(): TelegramFollowerSessionHandoff | undefined;
export declare function setTelegramFollowerSessionHandoff(handoff: TelegramFollowerSessionHandoff | undefined): void;
export type TelegramThreadHandoffSource = Pick<Threads.TelegramSessionReplacementIntent, "sourceInstanceId" | "sourceSessionId" | "profileName" | "target" | "slot">;
/** The suspended registration and any SDK witness must identify the same predecessor. */
export declare function matchesTelegramFollowerSessionHandoff(handoff: TelegramFollowerSessionHandoff, source: TelegramThreadHandoffSource): boolean;
export declare function isTelegramFollowerSessionHandoffFresh(handoff: TelegramFollowerSessionHandoff | undefined, options?: {
    pid?: number;
    nowMs?: number;
    ttlMs?: number;
}): handoff is TelegramFollowerSessionHandoff;
export interface TelegramBusFollowerRegistrationRuntime<TContext> {
    registerWithLeader: (ctx: TContext, leader: {
        busSocketPath?: string;
        busSecret?: string;
    }, options?: {
        target?: TelegramTarget;
        previousInstanceId?: string;
        restoreWorkspace?: boolean;
        recoverConnection?: boolean;
        /** Resolve the elected host from the serving mode, never its previous address. */
        resolveHostTarget?: boolean;
        /** Local Worker registration inside the current recovery, not a new connect intent. */
        promotion?: boolean;
        /** Process-local original connect attempt; never serialized or retained as membership authority. */
        assertAuthority?: () => void;
        connectionReadiness?: TelegramFollowerReadiness;
    }) => Promise<boolean>;
    setContext: (ctx: TContext) => void | Promise<void>;
    disconnectFromLeader?: () => Promise<boolean>;
    /** The optional connect-attempt fence stays local; the leader receives ordinary rename authority. */
    renameThread?: (target: TelegramTarget & {
        threadId: number;
    }, threadName: string, assertAuthority?: () => void) => Promise<string>;
    resetThreadName?: (target: TelegramTarget & {
        threadId: number;
    }, assertAuthority?: () => void) => Promise<string>;
    setThreadDisplayMode?: (mode: TelegramThreadDisplayMode) => Promise<void>;
    /** Leader-mediated durable publication or successor claim; true only after exact commit. */
    requestSessionReplacement?: (operation: "publish" | "cancel" | "settle", intent: Threads.TelegramSessionReplacementIntent) => Promise<boolean>;
    /** True only when the leader acknowledges the current registration generation right now; never changes registration state. */
    probeRegistration?: () => Promise<boolean>;
    beginPromotion?: (ctx: TContext, binding: TelegramBusFollowerPromotedBinding) => () => void;
    stop: () => void;
}
export interface TelegramBusFollowerSessionReplacementSuspenderDeps {
    captureRecipient?: () => TelegramFollowerSessionHandoff["recipient"];
    registrationState: Pick<TelegramBusFollowerRegistrationState, "isRegistered" | "getTarget" | "getSlot" | "getThreadName">;
    instanceId: string;
    suspendPolling: () => Promise<void>;
    isLeader?: () => boolean;
    getLeaderBinding?: () => TelegramBusFollowerPromotedBinding | undefined;
    getActiveContext?: () => {
        cwd?: string;
    } | undefined;
    getActiveProfileName?: () => string | undefined;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    getNowMs?: () => number;
    getPid?: () => number;
}
export interface TelegramBusFollowerSessionRefreshHookDeps<TContext> {
    instanceId?: string;
    getReplacement?: (ctx: TContext) => Threads.TelegramSessionReplacementIntent | undefined;
    registrationState: Pick<TelegramBusFollowerRegistrationState, "isRegistered">;
    registrationRuntime: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader" | "setContext">;
    getLeaderState: () => TelegramLockState;
    getActiveProfileName?: () => string | undefined;
    isSessionActive?: (ctx: TContext) => boolean;
    updateStatus: (ctx: TContext) => void;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export type TelegramBusFollowerControlLifecyclePhase = "electing";
export interface TelegramBusFollowerControlState {
    getActiveAuthSecret: () => string | undefined;
    setActiveAuthSecret: (secret: string | undefined) => void;
    getLifecyclePhase: () => TelegramBusFollowerControlLifecyclePhase | undefined;
    setLifecyclePhase: (phase: TelegramBusFollowerControlLifecyclePhase | undefined) => void;
}
export interface TelegramBusFollowerRegistrationState {
    isRegistered: () => boolean;
    getTarget: () => TelegramTarget | undefined;
    getSlot: () => string | undefined;
    getThreadName: () => string | undefined;
    getDisplayTitle: () => string | undefined;
    setDisplayTitle: (title: string, generation: string) => boolean;
    /** Projects an acknowledged rename without replacing live registration authority. */
    setThreadName: (name: string, target: TelegramTarget, generation: string) => boolean;
    getGeneration: () => string | undefined;
    /** Native acknowledged registration lifetime only; neither publication nor file/source authority. */
    capturePublicationRegistration?: () => {
        incarnation?: string;
        apiIncarnation?: string;
        isCurrent: () => boolean;
    } | undefined;
    captureArtifactRegistration?: () => {
        incarnation: string;
        isCurrent: () => boolean;
    } | undefined;
    confirmRebind: (target: TelegramTarget, generation: string, incarnation: string) => void;
    /** Return the acknowledged session only when it matches the caller's current context. */
    getSessionId: (currentSessionId: string | undefined) => string | undefined;
    beginRecovery: () => number;
    cancelRecovery: () => void;
    waitForGeneration: (timeoutMs?: number) => Promise<string | undefined>;
    getLeaderProtocol: () => TelegramBusProtocolIdentity | undefined;
    getEligibleElectionSlots: () => readonly string[];
    setEligibleElectionSlots: (slots: readonly string[]) => void;
    /** Leader-relayed Thread capability, bound to the registration generation that received it. */
    setRelayedThreadCapability: (enabled: boolean | undefined, generation: string) => void;
    /** Fresh relayed capability of the current registration; undefined means the caller must probe itself. */
    getRelayedThreadCapability: () => boolean | undefined;
    setRegistered: (registered: boolean, target?: TelegramTarget, metadata?: {
        slot?: string;
        threadName?: string;
        displayTitle?: string;
        generation?: string;
        sessionId?: string;
        leaderProtocol?: TelegramBusProtocolIdentity;
        threadCapability?: boolean;
        registrationIncarnation?: string;
        apiRegistrationIncarnation?: string;
    }) => void | {
        readonly isCurrent: () => boolean;
    };
}
export declare function createTelegramBusQueueJournalAuthority<TContext, TStamp>(deps: {
    instanceId: string;
    registrationState: Pick<TelegramBusFollowerRegistrationState, "capturePublicationRegistration" | "getTarget" | "getSlot" | "getGeneration" | "getSessionId">;
    session: {
        getGeneration: () => number;
        isCurrent: (ctx: TContext, generation: number) => boolean;
    };
    transport: {
        getStamp: () => TStamp;
        isActive: (stamp: TStamp) => boolean;
    };
    getSessionId: (ctx: TContext) => string | undefined;
    getWorkspaceCwd: (ctx: TContext) => WorkspaceIdentity.TelegramWorkspacePath | undefined;
    getFollowerProfileKey: () => string | undefined;
    getAdmissionProfileKey: () => string | undefined;
    getClassicOperator?: () => number | undefined;
    getOperator?: () => number | undefined;
    getCurrentLeaderEpoch: TelegramLockRuntime<TelegramLockContext>["getOwnedLeaderEpoch"];
    hasPublishedFollowerBinding: TelegramTopicTargetStore["hasPublishedFollowerBinding"];
    getDonorJournalKey: () => string | undefined;
    recreatedStart?: {
        ownsTransport: () => boolean;
        getActiveJournalBindingKey: () => string | undefined;
        resolveJournalBindingKey: () => string | undefined;
    };
}): {
    captureRegistrationAuthority: (ctx: TContext, registrationGeneration: string, expectedTarget: TelegramTarget, purpose?: "registration" | "append" | "donor" | "publication" | {
        prompts: readonly Pick<PendingTelegramTurn, "target" | "admissionReceipts">[];
        admission: Pick<TelegramUpdateAdmissionLifecycleRuntime<TContext>, "getJournalBindingKey" | "getQueueReceiptOwner">;
    }, forwarding?: Threads.TelegramForwardedBindingCheck) => ((publishedName?: {
        manual?: string;
        title: string;
    }) => boolean) | undefined;
    captureAppendAuthority: (ctx: TContext, generation: string, forwarding?: Threads.TelegramForwardedBindingCheck) => ((publishedName?: {
        manual?: string;
        title: string;
    }) => boolean) | undefined;
    captureDonorAuthority: (ctx: TContext) => ((receiptKey: string) => boolean) | undefined;
    captureThreadNameRecipientAuthority: (target: TelegramTarget, ctx: TContext) => ((publishedName?: {
        manual?: string;
        title: string;
    }) => void) | undefined;
    captureRecreatedFollowerStartRecipient: (source: TelegramFollowerStartSource, ctx: TContext) => "unavailable" | "unchanged" | "unrelated" | (() => boolean);
    isPublishedRecipientCurrent: (ctx: TContext, target: TelegramTarget) => boolean;
};
/** Selecting a source does not spend the offer; only accept performs the CAS. */
export declare function captureTelegramBusHandoffSource(deps: {
    getLeaderState: () => TelegramLockState;
    getOwner: () => TelegramUpdateJournalQueueOwnerIdentity;
    getSessionId: () => string | undefined;
    getAdmissionProfileKey: () => string | undefined;
    getActiveJournalBindingKey: () => string | undefined;
    resolvePublishedSource: TelegramTopicTargetStore["resolvePublishedHandoffSource"];
    journals: Pick<TelegramUpdateJournalBindingRuntime, "hasQueueHandoffOffer">;
    resolveSharedSource: () => Parameters<typeof acceptTelegramHandoffForSettlement>[0]["source"] & {
        runtimeKey: string;
    } | undefined;
    capturePublicationRegistration: NonNullable<TelegramBusFollowerRegistrationState["capturePublicationRegistration"]>;
    captureRegistration: (generation: string, target: TelegramTarget) => (() => boolean) | undefined;
}, envelope: Extract<TelegramBusEnvelope, {
    kind: "leader.offerQueueHandoff";
}>): {
    receipt: import("./queue.ts").TelegramQueueAdmissionReceipt;
    isOfferCurrent: () => boolean;
    accept<TContext>(ports: Pick<Parameters<typeof acceptTelegramHandoffForSettlement<TContext>>[0], "registry" | "isContextCurrent" | "onClose" | "assertActive" | "onReleaseError">): Promise<{
        accepted: import("./journal.ts").TelegramUpdateJournalQueueHandoffAcceptResult;
        settlement?: (TelegramQueueAdmissionSettlementRuntime<TContext> & {
            close(): void;
        }) | undefined;
    }>;
} | undefined;
/** Accepted handles outlive registration but never their owning Pi session. */
export declare function createTelegramBusHandoffSession<TContext>(deps: Parameters<typeof captureTelegramBusHandoffSource>[0] & {
    registry: Parameters<typeof acceptTelegramHandoffForSettlement<TContext>>[0]["registry"];
    onReleaseError?: (error: unknown) => void;
    staging: TelegramQueueHandoffStagingRuntime;
    isContextCurrent: (ctx: TContext) => boolean;
    isTransportStampActive: (stamp: TelegramBusLeaderHandoff["payload"]["transportStamp"]) => boolean;
    dispatchNext: (ctx: TContext) => void;
}): {
    seal(): void;
    getSettlements: () => (TelegramQueueAdmissionSettlementRuntime<TContext> & {
        close(): void;
    })[];
    close(): void;
    receive(envelope: TelegramBusLeaderHandoff, ctx: TContext): Promise<TelegramQueueHandoffStageResult>;
};
type TelegramBusLeaderHandoff = Extract<TelegramBusEnvelope, {
    kind: "leader.offerQueueHandoff";
}>;
export declare function createTelegramBusAcceptedFollowerActivity<TStamp>(deps: {
    registry: Pick<TelegramBusFollowerRegistry, "get" | "captureRegistration">;
    validateForwardOwnership: (ownership: TelegramBusForwardOwnership) => boolean;
    getCurrentLeaderEpoch: TelegramLockRuntime<TelegramLockContext>["getOwnedLeaderEpoch"];
    transport: {
        getStamp: () => TStamp;
        isActive: (stamp: TStamp) => boolean;
    };
    getActiveProfileKey: () => string | undefined;
    getSessionGeneration: () => number;
    workspaceOperation: Pick<TelegramWorkspaceOperationRuntime, "run">;
    createOperationId: () => string;
    readSourceAdmittedAtMs: (sourceUpdateId: number) => number | undefined;
    threadStore: Pick<TelegramTopicTargetStore, "getWorkspaceBindingByTarget" | "getByProfileKey" | "recordWorkspaceBindingMeaningfulUse">;
}): (ownership: TelegramBusForwardOwnership, evidence: Readonly<TelegramBusFollowerDeliveryIdentity>) => Promise<void>;
export interface TelegramBusForwardedUpdateReceiverRuntime {
    start: (assertAuthority?: () => void) => Promise<void>;
    stop: () => Promise<void>;
}
export interface TelegramBusFollowerDurableAdmissionResult {
    deliveryId: string;
    sourceUpdateId: number;
}
interface ForwardObservation extends Threads.TelegramForwardedBindingCheck {
    stage: "authority" | "admission" | "append" | "wake" | "replay";
}
export interface TelegramBusFollowerDurableAdmissionPort<TContext> {
    admit: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.forwardCallback" | "leader.forwardReaction" | "leader.forwardMessage" | "leader.forwardEditedMessage";
    }>, ctx: TContext, isCurrent?: () => boolean, recipient?: Omit<TelegramFollowerStartSource, "threadId" | "updateId">, observation?: ForwardObservation) => Promise<TelegramBusFollowerDurableAdmissionResult>;
}
export interface TelegramBusFollowerClientRuntimeDeps<TMessage = unknown> {
    getLocalProtocol?: TelegramBusFollowerApiCallerDeps["getLocalProtocol"];
    getLeaderProtocol?: TelegramBusFollowerApiCallerDeps["getLeaderProtocol"];
    capturePublicationRegistration?: TelegramBusFollowerRegistrationState["capturePublicationRegistration"];
    socketPath: TelegramBusSocketPathSource;
    instanceId: string;
    getApiAuthSecret?: () => string | undefined;
    getForwardingAuthSecret?: () => string | undefined;
    getRegistrationGeneration: () => string | undefined;
    waitForRegistrationGeneration?: (timeoutMs?: number) => Promise<string | undefined>;
    getForwardCommentBatchPosition?: (message: TMessage) => "comment" | "forward" | undefined;
    validateForwardOwnership?: (ownership: TelegramBusForwardOwnership) => boolean;
    onAcceptedActivity?: (ownership: TelegramBusForwardOwnership, evidence: Readonly<TelegramBusFollowerDeliveryIdentity>) => void | Promise<void>;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    timeoutMs?: number;
}
/** Structural port for run-collapsing diagnostics, implemented by the logging domain. */
export interface TelegramFailureRunLogPort {
    record: (error: unknown, details?: Record<string, unknown>) => boolean;
    settled: () => TelegramFailureRunSummaryPort | undefined;
    reset: () => void;
}
export interface TelegramFailureRunSummaryPort {
    signature: string;
    failedAttempts: number;
    suppressedFailures: number;
    failedForMs: number;
}
export interface TelegramBusFollowerApiCallerDeps {
    /** Local guarded wire admission only; neither remote publication nor Artifact authority. */
    capturePublicationRegistration?: TelegramBusFollowerRegistrationState["capturePublicationRegistration"];
    /** Private publication negotiation only; absent metadata cannot opt in an older peer. */
    getLocalProtocol?: () => TelegramBusProtocolIdentity | undefined;
    getLeaderProtocol?: () => TelegramBusProtocolIdentity | undefined;
    socketPath: TelegramBusSocketPathSource;
    instanceId: string;
    createRequestId: () => string;
    getAuthSecret?: () => string | undefined;
    getRegistrationGeneration: () => string | undefined;
    waitForRegistrationGeneration?: (timeoutMs?: number) => Promise<string | undefined>;
    getNowMs?: () => number;
    timeoutMs?: number;
    /** Receives one diagnostic per call slower than `slowCallMs`; observation only. */
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    slowCallMs?: number;
}
export interface TelegramBusFollowerRegistrationRuntimeDeps<TContext extends {
    cwd?: string;
}> {
    /**
     * Collapses one sustained heartbeat failure run. Optional at this unit boundary, where an absent port records
     * every failure; the runtime assembly requires it so production always supplies the logging domain's owner.
     */
    failureLog?: TelegramFailureRunLogPort;
    instanceId: string;
    createRequestId: () => string;
    protocolIdentity: TelegramBusProtocolIdentity;
    getLeaderAuthSecret?: (leader: {
        busSecret?: string;
    }) => string | undefined;
    setActiveAuthSecret?: (secret: string | undefined) => void;
    followerBusSocketPath?: string;
    getFollowerBusSocketPath?: () => string;
    getLeaderSocketPath?: () => string;
    startReceiving?: (assertAuthority?: () => void) => Promise<void>;
    stopReceiving?: () => Promise<void> | void;
    registrationState?: TelegramBusFollowerRegistrationState;
    isContextActive?: (ctx: TContext) => boolean;
    getProfileKey?: (ctx: TContext) => string | undefined;
    getActiveProfileName?: () => string | undefined;
    getThreadName?: (ctx: TContext) => string | undefined;
    getNowMs?: () => number;
    getPid?: () => number;
    getProcessBirthId?: () => string;
    getSessionId?: (ctx: TContext) => string | undefined;
    getSessionGeneration?: () => number;
    timeoutMs?: number;
    registrationTimeoutMs?: number;
    registrationRetryAttempts?: number;
    registrationRetryDelayMs?: number;
    heartbeatMs?: number;
    heartbeatTimeoutMs?: number;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    onHeartbeatFailure?: (error: unknown, ctx: TContext) => Promise<void> | void;
    captureNameRecipient?: (target: TelegramTarget, ctx: TContext) => ((publishedName?: {
        manual?: string;
        title: string;
    }) => void) | undefined;
    captureInputPreparation?: (endpoint: string, auth: string | undefined, profileKey: string | undefined) => () => void;
    onRegistered?: (ctx: TContext) => Promise<void> | void;
    onDisplayTitleChanged?: (ctx: TContext) => void;
}
/** A recipient discriminator is not part of the OS birth proof used by retirement. */
export declare function getTelegramManualFollowerProcessIdentity(ownerId: string): string;
export declare function createTelegramManualFollowerProfileKeyResolver(input: {
    getActiveProfileName: () => string | undefined;
    manualFollowerOwnerId: string;
    instanceId: string;
    getSessionId: () => string | undefined;
}): (() => string) & {
    captureRecipient: () => {
        sessionId: string;
        originSessionId: string;
        parent: string;
    } | undefined;
};
export interface TelegramBusFollowerElection {
    expectedOwner?: TelegramLockEntry;
    /** Local registration lifetime checked at State entry, never serialized as election evidence. */
    operatorTransfer?: () => boolean;
    onTransferAcquired?: () => void;
    /** The expected owner is bus-proven unresponsive; the lock CAS still requires it to be the current owner. */
    unresponsive?: boolean;
}
export type TelegramBusFollowerPromotionHandler<TContext> = (ctx: TContext, binding: TelegramBusFollowerPromotedBinding, election: TelegramBusFollowerElection, isCurrent?: () => boolean) => Promise<boolean>;
type TelegramBusFollowerWorkspaceAdmissionDeps = {
    getWorkspaceAdmission?: () => Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission"> | undefined;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
};
export declare function createTelegramLeadershipRequest<TContext extends {
    cwd: string;
}>(deps: {
    instanceId: string;
    getProfileName: () => string | undefined;
    getOperatorId: () => number | undefined;
    getSessionId: (ctx: TContext) => string | undefined;
    getSessionGeneration: () => number;
    isCurrent: (ctx: TContext, generation: number) => boolean;
    getLeaderState: () => TelegramLockState;
    getActiveAuthSecret: () => string | undefined;
    registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "probeRegistration" | "beginPromotion">;
    state: TelegramBusFollowerRegistrationState;
    store: Pick<Threads.TelegramTopicTargetStore, "load" | "getWorkspaceBindingByTarget" | "getBotState">;
    promote: TelegramBusFollowerPromotionHandler<TContext>;
}): {
    isConnected: (ctx: TContext, profile?: string) => boolean;
    requestLeadership(ctx: TContext, callerCurrent?: () => boolean): Promise<string>;
};
export declare function createTelegramBusFollowerPromotionHandler<TContext extends {
    cwd: string;
}>(input: {
    topicTargetStore: Pick<Threads.TelegramTopicTargetStore, "load" | "getWorkspaceBindingByTarget">;
    getActiveProfileName: () => string | undefined;
    getSessionId?: (ctx: TContext) => string | undefined;
    startLeader: (ctx: TContext, election: TelegramBusFollowerElection, onAcquired: () => Promise<void>) => Promise<boolean>;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    getWorkspaceAdmission?: TelegramBusFollowerWorkspaceAdmissionDeps["getWorkspaceAdmission"];
}): TelegramBusFollowerPromotionHandler<TContext>;
export type TelegramBusFollowerLeaderState = {
    kind: "inactive";
} | {
    kind: "active-here";
    lock: TelegramBusFollowerLeaderLock;
} | {
    kind: "active-elsewhere";
    lock: TelegramBusFollowerLeaderLock;
} | {
    kind: "stale";
    lock: TelegramBusFollowerLeaderLock;
};
export type TelegramBusFollowerLeaderLock = TelegramLockEntry;
export interface TelegramBusFollowerPromotedBinding {
    target?: TelegramTarget;
    slot?: string;
    threadName?: string;
}
export interface TelegramBusFollowerHeartbeatRecoveryHandlerDeps<TContext> {
    registrationState: Pick<TelegramBusFollowerRegistrationState, "getTarget" | "getSlot" | "getThreadName" | "getEligibleElectionSlots" | "getGeneration" | "beginRecovery" | "setRegistered">;
    getRegistrationRuntime: () => TelegramBusFollowerRegistrationRuntime<TContext>;
    /** A live acknowledged registration survives a missed heartbeat; absent means every failure re-registers. */
    probeRegistration?: () => Promise<boolean>;
    recoverWorkerHost?: (ctx: TContext, registration: TelegramBusFollowerRegistrationRuntime<TContext>, isCurrent: () => boolean) => Promise<boolean> | "activating" | undefined;
    getLeaderState: () => TelegramBusFollowerLeaderState;
    setLifecyclePhase: (phase: "electing" | undefined) => void;
    updateStatus: (ctx: TContext) => void;
    promoteToLeader: TelegramBusFollowerPromotionHandler<TContext>;
    capturePromotionSession?: (ctx: TContext) => () => boolean;
    getPromotionProfileKey?: () => string | undefined;
    sleep?: (ms: number) => Promise<void>;
    scheduleRetry?: (retry: () => void, delayMs: number) => void;
    getActiveContext?: () => TContext | undefined;
    promotionGraceMs?: number;
    /** Bus liveness proof for a live-PID leader that no longer answers; replaces the retired file heartbeat. */
    proveLeaderUnresponsive?: (owner: TelegramLockEntry) => Promise<boolean>;
    /** Shared bot state says Threaded Mode is off: followers cannot exist, so recovery goes offline instead. */
    isThreadModeDisabled?: () => boolean | Promise<boolean>;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramBusForwardedUpdateReceiverRuntimeDeps<TContext> {
    shouldDropResponse?: Parameters<typeof createTelegramBusLocalServer>[0]["shouldDropResponse"];
    socketPath: TelegramBusSocketPathSource;
    instanceId: string;
    getAuthSecret?: () => string | undefined;
    getRegistrationGeneration: () => string | undefined;
    getRecipientBindingKey: () => string | undefined;
    /** Synchronously capture the original registration owner, target and session for a journal append; undefined refuses. */
    captureAppendAuthority?: (ctx: TContext, registrationGeneration: string, forwarding?: Threads.TelegramForwardedBindingCheck) => (() => boolean) | undefined;
    getConfirmedRecipientTarget?: () => TelegramTarget | undefined;
    /** Live preparation names the current journal, not the stable forwarding/profile identity. */
    getLiveRebindJournalBindingKey?: () => string | undefined;
    durableAdmission: TelegramBusFollowerDurableAdmissionPort<TContext>;
    getContext: () => TContext | undefined;
    captureHandoffRegistration?: TelegramBusFollowerRegistrationState["capturePublicationRegistration"];
    handleQueueHandoff?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.offerQueueHandoff";
    }>, ctx: TContext, preparedGeneration?: number) => Promise<TelegramQueueHandoffStageResult> | TelegramQueueHandoffStageResult;
    getSessionId?: () => string | undefined;
    getLeaderProtocol?: () => TelegramBusProtocolIdentity | undefined;
    getLocalProtocol?: () => TelegramBusProtocolIdentity | undefined;
    isLiveRebindSaveEnabled?: () => boolean;
    isLiveRebindApplyEnabled?: () => boolean;
    isLiveRebindSettleEnabled?: () => boolean;
    handleLiveRebindSettle?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.settleLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean) => Promise<TelegramBusLiveRebindSettlementObservation | TelegramBusLiveRebindWorkObservation | TelegramBusLiveRebindCommandObservation>;
    handleLiveRebindApply?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.applyLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean) => Promise<TelegramBusLiveRebindApplyObservation>;
    /** Availability only; never future recipient activation or a command execution grant. */
    isLiveRebindCommandSetEnabled?: () => boolean;
    handleLiveRebindSave?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.prepareLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean, isAppendAuthorityCurrent?: () => boolean) => TelegramBusLiveRebindSaveObservation | Promise<TelegramBusLiveRebindSaveObservation>;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramBusFollowerRuntimeAssembly<TContext> {
    receiver: TelegramBusForwardedUpdateReceiverRuntime;
    registration: TelegramBusFollowerRegistrationRuntime<TContext>;
    getReadySessionId: () => string | undefined;
}
export interface TelegramBusFollowerRuntimeAssemblyPorts<TContext extends {
    cwd?: string;
}> {
    instanceId: string;
    /** Notify only after the prepared generation is visible to receiver and discovery callers. */
    onReady?: (ctx: TContext, preparedGeneration: number | undefined) => void;
    /** Collapses one sustained heartbeat failure run; the composition root supplies the logging domain's owner. */
    failureLog: TelegramFailureRunLogPort;
    registrationState: TelegramBusFollowerRegistrationState;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    receiver: Omit<TelegramBusForwardedUpdateReceiverRuntimeDeps<TContext>, "instanceId" | "recordRuntimeEvent" | "getRegistrationGeneration">;
    recovery: Omit<TelegramBusFollowerHeartbeatRecoveryHandlerDeps<TContext>, "getRegistrationRuntime" | "registrationState" | "recordRuntimeEvent">;
    registration: Omit<TelegramBusFollowerRegistrationRuntimeDeps<TContext>, "startReceiving" | "stopReceiving" | "onHeartbeatFailure" | "instanceId" | "registrationState" | "recordRuntimeEvent" | "protocolIdentity"> & {
        protocolIdentity: TelegramBusProtocolIdentity;
    };
}
export declare function createTelegramBusFollowerRuntimeAssembly<TContext extends {
    cwd?: string;
}>(ports: TelegramBusFollowerRuntimeAssemblyPorts<TContext>): TelegramBusFollowerRuntimeAssembly<TContext>;
export interface TelegramBusFollowerTargetContext {
    executor: TelegramWorkspaceRestoreExecutor;
    profileBindingKey: string;
    operatorUserId: number;
    cwd: string;
    sessionId: string;
    generation: number;
    leaderProtocol?: TelegramBusProtocolIdentity;
}
/** Binds target effects to real Pi lifetime and the authenticated transport owner, not request fields. */
export declare function createTelegramBusFollowerTargetContextGetter<TContext>(deps: {
    isContextCurrent: (ctx: TContext) => boolean;
    getSessionId: (ctx: TContext) => string | undefined;
    getCwd: (ctx: TContext) => string | undefined;
    getGeneration: () => number;
    getProfileBindingKey: () => string | undefined;
    getOperatorUserId: () => number | undefined;
    getLeaderState: () => TelegramLockState;
    ownsWorkerEndpoint?: (lock: TelegramLockEntry) => boolean;
    getAuthenticatedSecret: () => string | undefined;
    getLeaderProtocol: () => TelegramBusProtocolIdentity | undefined;
    capability: typeof TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY | typeof TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY;
}): (ctx: TContext) => TelegramBusFollowerTargetContext | undefined;
interface TelegramFollowerLiveRebindTargetObservation {
    operationId: string;
    recipient: {
        kind: "follower";
        instanceId: string;
        sessionId: string;
        generation: string;
    };
    target: TelegramTarget & {
        threadId: number;
    };
    slot: string;
    ready: boolean;
}
/** Applies only a current Live Rebind carrier. The caller authenticates transport; no canonical writes or cleanup. */
export declare function createTelegramBusFollowerLiveRebindTarget<TContext>(deps: {
    instanceId: string;
    /** Captures actual Pi lifetime and authenticated leader/profile authority, never request-derived values. */
    getContextAuthority: (ctx: TContext) => TelegramBusFollowerTargetContext | undefined;
    readLiveRebindIntent: (operationId: string, profileBindingKey: string) => Threads.TelegramWorkspaceLiveRebindIntent | undefined;
    topicTargetStore: Pick<Threads.TelegramTopicTargetStore, "load" | "withWorkspaceLiveRebindSnapshot"> & Partial<Pick<Threads.TelegramTopicTargetStore, "observeWorkspaceSnapshot" | "observeBoundedWorkspaceSnapshot">>;
    registrationState: Pick<TelegramBusFollowerRegistrationState, "getTarget" | "getSlot" | "getGeneration" | "setRegistered" | "setDisplayTitle" | "confirmRebind" | "getLeaderProtocol">;
    getWorkspaceAdmission: NonNullable<TelegramBusFollowerWorkspaceAdmissionDeps["getWorkspaceAdmission"]>;
    recordRuntimeEvent?: TelegramBusFollowerWorkspaceAdmissionDeps["recordRuntimeEvent"];
}): ((input: {
    operationId: string;
    registrationGeneration: string;
    mode: "apply" | "inspect";
    liveRebind: {
        sourceUpdateIds: readonly number[];
        isCurrent(): boolean;
        /** Captured prepared-branch target; equality must precede local apply or release grants. */
        expectedTarget?: TelegramTarget & {
            threadId: number;
        };
        registrationIncarnation?: string;
        release?: (canRelease: (commit?: (journalBindingKey: string) => void) => boolean, target: TelegramTarget & {
            threadId: number;
        }) => void;
        observeWork?: (oldTarget: TelegramTarget & {
            threadId: number;
        }) => void;
    };
}, ctx: TContext) => Promise<TelegramFollowerLiveRebindTargetObservation>) & {
    /** Capture availability only; asserting current recipient requires canonical released/local-applied ownership. */
    prepareLiveCommandRecipient(input: {
        operationId: string;
        registrationGeneration: string;
        sessionId: string;
        sourceUpdateIds: readonly number[];
        target: TelegramTarget & {
            threadId: number;
        };
    }, ctx: TContext): Pick<TelegramBusFollowerCommandOwner<TContext>, "isCurrent" | "assertRecipientCurrent" | "assertRecipientCurrentBounded"> | undefined;
};
export declare function createTelegramBusFollowerChannelOperationCaller(deps: {
    socketPath: TelegramBusSocketPathSource;
    instanceId: string;
    createRequestId: () => string;
    getAuthSecret?: () => string | undefined;
    getRegistrationGeneration: () => string | undefined;
    capturePublicationRegistration?: TelegramBusFollowerRegistrationState["capturePublicationRegistration"];
    getLocalProtocol?: () => TelegramBusProtocolIdentity | undefined;
    getLeaderProtocol?: () => TelegramBusProtocolIdentity | undefined;
    getNowMs?: () => number;
    timeoutMs?: number;
}): (operation: TelegramBusChannelOperation, localOptions?: {
    assertAuthority?: () => void;
}) => Promise<unknown>;
export declare function createTelegramBusFollowerClientRuntime<TContext, TReactionUpdate, TCallbackQuery, TMessage = unknown>(deps: TelegramBusFollowerClientRuntimeDeps<TMessage>): {
    createRequestId: () => string;
    callApi: TelegramBusFollowerApiCaller;
    channelOperation: (operation: TelegramBusChannelOperation, localOptions?: {
        assertAuthority?: () => void;
    }) => Promise<unknown>;
    captureApiAuthority: (scope?: "registration") => (() => void) | undefined;
    agentMessages: {
        resolveTarget: (selector: TelegramBusAgentTargetSelector) => Promise<TelegramTarget & {
            threadId: number;
        }>;
        routeMessage: (message: TelegramBusAgentMessage) => Promise<void>;
    };
    foreignOwnedUpdateForwarder: {
        forwardCallback: (input: {
            query: TCallbackQuery;
            ownership: TelegramBusForwardOwnership;
            ctx: TContext;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            assertAuthority?: () => void;
        }) => Promise<import("./bus.ts").TelegramBusForeignUpdateSettlement>;
        forwardReaction: (input: {
            reactionUpdate: TReactionUpdate;
            ownership: TelegramBusForwardOwnership;
            ctx: TContext;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            assertAuthority?: () => void;
        }) => Promise<import("./bus.ts").TelegramBusForeignUpdateSettlement>;
        forwardMessage: (input: {
            message: TMessage | TMessage[];
            ownership: TelegramBusForwardOwnership;
            ctx: TContext;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            assertAuthority?: () => void;
        }) => Promise<import("./bus.ts").TelegramBusForeignUpdateSettlement>;
        forwardEditedMessage: (input: {
            message: TMessage;
            ownership: TelegramBusForwardOwnership;
            ctx: TContext;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            assertAuthority?: () => void;
        }) => Promise<import("./bus.ts").TelegramBusForeignUpdateSettlement>;
    };
    queueHandoff: (input: TelegramBusFollowerQueueHandoffOffer, assertRoute?: (socket: string, auth: string | undefined, sender: string, generation: string) => void) => Promise<TelegramQueueHandoffStageResult>;
};
/** Consolidated owners normally omit the endpoint; registration derives it from the active profile. */
export declare function resolveTelegramFollowerLeaderEndpoint(lock: Pick<TelegramLockEntry, "busSocketPath">, profileEndpoint?: () => string): string | undefined;
/** One read-only discovery per exact queued target. Never install a peer in the local registry. */
export declare function createTelegramBusFollowerQueueTargetClient(deps: {
    instanceId: string;
    createRequestId: () => string;
    protocolIdentity: TelegramBusProtocolIdentity;
    registrationState: Pick<TelegramBusFollowerRegistrationState, "capturePublicationRegistration" | "getGeneration" | "getLeaderProtocol" | "getSessionId">;
    getLeaderState: () => TelegramLockState;
    getLeaderSocketPath?: () => string;
    getActiveAuthSecret: () => string | undefined;
    getReadySessionId: () => string | undefined;
    getSessionGeneration: () => number;
}): (target: TelegramTarget, isCurrent: () => boolean) => Promise<{
    recipient: {
        target: {
            chatId: number;
            threadId: number;
        };
        protocol: TelegramBusProtocolIdentity;
        routeProof: string;
        instanceId: string;
        registrationGeneration: string;
        profileKey: string;
        sessionId: string;
        pid: number;
        processBirthId: string;
        sessionGeneration: number;
    };
    assertCurrent: () => void;
    assertRoute(socket: string, auth: string | undefined, sender: string, registered: string): void;
} | undefined>;
export declare function createTelegramBusFollowerQueueHandoffClient(deps: TelegramBusFollowerApiCallerDeps): (input: TelegramBusFollowerQueueHandoffOffer, assertRoute?: (socket: string, auth: string | undefined, sender: string, generation: string) => void) => Promise<TelegramQueueHandoffStageResult>;
/** Private selected text-effect caller; not a guarded ordinary API adapter or follower command admission grant. */
export declare function createTelegramBusFollowerSelectedMenuCaller<TContext>(deps: {
    client: TelegramBusFollowerApiCallerDeps;
    protocolIdentity: TelegramBusProtocolIdentity;
    recipient: {
        getContextAuthority(ctx: TContext): TelegramBusFollowerTargetContext | undefined;
        getJournalBindingKey(ctx: TContext): string | undefined;
        getProcessIdentity(): {
            processId: number;
            processBirthId: string;
        };
        registrationState: Pick<TelegramBusFollowerRegistrationState, "getTarget" | "getSlot" | "getGeneration" | "getLeaderProtocol">;
    };
}): (input: {
    ctx: TContext;
    operationId: string;
    registrationGeneration: string;
    effect: TelegramBusSelectedMenuTextEffect;
    assertAuthority: () => void;
    assertBeforeDelivery?: TelegramBusFollowerCommandOwner<TContext>["assertRecipientCurrentBounded"];
    assertValidatedRecipient?: TelegramBusFollowerCommandOwner<TContext>["assertRecipientCurrentBounded"];
}) => Promise<TelegramBusSelectedMenuDeliveryObservation>;
export type TelegramBusFollowerApiCaller = ((method: string, args: unknown[], localOptions?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<unknown>) & {
    /** Captures one already-ready negotiated native owner; never waits or grants publication/membership. */
    captureAuthority: (scope?: "registration") => (() => void) | undefined;
};
export declare function createTelegramBusFollowerApiCaller(deps: TelegramBusFollowerApiCallerDeps): TelegramBusFollowerApiCaller;
export declare function createTelegramBusFollowerSessionReplacementSuspender(deps: TelegramBusFollowerSessionReplacementSuspenderDeps): (preserveTarget?: boolean) => Promise<void>;
export declare function createTelegramBusFollowerSessionRefreshHook<TContext>(deps: TelegramBusFollowerSessionRefreshHookDeps<TContext>): (ctx: TContext, reloadSessionId?: string) => Promise<void>;
export declare function createTelegramBusFollowerControlState(): TelegramBusFollowerControlState;
export declare function createTelegramBusFollowerRegistrationState(options?: {
    onAvailabilityChanged?: () => void;
    onRegistrationChanged?: () => void;
    localProtocol?: TelegramBusProtocolIdentity;
}): TelegramBusFollowerRegistrationState;
/** Heartbeat-failure recovery that a deliberate local stop halts until the next deliberate registration. */
export type TelegramBusFollowerHeartbeatRecoveryHandler<TContext> = ((error: unknown, ctx: TContext) => Promise<void>) & {
    halt: () => void;
    resume: () => void;
    beginPromotion: (ctx: TContext, binding: TelegramBusFollowerPromotedBinding) => () => void;
};
/** The whole recovery lifecycle state; only `transitionTelegramBusFollowerRecovery` produces a new one. */
export interface TelegramBusFollowerRecoveryState {
    /** Bumped by halt and resume, so a recovery or retry from before an operator stop or connect is inert. */
    readonly epoch: number;
    readonly halted: boolean;
    /** One recovery runs at a time; it belongs to the epoch it started in. */
    readonly recovering: boolean;
    readonly retryId: number | null;
    readonly nextRetryId: number;
}
export type TelegramBusFollowerRecoveryEvent = {
    type: "recoverRequested";
} | {
    type: "recoverySettled";
    epoch: number;
} | {
    type: "retryRequested";
    epoch: number;
} | {
    type: "retryFired";
    retryId: number;
} | {
    type: "halted";
} | {
    type: "resumed";
};
export type TelegramBusFollowerRecoveryEffect = {
    type: "runRecovery";
    epoch: number;
} | {
    type: "armRetry";
    retryId: number;
} | {
    type: "cancelRetry";
    retryId: number;
};
export declare function createTelegramBusFollowerRecoveryState(): TelegramBusFollowerRecoveryState;
/**
 * Pure follower-recovery lifecycle. An operator stop halts it and a connect resumes it, each in a new epoch: work
 * from the old epoch, a recovery still awaiting or a retry still armed, can no longer register or promote.
 */
export declare function transitionTelegramBusFollowerRecovery(state: TelegramBusFollowerRecoveryState, event: TelegramBusFollowerRecoveryEvent): Machine.TelegramMachineStep<TelegramBusFollowerRecoveryState, TelegramBusFollowerRecoveryEffect>;
export declare function createTelegramBusFollowerHeartbeatRecoveryHandler<TContext>(deps: TelegramBusFollowerHeartbeatRecoveryHandlerDeps<TContext>): TelegramBusFollowerHeartbeatRecoveryHandler<TContext>;
export declare function createTelegramBusFollowerRegistrationRuntime<TContext extends {
    cwd?: string;
}>(deps: TelegramBusFollowerRegistrationRuntimeDeps<TContext>): TelegramBusFollowerRegistrationRuntime<TContext>;
export declare function prepareTelegramBusFollowerJournaledUpdateForExecution<TUpdate extends {
    message?: unknown;
} & Record<string, unknown>>(update: TUpdate, prepareForwardedMessage: (message: NonNullable<TUpdate["message"]>, position: "comment" | "forward") => void): TUpdate;
/** Existing Commands/menu assembly preflights the copied input and captures independent recipient/transport owners. */
export interface TelegramBusFollowerCommandOwner<TContext> {
    isCurrent(): boolean;
    assertRecipientCurrent(mode?: "semantic" | "inspect"): void;
    /** The same read-only proof, with bounded waiting only before State entry. Also runs the optional caller assertion within the observed frame. */
    assertRecipientCurrentBounded?(isSourceCurrent: () => boolean, assertObserved?: () => void): void | Promise<void>;
    prepare(readiness: TelegramLiveSourceCompletionReadiness, ctx: TContext, input: TelegramHeldCommandAdmission): TelegramPreparedHeldCommand | undefined;
}
/** One current warm preparation, not a prompt queue or restart recovery record. */
export declare function createTelegramBusFollowerLiveRebindRuntime<TContext>(deps: {
    getAdmission(ctx: TContext): Pick<TelegramUpdateAdmissionLifecycleRuntime<TContext>, "prepareLiveInput" | "getJournalBindingKey"> | undefined;
    applyTarget?: (...args: Parameters<ReturnType<typeof createTelegramBusFollowerLiveRebindTarget<TContext>>>) => ReturnType<ReturnType<typeof createTelegramBusFollowerLiveRebindTarget<TContext>>>;
    observeWork?: (oldTarget: TelegramTarget & {
        threadId: number;
    }, ctx: TContext) => TelegramBusLiveRebindWorkState;
    /** Pure preflight: undefined refuses before hold/append; this port never activates future recipient authority. */
    getCommandOwner?: (input: Readonly<Omit<Extract<TelegramBusEnvelope, {
        kind: "leader.prepareLiveRebind";
    }>, "kind" | "auth" | "requestId" | "sentAtMs">>, ctx: TContext) => TelegramBusFollowerCommandOwner<TContext> | undefined;
}): {
    save(envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.prepareLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean, isAppendAuthorityCurrent?: () => boolean): Promise<TelegramBusLiveRebindSaveObservation>;
    apply(envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.applyLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean): Promise<TelegramBusLiveRebindApplyObservation>;
    settle(envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.settleLiveRebind";
    }>, ctx: TContext, isCurrent: () => boolean): Promise<TelegramBusLiveRebindSettlementObservation | TelegramBusLiveRebindWorkObservation | TelegramBusLiveRebindCommandObservation>;
};
/** Scheduling is not execution permission. Only a fresh durable begin can invoke the handler. */
export type TelegramForwardedInputWake = (handle: (updates: readonly TelegramJournaledUpdate[], sources: readonly TelegramUpdateJournalInputQueueGroupSource[], settlement: Pick<TelegramUnifiedInputJournalView, "queueInputGroup" | "completeInput" | "journalBindingKey"> & {
    settleQueuedInput: (input: Omit<Parameters<TelegramUnifiedInputJournalView["settleQueuedInput"]>[0], "owner">) => ReturnType<TelegramUnifiedInputJournalView["settleQueuedInput"]>;
}) => Promise<void>) => Promise<boolean>;
interface WorkerInputSource {
    lock: Pick<TelegramLockRuntime<TelegramLockContext>, "getStorageScope" | "captureFollowerRegistrationScope">;
    registeredOwner: TelegramLockEntry;
    stateTransaction: TelegramRuntimeStateTransaction;
    journal: Omit<TelegramUnifiedInputJournalViewOptions, "path" | "profileName" | "sourceAccess">;
}
/** Bind an authenticated registration to locally observed State, never to an IPC-supplied path. */
export declare function captureTelegramInputPreparation(getLeader: () => TelegramLockState, endpoint: string, auth: string | undefined, profileKey: string | undefined, prepare: (owner: TelegramLockEntry, key: string) => void): () => void;
/** A displaced Worker loses acquisition authority, not the Pi session's existing queue receipts. */
export declare function createTelegramUnifiedInputRuntime<TContext>(deps: {
    lock: WorkerInputSource["lock"];
    stateTransaction: TelegramRuntimeStateTransaction;
    getOwner: () => TelegramUpdateJournalQueueOwnerIdentity;
    signal: () => void;
    getJournal: () => WorkerInputSource["journal"];
    recordRuntimeEvent?: Parameters<typeof recordTelegramDeadQueueOwnerCleanup>[0];
}): {
    prepare(registeredOwner: TelegramLockEntry, recipientBindingKey: string): void;
    recover(current: () => boolean): Promise<void>;
    resolveBinding: () => (import("./updates.ts").TelegramUpdateAdmissionLifecycleJournalBinding & Pick<import("./journal.ts").TelegramUpdateJournalRuntimeBinding, "acceptHandoffForSettlement">) | undefined;
    getActiveRecoveryKey: () => string | undefined;
    createRecipientResolver(): () => (import("./updates.ts").TelegramUpdateAdmissionLifecycleJournalBinding & Pick<import("./journal.ts").TelegramUpdateJournalRuntimeBinding, "acceptHandoffForSettlement">) | undefined;
    admission: {
        admit(envelope: ({
            kind: "leader.forwardCallback";
            requestId: string;
            recipientInstanceId: string;
            recipientRegistrationGeneration: string;
            delivery: TelegramBusFollowerDeliveryIdentity;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            query: unknown;
            sentAtMs: number;
        } & {
            auth?: string;
        }) | ({
            kind: "leader.forwardReaction";
            requestId: string;
            recipientInstanceId: string;
            recipientRegistrationGeneration: string;
            delivery: TelegramBusFollowerDeliveryIdentity;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            reactionUpdate: unknown;
            sentAtMs: number;
        } & {
            auth?: string;
        }) | ({
            kind: "leader.forwardMessage";
            requestId: string;
            recipientInstanceId: string;
            recipientRegistrationGeneration: string;
            delivery: TelegramBusFollowerDeliveryIdentity;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            message: unknown;
            forwardCommentBatchPosition?: "comment" | "forward";
            sentAtMs: number;
        } & {
            auth?: string;
        }) | ({
            kind: "leader.forwardEditedMessage";
            requestId: string;
            recipientInstanceId: string;
            recipientRegistrationGeneration: string;
            delivery: TelegramBusFollowerDeliveryIdentity;
            preparedSources?: import("./bus.ts").TelegramBusPreparedCommandSource[];
            message: unknown;
            sentAtMs: number;
        } & {
            auth?: string;
        }), ctx: TContext, isCurrent?: (() => boolean) | undefined, recipient?: Omit<TelegramFollowerStartSource, "threadId" | "updateId"> | undefined, observation?: ForwardObservation | undefined): Promise<TelegramBusFollowerDurableAdmissionResult>;
    };
};
interface FollowerAdmissionDeps<TContext> {
    getOwner: () => TelegramUpdateJournalQueueOwnerIdentity;
    signalWorker: (ctx: TContext, wake: TelegramForwardedInputWake) => unknown;
    getNowMs?: () => number;
}
export declare function createTelegramBusFollowerDurableAdmissionRuntime<TContext>(deps: FollowerAdmissionDeps<TContext> & {
    source: WorkerInputSource;
}): TelegramBusFollowerDurableAdmissionPort<TContext>;
export declare function createTelegramBusForwardedUpdateReceiverRuntime<TContext>(deps: TelegramBusForwardedUpdateReceiverRuntimeDeps<TContext>): TelegramBusForwardedUpdateReceiverRuntime;
export {};
