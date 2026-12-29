/**
 * Telegram durable inbound update journal
 * Zones: telegram inbound, filesystem authority, crash recovery
 * Owns profile/bot-scoped raw updates, schema validation, deduplication,
 * bounded atomic publication, durable queue-receipt/failure state, and compaction.
 * It does not own polling, update execution, queue admission, or follower routing.
 */
import { TelegramFileTransactionBusyError, type TelegramLockRuntime } from "./locks.ts";
import { type TelegramProcessLiveness } from "./process-identity.ts";
import { type TelegramWorkspaceAdmissionLedger, type TelegramWorkspaceAdmissionScope } from "./workspace-admission.ts";
export declare const TELEGRAM_UPDATE_JOURNAL_VERSION: 1;
export declare const TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION: 2;
export declare const TELEGRAM_UPDATE_JOURNAL_CUSTODY_VERSION: 3;
declare const TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION: 4;
/** Explicit unified-input candidate release-label version; recognizing it never enables store execution. */
export declare const TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION: "0.75.0";
export declare const TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH = 256;
export declare const TELEGRAM_UPDATE_JOURNAL_FAILURE_CLASS_MAX_LENGTH = 128;
export declare const TELEGRAM_UPDATE_JOURNAL_FAILURE_SUMMARY_MAX_LENGTH = 512;
export declare const TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_VERSION: 1;
export interface TelegramFollowerJournalDiscovery {
    paths: string[];
    complete: boolean;
}
/** Read-only discovery for canonical follower journal snapshots and segment roots. */
export declare function discoverTelegramFollowerJournalPaths(input: {
    directory: string;
    profileName?: string;
}): TelegramFollowerJournalDiscovery;
/** Bounded read-only session-family discovery, not writer closure or deletion authority. */
export declare function discoverTelegramSessionJournalPaths(input: {
    directory: string;
    profileName?: string;
    maxDirectoryEntries?: number;
}): TelegramFollowerJournalDiscovery;
/** Transitional discovery covers both retained flat recipients and session-owned families. */
export declare function discoverTelegramRecipientJournalPaths(input: {
    directory: string;
    profileName?: string;
}): TelegramFollowerJournalDiscovery;
export declare const TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT = 256;
export declare const TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES: number;
export type TelegramUpdateJournalErrorCode = "capacity" | "conflict" | "identity-mismatch" | "invalid" | "io" | "unsupported-version" | "pairing-evidence" | "sender-denied";
export declare class TelegramUpdateJournalError extends Error {
    readonly code: TelegramUpdateJournalErrorCode;
    readonly path: string;
    constructor(code: TelegramUpdateJournalErrorCode, path: string, message: string, options?: ErrorOptions);
}
export interface TelegramUpdateJournalBotIdentity {
    botId?: number;
    tokenSha256: string;
}
export interface TelegramUpdateJournalInput {
    update_id: number;
}
export type TelegramJournaledUpdate = TelegramUpdateJournalInput & Record<string, unknown>;
export declare function getTelegramUpdateJournalAdmissionScopes<T extends TelegramUpdateJournalInput>(updates: readonly T[]): TelegramWorkspaceAdmissionScope[];
export type TelegramUpdateJournalEntryState = "pending" | "retry-wait" | "queued" | "failed";
export type TelegramUpdateJournalQueueKind = "prompt" | "control";
export interface TelegramUpdateJournalQueueProcessIdentity {
    processId: number;
    processBirthId: string;
}
export interface TelegramUpdateJournalQueueRuntimeIdentity extends TelegramUpdateJournalQueueProcessIdentity {
    instanceId: string;
}
export interface TelegramUpdateJournalQueueOwnerIdentity extends TelegramUpdateJournalQueueRuntimeIdentity {
    sessionGeneration: number;
}
export interface TelegramUpdateJournalQueueOwner extends TelegramUpdateJournalQueueOwnerIdentity {
    acquisitionId: string;
    acquiredAtMs: number;
    handoffId?: string;
}
export interface TelegramUpdateJournalQueueHandoff {
    handoffId: string;
    offeredAtMs: number;
    recipientOwner: TelegramUpdateJournalQueueOwnerIdentity;
}
export type TelegramUpdateJournalInputHandoff = TelegramUpdateJournalQueueHandoff;
/** V3 evidence; decoding it grants neither live execution nor Pi queue authority. */
export interface TelegramUpdateJournalInputClaim {
    phase: "ready" | "running";
    owner: TelegramUpdateJournalQueueOwner;
    recipientBindingKey: string;
    /** Present freezes ready donor execution until exact acceptance or cancellation. */
    handoff?: TelegramUpdateJournalInputHandoff;
    /** Absent means the original update; present preserves an exact routed projection. */
    executionUpdate?: TelegramJournaledUpdate;
}
/** Immutable transition evidence, never concurrent raw-input execution authority. */
export interface TelegramUpdateJournalInputProvenance {
    owner: TelegramUpdateJournalQueueOwner;
    recipientBindingKey: string;
    executionUpdate?: TelegramJournaledUpdate;
}
export interface TelegramUpdateJournalFailure {
    attemptCount: number;
    failedAtMs: number;
    failureClass: string;
    summary: string;
}
export type TelegramUpdateJournalOperatorDispositionAction = "retry" | "discard";
export interface TelegramUpdateJournalTerminalOperatorDisposition {
    failureId: string;
    updateId: number;
    action: TelegramUpdateJournalOperatorDispositionAction;
    committedAtMs: number;
    attemptCount: number;
    failureClass: string;
    terminalAtMs: number;
    terminalReason: string;
}
export interface TelegramUpdateJournalLegacyCustodyDisposition {
    dispositionKind: "legacy-custody";
    failureId: string;
    updateId: number;
    action: "requeue-v3" | "discard";
    committedAtMs: number;
    evidenceSha256: string;
    operatorAuthorityId: string;
    authorizedAtMs: number;
}
export type TelegramUpdateJournalOperatorDisposition = TelegramUpdateJournalTerminalOperatorDisposition | TelegramUpdateJournalLegacyCustodyDisposition;
export declare const TELEGRAM_ROUTING_INPUT_TTL_MS: number;
/** A source-only choice deadline, never a queue lease or a Thread deletion grant. */
/** Where a source's chooser was published, so a restarted owner can revive that exact message. */
export interface TelegramUpdateJournalRoutingChooser {
    chatId: number;
    threadId?: number;
    messageId: number;
    /** Worker All /start only. Null keeps the original; a confirmed temporary copy survives original deletion. */
    allStartCopyId?: number | null;
    /** True alone grants expiry only. A route-only redraw also needs the exact source and temporary copy. */
    allText?: true | {
        copyId: number;
        proofSha256: string;
    };
}
export interface TelegramUpdateJournalRoutingInput {
    operatorUserId: number;
    publishedAtMs: number;
    expiresAtMs: number;
    phase: "waiting" | "selected";
    chooser?: TelegramUpdateJournalRoutingChooser;
}
export interface TelegramUpdateJournalEntry {
    updateId: number;
    update: TelegramJournaledUpdate;
    /** Mandatory in v2/v3; immutable veto, never sender authorization. Absent only in legacy v1. */
    preApprovalExcluded?: boolean;
    admittedAtMs: number;
    routingInput?: TelegramUpdateJournalRoutingInput;
    state: TelegramUpdateJournalEntryState;
    queueKind?: TelegramUpdateJournalQueueKind;
    queueReceiptId?: string;
    queueOwner?: TelegramUpdateJournalQueueOwner;
    queueHandoff?: TelegramUpdateJournalQueueHandoff;
    inputClaim?: TelegramUpdateJournalInputClaim;
    inputProvenance?: TelegramUpdateJournalInputProvenance;
    privateTextReply?: TelegramJournalPrivateTextReply;
    failure?: TelegramUpdateJournalFailure;
    nextRetryAtMs?: number;
    terminalAtMs?: number;
    terminalReason?: string;
    terminalFailureId?: string;
}
/** Bounded persisted evidence only; callers own semantic original-receiver verification. */
export interface TelegramJournalPrivateTextReplyDestination {
    profile: string;
    botIdentity: {
        botId: number;
        tokenSha256: string;
    };
    operatorUserId: number;
    sourceTarget: {
        chatId: number;
        threadId?: number;
    };
    sourceMessageId: number;
    publicationTarget: {
        chatId: number;
        threadId?: number;
    };
    publicationMessageId: number;
    requestNonce: string;
    receiver: {
        instanceId: string;
        profileKey: string;
        bindingKey: string;
        registrationGeneration: string;
        sessionId: string;
        sessionGeneration: number;
        pid: number;
        processBirthId: string;
        cwd: string;
        endpoint: string;
        slot?: string;
        target?: {
            chatId: number;
            threadId?: number;
        };
        protocol: {
            protocolVersion: number;
            runtimeBuild: string;
            capabilities: string[];
        };
    };
}
/** Opt-in v5 candidate data only; neither receiver liveness nor a submission/disposition receipt. */
export interface TelegramJournalTextInputAssociation {
    source: TelegramInputJournalSourceReference;
    expectedSource: TelegramUpdateJournalEntryDigest;
    requestNonce: string;
    operatorUserId: number;
    target: {
        chatId: number;
        threadId?: number;
    };
    receiver: TelegramUpdateJournalQueueOwnerIdentity & {
        sessionId: string;
        bindingKey: string;
        deliveryGeneration: string;
    };
}
export interface TelegramTextInputSourceJournalCandidate extends Omit<TelegramUpdateJournalFile, "version" | "entries"> {
    version: 5;
    entries: (TelegramUpdateJournalEntry & {
        privateTextInput?: TelegramJournalTextInputAssociation;
    })[];
}
export interface TelegramJournalPrivateTextReply {
    source: TelegramInputJournalSourceReference;
    expectedSource: TelegramUpdateJournalEntryDigest;
    destination: TelegramJournalPrivateTextReplyDestination;
}
/** Exact parsed journal entry identity, checked inside the source owner's mutation transaction. */
export interface TelegramUpdateJournalEntryDigest {
    updateId: number;
    sourceSha256: string;
}
/** Journal-owned removal ACK bound to an opaque, immutable caller acceptance scope. */
export interface TelegramUpdateJournalSourceCompletion extends TelegramUpdateJournalEntryDigest {
    completionSha256: string;
}
export declare function createTelegramUpdateJournalEntryDigest(entry: TelegramUpdateJournalEntry): TelegramUpdateJournalEntryDigest;
export interface TelegramUpdateJournalFile {
    version: typeof TELEGRAM_UPDATE_JOURNAL_VERSION | typeof TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION | typeof TELEGRAM_UPDATE_JOURNAL_CUSTODY_VERSION | typeof TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION;
    revision?: number;
    emptyProbeStop?: TelegramUpdateJournalLowCursorStop;
    acceptedThroughUpdateId?: number;
    pollingBatch?: TelegramUpdateJournalEntryDigest[];
    profile: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    entries: TelegramUpdateJournalEntry[];
    operatorDispositions?: TelegramUpdateJournalOperatorDisposition[];
    sourceCompletions?: TelegramUpdateJournalSourceCompletion[];
}
export type TelegramUpdateJournalCodecVersion = TelegramUpdateJournalFile["version"] | typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
export type TelegramUpdateJournalCodecFile<V extends TelegramUpdateJournalCodecVersion = TelegramUpdateJournalCodecVersion> = Omit<TelegramUpdateJournalFile, "version"> & {
    version: V;
};
/** Unified candidate data codec; no store, writer or recovery path accepts it. */
export type TelegramUnifiedInputJournalCandidate = TelegramUpdateJournalCodecFile<typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION>;
export interface TelegramUpdateJournalSnapshot<V extends TelegramUpdateJournalFile["version"] = 1 | 2 | 3> extends Omit<TelegramUpdateJournalFile, "version"> {
    version: V;
    exists: boolean;
    serializedBytes: number;
}
export type TelegramPollingAppend = {
    legacy: TelegramUpdateJournalFile;
    unifiedReferences?: CursorReferences;
    withCursor: (publish: () => void) => void;
    bootstrap?: never;
    cursor: number;
    evidence?: never;
} | {
    bootstrap: true;
    cursor: number | undefined;
    evidence?: never;
} | {
    bootstrap?: false;
    preventRetry: () => void;
    expectedCursor: number | undefined;
    cursor: number;
    evidence?: TelegramUpdateJournalEntryDigest[];
    cutover?: {
        runtimeKey: string;
        recoveryKey: string;
        revision: number;
        previous: TelegramUpdateJournalEntryDigest[];
        offset: undefined;
        current: () => boolean;
        clearanceRevision?: () => number | undefined;
    };
    prepare: (result: TelegramUpdateJournalAppendResult) => void;
};
export interface TelegramUpdateJournalAppendResult {
    /** Retained batch sources without the immutable veto; not sender authorization. */
    nonExcludedUpdateIds: number[];
    addedUpdateIds: number[];
    duplicateUpdateIds: number[];
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalRemoveResult {
    sourceCompletions?: TelegramUpdateJournalSourceCompletion[];
    removedUpdateIds: number[];
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalQueueReceipt {
    queueKind: TelegramUpdateJournalQueueKind;
    receiptId: string;
    sourceUpdateIds: readonly number[];
    owner: TelegramUpdateJournalQueueOwnerIdentity;
}
export interface TelegramUpdateJournalQueueResult {
    queuedUpdateIds: number[];
    duplicateUpdateIds: number[];
    queueOwner?: TelegramUpdateJournalQueueOwner;
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalQueuedReceiptEvidence {
    receipt: TelegramUpdateJournalQueuedCompletion;
    sources: TelegramUpdateJournalEntryDigest[];
    queueOwnerSha256: string;
}
export interface TelegramUpdateJournalQueuedCompletion {
    queueKind: TelegramUpdateJournalQueueKind;
    receiptId: string;
    sourceUpdateIds: readonly number[];
    queueOwner: TelegramUpdateJournalQueueOwner;
}
export interface TelegramUpdateJournalQueueHandoffInput {
    queueKind: TelegramUpdateJournalQueueKind;
    receiptId: string;
    sourceUpdateIds: readonly number[];
    expectedOwner: TelegramUpdateJournalQueueOwner;
    recipientOwner: TelegramUpdateJournalQueueOwnerIdentity;
    handoffToken: string;
    /** Synchronous authority check for fresh offers and acceptances, not exact duplicates. */
    isCurrent?: () => boolean;
}
type AdmittedHandoff<T> = (input: TelegramUpdateJournalQueueHandoffInput & {
    isCurrent: () => boolean;
}, assertActive: () => void, onReleaseError?: (error: unknown) => void) => Promise<T>;
export interface TelegramUpdateJournalQueueHandoffOfferResult {
    handoff: TelegramUpdateJournalQueueHandoff;
    previousOwner: TelegramUpdateJournalQueueOwner;
    offeredUpdateIds: number[];
    duplicate: boolean;
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalQueueHandoffAcceptResult {
    handoffId: string;
    previousOwner?: TelegramUpdateJournalQueueOwner;
    queueOwner: TelegramUpdateJournalQueueOwner;
    acceptedUpdateIds: number[];
    duplicate: boolean;
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalQueueHandoffCancelResult {
    handoffId: string;
    previousOwner: TelegramUpdateJournalQueueOwner;
    cancelledUpdateIds: number[];
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalQueueDiscardInput {
    queueKind: TelegramUpdateJournalQueueKind;
    receiptId: string;
    sourceUpdateIds: readonly number[];
    expectedOwner: TelegramUpdateJournalQueueOwner;
}
export interface TelegramUpdateJournalQueueDiscardResult {
    previousOwner: TelegramUpdateJournalQueueOwner;
    removedUpdateIds: number[];
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalDeadQueueOwnerRecoveryInput {
    queueKind: TelegramUpdateJournalQueueKind;
    receiptId: string;
    sourceUpdateIds: readonly number[];
    deadOwner: TelegramUpdateJournalQueueOwner;
    recoveryOwner: TelegramUpdateJournalQueueOwnerIdentity;
}
export type TelegramUpdateJournalDeadQueueOwnerRecoveryResult = {
    status: "owner-alive" | "owner-unverifiable";
    previousOwner: TelegramUpdateJournalQueueOwner;
    recoveredUpdateIds: [];
    entryCount: number;
    serializedBytes: number;
} | {
    status: "recovered";
    previousOwner: TelegramUpdateJournalQueueOwner;
    recoveredUpdateIds: number[];
    entryCount: number;
    serializedBytes: number;
};
export interface TelegramUpdateJournalFailureInput {
    updateId: number;
    /** Optional exact parsed-row CAS for transport attempts. */
    expectedSourceSha256?: string;
    expectedAttemptCount: number;
    failedAtMs: number;
    failureClass: string;
    summary: string;
    disposition: "retry-wait" | "failed";
    nextRetryAtMs?: number;
    terminalReason?: string;
}
export interface TelegramUpdateJournalFailureResult {
    entry: TelegramUpdateJournalEntry;
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalOperatorDispositionInput {
    updateId: number;
    failureId: string;
    action: TelegramUpdateJournalOperatorDispositionAction;
}
export interface TelegramUpdateJournalOperatorDispositionResult {
    disposition: TelegramUpdateJournalTerminalOperatorDisposition;
    duplicate: boolean;
    entryCount: number;
    serializedBytes: number;
}
export interface TelegramUpdateJournalPendingAbandonmentInput {
    journalBindingKey: string;
    entry: TelegramUpdateJournalEntry;
    operatorAuthorityId: string;
    /** A warm chooser action must still own its exact callback in the same journal transaction. */
    expectedCallback?: TelegramUpdateJournalEntry;
    /** Caller proves owner authorization and excludes live chooser/worker dispatch through publication. */
    isCurrent: () => boolean;
}
export interface TelegramUpdateJournalPendingAbandonmentResult {
    disposition: TelegramUpdateJournalLegacyCustodyDisposition;
    retainedPath: string;
    duplicate: boolean;
    entryCount: number;
    serializedBytes: number;
}
/** Private evidence copy, not execution authority or proof that abandonment committed. */
export interface TelegramUpdateJournalRetainedInput {
    version: 1;
    kind: "pending-input-retention";
    journalBindingKey: string;
    entry: TelegramUpdateJournalEntry;
    requestedDisposition: TelegramUpdateJournalLegacyCustodyDisposition;
}
export interface TelegramUpdateJournalPendingRetentionEvidence {
    journalBindingKey: string;
    retainedPath: string;
    requestedDisposition: TelegramUpdateJournalLegacyCustodyDisposition;
}
/** Durable proof that an owner abandoned this exact pending source; never delivery or completion proof. */
export interface TelegramUpdateJournalAbandonedPendingEvidence {
    journalBindingKey: string;
    updateId: number;
    retainedPath: string;
    operatorAuthorityId: string;
    /** Read-only original bot-chat facts; never cancellation, execution or cleanup authority by themselves. */
    originalTarget?: Readonly<{
        chatId: number;
        threadId: number;
        messageId: number;
        sourceSha256: string;
    }>;
}
export interface TelegramRoutingInputAuthority {
    journalBindingKey: string;
    entries: readonly TelegramUpdateJournalEntry[];
    operatorUserId: number;
    isCurrent(): boolean;
}
/** Expiry drops a donor attempt without retaining its body or claiming recipient execution/cancellation. */
export type TelegramRoutingInputExpiryResult = Omit<TelegramUpdateJournalPendingAbandonmentResult, "retainedPath">;
export type TelegramRoutingInputExpiryEvidence = Omit<TelegramUpdateJournalAbandonedPendingEvidence, "retainedPath" | "originalTarget">;
declare function projectWaitingRoutingText(entry: TelegramUpdateJournalEntry, operatorAuthorityId: string, authorizedAtMs: number): {
    chatId: number;
    threadId: number;
    operatorAuthorityId: string;
} | undefined;
/** Package-private v1 capability; raw input custody does not expose it. */
export interface TelegramRoutingInputJournal {
    arm(input: TelegramRoutingInputAuthority & {
        publishedAtMs: number;
        chooser?: TelegramUpdateJournalRoutingChooser;
    }): TelegramUpdateJournalEntry[];
    select(input: TelegramRoutingInputAuthority): {
        issued: boolean;
        entries: TelegramUpdateJournalEntry[];
    };
    expire(input: Omit<TelegramRoutingInputAuthority, "entries"> & {
        entry: TelegramUpdateJournalEntry;
    }): TelegramRoutingInputExpiryResult;
    inspectExpiry(updateId: number): TelegramRoutingInputExpiryEvidence | undefined;
    inspectGroupExpiry(updateIds: readonly number[]): TelegramRoutingInputExpiryEvidence[] | undefined;
}
/** Bounded, redacted evidence that polling stopped at the exact saved cursor; never a reset or replay grant. */
export interface TelegramUpdateJournalLowCursorStop {
    savedCursor: number;
    first: number;
    last: number;
    count: number;
}
export interface TelegramUpdateJournalLowCursorStopInput extends TelegramUpdateJournalLowCursorStop {
    /** Caller proves the exact current polling owner still holds authority through publication. */
    isCurrent: () => boolean;
}
export interface TelegramUpdateJournalStore<V extends TelegramUpdateJournalFile["version"] = 1 | 2 | 3> {
    routingInputs?: TelegramRoutingInputJournal;
    read(): TelegramUpdateJournalSnapshot<V>;
    readPollingCursor(): number | undefined;
    /** Strict write-once stop evidence for this journal's stable profile+bot polling source scope. Throws on corrupt/unreadable evidence. */
    readLowCursorStop(): TelegramUpdateJournalLowCursorStop | undefined;
    completeEmptyProbe(stop: TelegramUpdateJournalLowCursorStop, revision: number, isCurrent: () => boolean): void;
    /** Publish the stop once, fenced by the exact current owner and current saved cursor; never releases or replaces it. */
    recordLowCursorStop(input: TelegramUpdateJournalLowCursorStopInput): TelegramUpdateJournalLowCursorStop;
    /** Read-only protection evidence for this snapshot entry, never commit/execution authority. */
    inspectPendingRetention(entry: TelegramUpdateJournalEntry, scope?: "current"): TelegramUpdateJournalPendingRetentionEvidence | undefined;
    readCursorSource?(): TelegramUpdateJournalFile;
    withUnifiedCursorRemoval?(references: CursorReferences, remove: () => void): void;
    assertBootstrap?(cursor: number | undefined): void;
    appendAdmitted?(updates: readonly TelegramUpdateJournalInput[], isCurrent: () => boolean, assertActive: () => void, onReleaseError: (error: unknown) => void, polling?: TelegramPollingAppend, forwarded?: true): Promise<void>;
    abandonPending(input: TelegramUpdateJournalPendingAbandonmentInput): TelegramUpdateJournalPendingAbandonmentResult;
    /**
     * @param isCurrent Synchronous check of caller-captured authority under append
     * admission and serialization. Only true permits admission.
     */
    appendBatch<TUpdate extends TelegramUpdateJournalInput>(updates: readonly TUpdate[], acceptedThroughUpdateId?: number, isCurrent?: () => boolean, pollingBatch?: TelegramUpdateJournalEntryDigest[], reopen?: {
        revision: number;
        previous: TelegramUpdateJournalEntryDigest[];
        offset: undefined;
    }): TelegramUpdateJournalAppendResult;
    markQueued(receipt: TelegramUpdateJournalQueueReceipt): TelegramUpdateJournalQueueResult;
    markExecutionFailure(input: TelegramUpdateJournalFailureInput): TelegramUpdateJournalFailureResult;
    applyOperatorDisposition(input: TelegramUpdateJournalOperatorDispositionInput): TelegramUpdateJournalOperatorDispositionResult;
    offerAdmitted?: AdmittedHandoff<TelegramUpdateJournalQueueHandoffOfferResult>;
    acceptAdmitted?: AdmittedHandoff<TelegramUpdateJournalQueueHandoffAcceptResult>;
    offerQueuedHandoff(input: TelegramUpdateJournalQueueHandoffInput): TelegramUpdateJournalQueueHandoffOfferResult;
    acceptQueuedHandoff(input: TelegramUpdateJournalQueueHandoffInput): TelegramUpdateJournalQueueHandoffAcceptResult;
    cancelQueuedHandoff(input: TelegramUpdateJournalQueueHandoffInput): TelegramUpdateJournalQueueHandoffCancelResult;
    completeQueued(receipts: readonly TelegramUpdateJournalQueuedCompletion[], isCurrent?: () => boolean): TelegramUpdateJournalRemoveResult;
    /** Strict legacy/v4 whole-receipt disposal co-publishes caller-scoped ACKs; never a readiness grant. */
    completeQueuedExact(receipts: readonly TelegramUpdateJournalQueuedCompletion[], completions: readonly TelegramUpdateJournalSourceCompletion[]): TelegramUpdateJournalRemoveResult;
    discardQueued(input: TelegramUpdateJournalQueueDiscardInput): TelegramUpdateJournalQueueDiscardResult;
    recoverDeadQueueOwner(input: TelegramUpdateJournalDeadQueueOwnerRecoveryInput): TelegramUpdateJournalDeadQueueOwnerRecoveryResult;
    removeCompleted(updateIds: readonly number[]): TelegramUpdateJournalRemoveResult;
    /** Guarded completion; every supplied source must still match, and absence is a conflict, not an ACK. */
    removeCompletedExact(updateIds: readonly number[], expectedSources: readonly TelegramUpdateJournalEntryDigest[], completions?: readonly TelegramUpdateJournalSourceCompletion[], isCurrent?: () => boolean): TelegramUpdateJournalRemoveResult;
    /** Strict read-only observation; neither source absence nor a different scope is completion evidence. */
    inspectSourceCompletion(expected: TelegramUpdateJournalSourceCompletion): TelegramUpdateJournalSourceCompletion | undefined;
    /** Complete strict observation of a retained, unoffered v1 queue receipt; never acquires readiness. */
    inspectQueuedReceipt(expected: TelegramUpdateJournalQueuedCompletion): TelegramUpdateJournalQueuedReceiptEvidence | undefined;
    isQueueReceiptCurrent?: (receipt: Pick<TelegramUpdateJournalQueuedCompletion, "queueKind" | "receiptId" | "sourceUpdateIds"> & {
        journalBindingKey?: string;
    }, owner: TelegramUpdateJournalQueueOwner) => boolean;
}
export type TelegramUpdateJournalPublicationBoundary = "before-write" | "after-write-before-rename";
export interface TelegramUpdateJournalRecoveryEvent {
    kind: "repaired" | "reset";
    path: string;
    revision?: number;
    /** Damaged snapshot/segment paths deleted or atomically replaced; nothing is retained for recovery. */
    deletedPaths?: string[];
    reason: string;
}
export interface TelegramUpdateJournalStoreOptions {
    path: string;
    profileName?: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    maxEntries?: number;
    maxBytes?: number;
    getNowMs?: () => number;
    onRecovery?: (event: TelegramUpdateJournalRecoveryEvent) => void;
    queueRuntimeIdentity?: TelegramUpdateJournalQueueRuntimeIdentity;
    getQueueProcessLiveness?: (owner: TelegramUpdateJournalQueueProcessIdentity) => TelegramProcessLiveness;
    /** Optional outer writer fence. Must authorize before source serialization/journal locking and must not perform journal I/O. */
    withWriterAdmission?: <T>(operation: () => T) => T;
    /** Rooted serializers own namespace exclusion. Additional unrooted gates never replace it or authorize a source. */
    withSourceSerialization?: {
        <T>(operation: () => T, mode?: "try"): T;
        assertRoot?: (directory: string, familyDirectory?: string) => void;
    };
    /** Opt-in strict consumption. Caller binds all gates to the same config resource and excludes other writers. */
    sourceAccess?: {
        directory: string;
        limits: {
            maxFiles: number;
            maxBytes: number;
            maxEntries: number;
            maxWork: number;
        };
    };
    /** Opt-in v2 for cursor-ordered polling admission only. Must hold config authority through synchronous publish. */
    withPairingAdmission?: <T>(publish: (preApprovalExcluded: boolean) => T) => T;
    /** Paired-only v1 gate over canonical inputs. Runs inside Workspace admission, before journal locking. */
    withPairedAdmission?: <T>(updates: readonly TelegramJournaledUpdate[], publish: () => T) => {
        admitted: false;
    } | {
        admitted: true;
        value: T;
    };
    workspaceAdmission?: Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission"> & Partial<Pick<TelegramWorkspaceAdmissionLedger, "read">>;
    onPublicationBoundary?: (boundary: TelegramUpdateJournalPublicationBoundary, publicationPath: string) => void;
}
export interface TelegramInputJournalSourceReference {
    journalBindingKey: string;
    tokenSha256: string;
    updateId: number;
}
interface JournalSourceAcquisition<F extends TelegramUpdateJournalCodecFile = TelegramUpdateJournalFile> {
    assertCurrent(): void;
    evidence: {
        kind: "absent";
    } | {
        kind: "present";
        file: F;
        knownBotId?: number;
        accounting: {
            files: number;
            bytes: number;
            work: number;
        };
    };
    snapshotRevision: number;
    segments: {
        name: string;
        bytes: number;
        work: number;
        botId?: number;
    }[];
    retainedInputs?: TelegramUpdateJournalRetentionInspection["retainedInputs"];
}
export type TelegramUpdateJournalCodecSegment<V extends TelegramUpdateJournalCodecVersion = TelegramUpdateJournalCodecVersion> = Omit<TelegramUpdateJournalSegment, "version"> & {
    version: V;
};
export interface TelegramUpdateJournalSegment {
    version: TelegramUpdateJournalFile["version"];
    revision: number;
    previousRevision: number;
    emptyProbeStop?: TelegramUpdateJournalLowCursorStop;
    reopenedFrom?: number;
    acceptedThroughUpdateId?: number;
    pollingBatch?: TelegramUpdateJournalEntryDigest[];
    profile: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    upsertedEntries: TelegramUpdateJournalEntry[];
    removedUpdateIds: number[];
    operatorDispositions?: TelegramUpdateJournalOperatorDisposition[];
    sourceCompletions?: TelegramUpdateJournalSourceCompletion[];
}
export interface TelegramUpdateJournalSegmentPublicationResult {
    path: string;
    revision: number;
    serializedBytes: number;
}
export declare function parseTelegramUpdateJournalQueueOwner(value: unknown): TelegramUpdateJournalQueueOwner | undefined;
export declare function isTelegramUpdateJournalQueueOwnerProcess(owner: TelegramUpdateJournalQueueOwner, identity: TelegramUpdateJournalQueueRuntimeIdentity): boolean;
export declare function areTelegramUpdateJournalQueueOwnersEqual(left: TelegramUpdateJournalQueueOwner, right: TelegramUpdateJournalQueueOwner): boolean;
/** Legacy-only operations must not infer write compatibility from a shared field. */
export declare function isTelegramUpdateJournalLegacyFamilyVersion(version: unknown): boolean;
/** Explicit data codec only. Existing journal stores continue refusing v5, including recovery paths. */
export declare function decodeTelegramTextInputSourceJournalCandidate(serialized: string, path: string): TelegramTextInputSourceJournalCandidate;
/** Read-only warm publication data, never a source-use, SDK or removal receipt. */
export interface TelegramTextInputSourceCustodyObservation {
    readonly revision: number;
    readonly frameUpdateIds: readonly number[];
    readonly associations: readonly Readonly<Omit<TelegramJournalTextInputAssociation, "source" | "expectedSource" | "target" | "receiver"> & {
        readonly source: Readonly<TelegramJournalTextInputAssociation["source"]>;
        readonly expectedSource: Readonly<TelegramJournalTextInputAssociation["expectedSource"]>;
        readonly target: Readonly<TelegramJournalTextInputAssociation["target"]>;
        readonly receiver: Readonly<TelegramJournalTextInputAssociation["receiver"]>;
    }>[];
}
/** Private native payload issued only inside the original frame's synchronous use scope. */
export interface TelegramTextSourceUseInput {
    readonly association: TelegramTextInputSourceCustodyObservation["associations"][number];
    readonly profile: string;
    readonly botId: number;
    readonly revision: number;
    readonly messageId: number;
    readonly text: string;
}
/** Peek is immutable data only. Consume is one spent-before-probes native source barrier, never an SDK result. */
export declare function readTelegramNativeTextSourceUse(value: unknown, consume?: boolean): Readonly<TelegramTextSourceUseInput>;
export type TelegramUpdateJournalInputAcquisitionRefusal = "invalid-input" | "unsupported-version" | "missing-source" | "stale-source" | "excluded" | "not-eligible" | "other-custody" | "conflict";
export interface TelegramUpdateJournalInputAcquisitionInput {
    /** Strict-decoded unified candidate authority; never re-read, repaired, or mutated. */
    authority: TelegramUnifiedInputJournalCandidate;
    /** Exact digest of the original entry before any input acquisition. */
    expectedSource: TelegramUpdateJournalEntryDigest;
    /** Caller identity; the journal mints acquisitionId and acquiredAtMs. */
    owner: TelegramUpdateJournalQueueOwnerIdentity;
    recipientBindingKey: string;
    /** Absent keeps the original update; present preserves one exact routed projection. */
    executionUpdate?: TelegramJournaledUpdate;
    /** Bounded caller clock for retry-wait eligibility and acquisition time. */
    nowMs: number;
}
export type TelegramUpdateJournalInputAcquisitionResult = {
    /** Uncommitted transition plan; caller must publish it transactionally. */
    kind: "acquired";
    entry: TelegramUpdateJournalEntry;
    claim: TelegramUpdateJournalInputClaim;
} | {
    kind: "duplicate";
    entry: TelegramUpdateJournalEntry;
    claim: TelegramUpdateJournalInputClaim;
} | {
    kind: "refused";
    reason: TelegramUpdateJournalInputAcquisitionRefusal;
};
/**
 * Pure single-source acquisition transition for an upcoming journal transaction.
 * Returns a claim plan, an exact duplicate observation, or an explicit refusal;
 * it is never persistence, an ACK, or completion authority.
 */
export declare function transitionTelegramUpdateJournalInputAcquisition(input: TelegramUpdateJournalInputAcquisitionInput): TelegramUpdateJournalInputAcquisitionResult;
export type TelegramUpdateJournalInputBeginRefusal = "invalid-input" | "unsupported-version" | "missing-source" | "stale-source" | "stale-claim" | "handoff" | "excluded" | "waiting-chooser" | "already-running" | "other-custody" | "conflict";
export interface TelegramUpdateJournalInputBeginInput {
    /** Strict-decoded unified candidate authority; never re-read, repaired, or mutated. */
    authority: TelegramUnifiedInputJournalCandidate;
    /** Exact canonical pending source digest from createTelegramUpdateJournalInputSourceDigest. */
    expectedSource: TelegramUpdateJournalEntryDigest;
    /** Exact current ready claim; an existing running claim never grants execution again. */
    expectedClaim: TelegramUpdateJournalInputClaim;
    owner: TelegramUpdateJournalQueueOwnerIdentity;
    recipientBindingKey: string;
    executionUpdate?: TelegramJournaledUpdate;
}
export type TelegramUpdateJournalInputBeginResult = {
    /** Uncommitted ready-to-running transition; caller must publish it transactionally. */
    kind: "begun";
    entry: TelegramUpdateJournalEntry;
    claim: TelegramUpdateJournalInputClaim;
    source: TelegramUpdateJournalEntryDigest;
} | {
    kind: "refused";
    reason: TelegramUpdateJournalInputBeginRefusal;
};
/**
 * Pure ready-to-running CAS for one exact acquired input. A due retry-wait
 * acquisition normalizes to pending without retry-only metadata; repeated
 * begin of an existing running claim is refused rather than re-granted.
 */
export declare function transitionTelegramUpdateJournalInputBegin(input: TelegramUpdateJournalInputBeginInput): TelegramUpdateJournalInputBeginResult;
export type TelegramUpdateJournalInputCompletionRefusal = "invalid-input" | "unsupported-version" | "missing-source" | "stale-source" | "stale-claim" | "handoff" | "excluded" | "waiting-chooser" | "other-custody" | "conflict";
export interface TelegramUpdateJournalInputCompletionInput {
    /** Strict-decoded unified candidate authority; never re-read, repaired, or mutated. */
    authority: TelegramUnifiedInputJournalCandidate;
    /** Exact canonical pending source digest from createTelegramUpdateJournalInputSourceDigest. */
    expectedSource: TelegramUpdateJournalEntryDigest;
    /** Exact persisted running claim for the one raw acquisition being completed. */
    expectedClaim: TelegramUpdateJournalInputClaim;
    owner: TelegramUpdateJournalQueueOwnerIdentity;
    recipientBindingKey: string;
    executionUpdate?: TelegramJournaledUpdate;
}
export type TelegramUpdateJournalInputCompletionResult = {
    /** Uncommitted removal plan; caller must publish it transactionally. */
    kind: "completed";
    entry: TelegramUpdateJournalEntry;
    source: TelegramUpdateJournalEntryDigest;
} | {
    kind: "refused";
    reason: TelegramUpdateJournalInputCompletionRefusal;
};
/**
 * Pure completion transition for one exact running raw acquisition. It removes
 * only that source and preserves all unrelated custody, cursor and receipt state.
 * Source absence never becomes a completion acknowledgement.
 */
export declare function transitionTelegramUpdateJournalInputCompletion(input: TelegramUpdateJournalInputCompletionInput): TelegramUpdateJournalInputCompletionResult;
export type TelegramUpdateJournalInputQueueGroupRefusal = "invalid-input" | "unsupported-version" | "missing-source" | "stale-source" | "stale-claim" | "mixed-phase" | "handoff" | "excluded" | "waiting-chooser" | "other-custody" | "conflict";
export interface TelegramUpdateJournalInputQueueGroupSource {
    expectedSource: TelegramUpdateJournalEntryDigest;
    expectedClaim: TelegramUpdateJournalInputClaim;
}
export interface TelegramUpdateJournalInputQueueGroupInput extends TelegramUpdateJournalQueueReceipt {
    /** Strict-decoded unified candidate authority; never re-read, repaired, or mutated. */
    authority: TelegramUnifiedInputJournalCandidate;
    /** One exact expected running claim/digest for every receipt source. */
    sources: readonly TelegramUpdateJournalInputQueueGroupSource[];
    recipientBindingKey: string;
    nowMs: number;
}
export type TelegramUpdateJournalInputQueueGroupResult = {
    /** Uncommitted whole-receipt plan; caller must publish it transactionally. */
    kind: "queued";
    entries: TelegramUpdateJournalEntry[];
    queueOwner: TelegramUpdateJournalQueueOwner;
} | {
    kind: "duplicate";
    entries: TelegramUpdateJournalEntry[];
    queueOwner: TelegramUpdateJournalQueueOwner;
} | {
    kind: "refused";
    reason: TelegramUpdateJournalInputQueueGroupRefusal;
};
/**
 * Exported canonical pending source digest consumed by begin and queue-group
 * transitions. Retry-only and custody metadata are intentionally excluded.
 */
export declare function createTelegramUpdateJournalInputSourceDigest(entry: TelegramUpdateJournalEntry): TelegramUpdateJournalEntryDigest;
export declare const TELEGRAM_FOLLOWER_ALBUM_FIELD = "pi_telegram_album_message_ids";
/**
 * Pure whole-group running-input to queued-receipt transition plan for an upcoming
 * journal transaction. Every source must already own one exact running claim; the
 * group receives one shared queue owner and preserves per-source immutable provenance.
 * It is never persistence, settlement, an ACK, or completion authority.
 */
export declare function transitionTelegramUpdateJournalInputQueueGroup(input: TelegramUpdateJournalInputQueueGroupInput): TelegramUpdateJournalInputQueueGroupResult;
export declare function inspectTelegramUpdateJournalFamily(input: {
    directory: string;
    path: string;
    profile: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    limits: {
        maxFiles: number;
        maxBytes: number;
        maxEntries: number;
        maxWork: number;
    };
}): {
    kind: "absent";
} | {
    kind: "present";
    file: TelegramUpdateJournalFile;
    /** Validation constraint includes the caller's input, not only observed IDs. */
    knownBotId?: number;
    accounting: {
        files: number;
        bytes: number;
        work: number;
    };
};
/** Read outside State. Only the metadata recheck may run under the sweep's ordered guards. */
export declare function captureTelegramJournalSweepCheck(directory: string, path: string, profile: string, botIdentity: TelegramUpdateJournalBotIdentity): ((kept: ReadonlySet<string | undefined>, protectPending: boolean) => boolean) | undefined;
export interface TelegramUpdateJournalRetentionInspection {
    evidence: JournalSourceAcquisition<TelegramUpdateJournalCodecFile>["evidence"];
    retainedInputs: {
        path: string;
        journalBindingKey: string;
        failureId: string;
        updateId: number;
        state: "committed" | "uncommitted";
        originalTarget?: TelegramUpdateJournalAbandonedPendingEvidence["originalTarget"];
        /** Exact committed Worker cancellation, not a Forward receipt or deletion permit. */
        cancelledRoutingText?: ReturnType<typeof projectWaitingRoutingText>;
        /** Archive-time address only: never a commit, execution, or deletion acknowledgement. */
        waitingTextAddress?: {
            chatId: number;
            threadId: number;
            authorizedAtMs: number;
        };
    }[];
}
/** Classifies private originals against exact discard tombstones; never replay or deletion authority. */
export declare function inspectTelegramUpdateJournalRetention(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0]): TelegramUpdateJournalRetentionInspection;
/**
 * Read-only source evidence for cooperating writers serialized by the caller through
 * consumption; never readiness, recovery, or permission to publish. Ancestors retain
 * canonical directory type and endpoint dev/ino/mode/uid/gid, tolerating sibling churn.
 * This deliberately loses ancestor size/nlink/mtime/ctime witnesses: no transient
 * namespace/permission/ACL continuity, inode-ABA resistance, or hostile-same-user
 * protection. Manual relocation/restore/security manipulation is outside the protocol.
 * Files and the segment directory retain full inspection checks and bounded census.
 * Identity is never enriched; accounting is physical inspection work, not store capacity.
 */
export declare function readTelegramUpdateJournalSource(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0] & {
    version: typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
}): {
    kind: "absent";
} | {
    kind: "present";
    file: TelegramUnifiedInputJournalCandidate;
    knownBotId?: number;
    accounting: {
        files: number;
        bytes: number;
        work: number;
    };
};
export declare function readTelegramUpdateJournalSource(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0] & {
    version: TelegramUpdateJournalFile["version"];
}): ReturnType<typeof inspectTelegramUpdateJournalFamily>;
/**
 * Canonical namespace evidence only, never source readiness or authorization.
 * Caller-proven serialization/quiescence is mandatory through consumption.
 * Recensus detects observable changes, not hostile same-user path swaps; arbitrary
 * consumer references and archive consumption require separate audits.
 */
export interface TelegramJournalNamespaceInspectionInput {
    directory: string;
    profile: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    limits: {
        maxDirectoryEntries: number;
        maxFiles: number;
        maxBytes: number;
        maxEntries: number;
        maxWork: number;
    };
    /** Leader polling journal named by owners.json; defaults to the flat root `inbox`. */
    pollingPath?: string;
    /** Hold a participating consumer reference during each physical family read. */
    withSourceReference?: <T>(path: string, operation: () => T) => T;
}
export interface TelegramJournalNamespaceInspection {
    /** Canonical scope of a strict session census; absence is snapshot-only evidence. */
    sessionRecipientScope?: {
        directory: string;
        profile: string;
        botIdentity: TelegramUpdateJournalBotIdentity;
    };
    /** Original preservation facts only, never replay/deletion grants. */
    retainedInputs?: (TelegramUpdateJournalRetentionInspection["retainedInputs"][number] & {
        journalPath: string;
    })[];
    sources: {
        role: "polling" | "follower" | "session";
        path: string;
        evidence: TelegramUpdateJournalRetentionInspection["evidence"];
    }[];
    accounting: {
        directoryEntries: number;
        files: number;
        bytes: number;
        work: number;
    };
    knownBotId?: number;
}
export declare function isTelegramSessionRecipientMissing(namespace: TelegramJournalNamespaceInspection, sessionId: string, recipientBindingKey: string, recoveryKey: string): boolean;
export declare function inspectTelegramProfileJournalNamespace(input: TelegramJournalNamespaceInspectionInput): TelegramJournalNamespaceInspection;
/** Read-only evidence over polling, retained flat recipients and role-neutral session journals. */
export declare function inspectTelegramSessionJournalNamespace(input: TelegramJournalNamespaceInspectionInput): TelegramJournalNamespaceInspection;
/** Resolve the current profile and identical inspection limits for both Workspace paths. */
export declare function createTelegramWorkspaceJournalAccess(deps: {
    getBotToken: () => string | undefined;
    getBotId: () => number | undefined;
    getProfileName: () => string | undefined;
    getDirectory: () => string;
    getPollingPath: (profile?: string) => string;
    serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
}): {
    inspect: () => TelegramJournalNamespaceInspection;
    recover(isCurrent: () => boolean, canReset: (path: string) => boolean): Promise<boolean>;
};
/** Explicit allocation pressure only. The caller holds profile admission and the Workspace gate.
 * Do not turn a failed census into permission to retire: selection always takes a fresh snapshot. */
export declare function recoverTelegramWorkspaceJournalTail(input: TelegramJournalNamespaceInspectionInput, serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>, isCurrent: () => boolean, canReset: (path: string) => boolean): boolean;
/** Whether an update addresses this private-chat Thread anywhere in its payload (message, callback, reaction, …). */
export declare function doesTelegramJournalUpdateNameThread(update: unknown, target: {
    chatId: number;
    threadId: number;
}): boolean;
/** A button tap alone carries no input, so it never keeps a tab whose inputs are resolved (the in-flight Cancel itself). */
export declare function isTelegramJournalLoneCallbackUpdate(update: unknown): boolean;
/** Exact creation and first-source evidence from a resolved one-shot Forward frame only. */
export interface TelegramForwardedTabJournalScope {
    journalBindingKey: string;
    updateId: number;
    createdAtMs: number;
}
export declare function withTelegramThreadCleanupIssuance<T>(owned: TelegramLockRuntime<{
    cwd: string;
}>["withOwnedTransport"], serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>, clear: () => boolean, issue: () => T): T | "blocked" | undefined;
/** The Worker and Pi use the same bounded namespace and per-family reference lifetime. */
export declare function prepareTelegramThreadCleanupInspection(scope: Omit<Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0], "limits" | "withSourceReference">, references: Pick<ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>, "withReference">): Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0];
/** Complete-empty protection only; caller holds source serialization through consumption. Never deletion authority. */
export declare function isTelegramThreadCleanupJournalNamespaceClear(input: TelegramJournalNamespaceInspectionInput & {
    requiredJournalBindingKeys: readonly string[];
    withSourceReference: NonNullable<TelegramJournalNamespaceInspectionInput["withSourceReference"]>;
    /**
     * The tab being cleaned and its own recorded inputs. When given, a plain pending input with no custody that
     * neither names this tab nor belongs to it cannot be delivered here and does not protect it, nor does a plain
     * button tap even in this tab; without it, every non-empty journal protects, as before.
     */
    cleanup?: {
        target: {
            chatId: number;
            threadId: number;
        };
        ownInputs: readonly {
            journalBindingKey: string;
            updateIds: readonly number[];
        }[];
        forwardedTab?: TelegramForwardedTabJournalScope;
    };
}): boolean;
/** Demand-driven recovery only; caller holds temporary-cleanup admission. Never a deletion grant. */
export declare function recoverTelegramThreadCleanupDeadQueueOwners(input: Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0] & {
    recoveryOwner: TelegramUpdateJournalQueueOwnerIdentity;
    isCurrent: () => boolean;
    withSourceSerialization: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
    getQueueProcessLiveness?: TelegramUpdateJournalStoreOptions["getQueueProcessLiveness"];
}): number;
export declare function getTelegramSessionGuardSnapshotName(name: string): string | undefined;
/** Read-only locator for the current guard; never creates a generation. */
export declare function getTelegramJournalFamilyMutexPath(path: string): string;
/** Standalone publications and stores open and close the guard inside source exclusion. */
export declare function withTelegramJournalFamilyTransaction<T>(path: string, operation: () => T): T;
/** The outer source stays held through guard close and unlink. */
export declare function retireTelegramSessionJournalFamily(path: string, remove: () => boolean): boolean;
/** Best-effort cleanup; only the caller's fresh State proof grants retirement authority. */
export declare function discardRetiredTelegramSessionJournal(input: {
    directory: string;
    path: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
    stillRetired: () => boolean;
}): boolean;
export declare function publishTelegramUpdateJournalSegment(path: string, segment: TelegramUpdateJournalSegment): TelegramUpdateJournalSegmentPublicationResult;
/** Shape only. Album membership requires whole-group admission by the transport. */
export declare function isTelegramUnquotedAllAttachment(entry: TelegramUpdateJournalEntry, operator: number): boolean;
/** Shape only: neither a fresh polling receipt nor a grant to route a historical entry. */
export declare function isTelegramUnquotedAllText(entry: TelegramUpdateJournalEntry, operator: number): boolean;
/** Presentation eligibility only. The clock, callback and original must still match at disposition. */
export declare function canRetainTelegramRoutingText(entry: TelegramUpdateJournalEntry, operator: number, nowMs?: number): boolean;
/** Stable profile+bot polling source scope; independent of the current polling host path or session folder. */
export declare function getTelegramUpdateJournalLowCursorStopPath(input: {
    path: string;
    profileName?: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
}): string;
export declare function createTelegramUpdateQueueHandoffToken(): string;
export declare function createTelegramUpdateJournalBotIdentity(input: {
    botToken: string;
    botId?: number;
}): TelegramUpdateJournalBotIdentity;
export declare function createTelegramUpdateJournalReceiptScope(input: {
    profileName?: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
}): string;
export declare function createTelegramUpdateJournalBindingKey(input: {
    path: string;
    profileName?: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
}): string;
export declare function getTelegramUpdateJournalBindingPath(journalBindingKey: string): string | undefined;
export declare function createTelegramUpdateJournalReceiptScopeResolver(deps: {
    getProfileName: () => string | undefined;
    getBotToken: () => string | undefined;
    getBotId: () => number | undefined;
}): () => string | undefined;
export interface TelegramUpdateJournalRuntimeBinding {
    runtimeKey: string;
    recoveryKey: string;
    journal: TelegramUpdateJournalStore;
    /** A duplicate confirms custody only; it cannot mint a second settlement handle. */
    acceptHandoffForSettlement?: (sourceKey: string, ...args: Parameters<AdmittedHandoff<TelegramUpdateJournalQueueHandoffAcceptResult>>) => Promise<{
        accepted: TelegramUpdateJournalQueueHandoffAcceptResult;
        complete?: (isCurrent: () => boolean) => TelegramUpdateJournalRemoveResult;
    }>;
    /** Strict, serialized diagnostic read; never open a legacy writer on a unified source. */
    readUnifiedPollingCursor?: () => number | undefined;
    readForProtection?: () => {
        entries: readonly TelegramUpdateJournalEntry[];
    };
    /** Strict observation under the caller's source exclusion. Never opens a repairing store. */
    inspectGroupExpiryForProtection?: (updateIds: readonly number[]) => TelegramRoutingInputExpiryEvidence[] | undefined;
    inspectRoutingCancellations?: () => Array<NonNullable<ReturnType<typeof projectWaitingRoutingText>> & {
        journalBindingKey: string;
        updateId: number;
        retainedPath: string;
        originalTarget?: TelegramUpdateJournalAbandonedPendingEvidence["originalTarget"];
    }>;
}
export interface TelegramUpdateJournalRuntimeBindingResolverDeps {
    getProfileName: () => string | undefined;
    getBotToken: () => string | undefined;
    getBotId: () => number | undefined;
    getJournalPath: (profileName?: string) => string;
    getQueueRuntimeIdentity?: () => TelegramUpdateJournalQueueRuntimeIdentity;
    withWriterAdmission?: <T>(operation: () => T) => T;
    withSourceSerialization?: TelegramUpdateJournalStoreOptions["withSourceSerialization"];
    getWorkspaceAdmission?: () => TelegramUpdateJournalStoreOptions["workspaceAdmission"];
    onRecovery?: (event: TelegramUpdateJournalRecoveryEvent) => void;
    /** Strict private source handles; on by default on every platform (see TELEGRAM_STRICT_READ_FLAGS). */
    strictSourceAccess?: boolean;
}
export declare function createTelegramUpdateJournalRuntimeBindingResolver(deps: TelegramUpdateJournalRuntimeBindingResolverDeps): () => TelegramUpdateJournalRuntimeBinding | undefined;
export type TelegramUpdateJournalReferenceClass = "leader-lifecycle" | "follower-lifecycle" | "polling-cursor" | "polling-bootstrap" | "workspace-retirement" | "operator-disposition" | "private-source-observation" | "queue-handoff";
export declare function createTelegramUpdateJournalReferenceRegistry(input?: {
    maxActive?: number;
}): {
    acquire(reference: {
        referenceClass: TelegramUpdateJournalReferenceClass;
        recoveryKey: string;
    }): () => void;
    list: () => {
        referenceClass: TelegramUpdateJournalReferenceClass;
        recoveryKey: string;
    }[];
    withReference<T>(reference: {
        referenceClass: TelegramUpdateJournalReferenceClass;
        recoveryKey: string;
    }, operation: () => T): T;
};
/** The legacy transfer precedes worker creation; its caller holds the exact polling reference. */
export declare function captureTelegramLegacyCursorTransfer(binding: TelegramUpdateJournalRuntimeBinding, resolve: () => TelegramUpdateJournalRuntimeBinding | undefined, isCurrent: () => boolean, isPending: () => boolean, withCursor: (publish: () => void) => void, onReleaseError: (error: unknown) => void, unifiedReferences?: CursorReferences): {
    assertCurrent: () => void;
    guardRemoval: ((remove: () => void) => void) | undefined;
    readJournal(): TelegramUpdateJournalFile;
    publishJournalCursor(cursor: number): Promise<void>;
};
export declare function withTelegramResolvedUpdateJournalReference<T>(input: {
    registry: ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>;
    resolveBinding(): TelegramUpdateJournalRuntimeBinding | undefined;
    referenceClass: TelegramUpdateJournalReferenceClass;
    operation(binding: TelegramUpdateJournalRuntimeBinding): T;
}): T | undefined;
/** Operator-distinct authority: routing never treats it as an owner cancellation. */
export declare const TELEGRAM_SESSION_ADOPTION_AUTHORITY_PREFIX = "session-successor:";
export interface TelegramSessionPendingAdoptionInput {
    recipientBindingKey: string;
    predecessorSessionId: string;
    successorSessionId: string;
    /** Caller proves the successor registration is current and no predecessor worker runs. */
    isCurrent: () => boolean;
}
export interface TelegramSessionPendingAdoptionResult {
    adoptedUpdateIds: number[];
    /** Already committed away by an earlier attempt; never re-appended, the private original remains. */
    retainedUpdateIds: number[];
}
export interface TelegramUpdateJournalBindingRuntime {
    resolveLeader: () => TelegramUpdateJournalRuntimeBinding | undefined;
    resolveFollower: () => TelegramUpdateJournalRuntimeBinding | undefined;
    resolveActive: () => TelegramUpdateJournalRuntimeBinding | undefined;
    getActiveRecoveryKey: () => string | undefined;
    /** Exact historical proof lookup; no store, admission, execution, recovery or mutation port. */
    inspectSourceAbandonment: (journalBindingKey: string, updateId: number) => TelegramUpdateJournalAbandonedPendingEvidence | undefined;
    inspectSourceGroupExpiry: (journalBindingKey: string, updateIds: readonly number[]) => TelegramRoutingInputExpiryEvidence[] | undefined;
    inspectSourceCompletion: (journalBindingKey: string, expected: TelegramUpdateJournalSourceCompletion) => TelegramUpdateJournalSourceCompletion | undefined;
    inspectQueuedReceipt: (journalBindingKey: string, expected: TelegramUpdateJournalQueuedCompletion) => TelegramUpdateJournalQueuedReceiptEvidence | undefined;
    /** Process-bound recipient view of an exact published source, never a wire path resolver. */
    resolveHandoffSource: (source: {
        sessionId: string;
        recipientBindingKey: string;
    }) => TelegramUpdateJournalRuntimeBinding | undefined;
    /** Read-only leader routing proof; the key must come from local custody, never the wire receipt. */
    hasQueueHandoffOffer: (localKey: string, input: TelegramUpdateJournalQueueHandoffInput) => boolean;
    /** In-process `/new` succession: move unclaimed predecessor pending inputs into the successor session journal. */
    adoptPredecessorPending: (input: TelegramSessionPendingAdoptionInput) => Promise<TelegramSessionPendingAdoptionResult>;
    /** Process-local: adopts from the previously prepared session of the same recipient key, then records the active one. */
    prepareActiveFollowerSuccession: (isCurrent: () => boolean) => Promise<TelegramSessionPendingAdoptionResult | undefined>;
    createRecipientResolver: (recipientBindingKey: string, sessionId?: string) => () => TelegramUpdateJournalRuntimeBinding | undefined;
    createLegacyRecipientResolver: (recipientBindingKey: string) => () => TelegramUpdateJournalRuntimeBinding | undefined;
    createPathResolver: (path: string) => () => TelegramUpdateJournalRuntimeBinding | undefined;
}
/** Strict historical evidence only. A transport broker never opens a Pi recipient lifecycle. */
export declare function createTelegramJournalSourceInspector(deps: {
    base: Pick<TelegramUpdateJournalRuntimeBindingResolverDeps, "getProfileName" | "getBotToken" | "getBotId" | "withSourceSerialization">;
    getRuntimeDir?: () => string;
    getLeaderJournalPath: (profileName?: string) => string;
}): {
    inspectHistoricalSource: <T>(journalBindingKey: string, operation: (file: TelegramUpdateJournalCodecFile, originals: TelegramUpdateJournalRetentionInspection["retainedInputs"], path: string) => T | undefined) => T | undefined;
    hasQueueHandoffOffer: (localKey: string, input: TelegramUpdateJournalQueueHandoffInput) => boolean;
};
export declare function createTelegramUpdateJournalBindingRuntime(deps: {
    base: Omit<TelegramUpdateJournalRuntimeBindingResolverDeps, "getJournalPath">;
    getLeaderJournalPath: (profileName?: string) => string;
    /** Runtime root; defaults to the leader journal's directory for flat layouts. */
    getRuntimeDir?: () => string;
    getFollowerJournalPath: (bindingKey: string, profileName?: string, sessionId?: string) => string;
    getActiveFollowerBindingKey: () => string;
    getActiveFollowerSessionId?: () => string | undefined;
    isFollowerRegistered: () => boolean;
    /** Historical inspection remains available; this only gates active replay and succession. */
    canReplayFollowerSource?: (source: {
        sessionId: string;
        recipientBindingKey: string;
    }) => boolean;
}): TelegramUpdateJournalBindingRuntime;
/** Only a refused source acquisition, never an exception from inside the source loan. */
export declare class TelegramJournalSourceBusyError extends TelegramFileTransactionBusyError {
}
export declare function runTelegramJournalStatePhase<T>(withState: <R>(operation: () => R) => R, current: () => boolean, commit: () => T, onWait?: (guard: "state" | "source") => void, afterRelease?: (result: T) => void): T | Promise<T>;
type SourceSerializer = NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
export declare function getTelegramJournalSourceMutexPath(runtimeDir: string): string;
/**
 * Journal-owned cross-family source serializer, lock-only and never authorization. Its guard lives
 * in the runtime service directory, so journal work never touches `telegram.json` or its
 * transaction. Acquire Workspace admission and any sender (config) admission first; never acquire
 * owners inside it. Callbacks must be synchronous: a returned promise is unprotected after its
 * synchronous prefix.
 */
export declare function createTelegramJournalSourceSerialization(getTransactionPath?: () => string): SourceSerializer;
export declare function telegramJournalSourceAccess(path: string): {
    directory: string;
    limits: {
        maxFiles: number;
        maxBytes: number;
        maxEntries: number;
        maxWork: number;
    };
};
export declare function telegramJournalAppendAdmission(workspaceAdmission: NonNullable<TelegramUpdateJournalStoreOptions["workspaceAdmission"]>, path: string, canonicalUpdates: readonly TelegramUpdateJournalInput[], requestedAcceptedThroughUpdateId?: number): {
    ledger: Pick<TelegramWorkspaceAdmissionLedger, "acquireAdmission" | "releaseAdmission"> & Partial<Pick<TelegramWorkspaceAdmissionLedger, "read">>;
    operationId: string;
    operationKind: string;
    scopes: TelegramWorkspaceAdmissionScope[];
};
export interface TelegramUnifiedInputJournalViewOptions {
    workspaceAdmission?: TelegramUpdateJournalStoreOptions["workspaceAdmission"];
    queueRuntimeIdentity?: TelegramUpdateJournalStoreOptions["queueRuntimeIdentity"];
    version: typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
    path: string;
    profileName?: string;
    botIdentity: TelegramUpdateJournalBotIdentity;
    sourceAccess: NonNullable<TelegramUpdateJournalStoreOptions["sourceAccess"]>;
    withSourceSerialization: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
    withWriterAdmission: NonNullable<TelegramUpdateJournalStoreOptions["withWriterAdmission"]>;
    maxEntries?: number;
    maxBytes?: number;
    onPublicationBoundary?: TelegramUpdateJournalStoreOptions["onPublicationBoundary"];
}
export interface TelegramUnifiedInputJournalAcquisitionInput {
    expectedSource: TelegramUpdateJournalEntryDigest;
    owner: TelegramUpdateJournalQueueOwnerIdentity;
    recipientBindingKey: string;
    executionUpdate?: TelegramJournaledUpdate;
    nowMs: number;
    isCurrent?: () => boolean;
}
export type TelegramUnifiedInputJournalBeginInput = Omit<TelegramUpdateJournalInputBeginInput, "authority"> & {
    isCurrent?: () => boolean;
};
export type TelegramUnifiedInputJournalQueueGroupInput = Omit<TelegramUpdateJournalInputQueueGroupInput, "authority"> & {
    isCurrent?: () => boolean;
};
export type TelegramUnifiedInputJournalCompletionInput = Omit<TelegramUpdateJournalInputCompletionInput, "authority"> & {
    isCurrent?: () => boolean;
};
type ForwardedInputAcquisition = {
    owner: TelegramUpdateJournalQueueOwnerIdentity;
    recipientBindingKey: string;
    sources: readonly (TelegramUpdateJournalEntryDigest & {
        journalBindingKey: string;
    })[];
    updates: readonly TelegramJournaledUpdate[];
    nowMs: number;
    isCurrent: () => boolean;
};
type ForwardedInputResult = Extract<TelegramUpdateJournalInputAcquisitionResult, {
    kind: "refused";
}> | {
    kind: "acquired" | "duplicate";
    entries: TelegramUpdateJournalEntry[];
};
type ForwardedInputBeginResult = Extract<TelegramUpdateJournalInputBeginResult, {
    kind: "refused";
}> | {
    kind: "begun";
    entries: TelegramUpdateJournalEntry[];
    sources: TelegramUpdateJournalInputQueueGroupSource[];
};
type ForwardingDisposition = {
    kind: "refused";
    reason: "unsupported-version" | "missing-source" | "conflict";
} | {
    kind: "owned" | "absent";
} | {
    kind: "retry-wait";
    entry: TelegramUpdateJournalEntry;
};
type RunningFailureDisposition = {
    kind: "refused";
    reason: "unsupported-version" | "missing-source" | "conflict";
} | {
    kind: "recorded";
    entry: TelegramUpdateJournalEntry;
};
type QueuedInputDisposition = {
    kind: "refused";
    reason: "unsupported-version" | "missing-source" | "conflict";
} | {
    kind: "ready";
} | {
    kind: "completed";
    removedUpdateIds: number[];
};
export interface TelegramUnifiedInputJournalView {
    readonly journalBindingKey: string;
    readonly handoff?: Pick<TelegramUpdateJournalStore, "offerAdmitted" | "cancelQueuedHandoff"> & Pick<TelegramUpdateJournalRuntimeBinding, "acceptHandoffForSettlement">;
    readonly routingInputs: NonNullable<TelegramUpdateJournalStore["routingInputs"]>;
    inspectPendingRetention: TelegramUpdateJournalStore["inspectPendingRetention"];
    abandonPending: TelegramUpdateJournalStore["abandonPending"];
    /** Caller holds the rooted source guard; never enter it recursively. */
    readForProtection(): TelegramUnifiedInputJournalCandidate;
    completeTransport(source: TelegramUpdateJournalEntryDigest, isCurrent: () => boolean): boolean;
    beginSelected(input: TelegramUnifiedInputJournalAcquisitionInput & {
        isCurrent: () => boolean;
        executionUpdate: TelegramJournaledUpdate;
    }): TelegramUpdateJournalInputBeginResult;
    recoverQueued(input: Parameters<TelegramUpdateJournalStore["recoverDeadQueueOwner"]>[0], recipientBindingKey: string, isCurrent: () => boolean): ReturnType<TelegramUpdateJournalStore["recoverDeadQueueOwner"]>;
    readSnapshot(): TelegramUnifiedInputJournalCandidate;
    readLowCursorStop(): TelegramUpdateJournalLowCursorStop | undefined;
    failRunning(input: TelegramUpdateJournalInputQueueGroupSource & {
        owner: TelegramUpdateJournalQueueOwnerIdentity;
        recipientBindingKey: string;
        failure: TelegramUpdateJournalFailureInput;
        isCurrent: () => boolean;
    }): RunningFailureDisposition;
    completeRunningGroup(input: {
        sources: readonly TelegramUpdateJournalInputQueueGroupSource[];
        owner: TelegramUpdateJournalQueueOwnerIdentity;
        recipientBindingKey: string;
        isCurrent: () => boolean;
    }): QueuedInputDisposition;
    settleQueuedGroup(input: {
        receipts: readonly TelegramUpdateJournalQueuedCompletion[];
        owner: TelegramUpdateJournalQueueOwnerIdentity;
        operation: "verify" | "complete";
        isCurrent: () => boolean;
    }): QueuedInputDisposition;
    completeEmptyProbe: TelegramUpdateJournalStore["completeEmptyProbe"];
    recordLowCursorStop: TelegramUpdateJournalStore["recordLowCursorStop"];
    assertBootstrap(cursor: number | undefined): void;
    bootstrap(cursor: number | undefined, isCurrent: () => boolean): void;
    appendPollingBatch(input: {
        /** Packet-scoped classification survives pre-entry contention, never a new poll. */
        filterEphemeralUpdates?: (updates: readonly TelegramJournaledUpdate[]) => readonly TelegramJournaledUpdate[];
        updates: readonly TelegramUpdateJournalInput[];
        expectedCursor: number | undefined;
        cursor: number;
        cutover?: Extract<TelegramPollingAppend, {
            prepare: unknown;
        }>["cutover"];
        evidence: readonly TelegramUpdateJournalEntryDigest[];
        isCurrent: () => boolean;
        withPairingAdmission: NonNullable<TelegramUpdateJournalStoreOptions["withPairingAdmission"]>;
    }): TelegramUpdateJournalAppendResult;
    settleQueuedInput(input: {
        operation: "verify" | "complete";
        journalBindingKey: string;
        receipt: TelegramUpdateJournalQueuedCompletion;
        owner: TelegramUpdateJournalQueueOwnerIdentity;
        isCurrent: () => boolean;
    }): QueuedInputDisposition;
    reconcileForwarding(input: {
        source: TelegramUpdateJournalEntryDigest & {
            journalBindingKey: string;
        };
        isCurrent: () => boolean;
        failure?: TelegramUpdateJournalFailureInput;
    }): ForwardingDisposition;
    acquireForwarded(input: ForwardedInputAcquisition): ForwardedInputResult;
    beginForwarded(input: Pick<ForwardedInputAcquisition, "owner" | "recipientBindingKey" | "isCurrent"> & {
        recoverDeadOwner?: boolean;
        ready: readonly TelegramUpdateJournalEntry[];
    }): ForwardedInputBeginResult;
    acquireInput(input: TelegramUnifiedInputJournalAcquisitionInput): TelegramUpdateJournalInputAcquisitionResult;
    beginInput(input: TelegramUnifiedInputJournalBeginInput): TelegramUpdateJournalInputBeginResult;
    queueInputGroup(input: TelegramUnifiedInputJournalQueueGroupInput): TelegramUpdateJournalInputQueueGroupResult;
    completeInput(input: TelegramUnifiedInputJournalCompletionInput): TelegramUpdateJournalInputCompletionResult;
}
type CursorReferences = Pick<ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>, "withReference">;
/** Positive pre-publication refusal, distinct from losing authority during a cutover. */
export declare class TelegramPollingCutoverRefusal extends TelegramUpdateJournalError {
    constructor(path: string, detail: string);
}
/** Elected polling startup only. Recipients never initialize, convert or repair their source. */
export declare function prepareTelegramUnifiedPollingSource(options: TelegramUnifiedInputJournalViewOptions & Pick<TelegramUpdateJournalStoreOptions, "onRecovery">, isCurrent: () => boolean, references?: CursorReferences): TelegramUnifiedInputJournalView;
/** Explicit 0.75.0 unified input view; strict pre-existing family only, no raw mutation surface. */
export declare function createTelegramUnifiedInputJournalView(options: TelegramUnifiedInputJournalViewOptions): TelegramUnifiedInputJournalView;
export declare function createTelegramUpdateJournalStore(options: TelegramUpdateJournalStoreOptions): TelegramUpdateJournalStore;
export {};
