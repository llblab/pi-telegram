/**
 * Telegram thread binding helpers
 * Zones: multi-instance bus, Telegram UI threads, durable Workspace state
 * Owns live mappings, Workspace bindings and guarded Restore transitions; routing and transport effects stay outside.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  parseTelegramIntegerId as asInteger,
  getTelegramTargetKey as getTargetRecoveryHintKey,
  areTelegramTargetsEqual as targetMatches,
  type TelegramTarget,
} from "./target.ts";
import {
  isTelegramApiCommitUnknownError,
  TelegramApiAuthorityError,
  TelegramApiCommitUnknownError,
  type TelegramApiCallOptions,
} from "./telegram-api.ts";
import {
  getTelegramTopicName as buildTelegramTopicName,
  chooseTelegramThreadName,
  getTelegramManualThreadDisplayNameValidationError,
  getTelegramThreadNameLeadingSlot,
  getTelegramTopicIdentityName,
  getTelegramTopicTitleForThreadName,
  isTelegramTopicThreadNameValidForSlot,
  normalizeTelegramTopicTargetThreadName,
} from "./thread-naming.ts";
import {
  isWireRecord as restoreObject,
  isNonEmptyWireString as restoreText,
} from "./wire.ts";

import {
  renameTelegramPathWithRetry,
  isTelegramOwnerPrivate,
  TELEGRAM_STRICT_READ_FLAGS,
  createTelegramRuntimeStateReadCache,
  readTelegramRuntimeState,
  TelegramRuntimeStateError,
  withTelegramFileTransaction,
  TELEGRAM_TRY_FILE_TRANSACTION,
  withTelegramRuntimeStateTransaction,
  runTelegramRuntimeStatePhase,
  type TelegramRuntimeStateTransaction,
  type TelegramCommandStateWindow,
  type TelegramLockContext,
  type TelegramLockRuntime,
  type TelegramOwnedStatePublicationOptions,
  type TelegramOwnedStatePublicationResult,
  type TelegramRuntimeStateMutation,
} from "./locks.ts";
import { resolveTelegramArtifactDirectory, resolveTelegramProfileTempFilePath } from "./paths.ts";
import { createTelegramRuntimeProjectionStore } from "./status.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import {
  createTelegramSessionKey,
  createTelegramWorkspaceBindingIdentityWithKey,
  createTelegramWorkspaceDirectoryKey,
  normalizeTelegramSessionId,
  normalizeTelegramWorkspacePath,
  TELEGRAM_WORKSPACE_KEY_MAX_LENGTH,
  type TelegramWorkspaceBindingIdentity,
  type TelegramWorkspacePath,
} from "./workspace-identity.ts";
import {
  planTelegramWorkspaceSlotAllocation,
  TELEGRAM_WORKSPACE_SLOTS,
  TelegramWorkspaceSlotUnavailableError,
  type TelegramWorkspaceSlotOccupancy,
} from "./workspace-slots.ts";
export {
  createTelegramWorkspaceBindingIdentity,
  createTelegramWorkspaceDirectoryKey,
  normalizeTelegramSessionId,
  normalizeTelegramWorkspacePath,
  type TelegramWorkspaceBindingIdentity,
} from "./workspace-identity.ts";

export type TelegramTopicTargetStatus =
  | "active"
  | "offline"
  | "stale"
  | "pending"
  | "starting"
  | "probe-required"
  | "failed";

export type TelegramTopicSyncStatus = "open" | "closed" | "deleted" | "unknown";

export type TelegramThreadOwner =
  | {
      kind: "leader";
      cwd?: string;
      instanceId?: string;
      telegramProfile?: string;
    }
  | { kind: "manual-follower"; instanceId: string; telegramProfile?: string }
  | { kind: "pending-topic"; chatId: number; threadId: number }
  | { kind: "legacy"; key: string };

const TELEGRAM_THREAD_RESERVATION_TTL_MS = 15 * 60 * 1000;

export interface TelegramThreadReservation {
  target: TelegramTarget & { threadId: number };
  slot: string;
  reason: string;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs?: number;
  instanceId?: string;
  lastReconcileAction?: string;
}

export interface TelegramThreadPendingProvision {
  id: string;
  owner: "leader" | "manual-follower";
  instanceId: string;
  profileKey?: string;
  workspaceBindingKey?: string;
  status?: "in-flight" | "ambiguous";
  threadName?: string;
  displayTitle?: string;
  slot?: string;
  target?: TelegramTarget & { threadId: number };
  startedAtMs: number;
  expiresAtMs?: number;
  leaderEpoch?: number | string;
}

export type TelegramThreadCleanupIntent =
  ThreadReconciler.TelegramThreadCleanupIntent;

export type TelegramProvisionRecoveryFile = Record<
  string,
  {
    instanceId: string;
    profileKey?: string;
    leaderEpoch?: number | string;
    target: TelegramTarget & { threadId: number };
  }
>;

export interface TelegramTopicSyncObservation {
  target: TelegramTarget & { threadId: number };
  syncStatus: TelegramTopicSyncStatus;
  observedAtMs: number;
  instanceId?: string;
  slot?: string;
  lastSyncError?: string;
  lastReconcileAction?: string;
}

export interface TelegramTopicTargetRecord {
  /** Legacy string key derived from `owner`; always present in memory, never persisted. */
  profileKey: string;
  owner?: TelegramThreadOwner;
  target: TelegramTarget & { threadId: number };
  status: TelegramTopicTargetStatus;
  createdAtMs: number;
  updatedAtMs: number;
  threadName?: string;
  /** Explicit per-Workspace display override set by the operator. */
  manualThreadName?: string;
  instanceId?: string;
  slot?: string;
  lastError?: string;
  syncStatus?: TelegramTopicSyncStatus;
  lastSyncObservedAtMs?: number;
  lastSyncProbeAtMs?: number;
  lastSyncError?: string;
  lastReconcileAction?: string;
  rerouteConfirmedAtMs?: number;
}

export interface TelegramThreadIdentityRecord {
  profileKey: string;
  threadName?: string;
  slot?: string;
  updatedAtMs: number;
}

export interface TelegramWorkspaceJournalSource {
  sessionId: string;
  recipientBindingKey: string;
}

export interface TelegramWorkspaceThreadBinding {
  cwd: TelegramWorkspacePath;
  workspaceKey: string;
  /** Exact durable Pi session identity; absent only on legacy cwd-only bindings. */
  sessionId?: string;
  /** Full SHA-256 index component for session-qualified bindings. */
  sessionKey?: string;
  instanceSlot: string;
  bindingKey: string;
  target: TelegramTarget & { threadId: number };
  /** Stable generated identity retained for compatibility and recovery. */
  threadName?: string;
  /** Explicit display override; absence selects the profile's automatic mode. */
  manualThreadName?: string;
  slot?: string;
  /** Last title acknowledged by Telegram; never replaces the stable name. */
  displayTitle?: string;
  /** Historical follower-journal routing keys that may retain accepted work. */
  journalBindingKeys?: string[];
  /** Exact session-qualified journal addresses; retained across session re-key. */
  journalSources?: TelegramWorkspaceJournalSource[];
  /** True only when the historical journal-key set is proven complete. */
  journalBindingsComplete?: true;
  /** Retained legacy display evidence; never inferred from sibling bindings. */
  showSlotSuffix?: boolean;
  /** First continuously proven no-owner transition; absent means active or unproven. */
  inactiveSinceMs?: number;
  /**
   * Last explicit meaningful Telegram use for this exact binding. Distinct from heartbeat,
   * typing, and metadata `updatedAtMs`; absent on legacy records rather than fabricated.
   */
  lastMeaningfulUseAtMs?: number;
  /** Non-destructive eviction suppression; written atomically with owner detachment, not deletion authority. */
  eviction?: TelegramWorkspaceBindingEviction;
  updatedAtMs: number;
}

export interface TelegramWorkspaceBindingEviction {
  /** Exact eviction operation that detached the binding; retained until explicit reconnect. */
  operationId: string;
  requestedAtMs: number;
  revokedWriter?: TelegramWorkspaceRevokedWriter;
}

/** Caller-attested revocation of one exact session journal writer, not journal-wide closure. */
export interface TelegramWorkspaceRevokedWriter {
  instanceId: string;
  registrationGeneration: string;
  registrationIncarnation: string;
  profileKey: string;
  sessionId: string;
  bindingKey: string;
  target: TelegramTarget & { threadId: number };
}

export interface TelegramWorkspaceOwnerDetachOptions {
  expectedBindingKey?: string;
  /** Last authenticated follower signal, not the time the leader noticed absence. */
  lastActivityMs?: number;
  /** Exact eviction operation being published atomically with this detachment. */
  eviction?: Pick<TelegramWorkspaceBindingEviction, "operationId" | "revokedWriter">;
}

export type TelegramWorkspaceDisplayBinding = Pick<
  TelegramWorkspaceThreadBinding,
  "bindingKey" | "slot" | "threadName" | "manualThreadName" | "showSlotSuffix"
> & { cwd: string };

export interface TelegramWorkspaceRetirementIntent {
  id: string;
  reason: "pressure";
  profileKey: string;
  binding: TelegramWorkspaceThreadBinding;
  leaderEpoch: number | string;
  requestedAtMs: number;
}

export type TelegramWorkspaceProtectionState =
  "clear" | "protected" | "unknown";

export interface TelegramWorkspaceExternalProtectionEvidence {
  liveOwner: TelegramWorkspaceProtectionState;
  acceptedWork: TelegramWorkspaceProtectionState;
  deliveryAuthority: TelegramWorkspaceProtectionState;
}

/** Per-binding probe; `withSnapshot` lets one occupancy capture share binding-independent evidence reads. */
export type TelegramWorkspaceExternalProtectionCapture = ((
  binding: TelegramWorkspaceThreadBinding,
) => TelegramWorkspaceExternalProtectionEvidence) & {
  withSnapshot?: <T>(capture: () => T) => T;
};

export interface TelegramWorkspaceSlotOccupancySnapshot {
  bindings: TelegramWorkspaceSlotOccupancy[];
  reservedSlots: string[];
}

export type TelegramBotThreadMode = "unknown" | "enabled" | "disabled";

export interface TelegramBotStateSnapshot {
  threadMode: TelegramBotThreadMode;
  updatedAtMs?: number;
  lastSlot?: string;
  lastReconcileAction?: string;
}

export interface TelegramWorkspaceRelocationRequest {
  operationId: string;
  binding: TelegramWorkspaceThreadBinding;
  owner: TelegramTopicTargetRecord;
  target: TelegramTarget & { threadId: number };
}

export interface TelegramWorkspaceRestoreRequest extends TelegramWorkspaceRelocationRequest {
  source: { journalBindingKey: string; updateIds: number[] };
}
export interface TelegramWorkspaceRestoreExecutor {
  instanceId: string;
  leaderEpoch: string;
}
export interface TelegramWorkspaceRestoreAuthority {
  /** Synchronous State entry only; never captured across Telegram I/O. */
  stateLoan?: TelegramRuntimeStateTransaction;
  executor: TelegramWorkspaceRestoreExecutor;
  operatorUserId: number;
  /** Exact profile, transport, session, source and Workspace-admission authority. */
  isCurrent: () => boolean;
}
export type TelegramWorkspaceRestoreRecipient = {
  kind: "leader" | "follower";
  instanceId: string;
  sessionId: string;
  generation: string;
};
/** Live same-session metadata; storage alone is not permission to dispatch or delete. */
export type TelegramWorkspaceLiveRebindIntent = {
  request: TelegramWorkspaceRestoreRequest;
  operatorUserId: number;
  executor: TelegramWorkspaceRestoreExecutor;
  revision: number;
  createdAtMs: number;
  updatedAtMs: number;
  kind: "live-rebind";
  /** Versioned native input gate: terminal cleanup does not itself authorize or settle input. */
  inputRelease?: "held" | "issued" | "accepted";
  /** A session-replacing producer must not drop earlier old-target protection or carry its delete grant forward. */
  oldTargetProtected?: true;
  recipient: TelegramWorkspaceRestoreRecipient;
} & (
    | { phase: "rebound"; cleanup?: never }
    | { phase: "released"; cleanup?: "issued" }
    | {
        phase: "finished";
        cleanup: "confirmed" | "failed" | "unknown" | "not-issued";
      }
  );
/** Immutable source membership, not readiness, cancellation, or proof of complete Thread coverage. */
export interface TelegramTemporaryThreadInput {
  journalBindingKey: string;
  updateIds: number[];
}
/** Journal-owned donor discard evidence: retained manual cancellation or body-free chooser expiry, never recipient cancellation. */
export const TELEGRAM_ORPHAN_REMOVAL_UNCONFIRMED = "Routing cancelled; Thread removal is unconfirmed and will not be retried.";

/** The Worker records the failure; verbose Pi diagnostics also surface the durable hazard after restart. */
export function getTelegramOrphanCleanupWarning(resolve: () => TelegramWorkspaceRestore | undefined) {
  try {
    return resolve()?.listTemporaryThreads().some(row => row.phase === "orphan-cancelled" && row.cleanupIssued)
      ? TELEGRAM_ORPHAN_REMOVAL_UNCONFIRMED : undefined;
  } catch {
    return "Thread cleanup evidence is unavailable.";
  }
}

export interface TelegramTemporaryThreadCancellationEvidence {
  journalBindingKey: string;
  updateId: number;
  operatorAuthorityId: string;
}
/** A routing-tab lifecycle frame, or a separately tagged cancelled-orphan intent; neither owns a Pi binding or slot. */
export interface TelegramTemporaryThreadEntry {
  source: { journalBindingKey: string; updateId: number };
  /** Append-only known source groups. Missing legacy metadata never proves that the creation source was alone. */
  inputs?: TelegramTemporaryThreadInput[];
  /** Whole known groups with positively observed donor cancellation or expiry; never recipient cancellation or deletion authority. */
  cancelledInputs?: TelegramTemporaryThreadInput[];
  /** Whole known groups whose Forward was positively completed by the journal owner; never deletion authority alone. */
  completedInputs?: TelegramTemporaryThreadInput[];
  /** Whole known groups whose Forward was durably issued before local handling/queueing or follower RPC; never delivery proof or a retry grant. */
  forwardedInputs?: TelegramTemporaryThreadInput[];
  /** Published at creation only: every subsequent Forward path must record issuance; missing legacy coverage stays unknown. */
  forwardProtocol?: "one-shot-v1";
  /** Published before the sole cleanup attempt; uncertainty survives executor adoption and restart. */
  cleanupIssued?: true;
  operatorUserId: number;
  executor: TelegramWorkspaceRestoreExecutor;
  /** Unique title token; the only identity an unacknowledged creation may later be matched by. */
  token: string;
  /** `creating` is published before the one creation request, so after a crash its outcome is unknown. */
  phase: "creating" | "created" | "orphan-cancelled";
  /** Original Cancel scope and exact retained originals, never implicit-creation evidence or a deletion grant. */
  orphanCancellation?: {
    executor: TelegramWorkspaceRestoreExecutor;
    sessionGeneration: number;
    originals: { updateId: number; messageId: number; sourceSha256: string; retainedPath: string }[];
  };
  target?: TelegramTarget & { threadId: number };
  revision: number;
  createdAtMs: number;
  updatedAtMs: number;
}
/** Canonical target classification only; a bound target still needs live same-session readiness proof. */
export type TelegramTemporaryThreadTargetObservation =
  | { kind: "bound"; binding: TelegramWorkspaceThreadBinding }
  | { kind: "temporary" }
  | { kind: "unbound" }
  | { kind: "unknown" };
/** Diagnostic classification only; no reason certifies quiescence, no effect or permission to forget evidence. */
export type TelegramWorkspaceRestoreEvidenceRefusal =
  | "missing-snapshot"
  | "profile-changed"
  | "token-changed"
  | "revision-regressed"
  | "same-revision-conflict";

export class TelegramWorkspaceRestoreEvidenceError extends Error {
  readonly code = "workspace-restore-evidence-conflict";
  readonly reason: TelegramWorkspaceRestoreEvidenceRefusal;
  readonly retainedRevision: number;
  readonly observedRevision?: number;
  constructor(reason: TelegramWorkspaceRestoreEvidenceRefusal, retainedRevision: number, observedRevision?: number) {
    super(`Workspace Restore evidence moved backwards or changed without revision (${reason}).`);
    this.name = "TelegramWorkspaceRestoreEvidenceError";
    this.reason = reason;
    this.retainedRevision = retainedRevision;
    this.observedRevision = observedRevision;
  }
}

interface TelegramWorkspaceRestoreSnapshot {
  version: 1;
  profileName: string;
  tokenSha256: string;
  revision: number;
  /** Wire slot only. A nonempty or malformed value is refusal evidence, never projected. */
  operations: [];
  liveRebindings?: TelegramWorkspaceLiveRebindIntent[];
  temporaryThreads?: TelegramTemporaryThreadEntry[];
}
/** Scope-bound Workspace operations; raw snapshot mutation is private to the store. */
export interface TelegramWorkspaceRestore {
  listLiveRebindings(): TelegramWorkspaceLiveRebindIntent[];
  /** A refusal before spending the chooser, never permission to relocate. */
  liveRebindPressure(request: Omit<TelegramWorkspaceRestoreRequest, "operationId">,
    recipient: TelegramWorkspaceRestoreRecipient, executor: TelegramWorkspaceRestoreExecutor): "capacity" | "queued" | undefined;
  /** Caller has saved and held the selected input; this publishes the binding, not dispatch readiness. */
  commitLiveRebind(
    request: TelegramWorkspaceRestoreRequest,
    recipient: TelegramWorkspaceRestoreRecipient,
    authority: TelegramWorkspaceRestoreAuthority,
    options?: { holdInput: true },
  ): Promise<TelegramWorkspaceLiveRebindIntent | undefined>;
  /** Caller proves local apply for release or current live clearance for cleanup; unknown issuance never repeats. */
  advanceLiveRebind(
    expected: TelegramWorkspaceLiveRebindIntent,
    step:
      | "release"
      | "issue-cleanup"
      | "issue-input"
      | "accept-input"
      | "protect-old-target"
      | Extract<
          TelegramWorkspaceLiveRebindIntent,
          { phase: "finished" }
        >["cleanup"],
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramWorkspaceLiveRebindIntent | undefined;
  listTemporaryThreads(): TelegramTemporaryThreadEntry[];
  /** Caller holds admission for effectful use. Fresh exact read grants no adoption, routing, disposition or deletion. */
  inspectTemporaryThreadTarget(
    expected: TelegramTemporaryThreadEntry | { unboundThreadId: number },
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadTargetObservation | undefined;
  /** Read-only veto for an already-granted in-flight attempt; never another grant, disposable classification or deletion ACK. */
  isTemporaryThreadCleanupCurrent(
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority & { sessionGeneration?: number },
  ): boolean;
  /**
   * Publishes `creating` before the caller's single creation request; an existing source entry is returned, never
   * recreated. `group` records an album as the tab's one creating input; it must start at the source update.
   */
  reserveTemporaryThread(
    source: TelegramTemporaryThreadEntry["source"],
    token: string,
    authority: TelegramWorkspaceRestoreAuthority,
    group?: TelegramTemporaryThreadInput,
  ): { reserved: boolean; entry: TelegramTemporaryThreadEntry } | undefined;
  /** Caller proves a fresh owner-authenticated implicit Telegram creation and exact live source under profile admission.
   * Registers that observed unbound target without issuing or fabricating a Bot API creation. */
  registerImplicitTemporaryThread(
    input: TelegramTemporaryThreadInput,
    target: TelegramTarget & { threadId: number },
    token: string,
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Caller holds original live Cancel/profile admission. Persists only an unissued orphan intent; never creation or deletion.
   * Optional supersession requires an exact unissued same-instance older-generation frame, never adoption of its grant. */
  registerCancelledOrphanThread(
    input: TelegramTemporaryThreadInput,
    target: TelegramTarget & { threadId: number },
    token: string,
    authority: TelegramWorkspaceRestoreAuthority & { sessionGeneration: number },
    inspect: (updateId: number, journalBindingKey?: string) => (TelegramTemporaryThreadCancellationEvidence & {
      retainedPath: string;
      originalTarget?: Readonly<{ chatId: number; threadId: number; messageId: number; sourceSha256: string }>;
    }) | undefined,
    superseded?: TelegramTemporaryThreadEntry,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Records the exact acknowledged creation target; it never reopens a created entry. */
  acknowledgeTemporaryThread(
    expected: TelegramTemporaryThreadEntry,
    target: TelegramTarget & { threadId: number },
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  adoptTemporaryThread(
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Caller supplies exact live source/group authority; duplicate membership is read-only, never a new dispatch grant. */
  recordTemporaryThreadInput(
    expected: TelegramTemporaryThreadEntry,
    input: TelegramTemporaryThreadInput,
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Records a positively completed Forward group; the caller proves every source of the group completed. */
  /** Publishes the one-time Forward issuance fact before any RPC; a duplicate, cancelled, completed or Restore-owned group is refused. */
  recordTemporaryThreadForwardIssued(
    expected: TelegramTemporaryThreadEntry,
    input: TelegramTemporaryThreadInput,
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  recordTemporaryThreadInputCompletion(
    expected: TelegramTemporaryThreadEntry,
    input: TelegramTemporaryThreadInput,
    authority: TelegramWorkspaceRestoreAuthority,
  ): TelegramTemporaryThreadEntry | undefined;
  recordTemporaryThreadInputCancellation(
    expected: TelegramTemporaryThreadEntry,
    input: TelegramTemporaryThreadInput,
    authority: TelegramWorkspaceRestoreAuthority,
    inspect: (
      updateId: number,
    ) => TelegramTemporaryThreadCancellationEvidence | undefined,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Body-free chooser expiry may terminate an uncertain donor Forward/Restore, never accepted recipient work or a bound target. */
  recordTemporaryThreadInputExpiry(
    expected: TelegramTemporaryThreadEntry,
    input: TelegramTemporaryThreadInput,
    authority: TelegramWorkspaceRestoreAuthority,
    inspect: (
      updateId: number,
    ) => TelegramTemporaryThreadCancellationEvidence | undefined,
  ): TelegramTemporaryThreadEntry | undefined;
  /** Caller holds fresh profile admission/v2 reader authority and complete namespace clearance; no original Cancel fence is reused. */
  issueCancelledOrphanThreadCleanup(
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority & { sessionGeneration: number },
    inspect: Parameters<TelegramWorkspaceRestore["registerCancelledOrphanThread"]>[4],
  ): { issued: true; entry: TelegramTemporaryThreadEntry } | undefined;
  /** Caller observed the exact positive deletion outcome under its live issued grant; no unknown-result retirement. */
  retireCancelledOrphanThread(
    expected: TelegramTemporaryThreadEntry,
    completion: { kind: "confirmed"; target: TelegramTarget & { threadId: number } },
    authority: TelegramWorkspaceRestoreAuthority & { sessionGeneration: number },
  ): TelegramTemporaryThreadEntry | undefined;
  /** Caller holds profile admission and proves fresh clearance. Only the live caller may withdraw an exact, proven unsent Forward delete. */
  issueTemporaryThreadCleanup(
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority,
  ): { issued: true; entry: TelegramTemporaryThreadEntry; withdrawUnsent?: () => void } | undefined;
  /** Caller proves source settlement or cancellation and target disposition; this releases protection only. */
  /** `completed` names one newly completed group; every other known group must already be cancelled or completed. */
  retireTemporaryThread(
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority,
    completed?: TelegramTemporaryThreadInput,
  ): TelegramTemporaryThreadEntry | undefined;
  /** New-world restart: atomically forgets this operator's previous-runtime Live Rebind and temporary metadata, except issued cleanup hazards.
   * Retained legacy transfers refuse the mutation. Clock-bearing temporary tokens may be preserved. Bindings are unchanged. */
  forgetPreviousWorld(
    authority: TelegramWorkspaceRestoreAuthority,
    preserveTemporaryTokens?: readonly string[],
  ):
    | {
        temporaryThreads: TelegramTemporaryThreadEntry[];
        liveRebindings?: TelegramWorkspaceLiveRebindIntent[];
      }
    | undefined;
}
export interface TelegramWorkspaceRestoreOptions {
  /** Veto only: one strict polling observation for the entire eviction set. */
  protectsQueuedHistory?: (rows: readonly TelegramWorkspaceLiveRebindIntent[], mode: "try" | "relocate") => boolean;
  profileName: string;
  tokenSha256: string;
  isCurrentScope?: () => boolean;
  maxBytes?: number;
  getNowMs?: () => number;
  legacyPath?: string;
  onPublicationBoundary?: (
    boundary: "after-write-before-rename" | "after-rename",
  ) => void;
}

export interface TelegramSessionReplacementIntent {
  continuity: "workspace-thread" | "classic-chat";
  cwd: TelegramWorkspacePath;
  profileName: string;
  sourceSessionId: string;
  sourceUpdateId: number;
  target: TelegramTarget;
  messageId: number;
  slot?: string;
  threadName?: string;
  createdAtMs: number;
  expiresAtMs: number;
  /**
   * Present only when the leader published the intent for a registered
   * follower. Successor re-key and settlement must come from this exact
   * follower runtime or its authenticated same-process session handoff.
   */
  sourceInstanceId?: string;
}

/** Negative admission evidence. The retained sources are denied, not authority to execute work. */
interface RetiredWorkspaceEviction {
  cwd: TelegramWorkspacePath;
  sessionId?: string;
  workspaceKey: string;
  instanceSlot: string;
  bindingKey: string;
  retirementId: string;
  pendingJournalCleanup?: {
    profileKey: string;
    sources: TelegramWorkspaceJournalSource[];
    complete: boolean;
  };
}

export interface TelegramTopicTargetFile {
  version: 1;
  source: "snapshot";
  writtenAtMs: number;
  bot: TelegramBotStateSnapshot;
  threads: TelegramTopicTargetRecord[];
  identities?: TelegramThreadIdentityRecord[];
  workspaceBindings?: TelegramWorkspaceThreadBinding[];
  workspaceRetirements?: TelegramWorkspaceRetirementIntent[];
  retiredWorkspaceEvictions?: RetiredWorkspaceEviction[];
  workspaceRestore?: TelegramWorkspaceRestoreSnapshot;
  sessionReplacement?: TelegramSessionReplacementIntent;
  reservations?: TelegramThreadReservation[];
  pendingProvisions?: TelegramThreadPendingProvision[];
  pendingCleanups?: TelegramThreadCleanupIntent[];
  syncObservations?: TelegramTopicSyncObservation[];
}

function getNextMonotonicSlot(
  records: Map<string, TelegramTopicTargetRecord>,
  reservations: readonly TelegramThreadReservation[],
  pendingProvisions: readonly TelegramThreadPendingProvision[],
  nowMs: number,
  lastSlot?: string,
): string | undefined {
  let cursorCode: number | undefined;
  if (lastSlot && /^[A-Z]$/.test(lastSlot)) {
    cursorCode = lastSlot.charCodeAt(0);
  } else {
    cursorCode = "A".charCodeAt(0) - 1;
    for (const record of records.values()) {
      if (!record.slot || !ThreadReconciler.isCurrentThreadRecord(record))
        continue;
      cursorCode = Math.max(cursorCode, record.slot.charCodeAt(0));
    }
    for (const reservation of reservations) {
      if (
        reservation.expiresAtMs !== undefined &&
        reservation.expiresAtMs <= nowMs
      )
        continue;
      if (!reservation.slot) continue;
      cursorCode = Math.max(cursorCode, reservation.slot.charCodeAt(0));
    }
    for (const provision of pendingProvisions) {
      if (
        provision.status !== "ambiguous" &&
        provision.expiresAtMs !== undefined &&
        provision.expiresAtMs <= nowMs
      )
        continue;
      if (!provision.slot) continue;
      cursorCode = Math.max(cursorCode, provision.slot.charCodeAt(0));
    }
  }
  let code = cursorCode + 1;
  if (code > "Z".charCodeAt(0)) code = "A".charCodeAt(0);
  for (let attempt = 0; attempt < 26; attempt++) {
    const candidate = String.fromCharCode(code);
    if (
      !isTelegramTopicTargetSlotOccupied(
        candidate,
        records,
        reservations,
        pendingProvisions,
        nowMs,
      )
    ) {
      return candidate;
    }
    code += 1;
    if (code > "Z".charCodeAt(0)) code = "A".charCodeAt(0);
  }
  return undefined;
}

/** Per-forward observation, never a cached binding grant. */
export interface TelegramForwardedBindingCheck {
  refusal?: "binding-missing" | "binding-mismatch" | "state-interrupted" | "state-invalid" | "state-unavailable";
}

export interface TelegramTopicTargetStore {
  load: () => Promise<void>;
  /** Discard process-local projections and reload owner-published state. */
  refresh?: () => Promise<void>;
  /** Read-only logical storage/profile lifetime; does not forget projections or grant publication. */
  captureReadScope: (expected?: { path: string; profile: string }) => () => boolean;
  /** Synchronous original-reader observation under the canonical envelope guard; never publication or recovery authority. */
  observeWorkspaceSnapshot: <T>(observe: () => T, window?: TelegramCommandStateWindow, stateLoan?: TelegramRuntimeStateTransaction) => T;
  /** Same read-only frame, yielding only before State entry while the scope and caller remain current. */
  observeBoundedWorkspaceSnapshot: (observe: () => void, isCurrent: () => boolean) => void | Promise<void>;
  isClassicPollingWorkspaceClear: (restore: TelegramWorkspaceRestore, stateLoan?: TelegramRuntimeStateTransaction) => boolean;
  /** Optional caller fence supplements, never replaces, captured publication authority. */
  persist: (isCurrent?: () => boolean) => Promise<void>;
  commitWorkspaceDisplayTitle: (binding: TelegramWorkspaceThreadBinding, title: string, isCurrent: () => boolean) => Promise<boolean>;
  invalidateTarget: (
    target: TelegramTarget,
    isCurrent: () => boolean,
    lastSyncError: string,
  ) => Promise<boolean>;
  /** Caller proves owner detachment; this does not assert Telegram Thread absence. */
  detachTargetOwner: (
    expected: TelegramTopicTargetRecord,
    isCurrent: () => boolean,
    options?: TelegramWorkspaceOwnerDetachOptions,
  ) => Promise<boolean>;
  /** Caller holds Workspace admission; publication uses this store's exact transport-owner fence. */
  workspaceRestore: (
    options: TelegramWorkspaceRestoreOptions,
  ) => TelegramWorkspaceRestore;
  /** Read-only under caller admission. A pending-registration fence permits bounded State entry only. */
  assertWorkspaceRestoreRegistration: (candidate: {
    target: TelegramTarget;
    bindingKey?: string;
    slot?: string;
  }, assertPending?: () => void) => void | Promise<void>;
  /** Runs synchronous live publication under the same evidence transaction; caller retains authentication/admission. */
  commitWorkspaceRestoreRegistration: (
    candidate: Parameters<
      TelegramTopicTargetStore["assertWorkspaceRestoreRegistration"]
    >[0],
    publish: () => void,
    assertPending?: () => void,
  ) => void | Promise<void>;
  /** Read-only canonical observation; the callback must finish synchronously under the snapshot transaction. */
  withWorkspaceRestoreSnapshot: (
    expected: TelegramWorkspaceLiveRebindIntent,
    observe: (
      snapshot: Readonly<
        Pick<TelegramTopicTargetFile, "threads" | "workspaceBindings">
      >,
    ) => undefined,
  ) => void;
  /** The same Restore observation, yielding only on pre-entry contention for the captured State scope and owner. */
  withBoundedWorkspaceRestoreSnapshot: (
    ...args: [...Parameters<TelegramTopicTargetStore["withWorkspaceRestoreSnapshot"]>, isCurrent: () => boolean]
  ) => void | Promise<void>;
  /** Exact synchronous live-operation snapshot, including a current publication frame; no mutation, lock or authority grant. */
  withWorkspaceLiveRebindSnapshot: (
    expected: TelegramWorkspaceLiveRebindIntent,
    observe: (
      snapshot: Readonly<
        Pick<TelegramTopicTargetFile, "threads" | "workspaceBindings">
      >,
    ) => undefined,
  ) => void;
  /** Current live-origin ownership veto; effect callers still require Workspace admission. False is not work/recipient/deletion authority. */
  /** Codec requirements from one canonical snapshot; neither execution readiness nor permission to mutate it. */
  getWorkspaceReaderRequirements: () => { preDispatchRebind: boolean; cancelledOrphanIntent: boolean; cancelledOrphanCleanup: boolean; bindingEviction: boolean; slotJournalRetirement?: true };
  listProtectedLiveRebindTargets: () => TelegramTarget[];
  isWorkspaceLiveRebindCleanupTargetProtected: (
    expected: TelegramWorkspaceLiveRebindIntent,
  ) => boolean;
  /** Read-only captured identity with an optional exact manual-name result fence; no transport/session/admission grant or lock. */
  captureWorkspaceThreadRenameObservation: (
    binding: TelegramWorkspaceThreadBinding,
    owner: TelegramTopicTargetRecord,
  ) => (expectedManualThreadName?: string) => boolean;
  /** Captured read-only identity and exact absent-manual-name/automatic-title result fences; no authority grant or lock. */
  captureWorkspaceThreadResetObservation: (
    binding: TelegramWorkspaceThreadBinding,
    owner: TelegramTopicTargetRecord,
  ) => {
    isCurrent: () => boolean;
    isResultCurrent: (automaticTitle: string) => boolean;
  };
  /** Fresh strict disk read of acknowledged temporary-tab targets; throws rather than guessing absence. */
  listTemporaryThreadTargets: () => TelegramTarget[];
  list: () => TelegramTopicTargetRecord[];
  /** Active Thread targets only: a passive read for outbound destination authorization. */
  listActiveTargets: () => TelegramTarget[];
  getFollowerRecoveryHintByTarget?: (
    target: TelegramTarget,
  ) => { slot?: string; threadName?: string } | undefined;
  listReservations: () => TelegramThreadReservation[];
  listPendingProvisions: () => TelegramThreadPendingProvision[];
  withPendingProvision: (pending: TelegramThreadPendingProvision, loan: TelegramRuntimeStateTransaction, issue: () => void) => void;
  resetPendingProvisionForConnect: (expected: TelegramThreadPendingProvision, isCurrent: () => boolean) => Promise<boolean>;
  listPendingCleanups: () => TelegramThreadCleanupIntent[];
  listSyncObservations: () => TelegramTopicSyncObservation[];
  reserveThread: (reservation: TelegramThreadReservation) => void;
  upsertPendingProvision: (provision: TelegramThreadPendingProvision) => void;
  capturePendingProvisionRecovery: (
    provision: TelegramThreadPendingProvision,
  ) => (target: TelegramTarget & { threadId: number }) => Promise<boolean>;
  removePendingProvision: (id: string) => boolean;
  upsertPendingCleanup: (intent: TelegramThreadCleanupIntent) => void;
  removePendingCleanup: (id: string) => boolean;
  getBotState: () => TelegramBotStateSnapshot;
  setBotState: (state: Partial<TelegramBotStateSnapshot>) => void;
  setStatusSnapshot: (snapshot: {
    runtime?: Record<string, unknown>;
    liveRoster?: Record<string, unknown>;
    diagnostics?: Record<string, unknown>;
  }) => void;
  /** Writes the non-canonical status projection to its own file; it never touches canonical state or grants authority. */
  persistStatus: (isCurrent?: () => boolean) => Promise<void>;
  getByProfileKey: (
    profileKey: string,
  ) => TelegramTopicTargetRecord | undefined;
  getActiveByInstanceId: (
    instanceId: string,
  ) => TelegramTopicTargetRecord | undefined;
  getIdentityByProfileKey: (
    profileKey: string,
  ) => TelegramThreadIdentityRecord | undefined;
  forgetIdentityByProfileKey: (profileKey: string) => boolean;
  listWorkspaceBindings: () => TelegramWorkspaceThreadBinding[];
  /** Caller holds the owned state transaction. Unpublished and newly published bindings both protect sessions. */
  listWorkspaceSessionIdsForSweep: (adoption?: {
    followers: readonly { sessionId?: string; profileKey?: string }[];
    recentSinceMs: number;
    protect(source: TelegramWorkspaceJournalSource): void;
  }) => (string | undefined)[];
  getWorkspaceBindingByTarget: (
    target: TelegramTarget,
    sessionId?: string,
  ) => TelegramWorkspaceThreadBinding | undefined;
  getSessionReplacementIntent: () =>
    TelegramSessionReplacementIntent | undefined;
  commitSessionReplacementIntent: (
    intent: TelegramSessionReplacementIntent,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  removeSessionReplacementIntent: (
    expected: TelegramSessionReplacementIntent,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  listWorkspaceRetirementIntents: () => TelegramWorkspaceRetirementIntent[];
  /** Metadata subset CAS only: callers prove exact-source/writer evidence; independent snapshot roots are untouched. */
  commitWorkspaceJournalEvidence: (
    expected: TelegramWorkspaceThreadBinding,
    journalBindingKeys: readonly string[],
    complete: boolean,
    journalSources?: readonly TelegramWorkspaceJournalSource[],
  ) => TelegramWorkspaceThreadBinding | undefined;
  /** Acknowledge publication of the exact current metadata frame; never roll it back after an uncertain write. */
  persistWorkspaceJournalEvidence: (
    expected: TelegramWorkspaceThreadBinding,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  upsertWorkspaceRetirementIntent: (
    intent: TelegramWorkspaceRetirementIntent,
  ) => boolean;
  removeWorkspaceRetirementIntent: (
    expected: TelegramWorkspaceRetirementIntent,
  ) => boolean;
  replaceWorkspaceRetirementIntent: (
    expected: TelegramWorkspaceRetirementIntent,
    replacement: TelegramWorkspaceRetirementIntent,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  commitWorkspaceRetirement: (
    expected: TelegramWorkspaceRetirementIntent,
    isCurrent: () => boolean,
    issuedAtMs?: number,
  ) => Promise<boolean>;
  isRetiredWorkspaceTarget: (target: TelegramTarget, issuedAtMs?: number) => boolean;
  /** Commit the exact old assignment's release; the caller owns the profile gate and liveness proof. */
  releaseWorkspaceSlot: (
    expected: TelegramWorkspaceThreadBinding,
    owner: TelegramTopicTargetRecord | undefined,
    operationId: string,
    profileKey: string,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  /** Deny replay/adoption even if physical cleanup could not finish. */
  canReplayWorkspaceJournalSource: (source: TelegramWorkspaceJournalSource) => boolean;
  listRetiredWorkspaceJournalSources: (profileKey: string) => TelegramWorkspaceJournalSource[];
  isRetiredWorkspaceJournalSource: (source: TelegramWorkspaceJournalSource, profileKey: string) => boolean;
  acknowledgeRetiredWorkspaceJournalSources: (
    sources: readonly TelegramWorkspaceJournalSource[], profileKey: string, isCurrent: () => boolean,
  ) => Promise<boolean>;
  commitInactiveWorkspaceCleanup: (
    expected:
      | TelegramWorkspaceThreadBinding
      | {
          cwd: string;
          workspaceKey: string;
          sessionId?: string;
          sessionKey?: string;
          instanceSlot: string;
          slot: string | null;
          bindingKey: string;
          target: { chatId: number; threadId: number };
          inactiveSinceMs: number;
          bindingUpdatedAtMs: number;
        },
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  /** Caller must separately prove no external live owner, accepted work, or delivery authority. */
  captureWorkspaceSlotOccupancy: (
    getExternalProtection: TelegramWorkspaceExternalProtectionCapture,
    options?: { expectedRetirement?: TelegramWorkspaceRetirementIntent },
  ) => TelegramWorkspaceSlotOccupancySnapshot;
  resolvePublishedHandoffSource: (instanceId: string) => TelegramWorkspaceJournalSource | undefined;
  /** Fresh registered binding evidence. Journal admission must check inside its own lease. */
  hasPublishedFollowerBinding: (expected: {
    instanceId: string;
    profileKey: string;
    sessionId: string;
    cwd: string;
    target: TelegramTarget;
    slot: string;
    publishedName?: { manual?: string; title: string };
    previousTurn?: {
      target: TelegramTarget & { threadId: number };
      registrationGeneration: string;
      queued?: { journalBindingKey: string; acquiredAtMs: number };
    };
  }, requireJournalSource?: boolean, observation?: TelegramForwardedBindingCheck | "publication") => boolean;
  hasWorkspaceBinding: (cwd: string, sessionId?: string) => boolean;
  setWorkspaceDisplayTitle: (
    expected: TelegramWorkspaceThreadBinding,
    title: string,
  ) => boolean;
  markWorkspaceBindingInactiveByTarget: (
    target: TelegramTarget,
    inactiveSinceMs?: number,
  ) => boolean;
  markWorkspaceBindingActiveByTarget: (
    target: TelegramTarget,
    options?: { explicitReconnect?: boolean },
  ) => boolean;
  /**
   * Record one explicit meaningful Telegram use for this exact binding under the caller's fence.
   * A supplied admission time makes duplicate or older use a successful no-op.
   * Heartbeat, typing, status, and metadata refreshes never call it; legacy records stay unknown.
   */
  recordWorkspaceBindingMeaningfulUse: (
    expected: TelegramWorkspaceThreadBinding,
    isCurrent: () => boolean,
    admittedAtMs?: number,
  ) => Promise<boolean>;
  getWorkspaceBinding: (
    cwd: string,
    instanceSlot?: string,
    sessionId?: string,
  ) => TelegramWorkspaceThreadBinding | undefined;
  allowsWorkspaceProvision: (bindingKey: string, instanceId: string) => boolean;
  claimWorkspaceIdentity: (
    cwd: string,
    instanceId: string,
    previousInstanceId?: string,
    options?: {
      existingBindingOnly?: boolean;
      sessionId?: string;
      provisionProfileKey?: string;
      /** Explicit same-process session handoff from `previousInstanceId`; never inferred. */
      sessionHandoff?: boolean;
      /** Exact explicit operator reconnect may reclaim an evicted binding; never clears its marker. */
      explicitReconnect?: boolean;
      onCapacityUnavailable?: () => void;
    },
  ) => TelegramWorkspaceBindingIdentity | undefined;
  /**
   * Re-keys one retained Thread binding from a retired session to its successor at the same slot and target,
   * so the tab keeps a single owner. Fails without mutation when the source binding or slot identity is absent.
   */
  adoptWorkspaceThreadBindingForSession: (
    cwd: string,
    sourceSessionId: string,
    sessionId: string,
    target: TelegramTarget,
  ) => boolean;
  releaseWorkspaceClaim: (instanceId: string) => boolean;
  upsertWorkspaceBinding: (
    binding: TelegramWorkspaceThreadBinding,
    claimInstanceId?: string,
    assignment?: "fresh-explicit",
  ) => TelegramWorkspaceThreadBinding | undefined;
  upsert: (record: TelegramTopicTargetRecord) => TelegramTopicTargetRecord;
  markOfflineByInstanceId: (instanceId: string) => number;
  markStaleByTarget: (
    target: TelegramTarget,
    syncStatus?: TelegramTopicSyncStatus,
    lastSyncError?: string,
  ) => boolean;
  markActiveByTarget: (target: TelegramTarget) => boolean;
  renameByTarget: (
    target: TelegramTarget,
    threadName: string,
    options?: { updateDisplayTitle: boolean },
  ) => TelegramTopicTargetRecord | undefined;
  /** Publish a manual-name candidate without first retaining it in the dirty local projection. */
  renameByTargetAndPersist: (
    target: TelegramTarget,
    threadName: string,
    options: { updateDisplayTitle: boolean },
    isCurrent: () => boolean,
  ) => Promise<TelegramTopicTargetRecord | undefined>;
  clearManualNameByTarget: (
    target: TelegramTarget,
    automaticTitle: string,
  ) => TelegramTopicTargetRecord | undefined;
  /** Stage exact manual-name removal and automatic display metadata in the existing publication candidate. */
  clearManualNameByTargetAndPersist: (
    target: TelegramTarget,
    automaticTitle: string,
    isCurrent: () => boolean,
  ) => Promise<TelegramTopicTargetRecord | undefined>;
  allocateSlot: (
    profileKey: string,
    preferredSlot?: string,
    workspaceBindingKey?: string,
    options?: { excludeCurrentRecord?: boolean },
  ) => string | undefined;
  /** Claim the first reusable inactive thread for an instance, linking it to instanceId. */
  claimReusableTarget: (
    instanceId: string,
    threadName?: string,
  ) => TelegramTopicTargetRecord | undefined;
}

export function createTelegramCleanupTargetProtection(
  store: Pick<TelegramTopicTargetStore, "list"> &
    Partial<
      Pick<
        TelegramTopicTargetStore,
        | "listReservations"
        | "listPendingProvisions"
        | "listPendingCleanups"
        | "listTemporaryThreadTargets"
        | "listProtectedLiveRebindTargets"
      >
    >,
  departingRecord?: TelegramTopicTargetRecord,
): NonNullable<
  ThreadReconciler.ThreadReconciliationApplyPorts["isCleanupTargetProtected"]
> {
  const records = store.list();
  const reservations = store.listReservations?.() ?? [];
  const provisions = store.listPendingProvisions?.() ?? [];
  const intents = store.listPendingCleanups?.() ?? [];
  // Persistence may reconstruct keys in another order and omit undefined
  // optional fields; neither changes the authority represented by a snapshot.
  const sameSnapshot = (left: unknown, right: unknown): boolean =>
    isDeepStrictEqual(
      JSON.parse(JSON.stringify(left)),
      JSON.parse(JSON.stringify(right)),
    );
  return (target, action) => {
    try {
      if (store.listProtectedLiveRebindTargets?.().some(candidate => targetMatches(candidate, target))) return true;
    } catch { return true; }
    // A source-bound temporary tab is removed only by its own Forward/Cancel, never by generic reconciliation.
    if (store.listTemporaryThreadTargets) {
      try {
        if (
          store
            .listTemporaryThreadTargets()
            .some((candidate) => targetMatches(candidate, target))
        )
          return true;
      } catch {
        return true;
      }
    }
    for (const record of store.list()) {
      if (!targetMatches(record.target, target)) continue;
      // A persisted shutdown intent may retire only its original pre-intent
      // binding. Registration/rebinding after that intent supersedes it.
      const intent =
        action.kind === "close-delete-graceful-shutdown-topic"
          ? intents.find(
              (candidate) =>
                candidate.id === action.cleanupIntentId &&
                candidate.runtimeGeneration === action.runtimeGeneration,
            )
          : undefined;
      const expectedDeparting =
        departingRecord ??
        (intent &&
          records.find(
            (candidate) =>
              candidate.instanceId === intent.instanceId &&
              targetMatches(candidate.target, intent.target) &&
              candidate.updatedAtMs <= intent.requestedAtMs,
          ));
      if (
        expectedDeparting &&
        "instanceId" in action &&
        (action.kind === "close-delete-previous-leader-topic" ||
          action.instanceId === expectedDeparting.instanceId) &&
        sameSnapshot(record, expectedDeparting)
      ) {
        if (
          action.kind === "close-delete-previous-leader-topic" ||
          action.kind === "close-stale-replaced-topic"
        )
          continue;
        if (
          action.kind === "close-delete-graceful-shutdown-topic" &&
          store
            .listPendingCleanups?.()
            .some(
              (intent) =>
                intent.id === action.cleanupIntentId &&
                intent.instanceId === action.instanceId &&
                intent.runtimeGeneration === action.runtimeGeneration &&
                targetMatches(intent.target, target),
            )
        )
          continue;
      }
      if (
        record.status === "active" ||
        record.status === "starting" ||
        record.status === "pending" ||
        record.status === "probe-required"
      )
        return true;
    }
    for (const reservation of store.listReservations?.() ?? []) {
      if (!targetMatches(reservation.target, target)) continue;
      if (
        action.kind !== "close-delete-reserved-topic" ||
        !reservations.some((initial) => sameSnapshot(initial, reservation))
      )
        return true;
    }
    for (const provision of store.listPendingProvisions?.() ?? []) {
      if (!provision.target || !targetMatches(provision.target, target))
        continue;
      if (
        action.kind !== "close-delete-expired-pending-provision-topic" ||
        provision.id !== action.pendingProvisionId ||
        !provisions.some((initial) => sameSnapshot(initial, provision))
      )
        return true;
    }
    return false;
  };
}

export interface TelegramTopicTargetStoreOptions {
  path: string | (() => string);
  telegramProfile?: string | (() => string | undefined);
  getNowMs?: () => number;
  canPersist?: () => boolean;
  commitPersist?: (commit: () => void) => boolean;
  consolidated?: Pick<
    TelegramConsolidatedWorkspaceStorageOptions,
    "captureAuthority" | "publishIfOwned"
  > & { stateTransaction?: TelegramRuntimeStateTransaction; getSessionGeneration?: () => number };
  getExternalReservedSlots?: (assertAllocationCurrent?: () => void) => readonly string[];
  assertAllocationCurrent?: () => void;
}

export interface TelegramTopicTargetProvisionerDeps {
  topicChatId: number;
  issueWorkspaceProvision?: (operator: number, issue: () => void) => void;
  store: Pick<
    TelegramTopicTargetStore,
    | "list"
    | "getByProfileKey"
    | "getActiveByInstanceId"
    | "getIdentityByProfileKey"
    | "forgetIdentityByProfileKey"
    | "upsert"
    | "markStaleByTarget"
    | "allocateSlot"
    | "claimReusableTarget"
    | "allowsWorkspaceProvision"
    | "listWorkspaceBindings"
    | "listPendingProvisions"
    | "upsertPendingProvision"
    | "capturePendingProvisionRecovery"
    | "withPendingProvision"
    | "removePendingProvision"
    | "listSyncObservations"
    | "listPendingCleanups"
    | "persist"
  >;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  topicNameTemplate?: string;
  resolveInitialWorkspaceDisplayTitle?: (
    binding: TelegramWorkspaceDisplayBinding,
  ) => string | undefined;
  getNowMs?: () => number;
  getRandom?: () => number;
  getCurrentLeaderEpoch?: () => number | string | undefined;
  claimPendingTargets?: boolean;
}

export interface TelegramTopicTargetRenamerDeps {
  store: Pick<
    TelegramTopicTargetStore,
    "list" | "listWorkspaceBindings" | "listPendingProvisions"
  > & {
    renameByTarget: (
      ...args: Parameters<TelegramTopicTargetStore["renameByTarget"]>
    ) =>
      | ReturnType<TelegramTopicTargetStore["renameByTarget"]>
      | Promise<ReturnType<TelegramTopicTargetStore["renameByTarget"]>>;
  };
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
    options?: TelegramApiCallOptions,
  ) => Promise<TResponse>;
  assertAuthority?: () => void;
  shouldRenameDisplayedTitle?: () => boolean;
  topicNameTemplate?: string;
}

export interface TelegramTopicTargetProvisionRequest {
  instanceId: string;
  owner?: TelegramThreadOwner;
  /** Legacy string key derived from `owner`; always present in memory. */
  profileKey: string;
  threadName?: string;
  preferredSlot?: string;
  workspaceBindingKey?: string;
  workspaceCwd?: string;
}

/** Pending creation evidence cannot bypass an exact target's unresolved cleanup or closure. */
export function assertTelegramPendingTopicRecoveryAllowed(
  store: Pick<
    TelegramTopicTargetStore,
    "listPendingProvisions" | "listPendingCleanups" | "listSyncObservations"
  >,
  target: TelegramTarget,
): void {
  if (
    !store
      .listPendingProvisions()
      .some((entry) => entry.target && targetMatches(entry.target, target))
  )
    return;
  if (
    store
      .listPendingCleanups()
      .some((entry) => targetMatches(entry.target, target)) ||
    store
      .listSyncObservations()
      .some(
        (entry) =>
          targetMatches(entry.target, target) && entry.syncStatus === "closed",
      )
  ) {
    throw new Error(
      "Telegram pending topic requires reconciliation before recovery.",
    );
  }
}

/** Settle creation-title evidence with the exact Workspace claim; caller fences and persists. */
export function commitTelegramWorkspaceProvisionBinding(input: {
  store: Pick<
    TelegramTopicTargetStore,
    | "upsertWorkspaceBinding"
    | "setWorkspaceDisplayTitle"
    | "listPendingProvisions"
    | "removePendingProvision"
    | "listPendingCleanups"
    | "listSyncObservations"
  >;
  binding: TelegramWorkspaceThreadBinding;
  instanceId: string;
  profileKey: string;
  displayTitle?: string;
  /** Only for a newly provisioned target from current explicit operator demand. */
  assignment?: "fresh-explicit";
}): TelegramWorkspaceThreadBinding {
  assertTelegramPendingTopicRecoveryAllowed(input.store, input.binding.target);
  const pending = input.store
    .listPendingProvisions()
    .filter(
      (provision) =>
        provision.target &&
        targetMatches(provision.target, input.binding.target) &&
        provision.slot === input.binding.slot &&
        (provision.instanceId === input.instanceId ||
          provision.profileKey === input.profileKey),
    );
  const titles = new Set(
    pending
      .map((provision) => provision.displayTitle)
      .filter((title) => title !== undefined),
  );
  if (input.displayTitle !== undefined) titles.add(input.displayTitle);
  if (titles.size > 1)
    throw new Error("Telegram Workspace creation title evidence conflicts.");
  const displayTitle = titles.values().next().value;
  const committed = input.store.upsertWorkspaceBinding(
    input.binding,
    input.instanceId,
    input.assignment,
  );
  if (!committed) throw new Error("Telegram Workspace binding claim changed.");
  if (
    displayTitle !== undefined &&
    !input.store.setWorkspaceDisplayTitle(committed, displayTitle)
  ) {
    throw new Error("Telegram Workspace display title commit changed binding.");
  }
  for (const provision of pending)
    input.store.removePendingProvision(provision.id);
  return displayTitle === undefined
    ? committed
    : { ...committed, displayTitle };
}

export interface TelegramTopicTargetRenameRequest {
  target: TelegramTarget & { threadId: number };
  threadName: string;
  slot?: string;
}

export interface TelegramTopicTargetProvisionResult {
  target: TelegramTarget & { threadId: number };
  reused: boolean;
  record: TelegramTopicTargetRecord;
  displayTitle?: string;
}

interface TelegramTopicResult {
  message_thread_id?: number;
}

const TELEGRAM_LEADER_SESSION_HANDOFF_KEY = "__piTelegramLeaderSessionHandoff";
export const TELEGRAM_LEADER_SESSION_HANDOFF_TTL_MS = 30_000;

export interface TelegramLeaderSessionHandoff {
  pid: number;
  instanceId: string;
  createdAtMs: number;
  profileKey: string;
  target: TelegramTarget & { threadId: number };
  slot?: string;
  threadName?: string;
}

export function getTelegramLeaderSessionHandoff():
  TelegramLeaderSessionHandoff | undefined {
  const value = (globalThis as Record<string, unknown>)[
    TELEGRAM_LEADER_SESSION_HANDOFF_KEY
  ];
  if (!value || typeof value !== "object") return undefined;
  const handoff = value as Partial<TelegramLeaderSessionHandoff>;
  if (
    typeof handoff.pid !== "number" ||
    typeof handoff.instanceId !== "string" ||
    typeof handoff.createdAtMs !== "number" ||
    typeof handoff.profileKey !== "string" ||
    typeof handoff.target?.chatId !== "number" ||
    typeof handoff.target.threadId !== "number"
  ) {
    return undefined;
  }
  return handoff as TelegramLeaderSessionHandoff;
}

export function setTelegramLeaderSessionHandoff(
  handoff: TelegramLeaderSessionHandoff | undefined,
): void {
  const store = globalThis as Record<string, unknown>;
  if (!handoff) delete store[TELEGRAM_LEADER_SESSION_HANDOFF_KEY];
  else store[TELEGRAM_LEADER_SESSION_HANDOFF_KEY] = handoff;
}

function isTelegramLeaderSessionHandoffFresh(
  handoff: TelegramLeaderSessionHandoff | undefined,
  options: { pid?: number; nowMs?: number; ttlMs?: number } = {},
): handoff is TelegramLeaderSessionHandoff {
  if (!handoff) return false;
  const pid = options.pid ?? process.pid;
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? TELEGRAM_LEADER_SESSION_HANDOFF_TTL_MS;
  return handoff.pid === pid && nowMs - handoff.createdAtMs <= ttlMs;
}

export function getTelegramThreadOwnerKey(owner: TelegramThreadOwner): string {
  switch (owner.kind) {
    case "leader": {
      const base = owner.cwd
        ? `cwd:${owner.cwd}`
        : `leader:${owner.instanceId ?? "default"}`;
      return owner.telegramProfile
        ? `profile:${owner.telegramProfile}:${base}`
        : base;
    }
    case "manual-follower":
      return owner.telegramProfile
        ? `profile:${owner.telegramProfile}:manual:${owner.instanceId}`
        : `manual:${owner.instanceId}`;
    case "pending-topic":
      return `topic:${owner.chatId}:${owner.threadId}`;
    case "legacy":
      return `legacy:${owner.key}`;
  }
}

export function getTelegramThreadOwnerFromProfileKey(
  profileKey: string,
): TelegramThreadOwner {
  if (profileKey.startsWith("profile:")) {
    const [, telegramProfile, ownerKind, ...rest] = profileKey.split(":");
    const value = rest.join(":");
    if (ownerKind === "cwd")
      return { kind: "leader", cwd: value, telegramProfile };
    if (ownerKind === "leader")
      return { kind: "leader", instanceId: value, telegramProfile };
    if (ownerKind === "manual")
      return { kind: "manual-follower", instanceId: value, telegramProfile };
  }
  if (profileKey.startsWith("cwd:"))
    return { kind: "leader", cwd: profileKey.slice(4) };
  if (profileKey.startsWith("manual:")) {
    return { kind: "manual-follower", instanceId: profileKey.slice(7) };
  }
  if (profileKey.startsWith("topic:")) {
    const [, chatIdText, threadIdText] = profileKey.split(":");
    const chatId = Number(chatIdText);
    const threadId = Number(threadIdText);
    if (Number.isInteger(chatId) && Number.isInteger(threadId)) {
      return { kind: "pending-topic", chatId, threadId };
    }
  }
  if (profileKey.startsWith("leader:")) {
    return { kind: "leader", instanceId: profileKey.slice(7) };
  }
  return { kind: "legacy", key: profileKey };
}

function parseThreadOwner(value: unknown): TelegramThreadOwner | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === "leader") {
    return {
      kind: "leader",
      cwd: typeof record.cwd === "string" ? record.cwd : undefined,
      instanceId:
        typeof record.instanceId === "string" ? record.instanceId : undefined,
      ...(typeof record.telegramProfile === "string"
        ? { telegramProfile: record.telegramProfile }
        : {}),
    };
  }
  if (
    record.kind === "manual-follower" &&
    typeof record.instanceId === "string"
  ) {
    return {
      kind: "manual-follower",
      instanceId: record.instanceId,
      ...(typeof record.telegramProfile === "string"
        ? { telegramProfile: record.telegramProfile }
        : {}),
    };
  }
  if (
    record.kind === "pending-topic" &&
    typeof record.chatId === "number" &&
    typeof record.threadId === "number" &&
    Number.isInteger(record.threadId)
  ) {
    return {
      kind: "pending-topic",
      chatId: record.chatId,
      threadId: record.threadId,
    };
  }
  if (record.kind === "legacy" && typeof record.key === "string") {
    return { kind: "legacy", key: record.key };
  }
  return undefined;
}

function getRecordOwner(
  record: TelegramTopicTargetRecord,
): TelegramThreadOwner {
  return (
    record.owner ?? getTelegramThreadOwnerFromProfileKey(record.profileKey)
  );
}

function getRecordOwnerKey(record: TelegramTopicTargetRecord): string {
  return getTelegramThreadOwnerKey(getRecordOwner(record));
}

function cloneRecord(
  record: TelegramTopicTargetRecord,
): TelegramTopicTargetRecord {
  const owner = getRecordOwner(record);
  return {
    ...record,
    owner: { ...owner },
    profileKey: getTelegramThreadOwnerKey(owner),
    target: { ...record.target },
  };
}

function getPersistedThreadName(
  record: Record<string, unknown>,
): string | undefined {
  const value =
    typeof record.threadName === "string"
      ? record.threadName
      : typeof record.displayName === "string"
        ? record.displayName
        : undefined;
  return value ? normalizeTelegramTopicTargetThreadName(value) : undefined;
}

function normalizeRecord(
  value: unknown,
): TelegramTopicTargetRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const target = record.target;
  const owner =
    parseThreadOwner(record.owner) ??
    (typeof record.profileKey === "string" && record.profileKey.length > 0
      ? getTelegramThreadOwnerFromProfileKey(record.profileKey)
      : undefined);
  if (!owner) return undefined;
  const parsedTarget = parseStoredThreadTarget(target);
  if (!parsedTarget) return undefined;
  const status = record.status;
  if (
    status !== "active" &&
    status !== "offline" &&
    status !== "stale" &&
    status !== "pending" &&
    status !== "starting" &&
    status !== "probe-required" &&
    status !== "failed"
  )
    return undefined;
  if (
    typeof record.createdAtMs !== "number" ||
    typeof record.updatedAtMs !== "number"
  )
    return undefined;
  const threadName = getPersistedThreadName(record);
  const normalized: TelegramTopicTargetRecord = {
    profileKey: getTelegramThreadOwnerKey(owner),
    owner,
    target: parsedTarget,
    status,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(threadName !== undefined ? { threadName } : {}),
    ...(typeof record.manualThreadName === "string" &&
    normalizeTelegramTopicTargetThreadName(record.manualThreadName)
      ? {
          manualThreadName: normalizeTelegramTopicTargetThreadName(
            record.manualThreadName,
          ),
        }
      : {}),
    instanceId:
      typeof record.instanceId === "string" ? record.instanceId : undefined,
    slot: typeof record.slot === "string" ? record.slot : undefined,
  };
  const syncStatus = record.syncStatus ?? record.twinStatus;
  if (
    syncStatus === "open" ||
    syncStatus === "closed" ||
    syncStatus === "deleted" ||
    syncStatus === "unknown"
  ) {
    normalized.syncStatus = syncStatus;
  }
  if (typeof record.lastError === "string")
    normalized.lastError = record.lastError;
  const lastSyncObservedAtMs =
    record.lastSyncObservedAtMs ?? record.lastTwinObservedAtMs;
  if (typeof lastSyncObservedAtMs === "number") {
    normalized.lastSyncObservedAtMs = lastSyncObservedAtMs;
  }
  const lastSyncProbeAtMs =
    record.lastSyncProbeAtMs ?? record.lastTwinProbeAtMs;
  if (typeof lastSyncProbeAtMs === "number") {
    normalized.lastSyncProbeAtMs = lastSyncProbeAtMs;
  }
  const lastSyncError = record.lastSyncError ?? record.lastTwinError;
  if (typeof lastSyncError === "string") {
    normalized.lastSyncError = lastSyncError;
  }
  if (typeof record.lastReconcileAction === "string") {
    normalized.lastReconcileAction = record.lastReconcileAction;
  }
  if (typeof record.rerouteConfirmedAtMs === "number") {
    normalized.rerouteConfirmedAtMs = record.rerouteConfirmedAtMs;
  }
  return normalized;
}

function isPersistedThreadRecord(record: TelegramTopicTargetRecord): boolean {
  return (
    ThreadReconciler.isCurrentThreadRecord(record) ||
    record.status === "probe-required"
  );
}

function normalizeIdentityRecord(
  value: unknown,
): TelegramThreadIdentityRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.profileKey !== "string" || record.profileKey.length === 0)
    return undefined;
  if (typeof record.updatedAtMs !== "number") return undefined;
  const identity: TelegramThreadIdentityRecord = {
    profileKey: record.profileKey,
    updatedAtMs: record.updatedAtMs,
  };
  const persistedThreadName = getPersistedThreadName(record);
  if (persistedThreadName) {
    const threadName =
      normalizeTelegramTopicTargetThreadName(persistedThreadName);
    if (threadName) identity.threadName = threadName;
  }
  if (typeof record.slot === "string" && /^[A-Z]$/.test(record.slot)) {
    identity.slot = record.slot;
  }
  return identity.threadName || identity.slot ? identity : undefined;
}

function cloneIdentityRecord(
  identity: TelegramThreadIdentityRecord,
): TelegramThreadIdentityRecord {
  return { ...identity };
}

function indexWorkspaceBindings(
  bindings: readonly TelegramWorkspaceThreadBinding[],
): Map<string, TelegramWorkspaceThreadBinding> {
  return new Map(
    bindings.map((binding) => [
      getWorkspaceBindingMapKey(binding),
      cloneWorkspaceBinding(binding),
    ]),
  );
}

function getWorkspaceBindingMapKey(
  // Cleanup snapshots probe the map with exact stored text, not a new identity.
  binding: { cwd: string; instanceSlot: string; sessionId?: string },
): string {
  return `${binding.cwd}\u0000${binding.sessionId ?? ""}\u0000${binding.instanceSlot}`;
}

function normalizeWorkspaceJournalSources(
  value: unknown,
): TelegramWorkspaceJournalSource[] | undefined {
  if (!Array.isArray(value) || value.length > 256) return undefined;
  const sources = new Map<string, TelegramWorkspaceJournalSource>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return undefined;
    const source = entry as Record<string, unknown>;
    if (
      Object.keys(source).some(
        (key) => key !== "sessionId" && key !== "recipientBindingKey",
      ) ||
      typeof source.sessionId !== "string" ||
      normalizeTelegramSessionId(source.sessionId) !== source.sessionId ||
      typeof source.recipientBindingKey !== "string" ||
      !source.recipientBindingKey ||
      source.recipientBindingKey.length > 512
    )
      return undefined;
    const normalized = {
      sessionId: source.sessionId,
      recipientBindingKey: source.recipientBindingKey,
    };
    sources.set(JSON.stringify(normalized), normalized);
  }
  return Array.from(sources.values());
}

function normalizeWorkspaceRevokedWriter(value: unknown): TelegramWorkspaceRevokedWriter | undefined {
  if (!restoreObject(value) || Object.keys(value).some(key => ![
    "instanceId", "registrationGeneration", "registrationIncarnation", "profileKey",
    "sessionId", "bindingKey", "target",
  ].includes(key))) return undefined;
  const { instanceId, registrationGeneration, registrationIncarnation, profileKey, sessionId, bindingKey, target } = value;
  const validId = (id: unknown): id is string =>
    typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id;
  if (!validId(instanceId) || !validId(registrationGeneration) ||
    typeof registrationIncarnation !== "string" || !/^[a-f0-9]{48}$/u.test(registrationIncarnation) ||
    !validId(profileKey) || !validId(sessionId) || normalizeTelegramSessionId(sessionId) !== sessionId ||
    !validId(bindingKey) || !restoreObject(target) ||
    Object.keys(target).some(key => key !== "chatId" && key !== "threadId") ||
    typeof target.chatId !== "number" || !Number.isSafeInteger(target.chatId) || target.chatId <= 0 ||
    typeof target.threadId !== "number" || !Number.isSafeInteger(target.threadId) || target.threadId <= 0)
    return undefined;
  const owner = getTelegramThreadOwnerFromProfileKey(profileKey);
  if (owner.kind !== "manual-follower" || !validId(owner.instanceId) ||
    getTelegramThreadOwnerKey(owner) !== profileKey) return undefined;
  return { instanceId, registrationGeneration, registrationIncarnation, profileKey, sessionId, bindingKey,
    target: { chatId: target.chatId, threadId: target.threadId } };
}

function revokedWriterMatchesBinding(
  writer: TelegramWorkspaceRevokedWriter,
  binding: Pick<TelegramWorkspaceThreadBinding, "sessionId" | "bindingKey" | "target" | "journalSources">,
): boolean {
  return writer.sessionId === binding.sessionId && writer.bindingKey === binding.bindingKey &&
    targetMatches(writer.target, binding.target) && binding.journalSources?.some(source =>
      source.sessionId === writer.sessionId && source.recipientBindingKey === writer.profileKey) === true;
}

function normalizeWorkspaceBindingEviction(
  value: unknown,
): TelegramWorkspaceBindingEviction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) => key !== "operationId" && key !== "requestedAtMs" && key !== "revokedWriter",
    ) ||
    typeof record.operationId !== "string" ||
    !record.operationId ||
    record.operationId.length > 512 ||
    record.operationId.trim() !== record.operationId ||
    typeof record.requestedAtMs !== "number" ||
    !Number.isFinite(record.requestedAtMs) ||
    record.requestedAtMs < 0
  )
    return undefined;
  const revokedWriter = normalizeWorkspaceRevokedWriter(record.revokedWriter);
  if (record.revokedWriter !== undefined && !revokedWriter) return undefined;
  return {
    operationId: record.operationId,
    requestedAtMs: record.requestedAtMs,
    ...(revokedWriter ? { revokedWriter } : {}),
  };
}

function normalizeWorkspaceBindingRecord(
  value: unknown,
): TelegramWorkspaceThreadBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.cwd !== "string" ||
    typeof record.workspaceKey !== "string" ||
    typeof record.instanceSlot !== "string" ||
    typeof record.bindingKey !== "string" ||
    typeof record.updatedAtMs !== "number"
  ) {
    return undefined;
  }
  const cwd = normalizeTelegramWorkspacePath(record.cwd);
  const sessionId =
    typeof record.sessionId === "string"
      ? normalizeTelegramSessionId(record.sessionId)
      : undefined;
  const sessionKey =
    typeof record.sessionKey === "string" ? record.sessionKey : undefined;
  const hasSessionFields =
    record.sessionId !== undefined || record.sessionKey !== undefined;
  const expectedSessionKey = sessionId
    ? createTelegramSessionKey(sessionId)
    : undefined;
  const expectedBindingKey = getExpectedWorkspaceBindingKey(record.workspaceKey, record.instanceSlot, expectedSessionKey);
  if (
    !cwd ||
    cwd !== record.cwd ||
    !record.workspaceKey ||
    !/^[a-z]+$/u.test(record.instanceSlot) ||
    (hasSessionFields && (!sessionId || sessionKey !== expectedSessionKey)) ||
    record.bindingKey !== expectedBindingKey
  ) {
    return undefined;
  }
  const targetValue = record.target;
  if (
    !targetValue ||
    typeof targetValue !== "object" ||
    Array.isArray(targetValue)
  ) {
    return undefined;
  }
  const target = targetValue as Record<string, unknown>;
  if (
    typeof target.chatId !== "number" ||
    typeof target.threadId !== "number" ||
    !Number.isInteger(target.threadId)
  ) {
    return undefined;
  }
  const threadName = getPersistedThreadName(record);
  const manualThreadName =
    typeof record.manualThreadName === "string"
      ? normalizeTelegramTopicTargetThreadName(record.manualThreadName)
      : undefined;
  const slot =
    typeof record.slot === "string" && /^[A-Z]$/u.test(record.slot)
      ? record.slot
      : undefined;
  const journalBindingKeys =
    Array.isArray(record.journalBindingKeys) &&
    record.journalBindingKeys.every(
      (key) => typeof key === "string" && key.length > 0 && key.length <= 512,
    )
      ? Array.from(new Set(record.journalBindingKeys as string[]))
      : undefined;
  const journalSources =
    record.journalSources === undefined
      ? undefined
      : normalizeWorkspaceJournalSources(record.journalSources);
  if (record.journalSources !== undefined && !journalSources) return undefined;
  const inactiveSinceMs =
    typeof record.inactiveSinceMs === "number" &&
    Number.isFinite(record.inactiveSinceMs) &&
    record.inactiveSinceMs >= 0
      ? record.inactiveSinceMs
      : undefined;
  const eviction =
    record.eviction === undefined
      ? undefined
      : normalizeWorkspaceBindingEviction(record.eviction);
  if (
    record.eviction !== undefined &&
    (!eviction || inactiveSinceMs === undefined || (eviction.revokedWriter &&
      !revokedWriterMatchesBinding(eviction.revokedWriter, {
        sessionId, bindingKey: record.bindingKey, journalSources,
        target: { chatId: target.chatId, threadId: target.threadId },
      })))
  )
    return undefined;
  const lastMeaningfulUseAtMs =
    typeof record.lastMeaningfulUseAtMs === "number" &&
    Number.isFinite(record.lastMeaningfulUseAtMs) &&
    record.lastMeaningfulUseAtMs >= 0
      ? record.lastMeaningfulUseAtMs
      : undefined;
  return {
    cwd,
    workspaceKey: record.workspaceKey,
    ...(sessionId && sessionKey ? { sessionId, sessionKey } : {}),
    instanceSlot: record.instanceSlot,
    bindingKey: record.bindingKey,
    ...(record.showSlotSuffix === true ? { showSlotSuffix: true } : {}),
    ...(typeof record.displayTitle === "string" && record.displayTitle.trim()
      ? { displayTitle: record.displayTitle }
      : {}),
    ...(inactiveSinceMs !== undefined ? { inactiveSinceMs } : {}),
    ...(lastMeaningfulUseAtMs !== undefined
      ? { lastMeaningfulUseAtMs }
      : {}),
    ...(eviction ? { eviction } : {}),
    ...(journalBindingKeys ? { journalBindingKeys } : {}),
    ...(journalSources ? { journalSources } : {}),
    ...(record.journalBindingsComplete === true &&
    (journalBindingKeys || journalSources)
      ? { journalBindingsComplete: true as const }
      : {}),
    target: { chatId: target.chatId, threadId: target.threadId },
    ...(threadName ? { threadName } : {}),
    ...(manualThreadName ? { manualThreadName } : {}),
    ...(slot ? { slot } : {}),
    updatedAtMs: record.updatedAtMs,
  };
}

function cloneWorkspaceBinding(
  binding: TelegramWorkspaceThreadBinding,
): TelegramWorkspaceThreadBinding {
  return {
    ...binding,
    target: { ...binding.target },
    ...(binding.eviction ? { eviction: structuredClone(binding.eviction) } : {}),
    ...(binding.journalBindingKeys
      ? { journalBindingKeys: [...binding.journalBindingKeys] }
      : {}),
    ...(binding.journalSources
      ? {
          journalSources: binding.journalSources.map((source) => ({
            ...source,
          })),
        }
      : {}),
  };
}

function cloneSessionReplacementIntent(
  intent: TelegramSessionReplacementIntent,
): TelegramSessionReplacementIntent {
  return { ...intent, target: { ...intent.target } };
}

export function normalizeTelegramSessionReplacementIntent(
  value: unknown,
): TelegramSessionReplacementIntent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const target = record.target as Record<string, unknown> | undefined;
  const cwd = typeof record.cwd === "string" ? normalizeTelegramWorkspacePath(record.cwd) : undefined;
  if (
    !cwd ||
    typeof record.profileName !== "string" ||
    !record.profileName ||
    typeof record.sourceSessionId !== "string" ||
    !normalizeTelegramSessionId(record.sourceSessionId) ||
    typeof record.sourceUpdateId !== "number" ||
    !Number.isSafeInteger(record.sourceUpdateId) ||
    !target ||
    typeof target.chatId !== "number" ||
    (target.threadId !== undefined &&
      (typeof target.threadId !== "number" ||
        !Number.isSafeInteger(target.threadId))) ||
    typeof record.messageId !== "number" ||
    !Number.isSafeInteger(record.messageId) ||
    typeof record.createdAtMs !== "number" ||
    !Number.isSafeInteger(record.createdAtMs) ||
    typeof record.expiresAtMs !== "number" ||
    !Number.isSafeInteger(record.expiresAtMs) ||
    record.expiresAtMs <= record.createdAtMs ||
    (record.sourceInstanceId !== undefined &&
      (typeof record.sourceInstanceId !== "string" ||
        !record.sourceInstanceId ||
        record.sourceInstanceId.length > 256))
  )
    return undefined;
  const continuity =
    record.continuity === "workspace-thread" ||
    record.continuity === "classic-chat"
      ? record.continuity
      : target.threadId !== undefined
        ? "workspace-thread"
        : "classic-chat";
  if ((continuity === "workspace-thread") !== (target.threadId !== undefined)) {
    return undefined;
  }
  return {
    continuity,
    cwd,
    profileName: record.profileName,
    sourceSessionId: normalizeTelegramSessionId(record.sourceSessionId)!,
    sourceUpdateId: record.sourceUpdateId,
    target: {
      chatId: target.chatId,
      ...(typeof target.threadId === "number"
        ? { threadId: target.threadId }
        : {}),
    },
    messageId: record.messageId,
    ...(typeof record.slot === "string" ? { slot: record.slot } : {}),
    ...(typeof record.threadName === "string"
      ? { threadName: record.threadName }
      : {}),
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    ...(typeof record.sourceInstanceId === "string"
      ? { sourceInstanceId: record.sourceInstanceId }
      : {}),
  };
}

function normalizeWorkspaceRetirementIntent(
  value: unknown,
): TelegramWorkspaceRetirementIntent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const binding = normalizeWorkspaceBindingRecord(record.binding);
  if (
    typeof record.id !== "string" ||
    !record.id ||
    record.reason !== "pressure" ||
    typeof record.profileKey !== "string" ||
    !record.profileKey ||
    !binding?.slot ||
    binding.inactiveSinceMs === undefined ||
    !(
      (typeof record.leaderEpoch === "number" &&
        Number.isFinite(record.leaderEpoch)) ||
      (typeof record.leaderEpoch === "string" && record.leaderEpoch.length > 0)
    ) ||
    typeof record.requestedAtMs !== "number" ||
    !Number.isFinite(record.requestedAtMs) ||
    record.requestedAtMs < 0
  )
    return undefined;
  return {
    id: record.id,
    reason: record.reason,
    profileKey: record.profileKey,
    binding,
    leaderEpoch: record.leaderEpoch,
    requestedAtMs: record.requestedAtMs,
  };
}

function getExpectedWorkspaceBindingKey(workspaceKey: string, instanceSlot: string, sessionKey?: string): string {
  const legacyKey = instanceSlot === "a" ? workspaceKey : `${workspaceKey}${instanceSlot}`;
  return sessionKey ? `${legacyKey}-s-${sessionKey}` : legacyKey;
}

function parseRetiredWorkspaceEvictions(value: unknown): RetiredWorkspaceEviction[] {
  if (!Array.isArray(value)) throw new Error("Invalid retired Workspace eviction evidence.");
  const keys = new Set<string>();
  return value.map((entry) => {
    if (!restoreObject(entry)) throw new Error("Invalid retired Workspace eviction evidence.");
    const cwd = typeof entry.cwd === "string" ? normalizeTelegramWorkspacePath(entry.cwd) : undefined;
    if (Object.keys(entry).some(key => !["cwd", "sessionId", "workspaceKey", "instanceSlot", "bindingKey", "retirementId", "pendingJournalCleanup"].includes(key)) ||
      !cwd || cwd !== entry.cwd ||
      (entry.sessionId !== undefined && (typeof entry.sessionId !== "string" || !entry.sessionId || normalizeTelegramSessionId(entry.sessionId) !== entry.sessionId)) ||
      typeof entry.workspaceKey !== "string" || !entry.workspaceKey ||
      typeof entry.instanceSlot !== "string" || !/^[a-z]+$/u.test(entry.instanceSlot) ||
      typeof entry.bindingKey !== "string" || !entry.bindingKey || keys.has(entry.bindingKey) ||
      typeof entry.retirementId !== "string" || !entry.retirementId)
      throw new Error("Invalid retired Workspace eviction evidence.");
    const sessionKey = entry.sessionId ? createTelegramSessionKey(entry.sessionId) : undefined;
    if (entry.bindingKey !== getExpectedWorkspaceBindingKey(entry.workspaceKey, entry.instanceSlot, sessionKey))
      throw new Error("Invalid retired Workspace eviction identity.");
    let pendingJournalCleanup: RetiredWorkspaceEviction["pendingJournalCleanup"];
    if (entry.pendingJournalCleanup !== undefined) {
      const cleanup = entry.pendingJournalCleanup;
      if (!restoreObject(cleanup) || Object.keys(cleanup).some(key => key !== "sources" && key !== "complete" && key !== "profileKey") ||
          typeof cleanup.complete !== "boolean" || typeof cleanup.profileKey !== "string" || !cleanup.profileKey || cleanup.profileKey.length > 512)
        throw new Error("Invalid retired Workspace journal cleanup evidence.");
      const sources = normalizeWorkspaceJournalSources(cleanup.sources);
      if (!sources) throw new Error("Invalid retired Workspace journal sources.");
      pendingJournalCleanup = { sources, complete: cleanup.complete, profileKey: cleanup.profileKey };
    }
    keys.add(entry.bindingKey);
    return {
      cwd, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      workspaceKey: entry.workspaceKey, instanceSlot: entry.instanceSlot,
      bindingKey: entry.bindingKey, retirementId: entry.retirementId,
      ...(pendingJournalCleanup ? { pendingJournalCleanup } : {}),
    };
  });
}

function cloneWorkspaceRetirementIntent(
  intent: TelegramWorkspaceRetirementIntent,
): TelegramWorkspaceRetirementIntent {
  return { ...intent, binding: cloneWorkspaceBinding(intent.binding) };
}

function normalizeBotStateSnapshot(value: unknown): TelegramBotStateSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { threadMode: "unknown" };
  }
  const record = value as Record<string, unknown>;
  const threadMode =
    record.threadMode === "enabled" || record.threadMode === "disabled"
      ? record.threadMode
      : "unknown";
  return {
    threadMode,
    updatedAtMs:
      typeof record.updatedAtMs === "number" ? record.updatedAtMs : undefined,
    lastSlot:
      typeof record.lastSlot === "string" && /^[A-Z]$/.test(record.lastSlot)
        ? record.lastSlot
        : undefined,
    lastReconcileAction:
      typeof record.lastReconcileAction === "string"
        ? record.lastReconcileAction
        : undefined,
  };
}

// A release is negative routing evidence, never a Telegram absence or a deletion permit.
const PRESSURE_RELEASE = "pressure-slot-released";
function isReleasedTarget(observations: readonly TelegramTopicSyncObservation[] | undefined, target: TelegramTarget, issuedAtMs?: number): boolean {
  return observations?.some(entry =>
    entry.lastReconcileAction === PRESSURE_RELEASE && (issuedAtMs === undefined || entry.observedAtMs === issuedAtMs) &&
    targetMatches(entry.target, target)) === true;
}

function normalizeSyncObservation(
  value: unknown,
): TelegramTopicSyncObservation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const target = parseStoredThreadTarget(record.target);
  const syncStatus = record.syncStatus;
  if (
    !target ||
    (syncStatus !== "open" &&
      syncStatus !== "closed" &&
      syncStatus !== "deleted" &&
      syncStatus !== "unknown")
  ) {
    return undefined;
  }
  return {
    target,
    syncStatus,
    observedAtMs:
      typeof record.observedAtMs === "number" ? record.observedAtMs : 0,
    instanceId:
      typeof record.instanceId === "string" ? record.instanceId : undefined,
    slot: typeof record.slot === "string" ? record.slot : undefined,
    lastSyncError:
      typeof record.lastSyncError === "string"
        ? record.lastSyncError
        : undefined,
    lastReconcileAction:
      typeof record.lastReconcileAction === "string"
        ? record.lastReconcileAction
        : undefined,
  };
}

function normalizePendingProvision(
  value: unknown,
): TelegramThreadPendingProvision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const owner = record.owner;
  if (owner !== "leader" && owner !== "manual-follower") return undefined;
  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  if (typeof record.instanceId !== "string" || record.instanceId.length === 0)
    return undefined;
  if (typeof record.startedAtMs !== "number") return undefined;
  const target = parseStoredThreadTarget(record.target);
  return {
    id: record.id,
    owner,
    instanceId: record.instanceId,
    ...(typeof record.profileKey === "string"
      ? { profileKey: record.profileKey }
      : {}),
    ...(record.status === "in-flight" || record.status === "ambiguous"
      ? { status: record.status }
      : {}),
    ...(typeof record.workspaceBindingKey === "string"
      ? { workspaceBindingKey: record.workspaceBindingKey }
      : {}),
    ...(typeof record.threadName === "string"
      ? { threadName: record.threadName }
      : {}),
    ...(typeof record.displayTitle === "string" && record.displayTitle.trim()
      ? { displayTitle: record.displayTitle }
      : {}),
    ...(typeof record.slot === "string" ? { slot: record.slot } : {}),
    ...(target ? { target } : {}),
    startedAtMs: record.startedAtMs,
    ...(typeof record.expiresAtMs === "number"
      ? { expiresAtMs: record.expiresAtMs }
      : {}),
    ...(typeof record.leaderEpoch === "number" ||
    typeof record.leaderEpoch === "string"
      ? { leaderEpoch: record.leaderEpoch }
      : {}),
  };
}

function normalizePendingCleanup(
  value: unknown,
): TelegramThreadCleanupIntent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const target = parseStoredThreadTarget(record.target);
  if (!target) return undefined;
  const owner = record.owner;
  if (owner !== "leader" && owner !== "manual-follower") return undefined;
  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  if (typeof record.instanceId !== "string" || record.instanceId.length === 0)
    return undefined;
  if (
    typeof record.runtimeGeneration !== "string" ||
    record.runtimeGeneration.length === 0
  ) {
    return undefined;
  }
  if (typeof record.requestedAtMs !== "number") return undefined;
  return {
    id: record.id,
    owner,
    instanceId: record.instanceId,
    runtimeGeneration: record.runtimeGeneration,
    ...(typeof record.profileKey === "string"
      ? { profileKey: record.profileKey }
      : {}),
    target,
    requestedAtMs: record.requestedAtMs,
  };
}

function normalizeReservation(
  value: unknown,
): TelegramThreadReservation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const target = parseStoredThreadTarget(record.target);
  const slot = typeof record.slot === "string" ? record.slot : undefined;
  const reason = typeof record.reason === "string" ? record.reason : undefined;
  if (!target || !slot || !reason) return undefined;
  return {
    target,
    slot,
    reason,
    createdAtMs:
      typeof record.createdAtMs === "number" ? record.createdAtMs : 0,
    updatedAtMs:
      typeof record.updatedAtMs === "number" ? record.updatedAtMs : 0,
    expiresAtMs:
      typeof record.expiresAtMs === "number" ? record.expiresAtMs : undefined,
    instanceId:
      typeof record.instanceId === "string" ? record.instanceId : undefined,
    lastReconcileAction:
      typeof record.lastReconcileAction === "string"
        ? record.lastReconcileAction
        : undefined,
  };
}

function normalizeTelegramWorkspaceRelocationRequest(
  value: unknown,
): TelegramWorkspaceRelocationRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const request = value as TelegramWorkspaceRelocationRequest;
  const binding = normalizeWorkspaceBindingRecord(request.binding);
  const owner = normalizeRecord(request.owner);
  const target = request.target;
  if (
    typeof request.operationId !== "string" ||
    !request.operationId ||
    !binding?.sessionId ||
    !binding.slot ||
    !/^[A-Z]$/.test(binding.slot) ||
    binding.inactiveSinceMs !== undefined ||
    !owner ||
    owner.status !== "active" ||
    !owner.instanceId ||
    owner.slot !== binding.slot ||
    !["leader", "manual-follower"].includes(owner.owner?.kind ?? "") ||
    (owner.owner?.kind === "leader" &&
      (owner.owner.cwd !== binding.cwd ||
        owner.owner.instanceId !== owner.instanceId)) ||
    !targetMatches(binding.target, owner.target) ||
    !Number.isSafeInteger(binding.target.chatId) ||
    binding.target.chatId === 0 ||
    !Number.isSafeInteger(binding.target.threadId) ||
    binding.target.threadId <= 0 ||
    !target ||
    target.chatId !== binding.target.chatId ||
    !Number.isSafeInteger(target.threadId) ||
    target.threadId <= 0 ||
    targetMatches(target, binding.target)
  )
    return undefined;
  const normalized = {
    operationId: request.operationId,
    binding,
    owner,
    target: { chatId: target.chatId, threadId: target.threadId },
  };
  return isDeepStrictEqual(value, normalized) ? normalized : undefined;
}

const restoreInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const restoreKeys = (
  value: Record<string, unknown>,
  allowed: string[],
): boolean => Object.keys(value).every((key) => allowed.includes(key));
const isTelegramWorkspaceRestoreExecutor = (
  value: unknown,
): value is TelegramWorkspaceRestoreExecutor =>
  restoreObject(value) &&
  restoreKeys(value, ["instanceId", "leaderEpoch"]) &&
  restoreText(value.instanceId) &&
  restoreText(value.leaderEpoch);
export const isTelegramWorkspaceRestoreRecipient = (
  value: unknown,
): value is TelegramWorkspaceRestoreRecipient =>
  restoreObject(value) &&
  restoreKeys(value, ["kind", "instanceId", "sessionId", "generation"]) &&
  (value.kind === "leader" || value.kind === "follower") &&
  restoreText(value.instanceId) &&
  restoreText(value.sessionId) &&
  restoreText(value.generation);
export function isTelegramWorkspaceRestoreRequest(
  value: unknown,
): value is TelegramWorkspaceRestoreRequest {
  if (!restoreObject(value)) return false;
  const { source, ...relocation } = value;
  return (
    !!normalizeTelegramWorkspaceRelocationRequest(relocation) &&
    restoreObject(source) &&
    restoreKeys(source, ["journalBindingKey", "updateIds"]) &&
    restoreText(source.journalBindingKey) &&
    Array.isArray(source.updateIds) &&
    source.updateIds.length > 0 &&
    source.updateIds.every(
      (id, index, ids) =>
        restoreInteger(id) && (index === 0 || id > ids[index - 1]),
    )
  );
}
function isWorkspaceLiveRebindIntent(
  value: unknown,
): value is TelegramWorkspaceLiveRebindIntent {
  if (
    !restoreObject(value) ||
    !restoreKeys(value, [
      "kind",
      "request",
      "operatorUserId",
      "executor",
      "revision",
      "createdAtMs",
      "updatedAtMs",
      "recipient",
      "phase",
      "cleanup",
      "inputRelease",
      "oldTargetProtected",
    ]) ||
    value.kind !== "live-rebind" ||
    !isTelegramWorkspaceRestoreRequest(value.request) ||
    !restoreInteger(value.operatorUserId) ||
    value.operatorUserId !== value.request.target.chatId ||
    !isTelegramWorkspaceRestoreExecutor(value.executor) ||
    !restoreInteger(value.revision) ||
    !restoreInteger(value.createdAtMs) ||
    !restoreInteger(value.updatedAtMs) ||
    value.updatedAtMs < value.createdAtMs ||
    !isTelegramWorkspaceRestoreRecipient(value.recipient) ||
    value.recipient.sessionId !== value.request.binding.sessionId ||
    value.recipient.instanceId !== value.request.owner.instanceId ||
    value.recipient.kind !==
      (value.request.owner.owner?.kind === "leader" ? "leader" : "follower")
  )
    return false;
  if (value.inputRelease !== undefined &&
    (!["held", "issued", "accepted"].includes(value.inputRelease as string) ||
      (value.inputRelease !== "held" && !["released", "finished"].includes(value.phase as string)))) return false;
  if (value.oldTargetProtected !== undefined &&
    (value.oldTargetProtected !== true || value.inputRelease === undefined || value.phase !== "finished" || value.cleanup !== "not-issued")) return false;
  if (value.phase === "rebound") return value.cleanup === undefined;
  if (value.phase === "released")
    return value.cleanup === undefined || value.cleanup === "issued";
  return (
    value.phase === "finished" &&
    ["confirmed", "failed", "unknown", "not-issued"].includes(
      value.cleanup as string,
    )
  );
}
function isTemporaryThreadInput(
  value: unknown,
): value is TelegramTemporaryThreadInput {
  return (
    restoreObject(value) &&
    restoreKeys(value, ["journalBindingKey", "updateIds"]) &&
    restoreText(value.journalBindingKey) &&
    Array.isArray(value.updateIds) &&
    value.updateIds.length > 0 &&
    value.updateIds.length <= TEMPORARY_THREAD_INPUT_CAPACITY &&
    value.updateIds.every(
      (id, index, ids) =>
        restoreInteger(id) && (index === 0 || id > ids[index - 1]),
    )
  );
}
export function getTelegramTemporaryThreadInputs(
  entry: TelegramTemporaryThreadEntry,
): TelegramTemporaryThreadInput[] {
  return structuredClone(
    entry.inputs ?? [
      {
        journalBindingKey: entry.source.journalBindingKey,
        updateIds: [entry.source.updateId],
      },
    ],
  );
}
/** Every known group is durably cancelled or Forward-completed; still not deletion authority by itself. */
export function isTelegramTemporaryThreadFullyResolved(
  entry: TelegramTemporaryThreadEntry,
): boolean {
  const inputs = getTelegramTemporaryThreadInputs(entry),
    resolved = [
      ...(entry.cancelledInputs ?? []),
      ...(entry.completedInputs ?? []),
    ];
  return (
    resolved.length > 0 &&
    inputs.every((input) =>
      resolved.some((other) => isDeepStrictEqual(other, input)),
    )
  );
}
/** Eligibility for the scoped Forward census, not clearance or native issuance authority. */
export function isTelegramTemporaryThreadForwardResolved(entry: TelegramTemporaryThreadEntry): boolean {
  return entry.phase === "created" && entry.forwardProtocol === "one-shot-v1" &&
    entry.completedInputs?.some(completed => entry.forwardedInputs?.some(issued => isDeepStrictEqual(issued, completed))) === true &&
    isTelegramTemporaryThreadFullyResolved(entry);
}
/** One unresolved group may release protection after completion when every other group has a durable terminal fact. */
function isTemporaryThreadReleasedByCompletion(
  entry: TelegramTemporaryThreadEntry,
  completed: TelegramTemporaryThreadInput | undefined,
): boolean {
  if (!completed || !isTemporaryThreadInput(completed)) return false;
  const inputs = getTelegramTemporaryThreadInputs(entry),
    cancelled = [
      ...(entry.cancelledInputs ?? []),
      ...(entry.completedInputs ?? []),
    ];
  const same = (
    left: TelegramTemporaryThreadInput,
    right: TelegramTemporaryThreadInput,
  ): boolean => isDeepStrictEqual(left, right);
  return (
    inputs.some((input) => same(input, completed)) &&
    !cancelled.some((input) => same(input, completed)) &&
    inputs.every(
      (input) =>
        same(input, completed) || cancelled.some((other) => same(other, input)),
    )
  );
}
function isTemporaryThreadInputAdvanceable(
  entry: TelegramTemporaryThreadEntry,
  input: TelegramTemporaryThreadInput,
): boolean {
  return entry.phase === "created" && getTelegramTemporaryThreadInputs(entry).some((candidate) =>
    isDeepStrictEqual(candidate, input),
  );
}

/** A bounded, duplicate-free subset of recorded `inputs` that shares no input with `excluded`. */
function isTemporaryThreadInputSubset(
  value: unknown,
  inputs: readonly unknown[],
  excluded: readonly unknown[] = [],
): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= TEMPORARY_THREAD_INPUT_CAPACITY &&
    value.every(isTemporaryThreadInput) &&
    !value.some(
      (input, index) =>
        !inputs.some((candidate) => isDeepStrictEqual(candidate, input)) ||
        excluded.some((other) => isDeepStrictEqual(other, input)) ||
        value.slice(index + 1).some((other) => isDeepStrictEqual(other, input)),
    )
  );
}

function inspectCancelledOrphanOriginals(
  input: TelegramTemporaryThreadInput,
  target: TelegramTarget & { threadId: number },
  operator: number,
  inspect: Parameters<TelegramWorkspaceRestore["registerCancelledOrphanThread"]>[4],
  isCurrent: () => boolean,
): NonNullable<TelegramTemporaryThreadEntry["orphanCancellation"]>["originals"] | undefined {
  const originals: NonNullable<TelegramTemporaryThreadEntry["orphanCancellation"]>["originals"] = [];
  for (const updateId of input.updateIds) {
    if (!isCurrent()) return undefined;
    const evidence = inspect(updateId), origin = evidence?.originalTarget;
    if (!isCurrent() || evidence?.journalBindingKey !== input.journalBindingKey || evidence.updateId !== updateId ||
      evidence.operatorAuthorityId !== `telegram-owner:${operator}` || !origin ||
      origin.chatId !== target.chatId || origin.threadId !== target.threadId ||
      !Number.isSafeInteger(origin.messageId) || origin.messageId <= 0 ||
      typeof origin.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(origin.sourceSha256) ||
      !restoreText(evidence.retainedPath) || !isAbsolute(evidence.retainedPath) || resolve(evidence.retainedPath) !== evidence.retainedPath ||
      originals.some(value => value.messageId === origin.messageId)) return undefined;
    originals.push({ updateId, messageId: origin.messageId, sourceSha256: origin.sourceSha256, retainedPath: evidence.retainedPath });
  }
  return originals;
}

function isTemporaryThreadEntry(
  value: unknown,
): value is TelegramTemporaryThreadEntry {
  if (
    !restoreObject(value) ||
    !restoreKeys(value, [
      "source",
      "inputs",
      "cancelledInputs",
      "completedInputs",
      "forwardedInputs",
      "forwardProtocol",
      "cleanupIssued",
      "orphanCancellation",
      "operatorUserId",
      "executor",
      "token",
      "phase",
      "target",
      "revision",
      "createdAtMs",
      "updatedAtMs",
    ]) ||
    !restoreObject(value.source) ||
    !restoreKeys(value.source, ["journalBindingKey", "updateId"]) ||
    !restoreText(value.source.journalBindingKey) ||
    !restoreInteger(value.source.updateId) ||
    !restoreInteger(value.operatorUserId) ||
    value.operatorUserId === 0 ||
    !isTelegramWorkspaceRestoreExecutor(value.executor) ||
    typeof value.token !== "string" ||
    !/^[a-f0-9]{32}$/u.test(value.token) ||
    !restoreInteger(value.revision) ||
    !restoreInteger(value.createdAtMs) ||
    !restoreInteger(value.updatedAtMs) ||
    value.updatedAtMs < value.createdAtMs
  )
    return false;
  const source = value.source;
  if (
    value.forwardProtocol !== undefined &&
    (value.forwardProtocol !== "one-shot-v1" || value.inputs === undefined)
  )
    return false;
  if (value.inputs !== undefined) {
    const inputs = value.inputs;
    if (
      !Array.isArray(inputs) ||
      inputs.length === 0 ||
      inputs.length > TEMPORARY_THREAD_INPUT_CAPACITY ||
      !inputs.every(isTemporaryThreadInput) ||
      // The first group is the source: one message, or an album that opened a native tab.
      inputs[0].journalBindingKey !== source.journalBindingKey ||
      inputs[0].updateIds[0] !== source.updateId ||
      inputs.some(
        (input, index) =>
          input.journalBindingKey !== source.journalBindingKey ||
          inputs
            .slice(index + 1)
            .some((other) =>
              other.updateIds.some((id) => input.updateIds.includes(id)),
            ),
      )
    )
      return false;
  }
  // Invalid `inputs`/`cancelledInputs` already failed above, so these defaults only cover absent fields.
  const inputs: unknown[] = Array.isArray(value.inputs)
    ? value.inputs
    : [
        {
          journalBindingKey: source.journalBindingKey,
          updateIds: [source.updateId],
        },
      ];
  const cancelled: unknown[] = Array.isArray(value.cancelledInputs)
    ? value.cancelledInputs
    : [];
  if (
    value.cancelledInputs !== undefined &&
    !isTemporaryThreadInputSubset(value.cancelledInputs, inputs)
  )
    return false;
  if (
    value.completedInputs !== undefined &&
    !isTemporaryThreadInputSubset(value.completedInputs, inputs, cancelled)
  )
    return false;
  if (
    value.forwardedInputs !== undefined &&
    !isTemporaryThreadInputSubset(value.forwardedInputs, inputs, cancelled)
  )
    return false;
  if (
    value.cleanupIssued !== undefined &&
    (value.cleanupIssued !== true ||
      !isTelegramTemporaryThreadFullyResolved(
        value as unknown as TelegramTemporaryThreadEntry,
      ))
  )
    return false;
  if (value.phase === "orphan-cancelled") {
    const proof = value.orphanCancellation, groups = value.inputs;
    if (!restoreObject(proof) || !restoreKeys(proof, ["executor", "sessionGeneration", "originals"]) ||
      !isTelegramWorkspaceRestoreExecutor(proof.executor) || !isTelegramWorkspaceRestoreExecutor(value.executor) ||
      proof.executor.instanceId !== value.executor.instanceId || (!value.cleanupIssued && !isDeepStrictEqual(proof.executor, value.executor)) ||
      !restoreInteger(proof.sessionGeneration) || !Array.isArray(proof.originals) ||
      !Array.isArray(groups) || groups.length !== 1 ||
      !isDeepStrictEqual(value.cancelledInputs, groups) ||
      value.completedInputs !== undefined || value.forwardedInputs !== undefined ||
      value.forwardProtocol !== undefined ||
      proof.originals.length !== groups[0].updateIds.length ||
      !proof.originals.every((original, index) => restoreObject(original) &&
        restoreKeys(original, ["updateId", "messageId", "sourceSha256", "retainedPath"]) &&
        original.updateId === groups[0].updateIds[index] && restoreInteger(original.messageId) && original.messageId > 0 &&
        typeof original.sourceSha256 === "string" && /^[a-f0-9]{64}$/u.test(original.sourceSha256) && restoreText(original.retainedPath) &&
        isAbsolute(original.retainedPath) && resolve(original.retainedPath) === original.retainedPath)) return false;
  } else if (value.orphanCancellation !== undefined) return false;
  if (value.phase === "creating")
    return (
      value.target === undefined &&
      value.cancelledInputs === undefined &&
      value.completedInputs === undefined &&
      value.forwardedInputs === undefined &&
      value.cleanupIssued === undefined &&
      (!Array.isArray(value.inputs) || value.inputs.length === 1)
    );
  const target = value.target;
  return (
    (value.phase === "created" || value.phase === "orphan-cancelled") &&
    restoreObject(target) &&
    restoreKeys(target, ["chatId", "threadId"]) &&
    target.chatId === value.operatorUserId &&
    Number.isSafeInteger(target.threadId) &&
    (target.threadId as number) > 0
  );
}
/** Only an exact recorded source group may Restore into its temporary tab. */
function isTemporaryThreadRestore(
  entry: TelegramTemporaryThreadEntry,
  operations: readonly Pick<TelegramWorkspaceLiveRebindIntent, "request">[],
): boolean {
  return operations.some(
    ({ request }) =>
      !!entry.target &&
      targetMatches(request.target, entry.target) &&
      ![
        ...(entry.cancelledInputs ?? []),
        ...(entry.completedInputs ?? []),
        ...(entry.forwardedInputs ?? []),
      ].some(
        (input) =>
          input.journalBindingKey === request.source.journalBindingKey &&
          input.updateIds.some((id) => request.source.updateIds.includes(id)),
      ) &&
      (entry.inputs
        ? entry.inputs.some((input) => isDeepStrictEqual(input, request.source))
        : request.source.journalBindingKey === entry.source.journalBindingKey &&
          request.source.updateIds.includes(entry.source.updateId)),
  );
}
function conflictsWithTemporaryThread(
  snapshot: TelegramWorkspaceRestoreSnapshot | undefined,
  target: TelegramTarget | undefined,
): boolean {
  return (
    !!target &&
    !!snapshot?.temporaryThreads?.some(
      (entry) => (entry.phase !== "orphan-cancelled" || entry.cleanupIssued) && !!entry.target && targetMatches(entry.target, target),
    )
  );
}
function conflictsWithWorkspaceRestoreProvision(
  request: TelegramWorkspaceRestoreRequest,
  provision: TelegramThreadPendingProvision | TelegramThreadReservation,
): boolean {
  if (
    "owner" in provision &&
    !provision.workspaceBindingKey &&
    (provision.profileKey === request.owner.profileKey ||
      provision.instanceId === request.owner.instanceId)
  )
    return true;
  return (
    ("workspaceBindingKey" in provision &&
      provision.workspaceBindingKey === request.binding.bindingKey) ||
    provision.slot === request.binding.slot ||
    (!!provision.target &&
      (targetMatches(provision.target, request.binding.target) ||
        targetMatches(provision.target, request.target)))
  );
}

/** Canonical issuance is distinct from cleanup completion, source disposition and peer dispatch readiness. */
export function isTelegramLiveRebindInputAuthorized(value: TelegramWorkspaceLiveRebindIntent): boolean {
  return value.inputRelease === undefined
    ? value.phase === "released" && value.cleanup === undefined
    : ["issued", "accepted"].includes(value.inputRelease) &&
      ["released", "finished"].includes(value.phase) && value.cleanup !== "issued";
}
function liveRebindInputPending(value: TelegramWorkspaceLiveRebindIntent): boolean {
  return value.inputRelease !== undefined && value.inputRelease !== "accepted";
}
function liveRebindActive(value: TelegramWorkspaceLiveRebindIntent): boolean {
  return value.phase !== "finished" || liveRebindInputPending(value);
}
function liveRebindOldTargetUnknown(value: TelegramWorkspaceLiveRebindIntent): boolean {
  return value.phase === "finished" && value.cleanup === "unknown" && value.inputRelease !== undefined;
}
function retainLiveRebind(value: TelegramWorkspaceLiveRebindIntent): boolean {
  return liveRebindActive(value) || liveRebindOldTargetUnknown(value) || value.oldTargetProtected === true;
}
function queuedHistory(prior: TelegramWorkspaceLiveRebindIntent): boolean {
  return prior.phase === "finished" && prior.cleanup === "not-issued" && !prior.oldTargetProtected &&
    prior.inputRelease === "accepted" && prior.recipient.kind === "follower";
}
function sameQueuedScope(prior: TelegramWorkspaceLiveRebindIntent, next: TelegramWorkspaceLiveRebindIntent): boolean {
  return isDeepStrictEqual(prior.executor, next.executor) && prior.operatorUserId === next.operatorUserId &&
    prior.request.source.journalBindingKey === next.request.source.journalBindingKey;
}
function continuesQueuedMove(prior: TelegramWorkspaceLiveRebindIntent, next: TelegramWorkspaceLiveRebindIntent): boolean {
  return queuedHistory(prior) && !!next.inputRelease && sameQueuedScope(prior, next) &&
    isDeepStrictEqual(prior.recipient, next.recipient) && prior.request.owner.profileKey === next.request.owner.profileKey &&
    prior.request.owner.instanceId === next.request.owner.instanceId &&
    prior.request.binding.bindingKey === next.request.binding.bindingKey && prior.request.binding.slot === next.request.binding.slot &&
    prior.createdAtMs <= next.createdAtMs && targetMatches(prior.request.target, next.request.binding.target);
}

const LIVE_REBIND_CAPACITY = 26;

// Include room for acceptance, terminal cleanup and counter growth before
// consuming the chooser. This projection is never published as an intent.
function restoreFootprint(snapshot: TelegramWorkspaceRestoreSnapshot): number {
  const max = Number.MAX_SAFE_INTEGER;
  return Buffer.byteLength(JSON.stringify({ ...snapshot, revision: max,
    liveRebindings: snapshot.liveRebindings?.map(row => liveRebindActive(row) ? {
      ...row, phase: "finished", cleanup: "not-issued", inputRelease: "accepted",
      oldTargetProtected: true, revision: max, updatedAtMs: max,
    } : row),
  }));
}

// Preserve chronological order across independent bindings. A broken or conflicting
// link cuts off its older history, never a mandatory protection or the new operation.
function retainedLiveRebindRows(previous: readonly TelegramWorkspaceLiveRebindIntent[],
  intent: TelegramWorkspaceLiveRebindIntent) {
  const required = previous.filter(retainLiveRebind);
  if (required.length >= LIVE_REBIND_CAPACITY) return undefined;
  const keep = new Set(required);
  const cut = new Set<string>();
  const visited = [intent.request.target, intent.request.binding.target];
  let successor = intent;
  for (let i = previous.length - 1; i >= 0 && keep.size < LIVE_REBIND_CAPACITY - 1; i--) {
    const prior = previous[i]!, key = prior.request.binding.bindingKey;
    if (cut.has(key)) continue;
    if (key === intent.request.binding.bindingKey) {
      if (continuesQueuedMove(prior, successor) &&
          !visited.some(target => targetMatches(target, prior.request.binding.target))) {
        keep.add(prior);
        successor = prior;
        visited.push(prior.request.binding.target);
        continue;
      }
    } else if (sameQueuedScope(prior, intent) && !workspaceRestoresConflict(prior.request, intent.request)) {
      if (queuedHistory(prior)) keep.add(prior);
      if (keep.has(prior)) continue;
    }
    cut.add(key);
  }
  return [...previous.filter(row => keep.has(row)), intent];
}

function liveRebindPublication(previous: readonly TelegramWorkspaceLiveRebindIntent[],
  restore: TelegramWorkspaceRestoreSnapshot, intent: TelegramWorkspaceLiveRebindIntent, maxBytes: number) {
  const liveRebindings = retainedLiveRebindRows(previous, intent);
  if (!liveRebindings) throw new Error("Workspace Restore operation capacity reached.");
  return fitQueuedPredecessors({ ...restore, liveRebindings }, maxBytes).liveRebindings!;
}

// Independent moves can finish out of order. Shed only unchanged optional history;
// the new rebound and the transition being committed must survive regardless of position.
function fitQueuedPredecessors(snapshot: TelegramWorkspaceRestoreSnapshot, maxBytes: number,
  expected?: TelegramWorkspaceRestoreSnapshot) {
  const live = snapshot.liveRebindings;
  if (!live || live.length < 2) return snapshot;
  const excess = Buffer.byteLength(JSON.stringify(snapshot)) - maxBytes;
  if (excess <= 0) return snapshot;
  return { ...snapshot, liveRebindings: trimQueuedHistory(live, excess, expected).retained };
}

function trimQueuedHistory(live: TelegramWorkspaceLiveRebindIntent[], excess: number,
  expected?: TelegramWorkspaceRestoreSnapshot) {
  const retained = live.filter(prior => {
    if (excess <= 0 || !queuedHistory(prior) ||
        (expected && !matchesRetainedLiveRebind(expected.liveRebindings, prior))) return true;
    excess -= Buffer.byteLength(JSON.stringify(prior)) + 1;
    return false;
  });
  return { retained, fits: excess <= 0 };
}

/** A stale read, distinct from a scope change, protection refusal or a failing observer. */
export class TelegramLiveRebindSnapshotChanged extends Error {
  constructor() { super("Workspace live-rebind observation changed."); }
}
function matchesRetainedLiveRebind(
  retained: readonly TelegramWorkspaceLiveRebindIntent[] | undefined,
  expected: TelegramWorkspaceLiveRebindIntent,
): boolean {
  return isDeepStrictEqual(
    retained?.find(
      (intent) => intent.request.operationId === expected.request.operationId,
    ),
    expected,
  );
}
function provisioningProtectionIntents(snapshot: TelegramWorkspaceRestoreSnapshot): TelegramWorkspaceLiveRebindIntent[] {
  return (snapshot.liveRebindings ?? []).filter(retainLiveRebind);
}
function protectedLiveRebindOldTargetIntents(snapshot: TelegramWorkspaceRestoreSnapshot | undefined): TelegramWorkspaceLiveRebindIntent[] {
  return (snapshot?.liveRebindings ?? []).filter(value =>
    value.oldTargetProtected === true || liveRebindOldTargetUnknown(value) || value.inputRelease !== undefined && value.cleanup === "issued",
  );
}
function protectedLiveRebindOldTargets(snapshot: TelegramWorkspaceRestoreSnapshot | undefined): TelegramTarget[] {
  return protectedLiveRebindOldTargetIntents(snapshot).map(value => ({ ...value.request.binding.target }));
}
function pendingWorkspaceRelocationRequests(
  snapshot: TelegramWorkspaceRestoreSnapshot | undefined,
): TelegramWorkspaceRestoreRequest[] {
  return [
    ...(snapshot?.liveRebindings ?? [])
      .filter(liveRebindActive)
      .map((value) => value.request),
  ];
}
function assertWorkspaceRestoreBindingProtection(
  file: Pick<
    TelegramTopicTargetFile,
    | "workspaceBindings"
    | "workspaceRestore"
    | "pendingProvisions"
    | "reservations"
  > & {
    threads?: readonly Pick<
      TelegramTopicTargetRecord,
      "target" | "slot" | "instanceId" | "status" | "owner"
    >[];
  },
): void {
  for (const request of pendingWorkspaceRelocationRequests(
    file.workspaceRestore,
  )) {
    if (
      file.pendingProvisions?.some((value) =>
        conflictsWithWorkspaceRestoreProvision(request, value),
      ) ||
      file.reservations?.some((value) =>
        conflictsWithWorkspaceRestoreProvision(request, value),
      )
    ) {
      throw new Error("Protected Workspace Restore provisioning conflict.");
    }
    const bindings = file.workspaceBindings ?? [];
    const retained = bindings.filter(
      (value) => value.bindingKey === request.binding.bindingKey,
    );
    const current = retained[0];
    const identity = [
      "bindingKey",
      "cwd",
      "workspaceKey",
      "instanceSlot",
      "sessionId",
      "sessionKey",
      "slot",
    ] as const;
    if (
      retained.length !== 1 ||
      !current ||
      identity.some((key) => current[key] !== request.binding[key]) ||
      !targetMatches(current.target, request.target) ||
      bindings.some(
        (value) =>
          value !== current &&
          (value.slot === current.slot ||
            targetMatches(value.target, request.binding.target) ||
            targetMatches(value.target, request.target)),
      )
    ) {
      throw new Error("Protected Workspace Restore binding changed.");
    }
    const owners = (file.threads ?? []).filter(
      (value) =>
        value.slot === current.slot ||
        targetMatches(value.target, request.binding.target) ||
        targetMatches(value.target, request.target),
    );
    const owner = owners[0];
    if (
      owners.length !== 1 ||
      !owner ||
      owner.slot !== current.slot ||
      !targetMatches(owner.target, request.target) ||
      owner.instanceId !== request.owner.instanceId ||
      owner.status !== "active" ||
      !isDeepStrictEqual(owner.owner, request.owner.owner)
    ) {
      throw new Error("Protected Workspace Restore owner target changed.");
    }
  }
  for (const { request } of protectedLiveRebindOldTargetIntents(file.workspaceRestore)) {
    const old = request.binding.target;
    if (file.workspaceBindings?.some(value => targetMatches(value.target, old)) ||
      file.threads?.some(value => targetMatches(value.target, old) && ["active", "starting", "pending", "probe-required"].includes(value.status)) ||
      file.pendingProvisions?.some(value => conflictsWithWorkspaceRestoreProvision(request, value)) ||
      file.reservations?.some(value => targetMatches(value.target, old)))
      throw new Error("Unknown live cleanup target remains protected.");
  }
  const operations = file.workspaceRestore?.liveRebindings ?? [];
  for (const entry of file.workspaceRestore?.temporaryThreads ?? []) {
    // A cancelled-orphan intent owns no target and cannot block a later legitimate Workspace binding.
    if (entry.phase === "orphan-cancelled" && !entry.cleanupIssued) continue;
    const target = entry.target;
    if (!target) continue;
    const claimed = [
      ...(file.workspaceBindings ?? []),
      ...(file.threads ?? []),
    ].some((value) => targetMatches(value.target, target));
    if (
      file.pendingProvisions?.some(
        (value) => !!value.target && targetMatches(value.target, target),
      ) ||
      file.reservations?.some((value) => targetMatches(value.target, target)) ||
      (claimed && !isTemporaryThreadRestore(entry, operations))
    ) {
      throw new Error("Protected temporary Thread target conflict.");
    }
  }
}

function workspaceRestoresConflict(
  left: TelegramWorkspaceRestoreRequest,
  right: TelegramWorkspaceRestoreRequest,
): boolean {
  const targets = [left.binding.target, left.target];
  return (
    left.operationId === right.operationId ||
    left.binding.bindingKey === right.binding.bindingKey ||
    left.binding.slot === right.binding.slot ||
    targets.some(
      (target) =>
        targetMatches(target, right.binding.target) ||
        targetMatches(target, right.target),
    ) ||
    (left.source.journalBindingKey === right.source.journalBindingKey &&
      right.source.updateIds.some((id) => left.source.updateIds.includes(id)))
  );
}
const WORKSPACE_RESTORE_MAX_BYTES = 1024 * 1024;
const TEMPORARY_THREAD_CAPACITY = 26;
const TEMPORARY_THREAD_INPUT_CAPACITY = 100;
const WORKSPACE_SNAPSHOT_MAX_BYTES = 8 * WORKSPACE_RESTORE_MAX_BYTES;
function parseWorkspaceRestore(
  value: unknown,
): TelegramWorkspaceRestoreSnapshot | undefined {
  if (value === undefined) return undefined;
  const temporary = restoreObject(value) ? value.temporaryThreads : undefined;
  const live = restoreObject(value) ? value.liveRebindings : undefined;
  if (
    !restoreObject(value) ||
    !restoreKeys(value, [
      "version",
      "profileName",
      "tokenSha256",
      "revision",
      "operations",
      "liveRebindings",
      "temporaryThreads",
    ]) ||
    value.version !== 1 ||
    !restoreText(value.profileName) ||
    typeof value.tokenSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.tokenSha256) ||
    !restoreInteger(value.revision) ||
    !Array.isArray(value.operations) ||
    value.operations.length !== 0 ||
    (temporary !== undefined &&
      (!Array.isArray(temporary) ||
        temporary.length === 0 ||
        temporary.length > TEMPORARY_THREAD_CAPACITY ||
        !temporary.every(isTemporaryThreadEntry))) ||
    (live !== undefined &&
      (!Array.isArray(live) ||
        live.length === 0 ||
        live.length > LIVE_REBIND_CAPACITY ||
        !live.every(isWorkspaceLiveRebindIntent))) ||
    ((live !== undefined || temporary !== undefined) && value.revision === 0) ||
    Buffer.byteLength(JSON.stringify(value)) > WORKSPACE_RESTORE_MAX_BYTES
  )
    throw new Error("Invalid Workspace Restore evidence.");
  const snapshot = value as unknown as TelegramWorkspaceRestoreSnapshot;
  const liveOperations = snapshot.liveRebindings ?? [];
  if (
    liveOperations.some(
      (operation, index) =>
        liveOperations
          .slice(index + 1)
          .some(
            (other) =>
              operation.request.operationId === other.request.operationId ||
              (liveRebindActive(operation) &&
                liveRebindActive(other) &&
                workspaceRestoresConflict(operation.request, other.request)),
          ),
    )
  )
    throw new Error("Conflicting Workspace live rebinding evidence.");
  const entries = snapshot.temporaryThreads ?? [];
  if (
    entries.some((entry, index) =>
      entries
        .slice(index + 1)
        .some(
          (other) =>
            other.token === entry.token ||
            getTelegramTemporaryThreadInputs(entry).some((input) =>
              getTelegramTemporaryThreadInputs(other).some(
                (candidate) =>
                  input.journalBindingKey === candidate.journalBindingKey &&
                  input.updateIds.some((id) =>
                    candidate.updateIds.includes(id),
                  ),
              ),
            ) ||
            (!!entry.target &&
              !!other.target &&
              targetMatches(entry.target, other.target)),
        ),
    ) ||
    entries.some(
      (entry) =>
        !!entry.target &&
        liveOperations.filter(liveRebindActive).some(
          ({ request }) =>
            targetMatches(request.binding.target, entry.target!) ||
            (targetMatches(request.target, entry.target!) &&
              !isTemporaryThreadRestore(entry, [{ request }])),
        ),
    )
  )
    throw new Error("Conflicting Workspace Restore evidence.");
  return snapshot;
}
/**
 * Atomic Workspace replacement with the shared bounded Windows sharing retries: a reader, scanner or antivirus
 * briefly holding the target makes rename fail with EPERM there. A vanished staging file is still an error.
 */
function replaceTelegramWorkspaceFile(temporary: string, path: string): void {
  // A real-time scan of the just-published snapshot can outlast the default budget; ~1.35 s is paid only on refusal.
  if (
    !renameTelegramPathWithRetry(temporary, path, {
      attempts: 10,
      retryDelayMs: 30,
    })
  )
    throw new Error(
      "Telegram Workspace staging file disappeared before publication.",
    );
}

/** All Restore reads and publishers share these physical-file checks; there is no repairing read. */
function readWorkspaceSnapshot(
  path: string,
  requirePrivate = true,
  asynchronous = false,
): unknown {
  // Asynchronous callers observe the file one turn later, as an I/O read would, but the whole inspection runs in
  // one synchronous step: a descriptor held across turns blocks Windows renames of the same file, and a publisher's
  // synchronous retry would starve that read.
  if (asynchronous)
    return new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
      readWorkspaceSnapshot(path, requirePrivate),
    );
  let before;
  try {
    before = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const privateFile = isTelegramOwnerPrivate(before);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    before.size > BigInt(WORKSPACE_SNAPSHOT_MAX_BYTES) ||
    (requirePrivate && !privateFile)
  )
    throw new Error(
      "Workspace snapshot must be a bounded private regular file.",
    );
  const fd = openSync(path, TELEGRAM_STRICT_READ_FLAGS);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size ||
      opened.mtimeNs !== before.mtimeNs
    )
      throw new Error("Workspace snapshot changed during inspection.");
    const decode = (content: string): unknown => {
      const value: unknown = JSON.parse(content);
      // Legacy metadata may predate private storage; a Restore-bearing snapshot never may.
      if (
        !privateFile &&
        restoreObject(value) &&
        value.workspaceRestore !== undefined
      )
        throw new Error(
          "Workspace snapshot must be a bounded private regular file.",
        );
      return value;
    };
    return decode(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function parseTopicTargetFile(value: unknown): TelegramTopicTargetFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      version: 1,
      source: "snapshot",
      writtenAtMs: 0,
      bot: { threadMode: "unknown" },
      threads: [],
    };
  }
  const file = value as Record<string, unknown>;
  // The unpublished two-file draft is not migration or source-reconstruction authority.
  if (
    (file.workspaceRelocations !== undefined &&
      (!Array.isArray(file.workspaceRelocations) ||
        file.workspaceRelocations.length !== 0)) ||
    (file.workspaceRelocationRevision !== undefined &&
      file.workspaceRelocationRevision !== 0)
  )
    throw new Error("Unmigrated Workspace relocation evidence.");
  const workspaceRestore = parseWorkspaceRestore(file.workspaceRestore);
  if (file.version !== 1 && workspaceRestore)
    throw new Error("Unsupported Workspace Restore snapshot.");
  if (file.version !== 1) {
    return {
      version: 1,
      source: "snapshot",
      writtenAtMs: 0,
      bot: { threadMode: "unknown" },
      threads: [],
    };
  }
  const rawThreads = Array.isArray(file.threads) ? file.threads : [];
  const threads = rawThreads
    .map((record) => normalizeRecord(record))
    .filter(
      (record): record is TelegramTopicTargetRecord =>
        !!record && isPersistedThreadRecord(record),
    );
  return {
    version: 1,
    source: "snapshot",
    writtenAtMs: typeof file.writtenAtMs === "number" ? file.writtenAtMs : 0,
    bot: normalizeBotStateSnapshot(file.bot),
    threads,
    identities: Array.isArray(file.identities)
      ? file.identities.flatMap((identity) => {
          const normalized = normalizeIdentityRecord(identity);
          return normalized ? [normalized] : [];
        })
      : [],
    workspaceBindings: Array.isArray(file.workspaceBindings)
      ? file.workspaceBindings.flatMap((binding) => {
          const normalized = normalizeWorkspaceBindingRecord(binding);
          if (!normalized && binding && typeof binding === "object") {
            if ("journalSources" in binding)
              throw new Error("Invalid Workspace session journal evidence.");
            if ("eviction" in binding)
              throw new Error("Invalid Workspace eviction evidence.");
          }
          return normalized ? [normalized] : [];
        })
      : [],
    workspaceRetirements: Array.isArray(file.workspaceRetirements)
      ? file.workspaceRetirements.flatMap((intent) => {
          const normalized = normalizeWorkspaceRetirementIntent(intent);
          return normalized ? [normalized] : [];
        })
      : [],
    ...(file.retiredWorkspaceEvictions === undefined ? {} : {
      retiredWorkspaceEvictions: parseRetiredWorkspaceEvictions(file.retiredWorkspaceEvictions),
    }),
    ...(workspaceRestore ? { workspaceRestore } : {}),
    sessionReplacement: normalizeTelegramSessionReplacementIntent(
      file.sessionReplacement,
    ),
    reservations: Array.isArray(file.reservations)
      ? file.reservations.flatMap((reservation) => {
          const normalized = normalizeReservation(reservation);
          return normalized ? [normalized] : [];
        })
      : [],
    pendingProvisions: Array.isArray(file.pendingProvisions)
      ? file.pendingProvisions.flatMap((provision) => {
          const normalized = normalizePendingProvision(provision);
          return normalized ? [normalized] : [];
        })
      : [],
    pendingCleanups: Array.isArray(file.pendingCleanups)
      ? file.pendingCleanups.flatMap((intent) => {
          const normalized = normalizePendingCleanup(intent);
          return normalized ? [normalized] : [];
        })
      : [],
    syncObservations: Array.isArray(file.syncObservations)
      ? file.syncObservations.flatMap((observation) => {
          const normalized = normalizeSyncObservation(observation);
          return normalized ? [normalized] : [];
        })
      : [],
  };
}

/** The unified section accepts only lossless current-format Workspace evidence, never tolerant legacy repair. */
export function parseTelegramWorkspaceStateSection(
  value: unknown,
  profile: string,
): TelegramTopicTargetFile | undefined {
  if (value === undefined) return undefined;
  if (
    !restoreObject(value) ||
    value.version !== 1 ||
    value.source !== "snapshot" ||
    !Number.isSafeInteger(value.writtenAtMs) ||
    (value.writtenAtMs as number) < 0 ||
    !restoreObject(value.bot) ||
    !Array.isArray(value.threads)
  )
    throw new Error("Invalid consolidated Workspace section.");
  if (Buffer.byteLength(JSON.stringify(value)) > WORKSPACE_SNAPSHOT_MAX_BYTES)
    throw new Error("Workspace snapshot byte capacity reached.");
  const parsed = parseTopicTargetFile(value),
    rawThreads = value.threads;
  const wire = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
  wire.threads = (wire.threads as Record<string, unknown>[]).map(
    (record, index) => {
      const copied = { ...record };
      const original = rawThreads[index];
      if (!restoreObject(original))
        throw new Error("Invalid consolidated Workspace thread evidence.");
      if (!Object.hasOwn(original, "profileKey")) delete copied.profileKey;
      return copied;
    },
  );
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(wire, key) || !isDeepStrictEqual(value[key], wire[key]))
      throw new Error(
        "Consolidated Workspace evidence cannot drop or normalize unknown facts.",
      );
  }
  if (
    (parsed.workspaceRestore &&
      parsed.workspaceRestore.profileName !== profile) ||
    (parsed.sessionReplacement &&
      parsed.sessionReplacement.profileName !== profile) ||
    parsed.workspaceBindings?.some(binding => {
      const writer = binding.eviction?.revokedWriter;
      if (!writer) return false;
      const owner = getTelegramThreadOwnerFromProfileKey(writer.profileKey);
      return owner.kind === "manual-follower" && owner.telegramProfile !== undefined && owner.telegramProfile !== profile;
    }) ||
    parsed.threads.some(
      (record) =>
        record.owner &&
        "telegramProfile" in record.owner &&
        record.owner.telegramProfile !== undefined &&
        record.owner.telegramProfile !== profile,
    )
  )
    throw new Error("Foreign consolidated Workspace profile evidence.");
  assertWorkspaceRestoreBindingProtection(parsed);
  return parsed;
}

export function resolveTelegramWorkspaceProvisionRecoveryPath(
  statePath: string,
  profileName = "default",
  layout?: "consolidated",
): string {
  if (layout !== undefined && layout !== "consolidated")
    throw new Error("Invalid Workspace provisioning recovery layout.");
  return layout === "consolidated"
    ? join(
        resolveTelegramArtifactDirectory(statePath),
        `${basename(statePath)}.provision-recovery.${createHash("sha256").update(profileName).digest("hex").slice(0, 16)}.json`,
      )
    : `${statePath}.provision-recovery.json`;
}

export interface TelegramConsolidatedWorkspaceStorageOptions {
  getPath: () => string;
  getProfile: () => string | undefined;
  /** Exact owner/context/session grant captured before the caller's first await. */
  captureAuthority: () => (() => boolean) | undefined;
  publishIfOwned: NonNullable<
    TelegramLockRuntime<TelegramLockContext>["publishStateSectionIfOwned"]
  >;
}
export type TelegramWorkspaceStatePublication = <T>(
  mutate: (current: unknown) => TelegramRuntimeStateMutation<T>,
  publication?: Partial<
    Pick<
      TelegramOwnedStatePublicationOptions,
      "onPublicationBoundary" | "publishRename" | "isCurrent" | "stateLoan" | "transactionOptions"
    >
  >,
) => TelegramOwnedStatePublicationResult<T>;

/** Prepared Workspace IO adapter; transition/CAS policy remains with the existing Threads owner. */
export function createTelegramConsolidatedWorkspaceStorage(
  options: TelegramConsolidatedWorkspaceStorageOptions,
) {
  const { getPath, getProfile, captureAuthority, publishIfOwned } = options;
  const profileName = (): string => getProfile() ?? "default";
  const readValidated = (): {
    raw: unknown;
    parsed: TelegramTopicTargetFile | undefined;
  } => {
    const path = getPath(),
      profile = profileName(),
      root = readTelegramRuntimeState(path);
    const raw = Object.hasOwn(root.profiles, profile)
      ? root.profiles[profile]?.workspace
      : undefined;
    const parsed = parseTelegramWorkspaceStateSection(raw, profile);
    if (path !== getPath() || profile !== profileName())
      throw new Error("Workspace storage scope changed during observation.");
    return { raw, parsed };
  };
  return {
    readValidated,
    readRaw: () => readValidated().raw,
    read: () => readValidated().parsed,
    capturePublication(): (TelegramWorkspaceStatePublication & { isCurrent: () => boolean }) | undefined {
      const path = getPath(),
        profile = profileName(),
        authority = captureAuthority();
      if (!authority) return undefined;
      const isCurrent = (): boolean =>
        path === getPath() && profile === profileName() && authority() === true;
      if (!isCurrent()) return undefined;
      const publish: TelegramWorkspaceStatePublication = <T>(
        mutate: (current: unknown) => TelegramRuntimeStateMutation<T>,
        publication?: Parameters<TelegramWorkspaceStatePublication>[1],
      ) => {
        const sourceCurrent = publication?.isCurrent;
        const currentGrant = () => isCurrent() && (sourceCurrent?.() ?? true);
        if (!currentGrant()) return { committed: false };
        return publishIfOwned<T>(
          "workspace",
          (current) => {
            parseTelegramWorkspaceStateSection(current, profile);
            const next = mutate(current);
            if (next.value === undefined && current !== undefined)
              throw new Error(
                "Consolidated Workspace section removal is not authorized.",
              );
            parseTelegramWorkspaceStateSection(next.value, profile);
            return next;
          },
          {
            ...publication,
            isCurrent: currentGrant,
            expectedScope: { path, profile },
          },
        );
      };
      return Object.assign(publish, { isCurrent });
    },
  };
}

function getTelegramStateSemanticSnapshot(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { writtenAtMs: _writtenAtMs, ...semantic } = value as Record<
    string,
    unknown
  >;
  return semantic;
}

function parseFollowerRecoveryHints(
  value: unknown,
): Map<string, { slot?: string; threadName?: string }> {
  const hints = new Map<string, { slot?: string; threadName?: string }>();
  if (!value || typeof value !== "object" || Array.isArray(value)) return hints;
  const liveRoster = (value as Record<string, unknown>).liveRoster;
  if (
    !liveRoster ||
    typeof liveRoster !== "object" ||
    Array.isArray(liveRoster)
  )
    return hints;
  const followers = (liveRoster as Record<string, unknown>).busFollowers;
  if (!Array.isArray(followers)) return hints;
  for (const follower of followers) {
    if (!follower || typeof follower !== "object" || Array.isArray(follower))
      continue;
    const record = follower as Record<string, unknown>;
    const target = record.target;
    if (!target || typeof target !== "object" || Array.isArray(target))
      continue;
    const targetRecord = target as Record<string, unknown>;
    if (typeof targetRecord.chatId !== "number") continue;
    const normalizedTarget: TelegramTarget = {
      chatId: targetRecord.chatId,
      ...(typeof targetRecord.threadId === "number"
        ? { threadId: targetRecord.threadId }
        : {}),
    };
    const slot =
      typeof targetRecord.slot === "string" && /^[A-Z]$/.test(targetRecord.slot)
        ? targetRecord.slot
        : typeof record.slot === "string" && /^[A-Z]$/.test(record.slot)
          ? record.slot
          : undefined;
    const threadName =
      typeof targetRecord.threadName === "string"
        ? targetRecord.threadName
        : typeof record.threadName === "string"
          ? record.threadName
          : undefined;
    hints.set(getTargetRecoveryHintKey(normalizedTarget), {
      ...(slot ? { slot } : {}),
      ...(threadName ? { threadName } : {}),
    });
  }
  return hints;
}

function getInstanceProcessKey(
  instanceId: string | undefined,
): string | undefined {
  if (!instanceId) return undefined;
  const [pid] = instanceId.split(":", 1);
  return pid && /^\d+$/.test(pid) ? pid : undefined;
}

export function isSameTelegramProcessInstance(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const leftProcess = getInstanceProcessKey(left);
  return !!leftProcess && leftProcess === getInstanceProcessKey(right);
}

function isPendingProvisionLiveOrTargeted(
  provision: TelegramThreadPendingProvision,
  nowMs: number,
): boolean {
  if (provision.status === "ambiguous") return true;
  if (provision.expiresAtMs === undefined || provision.expiresAtMs > nowMs) {
    return true;
  }
  return !!provision.target;
}

/** Resolving selects a scope-bound view of the existing Workspace owner; it creates no files. */
export function createTelegramWorkspaceRestoreResolver(deps: {
  getProfileName: () => string | undefined;
  getBotToken: () => string | undefined;
  threadStore: Pick<TelegramTopicTargetStore, "workspaceRestore">;
  agentDir?: string;
  protectsQueuedHistory?: TelegramWorkspaceRestoreOptions["protectsQueuedHistory"];
}) {
  const { getProfileName, getBotToken, threadStore, agentDir, protectsQueuedHistory } = deps;
  let active:
    | {
        profileName: string;
        tokenSha256: string;
        store: TelegramWorkspaceRestore;
      }
    | undefined;
  return () => {
    const profile = getProfileName();
    const profileName = profile ?? "default";
    const token = getBotToken();
    if (!token) return undefined;
    const tokenSha256 = createHash("sha256").update(token).digest("hex");
    if (
      active?.profileName === profileName &&
      active.tokenSha256 === tokenSha256
    )
      return active.store;
    const store = threadStore.workspaceRestore({
      protectsQueuedHistory,
      profileName,
      tokenSha256,
      legacyPath: resolveTelegramProfileTempFilePath(
        "workspace-restore",
        "json",
        agentDir,
        profile,
      ),
      isCurrentScope: () =>
        (getProfileName() ?? "default") === profileName &&
        createHash("sha256")
          .update(getBotToken() ?? "")
          .digest("hex") === tokenSha256,
    });
    active = { profileName, tokenSha256, store };
    return store;
  };
}

type TelegramTopicTargetSnapshotTransition = {
  target: TelegramTarget;
  isCurrent: () => boolean;
} & (
  | { kind: "invalidate"; lastSyncError: string }
  | { kind: "display-title"; binding: TelegramWorkspaceThreadBinding; title: string }
  | {
      kind: "meaningful-use";
      binding: TelegramWorkspaceThreadBinding;
      admittedAtMs?: number;
    }
  | {
      kind: "detach";
      owner: TelegramTopicTargetRecord;
      expectedBindingKey?: string;
      lastActivityMs?: number;
      eviction?: TelegramWorkspaceOwnerDetachOptions["eviction"];
    }
  | ({
      kind: "manual-name";
      owner: TelegramTopicTargetRecord;
      bindings: TelegramWorkspaceThreadBinding[];
    } & (
      | { threadName: string; updateDisplayTitle: boolean }
      | { automaticTitle: string }
    ))
  | {
      kind: "live-rebind";
      owner: TelegramTopicTargetRecord;
      binding: TelegramWorkspaceThreadBinding;
      nextTarget: TelegramTarget & { threadId: number };
      restore: TelegramWorkspaceRestoreSnapshot;
      maxBytes: number;
      onPublicationBoundary?: TelegramWorkspaceRestoreOptions[
        "onPublicationBoundary"
      ];
    }
);

type TelegramTopicTargetSnapshotPersist = (
  transition?: TelegramTopicTargetSnapshotTransition,
  isCurrentPublication?: () => boolean,
  resetProvisions?: readonly TelegramThreadPendingProvision[],
  reconnects?: ReadonlyMap<RetiredWorkspaceEviction, TelegramWorkspaceThreadBinding>,
) => Promise<boolean>;

interface TelegramWorkspaceClaim {
  identity: TelegramWorkspaceBindingIdentity;
  instanceId: string;
  explicitEvictionReconnect?: RetiredWorkspaceEviction;
}

interface TelegramWorkspaceStorageFrame {
  path: string;
  profile: string;
  value: unknown;
  /** Only the synchronous read frame has a validated projection, never a writer. */
  parsed?: TelegramTopicTargetFile;
}

/** Store-owned state and publication ports for the transfer view; no second store or cache. */
interface TelegramWorkspaceRestoreViewHost {
  readonly getPath: () => string;
  readonly activeProfile: () => string;
  readonly consolidated: TelegramTopicTargetStoreOptions["consolidated"];
  readonly scopeMatches: (path: string, profile: string) => boolean;
  readonly options: TelegramTopicTargetStoreOptions;
  readonly readStoreSnapshot: (
    path: string,
    requirePrivate?: boolean,
    asynchronous?: boolean,
  ) => unknown;
  readonly loadedScopeMatches: (path: string) => boolean;
  readonly observeWorkspaceRestore: (
    incoming: TelegramWorkspaceRestoreSnapshot | undefined,
  ) => void;
  readonly workspaceBindings: Map<string, TelegramWorkspaceThreadBinding>;
  readonly records: Map<string, TelegramTopicTargetRecord>;
  readonly reservations: TelegramThreadReservation[];
  readonly pendingCleanups: ThreadReconciler.TelegramThreadCleanupIntent[];
  readonly pendingProvisions: TelegramThreadPendingProvision[];
  readonly workspaceRetirements: TelegramWorkspaceRetirementIntent[];
  readonly workspaceClaims: Map<string, TelegramWorkspaceClaim>;
  readonly persistSnapshot: TelegramTopicTargetSnapshotPersist;
  readonly workspaceIO: ReturnType<
    typeof createTelegramConsolidatedWorkspaceStorage
  > | undefined;
  readonly withStoreTransaction: <T>(
    path: string,
    operation: () => T,
    publication?: Parameters<TelegramWorkspaceStatePublication>[1],
  ) => T;
  readonly assertRestoreRecoveryProtection: (
    path: string,
    operations: readonly TelegramWorkspaceLiveRebindIntent[],
    provisions: readonly TelegramThreadPendingProvision[],
  ) => void;
  readonly workspaceFrame: TelegramWorkspaceStorageFrame | undefined;
  readonly loadedPath: string | undefined;
  workspaceRestore: TelegramWorkspaceRestoreSnapshot | undefined;
  mutationRevision: number;
  readonly commitPersist: ((commit: () => void) => boolean) | undefined;
  observedWorkspaceSemantic: Record<string, unknown> | undefined;
}

function createTelegramWorkspaceRestoreView(
  host: TelegramWorkspaceRestoreViewHost,
  storageOptions: TelegramWorkspaceRestoreOptions,
): TelegramWorkspaceRestore {
  const path = host.getPath(),
    profile = host.activeProfile();
  const now = storageOptions.getNowMs ?? Date.now;
  const {
    profileName,
    tokenSha256,
    isCurrentScope,
    legacyPath,
    onPublicationBoundary,
  } = storageOptions;
  if (host.consolidated && profileName !== profile)
    throw new Error("Foreign Workspace Restore storage scope.");
  const maxBytes = Math.min(
    storageOptions.maxBytes ?? WORKSPACE_RESTORE_MAX_BYTES,
    WORKSPACE_RESTORE_MAX_BYTES,
  );
  if (
    !restoreText(profileName) ||
    !/^[a-f0-9]{64}$/u.test(tokenSha256) ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  )
    throw new Error("Invalid Workspace Restore storage scope.");
  const empty: TelegramWorkspaceRestoreSnapshot = {
    version: 1,
    profileName,
    tokenSha256,
    revision: 0,
    operations: [],
  };
  let observed: TelegramWorkspaceRestoreSnapshot | undefined;
  const currentScope = () =>
    host.getPath() === path &&
    (!host.consolidated || host.scopeMatches(path, profile)) &&
    (isCurrentScope?.() ?? true) &&
    (host.options.canPersist?.() ?? true);
  const read = (): {
    file: Record<string, unknown>;
    state: TelegramWorkspaceRestoreSnapshot;
  } => {
    if (legacyPath) {
      try {
        lstatSync(legacyPath);
        throw new Error("Unmigrated Workspace Restore file.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const raw = host.readStoreSnapshot(path);
    if (raw !== undefined && (!restoreObject(raw) || raw.version !== 1))
      throw new Error("Invalid Workspace snapshot.");
    const file = (raw ??
      (host.consolidated
        ? {
            version: 1,
            source: "snapshot",
            writtenAtMs: 0,
            bot: { threadMode: "unknown" },
            threads: [],
          }
        : { version: 1, records: [] })) as Record<string, unknown>;
    const state = (host.workspaceFrame?.parsed ?? parseTopicTargetFile(file)).workspaceRestore;
    if (
      state &&
      (state.profileName !== profileName ||
        state.tokenSha256 !== tokenSha256)
    )
      throw new Error("Invalid or foreign Workspace Restore evidence.");
    if (observed) {
      const reason = !state ? "missing-snapshot" :
        state.revision < observed.revision ? "revision-regressed" :
        state.revision === observed.revision && !isDeepStrictEqual(state, observed) ? "same-revision-conflict" : undefined;
      if (reason) throw new TelegramWorkspaceRestoreEvidenceError(reason, observed.revision, state?.revision);
    }
    // parseWorkspaceRestore already enforced the production limit.
    if (state && maxBytes < WORKSPACE_RESTORE_MAX_BYTES && Buffer.byteLength(JSON.stringify(state)) > maxBytes)
      throw new Error("Workspace Restore byte capacity reached.");
    if (observed?.revision !== state?.revision) observed = structuredClone(state);
    if (host.loadedScopeMatches(path)) host.observeWorkspaceRestore(state);
    return { file, state: structuredClone(state ?? empty) };
  };
  const inspectRoutingOwnership = (
    before: ReturnType<typeof read>,
    target: TelegramTarget & { threadId: number },
    created: boolean,
  ): TelegramTemporaryThreadTargetObservation => {
    const file = parseTopicTargetFile(before.file);
    // Normalization omissions never prove an unbound target.
    for (const key of [
      "threads",
      "workspaceBindings",
      "reservations",
      "pendingProvisions",
      "pendingCleanups",
      "workspaceRetirements",
      "syncObservations",
    ] as const) {
      const raw = before.file[key];
      if (
        (key === "threads" && raw === undefined) ||
        (raw !== undefined &&
          (!Array.isArray(raw) || raw.length !== (file[key]?.length ?? 0)))
      )
        throw new Error("Invalid temporary Thread target evidence.");
    }
    assertWorkspaceRestoreBindingProtection(file);
    if (isReleasedTarget(file.syncObservations, target)) return { kind: "unknown" };
    const bindings = (file.workspaceBindings ?? []).filter((value) =>
      targetMatches(value.target, target),
    );
    if (bindings.length === 1)
      return { kind: "bound", binding: structuredClone(bindings[0]!) };
    if (
      bindings.length > 1 ||
      file.threads.some((value) => targetMatches(value.target, target)) ||
      file.reservations?.some((value) =>
        targetMatches(value.target, target),
      ) ||
      // This exact created frame already proves a separately created routing tab (API ACK or authenticated
      // implicit creation). An unlocated Workspace create is not its owner; keep that intent unresolved,
      // but veto a concrete target collision. Generic unknown-target/Restore cleanup keeps its own guards.
      file.pendingProvisions?.some(
        (value) => value.target ? targetMatches(value.target, target) : !created,
      ) ||
      file.pendingCleanups?.some((value) =>
        targetMatches(value.target, target),
      ) ||
      file.workspaceRetirements?.some((value) =>
        targetMatches(value.binding.target, target),
      )
    )
      return { kind: "unknown" };
    if (!created) {
      if ([...host.workspaceBindings.values(), ...host.records.values(), ...host.reservations, ...host.pendingCleanups].some(value =>
        targetMatches(value.target, target)) || host.pendingProvisions.some(value => !value.target || targetMatches(value.target, target)) ||
        host.workspaceRetirements.some(value => targetMatches(value.binding.target, target))) return { kind: "unknown" };
      if (before.state.liveRebindings?.some(value => targetMatches(value.request.target, target) ||
        targetMatches(value.request.binding.target, target))) return { kind: "unknown" };
      for (const claim of host.workspaceClaims.values()) {
        const matches = (file.workspaceBindings ?? []).filter(value => value.bindingKey === claim.identity.bindingKey);
        if (matches.length !== 1 || (["cwd", "workspaceKey", "instanceSlot", "sessionId", "sessionKey", "slot"] as const).some(key =>
          matches[0]![key] !== claim.identity[key]) || targetMatches(matches[0]!.target, target)) return { kind: "unknown" };
      }
      return { kind: "unbound" };
    }
    return { kind: "temporary" };
  };
  const inspectTemporaryOwnership = (
    before: ReturnType<typeof read>,
    entry: TelegramTemporaryThreadEntry,
  ): TelegramTemporaryThreadTargetObservation =>
    entry.target && (entry.phase === "created" || entry.phase === "orphan-cancelled")
      ? inspectRoutingOwnership(before, entry.target, entry.phase === "created")
      : { kind: "unknown" };
  const classifyTemporaryTarget = (
    before: ReturnType<typeof read>,
    entry: TelegramTemporaryThreadEntry,
  ): TelegramTemporaryThreadTargetObservation =>
    entry.cleanupIssued
      ? { kind: "unknown" }
      : inspectTemporaryOwnership(before, entry);
  const protectsQueue = storageOptions.protectsQueuedHistory;
  const losesQueuedHistory = (before: readonly TelegramWorkspaceLiveRebindIntent[] | undefined,
    after: readonly TelegramWorkspaceLiveRebindIntent[] | undefined, mode: "try" | "relocate" = "try") => {
    if (!protectsQueue || !before?.length) return false;
    const kept = new Set(after?.filter(queuedHistory).map(row => row.request.operationId));
    const removed = before.filter(row => queuedHistory(row) && !kept.has(row.request.operationId));
    return removed.length > 0 && protectsQueue(removed, mode);
  };
  const withoutChooser = (state: TelegramWorkspaceRestoreSnapshot, target: TelegramWorkspaceRestoreRequest["target"]) => {
    const remaining = state.temporaryThreads?.filter(
      entry => entry.phase === "orphan-cancelled" || !entry.target || !targetMatches(entry.target, target),
    );
    return remaining?.length ? remaining : undefined;
  };
  const storage = {
    read: () => read().state,
    async relocate(
      input: TelegramWorkspaceLiveRebindIntent,
      observe: () => TelegramWorkspaceRestoreSnapshot,
      isCurrent: () => boolean,
    ) {
      if (!currentScope() || !isCurrent()) return false;
      const intent = structuredClone(input);
      if (
        !currentScope() ||
        !isCurrent() ||
        intent.revision !== 0 ||
        !isWorkspaceLiveRebindIntent(intent) ||
        intent.phase !== "rebound"
      )
        return false;
      const state = observe();
      if (protectedLiveRebindOldTargets(state).some(old => targetMatches(old, intent.request.binding.target) || targetMatches(old, intent.request.target)))
        return false;
      if (
        pendingWorkspaceRelocationRequests(state).some((request) =>
          workspaceRestoresConflict(request, intent.request),
        ) ||
        state.liveRebindings?.some(
          (value) =>
            value.request.operationId === intent.request.operationId,
        )
      )
        return false;
      if (state.revision === Number.MAX_SAFE_INTEGER)
        throw new Error("Workspace Restore revision exhausted.");
      const restore: TelegramWorkspaceRestoreSnapshot = { ...state, revision: state.revision + 1 };
      const target = intent.request.target;
      const temporary = state.temporaryThreads?.find(
        (entry) => (entry.phase !== "orphan-cancelled" || entry.cleanupIssued) && !!entry.target && targetMatches(entry.target, target),
      );
      if (
        temporary &&
        (temporary.cleanupIssued ||
          !isTemporaryThreadRestore(temporary, [intent]))
      )
        return false;
      // Binding consumes the chooser frame, not its journal inputs or another recipient's custody.
      const remaining = withoutChooser(state, target);
      if (remaining) restore.temporaryThreads = remaining;
      else delete restore.temporaryThreads;
      restore.liveRebindings = liveRebindPublication(state.liveRebindings ?? [], restore, intent, maxBytes);
      if (losesQueuedHistory(state.liveRebindings, restore.liveRebindings, "relocate"))
        throw new Error("Workspace Restore would discard queued history.");
      const request = intent.request;
      return host.persistSnapshot({
        kind: "live-rebind",
        binding: request.binding,
        owner: request.owner,
        target: { ...request.binding.target },
        nextTarget: { ...request.target },
        restore,
        maxBytes,
        onPublicationBoundary,
        isCurrent: () => currentScope() && isCurrent(),
      });
    },
    update(
      expectedInput: TelegramWorkspaceRestoreSnapshot,
      nextInput: TelegramWorkspaceRestoreSnapshot,
      isCurrent: () => boolean,
      stateLoan?: TelegramRuntimeStateTransaction,
    ) {
      const expected = structuredClone(expectedInput),
        next = fitQueuedPredecessors(structuredClone(nextInput), maxBytes, expected);
      // Compare against the proposed rows, not explicit lifecycle removals.
      if (next.liveRebindings?.length !== nextInput.liveRebindings?.length &&
          losesQueuedHistory(nextInput.liveRebindings, next.liveRebindings))
        throw new Error("Workspace Restore would discard queued history.");
      if (!currentScope() || !isCurrent()) return false;
      if (expected.revision === Number.MAX_SAFE_INTEGER)
        throw new Error("Workspace Restore revision exhausted.");
      if (
        next.profileName !== profileName ||
        next.tokenSha256 !== tokenSha256 ||
        next.revision !== expected.revision + 1 ||
        !parseWorkspaceRestore(next)
      )
        throw new Error("Invalid Workspace Restore publication.");
      if (Buffer.byteLength(JSON.stringify(next)) > maxBytes)
        throw new Error("Workspace Restore byte capacity reached.");
      if (!host.workspaceIO) mkdirSync(dirname(path), { recursive: true });
      let committedBefore: ReturnType<typeof read> | undefined;
      let committedAfter: Record<string, unknown> | undefined;
      const committed = host.withStoreTransaction(
        path,
        () => {
          const before = read();
          if (
            !isDeepStrictEqual(before.state, expected) ||
            !currentScope() ||
            !isCurrent()
          )
            return false;
          for (const entry of next.temporaryThreads ?? []) {
            const prior = expected.temporaryThreads?.find(
              (value) => value.token === entry.token,
            );
            if (
              !prior &&
              entry.phase === "created" &&
              classifyTemporaryTarget(before, entry).kind !== "temporary"
            )
              return false;
            if (!prior && entry.phase === "orphan-cancelled" &&
              classifyTemporaryTarget(before, entry).kind !== "unbound") return false;
            if (!entry.cleanupIssued) {
              if (prior?.cleanupIssued && (!isTelegramTemporaryThreadForwardResolved(prior) ||
                inspectTemporaryOwnership(before, prior).kind !== "temporary")) return false;
              continue;
            }
            if (
              !prior?.cleanupIssued &&
              (!prior ||
                classifyTemporaryTarget(before, prior).kind !== (prior.phase === "orphan-cancelled" ? "unbound" : "temporary"))
            )
              return false;
          }
          assertWorkspaceRestoreBindingProtection(before.file);
          const provisions =
            parseTopicTargetFile(before.file).pendingProvisions ?? [];
          host.assertRestoreRecoveryProtection(
            path,
            provisioningProtectionIntents(before.state),
            provisions,
          );
          const after = { ...before.file, workspaceRestore: next };
          // New temporary targets must be checked against the file they will be published into.
          assertWorkspaceRestoreBindingProtection(
            parseTopicTargetFile(after),
          );
          const content = JSON.stringify(after);
          if (Buffer.byteLength(content) > WORKSPACE_SNAPSHOT_MAX_BYTES)
            throw new Error("Workspace snapshot byte capacity reached.");
          if (host.workspaceIO) {
            if (!host.workspaceFrame || !currentScope() || !isCurrent())
              return false;
            host.assertRestoreRecoveryProtection(
              path,
              [...provisioningProtectionIntents(before.state), ...provisioningProtectionIntents(next)],
              provisions,
            );
            committedBefore = before;
            committedAfter = JSON.parse(content);
            host.workspaceFrame.value = committedAfter;
            return true;
          }
          const temporary = `${path}.${randomUUID()}.tmp`;
          try {
            writeFileSync(temporary, content, {
              encoding: "utf8",
              flag: "wx",
              mode: 0o600,
            });
            onPublicationBoundary?.("after-write-before-rename");
            let published = false;
            const publish = (): void => {
              if (!currentScope() || !isCurrent()) return;
              if (!isDeepStrictEqual(read().file, before.file))
                throw new Error(
                  "Workspace Restore evidence changed before publication.",
                );
              host.assertRestoreRecoveryProtection(
                path,
                [...provisioningProtectionIntents(before.state), ...provisioningProtectionIntents(next)],
                provisions,
              );
              if (!currentScope() || !isCurrent()) return;
              replaceTelegramWorkspaceFile(temporary, path);
              observed = structuredClone(next);
              // A read-only Restore view must never bless a stale binding/owner projection.
              if (
                host.loadedPath === path &&
                isDeepStrictEqual(
                  host.workspaceRestore,
                  before.file.workspaceRestore,
                )
              )
                host.workspaceRestore = structuredClone(next);
              host.mutationRevision += 1;
              published = true;
              onPublicationBoundary?.("after-rename");
            };
            const owned = host.commitPersist
              ? host.commitPersist(publish)
              : (publish(), true);
            return owned && published;
          } finally {
            try {
              unlinkSync(temporary);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
          }
        },
        {
          isCurrent: () => currentScope() && isCurrent(),
          stateLoan,
          onPublicationBoundary: (boundary) => {
            if (boundary !== "before-write")
              onPublicationBoundary?.(boundary);
          },
        },
      );
      if (host.workspaceIO && committed && committedBefore && committedAfter) {
        observed = structuredClone(next);
        if (
          host.loadedScopeMatches(path) &&
          isDeepStrictEqual(
            host.workspaceRestore,
            committedBefore.file.workspaceRestore,
          )
        )
          host.workspaceRestore = structuredClone(next);
        if (
          isDeepStrictEqual(
            host.observedWorkspaceSemantic,
            getTelegramStateSemanticSnapshot(committedBefore.file),
          )
        )
          host.observedWorkspaceSemantic =
            getTelegramStateSemanticSnapshot(committedAfter);
        host.mutationRevision += 1;
      }
      return committed;
    },
  };
  const mutate = <
    T extends
      | TelegramWorkspaceLiveRebindIntent
      | TelegramTemporaryThreadEntry,
  >(
    authority: TelegramWorkspaceRestoreAuthority,
    change: (
      file: TelegramWorkspaceRestoreSnapshot,
      executor: TelegramWorkspaceRestoreExecutor,
      operatorUserId: number,
    ) => T | undefined,
  ): T | undefined => {
    if (!authority.isCurrent()) return undefined;
    const executor = structuredClone(authority.executor);
    const operator = authority.operatorUserId;
    if (
      !isTelegramWorkspaceRestoreExecutor(executor) ||
      !restoreInteger(operator)
    )
      return undefined;
    const current = (): boolean =>
      authority.isCurrent() &&
      authority.operatorUserId === operator &&
      isDeepStrictEqual(authority.executor, executor);
    const before = storage.read();
    const file = structuredClone(before);
    const operation = change(file, executor, operator);
    if (!operation || !current()) return undefined;
    if (isDeepStrictEqual(file, before)) return structuredClone(operation);
    if (file.revision === Number.MAX_SAFE_INTEGER)
      throw new Error("Workspace Restore revision exhausted.");
    file.revision += 1;
    return storage.update(before, file, current, authority.stateLoan)
      ? structuredClone(operation)
      : undefined;
  };
  const advanceTemporary = (
    expected: TelegramTemporaryThreadEntry,
    authority: TelegramWorkspaceRestoreAuthority,
    change: (
      entry: TelegramTemporaryThreadEntry,
      file: TelegramWorkspaceRestoreSnapshot,
      executor: TelegramWorkspaceRestoreExecutor,
    ) => boolean | "unchanged",
    adopt = false,
  ): TelegramTemporaryThreadEntry | undefined =>
    mutate<TelegramTemporaryThreadEntry>(
      authority,
      (file, executor, operator) => {
        const entry = file.temporaryThreads?.find((value) =>
          isDeepStrictEqual(value, expected),
        );
        if (
          !entry ||
          entry.phase === "orphan-cancelled" ||
          entry.operatorUserId !== operator ||
          (!adopt && !isDeepStrictEqual(entry.executor, executor))
        )
          return undefined;
        const changed = change(entry, file, executor);
        if (!changed) return undefined;
        if (changed === "unchanged") return entry;
        if (entry.revision === Number.MAX_SAFE_INTEGER)
          throw new Error(
            "Workspace Restore operation revision exhausted.",
          );
        const at = now();
        if (!restoreInteger(at))
          throw new Error("Invalid Workspace Restore clock.");
        entry.executor = executor;
        entry.revision += 1;
        entry.updatedAtMs = Math.max(at, entry.updatedAtMs);
        return entry;
      },
    );
  return {
    listLiveRebindings: () => storage.read().liveRebindings ?? [],
    liveRebindPressure(request, recipient, executor) {
      const state = storage.read();
      const history = state.liveRebindings ?? [];
      const remaining = withoutChooser(state, request.target);
      const projected: TelegramWorkspaceLiveRebindIntent = {
        kind: "live-rebind", request: { ...request, operationId: "live-" + "0".repeat(32) },
        recipient, executor, operatorUserId: request.target.chatId, revision: 0,
        createdAtMs: Number.MAX_SAFE_INTEGER, updatedAtMs: 0, phase: "rebound", inputRelease: "held",
      };
      const liveRebindings = retainedLiveRebindRows(history, projected);
      if (!liveRebindings) return "capacity";
      const snapshot = { ...state, temporaryThreads: remaining, liveRebindings };
      const { retained, fits } = trimQueuedHistory(liveRebindings, restoreFootprint(snapshot) - maxBytes);
      if (!fits) return "capacity";
      if (losesQueuedHistory(history, retained)) return "queued";
      return undefined;
    },
    async commitLiveRebind(requestInput, recipientInput, authority, options) {
      const request = structuredClone(requestInput),
        recipient = structuredClone(recipientInput);
      const executor = structuredClone(authority.executor),
        operatorUserId = authority.operatorUserId;
      const current = () =>
        currentScope() &&
        authority.isCurrent() &&
        authority.operatorUserId === operatorUserId &&
        isDeepStrictEqual(authority.executor, executor);
      const at = now();
      const intent: TelegramWorkspaceLiveRebindIntent = {
        kind: "live-rebind",
        request,
        recipient,
        executor,
        operatorUserId,
        revision: 0,
        createdAtMs: at,
        updatedAtMs: at,
        phase: "rebound",
        ...(options?.holdInput ? { inputRelease: "held" as const } : {}),
      };
      if (!current() || !isWorkspaceLiveRebindIntent(intent))
        return undefined;
      // One replacement across both retained checks and relocation preflight, never publication.
      let replaced = false;
      const observe = () => {
        try { return storage.read(); }
        catch (error) {
          if (replaced || !(error instanceof TelegramRuntimeStateError) || !error.observedReplacement || !current()) throw error;
          replaced = true;
          return storage.read();
        }
      };
      const retained = () => {
        if (!current()) return undefined;
        const value = observe().liveRebindings?.find(value => value.request.operationId === request.operationId);
        return value &&
          isDeepStrictEqual(value.request, request) &&
          isDeepStrictEqual(value.recipient, recipient) &&
          isDeepStrictEqual(value.executor, executor) &&
          value.operatorUserId === operatorUserId &&
          (value.inputRelease !== undefined) === (options?.holdInput === true)
          ? structuredClone(value)
          : undefined;
      };
      const existing = retained();
      if (existing) return existing;
      let failure: { error: unknown } | undefined;
      try {
        await storage.relocate(intent, observe, current);
      } catch (error) {
        failure = { error };
      }
      if (!current()) return undefined;
      const committed = retained();
      if (!committed && failure) throw failure.error;
      return committed;
    },
    advanceLiveRebind(expected, step, authority) {
      return mutate<TelegramWorkspaceLiveRebindIntent>(
        authority,
        (file, executor, operator) => {
          const index =
            file.liveRebindings?.findIndex(
              (value) =>
                value.request.operationId === expected.request.operationId,
            ) ?? -1;
          const entry = file.liveRebindings?.[index];
          if (
            !entry ||
            !isDeepStrictEqual(entry, expected) ||
            entry.operatorUserId !== operator ||
            (entry.phase === "finished" && step !== "issue-input" && step !== "accept-input")
          )
            return undefined;
          const issuing = step === "release" || step === "issue-cleanup" || step === "issue-input" || step === "accept-input" || step === "protect-old-target";
          if (
            (issuing || step === "confirmed") &&
            !isDeepStrictEqual(entry.executor, executor)
          )
            return undefined;
          let next: TelegramWorkspaceLiveRebindIntent;
          if (step === "issue-input" || step === "accept-input") {
            if (!["released", "finished"].includes(entry.phase) || entry.cleanup === "issued" || entry.inputRelease !== (step === "issue-input" ? "held" : "issued")) return undefined;
            next = { ...entry, inputRelease: step === "issue-input" ? "issued" : "accepted" };
          } else if (step === "protect-old-target") {
            if (entry.phase !== "released" || entry.cleanup !== undefined || entry.inputRelease !== "held") return undefined;
            next = { ...entry, phase: "finished", cleanup: "not-issued", oldTargetProtected: true };
          } else if (step === "release") {
            if (entry.phase !== "rebound") return undefined;
            next = { ...entry, phase: "released" };
          } else if (step === "issue-cleanup") {
            if (entry.phase !== "released" || entry.cleanup !== undefined)
              return undefined;
            next = { ...entry, cleanup: "issued" };
          } else {
            if (
              (step === "confirmed" || step === "unknown") &&
              (entry.phase !== "released" || entry.cleanup !== "issued")
            )
              return undefined;
            if (step === "not-issued" && entry.cleanup !== undefined)
              return undefined;
            next = { ...entry, phase: "finished", cleanup: step };
          }
          if (entry.revision === Number.MAX_SAFE_INTEGER)
            throw new Error("Workspace live rebinding revision exhausted.");
          const at = now();
          if (!restoreInteger(at))
            throw new Error("Invalid Workspace live rebinding clock.");
          next.revision += 1;
          next.updatedAtMs = Math.max(at, next.updatedAtMs);
          if (!isWorkspaceLiveRebindIntent(next)) return undefined;
          file.liveRebindings![index] = next;
          return next;
        },
      );
    },
    inspectTemporaryThreadTarget(expected, authority) {
      const executor = structuredClone(authority.executor),
        operator = authority.operatorUserId;
      const current = () =>
        currentScope() &&
        authority.isCurrent() &&
        authority.operatorUserId === operator &&
        isDeepStrictEqual(authority.executor, executor);
      if (
        !isTelegramWorkspaceRestoreExecutor(executor) ||
        !restoreInteger(operator) ||
        !current()
      )
        return undefined;
      return host.withStoreTransaction(path, () => {
        if (!current()) return undefined;
        const before = read();
        if ("unboundThreadId" in expected) {
          // A chooser in an existing tab needs positive absence of ownership, never a fabricated creation.
          const target = { chatId: operator, threadId: expected.unboundThreadId };
          if (!Number.isSafeInteger(target.threadId) || target.threadId <= 0 ||
              before.state.temporaryThreads?.some(tab => !tab.target || (targetMatches(tab.target, target) &&
                (tab.phase !== "orphan-cancelled" || tab.operatorUserId !== operator)))) return undefined;
          // A cancelled-orphan hazard owns no tab. A fresh chooser may retain
          // another original without clearing or renewing the deletion permit.
          const result = inspectRoutingOwnership(before, target, false);
          return current() ? result : undefined;
        }
        const entry = before.state.temporaryThreads?.find((value) => isDeepStrictEqual(value, expected));
        if (!entry || entry.operatorUserId !== operator || !current())
          return undefined;
        const result = classifyTemporaryTarget(before, entry);
        return current() ? result : undefined;
      }, { stateLoan: authority.stateLoan, isCurrent: current });
    },
    isTemporaryThreadCleanupCurrent(expected, authority) {
      const executor = structuredClone(authority.executor),
        operator = authority.operatorUserId, generation = authority.sessionGeneration;
      const orphan = expected.phase === "orphan-cancelled";
      if (orphan && (!expected.orphanCancellation || generation !== expected.orphanCancellation.sessionGeneration ||
        executor.instanceId !== expected.orphanCancellation.executor.instanceId)) return false;
      const current = () =>
        currentScope() &&
        authority.isCurrent() &&
        authority.operatorUserId === operator &&
        (!orphan || authority.sessionGeneration === generation) &&
        isDeepStrictEqual(authority.executor, executor);
      if (
        !expected.cleanupIssued ||
        expected.operatorUserId !== operator ||
        !isDeepStrictEqual(expected.executor, executor) ||
        !isTelegramWorkspaceRestoreExecutor(executor) ||
        !restoreInteger(operator) ||
        !current()
      )
        return false;
      return host.withStoreTransaction(path, () => {
        if (!current()) return false;
        const before = read(),
          entry = before.state.temporaryThreads?.find((value) =>
            isDeepStrictEqual(value, expected),
          );
        return (
          !!entry &&
          inspectTemporaryOwnership(before, entry).kind === (orphan ? "unbound" : "temporary") &&
          (!orphan || authority.sessionGeneration === generation) &&
          current()
        );
      }, { stateLoan: authority.stateLoan, isCurrent: current });
    },
    listTemporaryThreads: () =>
      structuredClone(storage.read().temporaryThreads ?? []),
    reserveTemporaryThread(sourceInput, token, authority, groupInput) {
      const source = structuredClone(sourceInput);
      const group: TelegramTemporaryThreadInput = groupInput
        ? structuredClone(groupInput)
        : {
            journalBindingKey: source.journalBindingKey,
            updateIds: [source.updateId],
          };
      if (
        !isTemporaryThreadInput(group) ||
        group.journalBindingKey !== source.journalBindingKey ||
        Math.min(...group.updateIds) !== source.updateId
      )
        return undefined;
      let reserved = false;
      const entry = mutate<TelegramTemporaryThreadEntry>(
        authority,
        (file, executor, operator) => {
          const entries = file.temporaryThreads ?? [];
          const existing = entries.find(
            (value) =>
              value.source.journalBindingKey === source.journalBindingKey &&
              value.source.updateId === source.updateId,
          );
          // A retained entry proves an earlier attempt; it is never a license for another creation.
          if (existing)
            return existing.operatorUserId === operator
              ? existing
              : undefined;
          const at = now();
          if (!restoreInteger(at))
            throw new Error("Invalid Workspace Restore clock.");
          const next: TelegramTemporaryThreadEntry = {
            source,
            inputs: [group],
            operatorUserId: operator,
            executor,
            token,
            phase: "creating",
            forwardProtocol: "one-shot-v1",
            revision: 0,
            createdAtMs: at,
            updatedAtMs: at,
          };
          if (
            !isTemporaryThreadEntry(next) ||
            entries.some(
              (value) =>
                value.token === token ||
                getTelegramTemporaryThreadInputs(value).some(
                  (input) =>
                    input.journalBindingKey === source.journalBindingKey &&
                    input.updateIds.some((id) =>
                      group.updateIds.includes(id),
                    ),
                ),
            )
          )
            return undefined;
          if (entries.length >= TEMPORARY_THREAD_CAPACITY)
            throw new Error("Temporary Thread capacity reached.");
          file.temporaryThreads = [...entries, next];
          reserved = true;
          return next;
        },
      );
      return entry ? { reserved, entry } : undefined;
    },
    registerImplicitTemporaryThread(
      inputValue,
      targetInput,
      token,
      authority,
    ) {
      const input = structuredClone(inputValue),
        target = {
          chatId: targetInput.chatId,
          threadId: targetInput.threadId,
        };
      if (
        !isTemporaryThreadInput(input) ||
        !Number.isSafeInteger(target.threadId) ||
        target.threadId <= 0
      )
        return undefined;
      return mutate<TelegramTemporaryThreadEntry>(
        authority,
        (file, executor, operator) => {
          const entries = file.temporaryThreads ?? [];
          if (
            target.chatId !== operator ||
            entries.some(
              (value) =>
                value.token === token ||
                (value.target && targetMatches(value.target, target)) ||
                getTelegramTemporaryThreadInputs(value).some(
                  (other) =>
                    other.journalBindingKey === input.journalBindingKey &&
                    other.updateIds.some((id) =>
                      input.updateIds.includes(id),
                    ),
                ),
            )
          )
            return undefined;
          const at = now();
          if (!restoreInteger(at))
            throw new Error("Invalid Workspace Restore clock.");
          const entry: TelegramTemporaryThreadEntry = {
            source: {
              journalBindingKey: input.journalBindingKey,
              updateId: input.updateIds[0]!,
            },
            inputs: [input],
            target,
            operatorUserId: operator,
            executor,
            token,
            phase: "created",
            forwardProtocol: "one-shot-v1",
            revision: 0,
            createdAtMs: at,
            updatedAtMs: at,
          };
          if (!isTemporaryThreadEntry(entry)) return undefined;
          if (entries.length >= TEMPORARY_THREAD_CAPACITY)
            throw new Error("Temporary Thread capacity reached.");
          file.temporaryThreads = [...entries, entry];
          return entry;
        },
      );
    },
    registerCancelledOrphanThread(inputValue, targetValue, token, authority, inspect, supersededValue) {
      const executor = structuredClone(authority.executor), operator = authority.operatorUserId,
        generation = authority.sessionGeneration, originalCurrent = authority.isCurrent;
      let lost = false;
      const owned = (): boolean => {
        if (lost) return false;
        if (authority.isCurrent !== originalCurrent || !originalCurrent() ||
          authority.operatorUserId !== operator || authority.sessionGeneration !== generation ||
          !isDeepStrictEqual(authority.executor, executor)) lost = true;
        return !lost;
      };
      const input = structuredClone(inputValue), target = structuredClone(targetValue),
        superseded = supersededValue === undefined ? undefined : structuredClone(supersededValue);
      if (!owned() || !restoreInteger(generation) || !isTelegramWorkspaceRestoreExecutor(executor) ||
        !restoreInteger(operator) || operator <= 0 || typeof inspect !== "function") return undefined;
      if (!isTemporaryThreadInput(input) || target.chatId !== operator ||
        !Number.isSafeInteger(target.threadId) || target.threadId <= 0 || !/^[a-f0-9]{32}$/u.test(token)) return undefined;
      if (superseded && (!isTemporaryThreadEntry(superseded) || superseded.phase !== "orphan-cancelled" ||
        superseded.cleanupIssued || superseded.operatorUserId !== operator || !targetMatches(superseded.target!, target) ||
        superseded.token === token || superseded.executor.instanceId !== executor.instanceId ||
        superseded.orphanCancellation!.executor.instanceId !== executor.instanceId ||
        superseded.orphanCancellation!.sessionGeneration >= generation ||
        getTelegramTemporaryThreadInputs(superseded).some(group => group.journalBindingKey === input.journalBindingKey &&
          group.updateIds.some(id => input.updateIds.includes(id))))) return undefined;
      const observe = () => inspectCancelledOrphanOriginals(input, target, operator, id => inspect(id, input.journalBindingKey), owned);
      const previousOriginals = () => superseded && inspectCancelledOrphanOriginals(
        getTelegramTemporaryThreadInputs(superseded)[0]!, target, operator,
        id => inspect(id, superseded.source.journalBindingKey), owned);
      const originals = observe();
      if (!originals || superseded && (originals.some(value => superseded.orphanCancellation!.originals.some(old => old.messageId === value.messageId)) ||
        !isDeepStrictEqual(previousOriginals(), superseded.orphanCancellation!.originals)) || !owned()) return undefined;
      const at = now();
      if (!restoreInteger(at)) throw new Error("Invalid Workspace Restore clock.");
      const candidate: TelegramTemporaryThreadEntry = { source: { journalBindingKey: input.journalBindingKey, updateId: input.updateIds[0]! },
        inputs: [input], cancelledInputs: [input], target, operatorUserId: operator, executor, token,
        phase: "orphan-cancelled", orphanCancellation: { executor, sessionGeneration: generation, originals },
        revision: 0, createdAtMs: at, updatedAtMs: at };
      if (!isTemporaryThreadEntry(candidate)) return undefined;
      const current = (): boolean => {
        if (!owned()) return false;
        if (!isDeepStrictEqual(observe(), originals) || superseded && !isDeepStrictEqual(previousOriginals(), superseded.orphanCancellation!.originals) || !owned()) { lost = true; return false; }
        const snapshot = read(), entries = snapshot.state.temporaryThreads ?? [];
        if (classifyTemporaryTarget(snapshot, candidate).kind !== "unbound" || superseded && !entries.some(value =>
          isDeepStrictEqual(value, superseded) || isDeepStrictEqual(value, candidate))) lost = true;
        return !lost;
      };
      const entry = mutate<TelegramTemporaryThreadEntry>({ ...authority, isCurrent: current }, (file) => {
        const entries = file.temporaryThreads ?? [], existing = entries.find(value =>
          value.source.journalBindingKey === input.journalBindingKey && value.source.updateId === input.updateIds[0]);
        if (existing) return isDeepStrictEqual({ ...candidate, revision: existing.revision,
          createdAtMs: existing.createdAtMs, updatedAtMs: existing.updatedAtMs }, existing) ? existing : undefined;
        const previousIndex = superseded ? entries.findIndex(value => isDeepStrictEqual(value, superseded)) : -1;
        if (superseded && previousIndex < 0) return undefined;
        if (entries.some((value, index) => index !== previousIndex && (value.token === token || value.target && targetMatches(value.target, target) ||
          getTelegramTemporaryThreadInputs(value).some(other => other.journalBindingKey === input.journalBindingKey &&
            other.updateIds.some(id => input.updateIds.includes(id)))))) return undefined;
        if (previousIndex >= 0) entries.splice(previousIndex, 1, candidate);
        else {
          if (entries.length >= TEMPORARY_THREAD_CAPACITY) throw new Error("Temporary Thread capacity reached.");
          file.temporaryThreads = [...entries, candidate];
        }
        return candidate;
      });
      return entry && current() ? entry : undefined;
    },
    acknowledgeTemporaryThread(expected, targetInput, authority) {
      const target = {
        chatId: targetInput.chatId,
        threadId: targetInput.threadId,
      };
      return advanceTemporary(expected, authority, (entry, file) => {
        if (
          entry.phase !== "creating" ||
          target.chatId !== entry.operatorUserId ||
          !Number.isSafeInteger(target.threadId) ||
          target.threadId <= 0 ||
          file.temporaryThreads!.some(
            (value) =>
              !!value.target && targetMatches(value.target, target),
          )
        )
          return false;
        entry.phase = "created";
        entry.target = target;
        return true;
      });
    },
    adoptTemporaryThread(expected, authority) {
      return advanceTemporary(
        expected,
        authority,
        (entry, _file, executor) =>
          !isDeepStrictEqual(entry.executor, executor),
        true,
      );
    },
    recordTemporaryThreadInput(expected, inputValue, authority) {
      const input = structuredClone(inputValue);
      if (!isTemporaryThreadInput(input)) return undefined;
      return advanceTemporary(expected, authority, (entry, file) => {
        if (
          entry.phase !== "created" ||
          input.journalBindingKey !== entry.source.journalBindingKey
        )
          return false;
        const inputs = getTelegramTemporaryThreadInputs(entry);
        if (inputs.some((value) => isDeepStrictEqual(value, input)))
          return "unchanged";
        if (
          entry.cleanupIssued ||
          inputs.some((value) =>
            value.updateIds.some((id) => input.updateIds.includes(id)),
          ) ||
          file.temporaryThreads!.some(
            (value) =>
              value !== entry &&
              getTelegramTemporaryThreadInputs(value).some(
                (other) =>
                  other.journalBindingKey === input.journalBindingKey &&
                  other.updateIds.some((id) =>
                    input.updateIds.includes(id),
                  ),
              ),
          )
        )
          return false;
        if (inputs.length >= TEMPORARY_THREAD_INPUT_CAPACITY)
          throw new Error("Temporary Thread input capacity reached.");
        entry.inputs = [...inputs, input];
        return true;
      });
    },
    recordTemporaryThreadInputCancellation(
      expected,
      inputValue,
      authority,
      inspect,
    ) {
      const input = structuredClone(inputValue);
      if (!isTemporaryThreadInput(input) || typeof inspect !== "function")
        return undefined;
      const operatorUserId = authority.operatorUserId,
        executor = structuredClone(authority.executor);
      const owned = (): boolean =>
        authority.isCurrent() &&
        authority.operatorUserId === operatorUserId &&
        isDeepStrictEqual(authority.executor, executor);
      // Every publication fence observes retained proof again; neither cached cancellation nor absence suffices.
      const current = (): boolean =>
        owned() &&
        input.updateIds.every((updateId) => {
          const evidence = inspect(updateId);
          return (
            evidence?.journalBindingKey === input.journalBindingKey &&
            evidence.updateId === updateId &&
            evidence.operatorAuthorityId ===
              `telegram-owner:${operatorUserId}`
          );
        }) &&
        owned();
      const recorded = advanceTemporary(
        expected,
        { ...authority, isCurrent: current },
        (entry) => {
          if (!isTemporaryThreadInputAdvanceable(entry, input))
            return false;
          const cancelled = entry.cancelledInputs ?? [];
          if (
            cancelled.some((candidate) =>
              isDeepStrictEqual(candidate, input),
            )
          )
            return "unchanged";
          if (
            entry.completedInputs?.some((candidate) =>
              isDeepStrictEqual(candidate, input),
            ) ||
            entry.forwardedInputs?.some((candidate) =>
              isDeepStrictEqual(candidate, input),
            )
          )
            return false;
          entry.cancelledInputs = [...cancelled, input];
          return true;
        },
      );
      return recorded && current() ? recorded : undefined;
    },
    recordTemporaryThreadInputExpiry(
      expected,
      inputValue,
      authority,
      inspect,
    ) {
      const input = structuredClone(inputValue);
      if (!isTemporaryThreadInput(input) || typeof inspect !== "function")
        return undefined;
      const operator = authority.operatorUserId,
        executor = structuredClone(authority.executor);
      const bound =
        classifyTemporaryTarget(read(), expected).kind === "bound";
      const current = () =>
        authority.isCurrent() &&
        authority.operatorUserId === operator &&
        isDeepStrictEqual(authority.executor, executor) &&
        input.updateIds.every((updateId) => {
          const evidence = inspect(updateId);
          return (
            evidence?.journalBindingKey === input.journalBindingKey &&
            evidence.updateId === updateId &&
            evidence.operatorAuthorityId === `telegram-owner:${operator}`
          );
        }) &&
        authority.isCurrent();
      return advanceTemporary(
        expected,
        { ...authority, isCurrent: current },
        (entry, file) => {
          if (
            entry.phase !== "created" ||
            !getTelegramTemporaryThreadInputs(entry).some((value) =>
              isDeepStrictEqual(value, input),
            ) ||
            entry.completedInputs?.some((value) =>
              isDeepStrictEqual(value, input),
            )
          )
            return false;
          const cancelled = entry.cancelledInputs ?? [];
          if (cancelled.some((value) => isDeepStrictEqual(value, input)))
            return "unchanged";
          // Once bound, this is no longer a disposable tab. Forget its temporary frame, not the binding or other journal sources.
          if (bound) {
            file.temporaryThreads = file.temporaryThreads?.filter(
              (value) => value !== entry,
            );
            if (!file.temporaryThreads?.length)
              delete file.temporaryThreads;
            return true;
          }
          const forwarded = entry.forwardedInputs?.filter(
            (value) => !isDeepStrictEqual(value, input),
          );
          if (forwarded?.length) entry.forwardedInputs = forwarded;
          else delete entry.forwardedInputs;
          entry.cancelledInputs = [...cancelled, input];
          return true;
        },
      );
    },
    recordTemporaryThreadForwardIssued(expected, inputValue, authority) {
      const input = structuredClone(inputValue);
      if (!isTemporaryThreadInput(input)) return undefined;
      return advanceTemporary(expected, authority, (entry) => {
        if (
          !isTemporaryThreadInputAdvanceable(entry, input) ||
          [
            ...(entry.cancelledInputs ?? []),
            ...(entry.completedInputs ?? []),
            ...(entry.forwardedInputs ?? []),
          ].some((candidate) => isDeepStrictEqual(candidate, input))
        )
          return false;
        entry.forwardedInputs = [...(entry.forwardedInputs ?? []), input];
        return true;
      });
    },
    recordTemporaryThreadInputCompletion(expected, inputValue, authority) {
      const input = structuredClone(inputValue);
      if (!isTemporaryThreadInput(input)) return undefined;
      return advanceTemporary(expected, authority, (entry) => {
        if (
          !isTemporaryThreadInputAdvanceable(entry, input) ||
          entry.cancelledInputs?.some((candidate) =>
            isDeepStrictEqual(candidate, input),
          )
        )
          return false;
        const completed = entry.completedInputs ?? [];
        if (
          completed.some((candidate) => isDeepStrictEqual(candidate, input))
        )
          return "unchanged";
        entry.completedInputs = [...completed, input];
        return true;
      });
    },
    issueCancelledOrphanThreadCleanup(expectedValue, authority, inspect) {
      const executor = structuredClone(authority.executor), operator = authority.operatorUserId,
        generation = authority.sessionGeneration, originalCurrent = authority.isCurrent;
      let lost = false;
      const owned = (): boolean => {
        if (lost) return false;
        if (authority.isCurrent !== originalCurrent || !originalCurrent() || authority.operatorUserId !== operator ||
          authority.sessionGeneration !== generation || !isDeepStrictEqual(authority.executor, executor)) lost = true;
        return !lost;
      };
      if (!owned() || !isTelegramWorkspaceRestoreExecutor(executor) || !restoreInteger(operator)) return undefined;
      const expected = structuredClone(expectedValue), origin = expected.orphanCancellation;
      if (!isTemporaryThreadEntry(expected) || expected.phase !== "orphan-cancelled" || expected.cleanupIssued || !expected.target || !origin ||
        !restoreInteger(generation) || generation !== origin.sessionGeneration || origin.executor.instanceId !== executor.instanceId ||
        expected.operatorUserId !== operator || typeof inspect !== "function") return undefined;
      if (expected.revision === Number.MAX_SAFE_INTEGER) throw new Error("Workspace Restore operation revision exhausted.");
      const at = now();
      if (!restoreInteger(at)) throw new Error("Invalid Workspace Restore clock.");
      const issued: TelegramTemporaryThreadEntry = { ...expected, cleanupIssued: true, executor,
        revision: expected.revision + 1, updatedAtMs: Math.max(at, expected.updatedAtMs) };
      const current = (): boolean => {
        if (!owned()) return false;
        const before = read(), retained = before.state.temporaryThreads?.find(value => value.token === expected.token);
        if ((!isDeepStrictEqual(retained, expected) && !isDeepStrictEqual(retained, issued)) ||
          !isDeepStrictEqual(inspectCancelledOrphanOriginals(expected.inputs![0]!, expected.target!, operator, inspect, owned), origin.originals) ||
          !owned() || inspectTemporaryOwnership(read(), expected).kind !== "unbound") lost = true;
        return !lost && owned();
      };
      const entry = mutate<TelegramTemporaryThreadEntry>({ ...authority, isCurrent: current }, (file) => {
        const index = file.temporaryThreads?.findIndex(value => isDeepStrictEqual(value, expected)) ?? -1;
        if (index < 0) return undefined;
        file.temporaryThreads![index] = issued;
        return issued;
      });
      return entry && current() ? { issued: true, entry } : undefined;
    },
    issueTemporaryThreadCleanup(expected, authority) {
      const entry = advanceTemporary(expected, authority, (value) => {
        if (
          value.phase !== "created" ||
          value.cleanupIssued ||
          !isTelegramTemporaryThreadFullyResolved(value)
        )
          return false;
        value.cleanupIssued = true;
        return true;
      });
      if (!entry) return undefined;
      if (!isTelegramTemporaryThreadForwardResolved(entry)) return { issued: true, entry };
      const issued = structuredClone(entry);
      const originalAuthority = { ...authority, executor: structuredClone(authority.executor) };
      let spent = false;
      return { issued: true, entry, withdrawUnsent() {
        if (spent) return;
        spent = true;
        // This closure only exists for the acknowledged issuance, never for a cold or adopted frame.
        advanceTemporary(issued, originalAuthority, value => {
          delete value.cleanupIssued;
          return true;
        });
      } };
    },
    retireCancelledOrphanThread(expectedValue, completionValue, authority) {
      const executor = structuredClone(authority.executor), operator = authority.operatorUserId,
        generation = authority.sessionGeneration, originalCurrent = authority.isCurrent;
      const expected = structuredClone(expectedValue), completion = structuredClone(completionValue), origin = expected.orphanCancellation;
      let lost = false;
      const current = () => {
        lost ||= authority.isCurrent !== originalCurrent || !originalCurrent() || authority.operatorUserId !== operator ||
          authority.sessionGeneration !== generation || !isDeepStrictEqual(authority.executor, executor);
        return !lost;
      };
      if (expected.phase !== "orphan-cancelled" || !expected.cleanupIssued || !origin ||
        completion.kind !== "confirmed" || !isDeepStrictEqual(completion.target, expected.target) ||
        origin.sessionGeneration !== generation || origin.executor.instanceId !== executor.instanceId ||
        !isDeepStrictEqual(expected.executor, executor) || expected.operatorUserId !== operator || !current()) return undefined;
      return mutate<TelegramTemporaryThreadEntry>({ ...authority, isCurrent: current }, file => {
        const index = file.temporaryThreads?.findIndex(value => isDeepStrictEqual(value, expected)) ?? -1;
        if (index < 0) return undefined;
        file.temporaryThreads!.splice(index, 1);
        if (!file.temporaryThreads!.length) delete file.temporaryThreads;
        return expected;
      });
    },
    retireTemporaryThread(expected, authority, completed) {
      return mutate<TelegramTemporaryThreadEntry>(
        authority,
        (file, executor, operator) => {
          const entries = file.temporaryThreads ?? [];
          const index = entries.findIndex((value) =>
            isDeepStrictEqual(value, expected),
          );
          const entry = entries[index];
          if (
            !entry ||
            entry.phase === "orphan-cancelled" ||
            entry.operatorUserId !== operator ||
            !isDeepStrictEqual(entry.executor, executor) ||
            (getTelegramTemporaryThreadInputs(entry).length > 1 &&
              !isTelegramTemporaryThreadFullyResolved(entry) &&
              !isTemporaryThreadReleasedByCompletion(entry, completed))
          )
            return undefined;
          const remaining = entries.filter(
            (_value, position) => position !== index,
          );
          if (remaining.length) file.temporaryThreads = remaining;
          else delete file.temporaryThreads;
          return entry;
        },
      );
    },
    forgetPreviousWorld(authority, preserveTemporaryTokens = []) {
      if (!authority.isCurrent()) return undefined;
      const executor = structuredClone(authority.executor),
        operator = authority.operatorUserId;
      if (
        !isTelegramWorkspaceRestoreExecutor(executor) ||
        !restoreInteger(operator)
      )
        return undefined;
      const current = (): boolean =>
        authority.isCurrent() &&
        authority.operatorUserId === operator &&
        isDeepStrictEqual(authority.executor, executor);
      const previous = (value: {
        operatorUserId: number;
        executor: TelegramWorkspaceRestoreExecutor;
      }) =>
        value.operatorUserId === operator &&
        value.executor.instanceId !== executor.instanceId;
      const before = storage.read();
      const file = structuredClone(before);
      const forgetTemporary = (value: TelegramTemporaryThreadEntry) =>
        previous(value) && !preserveTemporaryTokens.includes(value.token) &&
        !value.cleanupIssued;
      const forgetLive = (value: TelegramWorkspaceLiveRebindIntent) =>
        previous(value);
      const liveRebindings = (file.liveRebindings ?? []).filter(forgetLive);
      const temporaryThreads = (file.temporaryThreads ?? []).filter(forgetTemporary);
      const forgotten = {
        temporaryThreads,
        ...(liveRebindings.length ? { liveRebindings } : {}),
      };
      if (!current()) return undefined;
      if (!temporaryThreads.length && !liveRebindings.length) return forgotten;
      const remainingLive = (file.liveRebindings ?? []).filter(
        (value) => !forgetLive(value),
      );
      if (remainingLive.length) file.liveRebindings = remainingLive;
      else delete file.liveRebindings;
      const remaining = (file.temporaryThreads ?? []).filter(
        (value) => !forgetTemporary(value),
      );
      if (remaining.length) file.temporaryThreads = remaining;
      else delete file.temporaryThreads;
      if (file.revision === Number.MAX_SAFE_INTEGER)
        throw new Error("Workspace Restore revision exhausted.");
      file.revision += 1;
      return storage.update(before, file, current)
        ? structuredClone(forgotten)
        : undefined;
    },
  };
}

export function createTelegramTopicTargetStore(
  options: TelegramTopicTargetStoreOptions,
): TelegramTopicTargetStore {
  if (options.consolidated && options.commitPersist)
    throw new Error("Workspace must select one publication backend.");
  const consolidated = options.consolidated
    ? { ...options.consolidated }
    : undefined;
  const commitPersist = options.commitPersist?.bind(options);
  const getNowMs = options.getNowMs ?? Date.now;
  const captureExternalReservedSlots = (purpose?: "allocation"): string[] | undefined => {
    try {
      const slots = options.getExternalReservedSlots?.(purpose === "allocation" ? options.assertAllocationCurrent : undefined) ?? [];
      if (
        !Array.isArray(slots) ||
        slots.some((slot) => typeof slot !== "string" || !/^[A-Z]$/u.test(slot))
      ) {
        return undefined;
      }
      return Array.from(new Set(slots));
    } catch {
      return undefined;
    }
  };
  let botState: TelegramBotStateSnapshot = { threadMode: "unknown" };
  let records = new Map<string, TelegramTopicTargetRecord>();
  let identities = new Map<string, TelegramThreadIdentityRecord>();
  let workspaceBindings = new Map<string, TelegramWorkspaceThreadBinding>();
  let workspaceRetirements: TelegramWorkspaceRetirementIntent[] = [];
  let retiredWorkspaceEvictions: RetiredWorkspaceEviction[] = [];
  const reconnectPublications = new Map<RetiredWorkspaceEviction, TelegramWorkspaceThreadBinding>();
  let workspaceRestore: TelegramWorkspaceRestoreSnapshot | undefined;
  let sessionReplacement: TelegramSessionReplacementIntent | undefined;
  let workspaceRetirementCommitInFlight = false;
  const hasWorkspaceRetirementConflict = (input: {
    bindingKey?: string;
    cwd?: TelegramWorkspacePath;
    target?: TelegramTarget;
  }): boolean =>
    (input.target !== undefined && isReleasedTarget(syncObservations, input.target)) ||
    workspaceRetirements.some(
      (intent) =>
        (input.bindingKey !== undefined &&
          intent.binding.bindingKey === input.bindingKey) ||
        (input.cwd !== undefined && intent.binding.cwd === input.cwd) ||
        (input.target !== undefined &&
          targetMatches(intent.binding.target, input.target)),
    );
  let workspaceClaims = new Map<string, TelegramWorkspaceClaim>();
  let reservations: TelegramThreadReservation[] = [];
  let pendingProvisions: TelegramThreadPendingProvision[] = [];
  let pendingCleanups: TelegramThreadCleanupIntent[] = [];
  /** External reservations, an in-flight retirement or a competing claim block moving a binding onto its slot. */
  const isWorkspaceTransitionSlotBlocked = (
    binding: Pick<TelegramWorkspaceThreadBinding, "bindingKey" | "slot">,
  ): boolean => {
    const slots = captureExternalReservedSlots();
    return (
      !slots ||
      slots.includes(binding.slot!) ||
      workspaceRetirementCommitInFlight ||
      Array.from(workspaceClaims.values()).some(
        (value) =>
          value.identity.bindingKey === binding.bindingKey ||
          value.identity.slot === binding.slot,
      )
    );
  };
  /** Current records, claims, reservations, provisions, cleanups or other retirements still holding a binding's Thread or slot. */
  const isWorkspaceBindingLocallyProtected = (
    binding: Pick<
      TelegramWorkspaceThreadBinding,
      "bindingKey" | "target" | "slot"
    >,
    nowMs: number,
    options: {
      isRetirementExcluded?: (
        intent: TelegramWorkspaceRetirementIntent,
        index: number,
      ) => boolean;
    } = {},
  ): boolean => {
    const slotMatches = (slot: string | undefined): boolean =>
      !!binding.slot && slot === binding.slot;
    const targetOrSlotMatches = (candidate: {
      target?: TelegramTarget;
      slot?: string;
    }): boolean =>
      (!!candidate.target && targetMatches(candidate.target, binding.target)) ||
      slotMatches(candidate.slot);
    return (
      Array.from(records.values()).some(
        (record) =>
          ThreadReconciler.isCurrentThreadRecord(record) &&
          targetOrSlotMatches(record),
      ) ||
      Array.from(workspaceClaims.values()).some(
        (claim) =>
          claim.identity.bindingKey === binding.bindingKey ||
          slotMatches(claim.identity.slot),
      ) ||
      reservations.some(
        (reservation) =>
          (reservation.expiresAtMs === undefined ||
            reservation.expiresAtMs > nowMs) &&
          targetOrSlotMatches(reservation),
      ) ||
      pendingProvisions.some(
        (provision) =>
          isPendingProvisionLiveOrTargeted(provision, nowMs) &&
          targetOrSlotMatches(provision),
      ) ||
      pendingCleanups.some(targetOrSlotMatches) ||
      workspaceRetirements.some(
        (intent, index) =>
          !options.isRetirementExcluded?.(intent, index) &&
          (intent.binding.bindingKey === binding.bindingKey ||
            targetOrSlotMatches(intent.binding)),
      )
    );
  };
  let syncObservations: TelegramTopicSyncObservation[] = [];
  let followerRecoveryHints = new Map<
    string,
    { slot?: string; threadName?: string }
  >();
  let loaded = false;
  let loadedPath: string | undefined;
  let loadedProfile: string | undefined, readScopeVersion = 0;
  let observedWorkspaceSemantic: Record<string, unknown> | undefined;
  let dirty = false;
  let mutationRevision = 0;
  let persistQueue: Promise<void> = Promise.resolve();
  let statusQueue: Promise<void> = Promise.resolve();
  let lastStatusSemantic: Record<string, unknown> | undefined;
  let lastStatusPath: string | undefined;
  let statusSnapshot: {
    runtime?: Record<string, unknown>;
    liveRoster?: Record<string, unknown>;
    diagnostics?: Record<string, unknown>;
  } = {};

  const rememberSlot = (slot: string | undefined, nowMs = getNowMs()) => {
    if (!slot || !/^[A-Z]$/.test(slot)) return;
    botState = { ...botState, lastSlot: slot, updatedAtMs: nowMs };
  };
  const rememberIdentity = (record: TelegramTopicTargetRecord) => {
    const profileKey = getRecordOwnerKey(record);
    if (!record.threadName && !record.slot) return;
    identities.set(profileKey, {
      profileKey,
      ...(record.threadName ? { threadName: record.threadName } : {}),
      ...(record.slot ? { slot: record.slot } : {}),
      updatedAtMs: record.updatedAtMs,
    });
  };
  const resolveWorkspaceKey = (cwd: TelegramWorkspacePath): string | undefined => {
    const known = [
      ...Array.from(workspaceBindings.values()),
      ...Array.from(workspaceClaims.values()).map((claim) => claim.identity),
    ];
    const existing = known.find((binding) => binding.cwd === cwd);
    if (existing) return existing.workspaceKey;
    const readable = createTelegramWorkspaceDirectoryKey(cwd);
    if (!readable) return undefined;
    const collision = known.some(
      (binding) => binding.workspaceKey === readable && binding.cwd !== cwd,
    );
    if (!collision) return readable;
    const digest = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
    const prefix = readable.endsWith("--") ? readable.slice(0, -2) : readable;
    return `${prefix.slice(0, TELEGRAM_WORKSPACE_KEY_MAX_LENGTH - digest.length - 3)}-${digest}--`;
  };
  const isWorkspaceTargetLive = (
    binding: TelegramWorkspaceThreadBinding,
  ): TelegramTopicTargetRecord | undefined =>
    Array.from(records.values()).find(
      (record) =>
        ThreadReconciler.isCurrentThreadRecord(record) &&
        targetMatches(record.target, binding.target),
    );
  const findLegacyWorkspaceMigrationRecord = (
    cwd: TelegramWorkspacePath,
    instanceId: string,
    previousInstanceId?: string,
  ): TelegramTopicTargetRecord | undefined => {
    const processIds = new Set(
      [instanceId, previousInstanceId].filter(
        (value): value is string => !!value,
      ),
    );
    return Array.from(records.values())
      .filter((record) => {
        const owner = getRecordOwner(record);
        const belongsToWorkspace =
          owner.kind === "leader"
            ? owner.cwd
              ? normalizeTelegramWorkspacePath(owner.cwd) === cwd
              : !!record.instanceId &&
                Array.from(processIds).some((processId) =>
                  isSameTelegramProcessInstance(record.instanceId, processId),
                )
            : owner.kind === "manual-follower" &&
              (processIds.has(owner.instanceId) ||
                (!!record.instanceId && processIds.has(record.instanceId)));
        if (!belongsToWorkspace) return false;
        const targetBinding = Array.from(workspaceBindings.values()).find(
          (binding) => targetMatches(binding.target, record.target),
        );
        return !targetBinding || targetBinding.cwd === cwd;
      })
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  };

  const getPath = () => {
    const path = typeof options.path === "function" ? options.path() : options.path;
    consolidated?.stateTransaction?.assertReady?.(path);
    return path;
  };
  /** The non-canonical projection sits beside canonical state (`state*.json` → `status*.json`). */
  const getStatusPath = (): string => {
    const statePath = getPath(),
      name = basename(statePath);
    return join(
      dirname(statePath),
      /^state/u.test(name)
        ? name.replace(/^state/u, "status")
        : `${name}.status`,
    );
  };
  const getTelegramProfile = () =>
    typeof options.telegramProfile === "function"
      ? options.telegramProfile()
      : options.telegramProfile;
  const scopeOwnerToActiveProfile = (
    owner: TelegramThreadOwner,
  ): TelegramThreadOwner => {
    const telegramProfile = getTelegramProfile();
    if (
      !telegramProfile ||
      owner.kind === "pending-topic" ||
      owner.kind === "legacy" ||
      owner.telegramProfile
    ) {
      return owner;
    }
    return { ...owner, telegramProfile };
  };
  const activeProfile = () => getTelegramProfile() ?? "default";
  let observedReadScope: { path: string; profile: string } | undefined;
  const observeReadScope = (path = getPath(), profile = activeProfile()) => {
    if (observedReadScope && (observedReadScope.path !== path || observedReadScope.profile !== profile)) readScopeVersion++;
    observedReadScope = { path, profile };
    return observedReadScope;
  };
  const scopeMatches = (path: string, profile: string) =>
    getPath() === path && activeProfile() === profile;
  const loadedScopeMatches = (path: string) =>
    loadedPath === path && (!consolidated || loadedProfile === activeProfile());
  const workspaceIO = consolidated
    ? createTelegramConsolidatedWorkspaceStorage({
        getPath,
        getProfile: getTelegramProfile,
        ...consolidated,
      })
    : undefined;
  const matchesPublishedFollower = (file: TelegramTopicTargetFile,
    expected: Parameters<TelegramTopicTargetStore["hasPublishedFollowerBinding"]>[0], requireJournalSource?: boolean) => {
    const { instanceId, profileKey, sessionId, cwd, target, slot } = expected;
    if (!instanceId || !profileKey || !sessionId || !cwd || target.threadId === undefined || !/^[A-Z]$/.test(slot))
      return false;
    const owners = file.threads.filter((row) =>
      row.instanceId === instanceId || row.profileKey === profileKey ||
      row.slot === slot || targetMatches(row.target, target),
    );
    const owner = owners[0];
    if (owners.length !== 1 || !owner || owner.status !== "active" ||
        owner.syncStatus === "deleted" || owner.owner?.kind !== "manual-follower" ||
        getTelegramThreadOwnerKey(owner.owner) !== profileKey || owner.instanceId !== instanceId ||
        owner.profileKey !== profileKey || owner.slot !== slot ||
        !targetMatches(owner.target, target))
      return false;
    const workspaceBindings = file.workspaceBindings ?? [];
    const bindings = workspaceBindings.filter((row) =>
      row.slot === slot || targetMatches(row.target, target),
    );
    const binding = bindings[0];
    const namesSource = (row: TelegramWorkspaceThreadBinding) => row.journalSources?.some(source =>
      source.sessionId === sessionId && source.recipientBindingKey === profileKey) === true;
    const name = expected.publishedName;
    // A queued prompt retains its original reply target across a same-session move.
    // Once cleanup expires, history alone is insufficient: require pre-move custody
    // under the same journal and refuse any conflicting claim to the unreserved target.
    if (expected.previousTurn) {
      const previous = expected.previousTurn;
      const moves = file.workspaceRestore?.liveRebindings?.filter(intent =>
        targetMatches(intent.request.binding.target, previous.target));
      const move = moves?.[0];
      let destination = move;
      if (move && !targetMatches(move.request.target, target)) {
        const lineage = file.workspaceRestore!.liveRebindings!.filter(row =>
          row.request.binding.bindingKey === move.request.binding.bindingKey);
        for (const next of lineage.slice(lineage.indexOf(move) + 1)) {
          if (!destination || !continuesQueuedMove(destination, next) || next.inputRelease !== "accepted" ||
              !isTelegramLiveRebindInputAuthorized(next) || next.oldTargetProtected ||
              (next.phase === "finished" && next.cleanup !== "not-issued") ||
              targetMatches(next.request.target, previous.target)) return false;
          destination = next;
        }
      }
      if (moves?.length !== 1 || !move || !move.inputRelease || !isTelegramLiveRebindInputAuthorized(move) ||
          (move.phase === "finished" && (move.cleanup !== "not-issued" || move.inputRelease !== "accepted" ||
            move.oldTargetProtected || !previous.queued || previous.queued.journalBindingKey !== move.request.source.journalBindingKey ||
            !Number.isSafeInteger(previous.queued.acquiredAtMs) || previous.queued.acquiredAtMs <= 0 ||
            previous.queued.acquiredAtMs > move.createdAtMs ||
            file.reservations?.some(row => targetMatches(row.target, previous.target)) ||
            file.pendingProvisions?.some(row => row.target && targetMatches(row.target, previous.target)) ||
            file.pendingCleanups?.some(row => targetMatches(row.target, previous.target)) ||
            file.workspaceRetirements?.some(row => targetMatches(row.binding.target, previous.target)) ||
            isReleasedTarget(file.syncObservations, previous.target) ||
            file.workspaceRestore?.temporaryThreads?.some(row => row.target && targetMatches(row.target, previous.target)))) ||
          move.recipient.kind !== "follower" || move.recipient.instanceId !== instanceId ||
          move.recipient.sessionId !== sessionId || move.recipient.generation !== previous.registrationGeneration ||
          move.operatorUserId !== target.chatId || previous.target.chatId !== target.chatId ||
          move.request.owner.instanceId !== instanceId || move.request.owner.profileKey !== profileKey ||
          move.request.binding.bindingKey !== binding?.bindingKey ||
          move.request.binding.slot !== slot || !destination || !targetMatches(destination.request.target, target) ||
          file.threads.some(row => targetMatches(row.target, previous.target)) ||
          workspaceBindings.some(row => targetMatches(row.target, previous.target))) return false;
    }
    if (name && (binding?.manualThreadName !== name.manual || owner.manualThreadName !== name.manual ||
        binding?.displayTitle !== name.title)) return false;
    return bindings.length === 1 && !!binding &&
      !workspaceBindings.some(row => row !== binding &&
        (row.bindingKey === binding.bindingKey || (requireJournalSource && namesSource(row)))) &&
      binding.cwd === cwd && binding.sessionId === sessionId &&
      (!requireJournalSource || namesSource(binding)) &&
      binding.slot === slot && targetMatches(binding.target, target) &&
      binding.inactiveSinceMs === undefined && binding.eviction === undefined &&
      !file.workspaceRetirements?.some(({ binding: retired }) =>
        retired.bindingKey === binding.bindingKey || retired.slot === slot ||
        targetMatches(retired.target, target),
      ) &&
      !file.retiredWorkspaceEvictions?.some((retired) =>
        retired.cwd === cwd && retired.sessionId === sessionId,
      );
  };
  const readPublishedWorkspace = () => {
    const path = getPath(), profile = activeProfile();
    // Bypass the read cache and any in-progress publication frame.
    const file = workspaceIO?.read();
    return file && scopeMatches(path, profile) ? file : undefined;
  };
  const readJournalWorkspace = (bindingProof = false) => {
    if (!workspaceIO) return bindingProof ? undefined : readWorkspaceReadOnlyProjection();
    const path = getPath(), profile = activeProfile();
    // Concurrent registration publishes State by rename. Retry only an interrupted
    // observation, never a decoded retirement, a missing section or a scope change.
    for (let attempt = 0; attempt < 3 && scopeMatches(path, profile); attempt++) {
      try { return readPublishedWorkspace(); }
      catch (error) {
        if (!(error instanceof TelegramRuntimeStateError) || !error.readCondition || error.readCondition === "initial-unlinked") throw error;
        // Binding proofs may reobserve only a proven same-device replacement.
        if (bindingProof && (attempt === 2 || !error.observedReplacement)) throw error;
      }
    }
    return undefined;
  };
  const matchesJournalSource = (a: TelegramWorkspaceJournalSource, b: TelegramWorkspaceJournalSource) =>
    a.sessionId === b.sessionId && a.recipientBindingKey === b.recipientBindingKey;
  const runtimeProjection = consolidated
    ? createTelegramRuntimeProjectionStore({
        getPath,
        getProfile: getTelegramProfile,
        captureAuthority: consolidated.captureAuthority,
        getNowMs,
        storage: {
          read({ path, profile }) {
            const root = readTelegramRuntimeState(path);
            return Object.hasOwn(root.profiles, profile)
              ? root.profiles[profile]?.runtime
              : undefined;
          },
          async publish(expectedScope, mutate, isCurrent) {
            let changed = false;
            await runTelegramRuntimeStatePhase(
              consolidated.stateTransaction ?? withTelegramRuntimeStateTransaction,
              expectedScope.path,
              stateLoan => {
                const outcome = consolidated.publishIfOwned(
                  "runtime",
                  current => {
                    const next = mutate(current);
                    return { value: next.value, result: next.changed };
                  },
                  { isCurrent, expectedScope, stateLoan },
                );
                changed = outcome.committed && outcome.result;
              },
              isCurrent,
            );
            return changed;
          },
        },
      })
    : undefined;
  let workspaceFrame: TelegramWorkspaceStorageFrame | undefined;
  let workspaceFreshReadDepth = 0;
  const readStoreSnapshot = (
    path: string,
    requirePrivate = true,
    asynchronous = false,
  ): unknown => {
    if (!workspaceIO)
      return readWorkspaceSnapshot(path, requirePrivate, asynchronous);
    if (path !== getPath())
      throw new Error("Workspace storage scope changed during observation.");
    if (workspaceFrame) {
      if (!scopeMatches(workspaceFrame.path, workspaceFrame.profile))
        throw new Error("Workspace transaction scope changed.");
      return workspaceFrame.value;
    }
    const value = workspaceIO.readRaw();
    return asynchronous ? Promise.resolve(value) : value;
  };
  const captureStoreTransaction = (path: string) => {
    if (workspaceFrame)
      throw new Error("Nested Workspace transaction is not allowed.");
    const profile = activeProfile(), publish = workspaceIO?.capturePublication();
    if (!publish || path !== getPath())
      throw new Error("Workspace publication authority changed.");
    return {
      isCurrent: () => scopeMatches(path, profile) && publish.isCurrent(),
      run<T>(operation: () => T, publication?: Parameters<TelegramWorkspaceStatePublication>[1]): T {
        if (workspaceFrame)
          throw new Error("Nested Workspace transaction is not allowed.");
        const outcome = publish((value) => {
          workspaceFrame = { path, profile, value };
          try {
            return { result: operation(), value: workspaceFrame.value };
          } finally {
            workspaceFrame = undefined;
          }
        }, { ...publication, transactionOptions: TELEGRAM_TRY_FILE_TRANSACTION });
        if (!outcome.committed)
          throw new Error("Workspace publication authority changed.");
        return outcome.result;
      },
    };
  };
  const withStoreTransaction = <T>(
    path: string,
    operation: () => T,
    publication?: Parameters<TelegramWorkspaceStatePublication>[1],
  ): T => workspaceIO
    ? captureStoreTransaction(path).run(operation, publication)
    : withTelegramFileTransaction(`${path}.transaction`, operation);
  const sampleWorkspaceObservation = <T>(path: string, profile: string, observe: () => T): T => {
    const inherited = workspaceFrame;
    if (inherited && !scopeMatches(inherited.path, inherited.profile))
      throw new Error("Workspace observation scope changed.");
    if (workspaceIO && !inherited) {
      const { raw, parsed } = workspaceIO.readValidated();
      workspaceFrame = { path, profile, value: raw, parsed };
    }
    try {
      const result = observe();
      if (result !== null && (typeof result === "object" || typeof result === "function") && "then" in result)
        throw new Error("Workspace observations must finish synchronously.");
      if (!scopeMatches(path, profile)) throw new Error("Workspace observation scope changed.");
      return result;
    } finally {
      if (!inherited) workspaceFrame = undefined;
    }
  };
  const observeWorkspaceSnapshot = <T>(observe: () => T, window?: TelegramCommandStateWindow, stateLoan?: TelegramRuntimeStateTransaction): T => {
    const path = getPath(), profile = activeProfile();
    const sample = () => sampleWorkspaceObservation(path, profile, observe);
    // Retain the original reader and its revision history; only physical observation is serialized.
    if (!workspaceIO || workspaceFrame) return sample();
    const transact = stateLoan ?? consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction;
    return window ? window.observe(transact, path, sample) : transact(path, sample, TELEGRAM_TRY_FILE_TRANSACTION);
  };
  const readWorkspaceReadOnlyOnce = (
    path: string,
  ): TelegramTopicTargetFile =>
    parseTopicTargetFile(
      readStoreSnapshot(path, false) ?? { version: 1, records: [] },
    );
  const readWorkspaceReadOnlyCached =
    createTelegramRuntimeStateReadCache<TelegramTopicTargetFile>(
      readWorkspaceReadOnlyOnce,
    );
  const readWorkspaceReadOnlyProjection = (): TelegramTopicTargetFile => {
    const path = getPath(),
      profile = activeProfile(),
      file =
        !workspaceIO || workspaceFrame || workspaceFreshReadDepth > 0
          ? readWorkspaceReadOnlyOnce(path)
          : readWorkspaceReadOnlyCached(path, profile);
    if (path !== getPath() || profile !== activeProfile())
      throw new Error("Workspace storage scope changed during observation.");
    return file;
  };
  const getRecoveryPath = (path: string) =>
    consolidated
      ? resolveTelegramWorkspaceProvisionRecoveryPath(
          path,
          activeProfile(),
          "consolidated",
        )
      : resolveTelegramWorkspaceProvisionRecoveryPath(path);
  const readProvisionRecoveries = (
    path: string,
    strict = false,
    recoveryPath = getRecoveryPath(path),
  ): TelegramProvisionRecoveryFile => {
    if (strict) {
      const value = readWorkspaceSnapshot(recoveryPath);
      if (value === undefined) return {};
      if (!restoreObject(value))
        throw new Error("Invalid Workspace provisioning recovery evidence.");
      return value as TelegramProvisionRecoveryFile;
    }
    if (!existsSync(recoveryPath)) return {};
    try {
      const value = JSON.parse(readFileSync(recoveryPath, "utf8")) as unknown;
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as TelegramProvisionRecoveryFile)
        : {};
    } catch {
      return {};
    }
  };
  const sameProvision = (a: TelegramThreadPendingProvision, b: TelegramThreadPendingProvision) =>
    a.id === b.id && a.instanceId === b.instanceId && a.profileKey === b.profileKey && a.owner === b.owner &&
    a.workspaceBindingKey === b.workspaceBindingKey && a.slot === b.slot && a.leaderEpoch === b.leaderEpoch &&
    a.startedAtMs === b.startedAtMs;
  const recoveredTarget = (recoveries: TelegramProvisionRecoveryFile, provision: TelegramThreadPendingProvision) => {
    if (!Object.hasOwn(recoveries, provision.id)) return undefined;
    const recovery = recoveries[provision.id];
    if (!restoreObject(recovery)) throw new Error("Invalid Workspace provisioning recovery evidence.");
    if (recovery.instanceId !== provision.instanceId || recovery.profileKey !== provision.profileKey ||
        recovery.leaderEpoch !== provision.leaderEpoch) return undefined;
    const target = recovery.target;
    if (!restoreObject(target) || typeof target.chatId !== "number" || !Number.isSafeInteger(target.chatId) ||
        !restoreInteger(target.threadId) || target.threadId === 0)
      throw new Error("Invalid Workspace provisioning recovery evidence.");
    const result = { chatId: target.chatId, threadId: target.threadId };
    if (provision.target && !targetMatches(provision.target, result))
      throw new Error("Conflicting Workspace provisioning target evidence.");
    return result;
  };
  const recoverProvisionTargets = (provisions: readonly TelegramThreadPendingProvision[], path: string,
    matched?: TelegramThreadPendingProvision[]) => {
    const recoveries = provisions.length ? readProvisionRecoveries(path, !!consolidated) : {};
    return provisions.map(provision => {
      const target = recoveredTarget(recoveries, provision);
      if (!target) return provision;
      matched?.push(provision);
      return { ...provision, target, status: "ambiguous" as const };
    });
  };
  const assertRestoreRecoveryProtection = (
    path: string,
    operations: readonly TelegramWorkspaceLiveRebindIntent[],
    provisions: readonly TelegramThreadPendingProvision[],
  ): void => {
    if (!operations.length) return;
    const recoveries = readProvisionRecoveries(path, true);
    for (const provision of provisions) {
      const target = recoveredTarget(recoveries, provision) ?? provision.target;
      if (
        operations.some(({ request }) =>
          conflictsWithWorkspaceRestoreProvision(request, {
            ...provision,
            target,
          }),
        )
      )
        throw new Error(
          "Protected Workspace Restore provisioning recovery conflict.",
        );
    }
  };
  const resetForPath = (path: string) => {
    observeReadScope(path);
    if (loadedScopeMatches(path)) return;
    botState = { threadMode: "unknown" };
    records = new Map();
    identities = new Map();
    workspaceBindings = new Map();
    workspaceRetirements = [];
    retiredWorkspaceEvictions = [];
    reconnectPublications.clear();
    workspaceRestore = undefined;
    sessionReplacement = undefined;
    workspaceRetirementCommitInFlight = false;
    workspaceClaims = new Map();
    reservations = [];
    pendingProvisions = [];
    pendingCleanups = [];
    syncObservations = [];
    followerRecoveryHints = new Map();
    statusSnapshot = {};
    loaded = false;
    dirty = false;
    loadedPath = path;
    loadedProfile = activeProfile();
    observedWorkspaceSemantic = undefined;
  };

  const observeWorkspaceRestore = (
    incoming: TelegramWorkspaceRestoreSnapshot | undefined,
  ): void => {
    if (!workspaceRestore) return;
    const reason: TelegramWorkspaceRestoreEvidenceRefusal | undefined =
      !incoming ? "missing-snapshot" :
      incoming.profileName !== workspaceRestore.profileName ? "profile-changed" :
      incoming.tokenSha256 !== workspaceRestore.tokenSha256 ? "token-changed" :
      incoming.revision < workspaceRestore.revision ? "revision-regressed" :
      incoming.revision === workspaceRestore.revision && !isDeepStrictEqual(incoming, workspaceRestore) ? "same-revision-conflict" : undefined;
    if (reason) throw new TelegramWorkspaceRestoreEvidenceError(reason, workspaceRestore.revision, incoming?.revision);
  };
  const sampleWorkspaceRestoreSnapshot = (
    path: string, ...[expected, observe]: Parameters<TelegramTopicTargetStore["withWorkspaceRestoreSnapshot"]>
  ) => {
    const file = parseTopicTargetFile(readStoreSnapshot(path, false));
    observeWorkspaceRestore(file.workspaceRestore);
    if (getPath() !== path || !matchesRetainedLiveRebind(file.workspaceRestore?.liveRebindings, expected))
      throw new Error("Workspace Restore observation changed.");
    assertWorkspaceRestoreBindingProtection(file);
    observe({ threads: file.threads, workspaceBindings: file.workspaceBindings });
  };
  const withRestoreRegistration = (
    candidate: Parameters<
      TelegramTopicTargetStore["assertWorkspaceRestoreRegistration"]
    >[0],
    publish?: () => void,
    assertPending?: () => void,
  ): void | Promise<void> => {
    const path = getPath();
    const { bindingKey, slot } = candidate, target = { ...candidate.target };
    const validate = () => {
      const file = parseTopicTargetFile(readStoreSnapshot(path, false));
      observeWorkspaceRestore(file.workspaceRestore);
      if (publish && bindingKey !== undefined) {
        const bindings = (file.workspaceBindings ?? []).filter(
          (binding) => binding.bindingKey === bindingKey,
        );
        if (
          bindings.length !== 1 ||
          bindings[0]?.slot !== slot ||
          !targetMatches(bindings[0].target, target)
        )
          throw new Error(
            "Workspace registration binding changed before publication.",
          );
      }
      publish?.();
    };
    if (!workspaceIO || !assertPending) return withStoreTransaction(path, validate);
    // Only the pending registration may wait for State entry. Publication itself
    // changes the registry incarnation, so its predecessor fence ends at entry.
    const captured = captureStoreTransaction(path);
    return runTelegramRuntimeStatePhase(consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction, path,
      stateLoan => captured.run(validate, { stateLoan }), () => {
        assertPending();
        if (!captured.isCurrent()) throw new Error("Workspace publication authority changed.");
        return true;
      });
  };
  const loadFromDisk = async (generation = consolidated?.getSessionGeneration?.()) => {
    if (generation !== consolidated?.getSessionGeneration?.())
      throw new Error("Workspace load scope changed.");
    const path = getPath(),
      profile = activeProfile();
    resetForPath(path);
    const revision = mutationRevision;
    // Serialize this original load with envelope publishers, without recovering guards or locking retained/frame reads.
    let rawFile: unknown;
    if (workspaceIO && !workspaceFrame) {
      const version = readScopeVersion;
      const shouldEnter = () => {
        if (generation !== consolidated?.getSessionGeneration?.() || !scopeMatches(path, profile) || version !== readScopeVersion)
          throw new Error("Workspace load scope changed.");
        return mutationRevision === revision;
      };
      await runTelegramRuntimeStatePhase(
        consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction,
        path,
        () => { rawFile = readStoreSnapshot(path, !!workspaceRestore); },
        shouldEnter,
        { recoverAbandoned: false },
      );
      if (!shouldEnter()) return;
    } else rawFile = await readStoreSnapshot(path, !!workspaceRestore, true);
    // A read begun before a local mutation cannot replace the newly admitted projection.
    if (
      mutationRevision !== revision ||
      getPath() !== path ||
      (consolidated && !scopeMatches(path, profile))
    )
      return;
    if (rawFile === undefined) {
      if (consolidated) observedWorkspaceSemantic = undefined;
      if (workspaceRestore?.revision)
        throw new TelegramWorkspaceRestoreEvidenceError("missing-snapshot", workspaceRestore.revision);
      botState = { threadMode: "unknown" };
      records = new Map();
      identities = new Map();
      workspaceBindings = new Map();
      workspaceRetirements = [];
      retiredWorkspaceEvictions = [];
      reconnectPublications.clear();
      workspaceRestore = undefined;
      sessionReplacement = undefined;
      workspaceRetirementCommitInFlight = false;
      reservations = [];
      pendingProvisions = [];
      pendingCleanups = [];
      syncObservations = [];
      followerRecoveryHints = new Map();
      loaded = true;
      return;
    }
    const file = parseTopicTargetFile(rawFile);
    const provisions = recoverProvisionTargets(file.pendingProvisions ?? [], path);
    observeWorkspaceRestore(file.workspaceRestore);
    if (consolidated) observedWorkspaceSemantic = getTelegramStateSemanticSnapshot(rawFile);
    try {
      followerRecoveryHints = parseFollowerRecoveryHints(
        consolidated
          ? runtimeProjection?.read()
          : JSON.parse(readFileSync(getStatusPath(), "utf8")),
      );
    } catch {
      followerRecoveryHints = new Map();
    }
    botState = file.bot;
    const scopedRecords = file.threads.map((record) =>
      cloneRecord({
        ...record,
        owner: scopeOwnerToActiveProfile(getRecordOwner(record)),
      }),
    );
    records = new Map(
      scopedRecords.map((record) => [getRecordOwnerKey(record), record]),
    );
    identities = new Map(
      (file.identities ?? []).map((identity) => {
        const owner = scopeOwnerToActiveProfile(
          getTelegramThreadOwnerFromProfileKey(identity.profileKey),
        );
        const profileKey = getTelegramThreadOwnerKey(owner);
        return [profileKey, cloneIdentityRecord({ ...identity, profileKey })];
      }),
    );
    workspaceBindings = indexWorkspaceBindings(file.workspaceBindings ?? []);
    workspaceRetirements = (file.workspaceRetirements ?? []).map(
      cloneWorkspaceRetirementIntent,
    );
    retiredWorkspaceEvictions = file.retiredWorkspaceEvictions ?? [];
    reconnectPublications.clear();
    workspaceRestore = structuredClone(file.workspaceRestore);
    sessionReplacement = file.sessionReplacement
      ? cloneSessionReplacementIntent(file.sessionReplacement)
      : undefined;
    for (const record of records.values()) rememberIdentity(record);
    const nowMs = getNowMs();
    reservations = (file.reservations ?? [])
      .filter(
        (reservation) =>
          reservation.expiresAtMs === undefined ||
          reservation.expiresAtMs > nowMs,
      )
      .map((reservation) => ({ ...reservation }));
    pendingProvisions = provisions
      .filter((provision) =>
        isPendingProvisionLiveOrTargeted(provision, nowMs),
      );
    pendingCleanups = (file.pendingCleanups ?? []).map((intent) => ({
      ...intent,
      target: { ...intent.target },
    }));
    syncObservations = (file.syncObservations ?? []).map((observation) => ({
      ...observation,
      target: { ...observation.target },
    }));
    loaded = true;
    dirty = false;
  };

  const markDirty = (): void => {
    if (consolidated && !loadedScopeMatches(getPath())) {
      if (loadedPath !== undefined)
        throw new Error(
          "Workspace projection must refresh after scope change.",
        );
      loadedPath = getPath();
      loadedProfile = activeProfile();
    }
    loaded = true;
    dirty = true;
    mutationRevision += 1;
  };

  const markWorkspaceBindingInactiveByTarget = (
    target: TelegramTarget,
    inactiveSinceMs = getNowMs(),
  ): boolean => {
    if (!Number.isFinite(inactiveSinceMs) || inactiveSinceMs < 0) return false;
    for (const [key, binding] of workspaceBindings) {
      if (
        !targetMatches(binding.target, target) ||
        binding.inactiveSinceMs !== undefined
      )
        continue;
      workspaceBindings.set(key, { ...binding, inactiveSinceMs });
      markDirty();
      return true;
    }
    return false;
  };

  const persistSnapshot: TelegramTopicTargetSnapshotPersist = (
    transition,
    isCurrentPublication,
    resetProvisions,
    reconnects,
  ) => {
    const submittedPath = getPath(),
      submittedProfile = activeProfile();
    const publishWorkspace = workspaceIO?.capturePublication();
    const persist = persistQueue.then(async () => {
      const path = getPath();
      if (
        workspaceIO &&
        (!publishWorkspace ||
          !scopeMatches(submittedPath, submittedProfile) ||
          (dirty && !loadedScopeMatches(path)))
      )
        return false;
      if (!loadedScopeMatches(path) && !dirty) resetForPath(path);
      if (options.canPersist && !options.canPersist()) {
        if (!transition) await loadFromDisk();
        return false;
      }
      if (isCurrentPublication?.() === false) return false;
      // Name transitions validate their captured projection at commit; do not refresh it away.
      if (!loaded || (!dirty && transition?.kind !== "manual-name" && transition?.kind !== "display-title"))
        await loadFromDisk();
      if (
        workspaceIO &&
        (!scopeMatches(submittedPath, submittedProfile) ||
          !loadedScopeMatches(path))
      )
        return false;
      if (transition && !transition.isCurrent()) return false;
      const nowMs = getNowMs();
      reservations = reservations.filter(
        (reservation) =>
          reservation.expiresAtMs === undefined ||
          reservation.expiresAtMs > nowMs,
      );
      pendingProvisions = pendingProvisions.filter((provision) =>
        isPendingProvisionLiveOrTargeted(provision, nowMs),
      );
      const currentRecords = Array.from(records.values())
        .filter(isPersistedThreadRecord)
        .map(cloneRecord);
      const manualNameMatches = (
        snapshot: Pick<
          TelegramTopicTargetFile,
          "threads" | "workspaceBindings"
        >,
      ) => {
        if (transition?.kind !== "manual-name") return true;
        const owners = snapshot.threads.filter((record) =>
          targetMatches(record.target, transition.target),
        );
        const bindings = (snapshot.workspaceBindings ?? []).filter((binding) =>
          targetMatches(binding.target, transition.target),
        );
        return (
          owners.length === 1 &&
          isDeepStrictEqual(normalizeRecord(owners[0]), transition.owner) &&
          isDeepStrictEqual(bindings, transition.bindings)
        );
      };
      const exactBindingMatches = (
        snapshot: Pick<
          TelegramTopicTargetFile,
          "workspaceBindings" | "workspaceRetirements"
        >,
      ) => {
        if (transition?.kind !== "meaningful-use" && transition?.kind !== "display-title") return true;
        const expected = transition.binding;
        const bindings = (snapshot.workspaceBindings ?? []).filter(
          (binding) =>
            getWorkspaceBindingMapKey(binding) ===
            getWorkspaceBindingMapKey(expected),
        );
        return (
          bindings.length === 1 &&
          isDeepStrictEqual(bindings[0], expected) &&
          !(snapshot.workspaceRetirements ?? []).some(
            (intent) =>
              intent.binding.bindingKey === expected.bindingKey ||
              intent.binding.cwd === expected.cwd ||
              targetMatches(intent.binding.target, expected.target),
          )
        );
      };
      if (
        transition?.kind === "meaningful-use" &&
        (!Number.isFinite(nowMs) ||
          nowMs < 0 ||
          (transition.admittedAtMs !== undefined &&
            (!Number.isSafeInteger(transition.admittedAtMs) ||
              transition.admittedAtMs < 0 ||
              transition.admittedAtMs > nowMs)))
      )
        return false;
      if (transition?.kind === "detach") {
        const owners = currentRecords.filter((record) =>
          targetMatches(record.target, transition.target),
        );
        if (
          owners.length !== 1 ||
          !isDeepStrictEqual(normalizeRecord(owners[0]), transition.owner)
        )
          return false;
        if (transition.eviction) {
          const bindings = Array.from(workspaceBindings.values()).filter(
            (binding) => targetMatches(binding.target, transition.target),
          );
          const binding = bindings[0];
          if (
            transition.owner.status !== "active" ||
            !transition.owner.instanceId ||
            bindings.length !== 1 ||
            !binding ||
            !binding.slot ||
            !/^[A-Z]$/.test(binding.slot) ||
            binding.slot !== transition.owner.slot ||
            hasWorkspaceRetirementConflict({
              bindingKey: binding.bindingKey,
              target: binding.target,
            }) ||
            (binding.eviction !== undefined && (
              binding.eviction.operationId !== transition.eviction.operationId ||
              !isDeepStrictEqual(binding.eviction.revokedWriter, transition.eviction.revokedWriter))) ||
            (transition.eviction.revokedWriter !== undefined && (
              transition.owner.owner?.kind !== "manual-follower" ||
              getTelegramThreadOwnerKey(transition.owner.owner) !== transition.eviction.revokedWriter.profileKey ||
              transition.owner.instanceId !== transition.eviction.revokedWriter.instanceId ||
              transition.owner.profileKey !== transition.eviction.revokedWriter.profileKey ||
              !revokedWriterMatchesBinding(transition.eviction.revokedWriter, binding)))
          )
            return false;
        }
      }
      if (
        !manualNameMatches({
          threads: currentRecords,
          workspaceBindings: Array.from(workspaceBindings.values()),
        }) ||
        !exactBindingMatches({
          workspaceBindings: Array.from(workspaceBindings.values()),
          workspaceRetirements,
        }) ||
        (transition?.kind === "manual-name" &&
          hasWorkspaceRetirementConflict({ target: transition.target }))
      )
        return false;
      if (
        transition?.kind === "meaningful-use" &&
        transition.admittedAtMs !== undefined &&
        transition.binding.lastMeaningfulUseAtMs !== undefined &&
        transition.admittedAtMs <= transition.binding.lastMeaningfulUseAtMs
      )
        return transition.isCurrent() && isCurrentPublication?.() !== false;
      if (transition?.kind === "live-rebind") {
        const { binding, owner, nextTarget } = transition;
        const request = transition.restore.liveRebindings?.at(-1)?.request;
        const slots = captureExternalReservedSlots();
        const sourceBindings = Array.from(workspaceBindings.values()).filter(
          (value) => targetMatches(value.target, binding.target),
        );
        const sourceOwners = currentRecords.filter((value) =>
          targetMatches(value.target, binding.target),
        );
        if (
          !request ||
          pendingWorkspaceRelocationRequests(workspaceRestore).some((value) =>
            workspaceRestoresConflict(value, request),
          ) ||
          !binding.sessionId ||
          !binding.slot ||
          !/^[A-Z]$/.test(binding.slot) ||
          binding.inactiveSinceMs !== undefined ||
          owner.status !== "active" ||
          !owner.instanceId ||
          owner.slot !== binding.slot ||
          !["leader", "manual-follower"].includes(owner.owner?.kind ?? "") ||
          (owner.owner?.kind === "leader" &&
            (owner.owner.cwd !== binding.cwd ||
              owner.owner.instanceId !== owner.instanceId)) ||
          !targetMatches(owner.target, binding.target) ||
          sourceBindings.length !== 1 ||
          !isDeepStrictEqual(sourceBindings[0], binding) ||
          sourceOwners.length !== 1 ||
          !isDeepStrictEqual(sourceOwners[0], owner) ||
          !slots ||
          slots.includes(binding.slot) ||
          workspaceRetirementCommitInFlight ||
          hasWorkspaceRetirementConflict(binding) ||
          hasWorkspaceRetirementConflict({ target: nextTarget }) ||
          Array.from(workspaceBindings.values()).some(
            (value) =>
              value.bindingKey !== binding.bindingKey &&
              (value.slot === binding.slot ||
                targetMatches(value.target, nextTarget)),
          ) ||
          currentRecords.some(
            (value) =>
              targetMatches(value.target, nextTarget) ||
              (!targetMatches(value.target, binding.target) &&
                value.slot === binding.slot),
          ) ||
          Array.from(workspaceClaims.values()).some(
            (value) =>
              value.identity.bindingKey === binding.bindingKey ||
              value.identity.slot === binding.slot,
          ) ||
          reservations.some(
            (value) =>
              value.slot === binding.slot ||
              targetMatches(value.target, binding.target) ||
              targetMatches(value.target, nextTarget),
          ) ||
          pendingProvisions.some(
            (value) =>
              value.workspaceBindingKey === binding.bindingKey ||
              value.instanceId === owner.instanceId ||
              value.profileKey === owner.profileKey ||
              value.slot === binding.slot ||
              (value.target &&
                (targetMatches(value.target, binding.target) ||
                  targetMatches(value.target, nextTarget))),
          ) ||
          pendingCleanups.some(
            (value) =>
              targetMatches(value.target, binding.target) ||
              targetMatches(value.target, nextTarget),
          ) ||
          syncObservations.some(
            (value) =>
              targetMatches(value.target, nextTarget) &&
              (value.syncStatus === "deleted" || value.syncStatus === "closed"),
          ) ||
          (sessionReplacement &&
            ((sessionReplacement.cwd === binding.cwd &&
              sessionReplacement.sourceSessionId === binding.sessionId) ||
              targetMatches(sessionReplacement.target, binding.target) ||
              targetMatches(sessionReplacement.target, nextTarget)))
        )
          return false;
      }
      if (transition?.kind !== "manual-name")
        records = new Map(
          currentRecords.map((record) => [
            getRecordOwnerKey(record),
            cloneRecord(record),
          ]),
        );
      const persistedRevision = mutationRevision;
      const expectedRestore = structuredClone(workspaceRestore);
      const assertRestoreEvidenceCurrent = (
        raw?: unknown,
        fromTransaction = false,
      ) => {
        if (isCurrentPublication?.() === false)
          throw new Error(
            "Telegram Workspace publication lost its exact frame or authority.",
          );
        const disk = parseTopicTargetFile(
          fromTransaction
            ? raw
            : readStoreSnapshot(
                path,
                transition?.kind === "live-rebind" || !!expectedRestore,
              ),
        );
        if (resetProvisions) {
          const recoveries = readProvisionRecoveries(path, true);
          if (mutationRevision !== persistedRevision || resetProvisions.some(expected =>
            expected.target || Object.hasOwn(recoveries, expected.id) ||
            !isDeepStrictEqual(disk.pendingProvisions?.find(value => value.id === expected.id), expected)))
            throw new Error("Telegram connection recovery provisioning evidence changed.");
        }
        if (!isDeepStrictEqual(disk.workspaceRestore, expectedRestore))
          throw new Error(
            "Workspace Restore evidence changed before publication.",
          );
        if (
          !manualNameMatches(disk) ||
          (transition?.kind === "manual-name" &&
            disk.workspaceRetirements?.some((intent) =>
              targetMatches(intent.binding.target, transition.target),
            ))
        )
          throw new Error(
            "Workspace manual-name candidate changed before publication.",
          );
        if (transition?.kind === "display-title" && !exactBindingMatches(disk))
          throw new Error("Workspace display binding changed before publication.");
        assertWorkspaceRestoreBindingProtection(disk);
        return disk;
      };
      const completedReconnects = new Set(
        Array.from(reconnects ?? []).flatMap(([eviction, binding]) =>
          workspaceBindings.get(getWorkspaceBindingMapKey(binding)) === binding ? [eviction] : [],
        ),
      );
      const remainingEvictions = retiredWorkspaceEvictions.filter(value => !completedReconnects.has(value));
      const acknowledgeReconnects = () => {
        if (!scopeMatches(submittedPath, submittedProfile)) return;
        retiredWorkspaceEvictions = retiredWorkspaceEvictions.filter(value => !completedReconnects.has(value));
      };
      const file = {
        version: 1,
        source: "snapshot",
        writtenAtMs: nowMs,
        bot: botState,
        ...(remainingEvictions.length ? { retiredWorkspaceEvictions: remainingEvictions } : {}),
        identities: Array.from(identities.values()).map(cloneIdentityRecord),
        workspaceBindings: Array.from(workspaceBindings.values()).map(
          cloneWorkspaceBinding,
        ),
        workspaceRetirements: workspaceRetirements.map(
          cloneWorkspaceRetirementIntent,
        ),
        ...(workspaceRestore
          ? { workspaceRestore: structuredClone(workspaceRestore) }
          : {}),
        ...(sessionReplacement
          ? {
              sessionReplacement:
                cloneSessionReplacementIntent(sessionReplacement),
            }
          : {}),
        reservations: reservations.map((reservation) => ({ ...reservation })),
        pendingProvisions: pendingProvisions.filter(provision => !resetProvisions?.some(expected => expected.id === provision.id)).map((provision) => ({
          ...provision,
          ...(provision.target ? { target: { ...provision.target } } : {}),
        })),
        pendingCleanups: pendingCleanups.map((intent) => ({
          ...intent,
          target: { ...intent.target },
        })),
        syncObservations: syncObservations.map((observation) => ({
          ...observation,
          target: { ...observation.target },
        })),
        threads: currentRecords.map((record) => {
          const { profileKey: _profileKey, ...serialized } = record;
          return serialized;
        }),
      };
      if (transition?.kind === "display-title" || transition?.kind === "meaningful-use") {
        const expected = transition.binding;
        const binding = file.workspaceBindings.find(
          (candidate) =>
            getWorkspaceBindingMapKey(candidate) ===
            getWorkspaceBindingMapKey(expected),
        );
        if (!binding || !isDeepStrictEqual(binding, expected)) return false;
        if (transition.kind === "display-title") {
          // Only the private candidate carries the ACK until publication succeeds.
          binding.displayTitle = transition.title;
        } else {
          binding.lastMeaningfulUseAtMs = Math.max(binding.lastMeaningfulUseAtMs ?? 0, transition.admittedAtMs ?? nowMs);
          binding.updatedAtMs = Math.max(binding.updatedAtMs, nowMs);
        }
      } else if (transition) {
        const record = file.threads.find((record) =>
          targetMatches(record.target, transition.target),
        );
        if (!record) return false;
        if (transition.kind === "detach") {
          const bindings = file.workspaceBindings.filter((binding) =>
            targetMatches(binding.target, record.target),
          );
          if (
            bindings.length !== 1 ||
            !/^[A-Z]$/.test(record.slot ?? "") ||
            bindings[0]!.slot !== record.slot ||
            (transition.expectedBindingKey !== undefined &&
              bindings[0]!.bindingKey !== transition.expectedBindingKey)
          )
            return false;
        }
        if (transition.kind === "live-rebind") {
          if (
            transition.restore.revision !==
              (workspaceRestore?.revision ?? 0) + 1 ||
            !isDeepStrictEqual(
              transition.restore.liveRebindings,
              liveRebindPublication(workspaceRestore?.liveRebindings ?? [], transition.restore,
                transition.restore.liveRebindings!.at(-1)!, transition.maxBytes),
            )
          )
            return false;
          file.workspaceRestore = structuredClone(transition.restore);
          parseWorkspaceRestore(file.workspaceRestore);
          if (
            Buffer.byteLength(JSON.stringify(file.workspaceRestore)) >
            transition.maxBytes
          )
            throw new Error("Workspace Restore byte capacity reached.");
          const binding = file.workspaceBindings.find(
            (value) => value.bindingKey === transition.binding.bindingKey,
          )!;
          binding.target = { ...transition.nextTarget };
          if (binding.eviction) delete binding.eviction.revokedWriter;
          binding.updatedAtMs = nowMs;
          delete binding.displayTitle;
          record.target = { ...transition.nextTarget };
          record.updatedAtMs = nowMs;
          record.rerouteConfirmedAtMs = nowMs;
          record.syncStatus = "unknown";
          record.lastReconcileAction = "workspace-live-rebind";
          delete record.lastError;
          delete record.lastSyncError;
          delete record.lastSyncObservedAtMs;
          delete record.lastSyncProbeAtMs;
        } else if (transition.kind === "manual-name") {
          if ("automaticTitle" in transition) delete record.manualThreadName;
          else record.manualThreadName = transition.threadName;
          record.updatedAtMs = nowMs;
          for (const binding of file.workspaceBindings) {
            if (!targetMatches(binding.target, transition.target)) continue;
            if ("automaticTitle" in transition) {
              delete binding.manualThreadName;
              binding.displayTitle = transition.automaticTitle;
            } else {
              const previousTitle =
                binding.displayTitle ??
                binding.manualThreadName ??
                binding.threadName;
              binding.manualThreadName = transition.threadName;
              binding.displayTitle = transition.updateDisplayTitle
                ? transition.threadName
                : previousTitle;
            }
            binding.updatedAtMs = nowMs;
          }
        } else {
          file.threads = file.threads.filter(
            (candidate) => candidate !== record,
          );
          for (const binding of file.workspaceBindings) {
            if (!targetMatches(binding.target, transition.target)) continue;
            // Preserve actual prior inactivity for cross-class elapsed ranking.
            if (binding.inactiveSinceMs === undefined)
              binding.inactiveSinceMs = nowMs;
            if (transition.kind === "detach" && transition.lastActivityMs !== undefined) {
              const signal = transition.lastActivityMs;
              if (!Number.isSafeInteger(signal) || signal < 0 || signal > nowMs) return false;
              binding.lastMeaningfulUseAtMs = Math.max(binding.lastMeaningfulUseAtMs ?? 0, signal);
              binding.updatedAtMs = nowMs;
            }
            if (transition.kind === "detach" && transition.eviction) {
              if (
                binding.eviction !== undefined &&
                binding.eviction.operationId !==
                  transition.eviction.operationId
              )
                return false;
              if (binding.eviction === undefined) {
                binding.eviction = {
                  ...transition.eviction,
                  requestedAtMs: nowMs,
                };
                binding.updatedAtMs = nowMs;
              }
            }
          }
          if (transition.kind === "invalidate") {
            file.syncObservations = file.syncObservations.filter(
              (observation) =>
                !targetMatches(observation.target, record.target),
            );
            file.syncObservations.push({
              target: { ...record.target },
              syncStatus: "deleted",
              observedAtMs: nowMs,
              ...(record.instanceId ? { instanceId: record.instanceId } : {}),
              ...(record.slot ? { slot: record.slot } : {}),
              lastSyncError: transition.lastSyncError,
              lastReconcileAction: "mark-stale",
            });
          }
        }
      }
      if (file.syncObservations.some(entry => entry.lastReconcileAction === PRESSURE_RELEASE &&
          (file.workspaceBindings.some(binding => targetMatches(binding.target, entry.target)) ||
           file.threads.some(record => targetMatches(record.target, entry.target)))))
        throw new Error("Retired Workspace Thread cannot regain a binding.");
      assertWorkspaceRestoreBindingProtection(file);
      if (publishWorkspace) {
        let wire = JSON.parse(JSON.stringify(file));
        const baseline = observedWorkspaceSemantic;
        const version = readScopeVersion;
        const currentFrame = () => version === readScopeVersion && mutationRevision === persistedRevision &&
          observedWorkspaceSemantic === baseline && scopeMatches(submittedPath, submittedProfile);
        const publish = (stateLoan: TelegramRuntimeStateTransaction) => publishWorkspace(
          (current) => {
            if (
              !scopeMatches(submittedPath, submittedProfile) ||
              mutationRevision !== persistedRevision ||
              transition?.isCurrent() === false ||
              isCurrentPublication?.() === false
            )
              return { value: current, result: false };
            const semanticCurrent = getTelegramStateSemanticSnapshot(current);
            if (!isDeepStrictEqual(semanticCurrent, baseline)) {
              // Only an isolated acknowledged title may cross an unrelated binding
              // write. Compare both deltas under this one State loan, never retry a CAS.
              const before = baseline?.workspaceBindings;
              const latest = semanticCurrent?.workspaceBindings;
              if (transition?.kind !== "display-title" || !Array.isArray(before) || !Array.isArray(latest) ||
                  !isDeepStrictEqual({ ...semanticCurrent, workspaceBindings: before }, baseline))
                throw new Error("Workspace canonical snapshot changed before publication.");
              const expected = transition.binding;
              const key = getWorkspaceBindingMapKey(expected);
              const overlaps = (row: TelegramWorkspaceThreadBinding) => row.bindingKey === expected.bindingKey ||
                getWorkspaceBindingMapKey(row) === key ||
                targetMatches(row.target, expected.target) || (!!expected.slot && row.slot === expected.slot);
              const project = (rows: TelegramWorkspaceThreadBinding[]) => rows.map(row =>
                row.bindingKey === expected.bindingKey ? { ...row, displayTitle: transition.title } : row);
              if (!isDeepStrictEqual(before.filter(overlaps), [expected]) ||
                  !isDeepStrictEqual(latest.filter(overlaps), [expected]) ||
                  new Set(latest.map(getWorkspaceBindingMapKey)).size !== latest.length ||
                  !isDeepStrictEqual(getTelegramStateSemanticSnapshot(wire), { ...baseline, workspaceBindings: project(before) }))
                throw new Error("Workspace display binding changed before publication.");
              file.workspaceBindings = project(latest);
              wire = { ...semanticCurrent, writtenAtMs: nowMs, workspaceBindings: file.workspaceBindings };
            }
            // A late whole-Workspace replacement cannot erase a concurrent canonical mutation.
            if (
              workspaceRestore &&
              !isDeepStrictEqual(
                parseTopicTargetFile(current).workspaceRestore,
                expectedRestore,
              )
            )
              throw new Error(
                "Workspace Restore evidence changed before publication.",
              );
            const previous = assertRestoreEvidenceCurrent(current, true).pendingProvisions;
            // A former leader can record a create result without changing the State baseline.
            if (previous?.length && !resetProvisions) {
              const evidence = readProvisionRecoveries(path, true);
              for (const prior of previous) {
                const target = recoveredTarget(evidence, prior);
                if (!target) continue;
                const next = file.pendingProvisions.find(entry => entry.id === prior.id);
                if (next) {
                  if (!sameProvision(prior, next)) throw new Error("Conflicting Workspace provisioning identity.");
                  recoveredTarget(evidence, next);
                } else if (!file.threads.some(record => targetMatches(record.target, target)) &&
                    !file.syncObservations.some(entry => entry.syncStatus === "deleted" && targetMatches(entry.target, target))) {
                  throw new Error("Workspace provisioning evidence changed before removal.");
                }
              }
            }
            if (transition?.kind === "live-rebind") {
              if (isWorkspaceTransitionSlotBlocked(transition.binding))
                return { value: current, result: false };
            }
            const unchanged =
              !transition &&
              isDeepStrictEqual(
                semanticCurrent,
                getTelegramStateSemanticSnapshot(wire),
              );
            return { value: unchanged ? current : wire, result: true };
          },
          {
            stateLoan,
            isCurrent: () =>
              currentFrame() &&
              (transition?.isCurrent() ?? true) &&
              (isCurrentPublication?.() ?? true),
            onPublicationBoundary:
              transition?.kind === "live-rebind"
                ? (boundary) => {
                    if (boundary !== "before-write")
                      transition.onPublicationBoundary?.(boundary);
                  }
                : undefined,
          },
        );
        let outcome: TelegramOwnedStatePublicationResult<boolean> | undefined;
        const waiting = runTelegramRuntimeStatePhase(
          consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction, path,
          loan => { outcome = publish(loan); }, () => currentFrame() && publishWorkspace.isCurrent(),
        );
        if (waiting) {
          await waiting;
          if (!publishWorkspace.isCurrent() || transition?.isCurrent() === false) return false;
        }
        if (!outcome?.committed || !outcome.result || !currentFrame() || isCurrentPublication?.() === false)
          return false;
        loadedPath = path;
        loadedProfile = submittedProfile;
        loaded = true;
        observedWorkspaceSemantic = getTelegramStateSemanticSnapshot(wire);
        acknowledgeReconnects();
        if (resetProvisions) { pendingProvisions = file.pendingProvisions; mutationRevision += 1; }
        if (transition) {
          records = new Map(
            file.threads.map((record) => {
              const normalized = normalizeRecord(record)!;
              return [getRecordOwnerKey(normalized), cloneRecord(normalized)];
            }),
          );
          workspaceRestore = structuredClone(file.workspaceRestore);
          syncObservations = file.syncObservations;
          workspaceBindings = indexWorkspaceBindings(file.workspaceBindings);
          mutationRevision += 1;
        }
        dirty = false;
        return (
          (transition?.kind !== "manual-name" &&
            transition?.kind !== "meaningful-use") ||
          transition.isCurrent()
        );
      }
      let persistedSemanticSnapshot: Record<string, unknown> | undefined;
      try {
        persistedSemanticSnapshot = getTelegramStateSemanticSnapshot(
          await readStoreSnapshot(path, !!workspaceRestore, true),
        );
      } catch {
        /* Final Restore validation fences missing or unverifiable snapshots before publication. */
      }
      // Normalize optional fields to wire JSON; object key order is not a state change.
      if (
        !transition &&
        isDeepStrictEqual(
          persistedSemanticSnapshot,
          getTelegramStateSemanticSnapshot(JSON.parse(JSON.stringify(file))),
        ) &&
        mutationRevision === persistedRevision
      ) {
        if (isCurrentPublication?.() === false) return false;
        loadedPath = path;
        loaded = true;
        acknowledgeReconnects();
        dirty = false;
        return true;
      }
      const serialized = `${JSON.stringify(file, null, 2)}\n`;
      if (
        file.workspaceRestore &&
        Buffer.byteLength(serialized) > WORKSPACE_SNAPSHOT_MAX_BYTES
      )
        throw new Error("Workspace snapshot byte capacity reached.");
      await mkdir(dirname(path), { recursive: true });
      const tempPath = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
      await writeFile(tempPath, serialized, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await chmod(tempPath, 0o600);
      try {
        if (isCurrentPublication?.() === false) {
          await unlink(tempPath).catch(() => undefined);
          return false;
        }
        if (transition) {
          if (transition.kind === "live-rebind")
            transition.onPublicationBoundary?.("after-write-before-rename");
          let applied = false;
          const commit = () => {
            if (!transition.isCurrent() || isCurrentPublication?.() === false)
              return;
            if (transition.kind === "live-rebind") {
              // Transient claims and external fences do not advance snapshot revisions.
              if (isWorkspaceTransitionSlotBlocked(transition.binding)) return;
            }
            if (getPath() !== path || mutationRevision !== persistedRevision)
              return;
            // All publishers fence the same retained operation, including after its terminal removal.
            assertRestoreEvidenceCurrent();
            if (
              !transition.isCurrent() ||
              getPath() !== path ||
              mutationRevision !== persistedRevision
            )
              return;
            replaceTelegramWorkspaceFile(tempPath, path);
            loadedPath = path;
            if (transition.kind === "live-rebind") {
              const relocated = file.threads.find((record) =>
                targetMatches(record.target, transition.nextTarget),
              )!;
              records.set(getRecordOwnerKey(transition.owner), {
                ...relocated,
                profileKey: transition.owner.profileKey,
              });
            } else if (transition.kind === "manual-name") {
              const renamed = normalizeRecord(
                file.threads.find((record) =>
                  targetMatches(record.target, transition.target),
                ),
              )!;
              records.set(getRecordOwnerKey(renamed), cloneRecord(renamed));
            } else if (transition.kind !== "meaningful-use" && transition.kind !== "display-title") {
              records = new Map(
                Array.from(records).filter(
                  ([, record]) =>
                    !targetMatches(record.target, transition.target),
                ),
              );
            }
            workspaceRestore = structuredClone(file.workspaceRestore);
            syncObservations = file.syncObservations;
            workspaceBindings = indexWorkspaceBindings(file.workspaceBindings);
            mutationRevision += 1;
            dirty = false;
            applied = true;
            if (transition.kind === "live-rebind")
              transition.onPublicationBoundary?.("after-rename");
          };
          withTelegramFileTransaction(`${path}.transaction`, () => {
            if (commitPersist) commitPersist(commit);
            else if (!options.canPersist || options.canPersist()) commit();
          });
          if (!applied) await unlink(tempPath).catch(() => undefined);
          return (
            applied &&
            ((transition.kind !== "manual-name" &&
              transition.kind !== "meaningful-use") ||
              transition.isCurrent())
          );
        }
        if (commitPersist) {
          const committed = withTelegramFileTransaction(
            `${path}.transaction`,
            () =>
              commitPersist(() => {
                assertRestoreEvidenceCurrent();
                if (isCurrentPublication?.() === false)
                  throw new Error(
                    "Telegram Workspace publication lost caller authority.",
                  );
                replaceTelegramWorkspaceFile(tempPath, path);
                chmodSync(path, 0o600);
              }),
          );
          if (!committed) {
            await loadFromDisk();
            throw new Error(
              "Telegram thread snapshot lost exact transport ownership before commit.",
            );
          }
        } else {
          withTelegramFileTransaction(`${path}.transaction`, () => {
            assertRestoreEvidenceCurrent();
            if (isCurrentPublication?.() === false)
              throw new Error(
                "Telegram Workspace publication lost caller authority.",
              );
            replaceTelegramWorkspaceFile(tempPath, path);
            chmodSync(path, 0o600);
          });
        }
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      if (isCurrentPublication?.() === false) return false;
      loadedPath = path;
      loaded = true;
      if (resetProvisions) {
        if (mutationRevision !== persistedRevision) return false;
        pendingProvisions = file.pendingProvisions;
      }
      acknowledgeReconnects();
      if (mutationRevision === persistedRevision) dirty = false;
      return true;
    });
    persistQueue = persist.then(
      () => undefined,
      () => undefined,
    );
    return persist;
  };

  const captureWorkspaceThreadNameObservation = (
    binding: TelegramWorkspaceThreadBinding,
    owner: TelegramTopicTargetRecord,
  ) => {
    const path = getPath(),
      profile = activeProfile();
    const expectedBinding = structuredClone(binding),
      expectedOwner = structuredClone(owner);
    const bindingIdentity = (value: TelegramWorkspaceThreadBinding) => ({
      cwd: value.cwd,
      workspaceKey: value.workspaceKey,
      sessionId: value.sessionId,
      sessionKey: value.sessionKey,
      instanceSlot: value.instanceSlot,
      bindingKey: value.bindingKey,
      target: value.target,
      slot: value.slot,
      inactiveSinceMs: value.inactiveSinceMs,
    });
    const ownerIdentity = (value: TelegramTopicTargetRecord) => ({
      owner: value.owner,
      profileKey: value.profileKey,
      instanceId: value.instanceId,
      target: value.target,
      slot: value.slot,
      status: value.status,
      createdAtMs: value.createdAtMs,
    });
    const valid =
      !!expectedBinding.sessionId &&
      !!expectedBinding.slot &&
      /^[A-Z]$/u.test(expectedBinding.slot) &&
      expectedBinding.inactiveSinceMs === undefined &&
      expectedOwner.status === "active" &&
      !!expectedOwner.instanceId &&
      expectedOwner.owner?.kind === "leader" &&
      expectedOwner.owner.instanceId === expectedOwner.instanceId &&
      expectedOwner.owner.cwd === expectedBinding.cwd &&
      expectedOwner.slot === expectedBinding.slot &&
      targetMatches(expectedOwner.target, expectedBinding.target);
    const matches = (
      snapshot: Pick<
        TelegramTopicTargetFile,
        "threads" | "workspaceBindings" | "workspaceRetirements"
      >,
      result?:
        { kind: "manual"; name: string } | { kind: "automatic"; title: string },
    ) => {
      const bindings = (snapshot.workspaceBindings ?? []).filter(
        (value) =>
          value.bindingKey === expectedBinding.bindingKey ||
          value.slot === expectedBinding.slot ||
          targetMatches(value.target, expectedBinding.target),
      );
      const owners = snapshot.threads.filter(
        (value) =>
          value.instanceId === expectedOwner.instanceId ||
          value.slot === expectedBinding.slot ||
          targetMatches(value.target, expectedBinding.target),
      );
      return (
        bindings.length === 1 &&
        owners.length === 1 &&
        isDeepStrictEqual(
          bindingIdentity(bindings[0]!),
          bindingIdentity(expectedBinding),
        ) &&
        isDeepStrictEqual(
          ownerIdentity(owners[0]!),
          ownerIdentity(expectedOwner),
        ) &&
        (!result ||
          (result.kind === "manual"
            ? bindings[0]!.manualThreadName === result.name &&
              owners[0]!.manualThreadName === result.name
            : bindings[0]!.manualThreadName === undefined &&
              owners[0]!.manualThreadName === undefined &&
              bindings[0]!.displayTitle === result.title)) &&
        owners[0]!.syncStatus !== "closed" &&
        owners[0]!.syncStatus !== "deleted" &&
        !(snapshot.workspaceRetirements ?? []).some(
          (value) =>
            value.binding.bindingKey === expectedBinding.bindingKey ||
            value.binding.slot === expectedBinding.slot ||
            targetMatches(value.binding.target, expectedBinding.target),
        )
      );
    };
    return (
      result?:
        { kind: "manual"; name: string } | { kind: "automatic"; title: string },
    ) => {
      try {
        if (
          (result?.kind === "automatic" &&
            (!result.title ||
              normalizeTelegramTopicTargetThreadName(result.title) !==
                result.title)) ||
          !valid ||
          !scopeMatches(path, profile) ||
          !loadedScopeMatches(path) ||
          !loaded ||
          !matches(
            {
              threads: Array.from(records.values()),
              workspaceBindings: Array.from(workspaceBindings.values()),
              workspaceRetirements,
            },
            result,
          )
        )
          return false;
        // This is also called inside publication guards: read the existing frame without acquiring a nested transaction.
        const file = parseTelegramWorkspaceStateSection(
          readStoreSnapshot(path),
          profile,
        );
        return !!file && scopeMatches(path, profile) && matches(file, result);
      } catch {
        return false;
      }
    };
  };

  /**
   * Re-keys one retained Thread binding from a retired session to its successor at the same slot and target,
   * so the tab keeps a single owner. Fails without mutation when the source binding or slot identity is absent.
   */
  const rekeyWorkspaceBindingForSession = (
    cwd: TelegramWorkspacePath,
    sourceSessionId: string,
    sessionId: string,
    target: TelegramTarget,
  ): boolean => {
    if (retiredWorkspaceEvictions.some(value => value.cwd === cwd &&
      (value.sessionId === sourceSessionId || value.sessionId === sessionId))) return false;
    const sourceEntry = Array.from(workspaceBindings.entries()).find(
      ([, binding]) =>
        binding.cwd === cwd &&
        binding.sessionId === sourceSessionId &&
        targetMatches(binding.target, target),
    );
    if (!sourceEntry) return false;
    const [sourceKey, sourceBinding] = sourceEntry;
    const slotOrdinal = TELEGRAM_WORKSPACE_SLOTS.indexOf(sourceBinding.instanceSlot);
    if (sourceBinding.instanceSlot.length !== 1 || slotOrdinal < 0) return false;
    const replacementIdentity = createTelegramWorkspaceBindingIdentityWithKey(
      cwd, sourceBinding.workspaceKey, slotOrdinal, sessionId,
    );
    if (!replacementIdentity) return false;
    const destinationKey = getWorkspaceBindingMapKey(replacementIdentity);
    // A successor which already has its own tab is not an adoption destination.
    for (const binding of workspaceBindings.values()) {
      if (binding.cwd === cwd && binding.sessionId === sessionId) return false;
    }
    workspaceBindings.delete(sourceKey);
    const successor = cloneWorkspaceBinding(sourceBinding);
    if (successor.eviction) delete successor.eviction.revokedWriter;
    workspaceBindings.set(destinationKey, {
      ...successor,
      ...replacementIdentity,
      updatedAtMs: getNowMs(),
    });
    markDirty();
    return true;
  };
  const workspaceRestoreViewHost: TelegramWorkspaceRestoreViewHost = {
    getPath,
    activeProfile,
    consolidated,
    scopeMatches,
    options,
    readStoreSnapshot,
    loadedScopeMatches,
    observeWorkspaceRestore,
    get workspaceBindings() {
      return workspaceBindings;
    },
    get records() {
      return records;
    },
    get reservations() {
      return reservations;
    },
    get pendingCleanups() {
      return pendingCleanups;
    },
    get pendingProvisions() {
      return pendingProvisions;
    },
    get workspaceRetirements() {
      return workspaceRetirements;
    },
    get workspaceClaims() {
      return workspaceClaims;
    },
    persistSnapshot,
    workspaceIO,
    withStoreTransaction,
    assertRestoreRecoveryProtection,
    get workspaceFrame() {
      return workspaceFrame;
    },
    get loadedPath() {
      return loadedPath;
    },
    get workspaceRestore() {
      return workspaceRestore;
    },
    set workspaceRestore(value) {
      workspaceRestore = value;
    },
    get mutationRevision() {
      return mutationRevision;
    },
    set mutationRevision(value) {
      mutationRevision = value;
    },
    commitPersist,
    get observedWorkspaceSemantic() {
      return observedWorkspaceSemantic;
    },
    set observedWorkspaceSemantic(value) {
      observedWorkspaceSemantic = value;
    },
  };
  const captureReadScope: TelegramTopicTargetStore["captureReadScope"] = expected => {
    const pathPort = options.path, profilePort = options.telegramProfile;
    const { path, profile } = observeReadScope(), version = readScopeVersion;
    let lost = !!expected && (expected.path !== path || expected.profile !== profile), checking = false;
    const current = () => {
      if (lost || checking) { lost = true; return false; }
      checking = true;
      try {
        const observed = observeReadScope();
        if (options.path !== pathPort || options.telegramProfile !== profilePort || observed.path !== path || observed.profile !== profile ||
          readScopeVersion !== version) lost = true;
      } catch { lost = true; }
      finally { checking = false; }
      return !lost;
    };
    current();
    return current;
  };
  return {
    captureReadScope,
    async load() {
      if (workspaceIO && dirty && !loadedScopeMatches(getPath()))
        throw new Error(
          "Workspace projection must refresh after scope change.",
        );
      if (dirty) {
        // A late create result changes only the sidecar. Never refresh away local edits
        // or import that evidence into a projection superseded on disk.
        if (workspaceIO && pendingProvisions.length) {
          const matched: TelegramThreadPendingProvision[] = [];
          const recovered = recoverProvisionTargets(pendingProvisions, getPath(), matched);
          // Matching target bytes alone do not prove the slot or binding still belongs to this operation.
          if (matched.length) {
            observeWorkspaceSnapshot(() => {
              if (!isDeepStrictEqual(getTelegramStateSemanticSnapshot(workspaceFrame?.value), observedWorkspaceSemantic))
                throw new Error("Workspace canonical snapshot changed before provisioning recovery.");
              const canonical = parseTopicTargetFile(workspaceFrame?.value).pendingProvisions;
              if (matched.some(entry => !canonical?.some(prior => sameProvision(prior, entry))))
                throw new Error("Conflicting Workspace provisioning identity.");
            });
            if (!isDeepStrictEqual(recovered, pendingProvisions)) {
              pendingProvisions = recovered;
              markDirty();
            }
          }
        }
        return;
      }
      await loadFromDisk();
    },
    async refresh() {
      const generation = consolidated?.getSessionGeneration?.();
      const scope = workspaceIO && observeReadScope(), version = readScopeVersion;
      const refresh = persistQueue.then(() => {
        if (scope && (version !== readScopeVersion || !scopeMatches(scope.path, scope.profile)))
          throw new Error("Workspace refresh scope changed.");
        return loadFromDisk(generation);
      });
      persistQueue = refresh.catch(() => undefined);
      return refresh;
    },
    observeWorkspaceSnapshot,
    observeBoundedWorkspaceSnapshot(observe, isCurrent) {
      const path = getPath(), profile = activeProfile();
      const scopeCurrent = captureReadScope({ path, profile });
      const current = () => scopeCurrent() && isCurrent() && scopeCurrent();
      if (!current()) return;
      const sample = () => sampleWorkspaceObservation(path, profile, observe);
      const waiting = !workspaceIO || workspaceFrame ? sample() : runTelegramRuntimeStatePhase(
        consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction,
        path, sample, current, { recoverAbandoned: false },
      );
      const finish = () => {
        if (!scopeCurrent()) throw new Error("Workspace observation scope changed.");
      };
      return waiting ? waiting.then(finish) : finish();
    },
    async persist(isCurrent) {
      // A refused reconnect publication must not clear eviction on a later unrelated write.
      const reconnects = new Map(reconnectPublications);
      reconnectPublications.clear();
      const committed = await persistSnapshot(undefined, isCurrent, undefined, reconnects);
      if ((workspaceIO || isCurrent) && (!committed || isCurrent?.() === false))
        throw new Error(
          "Workspace snapshot lost captured publication authority.",
        );
    },
    async commitWorkspaceDisplayTitle(expected, title, isCurrent) {
      if (!title.trim() || title.length > 128 || !isCurrent() || hasWorkspaceRetirementConflict(expected)) return false;
      const binding = cloneWorkspaceBinding(expected);
      return persistSnapshot({ kind: "display-title", binding, target: binding.target, title, isCurrent });
    },
    async recordWorkspaceBindingMeaningfulUse(expected, isCurrent, admittedAtMs) {
      const normalized = normalizeWorkspaceBindingRecord(expected);
      if (
        !normalized ||
        !isDeepStrictEqual(normalized, expected) ||
        normalized.inactiveSinceMs !== undefined ||
        normalized.eviction !== undefined
      )
        return false;
      const expectedBinding = cloneWorkspaceBinding(normalized);
      const path = getPath(),
        profile = activeProfile();
      const current = () =>
        scopeMatches(path, profile) &&
        isCurrent() &&
        !hasWorkspaceRetirementConflict(expectedBinding);
      if (!current()) return false;
      const published = await persistSnapshot({
        kind: "meaningful-use",
        binding: expectedBinding,
        admittedAtMs,
        target: { ...expectedBinding.target },
        isCurrent: current,
      });
      return published && current();
    },
    invalidateTarget(target, isCurrent, lastSyncError) {
      return persistSnapshot({
        kind: "invalidate",
        target,
        isCurrent,
        lastSyncError,
      });
    },
    detachTargetOwner(expected, isCurrent, options) {
      const owner = normalizeRecord(expected);
      if (!owner) return Promise.resolve(false);
      let eviction: TelegramWorkspaceOwnerDetachOptions["eviction"];
      if (options?.eviction !== undefined) {
        const operationId = options.eviction?.operationId;
        if (
          typeof operationId !== "string" ||
          !operationId ||
          operationId.length > 512 ||
          operationId.trim() !== operationId
        )
          return Promise.resolve(false);
        const value = options.eviction.revokedWriter;
        const revokedWriter = normalizeWorkspaceRevokedWriter(value);
        if (value !== undefined && !revokedWriter) return Promise.resolve(false);
        eviction = { operationId, ...(revokedWriter ? { revokedWriter } : {}) };
      }
      return persistSnapshot({
        kind: "detach",
        owner,
        target: owner.target,
        isCurrent,
        expectedBindingKey: options?.expectedBindingKey,
        lastActivityMs: options?.lastActivityMs,
        ...(eviction ? { eviction } : {}),
      });
    },
    assertWorkspaceRestoreRegistration(candidate, assertPending) {
      return withRestoreRegistration(candidate, undefined, assertPending);
    },
    commitWorkspaceRestoreRegistration: withRestoreRegistration,
    listTemporaryThreadTargets() {
      const file = readWorkspaceReadOnlyProjection();
      return (file.workspaceRestore?.temporaryThreads ?? []).flatMap((entry) =>
        entry.target ? [{ ...entry.target }] : [],
      );
    },
    withWorkspaceRestoreSnapshot(expected, observe) {
      const path = getPath();
      withStoreTransaction(path, () => sampleWorkspaceRestoreSnapshot(path, expected, observe));
    },
    withBoundedWorkspaceRestoreSnapshot(expected, observe, isCurrent) {
      if (!isCurrent()) return;
      const path = getPath(), snapshot = structuredClone(expected);
      const sample = () => sampleWorkspaceRestoreSnapshot(path, snapshot, observe);
      if (!workspaceIO) return withStoreTransaction(path, sample);
      const captured = captureStoreTransaction(path);
      const current = () => isCurrent() && captured.isCurrent();
      return runTelegramRuntimeStatePhase(
        consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction, path,
        stateLoan => captured.run(sample, { stateLoan, isCurrent: current }), current,
      );
    },
    withWorkspaceLiveRebindSnapshot(expected, observe) {
      const path = getPath(),
        profile = activeProfile(),
        freshRead = !!workspaceIO && !workspaceFrame;
      if (freshRead) workspaceFreshReadDepth += 1;
      try {
        // A synchronous read-only grant is safe both before and inside an owned publication frame; no nested transaction.
        const validated = workspaceFrame?.parsed;
        const file = validated ? structuredClone(validated) : parseTopicTargetFile(readStoreSnapshot(path, false));
        if (!scopeMatches(path, profile)) throw new Error("Workspace live-rebind scope changed.");
        if (!matchesRetainedLiveRebind(file.workspaceRestore?.liveRebindings, expected))
          throw new TelegramLiveRebindSnapshotChanged();
        assertWorkspaceRestoreBindingProtection(file);
        assertRestoreRecoveryProtection(
          path,
          provisioningProtectionIntents(file.workspaceRestore!),
          file.pendingProvisions ?? [],
        );
        observe({
          threads: file.threads,
          workspaceBindings: file.workspaceBindings,
        });
        if (!scopeMatches(path, profile)) throw new Error("Workspace live-rebind scope changed.");
        if (!isDeepStrictEqual(workspaceFrame?.parsed ?? parseTopicTargetFile(readStoreSnapshot(path, false)), file))
          throw new TelegramLiveRebindSnapshotChanged();
      } finally {
        if (freshRead) workspaceFreshReadDepth -= 1;
      }
    },
    hasPublishedFollowerBinding(expected, requireJournalSource, observation) {
      const forwarding = observation === "publication" ? undefined : observation;
      try {
        const file = observation || requireJournalSource ? readJournalWorkspace(true) : readPublishedWorkspace();
        if (file && matchesPublishedFollower(file, expected, requireJournalSource)) return true;
        if (forwarding) forwarding.refusal = file ? "binding-mismatch" : "binding-missing";
      } catch (error) {
        if (forwarding) forwarding.refusal = !(error instanceof TelegramRuntimeStateError) ? "state-unavailable"
          : error.observedReplacement ? "state-interrupted" : "state-invalid";
      }
      return false;
    },
    resolvePublishedHandoffSource(instanceId) {
      try {
        const file = readJournalWorkspace(true);
        if (!file || !instanceId) return undefined;
        const rows = file.threads.filter(row => row.instanceId === instanceId);
        const row = rows[0];
        if (rows.length !== 1 || !row?.slot) return undefined;
        const binding = file.workspaceBindings?.find(candidate => candidate.slot === row.slot);
        if (!binding?.sessionId || !matchesPublishedFollower(file, { instanceId, profileKey: row.profileKey,
          sessionId: binding.sessionId, cwd: binding.cwd, target: row.target, slot: row.slot }, true)) return undefined;
        return { sessionId: binding.sessionId, recipientBindingKey: row.profileKey };
      } catch {
        return undefined;
      }
    },
    isClassicPollingWorkspaceClear(restore, stateLoan) {
      // Scope/revision validation and cold claims must describe the same physical snapshot.
      return observeWorkspaceSnapshot(() => {
        if (restore.listLiveRebindings().length) return false;
        const file = readWorkspaceReadOnlyProjection();
        return file.bot.threadMode === "disabled" && !file.threads.length &&
          !file.workspaceBindings?.length && !file.workspaceRetirements?.length &&
          !file.pendingProvisions?.length && !file.pendingCleanups?.length &&
          !file.reservations?.length && !file.sessionReplacement && !file.workspaceRestore?.temporaryThreads?.length;
      }, undefined, stateLoan);
    },
    getWorkspaceReaderRequirements() {
      const file = readWorkspaceReadOnlyProjection();
      return {
        preDispatchRebind: file.workspaceRestore?.liveRebindings?.some(value => value.inputRelease !== undefined) === true,
        cancelledOrphanIntent: file.workspaceRestore?.temporaryThreads?.some(value => value.phase === "orphan-cancelled") === true,
        cancelledOrphanCleanup: file.workspaceRestore?.temporaryThreads?.some(value => value.phase === "orphan-cancelled" && value.cleanupIssued) === true,
        bindingEviction: !!file.retiredWorkspaceEvictions?.length || file.workspaceBindings?.some(value => value.eviction !== undefined) === true,
        ...(file.retiredWorkspaceEvictions?.some(value => value.pendingJournalCleanup !== undefined) ? { slotJournalRetirement: true as const } : {}),
      };
    },
    listProtectedLiveRebindTargets() {
      const file = readWorkspaceReadOnlyProjection();
      return protectedLiveRebindOldTargets(file.workspaceRestore);
    },
    isWorkspaceLiveRebindCleanupTargetProtected(input) {
      try {
        const expected = structuredClone(input),
          path = getPath(),
          profile = activeProfile(),
          revision = mutationRevision;
        const claims = structuredClone(Array.from(workspaceClaims.entries()));
        const { request, recipient } = expected,
          old = request.binding.target;
        if (
          !loaded ||
          !loadedScopeMatches(path) ||
          expected.kind !== "live-rebind" ||
          expected.phase !== "released" ||
          expected.cleanup ||
          targetMatches(old, request.target)
        )
          return true;
        const file = parseTopicTargetFile(readStoreSnapshot(path, false));
        if (
          !scopeMatches(path, profile) ||
          !matchesRetainedLiveRebind(file.workspaceRestore?.liveRebindings, expected)
        )
          return true;
        assertWorkspaceRestoreBindingProtection(file);
        assertRestoreRecoveryProtection(
          path,
          provisioningProtectionIntents(file.workspaceRestore!),
          file.pendingProvisions ?? [],
        );
        const canonical = file.workspaceBindings ?? [],
          warm = Array.from(workspaceBindings.values());
        const matchesRecipient = (
          bindings: readonly TelegramWorkspaceThreadBinding[],
          rows: readonly TelegramTopicTargetRecord[],
        ) => {
          const bindingsForKey = bindings.filter(
            (binding) => binding.bindingKey === request.binding.bindingKey,
          );
          const owners = rows.filter(
            (row) =>
              row.status === "active" &&
              (row.slot === request.binding.slot ||
                targetMatches(row.target, request.target)),
          );
          const binding = bindingsForKey[0],
            owner = owners[0];
          return (
            bindingsForKey.length === 1 &&
            binding?.sessionId === recipient.sessionId &&
            binding.cwd === request.binding.cwd &&
            binding.workspaceKey === request.binding.workspaceKey &&
            binding.slot === request.binding.slot &&
            binding.inactiveSinceMs === undefined &&
            targetMatches(binding.target, request.target) &&
            owners.length === 1 &&
            owner?.instanceId === recipient.instanceId &&
            owner.slot === request.binding.slot &&
            owner.profileKey === request.owner.profileKey &&
            isDeepStrictEqual(owner.owner, request.owner.owner) &&
            targetMatches(owner.target, request.target)
          );
        };
        if (
          !matchesRecipient(canonical, file.threads) ||
          !matchesRecipient(warm, Array.from(records.values()))
        )
          return true;
        const currentRow = (row: TelegramTopicTargetRecord) =>
          row.status === "active" ||
          row.status === "starting" ||
          row.status === "pending" ||
          row.status === "probe-required";
        const protectedTarget = (
          bindings: readonly TelegramWorkspaceThreadBinding[],
          rows: readonly TelegramTopicTargetRecord[],
          reserved: readonly TelegramThreadReservation[],
          provisions: readonly TelegramThreadPendingProvision[],
          cleanups: readonly TelegramThreadCleanupIntent[],
        ) =>
          bindings.some((binding) => targetMatches(binding.target, old)) ||
          rows.some(
            (row) => currentRow(row) && targetMatches(row.target, old),
          ) ||
          reserved.some((value) => targetMatches(value.target, old)) ||
          // Use the same binding/slot/owner/target conflicts as rebind admission. An unrelated unlocated
          // create must not globally veto cleanup of this exact former binding (nor its issued marker).
          provisions.some((value) => conflictsWithWorkspaceRestoreProvision(request, value)) ||
          cleanups.some((value) => targetMatches(value.target, old));
        if (
          protectedTarget(
            canonical,
            file.threads,
            file.reservations ?? [],
            file.pendingProvisions ?? [],
            file.pendingCleanups ?? [],
          ) ||
          protectedTarget(
            warm,
            Array.from(records.values()),
            reservations,
            pendingProvisions,
            pendingCleanups,
          ) ||
          [...(file.workspaceRetirements ?? []), ...workspaceRetirements]
            .length > 0
        )
          return true;
        const touchesOld = (other: TelegramWorkspaceLiveRebindIntent) =>
          targetMatches(other.request.binding.target, old) ||
          targetMatches(other.request.target, old);
        if (
          file.workspaceRestore!.liveRebindings?.some(
            (other) =>
              other.request.operationId !== request.operationId &&
              (liveRebindActive(other) && touchesOld(other) ||
                (liveRebindOldTargetUnknown(other) || other.oldTargetProtected) && targetMatches(other.request.binding.target, old)),
          )
        )
          return true;
        for (const claim of workspaceClaims.values()) {
          const bindings = canonical.filter(
            (binding) => binding.bindingKey === claim.identity.bindingKey,
          );
          const binding = bindings[0];
          if (
            bindings.length !== 1 ||
            binding?.slot !== claim.identity.slot ||
            binding.cwd !== claim.identity.cwd ||
            binding.sessionId !== claim.identity.sessionId ||
            targetMatches(binding.target, old)
          )
            return true;
          if (
            (claim.identity.bindingKey === request.binding.bindingKey ||
              claim.identity.slot === request.binding.slot) &&
            (claim.instanceId !== recipient.instanceId ||
              claim.identity.bindingKey !== request.binding.bindingKey ||
              !targetMatches(binding.target, request.target))
          )
            return true;
        }
        const unchanged = isDeepStrictEqual(
          parseTopicTargetFile(readStoreSnapshot(path, false)),
          file,
        );
        return (
          !unchanged ||
          !scopeMatches(path, profile) ||
          mutationRevision !== revision ||
          !isDeepStrictEqual(Array.from(workspaceClaims.entries()), claims)
        );
      } catch {
        return true;
      }
    },
    captureWorkspaceThreadRenameObservation(binding, owner) {
      const observe = captureWorkspaceThreadNameObservation(binding, owner);
      return (name) =>
        observe(name === undefined ? undefined : { kind: "manual", name });
    },
    captureWorkspaceThreadResetObservation(binding, owner) {
      const observe = captureWorkspaceThreadNameObservation(binding, owner);
      return {
        isCurrent: () => observe(),
        isResultCurrent: (title) => observe({ kind: "automatic", title }),
      };
    },
    workspaceRestore(storageOptions) {
      return createTelegramWorkspaceRestoreView(
        workspaceRestoreViewHost,
        storageOptions,
      );
    },
    list() {
      return Array.from(records.values()).map(cloneRecord);
    },
    /** Active Thread targets only: a passive read for outbound destination authorization. */
    listActiveTargets() {
      return Array.from(records.values())
        .filter((record) => record.status === "active")
        .map((record) => ({ ...record.target }));
    },
    getFollowerRecoveryHintByTarget(target) {
      const hint = followerRecoveryHints.get(getTargetRecoveryHintKey(target));
      return hint ? { ...hint } : undefined;
    },
    listReservations() {
      const nowMs = getNowMs();
      return reservations
        .filter(
          (reservation) =>
            reservation.expiresAtMs === undefined ||
            reservation.expiresAtMs > nowMs,
        )
        .map((reservation) => ({ ...reservation }));
    },
    listPendingProvisions() {
      const nowMs = getNowMs();
      return pendingProvisions
        .filter((provision) =>
          isPendingProvisionLiveOrTargeted(provision, nowMs),
        )
        .map((provision) => ({
          ...provision,
          ...(provision.target ? { target: { ...provision.target } } : {}),
        }));
    },
    listPendingCleanups() {
      return pendingCleanups.map((intent) => ({
        ...intent,
        target: { ...intent.target },
      }));
    },
    listSyncObservations() {
      return syncObservations.map((observation) => ({
        ...observation,
        target: { ...observation.target },
      }));
    },
    reserveThread(reservation) {
      if (
        pendingWorkspaceRelocationRequests(workspaceRestore).some((request) =>
          conflictsWithWorkspaceRestoreProvision(request, reservation),
        ) ||
        conflictsWithTemporaryThread(workspaceRestore, reservation.target) ||
        protectedLiveRebindOldTargets(workspaceRestore).some(old => targetMatches(old, reservation.target))
      ) {
        throw new Error("Protected Workspace Restore provisioning conflict.");
      }
      const next = { ...reservation };
      reservations = reservations.filter(
        (existing) =>
          existing.slot !== next.slot &&
          !targetMatches(existing.target, next.target),
      );
      reservations.push(next);
      markDirty();
    },
    upsertPendingProvision(provision) {
      if (
        pendingWorkspaceRelocationRequests(workspaceRestore).some((request) =>
          conflictsWithWorkspaceRestoreProvision(request, provision),
        ) ||
        conflictsWithTemporaryThread(workspaceRestore, provision.target) ||
        protectedLiveRebindOldTargetIntents(workspaceRestore).some(({ request }) => conflictsWithWorkspaceRestoreProvision(request, provision))
      ) {
        throw new Error("Protected Workspace Restore provisioning conflict.");
      }
      const next = {
        ...provision,
        ...(provision.target ? { target: { ...provision.target } } : {}),
      };
      pendingProvisions = pendingProvisions.filter(
        (existing) => existing.id !== next.id,
      );
      pendingProvisions.push(next);
      markDirty();
    },
    withPendingProvision(pending, loan, issue) {
      if (!workspaceIO || workspaceFrame || !pending.workspaceBindingKey || pending.target) return;
      observeWorkspaceSnapshot(() => {
        const rows = readWorkspaceReadOnlyProjection().pendingProvisions?.filter(row => row.id === pending.id);
        if (rows?.length !== 1 || !isDeepStrictEqual(rows[0], pending)) return;
        if (Array.from(workspaceClaims.values()).some(claim => claim.instanceId === pending.instanceId &&
          claim.identity.bindingKey === pending.workspaceBindingKey && claim.identity.slot === pending.slot)) issue();
      }, undefined, loan);
    },
    capturePendingProvisionRecovery(original) {
      // The create may outlive leadership. Capture only the immutable evidence destination,
      // never a grant to publish Workspace or to bind the returned Thread.
      const provision = structuredClone(original);
      const path = getPath(), profile = activeProfile(), recoveryPath = getRecoveryPath(path);
      const generation = consolidated?.getSessionGeneration?.();
      const transaction: TelegramRuntimeStateTransaction = consolidated?.stateTransaction ?? withTelegramRuntimeStateTransaction;
      return async result => {
        let matched = !consolidated;
        const target = { ...result };
        await mkdir(dirname(recoveryPath), { recursive: true });
        const record = () => {
          if (consolidated) {
            const state = readTelegramRuntimeState(path);
            const workspace = parseTelegramWorkspaceStateSection(state.profiles[profile]?.workspace, profile);
            const pending = workspace?.pendingProvisions?.find(entry => entry.id === provision.id);
            if (!pending || !sameProvision(pending, provision)) return;
            if (pending.target && !targetMatches(pending.target, target))
              throw new Error("Conflicting Workspace provisioning recovery evidence.");
            matched = true;
          }
          const recoveries = readProvisionRecoveries(path, true, recoveryPath);
          const recovery = {
            instanceId: provision.instanceId,
            ...(provision.profileKey ? { profileKey: provision.profileKey } : {}),
            ...(provision.leaderEpoch !== undefined
              ? { leaderEpoch: provision.leaderEpoch }
              : {}),
            target: { ...target },
          };
          if (Object.hasOwn(recoveries, provision.id)) {
            if (!isDeepStrictEqual(recoveries[provision.id], recovery))
              throw new Error(
                "Conflicting Workspace provisioning recovery evidence.",
              );
            return;
          }
          recoveries[provision.id] = recovery;
          const tempPath = `${recoveryPath}.${process.pid}.${randomUUID()}.tmp`;
          writeFileSync(tempPath, `${JSON.stringify(recoveries, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
          renameSync(tempPath, recoveryPath);
          chmodSync(recoveryPath, 0o600);
        };
        if (consolidated) {
          await runTelegramRuntimeStatePhase(transaction, path, record, () => {
            transaction.assertReady?.(path);
            return true;
          });
        } else withTelegramFileTransaction(`${path}.transaction`, record);
        if (!matched || !scopeMatches(path, profile) || generation !== consolidated?.getSessionGeneration?.()) return false;
        const current = pendingProvisions.find(entry => sameProvision(entry, provision));
        if (!current || (current.target && !targetMatches(current.target, target))) return false;
        current.target = target;
        current.status = "ambiguous";
        return true;
      };
    },
    resetPendingProvisionForConnect(expected, isCurrent) {
      // Stage no in-memory deletion: refusal or a stale publication must keep its protective hold.
      if (expected.target || !isCurrent()) return Promise.resolve(false);
      return persistSnapshot(undefined, isCurrent, [structuredClone(expected)]);
    },
    removePendingProvision(id) {
      const before = pendingProvisions.length;
      pendingProvisions = pendingProvisions.filter(
        (provision) => provision.id !== id,
      );
      const changed = pendingProvisions.length !== before;
      if (changed) markDirty();
      return changed;
    },
    upsertPendingCleanup(intent) {
      const next = { ...intent, target: { ...intent.target } };
      pendingCleanups = pendingCleanups.filter(
        (existing) => existing.id !== next.id,
      );
      pendingCleanups.push(next);
      markDirty();
    },
    removePendingCleanup(id) {
      const before = pendingCleanups.length;
      pendingCleanups = pendingCleanups.filter((intent) => intent.id !== id);
      const changed = pendingCleanups.length !== before;
      if (changed) markDirty();
      return changed;
    },
    getBotState() {
      return Object.fromEntries(
        Object.entries(botState).filter(([, value]) => value !== undefined),
      ) as TelegramBotStateSnapshot;
    },
    setBotState(state) {
      botState = { ...botState, ...state };
      markDirty();
    },
    setStatusSnapshot(snapshot) {
      if (!loadedPath) {
        loadedPath = getPath();
        loadedProfile = activeProfile();
      }
      statusSnapshot = { ...snapshot };
    },
    persistStatus(isCurrent) {
      if (runtimeProjection)
        return runtimeProjection
          .persist({
            runtime: statusSnapshot.runtime ?? {},
            liveRoster: statusSnapshot.liveRoster ?? {},
            diagnostics: statusSnapshot.diagnostics ?? {},
          }, isCurrent)
          .then(() => undefined);
      const write = statusQueue.then(async () => {
        if (options.canPersist && !options.canPersist()) return;
        const body = { version: 1, source: "snapshot", ...statusSnapshot };
        // Normalize to wire JSON; object key order and omitted undefined are not changes.
        const semantic = JSON.parse(JSON.stringify(body)) as Record<
          string,
          unknown
        >;
        const statusPath = getStatusPath();
        if (
          isDeepStrictEqual(semantic, lastStatusSemantic) &&
          statusPath === lastStatusPath
        )
          return;
        await mkdir(dirname(statusPath), { recursive: true });
        const tempPath = `${statusPath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
        await writeFile(
          tempPath,
          `${JSON.stringify({ ...body, writtenAtMs: (options.getNowMs ?? Date.now)() }, null, 2)}\n`,
          { encoding: "utf8", flag: "wx", mode: 0o600 },
        );
        try {
          replaceTelegramWorkspaceFile(tempPath, statusPath);
          chmodSync(statusPath, 0o600);
        } catch (error) {
          await unlink(tempPath).catch(() => undefined);
          throw error;
        }
        lastStatusSemantic = semantic;
        lastStatusPath = statusPath;
      });
      statusQueue = write.then(
        () => undefined,
        () => undefined,
      );
      return write;
    },
    getByProfileKey(profileKey) {
      const ownerKey = getTelegramThreadOwnerKey(
        getTelegramThreadOwnerFromProfileKey(profileKey),
      );
      const record = records.get(ownerKey) ?? records.get(profileKey);
      return record ? cloneRecord(record) : undefined;
    },
    getActiveByInstanceId(instanceId) {
      for (const record of records.values()) {
        if (record.instanceId !== instanceId) continue;
        if (record.status !== "active" && record.status !== "starting")
          continue;
        return cloneRecord(record);
      }
      return undefined;
    },
    getIdentityByProfileKey(profileKey) {
      const ownerKey = getTelegramThreadOwnerKey(
        getTelegramThreadOwnerFromProfileKey(profileKey),
      );
      const identity = identities.get(ownerKey) ?? identities.get(profileKey);
      return identity ? cloneIdentityRecord(identity) : undefined;
    },
    forgetIdentityByProfileKey(profileKey) {
      const ownerKey = getTelegramThreadOwnerKey(
        getTelegramThreadOwnerFromProfileKey(profileKey),
      );
      const removedOwner = identities.delete(ownerKey);
      const removedProfile = identities.delete(profileKey);
      if (!removedOwner && !removedProfile) return false;
      markDirty();
      return true;
    },
    listWorkspaceBindings() {
      return Array.from(workspaceBindings.values()).map(cloneWorkspaceBinding);
    },
    listWorkspaceSessionIdsForSweep(adoption) {
      if (!workspaceIO) throw new Error("Session sweep requires consolidated Workspace storage.");
      const published = workspaceIO.read();
      const bindings = [...workspaceBindings.values(), ...(published?.workspaceBindings ?? [])];
      const kept = bindings.map(binding => {
        if (adoption && binding.sessionId) {
          // A re-key may already be durable when final registration refuses. Defer
          // one sweep interval for exact same-key succession, never for history alone.
          const keys = new Set(adoption.followers.filter(peer => peer.sessionId === binding.sessionId).map(peer => peer.profileKey));
          if (binding.updatedAtMs > adoption.recentSinceMs) {
            for (const source of binding.journalSources ?? [])
              if (source.sessionId === binding.sessionId) keys.add(source.recipientBindingKey);
          }
          for (const source of binding.journalSources ?? [])
            if (source.sessionId !== binding.sessionId && keys.has(source.recipientBindingKey)) adoption.protect(source);
        }
        return binding.sessionId;
      });
      for (const entry of [...retiredWorkspaceEvictions, ...(published?.retiredWorkspaceEvictions ?? [])]) {
        if (!entry.pendingJournalCleanup) continue;
        // Only exact retirement cleanup may settle these families. The generic
        // sweeper cannot interpret retained receipts or cross-journal custody.
        kept.push(entry.sessionId, ...entry.pendingJournalCleanup.sources.map(source => source.sessionId));
      }
      return kept;
    },
    getWorkspaceBindingByTarget(target, sessionId) {
      const binding = Array.from(workspaceBindings.values()).find(
        (candidate) =>
          targetMatches(candidate.target, target) &&
          (sessionId === undefined || candidate.sessionId === sessionId),
      );
      return binding ? cloneWorkspaceBinding(binding) : undefined;
    },
    getSessionReplacementIntent() {
      return sessionReplacement
        ? cloneSessionReplacementIntent(sessionReplacement)
        : undefined;
    },
    async commitSessionReplacementIntent(intent, isCurrent) {
      const next = normalizeTelegramSessionReplacementIntent(intent);
      if (!next || !isCurrent()) return false;
      await loadFromDisk();
      if (!isCurrent()) return false;
      const existing = sessionReplacement;
      if (
        existing &&
        existing.expiresAtMs > getNowMs() &&
        !isDeepStrictEqual(existing, next)
      )
        return false;
      sessionReplacement = cloneSessionReplacementIntent(next);
      markDirty();
      return (await persistSnapshot()) && isCurrent();
    },
    async removeSessionReplacementIntent(expected, isCurrent) {
      await loadFromDisk();
      if (
        !isCurrent() ||
        !sessionReplacement ||
        !isDeepStrictEqual(sessionReplacement, expected)
      )
        return false;
      sessionReplacement = undefined;
      markDirty();
      return (await persistSnapshot()) && isCurrent();
    },
    listWorkspaceRetirementIntents() {
      return workspaceRetirements.map(cloneWorkspaceRetirementIntent);
    },
    commitWorkspaceJournalEvidence(
      expected,
      journalBindingKeys,
      complete,
      journalSources,
    ) {
      if (
        workspaceRetirementCommitInFlight ||
        hasWorkspaceRetirementConflict(expected)
      ) {
        return undefined;
      }
      const key = getWorkspaceBindingMapKey(expected);
      const current = workspaceBindings.get(key);
      if (
        !current ||
        !isDeepStrictEqual(current, expected) ||
        !journalBindingKeys.every(
          (bindingKey) =>
            typeof bindingKey === "string" &&
            bindingKey.length > 0 &&
            bindingKey.length <= 512,
        )
      )
        return undefined;
      const keys = Array.from(new Set(journalBindingKeys));
      const sources =
        journalSources === undefined
          ? (current.journalSources ?? [])
          : normalizeWorkspaceJournalSources(journalSources);
      if (
        !sources ||
        sources.some(
          (source) =>
            !(current.journalSources ?? []).some((retained) =>
              isDeepStrictEqual(retained, source),
            ),
        )
      )
        return undefined;
      if (
        (current.journalBindingsComplete === true) === complete &&
        isDeepStrictEqual(current.journalBindingKeys ?? [], keys) &&
        isDeepStrictEqual(current.journalSources ?? [], sources)
      ) {
        return cloneWorkspaceBinding(current);
      }
      const next = { ...current, updatedAtMs: getNowMs() };
      // A complete empty set stays explicit so persisted completeness survives a lossless reload.
      if (keys.length || complete) next.journalBindingKeys = keys;
      else delete next.journalBindingKeys;
      if (sources.length)
        next.journalSources = sources.map((source) => ({ ...source }));
      else delete next.journalSources;
      if (next.eviction?.revokedWriter && !revokedWriterMatchesBinding(next.eviction.revokedWriter, next)) {
        const { operationId, requestedAtMs } = next.eviction;
        next.eviction = { operationId, requestedAtMs };
      }
      if (complete) next.journalBindingsComplete = true;
      else delete next.journalBindingsComplete;
      workspaceBindings.set(key, next);
      markDirty();
      return cloneWorkspaceBinding(next);
    },
    async persistWorkspaceJournalEvidence(expected, isCurrent) {
      const path = getPath();
      const frameCurrent = () =>
        getPath() === path &&
        isCurrent() &&
        isDeepStrictEqual(
          workspaceBindings.get(getWorkspaceBindingMapKey(expected)),
          expected,
        );
      if (!frameCurrent()) return false;
      const current = () => frameCurrent() && options.canPersist?.() !== false;
      const published = await persistSnapshot(undefined, current);
      return published && current();
    },
    upsertWorkspaceRetirementIntent(intent) {
      const next = normalizeWorkspaceRetirementIntent(intent);
      if (!next) return false;
      const current = workspaceBindings.get(
        getWorkspaceBindingMapKey(next.binding),
      );
      if (!current || !isDeepStrictEqual(current, next.binding)) return false;
      const sameId = workspaceRetirements.find(
        (candidate) => candidate.id === next.id,
      );
      if (sameId) return isDeepStrictEqual(sameId, next);
      if (
        workspaceRetirements.some(
          (candidate) =>
            candidate.binding.bindingKey === next.binding.bindingKey ||
            candidate.binding.slot === next.binding.slot ||
            targetMatches(candidate.binding.target, next.binding.target),
        )
      )
        return false;
      workspaceRetirements.push(cloneWorkspaceRetirementIntent(next));
      markDirty();
      return true;
    },
    removeWorkspaceRetirementIntent(expected) {
      const index = workspaceRetirements.findIndex((candidate) =>
        isDeepStrictEqual(candidate, expected),
      );
      if (index < 0) return false;
      workspaceRetirements.splice(index, 1);
      markDirty();
      return true;
    },
    async replaceWorkspaceRetirementIntent(expected, replacement, isCurrent) {
      if (workspaceRetirementCommitInFlight || !isCurrent()) return false;
      const previous = normalizeWorkspaceRetirementIntent(expected);
      const next = normalizeWorkspaceRetirementIntent(replacement);
      if (
        !previous ||
        !next ||
        previous.id !== next.id ||
        previous.reason !== next.reason ||
        previous.profileKey !== next.profileKey ||
        previous.requestedAtMs !== next.requestedAtMs ||
        !isDeepStrictEqual(previous.binding, next.binding)
      )
        return false;
      const binding = workspaceBindings.get(
        getWorkspaceBindingMapKey(previous.binding),
      );
      const intentIndex = workspaceRetirements.findIndex((candidate) =>
        isDeepStrictEqual(candidate, previous),
      );
      if (
        !binding ||
        !isDeepStrictEqual(binding, previous.binding) ||
        intentIndex < 0
      ) {
        return false;
      }
      if (isDeepStrictEqual(previous, next)) return true;
      workspaceRetirementCommitInFlight = true;
      workspaceRetirements[intentIndex] = cloneWorkspaceRetirementIntent(next);
      markDirty();
      const restoreInMemory = () => {
        workspaceRetirements = workspaceRetirements.filter(
          (candidate) => candidate.id !== previous.id,
        );
        workspaceRetirements.push(cloneWorkspaceRetirementIntent(previous));
        markDirty();
      };
      try {
        if (!isCurrent()) {
          restoreInMemory();
          return false;
        }
        const persisted = await persistSnapshot();
        if (!persisted) {
          restoreInMemory();
          return false;
        }
        return true;
      } catch (error) {
        try {
          await loadFromDisk();
        } catch {
          restoreInMemory();
          throw error;
        }
        if (
          workspaceRetirements.some((candidate) =>
            isDeepStrictEqual(candidate, next),
          )
        ) {
          return true;
        }
        if (
          !workspaceRetirements.some((candidate) =>
            isDeepStrictEqual(candidate, previous),
          )
        ) {
          restoreInMemory();
        }
        throw error;
      } finally {
        workspaceRetirementCommitInFlight = false;
      }
    },
    async commitInactiveWorkspaceCleanup(expected, isCurrent) {
      if (workspaceRetirementCommitInFlight || !isCurrent()) return false;
      const cleanupSnapshot =
        "bindingUpdatedAtMs" in expected ? expected : undefined;
      const normalized = cleanupSnapshot
        ? undefined
        : normalizeWorkspaceBindingRecord(expected);
      const cleanupSessionId =
        cleanupSnapshot?.sessionId === undefined
          ? undefined
          : normalizeTelegramSessionId(cleanupSnapshot.sessionId);
      const cleanupSessionKey = cleanupSessionId
        ? createTelegramSessionKey(cleanupSessionId)
        : undefined;
      if (
        cleanupSnapshot &&
        (!cleanupSnapshot.cwd ||
          !cleanupSnapshot.workspaceKey ||
          !cleanupSnapshot.instanceSlot ||
          !(cleanupSnapshot.slot === null || (typeof cleanupSnapshot.slot === "string" && /^[A-Z]$/u.test(cleanupSnapshot.slot))) ||
          !cleanupSnapshot.bindingKey ||
          ((cleanupSnapshot.sessionId !== undefined ||
            cleanupSnapshot.sessionKey !== undefined) &&
            (!cleanupSessionId ||
              cleanupSnapshot.sessionKey !== cleanupSessionKey)) ||
          !Number.isSafeInteger(cleanupSnapshot.inactiveSinceMs) ||
          !Number.isSafeInteger(cleanupSnapshot.bindingUpdatedAtMs) ||
          !Number.isSafeInteger(cleanupSnapshot.target.chatId) ||
          !Number.isSafeInteger(cleanupSnapshot.target.threadId) ||
          cleanupSnapshot.target.threadId <= 0)
      )
        return false;
      if (
        !cleanupSnapshot &&
        (!normalized || normalized.inactiveSinceMs === undefined)
      )
        return false;
      const mapKey = getWorkspaceBindingMapKey(
        (cleanupSnapshot ?? normalized)!,
      );
      const binding = workspaceBindings.get(mapKey);
      if (!binding) return isCurrent();
      const exact = cleanupSnapshot
        ? binding.cwd === cleanupSnapshot.cwd &&
          binding.workspaceKey === cleanupSnapshot.workspaceKey &&
          binding.sessionId === cleanupSessionId &&
          binding.sessionKey === cleanupSessionKey &&
          binding.instanceSlot === cleanupSnapshot.instanceSlot &&
          (binding.slot ?? null) === cleanupSnapshot.slot &&
          binding.bindingKey === cleanupSnapshot.bindingKey &&
          targetMatches(binding.target, cleanupSnapshot.target) &&
          binding.inactiveSinceMs === cleanupSnapshot.inactiveSinceMs &&
          binding.updatedAtMs === cleanupSnapshot.bindingUpdatedAtMs
        : isDeepStrictEqual(binding, normalized);
      if (!exact) return false;
      const nowMs = getNowMs();
      if (isWorkspaceBindingLocallyProtected(binding, nowMs)) return false;
      workspaceRetirementCommitInFlight = true;
      workspaceBindings.delete(mapKey);
      markDirty();
      const restore = () => {
        workspaceBindings.set(mapKey, cloneWorkspaceBinding(binding));
        markDirty();
      };
      try {
        if (!isCurrent()) {
          restore();
          return false;
        }
        if (!(await persistSnapshot())) {
          restore();
          return false;
        }
        return true;
      } catch (error) {
        try {
          await loadFromDisk();
        } catch {
          restore();
          throw error;
        }
        if (!workspaceBindings.has(mapKey)) return true;
        if (!isDeepStrictEqual(workspaceBindings.get(mapKey), binding))
          restore();
        throw error;
      } finally {
        workspaceRetirementCommitInFlight = false;
      }
    },
    isRetiredWorkspaceTarget(target, issuedAtMs) {
      // Slot release stages its observation in memory before publication. A polling
      // retry must not spend an original on a release that can still roll back.
      if (workspaceRetirementCommitInFlight && workspaceIO) {
        const published = readJournalWorkspace();
        if (!published) throw new Error("Telegram Workspace retirement publication is unavailable.");
        return isReleasedTarget(published.syncObservations, target, issuedAtMs);
      }
      return isReleasedTarget(syncObservations, target, issuedAtMs);
    },
    async releaseWorkspaceSlot(expected, owner, operationId, profileKey, isCurrent) {
      if (workspaceRetirementCommitInFlight || !isCurrent() || !expected.slot || !operationId || !profileKey ||
          expected.target.threadId === undefined || captureExternalReservedSlots()?.includes(expected.slot) !== false) return false;
      const key = getWorkspaceBindingMapKey(expected);
      if (!isDeepStrictEqual(workspaceBindings.get(key), expected) ||
          Array.from(workspaceBindings.values()).filter(binding =>
            binding.slot === expected.slot || targetMatches(binding.target, expected.target)).length !== 1)
        return false;
      const matching = Array.from(records.entries()).filter(([, record]) =>
        ThreadReconciler.isCurrentThreadRecord(record) &&
        (record.slot === expected.slot || targetMatches(record.target, expected.target)));
      const old = matching[0];
      if (owner ? matching.length !== 1 || !old || !isDeepStrictEqual(old[1], owner) ||
          owner.slot !== expected.slot || !targetMatches(owner.target, expected.target) : matching.length !== 0)
        return false;
      const nowMs = getNowMs();
      if (old) records.delete(old[0]);
      if (isWorkspaceBindingLocallyProtected(expected, nowMs)) {
        if (old) records.set(...old);
        return false;
      }
      const retained = retiredWorkspaceEvictions;
      const observations = syncObservations;
      const sources = [...(expected.journalSources ?? [])];
      if (expected.sessionId && owner?.owner?.kind === "manual-follower") {
        const source = { sessionId: expected.sessionId, recipientBindingKey: owner.profileKey };
        if (!sources.some(existing => matchesJournalSource(existing, source))) sources.push(source);
      }
      const hasSharedSource = (source: TelegramWorkspaceJournalSource) => Array.from(workspaceBindings.values()).some(
        binding => binding.bindingKey !== expected.bindingKey && binding.journalSources?.some(value => matchesJournalSource(value, source)),
      );
      const exclusiveSources = sources.filter(source => !hasSharedSource(source));
      // Shared families remain under their surviving binding, not an unknown retired source.
      const complete = expected.journalBindingsComplete === true;
      const retirement: RetiredWorkspaceEviction = {
        cwd: expected.cwd, ...(expected.sessionId ? { sessionId: expected.sessionId } : {}), workspaceKey: expected.workspaceKey,
        instanceSlot: expected.instanceSlot, bindingKey: expected.bindingKey, retirementId: operationId,
        ...(!complete || exclusiveSources.length ? { pendingJournalCleanup: { sources: exclusiveSources, complete, profileKey } } : {}),
      };
      workspaceRetirementCommitInFlight = true;
      workspaceBindings.delete(key);
      retiredWorkspaceEvictions = [...retained.filter(entry => entry.bindingKey !== expected.bindingKey), retirement];
      syncObservations = [...observations.filter(entry => !targetMatches(entry.target, expected.target)), {
        target: { ...expected.target }, observedAtMs: nowMs, syncStatus: "unknown", lastReconcileAction: PRESSURE_RELEASE,
      }];
      markDirty();
      const restore = () => {
        if (old) records.set(...old);
        workspaceBindings.set(key, expected);
        retiredWorkspaceEvictions = retained;
        syncObservations = observations;
        markDirty();
      };
      try {
        if (await persistSnapshot(undefined, isCurrent)) return true;
        restore();
        return false;
      } catch (error) {
        // A lost publication acknowledgment must not resurrect the old writer.
        try { await loadFromDisk(); } catch { restore(); throw error; }
        if (retiredWorkspaceEvictions.some(entry => isDeepStrictEqual(entry, retirement)) && !workspaceBindings.has(key)) return true;
        throw error;
      } finally {
        workspaceRetirementCommitInFlight = false;
      }
    },
    canReplayWorkspaceJournalSource(source) {
      try {
        const file = readJournalWorkspace();
        return !!file && !file.retiredWorkspaceEvictions?.some(entry => entry.pendingJournalCleanup &&
          (entry.pendingJournalCleanup.sources.some(value => matchesJournalSource(value, source)) ||
           (!entry.pendingJournalCleanup.complete && entry.sessionId === source.sessionId)));
      } catch { return false; }
    },
    listRetiredWorkspaceJournalSources(profileKey) {
      const file = readJournalWorkspace();
      return file?.retiredWorkspaceEvictions?.flatMap(entry => entry.pendingJournalCleanup?.profileKey === profileKey
        ? entry.pendingJournalCleanup.sources : []) ?? [];
    },
    isRetiredWorkspaceJournalSource(source, profileKey) {
      const file = readJournalWorkspace();
      return !!file?.retiredWorkspaceEvictions?.some(entry => entry.pendingJournalCleanup?.profileKey === profileKey &&
        entry.pendingJournalCleanup.sources.some(value => matchesJournalSource(value, source))) &&
        !file.workspaceBindings?.some(binding => binding.journalSources?.some(value => matchesJournalSource(value, source)));
    },
    async acknowledgeRetiredWorkspaceJournalSources(sources, profileKey, isCurrent) {
      if (!isCurrent() || workspaceRetirementCommitInFlight) return false;
      const previous = retiredWorkspaceEvictions;
      let changed = false;
      retiredWorkspaceEvictions = previous.map(entry => {
        const cleanup = entry.pendingJournalCleanup;
        if (cleanup?.profileKey !== profileKey || !cleanup.sources.some(value => sources.some(source => matchesJournalSource(value, source)))) return entry;
        changed = true;
        const next = { ...entry };
        const remaining = cleanup.sources.filter(value => !sources.some(source => matchesJournalSource(value, source)));
        if (cleanup.complete && !remaining.length) delete next.pendingJournalCleanup;
        else next.pendingJournalCleanup = { ...cleanup, sources: remaining };
        return next;
      });
      if (!changed) return true;
      markDirty();
      try {
        if (await persistSnapshot(undefined, isCurrent)) return true;
      } finally {
        // Read durable evidence instead of reviving an already-acknowledged cleanup.
        await loadFromDisk();
      }
      return false;
    },
    async commitWorkspaceRetirement(expected, isCurrent, issuedAtMs) {
      if (workspaceRetirementCommitInFlight || !isCurrent()) return false;
      const normalized = normalizeWorkspaceRetirementIntent(expected);
      if (!normalized) return false;
      const mapKey = getWorkspaceBindingMapKey(normalized.binding);
      const binding = workspaceBindings.get(mapKey);
      const intentIndex = workspaceRetirements.findIndex((candidate) =>
        isDeepStrictEqual(candidate, normalized),
      );
      if (
        !binding ||
        !isDeepStrictEqual(binding, normalized.binding) ||
        intentIndex < 0
      ) {
        return false;
      }
      const nowMs = getNowMs();
      if (
        isWorkspaceBindingLocallyProtected(binding, nowMs, {
          isRetirementExcluded: (_intent, index) => index === intentIndex,
        })
      )
        return false;
      const previousRetirements = workspaceRetirements.map(
        cloneWorkspaceRetirementIntent,
      );
      const retiredEviction: RetiredWorkspaceEviction | undefined = binding.eviction && {
        cwd: binding.cwd,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
        workspaceKey: binding.workspaceKey,
        instanceSlot: binding.instanceSlot,
        bindingKey: binding.bindingKey,
        retirementId: normalized.id,
      };
      const previousEvictions = retiredWorkspaceEvictions;
      const previousObservations = syncObservations;
      if (issuedAtMs !== undefined) {
        syncObservations = syncObservations.filter(entry => !targetMatches(entry.target, binding.target));
        syncObservations.push({
          target: { ...binding.target }, observedAtMs: issuedAtMs,
          syncStatus: "unknown", lastReconcileAction: PRESSURE_RELEASE,
        });
      }
      workspaceRetirementCommitInFlight = true;
      workspaceBindings.delete(mapKey);
      workspaceRetirements.splice(intentIndex, 1);
      if (retiredEviction) retiredWorkspaceEvictions = [
        ...previousEvictions.filter(value => value.bindingKey !== retiredEviction.bindingKey), retiredEviction,
      ];
      markDirty();
      const restoreInMemory = () => {
        retiredWorkspaceEvictions = previousEvictions;
        syncObservations = previousObservations;
        workspaceBindings.set(mapKey, cloneWorkspaceBinding(binding));
        workspaceRetirements = previousRetirements.map(
          cloneWorkspaceRetirementIntent,
        );
        markDirty();
      };
      try {
        if (!isCurrent()) {
          restoreInMemory();
          return false;
        }
        const persisted = await persistSnapshot(undefined, isCurrent);
        if (!persisted) {
          restoreInMemory();
          return false;
        }
        return true;
      } catch (error) {
        try {
          await loadFromDisk();
        } catch {
          restoreInMemory();
          throw error;
        }
        const committed =
          !workspaceBindings.has(mapKey) &&
          (issuedAtMs === undefined || isReleasedTarget(syncObservations, binding.target, issuedAtMs)) &&
          (!retiredEviction || retiredWorkspaceEvictions.some(value => isDeepStrictEqual(value, retiredEviction))) &&
          !workspaceRetirements.some(
            (candidate) => candidate.id === normalized.id,
          );
        if (committed) return true;
        if (
          !workspaceBindings.has(mapKey) ||
          !workspaceRetirements.some(
            (candidate) => candidate.id === normalized.id,
          )
        ) {
          restoreInMemory();
        }
        throw error;
      } finally {
        workspaceRetirementCommitInFlight = false;
      }
    },
    captureWorkspaceSlotOccupancy(getExternalProtection, options) {
      const nowMs = getNowMs();
      const inSnapshot =
        getExternalProtection.withSnapshot ?? ((capture) => capture());
      // A slotless binding (legacy or reassigned) holds no letter, so it can neither block planning nor be retired for capacity.
      const bindings = inSnapshot(() => Array.from(workspaceBindings.values()).filter((binding) => binding.slot).map((binding) => {
        const slot = binding.slot!.toLowerCase();
        const locallyProtected = isWorkspaceBindingLocallyProtected(
          binding,
          nowMs,
          {
            isRetirementExcluded: (intent) =>
              isDeepStrictEqual(intent, options?.expectedRetirement),
          },
        );
        const externalProtection = getExternalProtection(
          cloneWorkspaceBinding(binding),
        );
        const externalStates = [
          externalProtection.liveOwner,
          externalProtection.acceptedWork,
          externalProtection.deliveryAuthority,
        ];
        const hasValidInactivity =
          binding.inactiveSinceMs !== undefined &&
          Number.isFinite(binding.inactiveSinceMs) &&
          binding.inactiveSinceMs >= 0 &&
          binding.inactiveSinceMs <= nowMs;
        const protection: TelegramWorkspaceSlotOccupancy["protection"] =
          locallyProtected || externalStates.includes("protected")
            ? "protected"
            : externalStates.every((state) => state === "clear") &&
                hasValidInactivity
              ? "eligible"
              : "unknown";
        return {
          bindingKey: binding.bindingKey,
          slot,
          ...(binding.inactiveSinceMs !== undefined
            ? { inactiveSinceMs: binding.inactiveSinceMs }
            : {}),
          protection,
        };
      }));
      const localReservedSlots = [
        ...Array.from(workspaceClaims.values()).map(
          (claim) => claim.identity.slot,
        ),
        ...Array.from(records.values())
          .filter(ThreadReconciler.isCurrentThreadRecord)
          .map((record) => record.slot),
        ...reservations
          .filter(
            (reservation) =>
              reservation.expiresAtMs === undefined ||
              reservation.expiresAtMs > nowMs,
          )
          .map((reservation) => reservation.slot),
        ...pendingProvisions
          .filter((provision) =>
            isPendingProvisionLiveOrTargeted(provision, nowMs),
          )
          .map((provision) => provision.slot),
      ]
        .filter((slot): slot is string => !!slot && /^[A-Z]$/u.test(slot))
        .map((slot) => slot.toLowerCase());
      const externalReservedSlots = captureExternalReservedSlots();
      const reservedSlots = externalReservedSlots
        ? [
            ...localReservedSlots,
            ...externalReservedSlots.map((slot) => slot.toLowerCase()),
          ]
        : [...localReservedSlots, "invalid"];
      return { bindings, reservedSlots };
    },
    hasWorkspaceBinding(cwd, sessionId) {
      const normalizedCwd = normalizeTelegramWorkspacePath(cwd);
      const normalizedSessionId =
        sessionId === undefined
          ? undefined
          : normalizeTelegramSessionId(sessionId);
      if (!normalizedCwd || (sessionId !== undefined && !normalizedSessionId)) {
        return false;
      }
      return Array.from(workspaceBindings.values()).some(
        (binding) =>
          binding.cwd === normalizedCwd &&
          binding.sessionId === normalizedSessionId,
      );
    },
    setWorkspaceDisplayTitle(expected, title) {
      if (hasWorkspaceRetirementConflict(expected)) return false;
      const key = getWorkspaceBindingMapKey(expected);
      const current = workspaceBindings.get(key);
      if (
        !current ||
        !isDeepStrictEqual(current, expected) ||
        !title.trim() ||
        title.length > 128
      )
        return false;
      if (current.displayTitle === title) return true;
      workspaceBindings.set(key, { ...current, displayTitle: title });
      markDirty();
      return true;
    },
    markWorkspaceBindingInactiveByTarget,
    markWorkspaceBindingActiveByTarget(target, options) {
      if (hasWorkspaceRetirementConflict({ target })) return false;
      for (const [key, binding] of workspaceBindings) {
        if (!targetMatches(binding.target, target)) continue;
        const retired = retiredWorkspaceEvictions.find(value => value.bindingKey === binding.bindingKey &&
          value.cwd === binding.cwd && value.sessionId === binding.sessionId);
        if (retired && options?.explicitReconnect !== true) return false;
        if (binding.eviction !== undefined || retired) {
          if (options?.explicitReconnect !== true) return false;
          if (
            hasWorkspaceRetirementConflict({
              bindingKey: binding.bindingKey,
              target: binding.target,
            })
          )
            return false;
          const next = { ...binding };
          delete next.eviction;
          delete next.inactiveSinceMs;
          workspaceBindings.set(key, next);
          if (retired) reconnectPublications.set(retired, next);
          markDirty();
          return true;
        }
        if (binding.inactiveSinceMs === undefined) continue;
        const next = { ...binding };
        delete next.inactiveSinceMs;
        workspaceBindings.set(key, next);
        markDirty();
        return true;
      }
      return false;
    },
    getWorkspaceBinding(cwd, instanceSlot = "a", sessionId) {
      const normalizedCwd = normalizeTelegramWorkspacePath(cwd);
      const normalizedSessionId =
        sessionId === undefined
          ? undefined
          : normalizeTelegramSessionId(sessionId);
      if (
        !normalizedCwd ||
        !/^[a-z]+$/u.test(instanceSlot) ||
        (sessionId !== undefined && !normalizedSessionId)
      )
        return undefined;
      const mapKey = getWorkspaceBindingMapKey({
        cwd: normalizedCwd,
        instanceSlot,
        ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
      });
      const binding = workspaceBindings.get(mapKey);
      return binding ? cloneWorkspaceBinding(binding) : undefined;
    },
    adoptWorkspaceThreadBindingForSession(
      cwd,
      sourceSessionId,
      sessionId,
      target,
    ) {
      if (workspaceRetirementCommitInFlight) return false;
      const normalizedCwd = normalizeTelegramWorkspacePath(cwd);
      const normalizedSource = normalizeTelegramSessionId(sourceSessionId);
      const normalizedSession = normalizeTelegramSessionId(sessionId);
      if (
        !normalizedCwd ||
        !normalizedSource ||
        !normalizedSession ||
        normalizedSource === normalizedSession ||
        hasWorkspaceRetirementConflict({ cwd: normalizedCwd })
      )
        return false;
      return rekeyWorkspaceBindingForSession(
        normalizedCwd,
        normalizedSource,
        normalizedSession,
        target,
      );
    },
    allowsWorkspaceProvision(bindingKey, instanceId) {
      if (workspaceRetirementCommitInFlight || hasWorkspaceRetirementConflict({ bindingKey })) return false;
      const retired = retiredWorkspaceEvictions.find(value => value.bindingKey === bindingKey);
      return !retired || Array.from(workspaceClaims.values()).some(claim =>
        claim.identity.bindingKey === bindingKey && claim.instanceId === instanceId &&
        isDeepStrictEqual(claim.explicitEvictionReconnect, retired),
      );
    },
    claimWorkspaceIdentity(cwd, instanceId, previousInstanceId, options) {
      if (workspaceRetirementCommitInFlight) return undefined;
      const normalizedCwd = normalizeTelegramWorkspacePath(cwd);
      const normalizedSessionId =
        options?.sessionId === undefined
          ? undefined
          : normalizeTelegramSessionId(options.sessionId);
      if (
        !normalizedCwd ||
        !instanceId ||
        (options?.sessionId !== undefined && !normalizedSessionId) ||
        hasWorkspaceRetirementConflict({ cwd: normalizedCwd })
      )
        return undefined;
      const retiredEviction = retiredWorkspaceEvictions.find(value =>
        value.cwd === normalizedCwd && value.sessionId === normalizedSessionId,
      );
      const evictedBinding = Array.from(workspaceBindings.values()).find(
        (binding) =>
          binding.cwd === normalizedCwd &&
          binding.sessionId === normalizedSessionId &&
          binding.eviction !== undefined,
      );
      if (retiredEviction?.pendingJournalCleanup) return undefined;
      if (
        (evictedBinding || retiredEviction) &&
        !(
          options?.explicitReconnect === true &&
          options.existingBindingOnly !== true
        )
      )
        return undefined;
      let replacementPreviousInstanceId: string | undefined;
      const replacement = sessionReplacement;
      if (
        replacement?.continuity === "workspace-thread" &&
        normalizedSessionId &&
        replacement.expiresAtMs > getNowMs() &&
        replacement.profileName === (getTelegramProfile() ?? "default") &&
        replacement.cwd === normalizedCwd &&
        replacement.sourceSessionId !== normalizedSessionId &&
        (replacement.sourceInstanceId === undefined ||
          replacement.sourceInstanceId === instanceId ||
          replacement.sourceInstanceId === previousInstanceId)
      ) {
        const sourceEntry = Array.from(workspaceBindings.entries()).find(
          ([, binding]) =>
            binding.cwd === normalizedCwd &&
            binding.sessionId === replacement.sourceSessionId &&
            targetMatches(binding.target, replacement.target),
        );
        if (sourceEntry) {
          const existingTargetRecord = Array.from(records.values()).find(
            (record) => targetMatches(record.target, replacement.target),
          );
          if (
            rekeyWorkspaceBindingForSession(
              normalizedCwd,
              replacement.sourceSessionId,
              normalizedSessionId,
              replacement.target,
            )
          )
            replacementPreviousInstanceId = existingTargetRecord?.instanceId;
        }
      }
      const effectivePreviousInstanceId =
        previousInstanceId ?? replacementPreviousInstanceId;
      const externalReservedSlots = captureExternalReservedSlots();
      if (!externalReservedSlots) {
        options?.onCapacityUnavailable?.();
        return undefined;
      }
      const externalReservedSlotKeys = externalReservedSlots.map((slot) =>
        slot.toLowerCase(),
      );
      for (const claim of workspaceClaims.values()) {
        if (claim.instanceId !== instanceId) continue;
        if (
          claim.identity.cwd !== normalizedCwd ||
          claim.identity.sessionId !== normalizedSessionId ||
          (retiredEviction && !isDeepStrictEqual(claim.explicitEvictionReconnect, retiredEviction)) ||
          !claim.identity.slot ||
          externalReservedSlotKeys.includes(claim.identity.slot.toLowerCase())
        ) {
          return undefined;
        }
        if (
          options?.existingBindingOnly &&
          !workspaceBindings.has(getWorkspaceBindingMapKey(claim.identity))
        )
          return undefined;
        return { ...claim.identity };
      }
      const workspaceKey = resolveWorkspaceKey(normalizedCwd);
      if (!workspaceKey) return undefined;
      let legacyRecord = normalizedSessionId
        ? undefined
        : findLegacyWorkspaceMigrationRecord(
            normalizedCwd,
            instanceId,
            previousInstanceId,
          );
      const legacyTarget = legacyRecord?.target;
      const targetBinding = legacyTarget
        ? Array.from(workspaceBindings.values()).find(
            (binding) =>
              binding.cwd === normalizedCwd &&
              targetMatches(binding.target, legacyTarget),
          )
        : undefined;
      let capacityUnavailable = false;
      const claimIdentity = (
        identity: TelegramWorkspaceBindingIdentity,
      ): TelegramWorkspaceBindingIdentity | undefined => {
        const mapKey = getWorkspaceBindingMapKey(identity);
        const existingClaim = workspaceClaims.get(mapKey);
        if (existingClaim) {
          if (existingClaim.instanceId === instanceId) {
            return { ...existingClaim.identity };
          }
          if (retiredEviction || existingClaim.instanceId !== effectivePreviousInstanceId)
            return undefined;
          workspaceClaims.set(mapKey, {
            identity: existingClaim.identity,
            instanceId,
          });
          return { ...existingClaim.identity };
        }
        const binding = workspaceBindings.get(mapKey);
        if (
          binding?.eviction !== undefined &&
          !(
            options?.explicitReconnect === true &&
            options?.existingBindingOnly !== true
          )
        )
          return undefined;
        const liveRecord = binding ? isWorkspaceTargetLive(binding) : undefined;
        if (
          liveRecord &&
          liveRecord.instanceId !== instanceId &&
          liveRecord.instanceId !== effectivePreviousInstanceId
        ) {
          return undefined;
        }
        const ownedProvisions = pendingProvisions.filter(value =>
          value.workspaceBindingKey === identity.bindingKey &&
          (value.instanceId === instanceId || value.instanceId === effectivePreviousInstanceId ||
            (options?.provisionProfileKey !== undefined && value.profileKey === options.provisionProfileKey)));
        if (ownedProvisions.length > 1) return undefined;
        const ownProvision = ownedProvisions[0];
        // A same-cwd session handoff keeps its predecessor's Thread slot; the Workspace commit re-keys that binding.
        const handoffBindings =
          binding ||
          ownProvision ||
          !options?.sessionHandoff ||
          !previousInstanceId ||
          !isSameTelegramProcessInstance(previousInstanceId, instanceId)
            ? []
            : Array.from(workspaceBindings.values()).filter(
                (candidate) =>
                  candidate.cwd === identity.cwd &&
                  candidate.sessionId !== identity.sessionId &&
                  Array.from(records.values()).some(
                    (record) =>
                      record.instanceId === previousInstanceId &&
                      record.status === "active" &&
                      targetMatches(record.target, candidate.target),
                  ),
              );
        const handoffBinding =
          handoffBindings.length === 1 ? handoffBindings[0] : undefined;
        const retainedTarget = ownProvision?.target ?? binding?.target ?? handoffBinding?.target ?? legacyRecord?.target;
        const retainedSlot = ownProvision?.slot ?? binding?.slot ?? handoffBinding?.slot ?? legacyRecord?.slot;
        const otherBindings = Array.from(workspaceBindings.values())
          .filter(
            (other) =>
              other.bindingKey !== identity.bindingKey &&
              other.bindingKey !== handoffBinding?.bindingKey &&
              other.slot,
          )
          .map((other) => ({
            bindingKey: other.bindingKey,
            slot: other.slot!.toLowerCase(),
            protection: "unknown" as const,
          }));
        const nowMs = getNowMs();
        const reservedSlots = [
          ...Array.from(workspaceClaims.values()).map(
            (claim) => claim.identity.slot,
          ),
          ...Array.from(records.values())
            .filter(
              (record) =>
                ThreadReconciler.isCurrentThreadRecord(record) &&
                !(
                  retainedTarget && targetMatches(record.target, retainedTarget)
                ),
            )
            .map((record) => record.slot),
          ...reservations
            .filter(
              (reservation) =>
                reservation.expiresAtMs === undefined ||
                reservation.expiresAtMs > nowMs,
            )
            .map((reservation) => reservation.slot),
          ...pendingProvisions
            .filter((provision) => provision !== ownProvision &&
              isPendingProvisionLiveOrTargeted(provision, nowMs),
            )
            .map((provision) => provision.slot),
          ...externalReservedSlots,
        ]
          .filter((slot): slot is string => !!slot)
          .map((slot) => slot.toLowerCase());
        const retainedSlotKey = retainedSlot?.toLowerCase();
        if (retainedSlotKey && reservedSlots.includes(retainedSlotKey))
          return undefined;
        const retainedSlotConflicts =
          !!retainedSlotKey &&
          otherBindings.some((other) => other.slot === retainedSlotKey);
        let slot = retainedSlotConflicts
          ? Array.from(TELEGRAM_WORKSPACE_SLOTS)
              .find(
                (candidate) =>
                  !reservedSlots.includes(candidate) &&
                  !otherBindings.some((other) => other.slot === candidate),
              )
              ?.toUpperCase()
          : retainedSlot;
        if (!slot) {
          const allocation = planTelegramWorkspaceSlotAllocation({
            bindings: otherBindings,
            reservedSlots,
            nowMs,
          });
          if (
            allocation.kind === "blocked" &&
            allocation.reason === "invalid-state"
          ) {
            return undefined;
          }
          if (allocation.kind !== "free") {
            capacityUnavailable = true;
            return undefined;
          }
          slot = allocation.slot.toUpperCase();
        }
        if (!slot || !/^[A-Z]$/u.test(slot)) return undefined;
        const claimedIdentity = { ...identity, slot };
        workspaceClaims.set(mapKey, {
          identity: claimedIdentity,
          instanceId,
          ...(retiredEviction ? { explicitEvictionReconnect: retiredEviction } : {}),
        });
        return { ...claimedIdentity };
      };
      if (retiredEviction) {
        const { retirementId: _retirementId, ...identity } = retiredEviction;
        const sessionKey = identity.sessionId ? createTelegramSessionKey(identity.sessionId) : undefined;
        const claimed = claimIdentity({ ...identity, ...(sessionKey ? { sessionKey } : {}) });
        if (!claimed && capacityUnavailable) options?.onCapacityUnavailable?.();
        return claimed;
      }
      // A free earlier ordinal is not a reason to give a returning session a second tab.
      if (normalizedSessionId || options?.existingBindingOnly) {
        const candidates = Array.from(workspaceBindings.values())
          .filter(
            (binding) =>
              binding.cwd === normalizedCwd &&
              binding.sessionId === normalizedSessionId,
          )
          .sort(
            (left, right) =>
              left.instanceSlot.length - right.instanceSlot.length ||
              left.instanceSlot.localeCompare(right.instanceSlot),
          );
        for (const binding of candidates) {
          const claimed = claimIdentity({
            cwd: binding.cwd,
            workspaceKey: binding.workspaceKey,
            ...(binding.sessionId && binding.sessionKey
              ? { sessionId: binding.sessionId, sessionKey: binding.sessionKey }
              : {}),
            instanceSlot: binding.instanceSlot,
            bindingKey: binding.bindingKey,
          });
          if (claimed) return claimed;
        }
        if (options?.existingBindingOnly && !legacyRecord) return undefined;
      }
      if (targetBinding) {
        const claimed = claimIdentity({
          cwd: targetBinding.cwd,
          workspaceKey: targetBinding.workspaceKey,
          instanceSlot: targetBinding.instanceSlot,
          bindingKey: targetBinding.bindingKey,
        });
        if (claimed) return claimed;
        if (options?.existingBindingOnly) return undefined;
        // A migrated live peer is not a handoff or a target for another slot.
        legacyRecord = undefined;
      }
      const attemptLimit = workspaceBindings.size + workspaceClaims.size + 1;
      for (let ordinal = 0; ordinal < attemptLimit; ordinal += 1) {
        const identity = createTelegramWorkspaceBindingIdentityWithKey(
          normalizedCwd,
          workspaceKey,
          ordinal,
          normalizedSessionId,
        );
        if (!identity) return undefined;
        const mapKey = getWorkspaceBindingMapKey(identity);
        const binding = workspaceBindings.get(mapKey);
        if (legacyRecord && binding) continue;
        const claimed = claimIdentity(identity);
        if (!claimed) continue;
        if (legacyRecord && !binding) {
          workspaceBindings.set(mapKey, {
            ...identity,
            target: { ...legacyRecord.target },
            ...(legacyRecord.threadName
              ? { threadName: legacyRecord.threadName }
              : {}),
            ...(legacyRecord.slot ? { slot: legacyRecord.slot } : {}),
            updatedAtMs: getNowMs(),
          });
          markDirty();
        }
        return claimed;
      }
      if (capacityUnavailable) options?.onCapacityUnavailable?.();
      return undefined;
    },
    releaseWorkspaceClaim(instanceId) {
      let released = false;
      for (const [key, claim] of workspaceClaims) {
        if (claim.instanceId !== instanceId) continue;
        workspaceClaims.delete(key);
        released = true;
      }
      return released;
    },
    upsertWorkspaceBinding(binding, claimInstanceId, assignment) {
      if (workspaceRetirementCommitInFlight) return undefined;
      const next = normalizeWorkspaceBindingRecord(binding);
      if (next && hasWorkspaceRetirementConflict(next)) return undefined;
      if (!next || protectedLiveRebindOldTargets(workspaceRestore).some(old => targetMatches(old, next.target))) return undefined;
      const nextMapKey = getWorkspaceBindingMapKey(next);
      let claim = workspaceClaims.get(nextMapKey);
      const retired = retiredWorkspaceEvictions.find(value => value.cwd === next.cwd && value.sessionId === next.sessionId);
      if (retired && (
        retired.bindingKey !== next.bindingKey || !claimInstanceId ||
        claim?.instanceId !== claimInstanceId || !isDeepStrictEqual(claim.explicitEvictionReconnect, retired)
      )) return undefined;
      const replacedTargetBinding = Array.from(workspaceBindings.values()).find(
        (existing) =>
          existing.bindingKey !== next.bindingKey &&
          targetMatches(existing.target, next.target),
      );
      const retainedSources = [
        ...(workspaceBindings.get(nextMapKey)?.journalSources ?? []),
        ...(replacedTargetBinding?.journalSources ?? []),
        ...(next.journalSources ?? []),
      ];
      if (retainedSources.length) {
        const uniqueSources = Array.from(
          new Map(
            retainedSources.map((source) => [JSON.stringify(source), source]),
          ).values(),
        );
        const journalSources = normalizeWorkspaceJournalSources(uniqueSources);
        if (!journalSources) return undefined;
        next.journalSources = journalSources;
      }
      if (
        claimInstanceId &&
        claim?.instanceId === claimInstanceId &&
        replacedTargetBinding?.slot
      ) {
        claim = {
          ...claim,
          identity: { ...claim.identity, slot: replacedTargetBinding.slot },
        };
        workspaceClaims.set(nextMapKey, claim);
        next.slot = replacedTargetBinding.slot;
        if (replacedTargetBinding.threadName && !next.threadName) {
          next.threadName = replacedTargetBinding.threadName;
        }
        if (replacedTargetBinding.manualThreadName && !next.manualThreadName) {
          next.manualThreadName = replacedTargetBinding.manualThreadName;
        }
        if (replacedTargetBinding.displayTitle && !next.displayTitle) {
          next.displayTitle = replacedTargetBinding.displayTitle;
        }
      }
      if (
        next.slot &&
        Array.from(workspaceBindings.values()).some(
          (existing) =>
            existing.bindingKey !== next.bindingKey &&
            existing.slot === next.slot &&
            !targetMatches(existing.target, next.target),
        )
      )
        return undefined;
      for (const existing of workspaceBindings.values()) {
        if (
          existing.workspaceKey === next.workspaceKey &&
          existing.cwd !== next.cwd
        ) {
          return undefined;
        }
      }
      const previous = workspaceBindings.get(nextMapKey);
      if (previous?.showSlotSuffix) next.showSlotSuffix = true;
      if (previous?.threadName && !next.threadName) {
        next.threadName = previous.threadName;
      }
      if (previous?.manualThreadName && !next.manualThreadName) {
        next.manualThreadName = previous.manualThreadName;
      }
      if (previous || replacedTargetBinding) {
        const journalBindingKeys = Array.from(
          new Set([
            ...(previous?.journalBindingKeys ?? []),
            ...(replacedTargetBinding?.journalBindingKeys ?? []),
            ...(next.journalBindingKeys ?? []),
          ]),
        );
        const retainedComplete =
          (!previous || previous.journalBindingsComplete === true) &&
          (!replacedTargetBinding || replacedTargetBinding.journalBindingsComplete === true);
        if (journalBindingKeys.length || retainedComplete)
          next.journalBindingKeys = journalBindingKeys;
        else delete next.journalBindingKeys;
        if (retainedComplete) next.journalBindingsComplete = true;
        else delete next.journalBindingsComplete;
      }
      if (previous && !targetMatches(previous.target, next.target)) {
        delete next.displayTitle;
        delete next.inactiveSinceMs;
      } else if (previous) {
        if (previous.displayTitle) next.displayTitle = previous.displayTitle;
        if (previous.inactiveSinceMs !== undefined)
          next.inactiveSinceMs = previous.inactiveSinceMs;
      }
      if (previous) {
        if (previous.lastMeaningfulUseAtMs !== undefined)
          next.lastMeaningfulUseAtMs = previous.lastMeaningfulUseAtMs;
        else delete next.lastMeaningfulUseAtMs;
      }
      const evictionSource =
        previous?.eviction !== undefined
          ? previous
          : replacedTargetBinding?.eviction !== undefined
            ? replacedTargetBinding
            : undefined;
      if (next.eviction !== undefined) {
        if (
          !evictionSource?.eviction ||
          !isDeepStrictEqual(next.eviction, evictionSource.eviction)
        )
          return undefined;
      }
      if (evictionSource) {
        if (evictionSource.inactiveSinceMs === undefined) return undefined;
        next.eviction = structuredClone(evictionSource.eviction!);
        if (next.eviction.revokedWriter && !revokedWriterMatchesBinding(next.eviction.revokedWriter, next))
          delete next.eviction.revokedWriter;
        next.inactiveSinceMs = evictionSource.inactiveSinceMs;
      }
      if (claimInstanceId) {
        if (claim?.instanceId !== claimInstanceId) return undefined;
        if (next.slot !== undefined && claim.identity.slot !== next.slot)
          return undefined;
        next.slot = claim.identity.slot;
      } else if (claim) {
        return undefined;
      }
      for (const [key, existing] of workspaceBindings) {
        if (key === nextMapKey) continue;
        if (targetMatches(existing.target, next.target)) {
          workspaceBindings.delete(key);
        }
      }
      if (assignment === "fresh-explicit" && claimInstanceId &&
          !previous && !replacedTargetBinding &&
          Number.isFinite(next.updatedAtMs) && next.updatedAtMs >= 0) {
        next.lastMeaningfulUseAtMs = next.updatedAtMs;
      }
      workspaceBindings.set(nextMapKey, next);
      if (claim) workspaceClaims.delete(nextMapKey);
      markDirty();
      return cloneWorkspaceBinding(next);
    },
    upsert(record) {
      if (isReleasedTarget(syncObservations, record.target))
        throw new Error("Retired Workspace Thread cannot regain a routing owner.");
      const next = cloneRecord(record);
      const nextOwnerKey = getRecordOwnerKey(next);
      const previousRecord = records.get(nextOwnerKey);
      if (ThreadReconciler.isCurrentThreadRecord(next)) {
        for (const existing of Array.from(records.values())) {
          const existingOwnerKey = getRecordOwnerKey(existing);
          if (existingOwnerKey === nextOwnerKey) continue;
          if (!targetMatches(existing.target, next.target)) continue;
          records.delete(existingOwnerKey);
        }
      }
      if (
        next.instanceId &&
        (next.status === "active" || next.status === "starting")
      ) {
        for (const existing of records.values()) {
          if (existing.instanceId !== next.instanceId) continue;
          if (getRecordOwnerKey(existing) === nextOwnerKey) continue;
          if (targetMatches(existing.target, next.target)) continue;
          if (existing.status !== "active" && existing.status !== "starting")
            continue;
          records.delete(getRecordOwnerKey(existing));
        }
      }
      if (!isPersistedThreadRecord(next)) {
        rememberIdentity(next);
        records.delete(nextOwnerKey);
        markDirty();
        return cloneRecord(next);
      }
      records.set(nextOwnerKey, next);
      if (
        !previousRecord ||
        !targetMatches(previousRecord.target, next.target)
      ) {
        rememberSlot(next.slot, next.updatedAtMs);
      }
      rememberIdentity(next);
      markDirty();
      return cloneRecord(next);
    },
    markOfflineByInstanceId(instanceId) {
      let count = 0;
      for (const record of Array.from(records.values())) {
        if (
          record.instanceId !== instanceId ||
          (record.status !== "active" && record.status !== "starting")
        )
          continue;
        records.delete(getRecordOwnerKey(record));
        count += 1;
      }
      if (count > 0) markDirty();
      return count;
    },
    markStaleByTarget(target, syncStatus = "unknown", lastSyncError) {
      const record = Array.from(records.values()).find((entry) =>
        targetMatches(entry.target, target),
      );
      const pending =
        syncStatus === "deleted"
          ? pendingProvisions.find(
              (entry) => entry.target && targetMatches(entry.target, target),
            )
          : undefined;
      const source = record ?? pending;
      // Confirmed absence ends this binding's active target lifetime, even after
      // an earlier stale observation already removed its live record.
      const inactive =
        syncStatus === "deleted" &&
        markWorkspaceBindingInactiveByTarget(target);
      if (!source?.target) return inactive;
      syncObservations = syncObservations.filter(
        (entry) => !targetMatches(entry.target, target),
      );
      syncObservations.push({
        target: { ...source.target },
        syncStatus,
        observedAtMs: getNowMs(),
        ...(source.instanceId ? { instanceId: source.instanceId } : {}),
        ...(source.slot ? { slot: source.slot } : {}),
        ...(lastSyncError ? { lastSyncError } : {}),
        lastReconcileAction: "mark-stale",
      });
      if (record) {
        rememberIdentity(record);
        records.delete(getRecordOwnerKey(record));
      }
      if (syncStatus === "deleted") {
        pendingProvisions = pendingProvisions.filter(
          (entry) => !entry.target || !targetMatches(entry.target, target),
        );
      }
      markDirty();
      return true;
    },
    markActiveByTarget(target) {
      const nowMs = getNowMs();
      for (const record of records.values()) {
        if (!targetMatches(record.target, target)) continue;
        record.status = "active";
        record.updatedAtMs = nowMs;
        record.syncStatus = "open";
        record.lastSyncObservedAtMs = nowMs;
        record.lastReconcileAction = "mark-active";
        delete record.lastError;
        delete record.lastSyncError;
        markDirty();
        return true;
      }
      return false;
    },
    renameByTarget(target, threadName, options) {
      if (hasWorkspaceRetirementConflict({ target })) return undefined;
      const nowMs = getNowMs();
      const normalizedThreadName =
        normalizeTelegramTopicTargetThreadName(threadName);
      if (!normalizedThreadName) return undefined;
      for (const record of records.values()) {
        if (!targetMatches(record.target, target)) continue;
        record.manualThreadName = normalizedThreadName;
        record.updatedAtMs = nowMs;
        for (const binding of workspaceBindings.values()) {
          if (!targetMatches(binding.target, target)) continue;
          const previousTitle =
            binding.displayTitle ??
            binding.manualThreadName ??
            binding.threadName;
          binding.manualThreadName = normalizedThreadName;
          binding.displayTitle =
            options?.updateDisplayTitle === false
              ? previousTitle
              : normalizedThreadName;
          binding.updatedAtMs = nowMs;
        }
        markDirty();
        return cloneRecord(record);
      }
      return undefined;
    },
    async renameByTargetAndPersist(target, threadName, options, isCurrent) {
      const name = normalizeTelegramTopicTargetThreadName(threadName);
      const path = getPath(),
        profile = activeProfile();
      const capturedTarget = { ...target };
      const current = () =>
        scopeMatches(path, profile) &&
        isCurrent() &&
        !hasWorkspaceRetirementConflict({ target: capturedTarget });
      if (!name || !current()) return undefined;
      const owners = Array.from(records.values()).filter((record) =>
        targetMatches(record.target, capturedTarget),
      );
      if (owners.length !== 1) return undefined;
      const candidate = {
        kind: "manual-name" as const,
        target: capturedTarget,
        owner: cloneRecord(owners[0]!),
        bindings: Array.from(workspaceBindings.values())
          .filter((binding) => targetMatches(binding.target, capturedTarget))
          .map(cloneWorkspaceBinding),
        threadName: name,
        updateDisplayTitle: options.updateDisplayTitle,
        isCurrent: current,
      };
      const published = await persistSnapshot(candidate);
      const renamed = records.get(getRecordOwnerKey(candidate.owner));
      if (
        !published ||
        !current() ||
        !renamed ||
        renamed.manualThreadName !== name
      )
        throw new Error(
          "Telegram Workspace manual-name publication lost its exact frame or authority.",
        );
      return cloneRecord(renamed);
    },
    async clearManualNameByTargetAndPersist(target, automaticTitle, isCurrent) {
      const title = normalizeTelegramTopicTargetThreadName(automaticTitle);
      const path = getPath(),
        profile = activeProfile(),
        capturedTarget = { ...target };
      const current = () =>
        scopeMatches(path, profile) &&
        isCurrent() &&
        !hasWorkspaceRetirementConflict({ target: capturedTarget });
      if (!title || !current()) return undefined;
      const owners = Array.from(records.values()).filter((record) =>
        targetMatches(record.target, capturedTarget),
      );
      const bindings = Array.from(workspaceBindings.values()).filter(
        (binding) => targetMatches(binding.target, capturedTarget),
      );
      if (owners.length !== 1 || bindings.length !== 1) return undefined;
      const candidate = {
        kind: "manual-name" as const,
        target: capturedTarget,
        owner: cloneRecord(owners[0]!),
        bindings: bindings.map(cloneWorkspaceBinding),
        automaticTitle: title,
        isCurrent: current,
      };
      const published = await persistSnapshot(candidate);
      const reset = records.get(getRecordOwnerKey(candidate.owner));
      const binding = workspaceBindings.get(
        getWorkspaceBindingMapKey(candidate.bindings[0]!),
      );
      if (
        !published ||
        !current() ||
        !reset ||
        reset.manualThreadName !== undefined ||
        !binding ||
        binding.manualThreadName !== undefined ||
        binding.displayTitle !== title
      )
        throw new Error(
          "Telegram Workspace manual-name reset publication lost its exact frame or authority.",
        );
      return cloneRecord(reset);
    },
    clearManualNameByTarget(target, automaticTitle) {
      if (hasWorkspaceRetirementConflict({ target })) return undefined;
      const title = normalizeTelegramTopicTargetThreadName(automaticTitle);
      if (!title) return undefined;
      const nowMs = getNowMs();
      for (const record of records.values()) {
        if (!targetMatches(record.target, target)) continue;
        delete record.manualThreadName;
        record.updatedAtMs = nowMs;
        for (const binding of workspaceBindings.values()) {
          if (!targetMatches(binding.target, target)) continue;
          delete binding.manualThreadName;
          binding.displayTitle = title;
          binding.updatedAtMs = nowMs;
        }
        markDirty();
        return cloneRecord(record);
      }
      return undefined;
    },
    claimReusableTarget(instanceId, threadName) {
      const nowMs = getNowMs();
      const candidates = Array.from(records.values())
        .filter((record) => {
          if (record.instanceId) return false;
          if (!record.slot || !/^[A-Z]$/u.test(record.slot)) return false;
          if (record.slot === "A") return false;
          if (record.status !== "pending") return false;
          return !Array.from(records.values()).some(
            (other) =>
              other !== record &&
              other.slot === record.slot &&
              (other.status === "active" || other.status === "starting"),
          );
        })
        .sort((left, right) => {
          const leftSlot = left.slot ?? "Z";
          const rightSlot = right.slot ?? "Z";
          if (leftSlot !== rightSlot) return leftSlot.localeCompare(rightSlot);
          return left.createdAtMs - right.createdAtMs;
        });
      const record = candidates[0];
      if (!record) return undefined;
      record.status = "active";
      record.instanceId = instanceId;
      record.updatedAtMs = nowMs;
      if (
        !record.threadName &&
        threadName &&
        isTelegramTopicThreadNameValidForSlot(threadName, record.slot)
      )
        record.threadName = threadName;
      delete record.lastError;
      rememberIdentity(record);
      markDirty();
      return cloneRecord(record);
    },
    allocateSlot(profileKey, preferredSlot, workspaceBindingKey, options) {
      if (workspaceRetirementCommitInFlight) return undefined;
      const externalReservedSlots = captureExternalReservedSlots("allocation");
      if (!externalReservedSlots) return undefined;
      const isExternalSlotOccupied = (slot: string): boolean =>
        externalReservedSlots.includes(slot);
      const ownerKey = getTelegramThreadOwnerKey(
        getTelegramThreadOwnerFromProfileKey(profileKey),
      );
      const existing = records.get(ownerKey) ?? records.get(profileKey);
      const nowMs = getNowMs();
      const isWorkspaceSlotOccupied = (slot: string): boolean =>
        Array.from(workspaceBindings.values()).some(
          (binding) =>
            binding.bindingKey !== workspaceBindingKey && binding.slot === slot,
        );
      const isWorkspaceClaimSlotOccupied = (slot: string): boolean =>
        Array.from(workspaceClaims.values()).some(
          (claim) =>
            claim.identity.bindingKey !== workspaceBindingKey &&
            claim.identity.slot === slot,
        );
      if (
        existing?.slot &&
        ThreadReconciler.isCurrentThreadRecord(existing) &&
        !options?.excludeCurrentRecord
      ) {
        const bindingConflict = Array.from(workspaceBindings.values()).some(
          (binding) =>
            binding.bindingKey !== workspaceBindingKey &&
            binding.slot === existing.slot &&
            !targetMatches(binding.target, existing.target),
        );
        const claimConflict = Array.from(workspaceClaims.values()).some(
          (claim) =>
            claim.identity.bindingKey !== workspaceBindingKey &&
            claim.identity.slot === existing.slot &&
            claim.instanceId !== existing.instanceId,
        );
        return bindingConflict ||
          claimConflict ||
          isExternalSlotOccupied(existing.slot)
          ? undefined
          : existing.slot;
      }
      if (workspaceBindingKey) {
        const claim = Array.from(workspaceClaims.values()).find(
          (claim) => claim.identity.bindingKey === workspaceBindingKey,
        );
        const slot = claim?.identity.slot;
        if (!slot) return undefined;
        const foreignClaim = Array.from(workspaceClaims.values()).some(
          (other) => other !== claim && other.identity.slot === slot,
        );
        const foreignBinding = Array.from(workspaceBindings.values()).some(
          (binding) =>
            binding.bindingKey !== workspaceBindingKey && binding.slot === slot,
        );
        if (
          foreignClaim ||
          foreignBinding ||
          isExternalSlotOccupied(slot) ||
          isTelegramTopicTargetSlotOccupied(
            slot,
            records,
            reservations,
            pendingProvisions,
            nowMs,
          )
        )
          return undefined;
        return slot;
      }
      if (
        preferredSlot &&
        !isExternalSlotOccupied(preferredSlot) &&
        !isWorkspaceSlotOccupied(preferredSlot) &&
        !isWorkspaceClaimSlotOccupied(preferredSlot) &&
        !isTelegramTopicTargetSlotOccupied(
          preferredSlot,
          records,
          reservations,
          pendingProvisions,
          nowMs,
        )
      ) {
        return preferredSlot;
      }
      const next = getNextMonotonicSlot(
        records,
        reservations,
        pendingProvisions,
        nowMs,
        botState.lastSlot,
      );
      if (
        next &&
        !isExternalSlotOccupied(next) &&
        !isWorkspaceSlotOccupied(next) &&
        !isWorkspaceClaimSlotOccupied(next)
      )
        return next;
      return Array.from(TELEGRAM_WORKSPACE_SLOTS, (slot) =>
        slot.toUpperCase(),
      ).find(
        (slot) =>
          !isExternalSlotOccupied(slot) &&
          !isWorkspaceSlotOccupied(slot) &&
          !isWorkspaceClaimSlotOccupied(slot) &&
          !isTelegramTopicTargetSlotOccupied(
            slot,
            records,
            reservations,
            pendingProvisions,
            nowMs,
          ),
      );
    },
  };
}

function isTelegramTopicTargetSlotOccupied(
  slot: string,
  records: Map<string, TelegramTopicTargetRecord>,
  reservations: readonly TelegramThreadReservation[] = [],
  pendingProvisions: readonly TelegramThreadPendingProvision[] = [],
  nowMs = Date.now(),
): boolean {
  for (const record of records.values()) {
    if (record.slot === slot && ThreadReconciler.isCurrentThreadRecord(record))
      return true;
  }
  for (const reservation of reservations) {
    if (
      reservation.expiresAtMs !== undefined &&
      reservation.expiresAtMs <= nowMs
    )
      continue;
    if (reservation.slot === slot) return true;
  }
  for (const provision of pendingProvisions) {
    if (
      provision.status !== "ambiguous" &&
      provision.expiresAtMs !== undefined &&
      provision.expiresAtMs <= nowMs
    )
      continue;
    if (provision.slot === slot) return true;
  }
  return false;
}

function listOccupiedTelegramThreadIdentities(input: {
  records: readonly TelegramTopicTargetRecord[];
  workspaceBindings?: readonly TelegramWorkspaceThreadBinding[];
  pendingProvisions?: readonly TelegramThreadPendingProvision[];
  exceptTarget?: TelegramTarget;
  exceptWorkspaceBindingKey?: string;
}): string[] {
  const occupied = new Set<string>();
  const add = (threadName: string | undefined): void => {
    if (!threadName) return;
    occupied.add(getTelegramTopicIdentityName(threadName));
  };
  for (const record of input.records) {
    if (!ThreadReconciler.isCurrentThreadRecord(record)) continue;
    if (input.exceptTarget && targetMatches(record.target, input.exceptTarget))
      continue;
    add(record.manualThreadName);
    add(record.threadName);
  }
  for (const binding of input.workspaceBindings ?? []) {
    if (binding.bindingKey === input.exceptWorkspaceBindingKey) continue;
    if (input.exceptTarget && targetMatches(binding.target, input.exceptTarget))
      continue;
    add(binding.manualThreadName);
    add(binding.threadName);
  }
  for (const pending of input.pendingProvisions ?? []) {
    if (
      input.exceptTarget &&
      pending.target &&
      targetMatches(pending.target, input.exceptTarget)
    ) {
      continue;
    }
    add(pending.threadName);
  }
  return Array.from(occupied);
}

function getNextTelegramThreadNamePaletteSlot(
  records: readonly TelegramTopicTargetRecord[],
  fallbackSlot: string | undefined,
): string | undefined {
  let maxCode = "A".charCodeAt(0) - 1;
  for (const record of records) {
    if (!ThreadReconciler.isCurrentThreadRecord(record) || !record.threadName)
      continue;
    const identity = getTelegramTopicIdentityName(record.threadName);
    const first = identity[0];
    if (!first || !/^[A-Z]$/.test(first)) continue;
    maxCode = Math.max(maxCode, first.charCodeAt(0));
  }
  if (maxCode < "A".charCodeAt(0)) return fallbackSlot;
  let code = maxCode + 1;
  if (code > "Z".charCodeAt(0)) code = "A".charCodeAt(0);
  return String.fromCharCode(code);
}

/** Pure stored Thread target: a numeric chat and integer Thread id; any other shape is absent. */
function parseStoredThreadTarget(
  value: unknown,
): (TelegramTarget & { threadId: number }) | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { chatId, threadId } = value as Record<string, unknown>;
  return typeof chatId === "number" &&
    typeof threadId === "number" &&
    Number.isInteger(threadId)
    ? { chatId, threadId }
    : undefined;
}

export interface TelegramOwnTopicProvisionDeps {
  getAllowedUserId: () => number | undefined;
  instanceId: string;
  cwd?: string;
  telegramProfile?: string;
  requestedThreadName?: string;
  preferredSlot?: string;
  workspaceBindingKey?: string;
  resolveInitialWorkspaceDisplayTitle?: (
    binding: TelegramWorkspaceDisplayBinding,
  ) => string | undefined;
  getNowMs?: () => number;
  getRandom?: () => number;
  getCurrentLeaderEpoch?: () => number | string | undefined;
  getThreadReconciliationMachineState?: () =>
    ThreadReconciler.ThreadReconciliationMachineState | undefined;
  recordThreadReconciliationPlan?: (
    plan: ThreadReconciler.ThreadReconciliationPlan,
  ) => void;
  store: TelegramTopicTargetStore;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
  ) => Promise<TResponse>;
  recordEvent: (
    category: string,
    message: string,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramOwnTopicProvisionResult {
  target: TelegramTarget & { threadId: number };
  slot: string;
  threadName?: string;
  displayTitle?: string;
  reused: boolean;
}

/**
 * Provision a topic for the bus leader's own use (slot A).
 * This is a thread-binding primitive; sync policy decides when startup/connect
 * should call it to ensure the leader has a visible working thread.
 */
export async function provisionOwnBusTopic(
  deps: TelegramOwnTopicProvisionDeps,
): Promise<TelegramOwnTopicProvisionResult | undefined> {
  const chatId = deps.getAllowedUserId();
  let profileKey = getTelegramThreadOwnerKey({
    kind: "leader",
    cwd: deps.cwd,
    instanceId: deps.instanceId,
    telegramProfile: deps.telegramProfile,
  });
  if (typeof chatId !== "number") return undefined;
  await deps.store.load();
  const reservationCleanupPorts = {
    isCleanupTargetProtected: createTelegramCleanupTargetProtection(deps.store),
    callApi: deps.callApi,
    markStaleByTarget: (
      target: TelegramTarget & { threadId: number },
      syncStatus?: "closed" | "deleted",
      lastSyncError?: string,
    ) => deps.store.markStaleByTarget(target, syncStatus, lastSyncError),
    removePendingProvisionById: (id: string) =>
      deps.store.removePendingProvision(id),
    persist: () => deps.store.persist(),
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    recordRuntimeEvent(
      category: string,
      error: unknown,
      details?: Record<string, unknown>,
    ) {
      deps.recordEvent(
        category,
        error instanceof Error ? error.message : String(error),
        details,
      );
    },
  };
  const reservationCleanupNowMs = Date.now();
  const reservationsBeforeCleanup = deps.store.listReservations();
  const reservationCleanupPlan = ThreadReconciler.planThreadReconciliation({
    nowMs: reservationCleanupNowMs,
    currentLeaderEpoch: deps.getCurrentLeaderEpoch?.(),
    previousState: deps.getThreadReconciliationMachineState?.(),
    records: deps.store.list(),
    reservations: reservationsBeforeCleanup,
    pendingProvisions: deps.store.listPendingProvisions(),
    proactiveReservationCleanup: true,
  });
  deps.recordThreadReconciliationPlan?.(reservationCleanupPlan);
  const reservationCleanupApplyStartedAtMs = Date.now();
  await ThreadReconciler.applyThreadReconciliationPlan(
    reservationCleanupPlan,
    reservationCleanupPorts,
  );
  deps.recordEvent("bus", "Bus leader reservation cleanup reconciled", {
    phase: "leader-topic-reservation-cleanup-duration",
    durationMs: Date.now() - reservationCleanupApplyStartedAtMs,
    actions: reservationCleanupPlan.actions.length,
  });
  const nowMs = Date.now();
  const currentLeaderOwner: TelegramThreadOwner = {
    kind: "leader",
    cwd: deps.cwd,
    instanceId: deps.instanceId,
    ...(deps.telegramProfile ? { telegramProfile: deps.telegramProfile } : {}),
  };
  const leaderSessionHandoff = getTelegramLeaderSessionHandoff();
  if (
    isTelegramLeaderSessionHandoffFresh(leaderSessionHandoff) &&
    leaderSessionHandoff.profileKey === profileKey
  ) {
    const existingHandoffRecord = deps.store
      .list()
      .find((record) =>
        targetMatches(record.target, leaderSessionHandoff.target),
      );
    deps.store.upsert({
      profileKey,
      owner: currentLeaderOwner,
      target: { ...leaderSessionHandoff.target },
      status: "active",
      createdAtMs:
        existingHandoffRecord?.createdAtMs ?? leaderSessionHandoff.createdAtMs,
      updatedAtMs: nowMs,
      threadName:
        existingHandoffRecord?.threadName ?? leaderSessionHandoff.threadName,
      instanceId: deps.instanceId,
      slot: existingHandoffRecord?.slot ?? leaderSessionHandoff.slot,
      ...(existingHandoffRecord?.syncStatus
        ? { syncStatus: existingHandoffRecord.syncStatus }
        : {}),
      ...(existingHandoffRecord?.lastSyncObservedAtMs !== undefined
        ? {
            lastSyncObservedAtMs: existingHandoffRecord.lastSyncObservedAtMs,
          }
        : {}),
      lastReconcileAction: "leader-session-handoff-restored",
    });
    await deps.store.persist();
    setTelegramLeaderSessionHandoff(undefined);
    deps.recordEvent("bus", "Bus leader session handoff restored", {
      phase: "leader-session-handoff-restore",
      chatId: leaderSessionHandoff.target.chatId,
      threadId: leaderSessionHandoff.target.threadId,
      slot: existingHandoffRecord?.slot ?? leaderSessionHandoff.slot,
      threadName:
        existingHandoffRecord?.threadName ?? leaderSessionHandoff.threadName,
      previousInstanceId: leaderSessionHandoff.instanceId,
      instanceId: deps.instanceId,
    });
  } else if (leaderSessionHandoff) {
    setTelegramLeaderSessionHandoff(undefined);
  }
  const recordsBeforePreviousLeaderCleanup = deps.store.list();
  const previousLeaderCleanupPlan = ThreadReconciler.planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: deps.getCurrentLeaderEpoch?.(),
    previousState: deps.getThreadReconciliationMachineState?.(),
    records: recordsBeforePreviousLeaderCleanup.map((record) => ({
      ...record,
      ownerKind: record.owner?.kind,
    })),
    pendingProvisions: deps.store.listPendingProvisions(),
    previousLeaderCleanup: { currentInstanceId: deps.instanceId },
  });
  deps.recordThreadReconciliationPlan?.(previousLeaderCleanupPlan);
  for (const action of previousLeaderCleanupPlan.actions) {
    if (action.kind !== "close-delete-previous-leader-topic") continue;
    const record = recordsBeforePreviousLeaderCleanup.find((candidate) =>
      targetMatches(candidate.target, action.target),
    );
    if (!record) continue;
    const isSameProfile = record.profileKey === profileKey;
    if (isSameProfile) {
      deps.recordEvent("bus", "Bus leader same-profile topic preserved", {
        phase: "leader-topic-same-profile-preserve",
        chatId: record.target.chatId,
        threadId: record.target.threadId,
        slot: record.slot,
        previousInstanceId: record.instanceId,
        instanceId: deps.instanceId,
        profileKey,
      });
      continue;
    }
    if (isSameTelegramProcessInstance(record.instanceId, deps.instanceId)) {
      deps.store.upsert({
        ...record,
        profileKey,
        owner: currentLeaderOwner,
        status: "active",
        instanceId: deps.instanceId,
        updatedAtMs: nowMs,
        lastError: undefined,
        lastReconcileAction: "leader-topic-same-process-preserve",
      });
      deps.recordEvent("bus", "Bus leader same-process topic preserved", {
        phase: "leader-topic-same-process-preserve",
        chatId: record.target.chatId,
        threadId: record.target.threadId,
        slot: record.slot,
        previousInstanceId: record.instanceId,
        instanceId: deps.instanceId,
        profileKey,
      });
      continue;
    }
    const previousLeaderCleanupStartedAtMs = Date.now();
    const isCleanupTargetProtected = createTelegramCleanupTargetProtection(
      deps.store,
      record,
    );
    const cleanup = await ThreadReconciler.applyThreadReconciliationPlan(
      { actions: [action] },
      { ...reservationCleanupPorts, isCleanupTargetProtected },
    );
    deps.recordEvent("bus", "Bus leader previous-topic cleanup applied", {
      phase: "leader-topic-previous-cleanup-duration",
      durationMs: Date.now() - previousLeaderCleanupStartedAtMs,
      chatId: record.target.chatId,
      threadId: record.target.threadId,
      slot: record.slot,
    });
    if (
      deps.getCurrentLeaderEpoch &&
      (action.leaderEpoch === undefined ||
        deps.getCurrentLeaderEpoch() !== action.leaderEpoch)
    ) {
      deps.recordEvent(
        "bus",
        "Skipped previous-topic local cleanup after leader epoch loss",
        {
          phase: "leader-topic-previous-cleanup-stale-epoch-skip",
          actionLeaderEpoch: action.leaderEpoch,
          currentLeaderEpoch: deps.getCurrentLeaderEpoch(),
          chatId: record.target.chatId,
          threadId: record.target.threadId,
        },
      );
      throw new Error(
        "Telegram leader ownership changed during topic reconciliation.",
      );
    }
    if (cleanup.incompleteActions?.length) {
      throw new Error(
        "Previous Telegram leader topic deletion was not confirmed.",
      );
    }
    if (isCleanupTargetProtected(action.target, action)) continue;
    deps.store.markStaleByTarget(record.target);
    if (record.slot) {
      deps.store.reserveThread({
        target: record.target,
        slot: record.slot,
        reason: "previous-process-cleaned-without-visible-probe",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + TELEGRAM_THREAD_RESERVATION_TTL_MS,
        instanceId: record.instanceId,
        lastReconcileAction: "leader-topic-previous-instance-cleaned-no-probe",
      });
    }
    deps.store.setBotState({
      threadMode: "enabled",
      updatedAtMs: nowMs,
      lastReconcileAction: "leader-topic-next-slot-after-unprobed-previous",
    });
    deps.recordEvent(
      "bus",
      "Bus leader previous-process topic reserved after cleanup without visible probe",
      {
        phase: "leader-topic-previous-instance-reserve-no-probe",
        chatId: record.target.chatId,
        threadId: record.target.threadId,
        slot: record.slot,
        previousInstanceId: record.instanceId,
        instanceId: deps.instanceId,
      },
    );
  }
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: chatId,
    store: deps.store,
    callApi: deps.callApi,
    getNowMs: deps.getNowMs,
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    getRandom: deps.getRandom,
    resolveInitialWorkspaceDisplayTitle:
      deps.resolveInitialWorkspaceDisplayTitle,
    claimPendingTargets: false,
  });
  let result = await provision({
    instanceId: deps.instanceId,
    owner: currentLeaderOwner,
    profileKey,
    ...(deps.requestedThreadName
      ? { threadName: deps.requestedThreadName }
      : {}),
    ...(deps.preferredSlot ? { preferredSlot: deps.preferredSlot } : {}),
    ...(deps.workspaceBindingKey
      ? {
          workspaceBindingKey: deps.workspaceBindingKey,
          ...(deps.cwd ? { workspaceCwd: deps.cwd } : {}),
        }
      : {}),
  });
  if (result.reused) {
    // Reused topics may already have a human-chosen Telegram title. Do not edit
    // them during leader startup: startup reconciliation must not reset a named
    // topic back to its bare slot or create redundant "renamed the thread" service
    // messages. Also do not probe with Bot API chat actions: every chat action is
    // user-visible as native typing/activity, so reload would falsely signal that
    // the agent is working. Treat the reused binding as optimistically open;
    // ordinary target-scoped sends still detect stale topics and trigger the
    // stale-api-error reconciliation path when real delivery happens.
    const nowMs = Date.now();
    deps.store.upsert({
      ...result.record,
      syncStatus: "open",
      lastSyncObservedAtMs: nowMs,
      lastReconcileAction: "leader-startup-skip-probe",
    });
  }
  deps.store.setBotState({
    threadMode: "enabled",
    updatedAtMs: Date.now(),
    lastReconcileAction: result.reused
      ? "leader-startup-skip-probe"
      : "leader-topic-created",
  });
  await deps.store.persist();
  deps.recordEvent("bus", "Bus leader own topic assigned", {
    phase: "leader-topic",
    chatId: result.target.chatId,
    threadId: result.target.threadId,
    slot: result.record.slot,
    threadName: result.record.threadName,
    reused: result.reused,
  });
  if (!result.record.slot) {
    throw new Error("Telegram Thread slot authority is unavailable.");
  }
  return {
    target: result.target,
    slot: result.record.slot,
    ...(result.record.threadName
      ? { threadName: result.record.threadName }
      : {}),
    ...(result.displayTitle ? { displayTitle: result.displayTitle } : {}),
    reused: result.reused,
  };
}

export interface TelegramInstanceThreadIdentityCandidate {
  target?: TelegramTarget;
  slot?: string;
  threadName?: string;
}

export function resolveTelegramInstanceThreadIdentity(options: {
  target?: TelegramTarget;
  follower?: TelegramInstanceThreadIdentityCandidate;
  leader?: TelegramInstanceThreadIdentityCandidate;
  record?: TelegramTopicTargetRecord;
}): TelegramInstanceThreadIdentityCandidate {
  const targetMatchesCandidate = (
    candidate: TelegramInstanceThreadIdentityCandidate | undefined,
  ) => {
    if (!candidate) return false;
    if (!options.target) return true;
    return (
      !!candidate.target && targetMatches(candidate.target, options.target)
    );
  };
  const local = targetMatchesCandidate(options.follower)
    ? options.follower
    : targetMatchesCandidate(options.leader)
      ? options.leader
      : undefined;
  const record =
    options.record &&
    (!options.target || targetMatches(options.record.target, options.target))
      ? options.record
      : undefined;
  return {
    ...((local?.target ?? record?.target)
      ? { target: local?.target ?? record?.target }
      : {}),
    ...((local?.slot ?? record?.slot)
      ? { slot: local?.slot ?? record?.slot }
      : {}),
    ...((local?.threadName ?? record?.threadName)
      ? { threadName: local?.threadName ?? record?.threadName }
      : {}),
  };
}

export interface TelegramWorkspaceThreadRenameAuthority {
  context: unknown;
  sessionId?: string;
  sessionGeneration: number;
  cwd?: string;
  profileName?: string;
  botToken?: string;
  operatorUserId?: number;
  leaderEpoch?: string | number;
  ownsDirectDelivery: boolean;
  followerRegistered: boolean;
  localTarget?: TelegramTarget;
  localSlot?: string;
}

interface TelegramWorkspaceThreadNameRecipientDeps {
  store: TelegramTopicTargetStore;
  instanceId: string;
  target: TelegramTarget;
  assertAuthority: () => void;
  getAuthority: () => TelegramWorkspaceThreadRenameAuthority;
}

function captureTelegramWorkspaceThreadNameRecipient(
  deps: TelegramWorkspaceThreadNameRecipientDeps,
  operation: "rename" | "reset",
) {
  const {
    store,
    instanceId,
    assertAuthority: assertCaller,
    getAuthority,
  } = deps;
  const target = { ...deps.target };
  assertCaller();
  const capture = () => {
    const { context, cwd, ...identity } = getAuthority();
    return {
      context,
      identity: {
        ...identity,
        cwd: cwd && normalizeTelegramWorkspacePath(cwd),
        localTarget: identity.localTarget && { ...identity.localTarget },
      },
    };
  };
  const captured = capture(),
    authority = captured.identity;
  const record = findCurrentTelegramInstanceThreadRecord({
    records: store.list(),
    instanceId,
  });
  const bindings = store
    .listWorkspaceBindings()
    .filter(
      (binding) =>
        binding.cwd === authority.cwd &&
        binding.sessionId === authority.sessionId &&
        targetMatches(binding.target, target),
    );
  const binding = bindings[0];
  if (
    !captured.context ||
    !authority.sessionId ||
    !authority.cwd ||
    !authority.botToken ||
    authority.operatorUserId !== target.chatId ||
    authority.leaderEpoch === undefined ||
    !authority.ownsDirectDelivery ||
    authority.followerRegistered ||
    bindings.length !== 1 ||
    !binding?.slot ||
    !record ||
    binding.slot !== record.slot ||
    authority.localSlot !== binding.slot ||
    !authority.localTarget ||
    !targetMatches(authority.localTarget, target)
  )
    throw new Error(
      `Telegram Workspace Thread ${operation} recipient authority is unavailable.`,
    );
  const observation =
    operation === "reset"
      ? store.captureWorkspaceThreadResetObservation(binding, record)
      : undefined;
  const observeRename =
    operation === "rename"
      ? store.captureWorkspaceThreadRenameObservation(binding, record)
      : undefined;
  const observeIdentity = observation?.isCurrent ?? observeRename!,
    slot = binding.slot;
  const assertAuthority = () => {
    assertCaller();
    const current = capture();
    if (
      current.context !== captured.context ||
      !isDeepStrictEqual(current.identity, captured.identity) ||
      !observeIdentity()
    )
      throw new Error(
        `Telegram Workspace Thread ${operation} lost recipient authority.`,
      );
    // Canonical/supplied observations may synchronously revoke the captured caller or Pi recipient.
    const after = capture();
    assertCaller();
    if (
      after.context !== captured.context ||
      !isDeepStrictEqual(after.identity, captured.identity)
    )
      throw new Error(
        `Telegram Workspace Thread ${operation} lost recipient authority.`,
      );
  };
  assertAuthority();
  return {
    assertAuthority,
    target,
    slot,
    observeResult: observation?.isResultCurrent ?? observeRename!,
  };
}

/** Prepared recipient identity/result fences; callers retain Workspace admission and transport effects. */
export function createTelegramWorkspaceThreadRenameRecipient(
  deps: TelegramWorkspaceThreadNameRecipientDeps,
): {
  assertAuthority: () => void;
  assertResult: (result: TelegramTopicTargetRecord) => void;
} {
  const { assertAuthority, target, slot, observeResult } =
    captureTelegramWorkspaceThreadNameRecipient(deps, "rename");
  return {
    assertAuthority,
    assertResult(result) {
      assertAuthority();
      if (
        !result.manualThreadName ||
        result.slot !== slot ||
        !targetMatches(result.target, target) ||
        !observeResult(result.manualThreadName)
      )
        throw new Error(
          "Telegram Workspace Thread rename result is no longer current.",
        );
      assertAuthority();
    },
  };
}

/** Exact automatic-title/absent-name result fences, separate from recipient identity and issued effects. */
export function createTelegramWorkspaceThreadResetRecipient(
  deps: TelegramWorkspaceThreadNameRecipientDeps,
): {
  assertAuthority: () => void;
  assertResult: (automaticTitle: string) => void;
} {
  const { assertAuthority, observeResult } =
    captureTelegramWorkspaceThreadNameRecipient(deps, "reset");
  return {
    assertAuthority,
    assertResult(title) {
      assertAuthority();
      if (!observeResult(title))
        throw new Error(
          "Telegram Workspace Thread reset result is no longer current.",
        );
      assertAuthority();
    },
  };
}

export interface TelegramLeaderThreadStateRuntime {
  getTarget(): TelegramTarget | undefined;
  getIdentity(): TelegramInstanceThreadIdentityCandidate | undefined;
  set(
    input: TelegramInstanceThreadIdentityCandidate & { target: TelegramTarget },
  ): void;
  clear(): void;
}

export function createTelegramLeaderThreadStateRuntime(options: { onTargetChanged?: () => void } = {}): TelegramLeaderThreadStateRuntime {
  let identity:
    | (TelegramInstanceThreadIdentityCandidate & { target: TelegramTarget })
    | undefined;
  return {
    getTarget: () => identity?.target,
    getIdentity: () => identity,
    set(input) {
      const previous = identity?.target;
      identity = { ...input, target: { ...input.target } };
      if (previous?.chatId !== identity.target.chatId || previous?.threadId !== identity.target.threadId) options.onTargetChanged?.();
    },
    clear() {
      if (!identity) return;
      identity = undefined;
      options.onTargetChanged?.();
    },
  };
}

export interface TelegramCurrentInstanceThreadRuntime {
  findRecord(): TelegramTopicTargetRecord | undefined;
  getRecord(): TelegramTopicTargetRecord | undefined;
  getIdentity(target?: TelegramTarget): TelegramInstanceThreadIdentityCandidate;
  getRestorationIdentity(): TelegramInstanceThreadIdentityCandidate;
}

export interface TelegramCurrentInstanceThreadRuntimeDeps {
  instanceId: string;
  listRecords(): readonly TelegramTopicTargetRecord[];
  getPreferredTarget(): TelegramTarget | undefined;
  getFollower():
    | (TelegramInstanceThreadIdentityCandidate & { registered: boolean })
    | undefined;
  getLeader(): TelegramInstanceThreadIdentityCandidate | undefined;
}

export function createTelegramCurrentInstanceThreadRuntime(
  deps: TelegramCurrentInstanceThreadRuntimeDeps,
): TelegramCurrentInstanceThreadRuntime {
  const findRecord = function (): TelegramTopicTargetRecord | undefined {
    return findCurrentTelegramInstanceThreadRecord({
      records: deps.listRecords(),
      instanceId: deps.instanceId,
      preferredTarget: deps.getPreferredTarget(),
    });
  };
  const getRecord = function (): TelegramTopicTargetRecord | undefined {
    const record = findRecord();
    const follower = deps.getFollower();
    if (record?.owner?.kind === "manual-follower" && !follower?.registered) {
      return undefined;
    }
    return record;
  };
  return {
    findRecord,
    getRecord,
    getIdentity(target) {
      const follower = deps.getFollower();
      const record = target
        ? findCurrentTelegramInstanceThreadRecord({
            records: deps.listRecords(),
            instanceId: deps.instanceId,
            preferredTarget: target,
          })
        : getRecord();
      return resolveTelegramInstanceThreadIdentity({
        target,
        follower: follower?.registered ? follower : undefined,
        leader: deps.getLeader(),
        record,
      });
    },
    getRestorationIdentity() {
      const follower = deps.getFollower();
      return resolveTelegramInstanceThreadIdentity({
        follower: follower?.registered ? follower : undefined,
        leader: deps.getLeader(),
        record: findRecord(),
      });
    },
  };
}

export function findCurrentTelegramInstanceThreadRecord(options: {
  records: readonly TelegramTopicTargetRecord[];
  instanceId: string;
  preferredTarget?: TelegramTarget;
}): TelegramTopicTargetRecord | undefined {
  const target = options.preferredTarget;
  if (typeof target?.threadId === "number") {
    const targetRecord = options.records.find((record) => {
      return (
        record.target.chatId === target.chatId &&
        record.target.threadId === target.threadId
      );
    });
    if (targetRecord) return targetRecord;
  }
  return options.records.find((record) => {
    return (
      record.instanceId === options.instanceId && record.status === "active"
    );
  });
}

export interface TelegramThreadStatusProjectionRuntime {
  getBusRole(): "leader" | "follower" | undefined;
  getBusFollowers(): ReturnType<typeof listTelegramThreadStatusFollowers>;
  getLocalBus(): {
    leaderSocketPath: string;
    leaderTransport: "socket" | "pipe";
    followerSocketPath: string;
    followerTransport: "socket" | "pipe";
    followerRegistered: boolean;
    followerTarget?: TelegramTarget;
    followerSlot?: string;
    followerThreadName?: string;
    leaderProtocol?: {
      protocolVersion: number;
      runtimeBuild: string;
      capabilities: string[];
    };
  };
  getTopicTargets(): ReturnType<typeof listTelegramThreadStatusTargets>;
  getThreadReservations(): ReturnType<
    typeof listTelegramThreadStatusReservations
  >;
  getTopicSyncObservations(): ReturnType<
    typeof listTelegramThreadStatusObservations
  >;
  getInstanceSlot(): string | undefined;
  getInstanceThreadName(): string | undefined;
}

export interface TelegramThreadStatusProjectionRuntimeDeps {
  getThreadMode(): "unknown" | "enabled" | "disabled";
  isBusPollingStarted(): boolean;
  isFollowerRegistered(): boolean;
  listFollowers(): readonly TelegramThreadStatusFollowerView[];
  listRecords(): readonly TelegramTopicTargetRecord[];
  listReservations(): readonly TelegramThreadReservation[];
  listSyncObservations(): readonly TelegramTopicSyncObservation[];
  getLeaderSocketPath(): string;
  getFollowerSocketPath(): string;
  getTransportKind(path: string): "socket" | "pipe";
  getFollowerTarget(): TelegramTarget | undefined;
  getFollowerSlot(): string | undefined;
  getFollowerThreadName(): string | undefined;
  getLeaderProtocol?():
    | {
        protocolVersion: number;
        runtimeBuild: string;
        capabilities: string[];
      }
    | undefined;
  getCurrentIdentity(): TelegramInstanceThreadIdentityCandidate;
  getDisplayTitle?: (target: TelegramTarget) => string | undefined;
}

export function createTelegramThreadStatusProjectionRuntime(
  deps: TelegramThreadStatusProjectionRuntimeDeps,
): TelegramThreadStatusProjectionRuntime {
  return {
    getBusRole() {
      if (deps.getThreadMode() === "disabled") return undefined;
      if (deps.isBusPollingStarted()) return "leader";
      return deps.isFollowerRegistered() ? "follower" : undefined;
    },
    getBusFollowers() {
      return listTelegramThreadStatusFollowers({
        followers: deps.listFollowers(),
        records: deps.listRecords(),
      }).map((follower) => ({
        ...follower,
        threadName:
          (follower.target
            ? deps.getDisplayTitle?.(follower.target)
            : undefined) ?? follower.threadName,
      }));
    },
    getLocalBus() {
      const leaderSocketPath = deps.getLeaderSocketPath();
      const followerSocketPath = deps.getFollowerSocketPath();
      const leaderProtocol = deps.getLeaderProtocol?.();
      const followerTarget = deps.getFollowerTarget();
      return {
        leaderSocketPath,
        leaderTransport: deps.getTransportKind(leaderSocketPath),
        followerSocketPath,
        followerTransport: deps.getTransportKind(followerSocketPath),
        followerRegistered: deps.isFollowerRegistered(),
        followerTarget,
        followerSlot: deps.getFollowerSlot(),
        followerThreadName:
          (followerTarget
            ? deps.getDisplayTitle?.(followerTarget)
            : undefined) ?? deps.getFollowerThreadName(),
        ...(leaderProtocol ? { leaderProtocol } : {}),
      };
    },
    getTopicTargets: () =>
      listTelegramThreadStatusTargets(deps.listRecords()).map((record) => ({
        ...record,
        threadName: deps.getDisplayTitle?.(record.target) ?? record.threadName,
      })),
    getThreadReservations: () =>
      listTelegramThreadStatusReservations(deps.listReservations()),
    getTopicSyncObservations: () =>
      listTelegramThreadStatusObservations(deps.listSyncObservations()),
    getInstanceSlot() {
      if (deps.getThreadMode() === "disabled") return undefined;
      return deps.getCurrentIdentity().slot;
    },
    getInstanceThreadName() {
      if (deps.getThreadMode() === "disabled") return undefined;
      return deps.getCurrentIdentity().threadName;
    },
  };
}

export interface TelegramCurrentThreadAssemblyDeps {
  instanceId: string;
  listRecords: TelegramCurrentInstanceThreadRuntimeDeps["listRecords"];
  listWorkspaceBindings?: () => readonly TelegramWorkspaceThreadBinding[];
  /** Display-mode title for a binding whose tab has no acknowledged title yet (fresh, moved or reclaimed). */
  resolveAutomaticDisplayTitle?: (
    binding: TelegramWorkspaceThreadBinding,
  ) => string | undefined;
  getFollowerDisplayTitle?: () => string | undefined;
  getActiveTurnTarget(): TelegramTarget | undefined;
  getFollowerTarget(): TelegramTarget | undefined;
  isFollowerRegistered(): boolean;
  getFollowerSlot(): string | undefined;
  getFollowerThreadName(): string | undefined;
  getLeaderIdentity(): TelegramInstanceThreadIdentityCandidate | undefined;
  getLeaderTarget(): TelegramTarget | undefined;
  getLeaderProtocol?: TelegramThreadStatusProjectionRuntimeDeps["getLeaderProtocol"];
  status: Pick<
    TelegramThreadStatusProjectionRuntimeDeps,
    | "getThreadMode"
    | "isBusPollingStarted"
    | "listFollowers"
    | "listReservations"
    | "listSyncObservations"
    | "getLeaderSocketPath"
    | "getFollowerSocketPath"
    | "getTransportKind"
  >;
}

export interface TelegramCurrentThreadAssembly {
  getDisplayTitle: (target: TelegramTarget) => string | undefined;
  current: TelegramCurrentInstanceThreadRuntime;
  status: TelegramThreadStatusProjectionRuntime;
}

/** Own current-thread preference and its matching status projection. */
export function createTelegramCurrentThreadAssembly(
  deps: TelegramCurrentThreadAssemblyDeps,
): TelegramCurrentThreadAssembly {
  const getFollower = () => {
    const target = deps.getFollowerTarget();
    if (!target) return undefined;
    return {
      registered: deps.isFollowerRegistered(),
      target,
      slot: deps.getFollowerSlot(),
      threadName: deps.getFollowerThreadName(),
    };
  };
  const namedCurrent = createTelegramCurrentInstanceThreadRuntime({
    instanceId: deps.instanceId,
    listRecords: deps.listRecords,
    getPreferredTarget: () =>
      deps.getActiveTurnTarget() ??
      deps.getFollowerTarget() ??
      deps.getLeaderTarget(),
    getFollower,
    getLeader: deps.getLeaderIdentity,
  });
  const getDisplayTitle = (target: TelegramTarget): string | undefined => {
    const followerTarget = deps.getFollowerTarget();
    if (
      followerTarget &&
      targetMatches(followerTarget, target) &&
      deps.isFollowerRegistered()
    ) {
      return deps.getFollowerDisplayTitle?.();
    }
    const binding = deps
      .listWorkspaceBindings?.()
      .find((value) => targetMatches(value.target, target));
    return (
      binding?.manualThreadName ?? binding?.displayTitle ??
      (binding ? deps.resolveAutomaticDisplayTitle?.(binding) : undefined)
    );
  };
  const displayIdentity = (
    identity: TelegramInstanceThreadIdentityCandidate,
  ) => {
    const title = identity.target
      ? getDisplayTitle(identity.target)
      : undefined;
    return title ? { ...identity, threadName: title } : identity;
  };
  const current = {
    ...namedCurrent,
    getIdentity: (target?: TelegramTarget) =>
      displayIdentity(namedCurrent.getIdentity(target)),
  };
  return {
    getDisplayTitle,
    current,
    status: createTelegramThreadStatusProjectionRuntime({
      ...deps.status,
      isFollowerRegistered: deps.isFollowerRegistered,
      listRecords: deps.listRecords,
      getFollowerTarget: deps.getFollowerTarget,
      getFollowerSlot: deps.getFollowerSlot,
      getFollowerThreadName: deps.getFollowerThreadName,
      getLeaderProtocol: deps.getLeaderProtocol,
      getDisplayTitle,
      getCurrentIdentity: () =>
        displayIdentity(namedCurrent.getRestorationIdentity()),
    }),
  };
}

export interface TelegramThreadStatusFollowerView {
  instanceId: string;
  cwd?: string;
  lastHeartbeatMs: number;
  target?: TelegramTarget;
  protocol?: {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
}

function getTelegramThreadStatusName(
  record: TelegramTopicTargetRecord | undefined,
): string | undefined {
  if (!record) return undefined;
  if (
    record.threadName &&
    isTelegramTopicThreadNameValidForSlot(record.threadName, record.slot)
  )
    return record.threadName;
  return chooseTelegramThreadName({ slot: record.slot });
}

export function listTelegramThreadStatusFollowers(options: {
  followers: readonly TelegramThreadStatusFollowerView[];
  records: readonly TelegramTopicTargetRecord[];
}): Array<{
  instanceId: string;
  cwd?: string;
  lastHeartbeatMs: number;
  target?: TelegramTarget;
  protocol?: {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
  slot?: string;
  threadName?: string;
  status?: string;
}> {
  return options.followers.map((follower) => {
    const record = options.records.find((record) => {
      return (
        record.target.chatId === follower.target?.chatId &&
        record.target.threadId === follower.target?.threadId
      );
    });
    return {
      instanceId: follower.instanceId,
      cwd: follower.cwd,
      lastHeartbeatMs: follower.lastHeartbeatMs,
      target: follower.target,
      ...(follower.protocol ? { protocol: follower.protocol } : {}),
      slot: record?.slot,
      threadName: getTelegramThreadStatusName(record),
      status: record?.status,
    };
  });
}

export function listTelegramThreadStatusTargets(
  records: readonly TelegramTopicTargetRecord[],
): Array<{
  instanceId?: string;
  status: TelegramTopicTargetStatus;
  target: TelegramTarget & { threadId: number };
  slot?: string;
  threadName?: string;
  syncStatus?: TelegramTopicSyncStatus;
  lastSyncObservedAtMs?: number;
  lastSyncProbeAtMs?: number;
  lastSyncError?: string;
  lastReconcileAction?: string;
}> {
  return records.map((record) => {
    return {
      instanceId: record.instanceId,
      status: record.status,
      target: record.target,
      slot: record.slot,
      threadName: getTelegramThreadStatusName(record),
      syncStatus: record.syncStatus,
      lastSyncObservedAtMs: record.lastSyncObservedAtMs,
      lastSyncProbeAtMs: record.lastSyncProbeAtMs,
      lastSyncError: record.lastSyncError,
      lastReconcileAction: record.lastReconcileAction,
    };
  });
}

export function listTelegramThreadStatusReservations(
  reservations: readonly TelegramThreadReservation[],
): Array<{
  target: TelegramTarget & { threadId: number };
  slot: string;
  reason: string;
  instanceId?: string;
  expiresAtMs?: number;
  lastReconcileAction?: string;
}> {
  return reservations.map((reservation) => {
    return {
      target: reservation.target,
      slot: reservation.slot,
      reason: reservation.reason,
      instanceId: reservation.instanceId,
      expiresAtMs: reservation.expiresAtMs,
      lastReconcileAction: reservation.lastReconcileAction,
    };
  });
}

export function listTelegramThreadStatusObservations(
  observations: readonly TelegramTopicSyncObservation[],
): Array<{
  target: TelegramTarget & { threadId: number };
  syncStatus: TelegramTopicSyncStatus;
  observedAtMs: number;
  instanceId?: string;
  slot?: string;
  lastSyncError?: string;
  lastReconcileAction?: string;
}> {
  // Historical retirement is not a live synchronization fault. Cleanup reports go to diagnostics.
  return observations.filter(entry => entry.lastReconcileAction !== PRESSURE_RELEASE).map((observation) => {
    return {
      target: observation.target,
      syncStatus: observation.syncStatus,
      observedAtMs: observation.observedAtMs,
      instanceId: observation.instanceId,
      slot: observation.slot,
      lastSyncError: observation.lastSyncError,
      lastReconcileAction: observation.lastReconcileAction,
    };
  });
}

export function getTelegramTargetFromApiBody(
  body: unknown,
): (TelegramTarget & { threadId: number }) | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return undefined;
  const record = body as Record<string, unknown>;
  const chatId = asInteger(record.chat_id);
  const threadId = asInteger(record.message_thread_id);
  return chatId !== undefined && threadId !== undefined
    ? { chatId, threadId }
    : undefined;
}

export function isTelegramTopicTargetStaleError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  if (status !== undefined && status !== 400) return false;
  return (
    ThreadReconciler.isTelegramTopicDeletedErrorMessage(error.message) ||
    ThreadReconciler.isTelegramTopicClosedErrorMessage(error.message)
  );
}

export function isTelegramTopicModeUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("not a forum") ||
    message.includes("forum topic") ||
    message.includes("topics are disabled") ||
    message.includes("threaded mode") ||
    message.includes("method is available only for")
  );
}

export function createTelegramTopicTargetRenamer(
  deps: TelegramTopicTargetRenamerDeps,
): (
  request: TelegramTopicTargetRenameRequest,
) => Promise<TelegramTopicTargetRecord | undefined> {
  const {
    store,
    callApi,
    assertAuthority,
    shouldRenameDisplayedTitle,
    topicNameTemplate,
  } = deps;
  const renameByTarget = store.renameByTarget.bind(store);
  return async (request) => {
    const target = {
      chatId: request.target.chatId,
      threadId: request.target.threadId,
    };
    const slot = request.slot;
    const threadName = normalizeTelegramTopicTargetThreadName(
      request.threadName,
    );
    assertAuthority?.();
    if (
      !threadName ||
      getTelegramManualThreadDisplayNameValidationError(threadName)
    )
      return undefined;
    const occupied = new Set(
      listOccupiedTelegramThreadIdentities({
        records: store.list(),
        workspaceBindings: store.listWorkspaceBindings(),
        pendingProvisions: store.listPendingProvisions(),
        exceptTarget: target,
      }),
    );
    if (occupied.has(getTelegramTopicIdentityName(threadName)))
      return undefined;
    const name = getTelegramTopicTitleForThreadName(
      threadName,
      slot ?? "",
      topicNameTemplate,
    );
    const updateDisplayTitle = shouldRenameDisplayedTitle?.() ?? true;
    assertAuthority?.();
    if (updateDisplayTitle) {
      const body = {
        chat_id: target.chatId,
        message_thread_id: target.threadId,
        name,
      };
      // The transport must retain the same authority across issuance, response parsing and retry waits.
      if (assertAuthority)
        await callApi("editForumTopic", body, { assertAuthority });
      else await callApi("editForumTopic", body);
    }
    assertAuthority?.();
    if ((shouldRenameDisplayedTitle?.() ?? true) !== updateDisplayTitle) {
      throw new Error("Telegram display mode changed during Workspace rename.");
    }
    assertAuthority?.();
    const renamed = await renameByTarget(target, threadName, {
      updateDisplayTitle,
    });
    assertAuthority?.();
    return renamed;
  };
}

/** Caller holds profile Workspace admission; only an explicit connect grants a fresh creation attempt. */
export async function resetTelegramConnectionProvisioning(input: {
  store: TelegramTopicTargetStore;
  owner: TelegramThreadPendingProvision["owner"];
  instanceId: string;
  profileKey: string;
  isCurrent: () => boolean;
  recordEvent: (category: string, message: unknown, details?: Record<string, unknown>) => void;
}): Promise<void> {
  if (!input.isCurrent()) throw new Error("Telegram connection recovery authority changed.");
  const removed: TelegramThreadPendingProvision[] = [];
  for (const pending of input.store.listPendingProvisions()) {
    if (pending.owner !== input.owner || pending.target ||
        (pending.profileKey !== input.profileKey && pending.instanceId !== input.instanceId)) continue;
    if (!input.isCurrent()) throw new Error("Telegram connection recovery authority changed.");
    if (!await input.store.resetPendingProvisionForConnect(pending, input.isCurrent))
      throw new Error("Telegram connection recovery lost publication authority.");
    if (!input.isCurrent()) throw new Error("Telegram connection recovery authority changed.");
    removed.push(pending);
  }
  if (removed.length === 0) return;
  input.recordEvent("connection", "Explicit connect reset unfinished Thread creation; an unconfirmed Telegram Thread may remain.", {
    phase: "connect-provision-reset", count: removed.length, owner: input.owner,
  });
}

export function createTelegramTopicTargetProvisioner(
  deps: TelegramTopicTargetProvisionerDeps,
): (
  request: TelegramTopicTargetProvisionRequest,
) => Promise<TelegramTopicTargetProvisionResult> {
  const getNowMs = deps.getNowMs ?? (() => 0);
  const getRandom = deps.getRandom;
  return async (request) => {
    const leaderEpoch = deps.getCurrentLeaderEpoch?.();
    const assertLeaderEpoch = (phase: string): void => {
      if (
        deps.getCurrentLeaderEpoch &&
        (leaderEpoch === undefined ||
          deps.getCurrentLeaderEpoch() !== leaderEpoch)
      ) {
        throw new Error(
          `Telegram topic provisioning lost leader ownership (${phase}).`,
        );
      }
    };
    const assertWorkspaceProvisionAllowed = () => {
      if (request.workspaceBindingKey && !deps.store.allowsWorkspaceProvision(request.workspaceBindingKey, request.instanceId))
        throw new Error("Telegram Workspace provisioning requires explicit reconnect after eviction.");
    };
    assertLeaderEpoch("start");
    assertWorkspaceProvisionAllowed();
    const isManualFollowerRequest = request.owner?.kind === "manual-follower";
    const identity = deps.store.getIdentityByProfileKey(request.profileKey);
    const nowMs = getNowMs();
    let pendingForRequest = deps.store
      .listPendingProvisions()
      .find(
        (pending) =>
          pending.profileKey === request.profileKey ||
          pending.instanceId === request.instanceId,
      );
    const pendingTarget = pendingForRequest?.target;
    if (
      pendingForRequest &&
      request.workspaceBindingKey &&
      pendingForRequest.workspaceBindingKey !== request.workspaceBindingKey &&
      !(
        pendingTarget &&
        deps.store
          .listWorkspaceBindings()
          .some(
            (binding) =>
              binding.bindingKey === request.workspaceBindingKey &&
              targetMatches(binding.target, pendingTarget),
          )
      )
    ) {
      throw new Error(
        "Telegram unfinished Thread creation does not match this session binding.",
      );
    }
    if (pendingForRequest?.target) {
      const target = pendingForRequest.target;
      const observation = deps.store
        .listSyncObservations()
        .find((entry) => targetMatches(entry.target, target));
      assertTelegramPendingTopicRecoveryAllowed(deps.store, target);
      if (observation?.syncStatus === "deleted") {
        assertLeaderEpoch("before-deleted-provision-settlement");
        deps.store.markStaleByTarget(target, "deleted");
        await deps.store.persist();
        assertLeaderEpoch("after-deleted-provision-settlement");
        pendingForRequest = undefined;
      }
    }
    const matchesWorkspace = (target: TelegramTarget): boolean =>
      !request.workspaceBindingKey ||
      deps.store
        .listWorkspaceBindings()
        .some(
          (binding) =>
            binding.bindingKey === request.workspaceBindingKey &&
            targetMatches(binding.target, target),
        ) ||
      (!!pendingForRequest?.target &&
        targetMatches(pendingForRequest.target, target));
    const existing = deps.store.getByProfileKey(request.profileKey);
    if (
      existing &&
      ThreadReconciler.isCurrentThreadRecord(existing) &&
      matchesWorkspace(existing.target)
    ) {
      const slot = existing.slot ?? deps.store.allocateSlot(request.profileKey);
      if (!slot) {
        throw new TelegramWorkspaceSlotUnavailableError();
      }
      const occupied = listOccupiedTelegramThreadIdentities({
        records: deps.store.list(),
        workspaceBindings: deps.store.listWorkspaceBindings(),
        pendingProvisions: deps.store.listPendingProvisions(),
        exceptTarget: existing.target,
        exceptWorkspaceBindingKey: request.workspaceBindingKey,
      });
      const identityThreadName =
        identity?.threadName &&
        isTelegramTopicThreadNameValidForSlot(identity.threadName, slot) &&
        !occupied.includes(getTelegramTopicIdentityName(identity.threadName))
          ? identity.threadName
          : undefined;
      const bakedThreadName = chooseTelegramThreadName({
        slot: getNextTelegramThreadNamePaletteSlot(deps.store.list(), slot),
        entropy: nowMs,
        getRandom,
        occupied,
      });
      const record = deps.store.upsert({
        ...existing,
        status: "active",
        updatedAtMs: nowMs,
        threadName:
          existing.threadName ?? identityThreadName ?? bakedThreadName,
        instanceId: request.instanceId,
        slot,
        owner: request.owner ?? existing.owner,
        lastError: undefined,
      });
      const recoveredTitle =
        pendingForRequest?.target &&
        targetMatches(pendingForRequest.target, record.target)
          ? pendingForRequest.displayTitle
          : undefined;
      if (
        pendingForRequest?.target &&
        targetMatches(pendingForRequest.target, record.target)
      ) {
        if (!request.workspaceBindingKey)
          deps.store.removePendingProvision(pendingForRequest.id);
        await deps.store.persist();
        assertLeaderEpoch("after-recovered-current-binding");
      }
      return {
        target: record.target,
        reused: true,
        record,
        ...(recoveredTitle ? { displayTitle: recoveredTitle } : {}),
      };
    }
    if (pendingForRequest?.target) {
      if (!pendingForRequest.slot) {
        throw new Error("Telegram Workspace slot reservation is unavailable.");
      }
      const record = deps.store.upsert({
        profileKey: request.profileKey,
        owner: request.owner,
        target: pendingForRequest.target,
        status: "active",
        createdAtMs: pendingForRequest.startedAtMs,
        updatedAtMs: nowMs,
        threadName: pendingForRequest.threadName,
        instanceId: request.instanceId,
        slot: pendingForRequest.slot,
      });
      if (!request.workspaceBindingKey)
        deps.store.removePendingProvision(pendingForRequest.id);
      await deps.store.persist();
      assertLeaderEpoch("after-recovered-binding");
      return {
        target: record.target,
        reused: true,
        record,
        ...(pendingForRequest.displayTitle
          ? { displayTitle: pendingForRequest.displayTitle }
          : {}),
      };
    }
    if (pendingForRequest) {
      throw new Error(
        `Telegram topic provisioning remains ${pendingForRequest.status ?? "in-flight"} for this instance.`,
      );
    }
    const activeForInstance = deps.store.getActiveByInstanceId(
      request.instanceId,
    );
    if (activeForInstance && matchesWorkspace(activeForInstance.target)) {
      if (!activeForInstance.slot) {
        throw new Error("Telegram Workspace slot reservation is unavailable.");
      }
      return {
        target: activeForInstance.target,
        reused: true,
        record: activeForInstance,
      };
    }
    // No profileKey match — try to claim an existing inactive thread before creating another Telegram tab.
    if (deps.claimPendingTargets !== false) {
      const claimed = deps.store.claimReusableTarget(
        request.instanceId,
        identity?.threadName,
      );
      if (claimed) {
        return { target: claimed.target, reused: true, record: claimed };
      }
    }
    const occupied = listOccupiedTelegramThreadIdentities({
      records: deps.store.list(),
      workspaceBindings: deps.store.listWorkspaceBindings(),
      pendingProvisions: deps.store.listPendingProvisions(),
      exceptWorkspaceBindingKey: request.workspaceBindingKey,
    });
    const requestedThreadName =
      request.threadName &&
      isTelegramTopicThreadNameValidForSlot(request.threadName, undefined) &&
      !occupied.includes(getTelegramTopicIdentityName(request.threadName))
        ? normalizeTelegramTopicTargetThreadName(request.threadName)
        : undefined;
    const candidateThreadName = requestedThreadName ?? identity?.threadName;
    const preferredNameSlot =
      getTelegramThreadNameLeadingSlot(candidateThreadName) ??
      getNextTelegramThreadNamePaletteSlot(deps.store.list(), undefined) ??
      request.preferredSlot;
    const slot =
      (existing && matchesWorkspace(existing.target)
        ? existing.slot
        : undefined) ??
      deps.store.allocateSlot(
        request.profileKey,
        isManualFollowerRequest
          ? request.preferredSlot
          : (request.preferredSlot ??
              (candidateThreadName ? undefined : identity?.slot) ??
              preferredNameSlot),
        request.workspaceBindingKey,
        {
          excludeCurrentRecord:
            !!existing && !matchesWorkspace(existing.target),
        },
      );
    if (!slot) {
      throw new TelegramWorkspaceSlotUnavailableError();
    }
    const uniqueCandidate =
      candidateThreadName &&
      isTelegramTopicThreadNameValidForSlot(candidateThreadName, slot) &&
      !occupied.includes(getTelegramTopicIdentityName(candidateThreadName))
        ? candidateThreadName
        : undefined;
    const requestThreadName =
      uniqueCandidate ??
      chooseTelegramThreadName({ slot, entropy: nowMs, getRandom, occupied });
    let displayTitle: string | undefined;
    if (
      deps.resolveInitialWorkspaceDisplayTitle &&
      request.workspaceBindingKey &&
      request.workspaceCwd
    ) {
      const projectedTitle = deps.resolveInitialWorkspaceDisplayTitle({
        bindingKey: request.workspaceBindingKey,
        cwd: request.workspaceCwd,
        slot,
        threadName: requestThreadName,
      });
      if (!projectedTitle?.trim()) {
        throw new Error(
          "Telegram Thread display identity is missing or ambiguous.",
        );
      }
      displayTitle = buildTelegramTopicName(
        { ...request, threadName: projectedTitle },
        "{threadName}",
        slot,
      );
    }
    const pendingId = `provision:${request.instanceId}:${slot}:${nowMs}:${randomUUID()}`;
    const pendingOwner =
      request.owner?.kind === "leader" ? "leader" : "manual-follower";
    assertLeaderEpoch("before-pending-intent");
    const pendingBase: TelegramThreadPendingProvision = {
      id: pendingId,
      owner: pendingOwner,
      instanceId: request.instanceId,
      profileKey: request.profileKey,
      ...(request.workspaceBindingKey
        ? { workspaceBindingKey: request.workspaceBindingKey }
        : {}),
      threadName: requestThreadName,
      ...(displayTitle ? { displayTitle } : {}),
      slot,
      startedAtMs: nowMs,
      ...(leaderEpoch !== undefined ? { leaderEpoch } : {}),
    };
    deps.store.upsertPendingProvision(pendingBase);
    await deps.store.persist();
    assertLeaderEpoch("after-pending-intent");
    assertWorkspaceProvisionAllowed();
    const recordRecovery = deps.store.capturePendingProvisionRecovery(pendingBase);
    const chatId = deps.topicChatId;
    let threadId: number | undefined;
    try {
      assertLeaderEpoch("before-createForumTopic");
      const topic = await deps.callApi<TelegramTopicResult>(
        "createForumTopic",
        {
          chat_id: deps.topicChatId,
          name:
            displayTitle ??
            buildTelegramTopicName(
              {
                ...request,
                ...(requestThreadName ? { threadName: requestThreadName } : {}),
              },
              deps.topicNameTemplate ??
                (requestThreadName ? "{threadName}" : "{slot}"),
              slot,
            ),
        },
        { maxAttempts: 1, ...(deps.issueWorkspaceProvision && request.workspaceBindingKey ? {
          issueWorkspaceProvision(loan: TelegramRuntimeStateTransaction, issue: () => void) {
            deps.store.withPendingProvision(pendingBase, loan, () => {
              assertLeaderEpoch("issue-createForumTopic");
              assertWorkspaceProvisionAllowed();
              deps.issueWorkspaceProvision!(chatId, issue);
            });
          },
        } : {}) },
      );
      threadId = topic.message_thread_id;
      if (typeof threadId !== "number" || !Number.isInteger(threadId)) {
        throw new TelegramApiCommitUnknownError(
          "createForumTopic",
          new Error("Telegram createForumTopic returned no message_thread_id."),
        );
      }
      assertLeaderEpoch("after-createForumTopic");
      const target = { chatId: deps.topicChatId, threadId };
      deps.store.upsertPendingProvision({ ...pendingBase, target });
      await deps.store.persist();
      assertLeaderEpoch("after-pending-target");
      deps.store.upsert({
        profileKey: request.profileKey,
        owner: request.owner,
        target,
        status: "starting",
        createdAtMs: existing?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs,
        threadName: requestThreadName,
        instanceId: request.instanceId,
        slot,
      });
      await deps.store.persist();
      assertLeaderEpoch("after-starting-binding");
      const record = deps.store.upsert({
        profileKey: request.profileKey,
        owner: request.owner,
        target,
        status: "active",
        createdAtMs: existing?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs,
        threadName: requestThreadName,
        instanceId: request.instanceId,
        slot,
      });
      // Workspace commit consumes the exact title evidence in the same publication.
      if (!request.workspaceBindingKey)
        deps.store.removePendingProvision(pendingId);
      await deps.store.persist();
      assertLeaderEpoch("after-active-binding");
      return {
        target: record.target,
        reused: false,
        record,
        ...(displayTitle ? { displayTitle } : {}),
      };
    } catch (error) {
      if (
        threadId !== undefined &&
        deps.getCurrentLeaderEpoch &&
        deps.getCurrentLeaderEpoch() !== leaderEpoch
      ) {
        await recordRecovery({ chatId, threadId });
        throw error;
      }
      assertLeaderEpoch("failure-cleanup");
      if (threadId === undefined) {
        if (isTelegramApiCommitUnknownError(error) || (error instanceof TelegramApiAuthorityError && error.requestIssued)) {
          deps.store.upsertPendingProvision({
            ...pendingBase,
            status: "ambiguous",
          });
        } else {
          deps.store.removePendingProvision(pendingId);
        }
        await deps.store.persist();
      } else {
        try {
          await deps.store.persist();
        } catch {
          // Keep the original post-create failure visible to the caller.
        }
      }
      throw error;
    }
  };
}
