/**
 * Telegram status rendering helpers
 * Zones: telegram ui, pi agent diagnostics, tui
 * Owns status summaries, redacted diagnostics, projection lifecycle and compact connection-failure copy
 * Excludes canonical state, transport admission and filesystem policy
 */
import { isDeepStrictEqual } from "node:util";
/** UI copy is allowlisted; raw exception text belongs only in redacted diagnostics. */
export function formatTelegramConnectionFailure(error) {
    const message = error instanceof Error
        ? error.message
        : typeof error === "string"
            ? error
            : "";
    const status = error && typeof error === "object" && "status" in error
        ? error.status
        : undefined;
    const code = error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    if (status === 401)
        return "Telegram token rejected. Run /telegram-setup.";
    if (status === 403)
        return "Telegram access denied. Check /telegram-status --debug.";
    const recovery = getTelegramRecoveryErrorDetails(error);
    if (recovery.errorCode === "guard-unverifiable")
        return "Telegram state guard cannot be verified. Connection blocked. Check /telegram-status --debug.";
    if (recovery.requestIssued === true || recovery.outcome === "commit-unknown")
        return "Telegram request outcome is unconfirmed. Do not repeat it; check /telegram-status --debug.";
    const networkCode = typeof code === "string" &&
        ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "ECONNRESET"].includes(code);
    // Both local Errors and correlated leader replies carry this canonical diagnostic; it is UI classification, not repair authority.
    const restore = /Workspace Restore evidence (?:disappeared\b|moved backwards or changed without revision\b(?: \((missing-snapshot|profile-changed|token-changed|revision-regressed|same-revision-conflict)\))?)/u.exec(message);
    if (!networkCode && code !== "incompatible-protocol" && (code === "workspace-restore-evidence-conflict" || restore)) {
        const causes = {
            "missing-snapshot": "history is missing",
            "profile-changed": "profile changed",
            "token-changed": "bot identity changed",
            "revision-regressed": "revision moved backwards",
            "same-revision-conflict": "history changed without a revision",
        };
        const cause = causes[restore?.[1] ?? ""] ?? (restore?.[0] === "Workspace Restore evidence disappeared"
            ? "history is missing" : "history conflicts with current state");
        return `Telegram Workspace Restore ${cause}. Connection blocked to protect prior work. Check /telegram-status --debug.`;
    }
    if (message === "Timed out waiting for Telegram leader readiness.")
        return "Timed out waiting for Telegram leader readiness. Check /telegram-status --debug.";
    if (networkCode || /network unavailable|fetch failed/i.test(message)) {
        return "Telegram network unavailable. Retry /telegram-connect.";
    }
    if (/Workspace slots?.*(?:unavailable|exhausted)|no free.*slot/i.test(message)) {
        return "No Telegram slot available. Check /telegram-status --debug.";
    }
    if (code === "incompatible-protocol" ||
        /protocol.*(?:incompatible|mismatch)|incompatible.*protocol/i.test(message)) {
        return "Telegram instances are incompatible —  update them together.";
    }
    if (/unsupported.*(?:journal|version)|(?:journal|version).*unsupported/i.test(message)) {
        return "Telegram state version unsupported. Use a compatible runtime.";
    }
    if (/follower registration failed|active in another Pi instance/i.test(message)) {
        return "Telegram leader is active but unavailable. Check /telegram-status --debug.";
    }
    if (/unfinished Thread creation does not match/i.test(message)) {
        return "Telegram Thread creation is unresolved. Check /telegram-status --debug.";
    }
    return "Telegram connection failed. Check /telegram-status --debug.";
}
const TELEGRAM_STATUS_DEFAULT_PROFILE_NAME = "default";
const TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY = "__piTelegramStatusLineProviders__";
const MAX_RECENT_TELEGRAM_RUNTIME_EVENTS = 10;
const MAX_TELEGRAM_RUNTIME_EVENT_MESSAGE_LENGTH = 1000;
const MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH = 1000;
/**
 * Project a config store into the status view without moving token-reference
 * resolution into this structural leaf domain.
 */
