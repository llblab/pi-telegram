/**
 * Telegram bus leader orchestration
 * Zones: multi-instance bus, leader polling/server lifecycle, follower routing
 * Owns leader-only runtime orchestration: follower registration envelopes, follower API proxying,
 * leader activation hot-switching, local bus server startup, and stale follower pruning.
 */
import { type TelegramBusChannelTarget, type TelegramBusChannelOperation, type TelegramBusObservedChannel, type TelegramBusEnvelope, type TelegramBusLeaderQueueHandoffOffer, type TelegramBusFollowerRegistry, type TelegramBusFollowerView, type TelegramBusInstanceRegistration, type TelegramBusProtocolIdentity, type TelegramBusSelectedMenuDelivery, type TelegramBusSocketPathSource } from "./bus.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import type { TelegramAttachmentSource } from "./media.ts";
import * as Sync from "./sync.ts";
import type { TelegramAutomaticStartup } from "./polling.ts";
import { type TelegramTarget } from "./target.ts";
import { type TelegramApiCallOptions, type TelegramBridgeApiRuntime } from "./telegram-api.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Threads from "./threads.ts";
import { type TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
import { type TelegramWorkspaceCapacityRunner, type TelegramWorkspaceOperationRunner, type TelegramWorkspaceSlotRotationPorts, type TelegramWorkspaceProtectionObserver } from "./workspace-retirement.ts";
export declare const TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS = 24000;
export type TelegramBusWorkspaceAdmissionRunner = TelegramWorkspaceOperationRunner;
export interface TelegramBusLeaderRuntime<TContext> {
    runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
    captureWorkspaceExternalProtection?: (binding: Threads.TelegramWorkspaceThreadBinding) => Threads.TelegramWorkspaceExternalProtectionEvidence;
    reconcileThreadDisplay?: () => Promise<{
        changed: number;
    }>;
    setThreadDisplayMode?: (mode: TelegramThreadDisplayMode) => Promise<void>;
    renameLeaderThread?: (threadName: string, expectedTarget?: Threads.TelegramTopicTargetRecord["target"], assertRecipientAuthority?: () => void) => Promise<Threads.TelegramTopicTargetRecord>;
    startPolling: (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true) => Promise<void>;
    stopPolling: () => Promise<void>;
}
export interface TelegramBusFollowerLifecycleAnnouncement {
    target: TelegramTarget & {
        threadId: number;
    };
    text: string;
    parseMode: "HTML";
}
type TelegramConnectedNoticePublisher = (instanceId: string, notice: TelegramBusFollowerLifecycleAnnouncement, options?: TelegramApiCallOptions) => Promise<void>;
export interface TelegramConnectedNoticeDeferralInput {
    instanceId: string;
    notice: TelegramBusFollowerLifecycleAnnouncement;
    registrationGeneration?: string;
    profileKey?: string;
    slot?: string;
    bindingKey?: string;
    /** Only a fresh rate-limited notice supplies this; adopting an existing deferral keeps its deadline. */
    retryAfterMs?: number;
}
export interface TelegramBusLeaderTargetProvisionerDeps<TContext> extends Pick<TelegramBusFollowerTargetProvisionerDeps, "getLiveFollowers" | "isFollowerProcessAlive"> {
    getAllowedUserId: () => number | undefined;
    instanceId: string;
    getCwd?: (ctx: TContext) => string | undefined;
    getSessionId?: (ctx: TContext) => string | undefined;
    getTelegramProfile?: () => string | undefined;
    shouldForceFreshUnnamed?: () => boolean;
    getRequestedThreadName?: () => string | undefined;
    publishConnectedNotice?: TelegramConnectedNoticePublisher;
    resolveInitialWorkspaceDisplayTitle?: (binding: Threads.TelegramWorkspaceDisplayBinding) => string | undefined;
    topicTargetStore: Threads.TelegramTopicTargetStore;
    callApi: <TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) => Promise<TResponse>;
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getThreadReconciliationMachineState?: () => ThreadReconciler.ThreadReconciliationMachineState | undefined;
    recordThreadReconciliationPlan?: (plan: ThreadReconciler.ThreadReconciliationPlan) => void;
    getSyncState: () => Sync.TelegramSyncState;
    setSyncState: (state: Sync.TelegramSyncState) => void;
    setLeaderTarget: (input: {
        target: TelegramTarget;
        slot?: string;
        threadName?: string;
    }) => void;
    onProvisioningStart?: () => void;
    onProvisioningEnd?: () => void;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    getNowMs?: () => number;
}
type ScheduleFollowerReconciliation = (assertPublished?: () => void) => void;
interface FollowerProvisionAuthority {
    assertIssuable?: () => void;
    assertPending: () => void;
    afterPublication: (schedule: ScheduleFollowerReconciliation) => void;
}
export interface TelegramBusFollowerTargetProvisionerDeps extends Pick<Threads.TelegramTopicTargetProvisionerDeps, "issueWorkspaceProvision"> {
    getAllowedUserId: () => number | undefined;
    getLiveFollowers?: () => readonly TelegramBusFollowerView[];
    isFollowerProcessAlive?: (pid: number) => boolean;
    publishConnectedNotice?: TelegramConnectedNoticePublisher;
    deferConnectedNotice?: (input: TelegramConnectedNoticeDeferralInput) => void;
    isConnectedNoticeDeferred?: (target: TelegramTarget) => boolean;
    topicTargetStore: Threads.TelegramTopicTargetStore;
    callApi: <TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) => Promise<TResponse>;
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getSyncState: () => Sync.TelegramSyncState;
    setSyncState: (state: Sync.TelegramSyncState) => void;
    onProvisioningStart?: () => void;
    onProvisioningEnd?: () => void;
    resolveInitialWorkspaceDisplayTitle?: (binding: Threads.TelegramWorkspaceDisplayBinding) => string | undefined;
    runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
    getNowMs?: () => number;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramBusFollowerDisconnectHandlerDeps {
    topicTargetStore: Pick<Threads.TelegramTopicTargetStore, "list" | "markStaleByTarget" | "persist" | "upsertPendingCleanup" | "removePendingCleanup">;
    callApi: <TResponse>(method: string, body: Record<string, unknown>) => Promise<TResponse>;
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getSyncState: () => Sync.TelegramSyncState;
    setSyncState: (state: Sync.TelegramSyncState) => void;
    getNowMs?: () => number;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramBusLeaderApiProxyDeps {
    call: (method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) => Promise<unknown>;
    callMultipart: (method: string, fields: Record<string, string>, fieldName: string, filePath: string, fileName: string, options?: TelegramApiCallOptions) => Promise<unknown>;
    downloadFile: (fileId: string, suggestedName: string, source?: TelegramAttachmentSource) => Promise<unknown>;
    recoverStaleTargetError?: (apiBody: unknown, error: unknown) => Promise<unknown> | unknown;
}
export interface TelegramBusLeaderRuntimeAssemblyDeps<TContext> extends Pick<Threads.TelegramTopicTargetProvisionerDeps, "issueWorkspaceProvision"> {
    getThreadDisplayMode?: () => TelegramThreadDisplayMode;
    persistThreadDisplayMode?: (mode: TelegramThreadDisplayMode, isCurrent: () => boolean) => Promise<void>;
    onThreadDisplayChanged?: () => void;
    runtime: Omit<TelegramBusLeaderRuntimeDeps<TContext>, "leaderInstanceId" | "callApi" | "onFollowerDisconnected" | "onFollowerConfirmedDead" | "onFollowerConfirmedDeadPreserved" | "getTelegramProfile" | "getAllowedUserId" | "provisionFollowerTarget" | "commitFollowerRegistration" | "provisionLeaderTarget" | "recordRuntimeEvent">;
    getAllowedUserId: () => number | undefined;
    instanceId: string;
    getCwd?: (ctx: TContext) => string | undefined;
    getSessionId?: (ctx: TContext) => string | undefined;
    getSessionGeneration?: () => number;
    getTelegramProfile?: () => string | undefined;
    shouldForceFreshUnnamed?: () => boolean;
    getRequestedThreadName?: () => string | undefined;
    topicTargetStore: Threads.TelegramTopicTargetStore;
    callApi: TelegramBusLeaderTargetProvisionerDeps<TContext>["callApi"];
    callMultipart: TelegramBusLeaderApiProxyDeps["callMultipart"];
    downloadFile: TelegramBusLeaderApiProxyDeps["downloadFile"];
    recoverStaleTargetError?: TelegramBusLeaderApiProxyDeps["recoverStaleTargetError"];
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getThreadReconciliationMachineState?: TelegramBusLeaderTargetProvisionerDeps<TContext>["getThreadReconciliationMachineState"];
    recordThreadReconciliationPlan?: TelegramBusLeaderTargetProvisionerDeps<TContext>["recordThreadReconciliationPlan"];
    getSyncState: () => Sync.TelegramSyncState;
    setSyncState: (state: Sync.TelegramSyncState) => void;
    setLeaderTarget: TelegramBusLeaderTargetProvisionerDeps<TContext>["setLeaderTarget"];
    onProvisioningStart?: () => void;
    onProvisioningEnd?: () => void;
    recordRuntimeEvent: NonNullable<TelegramBusLeaderRuntimeDeps<TContext>["recordRuntimeEvent"]>;
    captureWorkspaceExternalProtection?: TelegramWorkspaceProtectionObserver["capture"];
    getWorkspaceAdmission?: () => Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission"> | undefined;
    runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
    workspaceRotation?: TelegramWorkspaceSlotRotationPorts;
    /** Shared Worker hosts all clients and supplies its own target provisioning ports. */
    followerRegistrationPorts?: Pick<TelegramBusLeaderEnvelopeHandlerDeps, "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission">;
    /** Worker launch already owns transport polling and does not provision a separate leader session. */
    provisionLeaderTarget?: TelegramBusLeaderRuntimeDeps<TContext>["provisionLeaderTarget"];
    /** Shared transport mode observation, independent from a Pi-local leader bot-state projection. */
    getThreadCapability?: () => boolean | undefined;
    /** Checks transport authorization before default follower registration can provision or publish. */
    assertFollowerRegistration?: () => void;
}
export type TelegramBusFollowerSessionReplacementOperation = (follower: TelegramBusFollowerView, intent: Threads.TelegramSessionReplacementIntent, isCurrent: () => boolean) => Promise<boolean>;
export declare function createTelegramBusFollowerSessionReplacementAuthority(deps: {
    store: Pick<Threads.TelegramTopicTargetStore, "load" | "getWorkspaceBindingByTarget" | "getSessionReplacementIntent" | "commitSessionReplacementIntent" | "removeSessionReplacementIntent">;
    getTelegramProfile?: () => string | undefined;
    getNowMs?: () => number;
    ttlMs?: number;
    getClassicHost?: () => {
        instanceId: string;
        chatId: number | undefined;
    } | undefined;
}): {
    publish: TelegramBusFollowerSessionReplacementOperation;
    cancel: TelegramBusFollowerSessionReplacementOperation;
    settle: TelegramBusFollowerSessionReplacementOperation;
};
export interface TelegramBusFollowerConnectionRevocationRegistration {
    instanceId: string;
    registrationGeneration: string;
    registrationIncarnation: string;
}
export interface TelegramBusFollowerConnectionRevocationSubject {
    operationId: string;
    leaderEpoch: number | string;
    record: Threads.TelegramTopicTargetRecord;
    binding: Threads.TelegramWorkspaceThreadBinding;
    target: TelegramTarget & {
        threadId: number;
    };
    slot: string;
    registration: TelegramBusFollowerConnectionRevocationRegistration;
}
export interface TelegramBusFollowerConnectionRevocationInput {
    operationId: string;
    leaderEpoch: number | string;
    /** Exact preselected active nonleader record. */
    record: Threads.TelegramTopicTargetRecord;
    /** Exact preselected active Workspace binding for that record target. */
    binding: Threads.TelegramWorkspaceThreadBinding;
    /** Exact current registry registration; a replacement generation is never revoked. */
    registration: TelegramBusFollowerConnectionRevocationRegistration;
    /** Effective activity timestamp used by the pressure selector. */
    selectedActivityMs?: number;
    /** True only while the caller still owns the exact gate, admission and request scope. */
    isCurrent: () => boolean;
}
export type TelegramBusFollowerConnectionRevocationRefusal = "invalid-request" | "leader-excluded" | "authority-changed" | "state-changed" | "activity-changed" | "registration-changed" | "reader-incompatible" | "work-not-proven-clear" | "publication-refused";
export type TelegramBusFollowerConnectionRevocationResult = {
    kind: "revoked";
    operationId: string;
    instanceId: string;
    bindingKey: string;
    target: TelegramTarget & {
        threadId: number;
    };
    slot: string;
} | {
    kind: "refused";
    reason: TelegramBusFollowerConnectionRevocationRefusal;
};
type TelegramBusPrunedFollowerObservation = {
    follower: TelegramBusFollowerView;
    isCurrent: () => boolean;
    release: () => void;
};
export interface TelegramBusFollowerConnectionRevocationDeps {
    /** Current leader session instance, excluded by role from connection revocation. */
    leaderInstanceId: string;
    protocolIdentity: TelegramBusProtocolIdentity;
    followerRegistry: TelegramBusFollowerRegistry;
    topicTargetStore: Threads.TelegramTopicTargetStore;
    getCurrentLeaderEpoch: () => number | string | undefined;
    /** Exact, non-routing observation from this leader's prune lifetime. */
    prunedRegistration: TelegramBusPrunedFollowerObservation;
    /**
     * Required independent proof that the exact binding has no accepted, queued,
     * retained or in-flight work. Only literal true permits revocation; silence,
     * heartbeat, elapsed time and unknown outcomes are not proof.
     */
    proveClearWork: (subject: TelegramBusFollowerConnectionRevocationSubject, revokedWriter?: Threads.TelegramWorkspaceRevokedWriter) => boolean;
}
/**
 * Leader-owned unilateral central revocation for one preselected nonleader active
 * record and binding. The caller holds its shared gate/admission; this function
 * rechecks exact scope and publishes only the eviction marker + owner detach
 * before revoking the exact registry generation. It performs no follower IPC,
 * requires no victim ACK and never deletes a Telegram Thread.
 */
export declare function revokeTelegramBusFollowerConnection(deps: TelegramBusFollowerConnectionRevocationDeps, request: TelegramBusFollowerConnectionRevocationInput): Promise<TelegramBusFollowerConnectionRevocationResult>;
export declare function createTelegramBusLeaderRuntimeAssembly<TContext>(deps: TelegramBusLeaderRuntimeAssemblyDeps<TContext>): TelegramBusLeaderRuntime<TContext> & {
    renameLeaderThread: NonNullable<TelegramBusLeaderRuntime<TContext>["renameLeaderThread"]>;
    renameLeaderThreadAdmitted: (threadName: string, expectedTarget?: Threads.TelegramTopicTargetRecord["target"], assertRecipientAuthority?: () => void) => Promise<Threads.TelegramTopicTargetRecord>;
    resetLeaderThreadName: (expectedTarget: Threads.TelegramTopicTargetRecord["target"], assertRecipientAuthority?: () => void) => Promise<{
        threadName: string;
    }>;
};
export interface TelegramBusFollowerMessageOwnershipRecord {
    follower: TelegramBusFollowerView;
    chatId: number;
    messageId: number;
    target?: TelegramTarget;
}
export type TelegramBusFollowerMessageOwnershipRecorder = (record: TelegramBusFollowerMessageOwnershipRecord) => void;
export type TelegramBusFollowerRegistrationCommitter = (input: {
    registration: TelegramBusInstanceRegistration;
    target?: TelegramTarget;
    slot?: string;
}, publish: () => void, assertCurrent?: () => void) => Promise<void> | void;
export declare function createTelegramBusInitialWorkspaceDisplayTitleResolver(input: {
    store: Pick<Threads.TelegramTopicTargetStore, "listWorkspaceBindings">;
    getMode: () => TelegramThreadDisplayMode;
    captureLiveBindingKeys: (bindings: readonly Threads.TelegramWorkspaceThreadBinding[]) => ReadonlySet<string>;
}): NonNullable<TelegramBusFollowerTargetProvisionerDeps["resolveInitialWorkspaceDisplayTitle"]>;
export declare function createTelegramBusWorkspaceReaderCapabilityResolver(store: Pick<Threads.TelegramTopicTargetStore, "getWorkspaceReaderRequirements">): () => ("workspace-binding-eviction-reader-v1" | "workspace-slot-journal-retirement-v1" | "live-rebind-pre-dispatch-reader-v2" | "workspace-orphan-intent-reader-v1" | "workspace-orphan-intent-reader-v2")[];
/** Shared registration owner: durable admission, target provisioning and publication before the registry ACK. */
export declare function createTelegramBusWorkspaceRegistrationPorts(deps: TelegramBusFollowerTargetProvisionerDeps & {
    getWorkspaceAdmission?: TelegramBusLeaderRuntimeAssemblyDeps<unknown>["getWorkspaceAdmission"];
    runWorkspaceOperation: TelegramBusWorkspaceAdmissionRunner;
}): Pick<TelegramBusLeaderEnvelopeHandlerDeps, "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission">;
export interface TelegramBusLeaderRuntimeDeps<TContext> extends Omit<TelegramBusLeaderEnvelopeHandlerDeps, "runFollowerMutation"> {
    socketPath: TelegramBusSocketPathSource;
    commitEndpointPublication?: (commit: () => void) => boolean | Promise<boolean>;
    /** Worker epoch and readiness gate, also applied to previously recorded replies. */
    canServe?: () => boolean;
    drainRequestsOnStop?: boolean;
    startPolling: (ctx: TContext) => void | Promise<void>;
    stopPolling: () => void | Promise<void>;
    provisionLeaderTarget?: (ctx: TContext, automaticStartup: TelegramAutomaticStartup | undefined, explicitReconnect: true | undefined, isStarting: () => boolean) => Promise<void> | void;
    followerPruneIntervalMs?: number;
    /** Leader housekeeping after each current prune pass; throttling is the callee's concern. */
    afterFollowerPrune?: () => void;
    followerStaleAfterMs?: number;
    isFollowerProcessAlive?: (pid: number) => boolean;
    shouldCleanupConfirmedDeadFollower?: () => Promise<boolean> | boolean;
    onFollowerConfirmedDead?: (follower: TelegramBusFollowerView, isDetached: () => boolean) => Promise<void> | void;
    /** True settles this observation; false needs fresh proof before another attempt. */
    onFollowerConfirmedDeadPreserved?: (follower: TelegramBusFollowerView, isDetached: () => boolean, operationId: string) => Promise<boolean> | boolean;
}
export declare function createTelegramBusInstanceLifecycleAnnouncement(input: {
    target: TelegramTarget & {
        threadId: number;
    };
    threadName?: string;
    slot?: string;
    state: "connected";
}): TelegramBusFollowerLifecycleAnnouncement;
export declare function createTelegramConnectedNoticeRuntime(deps: Pick<TelegramBusLeaderRuntimeAssemblyDeps<unknown>, "topicTargetStore" | "callApi" | "recordRuntimeEvent" | "getCurrentLeaderEpoch" | "getTelegramProfile" | "getAllowedUserId"> & {
    followerRegistry?: TelegramBusFollowerRegistry;
}): {
    publish(instanceId: string, notice: TelegramBusFollowerLifecycleAnnouncement, options?: TelegramApiCallOptions): Promise<void>;
    defer(input: TelegramConnectedNoticeDeferralInput): void;
    isDeferred(target: TelegramTarget): boolean;
    refresh: (instanceId: string) => void;
    clear: () => void;
};
export declare function createTelegramBusFollowerTargetProvisioner(deps: TelegramBusFollowerTargetProvisionerDeps): (registration: TelegramBusInstanceRegistration, options?: {
    existingWorkspaceBindingOnly?: boolean;
    recoverConnection?: boolean;
    explicitReconnect?: boolean;
}, authority?: FollowerProvisionAuthority) => Promise<(TelegramTarget & {
    slot?: string;
    threadName?: string;
}) | undefined>;
export declare function createTelegramBusFollowerDisconnectHandler(deps: TelegramBusFollowerDisconnectHandlerDeps): (follower: TelegramBusFollowerView, assertCurrent?: () => void) => Promise<void>;
export declare function createTelegramBusFollowerConfirmedDeadHandler(deps: TelegramBusFollowerDisconnectHandlerDeps): (follower: TelegramBusFollowerView, assertCurrent?: () => void) => Promise<void>;
export declare function createTelegramBusLeaderTargetProvisioner<TContext>(deps: TelegramBusLeaderTargetProvisionerDeps<TContext>): (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true, assertCurrent?: () => void) => Promise<void>;
export declare function createTelegramBusLeaderApiProxy(deps: TelegramBusLeaderApiProxyDeps): (method: string, args: unknown[]) => Promise<unknown>;
type TelegramBusFollowerMutationRunner = <T>(follower: {
    instanceId: string;
    profileKey?: string;
}, operation: () => Promise<T>) => Promise<T>;
/** One delegated text effect through existing Workspace/API owners; no closure transport, ordinary proxy or replay loop. */
export declare function createTelegramBusSelectedMenuDeliveryHandler(deps: {
    followerRegistry: TelegramBusFollowerRegistry;
    protocolIdentity: TelegramBusProtocolIdentity;
    recordRuntimeEvent?: TelegramBusLeaderRuntimeDeps<unknown>["recordRuntimeEvent"];
    workspace: {
        /** Exact active bot/profile namespace, independently captured by the leader; never follower-supplied. */
        getScopeKey(): string | undefined;
        captureAuthority(): Threads.TelegramWorkspaceRestoreAuthority | undefined;
        getStore(): Threads.TelegramWorkspaceRestore | undefined;
        threadStore: Pick<Threads.TelegramTopicTargetStore, "observeWorkspaceSnapshot" | "observeBoundedWorkspaceSnapshot" | "withWorkspaceLiveRebindSnapshot">;
        getJournalBindingKey(follower: TelegramBusFollowerView): string | undefined;
        run: TelegramBusWorkspaceAdmissionRunner;
    };
    api: {
        runtime: Pick<TelegramBridgeApiRuntime, "call">;
        authorize(input: {
            follower: TelegramBusFollowerView;
            method: string;
            args: unknown[];
        }): boolean;
        /** Synchronous publication acceptance through the existing ownership owner, never delivery/cleanup permission. */
        record(record: TelegramBusFollowerMessageOwnershipRecord, assertCurrent: () => void): boolean;
    };
}): (input: TelegramBusSelectedMenuDelivery, isCallerCurrent: () => boolean) => Promise<TelegramBusEnvelope>;
export interface TelegramBusWorkerHost {
    instanceId: string;
    pid: number;
    processBirthId: string;
    sessionId: string;
    sessionGeneration: number;
    bindingKey: string;
}
export declare function matchesTelegramBusWorkerHost(follower: TelegramBusFollowerView, host: TelegramBusWorkerHost): boolean;
export interface TelegramBusChannelAuthoringDeps {
    hostClient: TelegramBusWorkerHost;
    authorizeAndObserveChannel(input: {
        channel: TelegramBusChannelTarget;
        expectedChannelId?: number;
    }): Promise<TelegramBusObservedChannel>;
    authorizeChannelMutation(input: Extract<TelegramBusChannelOperation, {
        kind: "editText" | "editCaption" | "delete";
    }>): Promise<{
        channelId: number;
        messageId: number;
        text?: string;
        caption?: string;
        requestedChannel?: TelegramBusChannelTarget;
    }>;
    sendText(input: {
        channel: number;
        requestedChannel?: TelegramBusChannelTarget;
        markdown: string;
        replyMarkup?: Record<string, unknown>;
    }): Promise<unknown>;
    sendMedia(input: {
        channel: number;
        requestedChannel?: TelegramBusChannelTarget;
        mediaKind: "photo" | "video";
        fileName: string;
        mediaPath: string;
        caption: string;
        replyMarkup?: Record<string, unknown>;
    }): Promise<unknown>;
    editText(input: {
        channelId: number;
        requestedChannel?: TelegramBusChannelTarget;
        messageId: number;
        text: string;
    }): Promise<unknown>;
    editCaption(input: {
        channelId: number;
        requestedChannel?: TelegramBusChannelTarget;
        messageId: number;
        caption: string;
    }): Promise<unknown>;
    deleteMessage(input: {
        channelId: number;
        requestedChannel?: TelegramBusChannelTarget;
        messageId: number;
    }): Promise<unknown>;
}
export interface TelegramBusLeaderEnvelopeHandlerDeps {
    /** The registered host is a recipient, not a successor to its own Worker. */
    leaderInstanceId?: string;
    /** Ordinary locally guarded API wire authority only; not remote question membership. */
    captureApiTransport?: () => (() => boolean) | undefined;
    captureArtifactTransport?: () => (() => boolean) | undefined;
    artifactApi?: Pick<TelegramBridgeApiRuntime, "callArtifactBytes" | "reserveArtifact">;
    artifactMaxBytes?: number;
    followerRegistry: TelegramBusFollowerRegistry;
    /** Narrow elected-host channel authoring port; absent on peers with no Worker API transport. */
    channelAuthoring?: TelegramBusChannelAuthoringDeps;
    callGroupDelivery?: (method: string, body: Record<string, unknown>, options: TelegramApiCallOptions) => Promise<unknown>;
    queryGroupHistory?: (body: Record<string, unknown>) => unknown;
    observeSharedResult?: (method: string, body: Record<string, unknown>, result: unknown) => void;
    authSecret?: string;
    /** Only a negative probe reply is available to other instances of a Classic election. */
    classicElectionSecret?: string;
    protocolIdentity: TelegramBusProtocolIdentity;
    getNowMs?: () => number;
    timeoutMs?: number;
    selectedMenuDelivery?: ReturnType<typeof createTelegramBusSelectedMenuDeliveryHandler>;
    callApi?: (method: string, args: unknown[]) => Promise<unknown> | unknown;
    authorizeFollowerApiCall?: (input: {
        follower: TelegramBusFollowerView;
        method: string;
        args: unknown[];
    }) => boolean;
    recordFollowerMessageOwnership?: TelegramBusFollowerMessageOwnershipRecorder;
    captureInputPublication?: (follower: TelegramBusFollowerView, target: TelegramTarget) => (messageId: number) => void;
    getTextInputReceiverBotId?: (follower: Readonly<TelegramBusFollowerView>, target: Readonly<TelegramTarget>) => number | undefined;
    resolveAgentTarget?: (follower: TelegramBusFollowerView, selector: Extract<TelegramBusEnvelope, {
        kind: "follower.resolveAgentTarget";
    }>["selector"]) => Promise<TelegramTarget | undefined> | TelegramTarget | undefined;
    routeAgentMessage?: (follower: TelegramBusFollowerView, message: Extract<TelegramBusEnvelope, {
        kind: "follower.routeAgentMessage";
    }>["message"]) => Promise<void> | void;
    captureHandoffTransport?: () => (() => boolean) | undefined;
    verifyHandoffSource?: (donor: TelegramBusFollowerView, recipient: TelegramBusFollowerView, offer: TelegramBusLeaderQueueHandoffOffer) => boolean;
    routeQueueHandoff?: (follower: TelegramBusFollowerView, envelope: Extract<TelegramBusEnvelope, {
        kind: "follower.offerQueueHandoff";
    }>) => Promise<unknown> | unknown;
    provisionFollowerTarget?: (registration: TelegramBusInstanceRegistration, options?: {
        existingWorkspaceBindingOnly?: boolean;
        recoverConnection?: boolean;
        explicitReconnect?: boolean;
    }, authority?: FollowerProvisionAuthority) => Promise<(TelegramTarget & {
        slot?: string;
        threadName?: string;
    }) | undefined> | (TelegramTarget & {
        slot?: string;
        threadName?: string;
    }) | undefined;
    commitFollowerRegistration?: TelegramBusFollowerRegistrationCommitter;
    onFollowerDisconnected?: (follower: TelegramBusFollowerView) => Promise<void> | void;
    renameFollowerThread?: (follower: TelegramBusFollowerView, threadName: string) => Promise<{
        threadName: string;
    }> | {
        threadName: string;
    };
    resetFollowerThreadName?: (follower: TelegramBusFollowerView) => Promise<{
        threadName: string;
    }> | {
        threadName: string;
    };
    publishFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
    cancelFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
    settleFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
    getFollowerDisplayTitle?: (follower: TelegramBusFollowerView) => string | undefined;
    /** The leader's own Thread capability, relayed on heartbeats so followers need not probe Telegram themselves. */
    getThreadCapability?: () => boolean | undefined;
    onFollowerRegistered?: () => void;
    onFollowerHeartbeat?: (follower: TelegramBusFollowerView) => void;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    applyThreadDisplayMode?: (mode: TelegramThreadDisplayMode, isCurrent: () => boolean) => Promise<void>;
    getThreadDisplayMode?: () => TelegramThreadDisplayMode;
    /** Fresh state-derived codec requirements, rechecked before provisioning and registration publication. */
    getRequiredWorkspaceReaderCapabilities?: () => readonly string[];
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getSessionGeneration?: () => number;
    getTelegramProfile?: () => string | undefined;
    getAllowedUserId?: () => number | undefined;
    runFollowerMutation?: TelegramBusFollowerMutationRunner;
    runWorkspaceAdmission?: TelegramBusWorkspaceAdmissionRunner;
    runWithWorkspaceCapacity?: TelegramWorkspaceCapacityRunner;
}
export declare function createTelegramBusArtifactAuthorityCapture(deps: TelegramBusLeaderEnvelopeHandlerDeps): (envelope: Extract<TelegramBusEnvelope, {
    kind: "follower.callApi";
}>) => (() => boolean) | undefined;
export declare function createTelegramBusLeaderEnvelopeHandler(deps: TelegramBusLeaderEnvelopeHandlerDeps): (envelope: TelegramBusEnvelope) => Promise<TelegramBusEnvelope> | TelegramBusEnvelope;
export declare function createTelegramBusLeaderRuntime<TContext>(deps: TelegramBusLeaderRuntimeDeps<TContext>): TelegramBusLeaderRuntime<TContext> & {
    getPrunedFollower: (instanceId: string) => TelegramBusPrunedFollowerObservation | undefined;
    canDetachColdOwners: () => boolean;
};
export {};
