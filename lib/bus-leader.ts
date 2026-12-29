/**
 * Telegram bus leader orchestration
 * Zones: multi-instance bus, leader polling/server lifecycle, follower routing
 * Owns leader-only runtime orchestration: follower registration envelopes, follower API proxying,
 * leader activation hot-switching, local bus server startup, and stale follower pruning.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { getTelegramBusTransportRetryPolicy } from "./bus-transport.ts";
import { getTelegramTextInputControlId, getTelegramAttachmentControlId, readTelegramTextInputReceiverBotId } from "./delivery.ts";
import {
  createTelegramBusLocalServer,
  parseTelegramBusArtifactDocument,
  TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET,
  TELEGRAM_BUS_CAPABILITY_QUEUE_ACK,
  parseTelegramBusQueueTarget,
  telegramQueueRecipientProof,
  TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT,
  TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING,
  TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  createUnauthorizedBusAck,
  rejectTelegramBusRequest,
  getTelegramBusEnvelopeTrafficClass,
  getTelegramBusFollowerSocketPath,
  getTelegramBusProtocolCompatibility,
  getTelegramBusRegistrationCompatibility,
  hasTelegramBusCapability,
  isTelegramBusEnvelopeAuthorized,
  parseTelegramBusEnvelope,
  sendTelegramBusLocalEnvelope,
  stripTelegramBusApiMetadata,
  getTelegramBusDisplayModeCapability,
  isTelegramBusGuardedCall,
  TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
  TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY,
  hasTelegramBusSteerQueueHandoffCapability,
  hasTelegramBusLiveConnectionEvictionCapability,
  hasTelegramBusBindingEvictionReaderCompatibility,
  supportsTelegramBusLiveConnectionEviction,
  TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
  TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
  TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER,
  TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
  TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT,
  type TelegramBusChannelTarget,
  type TelegramBusChannelOperation,
  type TelegramBusObservedChannel,
  type TelegramBusEnvelope,
  type TelegramBusLeaderQueueHandoffOffer,
  type TelegramBusFollowerRegistry,
  type TelegramBusFollowerView,
  type TelegramBusInstanceRegistration,
  type TelegramBusProtocolIdentity,
  type TelegramBusSelectedMenuDelivery,
  type TelegramBusSocketPathSource,
  TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE,
} from "./bus.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import type { TelegramAttachmentSource } from "./media.ts";
import { TELEGRAM_ARTIFACT_MAX_BYTES } from "./wire.ts";
import { escapeHtml } from "./rendering.ts";
import * as Sync from "./sync.ts";
import type { TelegramAutomaticStartup } from "./polling.ts";
import {
  areTelegramTargetsEqual,
  parseTelegramIntegerId as asInteger,
  type TelegramTarget,
} from "./target.ts";
import {
  getTelegramApiErrorRequestTarget,
  getTelegramApiRetryAfterMs,
  isRetryableTelegramApiError,
  isTelegramApiCommitUnknownError,
  isTelegramTypingChatAction,
  TelegramApiAuthorityError,
  TelegramInboundFileSizeLimitError,
  TelegramCloudFileTooBigError,
  TelegramFileIdInvalidError,
  TelegramFileContentHttpError,
  TelegramApiCommitUnknownError,
  isTelegramApiRequestRejected,
  type TelegramApiCallOptions,
  type TelegramBridgeApiRuntime,
} from "./telegram-api.ts";
import {
  createTelegramThreadDisplayReconciler,
  resolveTelegramInitialWorkspaceDisplayName,
  resolveTelegramLiveWorkspaceBindingKeys,
} from "./thread-display.ts";
import * as ThreadNaming from "./thread-naming.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Threads from "./threads.ts";
import {
  createTelegramWorkspaceAdmissionOperationId,
  runWithTelegramWorkspaceAdmissionsAsync,
  type TelegramWorkspaceAdmissionLedger,
} from "./workspace-admission.ts";
import * as WorkspaceIdentity from "./workspace-identity.ts";
import {
  createTelegramWorkspaceOperationRuntime,
  createTelegramWorkspaceSlotRotation,
  getTelegramWorkspaceDetachedVictimRankMs,
  isTelegramWorkspaceDetachedPressureAgeMet,
  type TelegramWorkspaceCapacityRunner,
  type TelegramWorkspaceOperationRunner,
  type TelegramWorkspaceSlotRotationPorts,
  type TelegramWorkspaceProtectionObserver,
} from "./workspace-retirement.ts";
import {
  compareTelegramWorkspaceEligibleVictims,
  selectTelegramWorkspaceMixedSlot,
  TELEGRAM_WORKSPACE_INACTIVITY_MS,
  TELEGRAM_WORKSPACE_SLOTS,
  TelegramWorkspaceSlotUnavailableError,
} from "./workspace-slots.ts";

export const TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS = TELEGRAM_WORKSPACE_INACTIVITY_MS;

export type TelegramBusWorkspaceAdmissionRunner =
  TelegramWorkspaceOperationRunner;

export interface TelegramBusLeaderRuntime<TContext> {
  runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
  captureWorkspaceExternalProtection?: (
    binding: Threads.TelegramWorkspaceThreadBinding,
  ) => Threads.TelegramWorkspaceExternalProtectionEvidence;
  reconcileThreadDisplay?: () => Promise<{ changed: number }>;
  setThreadDisplayMode?: (mode: TelegramThreadDisplayMode) => Promise<void>;
  renameLeaderThread?: (
    threadName: string,
    expectedTarget?: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ) => Promise<Threads.TelegramTopicTargetRecord>;
  startPolling: (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true) => Promise<void>;
  stopPolling: () => Promise<void>;
}

export interface TelegramBusFollowerLifecycleAnnouncement {
  target: TelegramTarget & { threadId: number };
  text: string;
  parseMode: "HTML";
}

function formatTelegramBusInstanceLabel(input: {
  threadName?: string;
  slot?: string;
}): string {
  const threadName = input.threadName?.trim();
  if (threadName) return escapeHtml(threadName);
  return input.slot && /^[A-Z]$/.test(input.slot) ? input.slot : "?";
}

type TelegramConnectedNoticePublisher = (instanceId: string, notice: TelegramBusFollowerLifecycleAnnouncement, options?: TelegramApiCallOptions) => Promise<void>;

export interface TelegramConnectedNoticeDeferralInput {
  instanceId: string;
  notice: TelegramBusFollowerLifecycleAnnouncement;
  registrationGeneration?: string;
  profileKey?: string;
  slot?: string;
  bindingKey?: string;
  /** Only a fresh rate-limited notice supplies this; adopting an existing deferral keeps its deadline. */
  retryAfterMs?: number;
}

export interface TelegramBusLeaderTargetProvisionerDeps<TContext> extends Pick<TelegramBusFollowerTargetProvisionerDeps, "getLiveFollowers" | "isFollowerProcessAlive"> {
  getAllowedUserId: () => number | undefined;
  instanceId: string;
  getCwd?: (ctx: TContext) => string | undefined;
  getSessionId?: (ctx: TContext) => string | undefined;
  getTelegramProfile?: () => string | undefined;
  shouldForceFreshUnnamed?: () => boolean;
  getRequestedThreadName?: () => string | undefined;
  publishConnectedNotice?: TelegramConnectedNoticePublisher;
  resolveInitialWorkspaceDisplayTitle?: (
    binding: Threads.TelegramWorkspaceDisplayBinding,
  ) => string | undefined;
  topicTargetStore: Threads.TelegramTopicTargetStore;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getThreadReconciliationMachineState?: () =>
    ThreadReconciler.ThreadReconciliationMachineState | undefined;
  recordThreadReconciliationPlan?: (
    plan: ThreadReconciler.ThreadReconciliationPlan,
  ) => void;
  getSyncState: () => Sync.TelegramSyncState;
  setSyncState: (state: Sync.TelegramSyncState) => void;
  setLeaderTarget: (input: {
    target: TelegramTarget;
    slot?: string;
    threadName?: string;
  }) => void;
  onProvisioningStart?: () => void;
  onProvisioningEnd?: () => void;
  recordRuntimeEvent: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
  getNowMs?: () => number;
}

type ScheduleFollowerReconciliation = (assertPublished?: () => void) => void;

interface FollowerProvisionAuthority {
  assertPending: () => void;
  afterPublication: (schedule: ScheduleFollowerReconciliation) => void;
}

export interface TelegramBusFollowerTargetProvisionerDeps {
  getAllowedUserId: () => number | undefined;
  getLiveFollowers?: () => readonly TelegramBusFollowerView[];
  isFollowerProcessAlive?: (pid: number) => boolean;
  publishConnectedNotice?: TelegramConnectedNoticePublisher;
  deferConnectedNotice?: (input: TelegramConnectedNoticeDeferralInput) => void;
  isConnectedNoticeDeferred?: (target: TelegramTarget) => boolean;
  topicTargetStore: Threads.TelegramTopicTargetStore;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getSyncState: () => Sync.TelegramSyncState;
  setSyncState: (state: Sync.TelegramSyncState) => void;
  onProvisioningStart?: () => void;
  onProvisioningEnd?: () => void;
  resolveInitialWorkspaceDisplayTitle?: (
    binding: Threads.TelegramWorkspaceDisplayBinding,
  ) => string | undefined;
  runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
  getNowMs?: () => number;
  recordRuntimeEvent: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramBusFollowerDisconnectHandlerDeps {
  topicTargetStore: Pick<
    Threads.TelegramTopicTargetStore,
    | "list"
    | "markStaleByTarget"
    | "persist"
    | "upsertPendingCleanup"
    | "removePendingCleanup"
  >;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
  ) => Promise<TResponse>;
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getSyncState: () => Sync.TelegramSyncState;
  setSyncState: (state: Sync.TelegramSyncState) => void;
  getNowMs?: () => number;
  recordRuntimeEvent: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramBusLeaderApiProxyDeps {
  call: (
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<unknown>;
  callMultipart: (
    method: string,
    fields: Record<string, string>,
    fieldName: string,
    filePath: string,
    fileName: string,
    options?: TelegramApiCallOptions,
  ) => Promise<unknown>;
  downloadFile: (
    fileId: string,
    suggestedName: string,
    source?: TelegramAttachmentSource,
  ) => Promise<unknown>;
  recoverStaleTargetError?: (
    apiBody: unknown,
    error: unknown,
  ) => Promise<unknown> | unknown;
}

export interface TelegramBusLeaderRuntimeAssemblyDeps<TContext> {
  getThreadDisplayMode?: () => TelegramThreadDisplayMode;
  persistThreadDisplayMode?: (
    mode: TelegramThreadDisplayMode,
    isCurrent: () => boolean,
  ) => Promise<void>;
  onThreadDisplayChanged?: () => void;
  runtime: Omit<
    TelegramBusLeaderRuntimeDeps<TContext>,
    | "leaderInstanceId"
    | "callApi"
    | "onFollowerDisconnected"
    | "onFollowerConfirmedDead"
    | "onFollowerConfirmedDeadPreserved"
    | "getTelegramProfile"
    | "getAllowedUserId"
    | "provisionFollowerTarget"
    | "commitFollowerRegistration"
    | "provisionLeaderTarget"
    | "recordRuntimeEvent"
  >;
  getAllowedUserId: () => number | undefined;
  instanceId: string;
  getCwd?: (ctx: TContext) => string | undefined;
  getSessionId?: (ctx: TContext) => string | undefined;
  getSessionGeneration?: () => number;
  getTelegramProfile?: () => string | undefined;
  shouldForceFreshUnnamed?: () => boolean;
  getRequestedThreadName?: () => string | undefined;
  topicTargetStore: Threads.TelegramTopicTargetStore;
  callApi: TelegramBusLeaderTargetProvisionerDeps<TContext>["callApi"];
  callMultipart: TelegramBusLeaderApiProxyDeps["callMultipart"];
  downloadFile: TelegramBusLeaderApiProxyDeps["downloadFile"];
  recoverStaleTargetError?: TelegramBusLeaderApiProxyDeps["recoverStaleTargetError"];
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getThreadReconciliationMachineState?: TelegramBusLeaderTargetProvisionerDeps<TContext>["getThreadReconciliationMachineState"];
  recordThreadReconciliationPlan?: TelegramBusLeaderTargetProvisionerDeps<TContext>["recordThreadReconciliationPlan"];
  getSyncState: () => Sync.TelegramSyncState;
  setSyncState: (state: Sync.TelegramSyncState) => void;
  setLeaderTarget: TelegramBusLeaderTargetProvisionerDeps<TContext>["setLeaderTarget"];
  onProvisioningStart?: () => void;
  onProvisioningEnd?: () => void;
  recordRuntimeEvent: NonNullable<
    TelegramBusLeaderRuntimeDeps<TContext>["recordRuntimeEvent"]
  >;
  captureWorkspaceExternalProtection?: TelegramWorkspaceProtectionObserver["capture"];
  getWorkspaceAdmission?: () =>
    | Pick<
        TelegramWorkspaceAdmissionLedger,
        "acquireAdmission" | "releaseAdmission"
      >
    | undefined;
  runWorkspaceOperation?: TelegramBusWorkspaceAdmissionRunner;
  workspaceRotation?: TelegramWorkspaceSlotRotationPorts;
  /** Shared Worker hosts all clients and supplies its own target provisioning ports. */
  followerRegistrationPorts?: Pick<
    TelegramBusLeaderEnvelopeHandlerDeps,
    | "provisionFollowerTarget"
    | "commitFollowerRegistration"
    | "runWorkspaceAdmission"
  >;
  /** Worker launch already owns transport polling and does not provision a separate leader session. */
  provisionLeaderTarget?: TelegramBusLeaderRuntimeDeps<TContext>["provisionLeaderTarget"];
  /** Shared transport mode observation, independent from a Pi-local leader bot-state projection. */
  getThreadCapability?: () => boolean | undefined;
  /** Checks transport authorization before default follower registration can provision or publish. */
  assertFollowerRegistration?: () => void;
}

export type TelegramBusFollowerSessionReplacementOperation = (
  follower: TelegramBusFollowerView,
  intent: Threads.TelegramSessionReplacementIntent,
  isCurrent: () => boolean,
) => Promise<boolean>;

/**
 * Leader-owned durable session-replacement authority for registered followers.
 * Followers cannot persist `state.json`; the leader validates the request
 * against its live registry entry and authoritative Workspace binding before
 * one CAS publication or claim. Follower memory is never accepted as binding
 * evidence.
 */

/** Converts a throwing authority assertion into a liveness predicate. */
function doesAuthorityAssertionPass(assertAuthority: () => void): boolean {
  try {
    assertAuthority();
    return true;
  } catch {
    return false;
  }
}

export function createTelegramBusFollowerSessionReplacementAuthority(deps: {
  store: Pick<
    Threads.TelegramTopicTargetStore,
    | "load"
    | "getWorkspaceBindingByTarget"
    | "getSessionReplacementIntent"
    | "commitSessionReplacementIntent"
    | "removeSessionReplacementIntent"
  >;
  getTelegramProfile?: () => string | undefined;
  getNowMs?: () => number;
  ttlMs?: number;
  getClassicHost?: () => { instanceId: string; chatId: number | undefined } | undefined;
}): {
  publish: TelegramBusFollowerSessionReplacementOperation;
  cancel: TelegramBusFollowerSessionReplacementOperation;
  settle: TelegramBusFollowerSessionReplacementOperation;
} {
  const getNowMs = deps.getNowMs ?? Date.now;
  const ttlMs = deps.ttlMs ?? Threads.TELEGRAM_LEADER_SESSION_HANDOFF_TTL_MS;
  const assertCommon = (
    follower: TelegramBusFollowerView,
    intent: Threads.TelegramSessionReplacementIntent,
  ): { cwd: string; sessionId: string } => {
    const cwd = follower.cwd
      ? WorkspaceIdentity.normalizeTelegramWorkspacePath(follower.cwd)
      : undefined;
    const sessionId = follower.sessionId
      ? WorkspaceIdentity.normalizeTelegramSessionId(follower.sessionId)
      : undefined;
    const nowMs = getNowMs();
    const classic = deps.getClassicHost?.();
    if (
      (classic
        ? intent.continuity !== "classic-chat" || intent.target.threadId !== undefined ||
          follower.instanceId !== classic.instanceId || intent.target.chatId !== classic.chatId ||
          follower.slot !== undefined || intent.slot !== undefined || intent.threadName !== undefined
        : intent.continuity !== "workspace-thread" || typeof intent.target.threadId !== "number") ||
      follower.target?.chatId !== intent.target.chatId ||
      follower.target.threadId !== intent.target.threadId ||
      !cwd ||
      cwd !== intent.cwd ||
      !sessionId ||
      intent.profileName !== (deps.getTelegramProfile?.() ?? "default")
    ) {
      throw new Error(
        "Telegram session replacement does not match the current follower registration.",
      );
    }
    if (intent.expiresAtMs <= nowMs || intent.expiresAtMs > nowMs + ttlMs) {
      throw new Error(
        "Telegram session replacement intent is expired or unbounded.",
      );
    }
    return { cwd, sessionId };
  };
  return {
    async publish(follower, intent, isCurrent) {
      const { sessionId } = assertCommon(follower, intent);
      if (
        intent.sourceInstanceId !== follower.instanceId ||
        intent.sourceSessionId !== sessionId
      ) {
        throw new Error(
          "Telegram session replacement source does not match the current follower registration.",
        );
      }
      await deps.store.load();
      if (!isCurrent()) return false;
      if (intent.continuity === "classic-chat") return deps.store.commitSessionReplacementIntent(intent, isCurrent);
      const binding = deps.store.getWorkspaceBindingByTarget(intent.target);
      if (
        !binding ||
        binding.cwd !== intent.cwd ||
        binding.sessionId !== intent.sourceSessionId ||
        binding.slot !== intent.slot ||
        (binding.manualThreadName ?? binding.threadName) !== intent.threadName
      ) {
        throw new Error("Telegram session replacement binding is unavailable.");
      }
      return deps.store.commitSessionReplacementIntent(intent, isCurrent);
    },
    async cancel(follower, intent, isCurrent) {
      const { sessionId } = assertCommon(follower, intent);
      if (intent.sourceInstanceId !== follower.instanceId || intent.sourceSessionId !== sessionId || !isCurrent()) return false;
      return deps.store.removeSessionReplacementIntent(intent, isCurrent);
    },
    async settle(follower, intent, isCurrent) {
      const { sessionId } = assertCommon(follower, intent);
      if (
        !intent.sourceInstanceId ||
        (intent.sourceInstanceId !== follower.instanceId &&
          (intent.sourceInstanceId !== follower.previousInstanceId ||
            (intent.continuity === "classic-chat" && !Threads.isSameTelegramProcessInstance(intent.sourceInstanceId, follower.instanceId)))) ||
        intent.sourceSessionId === sessionId
      ) {
        throw new Error(
          "Telegram session replacement successor does not match the current follower registration.",
        );
      }
      await deps.store.load();
      if (!isCurrent()) return false;
      if (
        intent.continuity === "workspace-thread" &&
        deps.store.getWorkspaceBindingByTarget(intent.target, sessionId)
          ?.cwd !== intent.cwd
      ) {
        throw new Error(
          "Telegram session replacement successor binding is unavailable.",
        );
      }
      return deps.store.removeSessionReplacementIntent(intent, isCurrent);
    },
  };
}

export interface TelegramBusFollowerConnectionRevocationRegistration {
  instanceId: string;
  registrationGeneration: string;
  registrationIncarnation: string;
}

export interface TelegramBusFollowerConnectionRevocationSubject {
  operationId: string;
  leaderEpoch: number | string;
  record: Threads.TelegramTopicTargetRecord;
  binding: Threads.TelegramWorkspaceThreadBinding;
  target: TelegramTarget & { threadId: number };
  slot: string;
  registration: TelegramBusFollowerConnectionRevocationRegistration;
}

export interface TelegramBusFollowerConnectionRevocationInput {
  operationId: string;
  leaderEpoch: number | string;
  /** Exact preselected active nonleader record. */
  record: Threads.TelegramTopicTargetRecord;
  /** Exact preselected active Workspace binding for that record target. */
  binding: Threads.TelegramWorkspaceThreadBinding;
  /** Exact current registry registration; a replacement generation is never revoked. */
  registration: TelegramBusFollowerConnectionRevocationRegistration;
  /** Effective activity timestamp used by the pressure selector. */
  selectedActivityMs?: number;
  /** True only while the caller still owns the exact gate, admission and request scope. */
  isCurrent: () => boolean;
}

export type TelegramBusFollowerConnectionRevocationRefusal =
  | "invalid-request"
  | "leader-excluded"
  | "authority-changed"
  | "state-changed"
  | "activity-changed"
  | "registration-changed"
  | "reader-incompatible"
  | "work-not-proven-clear"
  | "publication-refused";

export type TelegramBusFollowerConnectionRevocationResult =
  | {
      kind: "revoked";
      operationId: string;
      instanceId: string;
      bindingKey: string;
      target: TelegramTarget & { threadId: number };
      slot: string;
    }
  | {
      kind: "refused";
      reason: TelegramBusFollowerConnectionRevocationRefusal;
    };

type TelegramBusPrunedFollowerObservation = {
  follower: TelegramBusFollowerView;
  isCurrent: () => boolean;
  release: () => void;
};

function matchesTelegramBusFollowerBinding(
  follower: TelegramBusFollowerView,
  record: Threads.TelegramTopicTargetRecord,
  binding: Threads.TelegramWorkspaceThreadBinding,
): boolean {
  return follower.instanceId === record.instanceId &&
    follower.profileKey === record.profileKey && follower.sessionId === binding.sessionId &&
    follower.cwd === binding.cwd && follower.slot === binding.slot &&
    follower.target !== undefined && areTelegramTargetsEqual(follower.target, binding.target);
}

function getFollowerActivityMs(
  binding: Threads.TelegramWorkspaceThreadBinding,
  follower: TelegramBusFollowerView,
): number | undefined {
  const heartbeat = follower.lastHeartbeatMs;
  if (!Number.isSafeInteger(heartbeat) || heartbeat < 0) return;
  return Math.max(binding.lastMeaningfulUseAtMs ?? 0, heartbeat);
}

function isTelegramBusEvictionPeerCompatible(
  local: TelegramBusProtocolIdentity,
  follower: TelegramBusFollowerView,
): boolean {
  return Boolean(follower.registrationIncarnation) &&
    supportsTelegramBusLiveConnectionEviction(local, follower.protocol) &&
    hasTelegramBusBindingEvictionReaderCompatibility(local, [follower]);
}

function captureTelegramBusRevokedWriter(
  protocol: TelegramBusProtocolIdentity,
  follower: TelegramBusFollowerView,
  record: Threads.TelegramTopicTargetRecord,
  binding: Threads.TelegramWorkspaceThreadBinding,
): Threads.TelegramWorkspaceRevokedWriter | undefined {
  const { instanceId, registrationGeneration, registrationIncarnation, profileKey, sessionId } = follower;
  if (!supportsTelegramBusLiveConnectionEviction(protocol, follower.protocol) ||
    !registrationGeneration || !registrationIncarnation || !profileKey || !sessionId || !record.owner ||
    !matchesTelegramBusFollowerBinding(follower, record, binding) ||
    Threads.getTelegramThreadOwnerKey(record.owner) !== profileKey ||
    !binding.journalSources?.some(source =>
      source.sessionId === sessionId && source.recipientBindingKey === profileKey)) return;
  return { instanceId, registrationGeneration, registrationIncarnation,
    profileKey, sessionId, bindingKey: binding.bindingKey, target: binding.target };
}

export interface TelegramBusFollowerConnectionRevocationDeps {
  /** Current leader session instance, excluded by role from connection revocation. */
  leaderInstanceId: string;
  protocolIdentity: TelegramBusProtocolIdentity;
  followerRegistry: TelegramBusFollowerRegistry;
  topicTargetStore: Threads.TelegramTopicTargetStore;
  getCurrentLeaderEpoch: () => number | string | undefined;
  /** Exact, non-routing observation from this leader's prune lifetime. */
  prunedRegistration: TelegramBusPrunedFollowerObservation;
  /**
   * Required independent proof that the exact binding has no accepted, queued,
   * retained or in-flight work. Only literal true permits revocation; silence,
   * heartbeat, elapsed time and unknown outcomes are not proof.
   */
  proveClearWork: (
    subject: TelegramBusFollowerConnectionRevocationSubject,
    revokedWriter?: Threads.TelegramWorkspaceRevokedWriter,
  ) => boolean;
}

function isValidTelegramBusRevocationEpoch(
  value: unknown,
): value is number | string {
  return (
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.length > 0)
  );
}

/**
 * Leader-owned unilateral central revocation for one preselected nonleader active
 * record and binding. The caller holds its shared gate/admission; this function
 * rechecks exact scope and publishes only the eviction marker + owner detach
 * before revoking the exact registry generation. It performs no follower IPC,
 * requires no victim ACK and never deletes a Telegram Thread.
 */
export async function revokeTelegramBusFollowerConnection(
  deps: TelegramBusFollowerConnectionRevocationDeps,
  request: TelegramBusFollowerConnectionRevocationInput,
): Promise<TelegramBusFollowerConnectionRevocationResult> {
  const refused = (
    reason: TelegramBusFollowerConnectionRevocationRefusal,
  ): TelegramBusFollowerConnectionRevocationResult => ({
    kind: "refused",
    reason,
  });
  if (
    !deps ||
    typeof deps !== "object" ||
    !request ||
    typeof request !== "object" ||
    typeof deps.leaderInstanceId !== "string" ||
    !deps.leaderInstanceId ||
    !deps.protocolIdentity ||
    !deps.followerRegistry ||
    typeof deps.followerRegistry.get !== "function" ||
    typeof deps.followerRegistry.remove !== "function" ||
    !deps.topicTargetStore ||
    typeof deps.topicTargetStore.load !== "function" ||
    typeof deps.topicTargetStore.detachTargetOwner !== "function" ||
    typeof deps.topicTargetStore.list !== "function" ||
    typeof deps.topicTargetStore.listWorkspaceBindings !== "function" ||
    typeof deps.topicTargetStore.listWorkspaceRetirementIntents !== "function" ||
    typeof deps.getCurrentLeaderEpoch !== "function" ||
    typeof request.isCurrent !== "function"
  )
    return refused("invalid-request");
  const {
    operationId,
    leaderEpoch,
    record,
    binding,
    registration,
  } = request;
  if (
    typeof operationId !== "string" ||
    !operationId ||
    operationId.length > 512 ||
    operationId.trim() !== operationId ||
    !isValidTelegramBusRevocationEpoch(leaderEpoch) ||
    !registration ||
    typeof registration !== "object" ||
    typeof registration.instanceId !== "string" ||
    !registration.instanceId ||
    typeof registration.registrationGeneration !== "string" ||
    !registration.registrationGeneration ||
    typeof registration.registrationIncarnation !== "string" ||
    !registration.registrationIncarnation ||
    !record ||
    typeof record !== "object" ||
    !binding ||
    typeof binding !== "object"
  )
    return refused("invalid-request");
  if (
    record.owner?.kind === "leader" ||
    record.instanceId === deps.leaderInstanceId
  )
    return refused("leader-excluded");
  if (
    record.owner?.kind !== "manual-follower" ||
    typeof record.instanceId !== "string" ||
    !record.instanceId ||
    Threads.getTelegramThreadOwnerKey(record.owner) !== record.profileKey ||
    registration.instanceId !== record.instanceId ||
    !record.target ||
    typeof record.target !== "object" ||
    !Number.isSafeInteger(record.target.chatId) ||
    record.target.chatId <= 0 ||
    !Number.isSafeInteger(record.target.threadId) ||
    record.target.threadId <= 0 ||
    !binding.target ||
    typeof binding.target !== "object" ||
    typeof binding.bindingKey !== "string" ||
    !binding.bindingKey
  )
    return refused("invalid-request");
  const slot = record.slot;
  if (typeof slot !== "string" || !/^[A-Z]$/u.test(slot))
    return refused("invalid-request");
  const expectedTarget: TelegramTarget & { threadId: number } = {
    chatId: record.target.chatId,
    threadId: record.target.threadId,
  };
  if (
    binding.target.chatId !== expectedTarget.chatId ||
    binding.target.threadId !== expectedTarget.threadId
  )
    return refused("state-changed");
  if (binding.slot !== slot) return refused("state-changed");
  if (record.status !== "active")
    return refused("activity-changed");
  if (
    binding.inactiveSinceMs !== undefined || binding.eviction !== undefined ||
    !Number.isFinite(binding.lastMeaningfulUseAtMs) || binding.lastMeaningfulUseAtMs! < 0
  ) return refused("activity-changed");
  if (!binding.sessionId) return refused("state-changed");
  const expectedRecord = structuredClone(record);
  const expectedBinding = structuredClone(binding);
  const expectedRegistration = structuredClone(registration);
  const expectedEpoch = leaderEpoch;
  const expectedOperationId = operationId;

  const authorityCurrent = (): boolean => {
    try {
      return (
        deps.getCurrentLeaderEpoch() === expectedEpoch &&
        request.isCurrent() === true
      );
    } catch {
      return false;
    }
  };
  const registry = deps.followerRegistry;
  const store = deps.topicTargetStore;
  const pruned = deps.prunedRegistration;
  const getCurrentRegistration = (): TelegramBusFollowerView | undefined => {
    const follower = pruned.follower;
    return !registry.get(expectedRegistration.instanceId) && pruned.isCurrent() &&
      isTelegramBusEvictionPeerCompatible(deps.protocolIdentity, follower) &&
      follower.registrationGeneration === expectedRegistration.registrationGeneration &&
      follower.registrationIncarnation === expectedRegistration.registrationIncarnation &&
      matchesTelegramBusFollowerBinding(follower, expectedRecord, expectedBinding) ? follower : undefined;
  };
  const captureRevokedWriter = (follower: TelegramBusFollowerView) =>
    captureTelegramBusRevokedWriter(deps.protocolIdentity, follower, expectedRecord, expectedBinding);
  const subject: TelegramBusFollowerConnectionRevocationSubject = {
    operationId: expectedOperationId,
    leaderEpoch: expectedEpoch,
    record: expectedRecord,
    binding: expectedBinding,
    target: expectedTarget,
    slot,
    registration: expectedRegistration,
  };
  let refusal: TelegramBusFollowerConnectionRevocationRefusal | undefined;
  let readersCurrent: (() => boolean) | undefined;
  let revokedWriter: Threads.TelegramWorkspaceRevokedWriter | undefined;
  let expectedActivityMs = request.selectedActivityMs;
  const check = (): TelegramBusFollowerConnectionRevocationRefusal | undefined => {
    if (!authorityCurrent()) return "authority-changed";
    const currentRegistration = getCurrentRegistration();
    if (!currentRegistration) return "registration-changed";
    if (getFollowerActivityMs(expectedBinding, currentRegistration) !== expectedActivityMs)
      return "activity-changed";
    if (readersCurrent?.() !== true) return "reader-incompatible";
    const records = store.list().filter(row =>
      areTelegramTargetsEqual(row.target, expectedTarget) ||
      (row.status === "active" && row.slot === slot),
    );
    const bindings = store.listWorkspaceBindings().filter(row =>
      row.bindingKey === expectedBinding.bindingKey || row.slot === slot ||
      areTelegramTargetsEqual(row.target, expectedTarget),
    );
    if (records.some(row => row.owner?.kind === "leader" || row.instanceId === deps.leaderInstanceId))
      return "leader-excluded";
    if (records.length !== 1 || !isDeepStrictEqual(records[0], expectedRecord) || bindings.length !== 1)
      return "state-changed";
    if (bindings[0]!.lastMeaningfulUseAtMs !== expectedBinding.lastMeaningfulUseAtMs)
      return "activity-changed";
    if (!isDeepStrictEqual(bindings[0], expectedBinding) ||
      store.listWorkspaceRetirementIntents().some(({ binding: row }) =>
        row.bindingKey === expectedBinding.bindingKey || row.slot === slot ||
        areTelegramTargetsEqual(row.target, expectedTarget),
      )) return "state-changed";
    try {
      if (deps.proveClearWork(structuredClone(subject), revokedWriter && structuredClone(revokedWriter)) !== true) return "work-not-proven-clear";
    } catch {
      return "work-not-proven-clear";
    }
    if (!authorityCurrent()) return "authority-changed";
    const follower = getCurrentRegistration();
    if (!follower || (revokedWriter && !isDeepStrictEqual(captureRevokedWriter(follower), revokedWriter)))
      return "registration-changed";
    if (getFollowerActivityMs(expectedBinding, follower) !== expectedActivityMs)
      return "activity-changed";
    if (readersCurrent?.() !== true) return "reader-incompatible";
  };
  const publicationCurrent = (): boolean => {
    refusal ??= check();
    return refusal === undefined;
  };
  try {
    if (!authorityCurrent()) return refused("authority-changed");
    await store.load();
    if (!authorityCurrent()) return refused("authority-changed");
    const follower = getCurrentRegistration();
    if (!follower) return refused("registration-changed");
    const activityMs = getFollowerActivityMs(expectedBinding, follower);
    if (activityMs === undefined) return refused("activity-changed");
    expectedActivityMs ??= activityMs;
    revokedWriter = captureRevokedWriter(follower);
    if (!revokedWriter) return refused("work-not-proven-clear");
    readersCurrent = registry.captureWorkspaceBindingEvictionReaderCompatibility?.(deps.protocolIdentity);
    if (!publicationCurrent()) return refused(refusal!);
    if (!(await store.detachTargetOwner(expectedRecord, publicationCurrent, {
      expectedBindingKey: expectedBinding.bindingKey,
      ...(activityMs > expectedBinding.lastMeaningfulUseAtMs! ? { lastActivityMs: activityMs } : {}),
      eviction: { operationId: expectedOperationId, ...(revokedWriter ? { revokedWriter } : {}) },
    }))) return refused(refusal ?? "publication-refused");
    // The marker is already durable. Never remove a successor or undo the marker.
    if (!authorityCurrent()) return refused("authority-changed");
    if (!getCurrentRegistration()) return refused("registration-changed");
    pruned.release();
    return {
      kind: "revoked",
      operationId: expectedOperationId,
      instanceId: expectedRegistration.instanceId,
      bindingKey: expectedBinding.bindingKey,
      target: expectedTarget,
      slot,
    };
  } catch {
    // Publication may have reached disk: a refusal is not permission to retry or delete.
    return refused(refusal ?? "publication-refused");
  }
}

function createTelegramBusPrunedWriterSelector(input: {
  rotation: TelegramWorkspaceSlotRotationPorts;
  store: Threads.TelegramTopicTargetStore;
  registry: TelegramBusFollowerRegistry;
  protocol: TelegramBusProtocolIdentity;
  leaderInstanceId: string;
  getLeaderEpoch: () => number | string | undefined;
  captureProtection: TelegramWorkspaceProtectionObserver["capture"];
  getPrunedFollower: (instanceId: string) => TelegramBusPrunedFollowerObservation | undefined;
  canDetachColdOwners: () => boolean;
  getNowMs: () => number;
  onReleaseError: (error: unknown, operationKind: string) => void;
}): NonNullable<TelegramWorkspaceSlotRotationPorts["selectAndRevokePrunedWriter"]> {
  const { store, registry, protocol, leaderInstanceId, captureProtection } = input;
  return async (rotationCurrent) => {
    const admission = input.rotation.getAdmission();
    const leaderEpoch = input.getLeaderEpoch();
    if (!admission || leaderEpoch === undefined)
      throw new Error("Telegram Workspace eviction authority is unavailable.");
    const isCurrent = () => rotationCurrent() && input.getLeaderEpoch() === leaderEpoch;
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error("Telegram Workspace eviction lost leader authority.");
    };
    const targetKey = ({ chatId, threadId }: TelegramTarget) => `${chatId}:${threadId}`;
    const captureLocalConflicts = () => {
      const rows = [...store.listPendingCleanups(), ...store.listReservations(), ...store.listPendingProvisions()];
      const slots = new Set(rows.flatMap(row => "slot" in row && row.slot !== undefined ? [row.slot] : []));
      const targets = new Set([
        ...rows.flatMap(row => row.target ? [row.target] : []),
        ...store.listProtectedLiveRebindTargets(),
        ...store.listTemporaryThreadTargets(),
      ].map(targetKey));
      return (binding: Threads.TelegramWorkspaceThreadBinding) =>
        (binding.slot !== undefined && slots.has(binding.slot)) || targets.has(targetKey(binding.target));
    };
    const ordinaryWorkClear = (captured: Threads.TelegramWorkspaceExternalProtectionEvidence | undefined) =>
      captured?.acceptedWork === "clear" && captured.deliveryAuthority === "clear";
    assertCurrent();
    // Cold owner rows confer no live registration. Detach only with exact clear
    // protection, independently of process identity; keep pruned registrations
    // on the separate revocation path so their writer fences are not bypassed.
    if (input.canDetachColdOwners()) await runWithTelegramWorkspaceAdmissionsAsync({
      ledger: admission,
      operationId: createTelegramWorkspaceAdmissionOperationId(),
      operationKind: "workspace.detach-unregistered-owner",
      assertCurrent,
      scopes: [{ kind: "profile" }],
      onReleaseError: (error) => input.onReleaseError(error, "workspace.detach-unregistered-owner"),
      operation: () => input.rotation.runExclusive(async () => {
        assertCurrent();
        await store.load();
        assertCurrent();
        const records = store.list();
        const bindings = store.listWorkspaceBindings();
        const matches = (binding: Threads.TelegramWorkspaceThreadBinding, row: { slot?: string; target?: TelegramTarget }) =>
          row.slot === binding.slot || (!!row.target && areTelegramTargetsEqual(row.target, binding.target));
        for (const record of records) {
          const { instanceId, owner, slot } = record;
          if (record.status !== "active" || !instanceId || instanceId === leaderInstanceId ||
              !slot || !/^[A-Z]$/u.test(slot) || (owner?.kind !== "leader" && owner?.kind !== "manual-follower") ||
              Threads.getTelegramThreadOwnerKey(owner) !== record.profileKey) continue;
          const matchesBinding = bindings.filter(binding => matches(binding, record));
          const binding = matchesBinding[0];
          if (matchesBinding.length !== 1 || !binding || binding.slot !== slot ||
              !areTelegramTargetsEqual(binding.target, record.target) || binding.eviction !== undefined) continue;
          const unregistered = () => !input.getPrunedFollower(instanceId) && !registry.list().some(row =>
            row.instanceId === instanceId || row.profileKey === record.profileKey || matches(binding, row));
          const canDetach = () => {
            if (!isCurrent() || !input.canDetachColdOwners() || !unregistered()) return false;
            const currentRecords = store.list().filter(row => matches(binding, row));
            const currentBindings = store.listWorkspaceBindings().filter(row =>
              row.bindingKey === binding.bindingKey || matches(binding, row));
            if (currentRecords.length !== 1 || !isDeepStrictEqual(currentRecords[0], record) ||
                currentBindings.length !== 1 || !isDeepStrictEqual(currentBindings[0], binding) ||
                captureLocalConflicts()(binding) || store.listWorkspaceRetirementIntents().some(({ binding: row }) =>
                  row.bindingKey === binding.bindingKey || matches(binding, row)) ||
                admission.read().leases.some(lease => lease.operationKind === "turn.active" &&
                  lease.scope.kind === "target" && areTelegramTargetsEqual(lease.scope.target, binding.target))) return false;
            const captured = (captureProtection.captureForColdDetach ?? captureProtection)(binding);
            return captured.liveOwner === "clear" && ordinaryWorkClear(captured) && isCurrent() && unregistered();
          };
          if (canDetach()) await store.detachTargetOwner(record, canDetach, { expectedBindingKey: binding.bindingKey });
        }
        assertCurrent();
      }),
    });
    assertCurrent();
    if (!hasTelegramBusLiveConnectionEvictionCapability(protocol)) return;
    const selected = await input.rotation.runExclusive(async () => {
      assertCurrent();
      await store.load();
      assertCurrent();
      if (registry.captureWorkspaceBindingEvictionReaderCompatibility?.(protocol)?.() !== true)
        return;
      const records = store.list();
      const leader = store.getActiveByInstanceId(leaderInstanceId);
      // Ordinary detached rotation already scans custody. Avoid a second census
      // unless an observed former registration could require writer revocation.
      if (!leader || !records.some(row => row.instanceId && input.getPrunedFollower(row.instanceId))) return;
      const bindings = new Map(store.listWorkspaceBindings().map(row => [row.bindingKey, row]));
      const evidence = new Map<string, Threads.TelegramWorkspaceExternalProtectionEvidence>();
      const snapshot = store.captureWorkspaceSlotOccupancy(Object.assign(
        (binding: Threads.TelegramWorkspaceThreadBinding) => {
          const captured = captureProtection(binding);
          evidence.set(binding.bindingKey, captured);
          return captured;
        },
        { withSnapshot: captureProtection.withSnapshot },
      ));
      const { reservedSlots } = snapshot;
      const nowMs = input.getNowMs();
      const matches = (binding: Threads.TelegramWorkspaceThreadBinding, row: { target?: TelegramTarget; slot?: string }) =>
        (row.slot !== undefined && row.slot === binding.slot) ||
        (row.target !== undefined && areTelegramTargetsEqual(row.target, binding.target));
      const locallyConflicted = captureLocalConflicts();
      const activeTargets = new Set(admission.read().leases.flatMap(lease =>
        lease.operationKind === "turn.active" && lease.scope.kind === "target" ? [targetKey(lease.scope.target)] : []));
      const writers = new Map<string, {
        record: Threads.TelegramTopicTargetRecord;
        registration: TelegramBusFollowerConnectionRevocationInput["registration"];
        pruned: TelegramBusPrunedFollowerObservation;
      }>();
      const candidates = snapshot.bindings.map((row) => {
        const binding = bindings.get(row.bindingKey)!;
        const matchingRecords = records.filter(record => matches(binding, record));
        const record = matchingRecords.length === 1 ? matchingRecords[0] : undefined;
        const registered = record?.instanceId ? registry.get(record.instanceId) : undefined;
        const pruned = !registered && record?.instanceId ? input.getPrunedFollower(record.instanceId) : undefined;
        const follower = pruned?.follower;
        if (
          record?.status === "active" && record.owner?.kind === "manual-follower" &&
          record.instanceId !== leaderInstanceId &&
          Threads.getTelegramThreadOwnerKey(record.owner) === record.profileKey &&
          record.slot === binding.slot && areTelegramTargetsEqual(record.target, binding.target) &&
          follower?.registrationGeneration && follower.registrationIncarnation &&
          matchesTelegramBusFollowerBinding(follower, record, binding) &&
          pruned?.isCurrent() &&
          isTelegramWorkspaceDetachedPressureAgeMet(getFollowerActivityMs(binding, follower), nowMs) &&
          isTelegramBusEvictionPeerCompatible(protocol, follower) &&
          binding.inactiveSinceMs === undefined && binding.eviction === undefined
        ) {
          // Occupancy reserves the victim's own current record. Remove only that
          // occurrence; all other claim, provision and admission slots remain reserved.
          const ownReservation = reservedSlots.indexOf(row.slot);
          const captured = evidence.get(row.bindingKey);
          // A pruned registration can nominate a victim, but its writer proof
          // is only evaluated under the exact revocation lease.
          const eligible = ownReservation >= 0 && !activeTargets.has(targetKey(binding.target)) &&
            ordinaryWorkClear(captured) && !locallyConflicted(binding) &&
            captureTelegramBusRevokedWriter(protocol, follower, record, binding) !== undefined;
          if (eligible) {
            reservedSlots.splice(ownReservation, 1);
            writers.set(row.bindingKey, { record, pruned, registration: {
              instanceId: follower.instanceId,
              registrationGeneration: follower.registrationGeneration,
              registrationIncarnation: follower.registrationIncarnation,
            } });
          }
          return { ...row, kind: "pruned-follower" as const, target: binding.target,
            protection: eligible ? "eligible" as const : "protected" as const,
            inactiveSinceMs: binding.lastMeaningfulUseAtMs === undefined ? undefined : getFollowerActivityMs(binding, follower) };
        }
        const rank = getTelegramWorkspaceDetachedVictimRankMs(binding, nowMs);
        return { ...row, kind: "detached" as const, target: binding.target,
          inactiveSinceMs: rank, pressureDeferred: !isTelegramWorkspaceDetachedPressureAgeMet(rank, nowMs) };
      });
      const winner = selectTelegramWorkspaceMixedSlot({
        candidates, reservedSlots, leader: { target: leader.target }, nowMs,
      });
      if (winner.kind === "blocked" && winner.reason === "invalid-state")
        throw new Error("Telegram Workspace eviction occupancy is invalid.");
      if (winner.kind !== "pruned-follower") return;
      const binding = bindings.get(winner.bindingKey)!;
      return { winner, binding, ...writers.get(winner.bindingKey)! };
    });
    if (!selected) return;
    assertCurrent();
    const { winner, binding, record, registration, pruned } = selected;
    const operationId = createTelegramWorkspaceAdmissionOperationId();
    const assertSelected = () => {
      assertCurrent();
      if (!pruned.isCurrent() || registry.get(registration.instanceId))
        throw new Error("Telegram Workspace follower eviction refused (registration-changed).");
    };
    const victim = await runWithTelegramWorkspaceAdmissionsAsync({
      ledger: admission,
      operationId,
      operationKind: "workspace.revoke-live-follower",
      assertCurrent: assertSelected,
      scopes: [{ kind: "target", target: binding.target }],
      onReleaseError: (error) => input.onReleaseError(error, "workspace.revoke-live-follower"),
      operation: () => input.rotation.runExclusive(async () => {
        assertSelected();
        const revoked = await revokeTelegramBusFollowerConnection({
          leaderInstanceId, protocolIdentity: protocol, followerRegistry: registry, prunedRegistration: pruned,
          topicTargetStore: store, getCurrentLeaderEpoch: input.getLeaderEpoch,
          // Do not reuse the candidate scan's cached journal/queue/delivery evidence.
          proveClearWork: ({ binding }, writer) => {
            const { reservedSlots } = store.captureWorkspaceSlotOccupancy(() => ({
              liveOwner: "unknown", acceptedWork: "unknown", deliveryAuthority: "unknown",
            }));
            if (!reservedSlots.every(slot => /^[a-z]$/u.test(slot)) ||
              reservedSlots.filter(slot => slot === winner.slot).length !== 1 || captureLocalConflicts()(binding)) return false;
            const captured = captureProtection(binding);
            return ordinaryWorkClear(captured) && writer !== undefined &&
              captureProtection.getPrunedWriterProtection?.(binding, writer) === "clear";
          },
        }, { binding, record, registration, operationId, leaderEpoch, isCurrent,
          selectedActivityMs: winner.inactiveSinceMs });
        if (revoked.kind !== "revoked")
          throw new Error(`Telegram Workspace follower eviction refused (${revoked.reason}).`);
        return { bindingKey: revoked.bindingKey, target: revoked.target, slot: revoked.slot };
      }),
    });
    assertCurrent();
    return victim;
  };
}

