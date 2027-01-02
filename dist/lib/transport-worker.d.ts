/**
 * Elected Transport Worker composition for the authenticated bus and journal-first poller.
 * Zones: telegram, storage
 */
import { Worker } from "node:worker_threads";
import { createTelegramBusFollowerRegistry, createTelegramBusForeignOwnedUpdateForwarder, type TelegramBusFollowerView, type TelegramBusProtocolIdentity } from "./bus.ts";
import { type TelegramBusWorkerHost, type TelegramBusLeaderRuntimeDeps } from "./bus-leader.ts";
import type { TelegramBusFollowerRegistrationRuntime, TelegramBusFollowerRegistrationState } from "./bus-follower.ts";
import { publishTelegramAllInputChooser } from "./thread-reroute.ts";
import { type TelegramGroupHistoryBatchFilterDeps } from "./group-history.ts";
import { type TelegramConfigStore, type TelegramThreadDisplayMode } from "./config.ts";
import { createTelegramUpdateJournalReferenceRegistry, type TelegramUnifiedInputJournalView, type TelegramUpdateJournalEntry, type TelegramUpdateJournalEntryDigest, type TelegramUpdateJournalRuntimeBinding } from "./journal.ts";
import { type TelegramLockContext, type TelegramLockEntry, type TelegramLockedPollingRuntime, type TelegramLockRuntime } from "./locks.ts";
import { createTelegramBusMessageOwnershipRuntime } from "./ownership.ts";
import { type TelegramBridgePollingState } from "./status.ts";
import { type TelegramAutomaticStartup, type TelegramFollowerRegistrationOptions } from "./polling.ts";
import { createTelegramTopicTargetStore } from "./threads.ts";
import { selectTelegramRegisteredTransportRoute, type TelegramCallbackQuery, type TelegramMessageReactionUpdated, type TelegramUpdateMessage } from "./updates.ts";
import { type TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
export declare function createTelegramTransportWorkerStop(): {
    buffer: SharedArrayBuffer;
    request(): void;
};
/** Capture native exit from launch, including failures before the host begins waiting for stop. */
export declare function launchTelegramTransportWorker(spawn: (buffer: SharedArrayBuffer) => Worker): {
    exited: Promise<void>;
    isRunning: () => boolean;
    hasClaim: () => boolean;
    waitForConflict(): Promise<number>;
    getExitCode: () => number | undefined;
    stop(): Promise<void>;
};
export declare function getTelegramTransportWorkerProtocol(): TelegramBusProtocolIdentity;
export declare function getTelegramTransportWorkerEntry(): URL;
interface TelegramTransportWorkerLaunch {
    entry?: URL;
    boot: TelegramTransportWorkerBoot;
    protocol: TelegramBusProtocolIdentity;
    currentOwner: () => TelegramLockEntry | undefined;
    timeoutMs: number;
}
/** No Pi loader arguments cross into the isolate. Only a side-effect-free probe may be repeated. */
export declare function startTelegramTransportWorker(input: TelegramTransportWorkerLaunch): {
    ready: Promise<"classic" | "threaded">;
    currentMode: (deadlineMs?: number) => Promise<"classic" | "threaded">;
    registerHost: <TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]) => Promise<boolean>;
    readPolling: () => {
        stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
        phase: import("./polling.ts").TelegramPollingPhase;
        phaseStartedAtMs?: number;
        currentUpdateId?: number;
        startedAtMs?: number;
        stoppedAtMs?: number;
        lastSuccessfulResponseAtMs?: number;
        lastSuccessfulResponseUpdateCount?: number;
    } | {
        phase: string;
        stopReason: undefined;
    };
    readHealth(profile: string, generation: number): {
        verifiedAtMs: number;
        failedAtMs: number;
    } | undefined;
    ownsEndpoint: (lock: TelegramLockEntry) => boolean;
    /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
    activateHost<TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]): Promise<"registered" | "refused" | "waiting-pairing">;
    exited: Promise<void>;
    isRunning: () => boolean;
    hasClaim: () => boolean;
    waitForConflict(): Promise<number>;
    getExitCode: () => number | undefined;
    stop(): Promise<void>;
};
/** Lock lifecycle owns epoch release; this port joins preparation or the exact native drain before returning. */
export declare function createTelegramTransportWorkerHost(deps: {
    prepareCursor: (isCurrent: () => boolean, isPending: () => boolean, journalPath: string) => Promise<void>;
    getLegacyPollingCursor: () => number | undefined;
}): {
    isActive: () => boolean;
    readPolling: () => {
        stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
        phase: import("./polling.ts").TelegramPollingPhase;
        phaseStartedAtMs?: number;
        currentUpdateId?: number;
        startedAtMs?: number;
        stoppedAtMs?: number;
        lastSuccessfulResponseAtMs?: number;
        lastSuccessfulResponseUpdateCount?: number;
    } | {
        phase: string;
        stopReason: undefined;
    } | undefined;
    ownsWorker: (worker: {
        ready: Promise<"classic" | "threaded">;
        currentMode: (deadlineMs?: number) => Promise<"classic" | "threaded">;
        registerHost: <TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]) => Promise<boolean>;
        readPolling: () => {
            stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
            phase: import("./polling.ts").TelegramPollingPhase;
            phaseStartedAtMs?: number;
            currentUpdateId?: number;
            startedAtMs?: number;
            stoppedAtMs?: number;
            lastSuccessfulResponseAtMs?: number;
            lastSuccessfulResponseUpdateCount?: number;
        } | {
            phase: string;
            stopReason: undefined;
        };
        readHealth(profile: string, generation: number): {
            verifiedAtMs: number;
            failedAtMs: number;
        } | undefined;
        ownsEndpoint: (lock: TelegramLockEntry) => boolean;
        /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
        activateHost<TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]): Promise<"registered" | "refused" | "waiting-pairing">;
        exited: Promise<void>;
        isRunning: () => boolean;
        hasClaim: () => boolean;
        waitForConflict(): Promise<number>;
        getExitCode: () => number | undefined;
        stop(): Promise<void>;
    }) => boolean;
    electedWorker: () => {
        ready: Promise<"classic" | "threaded">;
        currentMode: (deadlineMs?: number) => Promise<"classic" | "threaded">;
        registerHost: <TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]) => Promise<boolean>;
        readPolling: () => {
            stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
            phase: import("./polling.ts").TelegramPollingPhase;
            phaseStartedAtMs?: number;
            currentUpdateId?: number;
            startedAtMs?: number;
            stoppedAtMs?: number;
            lastSuccessfulResponseAtMs?: number;
            lastSuccessfulResponseUpdateCount?: number;
        } | {
            phase: string;
            stopReason: undefined;
        };
        readHealth(profile: string, generation: number): {
            verifiedAtMs: number;
            failedAtMs: number;
        } | undefined;
        ownsEndpoint: (lock: TelegramLockEntry) => boolean;
        /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
        activateHost<TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]): Promise<"registered" | "refused" | "waiting-pairing">;
        exited: Promise<void>;
        isRunning: () => boolean;
        hasClaim: () => boolean;
        waitForConflict(): Promise<number>;
        getExitCode: () => number | undefined;
        stop(): Promise<void>;
    } | undefined;
    hasActivatedHost: (worker: {
        ready: Promise<"classic" | "threaded">;
        currentMode: (deadlineMs?: number) => Promise<"classic" | "threaded">;
        registerHost: <TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]) => Promise<boolean>;
        readPolling: () => {
            stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
            phase: import("./polling.ts").TelegramPollingPhase;
            phaseStartedAtMs?: number;
            currentUpdateId?: number;
            startedAtMs?: number;
            stoppedAtMs?: number;
            lastSuccessfulResponseAtMs?: number;
            lastSuccessfulResponseUpdateCount?: number;
        } | {
            phase: string;
            stopReason: undefined;
        };
        readHealth(profile: string, generation: number): {
            verifiedAtMs: number;
            failedAtMs: number;
        } | undefined;
        ownsEndpoint: (lock: TelegramLockEntry) => boolean;
        /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
        activateHost<TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]): Promise<"registered" | "refused" | "waiting-pairing">;
        exited: Promise<void>;
        isRunning: () => boolean;
        hasClaim: () => boolean;
        waitForConflict(): Promise<number>;
        getExitCode: () => number | undefined;
        stop(): Promise<void>;
    }) => boolean;
    ownsEndpoint: (lock: TelegramLockEntry) => boolean;
    start(input: Omit<TelegramTransportWorkerLaunch, "boot"> & {
        boot: Omit<TelegramTransportWorkerBoot, "legacyPollingCursor">;
        replacedUnresponsive?: boolean;
        /** Exact captured Pi startup and configuration lifetime, independently of election authority. */
        isCurrent: () => boolean;
    }): Promise<{
        ready: Promise<"classic" | "threaded">;
        currentMode: (deadlineMs?: number) => Promise<"classic" | "threaded">;
        registerHost: <TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]) => Promise<boolean>;
        readPolling: () => {
            stopReason: "not-started" | "requested" | "completed" | "failed" | "persistent-conflict" | "low-cursor-stop";
            phase: import("./polling.ts").TelegramPollingPhase;
            phaseStartedAtMs?: number;
            currentUpdateId?: number;
            startedAtMs?: number;
            stoppedAtMs?: number;
            lastSuccessfulResponseAtMs?: number;
            lastSuccessfulResponseUpdateCount?: number;
        } | {
            phase: string;
            stopReason: undefined;
        };
        readHealth(profile: string, generation: number): {
            verifiedAtMs: number;
            failedAtMs: number;
        } | undefined;
        ownsEndpoint: (lock: TelegramLockEntry) => boolean;
        /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
        activateHost<TContext>(ctx: TContext, registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">, config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">, options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2]): Promise<"registered" | "refused" | "waiting-pairing">;
        exited: Promise<void>;
        isRunning: () => boolean;
        hasClaim: () => boolean;
        waitForConflict(): Promise<number>;
        getExitCode: () => number | undefined;
        stop(): Promise<void>;
    }>;
    stop: () => Promise<void>;
    activateHost<TContext>(input: {
        ctx: TContext;
        registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader">;
        config: Pick<TelegramConfigStore, "observePairedOwner" | "getAllowedUserId">;
        options?: Parameters<TelegramBusFollowerRegistrationRuntime<TContext>["registerWithLeader"]>[2];
        waitForPairing?: boolean;
        pollIntervalMs?: number;
        isCurrent?: () => boolean;
        onRegistered?: () => void | Promise<void>;
        onError?: (error: unknown) => void;
    }): Promise<"registered" | "waiting-pairing" | "refused" | "superseded">;
};
/** Integration lifecycle between the elected Worker host and one Pi client session. */
export declare function createTelegramElectedWorkerConnectionRuntime<TContext extends TelegramLockContext>(deps: {
    configStore: TelegramConfigStore;
    instanceId: string;
    lockRuntime: Pick<TelegramLockRuntime<TContext>, "getState" | "owns" | "adoptOwnedEndpoint"> & {
        capturePollingOwner(session: {
            get(): TContext | undefined;
            getGeneration(): number;
            isCurrent(ctx: TContext, generation?: number): boolean;
        }): () => boolean;
    };
    session: {
        get(): TContext | undefined;
        getGeneration(): number;
        isCurrent(ctx: TContext, generation?: number): boolean;
    };
    registration: Pick<TelegramBusFollowerRegistrationRuntime<TContext>, "registerWithLeader" | "stop">;
    registrationState: Pick<TelegramBusFollowerRegistrationState, "getRelayedThreadCapability" | "isRegistered">;
    threadStore: ReturnType<typeof createTelegramTopicTargetStore>;
    journalReferences: ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>;
    resolveJournalBinding: () => TelegramUpdateJournalRuntimeBinding | undefined;
    getEndpoint: () => string;
    getBindingKey: () => string | undefined;
    getBotId: () => number | undefined;
    getSessionId: (ctx: TContext) => string | undefined;
    getCwd: (ctx: TContext) => string | undefined;
    onCursorConfigChange: (action: string) => void;
    onPersistentConflict: TelegramLockedPollingRuntime<TContext>["onPersistentConflict"];
    setTopicModeUnavailable: (unavailable: boolean) => void;
    setBusPollingStarted: (started: boolean) => void;
    updateStatus: (ctx: TContext) => void;
    recordRuntimeEvent: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}): {
    startPolling: (ctx: TContext, options?: Parameters<TelegramLockedPollingRuntime<TContext>["start"]>[1], replacedUnresponsive?: boolean) => Promise<void>;
    getLeaderEndpoint: () => string;
    ownsWorkerEndpoint: (lock: TelegramLockEntry) => boolean;
    recoverWorkerHost(ctx: TContext, registration: TelegramBusFollowerRegistrationRuntime<TContext>, current: () => boolean): Promise<boolean> | "activating" | undefined;
    capabilityMonitor: {
        start(ctx: TContext): void;
        stop(): void;
    };
    stop: () => Promise<void>;
    registerFollower: (ctx: TContext, owner: TelegramLockEntry, options?: TelegramFollowerRegistrationOptions) => Promise<boolean | "readiness-expired" | undefined>;
    restoreFollower(ctx: TContext, owner: TelegramLockEntry): Promise<boolean>;
    stopFollowerRegistration: () => void;
    getHandoffLeaderState(): {
        kind: "active-here";
        lock: TelegramLockEntry;
    } | {
        kind: "stale";
        lock: TelegramLockEntry;
    } | {
        readonly kind: "active-elsewhere";
        readonly lock: TelegramLockEntry;
    } | {
        readonly kind: "inactive";
        readonly lock?: undefined;
    };
    readHealth(): {
        verifiedAtMs: number;
        failedAtMs: number;
    } | undefined;
    readPolling(): TelegramBridgePollingState | {
        phase: string;
        stopReason: undefined;
    };
    canAutoStartSession(ctx: TContext, mode?: TelegramAutomaticStartup): Promise<boolean>;
};
/** A stop requested before isolate startup is still visible; waking the abort wait needs no timer. */
export declare function observeTelegramTransportWorkerStop(buffer: SharedArrayBuffer): {
    signal: AbortSignal;
    isRequested: () => boolean;
    reportConflict(count: number): void;
    observeClaim(): boolean;
    standDown(): void;
    confirmDrain(retainUntilExit?: boolean): void;
};
export interface TelegramTransportWorkerBoot {
    /** Restricts initial admission only; never selects the mode or authorizes later registration. */
    automaticStartup?: TelegramAutomaticStartup;
    /** The exact hosting client identity, used when fresh Bot API evidence selects exclusive Classic access. */
    hostClient: {
        sessionId: string;
        sessionGeneration: number;
        bindingKey: string;
    };
    groupInterest?: SharedArrayBuffer;
    agentDir: string;
    path: string;
    profile: string;
    owner: TelegramLockEntry;
    endpoint: string;
    workspace: {
        botToken: string;
        botId?: number;
        botUsername?: string;
        operatorUserId?: number;
        displayMode: TelegramThreadDisplayMode;
        profileName?: string;
    };
    /** Captured after the host's Config-owned cursor cutover check; Worker never mutates Config. */
    legacyPollingCursor: number | undefined;
    workspaceAdmissionIssuer?: string;
}
type WorkerBus = Omit<TelegramBusLeaderRuntimeDeps<undefined>, "authSecret" | "classicElectionSecret" | "callApi" | "artifactApi" | "authorizeFollowerApiCall" | "canServe" | "captureApiTransport" | "captureArtifactTransport" | "commitEndpointPublication" | "drainRequestsOnStop" | "followerRegistry" | "getAllowedUserId" | "getCurrentLeaderEpoch" | "getTelegramProfile" | "getRequiredWorkspaceReaderCapabilities" | "isFollowerProcessAlive" | "provisionLeaderTarget" | "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission" | "recordFollowerMessageOwnership" | "socketPath" | "startPolling" | "stopPolling">;
interface TelegramTransportAttempt {
    localDisposition?: true;
    targetKey: string;
    bindingKey?: string;
    canSend: boolean;
    /** Only a live registration after a positive receipt permits settlement; pairing retains the original. */
    send(current: () => boolean, source: TelegramUpdateJournalEntryDigest): Promise<(() => boolean) | undefined>;
}
/** Only a copied original with an acknowledged Restore action can spend a waiting command. */
export declare function createTelegramWorkerRestorePolicy(threaded: boolean, protocol: TelegramBusProtocolIdentity, registry: Pick<ReturnType<typeof createTelegramBusFollowerRegistry>, "list">): {
    canRestore: () => boolean;
    offer(kind: string): NonNullable<"continue" | "next" | "abort" | "stop" | "start" | undefined> | undefined;
    isSelectedCommandAvailable: (client: TelegramBusFollowerView, name: string) => boolean;
    prepare(original: TelegramUpdateJournalEntry, operator: number, held: Pick<NonNullable<Awaited<ReturnType<typeof publishTelegramAllInputChooser>>>, "chooser" | "copyId" | "albumCopies" | "choices">, callback: string | undefined, client: TelegramBusFollowerView): {
        choice: {
            kind: "prompt";
            command?: undefined;
        };
        current: () => boolean;
    } | {
        choice: {
            kind: "follower";
            command: import("./commands.ts").ParsedTelegramCommand;
        };
        current: () => boolean;
    } | undefined;
};
/** Shared input belongs to the elected Pi host, never to the owner of a group topic or another ready peer. */
export declare function captureTelegramSharedHostRecipient(input: {
    host: TelegramBusWorkerHost;
    registry: ReturnType<typeof createTelegramBusFollowerRegistry>;
    readyRecipients: ReadonlyMap<string, string>;
    protocol: TelegramBusProtocolIdentity;
    operatorUserId: number;
}): {
    ownership: {
        instanceId: string;
        ownerGeneration: string;
        recipientBindingKey: string;
        protocolIdentity: TelegramBusProtocolIdentity;
    };
    socketPath: string;
    current: () => boolean;
} | undefined;
interface RegisteredTransportDeps {
    registry: ReturnType<typeof createTelegramBusFollowerRegistry>;
    readyRecipients: ReadonlyMap<string, string>;
    protocol: TelegramBusProtocolIdentity;
    journalBindingKey: string;
    forward: ReturnType<typeof createTelegramBusForeignOwnedUpdateForwarder<undefined, TelegramMessageReactionUpdated, TelegramCallbackQuery, TelegramUpdateMessage & {
        pi_telegram_source_update_id: number;
    }>>;
    messageOwnership: Pick<ReturnType<typeof createTelegramBusMessageOwnershipRuntime>, "recordRouted">;
    readAdmittedMessage?: (id: number) => TelegramUpdateJournalEntry | undefined;
    readonly pairingNoticeSource?: string;
    notifyPairing?: (chatId: number, messageId: number, assertAuthority: () => void) => Promise<void>;
}
/** The registered IPC attempt is independent of whether settlement owns the source or only reconciles it. */
export declare function selectTelegramRegisteredTransportAttempt(entry: TelegramUpdateJournalEntry, route: Exclude<ReturnType<typeof selectTelegramRegisteredTransportRoute>, undefined | {
    kind: "retired";
}>, deps: RegisteredTransportDeps): TelegramTransportAttempt | undefined;
export declare function createTelegramTransportDrain(deps: {
    current: () => boolean;
    read: () => readonly TelegramUpdateJournalEntry[];
    select: (entry: TelegramUpdateJournalEntry, wakeAt: (at: number) => void, album?: TelegramUpdateJournalEntry[]) => TelegramTransportAttempt | undefined;
    record: NonNullable<WorkerBus["recordRuntimeEvent"]>;
    completeLocal?: (source: TelegramUpdateJournalEntryDigest, current: () => boolean) => Promise<void>;
    forwarding: Pick<TelegramUnifiedInputJournalView, "reconcileForwarding">;
    journalBindingKey: string;
    journalPhase: <T>(updateId: number, current: () => boolean, commit: () => T) => Promise<T>;
}): {
    signal: () => void;
    stop(): Promise<void>;
};
/**
 * Assemble inside the isolate. The elected Pi is a client of this endpoint, not a local bus port.
 * The stop cell only revokes this incarnation. Host teardown still needs confirmed drain.
 */
export declare function runTelegramTransportWorker(boot: TelegramTransportWorkerBoot & {
    classicClientSecret?: string;
    pollingBuffer?: SharedArrayBuffer;
}, stop: ReturnType<typeof observeTelegramTransportWorkerStop>, compose?: (transport: {
    current: () => boolean;
    assertCurrent: () => void;
    registry: ReturnType<typeof createTelegramBusFollowerRegistry>;
    getWorkspaceAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
}) => {
    bus: WorkerBus;
    /** Unknown subscription interest must retain input; the isolate cannot inspect a Pi process's registry. */
    groupIngress?: Pick<TelegramGroupHistoryBatchFilterDeps, "getProfileAccess" | "wantsGroupMessages">;
}): Promise<void>;
export {};
