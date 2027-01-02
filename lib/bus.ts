/**
 * Telegram multi-instance bus protocol and IPC helpers
 * Zones: multi-instance bus, local IPC contract, live instance routing
 * Owns serializable bus envelopes, socket/auth helpers, local IPC client/server primitives,
 * cross-instance forwarding helpers, and the live follower registry model.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { platform as getPlatform, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  classifyTelegramBusTransportError,
  createTelegramBusTransportTimeoutError,
  delayTelegramBusTransportRetry,
  getTelegramBusEndpointDiagnostics,
  getTelegramBusFollowerEndpoint,
  getTelegramBusLeaderEndpoint,
  getTelegramBusPipePath,
  getTelegramBusTransportRetryPolicy,
  isRetryableTelegramBusTransportError,
  isTelegramBusPipePath,
  probeTelegramBusEndpoint,
  TELEGRAM_BUS_MAX_DIRECT_UNIX_ENDPOINT_BYTES,
  TelegramBusConnectionReadinessExpiredError,
  type TelegramBusTransportEventRecorder,
  type TelegramBusTransportRetryPolicy,
} from "./bus-transport.ts";
import type { TelegramThreadDisplayMode } from "./config.ts";
import {
  isSameTelegramLockOwner,
  TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS,
  type TelegramLockEntry,
  type TelegramLockState,
} from "./locks.ts";
import { resolveAgentDir } from "./paths.ts";
import type { TelegramFollowerReadiness } from "./polling.ts";
import { getTelegramProcessBirthIdentity } from "./process-identity.ts";
import {
  parseTelegramQueueHandoffPayload,
  TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES,
  type TelegramQueueHandoffPayload,
} from "./queue.ts";
import {
  areTelegramTargetsEqual,
  parseTelegramTarget as parseTarget,
  type TelegramTarget,
} from "./target.ts";
import {
  normalizeTelegramSessionReplacementIntent,
  type TelegramSessionReplacementIntent,
} from "./threads.ts";
import {
  hasOnlyWireKeys,
  isTelegramArtifactCaption,
  isTelegramArtifactFileName,
  isWireRecord as isRecord,
  TELEGRAM_ARTIFACT_MAX_BYTES,
} from "./wire.ts";

interface TelegramBusProcessRuntime {
  instanceId: string;
  processId: number;
  processBirthId: string;
  manualFollowerOwnerId: string;
  getLeaderSocketPath: () => string;
  getFollowerSocketPath: () => string;
}

export function createCurrentTelegramBusProcessRuntime(input: {
  getActiveProfileName: () => string | undefined;
  pid?: number;
  parentPid?: number;
}): TelegramBusProcessRuntime {
  const { getActiveProfileName, pid = process.pid, parentPid = process.ppid } = input;
  // Same-millisecond runtimes must not share a receiver or request sequence. Keep the PID:digits recovery format.
  const instanceId = `${pid}:${randomBytes(8).readBigUInt64BE()}`;
  const ownerPid = parentPid || pid;
  // Reload replaces the runtime, not the hosting process lifetime.
  const manualFollowerOwnerId = getTelegramProcessBirthIdentity(ownerPid, Math.floor(performance.timeOrigin));
  return {
    instanceId,
    processId: pid,
    processBirthId: getTelegramProcessBirthIdentity(pid, instanceId),
    manualFollowerOwnerId,
    getLeaderSocketPath: () => getTelegramBusSocketPath(undefined, undefined, getActiveProfileName()),
    getFollowerSocketPath: () => getTelegramBusFollowerSocketPath(instanceId, undefined, undefined, getActiveProfileName()),
  };
}

export function createTelegramBusAuthSecret(): string {
  return randomBytes(32).toString("base64url");
}

// Reject v3 in both registration directions, before either leader provisions a Thread.
const TELEGRAM_BUS_PROTOCOL_VERSION = 4 as const;
export const TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT = "unified-input-0.75.0";
export const TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION =
  "durable-follower-admission-v3" as const;
export const TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF =
  "queue-handoff-v2" as const;
/** Read only a prior positive result from the live recipient's bounded IPC ledger. */
export const TELEGRAM_BUS_CAPABILITY_QUEUE_ACK = "queue-ack-0.75.0" as const;
/** Private exact-target lookup, independent of the ability to accept an offer. */
export const TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET = "queue-target-v1" as const;
/** Unspent Steer lane codec; independent from baseline receipt handoff support. */
export const TELEGRAM_BUS_CAPABILITY_QUEUE_STEER = "queue-steer-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY = "explicit-connect-recovery-v1" as const;
/** Optional demand-driven live connection eviction contract; unadvertised until every participant is wired. */
export const TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION =
  "live-connection-eviction-v1" as const;
/** Shared Workspace readers understand the retained non-destructive binding-eviction marker; no write or live eviction grant. */
export const TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER =
  "workspace-binding-eviction-reader-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT =
  "workspace-slot-journal-retirement-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME =
  "workspace-thread-rename-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE =
  "thread-display-mode-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT =
  "directory-display-format-v1" as const;
export function getTelegramBusDisplayModeCapability(mode: TelegramThreadDisplayMode) {
  return mode === "directory-snake" || mode === "directory-title"
    ? TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT
    : TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE;
}
export const TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT =
  "workspace-follower-auto-connect-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT =
  "session-replacement-intent-0.75.0" as const;
/** Shared Workspace readers understand independent pre-dispatch input/cleanup state. */
export const TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND = "live-rebind-pre-dispatch-reader-v2" as const;
/** Shared Workspace decoder understands non-creating, unissued cancelled-orphan intents; no execution/deletion grant. */
export const TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER = "workspace-orphan-intent-reader-v1" as const;
/** Adds the irreversible issued marker and its original-scope/current-executor codec; independent of execution authority. */
export const TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER = "workspace-orphan-intent-reader-v2" as const;
export const TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION = "live-rebind-pre-dispatch-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE =
  "live-thread-rebind-save-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY =
  "live-thread-rebind-apply-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE =
  "live-thread-rebind-settle-v2" as const;
/** Restricted recipient text/menu delivery; negotiated identity and captured effect authority remain required. */
export const TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY =
  "selected-menu-delivery-v1" as const;
/** Versioned held-command set; syntax is shared, while the captured recipient Commands registry owns supported plans. */
export const TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET =
  "live-thread-rebind-command-set-v1" as const;
/** Every live rebinding needs the save/apply/settle trio; held command selections additionally need these two. */
export const TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES = [
  TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE,
  TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY,
  TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE,
] as const;
export const TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES = [
  TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_COMMAND_SET,
  TELEGRAM_BUS_CAPABILITY_SELECTED_MENU_DELIVERY,
] as const;

/** Start/help are restricted menu aliases, negotiated separately from the original held-command set. */
export const TELEGRAM_BUS_CAPABILITY_HELD_MENU_ALIASES = "held-menu-aliases-v1" as const;
export function getTelegramBusHeldCommandCapabilities(name: string): readonly string[] {
  return name === "start" || name === "help"
    ? [...TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES, TELEGRAM_BUS_CAPABILITY_HELD_MENU_ALIASES]
    : TELEGRAM_BUS_HELD_COMMAND_CAPABILITIES;
}

/** Ordinary guarded call authority only; neither question membership nor Input receiver readiness. */
export const TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY = "guarded-api-authority-v1" as const;
/** Existing registry incarnation, acknowledged independently of Artifact and matched by guarded API calls. */
export const TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY = "api-registration-authority-v1" as const;
export const TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT = "artifact-document-v1" as const;
/** Narrow configured channel authoring from the exact elected host registration. */
export const TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING = "channel-authoring-v1" as const;

/** Only contracts implemented at both production roots. Role-specific ports stay
 * at their own root; this list never establishes a peer's support. */
export const TELEGRAM_BUS_SHARED_RUNTIME_CAPABILITIES = Object.freeze([
  TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT,
  TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF,
  TELEGRAM_BUS_CAPABILITY_QUEUE_TARGET,
  TELEGRAM_BUS_CAPABILITY_QUEUE_ACK,
  TELEGRAM_BUS_CAPABILITY_QUEUE_STEER,
  TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
  TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
  TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE,
  TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT,
  TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
  TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
  TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER,
  TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
  TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
  TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT,
  TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION,
  ...TELEGRAM_BUS_LIVE_REBIND_CAPABILITIES,
  ...getTelegramBusHeldCommandCapabilities("start"),
  TELEGRAM_BUS_CAPABILITY_ARTIFACT_DOCUMENT,
  TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  TELEGRAM_BUS_CAPABILITY_CHANNEL_AUTHORING,
]);

export interface TelegramBusSelectedCommandInput {
  name: string;
  target: TelegramTarget & { threadId: number };
}

function parseSelectedCommandInput(
  value: unknown,
): TelegramBusSelectedCommandInput | undefined {
  if (
    !isRecord(value) ||
    !hasOnlyWireKeys(value, ["name", "target"]) ||
    typeof value.name !== "string" ||
    !/^[a-z0-9_]{1,32}$/u.test(value.name) ||
    !isRecord(value.target) ||
    !hasOnlyWireKeys(value.target, ["chatId", "threadId"])
  )
    return undefined;
  const target = parseThreadTarget(value.target);
  return target &&
    Number.isSafeInteger(target.chatId) &&
    target.chatId > 0 &&
    Number.isSafeInteger(target.threadId) &&
    target.threadId > 0
    ? { name: value.name, target }
    : undefined;
}

export type TelegramBusSelectedMenuTextEffect = {
  text: string;
  parseMode?: "HTML";
  replyMarkup?: {
    inline_keyboard: { text: string; callback_data: string }[][];
  };
} & (
  | { kind: "send-text"; replyToMessageId?: number }
  | { kind: "edit-text"; messageId: number }
);

/** Serializable identity/effect description, never a process-local callback or standalone delivery grant. */
export interface TelegramBusSelectedMenuDelivery {
  kind: "follower.deliverSelectedMenu";
  requestId: string;
  instanceId: string;
  registrationGeneration: string;
  operationId: string;
  recipient: {
    sessionId: string;
    sessionGeneration: number;
    processId: number;
    processBirthId: string;
    profileKey: string;
    journalBindingKey: string;
    target: TelegramTarget & { threadId: number };
  };
  executor: { instanceId: string; leaderEpoch: string };
  operatorUserId: number;
  effect: TelegramBusSelectedMenuTextEffect;
  sentAtMs: number;
}

export interface TelegramBusSelectedMenuDeliveryObservation {
  operationId: string;
  recipient: TelegramBusSelectedMenuDelivery["recipient"];
  registrationGeneration: string;
  effect: TelegramBusSelectedMenuTextEffect["kind"];
  messageId: number;
}

/** Closed wire projection of prepared recipient source; independent of journal implementation and never a removal grant. */
export interface TelegramBusPreparedCommandSource {
  journalBindingKey: string;
  updateId: number;
  sourceSha256: string;
}

/** Pure live-rebind recipient/operation identity shared by prepare/apply/settle envelopes. */
function parseLiveRebindRecipient(value: Record<string, unknown>):
  | {
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      recipientSessionId: string;
      recipientBindingKey: string;
      operationId: string;
    }
  | undefined {
  const {
    recipientInstanceId,
    recipientRegistrationGeneration,
    recipientSessionId,
    recipientBindingKey,
    operationId,
  } = value;
  return typeof recipientInstanceId === "string" &&
    recipientInstanceId &&
    typeof recipientRegistrationGeneration === "string" &&
    recipientRegistrationGeneration &&
    typeof recipientSessionId === "string" &&
    recipientSessionId &&
    typeof recipientBindingKey === "string" &&
    recipientBindingKey &&
    typeof operationId === "string" &&
    operationId.length > 0 &&
    operationId.length <= 128
    ? {
        recipientInstanceId,
        recipientRegistrationGeneration,
        recipientSessionId,
        recipientBindingKey,
        operationId,
      }
    : undefined;
}

/** Non-empty, duplicate-free, non-negative safe-integer Telegram update ids. */
function isUniqueSourceUpdateIds(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((id) => Number.isSafeInteger(id) && (id as number) >= 0) &&
    new Set(value).size === value.length
  );
}

function parsePreparedCommandSource(
  value: unknown,
): TelegramBusPreparedCommandSource | undefined {
  if (
    !isRecord(value) ||
    !hasOnlyWireKeys(value, [
      "journalBindingKey",
      "updateId",
      "sourceSha256",
    ]) ||
    typeof value.journalBindingKey !== "string" ||
    !value.journalBindingKey ||
    !Number.isSafeInteger(value.updateId) ||
    (value.updateId as number) < 0 ||
    typeof value.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.sourceSha256)
  )
    return undefined;
  return {
    journalBindingKey: value.journalBindingKey,
    updateId: value.updateId as number,
    sourceSha256: value.sourceSha256,
  };
}

/** Ordered closed donor journal proof: one binding, unique ascending update ids, bounded album size. */
function parsePreparedCommandSources(
  value: unknown,
): TelegramBusPreparedCommandSource[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10)
    return undefined;
  const sources: TelegramBusPreparedCommandSource[] = [];
  let previous = -1;
  for (const item of value) {
    const source = parsePreparedCommandSource(item);
    if (
      !source ||
      source.updateId <= previous ||
      (sources.length > 0 &&
        source.journalBindingKey !== sources[0]!.journalBindingKey)
    )
      return undefined;
    sources.push(source);
    previous = source.updateId;
  }
  return sources;
}

/** Closed donor proof for forwarding: one shared binding, ordered ids/digests, and exact expected source membership. */
function parseForwardPreparedSources(
  value: unknown,
  deliverySourceUpdateId: number,
  expectedSourceUpdateIds: readonly number[] | undefined,
): TelegramBusPreparedCommandSource[] | undefined {
  const sources = parsePreparedCommandSources(value);
  if (
    !sources ||
    !expectedSourceUpdateIds ||
    expectedSourceUpdateIds.length === 0 ||
    expectedSourceUpdateIds[0] !== deliverySourceUpdateId ||
    sources.length !== expectedSourceUpdateIds.length ||
    sources.some((source, index) => source.updateId !== expectedSourceUpdateIds[index])
  )
    return undefined;
  return sources;
}

export interface TelegramBusLiveRebindSaveObservation {
  operationId: string;
  recipient: {
    instanceId: string;
    sessionId: string;
    generation: string;
    bindingKey: string;
  };
  sourceUpdateIds: number[];
  selectedCommand?: TelegramBusSelectedCommandInput;
  preparedSource?: TelegramBusPreparedCommandSource;
  status: "saved";
}

/** Read-only warm observation; semantic completion and exact source ACK are distinct from detached delivery. */
export interface TelegramBusLiveRebindCommandObservation extends Omit<
  TelegramBusLiveRebindSaveObservation,
  "status" | "preparedSource" | "selectedCommand"
> {
  status: "command-observed";
  selectedCommand: TelegramBusSelectedCommandInput;
  preparedSource: TelegramBusPreparedCommandSource;
  command: "completed" | "unknown" | "not-issued";
  sourceAck?: TelegramBusPreparedCommandSource;
}

export interface TelegramBusLiveRebindWorkState {
  sessionBusy: boolean;
  targetWork: boolean;
  deliveryPending: boolean;
  unknown: boolean;
}

export interface TelegramBusLiveRebindWorkObservation extends Omit<
  TelegramBusLiveRebindSaveObservation,
  "status"
> {
  status: "observed";
  oldTarget: TelegramTarget & { threadId: number };
  work: TelegramBusLiveRebindWorkState;
}

export interface TelegramBusLiveRebindSettlementObservation extends Omit<
  TelegramBusLiveRebindSaveObservation,
  "status"
> {
  action: "release" | "discard";
  status: "released" | "discarded" | "protected" | "unknown";
}

export interface TelegramBusLiveRebindApplyObservation extends Omit<
  TelegramBusLiveRebindSaveObservation,
  "status"
> {
  status: "saved" | "applied";
  target: TelegramTarget & { threadId: number };
  slot: string;
}

export interface TelegramBusProtocolIdentity {
  protocolVersion: number;
  runtimeBuild: string;
  capabilities: string[];
}

interface TelegramBusProtocolCompatibility {
  compatible: boolean;
  reason?: "missing-identity" | "version-mismatch" | "missing-capability";
  missingCapabilities: string[];
}

export function createTelegramBusProtocolIdentity(input: {
  runtimeBuild: string;
  capabilities?: readonly string[];
}): TelegramBusProtocolIdentity {
  const runtimeBuild = input.runtimeBuild.trim();
  if (!runtimeBuild || runtimeBuild.length > 128) {
    throw new Error("Telegram bus runtime build identity is invalid.");
  }
  const capabilities = [...new Set(input.capabilities ?? [])].sort();
  if (
    capabilities.length > 32 ||
    capabilities.some(
      (capability) =>
        capability.length > 128 || !/^[a-z0-9][a-z0-9._-]*$/u.test(capability),
    )
  ) {
    throw new Error("Telegram bus capabilities must be canonical identifiers.");
  }
  return {
    protocolVersion: TELEGRAM_BUS_PROTOCOL_VERSION,
    runtimeBuild,
    capabilities,
  };
}

export function createTelegramCurrentBusProtocolIdentity(
  capabilities: readonly string[] = [],
): TelegramBusProtocolIdentity {
  const packageMetadata = createRequire(import.meta.url)("../package.json") as {
    version?: unknown;
  };
  if (typeof packageMetadata.version !== "string") {
    throw new Error("Telegram package build identity is unavailable.");
  }
  return createTelegramBusProtocolIdentity({
    runtimeBuild: packageMetadata.version,
    capabilities,
  });
}

export function hasTelegramBusCapability(
  identity: TelegramBusProtocolIdentity | undefined,
  capability: string,
): boolean {
  return identity?.capabilities.includes(capability) ?? false;
}

export function hasTelegramBusSteerQueueHandoffCapability(identity: TelegramBusProtocolIdentity | undefined): boolean {
  return hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF) &&
    hasTelegramBusCapability(identity, TELEGRAM_BUS_CAPABILITY_QUEUE_STEER);
}

export function hasTelegramBusLiveConnectionEvictionCapability(
  identity: TelegramBusProtocolIdentity | undefined,
): boolean {
  return hasTelegramBusCapability(
    identity,
    TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
  );
}

/** Both peers must advertise the optional eviction contract; one-sided or absent support refuses. */
export function supportsTelegramBusLiveConnectionEviction(
  local: TelegramBusProtocolIdentity,
  remote: TelegramBusProtocolIdentity | undefined,
): boolean {
  return hasTelegramBusSharedCapabilities(local, remote, [
    TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
  ]);
}

/** All current live readers (local and every registered follower) must understand the eviction marker before its first write. */
export function hasTelegramBusBindingEvictionReaderCompatibility(
  local: TelegramBusProtocolIdentity,
  followers: readonly Pick<TelegramBusFollowerView, "registrationGeneration" | "protocol">[],
): boolean {
  return hasTelegramBusCapability(local, TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER) &&
    followers.every(follower =>
      Boolean(follower.registrationGeneration) &&
      hasTelegramBusCapability(follower.protocol, TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER));
}

/** Both peers advertise every required capability over a compatible protocol; reads only the two identities. */
export function hasTelegramBusSharedCapabilities(
  local: TelegramBusProtocolIdentity,
  remote: TelegramBusProtocolIdentity | undefined,
  required: readonly string[],
): boolean {
  return (
    required.every(
      (capability) =>
        hasTelegramBusCapability(local, capability) &&
        hasTelegramBusCapability(remote, capability),
    ) && getTelegramBusProtocolCompatibility({ local, remote }).compatible
  );
}

export function getTelegramBusProtocolCompatibility(input: {
  local: TelegramBusProtocolIdentity;
  remote?: TelegramBusProtocolIdentity;
}): TelegramBusProtocolCompatibility {
  if (!input.remote) {
    return {
      compatible: false,
      reason: "missing-identity",
      missingCapabilities: [],
    };
  }
  if (input.remote.protocolVersion !== input.local.protocolVersion) {
    return {
      compatible: false,
      reason: "version-mismatch",
      missingCapabilities: [],
    };
  }
  const remoteCapabilities = new Set(input.remote.capabilities);
  const missingCapabilities = input.local.capabilities
    .filter(
      (capability) =>
        capability === TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    )
    .filter((capability) => !remoteCapabilities.has(capability));
  return missingCapabilities.length > 0
    ? {
        compatible: false,
        reason: "missing-capability",
        missingCapabilities,
      }
    : { compatible: true, missingCapabilities: [] };
}