export function createTelegramBridgeStatusConfigGetter(source) {
    return () => {
        const config = source.get();
        return {
            ...config,
            ...(source.hasBotToken ? { botHasToken: source.hasBotToken() } : {}),
            ...(source.getBotTokenDiagnostic
                ? { botTokenDiagnostic: source.getBotTokenDiagnostic() }
                : {}),
        };
    };
}
function truncateTelegramRuntimeEventText(text, maxLength) {
    if (text.length <= maxLength)
        return text;
    return `${text.slice(0, maxLength).trimEnd()}… [truncated ${text.length - maxLength} chars]`;
}
function redactTelegramRuntimeText(text, botToken, maxLength) {
    const redacted = botToken
        ? text.split(botToken).join("<redacted-token>")
        : text;
    return truncateTelegramRuntimeEventText(redacted, maxLength);
}
function normalizeTelegramRuntimeEventDetails(details, botToken) {
    if (!details)
        return undefined;
    const normalized = {};
    for (const [key, value] of Object.entries(details)) {
        if (value === undefined)
            continue;
        if (typeof value === "string") {
            normalized[key] = redactTelegramRuntimeText(value, botToken, MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH);
            continue;
        }
        if (typeof value === "number" || typeof value === "boolean") {
            normalized[key] = value;
            continue;
        }
        if (value === null) {
            normalized[key] = null;
            continue;
        }
        normalized[key] = redactTelegramRuntimeText(String(value), botToken, MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH);
    }
    return Object.keys(normalized).length > 0 ? normalized : undefined;
}
function getTelegramRuntimeEventMessage(input) {
    if (input.message !== undefined)
        return input.message;
    if (input.error instanceof Error)
        return input.error.message;
    return String(input.error);
}
/** Preserve finite producer diagnostics, not causes, payloads or any recovery authority. */
function getTelegramRecoveryErrorDetails(error) {
    if (!error || typeof error !== "object")
        return {};
    const details = {};
    if ("code" in error && error.code === "guard-unverifiable") {
        details.errorCode = "guard-unverifiable";
        if ("reason" in error && (error.reason === "invalid-layout" || error.reason === "invalid-owner" || error.reason === "unavailable-owner"))
            details.guardReason = error.reason;
        if ("phase" in error && (error.phase === "acquire" || error.phase === "release"))
            details.guardPhase = error.phase;
    }
    if (error instanceof Error && error.name === "TelegramRuntimeStateError" && "code" in error && error.code === "invalid" &&
        "readCondition" in error && typeof error.readCondition === "string" &&
        ["initial-unlinked", "initial-replaced", "device-mismatch", "inode-mismatch", "opened-links", "opened-type", "opened-mode",
            "post-read-device-mismatch", "post-read-inode-mismatch", "post-read-size-mismatch", "post-read-mtime-mismatch", "post-read-ctime-mismatch"].includes(error.readCondition)) {
        details.errorCode = "invalid";
        details.stateReadCondition = error.readCondition;
    }
    if ("kind" in error && error.kind === "commit-unknown")
        details.outcome = "commit-unknown";
    if (error instanceof Error && (error.name === "TelegramApiAuthorityError" || error.name === "TelegramBusLocalAuthorityError") &&
        "requestIssued" in error && typeof error.requestIssued === "boolean")
        details.requestIssued = error.requestIssued;
    return details;
}
export function recordStructuredTelegramRuntimeEvent(events, input, options) {
    const details = normalizeTelegramRuntimeEventDetails({ ...input.details, ...getTelegramRecoveryErrorDetails(input.error) }, options.botToken);
    events.push({
        at: options.now ?? Date.now(),
        category: input.category,
        message: redactTelegramRuntimeText(getTelegramRuntimeEventMessage(input), options.botToken, MAX_TELEGRAM_RUNTIME_EVENT_MESSAGE_LENGTH),
        ...(details ? { details } : {}),
    });
    while (events.length > options.maxEvents) {
        events.shift();
    }
}
function getOrCreateTelegramStatusLineProviderRegistry() {
    const existing = globalThis[TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY];
    if (existing instanceof Map)
        return existing;
    const registry = new Map();
    globalThis[TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY] = registry;
    return registry;
}
/**
 * Register a compact extension-provided line for the Telegram status menu.
 *
 * Providers are synchronous and should return undefined when their line is not
 * relevant for the active model. Errors are isolated so optional extension
 * status cannot break the core Telegram menu.
 */
