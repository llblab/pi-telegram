/**
 * Telegram multi-instance bus protocol and IPC helpers
 * Zones: multi-instance bus, local IPC contract, live instance routing
 * Owns serializable bus envelopes, socket/auth helpers, local IPC client/server primitives,
 * cross-instance forwarding helpers, and the live follower registry model.
 */
import { type TelegramBusTransportEventRecorder, type TelegramBusTransportRetryPolicy } from "./bus-transport.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import { type TelegramLockEntry, type TelegramLockState } from "./locks.ts";
import type { TelegramFollowerReadiness } from "./polling.ts";
import { type TelegramQueueHandoffPayload } from "./queue.ts";
import { type TelegramTarget } from "./target.ts";
import { type TelegramSessionReplacementIntent } from "./threads.ts";
interface TelegramBusProcessRuntime {
    instanceId: string;
    processId: number;
    processBirthId: string;
    manualFollowerOwnerId: string;
    getLeaderSocketPath: () => string;
    getFollowerSocketPath: () => string;
}
export declare function createCurrentTelegramBusProcessRuntime(input: {
    getActiveProfileName: () => string | undefined;
    pid?: number;
    parentPid?: number;
}): TelegramBusProcessRuntime;
export declare function createTelegramBusAuthSecret(): string;
export declare const TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT = "unified-input-0.75.0";
export declare const TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION: "durable-follower-admission-v3";
export declare const TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF: "queue-handoff-v2";
/** Read only a prior positive result from the live recipient's bounded IPC ledger. */
export declare const TELEGRAM_BUS_CAPABILITY_QUEUE_ACK: "queue-ack-0.75.0";
/** Private exact-target lookup, independent of the ability to accept an offer. */
export declare const TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET: "queue-target-v1";
/** Unspent Steer lane codec; independent from baseline receipt handoff support. */
export declare const TELEGRAM_BUS_CAPABILITY_QUEUE_STEER: "queue-steer-v1";
export declare const TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY: "explicit-connect-recovery-v1";
/** Optional demand-driven live connection eviction contract; unadvertised until every participant is wired. */
export declare const TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION: "live-connection-eviction-v1";
/** Shared Workspace readers understand the retained non-destructive binding-eviction marker; no write or live eviction grant. */
export declare const TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER: "workspace-binding-eviction-reader-v1";
export declare const TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT: "workspace-slot-journal-retirement-v1";
export declare const TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME: "workspace-thread-rename-v1";
export declare const TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE: "thread-display-mode-v1";
export declare const TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT: "directory-display-format-v1";
export declare function getTelegramBusDisplayModeCapability(mode: TelegramThreadDisplayMode): "thread-display-mode-v1" | "directory-display-format-v1";
export declare const TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT: "workspace-follower-auto-connect-v1";
export declare const TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT: "session-replacement-intent-0.75.0";
/** Shared Workspace readers understand independent pre-dispatch input/cleanup state. */
export declare const TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND: "live-rebind-pre-dispatch-reader-v2";
/** Shared Workspace decoder understands non-creating, unissued cancelled-orphan intents; no execution/deletion grant. */
export declare const TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER: "workspace-orphan-intent-reader-v1";
/** Adds the irreversible issued marker and its original-scope/current-executor codec; independent of execution authority. */
export declare const TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER: "workspace-orphan-intent-reader-v2";
export declare const TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION: "live-rebind-pre-dispatch-v1";
export declare const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE: "live-thread-rebind-save-v1";
export declare const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY: "live-thread-rebind-apply-v1";
export declare const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE: "live-thread-rebind-settle-v2";
/** Restricted recipient text/menu delivery; negotiated identity and captured effect authority remain required. */
export declare const TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY: "selected-menu-delivery-v1";
/** Versioned held-command set; syntax is shared, while the captured recipient Commands registry owns supported plans. */
export declare const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET: "live-thread-rebind-command-set-v1";
/** Every live rebinding needs the save/apply/settle trio; held command selections additionally need these two. */
export declare const TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES: readonly ["live-thread-rebind-save-v1", "live-thread-rebind-apply-v1", "live-thread-rebind-settle-v2"];
export declare const TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES: readonly ["live-thread-rebind-command-set-v1", "selected-menu-delivery-v1"];
/** Start/help are restricted menu aliases, negotiated separately from the original held-command set. */
export declare const TELEGRAM_BUS_CAPABILITY_HELD_MENU_ALIASES: "held-menu-aliases-v1";
export declare function getTelegramBusHeldCommandCapabilities(name: string): readonly string[];
/** Ordinary guarded call authority only; neither question membership nor Input receiver readiness. */
export declare const TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY: "guarded-api-authority-v1";
/** Existing registry incarnation, acknowledged independently of Artifact and matched by guarded API calls. */
export declare const TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY: "api-registration-authority-v1";
export declare const TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT: "artifact-document-v1";
/** Narrow configured channel authoring from the exact elected host registration. */
export declare const TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING: "channel-authoring-v1";
/** Only contracts implemented at both production roots. Role-specific ports stay
 * at their own root; this list never establishes a peer's support. */
