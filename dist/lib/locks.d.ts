/**
 * Telegram singleton lock helpers
 * Zones: telegram ownership, filesystem, transport authority
 * Owns filesystem authority, atomic runtime-section publication and Telegram bridge ownership semantics
 */
import { renameSync } from "node:fs";
import { type TelegramAutomaticStartup, type TelegramFollowerRegistrationOptions, type TelegramFollowerRegistrationResult } from "./polling.ts";
export declare const TELEGRAM_LOCK_KEY = "default";
export declare const TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS = 8000;
export declare const TELEGRAM_OWNERSHIP_CHECK_MS = 1000;
export declare const TELEGRAM_OWNERSHIP_REFRESH_MS = 2000;
/** Consecutive unverified ownership checks tolerated before standing down; a concurrent shared-state replacement must not stop an owned transport. */
export declare const TELEGRAM_OWNERSHIP_CHECK_FAILURE_TOLERANCE = 2;
/**
 * Resolve the extension-local owner slot for the active Telegram profile.
 * Default profile → default
 * Named profile → the validated profile name
 */
export declare function resolveTelegramLockKey(activeProfile?: string): string;
interface TelegramActiveProfileGetter {
    getActiveProfileName: () => string | undefined;
}
export declare function createTelegramLockKeyResolver(activeProfile: TelegramActiveProfileGetter): () => string;
/** Structural session view; Locks never imports the lifecycle owner. */
interface TelegramOwnedStateSessionPort<TContext extends TelegramLockContext> {
    get: () => TContext | undefined;
    getGeneration: () => number;
    isCurrent: (ctx: TContext, generation?: number) => boolean;
}
/**
 * Captures exact context, session generation and owned leader epoch before awaits.
 * Session replacement, release or re-election revokes the grant; a successor never renews it.
 */
