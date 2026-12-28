/**
 * Workspace slot rotation
 * Zones: telegram, workspace identity, lifecycle
 * Owns fail-closed protection, demand-driven pressure retirement, exact-intent admission,
 * successor recovery, and one-shot cleanup independent of durable slot release.
 */
import { isDeepStrictEqual } from "node:util";
import { resolveTelegramSessionJournalPath } from "./paths.js";
import { isTelegramSessionRecipientMissing, } from "./journal.js";
import { areTelegramTargetsEqual as sameTarget, } from "./target.js";
import { getTelegramApiErrorRequestTarget, isTelegramApiRequestRejected, } from "./telegram-api.js";
import { isTelegramTopicDeletionConfirmed, } from "./thread-reconciler.js";
import { getTelegramThreadOwnerFromProfileKey, getTelegramThreadOwnerKey, } from "./threads.js";
import { createTelegramWorkspaceAdmissionOperationId, isTelegramWorkspaceRetirementFence, readTelegramWorkspaceAllocationFence, runWithTelegramWorkspaceAdmissionsAsync, settleTelegramWorkspaceFence, } from "./workspace-admission.js";
import { compareTelegramWorkspaceEligibleVictims, TELEGRAM_WORKSPACE_INACTIVITY_MS, planTelegramWorkspaceSlotAllocation, TelegramWorkspaceSlotUnavailableError, } from "./workspace-slots.js";
export function createTelegramWorkspaceOperationGate() {
    let tail = Promise.resolve();
    return {
        runExclusive(operation) {
            const run = tail.then(operation);
            tail = run.then(() => undefined, () => undefined);
            return run;
        },
    };
}
export function createTelegramWorkspaceOperationRuntime(input = {}) {
    const gate = input.gate ?? createTelegramWorkspaceOperationGate();
    const run = (metadata, operation) => {
        const { assertCurrent } = metadata;
        const gated = () => gate.runExclusive(() => {
            assertCurrent?.();
            return operation();
        });
        if (!input.getWorkspaceAdmission)
            return gated();
        const admission = input.getWorkspaceAdmission();
        if (!admission) {
            throw new Error("Telegram Workspace admission authority is unavailable.");
        }
        return runWithTelegramWorkspaceAdmissionsAsync({
            ledger: admission,
            ...metadata,
            operation: gated,
            onReleaseError(error) {
                input.onReleaseError?.(error, metadata.operationKind);
            },
        });
    };
    return { run, runExclusive: gate.runExclusive };
}
export function captureTelegramWorkspaceJournalProtectionSources(input) {
    const sources = [];
    let complete = input.binding.journalBindingsComplete === true ||
        input.discovery?.complete === true;
    const capture = (scope, resolve) => {
        const sharedKey = getSharedSourceScopeKey(scope);
        let source = sharedKey === undefined
            ? undefined
            : input.sharedSourceReads?.get(sharedKey);
        if (!source) {
            source = readSource(scope, resolve);
            if (sharedKey !== undefined)
                input.sharedSourceReads?.set(sharedKey, source);
        }
        if (source.kind === "unknown")
            complete = false;
        sources.push(source);
    };
    const readSource = (scope, resolve) => {
        try {
            const binding = resolve();
            if (!binding)
                return { kind: "unknown", scope };
            if (scope.kind === "binding" && scope.sessionId !== undefined && binding.recoveryKey && input.namespace &&
                isTelegramSessionRecipientMissing(input.namespace, scope.sessionId, scope.journalBindingKey, binding.recoveryKey)) {
                return { kind: "missing-session", scope };
            }
            const read = binding.readForProtection ?? binding.journal.read;
            const snapshot = input.withJournalReference
                ? input.withJournalReference(binding, read)
                : read();
            return {
                kind: "available",
                scope,
                entries: snapshot.entries,
            };
        }
        catch {
            return { kind: "unknown", scope };
        }
    };
    capture({ kind: "shared" }, input.resolveLeader);
    for (const journalBindingKey of input.binding.journalBindingKeys ?? []) {
        capture({
            kind: "binding",
            bindingKey: input.binding.bindingKey,
            journalBindingKey,
        }, input.createFollowerResolver(journalBindingKey));
    }
    for (const source of input.binding.journalSources ?? []) {
        capture({
            kind: "binding",
            bindingKey: input.binding.bindingKey,
            journalBindingKey: source.recipientBindingKey,
            sessionId: source.sessionId,
        }, input.createSessionResolver?.(source.recipientBindingKey, source.sessionId) ?? (() => undefined));
    }
    for (const path of input.discovery?.paths ?? []) {
        capture({ kind: "discovered", path }, input.discovery.createResolver(path));
    }
    return { sources, complete };
}
function getSharedSourceScopeKey(scope) {
    if (scope.kind === "shared")
        return "shared";
    if (scope.kind === "discovered")
        return `discovered:${scope.path}`;
    return undefined;
}
function getJournalUpdateTarget(update) {
    if (!update || typeof update !== "object" || Array.isArray(update))
        return undefined;
    const record = update;
    if (record.message_reaction !== undefined)
        return undefined;
    const direct = record.message ?? record.edited_message ?? record.guest_message;
    const callback = record.callback_query;
    const message = direct ??
        (callback && typeof callback === "object" && !Array.isArray(callback)
            ? callback.message
            : undefined);
    if (!message || typeof message !== "object" || Array.isArray(message))
        return undefined;
    const messageRecord = message;
    const chat = messageRecord.chat;
    if (!chat || typeof chat !== "object" || Array.isArray(chat))
        return undefined;
    const chatId = chat.id;
    if (typeof chatId !== "number")
        return undefined;
    const threadId = messageRecord.message_thread_id;
    return {
        chatId,
        ...(typeof threadId === "number" ? { threadId } : {}),
    };
}
/** Pure negative custody test shared by the reclaimer and read-only prefilter. */
function isTelegramWorkspaceDeadQueueEntryReclaimable(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
        return false;
    const record = entry;
    const owner = record.queueOwner;
    return (record.state === "queued" &&
        (record.queueKind === "prompt" || record.queueKind === "control") &&
        typeof record.queueReceiptId === "string" &&
        record.queueReceiptId.length > 0 &&
        !!owner &&
        // The original target is not authority to reclaim a transferred receipt.
        owner.handoffId === undefined &&
        !record.queueHandoff);
}
function hasTelegramWorkspaceDeadQueueReclaimCandidate(binding, capture) {
    if (!capture.complete)
        return false;
    let found = false;
    for (const source of capture.sources) {
        if (source.kind !== "available")
            return false;
        if (source.scope.kind === "binding" &&
            source.scope.bindingKey !== binding.bindingKey)
            continue;
        const bindingScoped = source.scope.kind === "binding";
        for (const entry of source.entries) {
            const target = getJournalUpdateTarget(entry.update);
            if (!target || !sameTarget(target, binding.target)) {
                if (bindingScoped)
                    return false;
                continue;
            }
            if (!isTelegramWorkspaceDeadQueueEntryReclaimable(entry))
                return false;
            found = true;
        }
    }
    return found;
}
function getTelegramJournalTargetIndex(entries, cache) {
    const cached = cache?.get(entries);
    if (cached)
        return cached;
    const index = {
        entries,
        entryCount: entries.length,
        targets: new Map(),
        unknown: false,
        cursor: 0,
    };
    cache?.set(entries, index);
    return index;
}
function journalSourceProtectsTarget(index, target, resolveHandoffTarget) {
    const chatId = target.chatId;
    const threadId = target.threadId;
    if (!Number.isNaN(chatId) &&
        !Number.isNaN(threadId) &&
        (index.targets.get(chatId)?.has(threadId) ?? false))
        return true;
    const record = (extracted) => {
        if (!extracted) {
            index.unknown = true;
            return false;
        }
        let threads = index.targets.get(extracted.chatId);
        if (!threads) {
            threads = new Set();
            index.targets.set(extracted.chatId, threads);
        }
        threads.add(extracted.threadId);
        return sameTarget(extracted, target);
    };
    while (index.cursor < index.entryCount) {
        const entry = index.entries[index.cursor];
        const originalMatches = record(getJournalUpdateTarget(entry.update));
        // Acceptance clears the offer but leaves its digest on the new owner in the
        // donor journal. Neither form persists the recipient's Workspace address.
        const offered = entry.queueHandoff?.recipientOwner;
        const offeredMatches = offered ? record(resolveHandoffTarget?.(offered)) : false;
        const accepted = entry.queueOwner?.handoffId ? entry.queueOwner : undefined;
        const acceptedMatches = accepted ? record(resolveHandoffTarget?.(accepted)) : false;
        index.cursor++;
        if (originalMatches || offeredMatches || acceptedMatches)
            return true;
    }
    return false;
}
function resolveAcceptedWorkProtectionWithCache(input, targetCache, resolveHandoffTarget) {
    let bindingTarget;
    const getBindingTarget = () => {
        if (!bindingTarget) {
            const { target } = input.binding;
            bindingTarget = { chatId: target.chatId, threadId: target.threadId };
        }
        return bindingTarget;
    };
    if (input.localAcceptedTargets.some((target) => sameTarget(target, getBindingTarget()))) {
        return "protected";
    }
    let unknown = !input.sourcesComplete;
    for (const source of input.journalSources) {
        const relevant = source.scope.kind !== "binding" ||
            source.scope.bindingKey === input.binding.bindingKey;
        if (!relevant)
            continue;
        if (source.kind !== "available") {
            // A missing file is not an empty journal. Only pressure pruning may retire its metadata.
            unknown = true;
            continue;
        }
        if (source.scope.kind === "binding") {
            if (source.entries.length > 0)
                return "protected";
            continue;
        }
        const index = getTelegramJournalTargetIndex(source.entries, targetCache);
        if (index.entryCount === 0)
            continue;
        if (journalSourceProtectsTarget(index, getBindingTarget(), resolveHandoffTarget))
            return "protected";
        if (index.unknown)
            unknown = true;
    }
    return unknown ? "unknown" : "clear";
}
export function resolveTelegramWorkspaceAcceptedWorkProtection(input) {
    return resolveAcceptedWorkProtectionWithCache(input);
}
function selectTelegramWorkspaceJournalPrune(input) {
    const address = (key, sessionId) => JSON.stringify([sessionId ?? null, key]);
    const keys = input.binding.journalBindingKeys ?? [];
    const sessions = input.binding.journalSources ?? [];
    const expected = [
        ...keys.map((key) => address(key)),
        ...sessions.map((source) => address(source.recipientBindingKey, source.sessionId)),
    ];
    const shared = input.capture.sources.filter((source) => source.scope.kind === "shared");
    const bindingSources = input.capture.sources.filter((source) => source.scope.kind === "binding" &&
        source.scope.bindingKey === input.binding.bindingKey);
    const sourceByAddress = new Map(bindingSources.flatMap((source) => source.scope.kind === "binding"
        ? [
            [
                address(source.scope.journalBindingKey, source.scope.sessionId),
                source,
            ],
        ]
        : []));
    const canPruneMissingSession = input.binding.inactiveSinceMs !== undefined &&
        input.binding.journalBindingsComplete === true;
    if (!input.capture.complete ||
        shared.length !== 1 ||
        shared[0]?.kind !== "available" ||
        bindingSources.length !== expected.length ||
        sourceByAddress.size !== expected.length ||
        expected.some((key) => {
            const source = sourceByAddress.get(key);
            return source?.kind !== "available" && !(canPruneMissingSession && source?.kind === "missing-session" &&
                source.scope.kind === "binding" && source.scope.sessionId !== undefined);
        })) {
        return { kind: "blocked", reason: "incomplete-evidence" };
    }
    const empty = new Set(expected.filter((key) => {
        const source = sourceByAddress.get(key);
        return source?.kind === "missing-session" ||
            (source?.kind === "available" && source.entries.length === 0);
    }));
    const emptyWriterKeys = new Set([
        ...keys.filter((key) => empty.has(address(key))),
        ...sessions
            .filter((source) => empty.has(address(source.recipientBindingKey, source.sessionId)))
            .map((source) => source.recipientBindingKey),
    ]);
    const quiescent = new Set([...emptyWriterKeys].filter((key) => input.getJournalWriterProtection(key) === "clear"));
    if (sessions.some(source => sourceByAddress.get(address(source.recipientBindingKey, source.sessionId))?.kind === "missing-session" &&
        !quiescent.has(source.recipientBindingKey)))
        return { kind: "blocked", reason: "writer-not-quiescent" };
    const removedKeys = keys.filter((key) => empty.has(address(key)) && quiescent.has(key));
    const removedSources = sessions.filter((source) => empty.has(address(source.recipientBindingKey, source.sessionId)) &&
        quiescent.has(source.recipientBindingKey));
    if (empty.size > 0 &&
        removedKeys.length === 0 &&
        removedSources.length === 0) {
        return { kind: "blocked", reason: "writer-not-quiescent" };
    }
    return { kind: "selected", removedKeys, removedSources };
}
export async function pruneTelegramWorkspaceJournalEvidence(input) {
    const leaderEpoch = input.getLeaderEpoch();
    const profileKey = input.getProfileKey();
    const isCurrent = () => leaderEpoch !== undefined &&
        input.getLeaderEpoch() === leaderEpoch &&
        input.getProfileKey() === profileKey &&
        input.isCurrent?.() !== false;
    const assertCurrent = () => {
        if (!isCurrent())
            throw new Error("Telegram Workspace journal pruning requires current leader authority.");
    };
    const operation = async () => {
        assertCurrent();
        let capture;
        try {
            capture = input.capture();
        }
        catch {
            return { kind: "blocked", reason: "incomplete-evidence" };
        }
        const selection = selectTelegramWorkspaceJournalPrune({
            binding: input.binding,
            capture,
            getJournalWriterProtection: input.getJournalWriterProtection,
        });
        if (selection.kind === "blocked")
            return selection;
        const keys = input.binding.journalBindingKeys ?? [];
        const sessions = input.binding.journalSources ?? [];
        const { removedKeys, removedSources } = selection;
        const retainedKeys = keys.filter((key) => !removedKeys.includes(key));
        const retainedSources = sessions.filter((source) => !removedSources.includes(source));
        if (!isCurrent()) {
            throw new Error("Telegram Workspace journal pruning lost leader authority.");
        }
        const binding = input.store.commitWorkspaceJournalEvidence(input.binding, retainedKeys, input.binding.journalBindingsComplete === true, retainedSources);
        if (!binding)
            return { kind: "blocked", reason: "state-changed" };
        if (removedKeys.length > 0 || removedSources.length > 0) {
            const published = await input.store.persistWorkspaceJournalEvidence(binding, isCurrent);
            if (!isCurrent())
                throw new Error("Telegram Workspace journal pruning lost leader authority.");
            if (!published)
                return { kind: "blocked", reason: "publication-refused" };
        }
        if (!isCurrent()) {
            throw new Error("Telegram Workspace journal pruning lost leader authority.");
        }
        return {
            kind: "committed",
            binding,
            removedKeys,
            ...(removedSources.length
                ? { removedSources: removedSources.map((source) => ({ ...source })) }
                : {}),
        };
    };
    const result = await runWithTelegramWorkspaceAdmissionsAsync({
        ledger: input.admission,
        assertCurrent,
        operationId: createTelegramWorkspaceAdmissionOperationId(),
        operationKind: "workspace.prune-journal-evidence",
        scopes: [{ kind: "target", target: input.binding.target }],
        operation: () => input.runExclusive(operation),
        onReleaseError(error) {
            input.onAdmissionReleaseError?.(error);
        },
    });
    assertCurrent();
    return result;
}
export function captureTelegramWorkspaceExternalProtection(input) {
    return captureTelegramWorkspaceExternalProtectionWithCache(input);
}
function captureTelegramWorkspaceExternalProtectionWithCache(input, targetCache, resolveHandoffTarget) {
    let liveOwner = "unknown";
    let acceptedWork = "unknown";
    let deliveryAuthority = "unknown";
    try {
        liveOwner = input.getLiveOwnerProtection(input.binding);
    }
    catch {
        // Unavailable registry/process evidence must not clear a binding.
    }
    try {
        const journals = input.captureJournalSources(input.binding);
        const local = input.getLocalAcceptedTargets(input.binding);
        acceptedWork = resolveAcceptedWorkProtectionWithCache({
            binding: input.binding,
            localAcceptedTargets: local.targets,
            journalSources: journals.sources,
            sourcesComplete: journals.complete && local.complete,
        }, targetCache, resolveHandoffTarget);
    }
    catch {
        // Unavailable queue or journal evidence must not clear accepted work.
    }
    try {
        deliveryAuthority =
            input.getDeliveryAuthorityProtection?.(input.binding) ?? "unknown";
    }
    catch {
        // Unavailable delivery evidence must not clear a binding.
    }
    return { liveOwner, acceptedWork, deliveryAuthority };
}
/** Shared read-only observer: protection and metadata pruning use the same scoped evidence path. */
export function createTelegramWorkspaceProtectionObserver(deps) {
    // One occupancy snapshot probes every binding synchronously; namespace and shared/discovered
    // journal reads are binding-independent, so read them once per snapshot instead of per binding.
    // Never widen this beyond one synchronous capture: post-fence rechecks need fresh evidence.
    let snapshot;
    const inspectNamespace = () => {
        if (!snapshot)
            return deps.inspectJournalNamespace?.();
        if (!snapshot.namespace) {
            try {
                snapshot.namespace = { value: deps.inspectJournalNamespace?.() };
            }
            catch (error) {
                snapshot.namespace = { error };
            }
        }
        if ("error" in snapshot.namespace)
            throw snapshot.namespace.error;
        return snapshot.namespace.value;
    };
    const withSnapshot = (run) => {
        if (snapshot)
            return run();
        snapshot = { reads: new Map(), targets: new Map() };
        try {
            return run();
        }
        finally {
            snapshot = undefined;
        }
    };
    const captureJournalSources = (candidate) => {
        const namespace = inspectNamespace();
        if (deps.inspectJournalNamespace &&
            (!namespace ||
                namespace.sources.filter((source) => source.role === "polling")
                    .length !== 1))
            throw new Error("Telegram strict namespace evidence is unavailable or incomplete.");
        // An archived, never-routed waiting text has no recipient. Its chooser
        // remains protected; any live copy or ambiguous origin still blocks globally.
        const unconfirmed = namespace?.retainedInputs?.filter(original => original.state !== "committed");
        if (namespace && unconfirmed?.length) {
            const polling = namespace.sources.find(source => source.role === "polling");
            const active = new Set();
            for (const { evidence } of namespace.sources)
                if (evidence.kind === "present")
                    for (const entry of evidence.file.entries)
                        active.add(entry.updateId);
            if (unconfirmed.some(original => {
                const address = original.waitingTextAddress;
                return !address || !polling || original.journalPath !== polling.path ||
                    active.has(original.updateId) || address.chatId !== candidate.target.chatId ||
                    address.threadId === candidate.target.threadId || candidate.target.threadId === undefined;
            }))
                throw new Error("Telegram namespace contains unresolved private retention evidence.");
        }
        const discovery = namespace
            ? {
                paths: namespace.sources
                    .filter((source) => source.role !== "polling" &&
                    source.evidence.kind === "present")
                    .map((source) => source.path),
                complete: true,
            }
            : candidate.journalBindingsComplete === true
                ? undefined
                : deps.discoverFollowerJournals?.();
        if (namespace && !deps.createJournalPathResolver)
            throw new Error("Telegram strict namespace protection requires discovered source resolution.");
        return captureTelegramWorkspaceJournalProtectionSources({
            binding: candidate,
            resolveLeader: deps.resolveLeaderJournal,
            createFollowerResolver: deps.createFollowerJournalResolver,
            ...(namespace ? { namespace } : {}),
            ...(deps.createSessionJournalResolver
                ? { createSessionResolver: deps.createSessionJournalResolver }
                : {}),
            ...(deps.withJournalReference
                ? { withJournalReference: deps.withJournalReference }
                : {}),
            ...(discovery && deps.createJournalPathResolver
                ? {
                    discovery: {
                        ...discovery,
                        createResolver: deps.createJournalPathResolver,
                    },
                }
                : {}),
            ...(snapshot ? { sharedSourceReads: snapshot.reads } : {}),
        });
    };
    const createHandoffTargetResolver = () => {
        const key = (owner) => JSON.stringify([
            owner.instanceId, owner.processId, owner.processBirthId, owner.sessionGeneration,
        ]);
        let targets;
        return (owner) => {
            if (!targets) {
                const registrations = new Map();
                for (const follower of deps.listFollowers()) {
                    const { instanceId, pid, processBirthId, sessionGeneration, target } = follower;
                    if (!instanceId || pid === undefined || !processBirthId || sessionGeneration === undefined)
                        continue;
                    const id = key({ instanceId, processId: pid, processBirthId, sessionGeneration });
                    const previous = registrations.get(id);
                    const unambiguous = !registrations.has(id) ||
                        (previous && target && sameTarget(previous, target));
                    registrations.set(id, unambiguous && target?.threadId !== undefined
                        ? { ...target }
                        : undefined);
                }
                targets = registrations;
            }
            // A replacement registration cannot conclusively locate cold custody.
            return targets.get(key(owner));
        };
    };
    const getJournalWriterProtection = deps.getJournalWriterProtection ?? (() => "unknown");
    const getLiveOwnerProtection = (binding, writer, requireExact = false) => {
        const owner = writer && getTelegramThreadOwnerFromProfileKey(writer.profileKey);
        // The manual owner key identifies the original role, not the Pi runtime registration.
        const exact = writer && owner?.kind === "manual-follower" &&
            owner.instanceId && getTelegramThreadOwnerKey(owner) === writer.profileKey && writer.instanceId &&
            writer.registrationGeneration && writer.registrationIncarnation &&
            writer.bindingKey === binding.bindingKey && writer.sessionId === binding.sessionId &&
            writer.target.threadId !== undefined && sameTarget(writer.target, binding.target) &&
            binding.journalBindingsComplete === true &&
            binding.journalSources?.some(source => source.sessionId === writer.sessionId && source.recipientBindingKey === writer.profileKey)
            ? writer
            : undefined;
        if (deps.listFollowers().some(follower => (follower.target && sameTarget(follower.target, binding.target)) ||
            (exact && (follower.instanceId === exact.instanceId || follower.profileKey === exact.profileKey))))
            return "protected";
        if (!deps.getJournalWriterProtection || (requireExact && !exact))
            return "unknown";
        let unknown = binding.journalBindingsComplete !== true;
        // Keep an unqualified reference or another session with the same writer key in
        // the ordinary liveness check. Exact revocation is never key-wide closure.
        const writerKeys = new Set([
            ...(binding.journalBindingKeys ?? []),
            ...(binding.journalSources ?? [])
                .filter(source => !exact || source.sessionId !== exact.sessionId ||
                source.recipientBindingKey !== exact.profileKey)
                .map(source => source.recipientBindingKey),
        ]);
        for (const key of writerKeys) {
            const protection = getJournalWriterProtection(key);
            if (protection === "protected")
                return "protected";
            if (protection === "unknown")
                unknown = true;
        }
        if (exact && !writerKeys.has(exact.profileKey) &&
            getJournalWriterProtection(exact.profileKey) === "unknown")
            unknown = true;
        return unknown ? "unknown" : "clear";
    };
    const captureOne = function (binding, coldDetach = false) {
        return captureTelegramWorkspaceExternalProtectionWithCache({
            binding,
            getLiveOwnerProtection(candidate) {
                return getLiveOwnerProtection(candidate, candidate.inactiveSinceMs !== undefined
                    ? candidate.eviction?.revokedWriter
                    : undefined);
            },
            getLocalAcceptedTargets(candidate) {
                const items = deps.getQueuedItems();
                const targets = [];
                const activeTarget = deps.getActiveTurnTarget();
                if (activeTarget)
                    targets.push(activeTarget);
                let complete = true;
                for (const item of items) {
                    if (item.target)
                        targets.push(item.target);
                    else if (item.chatId === candidate.target.chatId)
                        complete = false;
                }
                return { targets, complete };
            },
            captureJournalSources: coldDetach ? (candidate) => {
                const capture = captureJournalSources(candidate);
                // Detachment keeps every reference. Only the subsequent pressure CAS may
                // forget a missing family; writer, local work and delivery checks still apply.
                if (!capture.complete || candidate.journalBindingsComplete !== true)
                    return capture;
                return { ...capture, sources: capture.sources.filter(source => source.kind !== "missing-session") };
            } : captureJournalSources,
            ...(deps.getDeliveryAuthorityProtection
                ? {
                    getDeliveryAuthorityProtection: deps.getDeliveryAuthorityProtection,
                }
                : {}),
        }, snapshot?.targets, snapshot
            ? (snapshot.resolveHandoffTarget ??= createHandoffTargetResolver())
            : createHandoffTargetResolver());
    };
    return {
        capture: Object.assign((binding) => captureOne(binding), {
            captureForColdDetach: (binding) => captureOne(binding, true),
            withSnapshot,
            getPrunedWriterProtection(binding, writer) {
                if (binding.eviction || binding.inactiveSinceMs !== undefined)
                    return "unknown";
                try {
                    return getLiveOwnerProtection(binding, writer, true);
                }
                catch {
                    return "unknown";
                }
            },
            captureJournalSources,
            getJournalWriterProtection,
        }),
        captureJournalSources,
        getJournalWriterProtection,
    };
}
/** Callable protection view retained for callers that need no metadata observation ports. */
export function createTelegramWorkspaceExternalProtectionCapture(deps) {
    return createTelegramWorkspaceProtectionObserver(deps).capture;
}
export function createTelegramWorkspaceJournalEvidencePruner(deps) {
    return async (binding, isCurrent) => {
        const admission = deps.getAdmission();
        if (!admission)
            return { kind: "blocked", reason: "state-changed" };
        const profileKey = admission.getProfileKey();
        return pruneTelegramWorkspaceJournalEvidence({
            store: deps.store,
            binding,
            admission,
            runExclusive: deps.runExclusive,
            capture: () => deps.protection.captureJournalSources(binding),
            getJournalWriterProtection: deps.protection.getJournalWriterProtection,
            getLeaderEpoch: deps.getLeaderEpoch,
            getProfileKey: () => deps.getAdmission()?.getProfileKey() ?? "",
            isCurrent: () => isCurrent() && deps.getAdmission()?.getProfileKey() === profileKey,
        });
    };
}
export function isCurrentTelegramWorkspaceBinding(store, expected) {
    return store
        .listWorkspaceBindings()
        .some((binding) => isDeepStrictEqual(binding, expected));
}
/**
 * Demand-only preparation for pressure retirement. Every removed group is still
 * owned by the journal's exact dead-owner CAS; this function never clears local
 * queue memory or turns unknown evidence into deletion authority.
 */