// Admission, unlike a feature probe, requires the full scoped API contract at both endpoints.
export function getTelegramBusRegistrationCompatibility(input: {
  local: TelegramBusProtocolIdentity;
  remote?: TelegramBusProtocolIdentity;
}): TelegramBusProtocolCompatibility {
  const base = getTelegramBusProtocolCompatibility(input);
  if (!base.compatible) return base;
  // A copied inbox ACK and an acquisition on the polling source are not interchangeable.
  if (hasTelegramBusCapability(input.local, TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT) !==
      hasTelegramBusCapability(input.remote, TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT))
    return { compatible: false, reason: "missing-capability", missingCapabilities: [TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT] };
  const missingCapabilities = [TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY, TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY]
    .filter(capability => !hasTelegramBusCapability(input.local, capability) || !hasTelegramBusCapability(input.remote, capability));
  return missingCapabilities.length ? { compatible: false, reason: "missing-capability", missingCapabilities } : base;
}

export function getTelegramBusSocketPath(
  agentDir = resolveAgentDir(),
  platform = getPlatform(),
  profileName?: string,
): string {
  return getTelegramBusLeaderEndpoint({ agentDir, platform, profileName });
}

export function getTelegramBusFollowerSocketPath(
  instanceId: string,
  agentDir = resolveAgentDir(),
  platform = getPlatform(),
  profileName?: string,
): string {
  return getTelegramBusFollowerEndpoint({ agentDir, platform, instanceId, profileName });
}

export interface TelegramBusInstanceRegistration {
  instanceId: string;
  previousInstanceId?: string;
  profileKey?: string;
  threadName?: string;
  slot?: string;
  cwd?: string;
  sessionId?: string;
  pid?: number;
  target?: TelegramTarget;
  busSocketPath?: string;
  registrationGeneration?: string;
  protocol?: TelegramBusProtocolIdentity;
  sessionGeneration?: number;
  processBirthId?: string;
  connectedAtMs: number;
}

export interface TelegramBusFollowerView extends TelegramBusInstanceRegistration {
  /** Leader-owned identity; never accepted from a registering peer. */
  registrationIncarnation?: string;
  lastHeartbeatMs: number;
}

// A target-discovery projection carries no liveness timestamps.
type ComparableRegistration = Omit<TelegramBusInstanceRegistration, "connectedAtMs"> & { connectedAtMs?: number };

/** Whether a live follower is still exactly the captured registration: identity, process, session, endpoint and negotiated protocol. */
export function isSameTelegramBusFollowerRegistration(
  live: ComparableRegistration,
  captured: ComparableRegistration,
): boolean {
  return (
    live.instanceId === captured.instanceId &&
    live.profileKey === captured.profileKey &&
    live.sessionId === captured.sessionId &&
    live.registrationGeneration === captured.registrationGeneration &&
    live.pid === captured.pid &&
    live.processBirthId === captured.processBirthId &&
    live.sessionGeneration === captured.sessionGeneration &&
    live.cwd === captured.cwd &&
    live.slot === captured.slot &&
    live.busSocketPath === captured.busSocketPath &&
    isDeepStrictEqual(live.protocol, captured.protocol)
  );
}

export function getTelegramFollowerTargetOwnership(input: {
  target: TelegramTarget;
  followers: readonly TelegramBusFollowerView[];
  activeThreadRecords?: readonly {
    status?: string;
    instanceId?: string;
    profileKey?: string;
    owner?: { kind?: string };
    target: TelegramTarget;
  }[];
  currentInstanceId?: string;
}):
  | {
      instanceId: string;
      ownerGeneration: string;
      recipientBindingKey: string;
      protocolIdentity: TelegramBusProtocolIdentity;
    }
  | undefined {
  const liveFollower = input.followers.find((follower) => {
    return (
      follower.target?.chatId === input.target.chatId &&
      follower.target.threadId === input.target.threadId
    );
  });
  if (
    liveFollower?.registrationGeneration &&
    liveFollower.profileKey &&
    liveFollower.protocol?.capabilities.includes(
      TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    )
  ) {
    return {
      instanceId: liveFollower.instanceId,
      ownerGeneration: liveFollower.registrationGeneration,
      recipientBindingKey: liveFollower.profileKey,
      protocolIdentity: liveFollower.protocol,
    };
  }
  // Persisted records are restart hints, not live routing authority. Only an
  // authenticated current follower registration may receive forwarded work.
  return undefined;
}

const TELEGRAM_BUS_AGGREGATE_DELIVERY_FIELD = "__piTelegramAggregateDelivery";
const TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD =
  "__piTelegramCrossTargetDelivery";

type TelegramBusDeliveryMarker =
  | typeof TELEGRAM_BUS_AGGREGATE_DELIVERY_FIELD
  | typeof TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD;

function hasTelegramBusDeliveryMarker(
  body: unknown,
  marker: TelegramBusDeliveryMarker,
): boolean {
  return Boolean(
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    (body as Record<string, unknown>)[marker] === true,
  );
}

export function markTelegramBusCrossTargetDelivery<
  T extends Record<string, unknown>,
>(body: T): T {
  return { ...body, [TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD]: true };
}

export function stripTelegramBusApiMetadata<T extends Record<string, unknown>>(
  body: T,
): T {
  if (
    !("pi_telegram_group_source_id" in body) &&
    !(TELEGRAM_BUS_AGGREGATE_DELIVERY_FIELD in body) &&
    !(TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD in body)
  ) {
    return body;
  }
  const clean = { ...body };
  delete clean.pi_telegram_group_source_id;
  delete clean[TELEGRAM_BUS_AGGREGATE_DELIVERY_FIELD];
  delete clean[TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD];
  return clean;
}

export function isTelegramFollowerApiCallAllowed(input: {
  follower: TelegramBusFollowerView;
  method: string;
  args: unknown[];
  isMessageOwned?: (chatId: number, messageId: number) => boolean;
}): boolean {
  const allowedCallMethods = new Set([
    "answerCallbackQuery",
    "answerGuestQuery",
    "closeForumTopic",
    "deleteForumTopic",
    "deleteMessage",
    "editForumTopic",
    "editMessageReplyMarkup",
    "editMessageText",
    "sendChatAction",
    "sendMessage",
    "sendMessageDraft",
    "sendRichMessage",
    "sendRichMessageDraft",
  ]);
  const allowedMultipartMethods = new Set([
    "sendAudio",
    "sendDocument",
    "sendMediaGroup",
    "sendPhoto",
    "sendRichMessage",
    "sendVoice",
  ]);
  const target = input.follower.target;
  const matchesId = (value: unknown, expected: number): boolean =>
    value === expected || value === String(expected);
  const isTargetChatScoped = (body: unknown): body is Record<string, unknown> => {
    if (!target || !isRecord(body) || !matchesId(body.chat_id, target.chatId)) return false;
    return target.threadId !== undefined || (body.message_thread_id === undefined &&
      body.business_connection_id === undefined && body.direct_messages_topic_id === undefined);
  };
  const isTargetScoped = (body: unknown): boolean =>
    isTargetChatScoped(body) && (target?.threadId === undefined || matchesId(body.message_thread_id, target.threadId));
  const isDifferentTargetScoped = (body: unknown): boolean => {
    if (target?.threadId === undefined || !isTargetChatScoped(body)) return false;
    const threadId = body.message_thread_id;
    if (threadId === undefined) return true;
    const parsedThreadId =
      typeof threadId === "number" ? threadId : Number(threadId);
    return (
      Number.isInteger(parsedThreadId) && !matchesId(threadId, target.threadId)
    );
  };
  const isTargetMessageScoped = (body: unknown): boolean => {
    if (!isTargetChatScoped(body)) return false;
    const messageId = (body as Record<string, unknown>).message_id;
    const parsedMessageId =
      typeof messageId === "number" ? messageId : Number(messageId);
    return (
      Number.isInteger(parsedMessageId) && matchesId(messageId, parsedMessageId)
    );
  };
  const isBotCommandRegistration = (body: unknown): boolean => {
    if (!isRecord(body)) return false;
    const { commands, scope } = body;
    // The exclusive Classic recipient may update its chat menu, not a global or foreign menu.
    if (target && target.threadId === undefined &&
        (!isRecord(scope) || scope.type !== "chat" || !matchesId(scope.chat_id, target.chatId))) return false;
    return (
      Array.isArray(commands) &&
      commands.every(
        (command) =>
          command &&
          typeof command === "object" &&
          !Array.isArray(command) &&
          typeof (command as Record<string, unknown>).command === "string" &&
          typeof (command as Record<string, unknown>).description === "string",
      )
    );
  };
  if (input.method === "downloadFile") return true;
  if (input.method === "call") {
    const apiMethod = input.args[0];
    if (typeof apiMethod !== "string") return false;
    if (target?.threadId === undefined && (apiMethod === "editForumTopic" || apiMethod === "deleteForumTopic")) return false;
    if (
      apiMethod === "answerCallbackQuery" ||
      apiMethod === "answerGuestQuery"
    ) {
      return true;
    }
    if (apiMethod === "getMe") return true;
    if (apiMethod === "setMyCommands")
      return isBotCommandRegistration(input.args[1]);
    if (apiMethod === "sendChatAction")
      return isTargetScoped(input.args[1]);
    if (
      apiMethod === "sendMessage" &&
      hasTelegramBusDeliveryMarker(
        input.args[1],
        TELEGRAM_BUS_AGGREGATE_DELIVERY_FIELD,
      )
    ) {
      return false;
    }
    if (
      (apiMethod === "sendMessage" || apiMethod === "sendRichMessage") &&
      hasTelegramBusDeliveryMarker(
        input.args[1],
        TELEGRAM_BUS_CROSS_TARGET_DELIVERY_FIELD,
      )
    ) {
      return isDifferentTargetScoped(input.args[1]);
    }
    if (
      apiMethod === "deleteMessage" ||
      apiMethod === "editMessageReplyMarkup" ||
      apiMethod === "editMessageText"
    ) {
      if (!isTargetMessageScoped(input.args[1])) return false;
      const body = input.args[1] as Record<string, unknown>;
      const messageId =
        typeof body.message_id === "number"
          ? body.message_id
          : Number(body.message_id);
      return input.isMessageOwned?.(target!.chatId, messageId) === true;
    }
    return allowedCallMethods.has(apiMethod) && isTargetScoped(input.args[1]);
  }
  if (input.method === "callMultipart") {
    const apiMethod = input.args[0];
    return (
      typeof apiMethod === "string" &&
      allowedMultipartMethods.has(apiMethod) &&
      isTargetScoped(input.args[1])
    );
  }
  return false;
}

interface TelegramFollowerApiCallAuthorizationInput {
  follower: TelegramBusFollowerView;
  method: string;
  args: unknown[];
}

export function createTelegramFollowerApiCallAuthorizer(deps: {
  isMessageOwned(input: {
    chatId: number;
    messageId: number;
    follower: TelegramBusFollowerView;
  }): boolean;
}): (input: TelegramFollowerApiCallAuthorizationInput) => boolean {
  return (input) =>
    isTelegramFollowerApiCallAllowed({
      ...input,
      isMessageOwned(chatId, messageId) {
        return deps.isMessageOwned({
          chatId,
          messageId,
          follower: input.follower,
        });
      },
    });
}

export interface TelegramBusAgentTargetSelector {
  chatId?: number;
  threadId?: number;
  threadName?: string;
}

export interface TelegramBusAgentMessage {
  target: TelegramTarget & { threadId: number };
  messageId: number;
  text: string;
}

export interface TelegramBusFollowerDeliveryIdentity {
  deliveryId: string;
  sourceUpdateId: number;
  recipientBindingKey: string;
}

type TelegramBusForeignUpdateFailureClass =
  | "source-update-identity-missing"
  | "source-proof-invalid"
  | "recipient-binding-missing"
  | "recipient-generation-missing"
  | "recipient-ownership-stale"
  | "transport-failed"
  | "acknowledgement-missing"
  | "acknowledgement-rejected"
  | "acknowledgement-mismatched"
  | "durable-receipt-missing"
  | "durable-receipt-mismatched";

export type TelegramBusForeignUpdateSettlement =
  | {
      status: "accepted";
      delivery: TelegramBusFollowerDeliveryIdentity;
    }
  | {
      status: "retryable" | "terminal-rejected";
      failureClass: TelegramBusForeignUpdateFailureClass;
      message: string;
      delivery?: TelegramBusFollowerDeliveryIdentity;
      sourceUpdateId?: number;
    };

export function createTelegramBusFollowerDeliveryIdentity(input: {
  kind:
    | "leader.forwardCallback"
    | "leader.forwardReaction"
    | "leader.forwardMessage"
    | "leader.forwardEditedMessage";
  recipientBindingKey: string;
  sourceUpdateId: number;
  albumSourceUpdateIds?: number[];
}): TelegramBusFollowerDeliveryIdentity {
  if (
    !input.recipientBindingKey ||
    !Number.isSafeInteger(input.sourceUpdateId) ||
    input.sourceUpdateId < 0
  ) {
    throw new Error("Telegram follower delivery identity is incomplete.");
  }
  const deliveryId = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        kind: input.kind,
        recipientBindingKey: input.recipientBindingKey,
        sourceUpdateId: input.sourceUpdateId,
        albumSourceUpdateIds: input.albumSourceUpdateIds,
      }),
    )
    .digest("hex");
  return {
    deliveryId: `telegram-follower-v1-${deliveryId}`,
    sourceUpdateId: input.sourceUpdateId,
    recipientBindingKey: input.recipientBindingKey,
  };
}

export type TelegramBusEnvelope = (
  | {
      kind: "follower.register";
      requestId: string;
      recoverConnection?: true;
      /** Explicit new-connection demand distinct from recovery; grants no restore or automatic eviction. */
      demandNewConnection?: true;
      registration: TelegramBusInstanceRegistration;
    }
  | {
      kind: "follower.restoreWorkspace";
      requestId: string;
      registration: TelegramBusInstanceRegistration;
    }
  | {
      kind: "follower.heartbeat";
      requestId: string;
      instanceId: string;
      registrationGeneration?: string;
      sentAtMs: number;
    }
  | {
      kind: "follower.disconnect";
      requestId: string;
      instanceId: string;
      registrationGeneration?: string;
      sentAtMs: number;
    }
  | {
      kind: "follower.setThreadDisplayMode";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      mode: TelegramThreadDisplayMode;
    }
  | {
      kind: "follower.renameThread";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      target: TelegramTarget & { threadId: number };
      threadName: string;
      sentAtMs: number;
    }
  | {
      kind: "follower.resetThreadName";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      target: TelegramTarget & { threadId: number };
      sentAtMs: number;
    }
  | {
      kind:
        | "follower.publishSessionReplacement"
        | "follower.cancelSessionReplacement"
        | "follower.settleSessionReplacement";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      intent: TelegramSessionReplacementIntent;
      sentAtMs: number;
    }
  | {
      kind: "leader.forwardCallback";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      delivery: TelegramBusFollowerDeliveryIdentity;
      /** Ordered donor journal proof; absent only for non-Worker callers before cutover. */
      preparedSources?: TelegramBusPreparedCommandSource[];
      query: unknown;
      sentAtMs: number;
    }
  | {
      kind: "leader.forwardReaction";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      delivery: TelegramBusFollowerDeliveryIdentity;
      preparedSources?: TelegramBusPreparedCommandSource[];
      reactionUpdate: unknown;
      sentAtMs: number;
    }
  | {
      kind: "leader.forwardMessage";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      delivery: TelegramBusFollowerDeliveryIdentity;
      preparedSources?: TelegramBusPreparedCommandSource[];
      message: unknown;
      forwardCommentBatchPosition?: "comment" | "forward";
      sentAtMs: number;
    }
  | {
      kind: "leader.forwardEditedMessage";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      delivery: TelegramBusFollowerDeliveryIdentity;
      preparedSources?: TelegramBusPreparedCommandSource[];
      message: unknown;
      sentAtMs: number;
    }
  | {
      kind: "leader.prepareLiveRebind";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      recipientSessionId: string;
      recipientBindingKey: string;
      operationId: string;
      updates: ({ update_id: number } & Record<string, unknown>)[];
      selectedCommand?: TelegramBusSelectedCommandInput;
      sentAtMs: number;
    }
  | {
      kind: "leader.applyLiveRebind";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      recipientSessionId: string;
      recipientBindingKey: string;
      operationId: string;
      sourceUpdateIds: number[];
      mode: "apply" | "inspect";
      preparedSource?: TelegramBusPreparedCommandSource;
      selectedCommand?: TelegramBusSelectedCommandInput;
      sentAtMs: number;
    }
  | {
      kind: "leader.settleLiveRebind";
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      recipientSessionId: string;
      recipientBindingKey: string;
      operationId: string;
      sourceUpdateIds: number[];
      mode: "release" | "discard" | "observe" | "observe-held" | "observe-command";
      /** The Worker replaced the registry row after apply. Publish that lifetime only on release. */
      registrationIncarnation?: string;
      oldTarget?: TelegramTarget & { threadId: number };
      preparedSource?: TelegramBusPreparedCommandSource;
      selectedCommand?: TelegramBusSelectedCommandInput;
      sentAtMs: number;
    }
  | {
      kind: "leader.offerQueueHandoff";
      recipientProof?: string;
      requestId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      donorInstanceId: string;
      donorProcessId: number;
      donorProcessBirthId: string;
      donorSessionGeneration: number;
      donorAcquisitionId: string;
      donorAcquiredAtMs: number;
      handoffToken: string;
      payload: TelegramQueueHandoffPayload;
      sentAtMs: number;
    }
  | {
      kind: "follower.offerQueueHandoff";
      routeProof?: string;
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      donorProcessId: number;
      donorProcessBirthId: string;
      donorSessionGeneration: number;
      donorAcquisitionId: string;
      donorAcquiredAtMs: number;
      handoffToken: string;
      payload: TelegramQueueHandoffPayload;
      sentAtMs: number;
    }
  | {
      kind: "follower.observeQueueHandoff";
      requestId: string;
      offerRequestId: string;
      offerProof: string;
      instanceId: string;
      registrationGeneration: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
      routeProof: string;
    }
  | {
      kind: "leader.observeQueueHandoff";
      requestId: string;
      offerRequestId: string;
      offerProof: string;
      donorInstanceId: string;
      recipientInstanceId: string;
      recipientRegistrationGeneration: string;
    }
  | {
      kind: "follower.resolveQueueTarget";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      target: TelegramTarget & { threadId: number };
    }
  | {
      kind: "follower.resolveAgentTarget";
      requestId: string;
      instanceId: string;
      registrationGeneration?: string;
      selector: TelegramBusAgentTargetSelector;
      sentAtMs: number;
    }
  | {
      kind: "follower.routeAgentMessage";
      requestId: string;
      instanceId: string;
      registrationGeneration?: string;
      message: TelegramBusAgentMessage;
      sentAtMs: number;
    }
  | TelegramBusSelectedMenuDelivery
  | {
      kind: "follower.callApi";
      requestId: string;
      instanceId: string;
      registrationGeneration?: string;
      /** Ordinary API binding identity from the original acknowledged registry row. */
      apiRegistrationIncarnation?: string;
      method: string;
      args: unknown[];
      sentAtMs: number;
    }
  | {
      kind: "follower.channelOperation";
      requestId: string;
      instanceId: string;
      registrationGeneration: string;
      registrationIncarnation: string;
      operation: TelegramBusChannelOperation;
      sentAtMs: number;
    }
  | {
      /** Side-effect-free leader liveness probe; any acknowledgement proves a responsive event loop. */
      kind: "bus.probe";
      requestId: string;
    }
  | {
      kind: "bus.ack";
      requestId: string;
      ok: boolean;
      message?: string;
      result?: unknown;
      protocol?: TelegramBusProtocolIdentity;
      error?:
        | {
            code:
              | "commit-unknown"
              | "group-send-rejected"
              | "shared-edit-rejected"
              | "request-id-collision"
              | "ledger-overloaded"
              | "incompatible-protocol"
              | "classic-only"
              | "stale-target"
              | "follower-api-not-allowed"
              | "workspace-binding-unavailable"
              | "download-failed";
            download?: TelegramBusDownloadFailure;
            method?: string;
            chatId?: number;
            threadId?: number;
            status?: undefined;
          }
        | {
            code?: undefined;
            status: 401 | 403;
          };
    }
) & { auth?: string };