export declare const TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES: readonly string[];
export interface TelegramBusSelectedCommandInput {
    name: string;
    target: TelegramTarget & {
        threadId: number;
    };
}
export type TelegramBusSelectedMenuTextEffect = {
    text: string;
    parseMode?: "HTML";
    replyMarkup?: {
        inline_keyboard: {
            text: string;
            callback_data: string;
        }[][];
    };
} & ({
    kind: "send-text";
    replyToMessageId?: number;
} | {
    kind: "edit-text";
    messageId: number;
});
/** Serializable identity/effect description, never a process-local callback or standalone delivery grant. */
export interface TelegramBusSelectedMenuDelivery {
    kind: "follower.deliverSelectedMenu";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    operationId: string;
    recipient: {
        sessionId: string;
        sessionGeneration: number;
        processId: number;
        processBirthId: string;
        profileKey: string;
        journalBindingKey: string;
        target: TelegramTarget & {
            threadId: number;
        };
    };
    executor: {
        instanceId: string;
        leaderEpoch: string;
    };
    operatorUserId: number;
    effect: TelegramBusSelectedMenuTextEffect;
    sentAtMs: number;
}
export interface TelegramBusSelectedMenuDeliveryObservation {
    operationId: string;
    recipient: TelegramBusSelectedMenuDelivery["recipient"];
    registrationGeneration: string;
    effect: TelegramBusSelectedMenuTextEffect["kind"];
    messageId: number;
}
/** Closed wire projection of prepared recipient source; independent of journal implementation and never a removal grant. */
export interface TelegramBusPreparedCommandSource {
    journalBindingKey: string;
    updateId: number;
    sourceSha256: string;
}
export interface TelegramBusLiveRebindSaveObservation {
    operationId: string;
    recipient: {
        instanceId: string;
        sessionId: string;
        generation: string;
        bindingKey: string;
    };
    sourceUpdateIds: number[];
    selectedCommand?: TelegramBusSelectedCommandInput;
    preparedSource?: TelegramBusPreparedCommandSource;
    status: "saved";
}
/** Read-only warm observation; semantic completion and exact source ACK are distinct from detached delivery. */
export interface TelegramBusLiveRebindCommandObservation extends Omit<TelegramBusLiveRebindSaveObservation, "status" | "preparedSource" | "selectedCommand"> {
    status: "command-observed";
    selectedCommand: TelegramBusSelectedCommandInput;
    preparedSource: TelegramBusPreparedCommandSource;
    command: "completed" | "unknown" | "not-issued";
    sourceAck?: TelegramBusPreparedCommandSource;
}
export interface TelegramBusLiveRebindWorkState {
    sessionBusy: boolean;
    targetWork: boolean;
    deliveryPending: boolean;
    unknown: boolean;
}
export interface TelegramBusLiveRebindWorkObservation extends Omit<TelegramBusLiveRebindSaveObservation, "status"> {
    status: "observed";
    oldTarget: TelegramTarget & {
        threadId: number;
    };
    work: TelegramBusLiveRebindWorkState;
}
export interface TelegramBusLiveRebindSettlementObservation extends Omit<TelegramBusLiveRebindSaveObservation, "status"> {
    action: "release" | "discard";
    status: "released" | "discarded" | "protected" | "unknown";
}
export interface TelegramBusLiveRebindApplyObservation extends Omit<TelegramBusLiveRebindSaveObservation, "status"> {
    status: "saved" | "applied";
    target: TelegramTarget & {
        threadId: number;
    };
    slot: string;
}
export interface TelegramBusProtocolIdentity {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
}
interface TelegramBusProtocolCompatibility {
    compatible: boolean;
    reason?: "missing-identity" | "version-mismatch" | "missing-capability";
    missingCapabilities: string[];
}
export declare function createTelegramBusProtocolIdentity(input: {
    runtimeBuild: string;
    capabilities?: readonly string[];
}): TelegramBusProtocolIdentity;
export declare function createTelegramCurrentBusProtocolIdentity(capabilities?: readonly string[]): TelegramBusProtocolIdentity;
export declare function hasTelegramBusCapability(identity: TelegramBusProtocolIdentity | undefined, capability: string): boolean;
export declare function hasTelegramBusSteerQueueHandoffCapability(identity: TelegramBusProtocolIdentity | undefined): boolean;
export declare function hasTelegramBusLiveConnectionEvictionCapability(identity: TelegramBusProtocolIdentity | undefined): boolean;
/** Both peers must advertise the optional eviction contract; one-sided or absent support refuses. */
export declare function supportsTelegramBusLiveConnectionEviction(local: TelegramBusProtocolIdentity, remote: TelegramBusProtocolIdentity | undefined): boolean;
/** All current live readers (local and every registered follower) must understand the eviction marker before its first write. */
export declare function hasTelegramBusBindingEvictionReaderCompatibility(local: TelegramBusProtocolIdentity, followers: readonly Pick<TelegramBusFollowerView, "registrationGeneration" | "protocol">[]): boolean;
/** Both peers advertise every required capability over a compatible protocol; reads only the two identities. */
export declare function hasTelegramBusSharedCapabilities(local: TelegramBusProtocolIdentity, remote: TelegramBusProtocolIdentity | undefined, required: readonly string[]): boolean;
export declare function getTelegramBusProtocolCompatibility(input: {
    local: TelegramBusProtocolIdentity;
    remote?: TelegramBusProtocolIdentity;
}): TelegramBusProtocolCompatibility;
export declare function getTelegramBusRegistrationCompatibility(input: {
    local: TelegramBusProtocolIdentity;
    remote?: TelegramBusProtocolIdentity;
}): TelegramBusProtocolCompatibility;
export declare function getTelegramBusSocketPath(agentDir?: string, platform?: NodeJS.Platform, profileName?: string): string;
export declare function getTelegramBusFollowerSocketPath(instanceId: string, agentDir?: string, platform?: NodeJS.Platform, profileName?: string): string;
export interface TelegramBusInstanceRegistration {
    instanceId: string;
    previousInstanceId?: string;
    profileKey?: string;
    threadName?: string;
    slot?: string;
    cwd?: string;
    sessionId?: string;
    pid?: number;
    target?: TelegramTarget;
    busSocketPath?: string;
    registrationGeneration?: string;
    protocol?: TelegramBusProtocolIdentity;
    sessionGeneration?: number;
    processBirthId?: string;
    connectedAtMs: number;
}
export interface TelegramBusFollowerView extends TelegramBusInstanceRegistration {
    /** Leader-owned identity; never accepted from a registering peer. */
    registrationIncarnation?: string;
    lastHeartbeatMs: number;
}
type ComparableRegistration = Omit<TelegramBusInstanceRegistration, "connectedAtMs"> & {
    connectedAtMs?: number;
};
/** Whether a live follower is still exactly the captured registration: identity, process, session, endpoint and negotiated protocol. */
export declare function isSameTelegramBusFollowerRegistration(live: ComparableRegistration, captured: ComparableRegistration): boolean;
export declare function getTelegramFollowerTargetOwnership(input: {
    target: TelegramTarget;
    followers: readonly TelegramBusFollowerView[];
    activeThreadRecords?: readonly {
        status?: string;
        instanceId?: string;
        profileKey?: string;
        owner?: {
            kind?: string;
        };
        target: TelegramTarget;
    }[];
    currentInstanceId?: string;
}): {
    instanceId: string;
    ownerGeneration: string;
    recipientBindingKey: string;
    protocolIdentity: TelegramBusProtocolIdentity;
} | undefined;
export declare function markTelegramBusCrossTargetDelivery<T extends Record<string, unknown>>(body: T): T;
export declare function stripTelegramBusApiMetadata<T extends Record<string, unknown>>(body: T): T;
export declare function isTelegramFollowerApiCallAllowed(input: {
    follower: TelegramBusFollowerView;
    method: string;
    args: unknown[];
    isMessageOwned?: (chatId: number, messageId: number) => boolean;
}): boolean;
interface TelegramFollowerApiCallAuthorizationInput {
    follower: TelegramBusFollowerView;
    method: string;
    args: unknown[];
}
export declare function createTelegramFollowerApiCallAuthorizer(deps: {
    isMessageOwned(input: {
        chatId: number;
        messageId: number;
        follower: TelegramBusFollowerView;
    }): boolean;
}): (input: TelegramFollowerApiCallAuthorizationInput) => boolean;
export interface TelegramBusAgentTargetSelector {
    chatId?: number;
    threadId?: number;
    threadName?: string;
}
export interface TelegramBusAgentMessage {
    target: TelegramTarget & {
        threadId: number;
    };
    messageId: number;
    text: string;
}
export interface TelegramBusFollowerDeliveryIdentity {
    deliveryId: string;
    sourceUpdateId: number;
    recipientBindingKey: string;
}
type TelegramBusForeignUpdateFailureClass = "source-update-identity-missing" | "source-proof-invalid" | "recipient-binding-missing" | "recipient-generation-missing" | "recipient-ownership-stale" | "transport-failed" | "acknowledgement-missing" | "acknowledgement-rejected" | "acknowledgement-mismatched" | "durable-receipt-missing" | "durable-receipt-mismatched";
export type TelegramBusForeignUpdateSettlement = {
    status: "accepted";
    delivery: TelegramBusFollowerDeliveryIdentity;
} | {
    status: "retryable" | "terminal-rejected";
    failureClass: TelegramBusForeignUpdateFailureClass;
    message: string;
    delivery?: TelegramBusFollowerDeliveryIdentity;
    sourceUpdateId?: number;
};
export declare function createTelegramBusFollowerDeliveryIdentity(input: {
    kind: "leader.forwardCallback" | "leader.forwardReaction" | "leader.forwardMessage" | "leader.forwardEditedMessage";
    recipientBindingKey: string;
    sourceUpdateId: number;
    albumSourceUpdateIds?: number[];
}): TelegramBusFollowerDeliveryIdentity;
export type TelegramBusEnvelope = ({
    kind: "follower.register";
    requestId: string;
    recoverConnection?: true;
    /** Explicit new-connection demand distinct from recovery; grants no restore or automatic eviction. */
    demandNewConnection?: true;
    registration: TelegramBusInstanceRegistration;
} | {
    kind: "follower.restoreWorkspace";
    requestId: string;
    registration: TelegramBusInstanceRegistration;
} | {
    kind: "follower.heartbeat";
    requestId: string;
    instanceId: string;
    registrationGeneration?: string;
    sentAtMs: number;
} | {
    kind: "follower.disconnect";
    requestId: string;
    instanceId: string;
    registrationGeneration?: string;
    sentAtMs: number;
} | {
    kind: "follower.setThreadDisplayMode";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    mode: TelegramThreadDisplayMode;
} | {
    kind: "follower.renameThread";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    target: TelegramTarget & {
        threadId: number;
    };
    threadName: string;
    sentAtMs: number;
} | {
    kind: "follower.resetThreadName";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    target: TelegramTarget & {
        threadId: number;
    };
    sentAtMs: number;
} | {
    kind: "follower.publishSessionReplacement" | "follower.cancelSessionReplacement" | "follower.settleSessionReplacement";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    intent: TelegramSessionReplacementIntent;
    sentAtMs: number;
} | {
    kind: "leader.forwardCallback";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    delivery: TelegramBusFollowerDeliveryIdentity;
    /** Ordered donor journal proof; absent only for non-Worker callers before cutover. */
    preparedSources?: TelegramBusPreparedCommandSource[];
    query: unknown;
    sentAtMs: number;
} | {
    kind: "leader.forwardReaction";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    delivery: TelegramBusFollowerDeliveryIdentity;
    preparedSources?: TelegramBusPreparedCommandSource[];
    reactionUpdate: unknown;
    sentAtMs: number;
} | {
    kind: "leader.forwardMessage";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    delivery: TelegramBusFollowerDeliveryIdentity;
    preparedSources?: TelegramBusPreparedCommandSource[];
    message: unknown;
    forwardCommentBatchPosition?: "comment" | "forward";
    sentAtMs: number;
} | {
    kind: "leader.forwardEditedMessage";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    delivery: TelegramBusFollowerDeliveryIdentity;
    preparedSources?: TelegramBusPreparedCommandSource[];
    message: unknown;
    sentAtMs: number;
} | {
    kind: "leader.prepareLiveRebind";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    recipientSessionId: string;
    recipientBindingKey: string;
    operationId: string;
    updates: ({
        update_id: number;
    } & Record<string, unknown>)[];
    selectedCommand?: TelegramBusSelectedCommandInput;
    sentAtMs: number;
} | {
    kind: "leader.applyLiveRebind";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    recipientSessionId: string;
    recipientBindingKey: string;
    operationId: string;
    sourceUpdateIds: number[];
    mode: "apply" | "inspect";
    preparedSource?: TelegramBusPreparedCommandSource;
    selectedCommand?: TelegramBusSelectedCommandInput;
    sentAtMs: number;
} | {
    kind: "leader.settleLiveRebind";
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    recipientSessionId: string;
    recipientBindingKey: string;
    operationId: string;
    sourceUpdateIds: number[];
    mode: "release" | "discard" | "observe" | "observe-held" | "observe-command";
    /** The Worker replaced the registry row after apply. Publish that lifetime only on release. */
    registrationIncarnation?: string;
    oldTarget?: TelegramTarget & {
        threadId: number;
    };
    preparedSource?: TelegramBusPreparedCommandSource;
    selectedCommand?: TelegramBusSelectedCommandInput;
    sentAtMs: number;
} | {
    kind: "leader.offerQueueHandoff";
    recipientProof?: string;
    requestId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    donorInstanceId: string;
    donorProcessId: number;
    donorProcessBirthId: string;
    donorSessionGeneration: number;
    donorAcquisitionId: string;
    donorAcquiredAtMs: number;
    handoffToken: string;
    payload: TelegramQueueHandoffPayload;
    sentAtMs: number;
} | {
    kind: "follower.offerQueueHandoff";
    routeProof?: string;
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    donorProcessId: number;
    donorProcessBirthId: string;
    donorSessionGeneration: number;
    donorAcquisitionId: string;
    donorAcquiredAtMs: number;
    handoffToken: string;
    payload: TelegramQueueHandoffPayload;
    sentAtMs: number;
} | {
    kind: "follower.observeQueueHandoff";
    requestId: string;
    offerRequestId: string;
    offerProof: string;
    instanceId: string;
    registrationGeneration: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
    routeProof: string;
} | {
    kind: "leader.observeQueueHandoff";
    requestId: string;
    offerRequestId: string;
    offerProof: string;
    donorInstanceId: string;
    recipientInstanceId: string;
    recipientRegistrationGeneration: string;
} | {
    kind: "follower.resolveQueueTarget";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    target: TelegramTarget & {
        threadId: number;
    };
} | {
    kind: "follower.resolveAgentTarget";
    requestId: string;
    instanceId: string;
    registrationGeneration?: string;
    selector: TelegramBusAgentTargetSelector;
    sentAtMs: number;
} | {
    kind: "follower.routeAgentMessage";
    requestId: string;
    instanceId: string;
    registrationGeneration?: string;
    message: TelegramBusAgentMessage;
    sentAtMs: number;
} | TelegramBusSelectedMenuDelivery | {
    kind: "follower.callApi";
    requestId: string;
    instanceId: string;
    registrationGeneration?: string;
    /** Ordinary API binding identity from the original acknowledged registry row. */
    apiRegistrationIncarnation?: string;
    method: string;
    args: unknown[];
    sentAtMs: number;
} | {
    kind: "follower.channelOperation";
    requestId: string;
    instanceId: string;
    registrationGeneration: string;
    registrationIncarnation: string;
    operation: TelegramBusChannelOperation;
    sentAtMs: number;
} | {
    /** Side-effect-free leader liveness probe; any acknowledgement proves a responsive event loop. */
    kind: "bus.probe";
    requestId: string;
} | {
    kind: "bus.ack";
    requestId: string;
    ok: boolean;
    message?: string;
    result?: unknown;
    protocol?: TelegramBusProtocolIdentity;
    error?: {
        code: "commit-unknown" | "group-send-rejected" | "shared-edit-rejected" | "request-id-collision" | "ledger-overloaded" | "incompatible-protocol" | "classic-only" | "stale-target" | "follower-api-not-allowed" | "workspace-binding-unavailable" | "download-failed";
        download?: TelegramBusDownloadFailure;
        method?: string;
        chatId?: number;
        threadId?: number;
        status?: undefined;
    } | {
        code?: undefined;
        status: 401 | 403;
    };
}) & {
    auth?: string;
};
/** Follower-staged queue handoff offer before the follower adds its own request and registration framing. */
export type TelegramBusFollowerQueueHandoffOffer = Omit<Extract<TelegramBusEnvelope, {
    kind: "follower.offerQueueHandoff";
}>, "kind" | "requestId" | "instanceId" | "registrationGeneration" | "sentAtMs" | "auth">;
/** Leader-routed queue handoff offer as donors and leaders exchange it before envelope framing. */
export type TelegramBusLeaderQueueHandoffOffer = Omit<Extract<TelegramBusEnvelope, {
    kind: "leader.offerQueueHandoff";
}>, "kind" | "recipientProof">;
type TelegramBusEnvelopeTrafficClass = "bootstrap" | "generation-fenced" | "response";
export declare function getTelegramBusEnvelopeTrafficClass(envelope: TelegramBusEnvelope): TelegramBusEnvelopeTrafficClass;
export declare function createTelegramBusRequestId(input: {
    instanceId: string;
    sequence: number;
}): string;
export declare function createTelegramBusRequestIdFactory(instanceId: string): () => string;
export declare function encodeTelegramBusEnvelope(envelope: TelegramBusEnvelope): string;
export declare function parseTelegramBusEnvelope(line: string): TelegramBusEnvelope | undefined;
/**
 * One leader liveness observation. `silent` (connected or connecting, no answer within the window) and
 * `unreachable` (an endpoint that refuses connections: nobody listens) can support a takeover. A missing endpoint is
 * `unknown`: the elected Worker may still be starting. Any bytes or an orderly close prove the peer's event
 * loop handled the connection, so even a negative acknowledgement is `responsive`.
 */
