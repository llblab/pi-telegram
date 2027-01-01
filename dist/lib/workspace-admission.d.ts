/**
 * Durable Telegram Workspace admission and retirement fencing
 * Zones: telegram workspace identity, filesystem authority, process recovery
 * Owns profile-scoped admission leases, destructive fences, and deletion permits
 * Excludes journal/API operations, retirement policy, and binding persistence
 */
import { type PathLike } from "node:fs";
import { readTelegramRuntimeState, type TelegramRuntimeStateTransaction } from "./locks.ts";
import { type TelegramProcessLiveness } from "./process-identity.ts";
import { type TelegramTarget } from "./target.ts";
export interface TelegramWorkspaceAdmissionOwner {
    processId: number;
    processBirthId: string;
}
export type TelegramWorkspaceAdmissionScope = {
    kind: "target";
    target: TelegramTarget & {
        threadId: number;
    };
} | {
    kind: "chat";
    chatId: number;
} | {
    kind: "profile";
};
interface TelegramWorkspaceAdmissionLease {
    operationId: string;
    operationKind: string;
    profileKey: string;
    scope: TelegramWorkspaceAdmissionScope;
    owner: TelegramWorkspaceAdmissionOwner;
    acquiredAtMs: number;
}
type TelegramWorkspaceDestructiveFenceKind = "pressure-retirement" | "manual-thread-cleanup" | "journal-writer-closure";
export type TelegramWorkspaceDeletionFenceKind = Exclude<TelegramWorkspaceDestructiveFenceKind, "journal-writer-closure">;
interface TelegramWorkspaceJournalWriterClosureFence {
    destructiveKind: "journal-writer-closure";
    phase: "fenced";
    operationId: string;
    profileKey: string;
    recoveryKey: string;
    owner: TelegramWorkspaceAdmissionOwner;
    requestedAtMs: number;
    acquiredAtMs: number;
}
export declare function normalizeTelegramWorkspaceJournalWriterClosureFence(value: unknown, profileKey: string): TelegramWorkspaceJournalWriterClosureFence | undefined;
interface TelegramWorkspaceJournalWriterProtocolMode {
    version: 1;
    protocol: "custody-v3";
    profileKey: string;
    recoveryKey: string;
    startupAuthorityId: string;
    closureOperationId: string;
    writerInventorySha256: string;
    installedBy: TelegramWorkspaceAdmissionOwner;
    installedAtMs: number;
}
export declare function normalizeTelegramWorkspaceJournalWriterProtocolMode(value: unknown, profileKey: string): TelegramWorkspaceJournalWriterProtocolMode | undefined;
interface TelegramWorkspaceRetirementFenceBase {
    destructiveKind?: TelegramWorkspaceDeletionFenceKind;
    operationId: string;
    retirementIntentId: string;
    profileKey: string;
    bindingKey: string;
    /** Null is admitted only for explicit manual cleanup of a slotless binding. */
    slot: string | null;
    target: TelegramTarget & {
        threadId: number;
    };
    leaderEpoch: number | string;
    retirementRequestedAtMs: number;
    owner: TelegramWorkspaceAdmissionOwner;
    acquiredAtMs: number;
}
export type TelegramWorkspaceRetirementFence = (TelegramWorkspaceRetirementFenceBase & {
    phase: "fenced";
}) | (TelegramWorkspaceRetirementFenceBase & {
    phase: "deletion-issued";
    deletionIssuedAtMs: number;
}) | (TelegramWorkspaceRetirementFenceBase & {
    destructiveKind?: "pressure-retirement";
    phase: "deletion-rejected";
    deletionIssuedAtMs: number;
    rejectionConfirmedAtMs: number;
}) | (TelegramWorkspaceRetirementFenceBase & {
    phase: "commit-ready";
    absenceConfirmedAtMs: number;
    deletionIssuedAtMs?: number;
});
export type TelegramWorkspaceDestructiveFence = TelegramWorkspaceRetirementFence | TelegramWorkspaceJournalWriterClosureFence;
export declare function isTelegramWorkspaceRetirementFence(fence: TelegramWorkspaceDestructiveFence): fence is TelegramWorkspaceRetirementFence;
export interface TelegramWorkspaceDeletionPermit {
    readonly destructiveKind?: TelegramWorkspaceDeletionFenceKind;
    readonly operationId: string;
    readonly retirementIntentId: string;
    readonly profileKey: string;
    readonly bindingKey: string;
    readonly slot: string | null;
    readonly target: TelegramTarget & {
        threadId: number;
    };
    readonly leaderEpoch: number | string;
    readonly issuedAtMs: number;
}
type TelegramWorkspaceAdmissionAcquireResult = {
    kind: "acquired";
    lease: TelegramWorkspaceAdmissionLease;
    resumed: boolean;
} | {
    kind: "blocked";
    reason: "retirement-fenced" | "live-follower-revocation-conflict";
};
type TelegramWorkspaceRetirementFenceAcquireResult = {
    kind: "acquired";
    fence: TelegramWorkspaceRetirementFence;
    resumed: boolean;
} | {
    kind: "blocked";
    reason: "admission-active" | "retirement-active";
};
type TelegramWorkspaceJournalWriterProtocolInstallResult = {
    mode: TelegramWorkspaceJournalWriterProtocolMode;
    resumed: boolean;
};
type TelegramWorkspaceJournalWriterClosureAcquireResult = {
    kind: "acquired";
    fence: TelegramWorkspaceJournalWriterClosureFence;
    resumed: boolean;
} | {
    kind: "blocked";
    reason: "admission-active" | "retirement-active";
};
type TelegramWorkspaceDeletionPermitResult = {
    kind: "issued";
    fence: TelegramWorkspaceRetirementFence;
    permit: TelegramWorkspaceDeletionPermit;
} | {
    kind: "already-issued";
    fence: TelegramWorkspaceRetirementFence;
};
interface TelegramWorkspaceAdmissionLedgerSnapshot {
    profileKey: string;
    leases: TelegramWorkspaceAdmissionLease[];
    fence?: TelegramWorkspaceDestructiveFence;
    writerProtocolMode?: TelegramWorkspaceJournalWriterProtocolMode;
}
type TelegramWorkspaceAdmissionPublicationBoundary = "before-write" | "after-write-before-rename";
interface TelegramWorkspaceAdmissionLedgerOptions {
    path: string;
    /** Exact State section identity. Only direct fixture callers omit it to use a standalone file. */
    stateProfile?: string;
    stateTransaction?: TelegramRuntimeStateTransaction;
    profileKey: string;
    owner: TelegramWorkspaceAdmissionOwner;
    getNowMs?: () => number;
    getProcessLiveness?: (owner: TelegramWorkspaceAdmissionOwner) => TelegramProcessLiveness;
    publishRename?: (sourcePath: PathLike, destinationPath: PathLike) => void;
    onPublicationBoundary?: (boundary: TelegramWorkspaceAdmissionPublicationBoundary, path: string) => void;
    authorizeJournalWriterProtocolClosure?: (input: {
        mode: TelegramWorkspaceJournalWriterProtocolMode;
        closure: TelegramWorkspaceJournalWriterClosureFence;
    }) => boolean;
}
export declare class TelegramWorkspaceAdmissionError extends Error {
    readonly code: "invalid-input" | "invalid-state" | "state-unavailable" | "authority-changed" | "admission-blocked" | "publication-unknown";
    constructor(code: TelegramWorkspaceAdmissionError["code"], message: string, options?: ErrorOptions);
}
export declare function readTelegramWorkspaceAllocationFence(ledger: Pick<TelegramWorkspaceAdmissionLedger, "read">, assertCurrent: () => void): TelegramWorkspaceDestructiveFence | undefined;
type AdmissionPorts = Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission">;
declare const admissionPhase: unique symbol;
type AdmissionPhase = (run: (ports: AdmissionPorts) => void) => void | Promise<void>;
type FenceSettlement = Pick<TelegramWorkspaceAdmissionLedger, "confirmThreadCleanupAbsence" | "releaseUnissuedThreadCleanupFence" | "completeThreadCleanupFence" | "releaseUnissuedRetirementFence" | "completeReleasedSlot" | "completeRetirementFence" | "completeRejectedRetirementFence">;
export declare function settleTelegramWorkspaceFence<K extends keyof FenceSettlement>(ledger: Pick<TelegramWorkspaceAdmissionLedger, K | "settlementPhase">, method: K, expected: TelegramWorkspaceRetirementFence, isCurrent: () => boolean): Promise<ReturnType<FenceSettlement[K]>>;
export interface TelegramWorkspaceAdmissionLedger {
    settlementPhase?: (isCurrent: () => boolean, apply: (ports: FenceSettlement) => void) => void | Promise<void>;
    [admissionPhase]?: AdmissionPhase;
    getProfileKey: () => string;
    getOwner: () => TelegramWorkspaceAdmissionOwner;
    listReservedSlots: (assertAllocationCurrent?: () => void) => string[];
    read: () => TelegramWorkspaceAdmissionLedgerSnapshot;
    acquireAdmission: (input: {
        operationId: string;
        operationKind: string;
        scope: TelegramWorkspaceAdmissionScope;
    }) => TelegramWorkspaceAdmissionAcquireResult;
    releaseAdmission: (expected: TelegramWorkspaceAdmissionLease) => boolean;
    /** Acquire before dispatch; hold through exact turn settlement. */
    acquireActiveTurn: (target: TelegramTarget & {
        threadId: number;
    }) => {
        kind: "acquired";
        release: () => void | Promise<void>;
    } | Extract<TelegramWorkspaceAdmissionAcquireResult, {
        kind: "blocked";
    }>;
    /** Selector hint only; revocation must still acquire exact-target admission. */
    hasActiveTurn: (target: TelegramTarget & {
        threadId: number;
    }) => boolean;
    acquireJournalWriterClosure: (input: {
        operationId: string;
        recoveryKey: string;
        requestedAtMs: number;
    }) => TelegramWorkspaceJournalWriterClosureAcquireResult;
    releaseJournalWriterClosure: (expected: TelegramWorkspaceJournalWriterClosureFence) => boolean;
    installJournalWriterProtocolMode: (expected: TelegramWorkspaceJournalWriterClosureFence, input: {
        startupAuthorityId: string;
        writerInventorySha256: string;
    }) => TelegramWorkspaceJournalWriterProtocolInstallResult;
    acquireJournalWriterAdmission: (input: {
        operationId: string;
        recoveryKey: string;
        startupAuthorityId: string;
        closureOperationId: string;
        writerInventorySha256: string;
    }) => TelegramWorkspaceAdmissionAcquireResult;
    acquireRetirementFence: (input: {
        operationId: string;
        retirementIntentId: string;
        bindingKey: string;
        slot: string;
        target: TelegramTarget & {
            threadId: number;
        };
        leaderEpoch: number | string;
        retirementRequestedAtMs: number;
    }) => TelegramWorkspaceRetirementFenceAcquireResult;
    acquireThreadCleanupFence: (input: {
        operationId: string;
        cleanupWorkSetId: string;
        bindingKey: string;
        slot: string | null;
        target: TelegramTarget & {
            threadId: number;
        };
        leaderEpoch: number | string;
        cleanupRequestedAtMs: number;
    }) => TelegramWorkspaceRetirementFenceAcquireResult;
    acquireFenceWhenCurrent?: (input: Parameters<TelegramWorkspaceAdmissionLedger["acquireRetirementFence" | "acquireThreadCleanupFence"]>[0], isCurrent: () => boolean) => Promise<TelegramWorkspaceRetirementFenceAcquireResult | undefined>;
    adoptRetirementFence: (expected: TelegramWorkspaceRetirementFence, replacement: {
        owner: TelegramWorkspaceAdmissionOwner;
        leaderEpoch: number | string;
    }) => TelegramWorkspaceRetirementFence;
    adoptThreadCleanupFence: TelegramWorkspaceAdmissionLedger["adoptRetirementFence"];
    issueDeletionPermit: (expected: TelegramWorkspaceRetirementFence) => TelegramWorkspaceDeletionPermitResult;
    issueThreadCleanupDeletionPermit: TelegramWorkspaceAdmissionLedger["issueDeletionPermit"];
    confirmRetirementAbsence: (expected: TelegramWorkspaceRetirementFence) => TelegramWorkspaceRetirementFence;
    confirmThreadCleanupAbsence: TelegramWorkspaceAdmissionLedger["confirmRetirementAbsence"];
    /** Caller must have exact transport proof of rejection, never merely target presence. */
    confirmRetirementRejection: (expected: TelegramWorkspaceRetirementFence) => TelegramWorkspaceRetirementFence;
    /** Caller must first durably withdraw the exact rejected intent, retaining its binding. */
    completeRejectedRetirementFence: (expected: TelegramWorkspaceRetirementFence) => boolean;
    releaseUnissuedRetirementFence: (expected: TelegramWorkspaceRetirementFence) => boolean;
    releaseUnissuedThreadCleanupFence: TelegramWorkspaceAdmissionLedger["releaseUnissuedRetirementFence"];
    /** Pressure only, after durable removal of this exact binding and intent. Not an absence ACK. */
    completeReleasedSlot: (expected: TelegramWorkspaceRetirementFence) => boolean;
    completeRetirementFence: (expected: TelegramWorkspaceRetirementFence) => boolean;
    completeThreadCleanupFence: TelegramWorkspaceAdmissionLedger["completeRetirementFence"];
}
/** The elected transport Worker shares its hosting module's issuer so same-generation leases stay process-local. */
export declare function getTelegramWorkspaceAdmissionIssuer(): string;
export declare function adoptTelegramWorkspaceAdmissionIssuer(issuer: unknown): void;
export declare function resolveTelegramWorkspaceDestructiveFenceKind(fence: {
    destructiveKind?: TelegramWorkspaceDestructiveFenceKind;
}): TelegramWorkspaceDestructiveFenceKind;
export declare function assertTelegramConnectionAdmission(profiles: ReturnType<typeof readTelegramRuntimeState>["profiles"], affected: {
    selected: string;
    outgoing?: string;
}, resetting?: boolean): void;
/** Pure damage check for one consolidated admission section under its own stored profile key; throws when invalid. */
export declare function assertTelegramConsolidatedAdmissionSection(value: unknown, stateProfile: string): void;
export declare function createTelegramWorkspaceAdmissionOperationId(): string;
export declare function createTelegramWorkspaceAdmissionProfileKey(input: {
    profileName?: string;
    botToken: string;
}): string;
interface TelegramWorkspaceAdmissionRuntimeBinding {
    resolve: () => TelegramWorkspaceAdmissionLedger | undefined;
}
export declare function createTelegramWorkspaceAdmissionRuntimeBinding(input: {
    getProfileName: () => string | undefined;
    getBotToken: () => string | undefined;
    getStatePath: () => string;
    stateTransaction?: TelegramRuntimeStateTransaction;
    owner: TelegramWorkspaceAdmissionOwner;
    getNowMs?: () => number;
    getProcessLiveness?: (owner: TelegramWorkspaceAdmissionOwner) => TelegramProcessLiveness;
}): TelegramWorkspaceAdmissionRuntimeBinding;
/** Stable admission-scope identity used by leases and admission-gated journal operations. */
export declare function getTelegramWorkspaceAdmissionScopeKey(scope: TelegramWorkspaceAdmissionScope): string;
export declare function runWithTelegramWorkspaceAdmissions<T>(input: {
    ledger: Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission">;
    operationId: string;
    operationKind: string;
    scopes: readonly TelegramWorkspaceAdmissionScope[];
    operation: () => T;
}): T;
export declare function getTelegramWorkspaceAdmissionPhase(ledger: AdmissionPorts & {
    [admissionPhase]?: AdmissionPhase;
}): AdmissionPhase | undefined;
export declare function runWithTelegramWorkspaceAdmissionsAsync<T>(input: {
    ledger: AdmissionPorts & {
        [admissionPhase]?: AdmissionPhase;
        read?: TelegramWorkspaceAdmissionLedger["read"];
    };
    /** Opt into delayed acquisition only with an originating request fence. */
    assertCurrent?: () => void;
    operationId: string;
    operationKind: string;
    scopes: readonly TelegramWorkspaceAdmissionScope[];
    operation: (assertLeasesCurrent?: () => void) => Promise<T>;
    onReleaseError?: (error: unknown) => void;
}): Promise<T>;
export declare function createTelegramWorkspaceAdmissionLedger(options: TelegramWorkspaceAdmissionLedgerOptions): TelegramWorkspaceAdmissionLedger;
export {};