export function createTelegramBusLeaderRuntimeAssembly<TContext>(
  deps: TelegramBusLeaderRuntimeAssemblyDeps<TContext>,
): TelegramBusLeaderRuntime<TContext> & {
  renameLeaderThread: NonNullable<TelegramBusLeaderRuntime<TContext>["renameLeaderThread"]>;
  renameLeaderThreadAdmitted: (
    threadName: string,
    expectedTarget?: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ) => Promise<Threads.TelegramTopicTargetRecord>;
  resetLeaderThreadName: (
    expectedTarget: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ) => Promise<{ threadName: string }>;
} {
  const onReleaseError = (error: unknown, operationKind: string) => {
    deps.recordRuntimeEvent("bus", error, { phase: "workspace-admission-release", operationKind });
  };
  const runWorkspaceOperation =
    deps.runWorkspaceOperation ??
    createTelegramWorkspaceOperationRuntime({
      getWorkspaceAdmission: deps.getWorkspaceAdmission,
      onReleaseError,
    }).run;
  const rotation = deps.workspaceRotation;
  const releaseInactiveAssignment = rotation?.settleReleasedJournalSources &&
    ((rotationCurrent: () => boolean): Promise<TelegramTarget | "free" | undefined> => {
      const admission = rotation.getAdmission();
      if (!admission || !rotationCurrent()) return Promise.resolve(undefined);
      const operationId = createTelegramWorkspaceAdmissionOperationId();
      return runWithTelegramWorkspaceAdmissionsAsync({
        ledger: admission, operationId, operationKind: "workspace.release-inactive-slot",
        assertCurrent() {
          if (!rotationCurrent()) throw new Error("Telegram Workspace slot release lost leader authority.");
        },
        scopes: [{ kind: "profile" }], onReleaseError: error => onReleaseError(error, "workspace.release-inactive-slot"),
        operation: () => rotation.runExclusive(() => releaseUnderAdmission(rotationCurrent, admission, operationId)),
      });
    });
  async function releaseUnderAdmission(
    rotationCurrent: () => boolean,
    admission: TelegramWorkspaceAdmissionLedger,
    operationId: string,
  ): Promise<TelegramTarget | "free" | undefined> {
      const { topicTargetStore: store, instanceId } = deps;
      const { followerRegistry: registry, protocolIdentity: protocol, getNowMs = Date.now } = deps.runtime;
      const allReadersCurrent = () => hasTelegramBusCapability(protocol, TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT) &&
        registry.list().every(row => hasTelegramBusCapability(row.protocol, TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT));
      if (!rotationCurrent() || !allReadersCurrent()) return;
      await store.load();
      if (!rotationCurrent() || !allReadersCurrent()) return;
      const snapshot = store.captureWorkspaceSlotOccupancy(() => ({
        liveOwner: "unknown", acceptedWork: "unknown", deliveryAuthority: "unknown",
      }));
      const occupied = new Set([...snapshot.bindings.map(row => row.slot), ...snapshot.reservedSlots]);
      if ([...occupied].some(slot => !TELEGRAM_WORKSPACE_SLOTS.includes(slot) || slot.length !== 1) ||
          new Set(snapshot.bindings.map(row => row.slot)).size !== snapshot.bindings.length) return;
      if (occupied.size < TELEGRAM_WORKSPACE_SLOTS.length) return "free";
      const active = store.list().filter(row => ThreadReconciler.isCurrentThreadRecord(row));
      const now = getNowMs();
      const candidates = store.listWorkspaceBindings().flatMap(binding => {
        if (!binding.slot || binding.target.threadId === undefined) return [];
        const owners = active.filter(row => row.slot === binding.slot || areTelegramTargetsEqual(row.target, binding.target));
        const owner = owners[0];
        if (owners.length > 1 || owner?.instanceId === instanceId || owner &&
            (owner.slot !== binding.slot || !areTelegramTargetsEqual(owner.target, binding.target))) return [];
        const roster = () => registry.list().filter(row => row.slot === binding.slot ||
          (owner?.instanceId !== undefined && owner.instanceId === row.instanceId) ||
          (row.target && areTelegramTargetsEqual(row.target, binding.target)));
        const followers = roster();
        const follower = followers[0];
        if (followers.length > 1 || follower && (!owner || !matchesTelegramBusFollowerBinding(follower, owner, binding))) return [];
        const pruned: TelegramBusPrunedFollowerObservation | undefined = !follower && owner?.instanceId
          ? runtime.getPrunedFollower(owner.instanceId) : undefined;
        if (owner && !follower && !pruned && !runtime.canDetachColdOwners()) return [];
        if (pruned && (!owner || !matchesTelegramBusFollowerBinding(pruned.follower, owner, binding) ||
            !hasTelegramBusCapability(pruned.follower.protocol, TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT))) return [];
        const signal = Math.max(binding.lastMeaningfulUseAtMs ?? binding.inactiveSinceMs ?? -1,
          follower?.lastHeartbeatMs ?? pruned?.follower.lastHeartbeatMs ?? -1);
        if (!Number.isSafeInteger(signal) || signal < 0 || now - signal <= TELEGRAM_WORKSPACE_INACTIVITY_MS) return [];
        const remainsInactive = () => isDeepStrictEqual(roster(), followers) && (!pruned || pruned.isCurrent());
        return [{ binding, owner, follower, pruned, remainsInactive, bindingKey: binding.bindingKey, inactiveSinceMs: signal }];
      }).sort(compareTelegramWorkspaceEligibleVictims);
      const victim = candidates[0];
      if (!victim) return;
      const current = () => rotationCurrent() && allReadersCurrent() && victim.remainsInactive();
      if (!(await store.releaseWorkspaceSlot(victim.binding, victim.owner, operationId, admission.getProfileKey(), current))) return;
      if (victim.follower && victim.remainsInactive()) registry.remove(victim.follower.instanceId);
      victim.pruned?.release();
      try { deps.recordRuntimeEvent("bus", "Inactive Workspace slot reassigned.", { slot: victim.binding.slot }); }
      catch { /* Diagnostics do not control the released letter. */ }
      return victim.binding.target;
  }
  const runWithWorkspaceCapacity =
    deps.workspaceRotation &&
    deps.captureWorkspaceExternalProtection &&
    deps.getCurrentLeaderEpoch
      ? createTelegramWorkspaceSlotRotation({
          ...deps.workspaceRotation,
          ...(releaseInactiveAssignment ? { releaseInactiveAssignment } : {}),
          assertLiveCapacityAllowsRotation() {
            const occupied = new Set([deps.topicTargetStore.getActiveByInstanceId(deps.instanceId)?.slot,
              ...deps.runtime.followerRegistry.list().map(row => row.slot)].filter(slot => /^[A-Z]$/.test(slot ?? "")));
            if (occupied.size === 26)
              throw new Error("All 26 Telegram Workspace slots are in use. Close an unused Pi instance and retry later.");
          },
          onReleaseError,
          getSessionGeneration: deps.getSessionGeneration,
          store: deps.topicTargetStore,
          getLeaderEpoch: deps.getCurrentLeaderEpoch,
          getExternalProtection: deps.captureWorkspaceExternalProtection,
          selectAndRevokePrunedWriter: createTelegramBusPrunedWriterSelector({
            rotation: deps.workspaceRotation,
            store: deps.topicTargetStore,
            registry: deps.runtime.followerRegistry,
            protocol: deps.runtime.protocolIdentity,
            leaderInstanceId: deps.instanceId,
            getLeaderEpoch: deps.getCurrentLeaderEpoch,
            captureProtection: deps.captureWorkspaceExternalProtection,
            getPrunedFollower: (id): TelegramBusPrunedFollowerObservation | undefined => runtime.getPrunedFollower(id),
            canDetachColdOwners: (): boolean => runtime.canDetachColdOwners(),
            getNowMs: deps.runtime.getNowMs ?? Date.now,
            onReleaseError,
          }),
          recordEvent(message, details) {
            deps.recordRuntimeEvent("bus", message, details);
          },
        })
      : undefined;
  const captureLiveBindingKeys = (
    bindings: readonly Threads.TelegramWorkspaceThreadBinding[],
  ): ReadonlySet<string> =>
    resolveTelegramLiveWorkspaceBindingKeys(
      bindings,
      deps.topicTargetStore.getActiveByInstanceId(deps.instanceId)?.target,
      deps.runtime.followerRegistry.list(),
    );
  // Keep only this leader lifetime's latest acknowledged notice per instance.
  const connectedNotices = createTelegramConnectedNoticeRuntime({
    topicTargetStore: deps.topicTargetStore,
    callApi: deps.callApi,
    recordRuntimeEvent: deps.recordRuntimeEvent,
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    getTelegramProfile: deps.getTelegramProfile,
    getAllowedUserId: deps.getAllowedUserId,
    followerRegistry: deps.runtime.followerRegistry,
  });
  const provisionerPorts = {
    publishConnectedNotice: connectedNotices.publish,
    deferConnectedNotice: connectedNotices.defer,
    isConnectedNoticeDeferred: connectedNotices.isDeferred,
    getLiveFollowers: deps.runtime.followerRegistry.list,
    isFollowerProcessAlive: deps.runtime.isFollowerProcessAlive,
    getAllowedUserId: deps.getAllowedUserId,
    topicTargetStore: deps.topicTargetStore,
    callApi: deps.callApi,
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    getSyncState: deps.getSyncState,
    setSyncState: deps.setSyncState,
    onProvisioningStart: deps.onProvisioningStart,
    onProvisioningEnd: deps.onProvisioningEnd,
    resolveInitialWorkspaceDisplayTitle: deps.getThreadDisplayMode && createTelegramBusInitialWorkspaceDisplayTitleResolver({
      store: deps.topicTargetStore, getMode: deps.getThreadDisplayMode, captureLiveBindingKeys,
    }),
    runWorkspaceOperation,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  };
  const display = deps.getThreadDisplayMode
    ? createTelegramThreadDisplayReconciler({
        store: deps.topicTargetStore,
        getMode: deps.getThreadDisplayMode,
        getProfileKey: () => deps.getTelegramProfile?.() ?? "default",
        getLeaderEpoch: () => deps.getCurrentLeaderEpoch?.(),
        captureLiveBindingKeys,
        captureBindingAuthority(binding) {
          const matches = (target: TelegramTarget | undefined) =>
            target?.chatId === binding.target.chatId &&
            target?.threadId === binding.target.threadId;
          const leader = deps.topicTargetStore.getActiveByInstanceId(
            deps.instanceId,
          );
          if (leader && matches(leader.target)) {
            return () =>
              matches(
                deps.topicTargetStore.getActiveByInstanceId(deps.instanceId)
                  ?.target,
              );
          }
          const follower = deps.runtime.followerRegistry.getByTarget(
            binding.target,
          );
          // Explicit retained repair is allowed without an owner; automatic passes select only live keys.
          // A live slotless binding must still retain its actual owner/generation fence above or below.
          if (!follower?.registrationGeneration) return binding.slot === undefined ? () => true : undefined;
          const generation = follower.registrationGeneration, incarnation = follower.registrationIncarnation;
          return () => {
            const current = deps.runtime.followerRegistry.get(
              follower.instanceId,
            );
            return (
              current?.registrationGeneration === generation &&
              current.registrationIncarnation === incarnation &&
              matches(current.target)
            );
          };
        },
        callApi: deps.callApi,
      })
    : undefined;
  const captureLeaderAuthority = () => {
    const epoch = deps.getCurrentLeaderEpoch?.(), profile = deps.getTelegramProfile?.();
    const generation = deps.getSessionGeneration?.(), user = deps.getAllowedUserId();
    const startup = startupDisplayGeneration, store = deps.topicTargetStore;
    return () => {
      if ((deps.getCurrentLeaderEpoch && epoch === undefined) || deps.getCurrentLeaderEpoch?.() !== epoch ||
          deps.getSessionGeneration?.() !== generation || deps.getTelegramProfile?.() !== profile ||
          deps.getAllowedUserId() !== user || startupDisplayGeneration !== startup || deps.topicTargetStore !== store)
        throw new Error("Telegram Workspace operation lost leader authority during admission.");
    };
  };
  const runProfileOperation = async <T>(
    operationKind: string, assertCurrent: () => void, operation: () => Promise<T>, allowWait = true,
  ): Promise<T> => {
    const result = await runWorkspaceOperation({
      operationId: createTelegramWorkspaceAdmissionOperationId(), operationKind,
      assertCurrent: allowWait ? assertCurrent : undefined, scopes: [{ kind: "profile" }],
    }, () => {
      assertCurrent();
      return operation();
    });
    // A late refusal cannot undo an acknowledged edit or authorize another one.
    assertCurrent();
    return result;
  };
  const reconcileThreadDisplayOperation = async (bindingKey?: string, liveOnly = false) => {
    const result = await (liveOnly ? display!.reconcileLive() : display!.reconcile(bindingKey));
    deps.onThreadDisplayChanged?.();
    return result;
  };
  const reconcileThreadDisplay = (bindingKey?: string, isCurrent: () => boolean = () => true, liveOnly = false) =>
    runProfileOperation("workspace.reconcile-display", captureLeaderAuthority(), () => {
      if (!isCurrent()) throw new Error("Telegram Thread display update lost allocation authority.");
      return reconcileThreadDisplayOperation(bindingKey, liveOnly);
    });
  let startupDisplayTimer: ReturnType<typeof setTimeout> | undefined;
  let startupDisplayGeneration = 0;
  let startupDisplaySettled = true;
  const cancelStartupDisplayStabilization = () => {
    startupDisplayGeneration += 1;
    startupDisplaySettled = true;
    if (startupDisplayTimer) clearTimeout(startupDisplayTimer);
    startupDisplayTimer = undefined;
  };
  const scheduleDisplay = () => {
    if (!display || !startupDisplaySettled) return;
    void reconcileThreadDisplay(undefined, () => true, true).catch((error) => {
      deps.recordRuntimeEvent("bus", error, {
        phase: "thread-display-reconcile",
      });
    });
  };
  /** Returns the stabilization this startup owns; a stop or a newer startup meanwhile makes it inert. */
  const beginStartupDisplayStabilization = (): number => {
    cancelStartupDisplayStabilization();
    startupDisplaySettled = false;
    return startupDisplayGeneration;
  };
  const armStartupDisplayReconciliation = (generation: number) => {
    if (startupDisplayGeneration !== generation) return;
    if (startupDisplayTimer) clearTimeout(startupDisplayTimer);
    const delayMs =
      deps.runtime.followerStaleAfterMs ?? TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS;
    startupDisplayTimer = setTimeout(() => {
      if (startupDisplayGeneration !== generation) return;
      startupDisplayTimer = undefined;
      startupDisplaySettled = true;
      scheduleDisplay();
    }, delayMs);
    startupDisplayTimer.unref?.();
  };
  let modeTail: Promise<void> = Promise.resolve();
  const applyThreadDisplayMode = (
    mode: TelegramThreadDisplayMode,
    isCurrent: () => boolean,
  ): Promise<void> => {
    const assertOwner = captureLeaderAuthority();
    const current = () => doesAuthorityAssertionPass(assertOwner) && deps.getCurrentLeaderEpoch?.() !== undefined && isCurrent();
    const run = modeTail.then(() =>
      runProfileOperation("workspace.set-display-mode", assertOwner,
        async () => {
          if (!display || !deps.persistThreadDisplayMode || !current()) {
            throw new Error(
              "Telegram Thread display setting requires current leader authority.",
            );
          }
          const assertDisplayPeers = () => {
            const requiredCapability = getTelegramBusDisplayModeCapability(mode);
            if (
              mode !== "names" &&
              deps.runtime.followerRegistry
                .list()
                .some(
                  (follower) =>
                    !hasTelegramBusCapability(
                      follower.protocol,
                      requiredCapability,
                    ),
                )
            )
              throw new Error(
                "Update or restart all connected followers before changing Thread display mode.",
              );
          };
          assertDisplayPeers();
          await deps.persistThreadDisplayMode(mode, current);
          // Refresh clean Workspace evidence before issuing title edits. The store
          // keeps acknowledged dirty titles and still refuses a concurrent write at publication.
          await deps.topicTargetStore.load();
          assertDisplayPeers();
          if (!current() || deps.getThreadDisplayMode?.() !== mode) {
            throw new Error(
              "Telegram Thread display preference changed before application.",
            );
          }
          await reconcileThreadDisplayOperation(undefined, true);
          if (!current() || deps.getThreadDisplayMode?.() !== mode) {
            throw new Error(
              "Telegram Thread display application lost its originating authority.",
            );
          }
        },
      ),
    );
    modeTail = run.catch(() => undefined);
    return run;
  };
  const provisionLeaderTarget = createTelegramBusLeaderTargetProvisioner({
    ...provisionerPorts,
    instanceId: deps.instanceId,
    getCwd: deps.getCwd,
    getSessionId: deps.getSessionId,
    getTelegramProfile: deps.getTelegramProfile,
    shouldForceFreshUnnamed: deps.shouldForceFreshUnnamed,
    getRequestedThreadName: deps.getRequestedThreadName,
    getThreadReconciliationMachineState:
      deps.getThreadReconciliationMachineState,
    recordThreadReconciliationPlan: deps.recordThreadReconciliationPlan,
    setLeaderTarget: deps.setLeaderTarget,
  });
  const disconnectFollower = createTelegramBusFollowerDisconnectHandler({
    ...provisionerPorts,
  });
  const cleanupConfirmedDeadFollower =
    createTelegramBusFollowerConfirmedDeadHandler({
      ...provisionerPorts,
    });
  const renameLeaderThreadAdmitted = async (
    threadName: string,
    expectedTarget?: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ) => {
    const store = deps.topicTargetStore,
      callApi = deps.callApi;
    const assertDisplayCurrent = captureLeaderAuthority();
    const publishName = store.renameByTargetAndPersist.bind(store);
    const persist = store.persist.bind(store);
    const instanceId = deps.instanceId;
    const getProfile = deps.getTelegramProfile,
      getUser = deps.getAllowedUserId;
    const getEpoch = deps.getCurrentLeaderEpoch;
    const profile = getProfile?.(),
      user = getUser();
    const recipientAuthority = assertRecipientAuthority;
    recipientAuthority?.();
    const leaderEpoch = getEpoch?.();
    if (getEpoch && leaderEpoch === undefined) {
      throw new Error(
        "Telegram Workspace Thread rename requires leader ownership.",
      );
    }
    const record = Threads.findCurrentTelegramInstanceThreadRecord({
      records: store.list(),
      instanceId,
    });
    if (typeof record?.target.threadId !== "number") {
      throw new Error("No Workspace Thread is bound to this Pi instance.");
    }
    if (
      expectedTarget &&
      (record.target.chatId !== expectedTarget.chatId ||
        record.target.threadId !== expectedTarget.threadId)
    ) {
      throw new Error("Telegram Workspace Thread rename target changed.");
    }
    const target = { ...record.target },
      slot = record.slot,
      owner = structuredClone(record.owner);
    const bindingIdentity = (
      binding: Threads.TelegramWorkspaceThreadBinding,
    ) => ({
      bindingKey: binding.bindingKey,
      cwd: binding.cwd,
      workspaceKey: binding.workspaceKey,
      sessionId: binding.sessionId,
      sessionKey: binding.sessionKey,
      instanceSlot: binding.instanceSlot,
      slot: binding.slot,
      target: { ...binding.target },
    });
    const bindings = store
      .listWorkspaceBindings()
      .filter(
        (binding) =>
          binding.target.chatId === target.chatId &&
          binding.target.threadId === target.threadId,
      );
    if (
      recipientAuthority &&
      (bindings.length !== 1 ||
        !bindings[0]?.sessionId ||
        bindings[0].slot !== slot)
    )
      throw new Error(
        "Telegram Workspace Thread rename recipient binding authority is unavailable.",
      );
    const capturedBindings = bindings.map(bindingIdentity);
    const assertAuthority = () => {
      recipientAuthority?.();
      assertDisplayCurrent();
      if (
        (getEpoch && getEpoch() !== leaderEpoch) ||
        getProfile?.() !== profile ||
        getUser() !== user ||
        deps.topicTargetStore !== store ||
        deps.instanceId !== instanceId
      )
        throw new Error(
          "Telegram Workspace Thread rename lost leader ownership.",
        );
      const current = Threads.findCurrentTelegramInstanceThreadRecord({
        records: store.list(),
        instanceId,
      });
      const currentBindings = store
        .listWorkspaceBindings()
        .filter(
          (binding) =>
            binding.target.chatId === target.chatId &&
            binding.target.threadId === target.threadId,
        )
        .map(bindingIdentity);
      if (
        current?.target.chatId !== target.chatId ||
        current.target.threadId !== target.threadId ||
        current.slot !== slot ||
        current.status !== record.status ||
        !isDeepStrictEqual(current.owner, owner) ||
        !isDeepStrictEqual(currentBindings, capturedBindings)
      )
        throw new Error(
          "Telegram Workspace Thread rename target changed or binding authority was lost.",
        );
    };
    assertAuthority();
    const current = () => doesAuthorityAssertionPass(assertAuthority);
    const rename = Threads.createTelegramTopicTargetRenamer({
      store: recipientAuthority
        ? {
            list: store.list.bind(store),
            listWorkspaceBindings: store.listWorkspaceBindings.bind(store),
            listPendingProvisions: store.listPendingProvisions.bind(store),
            renameByTarget: (target, name, options) =>
              publishName(
                target,
                name,
                { updateDisplayTitle: options?.updateDisplayTitle ?? true },
                current,
              ),
          }
        : store,
      callApi,
      assertAuthority,
    });
    const renamed = await rename({ target, threadName, slot });
    assertAuthority();
    if (!renamed) {
      throw new Error(
        ThreadNaming.getTelegramTopicThreadNameValidationError(
          threadName,
          slot,
        ) ?? "Telegram Workspace Thread name is already reserved.",
      );
    }
    if (!recipientAuthority) await persist(current);
    assertAuthority();
    connectedNotices.refresh(instanceId);
    return renamed;
  };
  const prepareThreadNameReset = (
    expectedTarget: Threads.TelegramTopicTargetRecord["target"],
    assertTargetCurrent: () => void,
    assertRecipientAuthority?: () => void,
    noticeInstanceId = deps.instanceId,
  ): (() => Promise<{ threadName: string }>) => {
    const target = { ...expectedTarget },
      store = deps.topicTargetStore,
      callApi = deps.callApi;
    const publishReset = store.clearManualNameByTargetAndPersist.bind(store);
    const clearManualName = store.clearManualNameByTarget.bind(store),
      persist = store.persist.bind(store);
    const getEpoch = deps.getCurrentLeaderEpoch,
      getProfile = deps.getTelegramProfile;
    const getUser = deps.getAllowedUserId,
      getMode = deps.getThreadDisplayMode;
    const recipientAuthority = assertRecipientAuthority,
      targetAuthority = assertTargetCurrent;
    recipientAuthority?.();
    const leaderEpoch = getEpoch?.(),
      profile = getProfile?.(),
      user = getUser(),
      instanceId = deps.instanceId;
    const mode = getMode?.() ?? "letters";
    if (getEpoch && leaderEpoch === undefined) {
      throw new Error(
        "Telegram Workspace Thread reset requires leader ownership.",
      );
    }
    const matchingBindings = () =>
      store
        .listWorkspaceBindings()
        .filter(
          (candidate) =>
            candidate.target.chatId === target.chatId &&
            candidate.target.threadId === target.threadId,
        );
    const bindings = matchingBindings(),
      binding = bindings[0];
    if (!binding)
      throw new Error("No Workspace Thread binding is available to reset.");
    const record = Threads.findCurrentTelegramInstanceThreadRecord({
      records: store.list(),
      instanceId,
    });
    if (
      recipientAuthority &&
      (bindings.length !== 1 ||
        !binding.sessionId ||
        record?.status !== "active" ||
        record.owner?.kind !== "leader" ||
        record.owner.cwd !== binding.cwd ||
        record.target.chatId !== target.chatId ||
        record.target.threadId !== target.threadId ||
        record.slot !== binding.slot)
    )
      throw new Error(
        "Telegram Workspace Thread reset recipient binding authority is unavailable.",
      );
    const bindingIdentity = (
      value: Threads.TelegramWorkspaceThreadBinding,
    ) => ({
      bindingKey: value.bindingKey,
      cwd: value.cwd,
      workspaceKey: value.workspaceKey,
      sessionId: value.sessionId,
      sessionKey: value.sessionKey,
      instanceSlot: value.instanceSlot,
      slot: value.slot,
      target: { ...value.target },
    });
    const capturedBinding = bindingIdentity(binding),
      owner = record && structuredClone(record.owner);
    const liveDirectory = mode === "directory-title" || mode === "directory-snake";
    const resolveTitle = (value: Threads.TelegramWorkspaceThreadBinding) => {
      const bindings = store.listWorkspaceBindings();
      return resolveTelegramInitialWorkspaceDisplayName({
        bindings, binding: { ...value, manualThreadName: undefined }, mode,
        preserveRetainedManualName: false,
        liveBindingKeys: liveDirectory ? captureLiveBindingKeys(bindings) : undefined,
      });
    };
    const automaticTitle = resolveTitle(binding);
    if (!automaticTitle)
      throw new Error("Telegram Workspace automatic title is unavailable.");
    const assertAuthority = () => {
      recipientAuthority?.();
      if (getEpoch && getEpoch() !== leaderEpoch)
        throw new Error(
          "Telegram Workspace Thread reset lost leader ownership.",
        );
      targetAuthority();
      if (!recipientAuthority && !liveDirectory) return;
      if (
        getProfile?.() !== profile ||
        getUser() !== user ||
        deps.topicTargetStore !== store ||
        deps.instanceId !== instanceId
      )
        throw new Error(
          "Telegram Workspace Thread reset lost recipient authority.",
        );
      if (recipientAuthority) {
        const currentRecord = Threads.findCurrentTelegramInstanceThreadRecord({ records: store.list(), instanceId });
        if (currentRecord?.target.chatId !== target.chatId || currentRecord.target.threadId !== target.threadId ||
          currentRecord.slot !== record!.slot || currentRecord.status !== record!.status || !isDeepStrictEqual(currentRecord.owner, owner))
          throw new Error("Telegram Workspace Thread reset target changed or binding authority was lost.");
      }
      const currentBindings = matchingBindings();
      if (
        currentBindings.length !== 1 ||
        !isDeepStrictEqual(
          bindingIdentity(currentBindings[0]!),
          capturedBinding,
        )
      )
        throw new Error(
          "Telegram Workspace Thread reset target changed or binding authority was lost.",
        );
      if (
        (getMode?.() ?? "letters") !== mode ||
        resolveTitle(currentBindings[0]!) !== automaticTitle
      )
        throw new Error("Telegram Workspace automatic-title policy changed.");
    };
    assertAuthority();
    const current = () => doesAuthorityAssertionPass(assertAuthority);
    const markUnconfirmed = liveDirectory ? display?.captureUnconfirmedTitle(binding) : undefined;
    return async () => {
      assertAuthority();
      const body = {
        chat_id: target.chatId,
        message_thread_id: target.threadId,
        name: automaticTitle,
      };
      let issued = false;
      try {
        const guarded = !!recipientAuthority || liveDirectory;
        if (guarded) {
          const acknowledged = await callApi<boolean>("editForumTopic", body, {
            assertAuthority,
            ...(liveDirectory ? { maxAttempts: 1, retrySafety: "non-idempotent" as const, onRequestIssued() { issued = true; } } : {}),
          });
          if (liveDirectory && acknowledged !== true)
            throw new Error("Telegram Workspace Thread reset was not acknowledged.");
          issued = true;
        } else await callApi("editForumTopic", body);
        assertAuthority();
        if (
          guarded &&
          (!isDeepStrictEqual(matchingBindings()[0], binding) ||
            (recipientAuthority && !isDeepStrictEqual(
              Threads.findCurrentTelegramInstanceThreadRecord({
                records: store.list(),
                instanceId,
              }),
              record,
            )))
        )
          throw new Error(
            "Telegram Workspace Thread reset metadata changed before publication.",
          );
        const reset = guarded
          ? await publishReset(target, automaticTitle, current)
          : clearManualName(target, automaticTitle);
        if (!reset)
          throw new Error("Telegram Workspace Thread reset changed binding.");
        if (!guarded) await persist();
        assertAuthority();
        if (
          recipientAuthority &&
          (reset.manualThreadName !== undefined ||
            matchingBindings()[0]?.manualThreadName !== undefined ||
            matchingBindings()[0]?.displayTitle !== automaticTitle ||
            store.getActiveByInstanceId(instanceId)?.manualThreadName !==
              undefined)
        )
          throw new Error(
            "Telegram Workspace Thread reset result metadata changed.",
          );
        connectedNotices.refresh(noticeInstanceId);
        return { threadName: automaticTitle };
      } catch (error) {
        const outcome = error instanceof TelegramApiAuthorityError ? error.cause : error;
        if (issued && !isTelegramApiRequestRejected(outcome, "editForumTopic") && markUnconfirmed?.())
          scheduleDisplay();
        throw error;
      }
    };
  };
  const resetThreadNameAdmitted = async (
    target: Threads.TelegramTopicTargetRecord["target"],
    assertTargetCurrent: () => void = () => undefined,
    noticeInstanceId?: string,
  ): Promise<{ threadName: string }> =>
    prepareThreadNameReset(target, assertTargetCurrent, undefined, noticeInstanceId)();
  const renameLeaderThread = async (
    threadName: string,
    expectedTarget?: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ) => {
    assertRecipientAuthority?.();
    const target = expectedTarget && { ...expectedTarget };
    // An implicit target cannot be read before retirement admission or selected after a delayed acquisition.
    return runProfileOperation("workspace.rename-leader", captureLeaderAuthority(),
      () => renameLeaderThreadAdmitted(threadName, target, assertRecipientAuthority), !!target);
  };
  const resetLeaderThreadName = async (
    expectedTarget: Threads.TelegramTopicTargetRecord["target"],
    assertRecipientAuthority?: () => void,
  ): Promise<{ threadName: string }> => {
    const target = { ...expectedTarget },
      store = deps.topicTargetStore,
      instanceId = deps.instanceId;
    const assertOwner = captureLeaderAuthority();
    const assertTargetCurrent = () => {
      assertOwner();
      const record = Threads.findCurrentTelegramInstanceThreadRecord({
        records: store.list(),
        instanceId,
      });
      if (!record || typeof record.target.threadId !== "number")
        throw new Error("No Workspace Thread is bound to this Pi instance.");
      if (
        record.target.chatId !== target.chatId ||
        record.target.threadId !== target.threadId
      )
        throw new Error("Telegram Workspace Thread reset target changed.");
    };
    // Selected lifetimes are captured before admission; ordinary reset keeps its post-admission preparation.
    const prepared = assertRecipientAuthority
      ? prepareThreadNameReset(
          target,
          assertTargetCurrent,
          assertRecipientAuthority,
        )
      : undefined;
    return runProfileOperation("workspace.reset-leader-name", assertOwner, () => {
      assertTargetCurrent();
      return prepared ? prepared() : resetThreadNameAdmitted(target, assertTargetCurrent);
    });
  };
  const changeFollowerName = async (follower: TelegramBusFollowerView, threadName?: string) => {
    if (typeof follower.target?.threadId !== "number")
      throw new Error("Telegram follower has no bound Workspace Thread.");
    const { instanceId, registrationGeneration, registrationIncarnation, slot } = follower;
    const target = { chatId: follower.target.chatId, threadId: follower.target.threadId };
    const assertOwner = captureLeaderAuthority();
    const assertCurrent = () => {
      assertOwner();
      const live = deps.runtime.followerRegistry.get(instanceId);
      if (!live || live.registrationGeneration !== registrationGeneration ||
          live.registrationIncarnation !== registrationIncarnation || live.slot !== slot ||
          live.target?.chatId !== target.chatId || live.target?.threadId !== target.threadId)
        throw new Error("Telegram follower Workspace Thread target changed.");
    };
    if (threadName === undefined)
      return runProfileOperation("workspace.reset-follower-name", assertCurrent,
        () => resetThreadNameAdmitted(target, assertCurrent, instanceId));
    return runProfileOperation("workspace.rename-follower", assertCurrent, async () => {
      const rename = Threads.createTelegramTopicTargetRenamer({
        store: deps.topicTargetStore, callApi: deps.callApi, assertAuthority: assertCurrent,
      });
      const renamed = await rename({ target, threadName, slot });
      assertCurrent();
      if (!renamed) throw new Error(
        ThreadNaming.getTelegramTopicThreadNameValidationError(threadName, slot) ??
          "Telegram Workspace Thread name is already reserved.",
      );
      await deps.topicTargetStore.persist(() => doesAuthorityAssertionPass(assertCurrent));
      assertCurrent();
      connectedNotices.refresh(instanceId);
      return { threadName: renamed.manualThreadName ?? threadName };
    });
  };
  const followerSessionReplacement =
    createTelegramBusFollowerSessionReplacementAuthority({
      store: deps.topicTargetStore,
      getTelegramProfile: deps.getTelegramProfile,
      getClassicHost: () => deps.getThreadCapability?.() === false
        ? { instanceId: deps.instanceId, chatId: deps.getAllowedUserId() } : undefined,
      getNowMs: deps.runtime.getNowMs,
    });
  const replacementOperation = (phase: "publish" | "cancel" | "settle"): TelegramBusFollowerSessionReplacementOperation =>
    (follower, intent, isCurrent) => {
      const assertOwner = captureLeaderAuthority();
      const assertCurrent = () => {
        assertOwner();
        if (!isCurrent()) throw new Error("Telegram session replacement authority changed.");
      };
      return runProfileOperation(`workspace.${phase}-follower-session-replacement`, assertCurrent,
        () => followerSessionReplacement[phase](follower, intent, isCurrent));
    };
  const provisionOwnLeaderTarget: NonNullable<TelegramBusLeaderRuntimeDeps<TContext>["provisionLeaderTarget"]> =
    deps.provisionLeaderTarget ??
    ((ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true, isStarting?: () => boolean) => {
      const reconnect = !automaticStartup && explicitReconnect === true;
      const chatId = deps.getAllowedUserId();
      const assertOwner = captureLeaderAuthority();
      const session = deps.getSessionId?.(ctx), cwd = deps.getCwd?.(ctx);
      const assertCurrent = () => {
        assertOwner();
        if (!isStarting?.() || deps.getSessionId?.(ctx) !== session || deps.getCwd?.(ctx) !== cwd)
          throw new Error("Telegram leader provisioning lost startup authority.");
      };
      const provision = async () => {
        await runWorkspaceOperation(
          {
            assertCurrent,
            operationId: `leader-provision:${deps.instanceId}`,
            operationKind: "workspace.provision-leader",
            scopes: [
              typeof chatId === "number"
                ? { kind: "chat", chatId }
                : { kind: "profile" },
            ],
          },
          () => {
            assertCurrent();
            return provisionLeaderTarget(ctx, automaticStartup, reconnect ? true : undefined, assertCurrent);
          },
        );
        assertCurrent();
      };
      return reconnect && runWithWorkspaceCapacity
        ? runWithWorkspaceCapacity(provision)
        : provision();
    });
  const defaultRegistrationPorts = createTelegramBusWorkspaceRegistrationPorts({
    ...provisionerPorts,
    getWorkspaceAdmission: deps.getWorkspaceAdmission,
  });
  const assertFollowerRegistration = deps.assertFollowerRegistration;
  const registrationPorts = deps.followerRegistrationPorts ?? (assertFollowerRegistration ? {
    ...defaultRegistrationPorts,
    provisionFollowerTarget(registration, options, authority) {
      assertFollowerRegistration();
      return defaultRegistrationPorts.provisionFollowerTarget?.(registration, options, authority);
    },
    commitFollowerRegistration(input, publish, assertCurrent) {
      assertFollowerRegistration();
      return defaultRegistrationPorts.commitFollowerRegistration?.(input, publish, assertCurrent);
    },
  } : defaultRegistrationPorts);
  const runtime = createTelegramBusLeaderRuntime({
    ...deps.runtime,
    leaderInstanceId: deps.instanceId,
    applyThreadDisplayMode,
    getThreadDisplayMode: deps.getThreadDisplayMode,
    onFollowerRegistered: scheduleDisplay,
    provisionLeaderTarget: provisionOwnLeaderTarget,
    getThreadCapability() {
      if (deps.getThreadCapability) return deps.getThreadCapability();
      const mode = deps.topicTargetStore.getBotState().threadMode;
      return mode === "enabled" ? true : mode === "disabled" ? false : undefined;
    },
    getFollowerDisplayTitle(follower) {
      const binding = deps.topicTargetStore
        .listWorkspaceBindings()
        .find(
          (binding) =>
            binding.target.chatId === follower.target?.chatId &&
            binding.target.threadId === follower.target?.threadId,
        );
      return binding?.manualThreadName ?? binding?.displayTitle ?? binding?.threadName;
    },
    onFollowerDisconnected: async (follower) => {
      const assertOwner = captureLeaderAuthority();
      const assertCurrent = () => {
        assertOwner();
        if (!isCurrentFollowerTarget(deps.runtime.followerRegistry, follower))
          throw new Error("Telegram follower disconnect target changed.");
      };
      await runProfileOperation("workspace.disconnect-follower", assertCurrent,
        () => disconnectFollower(follower, assertCurrent));
      scheduleDisplay();
    },
    renameFollowerThread(follower, threadName) {
      if (typeof threadName !== "string") throw new Error("Invalid Telegram Thread name.");
      return changeFollowerName(follower, threadName);
    },
    resetFollowerThreadName: (follower) => changeFollowerName(follower),
    publishFollowerSessionReplacement: replacementOperation("publish"),
    cancelFollowerSessionReplacement: replacementOperation("cancel"),
    settleFollowerSessionReplacement: replacementOperation("settle"),
    onFollowerConfirmedDead: async (follower, isDetached) => {
      const assertOwner = captureLeaderAuthority();
      const assertCurrent = () => {
        assertOwner();
        if (!isDetached()) throw new Error("Telegram follower cleanup lost detachment authority.");
      };
      await runProfileOperation("workspace.cleanup-dead-follower", assertCurrent,
        () => cleanupConfirmedDeadFollower(follower, assertCurrent));
      scheduleDisplay();
    },
    async onFollowerConfirmedDeadPreserved(follower, isDetached, operationId) {
      const epoch = deps.getCurrentLeaderEpoch?.();
      const profile = deps.getTelegramProfile?.();
      if (
        epoch === undefined ||
        !follower.registrationGeneration ||
        typeof follower.target?.threadId !== "number"
      )
        return false;
      const isCurrent = () =>
        isDetached() &&
        deps.getCurrentLeaderEpoch?.() === epoch &&
        deps.getTelegramProfile?.() === profile;
      if (!isCurrent()) return false;
      const settled = await runWorkspaceOperation(
        {
          operationId,
          operationKind: "workspace.preserve-dead-follower",
          assertCurrent() {
            if (!isCurrent()) throw new Error("Telegram follower preservation lost detachment authority.");
          },
          scopes: [{ kind: "profile" }],
        },
        async () => {
          if (!isCurrent()) return false;
          await deps.topicTargetStore.load();
          if (!isCurrent()) return false;
          const record = deps.topicTargetStore.getActiveByInstanceId(
            follower.instanceId,
          );
          if (
            !record ||
            (follower.profileKey &&
              record.profileKey !== follower.profileKey) ||
            record.target.chatId !== follower.target!.chatId ||
            record.target.threadId !== follower.target!.threadId
          )
            return true;
          const exactBindings = deps.topicTargetStore.listWorkspaceBindings().filter(binding =>
            areTelegramTargetsEqual(binding.target, record.target));
          const binding = exactBindings.length === 1 && exactBindings[0]!.slot === record.slot &&
            matchesTelegramBusFollowerBinding(follower, record, exactBindings[0]!) ? exactBindings[0] : undefined;
          const lastActivityMs = binding && getFollowerActivityMs(binding, follower);
          const committed = await deps.topicTargetStore.detachTargetOwner(
            record,
            () => isCurrent() && (!binding || deps.topicTargetStore.listWorkspaceBindings().some(row =>
              isDeepStrictEqual(row, binding))),
            binding && { expectedBindingKey: binding.bindingKey, lastActivityMs },
          );
          if (!committed && isCurrent()) {
            throw new Error(
              "Telegram preserved follower detachment was not committed.",
            );
          }
          return committed;
        },
      );
      if (settled && isCurrent()) scheduleDisplay();
      return settled;
    },
    ...registrationPorts,
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    getSessionGeneration: deps.getSessionGeneration,
    getTelegramProfile: deps.getTelegramProfile,
    getAllowedUserId: deps.getAllowedUserId,
    runWithWorkspaceCapacity,
    callApi: createTelegramBusLeaderApiProxy({
      call: deps.callApi,
      callMultipart: deps.callMultipart,
      downloadFile: deps.downloadFile,
      recoverStaleTargetError: deps.recoverStaleTargetError,
    }),
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  const assembled = {
    ...runtime,
    runWorkspaceOperation,
    renameLeaderThread,
    renameLeaderThreadAdmitted,
    resetLeaderThreadName,
    captureWorkspaceExternalProtection: deps.captureWorkspaceExternalProtection,
    async startPolling(ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true) {
      const stabilization = display
        ? beginStartupDisplayStabilization()
        : undefined;
      try {
        await runtime.startPolling(ctx, automaticStartup, explicitReconnect);
      } catch (error) {
        if (stabilization === startupDisplayGeneration)
          cancelStartupDisplayStabilization();
        throw error;
      }
      if (stabilization !== undefined)
        armStartupDisplayReconciliation(stabilization);
    },
    async stopPolling() {
      connectedNotices.clear();
      display?.clearUnconfirmedTitles();
      cancelStartupDisplayStabilization();
      await runtime.stopPolling();
    },
  };
  if (!display) return assembled;
  return {
    ...assembled,
    reconcileThreadDisplay,
    setThreadDisplayMode: (mode) => applyThreadDisplayMode(mode, () => true),
  };
}

export interface TelegramBusFollowerMessageOwnershipRecord {
  follower: TelegramBusFollowerView;
  chatId: number;
  messageId: number;
  target?: TelegramTarget;
}

export type TelegramBusFollowerMessageOwnershipRecorder = (
  record: TelegramBusFollowerMessageOwnershipRecord,
) => void;

export type TelegramBusFollowerRegistrationCommitter = (
  input: {
    registration: TelegramBusInstanceRegistration;
    target?: TelegramTarget;
    slot?: string;
  },
  publish: () => void,
  assertCurrent?: () => void,
) => Promise<void> | void;

export function createTelegramBusInitialWorkspaceDisplayTitleResolver(input: {
  store: Pick<Threads.TelegramTopicTargetStore, "listWorkspaceBindings">;
  getMode: () => TelegramThreadDisplayMode;
  captureLiveBindingKeys: (bindings: readonly Threads.TelegramWorkspaceThreadBinding[]) => ReadonlySet<string>;
}): NonNullable<TelegramBusFollowerTargetProvisionerDeps["resolveInitialWorkspaceDisplayTitle"]> {
  return binding => {
    const bindings = input.store.listWorkspaceBindings();
    return resolveTelegramInitialWorkspaceDisplayName({
      binding, bindings, mode: input.getMode(), liveBindingKeys: input.captureLiveBindingKeys(bindings),
    });
  };
}

export function createTelegramBusWorkspaceReaderCapabilityResolver(store: Pick<Threads.TelegramTopicTargetStore, "getWorkspaceReaderRequirements">) {
  return () => {
    const requirements = store.getWorkspaceReaderRequirements();
    return [
      ...(requirements.preDispatchRebind ? [TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND] : []),
      ...(requirements.cancelledOrphanIntent ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER] : []),
      ...(requirements.cancelledOrphanCleanup ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER] : []),
      ...(requirements.bindingEviction ? [TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER] : []),
      ...(requirements.slotJournalRetirement ? [TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT] : []),
    ];
  };
}

