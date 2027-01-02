/**
 * Elected Transport Worker composition for the authenticated bus and journal-first poller.
 * Zones: telegram, storage
 */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { createTelegramBusFollowerRegistry, createTelegramBusForeignOwnedUpdateForwarder, createTelegramBusLiveRebindController, TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION, createTelegramBusForwardOwnershipValidator, createTelegramFollowerApiCallAuthorizer, getTelegramBusHeldCommandCapabilities, getTelegramFollowerTargetOwnership, hasTelegramBusSharedCapabilities, isTelegramBusGuardedCall, isTelegramBusForwardOwnershipCurrent, createTelegramCurrentBusProtocolIdentity, getTelegramBusRegistrationCompatibility, sendTelegramBusLocalEnvelope, TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES, resolveTelegramBusSocketPath, waitForTelegramBusListenerClose, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION, } from "./bus.js";
import { createTelegramBusLeaderRuntimeAssembly, createTelegramBusSelectedMenuDeliveryHandler, createTelegramBusWorkspaceReaderCapabilityResolver, TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS, matchesTelegramBusWorkerHost, } from "./bus-leader.js";
import * as ChannelPosts from "./channel-posts.js";
import { getTelegramMediaGroupKey, TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS } from "./media.js";
import { buildTelegramCommandAction, getTelegramSelectedMenuName, parseTelegramAccessCommand, parseTelegramOperatorCommand } from "./commands.js";
import { findTelegramImplicitCreation, TELEGRAM_IMPLICIT_ALL_INPUT_WINDOW_SEC, recordTelegramRoutingCancellation, matchesTelegramRoutingSource, reconcileTelegramTemporaryExpiry, getTelegramAllInputExpiryView, getTelegramRoutableThreadRecords, TELEGRAM_ROUTING_CHOICE_EXPIRED, publishTelegramReroutedAllInput, editTelegramAllInputChooser, publishTelegramAllInputChooser, TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS, TELEGRAM_ROUTING_CHOOSER_LIMIT } from "./thread-reroute.js";
import { createTelegramGroupHistoryBatchFilter, createTelegramGroupHistoryBuffer } from "./group-history.js";
import { createTelegramConfigControls, createTelegramConfigStore, evaluateTelegramSenderAccess, normalizeTelegramProfileAccessConfig, normalizeTelegramChannelTarget, resolveTelegramThreadDisplayMode, setTelegramThreadDisplayMode } from "./config.js";
import { createTelegramJournalSourceSerialization, createTelegramJournalSourceInspector, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, createTelegramUnifiedInputJournalView, prepareTelegramUnifiedPollingSource, telegramJournalSourceAccess, createTelegramUpdateJournalBotIdentity, isTelegramThreadCleanupJournalNamespaceClear, prepareTelegramThreadCleanupInspection, telegramJournalAppendAdmission, canRetainTelegramRoutingText, isTelegramUnquotedAllAttachment, isTelegramUnquotedAllText, createTelegramUpdateJournalEntryDigest, createTelegramUpdateJournalInputSourceDigest, TELEGRAM_FOLLOWER_ALBUM_FIELD, createTelegramUpdateJournalReferenceRegistry, createTelegramUpdateJournalRuntimeBindingResolver, getTelegramJournalSourceMutexPath, TelegramJournalSourceBusyError, TelegramUpdateJournalError, TelegramPollingCutoverRefusal, runTelegramJournalStatePhase, } from "./journal.js";
import { claimTelegramElectedWorkerTransport, isSameTelegramLockOwner, resolveTelegramLockKey, runTelegramRuntimeStatePhase, withTelegramRuntimeStateTransaction, TelegramElectedWorkerStopError, TelegramFileTransactionBusyError } from "./locks.js";
import { createTelegramBusMessageOwnershipRuntime } from "./ownership.js";
import { resolveAgentDir, resolveTelegramAttachmentsDir, resolveTelegramConfigPath, resolveTelegramTempDir, resolveTelegramRuntimeDir, resolveTelegramSessionsDir, resolveTelegramSessionJournalPath, resolveTelegramStatePath, resolveTelegramRuntimeLogPath, resolveTelegramPreviousSharedRuntimeLogPath } from "./paths.js";
import { createTelegramFailureRunLog, createTelegramRuntimeJsonlLog } from "./logging.js";
import { createTelegramRuntimeEventRecorder } from "./status.js";
import { TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS, TELEGRAM_THREAD_CAPABILITY_DISABLED_CONFIRMATION_PROBES, createTelegramPollingControllerState, createTelegramDurablePollingRuntimeAssembly, getTelegramPrivateThreadCapability, pollingDigest, TelegramClassicOnlyError, TelegramFollowerReadinessExpiredError } from "./polling.js";
import { getTelegramProcessBirthIdentity, isProcessAlive } from "./process-identity.js";
import { createTelegramRetiredJournalCleanup, createTelegramSessionFolderSweeper } from "./recovery.js";
import { createTelegramSyncStateRuntime, TELEGRAM_LEADER_HEALTH_INTERVAL_MS } from "./sync.js";
import { getTelegramTargetKey, parseTelegramGroupTarget, matchesTelegramGroupChat } from "./target.js";
import { createTelegramLiveRebindRuntime, TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE } from "./thread-live-rebind.js";
import { resolveTelegramInitialWorkspaceDisplayName } from "./thread-display.js";
import { createDefaultTelegramBridgeApiRuntime, TelegramApiAuthorityError } from "./telegram-api.js";
import { getTelegramArtifactByteLimit } from "./outbound-attachments.js";
import { visitTelegramForwardCommentPairs } from "./text-groups.js";
import { normalizeTelegramWorkspacePath, TELEGRAM_ORPHAN_REMOVAL_UNCONFIRMED, createTelegramTopicTargetStore, createTelegramWorkspaceRestoreResolver, getTelegramTemporaryThreadInputs, isTelegramTemporaryThreadFullyResolved, isTelegramTemporaryThreadForwardResolved } from "./threads.js";
import { TELEGRAM_PAIRED_NOTICE, captureTelegramGroupReplyAddress, getTelegramTopicLifecycleUpdate, bindTelegramPollingRebindPrompt, isWaitingTelegramRoutingInput, buildTelegramUpdateExecutionPlanFromUpdate, classifyTelegramUpdateExecutionFailure, createTelegramPollingCursorPreparation, createTelegramQueueHandoffSourceVerifier, createTelegramUpdateRetryFailure, selectTelegramRegisteredTransportRoute, getTelegramUpdateHandlerRegistry, hasTelegramGroupInterest, selectTelegramSharedHostRoute, } from "./updates.js";
import { adoptTelegramWorkspaceAdmissionIssuer, runWithTelegramWorkspaceAdmissionsAsync, createTelegramWorkspaceAdmissionRuntimeBinding, getTelegramWorkspaceAdmissionIssuer, } from "./workspace-admission.js";
import { createTelegramWorkspaceOperationRuntime } from "./workspace-retirement.js";
// The claim witness belongs to this isolate only. It never replaces the durable election or the IPC probe.
const CLAIMED = 1, STOP_REQUESTED = 2, DRAIN_CONFIRMED = 3, DRAINED_AWAITING_STOP = 4;
/** Map ordered persisted donor digests to wire proof; the bus validates its exact shape before send. */
function createForwardSourceProof(journalBindingKey, entries) {
    return entries.map(({ updateId, sourceSha256 }) => ({
        journalBindingKey,
        updateId,
        sourceSha256,
    }));
}
export function createTelegramTransportWorkerStop() {
    const buffer = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
    const state = new Int32Array(buffer);
    return {
        buffer,
        request() {
            if (Atomics.compareExchange(state, 0, 0, STOP_REQUESTED) === 0 ||
                Atomics.compareExchange(state, 0, CLAIMED, STOP_REQUESTED) === CLAIMED)
                Atomics.notify(state, 0, 1);
            else
                Atomics.compareExchange(state, 0, DRAINED_AWAITING_STOP, DRAIN_CONFIRMED);
        },
    };
}
// Per-isolate diagnostics only. A single writer publishes a fixed numeric snapshot;
// readers never wait for the Worker or use this observation as transport authority.
const phases = ["stopped", "starting", "long-poll", "persisting-journal", "persisting-offset", "retrying"];
const reasons = ["not-started", "requested", "completed", "failed", "persistent-conflict", "low-cursor-stop"];
const metrics = ["phaseStartedAtMs", "currentUpdateId", "startedAtMs", "stoppedAtMs",
    "lastSuccessfulResponseAtMs", "lastSuccessfulResponseUpdateCount"];
