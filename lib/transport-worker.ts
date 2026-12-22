/**
 * Elected Transport Worker composition for the authenticated bus and journal-first poller.
 * Zones: telegram, storage
 */

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";
import {
  createTelegramBusFollowerRegistry, createTelegramBusForeignOwnedUpdateForwarder,
  createTelegramBusForwardOwnershipValidator, createTelegramFollowerApiCallAuthorizer,
  getTelegramFollowerTargetOwnership, hasTelegramBusSharedCapabilities, isTelegramBusForwardOwnershipCurrent,
  resolveTelegramBusSocketPath, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
} from "./bus.ts";
import {
  createTelegramBusInitialWorkspaceDisplayTitleResolver,
  createTelegramBusLeaderApiProxy,
  createTelegramBusLeaderRuntime,
  createTelegramBusWorkspaceReaderCapabilityResolver,
  createTelegramBusWorkspaceRegistrationPorts,
  createTelegramConnectedNoticeRuntime,
  type TelegramBusLeaderRuntimeDeps,
} from "./bus-leader.ts";
import { parseTelegramAccessCommand } from "./commands.ts";
import { createTelegramGroupHistoryBatchFilter, createTelegramGroupHistoryBuffer, type TelegramGroupHistoryBatchFilterDeps } from "./group-history.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import {
  createTelegramJournalSourceSerialization,
  createTelegramUpdateJournalEntryDigest,
  createTelegramUpdateJournalReferenceRegistry,
  createTelegramUpdateJournalRuntimeBindingResolver,
  getTelegramJournalSourceMutexPath,
  type TelegramUpdateJournalEntry, type TelegramUpdateJournalEntryDigest, type TelegramUpdateJournalFailureInput,
} from "./journal.ts";
import { claimTelegramElectedWorkerTransport, resolveTelegramLockKey, type TelegramLockEntry } from "./locks.ts";
import { createTelegramBusMessageOwnershipRuntime } from "./ownership.ts";
import { resolveTelegramAttachmentsDir, resolveTelegramRuntimeDir, resolveTelegramStatePath } from "./paths.ts";
import { createTelegramDurablePollingRuntimeAssembly } from "./polling.ts";
import { getTelegramProcessBirthIdentity, isProcessAlive } from "./process-identity.ts";
import { createTelegramSyncStateRuntime } from "./sync.ts";
import { getTelegramTargetKey } from "./target.ts";
import { createDefaultTelegramBridgeApiRuntime, type TelegramUpdate } from "./telegram-api.ts";
import { visitTelegramForwardCommentPairs, type TelegramForwardCommentBatchPosition } from "./text-groups.ts";
import { resolveTelegramLiveWorkspaceBindingKeys } from "./thread-display.ts";
import { createTelegramTopicTargetStore } from "./threads.ts";
import {
  captureTelegramUpdateAdmissionAppend, classifyTelegramUpdateExecutionFailure, createTelegramUpdateRetryFailure,
  selectTelegramRegisteredTransportRoute,
  type TelegramCallbackQuery, type TelegramMessageReactionUpdated, type TelegramUpdateMessage,
} from "./updates.ts";
import { createTelegramWorkspaceAdmissionRuntimeBinding, type TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";
import { createTelegramWorkspaceOperationRuntime } from "./workspace-retirement.ts";

interface TelegramTransportWorkerBoot {
  agentDir: string;
  path: string;
  profile: string;
  owner: TelegramLockEntry;
  endpoint: string;
  workspace: {
    botToken: string;
    botId?: number;
    botUsername?: string;
    operatorUserId: number;
    displayMode: TelegramThreadDisplayMode;
    profileName?: string;
  };
  /** Captured after the host's Config-owned cursor cutover check; Worker never mutates Config. */
  legacyPollingCursor: number | undefined;
}

type WorkerBus = Omit<TelegramBusLeaderRuntimeDeps<undefined>,
  "authSecret" | "callApi" | "artifactApi" | "authorizeFollowerApiCall" | "canServe" | "captureApiTransport" | "commitEndpointPublication" |
  "followerRegistry" | "getAllowedUserId" | "getCurrentLeaderEpoch" | "getTelegramProfile" |
  "getRequiredWorkspaceReaderCapabilities" | "isFollowerProcessAlive" | "provisionLeaderTarget" |
  "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission" | "recordFollowerMessageOwnership" |
  "socketPath" | "startPolling" | "stopPolling">;

interface TelegramTransportAttempt {
  targetKey: string;
  bindingKey?: string;
  canSend: boolean;
  /** Returns a live registration fence after an exact positive recipient receipt. */
  send(current: () => boolean): Promise<() => boolean>;
}

// Only the isolate's forwarding drain is parallel. The Pi worker still owns all session semantics.
const TELEGRAM_TRANSPORT_MAX_IN_FLIGHT = 4;

function createTelegramTransportDrain(deps: {
  current: () => boolean;
  read: () => readonly TelegramUpdateJournalEntry[];
  select: (entry: TelegramUpdateJournalEntry) => TelegramTransportAttempt | undefined;
  settle: (source: TelegramUpdateJournalEntryDigest, current: () => boolean) => void;
  fail: (input: TelegramUpdateJournalFailureInput) => void;
  record: NonNullable<WorkerBus["recordRuntimeEvent"]>;
}) {
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && deps.current();
  const lanes = new Map<string, { updateId: number; bindingKey?: string; work?: Promise<void> }>();
  let inFlight = 0;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const record = (error: unknown, phase: string, updateId?: number) => {
    try { deps.record("inbound-worker", error, { phase, updateId }); }
    catch { /* Diagnostics do not own custody or lane progress. */ }
  };
  const scheduleRetry = (at: number) => {
    if (!Number.isFinite(at)) return;
    retry = setTimeout(signal, Math.max(1, at - Date.now()));
    retry.unref?.();
  };
  const run = async (entry: TelegramUpdateJournalEntry, attempt: TelegramTransportAttempt) => {
    const source = createTelegramUpdateJournalEntryDigest(entry);
    let receiptCurrent: () => boolean;
    try {
      receiptCurrent = await attempt.send(current);
      if (!current()) return;
      if (!receiptCurrent()) throw new Error("Original transport recipient changed.");
    } catch (error) {
      if (!current()) return;
      const classification = classifyTelegramUpdateExecutionFailure(error, entry.updateId, controller.signal);
      deps.fail({ ...createTelegramUpdateRetryFailure(entry, classification, Date.now()), expectedSourceSha256: source.sourceSha256 });
      record(error, "execute", entry.updateId);
      return;
    }
    // Never interpret a failed/unknown completion write as a send failure to retry.
    deps.settle(source, () => current() && receiptCurrent());
  };
  function signal() {
    if (controller.signal.aborted || scheduled || inFlight >= TELEGRAM_TRANSPORT_MAX_IN_FLIGHT) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      clearTimeout(retry);
      if (!current()) return;
      let retryAt = Infinity;
      try {
        const targets = new Set(lanes.keys());
        const bindings = new Set([...lanes.values()].map(lane => lane.bindingKey));
        const claimed = new Set([...lanes.values()].map(lane => lane.updateId));
        for (const entry of [...deps.read()].sort((a, b) => a.updateId - b.updateId)) {
          if (claimed.has(entry.updateId)) continue;
          const attempt = deps.select(entry);
          if (!attempt || targets.has(attempt.targetKey) || (attempt.bindingKey !== undefined && bindings.has(attempt.bindingKey))) continue;
          if (entry.nextRetryAtMs !== undefined && entry.nextRetryAtMs > Date.now()) {
            retryAt = Math.min(retryAt, entry.nextRetryAtMs);
            // Retain order for live recipients. With no permitted send, later rows may record their own unavailability.
            if (attempt.canSend) {
              targets.add(attempt.targetKey);
              if (attempt.bindingKey !== undefined) bindings.add(attempt.bindingKey);
            }
            continue;
          }
          targets.add(attempt.targetKey);
          if (attempt.bindingKey !== undefined) bindings.add(attempt.bindingKey);
          const lane: { updateId: number; bindingKey?: string; work?: Promise<void> } = {
            updateId: entry.updateId, bindingKey: attempt.bindingKey,
          };
          lanes.set(attempt.targetKey, lane);
          inFlight++;
          lane.work = (async () => {
            try {
              await run(entry, attempt);
              lanes.delete(attempt.targetKey);
            } catch (error) {
              // Do not reissue on an unknown journal disposition; only this route stays blocked.
              record(error, "transport-settlement-unknown", entry.updateId);
            } finally {
              lane.work = undefined;
              inFlight--;
              signal();
            }
          })();
          if (inFlight >= TELEGRAM_TRANSPORT_MAX_IN_FLIGHT) break;
        }
      } catch (error) {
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
 * `signal` belongs to the isolate; it is not a host messaging or replacement-authority channel.
 */
export async function runTelegramTransportWorker(
  boot: TelegramTransportWorkerBoot,
  compose: (transport: {
    current: () => boolean;
    assertCurrent: () => void;
    registry: ReturnType<typeof createTelegramBusFollowerRegistry>;
    getWorkspaceAdmission: () => TelegramWorkspaceAdmissionLedger | undefined;
  }) => {
    bus: WorkerBus;
    /** Unknown subscription interest must retain input; the isolate cannot inspect a Pi process's registry. */
    groupIngress?: Pick<TelegramGroupHistoryBatchFilterDeps, "getProfileAccess" | "wantsGroupMessages">;
  },
  signal?: AbortSignal,
): Promise<void> {
  if (isMainThread) throw new Error("Telegram transport must run inside its elected Worker isolate.");
  const { agentDir, path, profile, endpoint } = boot;
  const { botToken, botId, botUsername, operatorUserId, displayMode, profileName } = boot.workspace;
  const owner = { ...boot.owner };
  const journalPath = owner.journalPath;
  if (!journalPath || resolveTelegramStatePath(agentDir) !== path)
    throw new Error("Telegram Worker requires the elected State and journal storage scope.");
  if (!Object.hasOwn(boot, "legacyPollingCursor") || boot.legacyPollingCursor !== undefined)
    throw new Error("Telegram Worker requires prior Config-owned cursor cutover.");
  if (!owner.instanceId || !botToken || !Number.isSafeInteger(operatorUserId) || operatorUserId <= 0 ||
      resolveTelegramLockKey(profileName) !== profile)
    throw new Error("Telegram Worker requires an exact paired Workspace profile.");
  if (resolveTelegramBusSocketPath(endpoint) !== endpoint)
    throw new Error("Telegram Worker endpoint must be resolved before election publication.");
  const authority = await claimTelegramElectedWorkerTransport({
    path, profile, owner, endpoint, isBootCurrent: () => !signal?.aborted,
  });
  const registry = createTelegramBusFollowerRegistry();
  // Preserve the difference between the default State namespace and a named profile's owner keys.
  const getTelegramProfile = () => profileName, getAllowedUserId = () => operatorUserId;
  const getCurrentLeaderEpoch = () => authority.isCurrent() ? owner.leaderEpoch : undefined;
  const admissionBinding = createTelegramWorkspaceAdmissionRuntimeBinding({
    getProfileName: getTelegramProfile, getBotToken: () => botToken, getStatePath: () => path,
    owner: { processId: owner.pid, processBirthId: getTelegramProcessBirthIdentity(owner.pid, owner.instanceId) },
  });
  const getWorkspaceAdmission = () => authority.isCurrent() ? admissionBinding.resolve() : undefined;
  const topicTargetStore = createTelegramTopicTargetStore({
    path, telegramProfile: profileName, canPersist: authority.isCurrent,
    consolidated: {
      captureAuthority: () => authority.isCurrent() ? authority.isCurrent : undefined,
      publishIfOwned: authority.publishIfOwned,
    },
    getExternalReservedSlots: () => {
      const admission = getWorkspaceAdmission();
      if (!admission) throw new Error("Telegram Worker Workspace admission is unavailable.");
      return admission.listReservedSlots();
    },
  });
  const references = createTelegramUpdateJournalReferenceRegistry();
  let recordRuntimeEvent: NonNullable<WorkerBus["recordRuntimeEvent"]> = () => {};
  const resolveSource = createTelegramUpdateJournalRuntimeBindingResolver({
    getProfileName: getTelegramProfile, getBotToken: () => botToken, getBotId: () => botId,
    getJournalPath: () => journalPath,
    withSourceSerialization: createTelegramJournalSourceSerialization(() =>
      getTelegramJournalSourceMutexPath(resolveTelegramRuntimeDir(agentDir))),
    getWorkspaceAdmission,
    onRecovery(event) {
      recordRuntimeEvent("recovery", "Telegram Worker polling journal recovered.", { recoveryKind: event.kind });
    },
  });
  const source = resolveSource();
  if (!source) throw new Error("Telegram Worker polling source is unavailable.");
  const { bus, groupIngress } = compose({
    current: authority.isCurrent, assertCurrent: authority.assertCurrent, registry, getWorkspaceAdmission,
  });
  if (bus.recordRuntimeEvent) recordRuntimeEvent = bus.recordRuntimeEvent;
  const api = createDefaultTelegramBridgeApiRuntime({
    getBotToken: () => botToken, getBotScope: () => botUsername ?? (botId === undefined ? undefined : String(botId)),
    isThreadedMode: () => true, tempDir: resolveTelegramAttachmentsDir(agentDir), recordRuntimeEvent,
    workspaceAdmission: getWorkspaceAdmission,
    captureWorkspaceAuthority: () => authority.isCurrent() ? authority.isCurrent : undefined,
    requestAuthority: { assertAuthority: authority.assertCurrent, withRequestIssuance: authority.withRequestIssuance },
  });
  const { call: callApi } = api;
  const notices = createTelegramConnectedNoticeRuntime({
    topicTargetStore, callApi, recordRuntimeEvent, getCurrentLeaderEpoch, getTelegramProfile,
    getAllowedUserId, followerRegistry: registry,
  });
  const sync = createTelegramSyncStateRuntime();
  const workspaceRegistration = createTelegramBusWorkspaceRegistrationPorts({
    getSyncState: sync.getState, setSyncState: sync.setState,
    topicTargetStore, callApi, getAllowedUserId, getWorkspaceAdmission,
    getLiveFollowers: registry.list, isFollowerProcessAlive: isProcessAlive, getCurrentLeaderEpoch, recordRuntimeEvent,
    publishConnectedNotice: notices.publish, deferConnectedNotice: notices.defer, isConnectedNoticeDeferred: notices.isDeferred,
    runWorkspaceOperation: createTelegramWorkspaceOperationRuntime({
      getWorkspaceAdmission,
      onReleaseError(error, operationKind) {
        recordRuntimeEvent("bus", error, { phase: "workspace-admission-release", operationKind });
      },
    }).run,
    resolveInitialWorkspaceDisplayTitle: createTelegramBusInitialWorkspaceDisplayTitleResolver({
      store: topicTargetStore,
      getMode: () => displayMode,
      captureLiveBindingKeys: bindings => resolveTelegramLiveWorkspaceBindingKeys(bindings, undefined, registry.list()),
    }),
  });
  let ready = false;
  const { journal } = source;
  const observeSource = <T>(read: () => T): T => {
    authority.assertCurrent();
    return references.withReference({ referenceClass: "polling-cursor", recoveryKey: source.recoveryKey }, read);
  };
  const messageOwnership = createTelegramBusMessageOwnershipRuntime({
    instanceId: owner.instanceId, getProfileKey: () => profile, listFollowers: registry.list,
  });
  const positions = new Map<number, TelegramForwardCommentBatchPosition>();
  const groupHistory = createTelegramGroupHistoryBuffer();
  const filterEphemeralUpdates = createTelegramGroupHistoryBatchFilter({
    buffer: groupHistory, getActiveProfileName: getTelegramProfile, getAllowedUserId,
    getProfileAccess: groupIngress?.getProfileAccess ?? (() => undefined),
    getBotIdentity: () => ({ botId, botUsername }),
    wantsGroupMessages: chatId => groupIngress?.wantsGroupMessages?.(chatId) !== false,
    isOwnerAccessCommand: (text, username) => parseTelegramAccessCommand(text, username) !== undefined,
  });
  const forward = createTelegramBusForeignOwnedUpdateForwarder<undefined, TelegramMessageReactionUpdated,
    TelegramCallbackQuery, TelegramUpdateMessage & { pi_telegram_source_update_id: number }>({
    socketPath: endpoint, createRequestId: randomUUID, getAuthSecret: () => owner.busSecret,
    validateForwardOwnership: createTelegramBusForwardOwnershipValidator(registry),
    getForwardCommentBatchPosition: message => positions.get(message.pi_telegram_source_update_id),
    recordRuntimeEvent,
  });
  const drainer = createTelegramTransportDrain({
    current: authority.isCurrent,
    read: () => observeSource(journal.read).entries,
    record: recordRuntimeEvent,
    settle(expected, current) {
      authority.withOwnedTransport(() => {
        const removed = journal.removeCompletedExact([expected.updateId], [expected], undefined, current);
        if (removed.removedUpdateIds.length !== 1 || removed.removedUpdateIds[0] !== expected.updateId)
          throw new Error("Exact transport source removal was not acknowledged.");
        positions.delete(expected.updateId);
      });
    },
    fail: input => authority.withOwnedTransport(() => journal.markExecutionFailure(input)),
    select(entry) {
      // Semantic/held custody (including exclusions) never enters a forwarding lane.
      if ((entry.state !== "pending" && entry.state !== "retry-wait") ||
          entry.preApprovalExcluded || entry.routingInput || entry.inputClaim || entry.inputProvenance || entry.privateTextReply)
        return undefined;
      const route = selectTelegramRegisteredTransportRoute(entry.update as TelegramUpdate, operatorUserId, messageOwnership.getForwardOwnership);
      if (!route) return undefined;
      const follower = registry.getByTarget(route.target);
      const ownership = getTelegramFollowerTargetOwnership({ target: route.target, followers: follower ? [follower] : [] });
      const registration = ownership && registry.captureRegistration?.(ownership.instanceId, ownership.ownerGeneration);
      const canSend = !!ownership && !!registration && hasTelegramBusSharedCapabilities(bus.protocolIdentity, ownership.protocolIdentity,
        [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION]);
      return {
        targetKey: getTelegramTargetKey(route.target), bindingKey: follower?.profileKey, canSend,
        async send(current) {
          if (!canSend || !ownership || !registration ||
              (route.previousOwner && !isTelegramBusForwardOwnershipCurrent(route.previousOwner, ownership)))
            throw new Error("Current registered transport recipient is unavailable.");
          const assertAuthority = () => {
            if (!current()) throw new Error("Original transport authority changed.");
            if (!registration()) throw new Error("Original transport recipient changed.");
          };
          const common = { ownership, ctx: undefined, assertAuthority };
          const carrier = <T extends object>(value: T) => ({ ...value, pi_telegram_source_update_id: entry.updateId });
          assertAuthority();
          const result = route.kind === "callback" ? await forward.forwardCallback({ ...common, query: carrier(route.query) })
            : route.kind === "reaction" ? await forward.forwardReaction({ ...common, reactionUpdate: carrier(route.reactionUpdate) })
            : await (route.kind === "message" ? forward.forwardMessage : forward.forwardEditedMessage)({ ...common, message: carrier(route.message) });
          assertAuthority();
          if (result.status !== "accepted") throw new Error(`Transport forwarding did not settle: ${result.failureClass}.`);
          if (route.kind === "message" || route.kind === "edited-message") {
            messageOwnership.recordRouted({ chatId: route.target.chatId, messageId: route.message.message_id!,
              target: route.target, instanceId: ownership.instanceId });
          }
          return registration;
        },
      };
    },
  });
  const { admission } = createTelegramDurablePollingRuntimeAssembly<TelegramUpdate, undefined>({
    canStart: authority.isCurrent,
    hasBotToken: () => true, getConfig: () => ({ botToken }),
    deleteWebhook: api.deleteWebhook, getUpdates: api.getUpdates, recordRuntimeEvent,
    filterEphemeralUpdates,
    prepareUpdateBatch(updates) {
      visitTelegramForwardCommentPairs(updates, (comment, forwarded) => {
        if (!selectTelegramRegisteredTransportRoute(comment, operatorUserId, messageOwnership.getForwardOwnership) ||
            !selectTelegramRegisteredTransportRoute(forwarded, operatorUserId, messageOwnership.getForwardOwnership)) return;
        positions.set(comment.update_id, "comment");
        positions.set(forwarded.update_id, "forward");
      });
    },
    // Pi owns status/presence. Worker startup is not activity and must not emit typing.
    updateStatus() {}, stopTypingLoop() {},
    journal: {
      capturePollingAppend: current => captureTelegramUpdateAdmissionAppend({
        source, active: authority.isCurrent, current: () => authority.isCurrent() && current(),
        acquireSourceReference: () => references.acquire({ referenceClass: "polling-cursor", recoveryKey: source.recoveryKey }),
        releaseReference: release => release?.(), recordRuntimeEvent,
      }),
      appendBatch() { throw new Error("Telegram Worker polling requires exact admitted append authority."); },
      getPollingSnapshot: () => observeSource(() => {
        const { acceptedThroughUpdateId, pollingBatch, emptyProbeStop } = journal.read();
        return { acceptedThroughUpdateId, pollingBatch, emptyProbeStop };
      }),
      getAcceptedThroughUpdateId: () => observeSource(journal.readPollingCursor),
      readLowCursorStop: () => observeSource(journal.readLowCursorStop),
      recordLowCursorStop: evidence => observeSource(() => journal.recordLowCursorStop({
        ...evidence, isCurrent: () => authority.isCurrent() && evidence.isCurrent(),
      })),
      getEntryCount: () => observeSource(() => journal.read().entries.length),
      getBootstrapEntryCount: () => observeSource(() => journal.read().entries.length),
      onSessionStart: async () => { drainer.signal(); },
      signalWorker: drainer.signal,
    },
  });
  const leader = createTelegramBusLeaderRuntime({
    ...bus,
    ...workspaceRegistration,
    callApi: createTelegramBusLeaderApiProxy(api),
    artifactApi: api,
    authorizeFollowerApiCall: createTelegramFollowerApiCallAuthorizer({ isMessageOwned: messageOwnership.isOwnedByFollower }),
    recordFollowerMessageOwnership: messageOwnership.recordFollower,
    socketPath: endpoint,
    commitEndpointPublication: authority.commitEndpointPublication,
    followerRegistry: registry,
    authSecret: owner.busSecret,
    getAllowedUserId,
    getCurrentLeaderEpoch,
    getTelegramProfile,
    isFollowerProcessAlive: isProcessAlive,
    getRequiredWorkspaceReaderCapabilities: createTelegramBusWorkspaceReaderCapabilityResolver(topicTargetStore),
    captureApiTransport: () => authority.isCurrent() ? authority.isCurrent : undefined,
    canServe: () => ready && admission.isActive() && authority.isCurrent(),
    startPolling: admission.start,
    async stopPolling() {
      try { await admission.stop(); }
      finally { await drainer.stop(); }
    },
  });
  const releaseInbox = references.acquire({ referenceClass: "leader-lifecycle", recoveryKey: source.recoveryKey });
  try {
    await leader.startPolling(undefined);
    authority.assertCurrent();
    if (!admission.isActive()) throw new Error("Telegram Worker polling did not start.");
    ready = true;
    // Resample election authority even when the network is quiet. A local stop must
    // wake teardown immediately instead of consuming the outstanding relay's deadline.
    while (authority.isCurrent() && admission.isActive()) {
      try { await delay(250, undefined, { signal }); }
      catch (error) {
        if (!signal?.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
      }
    }
  } finally {
    ready = false;
    authority.seal();
    notices.clear();
    try { await leader.stopPolling(); }
    finally { releaseInbox(); }
  }
}