/** Follower-staged queue handoff offer before the follower adds its own request and registration framing. */
export type TelegramBusFollowerQueueHandoffOffer = Omit<
  Extract<TelegramBusEnvelope, { kind: "follower.offerQueueHandoff" }>,
  | "kind"
  | "requestId"
  | "instanceId"
  | "registrationGeneration"
  | "sentAtMs"
  | "auth"
>;

/** Leader-routed queue handoff offer as donors and leaders exchange it before envelope framing. */
export type TelegramBusLeaderQueueHandoffOffer = Omit<
  Extract<TelegramBusEnvelope, { kind: "leader.offerQueueHandoff" }>,
  "kind" | "recipientProof"
>;

type TelegramBusEnvelopeTrafficClass =
  "bootstrap" | "generation-fenced" | "response";

export function getTelegramBusEnvelopeTrafficClass(
  envelope: TelegramBusEnvelope,
): TelegramBusEnvelopeTrafficClass {
  if (
    envelope.kind === "follower.register" ||
    envelope.kind === "follower.restoreWorkspace" ||
    envelope.kind === "bus.probe"
  )
    return "bootstrap";
  if (envelope.kind === "bus.ack") return "response";
  return "generation-fenced";
}

export function createTelegramBusRequestId(input: {
  instanceId: string;
  sequence: number;
}): string {
  return `${input.instanceId}:${input.sequence}`;
}

export function createTelegramBusRequestIdFactory(
  instanceId: string,
): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return createTelegramBusRequestId({ instanceId, sequence });
  };
}

export function encodeTelegramBusEnvelope(
  envelope: TelegramBusEnvelope,
): string {
  return `${JSON.stringify(envelope)}\n`;
}

export function parseTelegramBusEnvelope(
  line: string,
): TelegramBusEnvelope | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const kind = value.kind;
  const requestId = value.requestId;
  if (typeof kind !== "string" || typeof requestId !== "string") {
    return undefined;
  }
  let envelope: TelegramBusEnvelope | undefined;
  switch (kind) {
    case "follower.register":
    case "follower.restoreWorkspace":
      envelope = parseRegisterEnvelope(value, requestId, kind);
      break;
    case "follower.heartbeat":
    case "follower.disconnect":
      envelope = parseFollowerPresenceEnvelope(value, requestId, kind);
      break;
    case "follower.setThreadDisplayMode":
      if (
        typeof value.instanceId === "string" &&
        typeof value.registrationGeneration === "string" &&
        (value.mode === "letters" ||
          value.mode === "names" ||
          value.mode === "directory-snake" ||
          value.mode === "directory-title")
      ) {
        envelope = {
          kind,
          requestId,
          instanceId: value.instanceId,
          registrationGeneration: value.registrationGeneration,
          mode: value.mode,
        };
      }
      break;
    case "follower.renameThread":
      envelope = parseRenameThreadEnvelope(value, requestId);
      break;
    case "follower.resetThreadName": {
      const target = parseTarget(value.target);
      if (
        typeof value.instanceId === "string" &&
        typeof value.registrationGeneration === "string" &&
        typeof value.sentAtMs === "number" &&
        target?.threadId !== undefined
      ) {
        envelope = {
          kind,
          requestId,
          instanceId: value.instanceId,
          registrationGeneration: value.registrationGeneration,
          target: { chatId: target.chatId, threadId: target.threadId },
          sentAtMs: value.sentAtMs,
        };
      }
      break;
    }
    case "follower.publishSessionReplacement":
    case "follower.cancelSessionReplacement":
    case "follower.settleSessionReplacement": {
      const intent = normalizeTelegramSessionReplacementIntent(value.intent);
      if (
        typeof value.instanceId === "string" &&
        typeof value.registrationGeneration === "string" &&
        typeof value.sentAtMs === "number" &&
        intent
      ) {
        envelope = {
          kind,
          requestId,
          instanceId: value.instanceId,
          registrationGeneration: value.registrationGeneration,
          intent,
          sentAtMs: value.sentAtMs,
        };
      }
      break;
    }
    case "leader.forwardCallback":
      envelope = parseForwardCallbackEnvelope(value, requestId);
      break;
    case "leader.forwardReaction":
      envelope = parseForwardReactionEnvelope(value, requestId);
      break;
    case "leader.forwardMessage":
      envelope = parseForwardMessageEnvelope(
        value,
        requestId,
        "leader.forwardMessage",
      );
      break;
    case "leader.forwardEditedMessage":
      envelope = parseForwardMessageEnvelope(
        value,
        requestId,
        "leader.forwardEditedMessage",
      );
      break;
    case "leader.prepareLiveRebind": {
      const selectedCommand = parseSelectedCommandInput(value.selectedCommand);
      if (
        !hasOnlyWireKeys(value, [
          "kind",
          "requestId",
          "auth",
          "recipientInstanceId",
          "recipientRegistrationGeneration",
          "recipientSessionId",
          "recipientBindingKey",
          "operationId",
          "updates",
          "selectedCommand",
          "sentAtMs",
        ]) ||
        (Object.hasOwn(value, "selectedCommand") &&
          (!selectedCommand ||
            !Array.isArray(value.updates) ||
            value.updates.length !== 1))
      )
        break;
      const recipient = parseLiveRebindRecipient(value);
      if (
        recipient &&
        Array.isArray(value.updates) &&
        value.updates.every(isRecord) &&
        isUniqueSourceUpdateIds(
          value.updates.map((update) => update.update_id),
        ) &&
        typeof value.sentAtMs === "number" &&
        Number.isFinite(value.sentAtMs)
      ) {
        envelope = {
          kind: "leader.prepareLiveRebind",
          requestId,
          ...recipient,
          updates: value.updates as ({ update_id: number } & Record<
            string,
            unknown
          >)[],
          sentAtMs: value.sentAtMs,
          ...(selectedCommand ? { selectedCommand } : {}),
        };
      }
      break;
    }
    case "leader.applyLiveRebind":
    case "leader.settleLiveRebind": {
      const selectedCommand = parseSelectedCommandInput(value.selectedCommand),
        preparedSource = parsePreparedCommandSource(value.preparedSource);
      if (
        !hasOnlyWireKeys(value, [
          "kind",
          "requestId",
          "auth",
          "recipientInstanceId",
          "recipientRegistrationGeneration",
          "recipientSessionId",
          "recipientBindingKey",
          "operationId",
          "sourceUpdateIds",
          "mode",
          "oldTarget",
          "registrationIncarnation",
          "selectedCommand",
          "preparedSource",
          "sentAtMs",
        ]) ||
        (value.mode === "release"
          ? typeof value.registrationIncarnation !== "string" || !/^[a-f0-9]{48}$/.test(value.registrationIncarnation)
          : Object.hasOwn(value, "registrationIncarnation")) ||
        (Object.hasOwn(value, "preparedSource") && !selectedCommand) ||
        (value.mode === "observe-command" &&
          (!selectedCommand || Object.hasOwn(value, "oldTarget"))) ||
        (value.mode === "observe-held" && (parseThreadTarget(value.oldTarget)?.threadId ?? 0) <= 0)
      )
        break;
      if (
        Object.hasOwn(value, "selectedCommand") &&
        (!selectedCommand ||
          !Array.isArray(value.sourceUpdateIds) ||
          value.sourceUpdateIds.length !== 1 ||
          !preparedSource ||
          preparedSource.updateId !== value.sourceUpdateIds[0] ||
          preparedSource.journalBindingKey !== value.recipientBindingKey)
      )
        break;
      const recipient = parseLiveRebindRecipient(value);
      if (
        recipient &&
        (value.kind === "leader.applyLiveRebind"
          ? value.mode === "apply" || value.mode === "inspect"
          : value.mode === "release" ||
            value.mode === "discard" ||
            value.mode === "observe-command" ||
            ((value.mode === "observe" || value.mode === "observe-held") &&
              !!parseThreadTarget(value.oldTarget))) &&
        isUniqueSourceUpdateIds(value.sourceUpdateIds) &&
        typeof value.sentAtMs === "number" &&
        Number.isFinite(value.sentAtMs)
      ) {
        envelope = {
          kind: value.kind,
          requestId,
          ...recipient,
          sourceUpdateIds: value.sourceUpdateIds,
          mode: value.mode as
            | "apply"
            | "inspect"
            | "release"
            | "discard"
            | "observe"
            | "observe-held"
            | "observe-command",
          sentAtMs: value.sentAtMs,
          ...(value.registrationIncarnation ? { registrationIncarnation: value.registrationIncarnation } : {}),
          ...((value.mode === "observe" || value.mode === "observe-held")
            ? { oldTarget: parseThreadTarget(value.oldTarget)! }
            : {}),
          ...(selectedCommand ? { selectedCommand, preparedSource } : {}),
        } as TelegramBusEnvelope;
      }
      break;
    }
    case "leader.offerQueueHandoff":
      envelope = parseQueueHandoffEnvelope(
        value,
        requestId,
        "leader.offerQueueHandoff",
      );
      break;
    case "follower.offerQueueHandoff":
      envelope = parseQueueHandoffEnvelope(
        value,
        requestId,
        "follower.offerQueueHandoff",
      );
      break;
    case "follower.observeQueueHandoff":
    case "leader.observeQueueHandoff": {
      if (!nonempty(requestId, 512) || !nonempty(value.auth, 512) ||
          !nonempty(value.offerRequestId, 512) || value.offerRequestId === requestId || !isQueueRouteProof(value.offerProof) ||
          !nonempty(value.recipientInstanceId, 256) || !nonempty(value.recipientRegistrationGeneration, 512)) break;
      const fields = { requestId, offerRequestId: value.offerRequestId, offerProof: value.offerProof, recipientInstanceId: value.recipientInstanceId,
        recipientRegistrationGeneration: value.recipientRegistrationGeneration };
      if (kind === "leader.observeQueueHandoff") {
        if (nonempty(value.donorInstanceId, 256) && Object.keys(value).length === 8)
          envelope = { kind, ...fields, donorInstanceId: value.donorInstanceId };
      } else if (nonempty(value.instanceId, 256) && nonempty(value.registrationGeneration, 512) &&
          isQueueRouteProof(value.routeProof) && Object.keys(value).length === 10)
        envelope = { kind, ...fields, instanceId: value.instanceId, registrationGeneration: value.registrationGeneration,
          routeProof: value.routeProof };
      break;
    }
    case "follower.resolveQueueTarget": {
      const target = parseQueueTarget(value.target);
      if (target && nonempty(requestId, 512) && nonempty(value.instanceId, 256) &&
          nonempty(value.registrationGeneration, 512) && nonempty(value.auth, 512) &&
          Object.keys(value).every(key => ["kind", "requestId", "auth", "instanceId", "registrationGeneration", "target"].includes(key)))
        envelope = { kind, requestId, instanceId: value.instanceId, registrationGeneration: value.registrationGeneration, target };
      break;
    }
    case "follower.resolveAgentTarget":
      envelope = parseResolveAgentTargetEnvelope(value, requestId);
      break;
    case "follower.routeAgentMessage":
      envelope = parseRouteAgentMessageEnvelope(value, requestId);
      break;
    case "follower.deliverSelectedMenu":
      envelope = parseSelectedMenuDeliveryEnvelope(value, requestId);
      break;
    case "follower.callApi":
      envelope = parseCallApiEnvelope(value, requestId);
      break;
    case "follower.channelOperation":
      envelope = parseChannelOperationEnvelope(value, requestId);
      break;
    case "bus.probe":
      envelope = { kind, requestId };
      break;
    case "bus.ack":
      envelope = parseAckEnvelope(value, requestId);
      break;
    default:
      return undefined;
  }
  const auth = value.auth;
  if (envelope && typeof auth === "string") envelope.auth = auth;
  return envelope;
}

/**
 * One leader liveness observation. `silent` (connected or connecting, no answer within the window) and
 * `unreachable` (an endpoint that refuses connections: nobody listens) can support a takeover. A missing endpoint is
 * `unknown`: the elected Worker may still be starting. Any bytes or an orderly close prove the peer's event
 * loop handled the connection, so even a negative acknowledgement is `responsive`.
 */
export type TelegramBusLeaderProbeResult =
  | "responsive"
  | "silent"
  | "unreachable"
  | "unknown";

export function probeTelegramBusLeader(input: {
  socketPath: TelegramBusSocketPathSource;
  secret?: string;
  timeoutMs?: number;
}): Promise<TelegramBusLeaderProbeResult> {
  const timeoutMs = input.timeoutMs ?? TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let socket: Socket | undefined;
    const finish = (result: TelegramBusLeaderProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("silent"), timeoutMs);
    let connected = false;
    try {
      socket = createConnection(resolveTelegramBusSocketPath(input.socketPath));
    } catch {
      finish("unknown");
      return;
    }
    socket.once("connect", () => {
      connected = true;
      socket!.write(
        encodeTelegramBusEnvelope({
          kind: "bus.probe",
          requestId: `probe:${randomBytes(8).toString("hex")}`,
          ...(input.secret ? { auth: input.secret } : {}),
        }),
      );
    });
    socket.once("data", () => finish("responsive"));
    socket.once("end", () => finish("responsive"));
    socket.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(
        !connected && code === "ECONNREFUSED" ? "unreachable" : "unknown",
      );
    });
  });
}

/**
 * Takeover evidence replacing the retired file heartbeat: a full silent window, or an unreachable endpoint
 * confirmed again after one more window (a just-started leader binds its socket well within it). The owner must
 * stay the same throughout; the lock acquisition then CAS-checks that exact owner.
 */
export async function proveTelegramBusLeaderUnresponsive(input: {
  probe: () => Promise<TelegramBusLeaderProbeResult>;
  isSameOwner: () => boolean;
  sleep: (ms: number) => Promise<void>;
  windowMs?: number;
}): Promise<boolean> {
  const first = await input.probe();
  if (first === "silent") return input.isSameOwner();
  if (first !== "unreachable") return false;
  await input.sleep(input.windowMs ?? TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS);
  if (!input.isSameOwner()) return false;
  const second = await input.probe();
  return (second === "silent" || second === "unreachable") && input.isSameOwner();
}

/** Composition-ready takeover proof for one profile's leader lock and endpoint. */
export function createTelegramBusLeaderUnresponsivenessProof(deps: {
  getLeaderState: () => TelegramLockState;
  getLeaderSocketPath: () => string;
  probe?: typeof probeTelegramBusLeader;
  sleep?: (ms: number) => Promise<void>;
}): (owner: TelegramLockEntry) => Promise<boolean> {
  const probe = deps.probe ?? probeTelegramBusLeader;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return (owner) =>
    proveTelegramBusLeaderUnresponsive({
      probe: () =>
        probe({
          socketPath: owner.busSocketPath ?? deps.getLeaderSocketPath(),
          secret: owner.busSecret,
        }),
      isSameOwner: () => {
        const state = deps.getLeaderState();
        return (
          state.kind === "active-elsewhere" &&
          isSameTelegramLockOwner(state.lock, owner)
        );
      },
      sleep,
    });
}

interface TelegramBusLocalServer {
  start: (assertAuthority?: () => void) => Promise<void>;
  stop: () => Promise<void>;
  ensureEndpoint: () => Promise<boolean>;
}

const TELEGRAM_ACTIVE_LOCAL_SERVERS = Symbol.for(
  "@llblab/pi-telegram/active-local-servers",
);
type TelegramBusServerGlobal = typeof globalThis & {
  [TELEGRAM_ACTIVE_LOCAL_SERVERS]?: Map<string, TelegramBusLocalServer>;
};

function getActiveTelegramBusLocalServers(): Map<
  string,
  TelegramBusLocalServer
> {
  const root = globalThis as TelegramBusServerGlobal;
  return (root[TELEGRAM_ACTIVE_LOCAL_SERVERS] ??= new Map());
}

export type TelegramBusSocketPathSource = string | (() => string);

export function resolveTelegramBusSocketPath(
  source: TelegramBusSocketPathSource,
  platform: NodeJS.Platform | string = getPlatform(),
): string {
  const endpoint = typeof source === "function" ? source() : source;
  if (platform === "win32") {
    if (isTelegramBusPipePath(endpoint)) return endpoint;
    return getTelegramBusPipePath({
      agentDir: dirname(endpoint),
      scope: basename(endpoint),
    });
  }
  const ownerScope = process.getuid?.() ?? "user";
  const fallbackDir = join(tmpdir(), `pi-telegram-${ownerScope}`);
  if (
    dirname(endpoint) === fallbackDir &&
    /^[0-9a-f]{16}\.sock$/u.test(basename(endpoint))
  ) {
    return endpoint;
  }
  if (
    Buffer.byteLength(endpoint) <= TELEGRAM_BUS_MAX_DIRECT_UNIX_ENDPOINT_BYTES
  ) {
    return endpoint;
  }
  const digest = createHash("sha256")
    .update(endpoint)
    .digest("hex")
    .slice(0, 16);
  return join(fallbackDir, `${digest}.sock`);
}

interface TelegramBusLocalServerDeps {
  socketPath: TelegramBusSocketPathSource;
  handleEnvelope: (
    envelope: TelegramBusEnvelope,
  ) =>
    Promise<TelegramBusEnvelope | undefined> | TelegramBusEnvelope | undefined;
  recordTransportEvent?: TelegramBusTransportEventRecorder;
  beforeEndpointPublication?: () => Promise<void> | void;
  commitEndpointPublication?: (commit: () => void) => boolean | Promise<boolean>;
  requestLedgerMaxEntries?: number;
  /** Worker teardown must also join handlers whose callers disconnected. */
  drainRequestsOnStop?: boolean;
  captureHandoffAuthority?: (envelope: Extract<TelegramBusEnvelope, {
    kind: "leader.offerQueueHandoff" | "leader.observeQueueHandoff";
  }>) => (() => boolean) | undefined;
  /** Artifact-only gate, called before every lookup and again before releasing an ACK. */
  captureArtifactAuthority?: (envelope: Extract<TelegramBusEnvelope, { kind: "follower.callApi" }>) => (() => boolean) | undefined;
  /** Seal the native response path without an ACK when the service loses authority. */
  canRespond?: () => boolean;
  shouldDropResponse?: (
    request: TelegramBusEnvelope,
    response: TelegramBusEnvelope,
  ) => boolean;
}

/** Local IPC issuance proof only: this callback/error never enters the envelope or certifies a remote API effect. */
export class TelegramBusLocalAuthorityError extends Error {
  readonly requestIssued: boolean;
  constructor(requestIssued: boolean, reason?: string) {
    super(
      reason
        ? `Telegram bus local authority is unavailable: ${reason}`
        : "Telegram bus local authority is unavailable.",
    );
    this.name = "TelegramBusLocalAuthorityError";
    this.requestIssued = requestIssued;
  }
}

/** Origin-local proof only; never serialized as a remote execution grant. */
export class TelegramBusArtifactIpcError extends Error {
  readonly requestIssued: boolean;
  constructor(requestIssued: boolean, cause: unknown) {
    super("Artifact IPC operation did not complete.", { cause });
    this.name = "TelegramBusArtifactIpcError";
    this.requestIssued = requestIssued;
  }
}

interface TelegramBusLocalClientOptions {
  /** Original registration-only budget. Never consulted after issuance or serialized. */
  connectionReadiness?: TelegramFollowerReadiness;
  assertAuthority?: () => void;
  /** Selected menus only: bounded recipient observation before this socket's one write. */
  beforeSelectedMenuWrite?: (isOpen: () => boolean) => void | Promise<void>;
  /** Selected menus only: check local identity on receipt; the caller owns the exact result's State proof. */
  assertResponseAuthority?: () => void;
  onRequestIssued?: () => void;
  socketPath: string;
  envelope: TelegramBusEnvelope;
  timeoutMs?: number;
  retry?: TelegramBusTransportRetryPolicy;
  recordTransportEvent?: TelegramBusTransportEventRecorder;
}