const healthIndex = 2 + metrics.length;
function pollingObservation(buffer = new SharedArrayBuffer(8 * (1 + healthIndex + 2))) {
    const sequence = new Int32Array(buffer, 0, 2);
    const fields = new Float64Array(buffer, 8, healthIndex);
    const health = new Float64Array(buffer, 8 * (1 + healthIndex));
    return {
        buffer,
        // Poll publication must not hide an otherwise stable minute-scale sample.
        publishHealth(verified) {
            Atomics.add(sequence, 1, 1);
            if (verified === undefined)
                health.fill(0);
            else
                health[verified ? 0 : 1] = Date.now();
            Atomics.add(sequence, 1, 1);
        },
        readHealth() {
            const version = Atomics.load(sequence, 1);
            const verifiedAtMs = health[0], failedAtMs = health[1];
            if (!(version & 1) && version === Atomics.load(sequence, 1))
                return { verifiedAtMs, failedAtMs };
        },
        publish(state, cursorStopped) {
            Atomics.add(sequence, 0, 1);
            fields[0] = phases.indexOf(state.phase);
            fields[1] = cursorStopped ? reasons.indexOf("low-cursor-stop")
                : state.stopReason ? reasons.indexOf(state.stopReason) : -1;
            metrics.forEach((key, index) => { fields[index + 2] = state[key] ?? NaN; });
            Atomics.add(sequence, 0, 1);
        },
        read() {
            for (let attempt = 0; attempt < 3; attempt++) {
                const version = Atomics.load(sequence, 0);
                if (version & 1)
                    continue;
                const copy = fields.slice();
                if (version !== Atomics.load(sequence, 0))
                    continue;
                const snapshot = { phase: phases[copy[0]] };
                metrics.forEach((key, index) => {
                    const value = copy[index + 2];
                    if (Number.isFinite(value))
                        snapshot[key] = value;
                });
                return { ...snapshot, stopReason: reasons[copy[1]] };
            }
            return { phase: "unavailable", stopReason: undefined };
        },
    };
}
/** Capture native exit from launch, including failures before the host begins waiting for stop. */
export function launchTelegramTransportWorker(spawn) {
    const stop = createTelegramTransportWorkerStop();
    const worker = spawn(stop.buffer);
    let failed = false, exitCode;
    const state = new Int32Array(stop.buffer);
    const exited = new Promise((resolve, reject) => {
        worker.once("error", () => { failed = true; });
        worker.once("exit", code => {
            exitCode = code;
            Atomics.compareExchange(state, 1, 0, -1);
            Atomics.notify(state, 1);
            const phase = Atomics.load(state, 0);
            if (failed || code !== 0 || phase !== DRAIN_CONFIRMED) {
                // Native errors may carry request data. Report only fixed lifecycle evidence.
                const observed = phase === DRAIN_CONFIRMED ? "drained" : phase === STOP_REQUESTED ? "stop-requested" :
                    phase === DRAINED_AWAITING_STOP ? "drained-without-stop" : phase === CLAIMED ? "claimed" : "unclaimed";
                reject(new Error(`Telegram transport Worker exited without confirmed drain. Exit: ${code}; native error: ${failed}; state: ${observed}.`));
            }
            else
                resolve();
        });
    });
    // An early exit remains observable by the lifecycle owner even before it attaches its watcher.
    void exited.catch(() => { });
    return {
        exited,
        isRunning: () => !failed && exitCode === undefined && Atomics.load(state, 0) < STOP_REQUESTED,
        hasClaim: () => Atomics.load(state, 0) === CLAIMED,
        async waitForConflict() {
            const wake = Atomics.waitAsync(state, 1, 0);
            if (wake.async)
                await wake.value;
            return Atomics.load(state, 1);
        },
        getExitCode: () => exitCode,
        stop() {
            stop.request();
            return exited;
        },
    };
}
export function getTelegramTransportWorkerProtocol() {
    return createTelegramCurrentBusProtocolIdentity(TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES);
}
export function getTelegramTransportWorkerEntry() {
    const override = globalThis[Symbol.for("@llblab/pi-telegram:test-worker-entry")];
    if (override && typeof override === "object") {
        const kind = import.meta.url.endsWith(".ts") ? "source" : "dist";
        const candidate = override[kind];
        if (candidate instanceof URL)
            return new URL(candidate);
        if (typeof candidate === "string")
            return new URL(candidate);
    }
    return new URL(import.meta.url);
}
function readTelegramWorkerEndpoint(owner, endpoint, observed) {
    if (!observed || !isSameTelegramLockOwner(observed, owner) || observed.busSecret !== owner.busSecret ||
        observed.journalPath !== owner.journalPath || (observed.busSocketPath !== undefined && observed.busSocketPath !== endpoint))
        throw new Error("Telegram Worker election changed during startup.");
    return observed.busSocketPath;
}
/** No Pi loader arguments cross into the isolate. Only a side-effect-free probe may be repeated. */
export function startTelegramTransportWorker(input) {
    const { entry = getTelegramTransportWorkerEntry(), boot, currentOwner, timeoutMs } = input;
    const { endpoint, owner: elected } = boot;
    const owner = { ...elected }, protocol = structuredClone(input.protocol);
    const deadline = performance.now() + timeoutMs;
    const current = () => readTelegramWorkerEndpoint(owner, endpoint, currentOwner());
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !owner.busSecret || !owner.journalPath ||
        owner.leaderEpoch === undefined || owner.busSocketPath !== undefined || current() !== undefined)
        throw new Error("Telegram Worker requires a fresh election before launch.");
    // The isolate selects its client authority from fresh Bot API evidence. Classic has no remote joiners.
    const classicClientSecret = randomUUID();
    const access = { threaded: owner.busSecret, classic: classicClientSecret };
    const observation = pollingObservation();
    observation.publish(createTelegramPollingControllerState(), false);
    const lifetime = launchTelegramTransportWorker(stopCell => new Worker(entry, {
        workerData: {
            ...boot, owner, stopCell, classicClientSecret, pollingBuffer: observation.buffer,
            workspaceAdmissionIssuer: getTelegramWorkspaceAdmissionIssuer(),
        },
        execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [],
    }));
    async function currentMode(deadlineMs = performance.now() + 1500) {
        const check = () => {
            assertElected();
            if (performance.now() >= deadlineMs)
                throw new Error("Telegram Worker mode probe expired.");
        };
        for (;;) {
            if (!lifetime.isRunning() || performance.now() >= deadlineMs)
                throw new Error("Telegram Worker startup stopped or expired.");
            if (current() === endpoint && lifetime.hasClaim()) {
                // Both probes are read-only and use the same protocol; only the Worker-selected scope will authenticate.
                for (const mode of ["threaded", "classic"]) {
                    const requestId = randomUUID();
                    const reply = await sendTelegramBusLocalEnvelope({ socketPath: endpoint, assertAuthority: check,
                        timeoutMs: Math.max(1, Math.min(200, deadlineMs - performance.now())),
                        envelope: { kind: "bus.probe", requestId, auth: access[mode] },
                    }).catch(() => undefined);
                    check();
                    if (!reply)
                        continue;
                    if (reply.kind !== "bus.ack" || reply.requestId !== requestId)
                        throw new Error("Telegram Worker readiness reply does not match the probe.");
                    if (!reply.ok)
                        continue;
                    if (reply.protocol?.runtimeBuild !== protocol.runtimeBuild ||
                        !getTelegramBusRegistrationCompatibility({ local: protocol, remote: reply.protocol }).compatible)
                        throw new Error("Telegram Worker readiness reply is incompatible.");
                    return mode;
                }
            }
            await delay(10);
        }
    }
    function assertElected() {
        if (!lifetime.isRunning() || !lifetime.hasClaim() || current() !== endpoint)
            throw new Error("Telegram Worker host registration lost its elected transport.");
    }
    ;
    const ready = currentMode(deadline).catch(error => { void lifetime.stop(); throw error; });
    async function registerHost(ctx, registration, options) {
        const assertAuthority = () => { options?.assertAuthority?.(); assertElected(); };
        assertAuthority();
        const mode = await currentMode();
        assertAuthority();
        const registered = await registration.registerWithLeader(ctx, { busSocketPath: endpoint, busSecret: access[mode] }, { ...options, assertAuthority });
        assertAuthority();
        return registered;
    }
    return {
        ...lifetime, ready, currentMode, registerHost, readPolling: observation.read,
        readHealth(profile, generation) {
            if (lifetime.isRunning() && boot.profile === profile && boot.hostClient.sessionGeneration === generation)
                return observation.readHealth();
        },
        ownsEndpoint: (lock) => lifetime.isRunning() && lifetime.hasClaim() &&
            readTelegramWorkerEndpoint(owner, endpoint, lock) === endpoint,
        /** Adopt the verified Config grant before opening the ordinary recipient registration path. */
        async activateHost(ctx, registration, config, options) {
            const mode = await currentMode();
            const assertCurrent = () => { options?.assertAuthority?.(); assertElected(); };
            const operator = config.observePairedOwner(boot.profile, createHash("sha256").update(boot.workspace.botToken).digest("hex"), assertCurrent);
            if (operator === undefined)
                return "waiting-pairing";
            const assertAuthority = () => { assertCurrent(); if (config.getAllowedUserId() !== operator)
                throw new Error("Telegram Worker host pairing changed during registration."); };
            assertAuthority();
            const registered = await registration.registerWithLeader(ctx, { busSocketPath: endpoint, busSecret: access[mode] }, { ...options, ...(mode === "threaded" && boot.automaticStartup ? { restoreWorkspace: true } : {}),
                recoverConnection: mode === "threaded" && options?.recoverConnection === true, assertAuthority });
            assertAuthority();
            return registered ? "registered" : "refused";
        },
    };
}
/** Lock lifecycle owns epoch release; this port joins preparation or the exact native drain before returning. */
export function createTelegramTransportWorkerHost(deps) {
    let active;
    let activeWorker;
    return {
        isActive: () => active !== undefined && activeWorker?.isRunning() === true,
        readPolling: () => activeWorker?.isRunning() ? activeWorker.readPolling() : undefined,
        ownsWorker: (worker) => activeWorker === worker,
        electedWorker: () => activeWorker,
        hasActivatedHost: (worker) => activeWorker === worker && active?.activated === true,
        ownsEndpoint: (lock) => active !== undefined && activeWorker?.ownsEndpoint(lock) === true,
        start(input) {
            if (active)
                throw new Error("Telegram Worker host still owns a startup or drain.");
            const { isCurrent, currentOwner, timeoutMs, replacedUnresponsive } = input;
            const boot = structuredClone(input.boot), protocol = structuredClone(input.protocol);
            const entry = input.entry && new URL(input.entry);
            let cancelled = false, starting = true;
            let worker;
            let draining;
            const pending = () => !cancelled && isCurrent() && !cancelled;
            const assertPending = () => {
                if (!pending())
                    throw new Error("Telegram Worker host startup was superseded.");
            };
            const started = Promise.resolve().then(async () => {
                assertPending();
                const { journalPath } = boot.owner;
                if (!journalPath || readTelegramWorkerEndpoint(boot.owner, boot.endpoint, currentOwner()) !== undefined)
                    throw new Error("Telegram Worker requires a fresh election and its journal before cursor preparation.");
                // A timed-out takeover can leave a listener behind a journal-only row.
                // Wait before launch, including on retry, unless this CAS spent a bus silence proof.
                if (!replacedUnresponsive) {
                    await waitForTelegramBusListenerClose(boot.endpoint, assertPending, "election");
                    assertPending();
                }
                await deps.prepareCursor(pending, pending, journalPath);
                assertPending();
                const legacyPollingCursor = deps.getLegacyPollingCursor();
                if (legacyPollingCursor !== undefined)
                    throw new Error("Telegram Worker requires prior Config-owned cursor cutover.");
                // The native launch rechecks the exact unclaimed election synchronously before creating the isolate.
                worker = startTelegramTransportWorker({
                    boot: { ...boot, legacyPollingCursor }, protocol, entry, timeoutMs,
                    currentOwner() {
                        const owner = currentOwner();
                        if (starting)
                            assertPending();
                        return owner;
                    },
                });
                await worker.ready;
                if (!worker.isRunning() || !worker.hasClaim() || readTelegramWorkerEndpoint(boot.owner, boot.endpoint, currentOwner()) !== boot.endpoint)
                    throw new Error("Telegram Worker host startup lost its claimed transport.");
                assertPending();
                starting = false;
                activeWorker = worker;
                return worker;
            }).catch(async (error) => {
                // A superseded Pi startup may skip lock rollback. This attempt still owns any isolate it launched.
                try {
                    await worker?.stop();
                }
                catch (drainError) {
                    throw new AggregateError([error, drainError], "Telegram Worker startup failed and drain was not confirmed.");
                }
                throw error;
            });
            const attempt = {
                started,
                stop() {
                    cancelled = true;
                    if (active === attempt)
                        activeWorker = undefined;
                    attempt.activation?.controller.abort();
                    const pendingActivation = attempt.activation?.task.catch(() => { });
                    return draining ??= Promise.all([
                        worker ? worker.stop() : started.then(() => { }, () => { }),
                        pendingActivation,
                    ]).then(() => {
                        active = undefined;
                    });
                },
            };
            active = attempt;
            return started;
        },
        stop: () => active?.stop() ?? Promise.resolve(),
        async activateHost(input) {
            const attempt = active;
            if (!attempt)
                throw new Error("Telegram Worker host is not started.");
            const worker = await attempt.started;
            if (active !== attempt || !worker.isRunning())
                return "superseded";
            const assertCurrent = () => {
                if (active !== attempt || !worker.isRunning() || input.isCurrent?.() === false)
                    throw new Error("Telegram Worker host activation was superseded.");
                input.options?.assertAuthority?.();
            };
            const activate = () => worker.activateHost(input.ctx, input.registration, input.config, {
                ...input.options,
                assertAuthority: assertCurrent,
            });
            // A predecessor heartbeat must not compete with this Worker’s first registration.
            const registered = () => {
                attempt.activated = true;
                return input.onRegistered?.();
            };
            try {
                assertCurrent();
                const first = await activate();
                assertCurrent();
                if (first !== "waiting-pairing" || input.waitForPairing !== true) {
                    if (first === "registered")
                        await registered();
                    return first;
                }
            }
            catch (error) {
                if (active !== attempt || !worker.isRunning())
                    return "superseded";
                throw error;
            }
            if (attempt.activation)
                return "waiting-pairing";
            const controller = new AbortController();
            const pollIntervalMs = input.pollIntervalMs ?? 250;
            if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0)
                throw new Error("Telegram Worker pairing poll interval is invalid.");
            const task = (async () => {
                try {
                    for (;;) {
                        await delay(pollIntervalMs, undefined, { signal: controller.signal });
                        assertCurrent();
                        const result = await activate();
                        assertCurrent();
                        if (result === "registered") {
                            await registered();
                            return;
                        }
                        if (result === "refused")
                            throw new Error("Telegram Worker host registration was refused.");
                    }
                }
                catch (error) {
                    if (controller.signal.aborted || active !== attempt || !worker.isRunning())
                        return;
                    try {
                        input.onError?.(error);
                    }
                    catch { /* Diagnostics cannot change activation authority. */ }
                }
                finally {
                    if (attempt.activation?.controller === controller)
                        attempt.activation = undefined;
                }
            })();
            attempt.activation = { controller, task };
            return "waiting-pairing";
        },
    };
}
/** Integration lifecycle between the elected Worker host and one Pi client session. */
export function createTelegramElectedWorkerConnectionRuntime(deps) {
    const { configStore, lockRuntime, session } = deps;
    const getLeaderEndpoint = () => resolveTelegramBusSocketPath(deps.getEndpoint());
    const host = createTelegramTransportWorkerHost({
        prepareCursor: createTelegramPollingCursorPreparation({
            unifiedInput: true,
            config: configStore,
            references: deps.journalReferences,
            resolveBinding: deps.resolveJournalBinding,
            capturePollingOwner: () => lockRuntime.capturePollingOwner(session),
            onConfigChange: () => deps.onCursorConfigChange("config-persist"),
            onReleaseError: error => deps.recordRuntimeEvent("polling", error, { phase: "legacy-admission-release" }),
        }),
        getLegacyPollingCursor: configStore.getLegacyPollingCursor,
    });
    const currentOwner = () => {
        const state = lockRuntime.getState();
        return state.kind === "active-here" ? state.lock : undefined;
    };
    const observeMode = async (ctx, useRelayed, assertAuthority) => {
        await deps.threadStore.load();
        assertAuthority?.();
        const relayed = useRelayed ? deps.registrationState.getRelayedThreadCapability() : undefined;
        const enabled = typeof relayed === "boolean"
            ? relayed
            : deps.threadStore.getBotState().threadMode === "enabled";
        deps.setTopicModeUnavailable(!enabled);
        deps.setBusPollingStarted(enabled && currentOwner() !== undefined);
        deps.updateStatus(ctx);
    };
    let conflict;
    const startPolling = async (ctx, options, replacedUnresponsive = false) => {
        const ownerState = lockRuntime.getState();
        if (ownerState.kind !== "active-here")
            throw new Error("Telegram Worker host startup requires the elected owner.");
        const owner = { ...ownerState.lock };
        const profileName = configStore.getActiveProfileName();
        const profile = resolveTelegramLockKey(profileName);
        const agentDir = resolveAgentDir();
        const endpoint = getLeaderEndpoint();
        const botToken = configStore.getBotToken();
        const sessionId = deps.getSessionId(ctx), bindingKey = deps.getBindingKey();
        if (!owner.journalPath || !botToken || !sessionId || !bindingKey)
            throw new Error("Telegram Worker host startup identity is unavailable.");
        if (host.isActive()) {
            options?.assertAuthority?.();
            if (!currentOwner() || !lockRuntime.owns(ctx) || !session.isCurrent(ctx, session.getGeneration()) ||
                configStore.getBotToken() !== botToken || deps.getSessionId(ctx) !== sessionId || deps.getBindingKey() !== bindingKey)
                throw new Error("Telegram Worker host startup authority changed.");
            deps.updateStatus(ctx);
            return;
        }
        conflict = undefined;
        const configScope = configStore.captureConnectionScope(profileName, {
            allowCursorCutover: true, allowPairedOwnerObservation: true,
        });
        const generation = session.getGeneration();
        let assertStartup = options?.assertAuthority;
        const isCurrent = () => {
            try {
                assertStartup?.();
                return session.isCurrent(ctx, generation) && deps.getSessionId(ctx) === sessionId &&
                    deps.getBindingKey() === bindingKey && lockRuntime.owns(ctx) && configScope();
            }
            catch {
                return false;
            }
        };
        const boot = {
            agentDir, path: resolveTelegramStatePath(agentDir), profile, owner, endpoint,
            // A transfer can only restore the elected client's existing Thread, never provision or enter Classic.
            automaticStartup: options?.election?.operatorTransfer ? "exact-thread" : options?.automaticStartup,
            hostClient: { sessionId, sessionGeneration: generation, bindingKey },
            groupInterest: getTelegramUpdateHandlerRegistry().groupInterest,
            workspace: {
                botToken, ...(deps.getBotId() !== undefined ? { botId: deps.getBotId() } : {}),
                ...(configStore.get().botUsername !== undefined ? { botUsername: configStore.get().botUsername } : {}),
                ...(configStore.getAllowedUserId() !== undefined ? { operatorUserId: configStore.getAllowedUserId() } : {}),
                displayMode: resolveTelegramThreadDisplayMode(configStore.get()),
                ...(profileName !== undefined ? { profileName } : {}),
            },
        };
        try {
            const worker = await host.start({
                boot, protocol: getTelegramTransportWorkerProtocol(), timeoutMs: 10_000, replacedUnresponsive,
                currentOwner, isCurrent,
            });
            if (lockRuntime.adoptOwnedEndpoint?.(endpoint) !== true)
                throw new Error("Telegram Worker host cannot adopt its elected endpoint.");
            if (!isCurrent())
                throw new Error("Telegram Worker host startup authority changed.");
            await observeMode(ctx, false);
            const outcome = await host.activateHost({
                ctx, registration: deps.registration, config: configStore, waitForPairing: true, pollIntervalMs: 250,
                isCurrent,
                options: {
                    promotion: !!options?.election,
                    recoverConnection: options?.forceFreshLeaderThread === true && !options.automaticStartup && !options.election,
                    assertAuthority() {
                        if (!isCurrent())
                            throw new Error("Telegram Worker host startup authority changed.");
                    },
                },
                onRegistered: async () => { await observeMode(ctx, true); },
                onError: error => deps.recordRuntimeEvent("connection", error, { phase: "worker-host-activation" }),
            });
            if (outcome === "refused" || outcome === "superseded")
                throw new Error(`Telegram Worker host registration was ${outcome}.`);
            // A completed connect intent expires on return. Deferred pairing belongs to the elected session.
            if (outcome === "waiting-pairing")
                assertStartup = undefined;
            // Retire registration and publish locked teardown before yielding to
            // native exit. Otherwise an overlapping connect can roll back this host.
            void worker.waitForConflict().then(async (count) => {
                if (count <= 0 || !worker.isRunning() || !host.ownsWorker(worker))
                    return;
                void worker.stop();
                const assertCurrent = () => {
                    if (!session.isCurrent(ctx, generation) || deps.getSessionId(ctx) !== sessionId ||
                        configStore.getActiveProfileName() !== profileName ||
                        readTelegramWorkerEndpoint(owner, endpoint, currentOwner()) !== endpoint)
                        throw new Error("Telegram Worker conflict ownership changed.");
                };
                assertCurrent();
                conflict = { generation, profile, snapshot: worker.readPolling() };
                deps.registration.stop();
                await deps.onPersistentConflict(ctx, count, { owner, assertCurrent });
            }).catch(error => deps.recordRuntimeEvent("polling", error, { phase: "conflict-stand-down" }));
        }
        catch (error) {
            try {
                await host.stop();
            }
            catch (stopError) {
                throw new AggregateError([error, stopError], "Telegram Worker host startup failed and drain was not confirmed.");
            }
            throw error;
        }
    };
    const registerFollower = async (ctx, owner, options) => {
        const readiness = options?.readiness;
        // The local reader may already have observed history the elected Worker never saw.
        options?.assertAuthority?.();
        try {
            await deps.threadStore.refresh?.();
        }
        catch (error) {
            try {
                deps.recordRuntimeEvent("bus", error, { phase: "follower-readiness-refresh-refused", source: "local" });
            }
            catch { /* Preserve the original refusal. */ }
            throw error;
        }
        options?.assertAuthority?.();
        const registered = await deps.registration.registerWithLeader(ctx, owner, {
            ...(options?.recoverConnection ? { recoverConnection: true } : {}),
            ...(options?.assertAuthority ? { assertAuthority: options.assertAuthority } : {}),
            ...(readiness ? { connectionReadiness: readiness } : {}),
        }).catch(error => {
            if (error instanceof TelegramClassicOnlyError)
                return undefined;
            if (error instanceof TelegramFollowerReadinessExpiredError)
                return "readiness-expired";
            throw error;
        });
        if (registered === true)
            await observeMode(ctx, true);
        return registered;
    };
    let monitorGeneration = 0;
    const capabilityMonitor = {
        start(ctx) {
            const generation = ++monitorGeneration;
            void deps.threadStore.load().then(() => {
                if (generation !== monitorGeneration)
                    return;
                const enabled = deps.threadStore.getBotState().threadMode === "enabled";
                deps.setTopicModeUnavailable(!enabled);
                deps.setBusPollingStarted(enabled && currentOwner() !== undefined);
                deps.updateStatus(ctx);
            }).catch(error => {
                if (generation === monitorGeneration)
                    deps.recordRuntimeEvent("bus", error, { phase: "worker-thread-mode-refresh" });
            });
        },
        stop() { monitorGeneration++; },
    };
    return {
        startPolling,
        getLeaderEndpoint,
        ownsWorkerEndpoint: host.ownsEndpoint,
        recoverWorkerHost(ctx, registration, current) {
            const worker = host.electedWorker(), owner = currentOwner();
            if (!worker || !owner || !worker.ownsEndpoint(owner))
                return undefined;
            if (!host.hasActivatedHost(worker))
                return "activating";
            const assertAuthority = () => {
                if (!current() || !host.ownsWorker(worker) || !worker.ownsEndpoint(owner))
                    throw new Error("Telegram Worker host recovery expired.");
            };
            return worker.registerHost(ctx, registration, { resolveHostTarget: true, assertAuthority }).then(async (registered) => {
                assertAuthority();
                if (registered)
                    await observeMode(ctx, true, assertAuthority);
                return registered;
            });
        },
        capabilityMonitor,
        stop: () => host.stop(),
        registerFollower,
        async restoreFollower(ctx, owner) {
            const registered = await deps.registration.registerWithLeader(ctx, owner, { restoreWorkspace: true });
            if (registered)
                await observeMode(ctx, true);
            return registered;
        },
        stopFollowerRegistration: () => deps.registration.stop(),
        getHandoffLeaderState() {
            const state = lockRuntime.getState();
            if (state.kind === "active-here" && !host.ownsEndpoint(state.lock)) {
                // Lock locality is PID-based. Another Pi instance in this process must
                // authenticate as a peer; a stopped host cannot reclassify itself.
                if (state.lock.instanceId && state.lock.instanceId !== deps.instanceId)
                    return { kind: "active-elsewhere", lock: state.lock };
                return { kind: "inactive" };
            }
            return state;
        },
        readHealth() {
            return host.electedWorker()?.readHealth(resolveTelegramLockKey(configStore.getActiveProfileName()), session.getGeneration());
        },
        readPolling() {
            if (conflict && session.getGeneration() === conflict.generation &&
                resolveTelegramLockKey(configStore.getActiveProfileName()) === conflict.profile &&
                !deps.registrationState.isRegistered())
                return conflict.snapshot;
            return host.readPolling() ?? { phase: "stopped", stopReason: "not-started" };
        },
        async canAutoStartSession(ctx, mode) {
            await deps.threadStore.load();
            const cwd = deps.getCwd(ctx), sessionId = deps.getSessionId(ctx);
            const remembered = cwd !== undefined && sessionId !== undefined && deps.threadStore.hasWorkspaceBinding(cwd, sessionId);
            return remembered || (mode !== "exact-thread" && deps.threadStore.getBotState().threadMode === "disabled");
        },
    };
}
/** A stop requested before isolate startup is still visible; waking the abort wait needs no timer. */
export function observeTelegramTransportWorkerStop(buffer) {
    if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== 2 * Int32Array.BYTES_PER_ELEMENT || buffer.growable)
        throw new Error("Telegram Worker stop cell is invalid.");
    const state = new Int32Array(buffer);
    const controller = new AbortController();
    const isRequested = () => Atomics.load(state, 0) >= STOP_REQUESTED;
    const waiting = Atomics.waitAsync(state, 0, 0);
    if (waiting.async)
        void waiting.value.then(() => controller.abort());
    else
        controller.abort();
    return {
        signal: controller.signal, isRequested,
        reportConflict(count) {
            if (Atomics.compareExchange(state, 1, 0, count) === 0)
                Atomics.notify(state, 1);
        },
        observeClaim() { return Atomics.compareExchange(state, 0, 0, CLAIMED) === 0; },
        standDown() {
            Atomics.compareExchange(state, 0, CLAIMED, STOP_REQUESTED);
            controller.abort();
        },
        confirmDrain(retainUntilExit = false) {
            // The host may request stop after teardown but before it observes native exit.
            // Neither a completed drain without a request nor exit alone permits release.
            if (retainUntilExit && Atomics.compareExchange(state, 0, CLAIMED, DRAINED_AWAITING_STOP) === CLAIMED)
                return;
            Atomics.compareExchange(state, 0, STOP_REQUESTED, DRAIN_CONFIRMED);
        },
    };
}
function allInputKind(entry, operator) {
    const message = entry.update.message;
    if (!message)
        return;
    // Share the strict carrier check only. Custody and delivery keep the original Thread address.
    if (message.message_thread_id !== undefined) {
        const { message_thread_id, is_topic_message, ...carrier } = message;
        if (!Number.isSafeInteger(message_thread_id) || message_thread_id <= 0 ||
            (is_topic_message !== undefined && is_topic_message !== true))
            return;
        entry = { ...entry, update: { ...entry.update, message: carrier } };
    }
    if (message.text === undefined) {
        if (isTelegramUnquotedAllAttachment(entry, operator))
            return "attachment";
        return;
    }
    if (!isTelegramUnquotedAllText(entry, operator) || !message.text.trim())
        return;
    if (!message.text.trimStart().startsWith("/"))
        return "text";
    // Only literal built-ins. The recipient owns queue effects and session confirmations.
    const action = buildTelegramCommandAction(parseTelegramOperatorCommand([message])?.name);
    const name = action.kind === "help" ? action.commandName
        : action.kind === "name" || action.kind === "new" || action.kind === "compact" ||
            action.kind === "continue" || action.kind === "abort" || action.kind === "next" || action.kind === "stop"
            ? action.kind : getTelegramSelectedMenuName(action);
    if (name && message.text === `/${name}`)
        return name;
}
/** Only a copied original with an acknowledged Restore action can spend a waiting command. */
export function createTelegramWorkerRestorePolicy(threaded, protocol, registry) {
    const canRestore = () => threaded && registry.list().every(client => hasTelegramBusSharedCapabilities(protocol, client.protocol, [...TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES,
        TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND, TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION]));
    const isCommand = (kind) => kind === "start" || kind === "abort" || kind === "stop" || kind === "next" || kind === "continue";
    const supports = (client, name) => isCommand(name) && hasTelegramBusSharedCapabilities(protocol, client.protocol, getTelegramBusHeldCommandCapabilities(name));
    return {
        canRestore,
        offer(kind) {
            if (!isCommand(kind) || !canRestore())
                return;
            // The chooser lists all routable clients. Never offer an action only some can honor.
            const clients = registry.list();
            if (clients.length && clients.every(client => supports(client, kind)))
                return kind;
        },
        isSelectedCommandAvailable: supports,
        prepare(original, operator, held, callback, client) {
            const { chooser, copyId, choices } = held;
            if (!canRestore() || !copyId || !chooser.threadId || !callback || original.routingInput?.phase !== "waiting" ||
                !isDeepStrictEqual(original.routingInput.chooser, chooser))
                return;
            const kind = allInputKind(original, operator);
            if (kind === "attachment" && held.albumCopies?.[0] === copyId && chooser.allText === true)
                return { choice: { kind: "prompt" }, current: canRestore };
            const copied = kind === "start" ? chooser.allStartCopyId : chooser.allText && chooser.allText !== true && chooser.allText.copyId;
            if (copied !== copyId)
                return;
            if (kind === "text" || kind === "attachment")
                return { choice: { kind: "prompt" }, current: canRestore };
            const threadId = client.target?.threadId, incarnation = client.registrationIncarnation;
            const message = original.update.message;
            const parsed = message && parseTelegramOperatorCommand([message]);
            if (!isCommand(kind) || !threadId || !incarnation || !parsed || parsed.name !== kind || copyId === message?.message_id)
                return;
            const current = () => canRestore() && supports(client, kind) &&
                choices.matchesCommandRestore(callback, kind, threadId, incarnation);
            if (current())
                return { choice: { kind: "follower", command: parsed }, current };
        },
    };
}
/** Shared input belongs to the elected Pi host, never to the owner of a group topic or another ready peer. */
export function captureTelegramSharedHostRecipient(input) {
    const { host, registry, readyRecipients } = input;
    const follower = registry.get(host.instanceId);
    if (!follower?.registrationIncarnation || !follower.busSocketPath || !matchesTelegramBusWorkerHost(follower, host) ||
        !follower.target || follower.target.chatId !== input.operatorUserId || input.operatorUserId <= 0 ||
        !hasTelegramBusSharedCapabilities(input.protocol, follower.protocol, [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION]))
        return;
    const ownership = getTelegramFollowerTargetOwnership({ target: follower.target, followers: [follower] });
    if (!ownership)
        return;
    const registration = registry.captureRegistration?.(ownership.instanceId, ownership.ownerGeneration);
    const current = () => registration?.() === true && readyRecipients.get(follower.instanceId) === follower.registrationIncarnation;
    if (current())
        return { ownership, socketPath: follower.busSocketPath, current };
}
// A lost forwarding ACK may hide admission. Match the complete wire projection,
// not local reply-anchor symbols or omitted undefined fields. Never settle from this proof.
function matchesAdmittedMessage(row, expected, client, binding, message) {
    const proof = row?.inputClaim ?? row?.inputProvenance;
    return !!row && !!proof && !row.queueHandoff && !row.inputClaim?.handoff &&
        proof.recipientBindingKey === binding &&
        proof.owner.instanceId === client.instanceId && proof.owner.sessionGeneration === client.sessionGeneration &&
        proof.owner.processId === client.pid && proof.owner.processBirthId === client.processBirthId &&
        isDeepStrictEqual(createTelegramUpdateJournalInputSourceDigest(row), expected) &&
        isDeepStrictEqual(proof.executionUpdate, JSON.parse(JSON.stringify({ update_id: expected.updateId, message })));
}
/** The registered IPC attempt is independent of whether settlement owns the source or only reconciles it. */
export function selectTelegramRegisteredTransportAttempt(entry, route, deps) {
    const { registry, readyRecipients, forward, messageOwnership } = deps;
    const follower = registry.getByTarget(route.target);
    if (!follower?.registrationIncarnation || readyRecipients.get(follower.instanceId) !== follower.registrationIncarnation)
        return undefined;
    const ownership = getTelegramFollowerTargetOwnership({ target: route.target, followers: [follower] });
    const registration = ownership && registry.captureRegistration?.(ownership.instanceId, ownership.ownerGeneration);
    const canSend = !!ownership && !!registration && hasTelegramBusSharedCapabilities(deps.protocol, ownership.protocolIdentity, [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION]);
    return {
        targetKey: getTelegramTargetKey(route.target), bindingKey: follower?.profileKey, canSend,
        async send(current, expected) {
            if (!canSend || !ownership || !registration ||
                (route.previousOwner && !isTelegramBusForwardOwnershipCurrent(route.previousOwner, ownership)))
                throw new Error("Current registered transport recipient is unavailable.");
            const assertAuthority = () => {
                if (!current())
                    throw new Error("Original transport authority changed.");
                if (!registration())
                    throw new Error("Original transport recipient changed.");
            };
            const common = { ownership, ctx: undefined, assertAuthority,
                preparedSources: createForwardSourceProof(deps.journalBindingKey, [expected]) };
            const carrier = (value) => ({ ...value, pi_telegram_source_update_id: expected.updateId });
            assertAuthority();
            if (route.kind === "message" && deps.pairingNoticeSource === expected.sourceSha256 && deps.notifyPairing) {
                await deps.notifyPairing(route.target.chatId, route.message.message_id, assertAuthority);
                assertAuthority();
            }
            const result = route.kind === "callback" ? await forward.forwardCallback({ ...common, query: carrier(route.query) })
                : route.kind === "reaction" ? await forward.forwardReaction({ ...common, reactionUpdate: carrier(route.reactionUpdate) })
                    : await (route.kind === "message" ? forward.forwardMessage : forward.forwardEditedMessage)({ ...common, message: carrier(route.message) });
            assertAuthority();
            if (route.kind === "message" || route.kind === "edited-message") {
                let admitted = result.status === "accepted";
                if (!admitted && route.kind === "message" && deps.readAdmittedMessage) {
                    const row = deps.readAdmittedMessage(expected.updateId);
                    assertAuthority();
                    // Retry metadata belongs to the exact forwarding CAS, not to the
                    // immutable input. Queue acquisition can already have removed it.
                    admitted = matchesAdmittedMessage(row, createTelegramUpdateJournalInputSourceDigest(entry), follower, ownership.recipientBindingKey, carrier(route.message));
                }
                if (admitted)
                    messageOwnership.recordRouted({ chatId: route.target.chatId, messageId: route.message.message_id,
                        target: route.target, instanceId: ownership.instanceId });
            }
            if (result.status !== "accepted")
                throw new Error(`Transport forwarding did not settle: ${result.failureClass}.`);
            return registration;
        },
    };
}
function albumKey(row) {
    const message = row.update.message;
    return message?.chat?.type === "private" && typeof message.media_group_id === "string"
        ? getTelegramMediaGroupKey(message) : undefined;
}
function isTransportPending(entry) {
    return (entry.state === "pending" || entry.state === "retry-wait") && !entry.preApprovalExcluded &&
        !entry.inputClaim && !entry.inputProvenance && !entry.privateTextReply;
}
// Only the isolate's forwarding drain is parallel. The Pi worker still owns all session semantics.
const TELEGRAM_TRANSPORT_MAX_IN_FLIGHT = 4;
export function createTelegramTransportDrain(deps) {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && deps.current();
    const lanes = new Map();
    let inFlight = 0;
    let scheduled;
    let retry;
    const record = (error, phase, updateId) => {
        try {
            deps.record("inbound-worker", error, { phase, updateId });
        }
        catch { /* Diagnostics do not own custody or lane progress. */ }
    };
    const scheduleRetry = (at) => {
        if (!Number.isFinite(at))
            return;
        retry = setTimeout(signal, Math.max(1, at - Date.now()));
        retry.unref?.();
    };
    const settle = async (source, isCurrent, failure) => {
        const result = await deps.journalPhase(source.updateId, isCurrent, () => deps.forwarding.reconcileForwarding({
            source: { ...source, journalBindingKey: deps.journalBindingKey }, isCurrent, failure,
        }));
        if (result.kind === "refused")
            throw new Error(`Transport forwarding disposition refused: ${result.reason}.`);
    };
    const run = async (entry, attempt) => {
        const source = createTelegramUpdateJournalEntryDigest(entry);
        let receiptCurrent;
        try {
            receiptCurrent = await attempt.send(current, source);
            if (!receiptCurrent || !current())
                return;
            if (!receiptCurrent())
                throw new Error("Original transport recipient changed.");
        }
        catch (error) {
            if (!current())
                return;
            const classification = classifyTelegramUpdateExecutionFailure(error, entry.updateId, controller.signal);
            await settle(source, current, createTelegramUpdateRetryFailure(entry, classification, Date.now()));
            record(error, "execute", entry.updateId);
            return;
        }
        // Never interpret a failed/unknown completion write as a send failure to retry.
        const accepted = receiptCurrent;
        const valid = () => current() && accepted();
        if (attempt.localDisposition) {
            if (!deps.completeLocal)
                throw new Error("Missing Worker-local disposition authority.");
            await deps.completeLocal(source, valid);
        }
        else
            await settle(source, valid);
    };
    function signal() {
        if (controller.signal.aborted || scheduled || inFlight >= TELEGRAM_TRANSPORT_MAX_IN_FLIGHT)
            return;
        scheduled = setImmediate(() => {
            scheduled = undefined;
            clearTimeout(retry);
            if (!current())
                return;
            let retryAt = Infinity;
            const wakeAt = (at) => { retryAt = Math.min(retryAt, at); };
            try {
                const targets = new Set(lanes.keys());
                const bindings = new Set([...lanes.values()].map(lane => lane.bindingKey));
                const claimed = new Set([...lanes.values()].map(lane => lane.updateId));
                const rows = [...deps.read()].sort((a, b) => a.updateId - b.updateId);
                // Index only this snapshot. No second group timer, queue or retained message bodies.
                const albums = new Map();
                for (const row of rows) {
                    const key = albumKey(row);
                    if (!key)
                        continue;
                    const group = albums.get(key);
                    if (group)
                        group.push(row);
                    else
                        albums.set(key, [row]);
                }
                for (const entry of rows) {
                    if (claimed.has(entry.updateId) || !isTransportPending(entry))
                        continue;
                    const attempt = deps.select(entry, wakeAt, albums.size ? albums.get(albumKey(entry) ?? "") : undefined);
                    if (!attempt || targets.has(attempt.targetKey) || (attempt.bindingKey !== undefined && bindings.has(attempt.bindingKey)))
                        continue;
                    if (entry.nextRetryAtMs !== undefined && entry.nextRetryAtMs > Date.now()) {
                        wakeAt(entry.nextRetryAtMs);
                        // Retain order for live recipients. With no permitted send, later rows may record their own unavailability.
                        if (attempt.canSend) {
                            targets.add(attempt.targetKey);
                            if (attempt.bindingKey !== undefined)
                                bindings.add(attempt.bindingKey);
                        }
                        continue;
                    }
                    targets.add(attempt.targetKey);
                    if (attempt.bindingKey !== undefined)
                        bindings.add(attempt.bindingKey);
                    const lane = {
                        updateId: entry.updateId, bindingKey: attempt.bindingKey,
                    };
                    lanes.set(attempt.targetKey, lane);
                    inFlight++;
                    lane.work = (async () => {
                        try {
                            await run(entry, attempt);
                            lanes.delete(attempt.targetKey);
                        }
                        catch (error) {
                            // Do not reissue on an unknown journal disposition; only this route stays blocked.
                            record(error, "transport-settlement-unknown", entry.updateId);
                        }
                        finally {
                            lane.work = undefined;
                            inFlight--;
                            signal();
                        }
                    })();
                    if (inFlight >= TELEGRAM_TRANSPORT_MAX_IN_FLIGHT)
                        break;
                }
            }
            catch (error) {
                record(error, "transport-journal-observation");
                retryAt = Math.min(retryAt, Date.now() + 1000);
            }
            scheduleRetry(retryAt);
        });
    }
    return {
        signal,
        async stop() {
            controller.abort();
            clearImmediate(scheduled);
            clearTimeout(retry);
            await Promise.all([...lanes.values()].map(lane => lane.work));
        },
    };
}
/**
 * Assemble inside the isolate. The elected Pi is a client of this endpoint, not a local bus port.
 * The stop cell only revokes this incarnation. Host teardown still needs confirmed drain.
 */
