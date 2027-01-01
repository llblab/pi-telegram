/**
 * Telegram bus follower runtime
 * Zones: multi-instance bus, follower lifecycle, manual registration
 * Owns this Pi instance's follower-side bus behavior: manual registration,
 * heartbeat, forwarded-update receiving, and follower-routed API calls.
 * It must not spawn Pi processes or create hidden Telegram-originated instances.
 */
import { createHash } from "node:crypto";
import { getTelegramAttachmentControlId, getTelegramTextInputControlId } from "./delivery.js";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bindTelegramForwardedAlbum, bindTelegramReroutedFile, TELEGRAM_REROUTED_FILE_FIELD } from "./media.js";
import { acceptTelegramHandoffForSettlement, bindTelegramFollowerStartSource, createTelegramUnifiedRecipientBinding, getTelegramQueueHandoffDonorOwner, isTelegramFollowerStartCarrier, recordTelegramDeadQueueOwnerCleanup } from "./updates.js";
import { classifyTelegramBusTransportError, getTelegramBusTransportRetryPolicy, TELEGRAM_BUS_REGISTRATION_RETRY, TelegramBusConnectionReadinessExpiredError, } from "./bus-transport.js";
import { createTelegramBusFollowerDeliveryIdentity, getTelegramBusAlbumSourceIds, createTelegramBusForeignOwnedUpdateForwarder, createTelegramBusLocalServer, createTelegramBusRequestIdFactory, createUnauthorizedBusAck, rejectTelegramBusRequest, getTelegramBusProtocolCompatibility, getTelegramBusRegistrationCompatibility, getTelegramBusSocketPath, hasTelegramBusCapability, parseTelegramBusQueueTarget, telegramQueueRecipientProof, telegramQueueAckProof, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET, TELEGRAM_BUS_CAPABILITY_QUEUE_ACK, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF, hasTelegramBusSteerQueueHandoffCapability, hasTelegramBusLiveConnectionEvictionCapability, supportsTelegramBusLiveConnectionEviction, isTelegramBusEnvelopeAuthorized, parseTelegramBusEnvelope, resolveTelegramBusSocketPath, sendTelegramBusLocalEnvelope, getTelegramBusDisplayModeCapability, isTelegramBusGuardedCall, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING, TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT, TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME, TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES, getTelegramBusHeldCommandCapabilities, TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES, TelegramBusLocalAuthorityError, TelegramBusArtifactIpcError, TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE, } from "./bus.js";
import { parseTelegramUpdateJournalQueueOwner, TelegramUpdateJournalError, createTelegramUnifiedInputJournalView, TELEGRAM_FOLLOWER_ALBUM_FIELD, telegramJournalSourceAccess, runTelegramJournalStatePhase, } from "./journal.js";
import { TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS, TelegramFileTransactionBusyError, TelegramCommandStateWindow, TelegramRuntimeStateError, captureTelegramWorkerInputSource, isSameTelegramLockOwner, } from "./locks.js";
import * as Machine from "./machine.js";
import { TelegramClassicOnlyError, TelegramFollowerRegistrationCancelledError, TelegramFollowerReadinessExpiredError } from "./polling.js";
import { isPiStaleContextError } from "./pi.js";
import { areTelegramTargetsEqual, isTelegramThreadTarget, parseTelegramTarget as parseTarget, } from "./target.js";
import { isTelegramApiMethodRetrySafe, assertTelegramApiCallAuthority, TelegramApiAuthorityError, TelegramInboundFileSizeLimitError, TelegramCloudFileTooBigError, TelegramFileIdInvalidError, TelegramFileContentHttpError, TelegramApiCommitUnknownError, telegramSharedRequestRejection, TelegramApiFollowerNotAllowedError, TelegramApiStaleTargetError, } from "./telegram-api.js";
import * as Threads from "./threads.js";
import { isWireRecord as isRecord } from "./wire.js";
import { createTelegramWorkspaceAdmissionOperationId, runWithTelegramWorkspaceAdmissionsAsync, TelegramWorkspaceAdmissionError, } from "./workspace-admission.js";
import * as WorkspaceIdentity from "./workspace-identity.js";
const TELEGRAM_BUS_FOLLOWER_PROMOTION_GRACE_MS = 2_500;
const TELEGRAM_FOLLOWER_SESSION_HANDOFF_TTL_MS = 30_000;
const TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS = 30_000;
const TELEGRAM_BUS_FOLLOWER_API_SLOW_CALL_MS = 1_500;
/** One extra liveness probe before a missed heartbeat discards the registration; short so a dead leader still fails over fast. */
const TELEGRAM_BUS_FOLLOWER_REGISTRATION_PROBE_MS = 2_000;
/** A relayed capability older than a few missed heartbeats is stale and the follower probes for itself again. */
const TELEGRAM_BUS_FOLLOWER_RELAYED_CAPABILITY_MAX_AGE_MS = 5_000;
const TELEGRAM_BUS_FOLLOWER_REGISTRATION_WAIT_MS = 30_000;
export const TELEGRAM_BUS_FOLLOWER_HEARTBEAT_TIMEOUT_MS = TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS;
const TELEGRAM_BUS_FOLLOWER_REGISTRATION_RETRY_ATTEMPTS = TELEGRAM_BUS_REGISTRATION_RETRY.attempts;
const TELEGRAM_BUS_FOLLOWER_REGISTRATION_RETRY_DELAY_MS = TELEGRAM_BUS_REGISTRATION_RETRY.delayMs;
const TELEGRAM_FOLLOWER_SESSION_HANDOFF_KEY = "__piTelegramFollowerSessionHandoff";
export function getTelegramFollowerSessionHandoff() {
    const value = globalThis[TELEGRAM_FOLLOWER_SESSION_HANDOFF_KEY];
    if (!value || typeof value !== "object")
        return undefined;
    const handoff = value;
    if (typeof handoff.pid !== "number" ||
        (handoff.profileName !== undefined && typeof handoff.profileName !== "string") ||
        typeof handoff.instanceId !== "string" ||
        typeof handoff.createdAtMs !== "number" ||
        !handoff.target ||
        typeof handoff.target !== "object" ||
        typeof handoff.target.chatId !== "number") {
        return undefined;
    }
    return handoff;
}
export function setTelegramFollowerSessionHandoff(handoff) {
    const store = globalThis;
    if (!handoff)
        delete store[TELEGRAM_FOLLOWER_SESSION_HANDOFF_KEY];
    else
        store[TELEGRAM_FOLLOWER_SESSION_HANDOFF_KEY] = handoff;
}
/** The suspended registration and any SDK witness must identify the same predecessor. */
export function matchesTelegramFollowerSessionHandoff(handoff, source) {
    return source.sourceInstanceId === handoff.instanceId && source.sourceSessionId === handoff.recipient?.sessionId &&
        source.profileName === (handoff.profileName ?? "default") && source.target.chatId === handoff.target.chatId &&
        source.target.threadId === handoff.target.threadId && source.slot === handoff.slot;
}
export function isTelegramFollowerSessionHandoffFresh(handoff, options = {}) {
    if (!handoff)
        return false;
    const pid = options.pid ?? process.pid;
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = options.ttlMs ?? TELEGRAM_FOLLOWER_SESSION_HANDOFF_TTL_MS;
    return handoff.pid === pid && nowMs - handoff.createdAtMs <= ttlMs;
}
export function createTelegramBusQueueJournalAuthority(deps) {
    const { instanceId, registrationState, session, transport, getSessionId, getWorkspaceCwd, getFollowerProfileKey, getAdmissionProfileKey, getCurrentLeaderEpoch, hasPublishedFollowerBinding, } = deps;
    function captureRegistrationAuthority(ctx, registrationGeneration, expectedTarget, purpose = "registration", forwarding) {
        const registration = registrationState;
        const lifetime = registration.capturePublicationRegistration?.();
        const target = registration.getTarget();
        const slot = registration.getSlot();
        const sessionGeneration = session.getGeneration();
        const stamp = transport.getStamp();
        const sessionId = getSessionId(ctx);
        const cwd = getWorkspaceCwd(ctx);
        const profileKey = getFollowerProfileKey();
        const admissionProfile = getAdmissionProfileKey();
        const classic = purpose === "append" && target?.threadId === undefined && slot === undefined;
        const epoch = classic ? getCurrentLeaderEpoch() : undefined;
        const previousTurn = typeof purpose === "object" && target && target.chatId === expectedTarget.chatId &&
            isTelegramThreadTarget(expectedTarget) && !areTelegramTargetsEqual(target, expectedTarget)
            ? { target: { ...expectedTarget }, registrationGeneration } : undefined;
        if (!lifetime || !target || (purpose === "publication" && !lifetime.apiIncarnation) ||
            (classic ? epoch === undefined || deps.getClassicOperator?.() !== target.chatId
                : !isTelegramThreadTarget(target) || !slot) ||
            (!previousTurn && !areTelegramTargetsEqual(target, expectedTarget)) ||
            !sessionId || !cwd || !profileKey || !admissionProfile ||
            registration.getGeneration() !== registrationGeneration ||
            registration.getSessionId(sessionId) !== sessionId ||
            !session.isCurrent(ctx, sessionGeneration))
            return undefined;
        // Snapshot custody before dispatch settles the receipts. The same turn's lease and
        // current registration must still cover the original target at native submission.
        const queued = (() => {
            if (!previousTurn || typeof purpose !== "object" || !purpose.prompts.length)
                return;
            const { admission, prompts } = purpose;
            const journalBindingKey = admission.getJournalBindingKey();
            if (!journalBindingKey)
                return;
            let acquiredAtMs = 0;
            for (const prompt of prompts) {
                if (!prompt.target || !areTelegramTargetsEqual(prompt.target, previousTurn.target) || !prompt.admissionReceipts?.length)
                    return;
                for (const receipt of prompt.admissionReceipts) {
                    if (receipt.queueKind !== "prompt" || receipt.journalBindingKey !== journalBindingKey)
                        return;
                    const owner = admission.getQueueReceiptOwner(receipt);
                    if (!owner || owner.instanceId !== instanceId || owner.sessionGeneration !== sessionGeneration || owner.handoffId)
                        return;
                    acquiredAtMs = Math.max(acquiredAtMs, owner.acquiredAtMs);
                }
            }
            return { journalBindingKey, acquiredAtMs };
        })();
        return (publishedName) => {
            const liveTarget = registration.getTarget();
            return lifetime.isCurrent() &&
                (!previousTurn || (deps.getOperator?.() === target.chatId &&
                    (!queued || (typeof purpose === "object" && purpose.admission.getJournalBindingKey() === queued.journalBindingKey)))) &&
                (purpose !== "publication" || (getSessionId(ctx) === sessionId && getWorkspaceCwd(ctx) === cwd)) &&
                transport.isActive(stamp) &&
                registration.getGeneration() === registrationGeneration &&
                registration.getSessionId(sessionId) === sessionId &&
                session.isCurrent(ctx, sessionGeneration) &&
                getFollowerProfileKey() === profileKey &&
                getAdmissionProfileKey() === admissionProfile &&
                registration.getSlot() === slot && !!liveTarget &&
                areTelegramTargetsEqual(liveTarget, target) &&
                // Re-read published binding evidence at the journal mutation, not just at receipt.
                (classic
                    ? getCurrentLeaderEpoch() === epoch && deps.getClassicOperator?.() === target.chatId
                    : !!slot && isTelegramThreadTarget(target) && hasPublishedFollowerBinding({
                        instanceId, profileKey, sessionId, cwd, target, slot, ...(publishedName && { publishedName }), ...(previousTurn && { previousTurn: { ...previousTurn, queued } }),
                    }, purpose === "donor", purpose === "publication" ? "publication" : forwarding));
        };
    }
    function isPublishedRecipientCurrent(ctx, target) {
        const generation = registrationState.getGeneration();
        return !!generation && target.threadId !== undefined &&
            captureRegistrationAuthority(ctx, generation, target, "append", {})?.() === true;
    }
    function captureThreadNameRecipientAuthority(target, ctx) {
        const generation = registrationState.getGeneration();
        const current = generation && captureRegistrationAuthority(ctx, generation, target, "publication");
        if (!current)
            return undefined;
        return (publishedName) => {
            if ((deps.getOperator && deps.getOperator() !== target.chatId) || !current(publishedName))
                throw new Error("Telegram Thread name dialog lost its registered recipient.");
        };
    }
    function captureAppendAuthority(ctx, generation, forwarding) {
        const target = registrationState.getTarget();
        return target ? captureRegistrationAuthority(ctx, generation, target, "append", forwarding) : undefined;
    }
    function captureDonorAuthority(ctx) {
        const key = deps.getDonorJournalKey();
        const generation = registrationState.getGeneration(), target = registrationState.getTarget();
        if (!key || !generation || !target)
            return undefined;
        const current = captureRegistrationAuthority(ctx, generation, target, "donor");
        return current && ((receiptKey) => current() && receiptKey === key && deps.getDonorJournalKey() === key);
    }
    function captureRecreatedFollowerStartRecipient(source, ctx) {
        const journal = deps.recreatedStart;
        const target = registrationState.getTarget();
        const generation = registrationState.getGeneration();
        const sessionId = getSessionId(ctx);
        if ((sessionId !== undefined && sessionId !== source.sessionId) ||
            (target && target.chatId !== source.chatId))
            return "unrelated";
        if (!generation || !target || !isTelegramThreadTarget(target) ||
            sessionId !== source.sessionId)
            return "unavailable";
        const currentJournal = () => !!journal && !journal.ownsTransport() &&
            journal.getActiveJournalBindingKey() === source.journalBindingKey &&
            journal.resolveJournalBindingKey() === source.journalBindingKey;
        const currentRecipient = captureRegistrationAuthority(ctx, generation, target);
        if (target.threadId === source.threadId) {
            if (journal?.ownsTransport())
                return "unchanged";
            return currentJournal() && currentRecipient?.() ? "unchanged" : "unavailable";
        }
        if (!currentJournal() || !currentRecipient?.())
            return "unavailable";
        return () => currentJournal() && currentRecipient();
    }
    return { captureRegistrationAuthority, captureAppendAuthority, captureDonorAuthority,
        captureThreadNameRecipientAuthority, captureRecreatedFollowerStartRecipient, isPublishedRecipientCurrent };
}
/** Selecting a source does not spend the offer; only accept performs the CAS. */
export function captureTelegramBusHandoffSource(deps, envelope) {
    try {
        const lifetime = deps.capturePublicationRegistration();
        if (!lifetime || !envelope.recipientProof ||
            !lifetime.isCurrent())
            return undefined;
        const [wire] = envelope.payload.admissionReceipts;
        const registrationCurrent = envelope.payload.target &&
            deps.captureRegistration(envelope.recipientRegistrationGeneration, { ...envelope.payload.target });
        if (!wire?.journalBindingKey || envelope.payload.admissionReceipts.length !== 1 ||
            wire.queueKind !== envelope.payload.kind || !registrationCurrent?.())
            return undefined;
        const auth = envelope.auth;
        if (!auth)
            return undefined;
        const { getOwner, getSessionId, getAdmissionProfileKey } = deps;
        const sessionId = getSessionId(), profile = getAdmissionProfileKey();
        if (!sessionId || !profile)
            return undefined;
        const destination = wire.journalBindingKey, recipientOwner = { ...getOwner() };
        const isRecipientCurrent = () => getSessionId() === sessionId && getAdmissionProfileKey() === profile;
        const expectedOwner = getTelegramQueueHandoffDonorOwner(envelope);
        if (recipientOwner.instanceId !== envelope.recipientInstanceId || expectedOwner.instanceId === recipientOwner.instanceId)
            return undefined;
        const observe = () => {
            const state = deps.getLeaderState();
            if (state.kind !== "active-elsewhere" && state.kind !== "active-here")
                return undefined;
            const { pid, instanceId, leaderEpoch, busSecret } = state.lock;
            if (state.kind === "active-here" && (instanceId !== recipientOwner.instanceId || pid !== recipientOwner.processId))
                return undefined;
            if (!instanceId || leaderEpoch === undefined || !busSecret || envelope.auth !== auth ||
                !isTelegramBusEnvelopeAuthorized(envelope, busSecret) ||
                deps.getActiveJournalBindingKey() !== destination)
                return undefined;
            // Even the hosting Pi must have a published recipient journal; transport ownership is not custody.
            if ((expectedOwner.instanceId === instanceId) !== (expectedOwner.processId === pid))
                return undefined;
            const origin = deps.resolvePublishedSource(expectedOwner.instanceId);
            if (!origin || !envelope.recipientProof || envelope.recipientProof !== telegramQueueRecipientProof(lifetime.apiIncarnation, envelope.handoffToken, origin.sessionId, origin.recipientBindingKey))
                return undefined;
            // On a unified family only the physical key is shared. The published donor,
            // exact recipient, acquired owner and outstanding offer are still distinct.
            const source = deps.resolveSharedSource();
            if (!source || source.recoveryKey !== destination)
                return undefined;
            return { source, authority: { pid, instanceId, leaderEpoch, origin, runtimeKey: source.runtimeKey, key: source.recoveryKey } };
        };
        const captured = observe();
        if (!captured)
            return undefined;
        const { source, authority } = captured;
        let revoked = false;
        const isOfferCurrent = () => {
            if (revoked)
                return false;
            try {
                if (registrationCurrent() && isRecipientCurrent() && isDeepStrictEqual(recipientOwner, getOwner()) &&
                    isDeepStrictEqual(observe()?.authority, authority) && registrationCurrent() && lifetime.isCurrent() && !revoked)
                    return true;
            }
            catch { /* An unreadable source cannot renew a captured registration. */ }
            revoked = true;
            return false;
        };
        const receipt = structuredClone(wire);
        const handoffToken = envelope.handoffToken;
        if (!deps.journals.hasQueueHandoffOffer(source.recoveryKey, {
            queueKind: receipt.queueKind, receiptId: receipt.receiptId, sourceUpdateIds: receipt.sourceUpdateIds,
            handoffToken, expectedOwner, recipientOwner,
        }) || !isOfferCurrent())
            return undefined;
        return {
            receipt: structuredClone(receipt), isOfferCurrent,
            accept(ports) {
                return acceptTelegramHandoffForSettlement({ ...ports, source, receipt, expectedOwner,
                    handoffToken, isOfferCurrent, isRecipientCurrent, getOwner });
            },
        };
    }
    catch {
        return undefined;
    }
}
/** Accepted handles outlive registration but never their owning Pi session. */
export function createTelegramBusHandoffSession(deps) {
    const active = new Set();
    let sealed = false, receiving = false;
    return {
        // Stop ingress before delivery drains, but keep visible receipts settleable through queue discard.
        seal() { sealed = true; },
        getSettlements: () => [...active],
        close() {
            sealed = true;
            for (const handle of active)
                handle.close();
        },
        async receive(envelope, ctx) {
            if (sealed || receiving)
                throw new Error("Telegram handoff session is unavailable.");
            receiving = true;
            try {
                const stamp = envelope.payload.transportStamp;
                const selection = captureTelegramBusHandoffSource({ ...deps,
                    captureRegistration(generation, target) {
                        const current = deps.captureRegistration(generation, target);
                        return current && (() => current() && deps.isContextCurrent(ctx) && deps.isTransportStampActive(stamp) && !sealed);
                    },
                }, envelope);
                if (!selection)
                    throw new Error("Telegram handoff source is unavailable.");
                const { receipt } = selection;
                if (deps.staging.hasStaged(receipt))
                    throw new Error("Telegram handoff is already staged.");
                const stage = deps.staging.stage({ ...envelope.payload, admissionReceipts: [receipt] });
                let handle, acknowledgement;
                try {
                    const result = await selection.accept({ registry: deps.registry, isContextCurrent: deps.isContextCurrent,
                        onReleaseError: deps.onReleaseError,
                        assertActive() {
                            if (sealed || !deps.isContextCurrent(ctx))
                                throw new Error("Telegram handoff session is unavailable.");
                        },
                        onClose: () => { if (handle)
                            active.delete(handle); } });
                    handle = result.settlement;
                    if (!handle || sealed || !deps.isContextCurrent(ctx))
                        throw new Error("Telegram handoff cannot publish custody.");
                    // Queue observers may check readiness synchronously inside setQueuedItems.
                    active.add(handle);
                    if (!handle.isItemReady({ admissionReceipts: [receipt] }) || sealed || !deps.staging.accept(receipt) ||
                        !active.has(handle) || !deps.isContextCurrent(ctx))
                        throw new Error("Telegram handoff queue publication failed.");
                    acknowledgement = { ...stage, queueOwner: { ...result.accepted.queueOwner } };
                }
                catch (error) {
                    handle?.close();
                    deps.staging.cancel(receipt);
                    throw error;
                }
                if (sealed)
                    throw new Error("Telegram handoff session is unavailable.");
                // A failed wake or lost reply cannot undo an already visible accepted item.
                deps.dispatchNext(ctx);
                return acknowledgement;
            }
            finally {
                receiving = false;
            }
        },
    };
}
export function createTelegramBusAcceptedFollowerActivity(deps) {
    const { registry, validateForwardOwnership, getCurrentLeaderEpoch, transport, getActiveProfileKey, getSessionGeneration, workspaceOperation, createOperationId, readSourceAdmittedAtMs, threadStore, } = deps;
    return async (ownership, evidence) => {
        const { instanceId, ownerGeneration, recipientBindingKey } = ownership;
        if (!ownerGeneration || !recipientBindingKey)
            return;
        const follower = registry.get(instanceId);
        const target = follower?.target;
        if (!follower || !target || !isTelegramThreadTarget(target))
            return;
        const registrationCurrent = registry.captureRegistration?.(instanceId, ownerGeneration);
        const epoch = getCurrentLeaderEpoch();
        if (!registrationCurrent || epoch === undefined)
            return;
        const stamp = transport.getStamp();
        const profile = getActiveProfileKey();
        const generation = getSessionGeneration();
        const admissionCurrent = () => registrationCurrent() && getCurrentLeaderEpoch() === epoch &&
            getActiveProfileKey() === profile && transport.isActive(stamp) && getSessionGeneration() === generation;
        const isCurrent = () => {
            if (!admissionCurrent() || !validateForwardOwnership(ownership))
                return false;
            const liveTarget = registry.get(instanceId)?.target;
            return !!liveTarget && areTelegramTargetsEqual(liveTarget, target);
        };
        if (!isCurrent())
            return;
        // Capture the source clock before yielding: accepted settlement can remove the entry.
        const admittedAtMs = readSourceAdmittedAtMs(evidence.sourceUpdateId);
        if (admittedAtMs === undefined || !Number.isSafeInteger(admittedAtMs) || admittedAtMs < 0)
            return;
        await workspaceOperation.run({
            operationId: createOperationId(),
            operationKind: "workspace.record-accepted-follower-activity",
            assertCurrent() {
                if (!admissionCurrent())
                    throw new Error("Telegram follower activity authority changed.");
            },
            scopes: [{ kind: "target", target }],
        }, async () => {
            if (!isCurrent())
                return;
            const binding = threadStore.getWorkspaceBindingByTarget(target, follower.sessionId);
            if (!binding || binding.sessionId !== follower.sessionId)
                return;
            const ownsBinding = () => {
                if (!isCurrent())
                    return false;
                const owner = threadStore.getByProfileKey(recipientBindingKey);
                return owner?.status === "active" && owner.instanceId === instanceId &&
                    owner.slot === binding.slot && areTelegramTargetsEqual(owner.target, target);
            };
            if (ownsBinding())
                await threadStore.recordWorkspaceBindingMeaningfulUse(binding, ownsBinding, admittedAtMs);
        });
    };
}
/** A recipient discriminator is not part of the OS birth proof used by retirement. */
export function getTelegramManualFollowerProcessIdentity(ownerId) {
    const match = /^(\d+:start:(?:\d+|[\da-f]{16}))(?::[\w-]{43})?$/u.exec(ownerId);
    if (match)
        return match[1];
    return ownerId.includes(":start:") ? "" : ownerId;
}
export function createTelegramManualFollowerProfileKeyResolver(input) {
    let recipient;
    let profile;
    function resolve() {
        const sessionId = input.getSessionId();
        if (!sessionId)
            throw new Error("Telegram follower binding requires a current session.");
        const telegramProfile = input.getActiveProfileName();
        if (recipient?.sessionId !== sessionId || profile !== telegramProfile) {
            // Only a preserved same-instance replacement or a same-session reload carries the original key.
            const handoff = getTelegramFollowerSessionHandoff();
            const prior = handoff?.recipient;
            const parent = input.manualFollowerOwnerId;
            const originSessionId = prior && isTelegramFollowerSessionHandoffFresh(handoff) &&
                handoff.profileName === telegramProfile && prior.parent === parent &&
                typeof prior.originSessionId === "string" && prior.originSessionId &&
                (prior.sessionId === sessionId || (handoff.instanceId === input.instanceId &&
                    recipient?.sessionId === prior.sessionId && recipient.originSessionId === prior.originSessionId))
                ? prior.originSessionId : sessionId;
            recipient = { sessionId, originSessionId, parent };
            profile = telegramProfile;
        }
        const suffix = createHash("sha256").update(recipient.originSessionId).digest("base64url");
        return Threads.getTelegramThreadOwnerKey({ kind: "manual-follower", instanceId: `${recipient.parent}:${suffix}`, telegramProfile });
    }
    return Object.assign(resolve, {
        captureRecipient: () => recipient && profile === input.getActiveProfileName() ? { ...recipient } : undefined,
    });
}
function runTelegramBusFollowerWorkspaceMutation(deps, operationKind, operation, assertCurrent) {
    if (!deps.getWorkspaceAdmission)
        return operation();
    const admission = deps.getWorkspaceAdmission();
    if (!admission) {
        throw new Error("Telegram Workspace admission authority is unavailable.");
    }
    return runWithTelegramWorkspaceAdmissionsAsync({
        ledger: admission,
        assertCurrent,
        operationId: createTelegramWorkspaceAdmissionOperationId(),
        operationKind,
        scopes: [{ kind: "profile" }],
        operation,
        onReleaseError(error) {
            deps.recordRuntimeEvent?.("bus", error, {
                phase: "workspace-admission-release",
                operationKind,
            });
        },
    });
}
export function createTelegramLeadershipRequest(deps) {
    const { state, store } = deps;
    const isConnected = (ctx, profile) => {
        const id = deps.getSessionId(ctx);
        return !!id && deps.isCurrent(ctx, deps.getSessionGeneration()) &&
            (deps.getProfileName() ?? "default") === (profile ?? "default") &&
            state.isRegistered() && state.getSessionId(id) === id;
    };
    let pending = false;
    return { isConnected, async requestLeadership(ctx, callerCurrent) {
            if (pending)
                throw new Error("Telegram leadership transfer is already in progress.");
            const profile = deps.getProfileName(), sessionId = deps.getSessionId(ctx), generation = deps.getSessionGeneration();
            const target = state.getTarget(), slot = state.getSlot(), operator = deps.getOperatorId();
            const registration = state.capturePublicationRegistration?.(), leader = deps.getLeaderState();
            if (!sessionId || !operator || !target?.threadId || target.chatId !== operator || !slot || !registration ||
                (leader.kind !== "active-here" && leader.kind !== "active-elsewhere"))
                throw new Error("Telegram leadership requires a registered private Thread.");
            const owner = leader.lock;
            const current = () => deps.isCurrent(ctx, generation) && deps.getSessionId(ctx) === sessionId &&
                deps.getProfileName() === profile && deps.getOperatorId() === operator;
            const bound = () => current() && isConnected(ctx, profile) && state.getSlot() === slot &&
                state.getTarget()?.chatId === target.chatId && state.getTarget()?.threadId === target.threadId;
            const authorized = () => callerCurrent?.() !== false && bound() && registration.isCurrent() && !!owner.busSecret &&
                deps.getActiveAuthSecret() === owner.busSecret;
            pending = true;
            try {
                if (!authorized() || !await deps.registration.probeRegistration?.() || !authorized())
                    throw new Error("Telegram leadership registration was not acknowledged.");
                await store.load();
                const binding = store.getWorkspaceBindingByTarget(target, sessionId);
                if (!authorized() || store.getBotState().threadMode !== "enabled" || binding?.slot !== slot ||
                    binding.cwd !== WorkspaceIdentity.normalizeTelegramWorkspacePath(ctx.cwd))
                    throw new Error("Telegram leadership binding changed.");
                const already = leader.kind === "active-here" && owner.instanceId === deps.instanceId;
                if (!already) {
                    const begin = deps.registration.beginPromotion;
                    if (!begin)
                        throw new Error("Telegram leadership recovery is unavailable.");
                    const retained = { target, slot, threadName: state.getThreadName() };
                    let recover, promoted = false;
                    try {
                        promoted = await deps.promote(ctx, retained, {
                            expectedOwner: owner, operatorTransfer: authorized,
                            onTransferAcquired() { recover = begin(ctx, retained); },
                        }, current);
                        if (!promoted)
                            throw new Error("Telegram leadership election was not confirmed.");
                    }
                    finally {
                        if (!promoted && current())
                            recover?.();
                    }
                }
                // Promotion replaces the original registration. Require the new host ACK, not just a local lock.
                if (!bound() || (!already && registration.isCurrent()) || !await deps.registration.probeRegistration?.())
                    throw new Error("Telegram leadership activation was not confirmed.");
                const elected = deps.getLeaderState();
                if (!bound() || elected.kind !== "active-here" || elected.lock.instanceId !== deps.instanceId ||
                    !elected.lock.busSecret || deps.getActiveAuthSecret() !== elected.lock.busSecret ||
                    (already && (!authorized() || !isSameTelegramLockOwner(elected.lock, owner))))
                    throw new Error("Telegram leadership changed during activation.");
                return already ? "This Pi is already the Telegram leader." : "This Pi is now the Telegram leader.";
            }
            finally {
                pending = false;
            }
        } };
}
export function createTelegramBusFollowerPromotionHandler(input) {
    return (ctx, binding, election, isCurrent) => {
        const profile = input.getActiveProfileName(), sessionId = input.getSessionId?.(ctx), cwd = ctx.cwd;
        const assertCurrent = () => {
            if (isCurrent?.() === false || input.getActiveProfileName() !== profile ||
                input.getSessionId?.(ctx) !== sessionId || ctx.cwd !== cwd)
                throw new Error("Telegram follower promotion authority changed.");
        };
        assertCurrent();
        return runTelegramBusFollowerWorkspaceMutation(input, "workspace.promote-follower", () => input.startLeader(ctx, election, async () => {
            assertCurrent();
            election.onTransferAcquired?.();
            if (!binding.target?.threadId)
                return;
            // The elected Pi is still a registered client. Check its retained slot, but leave
            // publication to Worker registration so the recipient journal key never changes.
            await input.topicTargetStore.load();
            assertCurrent();
            const retained = sessionId ? input.topicTargetStore.getWorkspaceBindingByTarget(binding.target, sessionId) : undefined;
            if (!retained?.slot || retained.slot !== binding.slot || retained.cwd !== WorkspaceIdentity.normalizeTelegramWorkspacePath(cwd))
                throw new Error("Telegram follower promotion slot authority is unavailable.");
        }), assertCurrent);
    };
}
export function createTelegramBusFollowerRuntimeAssembly(ports) {
    // Binding startup needs registration identity before it can grant inbound authority.
    let readyContext;
    const isReadyContext = () => Boolean(readyContext &&
        ports.receiver.getContext() === readyContext.ctx &&
        ports.registrationState.getGeneration() === readyContext.generation &&
        ports.registration.getSessionGeneration?.() ===
            readyContext.sessionGeneration &&
        ports.registration.getSessionId?.(readyContext.ctx) ===
            readyContext.sessionId &&
        ports.registration.isContextActive?.(readyContext.ctx) !== false);
    const prepareContext = async (ctx) => {
        const generation = ports.registrationState.getGeneration();
        const lifetime = ports.registrationState.capturePublicationRegistration?.();
        const sessionGeneration = ports.registration.getSessionGeneration?.();
        const sessionId = ports.registration.getSessionId?.(ctx);
        const executionContext = ports.receiver.getContext();
        readyContext = undefined;
        if (!generation ||
            executionContext === undefined ||
            ports.registration.isContextActive?.(ctx) === false ||
            ports.registration.isContextActive?.(executionContext) === false ||
            ports.registration.getSessionId?.(executionContext) !== sessionId ||
            (executionContext !== ctx &&
                (sessionId === undefined ||
                    !ports.registration.isContextActive ||
                    !ports.registration.getSessionGeneration)) ||
            (sessionId !== undefined &&
                ports.registrationState.getSessionId(sessionId) !== sessionId))
            throw new Error("Telegram follower session change requires acknowledged leader registration and a current canonical context.");
        // Connect has a command context; inbound work uses the session's canonical object.
        await ports.registration.onRegistered?.(executionContext);
        if (generation && lifetime?.isCurrent() !== false &&
            ports.registrationState.getGeneration() === generation &&
            ports.registration.getSessionGeneration?.() === sessionGeneration &&
            ports.receiver.getContext() === executionContext &&
            ports.registration.getSessionId?.(ctx) === sessionId &&
            ports.registration.getSessionId?.(executionContext) === sessionId &&
            ports.registration.isContextActive?.(ctx) !== false &&
            ports.registration.isContextActive?.(executionContext) !== false) {
            readyContext = { generation, ctx: executionContext, sessionGeneration, sessionId };
            ports.onReady?.(executionContext, sessionGeneration);
        }
    };
    const sharedRuntimeDeps = {
        instanceId: ports.instanceId,
        registrationState: ports.registrationState,
        recordRuntimeEvent: ports.recordRuntimeEvent,
    };
    const handleQueueHandoff = ports.receiver.handleQueueHandoff;
    const receiver = createTelegramBusForwardedUpdateReceiverRuntime({
        ...ports.receiver,
        captureHandoffRegistration: ports.registrationState.capturePublicationRegistration,
        handleQueueHandoff: handleQueueHandoff && ((envelope, ctx) => {
            // Pin the prepared Pi generation before delegation can yield or refresh the same context.
            const ready = readyContext;
            if (!ready || !isReadyContext() || ready !== readyContext || ready.ctx !== ctx ||
                ready.generation !== envelope.recipientRegistrationGeneration)
                throw new Error("Telegram queue handoff recipient changed before delegation.");
            return handleQueueHandoff(envelope, ctx, ready.sessionGeneration);
        }),
        instanceId: ports.instanceId,
        recordRuntimeEvent: ports.recordRuntimeEvent,
        getRegistrationGeneration() {
            return isReadyContext() ? readyContext?.generation : undefined;
        },
    });
    let registration;
    const recovery = createTelegramBusFollowerHeartbeatRecoveryHandler({
        ...ports.recovery,
        capturePromotionSession(ctx) {
            const generation = ports.registration.getSessionGeneration?.();
            const id = ports.registration.getSessionId?.(ctx);
            const profile = ports.registration.getActiveProfileName?.();
            const admission = ports.recovery.getPromotionProfileKey?.();
            return () => ports.registration.getSessionGeneration?.() === generation &&
                ports.registration.getSessionId?.(ctx) === id && ports.registration.isContextActive?.(ctx) !== false &&
                ports.registration.getActiveProfileName?.() === profile && ports.recovery.getPromotionProfileKey?.() === admission;
        },
        registrationState: ports.registrationState,
        recordRuntimeEvent: ports.recordRuntimeEvent,
        getRegistrationRuntime: () => baseRegistration,
        // Only a registration this follower still considers live can be kept; a cleared one must re-register.
        async probeRegistration() {
            return ports.registrationState.isRegistered() &&
                (await baseRegistration.probeRegistration?.()) === true;
        },
    });
    registration = createTelegramBusFollowerRegistrationRuntime({
        ...ports.registration,
        failureLog: ports.failureLog,
        ...sharedRuntimeDeps,
        startReceiving: receiver.start,
        stopReceiving: receiver.stop,
        onRegistered: prepareContext,
        onHeartbeatFailure: recovery,
    });
    const baseRegistration = registration;
    registration = {
        ...baseRegistration,
        beginPromotion(ctx, binding) {
            const retry = recovery.beginPromotion(ctx, binding);
            baseRegistration.stop();
            return retry;
        },
        // Public stop is deliberate (disconnect, suspension); recovery keeps the base stop for promotion.
        stop() {
            recovery.halt();
            baseRegistration.stop();
        },
        registerWithLeader(ctx, leader, options) {
            // Resuming advances the epoch and would silence the election's own settlement and retry.
            if (!options?.promotion)
                recovery.resume();
            return baseRegistration.registerWithLeader(ctx, leader, options);
        },
        async setContext(ctx) {
            const sessionGeneration = ports.registration.getSessionGeneration?.();
            if (ports.registration.isContextActive?.(ctx) === false)
                return;
            await baseRegistration.setContext(ctx);
            if (ports.registration.getSessionGeneration?.() !== sessionGeneration ||
                ports.registration.isContextActive?.(ctx) === false)
                return;
            if (!isReadyContext())
                await prepareContext(ctx);
        },
    };
    return {
        receiver,
        registration,
        getReadySessionId: () => isReadyContext() ? readyContext?.sessionId : undefined,
    };
}
/** Binds target effects to real Pi lifetime and the authenticated transport owner, not request fields. */
export function createTelegramBusFollowerTargetContextGetter(deps) {
    return (ctx) => {
        if (!deps.isContextCurrent(ctx))
            return undefined;
        const leader = deps.getLeaderState();
        const secret = deps.getAuthenticatedSecret();
        const leaderProtocol = deps.getLeaderProtocol();
        if (!leaderProtocol ||
            !hasTelegramBusCapability(leaderProtocol, deps.capability))
            return undefined;
        if ((leader.kind !== "active-elsewhere" && !(leader.kind === "active-here" && deps.ownsWorkerEndpoint?.(leader.lock))) ||
            !secret ||
            leader.lock.busSecret !== secret ||
            !leader.lock.instanceId ||
            leader.lock.leaderEpoch === undefined)
            return undefined;
        const profileBindingKey = deps.getProfileBindingKey();
        const operatorUserId = deps.getOperatorUserId();
        const sessionId = deps.getSessionId(ctx);
        const cwd = deps.getCwd(ctx);
        const generation = deps.getGeneration();
        if (!profileBindingKey ||
            !sessionId ||
            !cwd ||
            typeof operatorUserId !== "number" ||
            !Number.isSafeInteger(operatorUserId) ||
            operatorUserId <= 0 ||
            !Number.isSafeInteger(generation) ||
            generation < 0 ||
            !deps.isContextCurrent(ctx))
            return undefined;
        return {
            executor: {
                instanceId: leader.lock.instanceId,
                leaderEpoch: String(leader.lock.leaderEpoch),
            },
            profileBindingKey,
            operatorUserId,
            sessionId,
            cwd,
            generation,
            leaderProtocol: structuredClone(leaderProtocol),
        };
    };
}
/** Applies only a current Live Rebind carrier. The caller authenticates transport; no canonical writes or cleanup. */
export function createTelegramBusFollowerLiveRebindTarget(deps) {
    const handler = async (input, ctx) => {
        const scope = input.liveRebind;
        if (!scope || typeof scope.isCurrent !== "function")
            throw new Error("Live-rebind carrier authority is unavailable.");
        const ports = {
            isCurrent: scope.isCurrent,
            registrationIncarnation: scope.registrationIncarnation,
            release: scope.release,
            observeWork: scope.observeWork,
        };
        const suppliedTarget = scope.expectedTarget, expectedTarget = suppliedTarget && { ...suppliedTarget };
        const sourceUpdateIds = [...scope.sourceUpdateIds].sort((a, b) => a - b);
        const liveCurrent = ports.isCurrent.bind(scope), release = ports.release?.bind(scope), workObserver = ports.observeWork?.bind(scope);
        const captured = deps.getContextAuthority(ctx);
        if (!captured)
            throw new Error("Stale Telegram follower Live Rebind context.");
        const snapshotStore = deps.topicTargetStore, liveSnapshot = snapshotStore.withWorkspaceLiveRebindSnapshot, observeSnapshot = snapshotStore.observeWorkspaceSnapshot, observeBounded = snapshotStore.observeBoundedWorkspaceSnapshot;
        if (typeof liveSnapshot !== "function")
            throw new Error("Live-rebind read-only Workspace snapshot is unavailable.");
        const authority = structuredClone(captured);
        const request = structuredClone({
            operationId: input.operationId,
            registrationGeneration: input.registrationGeneration,
            mode: input.mode,
        });
        const readIntent = () => deps.readLiveRebindIntent(request.operationId, authority.profileBindingKey);
        let sampleWork;
        if (suppliedTarget !== undefined && !expectedTarget)
            throw new Error("Invalid prepared live-rebind target.");
        if (expectedTarget &&
            (!Number.isSafeInteger(expectedTarget.chatId) ||
                expectedTarget.chatId !== authority.operatorUserId ||
                !Number.isSafeInteger(expectedTarget.threadId) ||
                expectedTarget.threadId <= 0))
            throw new Error("Invalid prepared live-rebind target.");
        if ((release || workObserver) &&
            !hasTelegramBusCapability(authority.leaderProtocol, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE))
            throw new Error("Live-rebind settlement capability is unavailable.");
        if (!hasTelegramBusCapability(authority.leaderProtocol, TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY))
            throw new Error("Live-rebind apply capability is unavailable.");
        if (!authority.profileBindingKey ||
            !authority.sessionId ||
            !authority.cwd ||
            !authority.executor?.instanceId ||
            !authority.executor.leaderEpoch ||
            !Number.isSafeInteger(authority.generation) ||
            authority.generation < 0 ||
            !Number.isSafeInteger(authority.operatorUserId) ||
            authority.operatorUserId <= 0 ||
            !request.operationId ||
            !request.registrationGeneration ||
            !["apply", "inspect"].includes(request.mode))
            throw new Error("Invalid Telegram follower Live Rebind authority.");
        const assertCurrent = () => {
            if (!isDeepStrictEqual(deps.getContextAuthority(ctx), authority) ||
                deps.topicTargetStore !== snapshotStore ||
                snapshotStore.observeWorkspaceSnapshot !== observeSnapshot ||
                snapshotStore.observeBoundedWorkspaceSnapshot !== observeBounded ||
                snapshotStore.withWorkspaceLiveRebindSnapshot !== liveSnapshot ||
                liveCurrent() !== true ||
                input.liveRebind !== scope ||
                Object.entries(ports).some(([key, value]) => Reflect.get(scope, key) !== value) ||
                deps.registrationState.getGeneration() !==
                    request.registrationGeneration)
                throw new Error("Stale Telegram follower Live Rebind authority.");
        };
        // A competing State writer can delay entry, never replay a local apply or
        // renew a release grant. The commit callback below remains synchronous.
        const observeCurrent = (sample) => {
            assertCurrent();
            if (observeBounded)
                return observeBounded.call(snapshotStore, sample, () => { assertCurrent(); return true; });
            if (observeSnapshot)
                observeSnapshot.call(snapshotStore, sample);
            else
                sample();
        };
        assertCurrent();
        if (!deps.getWorkspaceAdmission)
            throw new Error("Telegram Workspace admission authority is unavailable.");
        const result = await runTelegramBusFollowerWorkspaceMutation(deps, "workspace.live-rebind-follower-target", async () => {
            assertCurrent();
            let intent;
            const reading = observeCurrent(() => { intent = readIntent(); });
            if (reading)
                await reading;
            assertCurrent();
            if (!intent ||
                intent.request.operationId !== request.operationId ||
                intent.kind !== "live-rebind" ||
                (intent.inputRelease !== undefined && !hasTelegramBusCapability(authority.leaderProtocol, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION)) ||
                !isDeepStrictEqual([...intent.request.source.updateIds].sort((a, b) => a - b), sourceUpdateIds) ||
                (request.mode === "apply"
                    ? intent.phase !== "rebound"
                    : !["rebound", "released", "finished"].includes(intent.phase)) ||
                (expectedTarget &&
                    !isDeepStrictEqual(intent.request.target, expectedTarget)) ||
                !isDeepStrictEqual(intent.executor, authority.executor) ||
                intent.operatorUserId !== authority.operatorUserId ||
                !intent.recipient ||
                intent.recipient.kind !== "follower" ||
                intent.recipient.instanceId !== deps.instanceId ||
                intent.recipient.generation !== request.registrationGeneration ||
                intent.recipient.sessionId !== authority.sessionId ||
                intent.request.binding.sessionId !== authority.sessionId ||
                intent.request.binding.cwd !==
                    WorkspaceIdentity.normalizeTelegramWorkspacePath(authority.cwd))
                throw new Error("Telegram follower Live Rebind intent does not match this recipient.");
            const expected = structuredClone(intent);
            await snapshotStore.load();
            assertCurrent();
            let releaseTitle;
            const observe = (canonical) => {
                if (!isDeepStrictEqual(readIntent(), expected))
                    throw new Error("Telegram follower Live Rebind intent changed.");
                assertCurrent();
                const { binding, target } = expected.request;
                const bindings = (canonical.workspaceBindings ?? []).filter((value) => value.bindingKey === binding.bindingKey);
                const snapshot = canonical.threads;
                const records = snapshot.filter((value) => value.instanceId === deps.instanceId);
                const owners = snapshot.filter((value) => value.status === "active" &&
                    (value.slot === binding.slot ||
                        isDeepStrictEqual(value.target, target)));
                if (bindings.length !== 1 ||
                    records.length !== 1 ||
                    owners.length !== 1 ||
                    bindings[0]?.cwd !== binding.cwd ||
                    bindings[0]?.sessionId !== binding.sessionId ||
                    bindings[0]?.slot !== binding.slot ||
                    bindings[0]?.inactiveSinceMs !== undefined ||
                    !isDeepStrictEqual(bindings[0]?.target, target) ||
                    records[0]?.status !== "active" ||
                    records[0]?.owner?.kind !== "manual-follower" ||
                    records[0]?.slot !== binding.slot ||
                    !isDeepStrictEqual(records[0]?.target, target) ||
                    deps.registrationState.getSlot() !== binding.slot)
                    throw new Error("Telegram follower Live Rebind canonical binding is not committed.");
                const localTarget = deps.registrationState.getTarget();
                const alreadyReady = isDeepStrictEqual(localTarget, target);
                if (!alreadyReady && !isDeepStrictEqual(localTarget, binding.target))
                    throw new Error("Telegram follower Live Rebind local target changed.");
                assertCurrent();
                if (!alreadyReady && request.mode === "apply") {
                    if (expected.phase !== "rebound")
                        throw new Error("Telegram follower Live Rebind readiness regressed.");
                    deps.registrationState.setRegistered(true, target, {
                        slot: binding.slot,
                        threadName: records[0]?.threadName,
                        threadCapability: true,
                        generation: request.registrationGeneration,
                        leaderProtocol: deps.registrationState.getLeaderProtocol(),
                    });
                }
                assertCurrent();
                const observedTarget = deps.registrationState.getTarget();
                if (!observedTarget ||
                    (!isDeepStrictEqual(observedTarget, target) &&
                        !isDeepStrictEqual(observedTarget, binding.target)))
                    throw new Error("Telegram follower Live Rebind local target changed.");
                const ready = isDeepStrictEqual(observedTarget, target);
                assertCurrent();
                if (release)
                    releaseTitle = bindings[0]?.displayTitle;
                return {
                    operationId: request.operationId,
                    recipient: {
                        kind: "follower",
                        instanceId: deps.instanceId,
                        sessionId: authority.sessionId,
                        generation: request.registrationGeneration,
                    },
                    target: {
                        chatId: observedTarget.chatId,
                        threadId: observedTarget.threadId,
                    },
                    slot: binding.slot,
                    ready,
                };
            };
            // Share one pre-entry budget across synchronous checks of this release, never retry its commit.
            const releaseWindow = release ? new TelegramCommandStateWindow() : undefined;
            const withSnapshot = (observer) => {
                assertCurrent();
                const sample = () => {
                    assertCurrent();
                    return liveSnapshot.call(snapshotStore, expected, observer);
                };
                if (observeSnapshot)
                    observeSnapshot.call(snapshotStore, sample, releaseWindow);
                else
                    sample();
                assertCurrent();
            };
            let result;
            const applying = observeCurrent(() => liveSnapshot.call(snapshotStore, expected, snapshot => {
                result = observe(snapshot);
            }));
            if (applying)
                await applying;
            assertCurrent();
            if (!result)
                throw new Error("Telegram follower Live Rebind observation was not completed.");
            if (release || workObserver) {
                if (expected.kind !== "live-rebind" ||
                    (release ? !Threads.isTelegramLiveRebindInputAuthorized(expected)
                        : !(Threads.isTelegramLiveRebindInputAuthorized(expected) || expected.phase === "released" && expected.inputRelease === "held" && !expected.cleanup)) ||
                    !result.ready ||
                    request.mode !== "inspect")
                    throw new Error("Live-rebind dispatch has no canonical released/local-applied grant.");
                // Live barriers reobserve read-only Workspace evidence; journal reads never borrow publication authority.
                if (workObserver)
                    sampleWork = () => observeCurrent(() => {
                        liveSnapshot.call(snapshotStore, expected, (snapshot) => {
                            if (!observe(snapshot).ready)
                                throw new Error("Live-rebind work observation lost local target application.");
                            workObserver(expected.request.binding.target);
                            assertCurrent();
                        });
                    });
                // An asynchronous observation may yield after sampling the binding. Refresh
                // its acknowledged title and local target before publishing either grant.
                if (release && applying)
                    withSnapshot(snapshot => {
                        if (!observe(snapshot).ready)
                            throw new Error("Live-rebind target changed before release.");
                    });
                // Apply revoked the old publication lifetime. Only the authenticated release
                // for the canonical new binding can carry the Worker's replacement incarnation.
                if (release && ports.registrationIncarnation)
                    deps.registrationState.confirmRebind(result.target, request.registrationGeneration, ports.registrationIncarnation);
                if (release && releaseTitle?.trim())
                    deps.registrationState.setDisplayTitle(releaseTitle, request.registrationGeneration);
                release?.((commit) => {
                    assertCurrent();
                    let ready = false;
                    withSnapshot((snapshot) => {
                        ready = observe(snapshot).ready;
                        if (ready && commit) {
                            if (!observeSnapshot)
                                throw new Error("Shared input requires the Workspace observation guard.");
                            commit(expected.request.source.journalBindingKey);
                        }
                    });
                    assertCurrent();
                    return ready;
                }, { ...expected.request.target });
            }
            return result;
        }, assertCurrent);
        assertCurrent();
        if (!isDeepStrictEqual(deps.registrationState.getTarget(), result.target) ||
            deps.registrationState.getSlot() !== result.slot)
            throw new Error("Telegram follower Live Rebind local registration changed after admission release.");
        // Work can change while admission releases; sample only after that await under a fresh canonical snapshot.
        const sampling = sampleWork?.();
        if (sampling)
            await sampling;
        assertCurrent();
        return result;
    };
    return Object.assign(handler, {
        /** Capture availability only; asserting current recipient requires canonical released/local-applied ownership. */
        prepareLiveCommandRecipient(input, ctx) {
            const expected = structuredClone(input), getAuthority = deps.getContextAuthority, read = deps.readLiveRebindIntent, store = deps.topicTargetStore;
            const snapshot = store.withWorkspaceLiveRebindSnapshot, observeSnapshot = store.observeWorkspaceSnapshot, observeBounded = store.observeBoundedWorkspaceSnapshot, state = deps.registrationState;
            const statePorts = {
                getTarget: state.getTarget,
                getSlot: state.getSlot,
                getGeneration: state.getGeneration,
                getLeaderProtocol: state.getLeaderProtocol,
            };
            const instanceId = deps.instanceId, authority = structuredClone(getAuthority.call(deps, ctx)), oldTarget = structuredClone(state.getTarget()), slot = state.getSlot();
            if (!authority ||
                !read ||
                !snapshot ||
                !instanceId ||
                !slot ||
                !expected.operationId?.trim() ||
                !expected.registrationGeneration?.trim() ||
                expected.sessionId !== authority.sessionId ||
                expected.sourceUpdateIds.length !== 1 ||
                !Number.isSafeInteger(expected.sourceUpdateIds[0]) ||
                expected.sourceUpdateIds[0] < 0 ||
                typeof authority.generation !== "number" ||
                !Number.isSafeInteger(authority.generation) ||
                authority.generation < 0 ||
                !authority.profileBindingKey?.trim() ||
                !authority.cwd?.trim() ||
                !authority.executor?.instanceId?.trim() ||
                !authority.executor.leaderEpoch?.trim() ||
                !Number.isSafeInteger(authority.operatorUserId) ||
                authority.operatorUserId <= 0 ||
                expected.target.chatId !== authority.operatorUserId ||
                !Number.isSafeInteger(expected.target.threadId) ||
                expected.target.threadId <= 0 ||
                !oldTarget ||
                oldTarget.chatId !== expected.target.chatId ||
                !Number.isSafeInteger(oldTarget.threadId) ||
                oldTarget.threadId <= 0)
                return undefined;
            const portsCurrent = () => deps.instanceId === instanceId &&
                deps.getContextAuthority === getAuthority &&
                deps.readLiveRebindIntent === read &&
                deps.topicTargetStore === store &&
                store.withWorkspaceLiveRebindSnapshot === snapshot &&
                store.observeWorkspaceSnapshot === observeSnapshot &&
                store.observeBoundedWorkspaceSnapshot === observeBounded &&
                deps.registrationState === state &&
                Object.entries(statePorts).every(([key, value]) => Reflect.get(state, key) === value);
            const isCurrent = () => {
                try {
                    if (!portsCurrent() ||
                        !isDeepStrictEqual(getAuthority.call(deps, ctx), authority) ||
                        state.getGeneration() !== expected.registrationGeneration ||
                        state.getSlot() !== slot ||
                        !isDeepStrictEqual(state.getLeaderProtocol(), authority.leaderProtocol) ||
                        ![
                            ...TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES,
                            ...TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES,
                        ].every((cap) => hasTelegramBusCapability(authority.leaderProtocol, cap)) ||
                        ![oldTarget, expected.target].some((target) => isDeepStrictEqual(state.getTarget(), target)))
                        return false;
                    return (portsCurrent() &&
                        isDeepStrictEqual(getAuthority.call(deps, ctx), authority) &&
                        state.getGeneration() === expected.registrationGeneration &&
                        state.getSlot() === slot &&
                        isDeepStrictEqual(state.getLeaderProtocol(), authority.leaderProtocol) &&
                        [oldTarget, expected.target].some((target) => isDeepStrictEqual(state.getTarget(), target)) &&
                        portsCurrent());
                }
                catch {
                    return false;
                }
            };
            if (!isCurrent())
                return undefined;
            const assertRecipientCurrent = () => {
                if (!isCurrent())
                    throw new Error("Selected command recipient authority changed.");
                const value = read.call(deps, expected.operationId, authority.profileBindingKey);
                if (!value ||
                    value.kind !== "live-rebind" ||
                    !Threads.isTelegramLiveRebindInputAuthorized(value) ||
                    value.request.operationId !== expected.operationId ||
                    value.recipient.kind !== "follower" ||
                    value.recipient.instanceId !== instanceId ||
                    value.recipient.sessionId !== expected.sessionId ||
                    value.recipient.generation !== expected.registrationGeneration ||
                    !isDeepStrictEqual(value.executor, authority.executor) ||
                    value.operatorUserId !== authority.operatorUserId ||
                    !isDeepStrictEqual(value.request.source.updateIds, expected.sourceUpdateIds) ||
                    !isDeepStrictEqual(value.request.target, expected.target) ||
                    !isDeepStrictEqual(value.request.binding.target, oldTarget) ||
                    value.request.owner.instanceId !== instanceId ||
                    value.request.owner.owner?.kind !== "manual-follower" ||
                    value.request.owner.slot !== slot ||
                    !isDeepStrictEqual(value.request.owner.target, oldTarget) ||
                    value.request.binding.cwd !==
                        WorkspaceIdentity.normalizeTelegramWorkspacePath(authority.cwd) ||
                    value.request.binding.sessionId !== expected.sessionId ||
                    value.request.binding.slot !== slot ||
                    !isCurrent())
                    throw new Error("Selected command recipient has no exact released intent.");
                const intent = structuredClone(value);
                let confirmed = false;
                snapshot.call(store, intent, (canonical) => {
                    if (!isCurrent() ||
                        !isDeepStrictEqual(read.call(deps, expected.operationId, authority.profileBindingKey), intent))
                        return;
                    const bindings = (canonical.workspaceBindings ?? []).filter((row) => row.bindingKey === intent.request.binding.bindingKey);
                    const owners = canonical.threads.filter((row) => row.status === "active" &&
                        (row.slot === slot ||
                            isDeepStrictEqual(row.target, expected.target)));
                    const row = bindings[0], owner = owners[0];
                    confirmed =
                        bindings.length === 1 &&
                            row?.sessionId === expected.sessionId &&
                            row.cwd === intent.request.binding.cwd &&
                            row.slot === slot &&
                            row.workspaceKey === intent.request.binding.workspaceKey &&
                            row.inactiveSinceMs === undefined &&
                            isDeepStrictEqual(row.target, expected.target) &&
                            owners.length === 1 &&
                            owner?.instanceId === instanceId &&
                            owner.owner?.kind === "manual-follower" &&
                            owner.slot === slot &&
                            owner.profileKey === intent.request.owner.profileKey &&
                            isDeepStrictEqual(owner.owner, intent.request.owner.owner) &&
                            isDeepStrictEqual(owner.target, expected.target) &&
                            isDeepStrictEqual(state.getTarget(), expected.target) &&
                            isCurrent() &&
                            isDeepStrictEqual(read.call(deps, expected.operationId, authority.profileBindingKey), intent);
                });
                if (!confirmed || !isCurrent())
                    throw new Error("Selected command canonical/local recipient changed.");
            };
            const semanticWindow = new TelegramCommandStateWindow();
            const deliveryWindow = new TelegramCommandStateWindow();
            return {
                isCurrent,
                assertRecipientCurrent(mode) {
                    // Rendering, API and IPC all receive this exact callback. A read-only
                    // cleanup sample must not spend the detached delivery's entry budget.
                    const window = mode === "semantic" ? semanticWindow : mode === "inspect" ? undefined : deliveryWindow;
                    if (observeSnapshot)
                        observeSnapshot.call(store, assertRecipientCurrent, window);
                    else
                        assertRecipientCurrent();
                },
                ...(observeBounded ? {
                    assertRecipientCurrentBounded(isSourceCurrent, assertObserved) {
                        const current = () => isSourceCurrent() && isCurrent();
                        let observed = false;
                        const finish = () => {
                            if (!observed || !current())
                                throw new Error("Selected command recipient observation authority changed.");
                        };
                        const waiting = observeBounded.call(store, () => {
                            if (!current())
                                return;
                            assertRecipientCurrent();
                            assertObserved?.();
                            observed = true;
                        }, current);
                        return waiting ? waiting.then(finish) : finish();
                    },
                } : {}),
            };
        },
    });
}
export function createTelegramBusFollowerChannelOperationCaller(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
    return async (operation, localOptions) => {
        const assertion = localOptions?.assertAuthority;
        const ports = { socketPath: deps.socketPath, instanceId: deps.instanceId, auth: deps.getAuthSecret,
            generation: deps.getRegistrationGeneration, capture: deps.capturePublicationRegistration,
            local: deps.getLocalProtocol, peer: deps.getLeaderProtocol };
        const endpoint = resolveTelegramBusSocketPath(ports.socketPath);
        const auth = ports.auth?.(), generation = ports.generation(), local = structuredClone(ports.local?.()), peer = structuredClone(ports.peer?.());
        const native = generation ? ports.capture?.() : undefined;
        const incarnation = native?.incarnation;
        if (!generation || !native || !incarnation || !/^[a-f0-9]{48}$/u.test(incarnation) || !auth || !local || !peer ||
            !getTelegramBusProtocolCompatibility({ local, remote: peer }).compatible ||
            !hasTelegramBusCapability(local, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING) ||
            !hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING))
            throw new Error("Telegram channel authoring authority is unavailable.");
        const assertCurrent = () => {
            if (ports.socketPath !== deps.socketPath || ports.instanceId !== deps.instanceId || ports.auth !== deps.getAuthSecret ||
                ports.generation !== deps.getRegistrationGeneration || ports.capture !== deps.capturePublicationRegistration ||
                ports.local !== deps.getLocalProtocol || ports.peer !== deps.getLeaderProtocol ||
                ports.generation() !== generation || ports.auth?.() !== auth || resolveTelegramBusSocketPath(ports.socketPath) !== endpoint ||
                !isDeepStrictEqual(ports.local?.(), local) || !isDeepStrictEqual(ports.peer?.(), peer) ||
                native.isCurrent() !== true || native.incarnation !== incarnation)
                throw new Error("Telegram channel authoring authority changed.");
            assertion?.();
        };
        try {
            assertCurrent();
        }
        catch (error) {
            throw error instanceof Error ? error : new Error("Telegram channel authoring authority is unavailable.");
        }
        const requestId = deps.createRequestId();
        let response;
        try {
            response = await sendTelegramBusOperation(endpoint, timeoutMs, {
                kind: "follower.channelOperation", requestId, auth, instanceId: deps.instanceId,
                registrationGeneration: generation, registrationIncarnation: incarnation,
                operation: structuredClone(operation), sentAtMs: getNowMs(),
            }, assertCurrent);
        }
        catch (error) {
            if (error instanceof TelegramBusLocalAuthorityError)
                throw new Error("Telegram channel authoring authority was lost.");
            if (operation.kind === "getChat")
                throw error;
            throw new Error("Telegram channel operation was not acknowledged.");
        }
        if (response?.kind !== "bus.ack" || response.requestId !== requestId)
            throw new Error("Telegram channel operation was not acknowledged.");
        if (!response.ok)
            throw new Error(response.message ?? "Telegram channel operation failed.");
        return response.result;
    };
}
export function createTelegramBusFollowerClientRuntime(deps) {
    const createRequestId = createTelegramBusRequestIdFactory(deps.instanceId);
    const timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
    const sharedClientDeps = {
        socketPath: deps.socketPath,
        createRequestId,
        timeoutMs,
        waitForRegistrationGeneration: deps.waitForRegistrationGeneration,
    };
    const callApi = createTelegramBusFollowerApiCaller({ ...sharedClientDeps,
        getLocalProtocol: deps.getLocalProtocol, getLeaderProtocol: deps.getLeaderProtocol,
        capturePublicationRegistration: deps.capturePublicationRegistration, instanceId: deps.instanceId,
        getAuthSecret: deps.getApiAuthSecret, getRegistrationGeneration: deps.getRegistrationGeneration, recordRuntimeEvent: deps.recordRuntimeEvent });
    const channelOperation = createTelegramBusFollowerChannelOperationCaller({ ...sharedClientDeps,
        instanceId: deps.instanceId, getAuthSecret: deps.getApiAuthSecret,
        getRegistrationGeneration: deps.getRegistrationGeneration,
        capturePublicationRegistration: deps.capturePublicationRegistration,
        getLocalProtocol: deps.getLocalProtocol, getLeaderProtocol: deps.getLeaderProtocol });
    return {
        createRequestId,
        callApi,
        channelOperation,
        captureApiAuthority: callApi.captureAuthority,
        agentMessages: createTelegramBusAgentMessageClient({
            ...sharedClientDeps,
            instanceId: deps.instanceId,
            getAuthSecret: deps.getApiAuthSecret,
            getRegistrationGeneration: deps.getRegistrationGeneration,
        }),
        foreignOwnedUpdateForwarder: createTelegramBusForeignOwnedUpdateForwarder({
            ...sharedClientDeps,
            getAuthSecret: deps.getForwardingAuthSecret,
            getForwardCommentBatchPosition: deps.getForwardCommentBatchPosition,
            validateForwardOwnership: deps.validateForwardOwnership,
            onAcceptedActivity: deps.onAcceptedActivity,
            recordRuntimeEvent: deps.recordRuntimeEvent,
        }),
        queueHandoff: createTelegramBusFollowerQueueHandoffClient({
            ...sharedClientDeps, getLocalProtocol: deps.getLocalProtocol, getLeaderProtocol: deps.getLeaderProtocol,
            instanceId: deps.instanceId,
            getAuthSecret: deps.getApiAuthSecret,
            getRegistrationGeneration: deps.getRegistrationGeneration,
        }),
    };
}
/** Consolidated owners normally omit the endpoint; registration derives it from the active profile. */
export function resolveTelegramFollowerLeaderEndpoint(lock, profileEndpoint) {
    const endpoint = lock.busSocketPath ?? profileEndpoint?.();
    // Staging receives the transport-resolved endpoint, including long Unix path aliases.
    return endpoint && resolveTelegramBusSocketPath(endpoint);
}
/** One read-only discovery per exact queued target. Never install a peer in the local registry. */
export function createTelegramBusFollowerQueueTargetClient(deps) {
    return async (target, isCurrent) => {
        const { chatId, threadId } = target;
        if (!threadId || !Number.isSafeInteger(threadId) || threadId < 1 ||
            !Number.isSafeInteger(chatId) || chatId < 1 || !isCurrent())
            return undefined;
        const { instanceId, registrationState: state } = deps;
        const grant = state.capturePublicationRegistration?.(), generation = state.getGeneration();
        const sessionId = deps.getReadySessionId(), sessionGeneration = deps.getSessionGeneration();
        const negotiated = () => [deps.protocolIdentity, state.getLeaderProtocol()].every(peer => hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET) &&
            hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF));
        if (!grant || !generation || !sessionId || !negotiated())
            return undefined;
        const leader = deps.getLeaderState();
        if (leader.kind !== "active-elsewhere" && !(leader.kind === "active-here" && leader.lock.instanceId === instanceId))
            return undefined;
        const { pid, instanceId: host, leaderEpoch, busSecret } = leader.lock;
        const busSocketPath = resolveTelegramFollowerLeaderEndpoint(leader.lock, deps.getLeaderSocketPath);
        if (!host || leaderEpoch === undefined || !busSocketPath || !busSecret || deps.getActiveAuthSecret() !== busSecret)
            return undefined;
        const assertCurrent = () => {
            const live = deps.getLeaderState();
            if (live.kind !== leader.kind || live.lock.instanceId !== host || live.lock.pid !== pid ||
                live.lock.leaderEpoch !== leaderEpoch || live.lock.busSecret !== busSecret || deps.getActiveAuthSecret() !== busSecret ||
                resolveTelegramFollowerLeaderEndpoint(live.lock, deps.getLeaderSocketPath) !== busSocketPath ||
                !isCurrent() || target.chatId !== chatId || target.threadId !== threadId || deps.getReadySessionId() !== sessionId ||
                deps.getSessionGeneration() !== sessionGeneration || state.getSessionId(sessionId) !== sessionId ||
                state.getGeneration() !== generation || !negotiated() || !grant.isCurrent())
                throw new Error("Telegram queue target discovery authority changed.");
        };
        const requestId = deps.createRequestId();
        const ack = await sendTelegramBusOperation(busSocketPath, 1000, {
            kind: "follower.resolveQueueTarget", requestId, auth: busSecret, instanceId,
            registrationGeneration: generation, target: { chatId, threadId },
        }, assertCurrent);
        assertCurrent();
        if (ack?.kind !== "bus.ack" || ack.requestId !== requestId || !ack.ok)
            return undefined;
        const peer = parseTelegramBusQueueTarget(ack.result);
        if (!peer || peer.instanceId === instanceId || (peer.instanceId === host) !== (peer.pid === pid) ||
            peer.target.chatId !== chatId || peer.target.threadId !== threadId)
            return undefined;
        return { recipient: peer, assertCurrent, assertRoute(socket, auth, sender, registered) {
                assertCurrent();
                if (socket !== busSocketPath || auth !== busSecret || sender !== instanceId || registered !== generation)
                    throw new Error("Telegram queue handoff route changed.");
            } };
    };
}
export function createTelegramBusFollowerQueueHandoffClient(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
    return async (input, assertRoute) => {
        const offer = structuredClone(input);
        const registration = await resolveTelegramBusFollowerRegistration(deps, timeoutMs);
        const socketPath = resolveTelegramBusSocketPath(deps.socketPath);
        const requestId = deps.createRequestId(), auth = deps.getAuthSecret?.(), instanceId = deps.instanceId;
        const guard = assertRoute && (() => assertRoute(socketPath, auth, instanceId, registration.generation));
        let issued = false, response;
        try {
            response = await sendTelegramBusOperation(socketPath, registration.remainingTimeoutMs, {
                ...offer, kind: "follower.offerQueueHandoff", requestId, auth, instanceId,
                registrationGeneration: registration.generation, sentAtMs: getNowMs(),
            }, guard, () => { issued = true; });
            if (response?.requestId !== requestId)
                throw new Error("Telegram queue handoff acknowledgement mismatch.");
            if (response.kind !== "bus.ack" || !response.ok)
                throw new Error(response.kind === "bus.ack" ? response.message : "Telegram queue handoff was rejected.");
        }
        catch (error) {
            // The recipient may have spent the receipt already. Ask only for its original ACK, never resend the offer.
            if (!issued || !guard || !auth || !offer.routeProof || ![deps.getLocalProtocol?.(), deps.getLeaderProtocol?.()]
                .every(peer => hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_ACK)))
                throw error;
            guard();
            const correlation = deps.createRequestId();
            response = await sendTelegramBusOperation(socketPath, Math.min(1000, timeoutMs), {
                kind: "follower.observeQueueHandoff", requestId: correlation, offerRequestId: requestId, offerProof: telegramQueueAckProof(offer.handoffToken), auth, instanceId,
                registrationGeneration: registration.generation, routeProof: offer.routeProof,
                recipientInstanceId: offer.recipientInstanceId, recipientRegistrationGeneration: offer.recipientRegistrationGeneration,
            }, guard);
            guard();
            if (response?.kind !== "bus.ack" || !response.ok || response.requestId !== correlation)
                throw error;
        }
        const queueOwner = response?.kind === "bus.ack" && isRecord(response.result)
            ? parseTelegramUpdateJournalQueueOwner(response.result.queueOwner)
            : undefined;
        if (response?.kind === "bus.ack" &&
            response.ok &&
            isRecord(response.result) &&
            response.result.status === "staged" &&
            typeof response.result.receiptId === "string" &&
            Array.isArray(response.result.sourceUpdateIds) &&
            response.result.sourceUpdateIds.every(Number.isSafeInteger) &&
            input.payload.admissionReceipts.length === 1 &&
            response.result.receiptId ===
                input.payload.admissionReceipts[0]?.receiptId &&
            response.result.sourceUpdateIds.length ===
                input.payload.admissionReceipts[0].sourceUpdateIds.length &&
            response.result.sourceUpdateIds.every((updateId, index) => updateId ===
                input.payload.admissionReceipts[0].sourceUpdateIds[index]) &&
            queueOwner) {
            return {
                status: "staged",
                receiptId: response.result.receiptId,
                sourceUpdateIds: response.result.sourceUpdateIds,
                queueOwner,
            };
        }
        throw new Error(response?.kind === "bus.ack"
            ? (response.message ?? "Telegram queue handoff was rejected.")
            : "Telegram queue handoff did not return an acknowledgement.");
    };
}
function createTelegramBusAgentMessageClient(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
    const request = async (envelope, requestTimeoutMs = timeoutMs) => {
        const socketPath = resolveTelegramBusSocketPath(deps.socketPath);
        const response = await sendTelegramBusOperation(socketPath, requestTimeoutMs, envelope);
        if (response?.kind === "bus.ack" && response.ok)
            return response.result;
        throw new Error(response?.kind === "bus.ack"
            ? (response.message ?? "Telegram bus agent message failed.")
            : "Telegram bus agent message did not return an acknowledgement.");
    };
    const registrationFields = async () => {
        const registration = await resolveTelegramBusFollowerRegistration(deps, timeoutMs);
        return {
            fields: {
                auth: deps.getAuthSecret?.(),
                instanceId: deps.instanceId,
                registrationGeneration: registration.generation,
            },
            remainingTimeoutMs: registration.remainingTimeoutMs,
        };
    };
    return {
        async resolveTarget(selector) {
            const registration = await registrationFields();
            const result = await request({
                kind: "follower.resolveAgentTarget",
                requestId: deps.createRequestId(),
                ...registration.fields,
                selector,
                sentAtMs: getNowMs(),
            }, registration.remainingTimeoutMs);
            if (!result || typeof result !== "object" || Array.isArray(result)) {
                throw new Error("Telegram bus returned an invalid agent target.");
            }
            const target = result;
            if (typeof target.chatId !== "number" ||
                typeof target.threadId !== "number") {
                throw new Error("Telegram bus returned an invalid agent target.");
            }
            return { chatId: target.chatId, threadId: target.threadId };
        },
        async routeMessage(message) {
            const registration = await registrationFields();
            await request({
                kind: "follower.routeAgentMessage",
                requestId: deps.createRequestId(),
                ...registration.fields,
                message,
                sentAtMs: getNowMs(),
            }, registration.remainingTimeoutMs);
        },
    };
}
/** Private selected text-effect caller; not a guarded ordinary API adapter or follower command admission grant. */
export function createTelegramBusFollowerSelectedMenuCaller(deps) {
    return async (input) => {
        let dispatched = false, validatedReply = false, method = "sendMessage";
        try {
            const client = { ...deps.client }, recipient = deps.recipient, ctx = input.ctx, assertAuthority = input.assertAuthority, assertBeforeDelivery = input.assertBeforeDelivery, assertValidatedRecipient = input.assertValidatedRecipient;
            const getAuthority = recipient.getContextAuthority, getJournal = recipient.getJournalBindingKey, getProcess = recipient.getProcessIdentity;
            const state = recipient.registrationState, statePorts = {
                getTarget: state.getTarget,
                getSlot: state.getSlot,
                getGeneration: state.getGeneration,
                getLeaderProtocol: state.getLeaderProtocol,
            };
            const authority = structuredClone(getAuthority.call(recipient, ctx));
            const journalBindingKey = getJournal.call(recipient, ctx), process = structuredClone(getProcess.call(recipient)), target = structuredClone(state.getTarget()), slot = state.getSlot();
            const protocol = structuredClone(deps.protocolIdentity), leaderProtocol = structuredClone(state.getLeaderProtocol()), auth = client.getAuthSecret?.();
            const endpoint = resolveTelegramBusSocketPath(client.socketPath), timeoutMs = client.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
            if (!authority ||
                typeof authority.generation !== "number" ||
                typeof assertAuthority !== "function" ||
                !slot ||
                !auth ||
                !Number.isFinite(timeoutMs) ||
                timeoutMs <= 0)
                throw new Error("Selected-menu local owner is unavailable.");
            const decoded = parseTelegramBusEnvelope(JSON.stringify({
                kind: "follower.deliverSelectedMenu",
                requestId: client.createRequestId(),
                auth,
                instanceId: client.instanceId,
                operationId: input.operationId,
                registrationGeneration: input.registrationGeneration,
                recipient: {
                    sessionId: authority.sessionId,
                    sessionGeneration: authority.generation,
                    ...process,
                    profileKey: authority.profileBindingKey,
                    journalBindingKey,
                    target,
                },
                executor: authority.executor,
                operatorUserId: authority.operatorUserId,
                effect: structuredClone(input.effect),
                sentAtMs: (client.getNowMs ?? Date.now)(),
            }));
            if (decoded?.kind !== "follower.deliverSelectedMenu")
                throw new Error("Selected-menu local description is invalid.");
            const expected = decoded;
            method =
                expected.effect.kind === "send-text"
                    ? "sendMessage"
                    : "editMessageText";
            const portsCurrent = () => isDeepStrictEqual(deps.client, client) &&
                deps.recipient === recipient && recipient.getContextAuthority === getAuthority &&
                recipient.getJournalBindingKey === getJournal && recipient.getProcessIdentity === getProcess &&
                recipient.registrationState === state && Object.entries(statePorts).every(([key, value]) => state[key] === value);
            const assertLocalCurrent = (allowPending = false) => {
                const local = getAuthority.call(recipient, ctx), currentGeneration = client.getRegistrationGeneration();
                if (!portsCurrent() ||
                    !isDeepStrictEqual(local, authority) ||
                    getJournal.call(recipient, ctx) !== journalBindingKey ||
                    !isDeepStrictEqual(getProcess.call(recipient), process) ||
                    !isDeepStrictEqual(state.getTarget(), target) ||
                    state.getSlot() !== slot ||
                    state.getGeneration() !== expected.registrationGeneration ||
                    (!allowPending &&
                        currentGeneration !== expected.registrationGeneration) ||
                    (currentGeneration !== undefined &&
                        currentGeneration !== expected.registrationGeneration) ||
                    client.getAuthSecret?.() !== auth ||
                    resolveTelegramBusSocketPath(client.socketPath) !== endpoint ||
                    !isDeepStrictEqual(deps.protocolIdentity, protocol) ||
                    !isDeepStrictEqual(state.getLeaderProtocol(), leaderProtocol) ||
                    !getTelegramBusProtocolCompatibility({
                        local: protocol,
                        remote: leaderProtocol,
                    }).compatible ||
                    !hasTelegramBusCapability(protocol, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY) ||
                    !hasTelegramBusCapability(leaderProtocol, TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY))
                    throw new Error("Selected-menu local authority changed.");
                if (!isDeepStrictEqual(getAuthority.call(recipient, ctx), authority))
                    throw new Error("Selected-menu context changed after local observations.");
            };
            const assertCurrent = (allowPending = false) => {
                assertAuthority();
                assertLocalCurrent(allowPending);
                assertAuthority();
            };
            // Keep canonical checks around the original local assertion in one State
            // frame. Neither opening the socket nor writing to it runs inside State.
            const prove = (allowPending, isOpen) => {
                if (!assertBeforeDelivery)
                    return assertCurrent(allowPending);
                let observed = false;
                const current = () => isOpen() && portsCurrent() && state.getGeneration() === expected.registrationGeneration;
                const finish = () => {
                    if (!observed || !current())
                        throw new TelegramBusLocalAuthorityError(false);
                    assertLocalCurrent(allowPending);
                };
                const waiting = assertBeforeDelivery(current, () => {
                    assertCurrent(allowPending);
                    observed = true;
                });
                return waiting ? waiting.then(finish) : finish();
            };
            const initial = prove(true, () => true);
            if (initial)
                await initial;
            const registration = await resolveTelegramBusFollowerRegistration(client, timeoutMs);
            if (registration.generation !== expected.registrationGeneration)
                throw new Error("Selected-menu registration changed.");
            const ready = prove(false, () => true);
            if (ready)
                await ready;
            dispatched = true;
            const response = await sendTelegramBusLocalEnvelope({
                socketPath: endpoint,
                envelope: expected,
                timeoutMs: registration.remainingTimeoutMs,
                retry: { attempts: 1, delayMs: 0 },
                assertAuthority: assertBeforeDelivery ? () => assertLocalCurrent() : () => assertCurrent(),
                ...(assertBeforeDelivery && { beforeSelectedMenuWrite: isOpen => prove(false, isOpen) }),
                ...(assertValidatedRecipient ? { assertResponseAuthority: () => assertLocalCurrent() } : {}),
            });
            if (response?.kind !== "bus.ack" ||
                response.requestId !== expected.requestId ||
                !response.ok ||
                response.error !== undefined ||
                (response.protocol !== undefined &&
                    !isDeepStrictEqual(response.protocol, leaderProtocol)) ||
                !isRecord(response.result))
                throw new Error("Selected-menu acknowledgement is unconfirmed.");
            const result = response.result, messageId = result.messageId;
            if (!isDeepStrictEqual(Object.keys(result).sort(), [
                "effect",
                "messageId",
                "operationId",
                "recipient",
                "registrationGeneration",
            ]) ||
                result.operationId !== expected.operationId ||
                result.registrationGeneration !== expected.registrationGeneration ||
                result.effect !== expected.effect.kind ||
                !isDeepStrictEqual(result.recipient, expected.recipient) ||
                typeof messageId !== "number" ||
                !Number.isSafeInteger(messageId) ||
                messageId <= 0 ||
                (expected.effect.kind === "edit-text" && messageId !== expected.effect.messageId))
                throw new Error("Selected-menu recipient/result is unconfirmed.");
            validatedReply = true;
            if (assertValidatedRecipient) {
                // A validated reply can wait for State entry without issuing the request again.
                // Keep the original caller's trailing proof inside that synchronous observation.
                const waiting = assertValidatedRecipient(() => portsCurrent() &&
                    state.getGeneration() === expected.registrationGeneration &&
                    client.getRegistrationGeneration() === expected.registrationGeneration, () => {
                    assertLocalCurrent();
                    assertAuthority();
                });
                if (waiting)
                    await waiting;
                assertLocalCurrent();
            }
            else
                assertCurrent();
            return {
                operationId: expected.operationId,
                recipient: structuredClone(expected.recipient),
                registrationGeneration: expected.registrationGeneration,
                effect: expected.effect.kind,
                messageId,
            };
        }
        catch (error) {
            if (!dispatched ||
                (!validatedReply && error instanceof TelegramBusLocalAuthorityError &&
                    !error.requestIssued))
                throw new TelegramApiAuthorityError(false);
            throw new TelegramApiCommitUnknownError(method, error);
        }
    };
}
export function createTelegramBusFollowerApiCaller(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CLIENT_TIMEOUT_MS;
    const slowCallMs = deps.slowCallMs ?? TELEGRAM_BUS_FOLLOWER_API_SLOW_CALL_MS;
    const birth = { endpoint: deps.socketPath, instanceId: deps.instanceId, auth: deps.getAuthSecret, generation: deps.getRegistrationGeneration,
        capture: deps.capturePublicationRegistration, local: deps.getLocalProtocol, peer: deps.getLeaderProtocol };
    const captureAuthority = (scope) => {
        const bound = () => deps.socketPath === birth.endpoint && deps.instanceId === birth.instanceId && deps.getAuthSecret === birth.auth &&
            deps.getRegistrationGeneration === birth.generation && deps.capturePublicationRegistration === birth.capture && deps.getLocalProtocol === birth.local && deps.getLeaderProtocol === birth.peer &&
            Object.getOwnPropertyDescriptor(api, "captureAuthority")?.value === captureAuthority;
        try {
            if (!bound() || scope !== undefined && scope !== "registration")
                return undefined;
            const generation = birth.generation(), native = generation ? birth.capture?.() : undefined, check = native?.isCurrent;
            if (!native || typeof check !== "function")
                return undefined;
            const auth = birth.auth?.(), endpoint = resolveTelegramBusSocketPath(birth.endpoint), local = structuredClone(birth.local?.()), peer = structuredClone(birth.peer?.());
            if (!auth || !local || !peer || !hasTelegramBusCapability(local, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY) ||
                !hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY) || !getTelegramBusProtocolCompatibility({ local, remote: peer }).compatible)
                return undefined;
            const apiIncarnation = scope === "registration" ? native.apiIncarnation : undefined;
            if (scope === "registration" && (!apiIncarnation || !/^[a-f0-9]{48}$/u.test(apiIncarnation) ||
                !hasTelegramBusCapability(local, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY) || !hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY)))
                return undefined;
            const assertNative = () => {
                const observed = check.call(native);
                if (observed !== true) {
                    void Promise.resolve(observed).catch(() => { });
                    throw new TelegramApiAuthorityError(false);
                }
            };
            let lost = false, checking = false;
            const assertCurrent = () => {
                if (lost || checking) {
                    lost = true;
                    throw new TelegramApiAuthorityError(false);
                }
                checking = true;
                try {
                    const current = () => bound() && (scope !== "registration" || native.apiIncarnation === apiIncarnation) && birth.generation() === generation && birth.auth?.() === auth && resolveTelegramBusSocketPath(birth.endpoint) === endpoint &&
                        isDeepStrictEqual(birth.local?.(), local) && isDeepStrictEqual(birth.peer?.(), peer) && bound();
                    if (!current() || native.isCurrent !== check)
                        throw new TelegramApiAuthorityError(false);
                    assertNative();
                    if (!current() || native.isCurrent !== check)
                        throw new TelegramApiAuthorityError(false);
                    assertNative();
                    if (!bound())
                        throw new TelegramApiAuthorityError(false);
                }
                catch (error) {
                    lost = true;
                    throw error;
                }
                finally {
                    checking = false;
                }
            };
            assertCurrent();
            return assertCurrent;
        }
        catch {
            return undefined;
        }
    };
    const caller = async (method, args, localOptions, timing) => {
        const ports = { endpoint: deps.socketPath, instanceId: deps.instanceId, auth: deps.getAuthSecret,
            generation: deps.getRegistrationGeneration, wait: deps.waitForRegistrationGeneration, capture: deps.capturePublicationRegistration };
        const assertion = localOptions?.assertAuthority;
        let assertOriginal, wireAuth, wireProtocol, wireApiIncarnation;
        const assertCurrent = () => assertTelegramApiCallAuthority(() => { assertion?.(); assertOriginal?.(); }, false);
        assertCurrent();
        // Match IPC's JSON semantics once, before awaits; send and refusal metadata share this identity.
        const requestArgs = JSON.parse(JSON.stringify(args));
        const apiMethod = (method === "call" || method === "callMultipart") && typeof requestArgs[0] === "string"
            ? requestArgs[0] : method;
        timing.apiMethod = apiMethod;
        const downloadOwner = method === "downloadFile" ? captureAuthority("registration") : undefined;
        const downloadRegistration = downloadOwner ? ports.capture?.() : undefined;
        const artifact = method === "sendArtifactDocument";
        const body = method === "call" || method === "callMultipart" ? requestArgs[1] : requestArgs[0];
        if (apiMethod === "sendMessage" && getTelegramAttachmentControlId(isRecord(body) ? body.reply_markup : undefined))
            throw new TelegramApiAuthorityError(false);
        const fixedGeneration = artifact ? deps.getRegistrationGeneration() : undefined;
        if (artifact && !fixedGeneration)
            throw new TelegramApiAuthorityError(false);
        const guardedCall = isTelegramBusGuardedCall(method, requestArgs, apiMethod === "sendMessage" && !!getTelegramTextInputControlId(isRecord(body) ? body.reply_markup : undefined));
        if (guardedCall && !assertion)
            throw new TelegramApiAuthorityError(false);
        const scoped = !!assertion && !artifact;
        const bound = () => deps.socketPath === ports.endpoint && deps.instanceId === ports.instanceId && deps.getAuthSecret === ports.auth &&
            deps.getRegistrationGeneration === ports.generation && deps.waitForRegistrationGeneration === ports.wait && deps.capturePublicationRegistration === ports.capture;
        if (scoped && !bound())
            throw new TelegramApiAuthorityError(false);
        const readyGeneration = scoped ? ports.generation() : undefined;
        let native = scoped && readyGeneration ? ports.capture?.() : undefined;
        // An already-ready attempt captures its native lifetime before any await can replace equal fields.
        const registration = artifact ? { generation: fixedGeneration, remainingTimeoutMs: timeoutMs } : readyGeneration
            ? { generation: readyGeneration, remainingTimeoutMs: timeoutMs }
            : await resolveTelegramBusFollowerRegistration(scoped ? { getRegistrationGeneration: ports.generation, waitForRegistrationGeneration: ports.wait, getNowMs } : deps, timeoutMs);
        if (scoped) {
            if (!bound())
                throw new TelegramApiAuthorityError(false);
            if (!readyGeneration)
                native = ports.capture?.();
            const check = native?.isCurrent;
            if (ports.capture && (!native || typeof check !== "function"))
                throw new TelegramApiAuthorityError(false);
            const auth = ports.auth?.(), endpoint = resolveTelegramBusSocketPath(ports.endpoint);
            let lost = false, checking = false;
            assertOriginal = () => {
                if (lost || checking) {
                    lost = true;
                    throw new Error("Original follower API admission is unavailable.");
                }
                checking = true;
                try {
                    const current = () => bound() && ports.generation() === registration.generation && ports.auth?.() === auth && resolveTelegramBusSocketPath(ports.endpoint) === endpoint && bound();
                    if (!current() || native && native.isCurrent !== check)
                        throw new Error("Original follower API admission is unavailable.");
                    const observed = check?.call(native);
                    if (check && observed !== true) {
                        void Promise.resolve(observed).catch(() => { });
                        throw new Error("Original follower API admission is unavailable.");
                    }
                    if (!current() || native && native.isCurrent !== check)
                        throw new Error("Original follower API admission is unavailable.");
                }
                catch (error) {
                    lost = true;
                    throw error;
                }
                finally {
                    checking = false;
                }
            };
            wireAuth = auth;
            if (guardedCall) {
                const original = assertOriginal, incarnation = native?.apiIncarnation;
                const registrationAuthority = captureAuthority("registration");
                if (!registrationAuthority || !incarnation || !/^[a-f0-9]{48}$/u.test(incarnation))
                    throw new TelegramApiAuthorityError(false);
                wireApiIncarnation = incarnation;
                assertTelegramApiCallAuthority(() => { wireProtocol = structuredClone(deps.getLeaderProtocol?.()); }, false);
                if (!wireProtocol)
                    throw new TelegramApiAuthorityError(false);
                assertOriginal = () => {
                    original();
                    registrationAuthority();
                    if (native?.apiIncarnation !== incarnation)
                        throw new TelegramApiAuthorityError(false);
                    original();
                };
                assertTelegramApiCallAuthority(assertOriginal, false);
            }
        }
        timing.registeredAtMs = getNowMs();
        assertCurrent();
        const socketPath = resolveTelegramBusSocketPath(deps.socketPath);
        let response;
        const requestId = deps.createRequestId();
        let ipcIssued = false;
        try {
            response = await sendTelegramBusOperation(socketPath, registration.remainingTimeoutMs, {
                kind: "follower.callApi",
                requestId,
                auth: scoped ? wireAuth : deps.getAuthSecret?.(),
                instanceId: deps.instanceId,
                registrationGeneration: registration.generation,
                ...(wireApiIncarnation ? { apiRegistrationIncarnation: wireApiIncarnation } : {}),
                method,
                args: requestArgs,
                sentAtMs: getNowMs(),
            }, assertion ? assertCurrent : undefined, artifact ? () => { ipcIssued = true; } : undefined);
        }
        catch (error) {
            if (artifact)
                throw new TelegramBusArtifactIpcError(ipcIssued, error);
            if (error instanceof TelegramBusLocalAuthorityError)
                throw new TelegramApiAuthorityError(error.requestIssued);
            if (!isTelegramApiMethodRetrySafe(apiMethod)) {
                throw new TelegramApiCommitUnknownError(apiMethod, error);
            }
            throw error;
        }
        if (assertOriginal)
            assertTelegramApiCallAuthority(assertCurrent, true);
        if (artifact) {
            const result = response?.kind === "bus.ack" && response.ok && response.requestId === requestId ? response.result : undefined;
            const wire = requestArgs[0];
            if (!isRecord(result) || Object.keys(result).some(key => !["version", "requestId", "registrationIncarnation", "effect", "reason", "messageId", "httpIssued", "telegramRejected"].includes(key)) ||
                result.version !== 1 || result.requestId !== requestId || result.registrationIncarnation !== wire?.registrationIncarnation ||
                typeof result.httpIssued !== "boolean" || typeof result.telegramRejected !== "boolean" ||
                result.effect === "not-issued" && result.httpIssued !== false || result.effect !== "not-issued" && result.httpIssued !== true ||
                result.telegramRejected !== (result.effect === "rejected") || result.effect === "sent" && result.messageId === undefined ||
                !["not-issued", "rejected", "unknown", "sent"].includes(String(result.effect)) ||
                typeof result.reason !== "string" || result.reason.length > 64 ||
                (result.messageId !== undefined && (!Number.isSafeInteger(result.messageId) || result.messageId <= 0)))
                throw new TelegramApiCommitUnknownError(method, new Error("Artifact acknowledgement is unconfirmed."));
            assertTelegramApiCallAuthority(assertion, true);
            return result;
        }
        if (response?.kind !== "bus.ack" || response.requestId !== requestId || wireProtocol && !isDeepStrictEqual(response.protocol, wireProtocol)) {
            const error = new Error("Telegram bus API acknowledgement is unconfirmed.");
            if (!isTelegramApiMethodRetrySafe(apiMethod))
                throw new TelegramApiCommitUnknownError(apiMethod, error);
            throw error;
        }
        downloadOwner?.();
        if (response.ok)
            return response.result;
        const download = response.error?.code === "download-failed" ? response.error.download : undefined;
        if (download && downloadOwner && downloadRegistration?.apiIncarnation === download.incarnation) {
            if (!downloadRegistration.isCurrent())
                throw new TelegramApiAuthorityError(true);
            switch (download.kind) {
                case "size": throw new TelegramInboundFileSizeLimitError(download.sizeBytes, download.maxBytes);
                case "cloud-size": throw new TelegramCloudFileTooBigError();
                case "invalid-id": throw new TelegramFileIdInvalidError();
                case "http": throw new TelegramFileContentHttpError(download.status);
            }
        }
        const message = response.message;
        if (response.error?.code === "stale-target" &&
            response.error.chatId !== undefined &&
            response.error.threadId !== undefined) {
            throw new TelegramApiStaleTargetError(message ?? "Telegram thread target is stale.", {
                chatId: response.error.chatId,
                threadId: response.error.threadId,
            });
        }
        if (response.error?.code === "commit-unknown") {
            throw new TelegramApiCommitUnknownError(response.error.method ?? method, new Error(message ?? "Telegram bus API call result is ambiguous."));
        }
        if (response.error?.code === "group-send-rejected") {
            if (guardedCall && wireProtocol && response.error.method === apiMethod && apiMethod === "sendMessage" &&
                isRecord(body) && Number(body.chat_id) < 0 && isRecord(body.pi_telegram_group_delivery))
                throw telegramSharedRequestRejection(apiMethod, message ?? "Telegram rejected the group message.");
            throw new TelegramApiCommitUnknownError(apiMethod, new Error("Unconfirmed group message refusal."));
        }
        if (response.error?.code === "shared-edit-rejected") {
            if (guardedCall && wireProtocol && response.error.method === apiMethod &&
                (apiMethod === "editMessageText" || apiMethod === "editMessageMedia") && isRecord(body) &&
                (Number(body.chat_id) < 0 || typeof body.inline_message_id === "string"))
                throw telegramSharedRequestRejection(apiMethod, message ?? "Telegram rejected the shared edit.");
            throw new TelegramApiCommitUnknownError(apiMethod, new Error("Unconfirmed shared edit refusal."));
        }
        const refusedMethod = response.error?.code === "follower-api-not-allowed" &&
            response.error.method === apiMethod
            ? apiMethod : undefined;
        if (guardedCall && !refusedMethod && (response.error?.code === "follower-api-not-allowed" || message === TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE))
            throw new TelegramApiCommitUnknownError(apiMethod, new Error("Follower API refusal did not identify the original method."));
        if (refusedMethod || !guardedCall && message === TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE) {
            const body = (method === "call" || method === "callMultipart") && isRecord(requestArgs[1])
                ? requestArgs[1]
                : undefined;
            const chatId = Number(body?.chat_id);
            const threadId = Number(body?.message_thread_id);
            throw new TelegramApiFollowerNotAllowedError(message ?? TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE, Number.isSafeInteger(chatId) && Number.isSafeInteger(threadId)
                ? { chatId, threadId }
                : undefined, refusedMethod);
        }
        throw new Error(message ?? "Telegram bus API call failed.");
    };
    const api = Object.assign(async (method, args, localOptions) => {
        const startedAtMs = getNowMs();
        const timing = {};
        let outcome = "ok";
        try {
            return await caller(method, args, localOptions, timing);
        }
        catch (error) {
            outcome = "error";
            throw error;
        }
        finally {
            const elapsedMs = getNowMs() - startedAtMs;
            if (elapsedMs >= slowCallMs) {
                const apiMethod = timing.apiMethod ?? method;
                try {
                    deps.recordRuntimeEvent?.("bus", `Telegram bus follower API call was slow (${elapsedMs}ms).`, {
                        phase: "follower-api-slow",
                        method: apiMethod,
                        elapsedMs,
                        registrationWaitMs: (timing.registeredAtMs ?? getNowMs()) - startedAtMs,
                        ...(timing.registeredAtMs === undefined
                            ? {}
                            : { transportMs: getNowMs() - timing.registeredAtMs }),
                        outcome,
                    });
                }
                catch {
                    // Diagnostics cannot change the API call outcome.
                }
            }
        }
    }, { captureAuthority });
    return api;
}
async function resolveTelegramBusFollowerRegistration(deps, timeoutMs) {
    const current = deps.getRegistrationGeneration();
    if (current)
        return { generation: current, remainingTimeoutMs: timeoutMs };
    const getNowMs = deps.getNowMs ?? Date.now;
    const startedAtMs = getNowMs();
    const restored = await deps.waitForRegistrationGeneration?.(timeoutMs);
    const remainingTimeoutMs = Math.max(0, timeoutMs - (getNowMs() - startedAtMs));
    if (restored && remainingTimeoutMs > 0) {
        return { generation: restored, remainingTimeoutMs };
    }
    throw new Error("Telegram bus follower is not registered.");
}
export function createTelegramBusFollowerSessionReplacementSuspender(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const getPid = deps.getPid ?? (() => process.pid);
    return async (preserveTarget = true) => {
        if (!preserveTarget) {
            setTelegramFollowerSessionHandoff(undefined);
            Threads.setTelegramLeaderSessionHandoff(undefined);
            await deps.suspendPolling();
            return;
        }
        const target = deps.registrationState.getTarget();
        if (deps.registrationState.isRegistered() && target) {
            const profileName = deps.getActiveProfileName?.();
            setTelegramFollowerSessionHandoff({
                ...(deps.captureRecipient ? { recipient: deps.captureRecipient() } : {}),
                pid: getPid(),
                ...(profileName === undefined ? {} : { profileName }),
                instanceId: deps.instanceId,
                createdAtMs: getNowMs(),
                target,
                slot: deps.registrationState.getSlot(),
                threadName: deps.registrationState.getThreadName(),
            });
            deps.recordRuntimeEvent("bus", "Telegram follower registration suspended for session replacement", {
                phase: "follower-session-handoff",
                instanceId: deps.instanceId,
                chatId: target.chatId,
                threadId: target.threadId,
            });
        }
        else if (deps.isLeader?.()) {
            const leaderBinding = deps.getLeaderBinding?.();
            if (typeof leaderBinding?.target?.threadId === "number") {
                const activeContext = deps.getActiveContext?.();
                const profileKey = Threads.getTelegramThreadOwnerKey({
                    kind: "leader",
                    cwd: activeContext?.cwd,
                    instanceId: deps.instanceId,
                    telegramProfile: deps.getActiveProfileName?.(),
                });
                Threads.setTelegramLeaderSessionHandoff({
                    pid: getPid(),
                    instanceId: deps.instanceId,
                    createdAtMs: getNowMs(),
                    profileKey,
                    target: {
                        chatId: leaderBinding.target.chatId,
                        threadId: leaderBinding.target.threadId,
                    },
                    slot: leaderBinding.slot,
                    threadName: leaderBinding.threadName,
                });
                deps.recordRuntimeEvent("bus", "Telegram leader binding suspended for session replacement", {
                    phase: "leader-session-handoff",
                    instanceId: deps.instanceId,
                    chatId: leaderBinding.target.chatId,
                    threadId: leaderBinding.target.threadId,
                    slot: leaderBinding.slot,
                    threadName: leaderBinding.threadName,
                });
            }
        }
        await deps.suspendPolling();
    };
}
export function createTelegramBusFollowerSessionRefreshHook(deps) {
    return async (ctx, reloadSessionId) => {
        if (deps.isSessionActive && !deps.isSessionActive(ctx))
            return;
        if (!deps.registrationState.isRegistered()) {
            const handoff = getTelegramFollowerSessionHandoff();
            const lockState = deps.getLeaderState();
            const currentHandoff = isTelegramFollowerSessionHandoffFresh(handoff) && handoff.profileName === deps.getActiveProfileName?.();
            // Locked startup already scheduled the reload. A competing register can
            // replace its restore attempt after either request has reached the Worker.
            if (currentHandoff && reloadSessionId) {
                const canRestore = lockState.kind === "active-elsewhere" || (lockState.kind === "active-here" &&
                    lockState.lock.instanceId === handoff.instanceId && lockState.lock.pid === handoff.pid);
                if (!canRestore || handoff.recipient?.sessionId !== reloadSessionId)
                    setTelegramFollowerSessionHandoff(undefined);
                return;
            }
            const intent = currentHandoff && deps.getReplacement?.(ctx);
            if (intent) {
                // Locked startup is already scheduled. A peer restores the re-keyed binding;
                // a recreated host must also prove the local election belongs to its predecessor.
                const owner = lockState.kind === "active-elsewhere"
                    ? intent.continuity === "workspace-thread"
                    : lockState.kind === "active-here" && lockState.lock.pid === handoff.pid &&
                        lockState.lock.instanceId === handoff.instanceId;
                if (!owner || !matchesTelegramFollowerSessionHandoff(handoff, intent))
                    setTelegramFollowerSessionHandoff(undefined);
                return;
            }
            if (currentHandoff && lockState.kind === "active-elsewhere") {
                try {
                    const restored = await deps.registrationRuntime.registerWithLeader(ctx, lockState.lock, {
                        target: handoff.target,
                        previousInstanceId: handoff.instanceId,
                    });
                    if (deps.isSessionActive && !deps.isSessionActive(ctx))
                        return;
                    if (restored) {
                        setTelegramFollowerSessionHandoff(undefined);
                        deps.updateStatus(ctx);
                        deps.recordRuntimeEvent("bus", "Telegram follower registration restored after session replacement", {
                            phase: "follower-session-restore",
                            previousInstanceId: handoff.instanceId,
                        });
                    }
                }
                catch (error) {
                    deps.recordRuntimeEvent("bus", error, {
                        phase: "follower-session-restore",
                        previousInstanceId: handoff?.instanceId,
                    });
                }
            }
            else if (handoff) {
                if (currentHandoff && lockState.kind === "active-here" && handoff.instanceId === deps.instanceId)
                    return;
                setTelegramFollowerSessionHandoff(undefined);
            }
        }
        if (!deps.registrationState.isRegistered())
            return;
        if (deps.isSessionActive && !deps.isSessionActive(ctx))
            return;
        try {
            await deps.registrationRuntime.setContext(ctx);
        }
        catch (error) {
            deps.recordRuntimeEvent("bus", error, {
                phase: "follower-session-refresh",
            });
            return;
        }
        if (deps.isSessionActive && !deps.isSessionActive(ctx))
            return;
        deps.updateStatus(ctx);
        deps.recordRuntimeEvent("bus", "Telegram follower session context refreshed", { phase: "follower-session-refresh" });
    };
}
export function createTelegramBusFollowerControlState() {
    let activeAuthSecret;
    let lifecyclePhase;
    return {
        getActiveAuthSecret: () => activeAuthSecret,
        setActiveAuthSecret(secret) {
            activeAuthSecret = secret;
        },
        getLifecyclePhase: () => lifecyclePhase,
        setLifecyclePhase(phase) {
            lifecyclePhase = phase;
        },
    };
}
export function createTelegramBusFollowerRegistrationState(options = {}) {
    let registered = false;
    let registrationLifetime = {};
    let registrationIncarnation, apiRegistrationIncarnation;
    let target;
    let slot;
    let threadName;
    let displayTitle;
    let generation;
    let sessionId;
    let leaderProtocol;
    let eligibleElectionSlots = [];
    let relayedThreadCapability;
    let recoveryEpoch = 0;
    let activeRecoveryEpoch;
    const generationWaiters = new Set();
    const settleGenerationWaiters = (value, epoch) => {
        for (const waiter of [...generationWaiters]) {
            if (epoch === undefined || waiter.epoch === epoch)
                waiter.settle(value);
        }
    };
    const capturePublicationRegistration = () => {
        if (!registered || !generation)
            return undefined;
        const lifetime = registrationLifetime, incarnation = registrationIncarnation, apiIncarnation = apiRegistrationIncarnation;
        let lost = false;
        return { incarnation, apiIncarnation, isCurrent() { lost ||= !registered || registrationLifetime !== lifetime || registrationIncarnation !== incarnation || apiRegistrationIncarnation !== apiIncarnation; return !lost; } };
    };
    return {
        isRegistered: () => registered,
        capturePublicationRegistration,
        confirmRebind(expectedTarget, expectedGeneration, incarnation) {
            if (!registered || generation !== expectedGeneration || !isDeepStrictEqual(target, expectedTarget) ||
                apiRegistrationIncarnation || registrationIncarnation || !/^[a-f0-9]{48}$/.test(incarnation))
                throw new Error("Live-rebind publication registration changed.");
            registrationLifetime = {};
            apiRegistrationIncarnation = incarnation;
            if (hasTelegramBusCapability(options.localProtocol, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT) &&
                hasTelegramBusCapability(leaderProtocol, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT))
                registrationIncarnation = incarnation;
        },
        captureArtifactRegistration() {
            const registration = capturePublicationRegistration();
            return registration?.incarnation ? { incarnation: registration.incarnation, isCurrent: registration.isCurrent } : undefined;
        },
        getTarget: () => (target ? { ...target } : undefined),
        getSlot: () => slot,
        getThreadName: () => threadName,
        getDisplayTitle: () => displayTitle,
        setDisplayTitle(title, expectedGeneration) {
            if (!registered ||
                !generation ||
                expectedGeneration !== generation ||
                !title.trim() ||
                title.length > 128 ||
                displayTitle === title)
                return false;
            displayTitle = title;
            return true;
        },
        setThreadName(name, expected, expectedGeneration) {
            if (!registered || generation !== expectedGeneration || target?.chatId !== expected.chatId || target?.threadId !== expected.threadId)
                return false;
            threadName = name;
            return true;
        },
        getGeneration: () => generation,
        getSessionId: (currentSessionId) => registered && generation && currentSessionId === sessionId
            ? sessionId
            : undefined,
        beginRecovery: () => {
            if (activeRecoveryEpoch !== undefined)
                return activeRecoveryEpoch;
            activeRecoveryEpoch = ++recoveryEpoch;
            return activeRecoveryEpoch;
        },
        cancelRecovery: () => {
            const epoch = activeRecoveryEpoch;
            activeRecoveryEpoch = undefined;
            if (epoch !== undefined)
                settleGenerationWaiters(undefined, epoch);
        },
        waitForGeneration: (timeoutMs = TELEGRAM_BUS_FOLLOWER_REGISTRATION_WAIT_MS) => {
            if (generation)
                return Promise.resolve(generation);
            const epoch = activeRecoveryEpoch;
            if (epoch === undefined)
                return Promise.resolve(undefined);
            return new Promise((resolve) => {
                let timer;
                const settle = (value) => {
                    generationWaiters.delete(waiter);
                    if (timer)
                        clearTimeout(timer);
                    resolve(value);
                };
                const waiter = { epoch, settle };
                generationWaiters.add(waiter);
                timer = setTimeout(() => settle(undefined), Math.max(0, timeoutMs));
            });
        },
        getLeaderProtocol: () => leaderProtocol
            ? { ...leaderProtocol, capabilities: [...leaderProtocol.capabilities] }
            : undefined,
        getEligibleElectionSlots: () => [...eligibleElectionSlots],
        setEligibleElectionSlots: (slots) => {
            eligibleElectionSlots = Array.from(new Set(slots.filter((slot) => /^[A-Z]$/.test(slot)))).sort();
        },
        setRelayedThreadCapability: (enabled, relayGeneration) => {
            relayedThreadCapability =
                enabled === undefined || !registered || generation !== relayGeneration
                    ? undefined
                    : { enabled, generation: relayGeneration, atMs: Date.now() };
        },
        getRelayedThreadCapability: () => {
            const relayed = relayedThreadCapability;
            return registered &&
                relayed &&
                relayed.generation === generation &&
                Date.now() - relayed.atMs <= TELEGRAM_BUS_FOLLOWER_RELAYED_CAPABILITY_MAX_AGE_MS
                ? relayed.enabled
                : undefined;
        },
        setRegistered: (next, nextTarget, metadata) => {
            relayedThreadCapability = undefined;
            registrationLifetime = {};
            registrationIncarnation = next && typeof metadata?.registrationIncarnation === "string" && /^[a-f0-9]{48}$/u.test(metadata.registrationIncarnation)
                ? metadata.registrationIncarnation : undefined;
            apiRegistrationIncarnation = next && typeof metadata?.apiRegistrationIncarnation === "string" && /^[a-f0-9]{48}$/u.test(metadata.apiRegistrationIncarnation)
                ? metadata.apiRegistrationIncarnation : undefined;
            const retainedDisplayTitle = next &&
                registered &&
                generation === metadata?.generation &&
                target?.chatId === nextTarget?.chatId &&
                target?.threadId === nextTarget?.threadId
                ? displayTitle
                : undefined;
            const retainedSessionId = next && registered && generation === metadata?.generation
                ? sessionId
                : undefined;
            const availabilityChanged = registered !== next;
            registered = next;
            target = next ? (nextTarget ? { ...nextTarget } : undefined) : undefined;
            slot = next ? metadata?.slot : undefined;
            threadName = next ? metadata?.threadName : undefined;
            displayTitle =
                next &&
                    nextTarget &&
                    metadata?.generation &&
                    metadata.displayTitle?.trim() &&
                    metadata.displayTitle.length <= 128
                    ? metadata.displayTitle
                    : retainedDisplayTitle;
            generation = next ? metadata?.generation : undefined;
            if (next && typeof metadata?.threadCapability === "boolean" && generation)
                relayedThreadCapability = { enabled: metadata.threadCapability, generation, atMs: Date.now() };
            sessionId = next ? (metadata?.sessionId ?? retainedSessionId) : undefined;
            leaderProtocol =
                next && metadata?.leaderProtocol
                    ? {
                        ...metadata.leaderProtocol,
                        capabilities: [...metadata.leaderProtocol.capabilities],
                    }
                    : undefined;
            // Retain this exact mutation before callouts: reentry with equal data must not return a renewed scope.
            const lifetime = registrationLifetime;
            let lost = false;
            const retained = next && generation ? Object.freeze({ isCurrent() { lost ||= !registered || registrationLifetime !== lifetime; return !lost; } }) : undefined;
            if (availabilityChanged)
                options.onAvailabilityChanged?.();
            if (generation) {
                activeRecoveryEpoch = undefined;
                settleGenerationWaiters(generation);
            }
            options.onRegistrationChanged?.();
            return retained;
        },
    };
}
export function createTelegramBusFollowerRecoveryState() {
    return {
        epoch: 0,
        halted: false,
        recovering: false,
        retryId: null,
        nextRetryId: 0,
    };
}
/**
 * Pure follower-recovery lifecycle. An operator stop halts it and a connect resumes it, each in a new epoch: work
 * from the old epoch, a recovery still awaiting or a retry still armed, can no longer register or promote.
 */