/** Shared registration owner: durable admission, target provisioning and publication before the registry ACK. */
export function createTelegramBusWorkspaceRegistrationPorts(
  deps: TelegramBusFollowerTargetProvisionerDeps & {
    getWorkspaceAdmission?: TelegramBusLeaderRuntimeAssemblyDeps<unknown>["getWorkspaceAdmission"];
    runWorkspaceOperation: TelegramBusWorkspaceAdmissionRunner;
  },
): Pick<TelegramBusLeaderEnvelopeHandlerDeps,
  "provisionFollowerTarget" | "commitFollowerRegistration" | "runWorkspaceAdmission"> {
  const provisionFollowerTarget = createTelegramBusFollowerTargetProvisioner(deps);
  const { runWorkspaceOperation } = deps;
  const onReleaseError = (error: unknown, operationKind: string) => {
    deps.recordRuntimeEvent("bus", error, { phase: "workspace-admission-release", operationKind });
  };
  const runWorkspaceAdmission: TelegramBusWorkspaceAdmissionRunner | undefined =
    deps.getWorkspaceAdmission
      ? (input, operation) => {
          const admission = deps.getWorkspaceAdmission?.();
          if (!admission) {
            throw new Error(
              "Telegram Workspace admission authority is unavailable.",
            );
          }
          return runWithTelegramWorkspaceAdmissionsAsync({
            ledger: admission,
            ...input,
            operation,
            onReleaseError: error => onReleaseError(error, input.operationKind),
          });
        }
      : undefined;
  return {
    provisionFollowerTarget: (registration, options, authority) =>
      runWorkspaceOperation(
        {
          operationId: `follower-provision:${registration.instanceId}:${registration.registrationGeneration}`,
          operationKind: "workspace.provision-follower",
          assertCurrent: authority?.assertPending,
          scopes: [{ kind: "profile" }],
        },
        () => provisionFollowerTarget(registration, options, authority),
      ),
    commitFollowerRegistration: (input, publish, assertCurrent) =>
      runWorkspaceOperation(
        {
          operationId: createTelegramWorkspaceAdmissionOperationId(),
          operationKind: "workspace.publish-follower-registration",
          assertCurrent,
          scopes: [{ kind: "profile" }],
        },
        async () => {
          if (!input.target) {
            publish();
            return;
          }
          await deps.topicTargetStore.load();
          const binding =
            input.registration.cwd && input.registration.sessionId
              ? deps.topicTargetStore.getWorkspaceBindingByTarget(
                  input.target,
                  input.registration.sessionId,
                )
              : undefined;
          const bindingKey =
            binding &&
            input.registration.cwd &&
            binding.cwd ===
              WorkspaceIdentity.normalizeTelegramWorkspacePath(
                input.registration.cwd,
              )
              ? binding.bindingKey
              : undefined;
          if (
            input.target.threadId !== undefined &&
            input.registration.cwd &&
            input.registration.sessionId &&
            !bindingKey
          )
            throw new Error(
              "Telegram follower Workspace binding changed before registration publication.",
            );
          return deps.topicTargetStore.commitWorkspaceRestoreRegistration(
            { target: input.target, slot: input.slot, bindingKey },
            publish, assertCurrent,
          );
        },
      ),
    runWorkspaceAdmission,
  };
}

export interface TelegramBusLeaderRuntimeDeps<TContext> extends Omit<
  TelegramBusLeaderEnvelopeHandlerDeps,
  "runFollowerMutation"
> {
  socketPath: TelegramBusSocketPathSource;
  commitEndpointPublication?: (commit: () => void) => boolean | Promise<boolean>;
  /** Worker epoch and readiness gate, also applied to previously recorded replies. */
  canServe?: () => boolean;
  drainRequestsOnStop?: boolean;
  startPolling: (ctx: TContext) => void | Promise<void>;
  stopPolling: () => void | Promise<void>;
  provisionLeaderTarget?: (ctx: TContext, automaticStartup: TelegramAutomaticStartup | undefined, explicitReconnect: true | undefined, isStarting: () => boolean) => Promise<void> | void;
  followerPruneIntervalMs?: number;
  /** Leader housekeeping after each current prune pass; throttling is the callee's concern. */
  afterFollowerPrune?: () => void;
  followerStaleAfterMs?: number;
  isFollowerProcessAlive?: (pid: number) => boolean;
  shouldCleanupConfirmedDeadFollower?: () => Promise<boolean> | boolean;
  onFollowerConfirmedDead?: (
    follower: TelegramBusFollowerView,
    isDetached: () => boolean,
  ) => Promise<void> | void;
  /** True settles this observation; false needs fresh proof before another attempt. */
  onFollowerConfirmedDeadPreserved?: (
    follower: TelegramBusFollowerView,
    isDetached: () => boolean,
    operationId: string,
  ) => Promise<boolean> | boolean;
}

export function createTelegramBusInstanceLifecycleAnnouncement(input: {
  target: TelegramTarget & { threadId: number };
  threadName?: string;
  slot?: string;
  state: "connected";
}): TelegramBusFollowerLifecycleAnnouncement {
  return {
    target: { ...input.target },
    text: `<b>📡 Instance <i>${formatTelegramBusInstanceLabel(input)}</i> ${input.state}.</b>`,
    parseMode: "HTML",
  };
}

const sendConnectedNotice = (
  callApi: TelegramBusFollowerTargetProvisionerDeps["callApi"],
  notice: TelegramBusFollowerLifecycleAnnouncement,
  options?: TelegramApiCallOptions,
) => callApi<{ message_id?: number }>("sendMessage", {
  chat_id: notice.target.chatId, message_thread_id: notice.target.threadId,
  text: notice.text, parse_mode: notice.parseMode,
}, options);