export function registerTelegramStatusLineProvider(provider, options) {
    const registry = getOrCreateTelegramStatusLineProviderRegistry();
    registry.set(options.id, provider);
    return () => {
        if (registry.get(options.id) === provider)
            registry.delete(options.id);
    };
}
function getTelegramStatusLineProviderResults(ctx) {
    const results = [];
    const registry = getOrCreateTelegramStatusLineProviderRegistry();
    for (const provider of registry.values()) {
        try {
            const result = provider(ctx);
            if (!result?.label || !result.value)
                continue;
            results.push(result);
        }
        catch {
            continue;
        }
    }
    return results;
}
export function clearTelegramStatusLineProviders() {
    getOrCreateTelegramStatusLineProviderRegistry().clear();
}
export function createTelegramRuntimeEventRecorder(options) {
    const events = [];
    return {
        record: (category, error, details) => {
            recordStructuredTelegramRuntimeEvent(events, { category, error, details }, {
                botToken: options.getBotToken(),
                maxEvents: options.maxEvents ?? MAX_RECENT_TELEGRAM_RUNTIME_EVENTS,
                now: options.now?.(),
            });
        },
        getEvents: () => events,
        clear: () => {
            events.length = 0;
        },
    };
}
function formatTelegramRuntimeEventCategory(event) {
    const method = event.details?.method;
    return typeof method === "string"
        ? `${event.category}:${method}`
        : event.category;
}
// AX status has a closed shape: projected records, lists and scalar facts. Keep
// ordinary labels plain, but never let a YAML 1.1 or 1.2 reader retype a string.
function statusScalar(value) {
    if (typeof value === "number" && !Number.isFinite(value))
        return Number.isNaN(value) ? ".nan" : value < 0 ? "-.inf" : ".inf";
    if (typeof value !== "string")
        return String(value ?? null);
    if (/^\d+\.\d+\.\d+$/u.test(value))
        return value;
    if (/^[\p{L}_/~]/u.test(value) && !/^(?:~|null|true|false|yes|no|y|n|on|off)$/i.test(value) &&
        !/[\p{Cc}\p{Cs}\u2028\u2029\ufeff\ufffe\uffff]|\s#|:(?:\s|$)|\s$/u.test(value))
        return value;
    // JSON double quotes are valid YAML; additionally escape non-JSON line breaks and controls.
    return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/gu, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}
function statusYaml(document) {
    const list = Array.isArray(document), lines = [];
    for (const [key, value] of Object.entries(document)) {
        if (value === undefined && !list)
            continue;
        // A diagnostic key may exceed YAML's 1024-character implicit-key limit.
        const field = list ? "" : statusScalar(key), explicit = field.length > 1024;
        if (explicit)
            lines.push(`? ${field}`);
        const label = list ? "-" : explicit ? ":" : `${field}:`;
        if (value === null || typeof value !== "object") {
            lines.push(`${label} ${statusScalar(value)}`);
            continue;
        }
        const children = statusYaml(value);
        if (!children.length)
            lines.push(`${label} ${Array.isArray(value) ? "[]" : "{}"}`);
        else {
            if (!list)
                lines.push(label);
            children.forEach((line, i) => lines.push((list && i === 0 ? "- " : "  ") + line));
        }
    }
    return lines;
}
function eventReport(events) {
    const counts = new Map();
    for (const event of events) {
        const category = formatTelegramRuntimeEventCategory(event);
        counts.set(category, (counts.get(category) ?? 0) + 1);
    }
    return {
        summary: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
        recent: events.slice().reverse().map(({ at, category, message, details }) => ({
            at: new Date(at).toISOString(), category, message, details,
        })),
    };
}
export function buildTelegramRuntimeEventLines(events) {
    return statusYaml(eventReport(events));
}
export function createTelegramStatusHtmlBuilder(deps) {
    return (ctx) => buildStatusHtml({ ...ctx, isCompactionInProgress: deps.isCompactionInProgress }, deps.getActiveModel(ctx), deps.getBridgeStatusLineState?.());
}
function resolveStatusBarTheme(ctx) {
    try {
        const theme = ctx.ui?.theme;
        return typeof theme?.fg === "function" ? theme : undefined;
    }
    catch {
        return undefined;
    }
}
export function createTelegramStatusRuntime(deps) {
    const statusKey = deps.statusKey ?? "telegram";
    return {
        updateStatus: (ctx, error) => {
            const theme = resolveStatusBarTheme(ctx);
            if (!theme)
                return;
            ctx.ui.setStatus(statusKey, buildTelegramStatusBarText(theme, deps.getStatusBarState(ctx, error)));
        },
        getStatusLines(options) {
            const state = deps.getBridgeStatusLineState();
            if (!options?.verbose)
                return buildTelegramBridgeStatusLines(state, options);
            return buildTelegramBridgeStatusLines({
                ...state, lastUpdateId: deps.getAcceptedThroughUpdateId ? deps.getAcceptedThroughUpdateId() : state.lastUpdateId,
                orphanCleanupWarning: deps.getOrphanCleanupWarning?.(),
            }, options);
        },
        getStatusState: deps.getBridgeStatusLineState,
    };
}
export function createTelegramBridgeStatusRuntime(deps) {
    return createTelegramStatusRuntime({
        statusKey: deps.statusKey,
        getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId,
        getOrphanCleanupWarning: deps.getOrphanCleanupWarning,
        getStatusBarState: (_ctx, error) => {
            const config = deps.getConfig();
            const queuedItems = deps.getQueuedItems();
            const hasPendingDispatch = deps.hasDispatchPending();
            const waitingItems = hasPendingDispatch
                ? queuedItems.slice(1)
                : queuedItems;
            const queuedItemCount = deps.getQueuedItemCount?.(waitingItems) ?? waitingItems.length;
            const hasActiveTurn = deps.hasActiveTurn();
            const hasPendingModelSwitch = deps.hasPendingModelSwitch();
            const activeToolExecutions = deps.getActiveToolExecutions();
            const compactionInProgress = deps.isCompactionInProgress();
            const localBus = deps.getLocalBus?.();
            const polling = deps.getPollingState?.();
            return {
                hasBotToken: config.botHasToken ?? Boolean(config.botToken),
                pollingActive: deps.isPollingActive(polling),
                paired: !!config.allowedUserId,
                busRole: deps.getBusRole?.(),
                followerRegistered: localBus?.followerRegistered,
                busLifecyclePhase: deps.getBusLifecyclePhase?.(),
                instanceSlot: deps.getInstanceSlot?.(),
                instanceThreadName: deps.getInstanceThreadName?.(),
                compactionInProgress,
                processing: hasActiveTurn ||
                    hasPendingDispatch ||
                    hasPendingModelSwitch ||
                    activeToolExecutions > 0 ||
                    queuedItemCount > 0,
                processingStatus: getTelegramStatusBarProcessingStatus({
                    hasActiveTurn,
                    hasPendingDispatch,
                    hasPendingModelSwitch,
                    activeToolExecutions,
                    queuedItems: queuedItemCount,
                }),
                queuedStatus: queuedItemCount > 0 ? ` +${queuedItemCount}` : "",
                pollingStopReason: polling?.stopReason,
                error,
            };
        },
        getBridgeStatusLineState: () => {
            const polling = deps.getPollingState?.();
            const config = deps.getConfig();
            const botThreadMode = deps.getBotThreadMode?.();
            const activeProfileName = deps.getActiveProfileName
                ? (deps.getActiveProfileName() ?? TELEGRAM_STATUS_DEFAULT_PROFILE_NAME)
                : undefined;
            return {
                hasBotToken: config.botHasToken ?? Boolean(config.botToken),
                botUsername: config.botUsername,
                botTokenDiagnostic: config.botTokenDiagnostic,
                activeProfileName,
                diagnosticPaths: deps.getDiagnosticPaths?.(activeProfileName),
                allowedUserId: config.allowedUserId,
                botThreadMode: botThreadMode?.threadMode,
                botThreadModeUpdatedAtMs: botThreadMode?.updatedAtMs,
                botThreadModeAction: botThreadMode?.lastReconcileAction,
                busRole: deps.getBusRole?.(),
                busProtocol: deps.getBusProtocol?.(),
                busLifecyclePhase: deps.getBusLifecyclePhase?.(),
                instanceSlot: deps.getInstanceSlot?.(),
                instanceThreadName: deps.getInstanceThreadName?.(),
                lockState: deps.getRuntimeLockState?.(),
                pollingActive: deps.isPollingActive(polling),
                ...(polling ? { polling } : {}),
                ...(deps.getInboundWorkerState
                    ? { inboundWorker: deps.getInboundWorkerState() }
                    : {}),
                activeSourceMessageIds: deps.getActiveSourceMessageIds(),
                hasActiveTurn: deps.hasActiveTurn(),
                pendingDispatch: deps.hasDispatchPending(),
                compactionInProgress: deps.isCompactionInProgress(),
                activeToolExecutions: deps.getActiveToolExecutions(),
                pendingModelSwitch: deps.hasPendingModelSwitch(),
                queuedItems: deps.getQueuedItems(),
                busFollowers: deps.getBusFollowers?.(),
                localBus: deps.getLocalBus?.(),
                topicTargets: deps.getTopicTargets?.(),
                threadReservations: deps.getThreadReservations?.(),
                topicSyncObservations: deps.getTopicSyncObservations?.(),
                syncState: deps.getSyncState?.(),
                threadReconciliation: deps.getThreadReconciliationState?.(),
                busNowMs: deps.getNowMs?.(),
                recentRuntimeEvents: deps.getRecentRuntimeEvents(),
            };
        },
    });
}
export function createTelegramRuntimeLogScope(input) {
    return {
        instanceId: input.instanceId,
        role: input.state.busRole ?? "classic-or-disconnected",
        slot: input.state.instanceSlot,
        threadName: input.state.instanceThreadName,
        lockState: input.state.lockState,
    };
}
export function createTelegramStatusSnapshot(state) {
    return {
        runtime: {
            busRole: state.busRole,
            ...(state.busLifecyclePhase
                ? { busLifecyclePhase: state.busLifecyclePhase }
                : {}),
            botThreadMode: state.botThreadMode,
            botThreadModeUpdatedAtMs: state.botThreadModeUpdatedAtMs,
            botThreadModeAction: state.botThreadModeAction,
            instanceSlot: state.instanceSlot,
            instanceThreadName: state.instanceThreadName,
            pollingActive: state.pollingActive,
            ...(state.polling ? { polling: state.polling } : {}),
            lockState: state.lockState,
        },
        liveRoster: {
            busFollowers: state.busFollowers ?? [],
            ...(state.localBus ? { localBus: state.localBus } : {}),
            topicTargets: state.topicTargets ?? [],
            reservations: state.threadReservations ?? [],
        },
        diagnostics: {
            pendingDispatch: state.pendingDispatch,
            compactionInProgress: state.compactionInProgress,
            activeToolExecutions: state.activeToolExecutions,
            pendingModelSwitch: state.pendingModelSwitch,
            syncState: state.syncState,
            threadReconciliation: state.threadReconciliation,
            recentRuntimeEvents: state.recentRuntimeEvents,
        },
    };
}
function isRuntimeProjection(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    const record = value;
    return (record.version === 1 &&
        record.source === "snapshot" &&
        Number.isSafeInteger(record.writtenAtMs) &&
        record.writtenAtMs >= 0 &&
        Object.keys(record).every((key) => [
            "version",
            "source",
            "writtenAtMs",
            "runtime",
            "liveRoster",
            "diagnostics",
        ].includes(key)) &&
        ["runtime", "liveRoster", "diagnostics"].every((key) => record[key] !== null &&
            typeof record[key] === "object" &&
            !Array.isArray(record[key])));
}
/** Observational runtime storage only; Workspace, admission, transport, logs and recovery remain with their owners. */
export function createTelegramRuntimeProjectionStore(options) {
    let publicationQueue = Promise.resolve();
    const { getPath, getProfile: readProfile, captureAuthority } = options;
    const { read, publish } = options.storage;
    const getNowMs = options.getNowMs ?? Date.now;
    const getProfile = () => readProfile() || TELEGRAM_STATUS_DEFAULT_PROFILE_NAME;
    return {
        read() {
            try {
                const path = getPath(), profile = getProfile(), value = read({ path, profile });
                return getPath() === path &&
                    getProfile() === profile &&
                    isRuntimeProjection(value)
                    ? value
                    : undefined;
            }
            catch {
                return undefined;
            }
        },
        async persist(snapshot, isScheduled) {
            if (isScheduled?.() === false)
                return false;
            const path = getPath(), profile = getProfile(), authority = captureAuthority();
            if (!authority)
                return false;
            // Freeze wire content at submission, but do not duplicate the event log in persistent runtime state.
            const semantic = JSON.parse(JSON.stringify({
                version: 1,
                source: "snapshot",
                runtime: snapshot.runtime,
                liveRoster: snapshot.liveRoster,
                diagnostics: snapshot.diagnostics,
            }));
            if (!isRuntimeProjection({ ...semantic, writtenAtMs: 0 }))
                throw new Error("Telegram runtime projection is malformed.");
            delete semantic.diagnostics.recentRuntimeEvents;
            // Poll-cycle timestamps change on every response; live status renders them from memory,
            // so persisting them would rewrite state.json each poll for no reader.
            const polling = semantic.runtime.polling;
            if (polling && typeof polling === "object" && !Array.isArray(polling)) {
                const volatile = polling;
                delete volatile.phaseStartedAtMs;
                delete volatile.lastSuccessfulResponseAtMs;
                delete volatile.lastSuccessfulResponseUpdateCount;
            }
            const isCurrent = () => isScheduled?.() !== false && getPath() === path && getProfile() === profile && authority() === true;
            const isUnchanged = (current) => {
                if (!isRuntimeProjection(current))
                    return false;
                const { writtenAtMs: _writtenAtMs, ...existing } = current;
                return isDeepStrictEqual(existing, semantic);
            };
            const publication = publicationQueue.then(async () => {
                if (!isCurrent())
                    return false;
                // Observational state needs no transaction when the published projection already matches.
                try {
                    if (isUnchanged(read({ path, profile })))
                        return false;
                }
                catch {
                    // An unreadable envelope stays with the transactional publisher's fail-closed path.
                }
                return (await publish({ path, profile }, (current) => {
                    if (isUnchanged(current))
                        return { value: current, changed: false };
                    const writtenAtMs = getNowMs();
                    if (!Number.isSafeInteger(writtenAtMs) || writtenAtMs < 0)
                        throw new Error("Telegram runtime projection timestamp is invalid.");
                    return { value: { ...semantic, writtenAtMs }, changed: true };
                }, isCurrent) === true);
            });
            publicationQueue = publication.then(() => undefined, () => undefined);
            return publication;
        },
    };
}
const TELEGRAM_DIAGNOSTICS_SNAPSHOT_COALESCE_MS = 100;
export function createTelegramRuntimeDiagnosticsSnapshotScheduler(deps) {
    const setTimer = deps.setTimer ?? setTimeout;
    const clearTimer = deps.clearTimer ??
        ((handle) => clearTimeout(handle));
    let generation = 0;
    let enabled = true;
    let timer;
    let persistPromise;
    let pending;
    const recordError = (error) => {
        try {
            deps.recordError(error);
        }
        catch {
            // Snapshot diagnostics cannot create an unhandled scheduler rejection.
        }
    };
    const cancelTimer = () => {
        const previous = timer;
        timer = undefined;
        if (previous) {
            try {
                clearTimer(previous.handle);
            }
            catch (error) {
                recordError(error);
            }
        }
    };
    const capture = () => {
        if (!enabled)
            return undefined;
        const expectedGeneration = generation;
        let scope;
        try {
            scope = deps.captureScope ? deps.captureScope() : () => true;
        }
        catch (error) {
            recordError(error);
            return undefined;
        }
        if (!scope)
            return undefined;
        return () => {
            if (!enabled || generation !== expectedGeneration)
                return false;
            try {
                return scope();
            }
            catch (error) {
                recordError(error);
                return false;
            }
        };
    };
    const arm = () => {
        if (timer || persistPromise || !pending)
            return;
        const authority = pending;
        if (!authority()) {
            pending = undefined;
            return;
        }
        const token = {};
        const handle = setTimer(() => {
            if (timer?.token !== token)
                return;
            timer = undefined;
            const publicationAuthority = pending;
            pending = undefined;
            if (!authority() || !publicationAuthority?.())
                return;
            let tracked;
            tracked = Promise.resolve()
                .then(() => publicationAuthority()
                ? deps.persistSnapshot(publicationAuthority)
                : undefined)
                .catch(recordError)
                .finally(() => {
                if (persistPromise !== tracked)
                    return;
                persistPromise = undefined;
                // Only an explicitly captured new request can arm a successor publication.
                arm();
            });
            persistPromise = tracked;
        }, TELEGRAM_DIAGNOSTICS_SNAPSHOT_COALESCE_MS);
        timer = { token, handle };
        if (typeof handle !== "number")
            handle.unref?.();
    };
    const request = () => {
        const authority = capture();
        if (!authority)
            return;
        pending = authority;
        arm();
    };
    return Object.assign(request, {
        resume() {
            generation += 1;
            cancelTimer();
            pending = undefined;
            enabled = true;
        },
        suspend() {
            enabled = false;
            generation += 1;
            cancelTimer();
            pending = undefined;
            return persistPromise ?? Promise.resolve();
        },
    });
}
export function getTelegramStatusBarProcessingStatus(state) {
    if (state.hasPendingModelSwitch)
        return "model";
    if (state.hasActiveTurn || state.activeToolExecutions > 0)
        return "active";
    if (state.hasPendingDispatch)
        return "dispatching";
    if (state.queuedItems > 0)
        return "queued";
    return undefined;
}
function getTelegramStatusBarLabel(state) {
    return state.instanceThreadName?.trim() || "telegram";
}
export function buildTelegramStatusBarText(theme, state) {
    const label = theme.fg("accent", getTelegramStatusBarLabel(state));
    const queued = state.queuedStatus ? theme.fg("warning", state.queuedStatus) : "";
    if (!state.hasBotToken)
        return `${label} ${theme.fg("muted", "not configured")}${queued}`;
    if ((state.pollingStopReason === "persistent-conflict" || state.pollingStopReason === "low-cursor-stop") &&
        state.busRole !== "follower")
        return `${label} ${theme.fg("error", "error")}`;
    if (!state.paired)
        return `${label} ${theme.fg("warning", "awaiting pairing")}${queued}`;
    if (state.busLifecyclePhase === "electing")
        return `${label} ${theme.fg("warning", "electing")}${queued}`;
    if (!state.pollingActive && state.busRole !== "follower")
        return `${label} ${theme.fg("dim", "disconnected")}${queued}`;
    if (state.error) {
        return `${label} ${theme.fg("error", "error")}${queued}`;
    }
    if (state.busRole === "follower" && state.followerRegistered === false) {
        return `${label} ${theme.fg("warning", "reconnecting")}${queued}`;
    }
    if (state.busRole === "follower")
        return `${label} ${theme.fg("success", "follower")}${queued}`;
    if (state.busRole === "leader")
        return `${label} ${theme.fg("success", "leader")}${queued}`;
    return `${label} ${theme.fg("success", "connected")}${queued}`;
}
function formatTelegramBridgeBotStatus(state) {
    if (state.botUsername)
        return `@${state.botUsername}`;
    if (state.hasBotToken)
        return "unknown";
    return state.botTokenDiagnostic ?? "not configured";
}
function statusTime(ms) {
    return ms === undefined ? undefined : new Date(ms).toISOString();
}
function statusTarget(target) {
    return target && { chat_id: target.chatId, thread_id: target.threadId };
}
function statusProtocol(protocol) {
    return protocol && {
        version: protocol.protocolVersion, build: protocol.runtimeBuild, capabilities: [...protocol.capabilities],
    };
}
function workerReport(worker, full) {
    const owner = worker.foreignQueuedOwner;
    return {
        phase: worker.phase, blocked_reason: worker.blockedReason,
        journal_entries: worker.journalEntryCount,
        queued: worker.queuedClaimCount, foreign_queued: worker.foreignQueuedCount,
        deferred: worker.deferredClaimCount, retry_wait: worker.retryWaitCount, failed: worker.failedCount,
        ...(full && {
            generation: worker.generation, phase_started: statusTime(worker.phaseStartedAtMs),
            current_update_id: worker.currentUpdateId, journal_bytes: worker.journalSerializedBytes,
            oldest_admitted: statusTime(worker.oldestAdmittedAtMs), unsettled: worker.unsettledExecutionCount,
            foreign_owner: owner && {
                instance: owner.instanceId, pid: owner.processId, birth: owner.processBirthId,
                session: owner.sessionGeneration, acquisition: owner.acquisitionId,
                liveness: worker.foreignQueuedOwnerLiveness ?? "unknown",
            },
            next_retry: worker.nextRetryUpdateId === undefined ? undefined : {
                update_id: worker.nextRetryUpdateId, attempt: worker.nextRetryAttemptCount ?? "unknown",
                class: worker.nextRetryFailureClass ?? "unknown", at: statusTime(worker.nextRetryAtMs),
            },
            terminal: worker.failedUpdateId === undefined ? undefined : {
                update_id: worker.failedUpdateId, failure: worker.failedFailureId ?? "unknown",
                attempts: worker.failedAttemptCount ?? "unknown", class: worker.failedClass ?? "unknown",
                at: statusTime(worker.terminalFailureAtMs), summary: worker.failedSummary,
            },
            last_completed_update_id: worker.lastCompletedUpdateId, last_completed: statusTime(worker.lastCompletedAtMs),
            last_failure_phase: worker.lastFailurePhase, last_failure: statusTime(worker.lastFailureAtMs),
        }),
    };
}
function threadReport(state, full) {
    const active = (state.topicTargets ?? []).filter(record => record.instanceId && (record.status === "active" || record.status === "starting"));
    const reservations = state.threadReservations ?? [];
    const observations = state.topicSyncObservations ?? [];
    if (!active.length && !reservations.length && !observations.length && !state.busFollowers?.length)
        return;
    const counts = new Map();
    for (const { instanceId } of active)
        if (instanceId)
            counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
    const duplicates = [...counts].filter(([, count]) => count > 1);
    return {
        instances: counts.size, targets: active.length, reserved: reservations.length,
        sync_issues: observations.filter(o => o.syncStatus !== "open").length,
        duplicates: duplicates.length ? duplicates.map(([instance, count]) => ({ instance, count })) : undefined,
        active: active.map(record => ({
            name: record.threadName || record.slot || "unknown",
            ...(full && {
                instance: record.instanceId, status: record.status, target: statusTarget(record.target),
                sync: record.syncStatus, observed: statusTime(record.lastSyncObservedAtMs),
                probed: statusTime(record.lastSyncProbeAtMs), error: record.lastSyncError, reconcile: record.lastReconcileAction,
            }),
        })),
        ...(full && {
            reservations: reservations.map(r => ({
                slot: r.slot, target: statusTarget(r.target), reason: r.reason, instance: r.instanceId, reconcile: r.lastReconcileAction,
            })),
            observations: observations.map(o => ({
                slot: o.slot, target: statusTarget(o.target), sync: o.syncStatus, observed: statusTime(o.observedAtMs),
                instance: o.instanceId, error: o.lastSyncError, reconcile: o.lastReconcileAction,
            })),
        }),
    };
}
export function buildTelegramBridgeStatusLines(state, options = {}) {
    const full = !!options.verbose;
    const { polling, inboundWorker, localBus, threadReconciliation: reconciliation } = state;
    const now = state.busNowMs ?? Date.now();
    const lanes = { control: 0, steer: 0, priority: 0, default: 0 };
    for (const item of state.queuedItems)
        lanes[item.queueLane]++;
    const active = state.hasActiveTurn ?? !!state.activeSourceMessageIds?.length;
    // Project only display fields: live queue items and bus records may carry private data.
    return statusYaml({
        connection: {
            bot: formatTelegramBridgeBotStatus(state), profile: state.activeProfileName,
            user: state.allowedUserId ?? "not paired", thread_mode: state.botThreadMode,
            role: state.busRole, lifecycle: state.busLifecyclePhase,
            instance: state.instanceThreadName || state.instanceSlot, owner: state.lockState,
            ...(full && { reconcile: state.botThreadModeAction, protocol: statusProtocol(state.busProtocol), thread_cleanup: state.orphanCleanupWarning }),
        },
        polling: {
            state: state.pollingActive ? "running" : "stopped", phase: polling?.phase, stop_reason: polling?.stopReason,
            ...(full && {
                phase_started: statusTime(polling?.phaseStartedAtMs), current_update_id: polling?.currentUpdateId,
                last_update_id: state.lastUpdateId ?? null,
                last_response: statusTime(polling?.lastSuccessfulResponseAtMs), response_updates: polling?.lastSuccessfulResponseUpdateCount,
                started: statusTime(polling?.startedAtMs), stopped: statusTime(polling?.stoppedAtMs),
            }),
        },
        inbound_worker: inboundWorker && workerReport(inboundWorker, full),
        execution: {
            state: state.pendingDispatch ? "pending dispatch" : active ? "active" : "idle",
            ...(full && { active_turn: active, source_message_ids: state.activeSourceMessageIds, pending_dispatch: state.pendingDispatch }),
            compaction: full || state.compactionInProgress ? state.compactionInProgress : undefined,
            active_tools: full || state.activeToolExecutions ? state.activeToolExecutions : undefined,
            pending_model_switch: full || state.pendingModelSwitch ? state.pendingModelSwitch : undefined,
        },
        queue: { total: state.queuedItems.length, lanes: full || state.queuedItems.length ? lanes : undefined },
        threads: threadReport(state, full),
        followers: state.busFollowers?.length ? state.busFollowers.map(f => ({
            instance: f.instanceId, name: f.threadName || f.slot, status: f.status,
            heartbeat_age_s: Math.max(0, Math.round((now - f.lastHeartbeatMs) / 1000)),
            target: statusTarget(f.target), cwd: f.cwd, protocol: statusProtocol(f.protocol),
        })) : undefined,
        local_bus: localBus && {
            registered: localBus.followerRegistered, name: localBus.followerThreadName || localBus.followerSlot,
            target: statusTarget(localBus.followerTarget), leader_protocol: statusProtocol(localBus.leaderProtocol),
            ...(full && {
                leader_endpoint: localBus.leaderSocketPath, leader_transport: localBus.leaderTransport,
                follower_endpoint: localBus.followerSocketPath, follower_transport: localBus.followerTransport,
            }),
        },
        reconciliation: reconciliation && {
            phase: reconciliation.phase, event: reconciliation.event, epoch: reconciliation.leaderEpoch,
            pending: reconciliation.pendingProvisionCount, sync: reconciliation.syncActionCount, cleanup: reconciliation.cleanupActionCount,
        },
        sync: full && state.syncState ? Object.fromEntries(Object.entries(state.syncState).map(([name, slice]) => [name, { status: slice?.status ?? "unknown", reconcile: slice?.lastReconcileAction, reason: slice?.reason }])) : undefined,
        diagnostics: {
            state: state.diagnosticPaths?.state ?? "~/.pi/agent/tmp/pi-telegram/runtime/state.json",
            logs: state.diagnosticPaths?.logs ?? "~/.pi/agent/tmp/pi-telegram/runtime/logs.jsonl",
            full: full ? undefined : "/telegram-status full",
        },
        events: full ? eventReport(state.recentRuntimeEvents) : undefined,
    });
}
function formatTokens(count) {
    if (count < 1000)
        return count.toString();
    if (count < 10000)
        return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000)
        return `${Math.round(count / 1000)}k`;
    if (count < 10000000)
        return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}
