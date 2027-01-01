/**
 * Durable Telegram Workspace admission and retirement fencing
 * Zones: telegram workspace identity, filesystem authority, process recovery
 * Owns profile-scoped admission leases, destructive fences, and deletion permits
 * Excludes journal/API operations, retirement policy, and binding persistence
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mutateTelegramRuntimeStateSection, readTelegramRuntimeState, renameTelegramPathWithRetry, TelegramRuntimeStateError, runTelegramRuntimeStatePhase, withTelegramRuntimeStateTransaction, withTelegramFileTransaction, } from "./locks.js";
import { getTelegramProcessLiveness, getTelegramProcessLivenessBatch, } from "./process-identity.js";
import { areTelegramTargetsEqual as areTargetsEqual, } from "./target.js";
import { isWireRecord as isRecord, isNonNegativeWireInteger as isSafeTimestamp, } from "./wire.js";
const TELEGRAM_WORKSPACE_ADMISSION_VERSION = 1;
const TELEGRAM_WORKSPACE_ADMISSION_MAX_LEASES = 4096;
const TELEGRAM_WORKSPACE_ADMISSION_MAX_TEXT = 512;
const activeTelegramWorkspaceAdmissionOperationIds = new Set();
export function normalizeTelegramWorkspaceJournalWriterClosureFence(value, profileKey) {
    if (!isRecord(value) ||
        value.destructiveKind !== "journal-writer-closure" ||
        value.phase !== "fenced" ||
        !isBoundedText(value.operationId) ||
        value.profileKey !== profileKey ||
        !isBoundedText(value.recoveryKey) ||
        !isSafeTimestamp(value.requestedAtMs) ||
        !isSafeTimestamp(value.acquiredAtMs))
        return undefined;
    const owner = normalizeOwner(value.owner);
    if (!owner ||
        Object.keys(value).some((key) => ![
            "destructiveKind",
            "phase",
            "operationId",
            "profileKey",
            "recoveryKey",
            "owner",
            "requestedAtMs",
            "acquiredAtMs",
        ].includes(key)))
        return undefined;
    return {
        destructiveKind: "journal-writer-closure",
        phase: "fenced",
        operationId: value.operationId,
        profileKey,
        recoveryKey: value.recoveryKey,
        owner,
        requestedAtMs: value.requestedAtMs,
        acquiredAtMs: value.acquiredAtMs,
    };
}
export function normalizeTelegramWorkspaceJournalWriterProtocolMode(value, profileKey) {
    if (!isRecord(value))
        return undefined;
    const keys = [
        "version",
        "protocol",
        "profileKey",
        "recoveryKey",
        "startupAuthorityId",
        "closureOperationId",
        "writerInventorySha256",
        "installedBy",
        "installedAtMs",
    ];
    const installedBy = normalizeOwner(value.installedBy);
    if (Object.keys(value).some((key) => !keys.includes(key)) ||
        value.version !== 1 ||
        value.protocol !== "custody-v3" ||
        value.profileKey !== profileKey ||
        !isBoundedText(value.recoveryKey) ||
        !isBoundedText(value.startupAuthorityId) ||
        !isBoundedText(value.closureOperationId) ||
        typeof value.writerInventorySha256 !== "string" ||
        !/^[a-f0-9]{64}$/u.test(value.writerInventorySha256) ||
        !installedBy ||
        !isSafeTimestamp(value.installedAtMs))
        return undefined;
    return {
        version: 1,
        protocol: "custody-v3",
        profileKey,
        recoveryKey: value.recoveryKey,
        startupAuthorityId: value.startupAuthorityId,
        closureOperationId: value.closureOperationId,
        writerInventorySha256: value.writerInventorySha256,
        installedBy,
        installedAtMs: value.installedAtMs,
    };
}
export function isTelegramWorkspaceRetirementFence(fence) {
    return fence.destructiveKind !== "journal-writer-closure";
}
export class TelegramWorkspaceAdmissionError extends Error {
    code;
    constructor(code, message, options) {
        super(message, options);
        this.name = "TelegramWorkspaceAdmissionError";
        this.code = code;
    }
}
// Only read-only allocation checks can resample a replaced inode.
// A decoded fence, a second interruption or any mutation outcome is final.
export function readTelegramWorkspaceAllocationFence(ledger, assertCurrent) {
    try {
        return ledger.read().fence;
    }
    catch (error) {
        if (!(error instanceof TelegramWorkspaceAdmissionError && error.code === "invalid-state" &&
            error.cause instanceof TelegramRuntimeStateError && error.cause.observedReplacement))
            throw error;
        assertCurrent();
        return ledger.read().fence;
    }
}
const admissionPhase = Symbol("workspace-admission-phase");
// Only the exact ledger CAS can wait. Neither permit issuance nor external work is a settlement.
export async function settleTelegramWorkspaceFence(ledger, method, expected, isCurrent) {
    const fence = cloneFence(expected);
    let result;
    const apply = (ports) => {
        result = ports[method](fence);
    };
    if (ledger.settlementPhase)
        await ledger.settlementPhase(isCurrent, apply);
    else if (isCurrent())
        apply(ledger);
    if (result === undefined || !isCurrent())
        authorityChanged("Telegram Workspace fence settlement authority changed.");
    return result;
}
function invalidInput(message) {
    throw new TelegramWorkspaceAdmissionError("invalid-input", message);
}
function invalidState(message, cause) {
    throw new TelegramWorkspaceAdmissionError("invalid-state", message, {
        cause,
    });
}
function authorityChanged(message) {
    throw new TelegramWorkspaceAdmissionError("authority-changed", message);
}
function isBoundedText(value) {
    return (typeof value === "string" &&
        value.length > 0 &&
        value.length <= TELEGRAM_WORKSPACE_ADMISSION_MAX_TEXT);
}
function isLeaderEpoch(value) {
    return ((typeof value === "number" && Number.isSafeInteger(value)) ||
        isBoundedText(value));
}
function normalizeTarget(value) {
    if (!isRecord(value))
        return undefined;
    if (!Number.isSafeInteger(value.chatId) ||
        value.chatId === 0 ||
        !Number.isSafeInteger(value.threadId) ||
        value.threadId <= 0) {
        return undefined;
    }
    return { chatId: value.chatId, threadId: value.threadId };
}
function normalizeOwner(value) {
    if (!isRecord(value))
        return undefined;
    if (!Number.isSafeInteger(value.processId) ||
        value.processId <= 0 ||
        !isBoundedText(value.processBirthId) ||
        !value.processBirthId.startsWith(`${value.processId}:`)) {
        return undefined;
    }
    return {
        processId: value.processId,
        processBirthId: value.processBirthId,
    };
}
function normalizeScope(value) {
    if (!isRecord(value))
        return undefined;
    if (value.kind === "profile")
        return { kind: "profile" };
    if (value.kind === "chat") {
        if (!Number.isSafeInteger(value.chatId) || value.chatId === 0)
            return undefined;
        return { kind: "chat", chatId: value.chatId };
    }
    if (value.kind === "target") {
        const target = normalizeTarget(value.target);
        return target ? { kind: "target", target } : undefined;
    }
    return undefined;
}
function normalizeLease(value, profileKey) {
    if (!isRecord(value))
        return undefined;
    const scope = normalizeScope(value.scope);
    const owner = normalizeOwner(value.owner);
    if (!isBoundedText(value.operationId) ||
        !isBoundedText(value.operationKind) ||
        value.profileKey !== profileKey ||
        !scope ||
        (value.operationKind === "turn.active" && scope.kind !== "target") ||
        !owner ||
        !isSafeTimestamp(value.acquiredAtMs)) {
        return undefined;
    }
    return {
        operationId: value.operationId,
        operationKind: value.operationKind,
        profileKey,
        scope,
        owner,
        acquiredAtMs: value.acquiredAtMs,
    };
}
function normalizeFence(value, profileKey) {
    if (!isRecord(value))
        return undefined;
    if (value.destructiveKind === "journal-writer-closure")
        return normalizeTelegramWorkspaceJournalWriterClosureFence(value, profileKey);
    const target = normalizeTarget(value.target);
    const owner = normalizeOwner(value.owner);
    if (!isBoundedText(value.operationId) ||
        !isBoundedText(value.retirementIntentId) ||
        value.profileKey !== profileKey ||
        !isBoundedText(value.bindingKey) ||
        !((typeof value.slot === "string" && /^[A-Z]$/u.test(value.slot)) ||
            (value.destructiveKind === "manual-thread-cleanup" && value.slot === null)) ||
        !target ||
        !isLeaderEpoch(value.leaderEpoch) ||
        !isSafeTimestamp(value.retirementRequestedAtMs) ||
        !owner ||
        !isSafeTimestamp(value.acquiredAtMs)) {
        return undefined;
    }
    if (value.destructiveKind !== undefined &&
        value.destructiveKind !== "pressure-retirement" &&
        value.destructiveKind !== "manual-thread-cleanup")
        return undefined;
    const base = {
        ...(value.destructiveKind === undefined
            ? {}
            : { destructiveKind: value.destructiveKind }),
        operationId: value.operationId,
        retirementIntentId: value.retirementIntentId,
        profileKey,
        bindingKey: value.bindingKey,
        slot: value.slot,
        target,
        leaderEpoch: value.leaderEpoch,
        retirementRequestedAtMs: value.retirementRequestedAtMs,
        owner,
        acquiredAtMs: value.acquiredAtMs,
    };
    if (value.phase === "fenced")
        return { ...base, phase: "fenced" };
    if (value.phase === "deletion-issued" &&
        isSafeTimestamp(value.deletionIssuedAtMs)) {
        return {
            ...base,
            phase: "deletion-issued",
            deletionIssuedAtMs: value.deletionIssuedAtMs,
        };
    }
    if (value.phase === "deletion-rejected" &&
        (value.destructiveKind === undefined ||
            value.destructiveKind === "pressure-retirement") &&
        isSafeTimestamp(value.deletionIssuedAtMs) &&
        isSafeTimestamp(value.rejectionConfirmedAtMs)) {
        const { destructiveKind: _kind, ...pressureBase } = base;
        return {
            ...pressureBase,
            ...(value.destructiveKind === "pressure-retirement"
                ? { destructiveKind: "pressure-retirement" }
                : {}),
            phase: "deletion-rejected",
            deletionIssuedAtMs: value.deletionIssuedAtMs,
            rejectionConfirmedAtMs: value.rejectionConfirmedAtMs,
        };
    }
    if (value.phase === "commit-ready" &&
        isSafeTimestamp(value.absenceConfirmedAtMs) &&
        (value.deletionIssuedAtMs === undefined ||
            isSafeTimestamp(value.deletionIssuedAtMs))) {
        return {
            ...base,
            phase: "commit-ready",
            absenceConfirmedAtMs: value.absenceConfirmedAtMs,
            ...(value.deletionIssuedAtMs === undefined
                ? {}
                : { deletionIssuedAtMs: value.deletionIssuedAtMs }),
        };
    }
    return undefined;
}
function cloneScope(scope) {
    return scope.kind === "target"
        ? { kind: "target", target: { ...scope.target } }
        : { ...scope };
}
function cloneLease(lease) {
    return {
        ...lease,
        scope: cloneScope(lease.scope),
        owner: { ...lease.owner },
    };
}
let scopedAdmissionIssuer = randomUUID();
const scopedAdmissionIssuerPattern = /^[a-f0-9-]{36}$/u;
const scopedAdmissionId = /^admission:v2:([a-zA-Z0-9_-]{43}):([a-f0-9-]{36}):([a-f0-9-]{36}):(0|[1-9][0-9]*)$/u;
/** The elected transport Worker shares its hosting module's issuer so same-generation leases stay process-local. */
export function getTelegramWorkspaceAdmissionIssuer() {
    return scopedAdmissionIssuer;
}
export function adoptTelegramWorkspaceAdmissionIssuer(issuer) {
    if (typeof issuer !== "string" || !scopedAdmissionIssuerPattern.test(issuer))
        throw new Error("Telegram Workspace admission issuer is invalid.");
    scopedAdmissionIssuer = issuer;
}
function assertScopedAdmissionIssuer(operationId) {
    const member = scopedAdmissionId.exec(operationId);
    if (operationId.startsWith("admission:") && member?.[2] !== scopedAdmissionIssuer) {
        authorityChanged("Telegram Workspace scoped admission issuer is not current.");
    }
    return member;
}
/** One pruning pass reuses liveness only for the exact process identity, never across transactions. */
function pruneDeadLeases(leases, getProcessLiveness, getProcessLivenessBatch) {
    const uniqueOwners = [];
    const ownerIndexByKey = new Map();
    const ownerIndexByLease = [];
    for (const [index, lease] of leases.entries()) {
        // Death ends process-local protection, not a scoped invocation or an issued
        // Bot API request. An unrelated writer cannot establish its remote outcome.
        if (lease.operationId.startsWith("admission:") || lease.operationKind.startsWith("api."))
            continue;
        const key = JSON.stringify([
            lease.owner.processId,
            lease.owner.processBirthId,
        ]);
        let ownerIndex = ownerIndexByKey.get(key);
        if (ownerIndex === undefined) {
            ownerIndex = uniqueOwners.length;
            ownerIndexByKey.set(key, ownerIndex);
            uniqueOwners.push(lease.owner);
        }
        ownerIndexByLease[index] = ownerIndex;
    }
    const liveness = getProcessLivenessBatch
        ? getProcessLivenessBatch(uniqueOwners)
        : uniqueOwners.map((owner) => getProcessLiveness(owner));
    return leases.filter((_lease, index) => {
        const ownerIndex = ownerIndexByLease[index];
        return ownerIndex === undefined || liveness[ownerIndex] !== "dead";
    });
}
export function resolveTelegramWorkspaceDestructiveFenceKind(fence) {
    return fence.destructiveKind ?? "pressure-retirement";
}
function cloneFence(fence) {
    return isTelegramWorkspaceRetirementFence(fence)
        ? { ...fence, target: { ...fence.target }, owner: { ...fence.owner } }
        : { ...fence, owner: { ...fence.owner } };
}
function readState(path, profileKey) {
    let raw;
    try {
        raw = readFileSync(path, "utf8");
    }
    catch (error) {
        if (error?.code === "ENOENT") {
            return {
                version: TELEGRAM_WORKSPACE_ADMISSION_VERSION,
                profileKey,
                leases: [],
            };
        }
        throw new TelegramWorkspaceAdmissionError("state-unavailable", "Telegram Workspace admission state is unavailable.", { cause: error });
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (error) {
        invalidState("Telegram Workspace admission state is malformed.", error);
    }
    return normalizeAdmissionState(parsed, profileKey);
}
function isConsolidatedAdmissionKey(value, profile) {
    if (!isBoundedText(value))
        return false;
    try {
        const key = JSON.parse(value);
        return (isRecord(key) &&
            Object.keys(key).length === 3 &&
            key.version === TELEGRAM_WORKSPACE_ADMISSION_VERSION &&
            key.profile === profile &&
            isRecord(key.bot) &&
            Object.keys(key.bot).length === 1 &&
            typeof key.bot.tokenSha256 === "string" &&
            /^[a-f0-9]{64}$/u.test(key.bot.tokenSha256));
    }
    catch {
        return false;
    }
}
/** An old empty section may be damaged without carrying any authority. */
function isEmptyAdmissionSection(value) {
    return value === undefined || (isRecord(value) && value.version === TELEGRAM_WORKSPACE_ADMISSION_VERSION &&
        Array.isArray(value.leases) && value.leases.length === 0 &&
        Object.keys(value).every(key => key === "version" || key === "profileKey" || key === "leases"));
}
function assertConnectionLeases(leases) {
    if (leases.some(lease => {
        if (!lease.operationId.startsWith("admission:"))
            return false;
        const member = scopedAdmissionId.exec(lease.operationId);
        return !member || (lease.owner.processId === process.pid && member[2] !== scopedAdmissionIssuer);
    }))
        authorityChanged("Telegram Workspace has unresolved scoped admission; connection left unchanged.");
    // Another live process may be completing valid work. Its mere presence is not a startup conflict.
    const owners = new Map(leases.map(({ owner }) => [JSON.stringify([owner.processId, owner.processBirthId]), owner]));
    if (getTelegramProcessLivenessBatch([...owners.values()]).some(status => status !== "alive"))
        authorityChanged("Telegram Workspace has unresolved admission from a stopped or unverified process; connection left unchanged.");
}
export function assertTelegramConnectionAdmission(profiles, affected, resetting = false) {
    for (const [profile, sections] of Object.entries(profiles)) {
        if (!resetting && profile !== affected.selected && profile !== affected.outgoing)
            continue;
        const admission = sections.admission;
        if (isEmptyAdmissionSection(admission))
            continue;
        if (resetting)
            authorityChanged("Telegram runtime reset would discard Workspace admission evidence.");
        const parsed = normalizeAdmissionState(admission, isRecord(admission) && typeof admission.profileKey === "string" ? admission.profileKey : "", profile);
        if (parsed.writerProtocolMode)
            authorityChanged("Telegram Workspace has a retained journal writer mode; connection left unchanged.");
        assertConnectionLeases(parsed.leases);
    }
}
/** Pure damage check for one consolidated admission section under its own stored profile key; throws when invalid. */
export function assertTelegramConsolidatedAdmissionSection(value, stateProfile) {
    if (value === undefined)
        return;
    normalizeAdmissionState(value, isRecord(value) && typeof value.profileKey === "string"
        ? value.profileKey
        : "", stateProfile);
}
function normalizeAdmissionState(parsed, profileKey, stateProfile) {
    if (parsed === undefined)
        return {
            version: TELEGRAM_WORKSPACE_ADMISSION_VERSION,
            profileKey,
            leases: [],
        };
    if (!isRecord(parsed))
        invalidState("Telegram Workspace admission state is invalid.");
    if (stateProfile !== undefined &&
        (Object.keys(parsed).some((key) => ![
            "version",
            "profileKey",
            "leases",
            "fence",
            "writerProtocolMode",
        ].includes(key)) ||
            !isConsolidatedAdmissionKey(parsed.profileKey, stateProfile)))
        invalidState("Telegram consolidated admission section identity is invalid.");
    if (parsed.version !== TELEGRAM_WORKSPACE_ADMISSION_VERSION ||
        !Array.isArray(parsed.leases) ||
        parsed.leases.length > TELEGRAM_WORKSPACE_ADMISSION_MAX_LEASES) {
        invalidState("Telegram Workspace admission state authority is invalid.");
    }
    if (parsed.profileKey !== profileKey) {
        if (parsed.leases.length === 0 &&
            parsed.fence === undefined &&
            parsed.writerProtocolMode === undefined) {
            return {
                version: TELEGRAM_WORKSPACE_ADMISSION_VERSION,
                profileKey,
                leases: [],
            };
        }
        invalidState("Telegram Workspace admission profile authority changed.");
    }
    const leases = parsed.leases.map((value) => normalizeLease(value, profileKey));
    if (leases.some((lease) => lease === undefined)) {
        invalidState("Telegram Workspace admission lease is invalid.");
    }
    const normalizedLeases = leases;
    if (new Set(normalizedLeases.map((lease) => lease.operationId)).size !==
        normalizedLeases.length) {
        invalidState("Telegram Workspace admission lease identity is duplicated.");
    }
    const fence = parsed.fence === undefined
        ? undefined
        : normalizeFence(parsed.fence, profileKey);
    if (parsed.fence !== undefined && !fence) {
        invalidState("Telegram Workspace retirement fence is invalid.");
    }
    const writerProtocolMode = parsed.writerProtocolMode === undefined
        ? undefined
        : normalizeTelegramWorkspaceJournalWriterProtocolMode(parsed.writerProtocolMode, profileKey);
    if (parsed.writerProtocolMode !== undefined && !writerProtocolMode)
        invalidState("Telegram Workspace writer protocol mode is invalid.");
    if (fence && writerProtocolMode)
        invalidState("Telegram Workspace destructive fence conflicts with writer protocol mode.");
    if (stateProfile !== undefined &&
        (!isDeepStrictEqual(parsed.leases, normalizedLeases) ||
            !isDeepStrictEqual(parsed.fence, fence) ||
            !isDeepStrictEqual(parsed.writerProtocolMode, writerProtocolMode)))
        invalidState("Telegram consolidated admission evidence cannot drop unknown fields.");
    return {
        version: TELEGRAM_WORKSPACE_ADMISSION_VERSION,
        profileKey,
        leases: normalizedLeases,
        ...(fence ? { fence } : {}),
        ...(writerProtocolMode ? { writerProtocolMode } : {}),
    };
}
function writeState(path, state, options) {
    const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
        options.onPublicationBoundary?.("before-write", path);
        writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
        });
        chmodSync(tempPath, 0o600);
        options.onPublicationBoundary?.("after-write-before-rename", path);
        try {
            if (!renameTelegramPathWithRetry(tempPath, path, {
                ...(options.publishRename ? { rename: options.publishRename } : {}),
            })) {
                throw new Error("Temporary admission state disappeared before publication.");
            }
            chmodSync(path, 0o600);
        }
        catch (error) {
            throw new TelegramWorkspaceAdmissionError("publication-unknown", "Telegram Workspace admission publication outcome is unknown.", { cause: error });
        }
    }
    finally {
        try {
            unlinkSync(tempPath);
        }
        catch {
            // A successful atomic rename consumes the temporary path.
        }
    }
}
function scopesConflict(scope, target) {
    if (scope.kind === "profile")
        return true;
    if (scope.kind === "chat")
        return scope.chatId === target.chatId;
    return areTargetsEqual(scope.target, target);
}
function admissionScopesOverlap(left, right) {
    if (left.kind === "target")
        return scopesConflict(right, left.target);
    if (right.kind === "target")
        return scopesConflict(left, right.target);
    return left.kind === "profile" || right.kind === "profile" || left.chatId === right.chatId;
}
function isWorkspaceAdmissionConflict(left, right) {
    // Only issuance is exclusive. A protocol-mode lease is not an in-flight writer.
    if (left === "workspace.delete-released-thread" || right === "workspace.delete-released-thread")
        return left !== "journal-write:custody-v3" && right !== "journal-write:custody-v3";
    const writer = left === "workspace.revoke-live-follower" ? right :
        right === "workspace.revoke-live-follower" ? left : undefined;
    return writer === "journal.append" || writer === "queue.handoff" || writer === "turn.active";
}
function areOwnersEqual(left, right) {
    return (left.processId === right.processId &&
        left.processBirthId === right.processBirthId);
}
function areScopesEqual(left, right) {
    if (left.kind !== right.kind)
        return false;
    if (left.kind === "profile" && right.kind === "profile")
        return true;
    if (left.kind === "chat" && right.kind === "chat") {
        return left.chatId === right.chatId;
    }
    return (left.kind === "target" &&
        right.kind === "target" &&
        areTargetsEqual(left.target, right.target));
}
function areLeasesEqual(left, right) {
    return (left.operationId === right.operationId &&
        left.operationKind === right.operationKind &&
        left.profileKey === right.profileKey &&
        areScopesEqual(left.scope, right.scope) &&
        areOwnersEqual(left.owner, right.owner) &&
        left.acquiredAtMs === right.acquiredAtMs);
}
function areFenceBasesEqual(left, right) {
    return (resolveTelegramWorkspaceDestructiveFenceKind(left) ===
        resolveTelegramWorkspaceDestructiveFenceKind(right) &&
        left.operationId === right.operationId &&
        left.retirementIntentId === right.retirementIntentId &&
        left.profileKey === right.profileKey &&
        left.bindingKey === right.bindingKey &&
        left.slot === right.slot &&
        areTargetsEqual(left.target, right.target) &&
        left.leaderEpoch === right.leaderEpoch &&
        left.retirementRequestedAtMs === right.retirementRequestedAtMs &&
        areOwnersEqual(left.owner, right.owner) &&
        left.acquiredAtMs === right.acquiredAtMs);
}
function areWriterProtocolModesEqual(left, right) {
    return (left.protocol === right.protocol &&
        left.profileKey === right.profileKey &&
        left.recoveryKey === right.recoveryKey &&
        left.startupAuthorityId === right.startupAuthorityId &&
        left.closureOperationId === right.closureOperationId &&
        left.writerInventorySha256 === right.writerInventorySha256 &&
        areOwnersEqual(left.installedBy, right.installedBy) &&
        left.installedAtMs === right.installedAtMs);
}
function areWriterClosureFencesEqual(left, right) {
    return (left.operationId === right.operationId &&
        left.profileKey === right.profileKey &&
        left.recoveryKey === right.recoveryKey &&
        areOwnersEqual(left.owner, right.owner) &&
        left.requestedAtMs === right.requestedAtMs &&
        left.acquiredAtMs === right.acquiredAtMs);
}
function areFencesEqual(left, right) {
    if (!areFenceBasesEqual(left, right) || left.phase !== right.phase)
        return false;
    if (left.phase === "fenced" && right.phase === "fenced")
        return true;
    if (left.phase === "deletion-issued" && right.phase === "deletion-issued") {
        return left.deletionIssuedAtMs === right.deletionIssuedAtMs;
    }
    if (left.phase === "deletion-rejected" &&
        right.phase === "deletion-rejected") {
        return (left.deletionIssuedAtMs === right.deletionIssuedAtMs &&
            left.rejectionConfirmedAtMs === right.rejectionConfirmedAtMs);
    }
    return (left.phase === "commit-ready" &&
        right.phase === "commit-ready" &&
        left.absenceConfirmedAtMs === right.absenceConfirmedAtMs &&
        left.deletionIssuedAtMs === right.deletionIssuedAtMs);
}
function validateOptions(options) {
    if (!isBoundedText(options.path)) {
        invalidInput("Telegram Workspace admission path is required.");
    }
    if (!isBoundedText(options.profileKey)) {
        invalidInput("Telegram Workspace admission profile authority is required.");
    }
    if (!normalizeOwner(options.owner)) {
        invalidInput("Telegram Workspace admission owner is invalid.");
    }
    if (options.stateProfile !== undefined &&
        (!isBoundedText(options.stateProfile) ||
            !isConsolidatedAdmissionKey(options.profileKey, options.stateProfile)))
        invalidInput("Telegram consolidated admission requires an exact bot/profile section identity.");
}
function validateOperationId(operationId) {
    if (!isBoundedText(operationId)) {
        invalidInput("Telegram Workspace admission operation identity is invalid.");
    }
}
function validateScope(scope) {
    if (!normalizeScope(scope)) {
        invalidInput("Telegram Workspace admission scope is invalid.");
    }
}
function validateExpectedLease(lease, profileKey) {
    if (!normalizeLease(lease, profileKey)) {
        invalidInput("Telegram Workspace admission lease authority is invalid.");
    }
}
function validateExpectedFence(fence, profileKey) {
    if (!normalizeFence(fence, profileKey)) {
        invalidInput("Telegram Workspace retirement fence authority is invalid.");
    }
}
export function createTelegramWorkspaceAdmissionOperationId() {
    return randomUUID();
}
export function createTelegramWorkspaceAdmissionProfileKey(input) {
    const profileName = (input.profileName ?? "default").trim();
    if (!isBoundedText(profileName) || !isBoundedText(input.botToken)) {
        invalidInput("Telegram Workspace admission bot/profile identity is invalid.");
    }
    return JSON.stringify({
        version: TELEGRAM_WORKSPACE_ADMISSION_VERSION,
        profile: profileName,
        bot: {
            tokenSha256: createHash("sha256").update(input.botToken).digest("hex"),
        },
    });
}
export function createTelegramWorkspaceAdmissionRuntimeBinding(input) {
    const { getProfileName, getBotToken, getStatePath } = input;
    if (typeof getStatePath !== "function")
        invalidInput("Telegram admission binding requires a State path resolver.");
    let current;
    return {
        resolve() {
            try {
                const botToken = getBotToken();
                if (!botToken) {
                    current = undefined;
                    return undefined;
                }
                const stateProfile = getProfileName() ?? "default";
                const profileKey = createTelegramWorkspaceAdmissionProfileKey({ profileName: stateProfile, botToken });
                const options = {
                    path: getStatePath(),
                    stateProfile,
                    stateTransaction: input.stateTransaction,
                    profileKey,
                    owner: input.owner,
                    getNowMs: input.getNowMs,
                    getProcessLiveness: input.getProcessLiveness,
                };
                // Validate even on reuse; snapshot metadata separately from the ledger's live owner fence.
                validateOptions(options);
                const authority = { ...options, owner: { ...options.owner },
                    getNowMs: options.getNowMs ?? Date.now,
                    getProcessLiveness: options.getProcessLiveness ?? getTelegramProcessLiveness };
                if (current && current.botToken === botToken &&
                    current.authority.path === authority.path &&
                    current.authority.stateProfile === authority.stateProfile &&
                    current.authority.stateTransaction === authority.stateTransaction &&
                    current.authority.profileKey === authority.profileKey &&
                    areOwnersEqual(current.authority.owner, authority.owner) &&
                    areOwnersEqual(current.options.owner, current.authority.owner) &&
                    current.authority.getNowMs === authority.getNowMs &&
                    current.authority.getProcessLiveness === authority.getProcessLiveness)
                    return current.ledger;
                current = undefined;
                const ledger = createTelegramWorkspaceAdmissionLedger(options);
                current = { ledger, options, authority, botToken };
                return ledger;
            }
            catch (error) {
                current = undefined;
                throw error;
            }
        },
    };
}
/** Stable admission-scope identity used by leases and admission-gated journal operations. */
export function getTelegramWorkspaceAdmissionScopeKey(scope) {
    if (scope.kind === "profile")
        return "profile";
    if (scope.kind === "chat")
        return `chat:${scope.chatId}`;
    return `target:${scope.target.chatId}:${scope.target.threadId}`;
}
function reserveTelegramWorkspaceAdmissionOperationId(operationId) {
    if (activeTelegramWorkspaceAdmissionOperationIds.has(operationId)) {
        invalidState("Telegram Workspace admission operation is already active.");
    }
    activeTelegramWorkspaceAdmissionOperationIds.add(operationId);
    return () => {
        activeTelegramWorkspaceAdmissionOperationIds.delete(operationId);
    };
}
/** Validated, de-duplicated scopes in the stable key order every admitted operation acquires. */
function normalizeTelegramWorkspaceAdmittedScopes(input) {
    validateOperationId(input.operationId);
    if (!isBoundedText(input.operationKind) || input.scopes.length === 0) {
        invalidInput("Telegram Workspace admitted operation is invalid.");
    }
    const uniqueScopes = new Map();
    for (const scope of input.scopes) {
        validateScope(scope);
        uniqueScopes.set(getTelegramWorkspaceAdmissionScopeKey(scope), cloneScope(scope));
    }
    return Array.from(uniqueScopes.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, scope]) => scope);
}
const preservationAcquisitionWitnesses = new WeakMap();
function acquireTelegramWorkspaceAdmittedScopes(input, scopes, acquired, standalone) {
    const group = createHash("sha256").update(input.operationId).digest("base64url");
    const invocation = randomUUID();
    for (const [index, scope] of scopes.entries()) {
        const request = {
            operationId: `admission:v2:${group}:${scopedAdmissionIssuer}:${invocation}:${index}`,
            operationKind: input.operationKind,
            scope,
        };
        const witness = standalone && input.operationKind === "workspace.preserve-dead-follower" && scopes.length === 1 && scope.kind === "profile"
            ? { operationId: request.operationId, entries: 0 }
            : undefined;
        if (witness)
            preservationAcquisitionWitnesses.set(request, witness);
        let result;
        try {
            result = input.ledger.acquireAdmission(request);
        }
        catch (error) {
            if (witness?.entries === 1 && witness.release) {
                try {
                    witness.release();
                }
                catch (cleanup) {
                    throw new AggregateError([error, cleanup], "Telegram Workspace preservation acquisition cleanup failed.");
                }
            }
            throw error;
        }
        finally {
            if (witness)
                preservationAcquisitionWitnesses.delete(request);
        }
        if (result.kind === "blocked") {
            throw new TelegramWorkspaceAdmissionError("admission-blocked", result.reason === "retirement-fenced"
                ? "Telegram Workspace operation is blocked by retirement."
                : "Telegram Workspace live follower revocation conflicts with journal or queue handoff work.");
        }
        acquired.push(result.lease);
    }
}
function releaseExactAdmission(ports, lease) {
    if (!ports.releaseAdmission(lease))
        throw new TelegramWorkspaceAdmissionError("authority-changed", "Telegram Workspace admission lease disappeared before release.");
}
export function runWithTelegramWorkspaceAdmissions(input) {
    const scopes = normalizeTelegramWorkspaceAdmittedScopes(input);
    const releaseActiveOperation = reserveTelegramWorkspaceAdmissionOperationId(input.operationId);
    const acquired = [];
    let outcome;
    try {
        acquireTelegramWorkspaceAdmittedScopes(input, scopes, acquired, !getTelegramWorkspaceAdmissionPhase(input.ledger));
        outcome = { ok: true, value: input.operation() };
    }
    catch (error) {
        outcome = { ok: false, error };
    }
    const releaseErrors = [];
    for (const lease of acquired.reverse()) {
        try {
            releaseExactAdmission(input.ledger, lease);
        }
        catch (error) {
            releaseErrors.push(error);
        }
    }
    releaseActiveOperation();
    if (releaseErrors.length > 0) {
        throw new AggregateError(outcome.ok ? releaseErrors : [outcome.error, ...releaseErrors], "Telegram Workspace admission release failed.");
    }
    if (!outcome.ok)
        throw outcome.error;
    return outcome.value;
}
export function getTelegramWorkspaceAdmissionPhase(ledger) {
    return ledger[admissionPhase];
}
export async function runWithTelegramWorkspaceAdmissionsAsync(input) {
    const { operationId, operationKind, ledger, operation, onReleaseError, assertCurrent } = input;
    const scopes = normalizeTelegramWorkspaceAdmittedScopes(input);
    const phase = ledger[admissionPhase] ?? (run => run(ledger));
    const acquired = [];
    const failures = [];
    const release = (ports) => {
        while (acquired.length) {
            try {
                releaseExactAdmission(ports, acquired.pop());
            }
            catch (error) {
                failures.push(error);
            }
        }
    };
    const finish = reserveTelegramWorkspaceAdmissionOperationId(operationId);
    try {
        const acquire = (ports) => {
            try {
                acquireTelegramWorkspaceAdmittedScopes({ ledger: ports, operationId, operationKind }, scopes, acquired, !ledger[admissionPhase]);
            }
            catch (error) {
                release(ports);
                throw error;
            }
        };
        if (assertCurrent && ledger[admissionPhase]) {
            const waiting = phase(ports => { assertCurrent(); acquire(ports); });
            if (waiting)
                await waiting;
        }
        else
            acquire(ledger);
        assertCurrent?.();
        const assertLeasesCurrent = ledger.read && (() => {
            const retained = ledger.read().leases;
            if (!acquired.length || acquired.some(lease => !retained.some(value => isDeepStrictEqual(lease, value))))
                throw new TelegramWorkspaceAdmissionError("authority-changed", "Telegram Workspace admission leases changed before entry.");
        });
        return await operation(assertLeasesCurrent);
    }
    finally {
        try {
            if (acquired.length) {
                const waiting = phase(release);
                if (waiting)
                    await waiting;
            }
        }
        catch (error) {
            failures.push(error);
        }
        finally {
            finish();
        }
        for (const error of failures) {
            try {
                onReleaseError?.(error);
            }
            catch { /* Diagnostics cannot change the operation outcome. */ }
        }
    }
}
export function createTelegramWorkspaceAdmissionLedger(options) {
    validateOptions(options);
    const suppliedOptions = options;
    if (options.stateProfile !== undefined)
        options = { ...options, owner: { ...options.owner } };
    const getNowMs = options.getNowMs ?? Date.now;
    const getProcessLiveness = options.getProcessLiveness ??
        ((owner) => getTelegramProcessLiveness(owner));
    const getProcessLivenessBatch = options.getProcessLiveness === undefined
        ? getTelegramProcessLivenessBatch
        : undefined;
    const transactionPath = `${options.path}.transaction`;
    const path = options.path, profileKey = options.profileKey, stateProfile = options.stateProfile, boundOwner = { ...options.owner };
    const publication = {
        publishRename: options.publishRename,
        onPublicationBoundary: options.onPublicationBoundary,
    };
    const isStorageCurrent = () => suppliedOptions.path === path &&
        suppliedOptions.profileKey === profileKey &&
        suppliedOptions.stateProfile === stateProfile &&
        suppliedOptions.stateTransaction === options.stateTransaction &&
        areOwnersEqual(suppliedOptions.owner, boundOwner);
    const mapStateError = (error) => {
        if (error instanceof TelegramRuntimeStateError)
            throw new TelegramWorkspaceAdmissionError(error.code === "invalid" ? "invalid-state" : error.code, "Telegram consolidated admission state operation failed.", { cause: error });
        throw error;
    };
    // One acquisition budget per phase. Only contention before entry can defer;
    // no transaction or borrowed capability survives into the business operation.
    const runPhase = run => runTelegramRuntimeStatePhase(options.stateTransaction ?? withTelegramRuntimeStateTransaction, path, loan => run({
        acquireAdmission: input => acquireAdmission(input, loan),
        releaseAdmission: lease => releaseAdmission(lease, loan),
    }), () => {
        if (!isStorageCurrent())
            authorityChanged("Telegram Workspace storage changed during admission.");
        return true;
    });
    function transact(operation, stateTransaction = options.stateTransaction, singleAttempt = false, protectDisconnect = false) {
        if (stateProfile !== undefined) {
            try {
                return mutateTelegramRuntimeStateSection(path, stateProfile, "admission", (current) => {
                    const state = normalizeAdmissionState(current, profileKey, stateProfile);
                    if (protectDisconnect)
                        assertConnectionLeases(state.leases);
                    const retained = protectDisconnect ? state.leases : pruneDeadLeases(state.leases, getProcessLiveness, getProcessLivenessBatch);
                    const pruned = retained.length !== state.leases.length;
                    state.leases = retained;
                    const outcome = operation(state);
                    return {
                        value: pruned || outcome.changed
                            ? normalizeAdmissionState(state, profileKey, stateProfile)
                            : current,
                        result: outcome.result,
                    };
                }, {
                    isCurrent: isStorageCurrent,
                    stateTransaction,
                    transactionOptions: singleAttempt ? { attempts: 1 } : undefined,
                    publishRename: publication.publishRename,
                    onPublicationBoundary(boundary) {
                        if (boundary !== "after-rename")
                            publication.onPublicationBoundary?.(boundary, path);
                    },
                });
            }
            catch (error) {
                return mapStateError(error);
            }
        }
        return withTelegramFileTransaction(transactionPath, () => {
            const state = readState(options.path, options.profileKey);
            const retainedLeases = pruneDeadLeases(state.leases, getProcessLiveness, getProcessLivenessBatch);
            const pruned = retainedLeases.length !== state.leases.length;
            if (pruned)
                state.leases = retainedLeases;
            const outcome = operation(state);
            if (pruned || outcome.changed)
                writeState(options.path, state, options);
            return outcome.result;
        });
    }
    function read() {
        let state;
        if (stateProfile !== undefined) {
            if (!isStorageCurrent())
                authorityChanged("Telegram consolidated admission storage authority changed.");
            try {
                options.stateTransaction?.assertReady?.(path);
                const file = readTelegramRuntimeState(path);
                const value = Object.hasOwn(file.profiles, stateProfile)
                    ? file.profiles[stateProfile]?.admission
                    : undefined;
                state = normalizeAdmissionState(value, profileKey, stateProfile);
                if (!isStorageCurrent())
                    authorityChanged("Telegram consolidated admission storage authority changed.");
            }
            catch (error) {
                return mapStateError(error);
            }
        }
        else
            state = readState(options.path, options.profileKey);
        return {
            profileKey: state.profileKey,
            leases: state.leases.map(cloneLease),
            ...(state.fence ? { fence: cloneFence(state.fence) } : {}),
            ...(state.writerProtocolMode
                ? {
                    writerProtocolMode: {
                        ...state.writerProtocolMode,
                        installedBy: { ...state.writerProtocolMode.installedBy },
                    },
                }
                : {}),
        };
    }
    function acquireAdmission(input, loan) {
        validateOperationId(input.operationId);
        if (!isBoundedText(input.operationKind)) {
            invalidInput("Telegram Workspace admission operation kind is invalid.");
        }
        validateScope(input.scope);
        if (input.operationKind === "turn.active" && input.scope.kind !== "target")
            invalidInput("Telegram Workspace active turn requires exact target scope.");
        // Dispatch and uncaptured API/recovery calls cannot defer their original
        // decision. Captured requests already wait outside this reducer via a loan.
        const immediate = !loan && (input.operationKind === "turn.active" ||
            input.operationKind.startsWith("api.") || input.operationKind === "workspace.recover-stale-target");
        const witness = preservationAcquisitionWitnesses.get(input);
        if (witness) {
            witness.entries++;
            witness.release = undefined;
        }
        const member = assertScopedAdmissionIssuer(input.operationId);
        const result = transact((state) => {
            if (member && state.leases.some((lease) => {
                if (!lease.operationId.startsWith("admission:"))
                    return false;
                const peer = scopedAdmissionId.exec(lease.operationId);
                return !peer || (peer[1] === member[1] && (peer[2] !== member[2] || peer[3] !== member[3]));
            }))
                authorityChanged("Telegram Workspace admission has an unresolved scoped invocation.");
            const journalOperation = input.operationKind === "journal-write" ||
                input.operationKind.startsWith("journal.");
            const protocolWriterHeld = state.leases.some((lease) => lease.operationKind === "journal-write:custody-v3" &&
                lease.scope.kind === "profile" &&
                areOwnersEqual(lease.owner, options.owner));
            if (state.writerProtocolMode && journalOperation && !protocolWriterHeld)
                authorityChanged("Telegram Workspace journal writer requires protocol authority.");
            const existing = state.leases.find((lease) => lease.operationId === input.operationId);
            if (existing) {
                const retried = {
                    operationId: input.operationId,
                    operationKind: input.operationKind,
                    profileKey: options.profileKey,
                    scope: cloneScope(input.scope),
                    owner: { ...options.owner },
                    acquiredAtMs: existing.acquiredAtMs,
                };
                if (!areLeasesEqual(existing, retried)) {
                    authorityChanged("Telegram Workspace admission operation identity changed.");
                }
                return {
                    result: {
                        kind: "acquired",
                        lease: cloneLease(existing),
                        resumed: true,
                    },
                    changed: false,
                };
            }
            if (state.fence &&
                (!isTelegramWorkspaceRetirementFence(state.fence) ||
                    scopesConflict(input.scope, state.fence.target))) {
                return {
                    result: { kind: "blocked", reason: "retirement-fenced" },
                    changed: false,
                };
            }
            // Check the durable leases in the acquisition transaction, even for the same owner.
            if (state.leases.some((lease) => isWorkspaceAdmissionConflict(input.operationKind, lease.operationKind) &&
                admissionScopesOverlap(input.scope, lease.scope))) {
                return {
                    result: { kind: "blocked", reason: "live-follower-revocation-conflict" },
                    changed: false,
                };
            }
            if (state.leases.length >= TELEGRAM_WORKSPACE_ADMISSION_MAX_LEASES) {
                invalidState("Telegram Workspace admission lease capacity is exhausted.");
            }
            const lease = {
                operationId: input.operationId,
                operationKind: input.operationKind,
                profileKey: options.profileKey,
                scope: cloneScope(input.scope),
                owner: { ...options.owner },
                acquiredAtMs: getNowMs(),
            };
            state.leases.push(lease);
            return {
                result: { kind: "acquired", lease: cloneLease(lease), resumed: false },
                changed: true,
            };
        }, loan, immediate, input.operationKind === "workspace.disconnect-thread");
        if (!loan && witness?.entries === 1 && result.kind === "acquired" && !result.resumed &&
            result.lease.operationId === witness.operationId && result.lease.scope.kind === "profile" &&
            result.lease.operationKind === "workspace.preserve-dead-follower") {
            const exact = cloneLease(result.lease);
            witness.release = () => {
                if (!releaseAdmission(exact))
                    authorityChanged("Telegram Workspace preservation acquisition disappeared before cleanup.");
            };
        }
        return result;
    }
    function releaseAdmission(expected, loan) {
        validateExpectedLease(expected, options.profileKey);
        assertScopedAdmissionIssuer(expected.operationId);
        if (!areOwnersEqual(expected.owner, options.owner)) {
            authorityChanged("Telegram Workspace admission release requires lease owner authority.");
        }
        return transact((state) => {
            const index = state.leases.findIndex((lease) => lease.operationId === expected.operationId);
            if (index < 0)
                return { result: false, changed: false };
            const current = state.leases[index];
            if (!areLeasesEqual(current, expected)) {
                authorityChanged("Telegram Workspace admission lease authority changed.");
            }
            state.leases.splice(index, 1);
            return { result: true, changed: true };
        }, loan);
    }
    function acquireJournalWriterClosure(input) {
        validateOperationId(input.operationId);
        const candidate = normalizeTelegramWorkspaceJournalWriterClosureFence({
            destructiveKind: "journal-writer-closure",
            phase: "fenced",
            ...input,
            profileKey: options.profileKey,
            owner: options.owner,
            acquiredAtMs: getNowMs(),
        }, options.profileKey);
        if (!candidate)
            invalidInput("Telegram Workspace writer closure input is invalid.");
        return transact((state) => {
            if (state.writerProtocolMode) {
                if (state.leases.length > 0)
                    return {
                        result: { kind: "blocked", reason: "admission-active" },
                        changed: false,
                    };
                let authorized = false;
                if (state.writerProtocolMode.recoveryKey === candidate.recoveryKey) {
                    try {
                        authorized =
                            options.authorizeJournalWriterProtocolClosure?.({
                                mode: {
                                    ...state.writerProtocolMode,
                                    installedBy: { ...state.writerProtocolMode.installedBy },
                                },
                                closure: cloneFence(candidate),
                            }) === true;
                    }
                    catch {
                        authorized = false;
                    }
                }
                if (!authorized)
                    return {
                        result: { kind: "blocked", reason: "retirement-active" },
                        changed: false,
                    };
                delete state.writerProtocolMode;
                state.fence = candidate;
                return {
                    result: {
                        kind: "acquired",
                        fence: cloneFence(candidate),
                        resumed: false,
                    },
                    changed: true,
                };
            }
            if (state.fence) {
                if (state.fence.destructiveKind === "journal-writer-closure") {
                    const resumed = {
                        ...candidate,
                        acquiredAtMs: state.fence.acquiredAtMs,
                    };
                    if (areWriterClosureFencesEqual(state.fence, resumed))
                        return {
                            result: {
                                kind: "acquired",
                                fence: cloneFence(state.fence),
                                resumed: true,
                            },
                            changed: false,
                        };
                    if (state.fence.operationId === candidate.operationId)
                        authorityChanged("Telegram Workspace writer closure authority changed.");
                }
                return {
                    result: { kind: "blocked", reason: "retirement-active" },
                    changed: false,
                };
            }
            if (state.leases.length > 0)
                return {
                    result: { kind: "blocked", reason: "admission-active" },
                    changed: false,
                };
            state.fence = candidate;
            return {
                result: {
                    kind: "acquired",
                    fence: cloneFence(candidate),
                    resumed: false,
                },
                changed: true,
            };
        }, options.stateTransaction, true);
    }
    function releaseJournalWriterClosure(expected) {
        const normalized = normalizeTelegramWorkspaceJournalWriterClosureFence(expected, options.profileKey);
        if (!normalized)
            invalidInput("Telegram Workspace writer closure authority is invalid.");
        if (!areOwnersEqual(expected.owner, options.owner))
            authorityChanged("Telegram Workspace writer closure release requires owner authority.");
        return transact((state) => {
            if (!state.fence)
                return { result: false, changed: false };
            if (state.fence.destructiveKind !== "journal-writer-closure" ||
                !areWriterClosureFencesEqual(state.fence, expected))
                authorityChanged("Telegram Workspace writer closure authority changed.");
            delete state.fence;
            return { result: true, changed: true };
        }, options.stateTransaction, true);
    }
    function installJournalWriterProtocolMode(expected, input) {
        const normalizedClosure = normalizeTelegramWorkspaceJournalWriterClosureFence(expected, options.profileKey);
        if (!normalizedClosure || !areOwnersEqual(expected.owner, options.owner))
            authorityChanged("Telegram Workspace writer protocol installation requires closure owner authority.");
        const candidate = normalizeTelegramWorkspaceJournalWriterProtocolMode({
            version: 1,
            protocol: "custody-v3",
            profileKey: options.profileKey,
            recoveryKey: expected.recoveryKey,
            startupAuthorityId: input.startupAuthorityId,
            closureOperationId: expected.operationId,
            writerInventorySha256: input.writerInventorySha256,
            installedBy: options.owner,
            installedAtMs: getNowMs(),
        }, options.profileKey);
        if (!candidate)
            invalidInput("Telegram Workspace writer protocol mode input is invalid.");
        return transact((state) => {
            if (state.writerProtocolMode) {
                const resumed = {
                    ...candidate,
                    installedAtMs: state.writerProtocolMode.installedAtMs,
                };
                if (areWriterProtocolModesEqual(state.writerProtocolMode, resumed) &&
                    !state.fence)
                    return {
                        result: {
                            mode: {
                                ...state.writerProtocolMode,
                                installedBy: { ...state.writerProtocolMode.installedBy },
                            },
                            resumed: true,
                        },
                        changed: false,
                    };
                authorityChanged("Telegram Workspace writer protocol mode authority changed.");
            }
            if (!state.fence ||
                state.fence.destructiveKind !== "journal-writer-closure" ||
                !areWriterClosureFencesEqual(state.fence, expected) ||
                state.leases.length !== 0)
                authorityChanged("Telegram Workspace writer closure authority changed before protocol installation.");
            state.writerProtocolMode = candidate;
            delete state.fence;
            return {
                result: {
                    mode: { ...candidate, installedBy: { ...candidate.installedBy } },
                    resumed: false,
                },
                changed: true,
            };
        }, options.stateTransaction, true);
    }
    function acquireJournalWriterAdmission(input) {
        validateOperationId(input.operationId);
        if (!isBoundedText(input.recoveryKey) ||
            !isBoundedText(input.startupAuthorityId) ||
            !isBoundedText(input.closureOperationId) ||
            !/^[a-f0-9]{64}$/u.test(input.writerInventorySha256))
            invalidInput("Telegram Workspace journal writer protocol authority is invalid.");
        return transact((state) => {
            const mode = state.writerProtocolMode;
            if (!mode ||
                mode.recoveryKey !== input.recoveryKey ||
                mode.startupAuthorityId !== input.startupAuthorityId ||
                mode.closureOperationId !== input.closureOperationId ||
                mode.writerInventorySha256 !== input.writerInventorySha256)
                authorityChanged("Telegram Workspace journal writer protocol authority changed.");
            const existing = state.leases.find((lease) => lease.operationId === input.operationId);
            const operationKind = "journal-write:custody-v3";
            if (existing) {
                const retried = {
                    operationId: input.operationId,
                    operationKind,
                    profileKey: options.profileKey,
                    scope: { kind: "profile" },
                    owner: { ...options.owner },
                    acquiredAtMs: existing.acquiredAtMs,
                };
                if (!areLeasesEqual(existing, retried))
                    authorityChanged("Telegram Workspace journal writer operation identity changed.");
                return {
                    result: {
                        kind: "acquired",
                        lease: cloneLease(existing),
                        resumed: true,
                    },
                    changed: false,
                };
            }
            if (state.fence)
                return {
                    result: { kind: "blocked", reason: "retirement-fenced" },
                    changed: false,
                };
            if (state.leases.length >= TELEGRAM_WORKSPACE_ADMISSION_MAX_LEASES)
                invalidState("Telegram Workspace admission lease capacity is exhausted.");
            const lease = {
                operationId: input.operationId,
                operationKind,
                profileKey: options.profileKey,
                scope: { kind: "profile" },
                owner: { ...options.owner },
                acquiredAtMs: getNowMs(),
            };
            state.leases.push(lease);
            return {
                result: { kind: "acquired", lease: cloneLease(lease), resumed: false },
                changed: true,
            };
        }, options.stateTransaction, true);
    }
    function acquireDestructiveFence(input, destructiveKind, loan) {
        validateOperationId(input.operationId);
        const candidate = normalizeFence({
            ...input,
            ...(destructiveKind === undefined ? {} : { destructiveKind }),
            profileKey: options.profileKey,
            owner: options.owner,
            acquiredAtMs: getNowMs(),
            phase: "fenced",
        }, options.profileKey);
        if (!candidate || !isTelegramWorkspaceRetirementFence(candidate)) {
            invalidInput("Telegram Workspace retirement fence input is invalid.");
        }
        return transact((state) => {
            if (state.fence) {
                if (!isTelegramWorkspaceRetirementFence(state.fence)) {
                    return {
                        result: { kind: "blocked", reason: "retirement-active" },
                        changed: false,
                    };
                }
                if (state.fence.phase === "fenced" &&
                    areFenceBasesEqual(state.fence, {
                        ...candidate,
                        acquiredAtMs: state.fence.acquiredAtMs,
                    })) {
                    return {
                        result: {
                            kind: "acquired",
                            fence: cloneFence(state.fence),
                            resumed: true,
                        },
                        changed: false,
                    };
                }
                if (state.fence.operationId === candidate.operationId) {
                    authorityChanged("Telegram Workspace retirement fence authority changed.");
                }
                return {
                    result: { kind: "blocked", reason: "retirement-active" },
                    changed: false,
                };
            }
            if (state.leases.some((lease) => scopesConflict(lease.scope, candidate.target))) {
                return {
                    result: { kind: "blocked", reason: "admission-active" },
                    changed: false,
                };
            }
            state.fence = candidate;
            return {
                result: {
                    kind: "acquired",
                    fence: cloneFence(candidate),
                    resumed: false,
                },
                changed: true,
            };
        }, loan);
    }
    function acquireRetirementFence(input) {
        return acquireDestructiveFence(input);
    }
    function acquireThreadCleanupFence(input, loan) {
        return acquireDestructiveFence({
            operationId: input.operationId,
            retirementIntentId: input.cleanupWorkSetId,
            bindingKey: input.bindingKey,
            slot: input.slot,
            target: input.target,
            leaderEpoch: input.leaderEpoch,
            retirementRequestedAtMs: input.cleanupRequestedAtMs,
        }, "manual-thread-cleanup", loan);
    }
    async function acquireFenceWhenCurrent(input, isCurrent) {
        const request = structuredClone(input);
        let result;
        await runTelegramRuntimeStatePhase(options.stateTransaction ?? withTelegramRuntimeStateTransaction, path, loan => {
            result = "cleanupWorkSetId" in request
                ? acquireThreadCleanupFence(request, loan)
                : acquireDestructiveFence(request, undefined, loan);
        }, () => isStorageCurrent() && isCurrent());
        return result;
    }
    // Exact profile/kind/owner preflight shared by owner-held fence transitions; the transaction still rechecks state.
    function assertOwnedFence(expected, expectedKind, ownerMessage) {
        validateExpectedFence(expected, options.profileKey);
        if (resolveTelegramWorkspaceDestructiveFenceKind(expected) !== expectedKind)
            authorityChanged("Telegram Workspace destructive fence kind changed.");
        if (!areOwnersEqual(expected.owner, options.owner))
            authorityChanged(ownerMessage);
    }
    function adoptRetirementFence(expected, replacement, expectedKind = "pressure-retirement") {
        validateExpectedFence(expected, options.profileKey);
        if (resolveTelegramWorkspaceDestructiveFenceKind(expected) !== expectedKind)
            authorityChanged("Telegram Workspace destructive fence kind changed.");
        if (!normalizeOwner(replacement.owner) ||
            !isLeaderEpoch(replacement.leaderEpoch)) {
            invalidInput("Telegram Workspace retirement successor authority is invalid.");
        }
        if (!areOwnersEqual(replacement.owner, options.owner)) {
            authorityChanged("Telegram Workspace retirement adoption requires successor owner authority.");
        }
        const adopted = {
            ...cloneFence(expected),
            owner: { ...replacement.owner },
            leaderEpoch: replacement.leaderEpoch,
        };
        return transact((state) => {
            if (!state.fence || !isTelegramWorkspaceRetirementFence(state.fence)) {
                authorityChanged("Telegram Workspace retirement fence is absent or has another kind.");
            }
            if (areFencesEqual(state.fence, adopted)) {
                return { result: cloneFence(state.fence), changed: false };
            }
            if (!areFencesEqual(state.fence, expected)) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            state.fence = adopted;
            return { result: cloneFence(adopted), changed: true };
        }, options.stateTransaction, true);
    }
    function issueDeletionPermit(expected, expectedKind = "pressure-retirement") {
        assertOwnedFence(expected, expectedKind, "Telegram Workspace deletion permit requires fence owner authority.");
        return transact((state) => {
            if (!state.fence || !isTelegramWorkspaceRetirementFence(state.fence)) {
                authorityChanged("Telegram Workspace retirement fence is absent or has another kind.");
            }
            if (state.fence.operationId === expected.operationId &&
                areFenceBasesEqual(state.fence, expected) &&
                state.fence.phase !== "fenced") {
                return {
                    result: { kind: "already-issued", fence: cloneFence(state.fence) },
                    changed: false,
                };
            }
            if (!areFencesEqual(state.fence, expected)) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            if (state.fence.phase !== "fenced") {
                return {
                    result: { kind: "already-issued", fence: cloneFence(state.fence) },
                    changed: false,
                };
            }
            const deletionIssuedAtMs = getNowMs();
            const issued = {
                ...state.fence,
                phase: "deletion-issued",
                deletionIssuedAtMs,
            };
            state.fence = issued;
            return {
                result: {
                    kind: "issued",
                    fence: cloneFence(issued),
                    permit: {
                        ...(issued.destructiveKind === undefined
                            ? {}
                            : { destructiveKind: issued.destructiveKind }),
                        operationId: issued.operationId,
                        retirementIntentId: issued.retirementIntentId,
                        profileKey: issued.profileKey,
                        bindingKey: issued.bindingKey,
                        slot: issued.slot,
                        target: { ...issued.target },
                        leaderEpoch: issued.leaderEpoch,
                        issuedAtMs: deletionIssuedAtMs,
                    },
                },
                changed: true,
            };
        }, options.stateTransaction, true);
    }
    function confirmRetirementAbsence(expected, expectedKind = "pressure-retirement", loan) {
        assertOwnedFence(expected, expectedKind, "Telegram Workspace absence confirmation requires fence owner authority.");
        if (expected.phase === "deletion-rejected") {
            authorityChanged("Rejected Telegram Workspace deletion cannot confirm absence.");
        }
        return transact((state) => {
            if (!state.fence || !isTelegramWorkspaceRetirementFence(state.fence)) {
                authorityChanged("Telegram Workspace retirement fence is absent or has another kind.");
            }
            if (state.fence.operationId === expected.operationId &&
                areFenceBasesEqual(state.fence, expected) &&
                state.fence.phase === "commit-ready") {
                return { result: cloneFence(state.fence), changed: false };
            }
            if (!areFencesEqual(state.fence, expected)) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            const ready = {
                ...state.fence,
                phase: "commit-ready",
                absenceConfirmedAtMs: getNowMs(),
                ...(state.fence.phase === "deletion-issued"
                    ? { deletionIssuedAtMs: state.fence.deletionIssuedAtMs }
                    : {}),
            };
            state.fence = ready;
            return { result: cloneFence(ready), changed: true };
        }, loan);
    }
    function releaseUnissuedRetirementFence(expected, expectedKind = "pressure-retirement", loan) {
        assertOwnedFence(expected, expectedKind, "Telegram Workspace fence release requires owner authority.");
        return transact((state) => {
            if (!state.fence)
                return { result: false, changed: false };
            if (!isTelegramWorkspaceRetirementFence(state.fence))
                authorityChanged("Telegram Workspace retirement fence has another kind.");
            if (!areFencesEqual(state.fence, expected)) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            if (state.fence.phase !== "fenced") {
                authorityChanged("Issued Telegram Workspace retirement fence cannot be released.");
            }
            delete state.fence;
            return { result: true, changed: true };
        }, loan);
    }
    function completeDestructiveFence(expected, expectedKind, requiredPhase, loan) {
        assertOwnedFence(expected, expectedKind, "Telegram Workspace fence completion requires owner authority.");
        return transact((state) => {
            if (!state.fence)
                return { result: false, changed: false };
            if (!isTelegramWorkspaceRetirementFence(state.fence))
                authorityChanged("Telegram Workspace retirement fence has another kind.");
            if (!areFencesEqual(state.fence, expected)) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            if (state.fence.phase !== requiredPhase) {
                authorityChanged(`Telegram Workspace fence completion requires ${requiredPhase}.`);
            }
            delete state.fence;
            return { result: true, changed: true };
        }, loan);
    }
    function confirmRetirementRejection(expected) {
        validateExpectedFence(expected, options.profileKey);
        if (resolveTelegramWorkspaceDestructiveFenceKind(expected) !==
            "pressure-retirement" ||
            !areOwnersEqual(expected.owner, options.owner) ||
            (expected.phase !== "deletion-issued" &&
                expected.phase !== "deletion-rejected")) {
            authorityChanged("Telegram Workspace rejection requires exact issued retirement authority.");
        }
        return transact((state) => {
            const current = state.fence;
            if (!current ||
                !isTelegramWorkspaceRetirementFence(current) ||
                !areFenceBasesEqual(current, expected) ||
                (current.phase !== "deletion-issued" &&
                    current.phase !== "deletion-rejected") ||
                current.deletionIssuedAtMs !== expected.deletionIssuedAtMs ||
                (expected.phase === "deletion-rejected" &&
                    !areFencesEqual(current, expected))) {
                authorityChanged("Telegram Workspace retirement fence authority changed.");
            }
            if (current.phase === "deletion-rejected")
                return { result: cloneFence(current), changed: false };
            const rejected = {
                ...current,
                destructiveKind: "pressure-retirement",
                phase: "deletion-rejected",
                rejectionConfirmedAtMs: getNowMs(),
            };
            state.fence = rejected;
            return { result: cloneFence(rejected), changed: true };
        });
    }
    const settlementPorts = (loan) => ({
        confirmThreadCleanupAbsence: fence => confirmRetirementAbsence(fence, "manual-thread-cleanup", loan),
        releaseUnissuedThreadCleanupFence: fence => releaseUnissuedRetirementFence(fence, "manual-thread-cleanup", loan),
        completeThreadCleanupFence: fence => completeDestructiveFence(fence, "manual-thread-cleanup", "commit-ready", loan),
        releaseUnissuedRetirementFence: fence => releaseUnissuedRetirementFence(fence, "pressure-retirement", loan),
        completeReleasedSlot: fence => completeDestructiveFence(fence, "pressure-retirement", "deletion-issued", loan),
        completeRetirementFence: fence => completeDestructiveFence(fence, "pressure-retirement", "commit-ready", loan),
        completeRejectedRetirementFence: fence => completeDestructiveFence(fence, "pressure-retirement", "deletion-rejected", loan),
    });
    const settlementPhase = (isCurrent, apply) => runTelegramRuntimeStatePhase(options.stateTransaction ?? withTelegramRuntimeStateTransaction, path, loan => apply(settlementPorts(loan)), () => isStorageCurrent() && isCurrent());
    function adoptThreadCleanupFence(expected, replacement) {
        return adoptRetirementFence(expected, replacement, "manual-thread-cleanup");
    }
    function issueThreadCleanupDeletionPermit(expected) {
        return issueDeletionPermit(expected, "manual-thread-cleanup");
    }
    return {
        getProfileKey: () => stateProfile === undefined ? options.profileKey : profileKey,
        getOwner: () => ({
            ...(stateProfile === undefined ? options.owner : boundOwner),
        }),
        listReservedSlots: assertAllocationCurrent => {
            const fence = assertAllocationCurrent
                ? readTelegramWorkspaceAllocationFence({ read }, assertAllocationCurrent)
                : read().fence;
            return fence && isTelegramWorkspaceRetirementFence(fence) && fence.slot !== null
                ? [fence.slot]
                : [];
        },
        read,
        ...(stateProfile === undefined ? {} : { [admissionPhase]: runPhase }),
        acquireAdmission: input => acquireAdmission(input),
        releaseAdmission: lease => releaseAdmission(lease),
        acquireActiveTurn(target) {
            const admission = acquireAdmission({
                operationId: createTelegramWorkspaceAdmissionOperationId(),
                operationKind: "turn.active",
                scope: { kind: "target", target },
            });
            if (admission.kind === "blocked")
                return admission;
            // The exact acquired lease outlives registration and publication. Only
            // pre-entry contention may wait; never reissue an uncertain removal.
            let issued = false, pending;
            return {
                kind: "acquired",
                release() {
                    if (issued)
                        return pending;
                    if (stateProfile === undefined) {
                        releaseAdmission(admission.lease);
                        issued = true;
                        return;
                    }
                    issued = true;
                    pending = runPhase(ports => releaseExactAdmission(ports, admission.lease));
                    return pending;
                },
            };
        },
        hasActiveTurn(target) {
            validateScope({ kind: "target", target });
            const matching = read().leases.filter((lease) => lease.operationKind === "turn.active" &&
                lease.scope.kind === "target" && areTargetsEqual(lease.scope.target, target));
            return pruneDeadLeases(matching, getProcessLiveness, getProcessLivenessBatch).length > 0;
        },
        acquireJournalWriterClosure,
        releaseJournalWriterClosure,
        installJournalWriterProtocolMode,
        acquireJournalWriterAdmission,
        acquireRetirementFence,
        acquireThreadCleanupFence: input => acquireThreadCleanupFence(input),
        ...(stateProfile === undefined ? {} : { acquireFenceWhenCurrent, settlementPhase }),
        adoptRetirementFence,
        adoptThreadCleanupFence,
        issueDeletionPermit,
        issueThreadCleanupDeletionPermit,
        confirmRetirementAbsence: expected => confirmRetirementAbsence(expected),
        confirmRetirementRejection,
        ...settlementPorts(),
    };
}