function isDeferrableTelegramVisibilityNoticeRateLimit(error: unknown): boolean {
  if (!isRetryableTelegramApiError(error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number" || status !== 429) return false;
  const retryAfterMs = getTelegramApiRetryAfterMs(error);
  return retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0;
}

class TelegramConnectedNoticeDeferredError extends Error {
  constructor() {
    super("Telegram connected notice is deferred for this target.");
    this.name = "TelegramConnectedNoticeDeferredError";
  }
}

export function createTelegramConnectedNoticeRuntime(deps: Pick<TelegramBusLeaderRuntimeAssemblyDeps<unknown>,
  "topicTargetStore" | "callApi" | "recordRuntimeEvent" | "getCurrentLeaderEpoch" | "getTelegramProfile" | "getAllowedUserId"> & {
    followerRegistry?: TelegramBusFollowerRegistry;
  }) {
  const store = deps.topicTargetStore;
  let lifecycleGeneration = 0;
  const entries = new Map<string, {
    notice: TelegramBusFollowerLifecycleAnnouncement;
    bindingKey: string;
    isCurrent: () => boolean;
    messageId?: number;
    tail?: Promise<void>;
  }>();
  type DeferredNotice = {
    key: string;
    instanceId: string;
    notice: TelegramBusFollowerLifecycleAnnouncement;
    bindingKey?: string;
    profileKey?: string;
    slot?: string;
    registrationGeneration?: string;
    target: TelegramTarget & { threadId: number };
    leaderEpoch?: number | string;
    telegramProfile?: string;
    allowedUserId: number;
    lifecycleGeneration: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  const deferredNotices = new Map<string, DeferredNotice>();
  const deferredKey = (target: TelegramTarget) =>
    `${deps.getTelegramProfile?.() ?? ""}:${target.chatId}:${target.threadId ?? ""}`;
  const authorityCurrent = (authority: {
    leaderEpoch?: number | string;
    telegramProfile?: string;
    allowedUserId: number;
  }) =>
    (!deps.getCurrentLeaderEpoch || deps.getCurrentLeaderEpoch() === authority.leaderEpoch) &&
    deps.getTelegramProfile?.() === authority.telegramProfile &&
    deps.getAllowedUserId() === authority.allowedUserId;
  const deferredAuthorityCurrent = (deferred: {
    instanceId: string;
    target: TelegramTarget & { threadId: number };
    registrationGeneration?: string;
    profileKey?: string;
    slot?: string;
    bindingKey?: string;
    leaderEpoch?: number | string;
    telegramProfile?: string;
    allowedUserId: number;
    lifecycleGeneration: number;
  }): boolean => {
    if (deferred.lifecycleGeneration !== lifecycleGeneration) return false;
    if (!authorityCurrent(deferred) || deps.getAllowedUserId() !== deferred.target.chatId)
      return false;
    if (!deferred.registrationGeneration) return false;
    const registry = deps.followerRegistry;
    const follower = registry?.get(deferred.instanceId);
    if (!follower ||
        follower.registrationGeneration !== deferred.registrationGeneration ||
        !follower.target ||
        !areTelegramTargetsEqual(follower.target, deferred.target)) return false;
    if (deferred.profileKey !== undefined && follower.profileKey !== deferred.profileKey)
      return false;
    if (deferred.slot !== undefined && follower.slot !== deferred.slot) return false;
    const owner = store.getActiveByInstanceId(deferred.instanceId);
    if (!owner || owner.status !== "active" ||
        !areTelegramTargetsEqual(owner.target, deferred.target)) return false;
    if (deferred.profileKey !== undefined && owner.profileKey !== deferred.profileKey)
      return false;
    if (deferred.slot !== undefined && owner.slot !== deferred.slot) return false;
    if (deferred.bindingKey !== undefined &&
        store.getWorkspaceBindingByTarget(deferred.target)?.bindingKey !== deferred.bindingKey)
      return false;
    return true;
  };
  const currentNotice = (instanceId: string) => {
    const entry = entries.get(instanceId);
    if (!entry?.isCurrent()) return;
    const { target } = entry.notice;
    const owner = store.getActiveByInstanceId(instanceId);
    const binding = store.getWorkspaceBindingByTarget(target);
    if (!owner || !areTelegramTargetsEqual(owner.target, target) || binding?.bindingKey !== entry.bindingKey)
      return;
    return { entry, binding };
  };
  const title = (binding: Threads.TelegramWorkspaceThreadBinding) =>
    binding.manualThreadName ?? binding.displayTitle;
  const refresh = (instanceId: string): void => {
    const entry = entries.get(instanceId);
    const messageId = entry?.messageId;
    if (!entry || messageId === undefined) return;
    // Serialize updates to one notice and resolve the title only at issuance.
    entry.tail = (entry.tail ?? Promise.resolve()).then(async () => {
      const current = currentNotice(instanceId);
      if (current?.entry !== entry) return;
      const threadName = title(current.binding);
      if (!threadName) return;
      const { target } = entry.notice;
      const notice = createTelegramBusInstanceLifecycleAnnouncement({ target, threadName, state: "connected" });
      if (entry.notice.text === notice.text) return;
      const assertAuthority = () => {
        const latest = currentNotice(instanceId);
        if (latest?.entry !== entry || title(latest.binding) !== threadName)
          throw new Error("Telegram connected notice lost its Thread name authority.");
      };
      await deps.callApi("editMessageText", {
        chat_id: target.chatId, message_id: messageId, text: notice.text, parse_mode: notice.parseMode,
      }, { assertAuthority });
      entry.notice = notice;
    }).catch(error => {
      try { deps.recordRuntimeEvent("telegram", error, { phase: "connected-notice-rename" }); }
      catch { /* The notice cannot affect the rename outcome. */ }
    });
  };
  const sameRegistration = (a: DeferredNotice, b: DeferredNotice): boolean =>
    a.instanceId === b.instanceId && a.registrationGeneration === b.registrationGeneration &&
    a.profileKey === b.profileKey && a.slot === b.slot && a.bindingKey === b.bindingKey;
  const wakeDeferred = async (entry: DeferredNotice, canDeferSuccessor: boolean): Promise<void> => {
    if (deferredNotices.get(entry.key) !== entry) return;
    entry.timer = undefined;
    const snapshot = { ...entry, notice: { ...entry.notice, target: { ...entry.target } },
      target: { ...entry.target } };
    const remove = () => {
      if (deferredNotices.get(entry.key) === entry) deferredNotices.delete(entry.key);
    };
    if (!deferredAuthorityCurrent(snapshot)) {
      remove();
      try {
        deps.recordRuntimeEvent("bus", "Telegram deferred connected notice became stale.", {
          phase: "connected-notice-deferred-stale",
          instanceId: snapshot.instanceId,
          chatId: snapshot.target.chatId,
          threadId: snapshot.target.threadId,
        });
      } catch { /* Stale wake refusal cannot affect unrelated work. */ }
      return;
    }
    const snapshotCurrent = () => deferredNotices.get(entry.key) === entry &&
      sameRegistration(snapshot, entry) && deferredAuthorityCurrent(snapshot);
    const binding = store.getWorkspaceBindingByTarget(snapshot.target);
    const notice = binding?.manualThreadName
      ? createTelegramBusInstanceLifecycleAnnouncement({
          target: snapshot.target, threadName: binding.manualThreadName, state: "connected",
        })
      : snapshot.notice;
    try {
      const result = await sendConnectedNotice(deps.callApi, notice, {
        maxAttempts: 1,
        retryRateLimit: false,
        assertAuthority: () => {
          if (!snapshotCurrent())
            throw new Error("Telegram deferred connected notice lost its registration authority.");
        },
      });
      if (!snapshotCurrent()) return;
      if (binding && Number.isSafeInteger(result?.message_id) && result.message_id! > 0) {
        const entryNotice = binding.manualThreadName ? notice : snapshot.notice;
        const recorded = {
          notice: entryNotice,
          bindingKey: binding.bindingKey,
          isCurrent: () => snapshot.lifecycleGeneration === lifecycleGeneration &&
            authorityCurrent(snapshot) &&
            deps.followerRegistry?.get(snapshot.instanceId)?.registrationGeneration ===
              snapshot.registrationGeneration,
          messageId: result.message_id,
        };
        entries.delete(snapshot.instanceId);
        entries.set(snapshot.instanceId, recorded);
        if (entries.size > 64) entries.delete(entries.keys().next().value!);
        refresh(snapshot.instanceId);
      }
    } catch (error) {
      try {
        deps.recordRuntimeEvent("telegram", error, {
          phase: "connected-notice-deferred",
          instanceId: snapshot.instanceId,
          chatId: snapshot.target.chatId,
          threadId: snapshot.target.threadId,
        });
      } catch { /* The deferred notice cannot affect unrelated work. */ }
      // A stale issued request can still prove Telegram rejected the send. Its
      // retry window applies to the target, but only the successor may send.
      const outcome = error instanceof TelegramApiAuthorityError && error.requestIssued ? error.cause : error;
      if (canDeferSuccessor && deferredNotices.get(entry.key) === entry &&
          authorityCurrent(entry) && !sameRegistration(snapshot, entry) &&
          isDeferrableTelegramVisibilityNoticeRateLimit(outcome)) {
        scheduleWake(entry, getTelegramApiRetryAfterMs(outcome), false);
      }
    } finally {
      if (entry.timer === undefined) remove();
    }
  };
  const scheduleWake = (entry: DeferredNotice, delayMs: number | undefined, canDeferSuccessor: boolean) => {
    if (delayMs === undefined || !Number.isFinite(delayMs) || delayMs <= 0 || delayMs > 2_147_483_647) return;
    deferredNotices.set(entry.key, entry);
    entry.timer = setTimeout(() => { void wakeDeferred(entry, canDeferSuccessor); }, Math.ceil(delayMs));
    entry.timer.unref?.();
  };
  return {
    async publish(instanceId: string, notice: TelegramBusFollowerLifecycleAnnouncement, options?: TelegramApiCallOptions): Promise<void> {
      const { target } = notice;
      const pending = deferredNotices.get(deferredKey(target));
      if (pending && pending.lifecycleGeneration === lifecycleGeneration)
        throw new TelegramConnectedNoticeDeferredError();
      const binding = store.getWorkspaceBindingByTarget(target);
      const epoch = deps.getCurrentLeaderEpoch?.(), profile = deps.getTelegramProfile?.(), user = deps.getAllowedUserId();
      const entry = binding && user === target.chatId ? {
        notice,
        bindingKey: binding.bindingKey,
        isCurrent: () => deps.getCurrentLeaderEpoch?.() === epoch &&
          deps.getTelegramProfile?.() === profile && deps.getAllowedUserId() === user,
        messageId: undefined as number | undefined,
      } : undefined;
      if (entry) {
        if (binding?.manualThreadName) entry.notice = createTelegramBusInstanceLifecycleAnnouncement({
          target, threadName: binding.manualThreadName, state: "connected",
        });
        entries.delete(instanceId);
        entries.set(instanceId, entry);
        if (entries.size > 64) entries.delete(entries.keys().next().value!);
      }
      try {
        const result = await sendConnectedNotice(deps.callApi, entry?.notice ?? notice, options);
        if (entry && Number.isSafeInteger(result?.message_id) && result.message_id! > 0) {
          entry.messageId = result.message_id;
          if (entries.get(instanceId) === entry) refresh(instanceId);
        }
      } finally {
        if (entry && !entry.messageId && entries.get(instanceId) === entry) entries.delete(instanceId);
      }
    },
    defer(input: TelegramConnectedNoticeDeferralInput): void {
      const target = { ...input.notice.target };
      const allowedUserId = deps.getAllowedUserId();
      if (typeof allowedUserId !== "number" || allowedUserId !== target.chatId) return;
      const leaderEpoch = deps.getCurrentLeaderEpoch?.();
      if (deps.getCurrentLeaderEpoch && leaderEpoch === undefined) return;
      const telegramProfile = deps.getTelegramProfile?.();
      const key = deferredKey(target);
      const bindingKey = input.bindingKey ?? store.getWorkspaceBindingByTarget(target)?.bindingKey;
      const existing = deferredNotices.get(key);
      const sameDeferralAuthority = !!existing &&
        existing.lifecycleGeneration === lifecycleGeneration &&
        existing.leaderEpoch === leaderEpoch &&
        existing.telegramProfile === telegramProfile &&
        existing.allowedUserId === allowedUserId;
      if (existing && sameDeferralAuthority) {
        // Keep both a scheduled cooldown and an issued wake reserved for the
        // target. A successor replaces only the candidate for the next wake.
        existing.instanceId = input.instanceId;
        existing.notice = { ...input.notice, target };
        existing.registrationGeneration = input.registrationGeneration;
        existing.profileKey = input.profileKey;
        existing.slot = input.slot;
        if (bindingKey !== undefined) existing.bindingKey = bindingKey;
        return;
      }
      if (existing) {
        if (existing.timer) clearTimeout(existing.timer);
        deferredNotices.delete(key);
      }
      scheduleWake({
        key,
        instanceId: input.instanceId,
        notice: { ...input.notice, target },
        bindingKey,
        profileKey: input.profileKey,
        slot: input.slot,
        registrationGeneration: input.registrationGeneration,
        target,
        leaderEpoch,
        telegramProfile,
        allowedUserId,
        lifecycleGeneration,
      }, input.retryAfterMs, true);
    },
    isDeferred(target: TelegramTarget): boolean {
      const pending = deferredNotices.get(deferredKey(target));
      return !!pending && pending.lifecycleGeneration === lifecycleGeneration;
    },
    refresh,
    clear: () => {
      lifecycleGeneration += 1;
      for (const deferred of deferredNotices.values())
        if (deferred.timer) clearTimeout(deferred.timer);
      deferredNotices.clear();
      entries.clear();
    },
  };
}

const TELEGRAM_BUS_SLOW_FOLLOWER_REGISTRATION_MS = 1000;

function scheduleTelegramBusLeaderBackgroundTask(
  task: () => Promise<void>,
  onError: (error: unknown) => void,
): void {
  const timer = setTimeout(() => {
    void task().catch((error) => {
      try {
        onError(error);
      } catch {
        // Background diagnostics cannot create an unhandled timer rejection.
      }
    });
  }, 0);
  timer.unref?.();
}

function recordSlowTelegramBusFollowerRegistrationStep(
  deps: Pick<TelegramBusFollowerTargetProvisionerDeps, "recordRuntimeEvent">,
  input: {
    phase: string;
    elapsedMs: number;
    instanceId: string;
    target?: TelegramTarget;
    reused?: boolean;
  },
): void {
  if (input.elapsedMs < TELEGRAM_BUS_SLOW_FOLLOWER_REGISTRATION_MS) return;
  deps.recordRuntimeEvent(
    "bus",
    `Telegram bus follower registration step was slow (${input.elapsedMs}ms).`,
    {
      phase: input.phase,
      elapsedMs: input.elapsedMs,
      instanceId: input.instanceId,
      reused: input.reused,
      chatId: input.target?.chatId,
      threadId: input.target?.threadId,
    },
  );
}

/** Exact-session recovery is role-independent. Only explicit follower provisioning may adopt a neighbour. */
function findDeadWorkspacePredecessor(
  deps: Pick<TelegramBusFollowerTargetProvisionerDeps, "topicTargetStore" | "getLiveFollowers" | "isFollowerProcessAlive">,
  registration: Pick<TelegramBusInstanceRegistration, "cwd" | "sessionId" | "previousInstanceId" | "target">,
  requireSameSession: boolean,
): Threads.TelegramTopicTargetRecord | undefined {
  const { cwd, sessionId, previousInstanceId, target } = registration;
  const { topicTargetStore: store, getLiveFollowers, isFollowerProcessAlive } = deps;
  if (!cwd || !sessionId || previousInstanceId || !getLiveFollowers || !isFollowerProcessAlive) return;
  const identity = Threads.createTelegramWorkspaceBindingIdentity(cwd, 0, sessionId);
  if (!identity?.sessionId) return;

  const bindings = store.listWorkspaceBindings().filter(b => b.cwd === identity.cwd && b.sessionId);
  const exact = bindings.filter(b => b.sessionId === identity.sessionId);
  // Even a detached binding with no owner record rules out borrowing from a neighbour.
  const candidates = exact.length || requireSameSession ? exact : bindings;
  if (!candidates.length) return;
  const records = store.list(), peers = getLiveFollowers();
  // A peer row can outlive its process until the leader prunes it. Treat it as live only while
  // its pid is not confirmed dead, so a same-session restart can still inherit its Thread.
  // Missing or unverifiable pid evidence stays live.
  const peerExited = (peer: { pid?: number }): boolean => {
    const pid = peer.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      return isFollowerProcessAlive(pid) === false;
    } catch {
      return false;
    }
  };
  const reclaimable = candidates.flatMap(binding => {
    if (target && !areTelegramTargetsEqual(target, binding.target)) return [];
    const owners = records.filter(record => ThreadReconciler.isCurrentThreadRecord(record) && areTelegramTargetsEqual(record.target, binding.target));
    if (owners.length !== 1) return [];
    const record = owners[0]!;
    if (record.status !== "active" || !(record.owner?.kind === "manual-follower" ||
        (record.owner?.kind === "leader" && binding.sessionId === identity.sessionId))) return [];
    if (peers.some(peer => (peer.instanceId === record.instanceId ||
      (peer.target && areTelegramTargetsEqual(peer.target, binding.target))) && !peerExited(peer))) return [];
    const pid = Number(/^([1-9][0-9]*):[0-9]+$/.exec(record.instanceId ?? "")?.[1]);
    if (!Number.isSafeInteger(pid)) return [];
    try {
      return isFollowerProcessAlive(pid) === false ? [{ binding, record }] : [];
    } catch {
      return [];
    }
  });
  if (reclaimable.length !== 1) return;
  const { binding, record } = reclaimable[0]!;
  if (binding.sessionId === identity.sessionId) return record;
  if (binding.sessionId && store.adoptWorkspaceThreadBindingForSession(
    binding.cwd, binding.sessionId, identity.sessionId, binding.target,
  )) return record;
}

export function createTelegramBusFollowerTargetProvisioner(
  deps: TelegramBusFollowerTargetProvisionerDeps,
): (
  registration: TelegramBusInstanceRegistration,
  options?: {
    existingWorkspaceBindingOnly?: boolean;
    recoverConnection?: boolean;
    explicitReconnect?: boolean;
  },
  authority?: FollowerProvisionAuthority,
) => Promise<
  (TelegramTarget & { slot?: string; threadName?: string }) | undefined
> {
  const getNowMs = deps.getNowMs ?? Date.now;
  const announce: TelegramConnectedNoticePublisher = deps.publishConnectedNotice ??
    ((_instance, notice, options) => sendConnectedNotice(deps.callApi, notice, options).then(() => undefined));
  const pendingRegistrations = new Map<
    string,
    Promise<
      (TelegramTarget & { slot?: string; threadName?: string }) | undefined
    >
  >();
  return async (registration, options, authority) => {
    const epochAtStart = deps.getCurrentLeaderEpoch?.();
    if (options?.existingWorkspaceBindingOnly && !registration.cwd) {
      return undefined;
    }
    const explicitReconnect =
      options?.existingWorkspaceBindingOnly !== true &&
      (options?.recoverConnection === true || options?.explicitReconnect === true);
    const registrationStartedAtMs = Date.now();
    const chatId = deps.getAllowedUserId();
    if (typeof chatId !== "number") return options?.existingWorkspaceBindingOnly ? undefined : registration.target;
    await deps.topicTargetStore.load();
    authority?.assertPending();
    if (options?.recoverConnection && !options.existingWorkspaceBindingOnly) {
      const epoch = deps.getCurrentLeaderEpoch?.();
      await Threads.resetTelegramConnectionProvisioning({
        store: deps.topicTargetStore, owner: "manual-follower", instanceId: registration.instanceId,
        profileKey: registration.profileKey ?? `manual:${registration.instanceId}`,
        isCurrent: () => !deps.getCurrentLeaderEpoch ||
          (epoch !== undefined && deps.getCurrentLeaderEpoch() === epoch),
        recordEvent: deps.recordRuntimeEvent,
      });
    }
    const restoredPredecessor = findDeadWorkspacePredecessor(deps, registration, !!options?.existingWorkspaceBindingOnly);
    let capacityUnavailable = false;
    const workspaceIdentity = registration.cwd
      ? deps.topicTargetStore.claimWorkspaceIdentity(
          registration.cwd,
          registration.instanceId,
          registration.previousInstanceId ?? restoredPredecessor?.instanceId,
          {
            existingBindingOnly: options?.existingWorkspaceBindingOnly === true,
            sessionId: registration.sessionId,
            sessionHandoff: registration.previousInstanceId !== undefined,
            provisionProfileKey: registration.profileKey ?? `manual:${registration.instanceId}`,
            ...(explicitReconnect ? { explicitReconnect: true } : {}),
            onCapacityUnavailable() {
              capacityUnavailable = true;
            },
          },
        )
      : undefined;
    if (registration.cwd && !workspaceIdentity) {
      if (options?.existingWorkspaceBindingOnly) return undefined;
      if (capacityUnavailable) {
        throw new TelegramWorkspaceSlotUnavailableError();
      }
      throw new Error("Telegram Workspace identity is already claimed.");
    }
    const workspaceBinding = workspaceIdentity
      ? deps.topicTargetStore.getWorkspaceBinding(
          workspaceIdentity.cwd,
          workspaceIdentity.instanceSlot,
          workspaceIdentity.sessionId,
        )
      : undefined;
    const provision = Threads.createTelegramTopicTargetProvisioner({
      topicChatId: chatId,
      store: deps.topicTargetStore,
      getNowMs,
      getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
      callApi: deps.callApi,
      // Manual follower registration should create a visible fresh topic unless
      // the same profile key already has a known live/reusable binding. Do not
      // silently claim old offline/failed tabs: they may be closed/deleted in
      // Telegram and therefore invisible to the operator.
      claimPendingTargets: false,
      resolveInitialWorkspaceDisplayTitle:
        deps.resolveInitialWorkspaceDisplayTitle,
    });
    const recordsBeforeProvision = deps.topicTargetStore.list();
    const followerProfileKey =
      registration.profileKey ?? `manual:${registration.instanceId}`;
    const requestedTarget = registration.target ?? workspaceBinding?.target;
    const reconnectRecord = recordsBeforeProvision.find((record) => {
      const matchesRequestedTarget =
        !requestedTarget ||
        (record.target.chatId === requestedTarget.chatId &&
          record.target.threadId === requestedTarget.threadId);
      const matchesCurrentIdentity =
        record.instanceId === registration.instanceId ||
        record.profileKey === followerProfileKey;
      const matchesSessionHandoff =
        !!requestedTarget &&
        !!registration.previousInstanceId &&
        record.instanceId === registration.previousInstanceId &&
        matchesRequestedTarget;
      const matchesWorkspaceRecovery =
        !!workspaceBinding &&
        record.status === "probe-required" &&
        matchesRequestedTarget;
      if (restoredPredecessor && record.instanceId === restoredPredecessor.instanceId &&
          areTelegramTargetsEqual(record.target, restoredPredecessor.target) && matchesRequestedTarget) return true;
      return record.owner?.kind === "manual-follower" &&
        ((matchesCurrentIdentity && matchesRequestedTarget) || matchesSessionHandoff || matchesWorkspaceRecovery);
    });
    const followerOwner =
      Threads.getTelegramThreadOwnerFromProfileKey(followerProfileKey);
    const recoverableTarget =
      !reconnectRecord &&
      requestedTarget?.chatId === chatId &&
      requestedTarget.threadId !== undefined &&
      !recordsBeforeProvision.some(
        (record) =>
          record.target.chatId === requestedTarget.chatId &&
          record.target.threadId === requestedTarget.threadId,
      )
        ? requestedTarget
        : undefined;
    const recoveryHint = recoverableTarget
      ? deps.topicTargetStore.getFollowerRecoveryHintByTarget?.(
          recoverableTarget,
        )
      : undefined;
    const registrationKey =
      workspaceIdentity?.bindingKey ||
      followerProfileKey ||
      registration.instanceId;
    const pendingRegistration = pendingRegistrations.get(registrationKey);
    if (pendingRegistration) return pendingRegistration;
    const provisionTarget = async () => {
      deps.onProvisioningStart?.();
      try {
        return await provision({
          instanceId: registration.instanceId,
          owner:
            followerOwner.kind === "manual-follower"
              ? followerOwner
              : {
                  kind: "manual-follower",
                  instanceId: registration.instanceId,
                },
          profileKey: followerProfileKey,
          threadName: workspaceBinding?.threadName ?? registration.threadName,
          preferredSlot:
            workspaceIdentity?.slot ??
            workspaceBinding?.slot ??
            registration.slot,
          ...(workspaceIdentity
            ? {
                workspaceBindingKey: workspaceIdentity.bindingKey,
                workspaceCwd: workspaceIdentity.cwd,
              }
            : {}),
        });
      } finally {
        deps.onProvisioningEnd?.();
      }
    };
    const recoverRequestedTarget = async () => {
      const nowMs = getNowMs();
      const carriedThreadName =
        workspaceBinding?.threadName ?? registration.threadName;
      const requestedThreadName =
        carriedThreadName &&
        ThreadNaming.isTelegramTopicThreadNameValidForSlot(
          carriedThreadName,
          registration.slot,
        )
          ? carriedThreadName
          : recoveryHint?.threadName &&
              ThreadNaming.isTelegramTopicThreadNameValidForSlot(
                recoveryHint.threadName,
                recoveryHint.slot,
              )
            ? recoveryHint.threadName
            : undefined;
      const requestedSlot =
        workspaceIdentity?.slot ??
        workspaceBinding?.slot ??
        registration.slot ??
        recoveryHint?.slot;
      const recoveredSlot = deps.topicTargetStore.allocateSlot(
        followerProfileKey,
        requestedSlot,
        workspaceIdentity?.bindingKey,
      );
      if (!recoveredSlot) {
        throw new TelegramWorkspaceSlotUnavailableError();
      }
      const recoveredRecord: Threads.TelegramTopicTargetRecord = {
        profileKey: followerProfileKey,
        owner:
          followerOwner.kind === "manual-follower"
            ? followerOwner
            : {
                kind: "manual-follower",
                instanceId: registration.instanceId,
              },
        target: {
          chatId: recoverableTarget!.chatId,
          threadId: recoverableTarget!.threadId!,
        },
        status: "active",
        createdAtMs: registration.connectedAtMs || nowMs,
        updatedAtMs: nowMs,
        instanceId: registration.instanceId,
        ...(requestedThreadName ? { threadName: requestedThreadName } : {}),
        slot: recoveredSlot,
        lastSyncObservedAtMs: nowMs,
        lastReconcileAction: "follower-live-target-recovery",
      };
      return {
        target: recoveredRecord.target,
        reused: true,
        record: recoveredRecord,
      };
    };
    const runRegistration = async (): Promise<
      (TelegramTarget & { slot?: string; threadName?: string }) | undefined
    > => {
      if (options?.existingWorkspaceBindingOnly && registration.sessionId &&
          (!workspaceBinding || workspaceBinding.target.chatId !== chatId ||
           !requestedTarget || !areTelegramTargetsEqual(requestedTarget, workspaceBinding.target))) return;
      if (requestedTarget) {
        const waiting = deps.topicTargetStore.assertWorkspaceRestoreRegistration({
          target: requestedTarget,
          bindingKey: workspaceIdentity?.bindingKey,
          slot:
            workspaceIdentity?.slot ??
            workspaceBinding?.slot ??
            registration.slot,
        }, authority?.assertPending);
        if (waiting) {
          await waiting;
          authority?.assertPending();
        }
      }
      const recoveryTarget = reconnectRecord?.target ?? recoverableTarget;
      if (recoveryTarget) {
        Threads.assertTelegramPendingTopicRecoveryAllowed(
          deps.topicTargetStore,
          recoveryTarget,
        );
      }
      const pendingTargetRecovery =
        recoverableTarget &&
        deps.topicTargetStore
          .listPendingProvisions()
          .some(
            (entry) =>
              entry.target?.chatId === recoverableTarget.chatId &&
              entry.target?.threadId === recoverableTarget.threadId &&
              (entry.instanceId === registration.instanceId ||
                entry.profileKey === followerProfileKey),
          );
      let result: Threads.TelegramTopicTargetProvisionResult = reconnectRecord
        ? {
            target: reconnectRecord.target,
            reused: true,
            record: reconnectRecord,
          }
        : recoverableTarget && !pendingTargetRecovery
          ? await recoverRequestedTarget()
          : await provisionTarget();
      const alignResultWithWorkspaceSlot = (): void => {
        if (!workspaceIdentity || result.record.slot === workspaceIdentity.slot)
          return;
        deps.recordRuntimeEvent(
          "bus",
          "Telegram follower record slot reconciled to its Workspace claim",
          {
            phase: "follower-register-slot-reconcile",
            instanceId: registration.instanceId,
            chatId: result.target.chatId,
            threadId: result.target.threadId,
            previousSlot: result.record.slot,
            slot: workspaceIdentity.slot,
          },
        );
        result = {
          ...result,
          record: { ...result.record, slot: workspaceIdentity.slot },
        };
      };
      alignResultWithWorkspaceSlot();
      const assertRestoreRegistration = () =>
        deps.topicTargetStore.assertWorkspaceRestoreRegistration({
          target: result.target,
          slot: result.record.slot,
          bindingKey: workspaceIdentity?.bindingKey,
        }, authority?.assertPending);
      const initialCheck = assertRestoreRegistration();
      if (initialCheck) {
        await initialCheck;
        authority?.assertPending();
      }
      const crossSessionReuse =
        !!reconnectRecord &&
        reconnectRecord.instanceId !== registration.instanceId;
      const pendingConnectedNoticeDeferral =
        deps.isConnectedNoticeDeferred?.(result.target) === true;
      if (reconnectRecord && !crossSessionReuse) {
        const nowMs = getNowMs();
        const refreshedRecord = deps.topicTargetStore.upsert({
          ...result.record,
          instanceId: registration.instanceId,
          updatedAtMs: nowMs,
          // A pending deferred notice still has no fresh visibility proof.
          ...(pendingConnectedNoticeDeferral
            ? {}
            : { lastSyncObservedAtMs: nowMs }),
          lastReconcileAction: "follower-register-reuse",
        });
        await deps.topicTargetStore.persist();
        result = {
          target: refreshedRecord.target,
          reused: true,
          record: refreshedRecord,
        };
      }
      const probeRequiredRecord = reconnectRecord?.status === "probe-required";
      // Pi /new or /fork inside one live process keeps its Thread; that process already proves the tab.
      const sameProcessSessionHandoff =
        crossSessionReuse &&
        reconnectRecord?.status === "active" &&
        registration.previousInstanceId === reconnectRecord.instanceId &&
        recoverableTarget === undefined &&
        Threads.isSameTelegramProcessInstance(
          reconnectRecord.instanceId,
          registration.instanceId,
        );
      const requiresVisibilityProbe =
        (crossSessionReuse && !sameProcessSessionHandoff) ||
        probeRequiredRecord ||
        recoverableTarget !== undefined;
      const isConfirmedRetainedActiveCrossSessionBinding = (): boolean => {
        if (!reconnectRecord || !crossSessionReuse) return false;
        if (reconnectRecord.status !== "active" || probeRequiredRecord) return false;
        if (recoverableTarget !== undefined) return false;
        if (!reconnectRecord.instanceId || reconnectRecord.instanceId === registration.instanceId)
          return false;
        if (reconnectRecord.profileKey !== followerProfileKey) return false;
        if (reconnectRecord.owner?.kind !== "manual-follower" ||
            followerOwner.kind !== "manual-follower" ||
            !isDeepStrictEqual(reconnectRecord.owner, followerOwner)) return false;
        if (!requestedTarget || !areTelegramTargetsEqual(reconnectRecord.target, requestedTarget))
          return false;
        if (!reconnectRecord.slot) return false;
        const expectedSlots = [
          registration.slot,
          workspaceIdentity?.slot,
          workspaceBinding?.slot,
        ].filter((slot): slot is string => slot !== undefined);
        return expectedSlots.length > 0 &&
          expectedSlots.every((slot) => slot === reconnectRecord.slot);
      };
      let visibilityNoticeDeferred = false;
      const completeDeferredVisibilityNotice = async (options: {
        retryAfterMs?: number;
        notice?: TelegramBusFollowerLifecycleAnnouncement;
        bindingKey?: string;
      } = {}): Promise<void> => {
        if (!visibilityNoticeDeferred) {
          // Transfer only identity for the confirmed retained binding. The deferred
          // notice grants no visibility observation, timestamp or success claim.
          const deferredRecord = deps.topicTargetStore.upsert({
            ...result.record,
            profileKey: followerProfileKey,
            owner: followerOwner,
            instanceId: registration.instanceId,
          });
          await deps.topicTargetStore.persist();
          result = {
            target: deferredRecord.target,
            reused: true,
            record: deferredRecord,
          };
          visibilityNoticeDeferred = true;
        }
        const notice = options.notice ?? connectedAnnouncement;
        if (!notice) return;
        deps.deferConnectedNotice?.({
          instanceId: registration.instanceId,
          notice,
          registrationGeneration: registration.registrationGeneration,
          profileKey: followerProfileKey,
          slot: result.record.slot,
          ...(options.bindingKey !== undefined
            ? { bindingKey: options.bindingKey }
            : {}),
          ...(options.retryAfterMs !== undefined
            ? { retryAfterMs: options.retryAfterMs }
            : {}),
        });
        connectedAnnouncement = undefined;
      };
      const transferSessionHandoffRecord = async (): Promise<void> => {
        const nowMs = getNowMs();
        const transferredRecord = deps.topicTargetStore.upsert({
          ...result.record,
          profileKey: followerProfileKey,
          owner:
            followerOwner.kind === "manual-follower"
              ? followerOwner
              : {
                  kind: "manual-follower",
                  instanceId: registration.instanceId,
                },
          instanceId: registration.instanceId,
          updatedAtMs: nowMs,
          lastSyncObservedAtMs: nowMs,
          lastReconcileAction: "follower-session-handoff",
        });
        await deps.topicTargetStore.persist();
        result = {
          target: transferredRecord.target,
          reused: true,
          record: transferredRecord,
        };
      };
      if (sameProcessSessionHandoff) {
        const handoffCheck = assertRestoreRegistration();
        if (handoffCheck) {
          await handoffCheck;
          authority?.assertPending();
        }
        await transferSessionHandoffRecord();
      }
      // A session handoff still owns the predecessor session's binding until the Workspace commit re-keys it.
      const retainedDisplayBinding =
        deps.topicTargetStore.getWorkspaceBindingByTarget(result.target, registration.sessionId) ??
        deps.topicTargetStore.getWorkspaceBindingByTarget(result.target);
      let connectedAnnouncement =
        !result.reused || requiresVisibilityProbe
          ? createTelegramBusInstanceLifecycleAnnouncement({
              target: result.target,
              threadName:
                result.displayTitle ??
                (retainedDisplayBinding?.cwd === workspaceIdentity?.cwd ? retainedDisplayBinding?.displayTitle : undefined) ??
                result.record.threadName,
              slot: result.record.slot,
              state: "connected",
            })
          : undefined;
      if (requiresVisibilityProbe && connectedAnnouncement) {
        if (isConfirmedRetainedActiveCrossSessionBinding() &&
            deps.isConnectedNoticeDeferred?.(result.target)) {
          await completeDeferredVisibilityNotice({
            bindingKey: workspaceIdentity?.bindingKey,
          });
        } else try {
          const beforeNotice = assertRestoreRegistration();
          if (beforeNotice) {
            await beforeNotice;
            authority?.assertPending();
          }
          // Typing is presence, not evidence that a retained Thread still accepts messages.
          // A flood wait cannot prove visibility either; fail fast instead of holding registration.
          await announce(registration.instanceId, connectedAnnouncement, {
            isExpectedError: Threads.isTelegramTopicTargetStaleError,
            maxAttempts: 1,
            retryRateLimit: false,
          });
          const afterNotice = assertRestoreRegistration();
          if (afterNotice) {
            await afterNotice;
            authority?.assertPending();
          }
          if (recoverableTarget || probeRequiredRecord) {
            const activatedRecord = deps.topicTargetStore.upsert({
              ...result.record,
              ...(probeRequiredRecord && crossSessionReuse
                ? {
                    profileKey: followerProfileKey,
                    owner:
                      followerOwner.kind === "manual-follower"
                        ? followerOwner
                        : {
                            kind: "manual-follower" as const,
                            instanceId: registration.instanceId,
                          },
                    instanceId: registration.instanceId,
                  }
                : {}),
              status: "active",
              updatedAtMs: getNowMs(),
              lastSyncObservedAtMs: getNowMs(),
              lastReconcileAction: "follower-live-target-recovery",
            });
            await deps.topicTargetStore.persist();
            result = {
              target: activatedRecord.target,
              reused: true,
              record: activatedRecord,
            };
          } else if (crossSessionReuse && reconnectRecord) {
            await transferSessionHandoffRecord();
          }
          connectedAnnouncement = undefined;
        } catch (error) {
          // Supersession is not a failed visibility probe and cannot mark the target for recovery.
          authority?.assertPending();
          // Restore protection failures are not evidence that a Telegram topic is missing.
          const afterFailure = assertRestoreRegistration();
          if (afterFailure) {
            await afterFailure;
            authority?.assertPending();
          }
          if (Threads.isTelegramTopicTargetStaleError(error)) {
            deps.topicTargetStore.markStaleByTarget(
              result.target,
              "deleted",
              error instanceof Error ? error.message : String(error),
            );
            await deps.topicTargetStore.persist();
            authority?.assertPending();
            const staleTarget = result.target;
            result = await provisionTarget();
            deps.recordRuntimeEvent(
              "telegram",
              "Telegram follower restore probe found its Thread deleted; re-created it.",
              {
                phase: "topic-lifecycle-restore-probe-recreated",
                instanceId: registration.instanceId,
                chatId: staleTarget.chatId,
                staleThreadId: staleTarget.threadId,
                threadId: result.target.threadId,
              },
            );
            connectedAnnouncement =
              createTelegramBusInstanceLifecycleAnnouncement({
                target: result.target,
                threadName: result.displayTitle ?? result.record.threadName,
                slot: result.record.slot,
                state: "connected",
              });
          } else {
            deps.recordRuntimeEvent("telegram", error, {
              phase: "follower-topic-reuse-probe",
              instanceId: registration.instanceId,
              chatId: result.target.chatId,
              threadId: result.target.threadId,
            });
            if (
              isDeferrableTelegramVisibilityNoticeRateLimit(error) &&
              isConfirmedRetainedActiveCrossSessionBinding()
            ) {
              await completeDeferredVisibilityNotice({
                retryAfterMs: getTelegramApiRetryAfterMs(error),
                bindingKey: workspaceIdentity?.bindingKey,
              });
            } else {
              if (recoverableTarget) {
                deps.topicTargetStore.upsert({
                  ...result.record,
                  status: "probe-required",
                  updatedAtMs: getNowMs(),
                  lastSyncError:
                    error instanceof Error ? error.message : String(error),
                  lastReconcileAction: "follower-visibility-probe-required",
                });
                await deps.topicTargetStore.persist();
              }
              throw error;
            }
          }
        }
      }
      if (workspaceIdentity) {
        alignResultWithWorkspaceSlot();
        const workspaceCommit = Threads.commitTelegramWorkspaceProvisionBinding(
          {
            store: deps.topicTargetStore,
            instanceId: registration.instanceId,
            profileKey: followerProfileKey,
            displayTitle: result.displayTitle,
            ...(explicitReconnect && result.reused === false
              ? { assignment: "fresh-explicit" }
              : {}),
            binding: {
              ...workspaceIdentity,
              target: { ...result.target },
              ...(result.record.threadName
                ? { threadName: result.record.threadName }
                : {}),
              slot: workspaceIdentity.slot,
              ...(workspaceIdentity.sessionId
                ? {
                    journalSources: [
                      {
                        sessionId: workspaceIdentity.sessionId,
                        recipientBindingKey: followerProfileKey,
                      },
                    ],
                    journalBindingKeys: [],
                  }
                : { journalBindingKeys: [followerProfileKey] }),
              journalBindingsComplete: true,
              updatedAtMs: getNowMs(),
            },
          },
        );
        // Same-target reuse can retain a different slot than the initial claim.
        if (result.record.slot !== workspaceCommit.slot) {
          result = {
            ...result,
            record: deps.topicTargetStore.upsert({
              ...result.record,
              slot: workspaceCommit.slot,
            }),
          };
        }
        if (connectedAnnouncement && workspaceCommit.displayTitle) {
          connectedAnnouncement =
            createTelegramBusInstanceLifecycleAnnouncement({
              target: result.target,
              threadName: workspaceCommit.displayTitle,
              slot: result.record.slot,
              state: "connected",
            });
        }
        deps.topicTargetStore.markWorkspaceBindingActiveByTarget(
          result.target,
          explicitReconnect ? { explicitReconnect: true } : undefined,
        );
        await deps.topicTargetStore.persist();
      }
      if (deps.isConnectedNoticeDeferred?.(result.target)) {
        const adoptionBinding =
          deps.topicTargetStore.getWorkspaceBindingByTarget(result.target, registration.sessionId) ??
          deps.topicTargetStore.getWorkspaceBindingByTarget(result.target);
        const adoptionNotice = createTelegramBusInstanceLifecycleAnnouncement({
          target: result.target,
          threadName:
            result.displayTitle ??
            adoptionBinding?.displayTitle ??
            result.record.threadName,
          slot: result.record.slot,
          state: "connected",
        });
        await completeDeferredVisibilityNotice({
          notice: adoptionNotice,
          bindingKey: workspaceIdentity?.bindingKey ?? adoptionBinding?.bindingKey,
        });
      }
      const finalCheck = assertRestoreRegistration();
      if (finalCheck) {
        await finalCheck;
        authority?.assertPending();
      }
      deps.setSyncState(
        Sync.markTelegramSyncSliceFresh(
          deps.getSyncState(),
          "target-bindings",
          {
            nowMs: getNowMs(),
            action: "follower-register",
          },
        ),
      );
      recordSlowTelegramBusFollowerRegistrationStep(deps, {
        phase: "follower-register-critical",
        elapsedMs: Date.now() - registrationStartedAtMs,
        instanceId: registration.instanceId,
        target: result.target,
        reused: result.reused,
      });
      // Only a published registration may schedule detached cleanup with its own lease.
      const schedule: ScheduleFollowerReconciliation = assertPublished => scheduleTelegramBusLeaderBackgroundTask(
        async () => {
          const assertCurrent = () => {
            assertPublished?.();
            if (deps.getAllowedUserId() !== chatId || (deps.getCurrentLeaderEpoch &&
                (epochAtStart === undefined || deps.getCurrentLeaderEpoch() !== epochAtStart)))
              throw new Error("Telegram follower reconciliation authority changed.");
          };
          assertCurrent();
          const backgroundStartedAtMs = Date.now();
          if (connectedAnnouncement) {
            try {
              await announce(registration.instanceId, connectedAnnouncement);
            } catch (error) {
              deps.recordRuntimeEvent("telegram", error, {
                phase: "follower-topic-announce",
                instanceId: registration.instanceId,
                chatId: result.target.chatId,
                threadId: result.target.threadId,
              });
            }
          }
          const reconcile = async (): Promise<void> => {
            assertCurrent();
            await ThreadReconciler.applyThreadReconciliationPlan(
              ThreadReconciler.planThreadReconciliation({
                nowMs: getNowMs(),
                currentLeaderEpoch: deps.getCurrentLeaderEpoch?.(),
                records: recordsBeforeProvision,
                pendingProvisions:
                  deps.topicTargetStore.listPendingProvisions(),
                replacedBindings: [
                  {
                    instanceId: registration.instanceId,
                    replacementTarget: result.target,
                  },
                ],
              }),
              {
                isCleanupTargetProtected:
                  Threads.createTelegramCleanupTargetProtection(
                    deps.topicTargetStore,
                  ),
                callApi: deps.callApi,
                markStaleByTarget: deps.topicTargetStore.markStaleByTarget,
                persist: deps.topicTargetStore.persist,
                removePendingProvisionById(id) {
                  return deps.topicTargetStore.removePendingProvision(id);
                },
                getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch && (() => {
                  assertCurrent();
                  return epochAtStart;
                }),
                recordRuntimeEvent: deps.recordRuntimeEvent,
              },
            );
            assertCurrent();
            await deps.topicTargetStore.persist();
          };
          try {
            if (deps.runWorkspaceOperation) {
              await deps.runWorkspaceOperation(
                {
                  operationId: createTelegramWorkspaceAdmissionOperationId(),
                  operationKind: "workspace.reconcile-follower-provision",
                  assertCurrent,
                  scopes: [{ kind: "profile" }],
                },
                reconcile,
              );
            } else {
              await reconcile();
            }
          } catch (error) {
            deps.recordRuntimeEvent("telegram", error, {
              phase: "follower-register-background-reconcile",
              instanceId: registration.instanceId,
              chatId: result.target.chatId,
              threadId: result.target.threadId,
            });
          }
          recordSlowTelegramBusFollowerRegistrationStep(deps, {
            phase: "follower-register-background",
            elapsedMs: Date.now() - backgroundStartedAtMs,
            instanceId: registration.instanceId,
            target: result.target,
            reused: result.reused,
          });
        },
        (error) => {
          deps.recordRuntimeEvent("bus", error, {
            phase: "follower-register-background-owner",
            instanceId: registration.instanceId,
          });
        },
      );
      if (authority) authority.afterPublication(schedule);
      else schedule();
      return {
        ...result.target,
        slot: result.record.slot,
        threadName: result.record.threadName,
      };
    };
    const registrationPromise = runRegistration().finally(() => {
      pendingRegistrations.delete(registrationKey);
      deps.topicTargetStore.releaseWorkspaceClaim(registration.instanceId);
    });
    pendingRegistrations.set(registrationKey, registrationPromise);
    return registrationPromise;
  };
}

function isCurrentFollowerTarget(registry: TelegramBusFollowerRegistry, follower: TelegramBusFollowerView): boolean {
  const live = registry.get(follower.instanceId);
  return !!live && live.registrationGeneration === follower.registrationGeneration &&
    live.registrationIncarnation === follower.registrationIncarnation && live.profileKey === follower.profileKey &&
    live.slot === follower.slot && live.target?.chatId === follower.target?.chatId &&
    live.target?.threadId === follower.target?.threadId;
}

function createTelegramBusFollowerCleanupHandler(
  deps: TelegramBusFollowerDisconnectHandlerDeps,
  trigger: "graceful-disconnect" | "confirmed-dead",
): (follower: TelegramBusFollowerView, assertCurrent?: () => void) => Promise<void> {
  return async (follower, assertCurrent) => {
    assertCurrent?.();
    const target = follower.target;
    if (!target?.threadId) return;
    const leaderEpoch = deps.getCurrentLeaderEpoch?.();
    if (deps.getCurrentLeaderEpoch && leaderEpoch === undefined) {
      throw new Error("Follower disconnect cleanup requires leader ownership.");
    }
    if (!follower.registrationGeneration) {
      throw new Error(
        "Follower disconnect cleanup requires an exact registration generation.",
      );
    }
    const intent: ThreadReconciler.TelegramThreadCleanupIntent = {
      id: `cleanup:${follower.instanceId}:${follower.registrationGeneration}:${target.chatId}:${target.threadId}`,
      owner: "manual-follower",
      instanceId: follower.instanceId,
      runtimeGeneration: follower.registrationGeneration,
      ...(follower.profileKey ? { profileKey: follower.profileKey } : {}),
      target: { chatId: target.chatId, threadId: target.threadId },
      requestedAtMs: (deps.getNowMs ?? Date.now)(),
    };
    const departingRecord = deps.topicTargetStore
      .list()
      .find(
        (record) =>
          record.instanceId === follower.instanceId &&
          record.target.chatId === target.chatId &&
          record.target.threadId === target.threadId,
      );
    const isCleanupTargetProtected =
      Threads.createTelegramCleanupTargetProtection(
        deps.topicTargetStore,
        departingRecord,
      );
    deps.topicTargetStore.upsertPendingCleanup(intent);
    await deps.topicTargetStore.persist();
    assertCurrent?.();
    const cleanupPlan = ThreadReconciler.planThreadReconciliation({
      nowMs: (deps.getNowMs ?? Date.now)(),
      currentLeaderEpoch: leaderEpoch,
      records: [],
      pendingCleanups: [intent],
    });
    const cleanup = await ThreadReconciler.applyThreadReconciliationPlan(
      cleanupPlan,
      {
        isCleanupTargetProtected(target, action) {
          assertCurrent?.();
          return isCleanupTargetProtected(target, action);
        },
        callApi: deps.callApi,
        markStaleByTarget: deps.topicTargetStore.markStaleByTarget,
        removeCleanupIntentById: deps.topicTargetStore.removePendingCleanup,
        persist: deps.topicTargetStore.persist,
        getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
        recordRuntimeEvent: deps.recordRuntimeEvent,
      },
    );
    assertCurrent?.();
    if (
      cleanupPlan.actions.some((action) =>
        isCleanupTargetProtected(action.target, action),
      )
    )
      return;
    if (cleanup.incompleteActions?.length) {
      throw new Error(
        "Telegram follower thread deletion was not confirmed; reconnect the leader to retry cleanup.",
      );
    }
    if (
      deps.getCurrentLeaderEpoch &&
      deps.getCurrentLeaderEpoch() !== leaderEpoch
    ) {
      throw new Error("Follower disconnect cleanup lost leader ownership.");
    }
    deps.setSyncState(
      Sync.markTelegramSyncSliceFresh(deps.getSyncState(), "target-bindings", {
        nowMs: (deps.getNowMs ?? Date.now)(),
        action:
          trigger === "confirmed-dead"
            ? "manual-follower-confirmed-dead"
            : "manual-follower-disconnect",
      }),
    );
    deps.recordRuntimeEvent(
      "bus",
      trigger === "confirmed-dead"
        ? "Confirmed-dead Telegram bus follower thread cleaned up"
        : "Telegram bus follower disconnected",
      {
        phase:
          trigger === "confirmed-dead"
            ? "follower-confirmed-dead-cleanup"
            : "follower-disconnect",
        instanceId: follower.instanceId,
        chatId: target.chatId,
        threadId: target.threadId,
      },
    );
  };
}

export function createTelegramBusFollowerDisconnectHandler(
  deps: TelegramBusFollowerDisconnectHandlerDeps,
): (follower: TelegramBusFollowerView, assertCurrent?: () => void) => Promise<void> {
  return createTelegramBusFollowerCleanupHandler(deps, "graceful-disconnect");
}

export function createTelegramBusFollowerConfirmedDeadHandler(
  deps: TelegramBusFollowerDisconnectHandlerDeps,
): (follower: TelegramBusFollowerView, assertCurrent?: () => void) => Promise<void> {
  return createTelegramBusFollowerCleanupHandler(deps, "confirmed-dead");
}

export function createTelegramBusLeaderTargetProvisioner<TContext>(
  deps: TelegramBusLeaderTargetProvisionerDeps<TContext>,
): (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true, assertCurrent?: () => void) => Promise<void> {
  const getNowMs = deps.getNowMs ?? Date.now;
  const announce = async (notice: TelegramBusFollowerLifecycleAnnouncement) => {
    if (deps.publishConnectedNotice) await deps.publishConnectedNotice(deps.instanceId, notice);
    else await sendConnectedNotice(deps.callApi, notice);
  };
  return async (ctx, automaticStartup, explicitReconnect, assertCurrent) => {
    const reconnect = !automaticStartup && explicitReconnect === true;
    const getCurrentLeaderEpoch = deps.getCurrentLeaderEpoch && (() => {
      assertCurrent?.();
      return deps.getCurrentLeaderEpoch?.();
    });
    const leaderEpoch = getCurrentLeaderEpoch?.();
    if (deps.getCurrentLeaderEpoch && leaderEpoch === undefined) {
      throw new Error(
        "Telegram leader target provisioning requires ownership.",
      );
    }
    await deps.topicTargetStore.load();
    assertCurrent?.();
    const cwd = deps.getCwd?.(ctx);
    const normalizedCwd = cwd
      ? WorkspaceIdentity.normalizeTelegramWorkspacePath(cwd)
      : undefined;
    const profileKey = Threads.getTelegramThreadOwnerKey({
      kind: "leader",
      cwd: normalizedCwd,
      instanceId: deps.instanceId,
      telegramProfile: deps.getTelegramProfile?.(),
    });
    const reusableOwnRecord = deps.topicTargetStore.getByProfileKey(profileKey);
    const pendingCleanups = deps.topicTargetStore.listPendingCleanups();
    const deferredOwnCleanups =
      reusableOwnRecord?.status === "active"
        ? pendingCleanups.filter(
            (cleanup) =>
              cleanup.owner === "leader" &&
              cleanup.target.chatId === reusableOwnRecord.target.chatId &&
              cleanup.target.threadId === reusableOwnRecord.target.threadId,
          )
        : [];
    const deferredOwnCleanupIds = new Set(
      deferredOwnCleanups.map((cleanup) => cleanup.id),
    );
    const pendingCleanupPlan = ThreadReconciler.planThreadReconciliation({
      nowMs: getNowMs(),
      currentLeaderEpoch: leaderEpoch,
      previousState: deps.getThreadReconciliationMachineState?.(),
      records: deps.topicTargetStore.list(),
      pendingCleanups: pendingCleanups.filter(
        (cleanup) => !deferredOwnCleanupIds.has(cleanup.id),
      ),
    });
    deps.recordThreadReconciliationPlan?.(pendingCleanupPlan);
    const cleanupPorts = {
      isCleanupTargetProtected: Threads.createTelegramCleanupTargetProtection(
        deps.topicTargetStore,
      ),
      callApi: deps.callApi,
      markStaleByTarget: deps.topicTargetStore.markStaleByTarget,
      removeCleanupIntentById: deps.topicTargetStore.removePendingCleanup,
      persist: deps.topicTargetStore.persist,
      getCurrentLeaderEpoch,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    };
    await ThreadReconciler.applyThreadReconciliationPlan(
      pendingCleanupPlan,
      cleanupPorts,
    );
    assertCurrent?.();
    deps.onProvisioningStart?.();
    let ownTarget: Threads.TelegramOwnTopicProvisionResult | undefined;
    try {
      ownTarget = await Sync.ensureTelegramLeaderThreadBinding({
        getAllowedUserId: deps.getAllowedUserId,
        instanceId: deps.instanceId,
        cwd: normalizedCwd,
        sessionId: deps.getSessionId?.(ctx),
        telegramProfile: deps.getTelegramProfile?.(),
        deadWorkspacePredecessor: (cwd, sessionId) => findDeadWorkspacePredecessor(deps, { cwd, sessionId }, true)?.instanceId,
        forceFreshUnnamed: reconnect && deps.shouldForceFreshUnnamed?.(),
        automaticStartup,
        explicitReconnect: reconnect,
        requestedThreadName: deps.getRequestedThreadName?.(),
        resolveInitialWorkspaceDisplayTitle:
          deps.resolveInitialWorkspaceDisplayTitle,
        getNowMs,
        getCurrentLeaderEpoch,
        getThreadReconciliationMachineState:
          deps.getThreadReconciliationMachineState,
        recordThreadReconciliationPlan: deps.recordThreadReconciliationPlan,
        topicTargetStore: deps.topicTargetStore,
        callApi: deps.callApi,
        probeWorkspaceBinding: async (binding) => {
          const announcement = createTelegramBusInstanceLifecycleAnnouncement({
            target: binding.target,
            threadName: binding.manualThreadName ?? binding.displayTitle ?? binding.threadName,
            slot: binding.slot,
            state: "connected",
          });
          await announce(announcement);
        },
        recordEvent: deps.recordRuntimeEvent,
      });
    } finally {
      deps.onProvisioningEnd?.();
    }
    assertCurrent?.();
    if (deferredOwnCleanups.length > 0) {
      const supersededCleanupPlan = ThreadReconciler.planThreadReconciliation({
        nowMs: getNowMs(),
        currentLeaderEpoch: leaderEpoch,
        previousState: deps.getThreadReconciliationMachineState?.(),
        records: deps.topicTargetStore.list(),
        pendingCleanups: deferredOwnCleanups,
      });
      deps.recordThreadReconciliationPlan?.(supersededCleanupPlan);
      await ThreadReconciler.applyThreadReconciliationPlan(
        supersededCleanupPlan,
        cleanupPorts,
      );
    }
    if (
      deps.getCurrentLeaderEpoch &&
      deps.getCurrentLeaderEpoch() !== leaderEpoch
    ) {
      throw new Error("Telegram leader target provisioning lost ownership.");
    }
    assertCurrent?.();
    if (!ownTarget) return;
    deps.setLeaderTarget({
      target: ownTarget.target,
      slot: ownTarget.slot,
      threadName: ownTarget.threadName,
    });
    const nowMs = getNowMs();
    let syncState = deps.getSyncState();
    syncState = Sync.markTelegramSyncSliceFresh(syncState, "target-bindings", {
      nowMs,
      action: "leader-startup",
    });
    syncState = Sync.markTelegramSyncSliceFresh(syncState, "reservations", {
      nowMs,
      action: "leader-startup",
    });
    syncState = Sync.markTelegramSyncSliceFresh(syncState, "topic-capability", {
      nowMs,
      action: "leader-startup",
    });
    deps.setSyncState(syncState);
    if (ownTarget.reused) return;
    const connectedAnnouncement =
      createTelegramBusInstanceLifecycleAnnouncement({
        target: ownTarget.target,
        threadName: ownTarget.displayTitle ?? ownTarget.threadName,
        slot: ownTarget.slot,
        state: "connected",
      });
    try {
      await announce(connectedAnnouncement);
    } catch (error) {
      deps.recordRuntimeEvent("telegram", error, {
        phase: "leader-topic-announce",
        instanceId: deps.instanceId,
        chatId: ownTarget.target.chatId,
        threadId: ownTarget.target.threadId,
        slot: ownTarget.slot,
      });
    }
  };
}

/** Strict copy of a follower-supplied attachment source; anything malformed falls back to the plain generated name. */
function parseTelegramBusAttachmentSource(
  value: unknown,
): TelegramAttachmentSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>,
    chat = raw.chat as Record<string, unknown> | undefined;
  const text = (field: unknown) =>
    typeof field === "string" && field.length > 0 && field.length <= 256;
  if (
    !text(raw.kind) ||
    !Number.isSafeInteger(raw.messageId) ||
    (raw.index !== undefined && !Number.isSafeInteger(raw.index)) ||
    (raw.userFileName !== undefined && !text(raw.userFileName)) ||
    (raw.scope !== undefined && !text(raw.scope)) ||
    (chat !== undefined &&
      (!chat ||
        typeof chat !== "object" ||
        Array.isArray(chat) ||
        !Number.isSafeInteger(chat.id) ||
        (chat.type !== undefined && !text(chat.type)) ||
        (chat.username !== undefined && !text(chat.username))))
  )
    return undefined;
  return {
    kind: raw.kind as string,
    messageId: raw.messageId as number,
    ...(raw.index !== undefined ? { index: raw.index as number } : {}),
    ...(raw.userFileName !== undefined
      ? { userFileName: raw.userFileName as string }
      : {}),
    ...(raw.scope !== undefined ? { scope: raw.scope as string } : {}),
    ...(chat
      ? {
          chat: {
            id: chat.id as number,
            ...(chat.type !== undefined ? { type: chat.type as string } : {}),
            ...(chat.username !== undefined
              ? { username: chat.username as string }
              : {}),
          },
        }
      : {}),
  };
}

export function createTelegramBusLeaderApiProxy(
  deps: TelegramBusLeaderApiProxyDeps,
): (method: string, args: unknown[]) => Promise<unknown> {
  return async (method, args) => {
    if (method === "call") {
      const body = stripTelegramBusApiMetadata(
        args[1] as Record<string, unknown>,
      );
      try {
        return await deps.call(
          args[0] as string,
          body,
          args[2] as TelegramApiCallOptions | undefined,
        );
      } catch (error) {
        if (!isTelegramTypingChatAction(args[0] as string, body))
          await deps.recoverStaleTargetError?.(body, error);
        throw error;
      }
    }
    if (method === "callMultipart") {
      const fields = args[1] as Record<string, string>;
      try {
        return await deps.callMultipart(
          args[0] as string,
          fields,
          args[2] as string,
          args[3] as string,
          args[4] as string,
          args[5] as TelegramApiCallOptions | undefined,
        );
      } catch (error) {
        await deps.recoverStaleTargetError?.(fields, error);
        throw error;
      }
    }
    if (method === "downloadFile") {
      // Follower IPC is a trust boundary: only an exact attachment-source shape reaches the file-name builder.
      const source = parseTelegramBusAttachmentSource(args[2]);
      return deps.downloadFile(
        args[0] as string,
        args[1] as string,
        ...(source ? [source] : []),
      );
    }
    throw new Error(`Unsupported Telegram bus API method: ${method}`);
  };
}

type TelegramBusFollowerMutationRunner = <T>(
  follower: { instanceId: string; profileKey?: string },
  operation: () => Promise<T>,
) => Promise<T>;

function createTelegramBusFollowerMutationRunner(): TelegramBusFollowerMutationRunner {
  const tails = new Map<string, Promise<void>>();
  return async (follower, operation) => {
    const key = follower.profileKey
      ? `profile:${follower.profileKey}`
      : `instance:${follower.instanceId}`;
    const previous = tails.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(key, current);
    if (previous) await previous;
    try {
      return await operation();
    } finally {
      release();
      if (tails.get(key) === current) tails.delete(key);
    }
  };
}

/** One delegated text effect through existing Workspace/API owners; no closure transport, ordinary proxy or replay loop. */
export function createTelegramBusSelectedMenuDeliveryHandler(deps: {
  followerRegistry: TelegramBusFollowerRegistry;
  protocolIdentity: TelegramBusProtocolIdentity;
  recordRuntimeEvent?: TelegramBusLeaderRuntimeDeps<unknown>["recordRuntimeEvent"];
  workspace: {
    /** Exact active bot/profile namespace, independently captured by the leader; never follower-supplied. */
    getScopeKey(): string | undefined;
    captureAuthority(): Threads.TelegramWorkspaceRestoreAuthority | undefined;
    getStore(): Threads.TelegramWorkspaceRestore | undefined;
    threadStore: Pick<
      Threads.TelegramTopicTargetStore,
      "observeWorkspaceSnapshot" | "observeBoundedWorkspaceSnapshot" | "withWorkspaceLiveRebindSnapshot"
    >;
    getJournalBindingKey(follower: TelegramBusFollowerView): string | undefined;
    run: TelegramBusWorkspaceAdmissionRunner;
  };
  api: {
    runtime: Pick<TelegramBridgeApiRuntime, "call">;
    authorize(input: {
      follower: TelegramBusFollowerView;
      method: string;
      args: unknown[];
    }): boolean;
    /** Synchronous publication acceptance through the existing ownership owner, never delivery/cleanup permission. */
    record(
      record: TelegramBusFollowerMessageOwnershipRecord,
      assertCurrent: () => void,
    ): boolean;
  };
}) {
  return async (
    input: TelegramBusSelectedMenuDelivery,
    isCallerCurrent: () => boolean,
  ): Promise<TelegramBusEnvelope> => {
    let issued = false,
      method = "sendMessage",
      boundary = "request-validation";
    try {
      const decoded = parseTelegramBusEnvelope(JSON.stringify(input));
      if (decoded?.kind !== "follower.deliverSelectedMenu")
        throw new Error("Selected-menu wire is unavailable.");
      const expected = decoded,
        { recipient, executor, effect } = expected;
      method = effect.kind === "send-text" ? "sendMessage" : "editMessageText";
      const workspace = deps.workspace,
        api = deps.api,
        registry = deps.followerRegistry,
        protocol = structuredClone(deps.protocolIdentity);
      const scope = workspace?.getScopeKey,
        scopeKey = scope?.call(workspace);
      const capture = workspace?.captureAuthority,
        getStore = workspace?.getStore,
        threads = workspace?.threadStore,
        resolveJournal = workspace?.getJournalBindingKey,
        run = workspace?.run,
        runtime = api?.runtime,
        call = runtime?.call,
        authorize = api?.authorize,
        record = api?.record;
      const sample = threads?.observeWorkspaceSnapshot, observeBounded = threads?.observeBoundedWorkspaceSnapshot;
      if (
        !scopeKey?.trim() ||
        typeof sample !== "function" ||
        typeof observeBounded !== "function" ||
        typeof threads?.withWorkspaceLiveRebindSnapshot !== "function" ||
        typeof resolveJournal !== "function" ||
        typeof run !== "function" ||
        typeof call !== "function" ||
        typeof authorize !== "function" ||
        typeof record !== "function"
      )
        throw new Error("Selected-menu proof/API owner is unavailable.");
      // A follower admission write can replace the shared envelope without changing
      // the grant. Serialize each synchronous proof, never the API or publication.
      const observeWorkspace = sample.bind(threads);
      boundary = "grant-proof";
      const { authority, store, follower, retained } = observeWorkspace(() => {
        const authority = capture?.call(workspace),
          store = getStore?.call(workspace),
          follower = registry.get(expected.instanceId);
        if (!authority || !isDeepStrictEqual(authority.executor, executor) ||
            authority.operatorUserId !== expected.operatorUserId || !store || !follower)
          throw new Error("Selected-menu proof/API owner is unavailable.");
        const retained = store.listLiveRebindings().find(value => value.request.operationId === expected.operationId);
        return { authority, store, follower, retained };
      });
      if (
        !retained ||
        !Threads.isTelegramLiveRebindInputAuthorized(retained) ||
        retained.request.source.updateIds.length !== 1 ||
        retained.recipient.kind !== "follower" ||
        !isDeepStrictEqual(retained.executor, executor) ||
        retained.operatorUserId !== expected.operatorUserId ||
        retained.recipient.instanceId !== expected.instanceId ||
        retained.recipient.sessionId !== recipient.sessionId ||
        retained.recipient.generation !== expected.registrationGeneration ||
        retained.request.owner.profileKey !== recipient.profileKey ||
        !isDeepStrictEqual(retained.request.target, recipient.target)
      )
        throw new Error("Selected-menu operation/recipient is unavailable.");
      const intent = structuredClone(retained),
        snapshot = threads.withWorkspaceLiveRebindSnapshot;
      const registered = structuredClone(follower);
      const body: Record<string, unknown> = {
        chat_id: recipient.target.chatId,
        text: effect.text,
        ...(effect.parseMode ? { parse_mode: effect.parseMode } : {}),
        ...(effect.replyMarkup
          ? { reply_markup: structuredClone(effect.replyMarkup) }
          : {}),
        ...(effect.kind === "send-text"
          ? {
              message_thread_id: recipient.target.threadId,
              ...(effect.replyToMessageId
                ? {
                    reply_parameters: {
                      message_id: effect.replyToMessageId,
                      allow_sending_without_reply: true,
                    },
                  }
                : {}),
            }
          : { message_id: effect.messageId }),
      };
      // Admission already holds State. Leave canonical snapshots and API authorization outside it.
      const assertAdmission = () => {
        if (!isCallerCurrent() || !authority.isCurrent() || deps.followerRegistry !== registry ||
            !isCurrentFollowerTarget(registry, registered))
          throw new Error("Selected-menu authority changed.");
      };
      const assertProofOwner = () => {
        assertAdmission();
        if (
          deps.workspace !== workspace || deps.api !== api ||
          workspace.getScopeKey !== scope || workspace.captureAuthority !== capture ||
          workspace.getStore !== getStore || workspace.threadStore !== threads ||
          workspace.getJournalBindingKey !== resolveJournal || workspace.run !== run ||
          threads.observeWorkspaceSnapshot !== sample || threads.observeBoundedWorkspaceSnapshot !== observeBounded ||
          threads.withWorkspaceLiveRebindSnapshot !== snapshot || api.runtime !== runtime ||
          runtime.call !== call || api.authorize !== authorize || api.record !== record
        ) throw new Error("Selected-menu proof owner changed.");
      };
      const assertRecipientCurrent = (requireAcceptance = false): void => {
        assertProofOwner();
        const activeAuthority = capture.call(workspace),
          live = registry.get(expected.instanceId);
        if (
          scope!.call(workspace) !== scopeKey ||
          !activeAuthority?.isCurrent() ||
          activeAuthority.operatorUserId !== expected.operatorUserId ||
          !isDeepStrictEqual(activeAuthority.executor, executor) ||
          getStore.call(workspace) !== store ||
          !isDeepStrictEqual(deps.protocolIdentity, protocol) ||
          !hasTelegramBusCapability(
            protocol,
            TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
          ) ||
          !live ||
          !getTelegramBusProtocolCompatibility({
            local: protocol,
            remote: live.protocol,
          }).compatible ||
          !hasTelegramBusCapability(
            live.protocol,
            TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
          ) ||
          !isDeepStrictEqual(live.protocol, registered.protocol) ||
          live.registrationGeneration !== expected.registrationGeneration ||
          live.sessionId !== recipient.sessionId ||
          live.sessionGeneration !== recipient.sessionGeneration ||
          live.pid !== recipient.processId ||
          live.processBirthId !== recipient.processBirthId ||
          live.profileKey !== recipient.profileKey ||
          live.cwd !== registered.cwd ||
          live.slot !== registered.slot ||
          live.busSocketPath !== registered.busSocketPath ||
          live.target?.chatId !== recipient.target.chatId ||
          live.target.threadId !== recipient.target.threadId ||
          resolveJournal.call(workspace, live) !== recipient.journalBindingKey
        )
          throw new Error("Selected-menu authority changed.");
        const latest = store.listLiveRebindings().find(value => value.request.operationId === intent.request.operationId);
        if (!latest || !Threads.isTelegramLiveRebindInputAuthorized(latest))
          throw new Error("Selected-menu input grant is unavailable.");
        const accepted = intent.inputRelease === "issued" && latest.inputRelease === "accepted" &&
          latest.updatedAtMs >= intent.updatedAtMs && isDeepStrictEqual(latest, {
            ...intent, inputRelease: "accepted", revision: intent.revision + 1, updatedAtMs: latest.updatedAtMs,
          });
        if (!accepted && (requireAcceptance || !isDeepStrictEqual(latest, intent)))
          throw new Error("Selected-menu input grant changed.");
        let confirmed = false;
        const observe: Parameters<typeof snapshot>[1] = (view) => {
          const bindings = (view.workspaceBindings ?? []).filter(
            (value) => value.bindingKey === intent.request.binding.bindingKey,
          );
          const owners = view.threads.filter(
            (value) =>
              value.status === "active" &&
              (value.slot === intent.request.binding.slot ||
                isDeepStrictEqual(value.target, recipient.target)),
          );
          const binding = bindings[0],
            owner = owners[0];
          confirmed =
            bindings.length === 1 &&
            binding?.sessionId === recipient.sessionId &&
            binding.cwd === intent.request.binding.cwd &&
            binding.workspaceKey === intent.request.binding.workspaceKey &&
            binding.slot === live.slot &&
            binding.inactiveSinceMs === undefined &&
            isDeepStrictEqual(binding.target, recipient.target) &&
            owners.length === 1 &&
            owner?.instanceId === expected.instanceId &&
            owner.slot === binding.slot &&
            owner.profileKey === recipient.profileKey &&
            isDeepStrictEqual(owner.owner, intent.request.owner.owner) &&
            isDeepStrictEqual(owner.target, recipient.target) &&
            !!live.cwd &&
            WorkspaceIdentity.normalizeTelegramWorkspacePath(live.cwd) ===
              binding.cwd;
        };
        try {
          snapshot.call(threads, latest, observe);
        } catch (error) {
          // Acceptance can cross either snapshot read. Re-prove only that single successor;
          // never replay the API call, publication or any other effect.
          if (requireAcceptance || latest.inputRelease !== "issued" || !(error instanceof Threads.TelegramLiveRebindSnapshotChanged)) throw error;
          return assertRecipientCurrent(true);
        }
        if (!confirmed || !isCallerCurrent() || !authority.isCurrent())
          throw new Error("Selected-menu canonical recipient is unavailable.");
      };
      const proveRecipient = () => {
        assertRecipientCurrent();
        const live = registry.get(expected.instanceId);
        if (
          !live ||
          authorize.call(api, {
            follower: structuredClone(live),
            method: "call",
            args: [method, structuredClone(body)],
          }) !== true
        )
          throw new Error("Selected-menu API recipient is unavailable.");
        assertRecipientCurrent();
      };
      const assertCurrent = () => observeWorkspace(proveRecipient);
      boundary = "recipient-proof";
      let proved = false;
      // Only pre-entry contention on the pre-admission read can wait. No workspace
      // admission, API call, response or ownership publication belongs to this frame.
      const waiting = observeBounded.call(threads, () => { proveRecipient(); proved = true; }, () => {
        assertProofOwner();
        return true;
      });
      if (waiting) await waiting;
      assertProofOwner();
      if (!proved) throw new Error("Selected-menu recipient proof was not observed.");
      boundary = "workspace-admission";
      const result = await run(
        {
          operationId: createTelegramWorkspaceAdmissionOperationId(),
          operationKind: "workspace.selected-menu-delivery",
          assertCurrent: assertAdmission,
          scopes: [{ kind: "profile" }],
        },
        async () => {
          boundary = "admitted-recipient-proof";
          assertCurrent();
          boundary = "api-call";
          issued = true;
          const result = await call.call(runtime, method, body, {
            assertAuthority: assertCurrent,
            maxAttempts: 1,
            retryRateLimit: false,
            retrySafety: "non-idempotent",
          });
          boundary = "api-result-proof";
          assertCurrent();
          const value =
            result && typeof result === "object" && !Array.isArray(result)
              ? (result as Record<string, unknown>)
              : undefined;
          const messageId =
            effect.kind === "edit-text" ? effect.messageId : value?.message_id;
          if (
            !Number.isSafeInteger(messageId) ||
            (messageId as number) <= 0 ||
            (effect.kind === "edit-text" &&
              result !== true &&
              value?.message_id !== messageId)
          )
            throw new Error("Selected-menu API result is unconfirmed.");
          boundary = "ownership-proof";
          if (
            effect.kind === "send-text" &&
            record.call(
              api,
              {
                follower: structuredClone(registered),
                chatId: recipient.target.chatId,
                messageId: messageId as number,
                target: { ...recipient.target },
              },
              assertCurrent,
            ) !== true
          )
            throw new Error(
              "Selected-menu ownership publication is unconfirmed.",
            );
          assertCurrent();
          const delivery = {
            operationId: expected.operationId,
            recipient: structuredClone(recipient),
            registrationGeneration: expected.registrationGeneration,
            effect: effect.kind,
            messageId,
          };
          boundary = "workspace-release";
          return delivery;
        },
      );
      boundary = "final-recipient-proof";
      assertCurrent();
      return {
        kind: "bus.ack",
        requestId: expected.requestId,
        ok: true,
        result,
      };
    } catch (error) {
      const unknown =
        issued &&
        !(error instanceof TelegramApiAuthorityError && !error.requestIssued);
      try {
        deps.recordRuntimeEvent?.("bus", error, {
          phase: "selected-menu-delivery", boundary, method, outcome: unknown ? "commit-unknown" : "refused",
        });
      } catch { /* Diagnostics do not own the original refusal or settlement. */ }
      return {
        kind: "bus.ack",
        requestId: input.requestId,
        ok: false,
        message: "Selected-menu delivery is refused or unconfirmed.",
        ...(unknown
          ? { error: { code: "commit-unknown" as const, method } }
          : {}),
      };
    }
  };
}

/** The current registration a follower request names, or the negative ack refusing an unknown or stale one. */
function resolveRegisteredTelegramBusFollower(
  registry: Pick<TelegramBusFollowerRegistry, "get">,
  requestId: string,
  instanceId: string,
  registrationGeneration: string | undefined,
):
  | { follower: TelegramBusFollowerView }
  | { rejection: Extract<TelegramBusEnvelope, { kind: "bus.ack" }> } {
  const follower = registry.get(instanceId);
  if (!follower) {
    return {
      rejection: rejectTelegramBusRequest(
        requestId,
        "Unknown Telegram bus follower instance.",
      ),
    };
  }
  if (
    !follower.registrationGeneration ||
    registrationGeneration !== follower.registrationGeneration
  ) {
    return {
      rejection: rejectTelegramBusRequest(
        requestId,
        "Stale Telegram bus follower registration generation.",
      ),
    };
  }
  return { follower };
}

export interface TelegramBusWorkerHost {
  instanceId: string;
  pid: number;
  processBirthId: string;
  sessionId: string;
  sessionGeneration: number;
  bindingKey: string;
}

export function matchesTelegramBusWorkerHost(follower: TelegramBusFollowerView, host: TelegramBusWorkerHost): boolean {
  return follower.instanceId === host.instanceId && follower.pid === host.pid &&
    follower.processBirthId === host.processBirthId && follower.sessionId === host.sessionId &&
    follower.sessionGeneration === host.sessionGeneration && follower.profileKey === host.bindingKey;
}

export interface TelegramBusChannelAuthoringDeps {
  hostClient: TelegramBusWorkerHost;
  authorizeAndObserveChannel(input: {
    channel: TelegramBusChannelTarget;
    expectedChannelId?: number;
  }): Promise<TelegramBusObservedChannel>;
  authorizeChannelMutation(
    input: Extract<TelegramBusChannelOperation, { kind: "editText" | "editCaption" | "delete" }>,
  ): Promise<{
    channelId: number;
    messageId: number;
    text?: string;
    caption?: string;
    requestedChannel?: TelegramBusChannelTarget;
  }>;
  sendText(input: {
    channel: number;
    requestedChannel?: TelegramBusChannelTarget;
    markdown: string;
    replyMarkup?: Record<string, unknown>;
  }): Promise<unknown>;
  sendMedia(input: {
    channel: number;
    requestedChannel?: TelegramBusChannelTarget;
    mediaKind: "photo" | "video";
    fileName: string;
    mediaPath: string;
    caption: string;
    replyMarkup?: Record<string, unknown>;
  }): Promise<unknown>;
  editText(input: {
    channelId: number;
    requestedChannel?: TelegramBusChannelTarget;
    messageId: number;
    text: string;
  }): Promise<unknown>;
  editCaption(input: {
    channelId: number;
    requestedChannel?: TelegramBusChannelTarget;
    messageId: number;
    caption: string;
  }): Promise<unknown>;
  deleteMessage(input: {
    channelId: number;
    requestedChannel?: TelegramBusChannelTarget;
    messageId: number;
  }): Promise<unknown>;
}

export interface TelegramBusLeaderEnvelopeHandlerDeps {
  /** The registered host is a recipient, not a successor to its own Worker. */
  leaderInstanceId?: string;
  /** Ordinary locally guarded API wire authority only; not remote question membership. */
  captureApiTransport?: () => (() => boolean) | undefined;
  captureArtifactTransport?: () => (() => boolean) | undefined;
  artifactApi?: Pick<TelegramBridgeApiRuntime, "callArtifactBytes" | "reserveArtifact">;
  artifactMaxBytes?: number;
  followerRegistry: TelegramBusFollowerRegistry;
  /** Narrow elected-host channel authoring port; absent on peers with no Worker API transport. */
  channelAuthoring?: TelegramBusChannelAuthoringDeps;
  callGroupDelivery?: (method: string, body: Record<string, unknown>, options: TelegramApiCallOptions) => Promise<unknown>;
  queryGroupHistory?: (body: Record<string, unknown>) => unknown;
  observeSharedResult?: (method: string, body: Record<string, unknown>, result: unknown) => void;
  authSecret?: string;
  /** Only a negative probe reply is available to other instances of a Classic election. */
  classicElectionSecret?: string;
  protocolIdentity: TelegramBusProtocolIdentity;
  getNowMs?: () => number;
  timeoutMs?: number;
  selectedMenuDelivery?: ReturnType<
    typeof createTelegramBusSelectedMenuDeliveryHandler
  >;
  callApi?: (method: string, args: unknown[]) => Promise<unknown> | unknown;
  authorizeFollowerApiCall?: (input: {
    follower: TelegramBusFollowerView;
    method: string;
    args: unknown[];
  }) => boolean;
  recordFollowerMessageOwnership?: TelegramBusFollowerMessageOwnershipRecorder;
  captureInputPublication?: (follower: TelegramBusFollowerView, target: TelegramTarget) => (messageId: number) => void;
  getTextInputReceiverBotId?: (follower: Readonly<TelegramBusFollowerView>, target: Readonly<TelegramTarget>) => number | undefined;
  resolveAgentTarget?: (
    follower: TelegramBusFollowerView,
    selector: Extract<
      TelegramBusEnvelope,
      { kind: "follower.resolveAgentTarget" }
    >["selector"],
  ) => Promise<TelegramTarget | undefined> | TelegramTarget | undefined;
  routeAgentMessage?: (
    follower: TelegramBusFollowerView,
    message: Extract<
      TelegramBusEnvelope,
      { kind: "follower.routeAgentMessage" }
    >["message"],
  ) => Promise<void> | void;
  captureHandoffTransport?: () => (() => boolean) | undefined;
  verifyHandoffSource?: (
    donor: TelegramBusFollowerView,
    recipient: TelegramBusFollowerView,
    offer: TelegramBusLeaderQueueHandoffOffer,
  ) => boolean;
  routeQueueHandoff?: (
    follower: TelegramBusFollowerView,
    envelope: Extract<
      TelegramBusEnvelope,
      { kind: "follower.offerQueueHandoff" }
    >,
  ) => Promise<unknown> | unknown;
  provisionFollowerTarget?: (
    registration: TelegramBusInstanceRegistration,
    options?: {
      existingWorkspaceBindingOnly?: boolean;
      recoverConnection?: boolean;
      explicitReconnect?: boolean;
    },
    authority?: FollowerProvisionAuthority,
  ) =>
    | Promise<
        (TelegramTarget & { slot?: string; threadName?: string }) | undefined
      >
    | (TelegramTarget & { slot?: string; threadName?: string })
    | undefined;
  commitFollowerRegistration?: TelegramBusFollowerRegistrationCommitter;
  onFollowerDisconnected?: (
    follower: TelegramBusFollowerView,
  ) => Promise<void> | void;
  renameFollowerThread?: (
    follower: TelegramBusFollowerView,
    threadName: string,
  ) => Promise<{ threadName: string }> | { threadName: string };
  resetFollowerThreadName?: (
    follower: TelegramBusFollowerView,
  ) => Promise<{ threadName: string }> | { threadName: string };
  publishFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
  cancelFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
  settleFollowerSessionReplacement?: TelegramBusFollowerSessionReplacementOperation;
  getFollowerDisplayTitle?: (
    follower: TelegramBusFollowerView,
  ) => string | undefined;
  /** The leader's own Thread capability, relayed on heartbeats so followers need not probe Telegram themselves. */
  getThreadCapability?: () => boolean | undefined;
  onFollowerRegistered?: () => void;
  onFollowerHeartbeat?: (follower: TelegramBusFollowerView) => void;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
  applyThreadDisplayMode?: (
    mode: TelegramThreadDisplayMode,
    isCurrent: () => boolean,
  ) => Promise<void>;
  getThreadDisplayMode?: () => TelegramThreadDisplayMode;
  /** Fresh state-derived codec requirements, rechecked before provisioning and registration publication. */
  getRequiredWorkspaceReaderCapabilities?: () => readonly string[];
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getSessionGeneration?: () => number;
  getTelegramProfile?: () => string | undefined;
  getAllowedUserId?: () => number | undefined;
  runFollowerMutation?: TelegramBusFollowerMutationRunner;
  runWorkspaceAdmission?: TelegramBusWorkspaceAdmissionRunner;
  runWithWorkspaceCapacity?: TelegramWorkspaceCapacityRunner;
}

export function createTelegramBusArtifactAuthorityCapture(deps: TelegramBusLeaderEnvelopeHandlerDeps) {
  return (envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>): (() => boolean) | undefined => {
    if (!deps.authSecret || !isTelegramBusEnvelopeAuthorized(envelope, deps.authSecret) || envelope.method !== "sendArtifactDocument" ||
        !envelope.requestId.trim() || !envelope.requestId.isWellFormed() || !envelope.instanceId.isWellFormed() ||
        envelope.requestId.length > 512 || envelope.instanceId.length > 512 ||
        !envelope.registrationGeneration || envelope.registrationGeneration.length > 512) return undefined;
    const wire = parseTelegramBusArtifactDocument(envelope.args), follower = deps.followerRegistry.get(envelope.instanceId), operator = deps.getAllowedUserId?.();
    if (!wire || !follower || !follower.sessionId?.trim() || !follower.profileKey?.trim() ||
        !Number.isSafeInteger(follower.sessionGeneration) || follower.sessionGeneration! < 1 ||
        !deps.artifactApi?.callArtifactBytes || !deps.artifactApi.reserveArtifact || !deps.getTelegramProfile || operator !== wire.target.chatId ||
        !hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT) ||
        !hasTelegramBusCapability(follower.protocol, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT) ||
        follower.registrationGeneration !== envelope.registrationGeneration || follower.registrationIncarnation !== wire.registrationIncarnation ||
        follower.target?.chatId !== wire.target.chatId || follower.target.threadId !== wire.target.threadId ||
        wire.byteLength > Math.min(TELEGRAM_ARTIFACT_MAX_BYTES, deps.artifactMaxBytes ?? TELEGRAM_ARTIFACT_MAX_BYTES)) return undefined;
    const registration = deps.followerRegistry.captureArtifactRegistration?.(follower.instanceId, wire.registrationIncarnation), transport = deps.captureArtifactTransport?.();
    if (!registration || !transport) return undefined;
    const profile = deps.getTelegramProfile?.(), expiresAt = wire.expiresAt,
      nativeSend = deps.artifactApi.callArtifactBytes, reserveArtifact = deps.artifactApi.reserveArtifact, registry = deps.followerRegistry;
    let lost = false;
    const current = () => {
      try { lost ||= !registration() || !transport() || Date.now() >= expiresAt ||
        deps.getTelegramProfile?.() !== profile || deps.getAllowedUserId?.() !== operator ||
        deps.artifactApi?.callArtifactBytes !== nativeSend || deps.artifactApi.reserveArtifact !== reserveArtifact || deps.followerRegistry !== registry ||
        !hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT); }
      catch { lost = true; }
      return !lost;
    };
    return current() ? current : undefined;
  };
}

