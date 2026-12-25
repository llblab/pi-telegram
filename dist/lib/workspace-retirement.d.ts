/**
 * Workspace slot rotation
 * Zones: telegram, workspace identity, lifecycle
 * Owns fail-closed protection, demand-driven pressure retirement, exact-intent admission,
 * successor recovery, and one-shot cleanup independent of durable slot release.
 */
import { type TelegramJournalNamespaceInspection, type TelegramUpdateJournalStore, type TelegramUpdateJournalEntry, type TelegramUpdateJournalQueueOwnerIdentity } from "./journal.ts";
import { type TelegramTarget } from "./target.ts";
import { type TelegramWorkspaceThreadDeletionTransport } from "./telegram-api.ts";
import { type TelegramTopicTargetStore, type TelegramWorkspaceExternalProtectionEvidence, type TelegramWorkspaceJournalSource, type TelegramWorkspaceProtectionState, type TelegramWorkspaceRetirementIntent, type TelegramWorkspaceRevokedWriter, type TelegramWorkspaceThreadBinding } from "./threads.ts";
import { type TelegramWorkspaceAdmissionLedger, type TelegramWorkspaceAdmissionScope, type TelegramWorkspaceDeletionPermit } from "./workspace-admission.ts";
import { type TelegramWorkspaceSlotTargetIdentity } from "./workspace-slots.ts";
export interface TelegramWorkspaceOperationGate {
    runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
}
export declare function createTelegramWorkspaceOperationGate(): TelegramWorkspaceOperationGate;
export type TelegramWorkspaceOperationRunner = <T>(input: {
    assertCurrent?: () => void;
    operationId: string;
    operationKind: string;
    scopes: readonly TelegramWorkspaceAdmissionScope[];
}, operation: () => Promise<T>) => Promise<T>;
export interface TelegramWorkspaceOperationRuntime extends TelegramWorkspaceOperationGate {
    run: TelegramWorkspaceOperationRunner;
}
export declare function createTelegramWorkspaceOperationRuntime(input?: {
    gate?: TelegramWorkspaceOperationGate;
    getWorkspaceAdmission?: () => Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission"> | undefined;
    onReleaseError?: (error: unknown, operationKind: string) => void;
}): TelegramWorkspaceOperationRuntime;
export interface TelegramWorkspaceJournalProtectionCapture {
    sources: TelegramWorkspaceJournalProtectionSource[];
    complete: boolean;
}
type TelegramWorkspaceProtectionEntry = {
    update: unknown;
} & Partial<Pick<TelegramUpdateJournalEntry, "queueHandoff" | "queueOwner">>;
interface TelegramWorkspaceJournalReader {
    recoveryKey?: string;
    journal: {
        read: () => {
            entries: readonly TelegramWorkspaceProtectionEntry[];
        };
    };
    readForProtection?: () => {
        entries: readonly TelegramWorkspaceProtectionEntry[];
    };
}
export declare function captureTelegramWorkspaceJournalProtectionSources(input: {
    binding: TelegramWorkspaceThreadBinding;
    resolveLeader: () => TelegramWorkspaceJournalReader | undefined;
    createFollowerResolver: (journalBindingKey: string) => () => TelegramWorkspaceJournalReader | undefined;
    createSessionResolver?: (recipientBindingKey: string, sessionId: string) => () => TelegramWorkspaceJournalReader | undefined;
    withJournalReference?: <T>(binding: TelegramWorkspaceJournalReader, operation: () => T) => T;
    namespace?: TelegramJournalNamespaceInspection;
    discovery?: {
        paths: readonly string[];
        complete: boolean;
        createResolver: (path: string) => () => TelegramWorkspaceJournalReader | undefined;
    };
    /** Snapshot-scoped reuse of binding-independent (shared/discovered) source reads. */
    sharedSourceReads?: Map<string, TelegramWorkspaceJournalProtectionSource>;
}): TelegramWorkspaceJournalProtectionCapture;
export type TelegramWorkspaceJournalProtectionSource = {
    kind: "available";
    scope: {
        kind: "shared";
    } | {
        kind: "binding";
        bindingKey: string;
        journalBindingKey: string;
        sessionId?: string;
    } | {
        kind: "discovered";
        path: string;
    };
    entries: readonly TelegramWorkspaceProtectionEntry[];
} | {
    kind: "unknown" | "missing-session";
    scope: {
        kind: "shared";
    } | {
        kind: "binding";
        bindingKey: string;
        journalBindingKey: string;
        sessionId?: string;
    } | {
        kind: "discovered";
        path: string;
    };
};
export declare function resolveTelegramWorkspaceAcceptedWorkProtection(input: {
    binding: TelegramWorkspaceThreadBinding;
    localAcceptedTargets: readonly {
        chatId: number;
        threadId?: number;
    }[];
    journalSources: readonly TelegramWorkspaceJournalProtectionSource[];
    sourcesComplete: boolean;
}): TelegramWorkspaceProtectionState;
export type TelegramWorkspaceJournalPruneResult = {
    kind: "committed";
    binding: TelegramWorkspaceThreadBinding;
    removedKeys: string[];
    removedSources?: TelegramWorkspaceJournalSource[];
} | {
    kind: "blocked";
    reason: "incomplete-evidence" | "writer-not-quiescent" | "state-changed" | "publication-refused";
};
export declare function pruneTelegramWorkspaceJournalEvidence(input: {
    store: Pick<TelegramTopicTargetStore, "commitWorkspaceJournalEvidence" | "persistWorkspaceJournalEvidence">;
    binding: TelegramWorkspaceThreadBinding;
    /** Capture fresh source evidence after admission, not a snapshot taken before the lease. */
    capture: () => TelegramWorkspaceJournalProtectionCapture;
    runExclusive: TelegramWorkspaceOperationGate["runExclusive"];
    getJournalWriterProtection: (journalBindingKey: string) => TelegramWorkspaceProtectionState;
    getLeaderEpoch: () => number | string | undefined;
    getProfileKey: () => string;
    admission: Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission">;
    isCurrent?: () => boolean;
    onAdmissionReleaseError?: (error: unknown) => void;
}): Promise<TelegramWorkspaceJournalPruneResult>;
export declare function captureTelegramWorkspaceExternalProtection(input: {
    binding: TelegramWorkspaceThreadBinding;
    getLiveOwnerProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceProtectionState;
    getLocalAcceptedTargets: (binding: TelegramWorkspaceThreadBinding) => {
        targets: readonly TelegramTarget[];
        complete: boolean;
    };
    captureJournalSources: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceJournalProtectionCapture;
    getDeliveryAuthorityProtection?: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceProtectionState;
}): TelegramWorkspaceExternalProtectionEvidence;
interface TelegramWorkspaceProtectionObserverDeps {
    listFollowers: () => readonly {
        target?: TelegramTarget;
        instanceId?: string;
        profileKey?: string;
        pid?: number;
        processBirthId?: string;
        sessionGeneration?: number;
    }[];
    getActiveTurnTarget: () => TelegramTarget | undefined;
    getQueuedItems: () => readonly {
        chatId: number;
        target?: TelegramTarget;
    }[];
    resolveLeaderJournal: () => TelegramWorkspaceJournalReader | undefined;
    createFollowerJournalResolver: (journalBindingKey: string) => () => TelegramWorkspaceJournalReader | undefined;
    createSessionJournalResolver?: (recipientBindingKey: string, sessionId: string) => () => TelegramWorkspaceJournalReader | undefined;
    discoverFollowerJournals?: () => {
        paths: readonly string[];
        complete: boolean;
    };
    /** Strict read-only namespace evidence; it never substitutes for writer closure. */
    inspectJournalNamespace?: () => TelegramJournalNamespaceInspection;
    createJournalPathResolver?: (path: string) => () => TelegramWorkspaceJournalReader | undefined;
    withJournalReference?: <T>(binding: TelegramWorkspaceJournalReader, operation: () => T) => T;
    getJournalWriterProtection?: (journalBindingKey: string) => TelegramWorkspaceProtectionState;
    getDeliveryAuthorityProtection?: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceProtectionState;
}
export interface TelegramWorkspaceProtectionObserver {
    capture: ((binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence) & {
        withSnapshot?: <T>(capture: () => T) => T;
        captureForColdDetach?: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
        /** Selection only: caller must hold exclusive revocation admission and independently
         * validate the exact pruned registration, custody, and delivery before detaching. */
        getPrunedWriterProtection?: (binding: TelegramWorkspaceThreadBinding, writer: TelegramWorkspaceRevokedWriter) => TelegramWorkspaceProtectionState;
        captureJournalSources?: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceJournalProtectionCapture;
        getJournalWriterProtection?: (journalBindingKey: string) => TelegramWorkspaceProtectionState;
    };
    captureJournalSources: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceJournalProtectionCapture;
    getJournalWriterProtection: (journalBindingKey: string) => TelegramWorkspaceProtectionState;
}
/** Shared read-only observer: protection and metadata pruning use the same scoped evidence path. */
export declare function createTelegramWorkspaceProtectionObserver(deps: TelegramWorkspaceProtectionObserverDeps): TelegramWorkspaceProtectionObserver;
/** Callable protection view retained for callers that need no metadata observation ports. */
export declare function createTelegramWorkspaceExternalProtectionCapture(deps: TelegramWorkspaceProtectionObserverDeps): TelegramWorkspaceProtectionObserver["capture"];
export declare function createTelegramWorkspaceJournalEvidencePruner(deps: TelegramWorkspaceOperationGate & {
    store: TelegramTopicTargetStore;
    getAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
    getLeaderEpoch: () => number | string | undefined;
    protection: Pick<TelegramWorkspaceProtectionObserver, "captureJournalSources" | "getJournalWriterProtection">;
}): (binding: TelegramWorkspaceThreadBinding, isCurrent: () => boolean) => Promise<TelegramWorkspaceJournalPruneResult>;
export declare function isCurrentTelegramWorkspaceBinding(store: Pick<TelegramTopicTargetStore, "listWorkspaceBindings">, expected: TelegramWorkspaceThreadBinding): boolean;
export interface TelegramWorkspaceDeadQueueJournalBinding {
    recoveryKey?: string;
    readForProtection?: () => {
        entries: readonly TelegramUpdateJournalEntry[];
    };
    journal: Pick<TelegramUpdateJournalStore, "recoverDeadQueueOwner">;
}
export type TelegramWorkspaceDeadQueueReclamation = {
    kind: "not-needed";
} | {
    kind: "recovered";
    receipts: number;
    updateIds: number[];
} | {
    kind: "blocked";
    reason: "authority-changed" | "live-owner" | "local-work" | "incomplete-source" | "unsupported-custody" | "owner-alive" | "owner-unverifiable" | "mutation-refused" | "protection-retained";
};
/**
 * Demand-only preparation for pressure retirement. Every removed group is still
 * owned by the journal's exact dead-owner CAS; this function never clears local
 * queue memory or turns unknown evidence into deletion authority.
 */
export declare function createTelegramWorkspaceDeadOwnerQueueReclaimer(deps: {
    getExternalProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    getActiveTurnTarget: () => TelegramTarget | undefined;
    getQueuedItems: () => readonly {
        chatId: number;
        target?: TelegramTarget;
    }[];
    resolveLeaderJournal: () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
    createFollowerJournalResolver: (journalBindingKey: string) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
    createSessionJournalResolver?: (recipientBindingKey: string, sessionId: string) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
    discoverFollowerJournals?: () => {
        paths: readonly string[];
        complete: boolean;
    };
    createJournalPathResolver?: (path: string) => () => TelegramWorkspaceDeadQueueJournalBinding | undefined;
    withJournalReference?: <T>(binding: TelegramWorkspaceDeadQueueJournalBinding, operation: () => T) => T;
    getRecoveryOwner: () => TelegramUpdateJournalQueueOwnerIdentity;
    getQueueOwnerLiveness: (owner: {
        processId: number;
        processBirthId: string;
    }) => "alive" | "dead" | "unverifiable";
    isBindingCurrent: (binding: TelegramWorkspaceThreadBinding) => boolean;
    onMutationError?: (error: unknown) => void;
}): (binding: TelegramWorkspaceThreadBinding, isCurrent: () => boolean) => Promise<TelegramWorkspaceDeadQueueReclamation>;
export type TelegramWorkspaceRetirementAdoption = {
    kind: "adopted";
    intent: TelegramWorkspaceRetirementIntent;
} | {
    kind: "blocked";
    reason: "intent-conflict" | "profile-changed" | "binding-changed" | "protection-changed" | "commit-rejected";
};
export declare function adoptTelegramWorkspaceRetirementIntent(input: {
    store: Pick<TelegramTopicTargetStore, "captureWorkspaceSlotOccupancy" | "listWorkspaceBindings" | "listWorkspaceRetirementIntents" | "replaceWorkspaceRetirementIntent">;
    intent: TelegramWorkspaceRetirementIntent;
    getExternalProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    getLeaderEpoch: () => number | string | undefined;
    getProfileKey: () => string;
    isCurrent?: () => boolean;
    runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
}): Promise<TelegramWorkspaceRetirementAdoption>;
export type TelegramWorkspaceRetirementExecution = {
    kind: "retired";
    bindingKey: string;
    slot: string;
} | {
    kind: "cancelled";
    reason: "delete-rejected";
} | {
    kind: "retained";
    reason: "stale-intent" | "protection-changed" | "admission-active" | "fence-conflict" | "permit-unavailable" | "authority-changed" | "commit-rejected" | "fence-release-unconfirmed";
};
export declare function executeTelegramWorkspaceRetirement(input: {
    store: Pick<TelegramTopicTargetStore, "captureWorkspaceSlotOccupancy" | "listWorkspaceBindings" | "listWorkspaceRetirementIntents" | "commitWorkspaceRetirement" | "removeWorkspaceRetirementIntent" | "markStaleByTarget" | "persist">;
    admission: Pick<TelegramWorkspaceAdmissionLedger, "getOwner" | "read" | "acquireRetirementFence" | "acquireFenceWhenCurrent" | "settlementPhase" | "adoptRetirementFence" | "issueDeletionPermit" | "completeReleasedSlot" | "completeRejectedRetirementFence" | "releaseUnissuedRetirementFence" | "completeRetirementFence">;
    intent: TelegramWorkspaceRetirementIntent;
    getExternalProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    getLeaderEpoch: () => number | string | undefined;
    getProfileKey: () => string;
    isCurrent?: () => boolean;
    runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
    deleteForumTopic: (permit: TelegramWorkspaceDeletionPermit, body: {
        chat_id: number;
        message_thread_id: number;
    }, options: {
        maxAttempts: 1;
    }) => Promise<unknown>;
    onCleanup?: (outcome: "confirmed" | "rejected" | "unconfirmed", target: TelegramTarget) => void;
}): Promise<TelegramWorkspaceRetirementExecution>;
export type TelegramWorkspaceRetirementPreparation = {
    kind: "ready";
    intent: TelegramWorkspaceRetirementIntent;
} | {
    kind: "not-needed";
    reason: "free-capacity";
} | {
    kind: "blocked";
    reason: "invalid-state" | "protected-capacity" | "recent-activity" | "state-changed" | "existing-intent-conflict" | "stale-intent";
};
export interface TelegramWorkspaceRetirementExpectedVictim {
    bindingKey: string;
    slot: string;
    target: TelegramWorkspaceSlotTargetIdentity;
}
export interface TelegramWorkspaceRetirementPreparationDeps {
    store: Pick<TelegramTopicTargetStore, "captureWorkspaceSlotOccupancy" | "listWorkspaceBindings" | "listWorkspaceRetirementIntents" | "upsertWorkspaceRetirementIntent" | "removeWorkspaceRetirementIntent" | "persist">;
    getExternalProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    getLeaderEpoch: () => number | string | undefined;
    getProfileKey: () => string;
    isCurrent?: () => boolean;
    getNowMs?: () => number;
    expectedVictim?: TelegramWorkspaceRetirementExpectedVictim;
}
export declare function canResetPressureJournal(listBindings: () => readonly TelegramWorkspaceThreadBinding[], listFollowers: () => readonly {
    slot?: string;
}[], getProfileName: () => string | undefined, path: string): boolean;
export declare function isTelegramWorkspaceDetachedPressureAgeMet(signalMs: number | undefined, nowMs: number): boolean;
/** Detachment does not refresh genuine slot-use history. */
export declare function getTelegramWorkspaceDetachedVictimRankMs(binding: TelegramWorkspaceThreadBinding, nowMs: number): number | undefined;
export declare function prepareTelegramWorkspaceRetirement(deps: TelegramWorkspaceRetirementPreparationDeps): Promise<TelegramWorkspaceRetirementPreparation>;
export type TelegramWorkspaceRetirementLifecycleResult = TelegramWorkspaceRetirementExecution | Extract<TelegramWorkspaceRetirementPreparation, {
    kind: "not-needed";
}> | {
    kind: "blocked";
    stage: "preparation" | "adoption";
    reason: string;
};
export declare function runTelegramWorkspaceRetirementLifecycle(input: {
    store: TelegramWorkspaceRetirementPreparationDeps["store"] & Pick<TelegramTopicTargetStore, "replaceWorkspaceRetirementIntent" | "commitWorkspaceRetirement" | "isRetiredWorkspaceTarget" | "markStaleByTarget">;
    getExternalProtection: (binding: TelegramWorkspaceThreadBinding) => TelegramWorkspaceExternalProtectionEvidence;
    getLeaderEpoch: () => number | string | undefined;
    getProfileKey: () => string;
    isCurrent?: () => boolean;
    getNowMs?: () => number;
    expectedVictim?: TelegramWorkspaceRetirementExpectedVictim;
    runExclusive: <T>(operation: () => Promise<T>) => Promise<T>;
    admission: Parameters<typeof executeTelegramWorkspaceRetirement>[0]["admission"];
    deleteForumTopic: Parameters<typeof executeTelegramWorkspaceRetirement>[0]["deleteForumTopic"];
    onCleanup?: Parameters<typeof executeTelegramWorkspaceRetirement>[0]["onCleanup"];
}): Promise<TelegramWorkspaceRetirementLifecycleResult>;
export type TelegramWorkspaceCapacityRunner = <T>(operation: () => Promise<T>) => Promise<T>;
export interface TelegramWorkspaceSlotRotationPorts extends TelegramWorkspaceOperationGate {
    getAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
    deleteThread: TelegramWorkspaceThreadDeletionTransport;
    /** Best effort after durable release; cannot block admission of its replacement. */
    settleReleasedJournalSources?: (isCurrent: () => boolean) => Promise<void>;
    shouldDeleteReleasedThread?: () => Promise<boolean> | boolean;
    recoverDamagedJournal?: (isCurrent: () => boolean) => Promise<boolean>;
    /** Returns the exact revoked victim; undefined leaves ordinary detached rotation in charge. */
    selectAndRevokePrunedWriter?: (isCurrent: () => boolean) => Promise<TelegramWorkspaceRetirementExpectedVictim | undefined>;
    pruneJournalEvidence?: (binding: TelegramWorkspaceThreadBinding, isCurrent: () => boolean) => Promise<TelegramWorkspaceJournalPruneResult>;
    reclaimDeadOwnerQueuedWork?: (binding: TelegramWorkspaceThreadBinding, isCurrent: () => boolean) => Promise<TelegramWorkspaceDeadQueueReclamation>;
}
/** Retry allocation once, only after the failed operation released all ordinary leases. */
export declare function createTelegramWorkspaceSlotRotation(input: TelegramWorkspaceSlotRotationPorts & {
    getSessionGeneration?: () => number;
    onReleaseError?: (error: unknown, operationKind: string) => void;
    store: TelegramTopicTargetStore;
    getLeaderEpoch: () => number | string | undefined;
    /** Live occupancy may refuse a fresh rotation before any journal recovery. */
    assertLiveCapacityAllowsRotation?: () => void;
    releaseInactiveAssignment?: (isCurrent: () => boolean) => Promise<TelegramTarget | "free" | undefined>;
    getExternalProtection: TelegramWorkspaceProtectionObserver["capture"];
    recordEvent: (message: string, details: Record<string, unknown>) => void;
}): TelegramWorkspaceCapacityRunner;
export {};