export async function runTelegramTransportWorker(boot, stop, compose) {
    if (isMainThread)
        throw new Error("Telegram transport must run inside its elected Worker isolate.");
    if (stop.isRequested())
        return stop.confirmDrain();
    const { agentDir, path, profile, endpoint, hostClient, classicClientSecret } = boot;
    if (boot.workspaceAdmissionIssuer !== undefined)
        adoptTelegramWorkspaceAdmissionIssuer(boot.workspaceAdmissionIssuer);
    if (!classicClientSecret || classicClientSecret === boot.owner.busSecret ||
        !hostClient?.sessionId || !Number.isSafeInteger(hostClient.sessionGeneration) || hostClient.sessionGeneration < 1 || !hostClient.bindingKey)
        throw new Error("Telegram Worker requires its exact host client and authentication scope.");
    const { botToken, profileName, operatorUserId } = boot.workspace;
    const owner = { ...boot.owner };
    const journalPath = owner.journalPath;
    if (!journalPath || resolveTelegramStatePath(agentDir) !== path)
        throw new Error("Telegram Worker requires the elected State and journal storage scope.");
    if (!Object.hasOwn(boot, "legacyPollingCursor") || boot.legacyPollingCursor !== undefined)
        throw new Error("Telegram Worker requires prior Config-owned cursor cutover.");
    if (!owner.instanceId || !botToken || (operatorUserId !== undefined &&
        (!Number.isSafeInteger(operatorUserId) || operatorUserId <= 0)) || resolveTelegramLockKey(profileName) !== profile)
        throw new Error("Telegram Worker requires an exact bot profile.");
    if (resolveTelegramBusSocketPath(endpoint) !== endpoint)
        throw new Error("Telegram Worker endpoint must be resolved before election publication.");
    const election = await claimTelegramElectedWorkerTransport({
        path, profile, owner, endpoint, isBootCurrent: () => !stop.isRequested(),
    }).catch(error => {
        if (!(error instanceof TelegramElectedWorkerStopError))
            throw error;
        return undefined;
    });
    if (!election)
        return stop.confirmDrain();
    if (!stop.observeClaim()) {
        election.seal();
        return stop.confirmDrain();
    }
    const references = createTelegramUpdateJournalReferenceRegistry();
    let authority = election;
    let transition;
    while (!stop.isRequested()) {
        const next = await serveWorkerMode(boot, stop, compose, authority, references, transition, election.replaceMode);
        if (!next)
            break;
        authority = next.authority;
        transition = next;
    }
    stop.confirmDrain();
}
// Each serving generation owns its credentials, registrations and callbacks.
// The election, polling family and reference registry outlive a drained mode.
async function serveWorkerMode(boot, stop, compose, authority, references, transition, replaceMode) {
    const { signal } = stop;
    const { agentDir, path, profile, endpoint, hostClient, classicClientSecret } = boot;
    const { botToken, botId, botUsername, displayMode: bootDisplayMode, profileName } = boot.workspace;
    const owner = { ...boot.owner }, journalPath = owner.journalPath;
    if (!owner.instanceId || !journalPath)
        throw new Error("Telegram Worker mode lost its elected identity.");
    let operatorUserId = transition ? transition.operatorUserId : boot.workspace.operatorUserId;
    let pairingNoticeSource;
    let freshContact;
    // Only an actual append grants fresh routing. Pairing additionally pins the exact journal entry.
    const freshAll = new Map();
    const pinFirstContact = (update) => {
        const album = getTelegramMediaGroupKey(update.message);
        freshContact ??= { ...pollingDigest(update), album };
        // Pairing pins the first journal entry. Only its chat, Thread and group can supply siblings.
        if (album && album === freshContact.album && update.update_id !== freshContact.updateId)
            freshAll.set(update.update_id, { wire: pollingDigest(update).sourceSha256 });
    };
    // Before pairing the same Thread number can occur in multiple private chats.
    // One Worker owns these observations; only Workspace membership survives replacement.
    const routingTabs = new Map();
    const matchesFresh = (row) => {
        const grant = freshAll.get(row.updateId), raw = row.update;
        if (!grant || row.routingInput || row.state !== "pending" || row.queueOwner ||
            (raw.message?.date && Date.now() - raw.message.date * 1000 >= TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS))
            return false;
        return "wire" in grant ? grant.wire === pollingDigest(raw).sourceSha256
            : grant.entry === createTelegramUpdateJournalEntryDigest(row).sourceSha256;
    };
    const registry = createTelegramBusFollowerRegistry();
    // Preserve the difference between the default State namespace and a named profile's owner keys.
    const getTelegramProfile = () => profileName, getAllowedUserId = () => operatorUserId;
    const getCurrentLeaderEpoch = () => authority.isCurrent() ? owner.leaderEpoch : undefined;
    const admissionBinding = createTelegramWorkspaceAdmissionRuntimeBinding({
        getProfileName: getTelegramProfile, getBotToken: () => botToken, getStatePath: () => path,
        owner: { processId: owner.pid, processBirthId: getTelegramProcessBirthIdentity(owner.pid, owner.instanceId) },
    });
    const getWorkspaceAdmission = () => authority.isCurrent() ? admissionBinding.resolve() : undefined;
    const { bus, groupIngress } = compose?.({
        current: authority.isCurrent, assertCurrent: authority.assertCurrent, registry, getWorkspaceAdmission,
    }) ?? { bus: { protocolIdentity: getTelegramTransportWorkerProtocol() } };
    const events = createTelegramRuntimeEventRecorder({ getBotToken: () => botToken });
    const log = createTelegramRuntimeJsonlLog({
        path: resolveTelegramRuntimeLogPath(agentDir), previousPath: resolveTelegramPreviousSharedRuntimeLogPath(agentDir),
        getProfileName: getTelegramProfile,
        // The host owns log rotation. Worker events are append-only under the shared Logs guard.
        captureAuthority: () => undefined, canReset: () => false,
    });
    const recordRuntimeEvent = bus.recordRuntimeEvent ?? ((category, error, details) => {
        try {
            if (category === "api" && error instanceof TelegramApiAuthorityError &&
                Object.getOwnPropertyDescriptor(error, "requestIssued")?.value === false) {
                const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
                if (cause instanceof TelegramFileTransactionBusyError &&
                    Object.getOwnPropertyDescriptor(cause, "message")?.value === "Telegram State SQLite mutex is busy.")
                    details = { ...details, guard: "state" };
            }
        }
        catch { /* Uninspectable errors carry no guard evidence. */ }
        events.record(category, error, details);
        const event = events.getEvents().at(-1);
        if (event)
            log.record(event);
    });
    const withSource = createTelegramJournalSourceSerialization(() => getTelegramJournalSourceMutexPath(resolveTelegramRuntimeDir(agentDir)));
    const journalScope = {
        getProfileName: getTelegramProfile, getBotToken: () => botToken, getBotId: () => botId,
        withSourceSerialization: withSource,
    };
    const resolveSource = createTelegramUpdateJournalRuntimeBindingResolver({
        ...journalScope, getJournalPath: () => journalPath,
        getWorkspaceAdmission() {
            authority.assertCurrent();
            return admissionBinding.resolve();
        },
    });
    let source, threaded;
    let issuanceLoan;
    const api = createDefaultTelegramBridgeApiRuntime({
        getBotToken: () => botToken, getBotScope: () => botUsername ?? (botId === undefined ? undefined : String(botId)),
        isThreadedMode: () => threaded === true, tempDir: resolveTelegramAttachmentsDir(agentDir), recordRuntimeEvent,
        workspaceAdmission: getWorkspaceAdmission,
        captureWorkspaceAuthority: () => authority.isCurrent() ? authority.isCurrent : undefined,
        requestAuthority: {
            assertAuthority: authority.assertCurrent, withRequestIssuance: authority.withRequestIssuance,
            runStateIssuance: (issue, signal) => runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, (loan, sourceUnavailable) => {
                // The final empty-probe clearance runs inside native issuance. Reuse its
                // synchronous State loan instead of trying to acquire the same mutex twice.
                issuanceLoan = loan;
                try {
                    issue(loan, sourceUnavailable);
                }
                finally {
                    issuanceLoan = undefined;
                }
            }, () => !signal?.aborted && authority.isCurrent()),
        },
    });
    const { call: callApi } = api;
    let sharedBot = {}, seesGroups = false;
    const invalidProbe = "Telegram Worker requires fresh bot identity and private Thread capability.";
    const probeBot = async (signal, expectedId = botId) => {
        authority.assertCurrent();
        const bot = await callApi("getMe", {}, { signal, maxAttempts: 1 });
        authority.assertCurrent();
        if (!Number.isSafeInteger(bot.id) || bot.id <= 0 || bot.is_bot !== true ||
            (expectedId !== undefined && expectedId !== bot.id))
            throw new Error(invalidProbe);
        return bot;
    };
    const modeEvidence = (bot) => {
        if (!Object.hasOwn(bot, "has_topics_enabled"))
            return undefined;
        const enabled = getTelegramPrivateThreadCapability(bot);
        if (enabled === undefined)
            throw new Error(invalidProbe);
        return { bot, enabled };
    };
    const skipAutomaticStart = (reason) => {
        authority.assertCurrent();
        recordRuntimeEvent("bus", "Automatic startup no longer matches the remembered Workspace.", {
            phase: "leader-auto-connect-skip", reason,
        });
        authority.seal();
        stop.standDown();
        return undefined;
    };
    let unified;
    try {
        const initial = transition ?? modeEvidence(await probeBot(signal));
        if (!initial) {
            if (boot.automaticStartup)
                return skipAutomaticStart("thread-mode-unknown");
            throw new Error(invalidProbe);
        }
        const { bot, enabled } = initial;
        threaded = enabled;
        sharedBot = { botId: bot.id, botUsername: bot.username ?? botUsername };
        seesGroups = bot.can_read_all_group_messages === true;
        source = resolveSource();
        if (!source)
            throw new Error("Telegram Worker polling source is unavailable.");
        // Settle storage compatibility before any Workspace load, publication or provisioning.
        const viewOptions = {
            version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path: journalPath, profileName, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken, botId }),
            sourceAccess: telegramJournalSourceAccess(journalPath), withSourceSerialization: withSource,
            onRecovery(event) {
                if (event.discardedEntryCount)
                    recordRuntimeEvent("recovery", "Legacy Telegram input discarded during upgrade. Polling cursor preserved.", { phase: "worker-journal-input-reset", discardedEntryCount: event.discardedEntryCount });
                else
                    recordRuntimeEvent("recovery", "Telegram Worker polling journal recovered.", { recoveryKind: event.kind });
            },
            withWriterAdmission(operation) { authority.assertCurrent(); return operation(); },
        };
        unified = transition ? createTelegramUnifiedInputJournalView(viewOptions)
            : await runTelegramJournalStatePhase(authority.withOwnedTransport, authority.isCurrent, () => prepareTelegramUnifiedPollingSource(viewOptions, authority.isCurrent, references));
        if (unified.journalBindingKey !== source.recoveryKey)
            throw new Error("Worker polling source changed.");
    }
    catch (error) {
        authority.seal();
        if (error instanceof TelegramPollingCutoverRefusal ||
            (error instanceof TelegramUpdateJournalError && error.code === "unsupported-version")) {
            // Only a known refusal before publication has no in-flight work to drain.
            if (error instanceof TelegramPollingCutoverRefusal)
                recordRuntimeEvent("recovery", "Polling journal cutover blocked by retained custody. Keep incompatible instances stopped.", { phase: "worker-journal-custody" });
            else
                recordRuntimeEvent("recovery", "Polling journal version is incompatible; use a compatible build. Do not downgrade.", { phase: "worker-journal-version" });
            stop.standDown();
            return undefined;
        }
        // A completed getMe may lose authority to the stop cell before the abort microtask runs.
        // No listener or poll exists yet. A transport failure or election loss alone is not a stop.
        if (stop.isRequested() && error instanceof TelegramApiAuthorityError && error.requestIssued &&
            !Object.hasOwn(error, "cause"))
            return undefined;
        const cause = error instanceof TelegramApiAuthorityError ? error.cause : error;
        if (cause instanceof TelegramElectedWorkerStopError || (signal.aborted &&
            (cause === signal.reason || (cause instanceof Error && cause.name === "AbortError"))))
            return undefined;
        throw error;
    }
    const mode = threaded ? "threaded" : "classic", authSecret = threaded ? owner.busSecret : classicClientSecret;
    const sharedConfig = createTelegramConfigStore({ agentDir, configPath: resolveTelegramConfigPath(agentDir) });
    const resolveAutomaticCleanup = threaded
        ? createTelegramConfigControls(sharedConfig).resolveAutomaticThreadCleanupEnabled
        : undefined;
    let configLoaded = false;
    const loadSharedConfig = async () => {
        if (configLoaded)
            return;
        await sharedConfig.load();
        if (profileName !== undefined && !sharedConfig.activateProfile(profileName))
            throw new Error("Telegram Worker profile configuration is unavailable.");
        configLoaded = true;
    };
    let currentDisplayMode = bootDisplayMode;
    const topicTargetStore = createTelegramTopicTargetStore({
        path, telegramProfile: profileName, canPersist: authority.isCurrent,
        consolidated: {
            captureAuthority: () => authority.isCurrent() ? authority.isCurrent : undefined,
            publishIfOwned: authority.publishIfOwned,
        },
        assertAllocationCurrent: authority.assertCurrent,
        getExternalReservedSlots: assertAllocationCurrent => {
            const admission = getWorkspaceAdmission();
            if (!admission)
                throw new Error("Telegram Worker Workspace admission is unavailable.");
            return admission.listReservedSlots(assertAllocationCurrent);
        },
    });
    await topicTargetStore.load();
    // Local eligibility predates the election and getMe. Recheck before serving;
    // restore-only host registration separately fences provisioning under admission.
    if (!transition && boot.automaticStartup && (threaded
        ? !owner.cwd || !topicTargetStore.hasWorkspaceBinding(owner.cwd, hostClient.sessionId)
        : boot.automaticStartup === "exact-thread")) {
        return skipAutomaticStart(threaded ? "session-binding-unavailable" : "thread-mode-unavailable");
    }
    topicTargetStore.setBotState({
        ...(threaded ? topicTargetStore.getBotState() : {}),
        threadMode: threaded ? "enabled" : "disabled",
        updatedAtMs: Date.now(),
        lastReconcileAction: "worker-startup-mode",
    });
    await topicTargetStore.persist(() => authority.isCurrent());
    const sync = createTelegramSyncStateRuntime();
    const workspaceOperation = createTelegramWorkspaceOperationRuntime({
        getWorkspaceAdmission,
        onReleaseError(error, operationKind) {
            recordRuntimeEvent("bus", error, { phase: "workspace-admission-release", operationKind });
        },
    });
    const sessionSweeper = threaded ? createTelegramSessionFolderSweeper({
        withOwnedTransport: authority.withOwnedTransport,
        serialize: withSource,
        getSessionsDir: () => resolveTelegramSessionsDir(agentDir),
        getBotIdentity: () => createTelegramUpdateJournalBotIdentity({ botToken, botId }),
        getProfileName: getTelegramProfile,
        getKeptSessionIds(protectPending, recentSinceMs) {
            const followers = registry.list();
            return [
                hostClient.sessionId,
                ...followers.map(peer => peer.sessionId),
                ...topicTargetStore.listWorkspaceSessionIdsForSweep({
                    followers, recentSinceMs,
                    protect({ sessionId, recipientBindingKey }) {
                        protectPending(resolveTelegramSessionJournalPath(sessionId, recipientBindingKey, agentDir, profileName));
                    },
                }),
            ];
        },
    }) : undefined;
    const retiredJournalCleanup = threaded ? createTelegramRetiredJournalCleanup({
        store: topicTargetStore,
        runExclusive: workspaceOperation.runExclusive,
        serialize: withSource,
        getDirectory: () => resolveTelegramTempDir(agentDir),
        resolveJournalPath: (source, profile) => resolveTelegramSessionJournalPath(source.sessionId, source.recipientBindingKey, agentDir, profile),
        getProfileName: getTelegramProfile,
        getProfileKey: () => getWorkspaceAdmission()?.getProfileKey(),
        getBotToken: () => botToken,
        getBotId: () => botId,
        getLeaderEpoch: getCurrentLeaderEpoch,
        getGeneration: () => hostClient.sessionGeneration,
        onError() { recordRuntimeEvent("bus", "Retired Workspace journal cleanup deferred.", { phase: "pressure-journal-cleanup" }); },
    }) : undefined;
    const workspaceRestoreStore = createTelegramWorkspaceRestoreResolver({
        getProfileName: () => profileName, getBotToken: () => botToken, threadStore: topicTargetStore,
        protectsQueuedHistory(rows, mode) {
            // Only relocation, before State publication, may use normal bounded source
            // entry. Nested checks, preselection and cleanup remain single-attempt.
            const candidates = rows.filter(row => row.request.source.journalBindingKey === source.recoveryKey);
            return candidates.length > 0 && observeSource(() => withSource(() => unified.readForProtection().entries.some(row => {
                const owner = row.queueOwner;
                return row.state === "queued" && row.queueKind === "prompt" && owner && !owner.handoffId &&
                    candidates.some(prior => owner.instanceId === prior.recipient.instanceId && owner.acquiredAtMs <= prior.createdAtMs);
            }), mode === "relocate" ? undefined : "try"));
        },
    });
    const registrationPorts = threaded ? undefined : {
        provisionFollowerTarget(registration, options) {
            if (registration.instanceId !== owner.instanceId || registration.pid !== owner.pid ||
                registration.sessionId !== hostClient.sessionId || registration.sessionGeneration !== hostClient.sessionGeneration ||
                registration.profileKey !== hostClient.bindingKey || operatorUserId === undefined || !registration.busSocketPath ||
                registration.slot !== undefined || (registration.target !== undefined &&
                (registration.target.chatId !== operatorUserId || registration.target.threadId !== undefined)) ||
                options?.existingWorkspaceBindingOnly)
                throw new Error("Classic Telegram registration requires the elected client and its paired chat.");
            return { chatId: operatorUserId };
        },
    };
    let ready = false;
    const observeSource = (read) => {
        authority.assertCurrent();
        return references.withReference({ referenceClass: "polling-cursor", recoveryKey: source.recoveryKey }, read);
    };
    const tokenDigest = createHash("sha256").update(botToken).digest("hex");
    const withRoutingOwner = (operator, run) => sharedConfig.withPairingAdmission(profile, tokenDigest, (_, owner) => owner === operator ? run() : undefined);
    const stillPaired = (operator) => withRoutingOwner(operator, () => true) === true;
    const messageOwnership = createTelegramBusMessageOwnershipRuntime({
        instanceId: owner.instanceId, getProfileKey: () => profile, listFollowers: registry.list,
    });
    const positions = new Map();
    const electedHost = {
        instanceId: owner.instanceId, pid: owner.pid,
        processBirthId: getTelegramProcessBirthIdentity(owner.pid, owner.instanceId),
        sessionId: hostClient.sessionId, sessionGeneration: hostClient.sessionGeneration,
        bindingKey: hostClient.bindingKey,
    };
    const groupHistory = createTelegramGroupHistoryBuffer();
    groupHistory.observeVisibility(profileName, seesGroups);
    const readAccess = groupIngress?.getProfileAccess ?? (() => sharedConfig.withPairingAdmission(profile, tokenDigest, (_, paired, access) => {
        if (paired !== operatorUserId)
            throw new Error("Telegram shared host pairing changed.");
        return normalizeTelegramProfileAccessConfig(access);
    }));
    const filterGroups = createTelegramGroupHistoryBatchFilter({
        buffer: groupHistory, getActiveProfileName: getTelegramProfile, getAllowedUserId,
        getProfileAccess: readAccess,
        getBotIdentity: () => sharedBot,
        wantsGroupMessages: groupIngress?.wantsGroupMessages ?? (chatId => hasTelegramGroupInterest(boot.groupInterest, chatId)),
        isOwnerAccessCommand: (text, username) => parseTelegramAccessCommand(text, username) !== undefined,
    });
    const filterEphemeralUpdates = updates => updates.some(update => {
        const type = (update.message ?? update.edited_message)?.chat?.type;
        return type === "group" || type === "supergroup";
    }) ? filterGroups(updates) : updates;
    const readInbox = unified.readSnapshot;
    const forward = createTelegramBusForeignOwnedUpdateForwarder({
        socketPath: endpoint, createRequestId: randomUUID, getAuthSecret: () => authSecret,
        validateForwardOwnership: createTelegramBusForwardOwnershipValidator(registry),
        getForwardCommentBatchPosition: message => positions.get(message.pi_telegram_source_update_id),
        recordRuntimeEvent,
    });
    // The client sends its first heartbeat after preparing its recipient journal.
    const readyRecipients = new Map();
    // One paired chat. Reserve the exact message even on a failed redraw, until its original deadline.
    const allViews = new Map();
    // A registered tab shares the bounded lifetime of its choosers, not the ten-second creation window.
    const forgetView = (id) => {
        const entry = allViews.get(id)?.view?.entry;
        allViews.delete(id);
        if (!entry?.target)
            return;
        const key = getTelegramTargetKey(entry.target);
        if (routingTabs.get(key)?.token !== entry.token)
            return;
        for (const slot of allViews.values())
            if (slot.view?.entry?.token === entry.token)
                return;
        routingTabs.delete(key);
    };
    const matchAllTap = (update, operator) => {
        const query = update.callback_query, message = query?.message;
        const held = message?.message_id ? allViews.get(message.message_id)?.view : undefined;
        if (!held || !message || typeof query?.data !== "string")
            return;
        const action = held.choices.parse(query.data);
        if (!action)
            return;
        const { chooser } = held, plan = buildTelegramUpdateExecutionPlanFromUpdate(update, operator);
        const authorized = plan.kind === "callback" && !plan.shouldDeny && !plan.shouldPair && typeof query.id === "string" && !!query.id &&
            query.from.is_bot === false && query.from.id === operator && message.chat.type === "private" && message.chat.id === chooser.chatId &&
            message.message_id === chooser.messageId && !("business_connection_id" in message) && !("direct_messages_topic" in message) &&
            ((!!held.entry && message.message_thread_id === undefined) || message.message_thread_id === chooser.threadId) &&
            Date.now() < held.clock.expiresAtMs;
        // A selected Restore spends the displayed action even if the release ACK is lost.
        // Retire only the duplicate callback; the donor and its original deadline stay protected.
        const displayedRestore = action.choice?.useNewSlot && action.incarnation !== undefined;
        const duplicate = held.cancellationAttempted || (held.selected !== undefined &&
            (action.cancel !== undefined || ((held.completed || displayedRestore) && action.choice?.threadId === held.selected)));
        return { held, action, authorized, duplicate };
    };
    const captureRoutingClients = (operator) => {
        const clients = registry.list().filter(client => client.target?.chatId === operator && client.target.threadId !== undefined &&
            client.registrationIncarnation && readyRecipients.get(client.instanceId) === client.registrationIncarnation &&
            client.protocol?.capabilities.includes(TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION) &&
            Date.now() - client.lastHeartbeatMs < TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS);
        const records = getTelegramRoutableThreadRecords(topicTargetStore.list(), clients.map(client => client.target))
            .filter(record => registry.getByTarget(record.target)?.instanceId === record.instanceId);
        const current = () => operatorUserId === operator && clients.every(client => {
            const live = registry.get(client.instanceId);
            return live && live.registrationIncarnation === client.registrationIncarnation &&
                live.target?.chatId === operator && live.target.threadId === client.target.threadId &&
                Date.now() - live.lastHeartbeatMs < TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS;
        });
        return { records, current };
    };
    // Reconstruct from Workspace at startup and after metadata recovery. Ordinary
    // prune ticks need only the exact revisions blocked before native issuance.
    let reviewStoredTabs = threaded;
    const deferredTabs = new Map();
    const hasWaitingChooser = (target) => [...allViews.values()].some(({ view }) => view && !view.completed && view.chooser.chatId === target.chatId && view.chooser.threadId === target.threadId);
    // Called only under the polling source guard. A staged copy has no cancellation proof.
    const inspectCancelledOriginal = (id, key = source.recoveryKey) => key === source.recoveryKey
        ? source.inspectRoutingCancellations?.().find(row => row.updateId === id && row.journalBindingKey === key && row.originalTarget)
        : undefined;
    const cleanupResolvedTab = async (tab, review, previousGuard) => {
        const { target, operatorUserId: operator, inputs } = tab;
        if (!target || target.chatId !== operator || !inputs?.length || tab.cleanupIssued ||
            tab.source.journalBindingKey !== source.recoveryKey)
            return;
        const orphan = tab.phase === "orphan-cancelled", sessionGeneration = hostClient.sessionGeneration;
        const readers = orphan ? registry.captureOrphanIntentReaderCompatibility?.(bus.protocolIdentity, "cleanup") : undefined;
        if (orphan ? !readers || tab.orphanCancellation?.sessionGeneration !== sessionGeneration ||
            tab.orphanCancellation.executor.instanceId !== owner.instanceId : tab.phase !== "created" || tab.forwardProtocol !== "one-shot-v1")
            return;
        // Cancel-only tabs never earn the scoped Forward exception for retained originals.
        const forwarded = isTelegramTemporaryThreadForwardResolved(tab);
        if (!forwarded && (tab.completedInputs?.length || tab.forwardedInputs?.length || !isTelegramTemporaryThreadFullyResolved(tab)))
            return;
        const current = () => authority.isCurrent() && operatorUserId === operator && !registry.getByTarget(target) &&
            !hasWaitingChooser(target) && (!orphan || !!readers?.());
        const { scope, phase, assertCurrent } = routingScope(operator, current);
        const previous = !isDeepStrictEqual(tab.executor, scope.executor);
        if (!current() || (previous && !review))
            return;
        const census = prepareTelegramThreadCleanupInspection({
            directory: resolveTelegramTempDir(agentDir), profile, pollingPath: journalPath,
            botIdentity: createTelegramUpdateJournalBotIdentity({ botToken, botId }),
            requiredJournalBindingKeys: [source.recoveryKey, ...inputs.map(input => input.journalBindingKey)],
            cleanup: { target, ownInputs: inputs, forwardedTab: forwarded ? { ...tab.source, createdAtMs: tab.createdAtMs } : undefined },
        }, references);
        let blocked;
        const defer = (guard) => {
            blocked = guard;
            deferredTabs.set(tab.token, { revision: tab.revision, guard });
            return false;
        };
        // Record a changed veto after releasing the guards, not on every prune tick.
        const reportDeferred = () => {
            if (blocked && blocked !== previousGuard)
                recordRuntimeEvent("routing", "Temporary Thread cleanup deferred.", {
                    phase: "temporary-thread-cleanup", guard: blocked, threadId: target.threadId, requestIssued: false,
                });
        };
        const withClearInputs = (commit) => {
            const ledger = getWorkspaceAdmission();
            if (!ledger || !current())
                return false;
            // A receipt can already be spent while its exact turn is still active.
            if (ledger.hasActiveTurn(target))
                return defer("turn");
            let entered = false;
            try {
                const clear = observeSource(() => withSource(() => {
                    entered = true;
                    if (!isTelegramThreadCleanupJournalNamespaceClear(census))
                        return false;
                    commit?.();
                    return true;
                }, "try"));
                return clear || defer("journal");
            }
            catch (error) {
                if (entered || !(error instanceof TelegramJournalSourceBusyError))
                    throw error;
                return defer("source");
            }
        };
        // Nothing to publish while protected. A clear preflight never replaces the native census.
        if (review && !withClearInputs())
            return reportDeferred();
        await workspaceOperation.run({ operationKind: "workspace.temporary-thread", operationId: randomUUID(),
            scopes: [{ kind: "profile" }], assertCurrent }, async () => {
            const store = workspaceRestoreStore();
            if (!store || !stillPaired(operator))
                return;
            let issued;
            const isDeferred = (error) => !!blocked && error instanceof TelegramApiAuthorityError && !error.requestIssued;
            const result = await callApi("deleteForumTopic", { chat_id: operator, message_thread_id: target.threadId }, {
                maxAttempts: 1, retrySafety: "non-idempotent", signal, assertAuthority: assertCurrent, isExpectedError: isDeferred,
                issueTemporaryDelete(stateLoan, issue) {
                    // Publish the exact CAS only after the final census. No guard survives the native call.
                    withRoutingOwner(operator, () => withClearInputs(() => {
                        if (!current())
                            return;
                        if (orphan) {
                            const grant = { ...scope, stateLoan, sessionGeneration };
                            issued = store.issueCancelledOrphanThreadCleanup(tab, grant, inspectCancelledOriginal)?.entry;
                            if (issued && store.isTemporaryThreadCleanupCurrent(issued, grant))
                                issue();
                            return;
                        }
                        const cancelled = tab.cancelledInputs?.length ? source.inspectRoutingCancellations?.() : undefined;
                        for (const group of tab.cancelledInputs ?? []) {
                            if (group.journalBindingKey !== source.recoveryKey)
                                return;
                            if (group.updateIds.length === 1 && cancelled?.some(row => row.updateId === group.updateIds[0] &&
                                row.chatId === operator && row.threadId === target.threadId))
                                continue;
                            const expired = source.inspectGroupExpiryForProtection?.(group.updateIds);
                            if (!expired || !group.updateIds.every(id => expired.some(row => row.updateId === id &&
                                row.operatorAuthorityId === `telegram-owner:${operator}`)))
                                return;
                        }
                        if (store.listTemporaryThreads().some(other => other.token !== tab.token && isDeepStrictEqual(other.target, target)))
                            return;
                        // An old executor is evidence, not authority. Adopt only the exact, still-temporary
                        // revision after every protection clears, under the same loan as the one-shot permit.
                        const grant = { ...scope, stateLoan };
                        if (previous && store.inspectTemporaryThreadTarget(tab, grant)?.kind !== "temporary")
                            return;
                        const owned = previous ? store.adoptTemporaryThread(tab, grant) : tab;
                        issued = owned && store.issueTemporaryThreadCleanup(owned, grant)?.entry;
                        if (issued)
                            issue();
                    }));
                },
            }).catch(error => {
                if (!isDeferred(error))
                    throw error;
                reportDeferred();
            });
            if (blocked)
                return;
            const permit = issued;
            if (result !== true || !permit || !stillPaired(operator) || !await phase(grant => orphan
                ? store.retireCancelledOrphanThread(permit, { kind: "confirmed", target }, { ...grant, sessionGeneration })
                : store.retireTemporaryThread(permit, grant)))
                throw new Error("Temporary Thread deletion or retirement was not confirmed.");
            const key = getTelegramTargetKey(target);
            if (routingTabs.get(key)?.token === tab.token)
                routingTabs.delete(key);
        });
    };
    const readRoutingSources = (ids) => observeSource(() => withSource(() => {
        const rows = unified.readForProtection().entries;
        return ids.map(id => rows.find(row => row.updateId === id));
    }));
    const selectRoute = (update, operator) => selectTelegramRegisteredTransportRoute(update, operator, messageOwnership.getForwardOwnership, mode, topicTargetStore.isRetiredWorkspaceTarget);
    let awaitingOwnership = false;
    const routingExecutor = Object.freeze({ instanceId: owner.instanceId, leaderEpoch: String(owner.leaderEpoch) });
    const routingScope = (operator, isCurrent) => {
        const assertCurrent = () => { if (!isCurrent())
            throw new Error("All chooser authority changed."); };
        const scope = { executor: routingExecutor, operatorUserId: operator, isCurrent };
        const phase = async (operation) => {
            let value;
            await runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, stateLoan => {
                authority.assertCurrent();
                value = operation({ ...scope, stateLoan });
            }, () => { assertCurrent(); return true; });
            return value;
        };
        return { scope, phase, assertCurrent };
    };
    // Retry only State/source entry for one synchronous journal transition. Keep
    // Telegram effects, deadlines and any already-entered journal CAS outside retries.
    const journalPhase = async (updateId, current, commit, afterRelease) => runTelegramJournalStatePhase(operation => authority.withOwnedTransport(operation), current, commit, guard => {
        recordRuntimeEvent("inbound-worker", "Waiting for Telegram journal disposition guard.", {
            phase: "transport-settlement-wait", updateId, guard,
        });
    }, afterRelease);
    const pollingReleaseError = (error) => recordRuntimeEvent("polling", error, { phase: "polling-admission-release" });
    const completeLocal = (expected, current) => journalPhase(expected.updateId, current, () => {
        if (!unified.completeTransport(expected, current))
            throw new Error("Exact local transport disposition was refused.");
        positions.delete(expected.updateId);
    });
    const scheduleResolvedTabCleanup = (tab, review = false, previousGuard) => {
        const task = cleanupResolvedTab(tab, review, previousGuard).catch(error => recordRuntimeEvent("routing", error, { phase: "temporary-thread-cleanup" }))
            .then(() => {
            if (tab.phase !== "orphan-cancelled" || tab.cleanupIssued || !authority.isCurrent())
                return;
            const retained = workspaceRestoreStore()?.listTemporaryThreads().find(row => row.token === tab.token);
            if (!retained || (review && !retained.cleanupIssued))
                return;
            recordRuntimeEvent("routing", retained.cleanupIssued
                ? TELEGRAM_ORPHAN_REMOVAL_UNCONFIRMED
                : "Routing cancelled; Thread cleanup is blocked by work protection or unavailable proof.", {
                phase: "orphan-cancel-cleanup-outcome", outcome: retained.cleanupIssued ? "unconfirmed" : "retained",
                chatId: tab.target?.chatId, threadId: tab.target?.threadId,
            });
        }).catch(error => recordRuntimeEvent("routing", error, { phase: "orphan-cancel-observation" }));
        restoreSettlementTasks.add(task);
        void task.finally(() => restoreSettlementTasks.delete(task));
    };
    // A crash can separate donor expiry from Workspace publication. Rebuild only from
    // strict, body-free group evidence, never from absence or from an API outcome.
    let reconcileAfter = 0;
    let reconciling;
    const reconcileExpiredTabs = async (operator, current, eligible, onReconciled) => {
        const { phase } = routingScope(operator, current);
        const store = workspaceRestoreStore(), inspect = source.inspectGroupExpiryForProtection;
        if (!store || !inspect)
            return;
        const journalBindingKey = source.recoveryKey;
        for (const tab of store.listTemporaryThreads()) {
            if (!current())
                return;
            if (tab.source.journalBindingKey !== journalBindingKey || tab.operatorUserId !== operator ||
                !tab.target || tab.phase !== "created" || tab.cleanupIssued ||
                isTelegramTemporaryThreadFullyResolved(tab) || !getTelegramTemporaryThreadInputs(tab).some(group => eligible(group.updateIds)))
                continue;
            const retained = await phase(grant => observeSource(() => withSource(() => {
                // Hold State → source through the exact synchronous publication. The proof
                // cannot outlive this loan, even if a later read observes another family.
                const proofs = new Map();
                return reconcileTelegramTemporaryExpiry(tab, { store, authority: grant, journalBindingKey, operatorUserId: operator,
                    isCurrent: current, adopt: value => isDeepStrictEqual(value.executor, grant.executor) ? value : store.adoptTemporaryThread(value, grant),
                }, group => {
                    if (!eligible(group.updateIds))
                        return;
                    if (!proofs.has(group.updateIds))
                        proofs.set(group.updateIds, inspect(group.updateIds));
                    return proofs.get(group.updateIds);
                });
            }, "try")));
            if (retained)
                onReconciled?.(retained);
        }
    };
    const routingScanDue = () => threaded && operatorUserId !== undefined && !reconciling && Date.now() >= reconcileAfter;
    const recoverRoutingMetadata = (operator, pending, disposed) => {
        const current = () => authority.isCurrent() && operatorUserId === operator;
        const { assertCurrent, phase } = routingScope(operator, current);
        const failed = (label, error) => {
            reconcileAfter = Date.now() + 60_000;
            recordRuntimeEvent("routing", error, { phase: label });
        };
        reconciling = Promise.resolve().then(async () => {
            await workspaceOperation.run({
                operationKind: "workspace.expire-unbound-routing", operationId: randomUUID(), scopes: [{ kind: "profile" }], assertCurrent,
            }, () => reconcileExpiredTabs(operator, current, ids => !ids.some(id => pending.has(id))))
                .catch(error => failed("routing-expiry-recovery", error));
            if (!current())
                return;
            const store = workspaceRestoreStore(), inspect = source.inspectRoutingCancellations, journalBindingKey = source.recoveryKey;
            if (!store || !inspect || !store.listTemporaryThreads().some(tab => tab.source.journalBindingKey === journalBindingKey &&
                tab.operatorUserId === operator && !isTelegramTemporaryThreadFullyResolved(tab) &&
                getTelegramTemporaryThreadInputs(tab).some(group => group.updateIds.some(id => disposed.has(id)))))
                return;
            await workspaceOperation.run({ operationKind: "workspace.cancel-unbound-routing", operationId: randomUUID(),
                scopes: [{ kind: "profile" }], assertCurrent }, () => phase(grant => observeSource(() => withSource(() => {
                // A retained copy alone is a veto, not a commit. Keep the verified discard and Workspace CAS under one loan.
                for (const proof of inspect())
                    if (proof.journalBindingKey === journalBindingKey && disposed.has(proof.updateId))
                        recordTelegramRoutingCancellation(store, grant, proof);
            }, "try"))));
        }).catch(error => failed("routing-cancellation-recovery", error)).finally(() => {
            reconciling = undefined;
            // A publication can commit before losing its ACK. Only the retained frame
            // can trigger inspection; neither success nor failure proves resolution.
            reviewStoredTabs = true;
        });
    };
    const expiryRetries = new Map();
    const freshReplies = new Map();
    const sharedGrants = new Map();
    const remember = (key, grant) => {
        sharedGrants.delete(key);
        sharedGrants.set(key, grant);
        if (sharedGrants.size > 4096)
            sharedGrants.delete(sharedGrants.keys().next().value);
    };
    const sharedRecipient = () => operatorUserId && captureTelegramSharedHostRecipient({
        host: electedHost, registry, readyRecipients, protocol: bus.protocolIdentity, operatorUserId,
    });
    const sharedAttempt = (update) => {
        const recipient = sharedRecipient();
        if (!recipient)
            return;
        const { ownership } = recipient;
        const guest = update.guest_message, query = update.callback_query;
        const message = guest ?? query?.message ?? update.message ?? update.edited_message;
        if ([guest, query, update.message, update.edited_message, update.message_reaction].filter(Boolean).length !== 1 ||
            guest && (typeof guest.guest_query_id !== "string" || !guest.guest_query_id.trim()))
            return;
        if (!message || "business_connection_id" in message || "direct_messages_topic" in message ||
            "sender_chat" in message || "ephemeral_message_id" in message || (!guest && "guest_query_id" in message))
            return;
        const target = guest ? { chatId: guest.chat.id } : parseTelegramGroupTarget({
            chatId: message.chat.id, threadId: "message_thread_id" in message ? message.message_thread_id : undefined,
        });
        if (!target || (!guest && !matchesTelegramGroupChat(message.chat, target)))
            return;
        const address = getTelegramTargetKey(target);
        const key = guest ? "guest:" + guest.guest_query_id : "source:" + address + ":" + message.message_id;
        const parent = query && sharedGrants.get("sent:" + target.chatId + ":" + message.message_id);
        if (query && (!parent?.current() || getTelegramTargetKey(parent.target) !== address)) {
            awaitingOwnership = true;
            return;
        }
        const access = readAccess();
        const route = selectTelegramSharedHostRoute(update, operatorUserId, access, sharedBot);
        const admin = !guest && !query && message.from?.id === operatorUserId &&
            !!parseTelegramAccessCommand((message.text ?? message.caption ?? "").trim(), sharedBot.botUsername);
        const userId = message.from?.is_bot === false ? message.from.id : undefined;
        const grant = (route || admin) && !update.edited_message && userId && (guest || admin ||
            access?.groups?.some(row => row.chatId === target.chatId && row.enabled))
            ? { current: recipient.current, userId, target, admin } : undefined;
        // Unaddressed subscribed messages still go to the host's raw registry. Pi independently
        // enforces sender, addressing and button/requester policy before any semantic admission.
        return {
            targetKey: guest ? key : "group:" + address, bindingKey: electedHost.bindingKey, canSend: true,
            async send(current, expected) {
                const assertAuthority = () => {
                    if (!current() || !recipient.current() || (parent && !parent.current()))
                        throw new Error("Telegram shared recipient changed.");
                };
                assertAuthority();
                const wire = freshReplies.get(expected.updateId);
                if (wire) {
                    freshReplies.delete(expected.updateId);
                    const reply = captureTelegramGroupReplyAddress(update);
                    if (reply && reply.senderId === operatorUserId && pollingDigest(update).sourceSha256 === wire)
                        remember("reply:" + expected.updateId, { current: recipient.current, userId: reply.senderId,
                            target: reply.target, messageId: reply.messageId, admin: false });
                }
                if (grant) {
                    remember(key, grant);
                    if (!guest)
                        remember("group:" + address, grant);
                }
                const common = { ownership, ctx: undefined, assertAuthority,
                    preparedSources: createForwardSourceProof(source.recoveryKey, [expected]) };
                const carrier = { ...message, pi_telegram_source_update_id: expected.updateId };
                const result = query ? await forward.forwardCallback({ ...common, query: { ...query, pi_telegram_source_update_id: expected.updateId } })
                    : await (update.edited_message ? forward.forwardEditedMessage : forward.forwardMessage)({ ...common, message: carrier });
                assertAuthority();
                if (result.status !== "accepted")
                    throw new Error("Telegram shared input was not acknowledged.");
                return recipient.current;
            },
        };
    };
    const registeredTransport = {
        registry, readyRecipients, forward, messageOwnership, protocol: bus.protocolIdentity, journalBindingKey: source.recoveryKey,
        readAdmittedMessage: id => readRoutingSources([id])[0],
        get pairingNoticeSource() { return pairingNoticeSource; },
        async notifyPairing(chatId, messageId, assertAuthority) {
            // Spend before issuance: neither a lost API response nor an admission retry may repeat the notice.
            pairingNoticeSource = undefined;
            try {
                await callApi("sendMessage", {
                    chat_id: chatId, text: TELEGRAM_PAIRED_NOTICE,
                    reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
                }, { signal, assertAuthority, maxAttempts: 1, retrySafety: "non-idempotent" });
            }
            catch (error) {
                recordRuntimeEvent("connection", error, { phase: "pairing-notice" });
            }
        },
    };
    const drainer = createTelegramTransportDrain({
        current: authority.isCurrent,
        read() {
            const snapshot = observeSource(() => readInbox());
            const now = Date.now();
            for (const [id, slot] of allViews)
                if (now >= slot.expiresAtMs)
                    forgetView(id);
            if (freshAll.size || positions.size || freshReplies.size) {
                const pending = new Set(snapshot.entries.filter(isTransportPending).map(row => row.updateId));
                for (const id of freshAll.keys())
                    if (!pending.has(id))
                        freshAll.delete(id);
                for (const id of freshReplies.keys())
                    if (!pending.has(id))
                        freshReplies.delete(id);
                // Unified acquisition stores the batch hint in the recipient projection.
                for (const id of positions.keys())
                    if (!pending.has(id))
                        positions.delete(id);
            }
            if (allViews.size >= TELEGRAM_ROUTING_CHOOSER_LIMIT && operatorUserId !== undefined) {
                // An older pending prompt may precede an already admitted duplicate tap. Unrelated
                // messages with the same Telegram ID must not pin the spent view.
                const addressed = new Set();
                for (const row of snapshot.entries) {
                    if (!row.update.callback_query || !isTransportPending(row))
                        continue;
                    const tap = matchAllTap(row.update, operatorUserId);
                    if (tap?.authorized && tap.duplicate)
                        addressed.add(tap.held);
                }
                for (const [id, slot] of allViews) {
                    if (slot.view?.completed && !addressed.has(slot.view)) {
                        forgetView(id);
                        break;
                    }
                }
            }
            if (operatorUserId !== undefined && routingScanDue()) {
                // A delayed scan must not retry a publication that failed after this snapshot.
                // Absence here is only a filter; strict group evidence is still required under lock.
                reconcileAfter = Infinity;
                if (snapshot.operatorDispositions?.length)
                    recoverRoutingMetadata(operatorUserId, new Set(snapshot.entries.map(row => row.updateId)), new Set(snapshot.operatorDispositions.map(row => row.updateId)));
            }
            return snapshot.entries;
        },
        record: recordRuntimeEvent,
        forwarding: unified, journalBindingKey: source.recoveryKey, journalPhase, completeLocal,
        select(entry, wakeAt, album) {
            const update = entry.update;
            const chat = (update.callback_query?.message ?? update.message ?? update.edited_message)?.chat;
            if (!entry.routingInput && operatorUserId && (update.guest_message || chat?.type === "group" || chat?.type === "supergroup"))
                return sharedAttempt(update);
            const clock = entry.routingInput, recorded = clock?.chooser;
            const addressed = update.message?.message_thread_id;
            const fresh = freshAll.get(entry.updateId);
            const kind = (clock || fresh) && operatorUserId !== undefined ? allInputKind(entry, operatorUserId) : undefined;
            if (clock) {
                const operator = operatorUserId, routing = unified.routingInputs;
                if (!threaded || !routing || operator === undefined || entry.state !== "pending" || entry.queueOwner ||
                    recorded?.chatId !== operator || !recorded.threadId || !matchesTelegramRoutingSource(entry, update.message, operator) ||
                    !update.message || "business_connection_id" in update.message || "direct_messages_topic" in update.message)
                    return undefined;
                // Expiry needs only the matching marker. Redraw below requires separate evidence.
                if (!kind || (addressed !== undefined ? recorded.threadId !== addressed || recorded.allText !== true
                    : kind === "start" ? recorded.allStartCopyId === undefined : !recorded.allText))
                    return undefined;
                const due = expiryRetries.get(entry.updateId) ?? clock.expiresAtMs;
                if (Date.now() >= due)
                    return {
                        targetKey: "all-start", canSend: true,
                        async send(current) {
                            const isCurrent = () => current() && operatorUserId === operator;
                            const { assertCurrent, phase } = routingScope(operator, isCurrent);
                            let committed = false, expiredTab;
                            try {
                                await workspaceOperation.run({ operationKind: "workspace.expire-unbound-routing", operationId: randomUUID(),
                                    scopes: [{ kind: "profile" }], assertCurrent }, async () => {
                                    authority.withOwnedTransport(() => {
                                        routing.expire({ entry, journalBindingKey: source.recoveryKey, operatorUserId: operator, isCurrent });
                                        committed = true;
                                    });
                                    expiryRetries.delete(entry.updateId);
                                    positions.delete(entry.updateId);
                                    forgetView(recorded.messageId);
                                    // The donor is already gone. UI failure can neither resurrect it nor cancel recipient work.
                                    const view = await getTelegramAllInputExpiryView(workspaceRestoreStore(), phase, source.recoveryKey, entry)
                                        .catch(error => { recordRuntimeEvent("routing", error, { phase: "routing-expiry-view-observation" }); });
                                    try {
                                        await reconcileExpiredTabs(operator, isCurrent, ids => ids.includes(entry.updateId), tab => { expiredTab = tab; });
                                    }
                                    catch (error) {
                                        reconcileAfter = Date.now() + 60_000;
                                        recordRuntimeEvent("routing", error, { phase: "routing-expiry-metadata" });
                                    }
                                    if (view)
                                        await callApi("editMessageText", view, { assertAuthority: assertCurrent, signal, maxAttempts: 1, retrySafety: "non-idempotent" });
                                });
                            }
                            catch (error) {
                                if (!committed)
                                    expiryRetries.set(entry.updateId, Date.now() + 60_000);
                                recordRuntimeEvent("routing", error, { phase: committed ? "routing-input-expiry-view" : "routing-input-expiry", updateId: entry.updateId });
                            }
                            // Cleanup takes fresh admission even if the expiry notice was unconfirmed.
                            if (expiredTab && isCurrent())
                                scheduleResolvedTabCleanup(expiredTab);
                            return undefined;
                        },
                    };
                wakeAt(due);
                if (allViews.has(recorded.messageId) || recorded.allText === true || !isWaitingTelegramRoutingInput(entry, Date.now()))
                    return undefined;
            }
            const revive = !!clock;
            if (operatorUserId === undefined) {
                const plan = buildTelegramUpdateExecutionPlanFromUpdate(update);
                if ((plan.kind !== "message" && plan.kind !== "edited-message") || !plan.shouldPair)
                    return undefined;
                const { message } = plan, userId = message.from.id;
                // A retained Thread message or edit cannot grant a Classic DM the Worker could never route.
                if ((!threaded && message.message_thread_id !== undefined) ||
                    message.chat.type !== "private" || message.chat.id !== userId || !Number.isSafeInteger(userId) || userId <= 0 ||
                    !Number.isSafeInteger(message.message_id) || message.message_id <= 0 ||
                    "business_connection_id" in message || "direct_messages_topic" in message)
                    return undefined;
                return {
                    targetKey: "pairing", canSend: true,
                    async send(current, expected) {
                        const assertPublication = () => {
                            if (!current())
                                throw new Error("Telegram Worker pairing lost its execution authority.");
                        };
                        // Pre-entry State contention must not mark the first contact as a failed delivery.
                        // Revalidate the original under State → Config → source before publishing once.
                        await journalPhase(expected.updateId, current, () => {
                            const paired = sharedConfig.publishPairing(profile, tokenDigest, userId, commit => observeSource(() => withSource(() => {
                                const retained = unified.readForProtection().entries
                                    .find(row => row.updateId === expected.updateId);
                                if (!retained || retained.routingInput || retained.state !== entry.state || !isTransportPending(retained) ||
                                    createTelegramUpdateJournalEntryDigest(retained).sourceSha256 !== expected.sourceSha256)
                                    throw new Error("Telegram Worker pairing lost its original source authority.");
                                assertPublication();
                                commit();
                            })), assertPublication);
                            if (!paired)
                                throw new Error("Telegram Worker pairing was refused by the persisted profile.");
                            if (current()) {
                                operatorUserId = userId;
                                if (plan.kind === "message" && plan.shouldNotifyPaired) {
                                    if (!threaded)
                                        pairingNoticeSource = expected.sourceSha256;
                                    else if (freshContact?.updateId === expected.updateId && freshContact.sourceSha256 === pollingDigest(update).sourceSha256) {
                                        if (allInputKind(entry, userId))
                                            freshAll.set(entry.updateId, { entry: expected.sourceSha256 });
                                    }
                                }
                                if (!freshAll.has(expected.updateId))
                                    freshAll.clear();
                                freshContact = undefined;
                            }
                        });
                        return undefined;
                    },
                };
            }
            const tabKey = addressed === undefined ? undefined : getTelegramTargetKey({ chatId: operatorUserId, threadId: addressed });
            const native = tabKey && routingTabs.get(tabKey);
            if (native && native.updateId === entry.updateId && entry.state === "pending" &&
                !entry.queueOwner && native.wire === pollingDigest(update).sourceSha256) {
                const operator = operatorUserId;
                return {
                    localDisposition: true, targetKey: "all-start", canSend: true,
                    async send(current, expected) {
                        if (!stillPaired(operator)) {
                            if (routingTabs.get(tabKey) === native)
                                routingTabs.delete(tabKey);
                            return undefined;
                        }
                        await completeLocal(expected, current);
                        delete native.wire;
                        return undefined;
                    },
                };
            }
            if (fresh && (!kind || !matchesFresh(entry))) {
                freshAll.delete(entry.updateId);
                return undefined;
            }
            if (kind) {
                if (allViews.size >= TELEGRAM_ROUTING_CHOOSER_LIMIT) {
                    for (const slot of allViews.values())
                        wakeAt(slot.expiresAtMs);
                    return undefined;
                }
                const operator = operatorUserId, message = update.message, store = workspaceRestoreStore();
                const inputs = album ?? [entry];
                if (album) {
                    if (inputs[0] !== entry || inputs.length < 2 || inputs.length > 10)
                        return;
                    const due = Math.max(...inputs.map(row => row.admittedAtMs)) + TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS;
                    if (Date.now() < due) {
                        wakeAt(due);
                        return;
                    }
                    if (inputs.some(row => !matchesFresh(row) || allInputKind(row, operator) !== "attachment"))
                        return;
                }
                const ids = inputs.map(row => row.updateId);
                const albumIds = album ? inputs.map(row => row.update.message.message_id) : undefined;
                if (albumIds?.some((id, i) => i > 0 && id <= albumIds[i - 1]))
                    return;
                const routing = unified.routingInputs;
                if (!routing || !store)
                    return undefined;
                const { records, current: clientsCurrent } = captureRoutingClients(operator);
                if (!records.length)
                    return undefined;
                return {
                    targetKey: "all-start", canSend: true,
                    async send(current, expected) {
                        const isCurrent = () => current() && clientsCurrent() && (!revive || isWaitingTelegramRoutingInput(entry, Date.now()));
                        const digest = revive ? createTelegramUpdateJournalEntryDigest({ ...entry, routingInput: undefined }) : expected;
                        const { scope, phase, assertCurrent } = routingScope(operator, isCurrent);
                        const journalBindingKey = source.recoveryKey;
                        if (clock && recorded)
                            allViews.set(recorded.messageId, { expiresAtMs: clock.expiresAtMs });
                        for (const id of ids)
                            freshAll.delete(id);
                        try {
                            await workspaceOperation.run({ operationKind: "workspace.temporary-thread", operationId: randomUUID(),
                                scopes: [{ kind: "profile" }], assertCurrent }, async () => {
                                assertCurrent();
                                const sourceCurrent = () => withRoutingOwner(operator, () => !observeSource(() => inputs.some(row => unified.inspectPendingRetention(row, "current"))));
                                if (!await journalPhase(entry.updateId, isCurrent, sourceCurrent))
                                    return;
                                const match = revive ? undefined : findTelegramImplicitCreation(routingTabs, message, entry.updateId, tab => !tab.wire && (!tab.token || addressed !== undefined) && tab.target.chatId === operator && !registry.getByTarget(tab.target) &&
                                    !topicTargetStore.getWorkspaceBindingByTarget(tab.target) && !topicTargetStore.isRetiredWorkspaceTarget(tab.target), (tab, token) => { tab.token = token; });
                                const token = tabKey && routingTabs.get(tabKey)?.token;
                                let sibling, unboundThreadId;
                                if (addressed !== undefined && (token || !match)) {
                                    // After the last view is gone, only a fully resolved, still unissued tab
                                    // predating the fresh group can re-enter membership under profile admission.
                                    const tabs = store.listTemporaryThreads().filter(tab => tab.target?.chatId === operator && tab.target.threadId === addressed);
                                    const tab = tabs[0];
                                    if ((!tabs.length || (tabs.length === 1 && tab?.phase === "orphan-cancelled" && tab.operatorUserId === operator)) &&
                                        !native && !registry.getByTarget({ chatId: operator, threadId: addressed }) &&
                                        inputs.every(row => {
                                            const member = row.update.message;
                                            return member.is_topic_message === true && (member.date ?? 0) > 0;
                                        })) {
                                        unboundThreadId = addressed;
                                    }
                                    else {
                                        if (tabs.length !== 1 || !tab || tab.phase !== "created" || tab.cleanupIssued || tab.operatorUserId !== operator ||
                                            tab.source.journalBindingKey !== journalBindingKey || tab.forwardProtocol !== "one-shot-v1" || !tab.inputs?.length)
                                            return;
                                        if (token ? !match || tab.token !== token : !isTelegramTemporaryThreadFullyResolved(tab) ||
                                            inputs.some(row => row.updateId <= tab.source.updateId || row.admittedAtMs < tab.createdAtMs ||
                                                (row.update.message?.date ?? 0) < Math.floor(tab.createdAtMs / 1000)))
                                            return;
                                        sibling = tab;
                                    }
                                }
                                const publication = await publishTelegramAllInputChooser({ kind,
                                    native: match, sibling, unboundThreadId,
                                    freshGuard(tab) {
                                        return { signal, assertAuthority: assertCurrent,
                                            issueTemporaryRouting(stateLoan, issue) {
                                                assertCurrent();
                                                if (signal.aborted || tab.operatorUserId !== operator || !isDeepStrictEqual(tab.executor, scope.executor) ||
                                                    !isDeepStrictEqual(tab.source, { journalBindingKey, updateId: entry.updateId }) ||
                                                    !isDeepStrictEqual(tab.inputs, [{ journalBindingKey, updateIds: ids }]) ||
                                                    tab.cleanupIssued || tab.forwardProtocol !== "one-shot-v1")
                                                    return;
                                                const valid = tab.phase === "creating" && !tab.target
                                                    ? topicTargetStore.observeWorkspaceSnapshot(() => store.listTemporaryThreads().some(row => isDeepStrictEqual(row, tab)), undefined, stateLoan)
                                                    : tab.phase === "created" && tab.target?.chatId === operator && !registry.getByTarget(tab.target) &&
                                                        store.inspectTemporaryThreadTarget(tab, { ...scope, stateLoan })?.kind === "temporary";
                                                if (!valid)
                                                    return;
                                                return sharedConfig.withPairingAdmission(profile, tokenDigest, (_, paired) => {
                                                    if (paired !== operator)
                                                        return;
                                                    return observeSource(() => unified.issuePendingRouting(inputs, issue, albumKey));
                                                }, "try");
                                            },
                                        };
                                    },
                                    store, records, messageId: message.message_id, albumIds, sourceSha256: digest.sourceSha256, recorded: entry.routingInput,
                                    canRestore: !revive && (kind === "text" || kind === "attachment") && restorePolicy.canRestore(),
                                    restoreCommand: revive ? undefined : restorePolicy.offer(kind),
                                    authority: { ...scope, isCurrent: () => isCurrent() && stillPaired(operator) }, phase, canCancel: !!source.inspectRoutingCancellations && canRetainTelegramRoutingText(entry, operator),
                                    group: { journalBindingKey, updateIds: ids }, callApi, record: recordRuntimeEvent });
                                if (!publication || (!revive && allViews.has(publication.chooser.messageId)))
                                    return;
                                const tab = publication.entry;
                                if (revive && (!tab || !await phase(grant => store.inspectTemporaryThreadTarget(tab, grant)?.kind === "temporary" && sourceCurrent())))
                                    return;
                                assertCurrent();
                                const clock = revive ? entry.routingInput : await journalPhase(entry.updateId, isCurrent, () => withRoutingOwner(operator, () => routing.arm({
                                    journalBindingKey, entries: inputs, operatorUserId: operator, isCurrent, chooser: publication.chooser, publishedAtMs: publication.publishedAtMs,
                                })[0]?.routingInput));
                                assertCurrent();
                                if (clock?.phase !== "waiting" || !isDeepStrictEqual(clock.chooser, publication.chooser))
                                    return;
                                allViews.set(publication.chooser.messageId, { expiresAtMs: clock.expiresAtMs, view: { ...publication, sources: album ? inputs.map(row => createTelegramUpdateJournalEntryDigest(row)) : [digest], clock } });
                                // Only an acknowledged, source-bound tab can accept addressed follow-ups.
                                // A token excludes it from name/adjacency matching for subsequent All inputs.
                                if (!revive && tab?.target) {
                                    const key = getTelegramTargetKey(tab.target);
                                    if (!routingTabs.has(key))
                                        routingTabs.set(key, { target: tab.target, token: tab.token, updateId: entry.updateId,
                                            createdAtSec: Math.floor(tab.createdAtMs / 1000), name: "" });
                                }
                                await publication.afterArm?.();
                            });
                        }
                        catch (error) {
                            recordRuntimeEvent("routing", error, { phase: "all-start-publication", updateId: entry.updateId });
                        }
                        return undefined;
                    },
                };
            }
            const query = update.callback_query;
            if (query) {
                const operator = operatorUserId, tap = matchAllTap(update, operator);
                if (tap) {
                    if (!tap.authorized)
                        return undefined;
                    const { held, action } = tap, { chooser } = held, { choice } = action;
                    const ownsView = () => allViews.get(chooser.messageId)?.view === held && operatorUserId === operator;
                    if (tap.duplicate)
                        return { localDisposition: true, targetKey: "all-start", canSend: true, async send() { return ownsView; } };
                    if (held.selected !== undefined)
                        return undefined;
                    return {
                        localDisposition: true, targetKey: "all-start", canSend: true,
                        async send(current) {
                            const ownsCallback = () => current() && ownsView();
                            const isCurrent = () => ownsCallback() && (held.completed || Date.now() < held.clock.expiresAtMs);
                            const { phase, assertCurrent } = routingScope(operator, isCurrent);
                            const presentation = { signal, maxAttempts: 1, retrySafety: "non-idempotent",
                                assertAuthority() {
                                    assertCurrent();
                                    // The operator may have unpaired while the preceding chooser edit was in flight.
                                    if (!stillPaired(operator))
                                        throw new Error("All routing operator changed.");
                                } };
                            const answer = async (text) => {
                                let pairedAtIssue = false;
                                try {
                                    await callApi("answerCallbackQuery", { callback_query_id: query.id, text }, {
                                        ...presentation,
                                        assertAuthority() {
                                            // Avoid reacquiring Config inside the synchronous pairing grant.
                                            if (pairedAtIssue)
                                                assertCurrent();
                                            else
                                                presentation.assertAuthority();
                                        },
                                        issueRoutingAnswer(_loan, issue) {
                                            sharedConfig.withPairingAdmission(profile, tokenDigest, (_, paired) => {
                                                if (paired !== operator)
                                                    return;
                                                pairedAtIssue = true;
                                                try {
                                                    issue();
                                                }
                                                finally {
                                                    pairedAtIssue = false;
                                                }
                                            }, "try");
                                        },
                                    });
                                }
                                catch (error) {
                                    recordRuntimeEvent("routing", error, { phase: "all-choice-answer" });
                                }
                            };
                            const removeChooser = async () => {
                                try {
                                    await callApi("deleteMessage", { chat_id: operator, message_id: chooser.messageId }, presentation);
                                }
                                catch (error) {
                                    recordRuntimeEvent("routing", error, { phase: "routing-chooser-delete" });
                                }
                            };
                            let completedTab;
                            let observeLate;
                            const orphanReaders = action.cancel && !held.entry ? registry.captureOrphanIntentReaderCompatibility?.(bus.protocolIdentity) : undefined;
                            const receipt = await workspaceOperation.run({ operationKind: action.cancel ? "workspace.cancel-unbound-routing" : "workspace.temporary-thread", operationId: randomUUID(),
                                scopes: [{ kind: "profile" }], assertCurrent }, async () => {
                                await topicTargetStore.load();
                                assertCurrent();
                                const store = workspaceRestoreStore();
                                const ids = held.sources.map(row => row.updateId);
                                const group = { journalBindingKey: source.recoveryKey, updateIds: ids };
                                // Sibling admission and disposition advance the tab revision, not this group's identity.
                                const prior = held.entry;
                                const tab = prior && store?.listTemporaryThreads().find(value => value.token === prior.token &&
                                    isDeepStrictEqual(value.source, prior.source) && isDeepStrictEqual(value.target, prior.target) &&
                                    isDeepStrictEqual(value.executor, prior.executor) && value.inputs?.some(input => isDeepStrictEqual(input, group)));
                                if (!store || !chooser.threadId || (prior && !tab))
                                    throw new Error("Routing tab membership changed.");
                                const unboundThreadId = chooser.threadId;
                                const currentTab = (grant, expected = tab) => expected
                                    ? store.inspectTemporaryThreadTarget(expected, grant)?.kind === "temporary"
                                    : !registry.getByTarget({ chatId: operator, threadId: unboundThreadId }) &&
                                        store.inspectTemporaryThreadTarget({ unboundThreadId }, grant)?.kind === "unbound";
                                if (!action.cancel && !await phase(grant => currentTab(grant)))
                                    throw new Error("Routing tab ownership changed.");
                                const originals = readRoutingSources(ids).map((row, i) => {
                                    if (!row || !isDeepStrictEqual(row.routingInput, held.clock) ||
                                        createTelegramUpdateJournalEntryDigest({ ...row, routingInput: undefined }).sourceSha256 !== held.sources[i].sourceSha256)
                                        throw new Error("All chooser source changed.");
                                    return row;
                                });
                                const original = originals[0];
                                if (action.cancel !== undefined) {
                                    if (!action.cancel) {
                                        await answer(TELEGRAM_ROUTING_CHOICE_EXPIRED);
                                        return ownsCallback;
                                    }
                                    try {
                                        const confirmed = await phase(grant => withRoutingOwner(operator, () => {
                                            if (!currentTab(grant))
                                                return false;
                                            const journalBindingKey = source.recoveryKey, updateId = original.updateId;
                                            // Spend this view before entering the CAS. A staged copy or unknown outcome cannot authorize a second effect.
                                            held.cancellationAttempted = true;
                                            observeSource(() => unified.abandonPending({ entry: original, expectedCallback: entry, journalBindingKey,
                                                operatorAuthorityId: `telegram-owner:${operator}`, isCurrent }));
                                            positions.delete(updateId);
                                            return observeSource(() => withSource(() => {
                                                const proof = source.inspectRoutingCancellations?.().find(row => row.updateId === updateId &&
                                                    row.chatId === operator && row.threadId === chooser.threadId && row.journalBindingKey === journalBindingKey);
                                                return !!proof && (!tab || recordTelegramRoutingCancellation(store, grant, proof, tab));
                                            }, "try"));
                                        }));
                                        if (!confirmed)
                                            throw new Error("All cancellation was not confirmed.");
                                        if (confirmed !== true)
                                            completedTab = confirmed;
                                        held.completed = true;
                                    }
                                    catch (error) {
                                        recordRuntimeEvent("routing", error, { phase: "all-cancellation" });
                                        if (held.cancellationAttempted) {
                                            reconcileAfter = Date.now() + 60_000;
                                            await answer("Routing cancellation unconfirmed");
                                        }
                                        return ownsCallback;
                                    }
                                    // The chooser has no deletion authority. Only the last explicit human
                                    // discard can request a separate, non-creating orphan intent.
                                    let unconfirmed = false;
                                    const target = { chatId: operator, threadId: unboundThreadId };
                                    if (!tab && !hasWaitingChooser(target) && orphanReaders?.()) {
                                        try {
                                            completedTab = await phase(grant => withRoutingOwner(operator, () => observeSource(() => withSource(() => {
                                                const prior = store.listTemporaryThreads().find(row => isDeepStrictEqual(row.target, target));
                                                if (prior?.cleanupIssued) {
                                                    unconfirmed = true;
                                                    return;
                                                }
                                                const sessionGeneration = hostClient.sessionGeneration;
                                                const current = () => isCurrent() && orphanReaders() && !registry.getByTarget(target) && !hasWaitingChooser(target);
                                                if (prior && prior.phase === "orphan-cancelled" && prior.orphanCancellation?.sessionGeneration === sessionGeneration &&
                                                    prior.executor.instanceId === owner.instanceId && prior.source.journalBindingKey === group.journalBindingKey)
                                                    return prior;
                                                return store.registerCancelledOrphanThread(group, target, randomUUID().replaceAll("-", ""), { ...grant, sessionGeneration, isCurrent: current }, inspectCancelledOriginal, prior);
                                            }, "try"))));
                                        }
                                        catch (error) {
                                            recordRuntimeEvent("routing", error, { phase: "orphan-cancel-intent-registration" });
                                        }
                                    }
                                    try {
                                        await callApi("editMessageText", { chat_id: operator, message_id: chooser.messageId, parse_mode: "HTML",
                                            text: "<b>⛔️ Routing cancelled.</b>", reply_markup: { inline_keyboard: [] } }, presentation);
                                    }
                                    catch (error) {
                                        recordRuntimeEvent("routing", error, { phase: "all-cancellation-view" });
                                    }
                                    await answer(unconfirmed ? "Routing cancelled; tab removal unconfirmed" : "Routing cancelled");
                                    return ownsCallback;
                                }
                                if (!stillPaired(operator))
                                    return ownsCallback;
                                const { records, current: clientsCurrent } = captureRoutingClients(operator);
                                if (choice) {
                                    const record = records.find(record => record.target.threadId === choice.threadId), target = record?.target;
                                    const client = target && registry.getByTarget(target);
                                    const restore = choice.useNewSlot && client && (originals.length === 1 || held.albumCopies?.length === originals.length)
                                        ? restorePolicy.prepare(original, operator, held, query.data, client) : undefined;
                                    if (!record || !target || !client?.registrationIncarnation || action.incarnation !== client.registrationIncarnation ||
                                        (choice.useNewSlot && (!restore || (restore.choice.kind === "follower" && record.owner?.kind !== "manual-follower")))) {
                                        // A stale tap is terminal for this callback only. Retrying it can block every later navigation.
                                        await answer(TELEGRAM_ROUTING_CHOICE_EXPIRED);
                                        return isCurrent;
                                    }
                                    const ownership = getTelegramFollowerTargetOwnership({ target, followers: [client] });
                                    const registered = ownership && registry.captureRegistration?.(ownership.instanceId, ownership.ownerGeneration);
                                    if (!ownership || !registered || !unified.routingInputs)
                                        throw new Error("All destination registration is unavailable.");
                                    const authorized = () => {
                                        const live = registry.getByTarget(target);
                                        return isCurrent() && registered() && (!restore || restore.current()) && !!live && live.registrationIncarnation === client.registrationIncarnation &&
                                            Date.now() - live.lastHeartbeatMs < TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS;
                                    };
                                    const assertRecipient = () => { if (!authorized() || !stillPaired(operator))
                                        throw new Error("All destination registration changed."); };
                                    assertRecipient();
                                    const selection = await journalPhase(original.updateId, authorized, () => {
                                        if (restore) {
                                            const binding = topicTargetStore.getWorkspaceBindingByTarget(target, client.sessionId);
                                            if (!binding || !client.sessionId || !client.registrationGeneration)
                                                return "capacity";
                                            const pressure = store.liveRebindPressure({ binding, owner: record, source: group,
                                                target: { chatId: operator, threadId: unboundThreadId } }, { kind: "follower",
                                                instanceId: client.instanceId, sessionId: client.sessionId, generation: client.registrationGeneration }, routingExecutor);
                                            if (pressure)
                                                return pressure;
                                        }
                                        return withRoutingOwner(operator, () => unified.routingInputs.select({
                                            journalBindingKey: source.recoveryKey, entries: originals, operatorUserId: operator, isCurrent: authorized
                                        }));
                                    });
                                    if (!selection)
                                        return ownsCallback;
                                    if (typeof selection === "string") {
                                        await answer(selection === "queued" ? "Wait for queued work to finish, then tap Restore again" : "Restore is busy, try again later");
                                        return ownsCallback;
                                    }
                                    if (!selection.issued)
                                        throw new Error("All source already selected.");
                                    held.selected = choice.threadId;
                                    assertRecipient();
                                    if (restore) {
                                        // Apply replaces the registry incarnation, not the Pi session. The coordinator
                                        // checks the persisted operator and negotiated capabilities; the source fence
                                        // independently owns the exact polling execution and original deadline.
                                        const selectionCurrent = () => isCurrent() && stillPaired(operator);
                                        const messages = selection.entries.map((selected, i) => bindTelegramPollingRebindPrompt({
                                            entry: selected, sourceUpdateIds: ids, message: selected.update.message, journalBindingKey: source.recoveryKey,
                                            execution: { generation: hostClient.sessionGeneration, signal, updateId: selected.updateId, isCurrent, assertCurrent },
                                            read: () => readRoutingSources(ids)[i],
                                            // Accepted intent, never row absence, spends the donor.
                                            settle(valid, authorize) {
                                                let settled = false;
                                                const waiting = runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, () => {
                                                    authority.assertCurrent();
                                                    settled = authorize() && valid();
                                                }, valid);
                                                return waiting ? waiting.then(() => settled) : settled;
                                            },
                                        }));
                                        const coordinator = await liveRebind.prepareLiveSelection({ record, messages, choice: restore.choice, pollingChooser: held,
                                            pollingCallback: query.data, isCurrent: selectionCurrent }, { chatId: operator, threadId: chooser.threadId }, undefined);
                                        const outcome = coordinator && authorized() ? await coordinator.advance() : "protected";
                                        const finish = async () => {
                                            if (!coordinator || !selectionCurrent())
                                                return;
                                            held.completed = true;
                                            const intent = store.listLiveRebindings().find(row => row.request.operationId === coordinator.operationId);
                                            if (intent?.phase === "released" && !intent.cleanup && intent.inputRelease === "accepted")
                                                liveRebind.scheduleLiveRebindCleanup(coordinator.operationId, "follower", undefined);
                                            await removeChooser();
                                        };
                                        if (outcome !== "released") {
                                            if (outcome === "unknown" && coordinator && held.commandReference)
                                                observeLate = async () => { if (await coordinator.observeLateCommand())
                                                    await finish(); };
                                            if (!observeLate)
                                                await answer("Live rebind is unconfirmed; this choice never replays issued input");
                                            return ownsCallback;
                                        }
                                        await finish();
                                        await answer("Restored");
                                        return ownsCallback;
                                    }
                                    // Journal selection is the one-shot grant. Only a temporary tab also owns Workspace disposition.
                                    const issued = tab && await phase(grant => store.recordTemporaryThreadForwardIssued(tab, group, { ...grant, isCurrent: authorized }));
                                    if (tab && !issued)
                                        throw new Error("All source Forward was refused.");
                                    const selected = selection.entries;
                                    if (!isDeepStrictEqual(readRoutingSources(ids), selected))
                                        throw new Error("Selected All source changed.");
                                    const selectedDigests = selected.map(row => createTelegramUpdateJournalEntryDigest(row));
                                    const copyIds = selected.length === 1 ? held.copyId && [held.copyId] : held.albumCopies;
                                    const routed = await publishTelegramReroutedAllInput(selected.map(row => row.update.message), copyIds || undefined, target, () => authorized() && stillPaired(operator), callApi, recordRuntimeEvent);
                                    assertRecipient();
                                    if (!isDeepStrictEqual(readRoutingSources(ids), selected) ||
                                        !await phase(grant => currentTab({ ...grant, isCurrent: authorized }, issued)))
                                        throw new Error("All Forward authority changed during destination publication.");
                                    const messages = routed.map((message, i) => ({ ...message, pi_telegram_source_update_id: ids[i] }));
                                    const result = await forward.forwardMessage({ ctx: undefined, ownership, assertAuthority: assertRecipient,
                                        message: messages.length === 1 ? messages[0] : messages,
                                        preparedSources: createForwardSourceProof(source.recoveryKey, selectedDigests) });
                                    assertRecipient();
                                    const retained = new Map(unified.readSnapshot().entries.map(row => [row.updateId, row]));
                                    const kind = allInputKind(original, operator);
                                    if (kind === "continue" || kind === "text" || kind === "attachment") {
                                        // A missing ACK can hide durable admission. Require the complete original
                                        // packet and its exact destination projection for reaction routing only.
                                        const album = messages.length > 1 && messages.map(message => message.message_id);
                                        if (result.status === "accepted" || ids.every((id, i) => {
                                            return matchesAdmittedMessage(retained.get(id), selectedDigests[i], client, ownership.recipientBindingKey, album ? { ...messages[i], [TELEGRAM_FOLLOWER_ALBUM_FIELD]: album } : messages[i]);
                                        })) {
                                            for (const message of routed)
                                                recordFollowerMessageOwnership({ follower: client, target, chatId: operator, messageId: message.message_id });
                                        }
                                    }
                                    if (result.status !== "accepted")
                                        throw new Error("All destination receipt is unconfirmed.");
                                    // The recipient already owns (or has spent) these rows. Never
                                    // convert a destination ACK into permission to erase a claim.
                                    for (const id of ids) {
                                        const row = retained.get(id);
                                        if (row && !row.inputClaim && !row.inputProvenance)
                                            throw new Error("All destination custody is unconfirmed.");
                                    }
                                    held.completed = true;
                                    if (issued) {
                                        completedTab = await phase(grant => store.recordTemporaryThreadInputCompletion(issued, group, grant));
                                        if (!completedTab)
                                            throw new Error("All source completion was not recorded.");
                                    }
                                    else
                                        await removeChooser();
                                    await answer("Sent");
                                    return isCurrent;
                                }
                                const assertAuthority = () => {
                                    presentation.assertAuthority();
                                    if (!clientsCurrent())
                                        throw new Error("All chooser clients changed.");
                                };
                                const view = held.choices.prepare(action.menu, records, registry, target => topicTargetStore.getWorkspaceBindingByTarget(target)?.displayTitle);
                                try {
                                    await editTelegramAllInputChooser(callApi, chooser, view, { assertAuthority, signal });
                                    view.acknowledge();
                                }
                                catch (error) {
                                    // The old view was already invalidated. An uncertain edit cannot be replayed as a new tap.
                                    recordRuntimeEvent("routing", error, { phase: "all-navigation-edit" });
                                    return ownsCallback;
                                }
                                try {
                                    await callApi("answerCallbackQuery", { callback_query_id: query.id }, { ...presentation, assertAuthority });
                                }
                                catch (error) {
                                    recordRuntimeEvent("routing", error, { phase: "all-navigation-answer" });
                                }
                                // Only this callback was consumed. The original remains waiting under its first deadline.
                                return ownsCallback;
                            });
                            // Neither the callback lane nor its Workspace lease waits for the recipient queue.
                            if (observeLate) {
                                const task = observeLate().catch(error => recordRuntimeEvent("routing", error, { phase: "live-rebind-late-ack" }));
                                restoreSettlementTasks.add(task);
                                void task.finally(() => restoreSettlementTasks.delete(task));
                                await answer("Live rebind is unconfirmed; this choice never replays issued input");
                            }
                            if (completedTab)
                                scheduleResolvedTabCleanup(completedTab);
                            return receipt;
                        },
                    };
                }
            }
            const route = selectRoute(update, operatorUserId);
            if (!route) {
                if (update.callback_query || update.message_reaction)
                    awaitingOwnership = true;
                return undefined;
            }
            if (route.kind === "retired") {
                // Terminal disposition, not a recipient ACK. Recheck the veto through the exact source CAS.
                return {
                    localDisposition: true, targetKey: getTelegramTargetKey(route.target), canSend: true,
                    async send() { return () => topicTargetStore.isRetiredWorkspaceTarget(route.target); },
                };
            }
            return selectTelegramRegisteredTransportAttempt(entry, route, registeredTransport);
        },
    });
    const recordFollowerMessageOwnership = record => {
        const stored = messageOwnership.recordFollower(record);
        // A tap or reaction may already be journaled while the send response is in flight.
        if (awaitingOwnership) {
            awaitingOwnership = false;
            drainer.signal();
        }
        return stored;
    };
    const polling = createTelegramPollingControllerState();
    const observation = pollingObservation(boot.pollingBuffer);
    let cursorStopped = false;
    const { admission } = createTelegramDurablePollingRuntimeAssembly({
        state: polling,
        onPersistentConflict: (_ctx, count) => stop.reportConflict(count),
        onPollingStateChange: () => observation.publish(polling, cursorStopped),
        canStart: authority.isCurrent,
        hasBotToken: () => true, getConfig: () => ({ botToken }),
        deleteWebhook: api.deleteWebhook, getUpdates: api.getUpdates, recordRuntimeEvent,
        captureProbeScope() {
            const operator = operatorUserId;
            if (threaded || !operator)
                return undefined;
            const { runtimeKey, recoveryKey } = source;
            const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken, botId });
            const current = () => {
                if (!authority.isCurrent() || operatorUserId !== operator ||
                    topicTargetStore.getBotState().threadMode !== "disabled" ||
                    topicTargetStore.listWorkspaceBindings().length || topicTargetStore.listPendingProvisions().length)
                    return false;
                const live = resolveSource();
                return live?.runtimeKey === runtimeKey && live.recoveryKey === recoveryKey;
            };
            return {
                runtimeKey, recoveryKey, current,
                clearanceRevision() {
                    const restore = workspaceRestoreStore();
                    if (!current() || !restore || !topicTargetStore.isClassicPollingWorkspaceClear(restore, issuanceLoan))
                        return undefined;
                    if (!isTelegramThreadCleanupJournalNamespaceClear(prepareTelegramThreadCleanupInspection({
                        directory: resolveTelegramTempDir(agentDir), profile, botIdentity, pollingPath: journalPath,
                        requiredJournalBindingKeys: [recoveryKey],
                    }, references)))
                        return undefined;
                    const file = observeSource(readInbox);
                    if (!file || file.entries.length || file.sourceCompletions?.length || file.operatorDispositions?.length)
                        return undefined;
                    return file.revision ?? 0;
                },
                async withEmptyProbe(run) {
                    if (!current())
                        return false;
                    return observeSource(() => run({ readCursorSource: readInbox, readLowCursorStop: unified.readLowCursorStop,
                        completeEmptyProbe: (...args) => authority.withOwnedTransport(() => unified.completeEmptyProbe(...args)), current }));
                },
            };
        },
        prepareUpdateBatch(updates, addedUpdateIds) {
            const operator = operatorUserId;
            if (operator && addedUpdateIds?.length)
                for (const update of updates) {
                    if (update.message?.from?.id === operator && update.message.chat.id < 0 && addedUpdateIds.includes(update.update_id) &&
                        captureTelegramGroupReplyAddress(update))
                        freshReplies.set(update.update_id, pollingDigest(update).sourceSha256);
                }
            // A repeated polling suffix cannot turn a historical All row into a fresh prompt.
            if (threaded && addedUpdateIds?.length) {
                for (const update of updates) {
                    const message = update.message;
                    if (message?.chat.type !== "private" || message.from?.is_bot !== false || message.from.id !== message.chat.id ||
                        "business_connection_id" in message || "direct_messages_topic" in message || !addedUpdateIds.includes(update.update_id))
                        continue;
                    if (message.message_thread_id !== undefined) {
                        if (operator !== undefined && message.chat.id !== operator)
                            continue;
                        const event = getTelegramTopicLifecycleUpdate(message);
                        if (!event) {
                            // Check every member before grouping; the chooser matches only the first carrier.
                            const target = { chatId: message.chat.id, threadId: message.message_thread_id };
                            const tab = routingTabs.get(getTelegramTargetKey(target));
                            if (message.date !== undefined && Number.isSafeInteger(message.date) &&
                                (tab ? tab.updateId < update.update_id && message.date >= tab.createdAtSec
                                    : Number.isSafeInteger(target.threadId) && target.threadId > 0) &&
                                !registry.getByTarget(target) && !topicTargetStore.getWorkspaceBindingByTarget(target) &&
                                !topicTargetStore.isRetiredWorkspaceTarget(target)) {
                                if (operator !== undefined)
                                    freshAll.set(update.update_id, { wire: pollingDigest(update).sourceSha256 });
                                // A native creation identifies a tab, not another pairing source.
                                else if (tab || (message.is_topic_message === true && message.date > 0))
                                    pinFirstContact(update);
                            }
                            continue;
                        }
                        const { target } = event, created = message.forum_topic_created;
                        const key = getTelegramTargetKey(target);
                        routingTabs.delete(key);
                        if (!message.date || !Number.isSafeInteger(message.date) || message.date <= 0)
                            continue;
                        const active = new Set(Array.from(allViews.values(), slot => slot.view?.entry?.token));
                        let observations = 0;
                        for (const [id, tab] of routingTabs) {
                            if (tab.token && active.has(tab.token))
                                continue;
                            if (!tab.wire && message.date - tab.createdAtSec > TELEGRAM_IMPLICIT_ALL_INPUT_WINDOW_SEC)
                                routingTabs.delete(id);
                            else
                                observations++;
                        }
                        if (event.kind === "created" && created && typeof created === "object" && "is_name_implicit" in created &&
                            created.is_name_implicit === true && Number.isSafeInteger(target.threadId) && target.threadId > 0 &&
                            Number.isSafeInteger(message.message_id) && message.message_id > 0 && Object.keys(update).length === 2 &&
                            Object.keys(message).every(key => ["chat", "from", "date", "message_id", "message_thread_id", "is_topic_message", "forum_topic_created"].includes(key)) &&
                            observations < TELEGRAM_ROUTING_CHOOSER_LIMIT) {
                            routingTabs.set(key, { target, updateId: update.update_id, createdAtSec: message.date,
                                name: "name" in created && typeof created.name === "string" ? created.name : "", wire: pollingDigest(update).sourceSha256 });
                        }
                        continue;
                    }
                    if (operator === undefined) {
                        pinFirstContact(update);
                        if (!freshContact?.album)
                            break;
                        continue;
                    }
                    // Freshness is independent of content; allInputKind owns eligibility for both pairing paths.
                    if (message.chat.id === operator)
                        freshAll.set(update.update_id, { wire: pollingDigest(update).sourceSha256 });
                }
            }
            if (operator === undefined)
                return;
            visitTelegramForwardCommentPairs(updates, (comment, forwarded) => {
                const first = selectRoute(comment, operator), second = selectRoute(forwarded, operator);
                if (!first || !second || first.kind === "retired" || second.kind === "retired")
                    return;
                positions.set(comment.update_id, "comment");
                positions.set(forwarded.update_id, "forward");
            });
        },
        // Pi owns status/presence. Worker startup is not activity and must not emit typing.
        updateStatus() { }, stopTypingLoop() { },
        journal: {
            capturePollingAppend: current => ({
                // The API already checks this same election at every request boundary, including under State.
                ordinaryGuard: {
                    request: api.getUpdates,
                    assertGeneration() { if (!current())
                        throw new Error("Telegram polling request authority changed."); },
                },
                current: () => current() && authority.isCurrent(),
                assertBootstrap(cursor) {
                    if (!current())
                        throw new Error("Worker bootstrap generation changed.");
                    authority.assertCurrent();
                    unified.assertBootstrap(cursor);
                },
                async bootstrap(cursor) {
                    const active = () => current() && authority.isCurrent();
                    const ledger = getWorkspaceAdmission();
                    if (!ledger)
                        throw new Error("Missing Worker bootstrap admission.");
                    await runWithTelegramWorkspaceAdmissionsAsync({
                        ...telegramJournalAppendAdmission(ledger, journalPath, [], cursor),
                        assertCurrent: authority.assertCurrent,
                        onReleaseError: pollingReleaseError,
                        async operation(assertLeasesCurrent) {
                            if (!assertLeasesCurrent)
                                throw new Error("Missing Worker bootstrap lease observation.");
                            await journalPhase(cursor ?? 0, active, () => {
                                assertLeasesCurrent();
                                return unified.bootstrap(cursor, active);
                            });
                        },
                    });
                },
                async append(updates, polling) {
                    const { expectedCursor, cursor, evidence, cutover } = polling;
                    const ledger = getWorkspaceAdmission();
                    if (!ledger || !evidence)
                        throw new Error("Worker polling cursor proof is unavailable.");
                    const isCurrent = () => current() && authority.isCurrent() && (!cutover || cutover.current());
                    let retained;
                    const append = () => unified.appendPollingBatch({
                        updates, expectedCursor, cursor, evidence, cutover, isCurrent, preventRetry: polling.preventRetry,
                        filterEphemeralUpdates: packet => retained ??= filterEphemeralUpdates(packet),
                        withPairingAdmission: publish => sharedConfig.withPairingAdmission(profile, tokenDigest, (excluded, operator) => {
                            // Automatic first contact is not the opt-in manual approval policy.
                            // Keep its original eligible for the fenced pairing transaction below.
                            if (operator !== operatorUserId || excluded !== (operator === undefined))
                                throw new Error("Worker operator changed before admission.");
                            return publish(false);
                        }),
                    });
                    await runWithTelegramWorkspaceAdmissionsAsync({
                        ...telegramJournalAppendAdmission(ledger, journalPath, updates, cursor),
                        assertCurrent: authority.assertCurrent,
                        onReleaseError: pollingReleaseError,
                        async operation(assertLeasesCurrent) {
                            if (!assertLeasesCurrent)
                                throw new Error("Missing Worker polling lease observation.");
                            if (cutover && (cutover.runtimeKey !== source.runtimeKey || !isCurrent() ||
                                cutover.clearanceRevision?.() !== cutover.revision))
                                throw new Error("Worker polling cutover clearance changed.");
                            await journalPhase(cursor, isCurrent, () => {
                                assertLeasesCurrent();
                                return append();
                            }, result => { if (isCurrent())
                                polling.prepare(result); });
                        },
                    });
                },
            }),
            getPollingSnapshot: () => observeSource(() => {
                const { acceptedThroughUpdateId, pollingBatch, emptyProbeStop } = readInbox();
                return { acceptedThroughUpdateId, pollingBatch, emptyProbeStop };
            }),
            getAcceptedThroughUpdateId: () => observeSource(() => readInbox().acceptedThroughUpdateId),
            // Outside State and family exclusion, a competing survivor may briefly own the source.
            readLowCursorStop: () => observeSource(() => {
                const stop = unified.readLowCursorStop("standalone");
                authority.assertCurrent();
                return stop;
            }),
            recordLowCursorStop: evidence => observeSource(() => {
                const input = { ...evidence, isCurrent: () => authority.isCurrent() && evidence.isCurrent() };
                return authority.withOwnedTransport(() => unified.recordLowCursorStop(input));
            }),
            getEntryCount: () => observeSource(() => readInbox().entries.length),
            getBootstrapEntryCount: () => observeSource(() => readInbox().entries.length),
            onSessionStart: async () => { drainer.signal(); },
            signalWorker: drainer.signal,
        },
    });
    const authorizePrivateCall = createTelegramFollowerApiCallAuthorizer({
        isMessageOwned: messageOwnership.isOwnedByFollower,
    });
    // Companion receipts do not grant Group Mode, message ownership or subsequent edits.
    const groupPublication = (method, body) => {
        const meta = body.pi_telegram_group_delivery;
        if (!meta || typeof meta !== "object" || typeof meta.id !== "string" || !/^[0-9a-f]{32}$/u.test(meta.id) ||
            typeof meta.part !== "number" || !Number.isSafeInteger(meta.part) || meta.part < 0 || !operatorUserId)
            return;
        const target = parseTelegramGroupTarget({ chatId: body.chat_id, threadId: meta.threadId });
        const reply = meta.updateId !== undefined, lookup = method === "getChat";
        if (!target || reply && !Number.isSafeInteger(meta.updateId) || lookup !== (!reply && meta.part === 0) ||
            !lookup && (method !== "sendMessage" || body.message_thread_id !== target.threadId ||
                typeof body.text !== "string" || !body.text || body.parse_mode !== undefined && body.parse_mode !== "HTML") ||
            !sharedConfig.authorizeCurrentGroupDelivery(profile, tokenDigest, operatorUserId, reply ? "group-reply" : "group-message", target))
            return;
        const prefix = "publication:" + meta.id + ":" + (meta.updateId ?? "new") + ":";
        return { target, lookup, key: reply && !meta.part ? "reply:" + meta.updateId : prefix + meta.part,
            next: prefix + (meta.part + 1), operator: operatorUserId };
    };
    const authorizeFollowerApiCall = input => {
        const { follower, method, args } = input;
        const [apiMethod, raw] = args;
        const body = raw;
        const guest = apiMethod === "answerGuestQuery" || body?.inline_message_id !== undefined;
        if (!guest && apiMethod !== "telegram.groupHistory" && !(Number(body?.chat_id) < 0))
            return authorizePrivateCall(input);
        if (!body || !matchesTelegramBusWorkerHost(follower, electedHost) || !sharedRecipient() ||
            follower.registrationIncarnation !== readyRecipients.get(follower.instanceId) ||
            !isTelegramBusGuardedCall(method, args, false) || "business_connection_id" in body ||
            "direct_messages_topic_id" in body || !operatorUserId)
            return false;
        if ("pi_telegram_group_delivery" in body)
            return !guest && !!groupPublication(apiMethod, body);
        const access = readAccess();
        if (guest) {
            if ("chat_id" in body || "message_thread_id" in body || "message_id" in body)
                return false;
            const answer = apiMethod === "answerGuestQuery";
            if (!answer && apiMethod !== "editMessageText" && apiMethod !== "editMessageMedia")
                return false;
            const id = answer ? body.guest_query_id : body.inline_message_id;
            const grant = typeof id === "string" && sharedGrants.get((answer ? "guest:" : "inline:") + id);
            return !!grant && grant.current() && evaluateTelegramSenderAccess({ surface: "guest",
                userId: grant.userId, chatId: grant.target.chatId, allowedUserId: operatorUserId, access }).kind === "allow";
        }
        const chatId = body.chat_id, threadId = body.message_thread_id;
        if (typeof chatId !== "number" || (threadId !== undefined && typeof threadId !== "number"))
            return false;
        const target = parseTelegramGroupTarget({ chatId, threadId });
        if (!target)
            return false;
        const address = getTelegramTargetKey(target);
        const reply = body.reply_parameters;
        if (reply?.chat_id !== undefined && reply.chat_id !== chatId)
            return false;
        const lookup = apiMethod === "telegram.groupHistory" || apiMethod === "sendChatAction";
        const sending = apiMethod === "sendMessage" || apiMethod === "sendRichMessage";
        if (!lookup && !sending && apiMethod !== "editMessageText" && apiMethod !== "editMessageReplyMarkup" && apiMethod !== "deleteMessage")
            return false;
        if (body.pi_telegram_group_source_id !== undefined && (!sending || reply !== undefined))
            return false;
        const id = sending ? reply?.message_id ?? body.pi_telegram_group_source_id : body.message_id;
        if (!lookup && (!Number.isSafeInteger(id) || Number(id) <= 0))
            return false;
        const grant = sharedGrants.get(lookup ? "group:" + address : sending ? "source:" + address + ":" + id
            : "sent:" + chatId + ":" + id);
        return !!grant && grant.current() && (threadId === undefined && !sending && !lookup || getTelegramTargetKey(grant.target) === address) &&
            (grant.admin && !lookup || access?.groups?.some(row => row.chatId === chatId && row.enabled) === true) &&
            evaluateTelegramSenderAccess({ surface: "group", userId: grant.userId, chatId, allowedUserId: operatorUserId, access }).kind === "allow";
    };
    const isChannelId = (value) => typeof value === "number" && Number.isSafeInteger(value) && value < 0;
    const authorizeChannelDelivery = (requestedChannel, confirmedChannelId) => {
        const operator = operatorUserId;
        if (operator === undefined)
            return false;
        return sharedConfig.authorizeCurrentChannelDelivery({
            profileName: profile,
            tokenSha256: tokenDigest,
            operatorUserId: operator,
            requestedChannel,
            ...(confirmedChannelId !== undefined ? { confirmedChannelId } : {}),
        });
    };
    const assertChannelDelivery = (requestedChannel, confirmedChannelId, message = "Telegram channel delivery is not authorized for this profile.") => {
        if (!authorizeChannelDelivery(requestedChannel, confirmedChannelId))
            throw new Error(message);
    };
    const pinChannelTarget = (requestedChannel, destination) => {
        const normalized = normalizeTelegramChannelTarget(requestedChannel);
        if (normalized === undefined || !isChannelId(destination))
            return undefined;
        return typeof normalized === "number" && normalized !== destination ? undefined : normalized;
    };
    const channelCallOptions = (assertAuthority) => ({
        signal, maxAttempts: 1, retrySafety: "non-idempotent", assertAuthority,
    });
    const requireChannelCallOptions = (requestedChannel, destination, mutation = false) => {
        const normalized = pinChannelTarget(requestedChannel, destination);
        if (normalized === undefined)
            throw new Error(mutation
                ? "Telegram channel mutation identity is unconfirmed."
                : "Telegram channel identity is unconfirmed.");
        const assertAuthority = mutation
            ? () => assertChannelDelivery(normalized, destination, "Telegram channel mutation is not authorized for this profile.")
            : () => assertChannelDelivery(normalized);
        assertAuthority();
        return channelCallOptions(assertAuthority);
    };
    const channelAuthoring = {
        hostClient: electedHost,
        async authorizeAndObserveChannel({ channel, expectedChannelId }) {
            const normalized = normalizeTelegramChannelTarget(channel);
            if (normalized === undefined)
                throw new Error("Telegram channel delivery is not authorized for this profile.");
            assertChannelDelivery(channel);
            if (expectedChannelId !== undefined && (typeof normalized === "number" && normalized !== expectedChannelId))
                throw new Error("Telegram channel identity is unconfirmed.");
            const observed = await api.call("getChat", {
                chat_id: normalized,
            }, { signal, maxAttempts: 1, assertAuthority: () => assertChannelDelivery(channel) });
            assertChannelDelivery(channel);
            if (!observed || typeof observed !== "object" || observed.type !== "channel" || !isChannelId(observed.id) ||
                (typeof normalized === "number" && observed.id !== normalized) ||
                (expectedChannelId !== undefined && observed.id !== expectedChannelId) ||
                (typeof normalized === "string" && (typeof observed.username !== "string" ||
                    observed.username.toLowerCase() !== normalized.slice(1).toLowerCase())))
                throw new Error("Telegram channel identity is unconfirmed.");
            return observed;
        },
        async authorizeChannelMutation(operation) {
            const record = ChannelPosts.openTelegramChannelPostJournalStore({
                profileName: profileName ?? "default",
                botToken,
                agentDir,
            }).get(operation.operationId);
            const verified = ChannelPosts.verifyTelegramChannelPostMutation(record, operation);
            const normalized = normalizeTelegramChannelTarget(verified.requestedChannel);
            if (normalized === undefined || !isChannelId(verified.channelId))
                throw new Error("Telegram channel mutation identity is unconfirmed.");
            assertChannelDelivery(normalized, verified.channelId, "Telegram channel mutation is not authorized for this profile.");
            return {
                channelId: verified.channelId,
                messageId: verified.messageId,
                requestedChannel: verified.requestedChannel,
                ...(verified.text !== undefined ? { text: verified.text } : {}),
                ...(verified.caption !== undefined ? { caption: verified.caption } : {}),
            };
        },
        sendText(input) {
            return api.call("sendRichMessage", {
                chat_id: input.channel,
                rich_message: { markdown: input.markdown },
                ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
            }, requireChannelCallOptions(input.requestedChannel, input.channel));
        },
        sendMedia(input) {
            return api.callMultipart(input.mediaKind === "photo" ? "sendPhoto" : "sendVideo", {
                chat_id: String(input.channel),
                caption: input.caption,
                parse_mode: "HTML",
                ...(input.replyMarkup ? { reply_markup: JSON.stringify(input.replyMarkup) } : {}),
            }, input.mediaKind === "photo" ? "photo" : "video", input.mediaPath, input.fileName, requireChannelCallOptions(input.requestedChannel, input.channel));
        },
        editText(input) {
            return api.call("editMessageText", {
                chat_id: input.channelId, message_id: input.messageId,
                text: input.text, parse_mode: "HTML",
            }, requireChannelCallOptions(input.requestedChannel, input.channelId, true));
        },
        editCaption(input) {
            return api.call("editMessageCaption", {
                chat_id: input.channelId, message_id: input.messageId,
                caption: input.caption, parse_mode: "HTML",
            }, requireChannelCallOptions(input.requestedChannel, input.channelId, true));
        },
        deleteMessage(input) {
            return api.call("deleteMessage", {
                chat_id: input.channelId, message_id: input.messageId,
            }, requireChannelCallOptions(input.requestedChannel, input.channelId, true));
        },
    };
    const getFollowerKey = (follower) => {
        if (!follower.profileKey || !follower.sessionId)
            return undefined;
        return unified.journalBindingKey;
    };
    const restoreSettlementTasks = new Set();
    const restorePolicy = createTelegramWorkerRestorePolicy(threaded, bus.protocolIdentity, registry);
    const liveRebind = createTelegramLiveRebindRuntime({
        enterState: (commit, current) => runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, commit, current),
        configStore: { getAllowedUserId }, threadStore: topicTargetStore, getWorkspaceRestoreStore: workspaceRestoreStore,
        // Scope and epoch identify this Worker; neither grants authority. The live checks below
        // already re-read the elected owner, including its epoch, on every recipient proof.
        getAdmissionScope: () => admissionBinding.resolve()?.getProfileKey(), getAdmissionJournalBinding: () => source.recoveryKey,
        getCurrentInstanceId: () => owner.instanceId, getSessionGeneration: () => hostClient.sessionGeneration,
        getCurrentLeaderEpoch: () => owner.leaderEpoch,
        hasWorkspaceLiveRebindAuthority: authority.isCurrent, isContextActive: authority.isCurrent,
        canUsePreDispatchRebind: restorePolicy.canRestore, runWorkspaceOperation: workspaceOperation.run,
        liveRebindCleanupSchedule: TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE, recordRuntimeEvent, callApi,
        getDisplayTitle(target) {
            const binding = topicTargetStore.getWorkspaceBindingByTarget(target);
            return binding && resolveTelegramInitialWorkspaceDisplayName({ binding, bindings: topicTargetStore.listWorkspaceBindings(), mode: currentDisplayMode });
        },
        workspaceRestoreRecipient: {
            getSessionId: () => hostClient.sessionId, getCwd: () => owner.cwd, getLeaderIdentity: () => undefined,
            followerRegistry: {
                get: registry.get,
                register(input, lastHeartbeatMs) {
                    const live = registry.register(input, lastHeartbeatMs);
                    readyRecipients.set(live.instanceId, live.registrationIncarnation);
                    return live;
                },
            },
            liveFollower: {
                getJournalBindingKey: getFollowerKey,
                isSelectedCommandAvailable: restorePolicy.isSelectedCommandAvailable,
                run: createTelegramBusLiveRebindController({ getFollower: registry.get, localProtocolIdentity: bus.protocolIdentity,
                    createRequestId: randomUUID, getAuthSecret: () => authSecret }),
            },
        },
    }, { pollingChoosers: allViews, restoreSettlementTasks });
    const selectedMenuDelivery = createTelegramBusSelectedMenuDeliveryHandler({
        followerRegistry: registry,
        protocolIdentity: bus.protocolIdentity,
        recordRuntimeEvent,
        workspace: {
            getScopeKey: () => getWorkspaceAdmission()?.getProfileKey(),
            captureAuthority() {
                const operator = operatorUserId;
                if (operator === undefined || !authority.isCurrent())
                    return undefined;
                const isCurrent = () => operatorUserId === operator && authority.isCurrent();
                return {
                    executor: routingExecutor,
                    operatorUserId: operator,
                    isCurrent,
                };
            },
            getStore: () => workspaceRestoreStore(),
            threadStore: topicTargetStore,
            getJournalBindingKey: getFollowerKey,
            run: workspaceOperation.run,
        },
        api: {
            runtime: api,
            authorize: authorizeFollowerApiCall,
            record(record, assertCurrent) {
                assertCurrent();
                recordFollowerMessageOwnership(record);
                assertCurrent();
                return messageOwnership.isOwnedByFollower(record);
            },
        },
    });
    // A durable cursor stop forbids new polls, not delivery of already accepted originals.
    const canDrain = () => {
        if (admission.isActive() || cursorStopped)
            return true;
        if (!observeSource(unified.readLowCursorStop))
            return false;
        cursorStopped = true;
        observation.publish(polling, true);
        return true;
    };
    const captureTransport = () => authority.isCurrent() ? authority.isCurrent : undefined;
    let admissionEntered = false;
    const leader = createTelegramBusLeaderRuntimeAssembly({
        runtime: {
            ...bus,
            socketPath: endpoint,
            commitEndpointPublication: authority.commitEndpointPublication,
            followerRegistry: registry,
            afterFollowerPrune() {
                sessionSweeper?.sweep();
                retiredJournalCleanup?.afterFollowerPrune();
                if (routingScanDue())
                    drainer.signal();
                if ((reviewStoredTabs || deferredTabs.size) && operatorUserId !== undefined && authority.isCurrent()) {
                    const tabs = workspaceRestoreStore()?.listTemporaryThreads().flatMap(tab => {
                        const prior = deferredTabs.get(tab.token);
                        const sameRevision = prior?.revision === tab.revision;
                        return reviewStoredTabs || sameRevision ? [{ tab, guard: sameRevision ? prior.guard : undefined }] : [];
                    });
                    reviewStoredTabs = false;
                    deferredTabs.clear();
                    for (const { tab, guard } of tabs ?? [])
                        scheduleResolvedTabCleanup(tab, true, guard);
                }
            },
            shouldCleanupConfirmedDeadFollower: resolveAutomaticCleanup,
            onFollowerHeartbeat(follower) {
                const { instanceId, registrationIncarnation } = follower;
                if (!registrationIncarnation || readyRecipients.get(instanceId) === registrationIncarnation)
                    return;
                for (const [id, incarnation] of readyRecipients) {
                    if (registry.get(id)?.registrationIncarnation !== incarnation)
                        readyRecipients.delete(id);
                }
                readyRecipients.set(instanceId, registrationIncarnation);
                drainer.signal();
            },
            authSecret,
            classicElectionSecret: threaded ? undefined : owner.busSecret,
            protocolIdentity: bus.protocolIdentity,
            artifactApi: api,
            artifactMaxBytes: getTelegramArtifactByteLimit(),
            authorizeFollowerApiCall,
            async callGroupDelivery(method, body, options) {
                const publication = groupPublication(method, body), recipient = sharedRecipient();
                if (!publication || !recipient)
                    throw new TelegramApiAuthorityError(false);
                const { target, key, next, lookup, operator } = publication;
                const grant = lookup ? { current: recipient.current, target, userId: operator, admin: false } : sharedGrants.get(key);
                if (!grant?.current() || grant.userId !== operator || getTelegramTargetKey(grant.target) !== getTelegramTargetKey(target))
                    throw new TelegramApiAuthorityError(false);
                // Consume before issuance. Only an exact positive result can authorize the next part.
                if (!lookup)
                    sharedGrants.delete(key);
                const result = await callApi(method, { chat_id: target.chatId, ...(!lookup ? {
                        text: body.text, ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
                        ...(body.parse_mode ? { parse_mode: body.parse_mode } : {}),
                        ...(grant.messageId ? { reply_parameters: { message_id: grant.messageId, allow_sending_without_reply: false } } : {}),
                    } : {}) }, options);
                const sent = result;
                if (lookup ? matchesTelegramGroupChat(result, target) : Number.isSafeInteger(sent?.message_id) && sent.message_id > 0 &&
                    sent.chat?.id === target.chatId && sent.message_thread_id === target.threadId)
                    remember(next, { current: recipient.current, target, userId: operator, admin: false });
                return result;
            },
            observeSharedResult(method, body, result) {
                const receipt = result;
                if (method === "answerGuestQuery") {
                    const grant = sharedGrants.get("guest:" + body.guest_query_id);
                    if (grant?.current() && typeof receipt?.inline_message_id === "string")
                        remember("inline:" + receipt.inline_message_id, grant);
                }
                else if (Number(body.chat_id) < 0 && (method === "sendMessage" || method === "sendRichMessage")) {
                    const address = getTelegramTargetKey({ chatId: Number(body.chat_id), threadId: body.message_thread_id });
                    const grant = sharedGrants.get("source:" + address + ":" + (body.reply_parameters?.message_id ?? body.pi_telegram_group_source_id));
                    if (grant?.current() && Number.isSafeInteger(receipt?.message_id) && receipt.chat?.id === body.chat_id &&
                        receipt.message_thread_id === body.message_thread_id) {
                        remember("sent:" + body.chat_id + ":" + receipt.message_id, grant);
                    }
                }
            },
            queryGroupHistory(body) {
                return groupHistory.query({ profileName, chatId: Number(body.chat_id),
                    threadId: body.message_thread_id, access: readAccess(),
                    params: body.params });
            },
            channelAuthoring,
            recordFollowerMessageOwnership,
            selectedMenuDelivery,
            isFollowerProcessAlive: isProcessAlive,
            getRequiredWorkspaceReaderCapabilities: threaded ? createTelegramBusWorkspaceReaderCapabilityResolver(topicTargetStore) : undefined,
            captureHandoffTransport: threaded ? captureTransport : undefined,
            verifyHandoffSource: threaded ? createTelegramQueueHandoffSourceVerifier({
                getLeaderEpoch: getCurrentLeaderEpoch, getFollowerKey,
                journals: createTelegramJournalSourceInspector({ base: journalScope,
                    getRuntimeDir: () => resolveTelegramTempDir(agentDir), getLeaderJournalPath: () => journalPath }),
                hasPublishedSource({ instanceId, profileKey, sessionId, cwd: rawCwd, target, slot }) {
                    const cwd = rawCwd && normalizeTelegramWorkspacePath(rawCwd);
                    return !!profileKey && !!sessionId && !!cwd && !!target && !!slot &&
                        topicTargetStore.hasPublishedFollowerBinding({ instanceId, profileKey, sessionId, cwd, target, slot }, true);
                },
            }) : undefined,
            captureApiTransport: captureTransport,
            captureArtifactTransport: captureTransport,
            canServe: () => ready && authority.isCurrent() && canDrain(),
            drainRequestsOnStop: true,
            startPolling(ctx) {
                admissionEntered = true;
                return admission.start(ctx);
            },
            async stopPolling() {
                try {
                    await admission.stop();
                }
                finally {
                    await drainer.stop();
                }
            },
        },
        provisionLeaderTarget() { },
        getThreadCapability: () => threaded,
        assertFollowerRegistration() {
            if (operatorUserId === undefined)
                throw new Error("Telegram Worker registration requires a paired owner.");
        },
        followerRegistrationPorts: registrationPorts,
        issueWorkspaceProvision(operator, issue) {
            sharedConfig.withPairingAdmission(profile, tokenDigest, (_, paired) => {
                if (paired === operator)
                    issue();
            }, "try");
        },
        getAllowedUserId,
        instanceId: owner.instanceId,
        getTelegramProfile,
        topicTargetStore,
        // Drain the issued broker request even when Telegram never returns a response.
        // Cancellation ends the local wait, not the uncertainty of an issued send.
        callApi(method, body, options) {
            return api.call(method, body, { ...options, signal: AbortSignal.any(options?.signal ? [signal, options.signal] : [signal]) });
        },
        callMultipart: api.callMultipart,
        downloadFile: api.downloadFile,
        getCurrentLeaderEpoch,
        getSyncState: sync.getState,
        setSyncState: sync.setState,
        setLeaderTarget() { },
        recordRuntimeEvent,
        getWorkspaceAdmission,
        runWorkspaceOperation: workspaceOperation.run,
        ...(retiredJournalCleanup ? {
            // The isolate cannot attest Pi-local custody for legacy destructive intents.
            // Demand-driven release uses authenticated activity, not this protection probe.
            captureWorkspaceExternalProtection: () => ({ liveOwner: "unknown", acceptedWork: "unknown", deliveryAuthority: "unknown" }),
            workspaceRotation: {
                getAdmission: getWorkspaceAdmission,
                runExclusive: workspaceOperation.runExclusive,
                deleteThread: api.deleteWorkspaceThread,
                settleReleasedJournalSources: retiredJournalCleanup.settle,
                shouldDeleteReleasedThread: resolveAutomaticCleanup,
            },
            getThreadDisplayMode: () => currentDisplayMode,
            async persistThreadDisplayMode(next, isCurrent) {
                await loadSharedConfig();
                await setTelegramThreadDisplayMode(sharedConfig, next, isCurrent);
                currentDisplayMode = resolveTelegramThreadDisplayMode(sharedConfig.get());
            },
        } : {}),
    });
    // Probe independently of long polling and the election watchdog. Evidence belongs
    // to this serving lifetime only; it cannot change the active bus registration.
    const monitor = new AbortController();
    const probeSignal = AbortSignal.any([signal, monitor.signal]);
    const failures = createTelegramFailureRunLog({
        category: "bus", failurePhase: "worker-mode-probe", outcomePhase: "worker-mode-probe-recovered",
        label: "Worker capability observation", record: recordRuntimeEvent,
    });
    let probing, negatives = 0;
    let pending;
    let successor;
    let servingLoss = false;
    let nextProbe = Infinity, nextHealth = Infinity;
    const observeMode = async (sample) => {
        let verified = false;
        try {
            const bot = await probeBot(probeSignal, sharedBot.botId);
            verified = true;
            const evidence = modeEvidence(bot);
            if (!evidence)
                throw new Error(invalidProbe);
            const { enabled } = evidence;
            if (probeSignal.aborted || !authority.isCurrent())
                return;
            failures.settled();
            groupHistory.observeVisibility(profileName, evidence.bot.can_read_all_group_messages === true);
            if (enabled)
                negatives = 0;
            else if (++negatives < TELEGRAM_THREAD_CAPABILITY_DISABLED_CONFIRMATION_PROBES)
                return;
            if (enabled !== threaded)
                pending = evidence;
        }
        catch (error) {
            negatives = 0;
            if (!probeSignal.aborted && authority.isCurrent())
                failures.record(error);
        }
        finally {
            if (sample && !probeSignal.aborted && authority.isCurrent() && polling.stopReason !== "persistent-conflict") {
                observation.publishHealth(verified);
            }
        }
    };
    const releaseInbox = references.acquire({ referenceClass: "leader-lifecycle", recoveryKey: source.recoveryKey });
    try {
        // A refused native listen is unwound by the bus before rejection. Never repeat
        // endpoint publication, an ambiguous bind, or any entered polling admission.
        let restoreFailures;
        for (;;) {
            authority.assertCurrent();
            try {
                await leader.startPolling(undefined);
                restoreFailures?.settled();
                break;
            }
            catch (error) {
                if (!transition || threaded || admissionEntered || !(error instanceof Error) ||
                    !("syscall" in error) || error.syscall !== "listen" || !("code" in error) || error.code !== "EMFILE")
                    throw error;
                authority.assertCurrent();
                restoreFailures ??= createTelegramFailureRunLog({
                    category: "bus", failurePhase: "classic-listen-refused", outcomePhase: "classic-listen-restored",
                    label: "Classic listener", record: recordRuntimeEvent,
                });
                restoreFailures.record(error);
                try {
                    await delay(2_500, undefined, { signal });
                }
                catch (cause) {
                    if (!signal.aborted || !(cause instanceof Error) || cause.name !== "AbortError")
                        throw cause;
                    throw new TelegramElectedWorkerStopError();
                }
            }
        }
        authority.assertCurrent();
        if (!canDrain())
            throw new Error("Telegram Worker polling did not start.");
        ready = true;
        const started = performance.now();
        if (threaded)
            nextHealth = started + TELEGRAM_LEADER_HEALTH_INTERVAL_MS;
        nextProbe = started + TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS;
        // Resample election authority even when the network is quiet. A local stop must
        // wake teardown immediately instead of consuming the outstanding relay's deadline.
        while (authority.isCurrent() && (polling.stopReason === "persistent-conflict" || canDrain())) {
            if (pending && polling.stopReason !== "persistent-conflict") {
                successor = { ...pending, operatorUserId, authority: replaceMode() };
                break;
            }
            const now = performance.now();
            if (now >= nextProbe && polling.stopReason !== "persistent-conflict") {
                // Keep both clocks anchored to readiness. Skip missed slots instead of queuing probes.
                const nextSlot = (interval) => started + (Math.floor((now - started) / interval) + 1) * interval;
                nextProbe = nextSlot(TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS);
                if (!probing) {
                    const sample = now >= nextHealth;
                    if (sample)
                        nextHealth = nextSlot(TELEGRAM_LEADER_HEALTH_INTERVAL_MS);
                    probing = observeMode(sample).finally(() => { probing = undefined; });
                }
            }
            try {
                await delay(250, undefined, { signal });
            }
            catch (error) {
                if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError")
                    throw error;
            }
        }
    }
    catch (error) {
        if (!(error instanceof TelegramElectedWorkerStopError))
            throw error;
    }
    finally {
        monitor.abort();
        observation.publishHealth();
        const loss = authority.seal();
        // A replacement can arrive before Pi's ownership watcher. Request our own stop,
        // but certify it only after the normal drain below, never on loss alone.
        if (ready && loss?.reason === "owner-replaced")
            stop.standDown();
        servingLoss = ready && !successor && (loss?.reason === "owner-absent" || loss?.reason === "state-invalid");
        if (!successor && (ready || loss)) {
            try {
                const stopRequested = stop.isRequested();
                recordRuntimeEvent("lock", "Telegram Worker stopped serving its elected transport.", {
                    phase: "worker-transport-ended", stopRequested, pollingStopReason: polling.stopReason,
                    ...(loss ?? { reason: stopRequested ? "stop-requested" : "polling-ended" }),
                });
            }
            catch { /* Diagnostics cannot interrupt teardown or certify drain. */ }
        }
        ready = false;
        try {
            try {
                await Promise.all([probing, reconciling]);
            }
            finally {
                await leader.stopPolling();
                await Promise.allSettled(restoreSettlementTasks);
            }
        }
        finally {
            releaseInbox();
        }
    }
    if (servingLoss)
        stop.confirmDrain(true);
    return successor;
}
// Importing the host API, even from another isolate, must not start a transport.
if (!isMainThread && import.meta.main) {
    const boot = workerData;
    void runTelegramTransportWorker(boot, observeTelegramTransportWorkerStop(boot.stopCell)).catch(error => {
        // Surface failure as a native Worker error without making ordinary imports asynchronous.
        queueMicrotask(() => { throw error; });
    });
}