// Correlate two leader-owned random lifetimes without exporting either or storing lookup state.
function queueRouteProof(donor: TelegramBusFollowerView, recipient: TelegramBusFollowerView) {
  if (!donor.registrationIncarnation || !recipient.registrationIncarnation || !recipient.target?.threadId) return undefined;
  return createHash("sha256").update(JSON.stringify(["queue-target-v1", donor.registrationIncarnation,
    recipient.registrationIncarnation, recipient.target.chatId, recipient.target.threadId])).digest("hex");
}

function getTelegramBusRegistrationErrorStatus(
  error: unknown,
): 401 | 403 | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403 ? status : undefined;
}

export function createTelegramBusLeaderEnvelopeHandler(
  deps: TelegramBusLeaderEnvelopeHandlerDeps,
): (
  envelope: TelegramBusEnvelope,
) => Promise<TelegramBusEnvelope> | TelegramBusEnvelope {
  const getNowMs = deps.getNowMs ?? Date.now;
  const registrationRejectionAck = (
    requestId: string,
    error: unknown,
    fallbackMessage: string,
  ): Extract<TelegramBusEnvelope, { kind: "bus.ack" }> => {
    const status = getTelegramBusRegistrationErrorStatus(error);
    return {
      kind: "bus.ack",
      requestId,
      ok: false,
      protocol: deps.protocolIdentity,
      message: error instanceof Error ? error.message : fallbackMessage,
      ...(status !== undefined ? { error: { status } } : {}),
    };
  };
  const captureArtifact = createTelegramBusArtifactAuthorityCapture(deps);
  const sendArtifact = async (envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>): Promise<TelegramBusEnvelope> => {
    const authority = captureArtifact(envelope), wire = parseTelegramBusArtifactDocument(envelope.args);
    if (!authority || !wire) return rejectTelegramBusRequest(envelope.requestId, "Artifact authority is unavailable.");
    deps.followerRegistry.heartbeat(envelope.instanceId, getNowMs());
    let issued = false, messageId: number | undefined;
    const outcome = (effect: "not-issued" | "rejected" | "unknown" | "sent", reason: string, messageId?: number): TelegramBusEnvelope => ({
      kind: "bus.ack", requestId: Buffer.from(envelope.requestId, "utf8").toString("utf8"), ok: true,
      result: { version: 1, requestId: Buffer.from(envelope.requestId, "utf8").toString("utf8"), registrationIncarnation: Buffer.from(wire.registrationIncarnation, "utf8").toString("utf8"), effect, reason, httpIssued: issued, telegramRejected: effect === "rejected",
        ...(messageId !== undefined ? { messageId } : {}) },
    });
    const reservation = deps.artifactApi!.reserveArtifact!();
    if (!reservation) return outcome("not-issued", "capacity-exceeded");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(300_000, wire.expiresAt - Date.now())));
    timer.unref?.();
    const assertAuthority = () => { if (!authority() || controller.signal.aborted) throw new TelegramApiAuthorityError(issued); };
    try {
      assertAuthority();
      const bytes = Buffer.from(wire.bytesBase64, "base64");
      if (bytes.length !== wire.byteLength) return outcome("not-issued", "source-invalid");
      const result = await deps.artifactApi!.callArtifactBytes!<{ message_id?: number }>({
        chat_id: String(wire.target.chatId), ...(wire.target.threadId !== undefined ? { message_thread_id: String(wire.target.threadId) } : {}),
        ...(wire.caption !== undefined ? { caption: wire.caption } : {}),
      }, bytes, wire.fileName, { artifactReservation: reservation, assertAuthority, signal: controller.signal, onRequestIssued() { issued = true; }, onArtifactMessageId(id) { messageId = id; }, maxAttempts: 1, retryRateLimit: false, retrySafety: "non-idempotent" });
      if (Number.isSafeInteger(result?.message_id) && result.message_id! > 0) messageId = result.message_id;
      assertAuthority();
      if (!messageId) return outcome("unknown", "commit-unknown");
      deps.recordFollowerMessageOwnership?.({ follower: deps.followerRegistry.get(envelope.instanceId)!, chatId: wire.target.chatId, target: wire.target, messageId });
      assertAuthority();
      return outcome("sent", "sent", messageId);
    } catch (error) {
      if (messageId !== undefined) {
        try { const recorded: unknown = deps.recordRuntimeEvent?.("delivery", error, { operation: "artifact-ownership" }); if (recorded) void Promise.resolve(recorded).catch(() => undefined); } catch { /* Never retain raw errors in the ledger. */ }
      }
      return outcome(issued ? isTelegramApiRequestRejected(error, "sendDocument") ? "rejected" : "unknown" : "not-issued",
        issued ? isTelegramApiRequestRejected(error, "sendDocument") ? "transport-rejected" : "commit-unknown" : "invalidated", messageId);
    } finally { clearTimeout(timer); reservation.release(); }
  };
  const runFollowerMutation =
    deps.runFollowerMutation ?? createTelegramBusFollowerMutationRunner();
  /** Rename and reset share one generation- and target-fenced Workspace Thread name change. */
  const changeFollowerThreadName = (
    envelope: Extract<
      TelegramBusEnvelope,
      { kind: "follower.renameThread" | "follower.resetThreadName" }
    >,
    action: "rename" | "reset",
    apply:
      | ((
          follower: TelegramBusFollowerView,
        ) => Promise<{ threadName: string }> | { threadName: string })
      | undefined,
  ): Promise<TelegramBusEnvelope> => {
    const original = deps.followerRegistry.get(envelope.instanceId);
    const epoch = deps.getCurrentLeaderEpoch?.();
    const incarnation = original?.registrationIncarnation;
    const generation = deps.getSessionGeneration?.(), profile = deps.getTelegramProfile?.(), user = deps.getAllowedUserId?.();
    const ownerCurrent = () => deps.getCurrentLeaderEpoch?.() === epoch && deps.getSessionGeneration?.() === generation &&
      deps.getTelegramProfile?.() === profile && deps.getAllowedUserId?.() === user;
    return runFollowerMutation(
      original ?? { instanceId: envelope.instanceId },
      async (): Promise<TelegramBusEnvelope> => {
        const resolved = resolveRegisteredTelegramBusFollower(
          deps.followerRegistry,
          envelope.requestId,
          envelope.instanceId,
          envelope.registrationGeneration,
        );
        if ("rejection" in resolved) return resolved.rejection;
        const follower = resolved.follower;
        if (
          !original || follower.registrationIncarnation !== incarnation || !ownerCurrent() ||
          follower.target?.chatId !== envelope.target.chatId ||
          follower.target?.threadId !== envelope.target.threadId
        )
          return rejectTelegramBusRequest(
            envelope.requestId,
            "Stale Telegram bus follower registration generation.",
          );
        if (
          !hasTelegramBusCapability(
            deps.protocolIdentity,
            TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
          ) ||
          !hasTelegramBusCapability(
            follower.protocol,
            TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
          ) ||
          !apply
        )
          return rejectTelegramBusRequest(
            envelope.requestId,
            `Telegram Workspace Thread ${action} is unavailable.`,
          );
        try {
          const result = await apply(follower);
          if (!ownerCurrent() || !deps.followerRegistry.setThreadName(follower, result.threadName))
            return rejectTelegramBusRequest(
              envelope.requestId,
              "Stale Telegram bus follower registration generation.",
            );
          return {
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: true,
            result,
          };
        } catch (error) {
          return rejectTelegramBusRequest(
            envelope.requestId,
            error instanceof Error
              ? error.message
              : `Telegram Workspace Thread ${action} failed.`,
          );
        }
      },
    );
  };
  const handleAgentRequest = async (
    envelope: Extract<
      TelegramBusEnvelope,
      {
        kind: "follower.resolveAgentTarget" | "follower.routeAgentMessage";
      }
    >,
  ): Promise<TelegramBusEnvelope> => {
    const followerResolution = resolveRegisteredTelegramBusFollower(
      deps.followerRegistry,
      envelope.requestId,
      envelope.instanceId,
      envelope.registrationGeneration,
    );
    if ("rejection" in followerResolution) return followerResolution.rejection;
    const follower = followerResolution.follower;
    if (envelope.kind === "follower.resolveAgentTarget") {
      const target = await deps.resolveAgentTarget?.(
        follower,
        envelope.selector,
      );
      return target
        ? {
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: true,
            result: target,
          }
        : rejectTelegramBusRequest(
            envelope.requestId,
            "Telegram agent target is unavailable or ambiguous.",
          );
    }
    if (!deps.routeAgentMessage) {
      return rejectTelegramBusRequest(
        envelope.requestId,
        "Telegram agent message routing is unavailable.",
      );
    }
    await deps.routeAgentMessage(follower, envelope.message);
    return { kind: "bus.ack", requestId: envelope.requestId, ok: true };
  };
  const routeQueueHandoff = async (
    envelope: Extract<
      TelegramBusEnvelope,
      { kind: "follower.offerQueueHandoff" }
    >,
  ): Promise<TelegramBusEnvelope> => {
    const donorResolution = resolveRegisteredTelegramBusFollower(
      deps.followerRegistry,
      envelope.requestId,
      envelope.instanceId,
      envelope.registrationGeneration,
    );
    if ("rejection" in donorResolution) return donorResolution.rejection;
    const donor = donorResolution.follower;
    const recipient = deps.followerRegistry.get(envelope.recipientInstanceId);
    if (
      !hasTelegramBusCapability(
        deps.protocolIdentity,
        TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
      ) ||
      !hasTelegramBusCapability(
        donor.protocol,
        TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
      ) ||
      !hasTelegramBusCapability(
        recipient?.protocol,
        TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
      )
    ) {
      return rejectTelegramBusRequest(
        envelope.requestId,
        "Telegram queue handoff capability was not negotiated.",
      );
    }
    if (envelope.payload.queueLane === "steer" &&
        ![deps.protocolIdentity, donor.protocol, recipient?.protocol].every(hasTelegramBusSteerQueueHandoffCapability)) {
      return rejectTelegramBusRequest(envelope.requestId, "Steer queue handoff capability was not negotiated.");
    }
    if (
      !recipient?.registrationGeneration ||
      envelope.recipientRegistrationGeneration !==
        recipient.registrationGeneration
    ) {
      return rejectTelegramBusRequest(
        envelope.requestId,
        "Stale Telegram queue handoff recipient registration generation.",
      );
    }
    if (donor.instanceId === recipient.instanceId) {
      return rejectTelegramBusRequest(
        envelope.requestId,
        "Telegram queue handoff recipient must be another runtime.",
      );
    }
    if (hasTelegramBusCapability(donor.protocol, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET) || envelope.routeProof !== undefined) {
      if (!envelope.routeProof || ![deps.protocolIdentity, donor.protocol].every(peer =>
          hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET)) ||
          envelope.routeProof !== queueRouteProof(donor, recipient) ||
          envelope.payload.target?.chatId !== recipient.target?.chatId ||
          envelope.payload.target?.threadId !== recipient.target?.threadId)
        return rejectTelegramBusRequest(envelope.requestId, "Stale Telegram queue target.");
    }
    const sender = deps.followerRegistry.captureRegistration?.(donor.instanceId, envelope.registrationGeneration);
    const receiver = deps.followerRegistry.captureRegistration?.(recipient.instanceId, recipient.registrationGeneration);
    const transport = deps.captureHandoffTransport?.();
    const assertAuthority = () => {
      if (!sender?.() || !receiver?.() || (deps.captureHandoffTransport && !transport?.()))
        throw new Error("Telegram queue forwarding authority changed.");
    };
    assertAuthority();
    if (!deps.verifyHandoffSource?.(donor, recipient, { ...envelope, donorInstanceId: donor.instanceId }))
      return rejectTelegramBusRequest(envelope.requestId, "Unconfirmed Telegram queue handoff source.");
    assertAuthority();
    if (deps.routeQueueHandoff) {
      const result = await deps.routeQueueHandoff(donor, envelope);
      assertAuthority();
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        ...(result !== undefined ? { result } : {}),
      };
    }
    const recipientSocketPath =
      recipient.busSocketPath ??
      getTelegramBusFollowerSocketPath(recipient.instanceId);
    const response = await sendTelegramBusLocalEnvelope({
      socketPath: recipientSocketPath,
      timeoutMs: deps.timeoutMs,
      assertAuthority,
      retry: { attempts: 1, delayMs: 0 },
      envelope: {
        kind: "leader.offerQueueHandoff",
        recipientProof: telegramQueueRecipientProof(recipient.registrationIncarnation, envelope.handoffToken, donor.sessionId, donor.profileKey),
        requestId: envelope.requestId,
        auth: envelope.auth,
        recipientInstanceId: recipient.instanceId,
        recipientRegistrationGeneration: recipient.registrationGeneration,
        donorInstanceId: donor.instanceId,
        donorProcessId: envelope.donorProcessId,
        donorProcessBirthId: envelope.donorProcessBirthId,
        donorSessionGeneration: envelope.donorSessionGeneration,
        donorAcquisitionId: envelope.donorAcquisitionId,
        donorAcquiredAtMs: envelope.donorAcquiredAtMs,
        handoffToken: envelope.handoffToken,
        payload: envelope.payload,
        sentAtMs: envelope.sentAtMs,
      },
    });
    assertAuthority();
    if (response?.kind === "bus.ack" && response.requestId === envelope.requestId && response.ok) {
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: true,
        ...(response.result !== undefined ? { result: response.result } : {}),
      };
    }
    return {
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: false,
      message:
        response?.kind === "bus.ack"
          ? response.message
          : "Telegram queue handoff recipient did not acknowledge staging.",
    };
  };
  const forwardToFollower = async (
    envelope: Extract<
      TelegramBusEnvelope,
      {
        kind:
          | "leader.forwardCallback"
          | "leader.forwardReaction"
          | "leader.forwardMessage"
          | "leader.forwardEditedMessage";
      }
    >,
  ): Promise<TelegramBusEnvelope> => {
    const followerResolution = resolveRegisteredTelegramBusFollower(
      deps.followerRegistry,
      envelope.requestId,
      envelope.recipientInstanceId,
      envelope.recipientRegistrationGeneration,
    );
    if ("rejection" in followerResolution) return followerResolution.rejection;
    const follower = followerResolution.follower;
    const followerSocketPath =
      follower.busSocketPath ??
      getTelegramBusFollowerSocketPath(envelope.recipientInstanceId);
    try {
      const response = await sendTelegramBusLocalEnvelope({
        socketPath: followerSocketPath,
        envelope,
        timeoutMs: deps.timeoutMs,
        retry: getTelegramBusTransportRetryPolicy({
          endpoint: followerSocketPath,
          operation: "operation",
        }),
      });
      if (response?.kind === "bus.ack" && response.ok) {
        return {
          kind: "bus.ack",
          requestId: envelope.requestId,
          ok: true,
          ...(response.result !== undefined ? { result: response.result } : {}),
        };
      }
      const message =
        response?.kind === "bus.ack" ? response.message : undefined;
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: false,
        message: message ?? "Telegram bus follower rejected forwarded update.",
      };
    } catch (error) {
      return {
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Telegram bus follower forwarding failed.",
      };
    }
  };
  return async (envelope) => {
    const trafficClass = getTelegramBusEnvelopeTrafficClass(envelope);
    if (trafficClass === "response") {
      return rejectTelegramBusRequest(
        envelope.requestId,
        "Telegram bus response envelope cannot be used as a request.",
      );
    }
    if (!isTelegramBusEnvelopeAuthorized(envelope, deps.authSecret)) {
      if (envelope.kind === "bus.probe" && deps.classicElectionSecret &&
          isTelegramBusEnvelopeAuthorized(envelope, deps.classicElectionSecret)) {
        return { kind: "bus.ack", requestId: envelope.requestId, ok: false,
          protocol: deps.protocolIdentity, error: { code: "classic-only" } } as const;
      }
      return createUnauthorizedBusAck(envelope.requestId);
    }
    // Only the live incoming sender is evidence of activity. API requests
    // record separately, after their additional native authority checks.
    switch (envelope.kind) {
      case "follower.heartbeat":
      case "follower.disconnect":
      case "follower.setThreadDisplayMode":
      case "follower.renameThread":
      case "follower.resetThreadName":
      case "follower.publishSessionReplacement":
      case "follower.cancelSessionReplacement":
      case "follower.settleSessionReplacement":
      case "follower.offerQueueHandoff":
      case "follower.resolveAgentTarget":
      case "follower.routeAgentMessage":
      case "follower.deliverSelectedMenu": {
        const current = resolveRegisteredTelegramBusFollower(
          deps.followerRegistry,
          envelope.requestId,
          envelope.instanceId,
          envelope.registrationGeneration,
        );
        if ("rejection" in current) return current.rejection;
        if (envelope.kind === "follower.offerQueueHandoff" &&
            (current.follower.pid !== envelope.donorProcessId ||
             current.follower.processBirthId !== envelope.donorProcessBirthId ||
             current.follower.sessionGeneration !== envelope.donorSessionGeneration))
          return rejectTelegramBusRequest(envelope.requestId, "Stale Telegram queue handoff donor identity.");
        deps.followerRegistry.heartbeat(current.follower.instanceId, getNowMs());
        if (envelope.kind === "follower.heartbeat") deps.onFollowerHeartbeat?.(current.follower);
        break;
      }
    }
    switch (envelope.kind) {
      case "bus.probe":
        // Liveness only: no registry, routing, journal or Bot API effect.
        return {
          kind: "bus.ack" as const,
          requestId: envelope.requestId,
          ok: true,
          protocol: deps.protocolIdentity,
        };
      case "follower.register":
      case "follower.restoreWorkspace": {
        const registrationCompatibility = () => getTelegramBusRegistrationCompatibility({
          local: deps.protocolIdentity,
          remote: envelope.registration.protocol,
        });
        const compatibility = registrationCompatibility();
        const readerCompatible = () => (deps.getRequiredWorkspaceReaderCapabilities?.() ?? []).every(capability =>
          hasTelegramBusCapability(deps.protocolIdentity, capability) &&
          hasTelegramBusCapability(envelope.registration.protocol, capability));
        const displayCompatible = () => {
          const mode = deps.getThreadDisplayMode?.() ?? "names";
          if (mode === "names") return true;
          const required = getTelegramBusDisplayModeCapability(mode);
          return hasTelegramBusCapability(deps.protocolIdentity, required) &&
            hasTelegramBusCapability(envelope.registration.protocol, required);
        };
        const restoringWorkspace =
          envelope.kind === "follower.restoreWorkspace";
        const recoverConnection = envelope.kind === "follower.register" && envelope.recoverConnection === true;
        const demandNewConnection =
          envelope.kind === "follower.register" &&
          envelope.demandNewConnection === true;
        const liveConnectionEvictionCompatible = () =>
          supportsTelegramBusLiveConnectionEviction(
            deps.protocolIdentity,
            envelope.registration.protocol,
          );
        const supportsConnectionRecovery = [deps.protocolIdentity, envelope.registration.protocol]
          .every(identity => hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY));
        const supportsWorkspaceAutoConnect =
          hasTelegramBusCapability(
            deps.protocolIdentity,
            TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
          ) &&
          hasTelegramBusCapability(
            envelope.registration.protocol,
            TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
          );
        if (
          !compatibility.compatible ||
          !displayCompatible() ||
          !readerCompatible() ||
          (envelope.registration.cwd !== undefined &&
            envelope.registration.sessionId === undefined) ||
          (restoringWorkspace && !supportsWorkspaceAutoConnect) ||
          (recoverConnection && !supportsConnectionRecovery) ||
          (demandNewConnection && (!liveConnectionEvictionCompatible() ||
            (hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT) &&
             !hasTelegramBusCapability(envelope.registration.protocol, TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT))))
        ) {
          return {
            kind: "bus.ack" as const,
            requestId: envelope.requestId,
            ok: false,
            protocol: deps.protocolIdentity,
            error: { code: "incompatible-protocol" as const },
            message: `Incompatible Telegram bus protocol: ${
              compatibility.reason ??
              (envelope.registration.cwd !== undefined &&
              envelope.registration.sessionId === undefined
                ? "missing-session-identity"
                : "missing-capability")
            }.`,
          };
        }
        // Both bootstraps use the request ID as the new generation; reject before provisioning can replace the old row.
        if (!envelope.registration.registrationGeneration || envelope.registration.registrationGeneration !== envelope.requestId) {
          return {
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: false,
            protocol: deps.protocolIdentity,
            message:
              "Telegram follower registration requires an exact generation.",
          };
        }
        // Capture before either the State wait or the per-follower mutation queue.
        const leaderEpoch = deps.getCurrentLeaderEpoch?.();
        const telegramProfile = deps.getTelegramProfile?.();
        const operatorUserId = deps.getAllowedUserId?.();
        const generation = deps.getSessionGeneration?.();
        const previous = deps.followerRegistry.get(envelope.registration.instanceId)?.registrationIncarnation;
        const assertOwner = (): void => {
          if (deps.getCurrentLeaderEpoch && leaderEpoch === undefined)
            throw new Error("Telegram follower registration requires leader ownership.");
          if (deps.getCurrentLeaderEpoch?.() !== leaderEpoch ||
              deps.getTelegramProfile?.() !== telegramProfile ||
              deps.getAllowedUserId?.() !== operatorUserId || deps.getSessionGeneration?.() !== generation)
            throw new Error("Telegram follower registration lost leader ownership.");
        };
        const assertRegistrationPublishable = (): void => {
          if (!registrationCompatibility().compatible || !readerCompatible())
            throw new Error("Telegram follower registration lost leader ownership.");
          assertOwner();
          if (!displayCompatible())
            throw new Error("Thread display mode changed; update or restart this follower before connecting.");
        };
        const assertPendingOwner = () => {
          assertOwner();
          if (deps.followerRegistry.get(envelope.registration.instanceId)?.registrationIncarnation !== previous)
            throw new Error("Telegram follower registration changed before publication.");
        };
        const assertPending = () => {
          assertPendingOwner();
          assertRegistrationPublishable();
        };
        let confirmRegistration: (() => void) | undefined;
        const registrationOperation = () =>
          runFollowerMutation(envelope.registration, async () => {
            try {
              assertPending();
              const explicitConnect = !restoringWorkspace && (
                recoverConnection ||
                (demandNewConnection && liveConnectionEvictionCompatible())
              );
              let afterPublication: ScheduleFollowerReconciliation | undefined;
              const target = await deps.provisionFollowerTarget?.(
                envelope.registration,
                {
                  existingWorkspaceBindingOnly: restoringWorkspace,
                  ...(recoverConnection ? { recoverConnection: true } : {}),
                  ...(explicitConnect ? { explicitReconnect: true } : {}),
                },
                { assertPending: assertPendingOwner, afterPublication(schedule) { afterPublication = schedule; } },
              );
              if (restoringWorkspace && !target) {
                return {
                  kind: "bus.ack" as const,
                  requestId: envelope.requestId,
                  ok: false,
                  protocol: deps.protocolIdentity,
                  error: { code: "workspace-binding-unavailable" as const },
                  message:
                    "No remembered Telegram Workspace Thread is available.",
                };
              }
              assertPending();
              const registeredTarget = target ?? envelope.registration.target;
              const registeredSlot = target?.slot ?? envelope.registration.slot;
              if (
                deps.provisionFollowerTarget &&
                registeredTarget?.threadId !== undefined &&
                (!registeredSlot || !/^[A-Z]$/u.test(registeredSlot))
              ) {
                throw new Error(
                  "Telegram Thread slot authority is unavailable.",
                );
              }
              let publicationOpen = true;
              let published: TelegramBusFollowerView | undefined;
              const publish = (): void => {
                if (!publicationOpen)
                  throw new Error(
                    "Telegram follower registration publication is no longer available.",
                  );
                publicationOpen = false;
                assertPending();
                published = deps.followerRegistry.register({
                  ...envelope.registration,
                  connectedAtMs: getNowMs(),
                  target: registeredTarget,
                  ...(registeredSlot ? { slot: registeredSlot } : {}),
                  ...((target?.threadName ?? envelope.registration.threadName)
                    ? {
                        threadName:
                          target?.threadName ??
                          envelope.registration.threadName,
                      }
                    : {}),
                });
              };
              try {
                if (deps.commitFollowerRegistration)
                  await deps.commitFollowerRegistration(
                    {
                      registration: envelope.registration,
                      target: registeredTarget,
                      slot: registeredSlot,
                    },
                    publish,
                    assertPendingOwner,
                  );
                else publish();
              } finally {
                publicationOpen = false;
              }
              if (!published)
                throw new Error(
                  "Telegram follower registration publication was not confirmed.",
                );
              assertRegistrationPublishable();
              const follower = deps.followerRegistry.get(
                envelope.registration.instanceId,
              );
              if (!follower)
                throw new Error(
                  "Telegram follower registration changed before acknowledgement.",
                );
              const {
                registrationIncarnation: _publishedArtifactIncarnation,
                lastHeartbeatMs: _publishedHeartbeat,
                connectedAtMs: _publishedAt,
                threadName: _publishedName,
                ...publishedIdentity
              } = published;
              const {
                registrationIncarnation: _artifactIncarnation,
                lastHeartbeatMs: _heartbeat,
                connectedAtMs: _connectedAt,
                threadName: _threadName,
                ...identity
              } = follower;
              if (!isDeepStrictEqual(publishedIdentity, identity))
                throw new Error(
                  "Telegram follower registration changed before acknowledgement.",
                );
              const registry = deps.followerRegistry, capture = registry.captureRegistration, get = registry.get, protocol = deps.protocolIdentity;
              const protocolSnapshot = structuredClone(protocol), apiIncarnation = follower.registrationIncarnation, publishedIncarnation = published.registrationIncarnation;
              const apiRegistration = capture?.call(registry, follower.instanceId, envelope.requestId);
              const assertApiRegistration = () => {
                if (!apiIncarnation || publishedIncarnation !== apiIncarnation || deps.followerRegistry !== registry || registry.captureRegistration !== capture || registry.get !== get ||
                  deps.protocolIdentity !== protocol || !isDeepStrictEqual(protocol, protocolSnapshot) || !apiRegistration || apiRegistration() !== true || get.call(registry, follower.instanceId)?.registrationIncarnation !== apiIncarnation)
                  throw new Error("Telegram API registration changed before acknowledgement.");
              };
              assertApiRegistration();
              const displayTitle = deps.getFollowerDisplayTitle?.(follower);
              deps.onFollowerRegistered?.();
              assertApiRegistration();
              afterPublication?.(() => {
                assertOwner();
                if (!isCurrentFollowerTarget(deps.followerRegistry, follower))
                  throw new Error("Telegram follower registration changed before reconciliation.");
              });
              confirmRegistration = assertApiRegistration;
              return {
                kind: "bus.ack" as const,
                requestId: envelope.requestId,
                ok: true,
                protocol: deps.protocolIdentity,
                ...(registeredTarget
                  ? {
                      result: {
                        ...registeredTarget,
                        ...(apiIncarnation ? { apiRegistrationIncarnation: apiIncarnation } : {}),
                        ...(hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT) && hasTelegramBusCapability(follower.protocol, TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT)
                          ? { registrationIncarnation: follower.registrationIncarnation } : {}),
                        ...(displayTitle !== undefined ? { displayTitle } : {}),
                        ...(typeof deps.getThreadCapability?.() === "boolean"
                          ? { threadCapability: deps.getThreadCapability!() }
                          : {}),
                      },
                    }
                  : {}),
              };
            } catch (error) {
              if (
                !restoringWorkspace &&
                deps.runWithWorkspaceCapacity &&
                error instanceof TelegramWorkspaceSlotUnavailableError
              )
                throw error;
              return registrationRejectionAck(
                envelope.requestId,
                error,
                "Telegram bus follower target provisioning failed.",
              );
            }
          });
        const register = () =>
          deps.runWorkspaceAdmission
            ? deps.runWorkspaceAdmission(
                {
                  operationId: `follower-registration:${envelope.requestId}`,
                  operationKind: "workspace.register-follower",
                  assertCurrent: assertOwner,
                  scopes: [{ kind: "profile" }],
                },
                registrationOperation,
              )
            : registrationOperation();
        try {
          const ack = await (
            !restoringWorkspace &&
            demandNewConnection &&
            liveConnectionEvictionCompatible() &&
            deps.runWithWorkspaceCapacity
              ? deps.runWithWorkspaceCapacity(register)
              : register()
          );
          if (ack.ok) {
            assertRegistrationPublishable();
            if (!confirmRegistration) throw new Error("Telegram follower registration was not confirmed.");
            confirmRegistration();
          }
          return ack;
        } catch (error) {
          return registrationRejectionAck(
            envelope.requestId,
            error,
            "Telegram bus follower registration admission failed.",
          );
        }
      }
      case "follower.observeQueueHandoff": {
        // An observation cannot stage work, refresh either client or reopen a retired route.
        const refuse = () => rejectTelegramBusRequest(envelope.requestId, "Telegram queue acknowledgement unavailable.");
        const registry = deps.followerRegistry;
        const donor = registry.get(envelope.instanceId), peer = registry.get(envelope.recipientInstanceId);
        if (!deps.authSecret || !donor || !peer || donor.instanceId === peer.instanceId ||
            donor.registrationGeneration !== envelope.registrationGeneration ||
            peer.registrationGeneration !== envelope.recipientRegistrationGeneration ||
            envelope.routeProof !== queueRouteProof(donor, peer) ||
            ![deps.protocolIdentity, donor.protocol, peer.protocol].every(protocol =>
              hasTelegramBusCapability(protocol, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF) &&
              hasTelegramBusCapability(protocol, TELEGRAM_BUS_CAPABILITY_QUEUE_ACK))) return refuse();
        const sender = registry.captureRegistration?.(donor.instanceId, donor.registrationGeneration);
        const receiver = registry.captureRegistration?.(peer.instanceId, peer.registrationGeneration);
        const transport = deps.captureHandoffTransport?.();
        const current = () => sender?.() && receiver?.() && transport?.();
        if (!current()) return refuse();
        const reply = await sendTelegramBusLocalEnvelope({
          socketPath: peer.busSocketPath ?? getTelegramBusFollowerSocketPath(peer.instanceId),
          timeoutMs: deps.timeoutMs, retry: { attempts: 1, delayMs: 0 },
          assertAuthority() { if (!current()) throw new Error("Telegram queue acknowledgement route changed."); },
          envelope: { kind: "leader.observeQueueHandoff", requestId: envelope.requestId, auth: deps.authSecret,
            offerRequestId: envelope.offerRequestId, offerProof: envelope.offerProof, donorInstanceId: donor.instanceId, recipientInstanceId: peer.instanceId,
            recipientRegistrationGeneration: peer.registrationGeneration },
        });
        return current() && reply?.kind === "bus.ack" && reply.ok && reply.requestId === envelope.requestId ? reply : refuse();
      }
      case "follower.resolveQueueTarget": {
        // Read-only: neither a heartbeat nor permission to route a later offer.
        const refuse = () => rejectTelegramBusRequest(envelope.requestId, "Telegram queue target unavailable.");
        const registry = deps.followerRegistry;
        const caller = resolveRegisteredTelegramBusFollower(registry, envelope.requestId,
          envelope.instanceId, envelope.registrationGeneration);
        if (!deps.authSecret || "rejection" in caller || ![deps.protocolIdentity, caller.follower.protocol].every(peer =>
          hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET) &&
          hasTelegramBusCapability(peer, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF))) return refuse();
        const sender = registry.captureRegistration?.(envelope.instanceId, envelope.registrationGeneration);
        const current = deps.captureHandoffTransport?.();
        if (!sender || !current?.()) return refuse();
        const peer = registry.getByTarget(envelope.target);
        if (!peer || peer.instanceId === envelope.instanceId || !peer.registrationIncarnation) return refuse();
        const { target, protocol, instanceId, registrationGeneration, profileKey, sessionId, pid, processBirthId, sessionGeneration } = peer;
        // Provisioned targets may carry slot/title metadata; project only the wire address.
        const result = parseTelegramBusQueueTarget({ target: { chatId: target?.chatId, threadId: target?.threadId },
          routeProof: queueRouteProof(caller.follower, peer), protocol, instanceId, registrationGeneration, profileKey, sessionId, pid, processBirthId, sessionGeneration });
        if (!result || !current() || !sender() ||
            registry.get(instanceId)?.registrationIncarnation !== peer.registrationIncarnation) return refuse();
        return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result };
      }
      case "follower.offerQueueHandoff":
        return routeQueueHandoff(envelope);
      case "follower.setThreadDisplayMode": {
        const epoch = deps.getCurrentLeaderEpoch?.();
        const follower = deps.followerRegistry.get(envelope.instanceId);
        const incarnation = follower?.registrationIncarnation, target = follower?.target && { ...follower.target };
        const current = () => {
          const live = deps.followerRegistry.get(envelope.instanceId);
          return epoch !== undefined && deps.getCurrentLeaderEpoch?.() === epoch &&
            !!live && live.registrationGeneration === envelope.registrationGeneration &&
            live.registrationIncarnation === incarnation && isDeepStrictEqual(live.target, target);
        };
        const requiredCapability = getTelegramBusDisplayModeCapability(envelope.mode);
        if (
          !current() ||
          !follower?.registrationGeneration ||
          !deps.applyThreadDisplayMode ||
          !hasTelegramBusCapability(
            deps.protocolIdentity,
            requiredCapability,
          ) ||
          !hasTelegramBusCapability(follower.protocol, requiredCapability)
        ) {
          return rejectTelegramBusRequest(
            envelope.requestId,
            "Thread display settings require current registration and compatible leader authority.",
          );
        }
        try {
          await deps.applyThreadDisplayMode(envelope.mode, current);
          if (!current())
            throw new Error(
              "Thread display setting completed for a stale registration.",
            );
          return {
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: true,
            result: { mode: envelope.mode },
          };
        } catch (error) {
          return {
            kind: "bus.ack",
            requestId: envelope.requestId,
            ok: false,
            message:
              error instanceof Error
                ? error.message
                : "Thread display setting was not fully applied.",
          };
        }
      }
      case "follower.renameThread":
        return changeFollowerThreadName(
          envelope,
          "rename",
          deps.renameFollowerThread &&
            ((follower) =>
              deps.renameFollowerThread!(follower, envelope.threadName)),
        );
      case "follower.resetThreadName":
        return changeFollowerThreadName(
          envelope,
          "reset",
          deps.resetFollowerThreadName,
        );
      case "follower.publishSessionReplacement":
      case "follower.cancelSessionReplacement":
      case "follower.settleSessionReplacement": {
        const registeredFollower = deps.followerRegistry.get(envelope.instanceId);
        const epoch = deps.getCurrentLeaderEpoch?.(), generation = deps.getSessionGeneration?.();
        const profile = deps.getTelegramProfile?.(), operator = deps.getAllowedUserId?.();
        const isCurrent = () => epoch !== undefined && deps.getCurrentLeaderEpoch?.() === epoch &&
          deps.getSessionGeneration?.() === generation && deps.getTelegramProfile?.() === profile &&
          deps.getAllowedUserId?.() === operator && !!registeredFollower &&
          isCurrentFollowerTarget(deps.followerRegistry, registeredFollower);
        return runFollowerMutation(
          registeredFollower ?? { instanceId: envelope.instanceId },
          async () => {
            const publish =
              envelope.kind === "follower.publishSessionReplacement";
            const operation = publish
              ? deps.publishFollowerSessionReplacement
              : envelope.kind === "follower.cancelSessionReplacement"
                ? deps.cancelFollowerSessionReplacement : deps.settleFollowerSessionReplacement;
            const follower = registeredFollower;
            if (
              !follower?.registrationGeneration ||
              follower.registrationGeneration !==
                envelope.registrationGeneration ||
              !isCurrent() ||
              !operation ||
              !hasTelegramBusCapability(
                deps.protocolIdentity,
                TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
              ) ||
              !hasTelegramBusCapability(
                follower.protocol,
                TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
              )
            ) {
              return rejectTelegramBusRequest(
                envelope.requestId,
                "Telegram session replacement requires current follower registration and compatible leader authority.",
              );
            }
            try {
              const committed = await operation(
                follower,
                envelope.intent,
                isCurrent,
              );
              if (!committed || !isCurrent()) {
                return {
                  kind: "bus.ack" as const,
                  requestId: envelope.requestId,
                  ok: false,
                  message: publish
                    ? "Telegram session replacement intent was not persisted."
                    : "Telegram session replacement intent was not claimed.",
                };
              }
              return {
                kind: "bus.ack" as const,
                requestId: envelope.requestId,
                ok: true,
                result: { committed: true },
              };
            } catch (error) {
              return {
                kind: "bus.ack" as const,
                requestId: envelope.requestId,
                ok: false,
                message:
                  error instanceof Error
                    ? error.message
                    : "Telegram session replacement request failed.",
              };
            }
          },
        );
      }
      case "follower.disconnect": {
        const registeredFollower = deps.followerRegistry.get(
          envelope.instanceId,
        );
        const generation = deps.getSessionGeneration?.(), epoch = deps.getCurrentLeaderEpoch?.();
        const current = () => !!registeredFollower && deps.getSessionGeneration?.() === generation &&
          deps.getCurrentLeaderEpoch?.() === epoch && isCurrentFollowerTarget(deps.followerRegistry, registeredFollower);
        return runFollowerMutation(
          registeredFollower ?? { instanceId: envelope.instanceId },
          async () => {
            const follower = deps.followerRegistry.get(envelope.instanceId);
            if (!follower) {
              return rejectTelegramBusRequest(
                envelope.requestId,
                "Unknown Telegram bus follower instance.",
              );
            }
            if (
              !current() || !follower.registrationGeneration ||
              !envelope.registrationGeneration ||
              envelope.registrationGeneration !==
                follower.registrationGeneration
            ) {
              return rejectTelegramBusRequest(
                envelope.requestId,
                "Stale Telegram bus follower registration generation.",
              );
            }
            await deps.onFollowerDisconnected?.(follower);
            if (!current()) {
              return rejectTelegramBusRequest(
                envelope.requestId,
                "Stale Telegram bus follower registration generation.",
              );
            }
            deps.followerRegistry.remove(follower.instanceId);
            return {
              kind: "bus.ack" as const,
              requestId: envelope.requestId,
              ok: true,
            };
          },
        );
      }
      case "follower.heartbeat": {
        const follower = deps.followerRegistry.get(envelope.instanceId);
        const displayTitle = follower
          ? deps.getFollowerDisplayTitle?.(follower)
          : undefined;
        const threadCapability = follower ? deps.getThreadCapability?.() : undefined;
        return follower
          ? {
              kind: "bus.ack",
              requestId: envelope.requestId,
              ok: true,
              result: {
                ...(displayTitle !== undefined ? { displayTitle } : {}),
                ...(threadCapability !== undefined ? { threadCapability } : {}),
                eligibleElectionSlots: deps.followerRegistry
                  .list()
                  .filter(
                    (candidate) => candidate.instanceId !== deps.leaderInstanceId &&
                      (!deps.protocolIdentity.capabilities.includes(TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION) ||
                        candidate.protocol?.capabilities.includes(TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION)),
                  )
                  .map((candidate) => candidate.slot)
                  .filter(
                    (slot): slot is string =>
                      typeof slot === "string" && /^[A-Z]$/.test(slot),
                  )
                  .sort(),
              },
            }
          : rejectTelegramBusRequest(
              envelope.requestId,
              "Unknown Telegram bus follower instance.",
            );
      }
      case "follower.resolveAgentTarget":
      case "follower.routeAgentMessage":
        return handleAgentRequest(envelope);
      case "leader.forwardCallback":
      case "leader.forwardReaction":
      case "leader.forwardMessage":
      case "leader.forwardEditedMessage":
        return forwardToFollower(envelope);
      case "follower.deliverSelectedMenu": {
        const deliver = deps.selectedMenuDelivery,
          secret = deps.authSecret,
          protocol = structuredClone(deps.protocolIdentity);
        const current = () =>
          !!secret &&
          deps.authSecret === secret &&
          deps.selectedMenuDelivery === deliver &&
          isDeepStrictEqual(deps.protocolIdentity, protocol) &&
          hasTelegramBusCapability(
            protocol,
            TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
          );
        if (!deliver || !current())
          return rejectTelegramBusRequest(
            envelope.requestId,
            "Selected-menu delivery is unavailable.",
          );
        return deliver(structuredClone(envelope), current);
      }
      case "follower.callApi":
        if (envelope.method === "sendArtifactDocument") return sendArtifact(envelope);
        return handleFollowerApiCall(envelope, deps, getNowMs);
      case "follower.channelOperation":
        return handleFollowerChannelOperation(envelope, deps, getNowMs);
      default:
        return rejectTelegramBusRequest(
          envelope.requestId,
          "Telegram bus envelope is not handled by this leader.",
        );
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function handleFollowerChannelOperation(
  envelope: Extract<TelegramBusEnvelope, { kind: "follower.channelOperation" }>,
  deps: TelegramBusLeaderEnvelopeHandlerDeps,
  getNowMs: () => number,
): Promise<TelegramBusEnvelope> | TelegramBusEnvelope {
  const authoring = deps.channelAuthoring, captureTransport = deps.captureApiTransport;
  const reject = (message: string) => rejectTelegramBusRequest(envelope.requestId, message);
  if (!authoring || !authoring.hostClient || !deps.authSecret ||
      !isTelegramBusEnvelopeAuthorized(envelope, deps.authSecret) ||
      !hasTelegramBusCapability(deps.protocolIdentity, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING) ||
      !captureTransport) return reject("Telegram channel authoring is unavailable.");
  const currentFollower = resolveRegisteredTelegramBusFollower(
    deps.followerRegistry, envelope.requestId, envelope.instanceId, envelope.registrationGeneration);
  if ("rejection" in currentFollower) return currentFollower.rejection;
  const follower = currentFollower.follower, host = authoring.hostClient;
  const transport = captureTransport();
  const registry = deps.followerRegistry, captureRegistration = registry.captureRegistration;
  const registrationCurrent = captureRegistration?.call(registry, follower.instanceId, envelope.registrationGeneration);
  if (!transport || transport() !== true || !registrationCurrent || registrationCurrent() !== true ||
      !hasTelegramBusCapability(follower.protocol, TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING) ||
      !getTelegramBusProtocolCompatibility({ local: deps.protocolIdentity, remote: follower.protocol }).compatible ||
      !matchesTelegramBusWorkerHost(follower, host) || deps.leaderInstanceId !== host.instanceId ||
      follower.registrationIncarnation !== envelope.registrationIncarnation ||
      (follower.target?.chatId !== undefined && deps.getAllowedUserId && follower.target.chatId !== deps.getAllowedUserId()))
    return reject("Original elected host channel authority is unavailable.");
  const epoch = deps.getCurrentLeaderEpoch?.(), profile = deps.getTelegramProfile?.(), operator = deps.getAllowedUserId?.();
  const protocol = structuredClone(deps.protocolIdentity);
  const authoringPort = authoring;
  let lost = false, checking = false;
  const assertCurrent = () => {
    if (lost || checking) { lost = true; throw new Error("Original elected host channel authority is unavailable."); }
    checking = true;
    try {
      const live = registry.get(follower.instanceId);
      if (deps.channelAuthoring !== authoring || deps.captureApiTransport !== captureTransport ||
          deps.followerRegistry !== registry || registry.captureRegistration !== captureRegistration ||
          (deps.getCurrentLeaderEpoch && deps.getCurrentLeaderEpoch() !== epoch) ||
          deps.getTelegramProfile?.() !== profile || deps.getAllowedUserId?.() !== operator ||
          !isDeepStrictEqual(deps.protocolIdentity, protocol) || transport() !== true || registrationCurrent() !== true ||
          !live || !matchesTelegramBusWorkerHost(live, host) || live.registrationGeneration !== envelope.registrationGeneration ||
          live.registrationIncarnation !== envelope.registrationIncarnation)
        throw new Error("Original elected host channel authority is unavailable.");
    } catch (error) { lost = true; throw error; }
    finally { checking = false; }
  };
  const operation = envelope.operation;
  const mutation = operation.kind === "editText" || operation.kind === "editCaption" || operation.kind === "delete"
    ? operation : undefined;
  const observation = operation.kind === "getChat" || operation.kind === "sendText" || operation.kind === "sendMedia"
    ? operation : undefined;
  const validateObserved = (value: unknown): TelegramBusObservedChannel => {
    const raw = asRecord(value), id = raw?.id, type = raw?.type, username = raw?.username, title = raw?.title;
    if (!observation) throw new Error("Telegram channel identity is unconfirmed.");
    const expectedChannelId = "channelId" in observation ? observation.channelId : undefined;
    if (!raw || type !== "channel" || typeof id !== "number" || !Number.isSafeInteger(id) || id >= 0 ||
        (typeof observation.channel === "number"
          ? id !== observation.channel
          : typeof username !== "string" || username.toLowerCase() !== observation.channel.slice(1).toLowerCase()) ||
        (expectedChannelId !== undefined && id !== expectedChannelId) ||
        (username !== undefined && (typeof username !== "string" || !/^[A-Za-z0-9_]{5,32}$/u.test(username))) ||
        (title !== undefined && (typeof title !== "string" || title.length === 0 || title.length > 255)))
      throw new Error("Telegram channel identity is unconfirmed.");
    return {
      id,
      type: "channel",
      ...(typeof username === "string" ? { username } : {}),
      ...(typeof title === "string" ? { title } : {}),
    };
  };
  const validateMutation = (value: unknown): {
    channelId: number; messageId: number; text?: string; caption?: string;
    requestedChannel?: TelegramBusChannelTarget;
  } => {
    const raw = asRecord(value);
    if (!mutation || !raw || raw.channelId !== mutation.channelId || raw.messageId !== mutation.messageId)
      throw new Error("Telegram channel mutation identity is unconfirmed.");
    const requested = raw.requestedChannel;
    const requestedChannel = typeof requested === "number" && Number.isSafeInteger(requested) && requested < 0
      ? requested
      : typeof requested === "string" && /^@[A-Za-z0-9_]{5,32}$/u.test(requested)
        ? requested as `@${string}` : undefined;
    const identity = { channelId: mutation.channelId, messageId: mutation.messageId,
      ...(requestedChannel !== undefined ? { requestedChannel } : {}) };
    if (mutation.kind === "editText") {
      if (raw.text !== mutation.text || typeof raw.text !== "string") throw new Error("Telegram channel mutation content is unconfirmed.");
      return { ...identity, text: mutation.text };
    }
    if (mutation.kind === "editCaption") {
      if (raw.caption !== mutation.caption || typeof raw.caption !== "string") throw new Error("Telegram channel mutation content is unconfirmed.");
      return { ...identity, caption: mutation.caption };
    }
    if (raw.text !== undefined || raw.caption !== undefined) throw new Error("Telegram channel mutation content is unconfirmed.");
    return identity;
  };
  const apiMethod = operation.kind === "sendText" ? "sendRichMessage"
    : operation.kind === "sendMedia" ? (operation.mediaKind === "photo" ? "sendPhoto" : "sendVideo")
    : operation.kind === "editText" ? "editMessageText"
    : operation.kind === "editCaption" ? "editMessageCaption"
    : operation.kind === "delete" ? "deleteMessage" : "getChat";
  try { assertCurrent(); } catch { return reject("Original elected host channel authority is unavailable."); }
  return (async () => {
    let observed: TelegramBusObservedChannel | undefined;
    let confirmed: { channelId: number; messageId: number; text?: string; caption?: string;
      requestedChannel?: TelegramBusChannelTarget } | undefined;
    try {
      if (mutation) {
        confirmed = validateMutation(await authoringPort.authorizeChannelMutation(mutation));
      } else if (observation) {
        const expectedChannelId = "channelId" in observation ? observation.channelId : undefined;
        observed = validateObserved(await authoringPort.authorizeAndObserveChannel({
          channel: observation.channel, ...(expectedChannelId !== undefined ? { expectedChannelId } : {}),
        }));
      }
      assertCurrent();
    } catch { return reject(mutation ? "Telegram channel mutation authorization is unavailable." : "Telegram channel authorization is unavailable."); }
    if (operation.kind === "getChat") {
      return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result: observed } as const;
    }
    try { deps.followerRegistry.heartbeat(follower.instanceId, getNowMs()); } catch { /* Presence never grants authority. */ }
    let result: unknown;
    try {
      result = operation.kind === "sendText"
        ? await authoringPort.sendText({ channel: observed!.id, requestedChannel: operation.channel, markdown: operation.markdown,
            ...(operation.replyMarkup ? { replyMarkup: operation.replyMarkup } : {}) })
        : operation.kind === "sendMedia"
          ? await authoringPort.sendMedia({ channel: observed!.id, requestedChannel: operation.channel, mediaKind: operation.mediaKind,
              fileName: operation.fileName, mediaPath: operation.mediaPath, caption: operation.caption,
              ...(operation.replyMarkup ? { replyMarkup: operation.replyMarkup } : {}) })
          : operation.kind === "editText"
            ? await authoringPort.editText({ channelId: confirmed!.channelId, messageId: confirmed!.messageId, text: confirmed!.text!,
                ...(confirmed!.requestedChannel !== undefined ? { requestedChannel: confirmed!.requestedChannel } : {}) })
            : operation.kind === "editCaption"
              ? await authoringPort.editCaption({ channelId: confirmed!.channelId, messageId: confirmed!.messageId, caption: confirmed!.caption!,
                  ...(confirmed!.requestedChannel !== undefined ? { requestedChannel: confirmed!.requestedChannel } : {}) })
              : await authoringPort.deleteMessage({ channelId: confirmed!.channelId, messageId: confirmed!.messageId,
                  ...(confirmed!.requestedChannel !== undefined ? { requestedChannel: confirmed!.requestedChannel } : {}) });
      assertCurrent();
    } catch (error) {
      if (lost || error instanceof Error && error.message === "Original elected host channel authority is unavailable.")
        return { kind: "bus.ack", requestId: envelope.requestId, ok: false, message: "Telegram channel operation authority was lost.",
          error: { code: "commit-unknown", method: apiMethod } } as const;
      return { kind: "bus.ack", requestId: envelope.requestId, ok: false, message: "Telegram channel operation did not complete.",
        error: { code: "commit-unknown", method: apiMethod } } as const;
    }
    return { kind: "bus.ack", requestId: envelope.requestId, ok: true, result } as const;
  })();
}