export declare function createTelegramOwnedStateAuthorityCapture<TContext extends TelegramLockContext>(lock: Pick<TelegramLockRuntime<TContext>, "owns" | "getOwnedLeaderEpoch">, session: TelegramOwnedStateSessionPort<TContext>): () => (() => boolean) | undefined;
export interface TelegramLockEntry {
    pid: number;
    cwd?: string;
    instanceId?: string;
    heartbeatMs?: number;
    leaderEpoch?: number | string;
    runtimeGeneration?: number;
    busSocketPath?: string;
    busSecret?: string;
    /** Polling journal custody; inherited by every successor and kept after release. */
    journalPath?: string;
}
export interface TelegramLockContext {
    cwd: string;
}
export type TelegramLockState = {
    kind: "inactive";
} | {
    kind: "active-here";
    lock: TelegramLockEntry;
} | {
    kind: "active-elsewhere";
    lock: TelegramLockEntry;
} | {
    kind: "stale";
    lock: TelegramLockEntry;
};
interface TelegramLockAcquireOptions {
    handoffOwner?: TelegramLockEntry;
    force?: boolean;
    expectedOwner?: TelegramLockEntry;
    election?: boolean;
    /** A registered operator explicitly chose this Pi, not a stale-owner observation. */
    operatorTransfer?: boolean;
    /** Automatic resume may replace only this absent/dead observation, never a quiet live PID. */
    automaticResume?: boolean;
    /** Bus-proven unresponsive owner: treated as stale only while it is still exactly the current owner. */
    unresponsiveOwner?: TelegramLockEntry;
}
type TelegramLockAcquireResult = {
    ok: true;
    lock: TelegramLockEntry;
    replacedStale: boolean;
    replacedUnresponsive?: true;
} | {
    ok: false;
    lock: TelegramLockEntry;
};
export type TelegramOwnedStatePublicationResult<T> = {
    committed: false;
} | {
    committed: true;
    result: T;
};
export interface TelegramLockRuntime<TContext extends TelegramLockContext> {
    acquire: (ctx: TContext, options?: TelegramLockAcquireOptions) => TelegramLockAcquireResult;
    acquireForStart?: (ctx: TContext, options: TelegramLockAcquireOptions, isCurrent: () => boolean) => TelegramLockAcquireResult | undefined | Promise<TelegramLockAcquireResult | undefined>;
    release: () => TelegramLockState;
    captureRelease?: () => (isCurrent: () => boolean) => Promise<TelegramLockState>;
    getState: () => TelegramLockState;
    /** Read-only original foreign owner/profile/endpoint scope; never polling acquisition or takeover authority. */
    captureFollowerRegistrationScope: (owner: TelegramLockEntry, workerEndpoint?: string) => (afterDrain?: TelegramLockEntry) => boolean;
    /** Selected consolidated storage coordinates; undefined for the independent legacy owners file. */
    getStorageScope: () => {
        path: string;
        profile: string;
    } | undefined;
    getStatusLabel: () => string;
    getOwnedLeaderEpoch: () => number | string | undefined;
    owns: (ctx?: TelegramLockContext) => boolean;
    /** Accept the exact endpoint just published by this owner's elected Worker for local section writes. */
    adoptOwnedEndpoint?: (endpoint: string) => boolean;
    /** Capture the exact delegated epoch before stop; usable only after the caller joins confirmed drain. */
    captureWorkerElectionRenewal?: () => ((ctx: TContext, owner: TelegramLockEntry, isCurrent: () => boolean) => TelegramLockEntry | undefined | Promise<TelegramLockEntry | undefined>) | undefined;
    commitIfOwned: (commit: () => void) => boolean;
    /** Holds the exact owner transaction for the operation's synchronous prefix, not a returned promise's lifetime. */
    withOwnedTransport: <T>(operation: () => T, mode?: "try") => T | undefined;
    /** Consolidated-store publication; domain reducers retain their own exact payload/CAS rules. */
    publishStateSectionIfOwned?: <T>(section: "workspace" | "runtime", mutate: TelegramRuntimeStateSectionReducer<T>, options: TelegramOwnedStatePublicationOptions) => TelegramOwnedStatePublicationResult<T>;
    refresh: (ctx?: TelegramLockContext) => boolean;
    /** The retained polling journal for this profile, with or without a transport owner. */
    getJournalPath: () => string | undefined;
}
interface TelegramLockRuntimeOptions {
    key?: string | (() => string | undefined);
    locksPath?: string;
    /** Consolidated version-2 state envelope; exclusive with `locksPath`. */
    statePath?: string;
    stateTransaction?: TelegramRuntimeStateTransaction;
    statePublication?: Pick<TelegramRuntimeStatePublicationOptions, "onPublicationBoundary" | "publishRename">;
    /** Read-only ownership file of releases that used another directory; a live fresh owner there blocks acquisition. */
    legacyLocksPath?: string;
    /** Read-only veto only. This namespace shares no custody with the Worker. */
    preWorkerStatePath?: string;
    pid?: number;
    isProcessAlive?: (pid: number) => boolean;
    readProcessWitness?: (pid: number) => string | undefined;
    instanceId?: string;
    busSocketPath?: string;
    busSecret?: string;
    getNowMs?: () => number;
    mintLeaderEpoch?: () => number | string;
    runtimeGeneration?: number;
    staleHeartbeatMs?: number;
    /** Production journal namespace; independent lock stores can carry opaque references. */
    journalRoot?: string;
    /** First leader without an inherited pointer names the polling journal it creates. */
    createJournalPath?: (ctx: TelegramLockContext) => string | undefined;
}
/**
 * Leader polling journal: the path transport names, else the session that would host it on acquisition.
 * Without a session identity, the flat root `inbox` remains the compatibility fallback.
 */