export function transitionTelegramBusFollowerRecovery(state, event) {
    const cancelRetry = state.retryId === null
        ? []
        : [{ type: "cancelRetry", retryId: state.retryId }];
    const start = (from) => from.halted || from.recovering
        ? { state: from, effects: [] }
        : {
            state: { ...from, recovering: true },
            effects: [{ type: "runRecovery", epoch: from.epoch }],
        };
    switch (event.type) {
        case "recoverRequested":
            return start(state);
        case "recoverySettled":
            return event.epoch === state.epoch
                ? { state: { ...state, recovering: false }, effects: [] }
                : { state, effects: [] };
        case "retryRequested": {
            if (event.epoch !== state.epoch || state.halted)
                return { state, effects: [] };
            const retryId = state.nextRetryId + 1;
            return {
                state: { ...state, retryId, nextRetryId: retryId },
                effects: [...cancelRetry, { type: "armRetry", retryId }],
            };
        }
        case "retryFired":
            if (state.retryId !== event.retryId)
                return { state, effects: [] };
            return start({ ...state, retryId: null });
        case "halted":
        case "resumed":
            return {
                state: {
                    ...state,
                    epoch: state.epoch + 1,
                    halted: event.type === "halted",
                    recovering: false,
                    retryId: null,
                },
                effects: cancelRetry,
            };
    }
}
export function createTelegramBusFollowerHeartbeatRecoveryHandler(deps) {
    // Promotion stops registration internally and must keep retrying; only an operator stop or a confirmed
    // switch to classic mode halts recovery, so it never re-registers behind a disconnect.
    const promotionGraceMs = deps.promotionGraceMs ?? TELEGRAM_BUS_FOLLOWER_PROMOTION_GRACE_MS;
    const sleep = deps.sleep ??
        ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // A cancelled retry still fires through an injected scheduler; its id no longer matches and it does nothing.
    const scheduleRetry = deps.scheduleRetry ??
        ((retry, delayMs) => {
            const timer = setTimeout(retry, delayMs);
            timer.unref?.();
        });
    const retryRequests = new Map();
    let pendingRetry;
    let request;
    let running = Promise.resolve();
    const machine = Machine.createTelegramMachineRunner({
        initial: createTelegramBusFollowerRecoveryState(),
        transition: transitionTelegramBusFollowerRecovery,
        run(effect) {
            switch (effect.type) {
                case "runRecovery": {
                    const started = request;
                    running = runRecovery(started, effect.epoch).finally(() => machine.dispatch({ type: "recoverySettled", epoch: effect.epoch }));
                    return;
                }
                case "armRetry": {
                    const retryId = effect.retryId;
                    retryRequests.set(retryId, pendingRetry);
                    const fire = () => {
                        const carried = retryRequests.get(retryId);
                        if (!carried || machine.state.retryId !== retryId)
                            return;
                        const activeCtx = deps.getActiveContext
                            ? deps.getActiveContext()
                            : carried.ctx;
                        if (!activeCtx) {
                            scheduleRetry(fire, promotionGraceMs);
                            return;
                        }
                        retryRequests.delete(retryId);
                        void requestRecovery({ ...carried, ctx: activeCtx }, {
                            type: "retryFired",
                            retryId,
                        });
                    };
                    scheduleRetry(fire, promotionGraceMs);
                    return;
                }
                case "cancelRetry":
                    retryRequests.delete(effect.retryId);
                    return;
            }
        },
    });
    const requestRecovery = (next, event) => {
        const before = running;
        request = next;
        try {
            machine.dispatch(event);
        }
        finally {
            request = undefined;
        }
        return running === before ? Promise.resolve() : running;
    };
    const runRecovery = async ({ reason: error, ctx, binding: carriedBinding }, epoch) => {
        let promotionSession;
        const isCurrent = () => machine.state.epoch === epoch && !machine.state.halted && promotionSession?.() !== false;
        const scheduleRecovery = (reason, fallbackCtx, binding) => {
            pendingRetry = { reason, ctx: fallbackCtx, binding };
            try {
                machine.dispatch({ type: "retryRequested", epoch });
            }
            finally {
                pendingRetry = undefined;
            }
        };
        const safeUpdateStatus = (ctx) => {
            try {
                deps.updateStatus(ctx);
            }
            catch (error) {
                if (!isPiStaleContextError(error))
                    throw error;
                deps.recordRuntimeEvent("bus", error, {
                    phase: "follower-stale-context-status",
                });
            }
        };
        const clearRegisteredState = (ctx) => {
            deps.registrationState.setRegistered(false);
            safeUpdateStatus(ctx);
        };
        const tryRegisterWithLeader = async (ctx, leader, phase, binding) => {
            if (!isCurrent())
                return false;
            try {
                const restored = await deps
                    .getRegistrationRuntime()
                    .registerWithLeader(ctx, leader, binding?.target ? { target: binding.target } : undefined);
                // Registration owns its attempt cleanup; an obsolete recovery cannot stop the shared replacement runtime.
                if (!restored || !isCurrent())
                    return false;
                deps.setLifecyclePhase(undefined);
                safeUpdateStatus(ctx);
                deps.recordRuntimeEvent("bus", "Telegram follower registration restored", {
                    phase,
                });
                return true;
            }
            catch (error) {
                if (!isCurrent())
                    return false;
                clearRegisteredState(ctx);
                deps.recordRuntimeEvent("bus", error, { phase });
                return false;
            }
        };
        const snapshotBinding = () => ({
            target: deps.registrationState.getTarget(),
            slot: deps.registrationState.getSlot(),
            threadName: deps.registrationState.getThreadName(),
        });
        const promoteToLeader = async (reason, ctx, binding, election) => {
            if (!isCurrent())
                return;
            if (deps.getActiveContext) {
                // Pi hands every event and command a fresh context object, so a manually connected follower never holds
                // the stored session object. Promote through the live session context instead of rescheduling: heartbeat
                // failures re-request recovery faster than the retry grace, so a reschedule-only path never fires.
                const activeCtx = deps.getActiveContext();
                if (!activeCtx) {
                    scheduleRecovery(reason, ctx, binding);
                    return;
                }
                ctx = activeCtx;
            }
            promotionSession = deps.capturePromotionSession?.(ctx);
            if (!isCurrent())
                return;
            deps.setLifecyclePhase("electing");
            safeUpdateStatus(ctx);
            deps.recordRuntimeEvent("bus", reason, {
                phase: "follower-promotion-electing",
            });
            deps.getRegistrationRuntime().stop();
            deps.setLifecyclePhase("electing");
            safeUpdateStatus(ctx);
            deps.recordRuntimeEvent("bus", "Telegram follower attempting promotion", {
                phase: "follower-promotion-electing",
            });
            if (!isCurrent())
                return;
            const promoted = await deps.promoteToLeader(ctx, binding, election, isCurrent);
            if (!isCurrent())
                return;
            deps.setLifecyclePhase(undefined);
            safeUpdateStatus(ctx);
            deps.recordRuntimeEvent("bus", promoted
                ? "Telegram follower promotion completed"
                : "Telegram follower promotion lost election", {
                phase: promoted
                    ? "follower-promotion-complete"
                    : "follower-promotion-lost",
            });
            if (!promoted)
                scheduleRecovery(reason, ctx, binding);
        };
        const attemptPreferredPromotion = async (reason, ctx, binding, candidateState) => {
            const slot = binding.slot;
            const lowerEligibleSlot = slot
                ? deps.registrationState
                    .getEligibleElectionSlots()
                    .find((candidate) => candidate < slot)
                : undefined;
            if (lowerEligibleSlot) {
                deps.recordRuntimeEvent("bus", "Telegram follower deferring to a lower-slot election candidate", {
                    phase: "follower-promotion-slot-priority",
                    slot,
                    lowerEligibleSlot,
                });
                await sleep(promotionGraceMs);
                if (!isCurrent())
                    return;
                candidateState = deps.getLeaderState();
                if (candidateState.kind === "active-elsewhere") {
                    if (!(await tryRegisterWithLeader(ctx, candidateState.lock, "follower-register-preferred-successor", binding))) {
                        scheduleRecovery(reason, ctx, binding);
                    }
                    return;
                }
            }
            if (candidateState.kind !== "stale" && candidateState.kind !== "inactive")
                return;
            await promoteToLeader(reason, ctx, binding, {
                expectedOwner: candidateState.kind === "stale" ? candidateState.lock : undefined,
            });
        };
        // A leader that stalled past the heartbeat timeout but still holds this registration needs no new generation;
        // re-registering would invalidate every forward already in flight to the old one.
        const probedGeneration = deps.registrationState.getGeneration();
        if ((await deps.probeRegistration?.()) === true) {
            if (isCurrent())
                deps.recordRuntimeEvent("bus", "Telegram follower kept its registration: the leader answered after a missed heartbeat.", { phase: "follower-heartbeat-registration-kept" });
            return;
        }
        if (!isCurrent())
            return;
        // A replacement published while probing already superseded this failure.
        const generation = deps.registrationState.getGeneration();
        if (generation && generation !== probedGeneration)
            return;
        const initialBinding = carriedBinding ?? snapshotBinding();
        try {
            // Only the elected host can authenticate to a replacement Classic listener.
            // Its heartbeat recovery never competes for the election it already owns.
            if (deps.recoverWorkerHost) {
                promotionSession = deps.capturePromotionSession?.(ctx);
                if (!isCurrent())
                    return;
                const recovery = deps.recoverWorkerHost(ctx, deps.getRegistrationRuntime(), isCurrent);
                if (recovery === "activating")
                    return;
                if (recovery) {
                    deps.registrationState.beginRecovery();
                    const restored = await recovery;
                    if (!isCurrent())
                        return;
                    deps.setLifecyclePhase(undefined);
                    safeUpdateStatus(ctx);
                    if (!restored)
                        scheduleRecovery(error, ctx, initialBinding);
                    else
                        deps.recordRuntimeEvent("bus", "Telegram Worker host registration restored", {
                            phase: "worker-host-registration-restored",
                        });
                    return;
                }
            }
            deps.registrationState.beginRecovery();
            let threadModeDisabled = false;
            try {
                threadModeDisabled = (await deps.isThreadModeDisabled?.()) === true;
            }
            catch (stateError) {
                deps.recordRuntimeEvent("bus", stateError, {
                    phase: "follower-thread-mode-read",
                });
            }
            if (!isCurrent())
                return;
            if (threadModeDisabled) {
                machine.dispatch({ type: "halted" });
                deps.getRegistrationRuntime().stop();
                deps.setLifecyclePhase(undefined);
                safeUpdateStatus(ctx);
                deps.recordRuntimeEvent("bus", "Telegram follower went offline: Threaded Mode is off. Run /telegram-connect after turning it back on.", { phase: "follower-thread-mode-disabled" });
                return;
            }
            const state = deps.getLeaderState();
            if (state.kind === "active-elsewhere") {
                clearRegisteredState(ctx);
                if (await tryRegisterWithLeader(ctx, state.lock, "follower-register-restore", initialBinding)) {
                    return;
                }
                if (!isCurrent())
                    return;
                deps.setLifecyclePhase("electing");
                safeUpdateStatus(ctx);
                deps.recordRuntimeEvent("bus", "Telegram follower waiting for leader reload recovery", { phase: "follower-promotion-grace" });
                await sleep(promotionGraceMs);
                if (!isCurrent())
                    return;
                const graceState = deps.getLeaderState();
                if (graceState.kind === "active-elsewhere") {
                    if (await tryRegisterWithLeader(ctx, graceState.lock, "follower-register-restore-grace", initialBinding)) {
                        return;
                    }
                    const unresponsive = await deps.proveLeaderUnresponsive?.(graceState.lock);
                    if (!isCurrent())
                        return;
                    if (unresponsive) {
                        await promoteToLeader(error, ctx, initialBinding, {
                            expectedOwner: graceState.lock,
                            unresponsive: true,
                        });
                        return;
                    }
                    deps.setLifecyclePhase(undefined);
                    safeUpdateStatus(ctx);
                    deps.recordRuntimeEvent("bus", "Telegram follower promotion blocked by live leader lease", {
                        phase: "follower-promotion-live-owner",
                        leaderInstanceId: graceState.lock.instanceId,
                        leaderEpoch: graceState.lock.leaderEpoch,
                    });
                    scheduleRecovery(error, ctx, initialBinding);
                    return;
                }
                await attemptPreferredPromotion(error, ctx, initialBinding, graceState);
                return;
            }
            await attemptPreferredPromotion(error, ctx, initialBinding, state);
        }
        catch (promotionError) {
            if (!isCurrent())
                return;
            deps.setLifecyclePhase(undefined);
            safeUpdateStatus(ctx);
            if (isPiStaleContextError(promotionError)) {
                deps.recordRuntimeEvent("bus", promotionError, {
                    phase: "follower-heartbeat-stale-context",
                });
                return;
            }
            deps.recordRuntimeEvent("bus", promotionError, {
                phase: "follower-promotion-failed",
            });
            scheduleRecovery(promotionError, ctx, initialBinding);
        }
    };
    return Object.assign((error, ctx) => requestRecovery({ reason: error, ctx }, { type: "recoverRequested" }), {
        beginPromotion(ctx, binding) {
            // Supersede heartbeat retries only after winning the exact election. A failed
            // launch rejoins ordinary recovery, never a second manual takeover.
            machine.dispatch({ type: "resumed" });
            const epoch = machine.state.epoch;
            return () => {
                if (epoch !== machine.state.epoch || deps.registrationState.getTarget())
                    return;
                void requestRecovery({ ctx, binding, reason: new Error("Telegram leadership activation failed.") }, { type: "recoverRequested" }).catch(error => deps.recordRuntimeEvent("bus", error, { phase: "leadership-recovery" }));
            };
        },
        halt() {
            machine.dispatch({ type: "halted" });
        },
        resume() {
            machine.dispatch({ type: "resumed" });
        },
    });
}
export function createTelegramBusFollowerRegistrationRuntime(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const pidProvider = deps.getPid, getPid = pidProvider ?? (() => process.pid);
    const heartbeatMs = deps.heartbeatMs ?? 2_000;
    const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ??
        deps.timeoutMs ??
        TELEGRAM_BUS_FOLLOWER_HEARTBEAT_TIMEOUT_MS;
    const registrationTimeoutMs = deps.registrationTimeoutMs ?? deps.timeoutMs ?? 30000;
    const registrationRetryAttempts = deps.registrationRetryAttempts ??
        TELEGRAM_BUS_FOLLOWER_REGISTRATION_RETRY_ATTEMPTS;
    const registrationRetryDelayMs = deps.registrationRetryDelayMs ??
        TELEGRAM_BUS_FOLLOWER_REGISTRATION_RETRY_DELAY_MS;
    let heartbeatInterval;
    let heartbeatPromise;
    let heartbeatPromiseGeneration;
    let activeLeaderSocketPath;
    let activeAuthSecret;
    let activeRegistrationGeneration;
    let refreshInput;
    let registrationAttempt;
    let activeContext;
    let lastKnownTarget;
    let lastKnownSlot;
    let lastKnownThreadName;
    // A leader result is accepted only for the same endpoint and registration generation that issued the request.
    const isLeaderSessionCurrent = (socketPath, generation) => activeLeaderSocketPath === socketPath &&
        activeRegistrationGeneration === generation &&
        (!deps.registrationState ||
            deps.registrationState.getGeneration() === generation);
    const stopHeartbeat = () => {
        // A stopped heartbeat ends the current failure run, so a later run logs its own first failure.
        heartbeatFailureLog.reset();
        if (!heartbeatInterval)
            return;
        clearInterval(heartbeatInterval);
        heartbeatInterval = undefined;
    };
    const stop = () => {
        registrationAttempt = undefined;
        refreshInput = undefined;
        stopHeartbeat();
        activeAuthSecret = undefined;
        activeRegistrationGeneration = undefined;
        heartbeatPromise = undefined;
        heartbeatPromiseGeneration = undefined;
        deps.setActiveAuthSecret?.(undefined);
        deps.registrationState?.cancelRecovery();
        deps.registrationState?.setRegistered(false);
        lastKnownTarget = undefined;
        lastKnownSlot = undefined;
        lastKnownThreadName = undefined;
        activeContext = undefined;
        void Promise.resolve(deps.stopReceiving?.()).catch((error) => {
            try {
                deps.recordRuntimeEvent?.("bus", error, {
                    phase: "follower-receiver-stop",
                });
            }
            catch {
                // Stop diagnostics cannot create an unhandled Promise.
            }
        });
    };
    /** A sustained leader outage repeats one identical failure every interval; the port collapses the run. */
    const heartbeatFailureLog = deps.failureLog ?? {
        record(error) {
            try {
                deps.recordRuntimeEvent?.("bus", error, {
                    phase: "follower-heartbeat",
                });
            }
            catch {
                // Diagnostics cannot replace heartbeat recovery.
            }
            return true;
        },
        settled: () => undefined,
        reset: () => undefined,
    };
    const sendHeartbeat = async () => {
        const leaderSocketPath = activeLeaderSocketPath;
        const registrationGeneration = activeRegistrationGeneration;
        const heartbeatContext = activeContext;
        const heartbeatTarget = deps.registrationState?.getTarget();
        if (!leaderSocketPath || !registrationGeneration)
            return;
        const isCurrentHeartbeat = () => activeLeaderSocketPath === leaderSocketPath &&
            activeRegistrationGeneration === registrationGeneration &&
            activeContext === heartbeatContext;
        try {
            const response = await sendTelegramBusOperation(leaderSocketPath, heartbeatTimeoutMs, {
                kind: "follower.heartbeat",
                requestId: deps.createRequestId(),
                auth: activeAuthSecret,
                instanceId: deps.instanceId,
                registrationGeneration,
                sentAtMs: getNowMs(),
            });
            if (!isCurrentHeartbeat())
                return;
            if (response?.kind === "bus.ack" && response.ok) {
                heartbeatFailureLog.settled();
                const heartbeatResult = isRecord(response.result)
                    ? response.result
                    : undefined;
                const slots = Array.isArray(heartbeatResult?.eligibleElectionSlots)
                    ? heartbeatResult.eligibleElectionSlots.filter((slot) => typeof slot === "string")
                    : [];
                deps.registrationState?.setEligibleElectionSlots(slots);
                deps.registrationState?.setRelayedThreadCapability(typeof heartbeatResult?.threadCapability === "boolean"
                    ? heartbeatResult.threadCapability
                    : undefined, registrationGeneration);
                if (typeof heartbeatResult?.displayTitle === "string" &&
                    isDeepStrictEqual(deps.registrationState?.getTarget(), heartbeatTarget) &&
                    deps.registrationState?.setDisplayTitle(heartbeatResult.displayTitle, registrationGeneration) &&
                    heartbeatContext) {
                    try {
                        deps.onDisplayTitleChanged?.(heartbeatContext);
                    }
                    catch {
                        // Display refresh failure must not invalidate a successful heartbeat.
                    }
                }
            }
            if (response?.kind === "bus.ack" && !response.ok) {
                throw new Error(response.message ?? "Telegram bus follower heartbeat was rejected.");
            }
        }
        catch (error) {
            if (!isCurrentHeartbeat())
                return;
            heartbeatFailureLog.record(error);
            if (!heartbeatContext)
                return;
            try {
                await deps.onHeartbeatFailure?.(error, heartbeatContext);
            }
            catch (recoveryError) {
                try {
                    deps.recordRuntimeEvent?.("bus", recoveryError, {
                        phase: "follower-heartbeat-recovery",
                    });
                }
                catch {
                    // A diagnostic sink cannot create an unhandled interval rejection.
                }
            }
        }
    };
    const requestHeartbeat = () => {
        const generation = activeRegistrationGeneration;
        if (heartbeatPromise && heartbeatPromiseGeneration === generation) {
            return heartbeatPromise;
        }
        let tracked;
        tracked = sendHeartbeat().finally(() => {
            if (heartbeatPromise === tracked) {
                heartbeatPromise = undefined;
                heartbeatPromiseGeneration = undefined;
            }
        });
        heartbeatPromise = tracked;
        heartbeatPromiseGeneration = generation;
        return tracked;
    };
    const startHeartbeat = (socketPath) => {
        stopHeartbeat();
        activeLeaderSocketPath = socketPath;
        heartbeatInterval = setInterval(() => {
            void requestHeartbeat();
        }, heartbeatMs);
        heartbeatInterval.unref?.();
    };
    const probeRegistration = async () => {
        const leaderSocketPath = activeLeaderSocketPath;
        const registrationGeneration = activeRegistrationGeneration;
        const probeContext = activeContext;
        if (!leaderSocketPath || !registrationGeneration)
            return false;
        try {
            const response = await sendTelegramBusOperation(leaderSocketPath, TELEGRAM_BUS_FOLLOWER_REGISTRATION_PROBE_MS, {
                kind: "follower.heartbeat",
                requestId: deps.createRequestId(),
                auth: activeAuthSecret,
                instanceId: deps.instanceId,
                registrationGeneration,
                sentAtMs: getNowMs(),
            });
            if (activeLeaderSocketPath !== leaderSocketPath ||
                activeRegistrationGeneration !== registrationGeneration ||
                activeContext !== probeContext ||
                response?.kind !== "bus.ack" ||
                !response.ok)
                return false;
            heartbeatFailureLog.settled();
            return true;
        }
        catch {
            return false;
        }
    };
    const changeThreadName = async (target, threadName, assertAuthority) => {
        const action = threadName === undefined ? "reset" : "rename";
        assertAuthority?.();
        if (!activeLeaderSocketPath || !activeRegistrationGeneration) {
            throw new Error("Telegram follower is not registered with the leader.");
        }
        if (deps.registrationState &&
            !hasTelegramBusCapability(deps.registrationState.getLeaderProtocol(), TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME)) {
            throw new Error(`The active Telegram leader does not support Workspace Thread ${action}. Update or restart that Pi instance.`);
        }
        const expectedLeaderSocketPath = activeLeaderSocketPath;
        const expectedRegistrationGeneration = activeRegistrationGeneration;
        const expectedAuthSecret = activeAuthSecret;
        const state = deps.registrationState;
        const registration = state?.capturePublicationRegistration?.();
        const expectedTarget = { ...target };
        const recipient = activeContext && deps.captureNameRecipient?.(expectedTarget, activeContext);
        if (deps.captureNameRecipient && !recipient)
            throw new Error("Telegram Thread recipient is unavailable.");
        const assertCurrent = () => {
            assertAuthority?.();
            if (recipient)
                recipient();
            const currentTarget = state?.getTarget();
            if (!isLeaderSessionCurrent(expectedLeaderSocketPath, expectedRegistrationGeneration) ||
                activeAuthSecret !== expectedAuthSecret ||
                (state && (!registration?.isCurrent() || currentTarget?.chatId !== expectedTarget.chatId ||
                    currentTarget?.threadId !== expectedTarget.threadId)))
                throw new Error(`Telegram Workspace Thread ${action} lost its follower registration.`);
        };
        assertCurrent();
        const requestId = deps.createRequestId();
        const response = await sendTelegramBusOperation(expectedLeaderSocketPath, registrationTimeoutMs, {
            requestId,
            auth: expectedAuthSecret,
            instanceId: deps.instanceId,
            registrationGeneration: expectedRegistrationGeneration,
            target: expectedTarget,
            ...(threadName === undefined
                ? { kind: "follower.resetThreadName" }
                : { kind: "follower.renameThread", threadName }),
            sentAtMs: getNowMs(),
        }, assertAuthority ? assertCurrent : undefined);
        assertCurrent();
        if (response?.kind !== "bus.ack" || response.requestId !== requestId)
            throw new Error(`Telegram Workspace Thread ${action} was not acknowledged.`);
        if (!response.ok)
            throw new Error(response.message ?? `Telegram Workspace Thread ${action} was rejected.`);
        const acknowledgedName = isRecord(response.result) ? response.result.threadName : undefined;
        if (typeof acknowledgedName !== "string" || !acknowledgedName.trim())
            throw new Error(`Telegram Workspace Thread ${action} acknowledgement has no name.`);
        // The Worker may have committed even if the Pi caller has since lost its recipient.
        if (recipient)
            recipient({ manual: threadName === undefined ? undefined : acknowledgedName, title: acknowledgedName });
        assertCurrent();
        if (state && !state.setThreadName(acknowledgedName, expectedTarget, expectedRegistrationGeneration))
            throw new Error(`Telegram Workspace Thread ${action} lost its follower registration.`);
        lastKnownThreadName = acknowledgedName;
        return acknowledgedName;
    };
    return {
        probeRegistration,
        registerWithLeader: async (ctx, leader, options) => {
            const assertCaller = options?.assertAuthority, connectionSource = options?.connectionReadiness, startReceiving = deps.startReceiving;
            const remainingMs = connectionSource?.remainingMs, wait = connectionSource?.wait;
            const connectionReadiness = connectionSource ? { remainingMs: () => remainingMs.call(connectionSource), wait: () => wait.call(connectionSource) } : undefined;
            let connectionIssued = false;
            let callerLost = false, checkingCaller = false;
            const isCallerCurrent = () => {
                if (callerLost || checkingCaller) {
                    callerLost = true;
                    return false;
                }
                checkingCaller = true;
                try {
                    assertCaller?.();
                    if (!connectionIssued && connectionSource && (connectionSource.remainingMs !== remainingMs || connectionSource.wait !== wait))
                        callerLost = true;
                }
                catch {
                    callerLost = true;
                }
                finally {
                    checkingCaller = false;
                }
                return !callerLost;
            };
            if (!isCallerCurrent())
                return false;
            if (deps.isContextActive?.(ctx) === false)
                return false;
            const sessionGeneration = deps.getSessionGeneration?.();
            const sessionId = deps.getSessionId?.(ctx);
            const attempt = { ctx, sessionGeneration, sessionId };
            registrationAttempt = attempt;
            const isCurrentRequest = () => registrationAttempt === attempt &&
                deps.getSessionGeneration?.() === sessionGeneration &&
                deps.getSessionId?.(ctx) === sessionId &&
                deps.isContextActive?.(ctx) !== false && isCallerCurrent();
            const abandonOwnedRequest = async () => {
                if (registrationAttempt !== attempt)
                    return;
                registrationAttempt = undefined;
                stopHeartbeat();
                activeLeaderSocketPath = undefined;
                activeAuthSecret = undefined;
                activeRegistrationGeneration = undefined;
                activeContext = undefined;
                deps.registrationState?.setRegistered(false);
                deps.setActiveAuthSecret?.(undefined);
                await deps.stopReceiving?.();
            };
            // Failed registration releases its leader session but keeps the attempt owner for caller-visible errors.
            const failRegistration = async (clearGeneration = false) => {
                stopHeartbeat();
                activeLeaderSocketPath = undefined;
                activeAuthSecret = undefined;
                if (clearGeneration)
                    activeRegistrationGeneration = undefined;
                deps.registrationState?.setRegistered(false);
                deps.setActiveAuthSecret?.(undefined);
                await deps.stopReceiving?.();
            };
            const expireRegistration = async () => {
                try {
                    await failRegistration();
                }
                catch (cleanupError) {
                    try {
                        deps.recordRuntimeEvent?.("bus", cleanupError, { phase: "follower-register-readiness-cleanup" });
                    }
                    catch { /* Keep protective expiry even if diagnostics fail. */ }
                }
                throw new TelegramFollowerReadinessExpiredError();
            };
            // A fresh handoff belongs to this same process, so a replaced session reuses its Thread: the tab keeps
            // one identity and only its owner rotates. Explicit options still override the preserved target.
            const pendingHandoff = getTelegramFollowerSessionHandoff();
            const pendingHandoffOptions = isTelegramFollowerSessionHandoffFresh(pendingHandoff) && pendingHandoff.profileName === deps.getActiveProfileName?.()
                ? {
                    target: pendingHandoff.target,
                    previousInstanceId: pendingHandoff.instanceId,
                }
                : undefined;
            const registrationOptions = options ? { ...pendingHandoffOptions, ...options } : pendingHandoffOptions;
            const leaderSocketPath = resolveTelegramFollowerLeaderEndpoint(leader, deps.getLeaderSocketPath) ?? getTelegramBusSocketPath();
            const assertReceiving = () => {
                if (deps.startReceiving !== startReceiving)
                    callerLost = true;
                if (!isCurrentRequest())
                    throw new TelegramFollowerRegistrationCancelledError();
                if (connectionReadiness) {
                    const remaining = connectionReadiness.remainingMs();
                    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 2_147_483_647)
                        throw new TelegramFollowerReadinessExpiredError();
                }
                if (!isCurrentRequest())
                    throw new TelegramFollowerRegistrationCancelledError();
            };
            if (!isCurrentRequest()) {
                await abandonOwnedRequest();
                return false;
            }
            try {
                assertReceiving();
                await startReceiving?.call(deps, assertReceiving);
                assertReceiving();
            }
            catch (error) {
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                if (error instanceof TelegramFollowerReadinessExpiredError)
                    return await expireRegistration();
                await failRegistration();
                throw error;
            }
            if (!isCurrentRequest()) {
                await abandonOwnedRequest();
                return false;
            }
            activeAuthSecret = deps.getLeaderAuthSecret
                ? deps.getLeaderAuthSecret(leader)
                : leader?.busSecret;
            deps.setActiveAuthSecret?.(activeAuthSecret);
            const registrationGeneration = deps.createRequestId();
            const profileKey = deps.getProfileKey?.(ctx) ?? (ctx.cwd ? `cwd:${ctx.cwd}` : undefined);
            const localProtocol = structuredClone(deps.protocolIdentity);
            const explicitRecovery = registrationOptions?.recoverConnection === true &&
                registrationOptions.restoreWorkspace !== true;
            const demandNewConnection = explicitRecovery &&
                hasTelegramBusLiveConnectionEvictionCapability(localProtocol);
            const registrationEnvelope = {
                kind: registrationOptions?.restoreWorkspace
                    ? "follower.restoreWorkspace"
                    : "follower.register",
                requestId: registrationGeneration,
                auth: activeAuthSecret,
                ...(explicitRecovery ? { recoverConnection: true } : {}),
                ...(demandNewConnection ? { demandNewConnection: true } : {}),
                registration: {
                    instanceId: deps.instanceId,
                    ...(registrationOptions?.previousInstanceId
                        ? { previousInstanceId: registrationOptions.previousInstanceId }
                        : {}),
                    profileKey,
                    threadName: deps.registrationState?.getThreadName() ??
                        lastKnownThreadName ??
                        deps.getThreadName?.(ctx) ??
                        (ctx.cwd ? basename(ctx.cwd) : undefined),
                    ...(!options?.resolveHostTarget && (deps.registrationState?.getSlot() ?? lastKnownSlot)
                        ? { slot: deps.registrationState?.getSlot() ?? lastKnownSlot }
                        : {}),
                    cwd: ctx.cwd,
                    sessionId,
                    pid: getPid(),
                    processBirthId: deps.getProcessBirthId?.(),
                    sessionGeneration,
                    target: options?.resolveHostTarget ? undefined :
                        registrationOptions?.target ??
                            deps.registrationState?.getTarget() ??
                            lastKnownTarget,
                    busSocketPath: deps.getFollowerBusSocketPath?.() ?? deps.followerBusSocketPath,
                    registrationGeneration,
                    protocol: localProtocol,
                    connectedAtMs: getNowMs(),
                },
            };
            let response;
            let prepareInput;
            const assertAuthority = () => {
                if (!isCurrentRequest())
                    throw new Error("Telegram follower registration authority changed.");
            };
            try {
                if (demandNewConnection) {
                    // Older peers can drop the marker and still provision. Confirm support on the
                    // captured endpoint/auth before issuing the first effectful registration.
                    const requestId = `demand-probe:${registrationGeneration}`;
                    let probe;
                    for (;;) {
                        assertReceiving();
                        const timeoutMs = Math.min(registrationTimeoutMs, connectionReadiness?.remainingMs() ?? Infinity);
                        let probeIssued = false;
                        try {
                            probe = await sendTelegramBusLocalEnvelope({
                                socketPath: leaderSocketPath,
                                timeoutMs,
                                envelope: { kind: "bus.probe", requestId, auth: registrationEnvelope.auth },
                                assertAuthority: assertReceiving,
                                onRequestIssued() { probeIssued = true; },
                            });
                        }
                        catch (error) {
                            assertReceiving();
                            const failure = classifyTelegramBusTransportError(error);
                            if (!connectionReadiness || probeIssued || failure.syscall !== "connect" || !failure.retryable)
                                throw error;
                            if (!(await connectionReadiness.wait()))
                                throw new TelegramFollowerReadinessExpiredError();
                            continue;
                        }
                        assertReceiving();
                        break;
                    }
                    if (probe?.kind === "bus.ack" && probe.requestId === requestId && !probe.ok &&
                        probe.error?.code === "classic-only" && getTelegramBusRegistrationCompatibility({ local: localProtocol, remote: probe.protocol }).compatible) {
                        throw new TelegramClassicOnlyError();
                    }
                    if (probe?.kind !== "bus.ack" || probe.requestId !== requestId || !probe.ok ||
                        !supportsTelegramBusLiveConnectionEviction(localProtocol, probe.protocol)) {
                        throw new Error("Incompatible Telegram bus leader protocol: explicit connection demand is unsupported.");
                    }
                }
                prepareInput = deps.captureInputPreparation?.(leaderSocketPath, registrationEnvelope.auth, profileKey);
                // The leader may replace this registration before its ACK reaches us.
                // Retire the old lifetime before issuance, never on a read-only probe.
                assertAuthority();
                if (deps.registrationState?.isRegistered()) {
                    stopHeartbeat();
                    activeRegistrationGeneration = undefined;
                    deps.registrationState.setRegistered(false);
                    assertAuthority();
                }
                response = await sendTelegramBusLocalEnvelope({
                    socketPath: leaderSocketPath,
                    timeoutMs: registrationTimeoutMs,
                    envelope: registrationEnvelope,
                    ...(connectionReadiness ? { connectionReadiness, onRequestIssued() { connectionIssued = true; } } : {}),
                    assertAuthority,
                    retry: getTelegramBusTransportRetryPolicy({
                        endpoint: leaderSocketPath,
                        operation: "registration",
                        overrides: {
                            attempts: registrationRetryAttempts,
                            delayMs: registrationRetryDelayMs,
                        },
                    }),
                    recordTransportEvent(phase, details) {
                        deps.recordRuntimeEvent?.("bus", `Telegram bus ${phase}`, {
                            phase: `follower-register-${phase}`,
                            ...details,
                        });
                    },
                });
            }
            catch (error) {
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                if (error instanceof TelegramBusConnectionReadinessExpiredError || error instanceof TelegramFollowerReadinessExpiredError)
                    return await expireRegistration();
                await failRegistration();
                throw error;
            }
            if (!isCurrentRequest()) {
                await abandonOwnedRequest();
                return false;
            }
            // Correlate the original bootstrap before protocol/error interpretation or publishing readiness.
            if (response?.kind !== "bus.ack" || response.requestId !== registrationGeneration) {
                await failRegistration();
                throw new Error("Telegram follower registration acknowledgement is unconfirmed.");
            }
            const compatibility = getTelegramBusRegistrationCompatibility({
                local: localProtocol,
                remote: response.protocol,
            });
            // An identity-less error ACK is a rejection/transport failure, not evidence of an incompatible leader.
            const unidentifiedRejection = response?.kind === "bus.ack" &&
                !response.ok &&
                response.protocol === undefined;
            if (!compatibility.compatible && !unidentifiedRejection) {
                await failRegistration();
                throw new Error(`Incompatible Telegram bus leader protocol: ${compatibility.reason}.`);
            }
            if (response?.kind === "bus.ack" && !response.ok) {
                await failRegistration();
                if (registrationOptions?.restoreWorkspace &&
                    response.error?.code === "workspace-binding-unavailable") {
                    deps.recordRuntimeEvent?.("bus", "Telegram follower auto-connect refused by leader: Workspace binding unavailable.", {
                        phase: "follower-auto-connect-skip",
                        reason: "leader-binding-unavailable",
                    });
                    return false;
                }
                const status = response.error?.status;
                try {
                    deps.recordRuntimeEvent?.("bus", response.message ?? "Telegram leader rejected follower registration.", {
                        phase: "follower-register-rejected", source: "leader", reason: response.error?.code ?? "leader-rejected",
                        ...(status !== undefined ? { status } : {}),
                    });
                }
                catch { /* Diagnostics cannot replace the original correlated leader rejection. */ }
                const rejection = new Error(response.message ??
                    "Telegram bus follower registration was rejected.");
                if (status !== undefined)
                    rejection.status = status;
                throw rejection;
            }
            if (response?.kind === "bus.ack" && response.ok) {
                if (demandNewConnection && !supportsTelegramBusLiveConnectionEviction(localProtocol, response.protocol)) {
                    await failRegistration();
                    throw new Error("Incompatible Telegram bus leader protocol: explicit connection demand is unsupported.");
                }
                const registrationResult = parseRegistrationResult(response.result);
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                deps.registrationState?.setRegistered(true, registrationResult.target, {
                    ...registrationResult,
                    generation: registrationGeneration,
                    sessionId,
                    ...(response.protocol ? { leaderProtocol: response.protocol } : {}),
                });
                lastKnownTarget = registrationResult.target;
                lastKnownSlot = registrationResult.slot;
                lastKnownThreadName = registrationResult.threadName;
                activeLeaderSocketPath = leaderSocketPath;
                activeRegistrationGeneration = registrationGeneration;
                activeContext = ctx;
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                try {
                    prepareInput?.();
                    // Same-session refresh keeps the ACK, not the old generation's journal ports.
                    const publication = deps.registrationState?.capturePublicationRegistration?.();
                    let preparedGeneration = sessionGeneration;
                    refreshInput = prepareInput && publication ? (next) => {
                        const generation = deps.getSessionGeneration?.();
                        if (generation === preparedGeneration || !publication.isCurrent() || !sessionId ||
                            deps.getSessionId?.(next) !== sessionId || deps.isContextActive?.(next) === false)
                            return;
                        prepareInput();
                        preparedGeneration = generation;
                    } : undefined;
                    await deps.onRegistered?.(ctx);
                }
                catch (error) {
                    if (!isCurrentRequest()) {
                        await abandonOwnedRequest();
                        return false;
                    }
                    await failRegistration(true);
                    throw error;
                }
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                await requestHeartbeat();
                if (!isCurrentRequest()) {
                    await abandonOwnedRequest();
                    return false;
                }
                startHeartbeat(leaderSocketPath);
                if (pendingHandoffOptions &&
                    getTelegramFollowerSessionHandoff()?.instanceId ===
                        pendingHandoffOptions.previousInstanceId) {
                    setTelegramFollowerSessionHandoff(undefined);
                }
                return true;
            }
            await failRegistration();
            return false;
        },
        setContext(ctx) {
            // Pi hands every event a fresh context object. Only a replaced session drops an in-flight attempt.
            if (registrationAttempt &&
                (registrationAttempt.sessionGeneration !==
                    deps.getSessionGeneration?.() ||
                    registrationAttempt.sessionId !== deps.getSessionId?.(ctx)))
                registrationAttempt = undefined;
            refreshInput?.(ctx);
            activeContext = ctx;
        },
        async setThreadDisplayMode(mode) {
            const socketPath = activeLeaderSocketPath;
            const generation = activeRegistrationGeneration;
            const auth = activeAuthSecret;
            if (!socketPath ||
                !generation ||
                !deps.registrationState?.isRegistered()) {
                throw new Error("Telegram follower is not registered with the leader.");
            }
            const requiredCapability = getTelegramBusDisplayModeCapability(mode);
            if (!hasTelegramBusCapability(deps.protocolIdentity, requiredCapability) ||
                !hasTelegramBusCapability(deps.registrationState.getLeaderProtocol(), requiredCapability)) {
                throw new Error("The Telegram peers do not support this Thread display setting. Update or restart both instances.");
            }
            const requestId = deps.createRequestId();
            const response = await sendTelegramBusLocalEnvelope({
                socketPath,
                timeoutMs: registrationTimeoutMs,
                envelope: {
                    kind: "follower.setThreadDisplayMode",
                    requestId,
                    auth,
                    instanceId: deps.instanceId,
                    registrationGeneration: generation,
                    mode,
                },
            });
            if (activeLeaderSocketPath !== socketPath ||
                activeRegistrationGeneration !== generation ||
                activeAuthSecret !== auth ||
                deps.registrationState.getGeneration() !== generation) {
                throw new Error("Telegram Thread display setting completed for a stale registration.");
            }
            if (response?.kind !== "bus.ack" ||
                !response.ok ||
                response.requestId !== requestId ||
                !isRecord(response.result) ||
                response.result.mode !== mode) {
                throw new Error(response?.kind === "bus.ack"
                    ? (response.message ??
                        "Telegram Thread display setting was rejected.")
                    : "Telegram Thread display setting was not acknowledged.");
            }
        },
        renameThread: changeThreadName,
        resetThreadName: (target, assertAuthority) => changeThreadName(target, undefined, assertAuthority),
        async requestSessionReplacement(operation, intent) {
            if (!activeLeaderSocketPath || !activeRegistrationGeneration) {
                throw new Error("Telegram follower is not registered with the leader.");
            }
            if (!hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT) ||
                !hasTelegramBusCapability(deps.registrationState?.getLeaderProtocol(), TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT)) {
                throw new Error("The active Telegram leader does not support follower session replacement. Update or restart that Pi instance.");
            }
            const expectedLeaderSocketPath = activeLeaderSocketPath;
            const expectedRegistrationGeneration = activeRegistrationGeneration;
            const expectedAuthSecret = activeAuthSecret;
            const assertCurrent = () => {
                if (!isLeaderSessionCurrent(expectedLeaderSocketPath, expectedRegistrationGeneration) ||
                    activeAuthSecret !== expectedAuthSecret)
                    throw new Error("Telegram session replacement registration changed.");
            };
            let issued = false;
            const request = async (phase) => {
                const requestId = deps.createRequestId();
                const response = await sendTelegramBusOperation(expectedLeaderSocketPath, registrationTimeoutMs, {
                    kind: phase === "publish" ? "follower.publishSessionReplacement"
                        : phase === "cancel" ? "follower.cancelSessionReplacement" : "follower.settleSessionReplacement",
                    requestId, auth: expectedAuthSecret, instanceId: deps.instanceId,
                    registrationGeneration: expectedRegistrationGeneration, intent, sentAtMs: getNowMs(),
                }, assertCurrent, () => { issued = true; });
                assertCurrent();
                if (response?.kind !== "bus.ack" || response.requestId !== requestId || !response.ok ||
                    !isRecord(response.result) || response.result.committed !== true)
                    throw new Error(response?.kind === "bus.ack"
                        ? (response.message ?? "Telegram session replacement was rejected.")
                        : "Telegram session replacement was not acknowledged.");
                return true;
            };
            try {
                return await request(operation);
            }
            catch (error) {
                // Publication can commit before the ACK is lost. Pi has not called newSession yet.
                // Withdraw only this intent on the same connection; never repeat a claim or cancellation.
                if (operation === "publish" && issued) {
                    try {
                        await request("cancel");
                    }
                    catch (withdrawal) {
                        throw new AggregateError([error, withdrawal], "Telegram replacement publication and withdrawal are unconfirmed.");
                    }
                }
                throw error;
            }
        },
        async disconnectFromLeader() {
            if (!activeLeaderSocketPath || !activeRegistrationGeneration) {
                return false;
            }
            const response = await sendTelegramBusOperation(activeLeaderSocketPath, registrationTimeoutMs, {
                kind: "follower.disconnect",
                requestId: deps.createRequestId(),
                auth: activeAuthSecret,
                instanceId: deps.instanceId,
                registrationGeneration: activeRegistrationGeneration,
                sentAtMs: getNowMs(),
            });
            if (response?.kind === "bus.ack" && response.ok)
                return true;
            throw new Error(response?.kind === "bus.ack"
                ? (response.message ?? "Telegram follower disconnect was rejected.")
                : "Telegram follower disconnect was not acknowledged.");
        },
        stop,
    };
}
const TELEGRAM_FOLLOWER_START_SOURCE_FIELD = "pi_telegram_follower_start_source";
const TELEGRAM_FOLLOWER_FORWARD_BATCH_POSITION_FIELD = "pi_telegram_forward_comment_batch_position";
/** One authenticated local operation request with the shared operation retry policy; no replay semantics. */
function sendTelegramBusOperation(socketPath, timeoutMs, envelope, assertAuthority, onRequestIssued) {
    return sendTelegramBusLocalEnvelope({
        socketPath,
        timeoutMs,
        envelope,
        assertAuthority,
        onRequestIssued,
        retry: assertAuthority || onRequestIssued ? { attempts: 1, delayMs: 0 } : getTelegramBusTransportRetryPolicy({
            endpoint: socketPath,
            operation: "operation",
        }),
    });
}
export function prepareTelegramBusFollowerJournaledUpdateForExecution(update, prepareForwardedMessage) {
    const position = update[TELEGRAM_FOLLOWER_FORWARD_BATCH_POSITION_FIELD];
    const source = update[TELEGRAM_FOLLOWER_START_SOURCE_FIELD];
    if (isRecord(update.message) &&
        (TELEGRAM_REROUTED_FILE_FIELD in update.message || TELEGRAM_FOLLOWER_ALBUM_FIELD in update.message)) {
        const { [TELEGRAM_REROUTED_FILE_FIELD]: file, [TELEGRAM_FOLLOWER_ALBUM_FIELD]: ids, ...message } = update.message;
        if (position !== undefined || source !== undefined || "text" in message || "rich_message" in message ||
            (file !== undefined && (file !== true || ids !== undefined || "media_group_id" in message)))
            throw new Error("Conflicting Telegram rerouted media metadata.");
        return { ...update, message: file ? bindTelegramReroutedFile(message) : bindTelegramForwardedAlbum(message, ids) };
    }
    if (update.message !== undefined &&
        (position === "comment" || position === "forward")) {
        prepareForwardedMessage(update.message, position);
    }
    if (position === undefined && isRecord(source) &&
        typeof source.sessionId === "string" && source.sessionId &&
        typeof source.journalBindingKey === "string" && source.journalBindingKey &&
        typeof source.registrationGeneration === "string" && source.registrationGeneration &&
        typeof source.chatId === "number" && Number.isSafeInteger(source.chatId) && source.chatId > 0 &&
        typeof source.threadId === "number" &&
        typeof source.recipientThreadId === "number" && Number.isSafeInteger(source.recipientThreadId) && source.recipientThreadId > 0 &&
        typeof source.updateId === "number" && Number.isSafeInteger(source.updateId) &&
        source.updateId === update.update_id && Object.keys(update).length === 3) {
        const proof = { sessionId: source.sessionId, journalBindingKey: source.journalBindingKey,
            registrationGeneration: source.registrationGeneration, chatId: source.chatId,
            threadId: source.threadId, recipientThreadId: source.recipientThreadId, updateId: source.updateId };
        if (isTelegramFollowerStartCarrier(update.message, proof))
            bindTelegramFollowerStartSource(update.message, proof);
    }
    if (position === undefined && source === undefined)
        return update;
    const prepared = { ...update };
    delete prepared[TELEGRAM_FOLLOWER_FORWARD_BATCH_POSITION_FIELD];
    delete prepared[TELEGRAM_FOLLOWER_START_SOURCE_FIELD];
    return prepared;
}
/** Copy the captured command target for the native owner; ordinary input supplies no target constraint. */
function copyLiveRebindCommandTarget(saved) {
    return saved.selectedCommand
        ? { expectedTarget: { ...saved.selectedCommand.target } }
        : {};
}
/** Exact operation/recipient/source agreement between a retained save and a later request; identity only, never currency. */
function matchesLiveRebindCarrier(saved, envelope) {
    return (saved.operationId === envelope.operationId &&
        saved.recipient.instanceId === envelope.recipientInstanceId &&
        saved.recipient.sessionId === envelope.recipientSessionId &&
        saved.recipient.generation === envelope.recipientRegistrationGeneration &&
        saved.recipient.bindingKey === envelope.recipientBindingKey &&
        isDeepStrictEqual(saved.sourceUpdateIds, [...envelope.sourceUpdateIds].sort((a, b) => a - b)));
}
/** Exact branch agreement: a command record requires its saved proof; ordinary input refuses any proof. */
function matchesLiveRebindBranch(saved, status, envelope) {
    return (isDeepStrictEqual(saved.selectedCommand, envelope.selectedCommand) &&
        (status
            ? isDeepStrictEqual(saved.preparedSource, envelope.preparedSource)
            : envelope.preparedSource === undefined));
}
/** One current warm preparation, not a prompt queue or restart recovery record. */
export function createTelegramBusFollowerLiveRebindRuntime(deps) {
    let retained;
    const runtime = {
        async save(envelope, ctx, isCurrent, isAppendAuthorityCurrent) {
            const captured = structuredClone(envelope), selectedCommand = captured.selectedCommand;
            const heldMarker = selectedCommand, getCommandOwner = heldMarker ? deps.getCommandOwner : undefined, applyOwner = deps.applyTarget;
            if (heldMarker !== undefined &&
                (!getCommandOwner || !applyOwner || captured.updates.length !== 1))
                throw new Error("Selected command native consumption is unavailable.");
            const admission = deps.getAdmission(ctx), prepareInput = admission?.prepareLiveInput;
            let status = retained?.operationId === captured.operationId
                ? retained.status
                : undefined;
            const current = () => isCurrent() &&
                deps.getAdmission(ctx) === admission &&
                admission?.getJournalBindingKey() === captured.recipientBindingKey &&
                admission?.prepareLiveInput === prepareInput &&
                (!heldMarker ||
                    (deps.getCommandOwner === getCommandOwner &&
                        deps.applyTarget === applyOwner &&
                        !!status?.current()));
            // The original target authorizes pinning the selected original, not later apply/settlement on the replacement target.
            const saveCurrent = () => current() && (isAppendAuthorityCurrent?.() ?? true);
            if (retained?.status &&
                retained.operationId !== captured.operationId &&
                retained.outcome?.status === "released" &&
                (retained.status.result !== "completed" ||
                    !retained.status.ports?.inspectCompletion.call(retained.status.plan)))
                throw new Error("Released held command is unconfirmed; no carrier replacement.");
            if (heldMarker && !status) {
                const { recipientInstanceId, recipientRegistrationGeneration, recipientSessionId, recipientBindingKey, operationId, updates, } = captured;
                const owner = getCommandOwner(structuredClone({
                    recipientInstanceId,
                    recipientRegistrationGeneration,
                    recipientSessionId,
                    recipientBindingKey,
                    operationId,
                    updates,
                    selectedCommand,
                }), ctx);
                if (!owner ||
                    typeof owner.isCurrent !== "function" ||
                    typeof owner.prepare !== "function" ||
                    typeof owner.assertRecipientCurrent !== "function")
                    throw new Error("Selected command preparation owner is unavailable.");
                const ports = {
                    isCurrent: owner.isCurrent,
                    prepare: owner.prepare,
                    assertRecipientCurrent: owner.assertRecipientCurrent,
                    assertRecipientCurrentBounded: owner.assertRecipientCurrentBounded,
                };
                status = {
                    owner,
                    current: () => Object.entries(ports).every(([key, value]) => Reflect.get(owner, key) === value) &&
                        (!status?.plan ||
                            Object.entries(status.ports).every(([key, value]) => Reflect.get(status.plan, key) === value)) &&
                        ports.isCurrent.call(owner),
                    prepare: ports.prepare,
                    recipient: ports.assertRecipientCurrent,
                    boundedRecipient: ports.assertRecipientCurrentBounded,
                };
            }
            if (!admission?.prepareLiveInput || !saveCurrent())
                throw new Error("Live-rebind recipient admission is unavailable.");
            const digest = createHash("sha256")
                .update(JSON.stringify(captured.updates))
                .digest("hex");
            if (retained?.status && !retained.current())
                throw new Error("Prepared command authority changed; no replacement adoption.");
            if (retained &&
                (!retained.current() ||
                    (retained.operationId !== envelope.operationId &&
                        (retained.outcome?.status === "released" ||
                            retained.outcome?.status === "discarded"))))
                retained = undefined;
            if (heldMarker &&
                retained &&
                (retained.ctx !== ctx ||
                    retained.observation.recipient.instanceId !==
                        captured.recipientInstanceId ||
                    retained.observation.recipient.sessionId !==
                        captured.recipientSessionId ||
                    retained.observation.recipient.generation !==
                        captured.recipientRegistrationGeneration ||
                    retained.observation.recipient.bindingKey !==
                        captured.recipientBindingKey))
                throw new Error("Selected command saved recipient changed.");
            if (retained &&
                (retained.operationId !== captured.operationId ||
                    retained.digest !== digest ||
                    !isDeepStrictEqual(retained.observation.selectedCommand, selectedCommand)))
                throw new Error("Another live-rebind input or branch is already prepared.");
            if (!retained) {
                const held = admission.prepareLiveInput(ctx, captured.updates.map((update) => update.update_id), current, captured.updates, heldMarker?.target);
                if (!held)
                    throw new Error("Live-rebind recipient input cannot be prepared.");
                if (heldMarker && !held.canPrepareStatusConsumption?.()) {
                    held.cancelEmpty();
                    throw new Error("Selected command native consumption is unavailable.");
                }
                retained = {
                    operationId: captured.operationId,
                    digest,
                    current,
                    held,
                    ctx,
                    ...(status ? { status } : {}),
                    observation: {
                        operationId: captured.operationId,
                        recipient: {
                            instanceId: captured.recipientInstanceId,
                            sessionId: captured.recipientSessionId,
                            generation: captured.recipientRegistrationGeneration,
                            bindingKey: captured.recipientBindingKey,
                        },
                        sourceUpdateIds: [...held.sourceUpdateIds].sort((a, b) => a - b),
                        ...(selectedCommand
                            ? { selectedCommand: structuredClone(selectedCommand) }
                            : {}),
                        status: "saved",
                    },
                };
            }
            if (!saveCurrent() || !retained.held.confirmSaved() || !saveCurrent())
                throw new Error("Live-rebind recipient save is unconfirmed.");
            if (status && !status.plan) {
                if (status.attempted)
                    throw new Error("Selected command preparation is unconfirmed; no replay.");
                status.attempted = true;
                const record = retained, readiness = record.held.prepareSourceCompletion?.();
                const sourceCurrent = () => retained === record && record.current() && record.held.isOwnerCurrent();
                const assertSourceCurrent = () => {
                    if (!sourceCurrent())
                        throw new Error("Selected command source owner changed.");
                };
                const { boundedRecipient, owner } = status;
                const releasedCurrent = () => sourceCurrent() && record.outcome?.status === "released";
                const plan = readiness &&
                    status.prepare.call(status.owner, readiness, ctx, {
                        target: { ...heldMarker.target },
                        assertSourceCurrent,
                        assertRecipientCurrent: status.recipient,
                        ...(boundedRecipient && {
                            assertBeforeExecution: () => boundedRecipient.call(owner, releasedCurrent),
                        }),
                    });
                if (!plan ||
                    !current() ||
                    !record.held.confirmSaved() ||
                    !isDeepStrictEqual(plan.source, readiness.snapshot.source) ||
                    [plan.bindCarrier, plan.execute, plan.inspectCompletion].some((port) => typeof port !== "function"))
                    throw new Error("Selected command plan is unavailable.");
                status.plan = plan;
                status.ports = {
                    bindCarrier: plan.bindCarrier,
                    execute: plan.execute,
                    inspectCompletion: plan.inspectCompletion,
                };
                const continuation = {
                    source: plan.source,
                    assertCurrent(isCurrent) {
                        assertSourceCurrent();
                        if (record.outcome?.status !== "released")
                            throw new Error("Selected command has no confirmed peer release.");
                        if (boundedRecipient)
                            return boundedRecipient.call(owner, () => isCurrent() && releasedCurrent());
                        status.recipient.call(status.owner);
                    },
                    bindCarrier: status.ports.bindCarrier.bind(plan),
                    async execute() {
                        status.result = "unknown";
                        const completed = await status.ports.execute.call(plan);
                        if (completed && record.current() && record.held.isOwnerCurrent())
                            status.result = "completed";
                        return completed;
                    },
                };
                if (!record.held.prepareStatusConsumption?.(continuation) ||
                    !current()) {
                    delete status.plan;
                    delete status.ports;
                    throw new Error("Selected command consumption is unconfirmed.");
                }
                record.observation.preparedSource = { ...plan.source };
            }
            return structuredClone(retained.observation);
        },
        async apply(envelope, ctx, isCurrent) {
            const record = retained;
            if (envelope.selectedCommand !== undefined && !record?.status?.plan)
                throw new Error("Selected command native consumption is unavailable.");
            const current = () => retained === record &&
                !!record &&
                record.ctx === ctx &&
                record.current() &&
                isCurrent() &&
                record.held.isCurrent() &&
                matchesLiveRebindBranch(record.observation, !!record.status, envelope);
            if (!record ||
                !current() ||
                !record.held.confirmSaved() ||
                !deps.applyTarget ||
                record.applying ||
                record.settling ||
                !matchesLiveRebindCarrier(record.observation, envelope))
                throw new Error("Live-rebind apply has no exact current saved carrier.");
            const mode = envelope.mode === "apply" && !record.applyIssued ? "apply" : "inspect";
            if (mode === "apply")
                record.applyIssued = true;
            record.applying = true;
            try {
                const observation = await deps.applyTarget({
                    operationId: record.operationId,
                    registrationGeneration: envelope.recipientRegistrationGeneration,
                    mode,
                    liveRebind: {
                        sourceUpdateIds: record.observation.sourceUpdateIds,
                        isCurrent: current,
                        ...copyLiveRebindCommandTarget(record.observation),
                    },
                }, ctx);
                if (!current() ||
                    !record.held.confirmSaved() ||
                    observation.operationId !== record.operationId ||
                    observation.recipient.instanceId !== envelope.recipientInstanceId ||
                    observation.recipient.sessionId !== envelope.recipientSessionId ||
                    observation.recipient.generation !==
                        envelope.recipientRegistrationGeneration)
                    throw new Error("Live-rebind apply observation changed.");
                return {
                    ...structuredClone(record.observation),
                    target: { ...observation.target },
                    slot: observation.slot,
                    status: observation.ready ? "applied" : "saved",
                };
            }
            finally {
                delete record.applying;
            }
        },
        async settle(envelope, ctx, isCurrent) {
            if (envelope.mode === "observe-command")
                return inspectCommandCompletion(envelope, ctx, isCurrent);
            const record = retained, status = record?.status, plan = status?.plan;
            if (envelope.selectedCommand !== undefined && !plan)
                throw new Error("Selected command native consumption is unavailable.");
            // Only the marked read-only held work sample may outlive the source worker, through the captured recipient owner.
            const commandWork = envelope.mode === "observe" && envelope.selectedCommand !== undefined;
            const recipientCurrent = () => {
                if (record?.status !== status ||
                    status?.plan !== plan ||
                    !status?.current())
                    return false;
                try {
                    status.recipient.call(status.owner, "inspect");
                    return true;
                }
                catch {
                    return false;
                }
            };
            const current = () => retained === record &&
                !!record &&
                record.ctx === ctx &&
                record.current() &&
                isCurrent() &&
                (commandWork ? recipientCurrent() : record.held.isOwnerCurrent()) &&
                matchesLiveRebindBranch(record.observation, !!record.status, envelope);
            if (!record ||
                !current() ||
                record.applying ||
                record.settling ||
                !matchesLiveRebindCarrier(record.observation, envelope))
                throw new Error("Live-rebind settlement has no exact current carrier.");
            if (envelope.mode === "observe" || envelope.mode === "observe-held") {
                const beforeRelease = envelope.mode === "observe-held";
                if ((beforeRelease ? !!record.outcome || !record.applyIssued || !record.held.confirmSaved() : record.outcome?.status !== "released") ||
                    !deps.applyTarget ||
                    !deps.observeWork ||
                    !envelope.oldTarget)
                    throw new Error("Live-rebind work observation has no released carrier or observer.");
                const oldTarget = { ...envelope.oldTarget };
                let work;
                record.settling = true;
                try {
                    await deps.applyTarget({
                        operationId: record.operationId,
                        registrationGeneration: envelope.recipientRegistrationGeneration,
                        mode: "inspect",
                        liveRebind: {
                            sourceUpdateIds: record.observation.sourceUpdateIds,
                            isCurrent: current,
                            ...copyLiveRebindCommandTarget(record.observation),
                            observeWork(canonicalOldTarget) {
                                if (!current() ||
                                    !isDeepStrictEqual(canonicalOldTarget, oldTarget))
                                    throw new Error("Live-rebind old work target changed.");
                                work = structuredClone(deps.observeWork(canonicalOldTarget, ctx));
                                if (!current() ||
                                    !isDeepStrictEqual(canonicalOldTarget, oldTarget))
                                    throw new Error("Live-rebind work observer authority or target changed.");
                            },
                        },
                    }, ctx);
                    if (!current() || !work)
                        throw new Error("Live-rebind work observation is unconfirmed.");
                    // Unfinished or unconfirmed selected execution stays unknown; later settled delivery cannot clear it.
                    if (!beforeRelease && commandWork && status.result !== "completed")
                        work.unknown = true;
                    if (!current())
                        throw new Error("Live-rebind work observer authority changed.");
                    return {
                        ...structuredClone(record.observation),
                        status: "observed",
                        oldTarget,
                        work,
                    };
                }
                finally {
                    delete record.settling;
                }
            }
            const action = envelope.mode;
            if (record.outcome) {
                if (record.outcome.action !== envelope.mode)
                    throw new Error("Live-rebind input already has another disposition.");
                return structuredClone(record.outcome);
            }
            record.settling = true;
            const observation = (status) => ({
                ...structuredClone(record.observation),
                action,
                status,
            });
            try {
                if (envelope.mode === "discard") {
                    record.outcome = observation("unknown");
                    const status = record.held.discardSaved(current);
                    record.outcome =
                        status === "protected" ? undefined : observation(status);
                    if (!current())
                        throw new Error("Live-rebind disposal authority changed.");
                    return observation(status);
                }
                if (!record.held.isCurrent() ||
                    !record.held.confirmSaved() ||
                    !deps.applyTarget)
                    throw new Error("Live-rebind input cannot be released.");
                await deps.applyTarget({
                    operationId: record.operationId,
                    registrationGeneration: envelope.recipientRegistrationGeneration,
                    mode: "inspect",
                    liveRebind: {
                        sourceUpdateIds: record.observation.sourceUpdateIds,
                        isCurrent: current,
                        ...copyLiveRebindCommandTarget(record.observation),
                        registrationIncarnation: envelope.registrationIncarnation,
                        release(canRelease, target) {
                            if (!target)
                                throw new Error("Live-rebind release target is unconfirmed.");
                            record.outcome = observation("unknown");
                            record.outcome = record.held.release(commit => current() && canRelease(commit), target)
                                ? observation("released")
                                : undefined;
                        },
                    },
                }, ctx);
                if (!current())
                    throw new Error("Live-rebind release authority changed.");
                return structuredClone(record.outcome ?? observation("protected"));
            }
            finally {
                delete record.settling;
            }
        },
    };
    async function inspectCommandCompletion(envelope, ctx, isCurrent) {
        const record = retained, applyTarget = deps.applyTarget;
        const current = () => retained === record &&
            !!record?.status?.plan &&
            record.ctx === ctx &&
            record.current() &&
            record.held.isOwnerCurrent() &&
            isCurrent() &&
            matchesLiveRebindBranch(record.observation, true, envelope);
        if (!record?.status?.plan ||
            !applyTarget ||
            !current() ||
            record.outcome?.status !== "released" ||
            record.applying ||
            record.settling ||
            !matchesLiveRebindCarrier(record.observation, envelope))
            throw new Error("Selected command completion has no exact released carrier.");
        record.settling = true;
        try {
            const { boundedRecipient, owner, recipient } = record.status;
            const proofCurrent = () => current() && deps.applyTarget === applyTarget &&
                record.outcome?.status === "released" && record.settling === true &&
                envelope.mode === "observe-command" && matchesLiveRebindCarrier(record.observation, envelope);
            const assertProof = () => {
                if (!proofCurrent())
                    throw new Error("Selected command completion recipient changed.");
            };
            const proveRecipient = () => {
                assertProof();
                if (boundedRecipient)
                    return boundedRecipient.call(owner, proofCurrent);
                recipient.call(owner);
            };
            const initial = proveRecipient();
            if (initial)
                await initial;
            assertProof();
            const observed = await applyTarget.call(deps, {
                operationId: record.operationId,
                registrationGeneration: record.observation.recipient.generation,
                mode: "inspect",
                liveRebind: {
                    sourceUpdateIds: record.observation.sourceUpdateIds,
                    expectedTarget: { ...record.observation.selectedCommand.target },
                    isCurrent: current,
                },
            }, ctx);
            if (!observed.ready || !current())
                throw new Error("Selected command completion target is unconfirmed.");
            // Wait only at proof entry. Neither the target inspection nor the ACK read is replayed.
            const before = proveRecipient();
            if (before)
                await before;
            assertProof();
            const sourceAck = record.status.ports.inspectCompletion.call(record.status.plan);
            const after = proveRecipient();
            if (after)
                await after;
            assertProof();
            if (sourceAck &&
                !isDeepStrictEqual(sourceAck, record.observation.preparedSource))
                throw new Error("Selected command completion exact ACK changed.");
            const settled = {
                preparedSource: { ...record.observation.preparedSource },
                command: record.status.result ?? "not-issued",
                ...(sourceAck ? { sourceAck: { ...sourceAck } } : {}),
            };
            const { selectedCommand } = record.observation;
            if (envelope.mode !== "observe-command" || !selectedCommand)
                throw new Error("Held completion mode does not match its marker.");
            return {
                ...structuredClone(record.observation),
                status: "command-observed",
                selectedCommand: structuredClone(selectedCommand),
                ...settled,
            };
        }
        finally {
            delete record.settling;
        }
    }
    return runtime;
}
/** Bind an authenticated registration to locally observed State, never to an IPC-supplied path. */
export function captureTelegramInputPreparation(getLeader, endpoint, auth, profileKey, prepare) {
    const state = getLeader();
    if (!profileKey || !auth || (state.kind !== "active-here" && state.kind !== "active-elsewhere"))
        throw new Error("Worker input registration is unavailable.");
    const owner = { ...state.lock };
    // The host's Classic credential is private to the elected client and differs
    // from the public probe secret. The host checks its own Worker endpoint.
    if ((state.kind === "active-elsewhere" && owner.busSecret !== auth) ||
        (owner.busSocketPath !== undefined && resolveTelegramFollowerLeaderEndpoint(owner) !== endpoint))
        throw new Error("Worker input registration changed.");
    return () => {
        const current = getLeader();
        if (current.kind !== state.kind || !isSameTelegramLockOwner(current.lock, owner) ||
            current.lock.busSecret !== owner.busSecret || current.lock.journalPath !== owner.journalPath ||
            resolveTelegramFollowerLeaderEndpoint(current.lock) !== endpoint)
            throw new Error("Worker input election changed before registration acknowledgement.");
        prepare(current.lock, profileKey);
    };
}
/** A displaced Worker loses acquisition authority, not the Pi session's existing queue receipts. */
export function createTelegramUnifiedInputRuntime(deps) {
    let active;
    return {
        prepare(registeredOwner, recipientBindingKey) {
            const owner = deps.getOwner();
            if (!recipientBindingKey)
                throw new Error("Worker input requires a recipient binding.");
            const source = { lock: deps.lock, registeredOwner, stateTransaction: deps.stateTransaction, journal: deps.getJournal() };
            const { authority, journal: view } = bindWorkerInputSource(source);
            const candidate = createTelegramUnifiedRecipientBinding({ view, recipientBindingKey, owner,
                assertRegistration() {
                    if (!active || active.binding.runtimeKey !== candidate.runtimeKey)
                        throw new Error("Worker registration replaced.");
                    active.assertRegistration();
                },
                isCurrent: () => isDeepStrictEqual(owner, deps.getOwner()) });
            // Re-registration can replace transport authority during an in-flight turn.
            // Keep that session's exact running proofs; only the acquisition port is renewed.
            const binding = active?.binding.runtimeKey === candidate.runtimeKey ? active.binding : candidate;
            const admission = createBoundFollowerAdmission({ authority, journal: view }, { getOwner: deps.getOwner,
                async signalWorker(_ctx, wake) {
                    const begun = await wake(async (_updates, sources, settlement) => {
                        if (active?.binding !== binding || settlement.journalBindingKey !== binding.recoveryKey)
                            throw new Error("Worker polling source changed before execution.");
                        binding.journal.acceptRunning(sources);
                        deps.signal();
                    });
                    if (!begun)
                        throw new Error("Worker input execution was not acquired.");
                },
            });
            active = { binding, admission, assertRegistration: authority.assertCurrent, async recover(current) {
                    const isCurrent = () => active?.binding === binding && current() && isDeepStrictEqual(owner, deps.getOwner());
                    const rows = view.readSnapshot().entries;
                    // A shared polling file also contains unrelated sessions' queues. Never
                    // project them into this scheduler, or infer a new owner after a transfer.
                    const receipts = new Map();
                    for (const row of rows) {
                        if (row.state !== "queued" || !row.queueReceiptId)
                            continue;
                        const group = receipts.get(row.queueReceiptId);
                        if (group)
                            group.push(row);
                        else
                            receipts.set(row.queueReceiptId, [row]);
                    }
                    for (const [receiptId, group] of receipts) {
                        const { queueOwner: deadOwner, queueKind } = group[0];
                        if (!queueKind || !deadOwner || deadOwner.handoffId || deadOwner.instanceId === owner.instanceId ||
                            group.some(row => row.queueHandoff || row.inputProvenance?.recipientBindingKey !== recipientBindingKey ||
                                row.queueKind !== queueKind || !isDeepStrictEqual(row.queueOwner, deadOwner)))
                            continue;
                        const result = await runTelegramJournalStatePhase(authority.acquire, isCurrent, () => view.recoverQueued({
                            receiptId, queueKind, deadOwner, recoveryOwner: owner, sourceUpdateIds: group.map(row => row.updateId),
                        }, recipientBindingKey, isCurrent));
                        if (result.status === "recovered")
                            recordTelegramDeadQueueOwnerCleanup(deps.recordRuntimeEvent, receiptId, result.recoveredUpdateIds.length);
                    }
                    const albums = new Map();
                    const packets = [];
                    for (const row of rows) {
                        const claim = row.inputClaim;
                        if (claim?.phase !== "ready" || claim.recipientBindingKey !== recipientBindingKey || !claim.executionUpdate)
                            continue;
                        const message = claim.executionUpdate.message;
                        if (!isRecord(message) || !(TELEGRAM_FOLLOWER_ALBUM_FIELD in message)) {
                            packets.push([row]);
                            continue;
                        }
                        // Reassemble by destination, not by adjacent update IDs. Never start a
                        // surviving subset when another member was lost or has already begun.
                        if (!isRecord(message.chat) || message.chat.type !== "private" || !Number.isSafeInteger(message.chat.id) ||
                            !Number.isSafeInteger(message.message_thread_id) || typeof message.media_group_id !== "string" ||
                            !message.media_group_id.trim())
                            continue;
                        const key = JSON.stringify([message.chat.id, message.message_thread_id, message.media_group_id]);
                        const packet = albums.get(key);
                        if (packet)
                            packet.push(row);
                        else {
                            const group = [row];
                            packets.push(group);
                            albums.set(key, group);
                        }
                    }
                    for (const ready of packets) {
                        const claim = ready[0].inputClaim;
                        const same = claim.owner.instanceId === owner.instanceId && claim.owner.processId === owner.processId &&
                            claim.owner.processBirthId === owner.processBirthId && claim.owner.sessionGeneration === owner.sessionGeneration;
                        const result = await runTelegramJournalStatePhase(authority.acquire, isCurrent, () => view.beginForwarded({ ready, recipientBindingKey, owner, isCurrent, recoverDeadOwner: !same }));
                        if (result.kind === "begun")
                            binding.journal.acceptRunning(result.sources);
                    }
                } };
        },
        async recover(current) {
            if (!active)
                throw new Error("Worker input is not prepared.");
            await active.recover(current);
        },
        resolveBinding: () => active?.binding,
        getActiveRecoveryKey: () => active?.binding.recoveryKey,
        // The logical recipient changes, but the offer and acceptance stay on the donor's original source.
        createRecipientResolver() {
            const binding = active?.binding;
            return () => binding && active?.binding === binding ? binding : undefined;
        },
        admission: {
            async admit(...args) {
                if (!active)
                    throw new Error("Worker input is not prepared.");
                return active.admission.admit(...args);
            },
        },
    };
}
function bindWorkerInputSource(input) {
    const authority = captureTelegramWorkerInputSource(input.lock, input.registeredOwner, input.stateTransaction);
    const journal = createTelegramUnifiedInputJournalView({
        ...input.journal, path: authority.journalPath, profileName: authority.profile,
        sourceAccess: telegramJournalSourceAccess(authority.journalPath),
    });
    return { journal, authority };
}
export function createTelegramBusFollowerDurableAdmissionRuntime(deps) {
    return createBoundFollowerAdmission(bindWorkerInputSource(deps.source), deps);
}
function createBoundFollowerAdmission(bound, deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    return {
        async admit(envelope, ctx, isCurrent, recipient, observation) {
            const delivery = envelope.delivery;
            if (!delivery) {
                throw new Error("Telegram follower durable admission requires delivery identity.");
            }
            const album = envelope.kind === "leader.forwardMessage" && Array.isArray(envelope.message) ? envelope.message : undefined;
            const albumSourceUpdateIds = album && getTelegramBusAlbumSourceIds(album);
            const expected = createTelegramBusFollowerDeliveryIdentity({
                kind: envelope.kind, albumSourceUpdateIds,
                recipientBindingKey: delivery.recipientBindingKey,
                sourceUpdateId: delivery.sourceUpdateId,
            });
            if (expected.deliveryId !== delivery.deliveryId) {
                throw new Error("Invalid Telegram follower delivery id.");
            }
            const carrier = envelope.kind === "leader.forwardCallback"
                ? envelope.query
                : envelope.kind === "leader.forwardReaction"
                    ? envelope.reactionUpdate
                    : album ? album[0] : envelope.message;
            if (!isRecord(carrier) ||
                carrier.pi_telegram_source_update_id !== delivery.sourceUpdateId) {
                throw new Error("Telegram follower delivery source update id mismatch.");
            }
            if (!album && TELEGRAM_FOLLOWER_ALBUM_FIELD in carrier)
                throw new Error("Telegram album membership must come from the complete delivery.");
            if (album || TELEGRAM_REROUTED_FILE_FIELD in carrier) {
                if (!recipient || !isCurrent || recipient.registrationGeneration !== envelope.recipientRegistrationGeneration ||
                    envelope.kind !== "leader.forwardMessage" || envelope.forwardCommentBatchPosition !== undefined)
                    throw new Error("Invalid Telegram media recipient.");
                for (const message of album ?? [carrier]) {
                    if (!isRecord(message) || "text" in message || "rich_message" in message ||
                        !isRecord(message.chat) || message.chat.type !== "private" || message.chat.id !== recipient.chatId ||
                        !isRecord(message.from) || message.from.id !== recipient.chatId || message.from.is_bot !== false ||
                        message.message_thread_id !== recipient.recipientThreadId)
                        throw new Error("Invalid Telegram media destination.");
                }
                if (!album && (carrier[TELEGRAM_REROUTED_FILE_FIELD] !== true || "media_group_id" in carrier))
                    throw new Error("Invalid Telegram rerouted file.");
            }
            // The authenticated destination can differ from the untouched Forward source.
            const startSource = recipient && typeof carrier.message_thread_id === "number"
                ? { ...recipient, threadId: carrier.message_thread_id, updateId: delivery.sourceUpdateId }
                : undefined;
            // Keep recipient-only membership inside the carrier: journal admission stays target-scoped.
            const albumMessageIds = album?.map(message => message.message_id);
            const updates = album ? album.map((message, index) => {
                if (TELEGRAM_FOLLOWER_ALBUM_FIELD in message || TELEGRAM_REROUTED_FILE_FIELD in message ||
                    typeof message.media_group_id !== "string" ||
                    !message.media_group_id.trim() || message.media_group_id !== carrier.media_group_id ||
                    !Number.isSafeInteger(message.message_id) || message.message_id <= (index ? album[index - 1].message_id : 0))
                    throw new Error("Invalid Telegram album recipient or member.");
                return { update_id: albumSourceUpdateIds[index],
                    message: { ...message, [TELEGRAM_FOLLOWER_ALBUM_FIELD]: albumMessageIds } };
            }) : [{
                    update_id: delivery.sourceUpdateId,
                    ...(envelope.kind === "leader.forwardMessage" &&
                        envelope.forwardCommentBatchPosition === undefined && startSource && isCurrent &&
                        startSource.registrationGeneration === envelope.recipientRegistrationGeneration &&
                        isTelegramFollowerStartCarrier(carrier, startSource)
                        ? { [TELEGRAM_FOLLOWER_START_SOURCE_FIELD]: startSource }
                        : {}),
                    ...(envelope.kind === "leader.forwardMessage" &&
                        envelope.forwardCommentBatchPosition
                        ? {
                            [TELEGRAM_FOLLOWER_FORWARD_BATCH_POSITION_FIELD]: envelope.forwardCommentBatchPosition,
                        }
                        : {}),
                    ...(envelope.kind === "leader.forwardCallback"
                        ? { callback_query: carrier }
                        : envelope.kind === "leader.forwardReaction"
                            ? { message_reaction: carrier }
                            : envelope.kind === "leader.forwardMessage"
                                ? typeof carrier.guest_query_id === "string"
                                    ? { guest_message: carrier }
                                    : { message: carrier }
                                : { edited_message: carrier }),
                }];
            const result = {
                deliveryId: delivery.deliveryId,
                sourceUpdateId: delivery.sourceUpdateId,
            };
            const sources = envelope.preparedSources;
            if (!isCurrent?.() || !sources || sources.length !== updates.length)
                throw new Error("Telegram forwarding source authority is unavailable.");
            const owner = deps.getOwner();
            if (owner.instanceId !== envelope.recipientInstanceId)
                throw new Error("Telegram forwarding recipient changed.");
            if (observation)
                observation.stage = "append";
            const acquisition = runTelegramJournalStatePhase(bound.authority.acquire, isCurrent, () => bound.journal.acquireForwarded({
                sources, updates, owner, recipientBindingKey: delivery.recipientBindingKey, nowMs: getNowMs(), isCurrent,
            }));
            const claim = acquisition instanceof Promise ? await acquisition : acquisition;
            if (claim.kind === "refused" || !isCurrent())
                throw new Error("Telegram forwarding source acquisition was not confirmed.");
            // A retry can recover a missed wake. Only the journal's ready → running CAS permits execution.
            if (observation)
                observation.stage = claim.kind === "duplicate" ? "replay" : "wake";
            const recipientBindingKey = delivery.recipientBindingKey;
            const signaled = deps.signalWorker(ctx, async (handle) => {
                if (!isCurrent())
                    return false;
                const beginning = runTelegramJournalStatePhase(bound.authority.acquire, isCurrent, () => bound.journal.beginForwarded({
                    ready: claim.entries, owner: deps.getOwner(), recipientBindingKey, isCurrent,
                }));
                const running = beginning instanceof Promise ? await beginning : beginning;
                if (running.kind !== "begun" || !isCurrent())
                    return false;
                // No State/source loan spans preparation or handling. Keep mutable handler data off the settlement proof.
                const projected = running.sources.map(row => structuredClone(row.expectedClaim.executionUpdate));
                const { queueInputGroup, completeInput, journalBindingKey, settleQueuedInput } = bound.journal;
                await handle(projected, running.sources, { queueInputGroup, completeInput, journalBindingKey,
                    settleQueuedInput: input => settleQueuedInput({ ...input, owner: deps.getOwner() }),
                });
                return true;
            });
            if (signaled instanceof Promise)
                await signaled;
            bound.authority.assertCurrent();
            if (!isCurrent())
                throw new Error("Telegram forwarding recipient changed.");
            return result;
        },
    };
}
export function createTelegramBusForwardedUpdateReceiverRuntime(deps) {
    return createTelegramBusLocalServer({
        socketPath: deps.socketPath,
        shouldDropResponse: deps.shouldDropResponse,
        captureHandoffAuthority({ recipientInstanceId, recipientRegistrationGeneration, auth }) {
            const lifetime = deps.captureHandoffRegistration?.();
            const sessionId = deps.getSessionId?.();
            const current = () => lifetime?.isCurrent() === true && deps.getSessionId?.() === sessionId &&
                recipientInstanceId === deps.instanceId && recipientRegistrationGeneration === deps.getRegistrationGeneration() &&
                !!auth && deps.getAuthSecret?.() === auth &&
                [deps.getLocalProtocol?.(), deps.getLeaderProtocol?.()].every(peer => hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_ACK) &&
                    hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF));
            return current() ? current : undefined;
        },
        recordTransportEvent(phase, details) {
            deps.recordRuntimeEvent?.("bus", `Telegram bus ${phase}`, {
                phase: `follower-receiver-${phase}`,
                ...details,
            });
        },
        async handleEnvelope(envelope) {
            const authSecret = deps.getAuthSecret?.();
            if (deps.getAuthSecret &&
                (!authSecret || !isTelegramBusEnvelopeAuthorized(envelope, authSecret))) {
                return createUnauthorizedBusAck(envelope.requestId);
            }
            if ((envelope.kind !== "leader.forwardCallback" &&
                envelope.kind !== "leader.forwardReaction" &&
                envelope.kind !== "leader.forwardMessage" &&
                envelope.kind !== "leader.forwardEditedMessage" &&
                envelope.kind !== "leader.prepareLiveRebind" &&
                envelope.kind !== "leader.applyLiveRebind" &&
                envelope.kind !== "leader.settleLiveRebind" &&
                envelope.kind !== "leader.offerQueueHandoff") ||
                envelope.recipientInstanceId !== deps.instanceId) {
                return rejectTelegramBusRequest(envelope.requestId, "Telegram bus receiver cannot handle this envelope.");
            }
            const registrationGeneration = deps.getRegistrationGeneration();
            if (!registrationGeneration ||
                envelope.recipientRegistrationGeneration !== registrationGeneration) {
                return rejectTelegramBusRequest(envelope.requestId, "Stale Telegram bus follower registration generation.");
            }
            const captureAppendAuthority = (ctx, forwarding) => {
                const capture = deps.captureAppendAuthority;
                if (!capture)
                    return undefined;
                const captured = capture(ctx, registrationGeneration, forwarding);
                if (!captured || !captured())
                    throw new Error("Telegram follower append authority is unavailable.");
                return () => deps.captureAppendAuthority === capture && captured();
            };
            if (envelope.kind === "leader.prepareLiveRebind" ||
                envelope.kind === "leader.applyLiveRebind" ||
                envelope.kind === "leader.settleLiveRebind") {
                const apply = envelope.kind !== "leader.prepareLiveRebind", settle = envelope.kind === "leader.settleLiveRebind";
                const commandInput = envelope.selectedCommand, commandEnabled = deps.isLiveRebindCommandSetEnabled;
                const required = [
                    TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE,
                    ...(apply ? [TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY] : []),
                    ...(settle ? [TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE] : []),
                    ...(envelope.kind === "leader.settleLiveRebind" && envelope.mode === "observe-held"
                        ? [TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION] : []),
                    ...(commandInput
                        ? [
                            TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY,
                            TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE,
                            ...getTelegramBusHeldCommandCapabilities(commandInput.name),
                        ]
                        : []),
                ];
                const ctx = deps.getContext(), sessionId = deps.getSessionId?.(), bindingKey = deps.getLiveRebindJournalBindingKey?.();
                const protocol = structuredClone(deps.getLeaderProtocol?.()), localProtocol = structuredClone(deps.getLocalProtocol?.());
                const current = () => !!authSecret &&
                    deps.getAuthSecret?.() === authSecret &&
                    deps.getContext() === ctx &&
                    deps.getRegistrationGeneration() === registrationGeneration &&
                    deps.getSessionId?.() === sessionId &&
                    deps.getLiveRebindJournalBindingKey?.() === bindingKey &&
                    deps.isLiveRebindSaveEnabled?.() === true &&
                    (!apply || deps.isLiveRebindApplyEnabled?.() === true) &&
                    (!settle || deps.isLiveRebindSettleEnabled?.() === true) &&
                    (!commandInput ||
                        (typeof commandEnabled === "function" &&
                            deps.isLiveRebindCommandSetEnabled === commandEnabled &&
                            commandEnabled())) &&
                    isDeepStrictEqual(deps.getLeaderProtocol?.(), protocol) &&
                    isDeepStrictEqual(deps.getLocalProtocol?.(), localProtocol);
                if (!authSecret ||
                    !ctx ||
                    !bindingKey ||
                    sessionId !== envelope.recipientSessionId ||
                    bindingKey !== envelope.recipientBindingKey ||
                    !required.every((cap) => hasTelegramBusCapability(protocol, cap) &&
                        hasTelegramBusCapability(localProtocol, cap)) ||
                    !localProtocol ||
                    !getTelegramBusProtocolCompatibility({
                        local: localProtocol,
                        remote: protocol,
                    }).compatible ||
                    !current() ||
                    (settle
                        ? !deps.handleLiveRebindSettle
                        : apply
                            ? !deps.handleLiveRebindApply
                            : !deps.handleLiveRebindSave))
                    return rejectTelegramBusRequest(envelope.requestId, "Live-rebind capability or recipient authority is unavailable.");
                try {
                    const result = envelope.kind === "leader.settleLiveRebind"
                        ? await deps.handleLiveRebindSettle(envelope, ctx, current)
                        : envelope.kind === "leader.applyLiveRebind"
                            ? await deps.handleLiveRebindApply(envelope, ctx, current)
                            : await deps.handleLiveRebindSave(envelope, ctx, current, captureAppendAuthority(ctx));
                    if (!current())
                        throw new Error("Live-rebind receiver authority changed.");
                    return {
                        kind: "bus.ack",
                        requestId: envelope.requestId,
                        ok: true,
                        result,
                    };
                }
                catch (error) {
                    deps.recordRuntimeEvent?.("bus", error, {
                        phase: "follower-live-rebind-control",
                    });
                    return {
                        kind: "bus.ack",
                        requestId: envelope.requestId,
                        ok: false,
                        message: error instanceof Error
                            ? error.message
                            : "Live-rebind request failed.",
                    };
                }
            }
            const bindingKey = envelope.kind === "leader.offerQueueHandoff"
                ? undefined
                : deps.getRecipientBindingKey();
            if (envelope.kind !== "leader.offerQueueHandoff" &&
                (!envelope.delivery || envelope.delivery.recipientBindingKey !== bindingKey)) {
                return rejectTelegramBusRequest(envelope.requestId, "Mismatched Telegram follower delivery identity.");
            }
            const ctx = deps.getContext();
            if (!ctx) {
                return rejectTelegramBusRequest(envelope.requestId, "Telegram bus follower has no active context.");
            }
            const forwarding = { stage: "authority" };
            try {
                if (envelope.kind !== "leader.offerQueueHandoff") {
                    const sessionId = deps.getSessionId?.();
                    const captured = captureAppendAuthority(ctx, forwarding);
                    const journalBindingKey = deps.getLiveRebindJournalBindingKey?.();
                    const isCurrent = () => deps.getAuthSecret?.() === authSecret &&
                        deps.getRegistrationGeneration() === registrationGeneration &&
                        deps.getRecipientBindingKey() === bindingKey &&
                        deps.getSessionId?.() === sessionId &&
                        (sessionId !== undefined || deps.getContext() === ctx) &&
                        (journalBindingKey === undefined || deps.getLiveRebindJournalBindingKey?.() === journalBindingKey) &&
                        (captured?.() ?? true);
                    const target = deps.getConfirmedRecipientTarget?.();
                    const recipient = authSecret && captured && sessionId && journalBindingKey &&
                        target && isTelegramThreadTarget(target) && Number.isSafeInteger(target.threadId) && target.threadId > 0
                        ? { sessionId, journalBindingKey, registrationGeneration,
                            chatId: target.chatId, recipientThreadId: target.threadId }
                        : undefined;
                    forwarding.stage = "admission";
                    const receipt = await deps.durableAdmission.admit(envelope, ctx, isCurrent, recipient, forwarding);
                    return {
                        kind: "bus.ack",
                        requestId: envelope.requestId,
                        ok: true,
                        result: receipt,
                    };
                }
                const peers = [deps.getLocalProtocol?.(), deps.getLeaderProtocol?.()];
                if (!peers.every(peer => hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF))) {
                    throw new Error("Telegram queue handoff capability was not negotiated.");
                }
                if (envelope.payload.queueLane === "steer" && !peers.every(hasTelegramBusSteerQueueHandoffCapability)) {
                    throw new Error("Steer queue handoff capability was not negotiated.");
                }
                if (!deps.handleQueueHandoff) {
                    throw new Error("Telegram bus receiver cannot accept queue handoff payloads.");
                }
                const result = await deps.handleQueueHandoff(envelope, ctx);
                const receipt = envelope.payload.admissionReceipts[0];
                if (envelope.payload.admissionReceipts.length !== 1 ||
                    !receipt ||
                    result.status !== "staged" ||
                    result.receiptId !== receipt.receiptId ||
                    result.sourceUpdateIds.length !== receipt.sourceUpdateIds.length ||
                    result.sourceUpdateIds.some((updateId, index) => updateId !== receipt.sourceUpdateIds[index])) {
                    throw new Error("Telegram queue handoff staging returned a mismatched receipt.");
                }
                return {
                    kind: "bus.ack",
                    requestId: envelope.requestId,
                    ok: true,
                    result,
                };
            }
            catch (error) {
                if (envelope.kind !== "leader.offerQueueHandoff") {
                    // A refusal is not evidence that no append occurred. Do not copy native errors into logs or the ACK.
                    const message = "Telegram follower admission was not confirmed.";
                    const { stage } = forwarding;
                    const reason = forwarding.refusal ?? (error instanceof TelegramFileTransactionBusyError ? "guard-busy"
                        : error instanceof TelegramRuntimeStateError ? "state" : error instanceof TelegramWorkspaceAdmissionError ? "workspace"
                            : error instanceof TelegramUpdateJournalError ? "journal" : stage === "authority" ? "authority-unavailable" : "unconfirmed");
                    try {
                        deps.recordRuntimeEvent?.("bus", message, { phase: "follower-forward", stage, reason });
                    }
                    catch { /* Diagnostics cannot replace the negative ACK. */ }
                    return rejectTelegramBusRequest(envelope.requestId, message);
                }
                deps.recordRuntimeEvent?.("bus", error, { phase: "follower-forward" });
                return {
                    kind: "bus.ack",
                    requestId: envelope.requestId,
                    ok: false,
                    message: error instanceof Error
                        ? error.message
                        : "Telegram bus follower dispatch failed.",
                };
            }
        },
    });
}
function parseRegistrationResult(value) {
    if (!isRecord(value))
        return {};
    const target = parseTarget(isRecord(value.target) ? value.target : value);
    return {
        ...(typeof value.registrationIncarnation === "string" && /^[a-f0-9]{48}$/u.test(value.registrationIncarnation) ? { registrationIncarnation: value.registrationIncarnation } : {}),
        ...(typeof value.apiRegistrationIncarnation === "string" && /^[a-f0-9]{48}$/u.test(value.apiRegistrationIncarnation) ? { apiRegistrationIncarnation: value.apiRegistrationIncarnation } : {}),
        ...(target ? { target } : {}),
        ...(typeof value.slot === "string" ? { slot: value.slot } : {}),
        ...(typeof value.threadName === "string"
            ? { threadName: value.threadName }
            : {}),
        ...(typeof value.displayTitle === "string"
            ? { displayTitle: value.displayTitle }
            : {}),
        ...(typeof value.threadCapability === "boolean"
            ? { threadCapability: value.threadCapability }
            : {}),
    };
}