function getFollowerApiMethodAndBody(
  envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>,
): {
  apiMethod: string;
  body?: Record<string, unknown>;
} {
  if (envelope.method === "call" || envelope.method === "callMultipart") {
    return {
      apiMethod: typeof envelope.args[0] === "string" ? envelope.args[0] : "",
      body: asRecord(envelope.args[1]),
    };
  }
  return { apiMethod: envelope.method, body: asRecord(envelope.args[0]) };
}

function getSentMessageIds(result: unknown): number[] {
  const values = Array.isArray(result) ? result : [result];
  return values
    .map((value) => asInteger(asRecord(value)?.message_id))
    .filter((messageId): messageId is number => messageId !== undefined);
}

function recordFollowerApiMessageOwnership(input: {
  envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>;
  follower: TelegramBusFollowerView;
  result: unknown;
  record?: TelegramBusFollowerMessageOwnershipRecorder;
}): void {
  if (!input.record) return;
  const { apiMethod, body } = getFollowerApiMethodAndBody(input.envelope);
  if (
    apiMethod !== "sendMessage" &&
    apiMethod !== "sendRichMessage" &&
    apiMethod !== "sendPhoto" &&
    apiMethod !== "sendDocument" &&
    apiMethod !== "sendVoice" &&
    apiMethod !== "sendMediaGroup"
  ) {
    return;
  }
  // Business messages have a separate namespace even when all numeric locators equal a bot-chat message.
  if (body && Object.hasOwn(body, "business_connection_id") || (Array.isArray(input.result) ? input.result : [input.result]).some(value => {
    const message = asRecord(value); return message && Object.hasOwn(message, "business_connection_id");
  })) return;
  const chatId = asInteger(body?.chat_id) ?? input.follower.target?.chatId;
  if (chatId === undefined) return;
  const threadId =
    asInteger(body?.message_thread_id) ?? (chatId === input.follower.target?.chatId ? input.follower.target.threadId : undefined);
  const target = threadId !== undefined ? { chatId, threadId } : { chatId };
  for (const messageId of getSentMessageIds(input.result)) {
    input.record({
      follower: input.follower,
      chatId,
      messageId,
      target,
    });
  }
}