export declare function createTelegramLeaderJournalPathResolver(deps: {
    getNamedJournalPath: () => string | undefined;
    getSessionId: () => string | undefined;
    getProfileName: () => string | undefined;
}): {
    createJournalPath: () => string | undefined;
    resolve(profileName?: string | undefined): string;
};
/** A released key keeps only `{ journalPath }`: no owner, but the successor's polling custody. */
export declare function readTelegramLockJournalPath(value: unknown): string | undefined;
export declare function readLocks(path?: string): Record<string, unknown>;
interface TelegramRenameRetryOptions {
    rename?: typeof renameSync;
    attempts?: number;
    retryDelayMs?: number;
}
export type TelegramPrivateFileFailure = "capacity" | "unsafe" | "changed";
/** Typed private-file refusal; owners map the failure into their own error vocabulary. */
export declare class TelegramPrivateFileError extends Error {
    readonly failure: TelegramPrivateFileFailure;
    constructor(failure: TelegramPrivateFileFailure, message: string);
}
/**
 * Read flags for private runtime files. Where the platform offers them, no-follow and non-blocking opens refuse a
 * swapped link or FIFO at open time. Windows has neither flag and no FIFOs in the file namespace; there the
 * lstat-before/fstat-after identity binding every strict reader performs is the guard, so a link swapped in after
 * inspection opens a different file and is refused as changed.
 */
export declare const TELEGRAM_STRICT_READ_FLAGS: number;
/** POSIX owner and permission bits; Windows has no uid, so its ACL-protected agent directory carries privacy. */
export declare function isTelegramOwnerPrivate(stat: {
    uid: bigint;
    mode: bigint;
}): boolean;
/**
 * Read one owner-private, single-link, bounded regular file without following links. Absence returns undefined;
 * an inode or metadata change between inspection and open refuses as `changed`.
 */
export declare function readTelegramPrivateFile(path: string, maxBytes: number): string | undefined;
/** Atomically publish owner-private contents through a unique staging file; the rename consumes staging. */
export declare function publishTelegramPrivateFile(path: string, temporaryBasePath: string, contents: string, label: string, onBoundary?: (boundary: "after-write-before-rename" | "after-rename") => void): void;
/** Rename one Telegram runtime artifact with bounded Windows sharing retries. */
export declare function renameTelegramPathWithRetry(sourcePath: string, destinationPath: string, options?: TelegramRenameRetryOptions): boolean;
/** No callback entered at this acquisition site. Never use an inner refusal to replay an outer operation. */
export declare class TelegramFileTransactionBusyError extends Error {
}
/** A refusal of guard evidence, never permission to clear the guard or retry its protected operation. */
export declare class TelegramFileTransactionGuardError extends Error {
    readonly code = "guard-unverifiable";
    readonly resource: string;
    readonly reason: "invalid-layout" | "invalid-owner" | "unavailable-owner";
    readonly phase: "acquire" | "release";
    constructor(resource: string, reason: TelegramFileTransactionGuardError["reason"], options?: ErrorOptions & {
        phase?: "acquire" | "release";
    });
}
/** Opportunistic housekeeping never waits on or reclaims an occupied transaction. */
export declare const TELEGRAM_TRY_FILE_TRANSACTION: Readonly<{
    readonly attempts: 1;
    readonly recoverAbandoned: false;
}>;
export interface TelegramFileTransactionOptions {
    recoveryRename?: typeof renameSync;
    publishRename?: typeof renameSync;
    /** Observation leases may contend but must not acquire abandoned-owner recovery authority. */
    recoverAbandoned?: boolean;
    attempts?: number;
    retryDelayMs?: number;
}
export declare function isTelegramOwnerControlled(stat: {
    uid: bigint;
    mode: bigint;
}): boolean;
/**
 * One non-waiting attempt on a dedicated, stable mutex file. Only the synchronous prefix is protected.
 * Every entrant uses the resource's same path while it is live. Only a higher-level lifetime
 * barrier that excludes all opens through close can retire a mutex; never unlink for contention.
 */