export function createTelegramWorkspaceDeadOwnerQueueReclaimer(deps) {
    const localProtection = (binding) => {
        const active = deps.getActiveTurnTarget();
        if (active && sameTarget(active, binding.target))
            return "protected";
        let unknown = false;
        for (const item of deps.getQueuedItems()) {
            if (item.target && sameTarget(item.target, binding.target))
                return "protected";
            if (!item.target && item.chatId === binding.target.chatId)
                unknown = true;
        }
        return unknown ? "unknown" : "clear";
    };
    return async (binding, isCurrent) => {
        if (!isCurrent() || !deps.isBindingCurrent(binding)) {
            return { kind: "blocked", reason: "authority-changed" };
        }
        // Session addresses require exact resolution; never substitute a flat same-hash journal.
        if (binding.journalSources?.length && !deps.createSessionJournalResolver)
            return { kind: "blocked", reason: "incomplete-source" };
        const initial = deps.getExternalProtection(binding);
        if (initial.liveOwner !== "clear" ||
            initial.deliveryAuthority !== "clear") {
            return { kind: "blocked", reason: "live-owner" };
        }
        if (localProtection(binding) !== "clear") {
            return { kind: "blocked", reason: "local-work" };
        }
        if (initial.acceptedWork === "clear")
            return { kind: "not-needed" };
        const discovery = binding.journalBindingsComplete === true
            ? undefined
            : deps.discoverFollowerJournals?.();
        let complete = binding.journalBindingsComplete === true || discovery?.complete === true;
        const sources = [];
        const recoveryKeys = new Set();
        const capture = (scope, resolve) => {
            try {
                const source = resolve();
                if (!source?.recoveryKey || !source.readForProtection) {
                    complete = false;
                    return;
                }
                if (recoveryKeys.has(source.recoveryKey))
                    return;
                const snapshot = deps.withJournalReference
                    ? deps.withJournalReference(source, source.readForProtection)
                    : source.readForProtection();
                recoveryKeys.add(source.recoveryKey);
                sources.push({ scope, binding: source, entries: snapshot.entries });
            }
            catch {
                complete = false;
            }
        };
        capture("shared", deps.resolveLeaderJournal);
        for (const key of binding.journalBindingKeys ?? []) {
            capture("binding", deps.createFollowerJournalResolver(key));
        }
        for (const source of binding.journalSources ?? []) {
            capture("binding", deps.createSessionJournalResolver(source.recipientBindingKey, source.sessionId));
        }
        for (const path of discovery?.paths ?? []) {
            if (!deps.createJournalPathResolver) {
                complete = false;
                break;
            }
            capture("discovered", deps.createJournalPathResolver(path));
        }
        if (!complete)
            return { kind: "blocked", reason: "incomplete-source" };
        const plans = [];
        for (const source of sources) {
            const relevant = source.scope === "binding"
                ? [...source.entries]
                : source.entries.filter((entry) => {
                    const target = getJournalUpdateTarget(entry.update);
                    return !!target && sameTarget(target, binding.target);
                });
            if (source.scope === "binding" &&
                relevant.some((entry) => {
                    const target = getJournalUpdateTarget(entry.update);
                    return !target || !sameTarget(target, binding.target);
                }))
                return { kind: "blocked", reason: "unsupported-custody" };
            const seen = new Set();
            for (const entry of relevant) {
                if (!isTelegramWorkspaceDeadQueueEntryReclaimable(entry)) {
                    return { kind: "blocked", reason: "unsupported-custody" };
                }
                if (seen.has(entry.queueReceiptId))
                    continue;
                const receiptEntries = source.entries.filter((candidate) => candidate.queueReceiptId === entry.queueReceiptId);
                if (!receiptEntries.length ||
                    receiptEntries.some((candidate) => {
                        const target = getJournalUpdateTarget(candidate.update);
                        return (candidate.state !== "queued" ||
                            candidate.queueKind !== entry.queueKind ||
                            !candidate.queueOwner ||
                            candidate.queueHandoff !== undefined ||
                            candidate.queueOwner.handoffId !== undefined ||
                            !isDeepStrictEqual(candidate.queueOwner, entry.queueOwner) ||
                            !target ||
                            !sameTarget(target, binding.target));
                    }))
                    return { kind: "blocked", reason: "unsupported-custody" };
                seen.add(entry.queueReceiptId);
                plans.push({
                    source: source.binding,
                    recovery: {
                        queueKind: entry.queueKind,
                        receiptId: entry.queueReceiptId,
                        sourceUpdateIds: receiptEntries
                            .map((candidate) => candidate.updateId)
                            .sort((a, b) => a - b),
                        deadOwner: entry.queueOwner,
                        recoveryOwner: deps.getRecoveryOwner(),
                    },
                });
            }
        }
        if (!plans.length)
            return { kind: "blocked", reason: "protection-retained" };
        for (const plan of plans) {
            let liveness = "unverifiable";
            try {
                liveness = deps.getQueueOwnerLiveness(plan.recovery.deadOwner);
            }
            catch {
                /* Unknown process evidence is never destructive authority. */
            }
            if (liveness === "alive")
                return { kind: "blocked", reason: "owner-alive" };
            if (liveness !== "dead")
                return { kind: "blocked", reason: "owner-unverifiable" };
        }
        const recoveredIds = [];
        for (const plan of plans) {
            if (!isCurrent() || !deps.isBindingCurrent(binding)) {
                return { kind: "blocked", reason: "authority-changed" };
            }
            const current = deps.getExternalProtection(binding);
            if (current.liveOwner !== "clear" ||
                current.deliveryAuthority !== "clear") {
                return { kind: "blocked", reason: "live-owner" };
            }
            if (localProtection(binding) !== "clear") {
                return { kind: "blocked", reason: "local-work" };
            }
            let result;
            try {
                const recover = () => plan.source.journal.recoverDeadQueueOwner(plan.recovery);
                result = deps.withJournalReference ? deps.withJournalReference(plan.source, recover) : recover();
            }
            catch (error) {
                try {
                    deps.onMutationError?.(error);
                }
                catch {
                    /* Diagnostics are fail-open. */
                }
                return { kind: "blocked", reason: "mutation-refused" };
            }
            if (result.status === "owner-alive") {
                return { kind: "blocked", reason: "owner-alive" };
            }
            if (result.status === "owner-unverifiable") {
                return { kind: "blocked", reason: "owner-unverifiable" };
            }
            recoveredIds.push(...result.recoveredUpdateIds);
        }
        if (!isCurrent() || !deps.isBindingCurrent(binding)) {
            return { kind: "blocked", reason: "authority-changed" };
        }
        const after = deps.getExternalProtection(binding);
        if (after.liveOwner !== "clear" ||
            after.acceptedWork !== "clear" ||
            after.deliveryAuthority !== "clear") {
            return { kind: "blocked", reason: "protection-retained" };
        }
        return {
            kind: "recovered",
            receipts: plans.length,
            updateIds: recoveredIds.sort((a, b) => a - b),
        };
    };
}
export async function adoptTelegramWorkspaceRetirementIntent(input) {
    return input.runExclusive(async () => {
        const leaderEpoch = input.getLeaderEpoch();
        const profileKey = input.getProfileKey();
        const isCurrent = () => leaderEpoch !== undefined &&
            input.getLeaderEpoch() === leaderEpoch &&
            input.getProfileKey() === profileKey &&
            input.isCurrent?.() !== false;
        if (!isCurrent())
            throw new Error("Telegram Workspace retirement adoption requires current leader authority.");
        const intents = input.store.listWorkspaceRetirementIntents();
        if (intents.length !== 1 || !isDeepStrictEqual(intents[0], input.intent)) {
            return { kind: "blocked", reason: "intent-conflict" };
        }
        if (input.intent.profileKey !== profileKey) {
            return { kind: "blocked", reason: "profile-changed" };
        }
        const binding = input.store
            .listWorkspaceBindings()
            .find((candidate) => candidate.bindingKey === input.intent.binding.bindingKey);
        if (!binding || !isDeepStrictEqual(binding, input.intent.binding)) {
            return { kind: "blocked", reason: "binding-changed" };
        }
        const eligible = input.store
            .captureWorkspaceSlotOccupancy(input.getExternalProtection, {
            expectedRetirement: input.intent,
        })
            .bindings.find((candidate) => candidate.bindingKey === binding.bindingKey)?.protection === "eligible";
        if (!eligible)
            return { kind: "blocked", reason: "protection-changed" };
        const replacement = { ...input.intent, leaderEpoch: leaderEpoch };
        if (!isCurrent())
            throw new Error("Telegram Workspace retirement adoption lost leader authority.");
        if (!(await input.store.replaceWorkspaceRetirementIntent(input.intent, replacement, isCurrent)))
            return { kind: "blocked", reason: "commit-rejected" };
        return { kind: "adopted", intent: replacement };
    });
}
function isTelegramWorkspaceDeletionConfirmedAbsent(target, error) {
    if (!(error instanceof Error))
        return false;
    const status = "status" in error && typeof error.status === "number"
        ? error.status
        : undefined;
    return status === 400 && isTelegramTopicDeletionConfirmed(target, error);
}
function matchesTelegramWorkspaceRetirementFence(fence, intent) {
    return (fence.retirementIntentId === intent.id &&
        fence.profileKey === intent.profileKey &&
        fence.bindingKey === intent.binding.bindingKey &&
        fence.slot === intent.binding.slot &&
        fence.target.chatId === intent.binding.target.chatId &&
        fence.target.threadId === intent.binding.target.threadId &&
        fence.retirementRequestedAtMs === intent.requestedAtMs);
}
async function cancelRejectedTelegramWorkspaceRetirement(input, retained) {
    const epoch = input.getLeaderEpoch();
    const isCurrent = () => epoch !== undefined &&
        input.getLeaderEpoch() === epoch &&
        input.getProfileKey() === retained.profileKey &&
        input.isCurrent?.() !== false;
    if (!isCurrent())
        return { kind: "retained", reason: "authority-changed" };
    if (retained.phase !== "deletion-rejected" ||
        (retained.destructiveKind ?? "pressure-retirement") !==
            "pressure-retirement") {
        return { kind: "retained", reason: "fence-conflict" };
    }
    const owner = input.admission.getOwner();
    const fence = retained.leaderEpoch === epoch && isDeepStrictEqual(retained.owner, owner)
        ? retained
        : input.admission.adoptRetirementFence(retained, {
            owner,
            leaderEpoch: epoch,
        });
    if (fence.phase !== "deletion-rejected")
        return { kind: "retained", reason: "fence-conflict" };
    const bindingRetained = () => input.store
        .listWorkspaceBindings()
        .some((binding) => binding.bindingKey === fence.bindingKey &&
        binding.slot === fence.slot &&
        sameTarget(binding.target, fence.target));
    const intents = input.store.listWorkspaceRetirementIntents();
    if (!bindingRetained() ||
        intents.length > 1 ||
        (intents[0] && !matchesTelegramWorkspaceRetirementFence(fence, intents[0]))) {
        return { kind: "retained", reason: "stale-intent" };
    }
    if (intents[0] && !input.store.removeWorkspaceRetirementIntent(intents[0])) {
        return { kind: "retained", reason: "commit-rejected" };
    }
    // Publish even after a same-store retry whose failed write left only a dirty
    // in-memory withdrawal. The rejection fence protects both commit prefixes.
    await input.store.persist();
    if (!isCurrent())
        return { kind: "retained", reason: "authority-changed" };
    if (input.store.listWorkspaceRetirementIntents().length ||
        !bindingRetained()) {
        return { kind: "retained", reason: "commit-rejected" };
    }
    try {
        await settleTelegramWorkspaceFence(input.admission, "completeRejectedRetirementFence", fence, isCurrent);
    }
    catch {
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        if (input.admission.read().fence)
            return { kind: "retained", reason: "fence-release-unconfirmed" };
    }
    return { kind: "cancelled", reason: "delete-rejected" };
}
export async function executeTelegramWorkspaceRetirement(input) {
    input = { ...input, intent: structuredClone(input.intent) };
    return input.runExclusive(async () => {
        const isCurrent = () => input.getLeaderEpoch() === input.intent.leaderEpoch &&
            input.getProfileKey() === input.intent.profileKey &&
            input.isCurrent?.() !== false;
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        if (!input.intent.binding.slot ||
            !/^[A-Z]$/u.test(input.intent.binding.slot)) {
            return { kind: "retained", reason: "stale-intent" };
        }
        const owner = input.admission.getOwner();
        const storedFence = input.admission.read().fence;
        if (storedFence && !isTelegramWorkspaceRetirementFence(storedFence)) {
            return { kind: "retained", reason: "fence-conflict" };
        }
        let fence = storedFence;
        if (fence &&
            ((fence.destructiveKind ?? "pressure-retirement") !== "pressure-retirement" ||
                !matchesTelegramWorkspaceRetirementFence(fence, input.intent))) {
            return { kind: "retained", reason: "fence-conflict" };
        }
        if (fence &&
            (fence.leaderEpoch !== input.intent.leaderEpoch ||
                fence.owner.processId !== owner.processId ||
                fence.owner.processBirthId !== owner.processBirthId)) {
            fence = input.admission.adoptRetirementFence(fence, {
                owner,
                leaderEpoch: input.intent.leaderEpoch,
            });
        }
        if (fence?.phase === "deletion-rejected") {
            return cancelRejectedTelegramWorkspaceRetirement({ ...input, isCurrent }, fence);
        }
        const intent = input.store
            .listWorkspaceRetirementIntents()
            .find((candidate) => isDeepStrictEqual(candidate, input.intent));
        const binding = input.store
            .listWorkspaceBindings()
            .find((candidate) => candidate.bindingKey === input.intent.binding.bindingKey);
        if (!intent ||
            !binding ||
            !isDeepStrictEqual(binding, input.intent.binding)) {
            return { kind: "retained", reason: "stale-intent" };
        }
        if (fence?.phase === "commit-ready") {
            // Exact confirmed absence retires any same-target routing record that
            // survived the deletion attempt. The fence prevents replacement target
            // publication while this stale local projection is removed.
            input.store.markStaleByTarget(binding.target, "deleted");
        }
        const eligible = () => input.store
            .captureWorkspaceSlotOccupancy(input.getExternalProtection, {
            expectedRetirement: input.intent,
        })
            .bindings.find((candidate) => candidate.bindingKey === input.intent.binding.bindingKey)?.protection === "eligible";
        if (!eligible())
            return { kind: "retained", reason: "protection-changed" };
        if (!fence) {
            const request = {
                // A fresh attempt after proven rejection must not revive an old permit.
                operationId: createTelegramWorkspaceAdmissionOperationId(),
                retirementIntentId: input.intent.id,
                bindingKey: binding.bindingKey,
                slot: binding.slot,
                target: binding.target,
                leaderEpoch: input.intent.leaderEpoch,
                retirementRequestedAtMs: input.intent.requestedAtMs,
            };
            const acquired = input.admission.acquireFenceWhenCurrent
                ? await input.admission.acquireFenceWhenCurrent(request, isCurrent)
                : input.admission.acquireRetirementFence(request);
            if (!acquired)
                return { kind: "retained", reason: "authority-changed" };
            if (acquired.kind === "blocked") {
                return {
                    kind: "retained",
                    reason: acquired.reason === "admission-active"
                        ? "admission-active"
                        : "fence-conflict",
                };
            }
            fence = acquired.fence;
            if (!isCurrent())
                return { kind: "retained", reason: "authority-changed" };
            // A fresh lease check cannot certify the binding observed before the State wait.
            if (!input.store.listWorkspaceRetirementIntents().some(row => isDeepStrictEqual(row, intent)) ||
                !input.store.listWorkspaceBindings().some(row => isDeepStrictEqual(row, binding))) {
                await settleTelegramWorkspaceFence(input.admission, "releaseUnissuedRetirementFence", fence, isCurrent);
                return { kind: "retained", reason: "stale-intent" };
            }
        }
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        if (fence.phase === "fenced" && !eligible()) {
            await settleTelegramWorkspaceFence(input.admission, "releaseUnissuedRetirementFence", fence, isCurrent);
            return { kind: "retained", reason: "protection-changed" };
        }
        // Spend the single cleanup permit before publication. A crash on either side of
        // the local commit may strand a tab, never authorize a second deletion.
        let permit;
        if (fence.phase === "fenced") {
            const issued = input.admission.issueDeletionPermit(fence);
            if (issued.kind !== "issued")
                return { kind: "retained", reason: "permit-unavailable" };
            fence = issued.fence;
            permit = issued.permit;
        }
        if (fence.phase !== "deletion-issued" && fence.phase !== "commit-ready")
            return { kind: "retained", reason: "fence-conflict" };
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        if (!eligible())
            return { kind: "retained", reason: "protection-changed" };
        const issuedAt = fence.phase === "deletion-issued" ? fence.deletionIssuedAtMs : undefined;
        if (!await input.store.commitWorkspaceRetirement(input.intent, isCurrent, issuedAt))
            return { kind: "retained", reason: "commit-rejected" };
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        // The transport synchronously checks the still-held fence at issuance. Only
        // diagnostics can follow the await; a late result cannot mutate any binding.
        if (permit) {
            const report = (outcome) => {
                try {
                    if (isCurrent())
                        input.onCleanup?.(outcome, binding.target);
                }
                catch { /* diagnostic only */ }
            };
            const cleanup = async (issued) => {
                try {
                    await input.deleteForumTopic(issued, {
                        chat_id: binding.target.chatId, message_thread_id: binding.target.threadId,
                    }, { maxAttempts: 1 });
                    report("confirmed");
                }
                catch (error) {
                    const target = getTelegramApiErrorRequestTarget(error);
                    const exact = target && sameTarget(target, binding.target) &&
                        isTelegramApiRequestRejected(error, "deleteForumTopic");
                    report(!exact ? "unconfirmed" :
                        isTelegramWorkspaceDeletionConfirmedAbsent(binding.target, error) ? "confirmed" : "rejected");
                }
            };
            void cleanup(permit);
        }
        if (!isCurrent())
            return { kind: "retained", reason: "authority-changed" };
        try {
            await settleTelegramWorkspaceFence(input.admission, fence.phase === "deletion-issued" ? "completeReleasedSlot" : "completeRetirementFence", fence, isCurrent);
        }
        catch {
            if (!isCurrent())
                return { kind: "retained", reason: "authority-changed" };
            if (input.admission.read().fence)
                return { kind: "retained", reason: "fence-release-unconfirmed" };
        }
        return {
            kind: "retired",
            bindingKey: binding.bindingKey,
            slot: binding.slot,
        };
    });
}
function matchesTelegramWorkspaceRetirementExpectedVictim(expected, victim) {
    return (typeof expected.slot === "string" &&
        typeof victim.slot === "string" &&
        expected.bindingKey === victim.bindingKey &&
        expected.slot.toLowerCase() === victim.slot.toLowerCase() &&
        sameTarget(expected.target, victim.target));
}
export function canResetPressureJournal(listBindings, listFollowers, getProfileName, path) {
    const profile = getProfileName();
    const owners = listBindings().filter(binding => binding.journalSources?.some(source => resolveTelegramSessionJournalPath(source.sessionId, source.recipientBindingKey, undefined, profile) === path));
    const binding = owners.length === 1 ? owners[0] : undefined;
    const now = Date.now();
    return !!binding?.slot && binding.journalBindingsComplete === true &&
        isTelegramWorkspaceDetachedPressureAgeMet(getTelegramWorkspaceDetachedVictimRankMs(binding, now), now) &&
        !listFollowers().some(row => row.slot === binding.slot);
}
export function isTelegramWorkspaceDetachedPressureAgeMet(signalMs, nowMs) {
    return signalMs !== undefined && Number.isFinite(signalMs) && signalMs >= 0 &&
        Number.isFinite(nowMs) && nowMs - signalMs >= TELEGRAM_WORKSPACE_INACTIVITY_MS;
}
/** Detachment does not refresh genuine slot-use history. */
export function getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs) {
    const inactive = binding.inactiveSinceMs;
    if (inactive === undefined || !Number.isFinite(inactive) || inactive < 0 || inactive > nowMs)
        return undefined;
    const rank = binding.lastMeaningfulUseAtMs ?? inactive;
    return Number.isFinite(rank) && rank >= 0 && rank <= nowMs ? rank : undefined;
}
function planDetachedWorkspaceSlotAllocation(snapshot, bindings) {
    const byKey = new Map(bindings.map((binding) => [binding.bindingKey, binding]));
    return planTelegramWorkspaceSlotAllocation({
        ...snapshot,
        bindings: snapshot.bindings.map((entry) => {
            if (entry.protection !== "eligible")
                return entry;
            const binding = byKey.get(entry.bindingKey);
            if (!binding || binding.inactiveSinceMs !== entry.inactiveSinceMs ||
                binding.slot?.toLowerCase() !== entry.slot)
                return { ...entry, protection: "unknown" };
            return {
                ...entry,
                inactiveSinceMs: getTelegramWorkspaceDetachedVictimRankMs(binding, snapshot.nowMs),
                pressureDeferred: !isTelegramWorkspaceDetachedPressureAgeMet(getTelegramWorkspaceDetachedVictimRankMs(binding, snapshot.nowMs), snapshot.nowMs),
            };
        }),
    });
}
function findEligibleCandidate(occupancy, reservedSlots, nowMs, bindings) {
    const allocation = planDetachedWorkspaceSlotAllocation({
        bindings: occupancy,
        reservedSlots,
        nowMs,
    }, bindings);
    if (allocation.kind === "free") {
        return { kind: "not-needed", reason: "free-capacity" };
    }
    if (allocation.kind === "blocked")
        return allocation;
    return { kind: "candidate", candidate: allocation.candidate };
}
export async function prepareTelegramWorkspaceRetirement(deps) {
    const getNowMs = deps.getNowMs ?? Date.now;
    const leaderEpoch = deps.getLeaderEpoch();
    const profileKey = deps.getProfileKey();
    const isCurrent = () => leaderEpoch !== undefined &&
        deps.getLeaderEpoch() === leaderEpoch &&
        deps.getProfileKey() === profileKey &&
        deps.isCurrent?.() !== false;
    if (!isCurrent())
        throw new Error("Telegram Workspace retirement requires current leader authority.");
    const existing = deps.store.listWorkspaceRetirementIntents();
    if (existing.length > 1) {
        return { kind: "blocked", reason: "existing-intent-conflict" };
    }
    if (existing.length === 1) {
        const intent = existing[0];
        if (deps.expectedVictim &&
            !matchesTelegramWorkspaceRetirementExpectedVictim(deps.expectedVictim, intent.binding)) {
            return { kind: "blocked", reason: "existing-intent-conflict" };
        }
        const binding = deps.store
            .listWorkspaceBindings()
            .find((candidate) => candidate.bindingKey === intent.binding.bindingKey);
        const snapshot = deps.store.captureWorkspaceSlotOccupancy(deps.getExternalProtection, { expectedRetirement: intent });
        const candidate = snapshot.bindings.find((entry) => entry.bindingKey === intent.binding.bindingKey);
        if (intent.profileKey !== profileKey ||
            intent.leaderEpoch !== leaderEpoch ||
            !binding ||
            !isDeepStrictEqual(binding, intent.binding) ||
            candidate?.protection !== "eligible") {
            return { kind: "blocked", reason: "stale-intent" };
        }
        if (!isCurrent())
            throw new Error("Telegram Workspace retirement lost leader authority.");
        await deps.store.persist();
        if (!isCurrent())
            throw new Error("Telegram Workspace retirement lost leader authority.");
        return { kind: "ready", intent };
    }
    const nowMs = getNowMs();
    const snapshot = deps.store.captureWorkspaceSlotOccupancy(deps.getExternalProtection);
    const bindings = deps.store.listWorkspaceBindings();
    const selection = findEligibleCandidate(snapshot.bindings, snapshot.reservedSlots, nowMs, bindings);
    if (selection.kind !== "candidate")
        return selection;
    const selected = selection.candidate;
    const binding = bindings.find((candidate) => candidate.bindingKey === selected.bindingKey);
    if (!binding?.slot ||
        binding.slot.toLowerCase() !== selected.slot ||
        getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs) !== selected.inactiveSinceMs) {
        return { kind: "blocked", reason: "state-changed" };
    }
    if (deps.expectedVictim &&
        !matchesTelegramWorkspaceRetirementExpectedVictim(deps.expectedVictim, binding)) {
        return { kind: "blocked", reason: "state-changed" };
    }
    const intent = {
        id: `workspace-retirement:pressure:${binding.bindingKey}:${binding.slot}:${binding.inactiveSinceMs}`,
        reason: "pressure",
        profileKey,
        binding,
        leaderEpoch: leaderEpoch,
        requestedAtMs: nowMs,
    };
    if (!isCurrent())
        throw new Error("Telegram Workspace retirement lost leader authority.");
    if (!deps.store.upsertWorkspaceRetirementIntent(intent)) {
        return { kind: "blocked", reason: "state-changed" };
    }
    const rechecked = deps.store
        .captureWorkspaceSlotOccupancy(deps.getExternalProtection, {
        expectedRetirement: intent,
    })
        .bindings.find((candidate) => candidate.bindingKey === binding.bindingKey);
    if (rechecked?.protection !== "eligible" ||
        rechecked.inactiveSinceMs !== binding.inactiveSinceMs ||
        !isTelegramWorkspaceDetachedPressureAgeMet(selected.inactiveSinceMs, getNowMs()) || !isCurrent()) {
        deps.store.removeWorkspaceRetirementIntent(intent);
        if (!isCurrent())
            throw new Error("Telegram Workspace retirement lost leader authority.");
        return { kind: "blocked", reason: "state-changed" };
    }
    await deps.store.persist();
    if (!isCurrent())
        throw new Error("Telegram Workspace retirement lost leader authority.");
    return { kind: "ready", intent };
}
export async function runTelegramWorkspaceRetirementLifecycle(input) {
    let intent = input.store.listWorkspaceRetirementIntents()[0];
    const retainedFence = input.admission.read().fence;
    if (input.expectedVictim &&
        ((intent &&
            !matchesTelegramWorkspaceRetirementExpectedVictim(input.expectedVictim, intent.binding)) ||
            (!intent &&
                retainedFence &&
                isTelegramWorkspaceRetirementFence(retainedFence) &&
                !matchesTelegramWorkspaceRetirementExpectedVictim(input.expectedVictim, retainedFence)))) {
        return {
            kind: "blocked",
            stage: "adoption",
            reason: "existing-intent-conflict",
        };
    }
    if (retainedFence &&
        isTelegramWorkspaceRetirementFence(retainedFence) &&
        retainedFence.phase === "deletion-rejected") {
        return input.runExclusive(() => cancelRejectedTelegramWorkspaceRetirement(input, retainedFence));
    }
    if (!intent &&
        retainedFence &&
        isTelegramWorkspaceRetirementFence(retainedFence) &&
        (retainedFence.destructiveKind ?? "pressure-retirement") ===
            "pressure-retirement" &&
        (retainedFence.phase === "commit-ready" || retainedFence.phase === "deletion-issued")) {
        return input.runExclusive(async () => {
            const epoch = input.getLeaderEpoch();
            if (epoch === undefined ||
                input.getProfileKey() !== retainedFence.profileKey ||
                input.isCurrent?.() === false)
                return { kind: "retained", reason: "authority-changed" };
            if (input.store.listWorkspaceRetirementIntents().length ||
                input.store
                    .listWorkspaceBindings()
                    .some(binding => binding.bindingKey === retainedFence.bindingKey ||
                    binding.slot === retainedFence.slot || sameTarget(binding.target, retainedFence.target)) ||
                (retainedFence.phase === "deletion-issued" &&
                    !input.store.isRetiredWorkspaceTarget(retainedFence.target, retainedFence.deletionIssuedAtMs))) {
                return { kind: "retained", reason: "stale-intent" };
            }
            const owner = input.admission.getOwner();
            const fence = retainedFence.leaderEpoch === epoch &&
                isDeepStrictEqual(retainedFence.owner, owner)
                ? retainedFence
                : input.admission.adoptRetirementFence(retainedFence, {
                    owner,
                    leaderEpoch: epoch,
                });
            if (fence.slot === null)
                return { kind: "retained", reason: "stale-intent" };
            const current = () => input.getLeaderEpoch() === epoch && input.getProfileKey() === fence.profileKey && input.isCurrent?.() !== false;
            await settleTelegramWorkspaceFence(input.admission, fence.phase === "deletion-issued" ? "completeReleasedSlot" : "completeRetirementFence", fence, current);
            return {
                kind: "retired",
                bindingKey: fence.bindingKey,
                slot: fence.slot,
            };
        });
    }
    if (intent) {
        if (retainedFence &&
            isTelegramWorkspaceRetirementFence(retainedFence) &&
            retainedFence.phase === "commit-ready" &&
            matchesTelegramWorkspaceRetirementFence(retainedFence, intent)) {
            const resumed = await input.runExclusive(async () => {
                const epoch = input.getLeaderEpoch();
                const profileKey = input.getProfileKey();
                const isCurrent = () => epoch !== undefined &&
                    input.getLeaderEpoch() === epoch &&
                    input.getProfileKey() === profileKey &&
                    input.isCurrent?.() !== false;
                if (!isCurrent() || intent.profileKey !== profileKey)
                    return undefined;
                const intents = input.store.listWorkspaceRetirementIntents();
                const binding = input.store
                    .listWorkspaceBindings()
                    .find((candidate) => candidate.bindingKey === intent.binding.bindingKey);
                if (intents.length !== 1 ||
                    !isDeepStrictEqual(intents[0], intent) ||
                    !binding ||
                    !isDeepStrictEqual(binding, intent.binding))
                    return undefined;
                if (intent.leaderEpoch === epoch)
                    return intent;
                const replacement = { ...intent, leaderEpoch: epoch };
                return (await input.store.replaceWorkspaceRetirementIntent(intent, replacement, isCurrent))
                    ? replacement
                    : undefined;
            });
            if (!resumed)
                return {
                    kind: "blocked",
                    stage: "adoption",
                    reason: "commit-rejected",
                };
            intent = resumed;
        }
        else {
            const adoption = await adoptTelegramWorkspaceRetirementIntent({
                store: input.store,
                intent,
                getExternalProtection: input.getExternalProtection,
                getLeaderEpoch: input.getLeaderEpoch,
                getProfileKey: input.getProfileKey,
                isCurrent: input.isCurrent,
                runExclusive: input.runExclusive,
            });
            if (adoption.kind !== "adopted") {
                return { kind: "blocked", stage: "adoption", reason: adoption.reason };
            }
            intent = adoption.intent;
        }
    }
    else {
        const preparation = await prepareTelegramWorkspaceRetirement({
            store: input.store,
            getExternalProtection: input.getExternalProtection,
            getLeaderEpoch: input.getLeaderEpoch,
            getProfileKey: input.getProfileKey,
            isCurrent: input.isCurrent,
            getNowMs: input.getNowMs,
            expectedVictim: input.expectedVictim,
        });
        if (preparation.kind === "not-needed")
            return preparation;
        if (preparation.kind === "blocked") {
            return {
                kind: "blocked",
                stage: "preparation",
                reason: preparation.reason,
            };
        }
        intent = preparation.intent;
    }
    return executeTelegramWorkspaceRetirement({
        store: input.store,
        intent,
        getExternalProtection: input.getExternalProtection,
        getLeaderEpoch: input.getLeaderEpoch,
        getProfileKey: input.getProfileKey,
        isCurrent: input.isCurrent,
        runExclusive: input.runExclusive,
        admission: input.admission,
        deleteForumTopic: input.deleteForumTopic,
        onCleanup: input.onCleanup,
    });
}
/** Retry allocation once, only after the failed operation released all ordinary leases. */
export function createTelegramWorkspaceSlotRotation(input) {
    const requests = createTelegramWorkspaceOperationGate();
    // Recovery takes ordinary admission before the shared gate. Retirement itself uses only its destructive fence.
    const recovery = createTelegramWorkspaceOperationRuntime({
        gate: input,
        getWorkspaceAdmission: input.getAdmission,
        onReleaseError: input.onReleaseError,
    });
    return async (operation) => {
        const admission = input.getAdmission();
        const epoch = input.getLeaderEpoch();
        if (!admission || epoch === undefined)
            return operation();
        const profileKey = admission.getProfileKey(), generation = input.getSessionGeneration?.();
        const isCurrent = () => input.getSessionGeneration?.() === generation && input.getLeaderEpoch() === epoch &&
            input.getAdmission()?.getProfileKey() === profileKey;
        const assertCurrent = () => {
            if (!isCurrent())
                throw new Error("Telegram Workspace rotation lost leader authority.");
        };
        return requests.runExclusive(async () => {
            if (!isCurrent())
                throw new Error("Telegram Workspace allocation lost leader authority.");
            const rotate = async (expectedVictim) => {
                const result = await input.runExclusive(async () => {
                    if (!isCurrent())
                        throw new Error("Telegram Workspace rotation lost leader authority.");
                    await input.store.load();
                    if (!isCurrent())
                        throw new Error("Telegram Workspace rotation lost leader authority.");
                    return runTelegramWorkspaceRetirementLifecycle({
                        store: input.store,
                        admission,
                        getExternalProtection: input.getExternalProtection,
                        getLeaderEpoch: input.getLeaderEpoch,
                        getProfileKey: () => profileKey,
                        isCurrent,
                        expectedVictim,
                        // This entire lifecycle already owns the shared gate, without an admission lease.
                        runExclusive: async (action) => action(),
                        onCleanup(outcome, target) {
                            input.recordEvent("Retired Workspace Thread cleanup.", { phase: "pressure-cleanup", outcome, threadId: target.threadId });
                        },
                        deleteForumTopic(permit, body) {
                            let spent = false;
                            return input.deleteThread(() => {
                                if (spent)
                                    throw new Error("Telegram Workspace deletion permit was already consumed.");
                                spent = true;
                                const fence = admission.read().fence;
                                if (!isCurrent() ||
                                    !fence ||
                                    !isTelegramWorkspaceRetirementFence(fence) ||
                                    (fence.destructiveKind ?? "pressure-retirement") !==
                                        "pressure-retirement" ||
                                    (permit.destructiveKind ?? "pressure-retirement") !==
                                        "pressure-retirement" ||
                                    fence.phase !== "deletion-issued" ||
                                    !isDeepStrictEqual(fence.owner, admission.getOwner()) ||
                                    fence.profileKey !== permit.profileKey ||
                                    fence.leaderEpoch !== permit.leaderEpoch ||
                                    fence.operationId !== permit.operationId ||
                                    fence.retirementIntentId !== permit.retirementIntentId ||
                                    fence.bindingKey !== permit.bindingKey ||
                                    fence.slot !== permit.slot ||
                                    fence.deletionIssuedAtMs !== permit.issuedAtMs ||
                                    !sameTarget(fence.target, permit.target) ||
                                    body.chat_id !== permit.target.chatId ||
                                    body.message_thread_id !== permit.target.threadId) {
                                    throw new Error("Telegram Workspace deletion permit is stale.");
                                }
                                return { ...permit.target };
                            });
                        },
                    });
                });
                if (result.kind !== "retired" &&
                    result.kind !== "not-needed" &&
                    result.kind !== "cancelled") {
                    if (result.reason === "recent-activity") {
                        throw new Error(`Telegram Workspace slots A-Z are full; retry after ${TELEGRAM_WORKSPACE_INACTIVITY_MS / 1000} seconds without activity on an eligible slot.`);
                    }
                    throw new Error(`Telegram Workspace slots A-Z are unavailable; rotation blocked (${result.reason}).`);
                }
                if (result.kind === "retired") {
                    try {
                        input.recordEvent("Telegram Workspace slot rotated.", {
                            slot: result.slot,
                        });
                    }
                    catch {
                        /* Diagnostics cannot turn completed retirement into another attempt. */
                    }
                }
                if (!isCurrent())
                    throw new Error("Telegram Workspace rotation lost leader authority.");
                return result;
            };
            const pending = await input.runExclusive(async () => {
                await input.store.load();
                if (!isCurrent())
                    throw new Error("Telegram Workspace allocation lost leader authority.");
                return input.store.listWorkspaceRetirementIntents().length > 0;
            });
            const fence = readTelegramWorkspaceAllocationFence(admission, assertCurrent);
            if (pending ||
                (fence &&
                    isTelegramWorkspaceRetirementFence(fence) &&
                    (fence.destructiveKind ?? "pressure-retirement") ===
                        "pressure-retirement")) {
                const recovered = await rotate();
                if (recovered.kind !== "cancelled")
                    return operation();
            }
            try {
                return await operation();
            }
            catch (error) {
                if (!(error instanceof TelegramWorkspaceSlotUnavailableError))
                    throw error;
                if (input.releaseInactiveAssignment) {
                    const retired = await input.releaseInactiveAssignment(isCurrent);
                    if (!retired)
                        throw new Error("All 26 Telegram Workspace slots are in use. No inactive slot is available.");
                    if (retired === "free") {
                        assertCurrent();
                        return operation();
                    }
                    try {
                        assertCurrent();
                        return await operation();
                    }
                    finally {
                        if (isCurrent() && input.settleReleasedJournalSources) {
                            void input.settleReleasedJournalSources(isCurrent).catch(() => {
                                try {
                                    input.recordEvent("Retired Workspace journal cleanup deferred.", { phase: "pressure-journal-cleanup" });
                                }
                                catch { /* Cleanup cannot change reassignment. */ }
                            });
                        }
                        const { chatId, threadId } = retired;
                        if (threadId !== undefined && isCurrent() && input.shouldDeleteReleasedThread) {
                            void Promise.resolve().then(async () => {
                                if (!isCurrent() || !await input.shouldDeleteReleasedThread())
                                    return;
                                // A released letter is never fenced again. Exclude competing operations
                                // on the old target only until the single transport attempt is issued.
                                const cleanup = await runWithTelegramWorkspaceAdmissionsAsync({
                                    ledger: admission, operationId: createTelegramWorkspaceAdmissionOperationId(),
                                    operationKind: "workspace.delete-released-thread", assertCurrent,
                                    scopes: [{ kind: "target", target: { chatId, threadId } }],
                                    operation: assertLease => input.runExclusive(async () => {
                                        assertCurrent();
                                        await input.store.load();
                                        assertCurrent();
                                        let spent = false;
                                        const response = input.deleteThread(() => {
                                            assertLease?.();
                                            if (spent || !isCurrent() || !input.store.isRetiredWorkspaceTarget(retired) ||
                                                input.store.listWorkspaceBindings().some(row => sameTarget(row.target, retired)) ||
                                                input.store.list().some(row => sameTarget(row.target, retired)) ||
                                                input.store.listPendingProvisions().some(row => row.target && sameTarget(row.target, retired)))
                                                throw new Error("Released Workspace Thread cleanup lost its exact target.");
                                            spent = true;
                                            return { chatId, threadId };
                                        });
                                        // Observe rejection even if asynchronous lease release fails.
                                        void response.catch(() => { });
                                        return { response };
                                    }),
                                });
                                await cleanup.response;
                            }).catch(() => {
                                try {
                                    input.recordEvent("Released Workspace Thread cleanup unconfirmed.", { phase: "pressure-cleanup" });
                                }
                                catch { /* No retry after an ambiguous delete. */ }
                            });
                        }
                    }
                }
                const assertLiveCapacity = input.assertLiveCapacityAllowsRotation;
                if (assertLiveCapacity)
                    await input.runExclusive(async () => {
                        assertCurrent();
                        await input.store.load();
                        assertCurrent();
                        assertLiveCapacity();
                    });
                if (input.recoverDamagedJournal && isCurrent()) {
                    const reset = await recovery.run({
                        operationId: createTelegramWorkspaceAdmissionOperationId(),
                        operationKind: "workspace.recover-journal", assertCurrent, scopes: [{ kind: "profile" }],
                    }, input.recoverDamagedJournal.bind(input, isCurrent));
                    if (!isCurrent())
                        throw new Error("Telegram Workspace rotation lost leader authority.");
                    if (reset) {
                        try {
                            input.recordEvent("Damaged recipient journal reset before Workspace rotation.", {
                                phase: "journal-auto-recovery", recoveryKind: "reset",
                            });
                        }
                        catch { /* Diagnostics do not authorize retirement. */ }
                    }
                }
                if (input.selectAndRevokePrunedWriter) {
                    if (!isCurrent())
                        throw new Error("Telegram Workspace rotation lost leader authority.");
                    // Revocation acquires its own admission and shared gate.
                    const victim = await input.selectAndRevokePrunedWriter(isCurrent);
                    if (!isCurrent())
                        throw new Error("Telegram Workspace rotation lost leader authority.");
                    if (victim) {
                        const result = await rotate({ ...victim, target: { ...victim.target } });
                        if (result.kind !== "retired")
                            throw new Error(`Telegram Workspace pinned retirement did not complete (${result.kind}).`);
                        return operation();
                    }
                }
                if (input.pruneJournalEvidence || input.reclaimDeadOwnerQueuedWork) {
                    const withSnapshot = input.getExternalProtection.withSnapshot ??
                        ((capture) => capture());
                    const candidates = await input.runExclusive(async () => {
                        await input.store.load();
                        if (!isCurrent())
                            throw new Error("Telegram Workspace reclamation lost leader authority.");
                        return withSnapshot(() => {
                            const snapshot = input.store.captureWorkspaceSlotOccupancy(input.getExternalProtection);
                            const nowMs = Date.now();
                            const bindings = input.store.listWorkspaceBindings();
                            const allocation = planDetachedWorkspaceSlotAllocation({
                                ...snapshot,
                                nowMs,
                            }, bindings);
                            if (allocation.kind === "free" ||
                                (allocation.kind === "blocked" &&
                                    allocation.reason === "invalid-state"))
                                return [];
                            const captureJournalSources = input.getExternalProtection.captureJournalSources;
                            const getJournalWriterProtection = input.getExternalProtection.getJournalWriterProtection;
                            const journalCaptures = new Map();
                            const captureForPrefilter = (binding) => {
                                if (!captureJournalSources)
                                    return undefined;
                                const cached = journalCaptures.get(binding.bindingKey);
                                if (cached !== undefined)
                                    return cached ?? undefined;
                                try {
                                    const capture = captureJournalSources(binding);
                                    journalCaptures.set(binding.bindingKey, capture);
                                    return capture;
                                }
                                catch {
                                    journalCaptures.set(binding.bindingKey, null);
                                    return undefined;
                                }
                            };
                            // A slotless binding holds no letter, so pruning it cannot release capacity.
                            const ordered = bindings.flatMap((binding) => {
                                const inactiveSinceMs = getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs);
                                return binding.slot && inactiveSinceMs !== undefined &&
                                    isTelegramWorkspaceDetachedPressureAgeMet(inactiveSinceMs, nowMs)
                                    ? [{ binding, bindingKey: binding.bindingKey, inactiveSinceMs }]
                                    : [];
                            }).sort(compareTelegramWorkspaceEligibleVictims);
                            const selected = [];
                            for (const { binding } of ordered) {
                                const needsPrune = (() => {
                                    if (!input.pruneJournalEvidence ||
                                        !captureJournalSources ||
                                        !getJournalWriterProtection)
                                        return false;
                                    const capture = captureForPrefilter(binding);
                                    if (!capture)
                                        return false;
                                    try {
                                        const selection = selectTelegramWorkspaceJournalPrune({
                                            binding,
                                            capture,
                                            getJournalWriterProtection,
                                        });
                                        return (selection.kind === "selected" &&
                                            selection.removedKeys.length +
                                                selection.removedSources.length >
                                                0);
                                    }
                                    catch {
                                        return false;
                                    }
                                })();
                                const needsReclaim = (() => {
                                    if (!input.reclaimDeadOwnerQueuedWork)
                                        return false;
                                    try {
                                        const evidence = input.getExternalProtection(binding);
                                        if (evidence.liveOwner !== "clear" ||
                                            evidence.acceptedWork !== "protected" ||
                                            evidence.deliveryAuthority !== "clear")
                                            return false;
                                        if (!captureJournalSources)
                                            return true;
                                        const capture = captureForPrefilter(binding);
                                        return (!!capture &&
                                            hasTelegramWorkspaceDeadQueueReclaimCandidate(binding, capture));
                                    }
                                    catch {
                                        return false;
                                    }
                                })();
                                if (needsPrune || needsReclaim)
                                    selected.push({ binding, prune: needsPrune, reclaim: needsReclaim });
                                // Recover older slots first, but never touch a younger one past a ready victim.
                                if (allocation.kind === "reclaim" && binding.bindingKey === allocation.candidate.bindingKey)
                                    break;
                            }
                            return selected;
                        });
                    });
                    for (const selected of candidates) {
                        if (!isCurrent())
                            throw new Error("Telegram Workspace reclamation lost leader authority.");
                        let binding = selected.binding;
                        let permitReclaim = selected.reclaim;
                        let progressed = false;
                        let stop = false;
                        if (selected.prune && input.pruneJournalEvidence) {
                            const pruned = await input.pruneJournalEvidence(binding, isCurrent);
                            if (!isCurrent())
                                throw new Error("Telegram Workspace pruning lost leader authority.");
                            if (pruned.kind !== "committed") {
                                permitReclaim = false;
                                if (pruned.reason === "publication-refused")
                                    stop = true;
                            }
                            else {
                                binding = pruned.binding;
                                const removed = pruned.removedKeys.length +
                                    (pruned.removedSources?.length ?? 0);
                                if (removed > 0) {
                                    progressed = true;
                                    try {
                                        input.recordEvent("Telegram Workspace journal evidence pruned.", { slot: binding.slot, removed });
                                    }
                                    catch {
                                        /* Diagnostics cannot revoke a published metadata subset. */
                                    }
                                }
                            }
                        }
                        if (permitReclaim && input.reclaimDeadOwnerQueuedWork) {
                            const reclaimed = await recovery.run({
                                operationId: createTelegramWorkspaceAdmissionOperationId(),
                                operationKind: "workspace.reclaim-dead-owner-queue", assertCurrent,
                                scopes: [{ kind: "target", target: binding.target }],
                            }, input.reclaimDeadOwnerQueuedWork.bind(input, binding, isCurrent));
                            if (!isCurrent())
                                throw new Error("Telegram Workspace reclamation lost leader authority.");
                            if (reclaimed.kind === "recovered") {
                                progressed = true;
                                try {
                                    input.recordEvent("Telegram Workspace dead-owner queue reclaimed.", {
                                        slot: binding.slot,
                                        receipts: reclaimed.receipts,
                                        updateCount: reclaimed.updateIds.length,
                                    });
                                }
                                catch {
                                    /* Diagnostics cannot revoke journal-owned recovery. */
                                }
                            }
                            else if (reclaimed.kind === "blocked" &&
                                (reclaimed.reason === "authority-changed" ||
                                    reclaimed.reason === "mutation-refused" ||
                                    reclaimed.reason === "protection-retained")) {
                                stop = true;
                            }
                        }
                        if (stop || progressed)
                            break;
                    }
                }
                await rotate();
                return operation();
            }
        });
    };
}