async function handleFollowerApiCall(
  envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>,
  deps: TelegramBusLeaderEnvelopeHandlerDeps,
  getNowMs: () => number,
): Promise<TelegramBusEnvelope> {
  const initial = getFollowerApiMethodAndBody(envelope);
  if (Object.hasOwn(envelope, "attachmentRegistrationIncarnation") ||
      initial.apiMethod === "sendMessage" && getTelegramAttachmentControlId(initial.body?.reply_markup))
    return rejectTelegramBusRequest(envelope.requestId, "Attachment publication is unavailable.");
  const input = initial.apiMethod === "sendMessage" && getTelegramTextInputControlId(initial.body?.reply_markup);
  const scopedApi = isTelegramBusGuardedCall(envelope.method, envelope.args, !!input);
  if (envelope.apiRegistrationIncarnation !== undefined && !scopedApi)
    return rejectTelegramBusRequest(envelope.requestId, "Original API registration is unavailable.");
  // Unscoped calls retain transport authority without acquiring a guarded publication scope.
  const transportCapture = !input && !scopedApi ? deps.captureApiTransport : undefined, originalCall = deps.callApi;
  let ordinaryTransport: (() => boolean) | undefined, transportLost = false, transportChecking = false, transportIssued = false;
  const assertTransport = () => {
    if (transportLost || transportChecking) { transportLost = true; throw new TelegramApiAuthorityError(transportIssued); }
    transportChecking = true;
    try {
      if (deps.captureApiTransport !== transportCapture || deps.callApi !== originalCall || ordinaryTransport?.() !== true ||
          deps.captureApiTransport !== transportCapture || deps.callApi !== originalCall || transportLost)
        throw new TelegramApiAuthorityError(transportIssued);
    } catch (error) { transportLost = true; throw error; }
    finally { transportChecking = false; }
  };
  if (transportCapture) {
    try { ordinaryTransport = transportCapture(); assertTransport(); }
    catch { return rejectTelegramBusRequest(envelope.requestId, "Original follower API transport authority is unavailable."); }
    envelope = structuredClone(envelope);
  }
  if (input || scopedApi) envelope = structuredClone(envelope);
  const followerResolution = resolveRegisteredTelegramBusFollower(
    deps.followerRegistry,
    envelope.requestId,
    envelope.instanceId,
    envelope.registrationGeneration,
  );
  if ("rejection" in followerResolution) return followerResolution.rejection;
  const follower = followerResolution.follower;
  let assertBroker: ((authorize?: boolean) => void) | undefined, brokerArgs: unknown[] | undefined, brokerIssued = false, brokerInvoked = false, brokerCompleted = false;
  let brokerProtocol: TelegramBusProtocolIdentity | undefined;
  if (scopedApi) {
    const ports = { registry: deps.followerRegistry, capture: deps.followerRegistry.captureRegistration, transport: deps.captureApiTransport,
      authorize: deps.authorizeFollowerApiCall, call: deps.callApi, record: deps.recordFollowerMessageOwnership, secret: deps.authSecret,
      epoch: deps.getCurrentLeaderEpoch, profile: deps.getTelegramProfile, operator: deps.getAllowedUserId, protocol: deps.protocolIdentity };
    try {
      if (!ports.secret || !isTelegramBusEnvelopeAuthorized(envelope, ports.secret) || !ports.authorize) throw new Error("Original follower API authority is unavailable.");
      const registration = ports.capture?.call(ports.registry, follower.instanceId, envelope.registrationGeneration!), transport = ports.transport?.();
      const epoch = ports.epoch?.(), profile = ports.profile?.() ?? "default", operator = ports.operator?.(), protocol = structuredClone(ports.protocol);
      if (!registration || !transport || !ports.profile || epoch === undefined || !profile || !Number.isSafeInteger(operator) || operator! <= 0 || follower.target?.chatId !== operator)
        throw new Error("Original follower API authority is unavailable.");
      const apiIncarnation = follower.registrationIncarnation;
      if (!apiIncarnation || envelope.apiRegistrationIncarnation !== apiIncarnation ||
          ![protocol, follower.protocol].every(identity => hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY) &&
            hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY)))
        throw new Error("Original API registration is unavailable.");
      brokerProtocol = protocol;
      const originalArgs = structuredClone(envelope.args), original = structuredClone(follower);
      brokerArgs = structuredClone(envelope.args);
      const nativeArgs = brokerArgs;
      let lost = false, checking = false;
      const bound = () => !lost && deps.followerRegistry === ports.registry && ports.registry.captureRegistration === ports.capture && deps.captureApiTransport === ports.transport &&
        deps.authorizeFollowerApiCall === ports.authorize && deps.callApi === ports.call && deps.recordFollowerMessageOwnership === ports.record && deps.authSecret === ports.secret &&
        deps.getCurrentLeaderEpoch === ports.epoch && deps.getTelegramProfile === ports.profile && deps.getAllowedUserId === ports.operator && deps.protocolIdentity === ports.protocol;
      const current = () => bound() && envelope.apiRegistrationIncarnation === apiIncarnation && ports.epoch?.() === epoch && (ports.profile?.() ?? "default") === profile && ports.operator?.() === operator &&
        isDeepStrictEqual(ports.protocol, protocol) && nativeArgs.length === originalArgs.length && isDeepStrictEqual(nativeArgs.slice(0, 2), originalArgs.slice(0, 2)) && bound();
      assertBroker = (authorize = true) => {
        if (lost || checking) { lost = true; throw new TelegramApiAuthorityError(brokerIssued); }
        checking = true;
        try {
          if (!current() || registration() !== true || transport() !== true || authorize && !ports.authorize!({ follower: structuredClone(original), method: envelope.method, args: structuredClone(originalArgs) }))
            throw new TelegramApiAuthorityError(brokerIssued);
          if (transport() !== true || !current() || registration() !== true || !bound()) throw new TelegramApiAuthorityError(brokerIssued);
        } catch (error) { lost = true; throw error; }
        finally { checking = false; }
      };
      nativeArgs[2] = { ...asRecord(nativeArgs[2]), assertAuthority: assertBroker, onRequestIssued() { brokerIssued = true; },
        maxAttempts: 1, retryRateLimit: false, retrySafety: "non-idempotent" };
      assertBroker(false);
    } catch { return rejectTelegramBusRequest(envelope.requestId, "Original follower API authority is unavailable."); }
  }
  if (!scopedApi) deps.followerRegistry.heartbeat(envelope.instanceId, getNowMs());
  if (
    deps.authorizeFollowerApiCall &&
    !deps.authorizeFollowerApiCall({
      follower: scopedApi ? structuredClone(follower) : follower,
      method: envelope.method,
      args: scopedApi ? structuredClone(envelope.args) : envelope.args,
    })
  ) {
    if (assertBroker) {
      try { assertBroker(false); }
      catch { return rejectTelegramBusRequest(envelope.requestId, "Original follower API authority is unavailable."); }
    }
    const apiMethod = getFollowerApiMethodAndBody(envelope).apiMethod;
    return {
      ...rejectTelegramBusRequest(
        envelope.requestId,
        TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE,
      ),
      ...(brokerProtocol ? { protocol: brokerProtocol } : {}),
      // Only this pre-dispatch authorizer refusal certifies that the API method was not called.
      ...(/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(apiMethod)
        ? { error: { code: "follower-api-not-allowed" as const, method: apiMethod } }
        : {}),
    };
  }
  if (!deps.callApi) {
    return rejectTelegramBusRequest(
      envelope.requestId,
      "Telegram bus leader does not expose API calling.",
    );
  }
  try {
    if (transportCapture) assertTransport();
    let recordInput: ((messageId: number) => void) | undefined, assertInputReceiver: (() => void) | undefined;
    if (input) {
      const { apiMethod, body } = getFollowerApiMethodAndBody(envelope);
      if (apiMethod !== "sendMessage" || getTelegramTextInputControlId(body?.reply_markup) !== input ||
          !Number.isSafeInteger(body?.chat_id) || (body!.chat_id as number) <= 0 ||
          body?.message_thread_id !== undefined && (!Number.isSafeInteger(body.message_thread_id) || (body.message_thread_id as number) <= 0)) {
        throw new Error("Text Input publication target is unavailable.");
      }
      const target = Object.freeze({ chatId: body!.chat_id as number,
        ...(body?.message_thread_id !== undefined ? { threadId: body.message_thread_id as number } : {}) });
      const query = deps.getTextInputReceiverBotId;
      const read = query ? (candidate: Readonly<TelegramTarget>) => query(follower, candidate) : undefined;
      const botId = readTelegramTextInputReceiverBotId(read, target);
      if (botId === undefined) throw new Error("Text Input receiver is unavailable.");
      assertInputReceiver = () => {
        if (readTelegramTextInputReceiverBotId(read, target) !== botId) throw new Error("Text Input receiver changed during publication.");
      };
      recordInput = deps.captureInputPublication?.(follower, target);
      if (!recordInput) throw new Error("Text Input publication ownership is unavailable.");
    }
    assertBroker?.();
    if (scopedApi) deps.followerRegistry.heartbeat(envelope.instanceId, getNowMs());
    brokerInvoked = !!assertBroker;
    const transportArgs = transportCapture ? structuredClone(envelope.args) : undefined;
    const index = envelope.method === "call" ? 2 : envelope.method === "callMultipart" ? 5 : undefined;
    if (transportArgs && index !== undefined) {
      const options = asRecord(transportArgs[index]);
      transportArgs[index] = { ...options, assertAuthority: assertTransport, onRequestIssued() {
        transportIssued = true;
        assertTransport();
      } };
    }
    // Only the authenticated download invocation can attest a file failure, never surrounding hooks.
    const incarnation = follower.registrationIncarnation;
    const downloadOwner = envelope.method === "downloadFile" && transportCapture && incarnation &&
      deps.authorizeFollowerApiCall && deps.authSecret && isTelegramBusEnvelopeAuthorized(envelope, deps.authSecret)
      ? deps.followerRegistry.captureRegistration?.(follower.instanceId, envelope.registrationGeneration!) : undefined;
    let result: unknown;
    try {
      if (initial.body && "pi_telegram_group_delivery" in initial.body) {
        if (!assertBroker || !brokerArgs || !deps.callGroupDelivery) throw new TelegramApiAuthorityError(false);
        result = await deps.callGroupDelivery(initial.apiMethod, initial.body, brokerArgs[2] as TelegramApiCallOptions);
      } else if (initial.apiMethod === "telegram.groupHistory") {
        if (!assertBroker || !initial.body || !deps.queryGroupHistory) throw new TelegramApiAuthorityError(false);
        result = deps.queryGroupHistory(initial.body);
      } else result = await deps.callApi(envelope.method, brokerArgs ?? transportArgs ?? envelope.args);
    } catch (error) {
      if (!downloadOwner || !incarnation || !downloadOwner()) throw error;
      assertTransport();
      const download = error instanceof TelegramInboundFileSizeLimitError
        ? { incarnation, kind: "size" as const, sizeBytes: error.sizeBytes, maxBytes: error.maxBytes }
        : error instanceof TelegramCloudFileTooBigError ? { incarnation, kind: "cloud-size" as const }
        : error instanceof TelegramFileIdInvalidError ? { incarnation, kind: "invalid-id" as const }
        : error instanceof TelegramFileContentHttpError ? { incarnation, kind: "http" as const, status: error.status }
        : undefined;
      if (!download || !downloadOwner()) throw error;
      return { kind: "bus.ack", requestId: envelope.requestId, ok: false,
        message: "Telegram file download failed.", error: { code: "download-failed", download } };
    }
    brokerCompleted = !!assertBroker;
    assertBroker?.();
    if (assertBroker && (initial.apiMethod === "sendMessage" || initial.apiMethod === "sendRichMessage")) {
      const body = getFollowerApiMethodAndBody(envelope).body, chatId = asInteger(body?.chat_id), threadId = asInteger(body?.message_thread_id);
      const message = asRecord(result), id = message && Object.getOwnPropertyDescriptor(message, "message_id")?.value;
      const chat = message && Object.getOwnPropertyDescriptor(message, "chat"), thread = message && Object.getOwnPropertyDescriptor(message, "message_thread_id");
      const business = message && Object.getOwnPropertyDescriptor(message, "business_connection_id");
      const echoedChat = asRecord(chat?.value), echoedChatId = echoedChat && Object.getOwnPropertyDescriptor(echoedChat, "id")?.value;
      // Legacy missing target echoes remain independent; explicit contradictory locators cannot own this namespace.
      if (chatId === undefined || body?.message_thread_id !== undefined && (threadId === undefined || threadId <= 0) ||
        !Number.isSafeInteger(id) || id <= 0 || chat && echoedChatId !== chatId ||
        thread && (!Number.isSafeInteger(thread.value) || thread.value <= 0 || thread.value !== threadId) ||
        business && (typeof business.value !== "string" || business.value !== body?.business_connection_id))
        throw new TelegramApiCommitUnknownError(initial.apiMethod, new Error("Original follower publication acknowledgement is unavailable."));
      assertBroker();
    }
    const companionGroup = initial.body && "pi_telegram_group_delivery" in initial.body;
    if (assertBroker && initial.body && !companionGroup) deps.observeSharedResult?.(initial.apiMethod, initial.body, result);
    if (recordInput) {
      try {
        assertInputReceiver?.();
        const messageId = asRecord(result)?.message_id;
        if (!Number.isSafeInteger(messageId) || (messageId as number) <= 0) throw new Error("Publication receipt is unavailable.");
        recordInput(messageId as number);
      } catch (error) {
        throw new TelegramApiCommitUnknownError("sendMessage", error);
      }
    } else if (!companionGroup) recordFollowerApiMessageOwnership({ envelope, follower, result, record: deps.recordFollowerMessageOwnership });
    assertBroker?.();
    return {
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: true,
      ...(brokerProtocol ? { protocol: brokerProtocol } : {}),
      result,
    };
  } catch (error) {
    if (brokerInvoked && !isTelegramApiCommitUnknownError(error) && (brokerIssued || brokerCompleted || !(error instanceof TelegramApiAuthorityError && !error.requestIssued)) &&
      !isTelegramApiRequestRejected(error, initial.apiMethod)) error = new TelegramApiCommitUnknownError(initial.apiMethod, error);
    if (input && error instanceof TelegramApiAuthorityError && error.requestIssued) {
      error = new TelegramApiCommitUnknownError("sendMessage", error);
    }
    const staleTarget = Threads.isTelegramTopicTargetStaleError(error)
      ? getTelegramApiErrorRequestTarget(error)
      : undefined;
    return {
      kind: "bus.ack",
      requestId: envelope.requestId,
      ok: false,
      message:
        error instanceof Error
          ? error.message
          : "Telegram bus API call failed.",
      ...(brokerProtocol ? { protocol: brokerProtocol } : {}),
      ...(brokerProtocol && initial.body?.pi_telegram_group_delivery && initial.apiMethod === "sendMessage" &&
        isTelegramApiRequestRejected(error, initial.apiMethod)
        ? { error: { code: "group-send-rejected" as const, method: initial.apiMethod } }
        : brokerProtocol && (initial.apiMethod === "editMessageText" || initial.apiMethod === "editMessageMedia") &&
        isTelegramApiRequestRejected(error, initial.apiMethod) &&
        (Number(initial.body?.chat_id) < 0 || typeof initial.body?.inline_message_id === "string")
        ? { error: { code: "shared-edit-rejected" as const, method: initial.apiMethod } }
        : staleTarget
        ? {
            error: {
              code: "stale-target" as const,
              chatId: staleTarget.chatId,
              threadId: staleTarget.threadId,
            },
          }
        : isTelegramApiCommitUnknownError(error)
          ? {
              error: {
                code: "commit-unknown" as const,
                method: error.method,
              },
            }
          : {}),
    };
  }
}