export declare function tryTelegramSqliteTransaction<T>(path: string, operation: () => T): {
    acquired: false;
} | {
    acquired: true;
    result: T;
};
/** Retry only before entry. Nested callers may not defer a mutation past their enclosing transaction. */
export declare function withTelegramSqliteTransaction<T>(path: string, operation: () => T, timeoutMs?: number): Promise<T>;
/** One lazy physical layout per composition. Session authority remains with the caller across the await. */
export declare function createTelegramRuntimeStorageGate(getRoot: () => string): {
    isReady: () => boolean;
    assertReady: (path?: string) => void;
    stateTransaction: (<T>(path: string, operation: () => T, options?: TelegramRuntimeStateTransactionOptions) => T) & {
        assertReady: (path?: string) => void;
    };
    prepare(): Promise<void>;
};
/** Coordinated upgrade only. A successful move says nothing about election or missing polling custody. */
export declare function relocateTelegramRuntimeFiles(root: string, onBoundary?: (phase: "planned" | "linked" | "moved") => void, assertCurrent?: () => void): Promise<"absent" | "current" | "relocated">;
export declare function withTelegramFileTransaction<T>(transactionPath: string, operation: () => T, options?: TelegramFileTransactionOptions): T;
type TelegramRuntimeStateTransactionOptions = Pick<TelegramFileTransactionOptions, "recoverAbandoned" | "attempts">;
export interface TelegramRuntimeStateTransaction {
    <T>(path: string, operation: () => T, options?: TelegramRuntimeStateTransactionOptions): T;
    /** Reads, including cache hits, must cross the same storage boundary as writers. */
    assertReady?: (path: string) => void;
}
export declare function runTelegramRuntimeStatePhase(transact: TelegramRuntimeStateTransaction, path: string, operation: (loan: TelegramRuntimeStateTransaction, sourceUnavailable: () => void) => void, shouldEnter: () => boolean, options?: Pick<TelegramRuntimeStateTransactionOptions, "recoverAbandoned">): void | Promise<void>;
/** One synchronous overlap allowance shared by the observations of a single command.
 * Never yield into another Pi turn between semantic effects or retry an entered callback. */
export declare class TelegramCommandStateWindow {
    #private;
    observe<T>(transact: TelegramRuntimeStateTransaction, path: string, operation: () => T): T;
}
/** Synchronous callers can absorb ordinary overlap, but never wait under another mutex. */
export declare function withTelegramSynchronousSqliteTransaction<T>(mutex: string, operation: () => T, contention: string, options?: {
    mode?: "try";
    budgetMs?: number;
    beforeAttempt?: () => void;
}): T;
export declare const withTelegramRuntimeStateTransaction: TelegramRuntimeStateTransaction;
export type TelegramRuntimeStateSection = "transport" | "workspace" | "admission" | "runtime";
type TelegramRuntimeStateProfile = Partial<Record<TelegramRuntimeStateSection, unknown>>;
interface TelegramRuntimeStateFile {
    version: 2;
    profiles: Record<string, TelegramRuntimeStateProfile>;
}
type TelegramRuntimeStateReadCondition = "initial-unlinked" | "initial-replaced" | "device-mismatch" | "inode-mismatch" | "opened-links" | "opened-type" | "opened-mode" | "post-read-device-mismatch" | "post-read-inode-mismatch" | "post-read-size-mismatch" | "post-read-mtime-mismatch" | "post-read-ctime-mismatch";
export declare class TelegramRuntimeStateError extends Error {
    readonly code: "invalid" | "authority-changed" | "publication-unknown";
    readonly readCondition: TelegramRuntimeStateReadCondition | undefined;
    readonly observedReplacement: boolean;
    constructor(code: TelegramRuntimeStateError["code"], message: string, options?: ErrorOptions & {
        readCondition?: TelegramRuntimeStateReadCondition;
        detachedReplacement?: boolean;
    });
}
/** Strict, observational envelope read; section owners validate their own payloads. Legacy state is never adopted here. */
export declare function readTelegramRuntimeState(path: string, observeDecoded?: (value: unknown) => void): TelegramRuntimeStateFile;
/**
 * One private reuse slot for a validated read-only runtime-state projection, keyed by exact path and scope.
 * Reuse requires a strict stable source identity before and after the read; errors and unreliable identities
 * explicitly clear the slot. Each factory instance owns its slot; no state is shared across instances.
 */