export type TelegramBusLeaderProbeResult = "responsive" | "silent" | "unreachable" | "unknown";
export declare function probeTelegramBusLeader(input: {
    socketPath: TelegramBusSocketPathSource;
    secret?: string;
    timeoutMs?: number;
}): Promise<TelegramBusLeaderProbeResult>;
/**
 * Takeover evidence replacing the retired file heartbeat: a full silent window, or an unreachable endpoint
 * confirmed again after one more window (a just-started leader binds its socket well within it). The owner must
 * stay the same throughout; the lock acquisition then CAS-checks that exact owner.
 */
export declare function proveTelegramBusLeaderUnresponsive(input: {
    probe: () => Promise<TelegramBusLeaderProbeResult>;
    isSameOwner: () => boolean;
    sleep: (ms: number) => Promise<void>;
    windowMs?: number;
}): Promise<boolean>;
/** Composition-ready takeover proof for one profile's leader lock and endpoint. */
export declare function createTelegramBusLeaderUnresponsivenessProof(deps: {
    getLeaderState: () => TelegramLockState;
    getLeaderSocketPath: () => string;
    probe?: typeof probeTelegramBusLeader;
    sleep?: (ms: number) => Promise<void>;
}): (owner: TelegramLockEntry) => Promise<boolean>;
interface TelegramBusLocalServer {
    start: (assertAuthority?: () => void) => Promise<void>;
    stop: () => Promise<void>;
    ensureEndpoint: () => Promise<boolean>;
}
export type TelegramBusSocketPathSource = string | (() => string);
export declare function resolveTelegramBusSocketPath(source: TelegramBusSocketPathSource, platform?: NodeJS.Platform | string): string;
interface TelegramBusLocalServerDeps {
    socketPath: TelegramBusSocketPathSource;
    handleEnvelope: (envelope: TelegramBusEnvelope) => Promise<TelegramBusEnvelope | undefined> | TelegramBusEnvelope | undefined;
    recordTransportEvent?: TelegramBusTransportEventRecorder;
    beforeEndpointPublication?: () => Promise<void> | void;
    commitEndpointPublication?: (commit: () => void) => boolean | Promise<boolean>;
    requestLedgerMaxEntries?: number;
    /** Worker teardown must also join handlers whose callers disconnected. */
    drainRequestsOnStop?: boolean;
    captureHandoffAuthority?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "leader.offerQueueHandoff" | "leader.observeQueueHandoff";
    }>) => (() => boolean) | undefined;
    /** Artifact-only gate, called before every lookup and again before releasing an ACK. */
    captureArtifactAuthority?: (envelope: Extract<TelegramBusEnvelope, {
        kind: "follower.callApi";
    }>) => (() => boolean) | undefined;
    /** Seal the native response path without an ACK when the service loses authority. */
    canRespond?: () => boolean;
    shouldDropResponse?: (request: TelegramBusEnvelope, response: TelegramBusEnvelope) => boolean;
}
/** Local IPC issuance proof only: this callback/error never enters the envelope or certifies a remote API effect. */
export declare class TelegramBusLocalAuthorityError extends Error {
    readonly requestIssued: boolean;
    constructor(requestIssued: boolean, reason?: string);
}
/** Origin-local proof only; never serialized as a remote execution grant. */
export declare class TelegramBusArtifactIpcError extends Error {
    readonly requestIssued: boolean;
    constructor(requestIssued: boolean, cause: unknown);
}
interface TelegramBusLocalClientOptions {
    /** Original registration-only budget. Never consulted after issuance or serialized. */
    connectionReadiness?: TelegramFollowerReadiness;
    assertAuthority?: () => void;
    /** Selected menus only: bounded recipient observation before this socket's one write. */
    beforeSelectedMenuWrite?: (isOpen: () => boolean) => void | Promise<void>;
    /** Selected menus only: check local identity on receipt; the caller owns the exact result's State proof. */
    assertResponseAuthority?: () => void;
    onRequestIssued?: () => void;
    socketPath: string;
    envelope: TelegramBusEnvelope;
    timeoutMs?: number;
    retry?: TelegramBusTransportRetryPolicy;
    recordTransportEvent?: TelegramBusTransportEventRecorder;
}
interface TelegramBusForeignOwnedForwarderDeps<TMessage = unknown> {
    socketPath: TelegramBusSocketPathSource;
    createRequestId: () => string;
    getNowMs?: () => number;
    timeoutMs?: number;
    getAuthSecret?: () => string | undefined;
    getForwardCommentBatchPosition?: (message: TMessage) => "comment" | "forward" | undefined;
    localProtocolIdentity?: TelegramBusProtocolIdentity;
    validateForwardOwnership?: (ownership: TelegramBusForwardOwnership) => boolean;
    /** Best-effort notification after an exact durable ACK, including on replay. */
    onAcceptedActivity?: (ownership: TelegramBusForwardOwnership, evidence: Readonly<TelegramBusFollowerDeliveryIdentity>) => void | Promise<void>;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramBusForwardOwnership {
    instanceId: string;
    ownerGeneration?: string;
    recipientBindingKey?: string;
    protocolIdentity?: TelegramBusProtocolIdentity;
}
export declare function isTelegramBusForwardOwnershipCurrent(expected: TelegramBusForwardOwnership, current: TelegramBusForwardOwnership | undefined): boolean;
/** One receipt binds the entire ordered album, never just its first update. */
export declare function getTelegramBusAlbumSourceIds(messages: unknown[]): number[];
/**
 * Leader-to-follower forwards and control replies share the stale-liveness window: a follower doing journal work or stalled
 * by an ordinary multi-second Pi/TUI turn, or a slower Windows named pipe, is not a lost recipient.
 */
export declare const TELEGRAM_BUS_FOLLOWER_CONTROL_TIMEOUT_MS = 8000;
export declare function createTelegramBusForeignOwnedUpdateForwarder<TContext, TReactionUpdate, TCallbackQuery, TMessage = unknown>(deps: TelegramBusForeignOwnedForwarderDeps<TMessage>): {
    forwardCallback: (input: {
        query: TCallbackQuery;
        ownership: TelegramBusForwardOwnership;
        ctx: TContext;
        preparedSources?: TelegramBusPreparedCommandSource[];
        assertAuthority?: () => void;
    }) => Promise<TelegramBusForeignUpdateSettlement>;
    forwardReaction: (input: {
        reactionUpdate: TReactionUpdate;
        ownership: TelegramBusForwardOwnership;
        ctx: TContext;
        preparedSources?: TelegramBusPreparedCommandSource[];
        assertAuthority?: () => void;
    }) => Promise<TelegramBusForeignUpdateSettlement>;
    forwardMessage: (input: {
        message: TMessage | TMessage[];
        ownership: TelegramBusForwardOwnership;
        ctx: TContext;
        preparedSources?: TelegramBusPreparedCommandSource[];
        /** Process-local source/recipient lifetime; never part of the wire envelope. */
        assertAuthority?: () => void;
    }) => Promise<TelegramBusForeignUpdateSettlement>;
    forwardEditedMessage: (input: {
        message: TMessage;
        ownership: TelegramBusForwardOwnership;
        ctx: TContext;
        preparedSources?: TelegramBusPreparedCommandSource[];
        assertAuthority?: () => void;
    }) => Promise<TelegramBusForeignUpdateSettlement>;
};
export declare function listTelegramBusLiveThreadTargets(input: {
    leaderTarget?: TelegramTarget;
    followers: readonly TelegramBusFollowerView[];
}): TelegramTarget[];
/** Each capability has its own effect boundary; transport retries never replay save/dispatch/disposal. */
export declare function createTelegramBusLiveRebindController(deps: {
    getFollower(instanceId: string): TelegramBusFollowerView | undefined;
    localProtocolIdentity: TelegramBusProtocolIdentity;
    createRequestId(): string;
    getAuthSecret(): string | undefined;
    timeoutMs?: number;
}): (input: {
    operationId: string;
    instanceId: string;
    sessionId: string;
    recipientBindingKey: string;
    isCurrent(): boolean;
    /** Local monotonic bound only; never transmitted to the follower. */
    observationDeadline?: number;
    selectedCommand?: TelegramBusSelectedCommandInput;
    preparedSource?: TelegramBusPreparedCommandSource;
} & ({
    updates: ({
        update_id: number;
    } & Record<string, unknown>)[];
} | {
    mode: "apply" | "inspect" | "release" | "discard" | "observe" | "observe-held" | "observe-command";
    sourceUpdateIds: number[];
    slot: string;
    target: TelegramTarget & {
        threadId: number;
    };
    oldTarget: TelegramTarget & {
        threadId: number;
    };
})) => Promise<TelegramBusLiveRebindSaveObservation | TelegramBusLiveRebindApplyObservation | TelegramBusLiveRebindSettlementObservation | TelegramBusLiveRebindWorkObservation | TelegramBusLiveRebindCommandObservation | undefined>;
export declare function isTelegramBusEnvelopeAuthorized(envelope: TelegramBusEnvelope, secret: string | undefined): boolean;
/** Negative acknowledgement carrying only a diagnostic message. */
export declare const TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE = "Telegram bus API call is not allowed for this follower.";
export declare function rejectTelegramBusRequest(requestId: string, message: string): Extract<TelegramBusEnvelope, {
    kind: "bus.ack";
}>;
export declare function createUnauthorizedBusAck(requestId: string): TelegramBusEnvelope;
/** An elected host checks even a Unix generation link before launch; native bind
 * always respects an occupied pipe or legacy socket at the canonical path. */
export declare function waitForTelegramBusListenerClose(endpoint: string, assertStarting: () => void, purpose: "election" | "bind"): Promise<void>;
export declare function createTelegramBusLocalServer(deps: TelegramBusLocalServerDeps): TelegramBusLocalServer;
export declare function sendTelegramBusLocalEnvelope(options: TelegramBusLocalClientOptions): Promise<TelegramBusEnvelope | undefined>;
export declare function isTelegramBusGuardedCall(method: string, args: readonly unknown[], privateInput: boolean): boolean;
export type TelegramBusChannelTarget = number | `@${string}`;
export type TelegramBusChannelOperation = {
    kind: "getChat";
    channel: TelegramBusChannelTarget;
} | {
    kind: "sendText";
    channel: TelegramBusChannelTarget;
    channelId: number;
    markdown: string;
    replyMarkup?: Record<string, unknown>;
} | {
    kind: "sendMedia";
    channel: TelegramBusChannelTarget;
    channelId: number;
    mediaKind: "photo" | "video";
    fileName: string;
    mediaPath: string;
    caption: string;
    replyMarkup?: Record<string, unknown>;
} | {
    kind: "editText";
    operationId: string;
    mutationId: string;
    channelId: number;
    messageId: number;
    text: string;
} | {
    kind: "editCaption";
    operationId: string;
    mutationId: string;
    channelId: number;
    messageId: number;
    caption: string;
} | {
    kind: "delete";
    operationId: string;
    mutationId: string;
    channelId: number;
    messageId: number;
};
export interface TelegramBusObservedChannel {
    id: number;
    type: string;
    username?: string;
    title?: string;
}
export interface TelegramBusArtifactDocument {
    version: 1;
    registrationIncarnation: string;
    target: TelegramTarget;
    fileName: string;
    byteLength: number;
    bytesBase64: string;
    caption?: string;
    expiresAt: number;
}
/** Strict bounded wire validation does not decode bytes or grant source/business authority. */
export declare function parseTelegramBusArtifactDocument(args: unknown[]): TelegramBusArtifactDocument | undefined;
export interface TelegramBusFollowerRegistry {
    /** Only an in-place Live Rebind carries the last authenticated heartbeat across publication. */
    register: (registration: TelegramBusInstanceRegistration, lastHeartbeatMs?: number) => TelegramBusFollowerView;
    /** Native registry lifetime only; not Artifact, publication or source custody authority. */
    captureRegistration?: (instanceId: string, generation: string) => (() => boolean) | undefined;
    captureArtifactRegistration?: (instanceId: string, incarnation: string) => (() => boolean) | undefined;
    /** Native whole-roster codec compatibility; membership churn spends the capture, heartbeat alone does not. Not a write grant. */
    captureOrphanIntentReaderCompatibility?: (local: TelegramBusProtocolIdentity, mode?: "intent" | "cleanup") => (() => boolean) | undefined;
    /** Native all-current-readers compatibility for the first binding-eviction marker write; membership churn spends it. */
    captureWorkspaceBindingEvictionReaderCompatibility?: (local: TelegramBusProtocolIdentity) => (() => boolean) | undefined;
    heartbeat: (instanceId: string, nowMs: number) => TelegramBusFollowerView | undefined;
    /** Name projection is not a new registration or a membership change. */
    setThreadName: (expected: Pick<TelegramBusFollowerView, "instanceId" | "registrationGeneration" | "registrationIncarnation">, threadName: string) => boolean;
    get: (instanceId: string) => TelegramBusFollowerView | undefined;
    getByTarget: (target: TelegramTarget) => TelegramBusFollowerView | undefined;
    list: () => TelegramBusFollowerView[];
    remove: (instanceId: string) => boolean;
    clear: () => void;
    observeUnregistered: (follower: TelegramBusFollowerView) => {
        isCurrent: () => boolean;
        release: () => void;
    };
    pruneStale: (nowMs: number, staleAfterMs: number) => TelegramBusFollowerView[];
}
export declare function createTelegramBusForwardOwnershipValidator(registry: Pick<TelegramBusFollowerRegistry, "get">): (ownership: TelegramBusForwardOwnership) => boolean;
export declare function createTelegramBusFollowerRegistry(): TelegramBusFollowerRegistry;
/** Observation proves knowledge of this offer without transmitting a usable offer token. */
export declare function telegramQueueAckProof(token: string): string;
/** Bind a forwarded offer to the recipient's acknowledged registration, not just its reusable generation. */
export declare function telegramQueueRecipientProof(incarnation: string | undefined, token: string, sessionId: string | undefined, recipientBindingKey: string | undefined): string | undefined;
export declare function parseTelegramBusQueueTarget(value: unknown): {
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
} | undefined;
/** Shared closed text-effect codec; parsing alone supplies no recipient or issuance authority. */
export declare function parseTelegramBusSelectedMenuTextEffect(effect: unknown): TelegramBusSelectedMenuTextEffect | undefined;
export type TelegramBusDownloadFailure = {
    incarnation: string;
} & ({
    kind: "size";
    sizeBytes: number;
    maxBytes: number;
} | {
    kind: "cloud-size" | "invalid-id";
} | {
    kind: "http";
    status: number;
});
export {};