interface TelegramBusForeignOwnedForwarderDeps<TMessage = unknown> {
  socketPath: TelegramBusSocketPathSource;
  createRequestId: () => string;
  getNowMs?: () => number;
  timeoutMs?: number;
  getAuthSecret?: () => string | undefined;
  getForwardCommentBatchPosition?: (
    message: TMessage,
  ) => "comment" | "forward" | undefined;
  localProtocolIdentity?: TelegramBusProtocolIdentity;
  validateForwardOwnership?: (
    ownership: TelegramBusForwardOwnership,
  ) => boolean;
  /** Best-effort notification after an exact durable ACK, including on replay. */
  onAcceptedActivity?: (
    ownership: TelegramBusForwardOwnership,
    evidence: Readonly<TelegramBusFollowerDeliveryIdentity>,
  ) => void | Promise<void>;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramBusForwardOwnership {
  instanceId: string;
  ownerGeneration?: string;
  recipientBindingKey?: string;
  protocolIdentity?: TelegramBusProtocolIdentity;
}

export function isTelegramBusForwardOwnershipCurrent(
  expected: TelegramBusForwardOwnership,
  current: TelegramBusForwardOwnership | undefined,
): boolean {
  return Boolean(
    current &&
    current.instanceId === expected.instanceId &&
    current.ownerGeneration === expected.ownerGeneration &&
    current.recipientBindingKey === expected.recipientBindingKey &&
    JSON.stringify(current.protocolIdentity) ===
      JSON.stringify(expected.protocolIdentity),
  );
}

type TelegramBusDurableForwardEnvelope = Extract<
  TelegramBusEnvelope,
  {
    kind:
      | "leader.forwardCallback"
      | "leader.forwardReaction"
      | "leader.forwardMessage"
      | "leader.forwardEditedMessage";
  }
> & {
  recipientRegistrationGeneration: string;
  delivery: TelegramBusFollowerDeliveryIdentity;
};

function getTelegramBusForwardSourceUpdateId(
  value: unknown,
): number | undefined {
  if (!isRecord(value)) return undefined;
  const updateId = value.pi_telegram_source_update_id;
  return Number.isSafeInteger(updateId) && (updateId as number) >= 0
    ? (updateId as number)
    : undefined;
}

/** One receipt binds the entire ordered album, never just its first update. */
export function getTelegramBusAlbumSourceIds(messages: unknown[]): number[] {
  if (messages.length < 2 || messages.length > 10) throw new Error("Invalid Telegram album size.");
  let previous = -1;
  return messages.map(message => {
    const id = getTelegramBusForwardSourceUpdateId(message);
    if (id === undefined || id <= previous) throw new Error("Invalid Telegram album source order.");
    previous = id;
    return id;
  });
}

/**
 * Leader-to-follower forwards and control replies share the stale-liveness window: a follower doing journal work or stalled
 * by an ordinary multi-second Pi/TUI turn, or a slower Windows named pipe, is not a lost recipient.
 */
export const TELEGRAM_BUS_FOLLOWER_CONTROL_TIMEOUT_MS =
  TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS;

export function createTelegramBusForeignOwnedUpdateForwarder<
  TContext,
  TReactionUpdate,
  TCallbackQuery,
  TMessage = unknown,
>(
  deps: TelegramBusForeignOwnedForwarderDeps<TMessage>,
): {
  forwardCallback: (input: {
    query: TCallbackQuery;
    ownership: TelegramBusForwardOwnership;
    ctx: TContext;
    preparedSources?: TelegramBusPreparedCommandSource[];
    assertAuthority?: () => void;
  }) => Promise<TelegramBusForeignUpdateSettlement>;
  forwardReaction: (input: {
    reactionUpdate: TReactionUpdate;
    ownership: TelegramBusForwardOwnership;
    ctx: TContext;
    preparedSources?: TelegramBusPreparedCommandSource[];
    assertAuthority?: () => void;
  }) => Promise<TelegramBusForeignUpdateSettlement>;
  forwardMessage: (input: {
    message: TMessage | TMessage[];
    ownership: TelegramBusForwardOwnership;
    ctx: TContext;
    preparedSources?: TelegramBusPreparedCommandSource[];
    /** Process-local source/recipient lifetime; never part of the wire envelope. */
    assertAuthority?: () => void;
  }) => Promise<TelegramBusForeignUpdateSettlement>;
  forwardEditedMessage: (input: {
    message: TMessage;
    ownership: TelegramBusForwardOwnership;
    ctx: TContext;
    preparedSources?: TelegramBusPreparedCommandSource[];
    assertAuthority?: () => void;
  }) => Promise<TelegramBusForeignUpdateSettlement>;
} {
  const getNowMs = deps.getNowMs ?? Date.now;
  const reject = (input: {
    status: "retryable" | "terminal-rejected";
    failureClass: TelegramBusForeignUpdateFailureClass;
    message: string;
    envelopeKind: TelegramBusDurableForwardEnvelope["kind"];
    ownership: TelegramBusForwardOwnership;
    delivery?: TelegramBusFollowerDeliveryIdentity;
    sourceUpdateId?: number;
  }): TelegramBusForeignUpdateSettlement => {
    const settlement: TelegramBusForeignUpdateSettlement = {
      status: input.status,
      failureClass: input.failureClass,
      message: input.message,
      ...(input.delivery ? { delivery: input.delivery } : {}),
      ...(input.sourceUpdateId !== undefined
        ? { sourceUpdateId: input.sourceUpdateId }
        : {}),
    };
    deps.recordRuntimeEvent?.("bus", input.message, {
      phase: "foreign-update-forward-rejected",
      settlement: input.status,
      failureClass: input.failureClass,
      envelopeKind: input.envelopeKind,
      recipientInstanceId: input.ownership.instanceId,
      deliveryId: input.delivery?.deliveryId,
      sourceUpdateId: input.delivery?.sourceUpdateId ?? input.sourceUpdateId,
    });
    return settlement;
  };
  const prepare = (
    kind:
      | "leader.forwardCallback"
      | "leader.forwardReaction"
      | "leader.forwardMessage"
      | "leader.forwardEditedMessage",
    value: unknown,
    ownership: TelegramBusForwardOwnership,
    preparedSources?: TelegramBusPreparedCommandSource[],
  ):
    | {
        delivery: TelegramBusFollowerDeliveryIdentity;
        recipientRegistrationGeneration: string;
        preparedSources?: TelegramBusPreparedCommandSource[];
      }
    | { settlement: TelegramBusForeignUpdateSettlement } => {
    const albumSourceUpdateIds = kind === "leader.forwardMessage" && Array.isArray(value)
      ? getTelegramBusAlbumSourceIds(value) : undefined;
    const sourceUpdateId = albumSourceUpdateIds?.[0] ?? getTelegramBusForwardSourceUpdateId(value);
    if (sourceUpdateId === undefined) {
      return {
        settlement: reject({
          status: "terminal-rejected",
          failureClass: "source-update-identity-missing",
          message: "Forwarded Telegram update has no durable source identity.",
          envelopeKind: kind,
          ownership,
        }),
      };
    }
    if (!ownership.recipientBindingKey) {
      return {
        settlement: reject({
          status: "terminal-rejected",
          failureClass: "recipient-binding-missing",
          message: "Forwarded Telegram update has no stable recipient binding.",
          envelopeKind: kind,
          ownership,
          sourceUpdateId,
        }),
      };
    }
    const delivery = createTelegramBusFollowerDeliveryIdentity({
      kind, sourceUpdateId, recipientBindingKey: ownership.recipientBindingKey, albumSourceUpdateIds,
    });
    if (!ownership.ownerGeneration) {
      return {
        settlement: reject({
          status: "retryable",
          failureClass: "recipient-generation-missing",
          message:
            "Forwarded Telegram update has no live recipient generation.",
          envelopeKind: kind,
          ownership,
          delivery,
        }),
      };
    }
    const validatedPreparedSources = preparedSources === undefined
      ? undefined
      : parseForwardPreparedSources(
          preparedSources,
          delivery.sourceUpdateId,
          albumSourceUpdateIds ?? [sourceUpdateId],
        );
    if (preparedSources !== undefined && !validatedPreparedSources) {
      return {
        settlement: reject({
          status: "terminal-rejected",
          failureClass: "source-proof-invalid",
          message:
            "Forwarded Telegram update source proof does not match its durable sources.",
          envelopeKind: kind,
          ownership,
          delivery,
          sourceUpdateId,
        }),
      };
    }
    return {
      delivery,
      recipientRegistrationGeneration: ownership.ownerGeneration,
      ...(validatedPreparedSources
        ? { preparedSources: validatedPreparedSources }
        : {}),
    };
  };
  const send = async (
    envelope: TelegramBusDurableForwardEnvelope,
    ownership: TelegramBusForwardOwnership,
    assertAuthority?: () => void,
  ): Promise<TelegramBusForeignUpdateSettlement> => {
    if (
      deps.validateForwardOwnership &&
      !deps.validateForwardOwnership(ownership)
    )
      return reject({
        status: "retryable",
        failureClass: "recipient-ownership-stale",
        message: "Telegram follower ownership changed before forwarding.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    if (deps.getAuthSecret) envelope.auth = deps.getAuthSecret();
    const socketPath = resolveTelegramBusSocketPath(deps.socketPath);
    let response: TelegramBusEnvelope | undefined;
    try {
      response = await sendTelegramBusLocalEnvelope({
        socketPath,
        envelope,
        timeoutMs: deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CONTROL_TIMEOUT_MS,
        retry: assertAuthority ? { attempts: 1, delayMs: 0 } : getTelegramBusTransportRetryPolicy({
          endpoint: socketPath,
          operation: "operation",
        }),
        ...(assertAuthority || deps.validateForwardOwnership ? { assertAuthority() {
          assertAuthority?.();
          if (deps.validateForwardOwnership && !deps.validateForwardOwnership(ownership))
            throw new Error("Telegram follower forwarding ownership changed.");
        } } : {}),
      });
    } catch (error) {
      return reject({
        status: "retryable",
        failureClass: "transport-failed",
        message:
          error instanceof Error
            ? error.message
            : "Telegram follower forwarding transport failed.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    if (response?.kind !== "bus.ack") {
      return reject({
        status: "retryable",
        failureClass: "acknowledgement-missing",
        message: "Follower returned no forwarding acknowledgement.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    if (response.requestId !== envelope.requestId) {
      return reject({
        status: "terminal-rejected",
        failureClass: "acknowledgement-mismatched",
        message: "Follower returned a mismatched forwarding acknowledgement.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    if (!response.ok) {
      return reject({
        status: "retryable",
        failureClass: "acknowledgement-rejected",
        message:
          response.message ?? "Follower rejected forwarded Telegram update.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    const receipt = response.result;
    if (
      !isRecord(receipt) ||
      typeof receipt.deliveryId !== "string" ||
      !Number.isSafeInteger(receipt.sourceUpdateId)
    ) {
      return reject({
        status: "terminal-rejected",
        failureClass: "durable-receipt-missing",
        message: "Follower acknowledgement omitted the durable receipt.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    if (
      receipt.deliveryId !== envelope.delivery.deliveryId ||
      receipt.sourceUpdateId !== envelope.delivery.sourceUpdateId
    ) {
      return reject({
        status: "terminal-rejected",
        failureClass: "durable-receipt-mismatched",
        message:
          "Follower acknowledgement returned a mismatched durable receipt.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    }
    if (deps.validateForwardOwnership && !deps.validateForwardOwnership(ownership))
      return reject({
        status: "retryable",
        failureClass: "recipient-ownership-stale",
        message: "Telegram follower ownership changed before forwarding acceptance.",
        envelopeKind: envelope.kind,
        ownership,
        delivery: envelope.delivery,
      });
    const observe = deps.onAcceptedActivity;
    if (observe) {
      // ACKs carry no observation clock. The exact key survives leader replacement;
      // sourceUpdateId orders input only within a proven common source sequence epoch.
      const evidence = { ...envelope.delivery };
      const report = (error: unknown) => {
        try {
          deps.recordRuntimeEvent?.("bus", error, {
            phase: "foreign-update-forward-accepted-activity-failed",
            recipientInstanceId: ownership.instanceId,
            deliveryId: envelope.delivery.deliveryId,
            sourceUpdateId: envelope.delivery.sourceUpdateId,
          });
        } catch { /* Diagnostics cannot affect accepted custody. */ }
      };
      try {
        void Promise.resolve(observe(ownership, evidence)).catch(report);
      } catch (error) {
        report(error);
      }
    }
    return { status: "accepted", delivery: envelope.delivery };
  };
  type ForwardKind = Parameters<typeof prepare>[0];
  type ForwardBase = Pick<
    Extract<
      TelegramBusDurableForwardEnvelope,
      { kind: "leader.forwardCallback" }
    >,
    | "requestId"
    | "recipientInstanceId"
    | "recipientRegistrationGeneration"
    | "delivery"
    | "preparedSources"
  >;
  const forward = (
    kind: ForwardKind,
    value: unknown,
    ownership: TelegramBusForwardOwnership,
    build: (
      base: ForwardBase,
      sentAtMs: number,
    ) => TelegramBusDurableForwardEnvelope,
    assertAuthority?: () => void,
    preparedSources?: TelegramBusPreparedCommandSource[],
  ): Promise<TelegramBusForeignUpdateSettlement> => {
    const prepared = prepare(kind, value, ownership, preparedSources);
    if ("settlement" in prepared) return Promise.resolve(prepared.settlement);
    const base = {
      requestId: deps.createRequestId(),
      recipientInstanceId: ownership.instanceId,
      recipientRegistrationGeneration: prepared.recipientRegistrationGeneration,
      delivery: prepared.delivery,
      ...(prepared.preparedSources
        ? { preparedSources: prepared.preparedSources }
        : {}),
    };
    return send(build(base, getNowMs()), ownership, assertAuthority);
  };
  return {
    forwardCallback: ({ query, ownership, assertAuthority, preparedSources }) =>
      forward("leader.forwardCallback", query, ownership, (base, sentAtMs) => ({
        kind: "leader.forwardCallback",
        ...base,
        query,
        sentAtMs,
      }), assertAuthority, preparedSources),
    forwardReaction: ({ reactionUpdate, ownership, assertAuthority, preparedSources }) =>
      forward(
        "leader.forwardReaction",
        reactionUpdate,
        ownership,
        (base, sentAtMs) => ({
          kind: "leader.forwardReaction",
          ...base,
          reactionUpdate,
          sentAtMs,
        }),
        assertAuthority,
        preparedSources,
      ),
    forwardMessage: ({ message, ownership, assertAuthority, preparedSources }) =>
      forward("leader.forwardMessage", message, ownership, (base, sentAtMs) => {
        const forwardCommentBatchPosition = Array.isArray(message) ? undefined : deps.getForwardCommentBatchPosition?.(message);
        return {
          kind: "leader.forwardMessage",
          ...base,
          message,
          ...(forwardCommentBatchPosition !== undefined
            ? { forwardCommentBatchPosition }
            : {}),
          sentAtMs,
        };
      }, assertAuthority, preparedSources),
    forwardEditedMessage: ({ message, ownership, assertAuthority, preparedSources }) =>
      forward(
        "leader.forwardEditedMessage",
        message,
        ownership,
        (base, sentAtMs) => ({
          kind: "leader.forwardEditedMessage",
          ...base,
          message,
          sentAtMs,
        }),
        assertAuthority,
        preparedSources,
      ),
  };
}

export function listTelegramBusLiveThreadTargets(input: {
  leaderTarget?: TelegramTarget;
  followers: readonly TelegramBusFollowerView[];
}): TelegramTarget[] {
  const targets: TelegramTarget[] = [];
  if (input.leaderTarget?.threadId !== undefined) {
    targets.push(input.leaderTarget);
  }
  for (const follower of input.followers) {
    if (follower.target?.threadId !== undefined) targets.push(follower.target);
  }
  return targets;
}

/** Each capability has its own effect boundary; transport retries never replay save/dispatch/disposal. */
export function createTelegramBusLiveRebindController(deps: {
  getFollower(instanceId: string): TelegramBusFollowerView | undefined;
  localProtocolIdentity: TelegramBusProtocolIdentity;
  createRequestId(): string;
  getAuthSecret(): string | undefined;
  timeoutMs?: number;
}) {
  return async (
    input: {
      operationId: string;
      instanceId: string;
      sessionId: string;
      recipientBindingKey: string;
      isCurrent(): boolean;
      /** Local monotonic bound only; never transmitted to the follower. */
      observationDeadline?: number;
      selectedCommand?: TelegramBusSelectedCommandInput;
      preparedSource?: TelegramBusPreparedCommandSource;
    } & (
      | { updates: ({ update_id: number } & Record<string, unknown>)[] }
      | {
          mode:
            | "apply"
            | "inspect"
            | "release"
            | "discard"
            | "observe"
            | "observe-held"
            | "observe-command";
          sourceUpdateIds: number[];
          slot: string;
          target: TelegramTarget & { threadId: number };
          oldTarget: TelegramTarget & { threadId: number };
        }
    ),
  ): Promise<
    | TelegramBusLiveRebindSaveObservation
    | TelegramBusLiveRebindApplyObservation
    | TelegramBusLiveRebindSettlementObservation
    | TelegramBusLiveRebindWorkObservation
    | TelegramBusLiveRebindCommandObservation
    | undefined
  > => {
    const isCurrent = input.isCurrent.bind(input),
      localProtocol = structuredClone(deps.localProtocolIdentity);
    const selectedCommand = parseSelectedCommandInput(input.selectedCommand),
      held = selectedCommand,
      preparedSource = parsePreparedCommandSource(input.preparedSource);
    if (
      !hasOnlyWireKeys(input, [
        "operationId",
        "instanceId",
        "sessionId",
        "recipientBindingKey",
        "isCurrent",
        "observationDeadline",
        "selectedCommand",
        "preparedSource",
        "updates",
        "mode",
        "sourceUpdateIds",
        "slot",
        "target",
        "oldTarget",
      ]) ||
      ("mode" in input &&
        (![
          "apply",
          "inspect",
          "release",
          "discard",
          "observe",
          "observe-held",
          "observe-command",
        ].includes(input.mode) ||
          (input.mode === "observe-command" && !selectedCommand)))
    )
      return undefined;
    if (
      (input.preparedSource !== undefined &&
        (!held ||
          !preparedSource ||
          preparedSource.journalBindingKey !== input.recipientBindingKey ||
          preparedSource.updateId !==
            ("mode" in input
              ? input.sourceUpdateIds[0]
              : input.updates[0]?.update_id))) ||
      (held && "mode" in input && !preparedSource)
    )
      return undefined;
    if (
      input.selectedCommand !== undefined &&
      (!held ||
        ("mode" in input
          ? input.sourceUpdateIds.length !== 1 ||
            !areTelegramTargetsEqual(input.target, held.target)
          : input.updates.length !== 1))
    )
      return undefined;
    const marker = selectedCommand ? { selectedCommand } : {};
    const expected = structuredClone({
      operationId: input.operationId,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
      recipientBindingKey: input.recipientBindingKey,
      ...(held
        ? { ...marker, ...(preparedSource ? { preparedSource } : {}) }
        : {}),
      ...("mode" in input
        ? {
            mode: input.mode,
            sourceUpdateIds: input.sourceUpdateIds,
            slot: input.slot,
            target: input.target,
            oldTarget: input.oldTarget,
          }
        : { updates: input.updates }),
    });
    const observing = "mode" in expected && (expected.mode === "observe" || expected.mode === "observe-held");
    const observingHeld = "mode" in expected && expected.mode === "observe-held";
    const commandObserving =
      "mode" in expected && expected.mode === "observe-command";
    const settling =
      "mode" in expected &&
      (expected.mode === "release" ||
        expected.mode === "discard" ||
        observing ||
        commandObserving);
    const required = [
      TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SAVE,
      ...("mode" in expected || held
        ? [TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_APPLY]
        : []),
      ...(settling || held ? [TELEGRAM_BUS_CAPABILITY_LIVE_REBIND_SETTLE] : []),
      ...(observingHeld ? [TELEGRAM_BUS_CAPABILITY_PRE_DISPATCH_REBIND_EXECUTION] : []),
      ...(held ? getTelegramBusHeldCommandCapabilities(held.name) : []),
    ];
    const follower = deps.getFollower(expected.instanceId),
      secret = deps.getAuthSecret();
    if (
      !isCurrent() ||
      !secret ||
      !follower?.registrationGeneration ||
      !follower.busSocketPath ||
      follower.sessionId !== expected.sessionId ||
      !hasTelegramBusSharedCapabilities(
        deps.localProtocolIdentity,
        follower.protocol,
        required,
      )
    )
      return undefined;
    const captured = structuredClone(follower);
    /** The first failed authority condition, by fixed label; undefined while the captured recipient is current. */
    const staleReason = (): string | undefined => {
      if (!isCurrent()) return "caller authority";
      if (deps.getAuthSecret() !== secret) return "auth secret";
      if (
        !isDeepStrictEqual(deps.localProtocolIdentity, localProtocol) ||
        !required.every((cap) =>
          hasTelegramBusCapability(deps.localProtocolIdentity, cap),
        )
      )
        return "local protocol";
      const live = deps.getFollower(expected.instanceId);
      if (
        !live ||
        live.instanceId !== captured.instanceId ||
        live.profileKey !== captured.profileKey ||
        live.registrationIncarnation !== captured.registrationIncarnation
      )
        return "follower registration";
      if (
        live.sessionId !== captured.sessionId ||
        live.registrationGeneration !== captured.registrationGeneration ||
        live.sessionGeneration !== captured.sessionGeneration
      )
        return "follower generation";
      if (
        live.pid !== captured.pid ||
        live.processBirthId !== captured.processBirthId
      )
        return "follower process";
      if (
        live.busSocketPath !== captured.busSocketPath ||
        live.slot !== captured.slot ||
        live.cwd !== captured.cwd
      )
        return "follower endpoint";
      if (
        "mode" in expected
          ? live.slot !== expected.slot ||
            !live.target ||
            (!areTelegramTargetsEqual(live.target, expected.target!) &&
              !areTelegramTargetsEqual(live.target, expected.oldTarget!))
          : !isDeepStrictEqual(live.target, captured.target)
      )
        return "follower target";
      if (
        !required.every((cap) =>
          hasTelegramBusCapability(live.protocol, cap),
        ) ||
        !isDeepStrictEqual(live.protocol, captured.protocol) ||
        !getTelegramBusProtocolCompatibility({
          local: deps.localProtocolIdentity,
          remote: live.protocol,
        }).compatible
      )
        return "follower protocol";
      return undefined;
    };
    const current = () => staleReason() === undefined;
    if (!current()) return undefined;
    const releaseRegistration = "mode" in expected && expected.mode === "release";
    if (releaseRegistration && (!captured.registrationIncarnation || !captured.target || !expected.target ||
        !areTelegramTargetsEqual(captured.target, expected.target))) return undefined;
    const requestId = deps.createRequestId();
    let timeoutMs = deps.timeoutMs ?? TELEGRAM_BUS_FOLLOWER_CONTROL_TIMEOUT_MS;
    if (input.observationDeadline !== undefined) {
      const remaining = Math.floor(input.observationDeadline - performance.now());
      if (!commandObserving || !Number.isFinite(remaining) || remaining < 1) return undefined;
      timeoutMs = Math.min(timeoutMs, remaining);
    }
    const response = await sendTelegramBusLocalEnvelope({
      socketPath: captured.busSocketPath!,
      timeoutMs,
      retry: { attempts: 1, delayMs: 0 },
      ...(held
        ? {
            assertAuthority: () => {
              const reason = staleReason();
              if (reason)
                throw new Error(
                  `Selected held input sender authority changed (${reason}).`,
                );
            },
          }
        : {}),
      envelope: {
        requestId,
        auth: secret,
        ...(held
          ? {
              ...marker,
              ...("mode" in expected
                ? { preparedSource: expected.preparedSource }
                : {}),
            }
          : {}),
        recipientInstanceId: expected.instanceId,
        recipientRegistrationGeneration: captured.registrationGeneration!,
        recipientSessionId: expected.sessionId,
        recipientBindingKey: expected.recipientBindingKey,
        operationId: expected.operationId,
        sentAtMs: Date.now(),
        ...("mode" in expected
          ? settling
            ? {
                kind: "leader.settleLiveRebind" as const,
                mode: expected.mode as
                  "release" | "discard" | "observe" | "observe-held" | "observe-command",
                sourceUpdateIds: expected.sourceUpdateIds!,
                ...(releaseRegistration ? { registrationIncarnation: captured.registrationIncarnation } : {}),
                ...(observing ? { oldTarget: expected.oldTarget } : {}),
              }
            : {
                kind: "leader.applyLiveRebind" as const,
                mode: expected.mode as "apply" | "inspect",
                sourceUpdateIds: expected.sourceUpdateIds!,
              }
          : {
              kind: "leader.prepareLiveRebind" as const,
              updates: expected.updates!,
            }),
      },
    });
    if (
      !current() ||
      response?.kind !== "bus.ack" ||
      response.requestId !== requestId ||
      response.ok !== true ||
      !isRecord(response.result)
    )
      return undefined;
    const result = response.result,
      recipient = result.recipient;
    if (
      !hasOnlyWireKeys(result, [
        "operationId",
        "recipient",
        "sourceUpdateIds",
        "selectedCommand",
        "preparedSource",
        "status",
        "command",
        "sourceAck",
        "target",
        "slot",
        "action",
        "oldTarget",
        "work",
      ])
    )
      return undefined;
    if (
      selectedCommand
        ? !isDeepStrictEqual(
            parseSelectedCommandInput(result.selectedCommand),
            selectedCommand,
          )
        : Object.hasOwn(result, "selectedCommand")
    )
      return undefined;
    const ids = (
      "mode" in expected
        ? [...expected.sourceUpdateIds!]
        : expected.updates!.map((update) => update.update_id)
    ).sort((a, b) => a - b);
    const observedSource = parsePreparedCommandSource(result.preparedSource);
    if (
      held
        ? !observedSource ||
          observedSource.updateId !== ids[0] ||
          observedSource.journalBindingKey !== expected.recipientBindingKey ||
          (expected.preparedSource &&
            !isDeepStrictEqual(observedSource, expected.preparedSource))
        : Object.hasOwn(result, "preparedSource")
    )
      return undefined;
    if (
      result.operationId !== expected.operationId ||
      !(commandObserving
        ? result.status === "command-observed"
        : observing
          ? result.status === "observed"
          : settling
            ? result.status === "protected" ||
              result.status === "unknown" ||
              result.status ===
                (expected.mode === "release" ? "released" : "discarded")
            : "mode" in expected
              ? result.status === "saved" || result.status === "applied"
              : result.status === "saved") ||
      !isRecord(recipient) ||
      recipient.instanceId !== expected.instanceId ||
      recipient.sessionId !== expected.sessionId ||
      recipient.generation !== captured.registrationGeneration ||
      recipient.bindingKey !== expected.recipientBindingKey ||
      !Array.isArray(result.sourceUpdateIds) ||
      result.sourceUpdateIds.length !== ids.length ||
      result.sourceUpdateIds.some((id, index) => id !== ids[index])
    )
      return undefined;
    const observation: TelegramBusLiveRebindSaveObservation = {
      operationId: expected.operationId,
      recipient: {
        instanceId: expected.instanceId,
        sessionId: expected.sessionId,
        generation: captured.registrationGeneration!,
        bindingKey: expected.recipientBindingKey,
      },
      sourceUpdateIds: ids,
      ...(held
        ? { ...structuredClone(marker), preparedSource: { ...observedSource! } }
        : {}),
      status: "saved",
    };
    if (!("mode" in expected)) return observation;
    if (commandObserving) {
      const sourceAck = parsePreparedCommandSource(result.sourceAck);
      if (
        !hasOnlyWireKeys(result, [
          "operationId",
          "recipient",
          "sourceUpdateIds",
          "selectedCommand",
          "preparedSource",
          "status",
          "command",
          "sourceAck",
        ]) ||
        !hasOnlyWireKeys(recipient, [
          "instanceId",
          "sessionId",
          "generation",
          "bindingKey",
        ]) ||
        !["completed", "unknown", "not-issued"].includes(
          result.command as string,
        ) ||
        (Object.hasOwn(result, "sourceAck") &&
          (!sourceAck ||
            !isDeepStrictEqual(sourceAck, expected.preparedSource) ||
            result.command === "not-issued"))
      )
        return undefined;
      const settled = {
        command:
          result.command as TelegramBusLiveRebindCommandObservation["command"],
        ...(sourceAck ? { sourceAck: { ...sourceAck } } : {}),
      };
      return {
        ...observation,
        status: "command-observed",
        selectedCommand: structuredClone(selectedCommand!),
        preparedSource: { ...observedSource! },
        ...settled,
      };
    }
    if (observing) {
      const work = result.work,
        oldTarget = parseThreadTarget(result.oldTarget);
      if (
        !oldTarget ||
        !isDeepStrictEqual(oldTarget, expected.oldTarget) ||
        !isRecord(work) ||
        [
          work.sessionBusy,
          work.targetWork,
          work.deliveryPending,
          work.unknown,
        ].some((flag) => typeof flag !== "boolean")
      )
        return undefined;
      return {
        ...observation,
        status: "observed",
        oldTarget,
        work: {
          sessionBusy: work.sessionBusy as boolean,
          targetWork: work.targetWork as boolean,
          deliveryPending: work.deliveryPending as boolean,
          unknown: work.unknown as boolean,
        },
      };
    }
    if (settling) {
      if (result.action !== expected.mode) return undefined;
      return {
        ...observation,
        action: expected.mode as "release" | "discard",
        status:
          result.status as TelegramBusLiveRebindSettlementObservation["status"],
      };
    }
    const target = parseThreadTarget(result.target),
      wanted =
        result.status === "applied" ? expected.target : expected.oldTarget;
    if (
      !target ||
      !isDeepStrictEqual(target, wanted) ||
      result.slot !== expected.slot
    )
      return undefined;
    return {
      ...observation,
      status: result.status as "saved" | "applied",
      target,
      slot: expected.slot!,
    };
  };
}

export function isTelegramBusEnvelopeAuthorized(
  envelope: TelegramBusEnvelope,
  secret: string | undefined,
): boolean {
  if (!secret) return true;
  if (typeof envelope.auth !== "string") return false;
  const auth = Buffer.from(envelope.auth);
  const expected = Buffer.from(secret);
  return auth.length === expected.length && timingSafeEqual(auth, expected);
}

/** Negative acknowledgement carrying only a diagnostic message. */
export const TELEGRAM_BUS_FOLLOWER_API_NOT_ALLOWED_MESSAGE =
  "Telegram bus API call is not allowed for this follower.";

export function rejectTelegramBusRequest(
  requestId: string,
  message: string,
): Extract<TelegramBusEnvelope, { kind: "bus.ack" }> {
  return { kind: "bus.ack", requestId, ok: false, message };
}

export function createUnauthorizedBusAck(
  requestId: string,
): TelegramBusEnvelope {
  return rejectTelegramBusRequest(
    requestId,
    "Unauthorized Telegram bus envelope.",
  );
}

/** An elected host checks even a Unix generation link before launch; native bind
 * always respects an occupied pipe or legacy socket at the canonical path. */
export async function waitForTelegramBusListenerClose(
  endpoint: string, assertStarting: () => void, purpose: "election" | "bind",
) {
  const pipe = isTelegramBusPipePath(endpoint);
  const clock = performance.now.bind(performance), deadline = clock() + 2000;
  for (;;) {
    assertStarting();
    if (!pipe) {
      const inspect = purpose === "election" ? statSync : lstatSync;
      if (!inspect(endpoint, { throwIfNoEntry: false })?.isSocket()) return;
    }
    const probe = await probeTelegramBusEndpoint({ endpoint, timeoutMs: 50 });
    assertStarting();
    if (!probe.reachable && (purpose === "bind" || probe.error?.kind === "connect")) return;
    if (clock() >= deadline) throw new Error(`Timed out waiting for ${pipe || purpose === "election" ? "previous" : "legacy"} Telegram bus endpoint: ${endpoint}`);
    await delayTelegramBusTransportRetry(25);
  }
}

export function createTelegramBusLocalServer(
  deps: TelegramBusLocalServerDeps,
): TelegramBusLocalServer {
  type LedgerEntry = {
    fingerprint: string;
    artifactGuard?: () => boolean;
    handoff?: { donor: string; offer: string; proof: string; current: () => boolean };
    settled: boolean;
    result: Promise<TelegramBusEnvelope | undefined>;
  };
  const requestLedger = new Map<string, LedgerEntry>();
  const requestLedgerMaxEntries = Math.max(
    1,
    deps.requestLedgerMaxEntries ?? 4096,
  );
  const getRequestLedgerKey = (envelope: TelegramBusEnvelope): string => {
    const identity =
      envelope.kind === "follower.register" ||
      envelope.kind === "follower.restoreWorkspace"
        ? envelope.registration.instanceId
        : "instanceId" in envelope
          ? envelope.instanceId
          : "recipientInstanceId" in envelope
            ? envelope.recipientInstanceId
            : "ack";
    return `${envelope.auth ?? ""}:${identity}:${envelope.requestId}`;
  };
  const handleEnvelopeOnce = (
    envelope: TelegramBusEnvelope,
  ): Promise<TelegramBusEnvelope | undefined> => {
    if (envelope.kind === "leader.observeQueueHandoff") {
      // Observe only the original handler's result. A miss must never enter or recreate an offer.
      const refused = () => rejectTelegramBusRequest(envelope.requestId, "Telegram queue acknowledgement unavailable.");
      const guard = deps.captureHandoffAuthority?.(envelope);
      if (!guard?.()) return Promise.resolve(refused());
      const key = getRequestLedgerKey({ ...envelope, requestId: envelope.offerRequestId });
      const entry = requestLedger.get(key), proof = entry?.handoff;
      if (!entry || !proof || proof.donor !== envelope.donorInstanceId || proof.offer !== envelope.offerRequestId || proof.proof !== envelope.offerProof ||
          !proof.current()) return Promise.resolve(refused());
      return entry.result.then(reply => reply?.kind === "bus.ack" && reply.ok &&
        reply.requestId === proof.offer && requestLedger.get(key) === entry && guard() && proof.current()
        ? { ...reply, requestId: envelope.requestId } : refused(), refused);
    }
    const artifact = envelope.kind === "follower.callApi" && envelope.method === "sendArtifactDocument";
    const artifactGuard = artifact ? deps.captureArtifactAuthority?.(envelope) : undefined;
    const refused = () => rejectTelegramBusRequest(envelope.requestId, "Artifact authority is unavailable.");
    if (artifact && !artifactGuard?.()) return Promise.resolve(refused());
    const release = (result: Promise<TelegramBusEnvelope | undefined>) => artifact
      ? result.then(value => artifactGuard?.() ? value : refused()) : result;
    const rawKey = getRequestLedgerKey(envelope);
    const key = artifact ? Buffer.from(rawKey, "utf8").toString("utf8") : rawKey;
    const fingerprint = artifact ? createHash("sha256").update(JSON.stringify(envelope)).digest("hex") : JSON.stringify(envelope);
    const existing = requestLedger.get(key);
    if (existing) {
      if (existing.fingerprint === fingerprint && envelope.kind !== "follower.observeQueueHandoff") {
        if (artifact && !existing.artifactGuard?.()) return Promise.resolve(refused());
        return release(artifact ? existing.result.then(value => existing.artifactGuard?.() ? value : refused()) : existing.result);
      }
      return Promise.resolve({
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: false,
        message: "Telegram bus request id was reused with a different payload.",
        error: { code: "request-id-collision" },
      });
    }
    if (requestLedger.size >= requestLedgerMaxEntries) {
      const settledKey = Array.from(requestLedger.entries()).find(
        ([, entry]) => entry.settled,
      )?.[0];
      if (settledKey) requestLedger.delete(settledKey);
    }
    if (requestLedger.size >= requestLedgerMaxEntries) {
      return Promise.resolve({
        kind: "bus.ack",
        requestId: envelope.requestId,
        ok: false,
        message: "Telegram bus request ledger is full.",
        error: { code: "ledger-overloaded" },
      });
    }
    const handoffGuard = envelope.kind === "leader.offerQueueHandoff" && deps.captureHandoffAuthority?.(envelope);
    const entry: LedgerEntry = {
      fingerprint,
      ...(handoffGuard && envelope.kind === "leader.offerQueueHandoff" ? {
        handoff: { donor: envelope.donorInstanceId, offer: envelope.requestId, proof: telegramQueueAckProof(envelope.handoffToken), current: handoffGuard },
      } : {}),
      ...(artifactGuard ? { artifactGuard } : {}),
      settled: false,
      result: artifact
        ? Promise.resolve().then(() => deps.handleEnvelope(envelope)).catch(() => rejectTelegramBusRequest(Buffer.from(envelope.requestId, "utf8").toString("utf8"), "Artifact operation outcome is unconfirmed."))
        : Promise.resolve().then(() => deps.handleEnvelope(envelope)),
    };
    requestLedger.set(key, entry);
    const settled = () => {
      entry.settled = true;
    };
    void entry.result.then(settled, settled);
    return release(entry.result);
  };
  let server: Server | undefined;
  let activeSocketPath: string | undefined;
  let activeListenPath: string | undefined;
  let endpointRecovery: Promise<boolean> | undefined;
  let draining: Promise<unknown> | undefined;
  let stopGeneration = 0;
  let startInFlight: Promise<void> | undefined;
  const sockets = new Set<Socket>();
  const closeSocket = (socket: Socket) => {
    sockets.delete(socket);
    socket.destroy();
  };
  const runtime: TelegramBusLocalServer = {
    start: (assertAuthority) => {
      if (startInFlight) return assertAuthority ? startInFlight.then(() => { assertAuthority?.(); }) : startInFlight;
      if (server) return Promise.resolve().then(() => { assertAuthority?.(); });
      const generation = stopGeneration;
      const ports = { socketPath: deps.socketPath, before: deps.beforeEndpointPublication, commit: deps.commitEndpointPublication,
        record: deps.recordTransportEvent };
      let lost = false, checking = false, originalPath: string | undefined;
      const assertStarting = () => {
        if (lost || checking) { lost = true; throw new Error("Telegram bus server startup was cancelled or superseded."); }
        checking = true;
        try {
          assertAuthority?.();
          if (generation !== stopGeneration || deps.socketPath !== ports.socketPath || deps.beforeEndpointPublication !== ports.before ||
            deps.commitEndpointPublication !== ports.commit) lost = true;
          if (!lost && originalPath !== undefined && (typeof ports.socketPath === "function" ? ports.socketPath() : ports.socketPath) !== originalPath) lost = true;
          assertAuthority?.();
          if (generation !== stopGeneration || lost) { lost = true; throw new Error("Telegram bus server startup was cancelled or superseded."); }
        } catch (error) { lost = true; throw error; }
        finally { checking = false; }
      };
      const record = (phase: string, details: Record<string, unknown>) => {
        try { ports.record?.(phase, details); } catch { /* Diagnostics cannot replace startup or publication authority. */ }
      };
      let resolveStarted!: () => void, rejectStarted!: (error: unknown) => void;
      const result = new Promise<void>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
      startInFlight = result;
      const run = async () => {
        let ownServer: Server | undefined, socketPath: string | undefined, listenPath: string | undefined, linkPath: string | undefined;
        const ownSockets = new Set<Socket>();
        const activeServers = getActiveTelegramBusLocalServers();
        try {
          assertStarting();
          originalPath = typeof ports.socketPath === "function" ? ports.socketPath() : ports.socketPath;
          assertStarting();
          socketPath = resolveTelegramBusSocketPath(originalPath);
          const replacedServer = activeServers.get(socketPath);
          if (replacedServer && replacedServer !== runtime) await replacedServer.stop();
          assertStarting();
          const usesWindowsPipe = isTelegramBusPipePath(socketPath);
          const endpointGeneration = randomBytes(8).toString("hex");
          listenPath = usesWindowsPipe ? socketPath : join(dirname(socketPath), `.pt-${endpointGeneration}.sock`);
          activeSocketPath = socketPath;
          activeListenPath = listenPath;
          record("server-start", getTelegramBusEndpointDiagnostics(socketPath));
          assertStarting();
          if (!usesWindowsPipe) {
            mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
            chmodSync(dirname(socketPath), 0o700);
            if (existsSync(listenPath)) unlinkSync(listenPath);
          }
          await waitForTelegramBusListenerClose(socketPath, assertStarting, "bind");
          assertStarting();
          const publish = async (effect: () => void) => {
            assertStarting();
            let issued = false;
            const commit = () => {
              if (issued) { lost = true; throw new Error("Telegram bus endpoint publication was already issued."); }
              assertStarting();
              issued = true;
              effect();
            };
            const accepted = ports.commit ? await ports.commit(commit) : (commit(), true);
            assertStarting();
            if (accepted !== true || !issued) throw new Error("Telegram bus endpoint publication lost transport ownership.");
          };
          if (usesWindowsPipe) {
            await ports.before?.();
            assertStarting();
            await publish(() => {});
          }
          assertStarting();
          const startedPath = socketPath;
          ownServer = createServer((socket) => {
            if (generation !== stopGeneration) { socket.destroy(); return; }
            sockets.add(socket); ownSockets.add(socket);
            let buffer = "";
            socket.setEncoding("utf8");
            socket.on("data", chunk => {
              if (generation !== stopGeneration) { closeSocket(socket); return; }
              buffer += chunk;
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const line of lines) void handleTelegramBusSocketLine(line, socket, handleEnvelopeOnce, ports.record, startedPath, deps.shouldDropResponse, deps.canRespond);
            });
            socket.on("close", () => { sockets.delete(socket); ownSockets.delete(socket); });
            socket.on("error", error => {
              record("server-socket-error", { ...getTelegramBusEndpointDiagnostics(startedPath), ...classifyTelegramBusTransportError(error) });
              closeSocket(socket);
            });
          });
          server = ownServer;
          const listener = ownServer;
          await new Promise<void>((resolve, reject) => {
            listener.once("error", reject);
            listener.listen(listenPath, resolve);
          });
          assertStarting();
          activeServers.set(socketPath, runtime);
          record("server-started", getTelegramBusEndpointDiagnostics(socketPath));
          assertStarting();
          if (!usesWindowsPipe) {
            chmodSync(listenPath, 0o600);
            linkPath = `${socketPath}.link.${endpointGeneration}`;
            symlinkSync(basename(listenPath), linkPath);
            await ports.before?.();
            assertStarting();
            await publish(() => renameSync(linkPath!, startedPath));
          }
          assertStarting();
        } catch (error) {
          lost = true;
          if (linkPath && listenPath) {
            try { if (lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === basename(listenPath)) unlinkSync(linkPath); }
            catch { /* Only this unpublished generation link may be removed. */ }
          }
          if (generation === stopGeneration) {
            if (socketPath && activeServers.get(socketPath) === runtime) activeServers.delete(socketPath);
            if (server === ownServer) server = undefined;
            activeSocketPath = undefined; activeListenPath = undefined;
          }
          for (const socket of ownSockets) closeSocket(socket);
          if (ownServer) await new Promise<void>(resolve => ownServer!.close(() => resolve()));
          if (socketPath) record("server-start-failed", { ...getTelegramBusEndpointDiagnostics(socketPath), ...classifyTelegramBusTransportError(error) });
          throw error;
        }
      };
      void run().then(() => {
        assertAuthority = undefined;
        if (startInFlight === result) startInFlight = undefined;
        resolveStarted();
      }, error => {
        assertAuthority = undefined;
        if (startInFlight === result) startInFlight = undefined;
        rejectStarted(error);
      });
      return result;
    },
    stop: async () => {
      stopGeneration += 1;
      startInFlight = undefined;
      // Snapshot before clearing: closing a socket does not finish its handler. A final stop
      // racing endpoint recovery must join the earlier generation's pending work too.
      if (deps.drainRequestsOnStop && requestLedger.size) {
        const pending = Array.from(requestLedger.values()).filter(entry => !entry.settled).map(entry => entry.result);
        if (pending.length) draining = Promise.allSettled([draining, ...pending]).then(() => undefined);
      }
      const drain = draining;
      requestLedger.clear();
      const activeServer = server;
      const socketPath = activeSocketPath;
      const listenPath = activeListenPath;
      if (
        socketPath &&
        getActiveTelegramBusLocalServers().get(socketPath) === runtime
      ) {
        getActiveTelegramBusLocalServers().delete(socketPath);
      }
      server = undefined;
      activeSocketPath = undefined;
      activeListenPath = undefined;
      for (const socket of sockets) closeSocket(socket);
      if (activeServer) {
        await new Promise<void>((resolve) =>
          activeServer.close(() => resolve()),
        );
      }
      if (socketPath && listenPath && !isTelegramBusPipePath(socketPath)) {
        try {
          if (
            lstatSync(socketPath).isSymbolicLink() &&
            readlinkSync(socketPath) === basename(listenPath)
          ) {
            // Leave the generation link in place. Node removes only the unique
            // listen path on close; a later generation atomically replaces this
            // link, and existsSync() treats the stopped dangling link as missing.
          }
        } catch {
          /* endpoint already moved or removed */
        }
      }
      if (drain) {
        await drain;
        if (draining === drain) draining = undefined;
      }
      if (socketPath) {
        deps.recordTransportEvent?.(
          "server-stopped",
          getTelegramBusEndpointDiagnostics(socketPath),
        );
      }
    },
    ensureEndpoint: async () => {
      const socketPath = activeSocketPath;
      if (
        !server ||
        !socketPath ||
        isTelegramBusPipePath(socketPath) ||
        existsSync(socketPath)
      ) {
        return false;
      }
      if (endpointRecovery) return endpointRecovery;
      endpointRecovery = (async () => {
        deps.recordTransportEvent?.(
          "server-endpoint-missing",
          getTelegramBusEndpointDiagnostics(socketPath),
        );
        const recoveryStopGeneration = stopGeneration + 1;
        await runtime.stop();
        if (stopGeneration !== recoveryStopGeneration) return false;
        await runtime.start();
        if (stopGeneration !== recoveryStopGeneration) {
          await runtime.stop();
          return false;
        }
        deps.recordTransportEvent?.(
          "server-endpoint-recovered",
          getTelegramBusEndpointDiagnostics(socketPath),
        );
        return true;
      })();
      try {
        return await endpointRecovery;
      } finally {
        endpointRecovery = undefined;
      }
    },
  };
  return runtime;
}

function getTelegramBusEnvelopeDiagnostics(
  envelope: TelegramBusEnvelope,
): Record<string, unknown> {
  return {
    envelopeKind: envelope.kind,
    requestId: envelope.requestId,
  };
}

/** Private positive origin proof: only the native socket error path may construct this before issuance. */
class TelegramBusUnissuedConnectionError extends Error {
  readonly nativeError: Error;
  constructor(nativeError: Error) { super(nativeError.message, { cause: nativeError }); this.nativeError = nativeError; }
}

function sendTelegramBusLocalEnvelopeOnce(
  options: TelegramBusLocalClientOptions,
): Promise<TelegramBusEnvelope | undefined> {
  const timeoutMs = options.timeoutMs ?? 1000;
  return new Promise((resolve, reject) => {
    const { assertAuthority, assertResponseAuthority, beforeSelectedMenuWrite, connectionReadiness: readiness } = options;
    let issued = false;
    const readRemaining = () => {
      const remaining = readiness!.remainingMs();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 2_147_483_647) throw new TelegramBusConnectionReadinessExpiredError();
      return remaining;
    };
    const assertCurrent = (beforeWrite = false, check = assertAuthority) => {
      try {
        check?.();
      } catch (error) {
        // The caller's reason is a fixed condition label, never request or credential content.
        throw new TelegramBusLocalAuthorityError(
          issued,
          error instanceof Error ? error.message : undefined,
        );
      }
      if (readiness && (!issued || beforeWrite)) readRemaining();
    };
    try {
      assertCurrent();
    } catch (error) {
      reject(error);
      return;
    }
    const socket = createConnection(options.socketPath);
    let settled = false;
    let buffer = "";
    let timeoutFinalizer: ReturnType<typeof setImmediate> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let readinessTimeout: ReturnType<typeof setTimeout> | undefined;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (readinessTimeout) clearTimeout(readinessTimeout);
      if (timeoutFinalizer) clearImmediate(timeoutFinalizer);
      socket.destroy();
      callback();
    };
    const writeDeadline = beforeSelectedMenuWrite ? performance.now() + timeoutMs : undefined;
    const canWrite = () => !settled && !issued && (writeDeadline === undefined || performance.now() < writeDeadline);
    const startResponseTimeout = () => {
      timeout = setTimeout(() => {
        // ACK grace is never permission to start an unissued menu request.
        if (beforeSelectedMenuWrite && !issued) {
          settle(() => reject(new TelegramBusLocalAuthorityError(false)));
          return;
        }
        // A long synchronous Pi/TUI turn can resume in the timers phase after
        // the peer acknowledgement is already buffered. Give pending socket I/O
        // two poll phases before converting elapsed wall time into a transport
        // failure; Darwin can surface buffered Unix-socket input only on the
        // second cycle after a long stall, while a silent peer stays bounded.
        timeoutFinalizer = setImmediate(() => {
          timeoutFinalizer = setImmediate(() => {
            settle(() =>
              reject(
                createTelegramBusTransportTimeoutError(
                  "Timed out waiting for Telegram bus response",
                ),
              ),
            );
          });
        });
      }, timeoutMs);
    };
    if (!readiness) startResponseTimeout();
    if (readiness) {
      try {
        readinessTimeout = setTimeout(() => {
          if (!issued) settle(() => reject(new TelegramBusConnectionReadinessExpiredError()));
        }, readRemaining());
      } catch (error) { settle(() => reject(error)); return; }
    }
    socket.setEncoding("utf8");
    socket.once("connect", async () => {
      if (settled) return;
      try {
        assertCurrent();
        const encoded = encodeTelegramBusEnvelope(options.envelope);
        if (beforeSelectedMenuWrite) {
          try {
            const waiting = beforeSelectedMenuWrite(canWrite);
            if (waiting) await waiting;
          } catch {
            throw new TelegramBusLocalAuthorityError(false);
          }
          if (settled) return;
        }
        assertCurrent();
        if (beforeSelectedMenuWrite && !canWrite()) throw new TelegramBusLocalAuthorityError(false);
        issued = true;
        if (readinessTimeout) clearTimeout(readinessTimeout);
        if (readiness) startResponseTimeout();
        options.onRequestIssued?.();
        assertCurrent(true);
        socket.write(encoded);
      } catch (error) {
        settle(() => reject(error));
      }
    });
    socket.on("data", (chunk) => {
      if (beforeSelectedMenuWrite && !issued) {
        settle(() => reject(new TelegramBusLocalAuthorityError(false)));
        return;
      }
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffer.slice(0, newlineIndex);
      try {
        const response = parseTelegramBusEnvelope(line);
        assertCurrent(false, assertResponseAuthority ?? assertAuthority);
        settle(() => resolve(response));
      } catch (error) {
        settle(() => reject(error));
      }
    });
    socket.once("error", (error) => settle(() => reject(readiness && !issued ? new TelegramBusUnissuedConnectionError(error) : error)));
    socket.once("end", () => settle(() => resolve(undefined)));
  });
}

export async function sendTelegramBusLocalEnvelope(
  options: TelegramBusLocalClientOptions,
): Promise<TelegramBusEnvelope | undefined> {
  const originalAuthority = options.assertAuthority, issuedCallback = options.onRequestIssued, readiness = options.connectionReadiness;
  const remainingMs = readiness?.remainingMs, wait = readiness?.wait, recorder = options.recordTransportEvent;
  const record = (phase: string, details: Record<string, unknown>) => {
    if (!readiness) return recorder?.(phase, details);
    try { recorder?.(phase, details); } catch { /* Diagnostics cannot turn connection waiting into takeover evidence. */ }
  };
  if (readiness && (options.envelope.kind !== "follower.register" || !originalAuthority || !remainingMs || !wait))
    throw new Error("Connection readiness requires original registration authority.");
  if (options.beforeSelectedMenuWrite && (options.envelope.kind !== "follower.deliverSelectedMenu" ||
      !originalAuthority || options.retry?.attempts !== 1 || issuedCallback))
    throw new Error("Selected-menu observation requires a guarded single write.");
  if (options.assertResponseAuthority && (options.envelope.kind !== "follower.deliverSelectedMenu" || !originalAuthority))
    throw new Error("Separate response authority requires a guarded selected-menu request.");
  let requestIssued = false;
  const resolvedOptions = {
    ...options,
    connectionReadiness: readiness ? Object.freeze({ remainingMs: () => remainingMs!.call(readiness), wait: () => wait!.call(readiness) }) : undefined,
    assertAuthority() {
      try {
        originalAuthority?.();
        if (!requestIssued && readiness && (readiness.remainingMs !== remainingMs || readiness.wait !== wait))
          throw new Error("Original connection readiness changed.");
      } catch (error) {
        throw new TelegramBusLocalAuthorityError(requestIssued, error instanceof Error ? error.message : undefined);
      }
    },
    onRequestIssued() { requestIssued = true; issuedCallback?.(); },
    socketPath: resolveTelegramBusSocketPath(options.socketPath),
  };
  const attempts = Math.max(1, resolvedOptions.retry?.attempts ?? 1);
  const delayMs = Math.max(0, resolvedOptions.retry?.delayMs ?? 0);
  // Log the first failure, then only the outcome: a reloading leader would otherwise log every attempt.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await sendTelegramBusLocalEnvelopeOnce(resolvedOptions);
      if (attempt > 1)
        record("client-recovered", {
          ...getTelegramBusEndpointDiagnostics(resolvedOptions.socketPath),
          ...getTelegramBusEnvelopeDiagnostics(resolvedOptions.envelope),
          attempt,
          ...(readiness ? { readinessBounded: true } : { attempts }),
        });
      return response;
    } catch (error) {
      const nativeError = error instanceof TelegramBusUnissuedConnectionError ? error.nativeError : error;
      const info = classifyTelegramBusTransportError(nativeError);
      const safeConnectionRetry = readiness && !requestIssued && error instanceof TelegramBusUnissuedConnectionError &&
        info.syscall === "connect" && info.retryable;
      const final = readiness ? !safeConnectionRetry :
        error instanceof TelegramBusLocalAuthorityError ||
        attempt >= attempts ||
        !isRetryableTelegramBusTransportError(error);
      if (attempt === 1 || final)
        record("client-failed", {
          ...getTelegramBusEndpointDiagnostics(resolvedOptions.socketPath),
          ...getTelegramBusEnvelopeDiagnostics(resolvedOptions.envelope),
          attempt,
          ...(readiness ? { readinessBounded: true } : { attempts }),
          ...info,
        });
      if (final) throw nativeError;
      if (attempt === 1)
        record("client-retry", {
          ...getTelegramBusEndpointDiagnostics(resolvedOptions.socketPath),
          ...getTelegramBusEnvelopeDiagnostics(resolvedOptions.envelope),
          attempt,
          ...(readiness ? { readinessBounded: true } : { attempts, delayMs }),
          ...info,
        });
      if (readiness) {
        resolvedOptions.assertAuthority();
        if (!(await wait!.call(readiness))) throw new TelegramBusConnectionReadinessExpiredError();
        resolvedOptions.assertAuthority();
      } else await delayTelegramBusTransportRetry(delayMs);
    }
  }
}

// This wire shape is guarded regardless of the transport ports installed at either end.
export function isTelegramBusGuardedCall(method: string, args: readonly unknown[], privateInput: boolean): boolean {
  const options = args[2];
  return !privateInput && method === "call" && args.length === 3 && isRecord(options) &&
    options.maxAttempts === 1 && options.retrySafety === "non-idempotent";
}

export type TelegramBusChannelTarget = number | `@${string}`;
export type TelegramBusChannelOperation =
  | { kind: "getChat"; channel: TelegramBusChannelTarget }
  | { kind: "sendText"; channel: TelegramBusChannelTarget; channelId: number; markdown: string; replyMarkup?: Record<string, unknown> }
  | { kind: "sendMedia"; channel: TelegramBusChannelTarget; channelId: number; mediaKind: "photo" | "video"; fileName: string; mediaPath: string; caption: string; replyMarkup?: Record<string, unknown> }
  | { kind: "editText"; operationId: string; mutationId: string; channelId: number; messageId: number; text: string }
  | { kind: "editCaption"; operationId: string; mutationId: string; channelId: number; messageId: number; caption: string }
  | { kind: "delete"; operationId: string; mutationId: string; channelId: number; messageId: number };

export interface TelegramBusObservedChannel {
  id: number;
  type: string;
  username?: string;
  title?: string;
}

export interface TelegramBusArtifactDocument {
  version: 1;
  registrationIncarnation: string;
  target: TelegramTarget;
  fileName: string;
  byteLength: number;
  bytesBase64: string;
  caption?: string;
  expiresAt: number;
}

/** Avoid RegExp's process-wide last-input retention for payload-bearing strings. */
function isCanonicalArtifactBase64(encoded: string, byteLength: number): boolean {
  if (encoded.length !== 4 * Math.ceil(byteLength / 3)) return false;
  const padding = (3 - byteLength % 3) % 3, end = encoded.length - padding;
  for (let i = 0; i < end; i++) {
    const c = encoded.charCodeAt(i);
    if (!(c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c === 43 || c === 47)) return false;
  }
  for (let i = end; i < encoded.length; i++) if (encoded.charCodeAt(i) !== 61) return false;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  return padding === 0 || (alphabet.indexOf(encoded[end - 1]!) & (padding === 2 ? 15 : 3)) === 0;
}

/** Strict bounded wire validation does not decode bytes or grant source/business authority. */
export function parseTelegramBusArtifactDocument(args: unknown[]): TelegramBusArtifactDocument | undefined {
  if (args.length !== 1) return undefined;
  const value = args[0];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>, t = v.target as Record<string, unknown> | undefined;
  if (Object.keys(v).some(k => !["version", "registrationIncarnation", "target", "fileName", "byteLength", "bytesBase64", "caption", "expiresAt"].includes(k)) ||
      v.version !== 1 || typeof v.registrationIncarnation !== "string" || !/^[a-f0-9]{48}$/u.test(v.registrationIncarnation) ||
      !t || typeof t !== "object" || Array.isArray(t) || Object.keys(t).some(k => k !== "chatId" && k !== "threadId") ||
      !Number.isSafeInteger(t.chatId) || (t.chatId as number) <= 0 ||
      (t.threadId !== undefined && (!Number.isSafeInteger(t.threadId) || (t.threadId as number) <= 0)) ||
      !isTelegramArtifactFileName(v.fileName) ||
      !Number.isSafeInteger(v.byteLength) || (v.byteLength as number) < 1 || (v.byteLength as number) > TELEGRAM_ARTIFACT_MAX_BYTES ||
      typeof v.bytesBase64 !== "string" || !isCanonicalArtifactBase64(v.bytesBase64, v.byteLength as number) ||
      (v.caption !== undefined && !isTelegramArtifactCaption(v.caption)) ||
      !Number.isSafeInteger(v.expiresAt) || (v.expiresAt as number) <= Date.now()) return undefined;
  return value as TelegramBusArtifactDocument;
}

export interface TelegramBusFollowerRegistry {
  /** Only an in-place Live Rebind carries the last authenticated heartbeat across publication. */
  register: (registration: TelegramBusInstanceRegistration, lastHeartbeatMs?: number) => TelegramBusFollowerView;
  /** Native registry lifetime only; not Artifact, publication or source custody authority. */
  captureRegistration?: (instanceId: string, generation: string) => (() => boolean) | undefined;
  captureArtifactRegistration?: (instanceId: string, incarnation: string) => (() => boolean) | undefined;
  /** Native whole-roster codec compatibility; membership churn spends the capture, heartbeat alone does not. Not a write grant. */
  captureOrphanIntentReaderCompatibility?: (local: TelegramBusProtocolIdentity, mode?: "intent" | "cleanup") => (() => boolean) | undefined;
  /** Native all-current-readers compatibility for the first binding-eviction marker write; membership churn spends it. */
  captureWorkspaceBindingEvictionReaderCompatibility?: (local: TelegramBusProtocolIdentity) => (() => boolean) | undefined;
  heartbeat: (
    instanceId: string,
    nowMs: number,
  ) => TelegramBusFollowerView | undefined;
  /** Name projection is not a new registration or a membership change. */
  setThreadName: (
    expected: Pick<TelegramBusFollowerView, "instanceId" | "registrationGeneration" | "registrationIncarnation">,
    threadName: string,
  ) => boolean;
  get: (instanceId: string) => TelegramBusFollowerView | undefined;
  getByTarget: (target: TelegramTarget) => TelegramBusFollowerView | undefined;
  list: () => TelegramBusFollowerView[];
  remove: (instanceId: string) => boolean;
  clear: () => void;
  observeUnregistered: (follower: TelegramBusFollowerView) => {
    isCurrent: () => boolean;
    release: () => void;
  };
  pruneStale: (
    nowMs: number,
    staleAfterMs: number,
  ) => TelegramBusFollowerView[];
}

export function createTelegramBusForwardOwnershipValidator(
  registry: Pick<TelegramBusFollowerRegistry, "get">,
): (ownership: TelegramBusForwardOwnership) => boolean {
  return (ownership) => {
    const follower = registry.get(ownership.instanceId);
    return isTelegramBusForwardOwnershipCurrent(
      ownership,
      follower?.registrationGeneration &&
        follower.profileKey &&
        follower.protocol
        ? {
            instanceId: follower.instanceId,
            ownerGeneration: follower.registrationGeneration,
            recipientBindingKey: follower.profileKey,
            protocolIdentity: follower.protocol,
          }
        : undefined,
    );
  };
}

function hasTelegramBusFollowerIdentityOverlap(
  first: TelegramBusInstanceRegistration,
  second: TelegramBusInstanceRegistration,
): boolean {
  return (
    first.instanceId === second.instanceId ||
    (first.profileKey !== undefined &&
      first.profileKey === second.profileKey) ||
    (first.target !== undefined &&
      first.target.chatId === second.target?.chatId &&
      first.target.threadId === second.target.threadId)
  );
}

export function createTelegramBusFollowerRegistry(): TelegramBusFollowerRegistry {
  const followers = new Map<string, TelegramBusFollowerView>();
  let membership = {};
  const observations = new Set<{
    follower: TelegramBusFollowerView;
    current: boolean;
  }>();
  const clone = (
    follower: TelegramBusFollowerView,
  ): TelegramBusFollowerView => ({
    ...follower,
    target: follower.target ? { ...follower.target } : undefined,
    ...(follower.protocol
      ? {
          protocol: {
            ...follower.protocol,
            capabilities: [...follower.protocol.capabilities],
          },
        }
      : {}),
  });
  const captureLifetime = (owned: TelegramBusFollowerView) => {
    // Keep owner-created scalars, never a payload-backed registering peer's object.
    const id = owned.instanceId, incarnation = owned.registrationIncarnation;
    let lost = false;
    const current = () => { lost ||= followers.get(id)?.registrationIncarnation !== incarnation; return !lost; };
    return current() ? current : undefined;
  };
  const registry: TelegramBusFollowerRegistry = {
    captureOrphanIntentReaderCompatibility(local, mode = "intent") {
      if (mode !== "intent" && mode !== "cleanup") return undefined;
      const required = [TELEGRAM_BUS_CAPABILITY_ORPHAN_INTENT_READER,
        ...(mode === "cleanup" ? [TELEGRAM_BUS_CAPABILITY_ORPHAN_CLEANUP_READER] : [])];
      const born = membership, protocol = structuredClone(local);
      const keys = ["captureOrphanIntentReaderCompatibility", "list", "get", "register", "remove", "clear", "pruneStale"] as const;
      const methods = keys.map(key => registry[key]);
      let lost = false;
      if (required.some(capability => !hasTelegramBusCapability(protocol, capability)) ||
        [...followers.values()].some(row => !row.registrationGeneration ||
          required.some(capability => !hasTelegramBusCapability(row.protocol, capability)))) return undefined;
      const current = () => {
        lost ||= membership !== born || !isDeepStrictEqual(local, protocol) || keys.some((key, index) => registry[key] !== methods[index]);
        return !lost;
      };
      return current() ? current : undefined;
    },
    captureWorkspaceBindingEvictionReaderCompatibility(local) {
      const born = membership, protocol = structuredClone(local);
      const keys = ["captureWorkspaceBindingEvictionReaderCompatibility", "list", "get", "register", "remove", "clear", "pruneStale"] as const;
      const methods = keys.map(key => registry[key]);
      let lost = false;
      if (!hasTelegramBusBindingEvictionReaderCompatibility(protocol, [...followers.values()])) return undefined;
      const current = () => {
        lost ||= membership !== born || !isDeepStrictEqual(local, protocol) || keys.some((key, index) => registry[key] !== methods[index]);
        return !lost;
      };
      return current() ? current : undefined;
    },
    captureRegistration(instanceId, generation) {
      const owned = followers.get(instanceId);
      return owned?.registrationGeneration === generation ? captureLifetime(owned) : undefined;
    },
    captureArtifactRegistration(instanceId, incarnation) {
      const owned = followers.get(instanceId);
      return owned?.registrationIncarnation === incarnation ? captureLifetime(owned) : undefined;
    },
    register: (registration, lastHeartbeatMs = registration.connectedAtMs) => {
      membership = {};
      for (const [instanceId, follower] of followers.entries()) {
        if (instanceId === registration.instanceId) continue;
        if (hasTelegramBusFollowerIdentityOverlap(registration, follower))
          followers.delete(instanceId);
      }
      const next: TelegramBusFollowerView = {
        ...registration,
        registrationIncarnation: randomBytes(24).toString("hex"),
        target: registration.target ? { ...registration.target } : undefined,
        ...(registration.protocol
          ? {
              protocol: {
                ...registration.protocol,
                capabilities: [...registration.protocol.capabilities],
              },
            }
          : {}),
        lastHeartbeatMs,
      };
      followers.set(registration.instanceId, next);
      for (const observation of observations) {
        if (!hasTelegramBusFollowerIdentityOverlap(next, observation.follower))
          continue;
        observation.current = false;
        observations.delete(observation);
      }
      return clone(next);
    },
    heartbeat: (instanceId, nowMs) => {
      const existing = followers.get(instanceId);
      if (!existing) return undefined;
      const next = { ...existing, lastHeartbeatMs: nowMs };
      followers.set(instanceId, next);
      return clone(next);
    },
    setThreadName(expected, threadName) {
      const current = followers.get(expected.instanceId);
      if (!current || !expected.registrationIncarnation || current.registrationIncarnation !== expected.registrationIncarnation ||
          current.registrationGeneration !== expected.registrationGeneration) return false;
      followers.set(current.instanceId, { ...current, threadName });
      return true;
    },
    get: (instanceId) => {
      const existing = followers.get(instanceId);
      return existing ? clone(existing) : undefined;
    },
    getByTarget: (target) => {
      for (const follower of followers.values()) {
        if (
          follower.target?.chatId === target.chatId &&
          follower.target.threadId === target.threadId
        ) {
          return clone(follower);
        }
      }
      return undefined;
    },
    list: () => [...followers.values()].map(clone),
    remove: (instanceId) => {
      const removed = followers.delete(instanceId);
      if (removed) membership = {};
      return removed;
    },
    clear: () => {
      if (followers.size) membership = {};
      followers.clear();
      for (const observation of observations) observation.current = false;
      observations.clear();
    },
    observeUnregistered: (follower) => {
      // This watches replacement, not process death or delivery authority.
      const observation = {
        follower: clone(follower),
        current: ![...followers.values()].some((current) =>
          hasTelegramBusFollowerIdentityOverlap(current, follower),
        ),
      };
      if (observation.current) observations.add(observation);
      return {
        isCurrent: () => observation.current,
        release() {
          observation.current = false;
          observations.delete(observation);
        },
      };
    },
    pruneStale: (nowMs, staleAfterMs) => {
      const removed: TelegramBusFollowerView[] = [];
      for (const [instanceId, follower] of followers.entries()) {
        if (nowMs - follower.lastHeartbeatMs < staleAfterMs) continue;
        followers.delete(instanceId);
        removed.push(clone(follower));
      }
      if (removed.length) membership = {};
      return removed;
    },
  };
  return registry;
}

async function handleTelegramBusSocketLine(
  line: string,
  socket: Socket,
  handleEnvelope: TelegramBusLocalServerDeps["handleEnvelope"],
  recordTransportEvent: TelegramBusTransportEventRecorder | undefined,
  socketPath: string,
  shouldDropResponse?: (
    request: TelegramBusEnvelope,
    response: TelegramBusEnvelope,
  ) => boolean,
  canRespond?: () => boolean,
): Promise<void> {
  const closeIfSealed = () => {
    if (canRespond?.() !== false) return false;
    socket.end();
    return true;
  };
  const envelope = parseTelegramBusEnvelope(line);
  if (!envelope) {
    if (closeIfSealed()) return;
    recordTransportEvent?.("server-invalid-envelope", {
      ...getTelegramBusEndpointDiagnostics(socketPath),
      byteLength: Buffer.byteLength(line),
    });
    socket.write(
      encodeTelegramBusEnvelope({
        kind: "bus.ack",
        requestId: "invalid",
        ok: false,
        message: "Invalid Telegram bus envelope.",
      }),
    );
    return;
  }
  try {
    const response = await handleEnvelope(envelope);
    if (!closeIfSealed() && response && !shouldDropResponse?.(envelope, response)) {
      socket.write(encodeTelegramBusEnvelope(response));
    }
  } catch (error) {
    recordTransportEvent?.("server-handler-failed", {
      ...getTelegramBusEndpointDiagnostics(socketPath),
      ...getTelegramBusEnvelopeDiagnostics(envelope),
      ...classifyTelegramBusTransportError(error),
    });
    if (closeIfSealed()) return;
    socket.write(
      encodeTelegramBusEnvelope(
        rejectTelegramBusRequest(
          envelope.requestId,
          "Telegram bus handler failed.",
        ),
      ),
    );
  }
}

function parseRegisterEnvelope(
  value: Record<string, unknown>,
  requestId: string,
  kind: "follower.register" | "follower.restoreWorkspace",
): TelegramBusEnvelope | undefined {
  if (value.recoverConnection !== undefined &&
      (kind !== "follower.register" || value.recoverConnection !== true)) return undefined;
  if (value.demandNewConnection !== undefined &&
      (kind !== "follower.register" || value.demandNewConnection !== true)) return undefined;
  const registration = parseRegistration(value.registration);
  if (!registration) return undefined;
  if (value.demandNewConnection === true &&
      !hasTelegramBusLiveConnectionEvictionCapability(registration.protocol)) return undefined;
  return { kind, requestId, registration,
    ...(kind === "follower.register" && value.recoverConnection === true ? { recoverConnection: true as const } : {}),
    ...(kind === "follower.register" && value.demandNewConnection === true ? { demandNewConnection: true as const } : {}),
  };
}

function parseFollowerPresenceEnvelope(
  value: Record<string, unknown>,
  requestId: string,
  kind: "follower.heartbeat" | "follower.disconnect",
): TelegramBusEnvelope | undefined {
  return typeof value.instanceId === "string" &&
    typeof value.sentAtMs === "number"
    ? {
        kind,
        requestId,
        instanceId: value.instanceId,
        ...(typeof value.registrationGeneration === "string"
          ? { registrationGeneration: value.registrationGeneration }
          : {}),
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

function parseRenameThreadEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const target = parseTarget(value.target);
  return typeof value.instanceId === "string" &&
    typeof value.registrationGeneration === "string" &&
    target?.threadId !== undefined &&
    typeof value.threadName === "string" &&
    typeof value.sentAtMs === "number"
    ? {
        kind: "follower.renameThread",
        requestId,
        instanceId: value.instanceId,
        registrationGeneration: value.registrationGeneration,
        target: { chatId: target.chatId, threadId: target.threadId },
        threadName: value.threadName,
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

function parseTelegramBusFollowerDeliveryIdentity(
  value: unknown,
): TelegramBusFollowerDeliveryIdentity | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.deliveryId !== "string" ||
    !/^telegram-follower-v1-[a-f0-9]{64}$/u.test(value.deliveryId) ||
    !Number.isSafeInteger(value.sourceUpdateId) ||
    (value.sourceUpdateId as number) < 0 ||
    typeof value.recipientBindingKey !== "string" ||
    !value.recipientBindingKey
  ) {
    return undefined;
  }
  return {
    deliveryId: value.deliveryId,
    sourceUpdateId: value.sourceUpdateId as number,
    recipientBindingKey: value.recipientBindingKey,
  };
}

/** Before cutover, non-Worker callers may omit proof; a supplied proof must match every source in order. */
function validateForwardPreparedSources(
  value: Record<string, unknown>,
  delivery: TelegramBusFollowerDeliveryIdentity,
  expectedSourceUpdateIds: number[] | undefined,
): { preparedSources?: TelegramBusPreparedCommandSource[] } | undefined {
  if (!Object.hasOwn(value, "preparedSources")) return {};
  const sources = parseForwardPreparedSources(
    value.preparedSources,
    delivery.sourceUpdateId,
    expectedSourceUpdateIds,
  );
  return sources ? { preparedSources: sources } : undefined;
}

function parseForwardCallbackEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const delivery = parseTelegramBusFollowerDeliveryIdentity(value.delivery);
  if (!delivery) return undefined;
  const queryId = getTelegramBusForwardSourceUpdateId(value.query);
  const proof = validateForwardPreparedSources(
    value,
    delivery,
    queryId === delivery.sourceUpdateId ? [queryId] : undefined,
  );
  return proof &&
    typeof value.recipientInstanceId === "string" &&
    typeof value.recipientRegistrationGeneration === "string" &&
    typeof value.sentAtMs === "number"
    ? {
        kind: "leader.forwardCallback",
        requestId,
        recipientInstanceId: value.recipientInstanceId,
        recipientRegistrationGeneration: value.recipientRegistrationGeneration,
        delivery,
        ...proof,
        query: value.query,
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

function parseForwardReactionEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const delivery = parseTelegramBusFollowerDeliveryIdentity(value.delivery);
  if (!delivery) return undefined;
  const reactionId = getTelegramBusForwardSourceUpdateId(value.reactionUpdate);
  const proof = validateForwardPreparedSources(
    value,
    delivery,
    reactionId === delivery.sourceUpdateId ? [reactionId] : undefined,
  );
  return proof &&
    typeof value.recipientInstanceId === "string" &&
    typeof value.recipientRegistrationGeneration === "string" &&
    typeof value.sentAtMs === "number"
    ? {
        kind: "leader.forwardReaction",
        requestId,
        recipientInstanceId: value.recipientInstanceId,
        recipientRegistrationGeneration: value.recipientRegistrationGeneration,
        delivery,
        ...proof,
        reactionUpdate: value.reactionUpdate,
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

function parseForwardMessageEnvelope(
  value: Record<string, unknown>,
  requestId: string,
  kind: "leader.forwardMessage" | "leader.forwardEditedMessage",
): TelegramBusEnvelope | undefined {
  const delivery = parseTelegramBusFollowerDeliveryIdentity(value.delivery);
  if (!delivery) return undefined;
  let expectedSourceUpdateIds: number[] | undefined;
  if (kind === "leader.forwardMessage" && Array.isArray(value.message)) {
    try {
      expectedSourceUpdateIds = getTelegramBusAlbumSourceIds(value.message);
    } catch {
      expectedSourceUpdateIds = undefined;
    }
  } else {
    const messageId = getTelegramBusForwardSourceUpdateId(value.message);
    expectedSourceUpdateIds = messageId === delivery.sourceUpdateId ? [messageId] : undefined;
  }
  const proof = validateForwardPreparedSources(
    value,
    delivery,
    expectedSourceUpdateIds,
  );
  return proof &&
    typeof value.recipientInstanceId === "string" &&
    typeof value.recipientRegistrationGeneration === "string" &&
    typeof value.sentAtMs === "number"
    ? {
        kind,
        requestId,
        recipientInstanceId: value.recipientInstanceId,
        recipientRegistrationGeneration: value.recipientRegistrationGeneration,
        delivery,
        ...proof,
        message: value.message,
        ...(kind === "leader.forwardMessage" &&
        (value.forwardCommentBatchPosition === "comment" ||
          value.forwardCommentBatchPosition === "forward")
          ? {
              forwardCommentBatchPosition: value.forwardCommentBatchPosition,
            }
          : {}),
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

function parseQueueHandoffEnvelope(
  value: Record<string, unknown>,
  requestId: string,
  kind: "leader.offerQueueHandoff" | "follower.offerQueueHandoff",
): TelegramBusEnvelope | undefined {
  let serializedPayloadBytes: number;
  try {
    serializedPayloadBytes = Buffer.byteLength(JSON.stringify(value.payload));
  } catch {
    return undefined;
  }
  if (serializedPayloadBytes > TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES) {
    return undefined;
  }
  const payload = parseTelegramQueueHandoffPayload(value.payload);
  if (
    !payload ||
    typeof value.recipientInstanceId !== "string" ||
    typeof value.recipientRegistrationGeneration !== "string" ||
    !Number.isSafeInteger(value.donorProcessId) ||
    (value.donorProcessId as number) <= 0 ||
    typeof value.donorProcessBirthId !== "string" ||
    !value.donorProcessBirthId ||
    !Number.isSafeInteger(value.donorSessionGeneration) ||
    (value.donorSessionGeneration as number) <= 0 ||
    typeof value.donorAcquisitionId !== "string" ||
    !value.donorAcquisitionId ||
    !Number.isSafeInteger(value.donorAcquiredAtMs) ||
    (value.donorAcquiredAtMs as number) < 0 ||
    typeof value.handoffToken !== "string" ||
    value.handoffToken.length < 32 ||
    value.handoffToken.length > 256 ||
    value.donorProcessBirthId.length > 256 ||
    value.donorAcquisitionId.length > 256 ||
    typeof value.sentAtMs !== "number"
  ) {
    return undefined;
  }
  const fields = {
    requestId,
    recipientInstanceId: value.recipientInstanceId,
    recipientRegistrationGeneration: value.recipientRegistrationGeneration,
    donorProcessId: value.donorProcessId as number,
    donorProcessBirthId: value.donorProcessBirthId,
    donorSessionGeneration: value.donorSessionGeneration as number,
    donorAcquisitionId: value.donorAcquisitionId,
    donorAcquiredAtMs: value.donorAcquiredAtMs as number,
    handoffToken: value.handoffToken,
    payload,
    sentAtMs: value.sentAtMs,
  };
  if (kind === "leader.offerQueueHandoff") {
    if (value.recipientProof !== undefined && !isQueueRouteProof(value.recipientProof)) return undefined;
    return typeof value.donorInstanceId === "string"
      ? { kind, donorInstanceId: value.donorInstanceId, ...fields,
          ...(value.recipientProof ? { recipientProof: value.recipientProof } : {}) }
      : undefined;
  }
  if (value.routeProof !== undefined && !isQueueRouteProof(value.routeProof)) return undefined;
  return typeof value.instanceId === "string" &&
    typeof value.registrationGeneration === "string"
    ? {
        kind,
        ...(value.routeProof ? { routeProof: value.routeProof } : {}),
        instanceId: value.instanceId,
        registrationGeneration: value.registrationGeneration,
        ...fields,
      }
    : undefined;
}

function parseResolveAgentTargetEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const selectorValue = isRecord(value.selector) ? value.selector : undefined;
  if (
    typeof value.instanceId !== "string" ||
    !selectorValue ||
    typeof value.sentAtMs !== "number"
  ) {
    return undefined;
  }
  const chatId =
    typeof selectorValue.chatId === "number" &&
    Number.isInteger(selectorValue.chatId)
      ? selectorValue.chatId
      : undefined;
  const threadId =
    typeof selectorValue.threadId === "number" &&
    Number.isInteger(selectorValue.threadId) &&
    selectorValue.threadId > 0
      ? selectorValue.threadId
      : undefined;
  const threadName =
    typeof selectorValue.threadName === "string" &&
    selectorValue.threadName.trim()
      ? selectorValue.threadName.trim()
      : undefined;
  if ((threadId === undefined) === (threadName === undefined)) return undefined;
  return {
    kind: "follower.resolveAgentTarget",
    requestId,
    instanceId: value.instanceId,
    ...(typeof value.registrationGeneration === "string"
      ? { registrationGeneration: value.registrationGeneration }
      : {}),
    selector: {
      ...(chatId !== undefined ? { chatId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(threadName !== undefined ? { threadName } : {}),
    },
    sentAtMs: value.sentAtMs,
  };
}

function parseRouteAgentMessageEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const messageValue = isRecord(value.message) ? value.message : undefined;
  const target = parseThreadTarget(messageValue?.target);
  if (
    typeof value.instanceId !== "string" ||
    !messageValue ||
    !target ||
    typeof messageValue.messageId !== "number" ||
    !Number.isInteger(messageValue.messageId) ||
    messageValue.messageId <= 0 ||
    typeof messageValue.text !== "string" ||
    !messageValue.text.trim() ||
    typeof value.sentAtMs !== "number"
  ) {
    return undefined;
  }
  return {
    kind: "follower.routeAgentMessage",
    requestId,
    instanceId: value.instanceId,
    ...(typeof value.registrationGeneration === "string"
      ? { registrationGeneration: value.registrationGeneration }
      : {}),
    message: {
      target,
      messageId: messageValue.messageId,
      text: messageValue.text,
    },
    sentAtMs: value.sentAtMs,
  };
}

const nonempty = (input: unknown, limit = 128): input is string =>
  typeof input === "string" && !!input.trim() && input.length <= limit;
const positive = (input: unknown): input is number =>
  Number.isSafeInteger(input) && (input as number) > 0;
const nonnegative = (input: unknown): input is number =>
  Number.isSafeInteger(input) && (input as number) >= 0;

function parseQueueTarget(value: unknown) {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !positive(value.chatId) || !positive(value.threadId)) return undefined;
  return { chatId: value.chatId, threadId: value.threadId };
}

/** Observation proves knowledge of this offer without transmitting a usable offer token. */
export function telegramQueueAckProof(token: string) {
  return createHash("sha256").update("queue-ack-0.75.0\0").update(token).digest("hex");
}

/** Bind a forwarded offer to the recipient's acknowledged registration, not just its reusable generation. */
export function telegramQueueRecipientProof(incarnation: string | undefined, token: string,
  sessionId: string | undefined, recipientBindingKey: string | undefined) {
  if (!incarnation || !/^[a-f0-9]{48}$/u.test(incarnation) || !sessionId || !recipientBindingKey) return undefined;
  // A shared polling key cannot distinguish a replaced donor Workspace binding.
  return createHash("sha256").update(JSON.stringify(["queue-recipient-0.75.0", incarnation, token, sessionId, recipientBindingKey])).digest("hex");
}

function isQueueRouteProof(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function parseTelegramBusQueueTarget(value: unknown) {
  if (!isRecord(value) || Object.keys(value).length !== 10 || !isQueueRouteProof(value.routeProof)) return undefined;
  const target = parseQueueTarget(value.target);
  const protocol = parseTelegramBusProtocolIdentity(value.protocol);
  if (!target || !protocol || protocol.protocolVersion !== TELEGRAM_BUS_PROTOCOL_VERSION ||
      !hasTelegramBusCapability(protocol, TELEGRAM_BUS_CAPABILITY_QUEUE_HANDOFF) ||
      !nonempty(value.instanceId, 256) || !nonempty(value.registrationGeneration, 512) ||
      !nonempty(value.profileKey, 512) || !nonempty(value.sessionId, 512) ||
      !positive(value.pid) || !nonempty(value.processBirthId, 512) || !positive(value.sessionGeneration)) return undefined;
  return { target, protocol, routeProof: value.routeProof, instanceId: value.instanceId, registrationGeneration: value.registrationGeneration,
    profileKey: value.profileKey, sessionId: value.sessionId, pid: value.pid, processBirthId: value.processBirthId,
    sessionGeneration: value.sessionGeneration };
}

/** Shared closed text-effect codec; parsing alone supplies no recipient or issuance authority. */
export function parseTelegramBusSelectedMenuTextEffect(
  effect: unknown,
): TelegramBusSelectedMenuTextEffect | undefined {
  if (
    !isRecord(effect) ||
    (effect.kind !== "send-text" && effect.kind !== "edit-text") ||
    !hasOnlyWireKeys(effect, [
      "kind",
      "text",
      "parseMode",
      "replyMarkup",
      ...(effect.kind === "send-text" ? ["replyToMessageId"] : ["messageId"]),
    ]) ||
    !nonempty(effect.text, 4096) ||
    (effect.parseMode !== undefined && effect.parseMode !== "HTML") ||
    (effect.kind === "send-text"
      ? effect.replyToMessageId !== undefined &&
        !positive(effect.replyToMessageId)
      : !positive(effect.messageId))
  )
    return undefined;
  let replyMarkup: TelegramBusSelectedMenuTextEffect["replyMarkup"];
  if (effect.replyMarkup !== undefined) {
    const markup = effect.replyMarkup;
    if (
      !isRecord(markup) ||
      !hasOnlyWireKeys(markup, ["inline_keyboard"]) ||
      !Array.isArray(markup.inline_keyboard) ||
      markup.inline_keyboard.length > 32 ||
      markup.inline_keyboard.some(
        (row) =>
          !Array.isArray(row) ||
          !row.length ||
          row.length > 8 ||
          row.some(
            (button) =>
              !isRecord(button) ||
              !hasOnlyWireKeys(button, ["text", "callback_data"]) ||
              !nonempty(button.text) ||
              !nonempty(button.callback_data, 64) ||
              Buffer.byteLength(button.callback_data, "utf8") > 64,
          ),
      )
    )
      return undefined;
    replyMarkup = {
      inline_keyboard: markup.inline_keyboard.map((row) =>
        (row as { text: string; callback_data: string }[]).map((button) => ({
          text: button.text,
          callback_data: button.callback_data,
        })),
      ),
    };
  }
  const common = {
    text: effect.text,
    ...(effect.parseMode === "HTML" ? { parseMode: "HTML" as const } : {}),
    ...(replyMarkup ? { replyMarkup } : {}),
  };
  return effect.kind === "send-text"
    ? {
        ...common,
        kind: "send-text",
        ...(effect.replyToMessageId !== undefined
          ? { replyToMessageId: effect.replyToMessageId as number }
          : {}),
      }
    : { ...common, kind: "edit-text", messageId: effect.messageId as number };
}

function parseSelectedMenuDeliveryEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusSelectedMenuDelivery | undefined {
  const recipient = value.recipient,
    executor = value.executor,
    effect = parseTelegramBusSelectedMenuTextEffect(value.effect);
  if (
    !hasOnlyWireKeys(value, [
      "kind",
      "requestId",
      "auth",
      "instanceId",
      "registrationGeneration",
      "operationId",
      "recipient",
      "executor",
      "operatorUserId",
      "effect",
      "sentAtMs",
    ]) ||
    !nonempty(requestId) ||
    !nonempty(value.instanceId) ||
    !nonempty(value.registrationGeneration) ||
    !nonempty(value.operationId) ||
    !isRecord(recipient) ||
    !hasOnlyWireKeys(recipient, [
      "sessionId",
      "sessionGeneration",
      "processId",
      "processBirthId",
      "profileKey",
      "journalBindingKey",
      "target",
    ]) ||
    !nonempty(recipient.sessionId) ||
    !nonnegative(recipient.sessionGeneration) ||
    !positive(recipient.processId) ||
    !nonempty(recipient.processBirthId) ||
    !nonempty(recipient.profileKey, 1024) ||
    !nonempty(recipient.journalBindingKey, 8192) ||
    recipient.profileKey === recipient.journalBindingKey ||
    !isRecord(recipient.target) ||
    !hasOnlyWireKeys(recipient.target, ["chatId", "threadId"]) ||
    !positive(recipient.target.chatId) ||
    !positive(recipient.target.threadId) ||
    !positive(value.operatorUserId) ||
    value.operatorUserId !== recipient.target.chatId ||
    !isRecord(executor) ||
    !hasOnlyWireKeys(executor, ["instanceId", "leaderEpoch"]) ||
    !nonempty(executor.instanceId) ||
    !nonempty(executor.leaderEpoch) ||
    !effect ||
    typeof value.sentAtMs !== "number" ||
    !Number.isFinite(value.sentAtMs) ||
    value.sentAtMs < 0 ||
    (value.auth !== undefined && typeof value.auth !== "string")
  )
    return undefined;
  return {
    kind: "follower.deliverSelectedMenu",
    requestId,
    instanceId: value.instanceId,
    registrationGeneration: value.registrationGeneration,
    operationId: value.operationId,
    recipient: {
      sessionId: recipient.sessionId,
      sessionGeneration: recipient.sessionGeneration,
      processId: recipient.processId,
      processBirthId: recipient.processBirthId,
      profileKey: recipient.profileKey,
      journalBindingKey: recipient.journalBindingKey,
      target: {
        chatId: recipient.target.chatId,
        threadId: recipient.target.threadId,
      },
    },
    executor: {
      instanceId: executor.instanceId,
      leaderEpoch: executor.leaderEpoch,
    },
    operatorUserId: value.operatorUserId,
    effect,
    sentAtMs: value.sentAtMs,
  };
}

function parseChannelTarget(value: unknown): TelegramBusChannelTarget | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value < 0 ? value : undefined;
  return typeof value === "string" && /^@[A-Za-z0-9_]{5,32}$/u.test(value)
    ? (value as `@${string}`) : undefined;
}

function parseChannelReplyMarkup(value: unknown): Record<string, unknown> | undefined | false {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return false;
  try {
    if (JSON.stringify(value).length > 32_768) return false;
  } catch { return false; }
  return value;
}

function parseChannelOperation(value: unknown): TelegramBusChannelOperation | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "getChat") {
    const channel = parseChannelTarget(value.channel);
    return channel !== undefined && hasOnlyWireKeys(value, ["kind", "channel"])
      ? { kind: "getChat", channel } : undefined;
  }
  if (value.kind === "sendText") {
    const channel = parseChannelTarget(value.channel);
    const replyMarkup = parseChannelReplyMarkup(value.replyMarkup);
    if (channel === undefined || replyMarkup === false ||
        !hasOnlyWireKeys(value, ["kind", "channel", "channelId", "markdown", "replyMarkup"]) ||
        typeof value.channelId !== "number" || !Number.isSafeInteger(value.channelId) || value.channelId >= 0 ||
        typeof value.markdown !== "string" || value.markdown.length > 100_000) return undefined;
    return { kind: "sendText", channel, channelId: value.channelId, markdown: value.markdown, ...(replyMarkup ? { replyMarkup } : {}) };
  }
  if (value.kind === "sendMedia") {
    const channel = parseChannelTarget(value.channel);
    const replyMarkup = parseChannelReplyMarkup(value.replyMarkup);
    if (channel === undefined || replyMarkup === false ||
        !hasOnlyWireKeys(value, ["kind", "channel", "channelId", "mediaKind", "fileName", "mediaPath", "caption", "replyMarkup"]) ||
        typeof value.channelId !== "number" || !Number.isSafeInteger(value.channelId) || value.channelId >= 0 ||
        (value.mediaKind !== "photo" && value.mediaKind !== "video") ||
        typeof value.fileName !== "string" || value.fileName.length === 0 || value.fileName.length > 255 ||
        /[\\/]/u.test(value.fileName) ||
        typeof value.mediaPath !== "string" || value.mediaPath.length === 0 || value.mediaPath.length > 4096 ||
        typeof value.caption !== "string" || value.caption.length > 4096) return undefined;
    return { kind: "sendMedia", channel, channelId: value.channelId, mediaKind: value.mediaKind, fileName: value.fileName, mediaPath: value.mediaPath,
      caption: value.caption, ...(replyMarkup ? { replyMarkup } : {}) };
  }
  const mutationIdentity = (keys: readonly string[]) =>
    hasOnlyWireKeys(value, keys) &&
    nonempty(value.operationId, 256) && nonempty(value.mutationId, 256) &&
    typeof value.channelId === "number" && Number.isSafeInteger(value.channelId) && value.channelId < 0 &&
    positive(value.messageId);
  if (value.kind === "editText") {
    if (!mutationIdentity(["kind", "operationId", "mutationId", "channelId", "messageId", "text"]) ||
        typeof value.text !== "string" || value.text.length === 0 || value.text.length > 100_000)
      return undefined;
    return { kind: "editText", operationId: value.operationId as string, mutationId: value.mutationId as string,
      channelId: value.channelId as number, messageId: value.messageId as number, text: value.text };
  }
  if (value.kind === "editCaption") {
    if (!mutationIdentity(["kind", "operationId", "mutationId", "channelId", "messageId", "caption"]) ||
        typeof value.caption !== "string" || value.caption.length === 0 || value.caption.length > 4096)
      return undefined;
    return { kind: "editCaption", operationId: value.operationId as string, mutationId: value.mutationId as string,
      channelId: value.channelId as number, messageId: value.messageId as number, caption: value.caption };
  }
  if (value.kind === "delete") {
    if (!mutationIdentity(["kind", "operationId", "mutationId", "channelId", "messageId"])) return undefined;
    return { kind: "delete", operationId: value.operationId as string, mutationId: value.mutationId as string,
      channelId: value.channelId as number, messageId: value.messageId as number };
  }
  return undefined;
}

function parseChannelOperationEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  const operation = parseChannelOperation(value.operation);
  if (!operation || !hasOnlyWireKeys(value, ["kind", "requestId", "auth", "instanceId", "registrationGeneration", "registrationIncarnation", "operation", "sentAtMs"]) ||
      !nonempty(value.instanceId, 256) || !nonempty(value.registrationGeneration, 512) ||
      typeof value.registrationIncarnation !== "string" || !/^[a-f0-9]{48}$/u.test(value.registrationIncarnation) ||
      typeof value.sentAtMs !== "number" || !Number.isFinite(value.sentAtMs) || value.sentAtMs < 0) return undefined;
  return { kind: "follower.channelOperation", requestId, instanceId: value.instanceId,
    registrationGeneration: value.registrationGeneration, registrationIncarnation: value.registrationIncarnation,
    operation, sentAtMs: value.sentAtMs };
}

function parseCallApiEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  return typeof value.instanceId === "string" &&
    (value.apiRegistrationIncarnation === undefined || typeof value.apiRegistrationIncarnation === "string" && /^[a-f0-9]{48}$/u.test(value.apiRegistrationIncarnation)) &&
    !Object.hasOwn(value, "attachmentRegistrationIncarnation") &&
    typeof value.method === "string" &&
    Array.isArray(value.args) &&
    typeof value.sentAtMs === "number"
    ? {
        kind: "follower.callApi",
        requestId,
        instanceId: value.instanceId,
        ...(typeof value.registrationGeneration === "string"
          ? { registrationGeneration: value.registrationGeneration }
          : {}),
        ...(typeof value.apiRegistrationIncarnation === "string" ? { apiRegistrationIncarnation: value.apiRegistrationIncarnation } : {}),
        method: value.method,
        args: value.args,
        sentAtMs: value.sentAtMs,
      }
    : undefined;
}

export type TelegramBusDownloadFailure = { incarnation: string } & (
  | { kind: "size"; sizeBytes: number; maxBytes: number }
  | { kind: "cloud-size" | "invalid-id" }
  | { kind: "http"; status: number }
);

function parseAckEnvelope(
  value: Record<string, unknown>,
  requestId: string,
): TelegramBusEnvelope | undefined {
  if (typeof value.ok !== "boolean") return undefined;
  const envelope: TelegramBusEnvelope = {
    kind: "bus.ack",
    requestId,
    ok: value.ok,
    message: typeof value.message === "string" ? value.message : undefined,
  };
  if (Object.hasOwn(value, "result")) envelope.result = value.result;
  const protocol = parseTelegramBusProtocolIdentity(value.protocol);
  if (protocol) envelope.protocol = protocol;
  if (isRecord(value.error)) {
    if (Object.hasOwn(value.error, "status")) {
      const status = value.error.status;
      if (status !== 401 && status !== 403) return undefined;
      if (
        value.ok ||
        Object.hasOwn(value, "result") ||
        value.error.code !== undefined ||
        Object.keys(value.error).length !== 1
      ) return undefined;
      envelope.error = { status };
      return envelope;
    }
    const code = value.error.code;
    if (code === "download-failed") {
      const d = value.error.download;
      if (value.ok || Object.hasOwn(value, "result") || Object.keys(value.error).length !== 2 || !isRecord(d) ||
          typeof d.incarnation !== "string" || !/^[a-f0-9]{48}$/u.test(d.incarnation)) return undefined;
      const keys = Object.keys(d).length;
      if (!(d.kind === "size" && keys === 4 && Number.isSafeInteger(d.sizeBytes) && Number.isSafeInteger(d.maxBytes) &&
            (d.maxBytes as number) >= 0 && (d.sizeBytes as number) > (d.maxBytes as number) ||
          d.kind === "http" && keys === 3 && Number.isSafeInteger(d.status) && (d.status as number) >= 400 && (d.status as number) <= 599 ||
          (d.kind === "cloud-size" || d.kind === "invalid-id") && keys === 2)) return undefined;
      envelope.error = { code, download: d as TelegramBusDownloadFailure };
      return envelope;
    }
    if (code === "group-send-rejected") {
      if (value.ok || Object.hasOwn(value, "result") || Object.keys(value.error).length !== 2 ||
          value.error.method !== "sendMessage") return undefined;
      envelope.error = { code, method: "sendMessage" };
      return envelope;
    }
    if (code === "shared-edit-rejected") {
      const method = value.error.method;
      if (value.ok || Object.hasOwn(value, "result") || Object.keys(value.error).length !== 2 ||
          (method !== "editMessageText" && method !== "editMessageMedia")) return undefined;
      envelope.error = { code, method };
      return envelope;
    }
    if (code === "classic-only") {
      if (value.ok || Object.hasOwn(value, "result") || Object.keys(value.error).length !== 1) return undefined;
      envelope.error = { code };
      return envelope;
    }
    if (
      code === "commit-unknown" ||
      code === "request-id-collision" ||
      code === "ledger-overloaded" ||
      code === "incompatible-protocol" ||
      code === "stale-target" ||
      code === "follower-api-not-allowed" ||
      code === "workspace-binding-unavailable"
    ) {
      const chatId = value.error.chatId;
      const threadId = value.error.threadId;
      if (
        code === "follower-api-not-allowed" &&
        (value.ok || Object.hasOwn(value, "result") ||
          typeof value.error.method !== "string" ||
          !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value.error.method))
      ) return undefined;
      if (
        code === "stale-target" &&
        (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(threadId))
      ) {
        return undefined;
      }
      envelope.error = {
        code,
        ...(typeof value.error.method === "string"
          ? { method: value.error.method }
          : {}),
        ...(typeof chatId === "number" ? { chatId } : {}),
        ...(typeof threadId === "number" ? { threadId } : {}),
      };
    }
  }
  return envelope;
}

function parseTelegramBusProtocolIdentity(
  value: unknown,
): TelegramBusProtocolIdentity | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !Number.isSafeInteger(value.protocolVersion) ||
    (value.protocolVersion as number) <= 0 ||
    typeof value.runtimeBuild !== "string" ||
    !value.runtimeBuild.trim() ||
    value.runtimeBuild !== value.runtimeBuild.trim() ||
    value.runtimeBuild.length > 128 ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.length > 32 ||
    value.capabilities.some(
      (capability) =>
        typeof capability !== "string" ||
        capability.length > 128 ||
        !/^[a-z0-9][a-z0-9._-]*$/u.test(capability),
    )
  ) {
    return undefined;
  }
  const capabilities = value.capabilities as string[];
  if (
    capabilities.some(
      (capability, index) =>
        index > 0 && capability <= capabilities[index - 1]!,
    )
  ) {
    return undefined;
  }
  return {
    protocolVersion: value.protocolVersion as number,
    runtimeBuild: value.runtimeBuild,
    capabilities: [...capabilities],
  };
}

function parseRegistration(
  value: unknown,
): TelegramBusInstanceRegistration | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.instanceId !== "string") return undefined;
  if (typeof value.connectedAtMs !== "number") return undefined;
  const target = parseTarget(value.target);
  if (value.target !== undefined && !target) return undefined;
  const registration: TelegramBusInstanceRegistration = {
    instanceId: value.instanceId,
    connectedAtMs: value.connectedAtMs,
  };
  if (typeof value.previousInstanceId === "string") {
    registration.previousInstanceId = value.previousInstanceId;
  }
  if (typeof value.profileKey === "string")
    registration.profileKey = value.profileKey;
  if (typeof value.threadName === "string")
    registration.threadName = value.threadName;
  if (typeof value.slot === "string" && /^[A-Z]$/.test(value.slot)) {
    registration.slot = value.slot;
  }
  if (typeof value.cwd === "string") registration.cwd = value.cwd;
  if (value.sessionId !== undefined) {
    if (
      typeof value.sessionId !== "string" ||
      !value.sessionId ||
      value.sessionId !== value.sessionId.trim() ||
      Buffer.byteLength(value.sessionId, "utf8") > 256
    )
      return undefined;
    registration.sessionId = value.sessionId;
  }
  if (typeof value.pid === "number") registration.pid = value.pid;
  if (typeof value.busSocketPath === "string") {
    registration.busSocketPath = value.busSocketPath;
  }
  if (typeof value.registrationGeneration === "string") {
    registration.registrationGeneration = value.registrationGeneration;
  }
  if (
    Number.isSafeInteger(value.sessionGeneration) &&
    (value.sessionGeneration as number) > 0
  ) {
    registration.sessionGeneration = value.sessionGeneration as number;
  }
  if (typeof value.processBirthId === "string" && value.processBirthId) {
    registration.processBirthId = value.processBirthId;
  }
  const protocol = parseTelegramBusProtocolIdentity(value.protocol);
  if (protocol) registration.protocol = protocol;
  if (target) registration.target = target;
  return registration;
}

function parseThreadTarget(
  value: unknown,
): (TelegramTarget & { threadId: number }) | undefined {
  const target = parseTarget(value);
  return target && typeof target.threadId === "number"
    ? { chatId: target.chatId, threadId: target.threadId }
    : undefined;
}