export declare function createTelegramRuntimeStateReadCache<T>(read: (path: string) => T): (path: string, scope: string) => T;
/** Connection preparation may wait for State, but never repeats validation or reset after entry. */
export declare function prepareTelegramRuntimeState(path: string, validateProfile: Parameters<typeof resetDamagedTelegramRuntimeState>[1], assertCurrent: () => void, transact: TelegramRuntimeStateTransaction, inspect?: TelegramRuntimeStateResetInspection): boolean | Promise<boolean>;
type TelegramRuntimeStateResetInspection = (state: TelegramRuntimeStateFile, resetting: boolean) => void;
/**
 * Operator-approved optimistic recovery before leader acquisition: when the shared envelope, any transport section or a
 * caller-validated section is damaged, publish a fresh empty envelope instead of refusing. All profiles lose runtime
 * continuity. Filesystem access errors are not damage and still throw. Returns whether a reset was published.
 */
export declare function resetDamagedTelegramRuntimeState(path: string, validateProfile?: (profile: string, sections: Readonly<TelegramRuntimeStateProfile>) => void, assertAuthority?: () => void, transact?: TelegramRuntimeStateTransaction, inspect?: TelegramRuntimeStateResetInspection): boolean;
/** Pure section reducer: receives the stored section and its profile, returns the next section and result. */
export type TelegramRuntimeStateSectionReducer<T> = (current: unknown, observed: Readonly<TelegramRuntimeStateProfile>) => TelegramRuntimeStateMutation<T>;
export interface TelegramRuntimeStateMutation<T> {
    value: unknown;
    result: T;
}
interface TelegramRuntimeStatePublicationOptions {
    stateTransaction?: TelegramRuntimeStateTransaction;
    transactionOptions?: TelegramRuntimeStateTransactionOptions;
    /** Exact domain authority, recaptured by the caller before invoking this synchronous transaction. */
    isCurrent: () => boolean;
    onPublicationBoundary?: (boundary: "before-write" | "after-write-before-rename" | "after-rename") => void;
    publishRename?: typeof renameSync;
}
export interface TelegramOwnedStatePublicationOptions extends TelegramRuntimeStatePublicationOptions {
    /** Optional caller-bound physical/logical identity; a mismatch cannot redirect an owner grant. */
    expectedScope?: {
        path: string;
        profile: string;
    };
    stateLoan?: TelegramRuntimeStateTransaction;
}
/**
 * One physical read/check/write transaction for one named section. The caller supplies domain policy; copies expose
 * current sibling facts without granting writes to them. No await, nested transaction, repair or legacy import.
 */