function collectUsageStats(ctx) {
    const stats = {
        totalInput: 0,
        totalOutput: 0,
        totalCacheRead: 0,
        totalCacheWrite: 0,
        totalCost: 0,
    };
    for (const entry of ctx.sessionManager.getEntries()) {
        const usage = entry.message?.usage;
        if (entry.type !== "message" ||
            entry.message?.role !== "assistant" ||
            !usage) {
            continue;
        }
        stats.totalInput += usage.input;
        stats.totalOutput += usage.output;
        stats.totalCacheRead += usage.cacheRead;
        stats.totalCacheWrite += usage.cacheWrite;
        stats.totalCost += usage.cost.total;
        const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
        stats.latestCacheHitRate =
            promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : undefined;
    }
    return stats;
}
function formatStatusRowLabel(label) {
    if (!label)
        return label;
    return `${label[0]?.toUpperCase() ?? ""}${label.slice(1)}`;
}
function buildStatusRow(label, value) {
    return `<b>${escapeHtml(formatStatusRowLabel(label))}:</b> <code>${escapeHtml(value)}</code>`;
}
function buildUsageSummary(stats) {
    const tokenParts = [];
    if (stats.totalInput)
        tokenParts.push(`↑${formatTokens(stats.totalInput)}`);
    if (stats.totalOutput)
        tokenParts.push(`↓${formatTokens(stats.totalOutput)}`);
    return tokenParts.length > 0 ? tokenParts.join(" ") : undefined;
}
function buildCacheSummary(stats) {
    const cacheParts = [];
    if (stats.totalCacheRead)
        cacheParts.push(`R${formatTokens(stats.totalCacheRead)}`);
    if (stats.totalCacheWrite)
        cacheParts.push(`W${formatTokens(stats.totalCacheWrite)}`);
    if ((stats.totalCacheRead > 0 || stats.totalCacheWrite > 0) &&
        stats.latestCacheHitRate !== undefined) {
        cacheParts.push(`CH${stats.latestCacheHitRate.toFixed(1)}%`);
    }
    return cacheParts.length > 0 ? cacheParts.join(" ") : undefined;
}
function buildCostSummary(stats, usesSubscription) {
    if (!stats.totalCost && !usesSubscription)
        return undefined;
    return `$${stats.totalCost.toFixed(3)}${usesSubscription ? " (sub)" : ""}`;
}
function buildContextSummary(ctx, activeModel) {
    const usage = ctx.getContextUsage();
    if (!usage)
        return "unknown";
    const contextWindow = usage.contextWindow ?? activeModel?.contextWindow ?? 0;
    const percent = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "?";
    return `${percent}/${formatTokens(contextWindow)}`;
}
function buildStatusSummary(ctx) {
    if (ctx.isCompactionInProgress?.())
        return "compacting";
    if (ctx.hasPendingMessages?.())
        return "pending";
    if (ctx.isIdle?.() === false)
        return "active";
    if (ctx.isIdle?.() === true)
        return "idle";
    return "unknown";
}
function buildTelegramStatusRoleSuffix(state) {
    if (state?.botThreadMode !== "enabled" || !state.busRole)
        return "";
    return ` @${state.busRole}`;
}
function buildStatusHtml(ctx, activeModel, bridgeStatus) {
    const stats = collectUsageStats(ctx);
    const usesSubscription = activeModel
        ? ctx.modelRegistry.isUsingOAuth(activeModel)
        : false;
    const lines = [
        buildStatusRow("Status", `${buildStatusSummary(ctx)}${buildTelegramStatusRoleSuffix(bridgeStatus)}`),
    ];
    const usageSummary = buildUsageSummary(stats);
    const cacheSummary = buildCacheSummary(stats);
    const costSummary = buildCostSummary(stats, usesSubscription);
    if (usageSummary) {
        lines.push(buildStatusRow("Tokens", usageSummary));
    }
    if (cacheSummary) {
        lines.push(buildStatusRow("Cache", cacheSummary));
    }
    if (costSummary) {
        lines.push(buildStatusRow("Cost", costSummary));
    }
    lines.push(buildStatusRow("Context", buildContextSummary(ctx, activeModel)));
    for (const row of getTelegramStatusLineProviderResults({ activeModel })) {
        lines.push(buildStatusRow(row.label, row.value));
    }
    return lines.join("\n");
}
// Deliberately local: status is a structural leaf with no local imports.
function escapeHtml(text) {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}