export function createTelegramBusLeaderRuntime<TContext>(
  deps: TelegramBusLeaderRuntimeDeps<TContext>,
): TelegramBusLeaderRuntime<TContext> & {
  getPrunedFollower: (instanceId: string) => TelegramBusPrunedFollowerObservation | undefined;
  canDetachColdOwners: () => boolean;
} {
  const getNowMs = deps.getNowMs ?? Date.now;
  const followerPruneIntervalMs = deps.followerPruneIntervalMs ?? 1000;
  const followerStaleAfterMs =
    deps.followerStaleAfterMs ?? TELEGRAM_BUS_FOLLOWER_STALE_AFTER_MS;
  const runFollowerMutation = createTelegramBusFollowerMutationRunner();
  let pruneInterval: ReturnType<typeof setInterval> | undefined;
  let pruneGeneration = 0;
  let prunePromise: Promise<void> | undefined;
  type PreservationObservation = {
    follower: TelegramBusFollowerView;
    operationId: string;
    registration: ReturnType<
      TelegramBusFollowerRegistry["observeUnregistered"]
    >;
    isCurrent: () => boolean;
  };
  const pendingPreservations = new Map<string, PreservationObservation>();
  const forgetPreservation = (
    observation: PreservationObservation | undefined,
  ) => {
    if (!observation) return;
    if (
      pendingPreservations.get(observation.follower.instanceId) === observation
    ) {
      pendingPreservations.delete(observation.follower.instanceId);
    }
    observation.registration.release();
  };
  const stopPruning = () => {
    pruneGeneration += 1;
    for (const observation of pendingPreservations.values())
      forgetPreservation(observation);
    if (pruneInterval) clearInterval(pruneInterval);
    pruneInterval = undefined;
    prunePromise = undefined;
  };
  const recordPruneEvent = (
    error: unknown,
    details: Record<string, unknown>,
  ): void => {
    try {
      deps.recordRuntimeEvent?.("bus", error, details);
    } catch {
      // Prune diagnostics cannot replace lifecycle-owned reconciliation.
    }
  };
  const pruneFollowers = async (expectedGeneration: number) => {
    const epoch = deps.getCurrentLeaderEpoch?.();
    const profile = deps.getTelegramProfile?.();
    const sessionGeneration = deps.getSessionGeneration?.();
    const isCurrent = (): boolean =>
      deps.getSessionGeneration?.() === sessionGeneration &&
      pruneGeneration === expectedGeneration &&
      deps.getTelegramProfile?.() === profile &&
      (!deps.getCurrentLeaderEpoch ||
        (epoch !== undefined && deps.getCurrentLeaderEpoch() === epoch));
    try {
      await localServer.ensureEndpoint();
    } catch (error) {
      recordPruneEvent(error, { phase: "leader-endpoint-recovery" });
    }
    if (pruneGeneration !== expectedGeneration) return;
    for (const observation of pendingPreservations.values()) {
      if (!observation.isCurrent()) forgetPreservation(observation);
    }
    if (!isCurrent()) return;
    const canPreserve = (follower: TelegramBusFollowerView) =>
      !!deps.onFollowerConfirmedDeadPreserved && Number.isSafeInteger(follower.pid) && follower.pid! > 0;
    const attempts: {
      follower: TelegramBusFollowerView;
      observation?: PreservationObservation;
      fresh: boolean;
    }[] = [...pendingPreservations.values()].filter(({ follower }) => canPreserve(follower)).map((observation) => ({
      follower: observation.follower,
      observation,
      fresh: false,
    }));
    const removed = deps.followerRegistry.pruneStale(
      getNowMs(),
      followerStaleAfterMs,
    );
    for (const follower of removed) {
      forgetPreservation(pendingPreservations.get(follower.instanceId));
      let observation: PreservationObservation | undefined;
      if (
        epoch !== undefined &&
        follower.registrationGeneration &&
        (canPreserve(follower) || isTelegramBusEvictionPeerCompatible(deps.protocolIdentity, follower)) &&
        Number.isSafeInteger(follower.target?.threadId) &&
        follower.target!.threadId! > 0
      ) {
        if (pendingPreservations.size < TELEGRAM_WORKSPACE_SLOTS.length) {
          const registration =
            deps.followerRegistry.observeUnregistered(follower);
          let current = true;
          observation = {
            follower,
            registration,
            // Reuse exact admission authority after a lost acquisition acknowledgement.
            operationId: createTelegramWorkspaceAdmissionOperationId(),
            isCurrent() {
              current = current && isCurrent() && registration.isCurrent();
              return current;
            },
          };
          pendingPreservations.set(follower.instanceId, observation);
        } else {
          recordPruneEvent(
            "Telegram follower preservation observation capacity exhausted; retaining binding",
            {
              phase: "follower-preservation-capacity",
              instanceId: follower.instanceId,
            },
          );
        }
      }
      attempts.push({ follower, observation, fresh: true });
    }
    for (const { follower, observation, fresh } of attempts) {
      if (!isCurrent()) return;
      if (observation && !observation.isCurrent()) {
        forgetPreservation(observation);
        continue;
      }
      let processConfirmedDead = false;
      if (
        follower.pid !== undefined &&
        Number.isSafeInteger(follower.pid) &&
        follower.pid > 0 &&
        deps.isFollowerProcessAlive
      ) {
        try {
          processConfirmedDead =
            deps.isFollowerProcessAlive(follower.pid) === false;
        } catch (error) {
          if (fresh)
            recordPruneEvent(error, {
              phase: "follower-process-liveness",
              instanceId: follower.instanceId,
              pid: follower.pid,
            });
        }
      }
      if (!processConfirmedDead) {
        if (fresh)
          recordPruneEvent(
            "Telegram bus follower heartbeat stale; preserving thread binding",
            {
              phase: "follower-pruned",
              instanceId: follower.instanceId,
              processLiveness:
                follower.pid === undefined || !deps.isFollowerProcessAlive
                  ? "unknown"
                  : "alive-or-unknown",
            },
          );
        continue;
      }
      let cleanupEnabled: boolean | undefined;
      try {
        cleanupEnabled = await deps.shouldCleanupConfirmedDeadFollower?.();
      } catch (error) {
        recordPruneEvent(error, {
          phase: "follower-confirmed-dead-cleanup-policy",
          instanceId: follower.instanceId,
          pid: follower.pid,
        });
      }
      if (!isCurrent()) {
        forgetPreservation(observation);
        return;
      }
      const recordPreserved = () =>
        recordPruneEvent(
          "Telegram bus follower process confirmed dead; preserving thread binding",
          {
            phase: "follower-confirmed-dead-preserved",
            instanceId: follower.instanceId,
            pid: follower.pid,
            cleanupEnabled,
          },
        );
      // Deferred observations authorize only non-destructive publication, never deletion retries.
      if (cleanupEnabled === true && !fresh) {
        forgetPreservation(observation);
        recordPreserved();
        continue;
      }
      const onConfirmedDead =
        cleanupEnabled === true
          ? deps.onFollowerConfirmedDead
          : cleanupEnabled === false && observation && canPreserve(follower)
            ? deps.onFollowerConfirmedDeadPreserved
            : undefined;
      if (!onConfirmedDead) {
        if (cleanupEnabled === true) forgetPreservation(observation);
        if (fresh) recordPreserved();
        continue;
      }
      const findReplacement = () =>
        deps.followerRegistry
          .list()
          .find(
            (candidate) =>
              candidate.instanceId === follower.instanceId ||
              (!!follower.profileKey &&
                candidate.profileKey === follower.profileKey) ||
              (!!follower.target &&
                candidate.target?.chatId === follower.target.chatId &&
                candidate.target?.threadId === follower.target.threadId),
          );
      let settled = false;
      try {
        await runFollowerMutation(follower, async () => {
          const isDetached = () =>
            isCurrent() &&
            (!observation || observation.isCurrent()) &&
            !findReplacement() &&
            deps.isFollowerProcessAlive?.(follower.pid!) === false;
          if (!isDetached()) return;
          if (cleanupEnabled === true)
            await deps.onFollowerConfirmedDead!(follower, isDetached);
          else
            settled = await deps.onFollowerConfirmedDeadPreserved!(
              follower,
              isDetached,
              observation!.operationId,
            );
        });
        if (!cleanupEnabled) recordPreserved();
      } catch (error) {
        recordPruneEvent(error, {
          phase: cleanupEnabled
            ? "follower-confirmed-dead-cleanup"
            : "follower-confirmed-dead-preserve",
          instanceId: follower.instanceId,
          pid: follower.pid,
          chatId: follower.target?.chatId,
          threadId: follower.target?.threadId,
        });
      } finally {
        if (
          settled ||
          cleanupEnabled === true ||
          (observation && !observation.isCurrent())
        ) {
          forgetPreservation(observation);
        }
      }
    }
    if (deps.afterFollowerPrune && isCurrent()) deps.afterFollowerPrune();
  };
  const requestPrune = (): Promise<void> => {
    if (prunePromise) return prunePromise;
    const expectedGeneration = pruneGeneration;
    let tracked: Promise<void>;
    tracked = pruneFollowers(expectedGeneration)
      .catch((error) => {
        if (pruneGeneration === expectedGeneration) {
          recordPruneEvent(error, { phase: "follower-prune-owner" });
        }
      })
      .finally(() => {
        if (prunePromise === tracked) prunePromise = undefined;
      });
    prunePromise = tracked;
    return tracked;
  };
  const startPruning = () => {
    stopPruning();
    pruneInterval = setInterval(() => {
      void requestPrune();
    }, followerPruneIntervalMs);
    pruneInterval.unref?.();
  };
  const selectedMenuDelivery = deps.selectedMenuDelivery,
    selectedMenuProtocol = deps.protocolIdentity,
    selectedMenuRegistry = deps.followerRegistry,
    selectedMenuSecret = deps.authSecret;
  const handleEnvelope = createTelegramBusLeaderEnvelopeHandler({
    leaderInstanceId: deps.leaderInstanceId,
    selectedMenuDelivery: selectedMenuDelivery
      ? (input, isCallerCurrent) => {
          const generation = pruneGeneration;
          return selectedMenuDelivery.call(
            deps,
            input,
            () =>
              !!pruneInterval &&
              pruneGeneration === generation &&
              deps.selectedMenuDelivery === selectedMenuDelivery &&
              deps.protocolIdentity === selectedMenuProtocol &&
              deps.followerRegistry === selectedMenuRegistry &&
              deps.authSecret === selectedMenuSecret &&
              isCallerCurrent(),
          );
        }
      : undefined,
    followerRegistry: deps.followerRegistry,
    authSecret: deps.authSecret,
    classicElectionSecret: deps.classicElectionSecret,
    protocolIdentity: deps.protocolIdentity,
    getNowMs,
    captureApiTransport: deps.captureApiTransport,
    captureArtifactTransport: deps.captureArtifactTransport,
    channelAuthoring: deps.channelAuthoring,
    callGroupDelivery: deps.callGroupDelivery,
    queryGroupHistory: deps.queryGroupHistory,
    observeSharedResult: deps.observeSharedResult,
    artifactApi: deps.artifactApi,
    artifactMaxBytes: deps.artifactMaxBytes,
    callApi: deps.callApi,
    authorizeFollowerApiCall: deps.authorizeFollowerApiCall,
    recordFollowerMessageOwnership: deps.recordFollowerMessageOwnership,
    captureInputPublication: deps.captureInputPublication,
    getTextInputReceiverBotId: deps.getTextInputReceiverBotId,
    resolveAgentTarget: deps.resolveAgentTarget,
    routeAgentMessage: deps.routeAgentMessage,
    captureHandoffTransport: deps.captureHandoffTransport,
    verifyHandoffSource: deps.verifyHandoffSource,
    routeQueueHandoff: deps.routeQueueHandoff,
    provisionFollowerTarget: deps.provisionFollowerTarget
      ? (registration, options, authority) => {
          // Same-instance ownership can change in the store before registry publication.
          forgetPreservation(pendingPreservations.get(registration.instanceId));
          return deps.provisionFollowerTarget!(registration, options, authority);
        }
      : undefined,
    commitFollowerRegistration: deps.commitFollowerRegistration,
    onFollowerDisconnected: deps.onFollowerDisconnected,
    renameFollowerThread: deps.renameFollowerThread,
    resetFollowerThreadName: deps.resetFollowerThreadName,
    publishFollowerSessionReplacement: deps.publishFollowerSessionReplacement,
    cancelFollowerSessionReplacement: deps.cancelFollowerSessionReplacement,
    settleFollowerSessionReplacement: deps.settleFollowerSessionReplacement,
    getFollowerDisplayTitle: deps.getFollowerDisplayTitle,
    getThreadCapability: deps.getThreadCapability,
    onFollowerRegistered: deps.onFollowerRegistered,
    onFollowerHeartbeat: deps.onFollowerHeartbeat,
    recordRuntimeEvent: deps.recordRuntimeEvent,
    applyThreadDisplayMode: deps.applyThreadDisplayMode,
    getThreadDisplayMode: deps.getThreadDisplayMode,
    getRequiredWorkspaceReaderCapabilities: deps.getRequiredWorkspaceReaderCapabilities,
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    getSessionGeneration: deps.getSessionGeneration,
    getTelegramProfile: deps.getTelegramProfile,
    getAllowedUserId: deps.getAllowedUserId,
    runFollowerMutation,
    runWorkspaceAdmission: deps.runWorkspaceAdmission,
    runWithWorkspaceCapacity: deps.runWithWorkspaceCapacity,
  });
  const localServer = createTelegramBusLocalServer({
    socketPath: deps.socketPath,
    commitEndpointPublication: deps.commitEndpointPublication,
    recordTransportEvent(phase, details) {
      deps.recordRuntimeEvent?.("bus", `Telegram bus ${phase}`, {
        phase: `leader-${phase}`,
        ...details,
      });
    },
    handleEnvelope: envelope => deps.canServe?.() === false ? undefined : handleEnvelope(envelope),
    canRespond: deps.canServe,
    drainRequestsOnStop: deps.drainRequestsOnStop,
    captureArtifactAuthority: createTelegramBusArtifactAuthorityCapture(deps),
  });
  // The start that owns the endpoint and pruning. A stop clears it; a start that loses it mid-await undoes only what
  // nobody newer owns, so a stop during startup never leaves a stopped leader's endpoint listening.
  let activeStart: { coldOwnersAfterMs?: number } | undefined;
  const stopLocalServer = () => localServer.stop().catch(error => {
    deps.recordRuntimeEvent?.("bus", error, { phase: "stop" });
    if (deps.drainRequestsOnStop) throw error;
  });
  const releaseSupersededStart = async (): Promise<void> => {
    if (activeStart !== undefined) return;
    stopPruning();
    await stopLocalServer();
  };
  return {
    canDetachColdOwners: () => activeStart?.coldOwnersAfterMs !== undefined && getNowMs() >= activeStart.coldOwnersAfterMs,
    getPrunedFollower(instanceId) {
      const observation = pendingPreservations.get(instanceId);
      if (observation?.isCurrent()) return {
        follower: structuredClone(observation.follower),
        isCurrent: observation.isCurrent,
        release: () => forgetPreservation(observation),
      };
    },
    startPolling: async (ctx, automaticStartup, explicitReconnect) => {
      const start = {};
      activeStart = start;
      // Replay durable cleanup before publishing the follower endpoint so a
      // replacement registration cannot reclaim a target while it is deleted.
      try {
        await deps.provisionLeaderTarget?.(ctx, automaticStartup, explicitReconnect, () => activeStart === start);
      } catch (error) {
        // A stopped or superseded startup cannot publish an endpoint or fail its successor.
        if (activeStart !== start) return;
        activeStart = undefined;
        throw error;
      }
      if (activeStart !== start) return;
      await localServer.start();
      if (activeStart !== start) return releaseSupersededStart();
      // A replacement leader must first give existing followers a chance to register.
      activeStart.coldOwnersAfterMs = getNowMs() + followerStaleAfterMs;
      startPruning();
      try {
        await deps.startPolling(ctx);
      } catch (error) {
        if (activeStart !== start) return releaseSupersededStart();
        activeStart = undefined;
        stopPruning();
        await localServer.stop();
        throw error;
      }
      if (activeStart !== start) return releaseSupersededStart();
    },
    stopPolling: async () => {
      activeStart = undefined;
      stopPruning();
      try {
        await deps.stopPolling();
      } finally {
        try { await stopLocalServer(); }
        finally { deps.followerRegistry.clear(); }
      }
    },
  };
}