export declare function mutateTelegramRuntimeStateSection<T>(path: string, profile: string, section: TelegramRuntimeStateSection, mutate: TelegramRuntimeStateSectionReducer<T>, options: TelegramRuntimeStatePublicationOptions): T;
export declare function writeLocks(path: string, locks: Record<string, unknown>): void;
export declare function parseTelegramLockEntry(value: unknown): TelegramLockEntry | undefined;
/** Exact owner identity (pid, cwd, instance, leader epoch, runtime generation); absent entries never match. */
export declare function isSameTelegramLockOwner(current: TelegramLockEntry | undefined, expected: TelegramLockEntry | undefined): boolean;
/** Offline only: the operator must exclude every live poller before retiring an exact pre-witness owner. */
export declare function retireTelegramOfflineLegacyTransportOwner(path: string, profile: string, expected: {
    pid: number;
    instanceId: string;
    leaderEpoch: string;
}): boolean;
/** Pin the published Worker of an authenticated registration, not a path supplied by a delivery. */
export declare function captureTelegramWorkerInputSource(lock: Pick<TelegramLockRuntime<TelegramLockContext>, "getStorageScope" | "captureFollowerRegistrationScope">, registeredOwner: TelegramLockEntry, transact: TelegramRuntimeStateTransaction): {
    journalPath: string;
    profile: string;
    assertCurrent: () => void;
    acquire<T>(operation: () => T): T;
};
/** Only an observed local stop can turn Worker startup cancellation into a drain receipt. */
export declare class TelegramElectedWorkerStopError extends Error {
    constructor();
}
/** Claim one Worker endpoint for an already elected epoch, never elect or release an owner. */
export declare function claimTelegramElectedWorkerTransport(input: {
    path: string;
    profile: string;
    owner: TelegramLockEntry;
    endpoint: string;
    isBootCurrent: () => boolean;
}): Promise<{
    replaceMode(): {
        isCurrent: () => boolean;
        assertCurrent: () => void;
        seal(): {
            reason: "owner-absent" | "owner-mismatch" | "owner-replaced" | "transport-mismatch" | "state-interrupted" | "state-invalid" | "state-unavailable";
            observations: number;
            stateReadCondition?: TelegramRuntimeStateReadCondition;
        } | undefined;
        withOwnedTransport: <T>(operation: () => T, mode?: "try") => T;
        withRequestIssuance: (operation: () => Promise<Response>, mode?: "try") => Promise<Response>;
        publishIfOwned<T>(section: "workspace" | "runtime", mutate: TelegramRuntimeStateSectionReducer<T>, publication: TelegramOwnedStatePublicationOptions): TelegramOwnedStatePublicationResult<T>;
        commitEndpointPublication(commit: () => void): Promise<boolean>;
    };
    isCurrent: () => boolean;
    assertCurrent: () => void;
    seal(): {
        reason: "owner-absent" | "owner-mismatch" | "owner-replaced" | "transport-mismatch" | "state-interrupted" | "state-invalid" | "state-unavailable";
        observations: number;
        stateReadCondition?: TelegramRuntimeStateReadCondition;
    } | undefined;
    withOwnedTransport: <T>(operation: () => T, mode?: "try") => T;
    withRequestIssuance: (operation: () => Promise<Response>, mode?: "try") => Promise<Response>;
    publishIfOwned<T>(section: "workspace" | "runtime", mutate: TelegramRuntimeStateSectionReducer<T>, publication: TelegramOwnedStatePublicationOptions): TelegramOwnedStatePublicationResult<T>;
    commitEndpointPublication(commit: () => void): Promise<boolean>;
}>;
export declare function createTelegramLockRuntime<TContext extends TelegramLockContext>(options?: TelegramLockRuntimeOptions): TelegramLockRuntime<TContext> & {
    capturePollingOwner(session: TelegramOwnedStateSessionPort<TContext>): () => boolean;
    commitEndpointPublication(commit: () => void): Promise<boolean>;
};
interface TelegramLockedPollingStartOptions {
    handoffOwner?: TelegramLockEntry;
    assertAuthority?: () => void;
    force?: boolean;
    forceFreshLeaderThread?: boolean;
    /** Automatic stale-owner recovery cannot provision an unremembered Thread. */
    automaticStartup?: TelegramAutomaticStartup;
    requestedThreadName?: string;
    election?: {
        expectedOwner?: TelegramLockEntry;
        unresponsive?: boolean;
        operatorTransfer?: () => boolean;
    };
    onAcquired?: () => Promise<void> | void;
}
type TelegramLockedPollingStartResult = {
    ok: true;
    message?: string;
    canTakeover?: false;
} | {
    ok: false;
    message: string;
    canTakeover?: boolean;
    owner?: string;
};
type TelegramConnectionProfiles = {
    selected: string;
    outgoing?: string;
    inspectOnly?: true;
};
export interface TelegramLockedPollingRuntime<TContext extends TelegramLockContext> {
    start: (ctx: TContext, options?: TelegramLockedPollingStartOptions) => Promise<TelegramLockedPollingStartResult>;
    /** Explicit-connect preparation before profile teardown; does not acquire transport or grant cleanup authority. */
    prepareConnection: (ctx: TContext, isCurrent: () => boolean, profiles?: TelegramConnectionProfiles) => boolean | Promise<boolean>;
    stop: () => Promise<string>;
    /** Capture one disconnect attempt before cleanup awaits; a newer start revokes it. */
    captureStop: () => {
        isCurrent: () => boolean;
        stop: () => Promise<string>;
    };
    suspend: () => Promise<void>;
    isSuspended: () => boolean;
    /** Fence one owned polling generation; suspension, restart, conflict or lock loss revokes it. */
    captureTransportAuthority: (ctx: TContext) => (() => boolean) | undefined;
    /** Capture the owner's real startup context without lending it to a caller; observed loss is terminal. */
    captureCurrentTransportAuthority: () => (() => boolean) | undefined;
    onPersistentConflict: (ctx: TContext, count: number, worker?: {
        owner: TelegramLockEntry;
        assertCurrent: () => void;
    }) => Promise<void>;
    onSessionStart: (_event: unknown, ctx: TContext) => Promise<void>;
    registerFollowerWithOwner?: (ctx: TContext, owner: TelegramLockEntry, options?: TelegramFollowerRegistrationOptions) => TelegramFollowerRegistrationResult | Promise<TelegramFollowerRegistrationResult>;
    restoreFollowerWithOwner?: (ctx: TContext, owner: TelegramLockEntry) => boolean | undefined | Promise<boolean | undefined>;
    stopFollowerRegistration?: () => void;
}
interface TelegramLockedPollingRuntimeDeps<TContext extends TelegramLockContext> {
    lock: TelegramLockRuntime<TContext>;
    /** Optimistically replaces a damaged shared runtime state before a non-election acquisition. */
    resetDamagedState?: (assertCurrent: () => void, profiles: TelegramConnectionProfiles) => boolean | Promise<boolean>;
    /** Observe admission without granting reset or cleanup authority on automatic starts. */
    assertConnectionAdmission?: (path: string, profiles: TelegramConnectionProfiles) => void;
    captureConfigScope?: (profile?: string, options?: {
        allowCursorCutover: true;
    }) => () => boolean;
    captureStorageScope?: (expected?: {
        path: string;
        profile: string;
    }) => () => boolean;
    /** Existing profile-derived locator for owners that do not publish an endpoint in their transport row. */
    getLeaderEndpoint?: () => string;
    hasBotToken: () => boolean;
    getBotTokenDiagnostic?: () => string | undefined;
    canStartPolling?: (ctx: TContext) => boolean;
    /** Read-only session eligibility before replacing stale transport continuity. */
    canAutoStartSession?: (ctx: TContext, mode: TelegramAutomaticStartup) => Promise<boolean>;
    isContextCurrent?: (ctx: TContext) => boolean;
    /** Actual session identity from the host owner; captured at polling startup, never synthesized by Delivery. */
    getSessionId?: (ctx: TContext) => string | undefined;
    formatStartBlockedMessage?: (ctx: TContext) => string;
    startPolling: (ctx: TContext, options?: TelegramLockedPollingStartOptions, replacedUnresponsive?: boolean) => void | Promise<void>;
    stopPolling: () => Promise<void>;
    registerFollowerWithOwner?: (ctx: TContext, owner: TelegramLockEntry, options?: TelegramFollowerRegistrationOptions) => TelegramFollowerRegistrationResult | Promise<TelegramFollowerRegistrationResult>;
    restoreFollowerWithOwner?: (ctx: TContext, owner: TelegramLockEntry) => boolean | undefined | Promise<boolean | undefined>;
    stopFollowerRegistration?: () => void;
    /** Threaded Mode takeover evidence after failed follower registration; replaces the retired file heartbeat. */
    proveOwnerUnresponsive?: (owner: TelegramLockEntry) => Promise<boolean>;
    onTransportAvailabilityChanged?: () => void;
    transportMonitor?: {
        start: (ctx: TContext) => void;
        stop: () => void;
    };
    updateStatus: (ctx: TContext) => void;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
    ownershipCheckMs?: number;
    ownershipRefreshMs?: number;
    /** Monotonic original-attempt readiness clock; native registration keeps its independent ACK timeout. */
    readinessClock?: () => number;
    waitForReadiness?: (ms: number) => Promise<void>;
}
export declare function createTelegramLockedPollingRuntime<TContext extends TelegramLockContext>(deps: TelegramLockedPollingRuntimeDeps<TContext>): TelegramLockedPollingRuntime<TContext>;
export {};
