/**
 * Telegram durable inbound update journal
 * Zones: telegram inbound, filesystem authority, crash recovery
 * Owns profile/bot-scoped raw updates, schema validation, deduplication,
 * bounded atomic publication, durable queue-receipt/failure state, and compaction.
 * It does not own polling, update execution, queue admission, or follower routing.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { pollingDigest } from "./polling.ts";

import {
  TELEGRAM_STRICT_READ_FLAGS,
  TelegramFileTransactionBusyError,
  type TelegramLockRuntime,
  isTelegramOwnerControlled,
  isTelegramOwnerPrivate,
  renameTelegramPathWithRetry,
  tryTelegramSqliteTransaction,
  withTelegramSynchronousSqliteTransaction,
} from "./locks.ts";
import {
  decodeTelegramSessionDirectoryName,
  encodeTelegramSessionDirectoryName,
  getTelegramProfilePathSuffix,
  getTelegramRecipientJournalHash,
  isTelegramPollingJournalPath,
  isTelegramSessionPollingMutexName,
  TELEGRAM_FLAT_JOURNAL_NAME,
  resolveTelegramRuntimeDir,
  TELEGRAM_DEFAULT_PROFILE_NAME,
} from "./paths.ts";
import {
  getTelegramProcessLiveness,
  type TelegramProcessLiveness,
} from "./process-identity.ts";
import {
  hasOnlyWireKeys as hasOnlyKeys,
  isNonEmptyWireString as isNonEmptyString,
  isWireRecord as isRecord,
  isNonNegativeWireInteger as isSafeNonNegativeInteger,
} from "./wire.ts";
import {
  getTelegramWorkspaceAdmissionScopeKey,
  runWithTelegramWorkspaceAdmissions,
  runWithTelegramWorkspaceAdmissionsAsync,
  TelegramWorkspaceAdmissionError,
  type TelegramWorkspaceAdmissionLedger,
  type TelegramWorkspaceAdmissionScope,
} from "./workspace-admission.ts";

export const TELEGRAM_UPDATE_JOURNAL_VERSION = 1 as const;
export const TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION = 2 as const;
export const TELEGRAM_UPDATE_JOURNAL_CUSTODY_VERSION = 3 as const;
const TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION = 4 as const;
/** Explicit unified-input candidate release-label version; recognizing it never enables store execution. */
export const TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION = "0.75.0" as const;
// Receipt and binding identities survive storage-schema upgrades.
const TELEGRAM_UPDATE_JOURNAL_IDENTITY_VERSION = 1 as const;
const TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES = 10_000;
const TELEGRAM_UPDATE_JOURNAL_MAX_BYTES = 32 * 1024 * 1024;
const TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH = 128;
export const TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH = 256;
const TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH = 256;
const TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_ID_MAX_LENGTH = 128;
const TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_TOKEN_MIN_LENGTH = 32;
const TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_TOKEN_MAX_LENGTH = 256;
export const TELEGRAM_UPDATE_JOURNAL_FAILURE_CLASS_MAX_LENGTH = 128;
export const TELEGRAM_UPDATE_JOURNAL_FAILURE_SUMMARY_MAX_LENGTH = 512;
export const TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_VERSION = 1 as const;
const TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_MAX_BYTES = 4 * 1024;

export interface TelegramFollowerJournalDiscovery {
  paths: string[];
  complete: boolean;
}

function escapeTelegramJournalPathPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Read-only discovery for canonical follower journal snapshots and segment roots. */
export function discoverTelegramFollowerJournalPaths(input: {
  directory: string;
  profileName?: string;
}): TelegramFollowerJournalDiscovery {
  const suffix = escapeTelegramJournalPathPattern(
    getTelegramProfilePathSuffix(input.profileName),
  );
  const pattern = new RegExp(
    `^(follower-inbox-[a-f0-9]{16}${suffix}\\.json)(?:\\.segments)?$`,
    "u",
  );
  let entries: Dirent[];
  try {
    entries = readdirSync(input.directory, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { paths: [], complete: true }
      : { paths: [], complete: false };
  }
  const paths = new Set<string>();
  let complete = true;
  for (const entry of entries) {
    const match = pattern.exec(entry.name);
    if (!match) continue;
    const candidatePath = join(input.directory, entry.name);
    const expectsDirectory = entry.name.endsWith(".segments");
    try {
      const stat = statSync(candidatePath);
      if (expectsDirectory ? !stat.isDirectory() : !stat.isFile()) {
        complete = false;
        continue;
      }
      paths.add(join(input.directory, match[1]!));
    } catch {
      complete = false;
    }
  }
  return { paths: Array.from(paths).sort(), complete };
}

/** Bounded read-only session-family discovery, not writer closure or deletion authority. */
export function discoverTelegramSessionJournalPaths(input: {
  directory: string;
  profileName?: string;
  maxDirectoryEntries?: number;
}): TelegramFollowerJournalDiscovery {
  const maxEntries = input.maxDirectoryEntries ?? 10_000;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    return { paths: [], complete: false };
  const root = join(input.directory, "sessions");
  const suffix = getTelegramProfilePathSuffix(input.profileName);
  const paths = new Set<string>();
  let remaining = maxEntries;
  let complete = true;
  const scan = (directory: string): Dirent[] => {
    const entries: Dirent[] = [];
    const handle = opendirSync(directory);
    try {
      for (;;) {
        const entry = handle.readSync();
        if (!entry) break;
        if (--remaining < 0) {
          complete = false;
          break;
        }
        entries.push(entry);
      }
    } finally {
      handle.closeSync();
    }
    return entries;
  };
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return { paths: [], complete: false };
  } catch (error) {
    return {
      paths: [],
      complete: (error as NodeJS.ErrnoException).code === "ENOENT",
    };
  }
  try {
    for (const session of scan(root)) {
      if (!complete) break;
      if (
        !session.isDirectory() ||
        decodeTelegramSessionDirectoryName(session.name) === undefined
      ) {
        complete = false;
        break;
      }
      const directory = join(root, session.name);
      const sessionStat = lstatSync(directory);
      if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) {
        complete = false;
        break;
      }
      const guards = new Map<string, string[]>();
      for (const entry of scan(directory)) {
        if (!complete) break;
        // Guard residue is not a source. Never open its SQLite file as evidence.
        if (recordSessionGuardName(guards, entry.name)) continue;
        if (TELEGRAM_JOURNAL_STAGE_NAME.test(entry.name)) {
          complete = isTelegramJournalStageFile(lstatSync(join(directory, entry.name), { bigint: true }));
          continue;
        }
        // The leader polling journal and legacy recovery folders are not recipient custody.
        if (
          entry.name === "recovery" ||
          /^inbox(?:\.[a-zA-Z0-9._-]+)?\.json(?:\.segments|\.retained)?$/u.test(
            entry.name,
          )
        )
          continue;
        const match =
          /^journal\.([a-f0-9]{16})(\.[a-zA-Z0-9._-]+)?\.json(\.segments|\.retained)?$/u.exec(
            entry.name,
          );
        if (!match) {
          complete = false;
          break;
        }
        const stat = lstatSync(join(directory, entry.name));
        if (
          stat.isSymbolicLink() ||
          (match[3] ? !stat.isDirectory() : !stat.isFile())
        ) {
          complete = false;
          break;
        }
        if ((match[2] ?? "") !== suffix) continue;
        paths.add(
          join(directory, entry.name.replace(/\.(?:segments|retained)$/u, "")),
        );
      }
      if (complete) for (const [snapshot, names] of guards) inspectSessionGuardNames(join(directory, snapshot), names);
    }
  } catch {
    complete = false;
  }
  return { paths: Array.from(paths).sort(), complete };
}

/** Transitional discovery covers both retained flat recipients and session-owned families. */
export function discoverTelegramRecipientJournalPaths(input: {
  directory: string;
  profileName?: string;
}): TelegramFollowerJournalDiscovery {
  const legacy = discoverTelegramFollowerJournalPaths(input);
  const sessions = discoverTelegramSessionJournalPaths(input);
  return {
    paths: Array.from(new Set([...legacy.paths, ...sessions.paths])).sort(),
    complete: legacy.complete && sessions.complete,
  };
}

const TELEGRAM_UPDATE_JOURNAL_TERMINAL_REASON_MAX_LENGTH = 256;
export const TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT = 256;
export const TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES = 4 * 1024 * 1024;

export type TelegramUpdateJournalErrorCode =
  | "capacity"
  | "conflict"
  | "identity-mismatch"
  | "invalid"
  | "io"
  | "unsupported-version"
  | "pairing-evidence"
  | "sender-denied";

export class TelegramUpdateJournalError extends Error {
  readonly code: TelegramUpdateJournalErrorCode;
  readonly path: string;

  constructor(
    code: TelegramUpdateJournalErrorCode,
    path: string,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options);
    this.name = "TelegramUpdateJournalError";
    this.code = code;
    this.path = path;
  }
}

export interface TelegramUpdateJournalBotIdentity {
  botId?: number;
  tokenSha256: string;
}

export interface TelegramUpdateJournalInput {
  update_id: number;
}

export type TelegramJournaledUpdate = TelegramUpdateJournalInput &
  Record<string, unknown>;

const TELEGRAM_UPDATE_CHAT_CARRIERS = new Set([
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "business_message",
  "edited_business_message",
  "message_reaction",
  "message_reaction_count",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
  "chat_boost",
  "removed_chat_boost",
  "deleted_business_messages",
]);

function getUpdateCarrierScope(
  value: unknown,
): TelegramWorkspaceAdmissionScope | undefined {
  if (!isRecord(value) || !isRecord(value.chat)) return undefined;
  const chatId = value.chat.id;
  if (!Number.isSafeInteger(chatId) || chatId === 0) return undefined;
  const threadId = value.message_thread_id;
  if (threadId === undefined) return { kind: "chat", chatId: chatId as number };
  if (!Number.isSafeInteger(threadId) || (threadId as number) <= 0) {
    return undefined;
  }
  return {
    kind: "target",
    target: { chatId: chatId as number, threadId: threadId as number },
  };
}

function getUpdateAdmissionScope(
  update: TelegramUpdateJournalInput,
): TelegramWorkspaceAdmissionScope {
  if (!isRecord(update)) return { kind: "profile" };
  const payloadKeys = Object.keys(update).filter((key) => key !== "update_id");
  if (payloadKeys.length !== 1) return { kind: "profile" };
  const payloadKey = payloadKeys[0];
  if (TELEGRAM_UPDATE_CHAT_CARRIERS.has(payloadKey)) {
    return getUpdateCarrierScope(update[payloadKey]) ?? { kind: "profile" };
  }
  if (payloadKey === "callback_query") {
    const query = update.callback_query;
    return isRecord(query)
      ? (getUpdateCarrierScope(query.message) ?? { kind: "profile" })
      : { kind: "profile" };
  }
  return { kind: "profile" };
}

export function getTelegramUpdateJournalAdmissionScopes<T extends TelegramUpdateJournalInput>(
  updates: readonly T[],
): TelegramWorkspaceAdmissionScope[] {
  if (updates.length === 0) return [{ kind: "profile" }];
  const scopes = updates.map(getUpdateAdmissionScope);
  if (scopes.some((scope) => scope.kind === "profile")) {
    return [{ kind: "profile" }];
  }
  const chatIds = new Set(
    scopes
      .filter(
        (scope): scope is { kind: "chat"; chatId: number } =>
          scope.kind === "chat",
      )
      .map((scope) => scope.chatId),
  );
  const unique = new Map<string, TelegramWorkspaceAdmissionScope>();
  for (const scope of scopes) {
    if (scope.kind === "target" && chatIds.has(scope.target.chatId)) continue;
    unique.set(getTelegramWorkspaceAdmissionScopeKey(scope), scope);
  }
  return Array.from(unique.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, scope]) => scope);
}

export type TelegramUpdateJournalEntryState =
  "pending" | "retry-wait" | "queued" | "failed";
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

export type TelegramUpdateJournalInputHandoff =
  TelegramUpdateJournalQueueHandoff;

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

export type TelegramUpdateJournalOperatorDispositionAction =
  "retry" | "discard";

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

export type TelegramUpdateJournalOperatorDisposition =
  | TelegramUpdateJournalTerminalOperatorDisposition
  | TelegramUpdateJournalLegacyCustodyDisposition;

export const TELEGRAM_ROUTING_INPUT_TTL_MS = 60 * 60 * 1000;

/** A source-only choice deadline, never a queue lease or a Thread deletion grant. */
/** Where a source's chooser was published, so a restarted owner can revive that exact message. */
export interface TelegramUpdateJournalRoutingChooser {
  chatId: number;
  threadId?: number;
  messageId: number;
  /** Worker All /start only. Null keeps the original; a confirmed temporary copy survives original deletion. */
  allStartCopyId?: number | null;
  /** True alone grants expiry only. A route-only redraw also needs the exact source and temporary copy. */
  allText?: true | { copyId: number; proofSha256: string };
}

function isTelegramUpdateJournalRoutingChooser(
  value: unknown,
): value is TelegramUpdateJournalRoutingChooser {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["chatId", "threadId", "messageId", "allStartCopyId", "allText"]) &&
    (!("allText" in value) || (!("allStartCopyId" in value) && isSafePositiveInteger(value.threadId) &&
      (value.allText === true || (isRecord(value.allText) && hasOnlyKeys(value.allText, ["copyId", "proofSha256"]) &&
        isSafePositiveInteger(value.allText.copyId) && value.allText.copyId !== value.messageId &&
        typeof value.allText.proofSha256 === "string" && /^[a-f0-9]{64}$/u.test(value.allText.proofSha256))))) &&
    (!("allStartCopyId" in value) || (isSafePositiveInteger(value.threadId) &&
      (value.allStartCopyId === null || (isSafePositiveInteger(value.allStartCopyId) && value.allStartCopyId !== value.messageId)))) &&
    Number.isSafeInteger(value.chatId) &&
    (value.threadId === undefined || isSafePositiveInteger(value.threadId)) &&
    isSafePositiveInteger(value.messageId)
  );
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
  botIdentity: { botId: number; tokenSha256: string };
  operatorUserId: number;
  sourceTarget: { chatId: number; threadId?: number };
  sourceMessageId: number;
  publicationTarget: { chatId: number; threadId?: number };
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
    target?: { chatId: number; threadId?: number };
    protocol: { protocolVersion: number; runtimeBuild: string; capabilities: string[] };
  };
}

/** Opt-in v5 candidate data only; neither receiver liveness nor a submission/disposition receipt. */
export interface TelegramJournalTextInputAssociation {
  source: TelegramInputJournalSourceReference;
  expectedSource: TelegramUpdateJournalEntryDigest;
  requestNonce: string;
  operatorUserId: number;
  target: { chatId: number; threadId?: number };
  receiver: TelegramUpdateJournalQueueOwnerIdentity & {
    sessionId: string;
    bindingKey: string;
    deliveryGeneration: string;
  };
}

export interface TelegramTextInputSourceJournalCandidate extends Omit<TelegramUpdateJournalFile, "version" | "entries"> {
  version: 5;
  entries: (TelegramUpdateJournalEntry & { privateTextInput?: TelegramJournalTextInputAssociation })[];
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
export function createTelegramUpdateJournalEntryDigest(
  entry: TelegramUpdateJournalEntry,
): TelegramUpdateJournalEntryDigest {
  return {
    updateId: entry.updateId,
    sourceSha256: createHash("sha256")
      .update(JSON.stringify(entry))
      .digest("hex"),
  };
}

export interface TelegramUpdateJournalFile {
  version:
    | typeof TELEGRAM_UPDATE_JOURNAL_VERSION
    | typeof TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION
    | typeof TELEGRAM_UPDATE_JOURNAL_CUSTODY_VERSION
    | typeof TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION;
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

export type TelegramUpdateJournalCodecVersion =
  | TelegramUpdateJournalFile["version"]
  | typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
export type TelegramUpdateJournalCodecFile<
  V extends TelegramUpdateJournalCodecVersion = TelegramUpdateJournalCodecVersion,
> = Omit<TelegramUpdateJournalFile, "version"> & { version: V };

/** Unified candidate data codec; no store, writer or recovery path accepts it. */
export type TelegramUnifiedInputJournalCandidate =
  TelegramUpdateJournalCodecFile<typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION>;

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
    runtimeKey: string; recoveryKey: string;
    revision: number; previous: TelegramUpdateJournalEntryDigest[]; offset: undefined;
    current: () => boolean; clearanceRevision?: () => number | undefined;
  };
  prepare: (result: TelegramUpdateJournalAppendResult) => void;
}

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

type AdmittedHandoff<T> = (
  input: TelegramUpdateJournalQueueHandoffInput & { isCurrent: () => boolean },
  assertActive: () => void,
  onReleaseError?: (error: unknown) => void,
) => Promise<T>;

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

export type TelegramUpdateJournalDeadQueueOwnerRecoveryResult =
  | {
      status: "owner-alive" | "owner-unverifiable";
      previousOwner: TelegramUpdateJournalQueueOwner;
      recoveredUpdateIds: [];
      entryCount: number;
      serializedBytes: number;
    }
  | {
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
  originalTarget?: Readonly<{ chatId: number; threadId: number; messageId: number; sourceSha256: string }>;
}

export interface TelegramRoutingInputAuthority {
  journalBindingKey: string;
  entries: readonly TelegramUpdateJournalEntry[];
  operatorUserId: number;
  isCurrent(): boolean;
}

/** Expiry drops a donor attempt without retaining its body or claiming recipient execution/cancellation. */
export type TelegramRoutingInputExpiryResult = Omit<
  TelegramUpdateJournalPendingAbandonmentResult,
  "retainedPath"
>;
export type TelegramRoutingInputExpiryEvidence = Omit<
  TelegramUpdateJournalAbandonedPendingEvidence,
  "retainedPath" | "originalTarget"
>;

function projectWaitingRoutingText(entry: TelegramUpdateJournalEntry, operatorAuthorityId: string, authorizedAtMs: number) {
  const clock = entry.routingInput, message = entry.update.message;
  if (!clock?.chooser || !isSafeNonNegativeInteger(authorizedAtMs) || authorizedAtMs >= clock.expiresAtMs ||
      !isRecord(message) || !isCancellableText(entry, clock.operatorUserId)) return;
  if (message.message_thread_id === undefined ? clock.chooser.allStartCopyId === undefined : clock.chooser.allText !== true) return;
  const address = projectWaitingTextAddress(entry, { operatorAuthorityId, authorizedAtMs });
  if (address) return { chatId: address.chatId, threadId: address.threadId, operatorAuthorityId };
}

function routingExpiryDigest(entry: TelegramUpdateJournalEntry) {
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

/** A staged routing cancellation may lose to the fixed deadline. It is still not a cancellation receipt. */
function matchesInterruptedRoutingExpiry(entry: TelegramUpdateJournalEntry, staged: TelegramUpdateJournalLegacyCustodyDisposition,
  terminal: TelegramUpdateJournalOperatorDisposition) {
  return "dispositionKind" in terminal && terminal.dispositionKind === "legacy-custody" && terminal.action === "discard" &&
    !!projectWaitingRoutingText(entry, staged.operatorAuthorityId, staged.authorizedAtMs) &&
    staged.committedAtMs === staged.authorizedAtMs && terminal.operatorAuthorityId === staged.operatorAuthorityId &&
    terminal.authorizedAtMs >= entry.routingInput!.expiresAtMs && terminal.authorizedAtMs === terminal.committedAtMs &&
    terminal.failureId === `routing-expiry:${terminal.evidenceSha256}` && terminal.evidenceSha256 === routingExpiryDigest(entry);
}

function inspectRoutingInputExpiry(
  file: TelegramUpdateJournalCodecFile,
  journalBindingKey: string,
  updateId: number,
): TelegramRoutingInputExpiryEvidence | undefined {
  const disposition = file.operatorDispositions?.find(
    (value) =>
      value.updateId === updateId &&
      "dispositionKind" in value &&
      value.dispositionKind === "legacy-custody" &&
      value.action === "discard" &&
      value.failureId === `routing-expiry:${value.evidenceSha256}`,
  );
  if (
    !disposition ||
    !("operatorAuthorityId" in disposition) ||
    file.entries.some((entry) => entry.updateId === updateId)
  )
    return undefined;
  return {
    journalBindingKey,
    updateId,
    operatorAuthorityId: disposition.operatorAuthorityId,
  };
}

function inspectRoutingGroupExpiry(
  file: TelegramUpdateJournalCodecFile,
  journalBindingKey: string,
  updateIds: readonly number[],
): TelegramRoutingInputExpiryEvidence[] | undefined {
  if (
    !Array.isArray(updateIds) ||
    !updateIds.length ||
    updateIds.length > TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES ||
    updateIds.some(
      (id, index) =>
        !isSafeNonNegativeInteger(id) ||
        (index > 0 && id <= updateIds[index - 1]!),
    )
  )
    return undefined;
  if (file.entries.some((entry) => updateIds.includes(entry.updateId)))
    return undefined;
  const expired = updateIds
    .map((id) => inspectRoutingInputExpiry(file, journalBindingKey, id))
    .filter((value) => value !== undefined);
  if (
    !expired.length ||
    expired.some(
      (value) => value.operatorAuthorityId !== expired[0]!.operatorAuthorityId,
    )
  )
    return undefined;
  // Some members may have been acknowledged earlier. Whole donor absence plus one exact expiry ends this known cohort,
  // not recipient custody; fresh Thread protection still independently gates deletion.
  return updateIds.map((updateId) => ({
    journalBindingKey,
    updateId,
    operatorAuthorityId: expired[0]!.operatorAuthorityId,
  }));
}

/** Package-private v1 capability; raw input custody does not expose it. */
export interface TelegramRoutingInputJournal {
  arm(
    input: TelegramRoutingInputAuthority & {
      publishedAtMs: number;
      chooser?: TelegramUpdateJournalRoutingChooser;
    },
  ): TelegramUpdateJournalEntry[];
  select(input: TelegramRoutingInputAuthority): {
    issued: boolean;
    entries: TelegramUpdateJournalEntry[];
  };
  expire(
    input: Omit<TelegramRoutingInputAuthority, "entries"> & {
      entry: TelegramUpdateJournalEntry;
    },
  ): TelegramRoutingInputExpiryResult;
  inspectExpiry(
    updateId: number,
  ): TelegramRoutingInputExpiryEvidence | undefined;
  inspectGroupExpiry(
    updateIds: readonly number[],
  ): TelegramRoutingInputExpiryEvidence[] | undefined;
}

/** Bounded, redacted evidence that polling stopped at the exact saved cursor; never a reset or replay grant. */
export interface TelegramUpdateJournalLowCursorStop {
  savedCursor: number;
  first: number;
  last: number;
  count: number;
}

export interface TelegramUpdateJournalLowCursorStopInput
  extends TelegramUpdateJournalLowCursorStop {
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
  recordLowCursorStop(
    input: TelegramUpdateJournalLowCursorStopInput,
  ): TelegramUpdateJournalLowCursorStop;
  /** Read-only protection evidence for this snapshot entry, never commit/execution authority. */
  inspectPendingRetention(
    entry: TelegramUpdateJournalEntry,
    scope?: "current",
  ): TelegramUpdateJournalPendingRetentionEvidence | undefined;
  readCursorSource?(): TelegramUpdateJournalFile;
  withUnifiedCursorRemoval?(references: CursorReferences, remove: () => void): void;
  assertBootstrap?(cursor: number | undefined): void;
  appendAdmitted?(
    updates: readonly TelegramUpdateJournalInput[],
    isCurrent: () => boolean,
    assertActive: () => void,
    onReleaseError: (error: unknown) => void,
    polling?: TelegramPollingAppend,
    forwarded?: true,
  ): Promise<void>;
  abandonPending(
    input: TelegramUpdateJournalPendingAbandonmentInput,
  ): TelegramUpdateJournalPendingAbandonmentResult;
  /**
   * @param isCurrent Synchronous check of caller-captured authority under append
   * admission and serialization. Only true permits admission.
   */
  appendBatch<TUpdate extends TelegramUpdateJournalInput>(
    updates: readonly TUpdate[],
    acceptedThroughUpdateId?: number,
    isCurrent?: () => boolean,
    pollingBatch?: TelegramUpdateJournalEntryDigest[],
    reopen?: { revision: number; previous: TelegramUpdateJournalEntryDigest[]; offset: undefined },
  ): TelegramUpdateJournalAppendResult;
  markQueued(
    receipt: TelegramUpdateJournalQueueReceipt,
  ): TelegramUpdateJournalQueueResult;
  markExecutionFailure(
    input: TelegramUpdateJournalFailureInput,
  ): TelegramUpdateJournalFailureResult;
  applyOperatorDisposition(
    input: TelegramUpdateJournalOperatorDispositionInput,
  ): TelegramUpdateJournalOperatorDispositionResult;
  offerAdmitted?: AdmittedHandoff<TelegramUpdateJournalQueueHandoffOfferResult>;
  acceptAdmitted?: AdmittedHandoff<TelegramUpdateJournalQueueHandoffAcceptResult>;
  offerQueuedHandoff(
    input: TelegramUpdateJournalQueueHandoffInput,
  ): TelegramUpdateJournalQueueHandoffOfferResult;
  acceptQueuedHandoff(
    input: TelegramUpdateJournalQueueHandoffInput,
  ): TelegramUpdateJournalQueueHandoffAcceptResult;
  cancelQueuedHandoff(
    input: TelegramUpdateJournalQueueHandoffInput,
  ): TelegramUpdateJournalQueueHandoffCancelResult;
  completeQueued(
    receipts: readonly TelegramUpdateJournalQueuedCompletion[],
    isCurrent?: () => boolean,
  ): TelegramUpdateJournalRemoveResult;
  /** Strict legacy/v4 whole-receipt disposal co-publishes caller-scoped ACKs; never a readiness grant. */
  completeQueuedExact(
    receipts: readonly TelegramUpdateJournalQueuedCompletion[],
    completions: readonly TelegramUpdateJournalSourceCompletion[],
  ): TelegramUpdateJournalRemoveResult;
  discardQueued(
    input: TelegramUpdateJournalQueueDiscardInput,
  ): TelegramUpdateJournalQueueDiscardResult;
  recoverDeadQueueOwner(
    input: TelegramUpdateJournalDeadQueueOwnerRecoveryInput,
  ): TelegramUpdateJournalDeadQueueOwnerRecoveryResult;
  removeCompleted(
    updateIds: readonly number[],
  ): TelegramUpdateJournalRemoveResult;
  /** Guarded completion; every supplied source must still match, and absence is a conflict, not an ACK. */
  removeCompletedExact(
    updateIds: readonly number[],
    expectedSources: readonly TelegramUpdateJournalEntryDigest[],
    completions?: readonly TelegramUpdateJournalSourceCompletion[],
    isCurrent?: () => boolean,
  ): TelegramUpdateJournalRemoveResult;
  /** Strict read-only observation; neither source absence nor a different scope is completion evidence. */
  inspectSourceCompletion(
    expected: TelegramUpdateJournalSourceCompletion,
  ): TelegramUpdateJournalSourceCompletion | undefined;
  /** Complete strict observation of a retained, unoffered v1 queue receipt; never acquires readiness. */
  inspectQueuedReceipt(
    expected: TelegramUpdateJournalQueuedCompletion,
  ): TelegramUpdateJournalQueuedReceiptEvidence | undefined;
  isQueueReceiptCurrent?: (
    receipt: Pick<
      TelegramUpdateJournalQueuedCompletion,
      "queueKind" | "receiptId" | "sourceUpdateIds"
    > & { journalBindingKey?: string },
    owner: TelegramUpdateJournalQueueOwner,
  ) => boolean;
}

export type TelegramUpdateJournalPublicationBoundary =
  "before-write" | "after-write-before-rename";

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
  getQueueProcessLiveness?: (
    owner: TelegramUpdateJournalQueueProcessIdentity,
  ) => TelegramProcessLiveness;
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
  withPairedAdmission?: <T>(
    updates: readonly TelegramJournaledUpdate[],
    publish: () => T,
  ) => { admitted: false } | { admitted: true; value: T };
  workspaceAdmission?: Pick<
    TelegramWorkspaceAdmissionLedger,
    "acquireAdmission" | "releaseAdmission"
  > & Partial<Pick<TelegramWorkspaceAdmissionLedger, "read">>;
  onPublicationBoundary?: (
    boundary: TelegramUpdateJournalPublicationBoundary,
    publicationPath: string,
  ) => void;
}

export interface TelegramInputJournalSourceReference {
  journalBindingKey: string;
  tokenSha256: string;
  updateId: number;
}

interface ReadTelegramUpdateJournalResult<
  F extends TelegramUpdateJournalCodecFile = TelegramUpdateJournalFile,
> {
  file: F;
  exists: boolean;
  serializedBytes: number;
  source?: JournalSourceAcquisition<F>;
}

interface JournalSourceAcquisition<
  F extends TelegramUpdateJournalCodecFile = TelegramUpdateJournalFile,
> {
  assertCurrent(): void;
  evidence:
    | { kind: "absent" }
    | {
        kind: "present";
        file: F;
        knownBotId?: number;
        accounting: { files: number; bytes: number; work: number };
      };
  snapshotRevision: number;
  segments: { name: string; bytes: number; work: number; botId?: number }[];
  retainedInputs?: TelegramUpdateJournalRetentionInspection["retainedInputs"];
}

export type TelegramUpdateJournalCodecSegment<
  V extends TelegramUpdateJournalCodecVersion = TelegramUpdateJournalCodecVersion,
> = Omit<TelegramUpdateJournalSegment, "version"> & { version: V };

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

function createJournalError(
  code: TelegramUpdateJournalErrorCode,
  path: string,
  detail: string,
  cause?: unknown,
): TelegramUpdateJournalError {
  return new TelegramUpdateJournalError(
    code,
    path,
    `Telegram update journal ${detail}: ${path}`,
    cause === undefined ? undefined : { cause },
  );
}

function isSafePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return isNonEmptyString(value) && value.length <= maxLength;
}

function validateBotIdentity(
  value: unknown,
  path: string,
): TelegramUpdateJournalBotIdentity {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["botId", "tokenSha256"]) ||
    !isNonEmptyString(value.tokenSha256) ||
    !/^[a-f0-9]{64}$/u.test(value.tokenSha256) ||
    (value.botId !== undefined && !isSafePositiveInteger(value.botId))
  ) {
    throw createJournalError("invalid", path, "has invalid bot identity");
  }
  return {
    ...(value.botId !== undefined ? { botId: value.botId } : {}),
    tokenSha256: value.tokenSha256,
  };
}

function validateJournaledUpdate(
  value: unknown,
  path: string,
): TelegramJournaledUpdate {
  if (!isRecord(value) || !isSafeNonNegativeInteger(value.update_id)) {
    throw createJournalError(
      "invalid",
      path,
      "contains an update without a safe integer update_id",
    );
  }
  return value as TelegramJournaledUpdate;
}

function normalizeIncomingJournaledUpdate(
  value: unknown,
  path: string,
): TelegramJournaledUpdate {
  let normalized: unknown;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error("Update is not JSON serializable.");
    }
    normalized = JSON.parse(serialized) as unknown;
  } catch (error) {
    throw createJournalError(
      "invalid",
      path,
      "received a non-JSON update",
      error,
    );
  }
  return validateJournaledUpdate(normalized, path);
}

function validateJournalQueueOwnerIdentity(
  value: unknown,
  path: string,
): TelegramUpdateJournalQueueOwnerIdentity {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "instanceId",
      "processId",
      "processBirthId",
      "sessionGeneration",
    ]) ||
    !isBoundedString(
      value.instanceId,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH,
    ) ||
    !isSafePositiveInteger(value.processId) ||
    !isBoundedString(
      value.processBirthId,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH,
    ) ||
    !isSafePositiveInteger(value.sessionGeneration)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid queue owner identity",
    );
  }
  return {
    instanceId: value.instanceId,
    processId: value.processId,
    processBirthId: value.processBirthId,
    sessionGeneration: value.sessionGeneration,
  };
}

function validateJournalQueueOwner(
  value: unknown,
  path: string,
): TelegramUpdateJournalQueueOwner {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "instanceId",
      "processId",
      "processBirthId",
      "sessionGeneration",
      "acquisitionId",
      "acquiredAtMs",
      "handoffId",
    ]) ||
    !isBoundedString(
      value.acquisitionId,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH,
    ) ||
    !isSafeNonNegativeInteger(value.acquiredAtMs) ||
    (value.handoffId !== undefined &&
      !isBoundedString(
        value.handoffId,
        TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_ID_MAX_LENGTH,
      ))
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid queue receipt acquisition",
    );
  }
  const identity = validateJournalQueueOwnerIdentity(
    {
      instanceId: value.instanceId,
      processId: value.processId,
      processBirthId: value.processBirthId,
      sessionGeneration: value.sessionGeneration,
    },
    path,
  );
  return {
    ...identity,
    acquisitionId: value.acquisitionId,
    acquiredAtMs: value.acquiredAtMs,
    ...(typeof value.handoffId === "string"
      ? { handoffId: value.handoffId }
      : {}),
  };
}

export function parseTelegramUpdateJournalQueueOwner(
  value: unknown,
): TelegramUpdateJournalQueueOwner | undefined {
  try {
    return validateJournalQueueOwner(
      value,
      "Telegram queue handoff acknowledgement",
    );
  } catch {
    return undefined;
  }
}

export function isTelegramUpdateJournalQueueOwnerProcess(
  owner: TelegramUpdateJournalQueueOwner,
  identity: TelegramUpdateJournalQueueRuntimeIdentity,
): boolean {
  return (
    owner.instanceId === identity.instanceId &&
    owner.processId === identity.processId &&
    owner.processBirthId === identity.processBirthId
  );
}

export function areTelegramUpdateJournalQueueOwnersEqual(
  left: TelegramUpdateJournalQueueOwner,
  right: TelegramUpdateJournalQueueOwner,
): boolean {
  return (
    isTelegramUpdateJournalQueueOwnerProcess(left, right) &&
    left.sessionGeneration === right.sessionGeneration &&
    left.acquisitionId === right.acquisitionId &&
    left.acquiredAtMs === right.acquiredAtMs &&
    left.handoffId === right.handoffId
  );
}

function cloneJournalQueueOwner(
  owner: TelegramUpdateJournalQueueOwner,
): TelegramUpdateJournalQueueOwner {
  return { ...owner };
}

function createTelegramUpdateQueueHandoffId(input: {
  handoffToken: string;
  queueKind: TelegramUpdateJournalQueueKind;
  receiptId: string;
  sourceUpdateIds: readonly number[];
  expectedOwner: TelegramUpdateJournalQueueOwner;
  recipientOwner: TelegramUpdateJournalQueueOwnerIdentity;
}): string {
  return `handoff-${createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        token: input.handoffToken,
        queueKind: input.queueKind,
        receiptId: input.receiptId,
        sourceUpdateIds: [...input.sourceUpdateIds].sort((a, b) => a - b),
        donorAcquisitionId: input.expectedOwner.acquisitionId,
        recipientOwner: input.recipientOwner,
      }),
    )
    .digest("hex")
    .slice(0, 32)}`;
}

function isTelegramInputHandoffId(value: unknown): value is string {
  return (
    isBoundedString(
      value,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_ID_MAX_LENGTH,
    ) && /^input-handoff-[a-f0-9]{32}$/u.test(value)
  );
}


function validateJournalHandoff(
  value: unknown,
  path: string,
  kind: "queue" | "input",
): TelegramUpdateJournalQueueHandoff {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["handoffId", "offeredAtMs", "recipientOwner"]) ||
    !isBoundedString(
      value.handoffId,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_ID_MAX_LENGTH,
    ) ||
    !isSafeNonNegativeInteger(value.offeredAtMs)
  ) {
    throw createJournalError(
      "invalid",
      path,
      `contains invalid ${kind} handoff metadata`,
    );
  }
  return {
    handoffId: value.handoffId,
    offeredAtMs: value.offeredAtMs,
    recipientOwner: validateJournalQueueOwnerIdentity(
      value.recipientOwner,
      path,
    ),
  };
}

function cloneJournalQueueHandoff(
  handoff: TelegramUpdateJournalQueueHandoff,
): TelegramUpdateJournalQueueHandoff {
  return {
    ...handoff,
    recipientOwner: { ...handoff.recipientOwner },
  };
}

function validateJournalFailure(
  value: unknown,
  path: string,
): TelegramUpdateJournalFailure {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "attemptCount",
      "failedAtMs",
      "failureClass",
      "summary",
    ]) ||
    !isSafePositiveInteger(value.attemptCount) ||
    !isSafeNonNegativeInteger(value.failedAtMs) ||
    !isBoundedString(
      value.failureClass,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_CLASS_MAX_LENGTH,
    ) ||
    !isBoundedString(
      value.summary,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_SUMMARY_MAX_LENGTH,
    )
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid execution failure metadata",
    );
  }
  return {
    attemptCount: value.attemptCount,
    failedAtMs: value.failedAtMs,
    failureClass: value.failureClass,
    summary: value.summary,
  };
}

function createTelegramUpdateTerminalFailureId(input: {
  updateId: number;
  attemptCount: number;
  failedAtMs: number;
  failureClass: string;
  terminalAtMs: number;
  terminalReason: string;
}): string {
  return `failure-${createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 32)}`;
}

function validateJournalOperatorDisposition(
  value: unknown,
  path: string,
): TelegramUpdateJournalOperatorDisposition {
  if (isRecord(value) && value.dispositionKind === "legacy-custody") {
    if (
      !hasOnlyKeys(value, [
        "dispositionKind",
        "failureId",
        "updateId",
        "action",
        "committedAtMs",
        "evidenceSha256",
        "operatorAuthorityId",
        "authorizedAtMs",
      ]) ||
      !isBoundedString(
        value.failureId,
        TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
      ) ||
      !isSafeNonNegativeInteger(value.updateId) ||
      (value.action !== "requeue-v3" && value.action !== "discard") ||
      !isSafeNonNegativeInteger(value.committedAtMs) ||
      typeof value.evidenceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(value.evidenceSha256) ||
      !isBoundedString(
        value.operatorAuthorityId,
        TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
      ) ||
      !isSafeNonNegativeInteger(value.authorizedAtMs) ||
      value.committedAtMs < value.authorizedAtMs
    )
      throw createJournalError(
        "invalid",
        path,
        "contains invalid legacy custody disposition metadata",
      );
    return {
      dispositionKind: "legacy-custody",
      failureId: value.failureId,
      updateId: value.updateId,
      action: value.action,
      committedAtMs: value.committedAtMs,
      evidenceSha256: value.evidenceSha256,
      operatorAuthorityId: value.operatorAuthorityId,
      authorizedAtMs: value.authorizedAtMs,
    };
  }
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "failureId",
      "updateId",
      "action",
      "committedAtMs",
      "attemptCount",
      "failureClass",
      "terminalAtMs",
      "terminalReason",
    ]) ||
    !isBoundedString(
      value.failureId,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
    ) ||
    !isSafeNonNegativeInteger(value.updateId) ||
    (value.action !== "retry" && value.action !== "discard") ||
    !isSafeNonNegativeInteger(value.committedAtMs) ||
    !isSafePositiveInteger(value.attemptCount) ||
    !isBoundedString(
      value.failureClass,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_CLASS_MAX_LENGTH,
    ) ||
    !isSafeNonNegativeInteger(value.terminalAtMs) ||
    value.committedAtMs < value.terminalAtMs ||
    !isBoundedString(
      value.terminalReason,
      TELEGRAM_UPDATE_JOURNAL_TERMINAL_REASON_MAX_LENGTH,
    )
  )
    throw createJournalError(
      "invalid",
      path,
      "contains invalid operator disposition metadata",
    );
  return {
    failureId: value.failureId,
    updateId: value.updateId,
    action: value.action,
    committedAtMs: value.committedAtMs,
    attemptCount: value.attemptCount,
    failureClass: value.failureClass,
    terminalAtMs: value.terminalAtMs,
    terminalReason: value.terminalReason,
  };
}

function isTelegramUnifiedInputJournalVersion(
  version: unknown,
): version is typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION {
  return version === TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
}

function journalRequiresExclusion(
  version: TelegramUpdateJournalCodecVersion,
): boolean {
  return (
    version === TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION ||
    isTelegramUnifiedInputJournalVersion(version) ||
    journalHasCustodyFields(version)
  );
}

function journalHasCustodyFields(
  version: TelegramUpdateJournalCodecVersion,
): boolean {
  return version === TELEGRAM_UPDATE_JOURNAL_CUSTODY_VERSION ||
    version === TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION;
}

// Sharing a routing codec never grants legacy admission, repair or queue mutation rights.
function supportsRoutingCustody(version: unknown): boolean {
  return isTelegramUpdateJournalLegacyFamilyVersion(version) || isTelegramUnifiedInputJournalVersion(version);
}

/** Legacy-only operations must not infer write compatibility from a shared field. */
export function isTelegramUpdateJournalLegacyFamilyVersion(
  version: unknown,
): boolean {
  return version === TELEGRAM_UPDATE_JOURNAL_VERSION;
}

function privateReplyRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return isRecord(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every(key => typeof key === "string" &&
      (required.includes(key) || optional.includes(key)) &&
      Object.getOwnPropertyDescriptor(value, key)?.enumerable === true &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value"));
}

function privateReplyString(value: unknown, units = 256, bytes = 1024): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    value.length <= units && Buffer.byteLength(value) <= bytes;
}

function privateReplyTarget(value: unknown): value is { chatId: number; threadId?: number } {
  return privateReplyRecord(value, ["chatId"], ["threadId"]) &&
    isSafePositiveInteger(value.chatId) &&
    (!Object.hasOwn(value, "threadId") || isSafePositiveInteger(value.threadId));
}

function privateReplyCapabilities(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 64 || Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value") ||
      !privateReplyString(descriptor.value, 128, 512)) return false;
  }
  return new Set(value).size === value.length;
}

function validatePrivateTextReply(value: unknown, path: string, updateId: number): TelegramJournalPrivateTextReply {
  const invalid = (): never => { throw createJournalError("invalid", path, "contains invalid private Text Input evidence"); };
  const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  if (!privateReplyRecord(value, ["source", "expectedSource", "destination"])) return invalid();
  const { source, expectedSource, destination: d } = value;
  if (!privateReplyRecord(source, ["journalBindingKey", "tokenSha256", "updateId"]) ||
    !privateReplyString(source.journalBindingKey) || !hash(source.tokenSha256) ||
    !isSafeNonNegativeInteger(source.updateId) || source.updateId !== updateId ||
    !privateReplyRecord(expectedSource, ["updateId", "sourceSha256"]) ||
    expectedSource.updateId !== updateId || !hash(expectedSource.sourceSha256) ||
    !privateReplyRecord(d, ["profile", "botIdentity", "operatorUserId", "sourceTarget", "sourceMessageId",
      "publicationTarget", "publicationMessageId", "requestNonce", "receiver"]) ||
    !privateReplyString(d.profile) || !privateReplyString(d.requestNonce) ||
    !privateReplyRecord(d.botIdentity, ["botId", "tokenSha256"]) ||
    !isSafePositiveInteger(d.botIdentity.botId) || !hash(d.botIdentity.tokenSha256) ||
    d.botIdentity.tokenSha256 !== source.tokenSha256 ||
    !isSafePositiveInteger(d.operatorUserId) || !isSafePositiveInteger(d.sourceMessageId) ||
    !isSafePositiveInteger(d.publicationMessageId) || !privateReplyTarget(d.sourceTarget) ||
    !privateReplyTarget(d.publicationTarget)) return invalid();
  const r = d.receiver;
  const strings = ["instanceId", "profileKey", "bindingKey", "registrationGeneration", "sessionId", "processBirthId"];
  if (!privateReplyRecord(r, [...strings, "sessionGeneration", "pid", "cwd", "endpoint", "protocol"], ["slot", "target"]) ||
    !strings.every(key => privateReplyString(r[key])) ||
    !isSafeNonNegativeInteger(r.sessionGeneration) || !isSafePositiveInteger(r.pid) ||
    !privateReplyString(r.cwd, 4096, 4096) || !privateReplyString(r.endpoint, 4096, 4096) ||
    (Object.hasOwn(r, "slot") && (typeof r.slot !== "string" || !/^[A-Z]$/u.test(r.slot))) ||
    (Object.hasOwn(r, "target") ? !privateReplyTarget(r.target) || !isDeepStrictEqual(r.target, d.publicationTarget)
      : d.publicationTarget.threadId !== undefined) ||
    !privateReplyRecord(r.protocol, ["protocolVersion", "runtimeBuild", "capabilities"]) ||
    !isSafePositiveInteger(r.protocol.protocolVersion) || !privateReplyString(r.protocol.runtimeBuild) ||
    !privateReplyCapabilities(r.protocol.capabilities)) return invalid();
  const cloned = structuredClone(value) as unknown as TelegramJournalPrivateTextReply;
  if (Buffer.byteLength(JSON.stringify(cloned)) > 16 * 1024) return invalid();
  return cloned;
}

/** Explicit data codec only. Existing journal stores continue refusing v5, including recovery paths. */
export function decodeTelegramTextInputSourceJournalCandidate(serialized: string, path: string): TelegramTextInputSourceJournalCandidate {
  const invalid = (): never => { throw createJournalError("invalid", path, "contains invalid original Text Input association"); };
  if (typeof serialized !== "string" || Buffer.byteLength(serialized) > TELEGRAM_UPDATE_JOURNAL_MAX_BYTES) return invalid();
  let value: unknown;
  try { value = JSON.parse(serialized); } catch { return invalid(); }
  if (!isRecord(value)) return invalid();
  if (value.version !== 5) throw createJournalError("unsupported-version", path, "requires explicit Text Input candidate version 5");
  if (!Array.isArray(value.entries) || value.entries.length > TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES) return invalid();
  const associations = value.entries.map(row => isRecord(row) && Object.hasOwn(row, "privateTextInput")
    ? { present: true, value: row.privateTextInput } : { present: false, value: undefined });
  // Reuse v4's common envelope/entry validation, never its store or execution surface.
  const base = parseJournalFile({ ...value, version: 4, entries: value.entries.map(row => {
    if (!isRecord(row)) return row;
    const { privateTextInput: _association, ...entry } = row;
    return entry;
  }) }, path, 4);
  const bindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: base.profile, botIdentity: base.botIdentity });
  const entries = base.entries.map((entry, index) => {
    if (!associations[index]!.present) return entry;
    const a = associations[index]!.value;
    if (!privateReplyRecord(a, ["source", "expectedSource", "requestNonce", "operatorUserId", "target", "receiver"]) ||
      !privateReplyRecord(a.source, ["journalBindingKey", "tokenSha256", "updateId"]) ||
      a.source.journalBindingKey !== bindingKey || a.source.tokenSha256 !== base.botIdentity.tokenSha256 || a.source.updateId !== entry.updateId ||
      !privateReplyRecord(a.expectedSource, ["updateId", "sourceSha256"]) ||
      !isDeepStrictEqual(a.expectedSource, createTelegramUpdateJournalEntryDigest(entry)) ||
      typeof a.requestNonce !== "string" || !/^[a-f0-9]{32}$/u.test(a.requestNonce) ||
      !isSafePositiveInteger(a.operatorUserId) || !privateReplyTarget(a.target) || !isSafePositiveInteger(base.botIdentity.botId) ||
      entry.state !== "pending" || entry.preApprovalExcluded !== false || entry.inputClaim || entry.inputProvenance || entry.privateTextReply ||
      entry.queueOwner || entry.queueHandoff || entry.queueReceiptId || entry.queueKind) return invalid();
    const receiver = a.receiver, message = entry.update.message;
    if (!privateReplyRecord(receiver, ["instanceId", "processId", "processBirthId", "sessionGeneration", "sessionId", "bindingKey", "deliveryGeneration"]) ||
      !["instanceId", "processBirthId", "sessionId", "bindingKey", "deliveryGeneration"].every(key => privateReplyString(receiver[key])) ||
      !isSafePositiveInteger(receiver.processId) || !isSafeNonNegativeInteger(receiver.sessionGeneration) ||
      entry.update.edited_message !== undefined || !isRecord(message) || !isRecord(message.from) || !isRecord(message.chat) ||
      message.from.is_bot !== false || message.from.id !== a.operatorUserId || !isSafePositiveInteger(message.message_id) ||
      message.chat.type !== "private" || !isDeepStrictEqual(a.target, { chatId: message.chat.id,
        ...(message.message_thread_id === undefined ? {} : { threadId: message.message_thread_id }) })) return invalid();
    if (Buffer.byteLength(JSON.stringify(a)) > 16 * 1024) return invalid();
    return { ...entry, privateTextInput: structuredClone(a) as unknown as TelegramJournalTextInputAssociation };
  });
  return { ...base, version: 5, entries };
}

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
const TEXT_SOURCE_USE_KEY = Symbol("native original Text source use");
class NativeTextSourceUse {
  #input: Readonly<TelegramTextSourceUseInput>;
  #assert: (() => void) | undefined;
  #spent = false;
  #lost = false;
  constructor(key: symbol, input: Readonly<TelegramTextSourceUseInput>, guard: () => void) {
    if (key !== TEXT_SOURCE_USE_KEY) throw new Error("Text source use is unavailable.");
    this.#input = input; this.#assert = guard; Object.freeze(this);
  }
  static read(value: NativeTextSourceUse, consume: boolean): Readonly<TelegramTextSourceUseInput> {
    if (!value.#assert || value.#spent || value.#lost) { value.#lost = true; throw new Error("Text source use is unavailable."); }
    if (consume) {
      value.#spent = true;
      try { value.#assert(); if (value.#lost) throw new Error("Text source use is unavailable."); }
      catch (error) { value.#lost = true; throw error; }
    }
    return value.#input;
  }
  static close(value: NativeTextSourceUse): boolean { value.#assert = undefined; return value.#spent && !value.#lost; }
}
const readNativeTextSourceUse = NativeTextSourceUse.read;
/** Peek is immutable data only. Consume is one spent-before-probes native source barrier, never an SDK result. */
export function readTelegramNativeTextSourceUse(value: unknown, consume = false): Readonly<TelegramTextSourceUseInput> {
  return readNativeTextSourceUse(value as NativeTextSourceUse, consume);
}
function assertPrivateTextReplyContinuity(previous: TelegramUpdateJournalEntry | undefined, entry: TelegramUpdateJournalEntry, path: string): void {
  if (previous?.privateTextReply && !isDeepStrictEqual(previous.privateTextReply, entry.privateTextReply))
    throw createJournalError("conflict", path, "changes immutable private Text Input evidence");
}

function validateJournalInputClaim(
  value: unknown,
  path: string,
  updateId: number,
): TelegramUpdateJournalInputClaim {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "phase",
      "owner",
      "recipientBindingKey",
      "handoff",
      "executionUpdate",
    ]) ||
    (value.phase !== "ready" && value.phase !== "running") ||
    !isBoundedString(
      value.recipientBindingKey,
      TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH,
    ) ||
    !value.recipientBindingKey.trim()
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid input claim metadata",
    );
  }
  const owner = validateJournalQueueOwner(value.owner, path);
  const handoff =
    value.handoff === undefined
      ? undefined
      : validateJournalHandoff(value.handoff, path, "input");
  if (
    (owner.handoffId !== undefined &&
      !isTelegramInputHandoffId(owner.handoffId)) ||
    (handoff &&
      (!isTelegramInputHandoffId(handoff.handoffId) ||
        value.phase !== "ready" ||
        isTelegramUpdateJournalQueueOwnerProcess(
          owner,
          handoff.recipientOwner,
        )))
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains conflicting input handoff metadata",
    );
  }
  const executionUpdate =
    value.executionUpdate === undefined
      ? undefined
      : validateJournaledUpdate(value.executionUpdate, path);
  if (executionUpdate && executionUpdate.update_id !== updateId) {
    throw createJournalError(
      "invalid",
      path,
      "contains an input claim/update id mismatch",
    );
  }
  return {
    phase: value.phase,
    owner,
    recipientBindingKey: value.recipientBindingKey,
    ...(handoff ? { handoff } : {}),
    ...(executionUpdate ? { executionUpdate } : {}),
  };
}

function validateJournalInputProvenance(
  value: unknown,
  path: string,
  updateId: number,
): TelegramUpdateJournalInputProvenance {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["owner", "recipientBindingKey", "executionUpdate"]) ||
    !isBoundedString(
      value.recipientBindingKey,
      TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH,
    ) ||
    !value.recipientBindingKey.trim()
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid input queue provenance",
    );
  }
  const owner = validateJournalQueueOwner(value.owner, path);
  if (
    owner.handoffId !== undefined &&
    !isTelegramInputHandoffId(owner.handoffId)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid input queue provenance",
    );
  }
  const executionUpdate =
    value.executionUpdate === undefined
      ? undefined
      : validateJournaledUpdate(value.executionUpdate, path);
  if (executionUpdate && executionUpdate.update_id !== updateId) {
    throw createJournalError(
      "invalid",
      path,
      "contains an input provenance/update id mismatch",
    );
  }
  return {
    owner,
    recipientBindingKey: value.recipientBindingKey,
    ...(executionUpdate ? { executionUpdate } : {}),
  };
}

export type TelegramUpdateJournalInputAcquisitionRefusal =
  | "invalid-input"
  | "unsupported-version"
  | "missing-source"
  | "stale-source"
  | "excluded"
  | "not-eligible"
  | "other-custody"
  | "conflict";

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

export type TelegramUpdateJournalInputAcquisitionResult =
  | {
      /** Uncommitted transition plan; caller must publish it transactionally. */
      kind: "acquired";
      entry: TelegramUpdateJournalEntry;
      claim: TelegramUpdateJournalInputClaim;
    }
  | {
      kind: "duplicate";
      entry: TelegramUpdateJournalEntry;
      claim: TelegramUpdateJournalInputClaim;
    }
  | {
      kind: "refused";
      reason: TelegramUpdateJournalInputAcquisitionRefusal;
    };

/**
 * Pure single-source acquisition transition for an upcoming journal transaction.
 * Returns a claim plan, an exact duplicate observation, or an explicit refusal;
 * it is never persistence, an ACK, or completion authority.
 */
export function transitionTelegramUpdateJournalInputAcquisition(
  input: TelegramUpdateJournalInputAcquisitionInput,
): TelegramUpdateJournalInputAcquisitionResult {
  const refuse = (
    reason: TelegramUpdateJournalInputAcquisitionRefusal,
  ): TelegramUpdateJournalInputAcquisitionResult => ({ kind: "refused", reason });
  if (
    !isRecord(input) ||
    !isRecord(input.authority) ||
    !Array.isArray(input.authority.entries) ||
    !isRecord(input.expectedSource) ||
    !isSafeNonNegativeInteger(input.expectedSource.updateId) ||
    typeof input.expectedSource.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(input.expectedSource.sourceSha256) ||
    !isSafeNonNegativeInteger(input.nowMs)
  )
    return refuse("invalid-input");
  if (!isTelegramUnifiedInputJournalVersion(input.authority.version))
    return refuse("unsupported-version");
  let ownerIdentity: TelegramUpdateJournalQueueOwnerIdentity;
  let executionUpdate: TelegramJournaledUpdate | undefined;
  try {
    ownerIdentity = validateJournalQueueOwnerIdentity(
      input.owner,
      "Telegram journal input acquisition",
    );
    if (
      !isBoundedString(
        input.recipientBindingKey,
        TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH,
      ) ||
      !input.recipientBindingKey.trim()
    )
      return refuse("invalid-input");
    if (input.executionUpdate !== undefined) {
      executionUpdate = validateJournaledUpdate(
        input.executionUpdate,
        "Telegram journal input acquisition",
      );
      if (executionUpdate.update_id !== input.expectedSource.updateId)
        return refuse("invalid-input");
    }
  } catch {
    return refuse("invalid-input");
  }
  const entry = input.authority.entries.find(
    (candidate) => candidate.updateId === input.expectedSource.updateId,
  );
  if (!entry) return refuse("missing-source");
  const { inputClaim: existingClaim, ...originalEntry } = entry;
  const observedSource = createTelegramUpdateJournalEntryDigest(originalEntry);
  if (
    observedSource.updateId !== input.expectedSource.updateId ||
    observedSource.sourceSha256 !== input.expectedSource.sourceSha256
  )
    return refuse("stale-source");
  if (entry.preApprovalExcluded !== false) return refuse("excluded");
  if (
    entry.state === "queued" ||
    entry.inputProvenance !== undefined ||
    entry.queueKind !== undefined ||
    entry.queueReceiptId !== undefined ||
    entry.queueOwner !== undefined ||
    entry.queueHandoff !== undefined
  )
    return refuse("other-custody");
  const eligible =
    entry.routingInput?.phase !== "waiting" &&
    (entry.state === "pending" ||
      (entry.state === "retry-wait" &&
        entry.nextRetryAtMs !== undefined &&
        entry.nextRetryAtMs <= input.nowMs));
  if (existingClaim) {
    if (
      existingClaim.phase !== "ready" ||
      existingClaim.handoff !== undefined ||
      existingClaim.owner.handoffId !== undefined
    )
      return refuse("other-custody");
    if (
      !isTelegramUpdateJournalQueueOwnerProcess(
        existingClaim.owner,
        ownerIdentity,
      ) ||
      existingClaim.owner.sessionGeneration !== ownerIdentity.sessionGeneration ||
      existingClaim.recipientBindingKey !== input.recipientBindingKey ||
      !isDeepStrictEqual(existingClaim.executionUpdate, executionUpdate)
    )
      return refuse("conflict");
    if (!eligible) return refuse("not-eligible");
    return {
      kind: "duplicate",
      entry: structuredClone(entry),
      claim: structuredClone(existingClaim),
    };
  }
  if (!eligible) return refuse("not-eligible");
  const claim: TelegramUpdateJournalInputClaim = {
    phase: "ready",
    owner: cloneJournalQueueOwner({
      ...ownerIdentity,
      acquisitionId: randomUUID(),
      acquiredAtMs: input.nowMs,
    }),
    recipientBindingKey: input.recipientBindingKey,
    ...(executionUpdate
      ? { executionUpdate: structuredClone(executionUpdate) }
      : {}),
  };
  let acquiredEntry: TelegramUpdateJournalEntry;
  try {
    acquiredEntry = validateJournalEntry(
      { ...structuredClone(entry), inputClaim: claim },
      "Telegram journal input acquisition",
      TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    );
  } catch {
    return refuse("invalid-input");
  }
  return {
    kind: "acquired",
    entry: acquiredEntry,
    claim: structuredClone(acquiredEntry.inputClaim!),
  };
}

export type TelegramUpdateJournalInputBeginRefusal =
  | "invalid-input"
  | "unsupported-version"
  | "missing-source"
  | "stale-source"
  | "stale-claim"
  | "handoff"
  | "excluded"
  | "waiting-chooser"
  | "already-running"
  | "other-custody"
  | "conflict";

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

export type TelegramUpdateJournalInputBeginResult =
  | {
      /** Uncommitted ready-to-running transition; caller must publish it transactionally. */
      kind: "begun";
      entry: TelegramUpdateJournalEntry;
      claim: TelegramUpdateJournalInputClaim;
      source: TelegramUpdateJournalEntryDigest;
    }
  | {
      kind: "refused";
      reason: TelegramUpdateJournalInputBeginRefusal;
    };

type TelegramUpdateJournalInputClaimRefusal =
  | "invalid-input"
  | "unsupported-version"
  | "missing-source"
  | "stale-source"
  | "stale-claim"
  | "handoff"
  | "excluded"
  | "waiting-chooser"
  | "other-custody"
  | "conflict";

type TelegramUpdateJournalInputClaimCheck =
  | {
      kind: "valid";
      entry: TelegramUpdateJournalEntry;
      observedClaim: TelegramUpdateJournalInputClaim;
      observedSource: TelegramUpdateJournalEntryDigest;
      expectedClaim: TelegramUpdateJournalInputClaim;
    }
  | { kind: "refused"; reason: TelegramUpdateJournalInputClaimRefusal };

/**
 * Shared exact-claim validation for begin and completion. Callers apply their
 * own expected-phase and post-claim policies after the common refusal prefix.
 */
function checkTelegramUpdateJournalInputClaim(
  input:
    | TelegramUpdateJournalInputBeginInput
    | TelegramUpdateJournalInputCompletionInput,
  label: string,
  expectedClaimPhase: "running" | undefined,
): TelegramUpdateJournalInputClaimCheck {
  const refuse = (
    reason: TelegramUpdateJournalInputClaimRefusal,
  ): TelegramUpdateJournalInputClaimCheck => ({ kind: "refused", reason });
  if (
    !isRecord(input) ||
    !isRecord(input.authority) ||
    !Array.isArray(input.authority.entries) ||
    !isRecord(input.expectedSource) ||
    !isSafeNonNegativeInteger(input.expectedSource.updateId) ||
    typeof input.expectedSource.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(input.expectedSource.sourceSha256)
  )
    return refuse("invalid-input");
  if (!isTelegramUnifiedInputJournalVersion(input.authority.version))
    return refuse("unsupported-version");
  let ownerIdentity: TelegramUpdateJournalQueueOwnerIdentity;
  let recipientBindingKey: string;
  let expectedClaim: TelegramUpdateJournalInputClaim;
  let executionUpdate: TelegramJournaledUpdate | undefined;
  try {
    ownerIdentity = validateJournalQueueOwnerIdentity(input.owner, label);
    if (
      !isBoundedString(
        input.recipientBindingKey,
        TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH,
      ) ||
      !input.recipientBindingKey.trim()
    )
      return refuse("invalid-input");
    recipientBindingKey = input.recipientBindingKey;
    expectedClaim = validateJournalInputClaim(
      input.expectedClaim,
      label,
      input.expectedSource.updateId,
    );
    if (input.executionUpdate !== undefined) {
      executionUpdate = validateJournaledUpdate(
        input.executionUpdate,
        label,
      );
      if (executionUpdate.update_id !== input.expectedSource.updateId)
        return refuse("invalid-input");
    }
  } catch {
    return refuse("invalid-input");
  }
  if (
    expectedClaim.handoff !== undefined ||
    expectedClaim.owner.handoffId !== undefined
  )
    return refuse("handoff");
  if (
    expectedClaimPhase !== undefined &&
    expectedClaim.phase !== expectedClaimPhase
  )
    return refuse("stale-claim");
  if (
    !isTelegramUpdateJournalQueueOwnerProcess(
      expectedClaim.owner,
      ownerIdentity,
    ) ||
    expectedClaim.owner.sessionGeneration !== ownerIdentity.sessionGeneration
  )
    return refuse("conflict");
  if (
    expectedClaim.recipientBindingKey !== recipientBindingKey ||
    !isDeepStrictEqual(expectedClaim.executionUpdate, executionUpdate)
  )
    return refuse("conflict");
  const entry = input.authority.entries.find(
    (candidate) => candidate.updateId === input.expectedSource.updateId,
  );
  if (!entry) return refuse("missing-source");
  if (entry.preApprovalExcluded !== false) return refuse("excluded");
  if (entry.routingInput?.phase === "waiting")
    return refuse("waiting-chooser");
  if (
    entry.inputClaim?.handoff !== undefined ||
    entry.inputClaim?.owner.handoffId !== undefined ||
    entry.inputProvenance?.owner.handoffId !== undefined ||
    entry.queueHandoff !== undefined ||
    entry.queueOwner?.handoffId !== undefined
  )
    return refuse("handoff");
  if (
    entry.inputProvenance !== undefined ||
    entry.queueKind !== undefined ||
    entry.queueReceiptId !== undefined ||
    entry.queueOwner !== undefined ||
    entry.state === "queued"
  )
    return refuse("other-custody");
  const observedSource = createTelegramUpdateJournalInputSourceDigest(entry);
  if (
    observedSource.updateId !== input.expectedSource.updateId ||
    observedSource.sourceSha256 !== input.expectedSource.sourceSha256
  )
    return refuse("stale-source");
  if (!entry.inputClaim) return refuse("stale-claim");
  return {
    kind: "valid",
    entry,
    observedClaim: entry.inputClaim,
    observedSource,
    expectedClaim,
  };
}

/**
 * Pure ready-to-running CAS for one exact acquired input. A due retry-wait
 * acquisition normalizes to pending without retry-only metadata; repeated
 * begin of an existing running claim is refused rather than re-granted.
 */
export function transitionTelegramUpdateJournalInputBegin(
  input: TelegramUpdateJournalInputBeginInput,
): TelegramUpdateJournalInputBeginResult {
  const refuse = (
    reason: TelegramUpdateJournalInputBeginRefusal,
  ): TelegramUpdateJournalInputBeginResult => ({ kind: "refused", reason });
  const label = "Telegram journal input begin";
  const checked = checkTelegramUpdateJournalInputClaim(input, label, undefined);
  if (checked.kind === "refused") return refuse(checked.reason);
  const { entry, observedClaim, observedSource, expectedClaim } = checked;
  const expectedRunningClaim = { ...expectedClaim, phase: "running" as const };
  if (observedClaim.phase === "running") {
    if (isDeepStrictEqual(observedClaim, expectedRunningClaim))
      return refuse("already-running");
    return refuse("stale-claim");
  }
  if (expectedClaim.phase !== "ready") return refuse("stale-claim");
  if (!isDeepStrictEqual(observedClaim, expectedClaim))
    return refuse("stale-claim");
  if (entry.state !== "pending" && entry.state !== "retry-wait")
    return refuse("other-custody");
  const clonedEntry = structuredClone(entry);
  const runningClaim: TelegramUpdateJournalInputClaim = {
    ...structuredClone(clonedEntry.inputClaim!),
    phase: "running",
  };
  const {
    failure: _failure,
    nextRetryAtMs: _nextRetryAtMs,
    terminalAtMs: _terminalAtMs,
    terminalReason: _terminalReason,
    terminalFailureId: _terminalFailureId,
    inputClaim: _inputClaim,
    ...sourceEntry
  } = clonedEntry;
  const candidate: TelegramUpdateJournalEntry = {
    ...sourceEntry,
    state: "pending",
    inputClaim: runningClaim,
  };
  let normalized: TelegramUpdateJournalEntry;
  try {
    const parsed = parseJournalFile(
      {
        ...input.authority,
        entries: input.authority.entries.map((item) =>
          item.updateId === candidate.updateId ? candidate : item,
        ),
      },
      label,
      TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    );
    const entryResult = parsed.entries.find(
      (item) => item.updateId === candidate.updateId,
    );
    if (!entryResult) return refuse("invalid-input");
    normalized = entryResult;
  } catch {
    return refuse("invalid-input");
  }
  const source = createTelegramUpdateJournalInputSourceDigest(normalized);
  if (
    source.updateId !== observedSource.updateId ||
    source.sourceSha256 !== observedSource.sourceSha256
  )
    return refuse("stale-source");
  return {
    kind: "begun",
    entry: structuredClone(normalized),
    claim: structuredClone(normalized.inputClaim!),
    source,
  };
}

export type TelegramUpdateJournalInputCompletionRefusal =
  | "invalid-input"
  | "unsupported-version"
  | "missing-source"
  | "stale-source"
  | "stale-claim"
  | "handoff"
  | "excluded"
  | "waiting-chooser"
  | "other-custody"
  | "conflict";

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

export type TelegramUpdateJournalInputCompletionResult =
  | {
      /** Uncommitted removal plan; caller must publish it transactionally. */
      kind: "completed";
      entry: TelegramUpdateJournalEntry;
      source: TelegramUpdateJournalEntryDigest;
    }
  | {
      kind: "refused";
      reason: TelegramUpdateJournalInputCompletionRefusal;
    };

/**
 * Pure completion transition for one exact running raw acquisition. It removes
 * only that source and preserves all unrelated custody, cursor and receipt state.
 * Source absence never becomes a completion acknowledgement.
 */
export function transitionTelegramUpdateJournalInputCompletion(
  input: TelegramUpdateJournalInputCompletionInput,
): TelegramUpdateJournalInputCompletionResult {
  const refuse = (
    reason: TelegramUpdateJournalInputCompletionRefusal,
  ): TelegramUpdateJournalInputCompletionResult => ({ kind: "refused", reason });
  const checked = checkTelegramUpdateJournalInputClaim(
    input,
    "Telegram journal input completion",
    "running",
  );
  if (checked.kind === "refused") return refuse(checked.reason);
  const { entry, observedClaim, observedSource, expectedClaim } = checked;
  if (observedClaim.phase !== "running") return refuse("stale-claim");
  if (!isDeepStrictEqual(observedClaim, expectedClaim))
    return refuse("stale-claim");
  if (entry.state !== "pending" && entry.state !== "retry-wait") return refuse("other-custody");
  return {
    kind: "completed",
    entry: structuredClone(entry),
    source: observedSource,
  };
}

export type TelegramUpdateJournalInputQueueGroupRefusal =
  | "invalid-input"
  | "unsupported-version"
  | "missing-source"
  | "stale-source"
  | "stale-claim"
  | "mixed-phase"
  | "handoff"
  | "excluded"
  | "waiting-chooser"
  | "other-custody"
  | "conflict";

export interface TelegramUpdateJournalInputQueueGroupSource {
  expectedSource: TelegramUpdateJournalEntryDigest;
  expectedClaim: TelegramUpdateJournalInputClaim;
}

export interface TelegramUpdateJournalInputQueueGroupInput
  extends TelegramUpdateJournalQueueReceipt {
  /** Strict-decoded unified candidate authority; never re-read, repaired, or mutated. */
  authority: TelegramUnifiedInputJournalCandidate;
  /** One exact expected running claim/digest for every receipt source. */
  sources: readonly TelegramUpdateJournalInputQueueGroupSource[];
  recipientBindingKey: string;
  nowMs: number;
}

export type TelegramUpdateJournalInputQueueGroupResult =
  | {
      /** Uncommitted whole-receipt plan; caller must publish it transactionally. */
      kind: "queued";
      entries: TelegramUpdateJournalEntry[];
      queueOwner: TelegramUpdateJournalQueueOwner;
    }
  | {
      kind: "duplicate";
      entries: TelegramUpdateJournalEntry[];
      queueOwner: TelegramUpdateJournalQueueOwner;
    }
  | {
      kind: "refused";
      reason: TelegramUpdateJournalInputQueueGroupRefusal;
    };

/** Exact pre-claim pending source identity shared by begin and queue group members. */
function getTelegramUpdateJournalInputSourceProjection(
  entry: TelegramUpdateJournalEntry,
): TelegramUpdateJournalEntry {
  const {
    inputClaim: _inputClaim,
    inputProvenance: _inputProvenance,
    queueKind: _queueKind,
    queueReceiptId: _queueReceiptId,
    queueOwner: _queueOwner,
    queueHandoff: _queueHandoff,
    failure: _failure,
    nextRetryAtMs: _nextRetryAtMs,
    terminalAtMs: _terminalAtMs,
    terminalReason: _terminalReason,
    terminalFailureId: _terminalFailureId,
    ...source
  } = entry;
  return { ...source, state: "pending" };
}

/**
 * Exported canonical pending source digest consumed by begin and queue-group
 * transitions. Retry-only and custody metadata are intentionally excluded.
 */
export function createTelegramUpdateJournalInputSourceDigest(
  entry: TelegramUpdateJournalEntry,
): TelegramUpdateJournalEntryDigest {
  return createTelegramUpdateJournalEntryDigest(
    getTelegramUpdateJournalInputSourceProjection(entry),
  );
}

export const TELEGRAM_FOLLOWER_ALBUM_FIELD = "pi_telegram_album_message_ids";

// A companion may complete a member independently. Surviving claims still carry
// the original destination membership; absence never shrinks the packet.
function hasCompleteInputAlbum(claims: readonly TelegramUpdateJournalInputClaim[]): boolean {
  const messages = claims.map(claim => claim.executionUpdate?.message);
  if (!messages.some(message => isRecord(message) && TELEGRAM_FOLLOWER_ALBUM_FIELD in message)) return true;
  const first = messages[0];
  if (messages.length < 2 || messages.length > 10 || !isRecord(first) || !isRecord(first.chat) ||
      first.chat.type !== "private" || !Number.isSafeInteger(first.chat.id) || !Number.isSafeInteger(first.message_thread_id) ||
      typeof first.media_group_id !== "string" || !first.media_group_id.trim()) return false;
  const chatId = first.chat.id, owner = claims[0]!.owner;
  const ids = messages.map(message => isRecord(message) ? message.message_id : undefined);
  return messages.every((message, index) => isRecord(message) && isRecord(message.chat) &&
    message.chat.type === "private" && message.chat.id === chatId && message.message_thread_id === first.message_thread_id &&
    message.media_group_id === first.media_group_id && isDeepStrictEqual(message[TELEGRAM_FOLLOWER_ALBUM_FIELD], ids) &&
    Number.isSafeInteger(ids[index]) && Number(ids[index]) > Number(index ? ids[index - 1] : 0) &&
    isTelegramUpdateJournalQueueOwnerProcess(claims[index]!.owner, owner) && claims[index]!.owner.sessionGeneration === owner.sessionGeneration);
}

/**
 * Pure whole-group running-input to queued-receipt transition plan for an upcoming
 * journal transaction. Every source must already own one exact running claim; the
 * group receives one shared queue owner and preserves per-source immutable provenance.
 * It is never persistence, settlement, an ACK, or completion authority.
 */
export function transitionTelegramUpdateJournalInputQueueGroup(
  input: TelegramUpdateJournalInputQueueGroupInput,
): TelegramUpdateJournalInputQueueGroupResult {
  const refuse = (
    reason: TelegramUpdateJournalInputQueueGroupRefusal,
  ): TelegramUpdateJournalInputQueueGroupResult => ({ kind: "refused", reason });
  if (
    !isRecord(input) ||
    !isRecord(input.authority) ||
    !Array.isArray(input.authority.entries) ||
    (input.queueKind !== "prompt" && input.queueKind !== "control") ||
    !isNonEmptyString(input.receiptId) ||
    !Array.isArray(input.sourceUpdateIds) ||
    input.sourceUpdateIds.length === 0 ||
    input.sourceUpdateIds.length > TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES ||
    !Array.isArray(input.sources) ||
    input.sources.length !== input.sourceUpdateIds.length ||
    !isSafeNonNegativeInteger(input.nowMs)
  )
    return refuse("invalid-input");
  if (!isTelegramUnifiedInputJournalVersion(input.authority.version))
    return refuse("unsupported-version");
  const label = "Telegram journal input queue group";
  let ownerIdentity: TelegramUpdateJournalQueueOwnerIdentity;
  let recipientBindingKey: string;
  try {
    ownerIdentity = validateJournalQueueOwnerIdentity(input.owner, label);
    if (
      !isBoundedString(
        input.recipientBindingKey,
        TELEGRAM_UPDATE_JOURNAL_INPUT_BINDING_MAX_LENGTH,
      ) ||
      !input.recipientBindingKey.trim()
    )
      return refuse("invalid-input");
    recipientBindingKey = input.recipientBindingKey;
  } catch {
    return refuse("invalid-input");
  }
  const requestedIds = new Set<number>();
  for (const updateId of input.sourceUpdateIds) {
    if (!isSafeNonNegativeInteger(updateId) || requestedIds.has(updateId))
      return refuse("invalid-input");
    requestedIds.add(updateId);
  }
  const expectedById = new Map<
    number,
    {
      expectedSource: TelegramUpdateJournalEntryDigest;
      expectedClaim: TelegramUpdateJournalInputClaim;
    }
  >();
  const acquisitions = new Set<string>();
  for (const source of input.sources) {
    if (
      !isRecord(source) ||
      !hasOnlyKeys(source, ["expectedSource", "expectedClaim"]) ||
      !isRecord(source.expectedSource) ||
      !hasOnlyKeys(source.expectedSource, ["updateId", "sourceSha256"]) ||
      !isSafeNonNegativeInteger(source.expectedSource.updateId) ||
      typeof source.expectedSource.sourceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(source.expectedSource.sourceSha256) ||
      !requestedIds.has(source.expectedSource.updateId) ||
      expectedById.has(source.expectedSource.updateId)
    )
      return refuse("invalid-input");
    let expectedClaim: TelegramUpdateJournalInputClaim;
    try {
      expectedClaim = validateJournalInputClaim(
        source.expectedClaim,
        label,
        source.expectedSource.updateId,
      );
    } catch {
      return refuse("invalid-input");
    }
    if (expectedClaim.phase !== "running") return refuse("mixed-phase");
    if (
      expectedClaim.handoff !== undefined ||
      expectedClaim.owner.handoffId !== undefined
    )
      return refuse("handoff");
    if (expectedClaim.recipientBindingKey !== recipientBindingKey)
      return refuse("conflict");
    if (
      !isTelegramUpdateJournalQueueOwnerProcess(expectedClaim.owner, ownerIdentity) ||
      expectedClaim.owner.sessionGeneration !== ownerIdentity.sessionGeneration
    )
      return refuse("conflict");
    if (acquisitions.has(expectedClaim.owner.acquisitionId))
      return refuse("conflict");
    acquisitions.add(expectedClaim.owner.acquisitionId);
    expectedById.set(source.expectedSource.updateId, {
      expectedSource: {
        updateId: source.expectedSource.updateId,
        sourceSha256: source.expectedSource.sourceSha256,
      },
      expectedClaim: structuredClone(expectedClaim),
    });
  }
  if (expectedById.size !== requestedIds.size) return refuse("invalid-input");
  if (!hasCompleteInputAlbum(input.sourceUpdateIds.map(id => expectedById.get(id)!.expectedClaim)))
    return refuse("conflict");
  const entriesById = new Map(
    input.authority.entries.map((entry) => [entry.updateId, entry]),
  );
  for (const updateId of requestedIds)
    if (!entriesById.has(updateId)) return refuse("missing-source");
  for (const entry of input.authority.entries)
    if (entry.queueReceiptId === input.receiptId && !requestedIds.has(entry.updateId))
      return refuse("conflict");
  const modes = new Set<"running" | "queued">();
  for (const updateId of requestedIds) {
    const entry = entriesById.get(updateId)!;
    if (entry.preApprovalExcluded !== false) return refuse("excluded");
    if (entry.routingInput?.phase === "waiting")
      return refuse("waiting-chooser");
    if (
      entry.inputClaim?.handoff !== undefined ||
      entry.inputClaim?.owner.handoffId !== undefined ||
      entry.inputProvenance?.owner.handoffId !== undefined ||
      entry.queueHandoff !== undefined ||
      entry.queueOwner?.handoffId !== undefined
    )
      return refuse("handoff");
    const observedSource =
      createTelegramUpdateJournalInputSourceDigest(entry);
    const expected = expectedById.get(updateId)!;
    if (
      observedSource.updateId !== expected.expectedSource.updateId ||
      observedSource.sourceSha256 !== expected.expectedSource.sourceSha256
    )
      return refuse("stale-source");
    if (entry.inputClaim && entry.inputProvenance)
      return refuse("other-custody");
    if ((entry.state === "pending" || entry.state === "retry-wait") && entry.inputClaim) {
      if (entry.inputClaim.phase !== "running") return refuse("mixed-phase");
      if (
        entry.inputProvenance !== undefined ||
        entry.queueKind !== undefined ||
        entry.queueReceiptId !== undefined ||
        entry.queueOwner !== undefined ||
        entry.queueHandoff !== undefined
      )
        return refuse("other-custody");
      if (!isDeepStrictEqual(entry.inputClaim, expected.expectedClaim))
        return refuse("stale-claim");
      modes.add("running");
    } else if (entry.state === "queued") {
      if (
        entry.inputClaim !== undefined ||
        !entry.queueOwner ||
        !entry.queueKind ||
        !entry.queueReceiptId
      )
        return refuse("other-custody");
      if (
        entry.queueReceiptId !== input.receiptId ||
        entry.queueKind !== input.queueKind
      )
        return refuse("conflict");
      if (!entry.inputProvenance) return refuse("other-custody");
      const expectedProvenance: TelegramUpdateJournalInputProvenance = {
        owner: cloneJournalQueueOwner(expected.expectedClaim.owner),
        recipientBindingKey: expected.expectedClaim.recipientBindingKey,
        ...(expected.expectedClaim.executionUpdate
          ? { executionUpdate: structuredClone(expected.expectedClaim.executionUpdate) }
          : {}),
      };
      if (!isDeepStrictEqual(entry.inputProvenance, expectedProvenance))
        return refuse("stale-claim");
      modes.add("queued");
    } else if (entry.state === "pending") {
      return refuse("stale-claim");
    } else {
      return refuse(
        entry.inputClaim && entry.inputClaim.phase !== "running"
          ? "mixed-phase"
          : "other-custody",
      );
    }
  }
  if (modes.size !== 1) return refuse("mixed-phase");
  const decodeGroupEntries = (
    entries: readonly TelegramUpdateJournalEntry[],
  ): TelegramUpdateJournalEntry[] | undefined => {
    try {
      const parsed = parseJournalFile(
        { ...input.authority, entries },
        label,
        TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
      ).entries.filter((entry) => requestedIds.has(entry.updateId));
      return structuredClone(parsed);
    } catch {
      return undefined;
    }
  };
  if (modes.has("queued")) {
    const first = entriesById.get([...requestedIds][0]!)!;
    const queueOwner = first.queueOwner!;
    for (const updateId of requestedIds) {
      const entry = entriesById.get(updateId)!;
      if (
        !entry.queueOwner ||
        !areTelegramUpdateJournalQueueOwnersEqual(entry.queueOwner, queueOwner)
      )
        return refuse("conflict");
      if (queueOwner.handoffId !== undefined) return refuse("handoff");
      if (
        !isTelegramUpdateJournalQueueOwnerProcess(queueOwner, ownerIdentity) ||
        queueOwner.sessionGeneration !== ownerIdentity.sessionGeneration
      )
        return refuse("conflict");
    }
    const entries = decodeGroupEntries(input.authority.entries);
    if (!entries) return refuse("invalid-input");
    return {
      kind: "duplicate",
      entries,
      queueOwner: cloneJournalQueueOwner(queueOwner),
    };
  }
  let queueOwner: TelegramUpdateJournalQueueOwner;
  try {
    queueOwner = validateJournalQueueOwner(
      {
        ...ownerIdentity,
        acquisitionId: randomUUID(),
        acquiredAtMs: input.nowMs,
      },
      label,
    );
  } catch {
    return refuse("invalid-input");
  }
  const outputByUpdateId = new Map<number, TelegramUpdateJournalEntry>();
  for (const updateId of requestedIds) {
    const entry = entriesById.get(updateId)!;
    const expected = expectedById.get(updateId)!;
    const {
      inputClaim: _inputClaim,
      inputProvenance: _inputProvenance,
      queueHandoff: _queueHandoff,
      failure: _failure,
      nextRetryAtMs: _nextRetryAtMs,
      ...originalEntry
    } = entry;
    outputByUpdateId.set(updateId, {
      ...originalEntry,
      state: "queued",
      queueKind: input.queueKind,
      queueReceiptId: input.receiptId,
      queueOwner: cloneJournalQueueOwner(queueOwner),
      inputProvenance: {
        owner: cloneJournalQueueOwner(expected.expectedClaim.owner),
        recipientBindingKey,
        ...(expected.expectedClaim.executionUpdate
          ? { executionUpdate: structuredClone(expected.expectedClaim.executionUpdate) }
          : {}),
      },
    });
  }
  const entries = decodeGroupEntries(
    input.authority.entries.map(
      (entry) => outputByUpdateId.get(entry.updateId) ?? entry,
    ),
  );
  if (!entries) return refuse("invalid-input");
  return {
    kind: "queued",
    entries,
    queueOwner: cloneJournalQueueOwner(queueOwner),
  };
}

function validateJournalEntry(
  value: unknown,
  path: string,
  version: TelegramUpdateJournalCodecVersion,
): TelegramUpdateJournalEntry {
  if (
    journalRequiresExclusion(version) &&
    (!isRecord(value) ||
      typeof value.preApprovalExcluded !== "boolean" ||
      (value.preApprovalExcluded && value.state === "queued"))
  ) {
    throw createJournalError(
      "pairing-evidence",
      path,
      "contains missing, malformed, or queued exclusion evidence",
    );
  }
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "updateId",
      "update",
      "admittedAtMs",
      ...(isTelegramUpdateJournalLegacyFamilyVersion(version) ||
        isTelegramUnifiedInputJournalVersion(version)
        ? ["routingInput"]
        : []),
      "state",
      "queueKind",
      "queueReceiptId",
      "queueOwner",
      "queueHandoff",
      "failure",
      "nextRetryAtMs",
      "terminalAtMs",
      "terminalReason",
      "terminalFailureId",
      ...(journalRequiresExclusion(version) ? ["preApprovalExcluded"] : []),
      ...(journalHasCustodyFields(version) ||
        isTelegramUnifiedInputJournalVersion(version)
        ? ["inputClaim", "inputProvenance"]
        : []),
      ...(version === TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION ? ["privateTextReply"] : []),
    ]) ||
    !isSafeNonNegativeInteger(value.updateId) ||
    !isSafeNonNegativeInteger(value.admittedAtMs) ||
    (value.state !== "pending" &&
      value.state !== "retry-wait" &&
      value.state !== "queued" &&
      value.state !== "failed")
  ) {
    throw createJournalError("invalid", path, "contains an invalid entry");
  }
  const update = validateJournaledUpdate(value.update, path);
  if (update.update_id !== value.updateId) {
    throw createJournalError(
      "invalid",
      path,
      "contains an entry/update id mismatch",
    );
  }
  let routingInput: TelegramUpdateJournalRoutingInput | undefined;
  if (value.routingInput !== undefined) {
    const routing = value.routingInput;
    if (
      !isRecord(routing) ||
      !hasOnlyKeys(routing, [
        "operatorUserId",
        "publishedAtMs",
        "expiresAtMs",
        "phase",
        "chooser",
      ]) ||
      (routing.chooser !== undefined &&
        !isTelegramUpdateJournalRoutingChooser(routing.chooser)) ||
      !isSafePositiveInteger(routing.operatorUserId) ||
      !isSafeNonNegativeInteger(routing.publishedAtMs) ||
      routing.publishedAtMs < value.admittedAtMs ||
      !isSafeNonNegativeInteger(routing.expiresAtMs) ||
      routing.expiresAtMs !==
        routing.publishedAtMs + TELEGRAM_ROUTING_INPUT_TTL_MS ||
      (routing.phase !== "waiting" && routing.phase !== "selected") ||
      (routing.phase === "waiting" && value.state === "queued")
    ) {
      throw createJournalError(
        "invalid",
        path,
        "contains invalid routing input lifetime",
      );
    }
    routingInput = {
      operatorUserId: routing.operatorUserId,
      publishedAtMs: routing.publishedAtMs,
      expiresAtMs: routing.expiresAtMs,
      phase: routing.phase,
      ...(routing.chooser !== undefined
        ? {
            chooser: structuredClone(routing.chooser as TelegramUpdateJournalRoutingChooser),
          }
        : {}),
    };
  }
  const queueKind = value.queueKind;
  const queueReceiptId = value.queueReceiptId;
  const hasQueueMetadata =
    queueKind !== undefined ||
    queueReceiptId !== undefined ||
    value.queueOwner !== undefined ||
    value.queueHandoff !== undefined;
  const hasFailureMetadata =
    value.failure !== undefined ||
    value.nextRetryAtMs !== undefined ||
    value.terminalAtMs !== undefined ||
    value.terminalReason !== undefined ||
    value.terminalFailureId !== undefined;
  if (value.state === "pending" && (hasQueueMetadata || hasFailureMetadata)) {
    throw createJournalError(
      "invalid",
      path,
      "contains metadata on a pending entry",
    );
  }
  if (
    value.state === "queued" &&
    ((queueKind !== "prompt" && queueKind !== "control") ||
      !isNonEmptyString(queueReceiptId) ||
      value.queueOwner === undefined ||
      hasFailureMetadata)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid queued entry metadata",
    );
  }
  const queueOwner =
    value.state === "queued" && value.queueOwner !== undefined
      ? validateJournalQueueOwner(value.queueOwner, path)
      : undefined;
  const queueHandoff =
    value.state === "queued" && value.queueHandoff !== undefined
      ? validateJournalHandoff(value.queueHandoff, path, "queue")
      : undefined;
  if (queueHandoff && !queueOwner) {
    throw createJournalError(
      "invalid",
      path,
      "contains a queue handoff without donor authority",
    );
  }
  if (
    value.preApprovalExcluded === true &&
    (value.inputClaim !== undefined || value.inputProvenance !== undefined || value.privateTextReply !== undefined)
  ) {
    throw createJournalError(
      "pairing-evidence",
      path,
      "contains claimed exclusion evidence",
    );
  }
  const privateTextReply = value.privateTextReply === undefined
    ? undefined : validatePrivateTextReply(value.privateTextReply, path, value.updateId);
  const inputClaim =
    value.inputClaim === undefined
      ? undefined
      : validateJournalInputClaim(value.inputClaim, path, value.updateId);
  const inputProvenance =
    value.inputProvenance === undefined
      ? undefined
      : validateJournalInputProvenance(
          value.inputProvenance,
          path,
          value.updateId,
        );
  if (
    (inputClaim &&
      (value.state === "queued" ||
        (inputClaim.phase === "running" && value.state !== "pending" &&
          !(isTelegramUnifiedInputJournalVersion(version) && value.state === "retry-wait")) ||
        (isTelegramUnifiedInputJournalVersion(version) &&
          value.state !== "pending" && value.state !== "retry-wait"))) ||
    (inputProvenance && (value.state !== "queued" || inputClaim)) ||
    (isTelegramUnifiedInputJournalVersion(version) &&
      inputClaim && hasQueueMetadata)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains conflicting input claim state",
    );
  }
  let failure: TelegramUpdateJournalFailure | undefined;
  if (value.state === "retry-wait" || value.state === "failed") {
    if (hasQueueMetadata) {
      throw createJournalError(
        "invalid",
        path,
        "contains queue metadata on a failed execution entry",
      );
    }
    failure = validateJournalFailure(value.failure, path);
  }
  if (
    value.state === "retry-wait" &&
    (!isSafeNonNegativeInteger(value.nextRetryAtMs) ||
      value.nextRetryAtMs < failure!.failedAtMs ||
      value.terminalAtMs !== undefined ||
      value.terminalReason !== undefined ||
      value.terminalFailureId !== undefined)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid retry-wait metadata",
    );
  }
  if (
    value.state === "failed" &&
    (!isSafeNonNegativeInteger(value.terminalAtMs) ||
      value.terminalAtMs < failure!.failedAtMs ||
      !isBoundedString(
        value.terminalReason,
        TELEGRAM_UPDATE_JOURNAL_TERMINAL_REASON_MAX_LENGTH,
      ) ||
      (value.terminalFailureId !== undefined &&
        !isBoundedString(
          value.terminalFailureId,
          TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
        )) ||
      value.nextRetryAtMs !== undefined)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "contains invalid terminal failure metadata",
    );
  }
  return {
    updateId: value.updateId,
    update,
    ...(journalRequiresExclusion(version)
      ? { preApprovalExcluded: value.preApprovalExcluded as boolean }
      : {}),
    ...(inputClaim ? { inputClaim } : {}),
    ...(inputProvenance ? { inputProvenance } : {}),
    ...(privateTextReply ? { privateTextReply } : {}),
    admittedAtMs: value.admittedAtMs,
    ...(routingInput ? { routingInput } : {}),
    state: value.state,
    ...(queueKind === "prompt" || queueKind === "control" ? { queueKind } : {}),
    ...(isNonEmptyString(queueReceiptId) ? { queueReceiptId } : {}),
    ...(queueOwner ? { queueOwner } : {}),
    ...(queueHandoff ? { queueHandoff } : {}),
    ...(failure ? { failure } : {}),
    ...(isSafeNonNegativeInteger(value.nextRetryAtMs)
      ? { nextRetryAtMs: value.nextRetryAtMs }
      : {}),
    ...(isSafeNonNegativeInteger(value.terminalAtMs)
      ? { terminalAtMs: value.terminalAtMs }
      : {}),
    ...(isNonEmptyString(value.terminalReason)
      ? { terminalReason: value.terminalReason }
      : {}),
    ...(value.state === "failed"
      ? {
          terminalFailureId: isBoundedString(
            value.terminalFailureId,
            TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
          )
            ? value.terminalFailureId
            : createTelegramUpdateTerminalFailureId({
                updateId: value.updateId,
                attemptCount: failure!.attemptCount,
                failedAtMs: failure!.failedAtMs,
                failureClass: failure!.failureClass,
                terminalAtMs: value.terminalAtMs as number,
                terminalReason: value.terminalReason as string,
              }),
        }
      : {}),
  };
}

function assertSupportedJournalVersion(
  value: unknown,
  path: string,
  version: TelegramUpdateJournalCodecVersion = TELEGRAM_UPDATE_JOURNAL_VERSION,
): void {
  if (
    isRecord(value) &&
    value.version !== version &&
    (Number.isSafeInteger(value.version) || typeof value.version === "string")
  ) {
    throw createJournalError(
      "unsupported-version",
      path,
      `uses unsupported version ${String(value.version)}`,
    );
  }
}

function validateJournalSourceCompletion(
  value: unknown,
  path: string,
): TelegramUpdateJournalSourceCompletion {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["updateId", "sourceSha256", "completionSha256"]) ||
    !isSafeNonNegativeInteger(value.updateId) ||
    typeof value.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.sourceSha256) ||
    typeof value.completionSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.completionSha256)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "has invalid source completion evidence",
    );
  }
  return {
    updateId: value.updateId,
    sourceSha256: value.sourceSha256,
    completionSha256: value.completionSha256,
  };
}

function validateJournalSourceCompletions(
  value: unknown,
  path: string,
  version: TelegramUpdateJournalCodecVersion,
  allowEmpty = false,
): TelegramUpdateJournalSourceCompletion[] {
  if (
    (!isTelegramUpdateJournalLegacyFamilyVersion(version) &&
      version !== TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION &&
      !isTelegramUnifiedInputJournalVersion(version)) ||
    !Array.isArray(value) ||
    (!allowEmpty && !value.length)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "has invalid source completion collection",
    );
  }
  const completions = value.map((item) =>
    validateJournalSourceCompletion(item, path),
  );
  const scopes = new Set<string>();
  for (let index = 0; index < completions.length; index++) {
    const completion = completions[index]!;
    if (
      (index > 0 && completions[index - 1]!.updateId >= completion.updateId) ||
      scopes.has(completion.completionSha256)
    ) {
      throw createJournalError(
        "invalid",
        path,
        "has duplicate or unordered source completion evidence",
      );
    }
    scopes.add(completion.completionSha256);
  }
  return completions;
}

function assertJournalExclusionCursor(
  value: unknown,
  path: string,
  version: TelegramUpdateJournalCodecVersion,
): void {
  if (
    journalRequiresExclusion(version) &&
    (!isRecord(value) ||
      !isSafeNonNegativeInteger(value.acceptedThroughUpdateId))
  ) {
    throw createJournalError(
      "pairing-evidence",
      path,
      "is missing its exclusion-mode admission cursor",
    );
  }
}

function parseEmptyProbe(value: Record<string, unknown>, path: string) {
  if (value.emptyProbeStop === undefined) return {};
  const stop = validateLowCursorStopShape(value.emptyProbeStop, path);
  if (!isDeepStrictEqual(value.emptyProbeStop, stop) || stop.last >= stop.savedCursor ||
      value.acceptedThroughUpdateId !== 0 || value.pollingBatch !== undefined ||
      value.reopenedFrom !== undefined ||
      ["entries", "upsertedEntries", "removedUpdateIds", "operatorDispositions", "sourceCompletions"]
        .some(key => Array.isArray(value[key]) && value[key].length))
    throw createJournalError("invalid", path, "invalid empty probe transition");
  return { emptyProbeStop: stop };
}

function parsePollingBatch(value: Record<string, unknown>, path: string) {
  if (value.emptyProbeStop !== undefined) return parseEmptyProbe(value, path);
  const batch = value.pollingBatch;
  if (batch === undefined) return {};
  if (!Array.isArray(batch) || !batch.length || batch.length > 100 ||
      batch.some((item, index) => !isRecord(item) || !hasOnlyKeys(item, ["updateId", "sourceSha256"]) ||
        !isSafeNonNegativeInteger(item.updateId) || (index > 0 && item.updateId <= batch[index - 1].updateId) ||
        typeof item.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sourceSha256)) ||
      batch.at(-1).updateId !== value.acceptedThroughUpdateId)
    throw createJournalError("invalid", path, "invalid polling batch evidence");
  return { pollingBatch: batch as TelegramUpdateJournalEntryDigest[] };
}

/** Entries are ordered. An inherited cursor must cover new entries, and a first cursor must cover retained ones. */
function assertJournalCursorCoverage(
  path: string,
  cursor: number | undefined,
  entries: readonly TelegramUpdateJournalEntry[],
): void {
  if (cursor !== undefined && entries.length && cursor < entries.at(-1)!.updateId)
    throw createJournalError("invalid", path, "has an admission cursor behind its active entries");
}

function parseJournalFile<
  V extends TelegramUpdateJournalCodecVersion = typeof TELEGRAM_UPDATE_JOURNAL_VERSION,
>(
  value: unknown,
  path: string,
  version: V = TELEGRAM_UPDATE_JOURNAL_VERSION as V,
): TelegramUpdateJournalCodecFile<V> {
  assertSupportedJournalVersion(value, path, version);
  // Empty initial sync has no ID to acknowledge. Only the pristine, revisionless
  // polling snapshot can wait for its first packet; every segment still needs a cursor.
  const pristine = isTelegramUnifiedInputJournalVersion(version) && isRecord(value) &&
    hasOnlyKeys(value, ["version", "profile", "botIdentity", "entries"]) &&
    Array.isArray(value.entries) && value.entries.length === 0;
  if (!pristine) assertJournalExclusionCursor(value, path, version);
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "version",
      "revision",
      "acceptedThroughUpdateId",
      "pollingBatch",
      "emptyProbeStop",
      "profile",
      "botIdentity",
      "entries",
      "operatorDispositions",
      "sourceCompletions",
    ]) ||
    value.version !== version ||
    (value.revision !== undefined &&
      (!isSafeNonNegativeInteger(value.revision) || value.revision === 0)) ||
    (value.acceptedThroughUpdateId !== undefined &&
      !isSafeNonNegativeInteger(value.acceptedThroughUpdateId)) ||
    !isNonEmptyString(value.profile) ||
    !Array.isArray(value.entries) ||
    (value.operatorDispositions !== undefined &&
      !Array.isArray(value.operatorDispositions))
  ) {
    throw createJournalError("invalid", path, "has a malformed schema");
  }
  const entries = value.entries.map((entry) =>
    validateJournalEntry(entry, path, version),
  );
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index]!.updateId <= entries[index - 1]!.updateId) {
      throw createJournalError(
        "invalid",
        path,
        "contains duplicate or unordered entry ids",
      );
    }
  }
  assertJournalCursorCoverage(path, value.acceptedThroughUpdateId, entries);
  const queuedReceipts = new Map<
    string,
    {
      queueKind: TelegramUpdateJournalQueueKind;
      queueOwner?: TelegramUpdateJournalQueueOwner;
      queueHandoff?: TelegramUpdateJournalQueueHandoff;
    }
  >();
  for (const entry of entries) {
    if (entry.state !== "queued" || !entry.queueKind || !entry.queueReceiptId) {
      continue;
    }
    const existing = queuedReceipts.get(entry.queueReceiptId);
    if (
      existing &&
      (existing.queueKind !== entry.queueKind ||
        (existing.queueOwner === undefined) !==
          (entry.queueOwner === undefined) ||
        (existing.queueOwner !== undefined &&
          entry.queueOwner !== undefined &&
          !areTelegramUpdateJournalQueueOwnersEqual(
            existing.queueOwner,
            entry.queueOwner,
          )) ||
        (existing.queueHandoff === undefined) !==
          (entry.queueHandoff === undefined) ||
        (existing.queueHandoff !== undefined &&
          entry.queueHandoff !== undefined &&
          !isDeepStrictEqual(existing.queueHandoff, entry.queueHandoff)))
    ) {
      throw createJournalError(
        "invalid",
        path,
        `contains inconsistent queued receipt ${entry.queueReceiptId}`,
      );
    }
    if (!existing) {
      queuedReceipts.set(entry.queueReceiptId, {
        queueKind: entry.queueKind,
        ...(entry.queueOwner
          ? { queueOwner: cloneJournalQueueOwner(entry.queueOwner) }
          : {}),
        ...(entry.queueHandoff
          ? { queueHandoff: cloneJournalQueueHandoff(entry.queueHandoff) }
          : {}),
      });
    }
  }
  if (isTelegramUnifiedInputJournalVersion(version)) {
    const provenanceGroups = new Map<string, TelegramUpdateJournalEntry[]>();
    for (const entry of entries) {
      if (entry.state !== "queued" || !entry.queueReceiptId) continue;
      const group = provenanceGroups.get(entry.queueReceiptId) ?? [];
      group.push(entry);
      provenanceGroups.set(entry.queueReceiptId, group);
    }
    for (const [receiptId, group] of provenanceGroups) {
      const withProvenance = group.filter((entry) => entry.inputProvenance);
      if (!withProvenance.length) continue;
      if (withProvenance.length !== group.length) {
        throw createJournalError(
          "invalid",
          path,
          `contains partial grouped input provenance for receipt ${receiptId}`,
        );
      }
      const first = withProvenance[0]!.inputProvenance!;
      const acquisitions = new Set<string>();
      for (const entry of withProvenance) {
        const provenance = entry.inputProvenance!;
        if (
          provenance.recipientBindingKey !== first.recipientBindingKey ||
          provenance.owner.instanceId !== first.owner.instanceId ||
          provenance.owner.processId !== first.owner.processId ||
          provenance.owner.processBirthId !== first.owner.processBirthId ||
          provenance.owner.sessionGeneration !== first.owner.sessionGeneration ||
          acquisitions.has(provenance.owner.acquisitionId)
        ) {
          throw createJournalError(
            "invalid",
            path,
            `contains incoherent grouped input provenance for receipt ${receiptId}`,
          );
        }
        acquisitions.add(provenance.owner.acquisitionId);
      }
    }
  }
  const operatorDispositions = (
    (value.operatorDispositions as unknown[] | undefined) ?? []
  ).map((disposition) => validateJournalOperatorDisposition(disposition, path));
  const sourceCompletions =
    value.sourceCompletions === undefined
      ? []
      : validateJournalSourceCompletions(
          value.sourceCompletions,
          path,
          version,
        );
  const botIdentity = validateBotIdentity(value.botIdentity, path);
  const activeIds = new Set(entries.map((entry) => entry.updateId));
  const discardedIds = new Set(
    operatorDispositions
      .filter((disposition) => disposition.action === "discard")
      .map((disposition) => disposition.updateId),
  );
  if (
    sourceCompletions.some(
      (completion) =>
        activeIds.has(completion.updateId) ||
        discardedIds.has(completion.updateId) ||
        (value.acceptedThroughUpdateId !== undefined &&
          completion.updateId > (value.acceptedThroughUpdateId as number)),
    )
  ) {
    throw createJournalError(
      "invalid",
      path,
      "has contradictory source completion evidence",
    );
  }
  const dispositionFailureIds = new Set<string>();
  const entriesByUpdateId = new Map(
    entries.map((entry) => [entry.updateId, entry]),
  );
  for (const disposition of operatorDispositions) {
    if (dispositionFailureIds.has(disposition.failureId)) {
      throw createJournalError(
        "invalid",
        path,
        "contains duplicate operator disposition failure ids",
      );
    }
    const currentEntry = entriesByUpdateId.get(disposition.updateId);
    if (
      currentEntry?.terminalFailureId === disposition.failureId ||
      (disposition.action === "discard" && currentEntry !== undefined)
    ) {
      throw createJournalError(
        "invalid",
        path,
        "contains operator-disposed active authority",
      );
    }
    dispositionFailureIds.add(disposition.failureId);
  }
  return {
    version,
    ...(value.revision !== undefined
      ? { revision: value.revision as number }
      : {}),
    ...(value.acceptedThroughUpdateId !== undefined
      ? { acceptedThroughUpdateId: value.acceptedThroughUpdateId as number }
      : {}),
    ...parsePollingBatch(value, path),
    profile: value.profile,
    botIdentity,
    entries,
    ...(operatorDispositions.length > 0 ? { operatorDispositions } : {}),
    ...(sourceCompletions.length > 0 ? { sourceCompletions } : {}),
  } as TelegramUpdateJournalCodecFile<V>;
}

function assertJournalRoutingInputContinuity(
  file: TelegramUpdateJournalCodecFile,
  entries: readonly TelegramUpdateJournalEntry[],
  path: string,
): void {
  const previous = new Map(
    file.entries.map((entry) => [entry.updateId, entry.routingInput]),
  );
  for (const entry of entries) {
    const retained = previous.get(entry.updateId),
      next = entry.routingInput;
    if (
      retained &&
      (!next ||
        next.operatorUserId !== retained.operatorUserId ||
        next.publishedAtMs !== retained.publishedAtMs ||
        next.expiresAtMs !== retained.expiresAtMs ||
        (retained.phase === "selected" && next.phase !== "selected"))
    ) {
      throw createJournalError(
        "invalid",
        path,
        "regresses retained routing input lifetime",
      );
    }
  }
}

function assertJournalSourceCompletionContinuity(
  file: TelegramUpdateJournalCodecFile,
  segment: TelegramUpdateJournalCodecSegment,
  path: string,
): void {
  assertJournalRoutingInputContinuity(file, segment.upsertedEntries, path);
  if (segment.sourceCompletions === undefined) return;
  const previous = new Map(
    (file.sourceCompletions ?? []).map((completion) => [
      completion.updateId,
      completion,
    ]),
  );
  const next = new Map(
    segment.sourceCompletions.map((completion) => [
      completion.updateId,
      completion,
    ]),
  );
  if (
    [...previous].some(
      ([id, completion]) => !isDeepStrictEqual(completion, next.get(id)),
    )
  ) {
    throw createJournalError(
      "invalid",
      path,
      "regresses retained source completion evidence",
    );
  }
  const entries = new Map(file.entries.map((entry) => [entry.updateId, entry]));
  const removed = new Set(segment.removedUpdateIds),
    upserted = new Set(segment.upsertedEntries.map((entry) => entry.updateId));
  const upsertedReceipts = new Set(
    segment.upsertedEntries.map((entry) => entry.queueReceiptId),
  );
  // Grouped markers share one whole-receipt check rather than rescanning the group per source.
  const queueGroups = new Map<string, TelegramUpdateJournalEntry[]>(),
    queueRemovals = new Map<string, boolean>();
  for (const entry of file.entries) {
    if (!entry.queueReceiptId) continue;
    const group = queueGroups.get(entry.queueReceiptId) ?? [];
    group.push(entry);
    queueGroups.set(entry.queueReceiptId, group);
  }
  const queueWasRemoved = (source: TelegramUpdateJournalEntry): boolean => {
    const receiptId = source.queueReceiptId;
    if (!receiptId || !source.queueOwner) return false;
    if (queueRemovals.has(receiptId)) return queueRemovals.get(receiptId)!;
    const group = queueGroups.get(receiptId);
    const valid =
      !!group?.length &&
      !upsertedReceipts.has(receiptId) &&
      group.every(
        (entry) =>
          removed.has(entry.updateId) &&
          !upserted.has(entry.updateId) &&
          entry.state === "queued" &&
          entry.queueKind === source.queueKind &&
          entry.queueHandoff === undefined &&
          !!entry.queueOwner &&
          areTelegramUpdateJournalQueueOwnersEqual(
            entry.queueOwner,
            source.queueOwner!,
          ),
      );
    queueRemovals.set(receiptId, valid);
    return valid;
  };
  if (file.version === TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION &&
    segment.sourceCompletions.some(completion => !previous.has(completion.updateId)) &&
    file.entries.some(entry => removed.has(entry.updateId) && entry.privateTextReply))
    throw createJournalError("invalid", path, "ordinary source completion removes private Text Input evidence");
  for (const completion of segment.sourceCompletions) {
    if (previous.has(completion.updateId)) continue;
    const source = entries.get(completion.updateId);
    if (
      !removed.has(completion.updateId) ||
      !source ||
      (file.version === TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION && source.state !== "queued") ||
      (source.state === "queued" && !queueWasRemoved(source)) ||
      source.state === "failed" ||
      createTelegramUpdateJournalEntryDigest(source).sourceSha256 !==
        completion.sourceSha256
    ) {
      throw createJournalError(
        "invalid",
        path,
        "source completion does not match its removal revision",
      );
    }
  }
}

// Disjoint IDs alone are not authorization. The live caller must independently
// establish a new sequence; both readers replay the same custody preconditions.
function permitsPollingCutover(file: TelegramUpdateJournalCodecFile, batch: TelegramUpdateJournalEntryDigest[] | undefined,
  ids: readonly number[]): boolean {
  return !!file.pollingBatch?.length && !!batch?.length &&
    !file.entries.length && !file.sourceCompletions?.length && !file.operatorDispositions?.length &&
    batch.at(-1)!.updateId < file.pollingBatch[0]!.updateId &&
    ids.every(id => batch.some(item => item.updateId === id));
}

function segmentRegressesAdmissionCursor(file: TelegramUpdateJournalCodecFile, segment: TelegramUpdateJournalCodecSegment): boolean {
  if (segment.emptyProbeStop)
    return file.acceptedThroughUpdateId !== segment.emptyProbeStop.savedCursor ||
      !!file.entries.length || !!file.operatorDispositions?.length || !!file.sourceCompletions?.length;
  if (segment.reopenedFrom !== undefined)
    return segment.reopenedFrom !== file.acceptedThroughUpdateId || !!segment.removedUpdateIds.length ||
      !!segment.operatorDispositions || !!segment.sourceCompletions ||
      !permitsPollingCutover(file, segment.pollingBatch, segment.upsertedEntries.map(entry => entry.updateId));
  return segment.acceptedThroughUpdateId !== undefined && file.acceptedThroughUpdateId !== undefined &&
    segment.acceptedThroughUpdateId < file.acceptedThroughUpdateId;
}

/** Project a validated newer segment; readers own revision, identity, budgets and recovery policy. */
function projectJournalSegment<
  F extends TelegramUpdateJournalCodecFile,
>(
  file: F,
  segment: TelegramUpdateJournalCodecSegment<F["version"]>,
  path: string,
  preserveExclusion: boolean,
  checkNewEntry?: (entryCount: number) => void,
): { next: F; removedMissingEntry: boolean } {
  assertJournalSourceCompletionContinuity(file, segment, path);
  const entries = new Map(file.entries.map((entry) => [entry.updateId, entry]));
  let removedMissingEntry = false;
  for (const id of segment.removedUpdateIds) {
    if (!entries.delete(id)) removedMissingEntry = true;
  }
  for (const entry of segment.upsertedEntries) {
    const previous = entries.get(entry.updateId);
    assertPrivateTextReplyContinuity(previous, entry, path);
    if (
      isTelegramUnifiedInputJournalVersion(file.version) &&
      previous?.inputProvenance &&
      !isDeepStrictEqual(previous.inputProvenance, entry.inputProvenance)
    ) {
      throw createJournalError(
        "invalid",
        path,
        "changes immutable input provenance",
      );
    }
    if (
      preserveExclusion &&
      (previous
        ? previous.preApprovalExcluded !== entry.preApprovalExcluded
        : segment.reopenedFrom === undefined && entry.updateId <= (file.acceptedThroughUpdateId ?? -1))
    ) {
      throw createJournalError(
        "pairing-evidence",
        path,
        "changes exclusion evidence or resurrects a settled source",
      );
    }
    if (!previous) checkNewEntry?.(entries.size);
    entries.set(entry.updateId, entry);
  }
  return {
    removedMissingEntry,
    next: {
      ...file,
      revision: segment.revision,
      emptyProbeStop: segment.emptyProbeStop,
      acceptedThroughUpdateId: segment.acceptedThroughUpdateId ?? file.acceptedThroughUpdateId,
      pollingBatch: segment.pollingBatch ?? (segment.acceptedThroughUpdateId === undefined ||
        segment.acceptedThroughUpdateId === file.acceptedThroughUpdateId ? file.pollingBatch : undefined),
      entries: [...entries.values()].sort((a, b) => a.updateId - b.updateId),
      operatorDispositions: segment.operatorDispositions ?? file.operatorDispositions,
      sourceCompletions: segment.sourceCompletions ?? file.sourceCompletions,
    } as F,
  };
}

function parseJournalSegment<
  V extends TelegramUpdateJournalCodecVersion = typeof TELEGRAM_UPDATE_JOURNAL_VERSION,
>(
  value: unknown,
  path: string,
  version: V = TELEGRAM_UPDATE_JOURNAL_VERSION as V,
): TelegramUpdateJournalCodecSegment<V> {
  assertSupportedJournalVersion(value, path, version);
  assertJournalExclusionCursor(value, path, version);
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "version",
      "revision",
      "previousRevision",
      "reopenedFrom",
      "acceptedThroughUpdateId",
      "pollingBatch",
      "emptyProbeStop",
      "profile",
      "botIdentity",
      "upsertedEntries",
      "removedUpdateIds",
      "operatorDispositions",
      "sourceCompletions",
    ]) ||
    value.version !== version ||
    !isSafePositiveInteger(value.revision) ||
    !isSafeNonNegativeInteger(value.previousRevision) ||
    (value.acceptedThroughUpdateId !== undefined &&
      !isSafeNonNegativeInteger(value.acceptedThroughUpdateId)) ||
    !isNonEmptyString(value.profile) ||
    !Array.isArray(value.upsertedEntries) ||
    !Array.isArray(value.removedUpdateIds) ||
    (value.operatorDispositions !== undefined &&
      !Array.isArray(value.operatorDispositions))
  ) {
    throw createJournalError("invalid", path, "has a malformed segment schema");
  }
  const upsertedEntries = value.upsertedEntries.map((entry) =>
    validateJournalEntry(entry, path, version),
  );
  const upsertedIds = new Set<number>();
  for (const entry of upsertedEntries) {
    if (upsertedIds.has(entry.updateId)) {
      throw createJournalError(
        "invalid",
        path,
        "has duplicate segment upserts",
      );
    }
    upsertedIds.add(entry.updateId);
  }
  if (
    upsertedEntries.length > 0 &&
    value.acceptedThroughUpdateId !== undefined &&
    value.acceptedThroughUpdateId <
      upsertedEntries.reduce(
        (maximum, entry) => Math.max(maximum, entry.updateId),
        0,
      )
  ) {
    throw createJournalError(
      "invalid",
      path,
      "has an admission cursor behind its segment upserts",
    );
  }
  const removedUpdateIds: number[] = [];
  const removedIds = new Set<number>();
  for (const updateId of value.removedUpdateIds) {
    if (
      !isSafeNonNegativeInteger(updateId) ||
      removedIds.has(updateId) ||
      upsertedIds.has(updateId)
    ) {
      throw createJournalError("invalid", path, "has invalid segment removals");
    }
    removedIds.add(updateId);
    removedUpdateIds.push(updateId);
  }
  const operatorDispositions = (
    (value.operatorDispositions as unknown[] | undefined) ?? []
  ).map((disposition) => validateJournalOperatorDisposition(disposition, path));
  if (value.reopenedFrom !== undefined && (!isSafeNonNegativeInteger(value.reopenedFrom) ||
      !isSafeNonNegativeInteger(value.acceptedThroughUpdateId) || value.acceptedThroughUpdateId >= value.reopenedFrom ||
      value.pollingBatch === undefined))
    throw createJournalError("invalid", path, "invalid polling cutover");
  const segmentBotIdentity = validateBotIdentity(value.botIdentity, path);
  return {
    version,
    revision: value.revision,
    previousRevision: value.previousRevision,
    ...(value.reopenedFrom !== undefined ? { reopenedFrom: value.reopenedFrom } : {}),
    ...(value.acceptedThroughUpdateId !== undefined
      ? { acceptedThroughUpdateId: value.acceptedThroughUpdateId as number }
      : {}),
    ...parsePollingBatch(value, path),
    profile: value.profile,
    botIdentity: segmentBotIdentity,
    upsertedEntries,
    removedUpdateIds,
    ...(value.operatorDispositions !== undefined
      ? { operatorDispositions }
      : {}),
    ...(value.sourceCompletions !== undefined
      ? {
          sourceCompletions: validateJournalSourceCompletions(
            value.sourceCompletions,
            path,
            version,
            true,
          ),
        }
      : {}),
  } as TelegramUpdateJournalCodecSegment<V>;
}

export function inspectTelegramUpdateJournalFamily(input: {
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
}):
  | { kind: "absent" }
  | {
      kind: "present";
      file: TelegramUpdateJournalFile;
      /** Validation constraint includes the caller's input, not only observed IDs. */
      knownBotId?: number;
      accounting: { files: number; bytes: number; work: number };
    } {
  return acquireTelegramUpdateJournalFamily(input).evidence;
}

/** Read outside State. Only the metadata recheck may run under the sweep's ordered guards. */
export function captureTelegramJournalSweepCheck(directory: string, path: string, profile: string,
  botIdentity: TelegramUpdateJournalBotIdentity): ((kept: ReadonlySet<string | undefined>, protectPending: boolean) => boolean) | undefined {
  const { evidence, assertCurrent } = acquireTelegramUpdateJournalFamily({
    directory, path, profile, botIdentity,
    limits: { maxFiles: 1024, maxBytes: TELEGRAM_UPDATE_JOURNAL_MAX_BYTES * 2,
      maxEntries: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES, maxWork: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES * 1024 },
  }, undefined, false, true);
  if (evidence.kind !== "present" || evidence.file.entries.some(entry =>
    entry.queueHandoff !== undefined || entry.queueOwner?.handoffId !== undefined)) return undefined;
  // Registration can move to the successor before its sequential adoption finishes.
  // The committed tombstone names the session; a process-local reference cannot protect a peer sweep.
  const successors = new Set<string>();
  for (const disposition of evidence.file.operatorDispositions ?? []) {
    if ("dispositionKind" in disposition && disposition.dispositionKind === "legacy-custody" &&
        disposition.action === "discard" && disposition.operatorAuthorityId.startsWith(TELEGRAM_SESSION_ADOPTION_AUTHORITY_PREFIX))
      successors.add(disposition.operatorAuthorityId.slice(TELEGRAM_SESSION_ADOPTION_AUTHORITY_PREFIX.length));
  }
  const adoptable = evidence.file.entries.some(isAdoptablePendingEntry);
  return (kept, protectPending) => {
    if (protectPending && adoptable) return false;
    for (const session of successors) if (kept.has(session)) return false;
    assertCurrent();
    return true;
  };
}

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
    waitingTextAddress?: { chatId: number; threadId: number; authorizedAtMs: number };
  }[];
}

/** Classifies private originals against exact discard tombstones; never replay or deletion authority. */
export function inspectTelegramUpdateJournalRetention(
  input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0],
): TelegramUpdateJournalRetentionInspection {
  const acquired = acquireTelegramUpdateJournalFamily(input, undefined, true);
  return {
    evidence: acquired.evidence,
    retainedInputs: acquired.retainedInputs ?? [],
  };
}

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
export function readTelegramUpdateJournalSource(
  input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0] & {
    version: typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
  },
):
  | { kind: "absent" }
  | {
      kind: "present";
      file: TelegramUnifiedInputJournalCandidate;
      knownBotId?: number;
      accounting: { files: number; bytes: number; work: number };
    };
export function readTelegramUpdateJournalSource(
  input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0] & {
    version: TelegramUpdateJournalFile["version"];
  },
): ReturnType<typeof inspectTelegramUpdateJournalFamily>;
export function readTelegramUpdateJournalSource(
  input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0] & {
    version: TelegramUpdateJournalCodecVersion;
  },
):
  | { kind: "absent" }
  | {
      kind: "present";
      file: TelegramUpdateJournalFile | TelegramUnifiedInputJournalCandidate;
      knownBotId?: number;
      accounting: { files: number; bytes: number; work: number };
    } {
  const version = input.version;
  if (
    version !== 1 &&
    version !== 2 &&
    version !== 3 &&
    version !== 4 &&
    !isTelegramUnifiedInputJournalVersion(version)
  ) {
    throw createJournalError(
      "unsupported-version",
      input.path,
      "requires a selected source version",
    );
  }
  if (isTelegramUnifiedInputJournalVersion(version)) {
    return acquireTelegramUpdateJournalFamily(
      {
        ...input,
        botIdentity: { ...input.botIdentity },
        limits: { ...input.limits },
      },
      version,
    ).evidence;
  }
  return acquireTelegramUpdateJournalFamily(
    {
      ...input,
      botIdentity: { ...input.botIdentity },
      limits: { ...input.limits },
    },
    version,
  ).evidence;
}

// Strict inspection always refuses this family. Only explicit capacity recovery may
// consume the diagnosis under source serialization and the ordinary v1 writer lock.
class DamagedRecipientTail extends TelegramUpdateJournalError {}

interface TextInputCandidateAcquisition {
  file: TelegramTextInputSourceJournalCandidate | undefined;
  assertCurrent(): void;
}

type UnifiedInputSourceAcquisition = JournalSourceAcquisition<TelegramUnifiedInputJournalCandidate>;

function acquireTelegramUpdateJournalFamily(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0], selectedVersion: 5): TextInputCandidateAcquisition;
function acquireTelegramUpdateJournalFamily(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0], selectedVersion: undefined, inspectRetention: boolean, recountedAncestors?: boolean, retired?: boolean): JournalSourceAcquisition<TelegramUpdateJournalCodecFile>;
function acquireTelegramUpdateJournalFamily(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0], selectedVersion: typeof TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION): UnifiedInputSourceAcquisition;
function acquireTelegramUpdateJournalFamily(input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0], selectedVersion?: TelegramUpdateJournalFile["version"], inspectRetention?: boolean, recountedAncestors?: boolean, retired?: boolean): JournalSourceAcquisition;
function acquireTelegramUpdateJournalFamily(
  input: Parameters<typeof inspectTelegramUpdateJournalFamily>[0],
  selectedVersion?: TelegramUpdateJournalCodecVersion | 5,
  inspectRetention = false,
  recountedAncestors = false,
  retired = false,
):
  | JournalSourceAcquisition<TelegramUpdateJournalCodecFile>
  | TextInputCandidateAcquisition {
  if (selectedVersion === 5) inspectRetention = true;
  const { path, limits } = input;
  const acquiredSegments: JournalSourceAcquisition["segments"] = [];
  let snapshotRevision = 0;
  const fail = (message: string): never => {
    throw createJournalError("invalid", path, message);
  };
  const capacity = (): never => {
    throw createJournalError(
      "capacity",
      path,
      "exceeds inspection resource limits",
    );
  };
  for (const key of [
    "maxFiles",
    "maxBytes",
    "maxEntries",
    "maxWork",
  ] as const) {
    if (!isSafePositiveInteger(limits[key]))
      fail("requires positive safe-integer limits");
  }
  const expected = validateBotIdentity(input.botIdentity, path);
  if (!isNonEmptyString(input.profile)) fail("requires an exact profile");
  const anchor = input.directory;
  const contained = relative(anchor, path);
  if (
    !isAbsolute(anchor) ||
    resolve(anchor) !== anchor ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !contained ||
    contained === ".." ||
    contained.startsWith(`..${sep}`) ||
    isAbsolute(contained)
  )
    fail("escapes its canonical directory anchor");
  let files = 0;
  let bytes = 0;
  let work = 0;
  const observed = new Map<string, BigIntStats | undefined>();
  const ancestors = new Set<string>();
  const sameAncestor = (a: BigIntStats, b: BigIntStats) =>
    b.isDirectory() &&
    !b.isSymbolicLink() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid;
  const same = (a: BigIntStats, b: BigIntStats) =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs;
  const status = (target: string): BigIntStats | undefined => {
    try {
      return lstatSync(target, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const observe = (target: string, directory: boolean, optional = false) => {
    const value = status(target);
    if (!value && !optional) fail("has a missing path component");
    if (
      value &&
      (value.isSymbolicLink() ||
        !(directory ? value.isDirectory() : value.isFile()) ||
        (retired && (!isTelegramOwnerControlled(value) || (!directory && value.nlink !== 1n))))
    )
      fail("has a linked or unexpected file type");
    observed.set(target, value);
    return value;
  };
  const charge = (value: unknown) => {
    if (!isRecord(value)) return;
    for (const key of [
      "entries",
      "upsertedEntries",
      "removedUpdateIds",
      "operatorDispositions",
      "sourceCompletions",
    ]) {
      const collection = value[key];
      if (!Array.isArray(collection)) continue;
      if (
        collection.length > limits.maxEntries ||
        collection.length > limits.maxWork - work
      )
        capacity();
      work += collection.length;
    }
  };
  const read = (target: string, before: BigIntStats): unknown => {
    if (before.size > BigInt(limits.maxBytes - bytes)) capacity();
    const fd = openSync(target, TELEGRAM_STRICT_READ_FLAGS);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !same(before, opened))
        fail("changed before handle acquisition");
      const length = Number(opened.size);
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const count = readSync(fd, buffer, offset, length - offset, offset);
        if (!count) fail("disappeared or shrank during read");
        offset += count;
      }
      if (
        readSync(fd, Buffer.alloc(1), 0, 1, length) !== 0 ||
        !same(opened, fstatSync(fd, { bigint: true }))
      )
        fail("changed during handle read");
      const after = status(target);
      if (!after || !same(opened, after)) fail("changed path during read");
      bytes += length;
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          buffer,
        ),
      );
      charge(value);
      return value;
    } finally {
      closeSync(fd);
    }
  };
  const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
  const enumerate = (
    target = segmentDirectory,
    pattern = /^\d{16}\.json$/u,
    usedFiles = files,
  ): string[] => {
    const names: string[] = [];
    const directory = opendirSync(target, { bufferSize: 1 });
    try {
      for (;;) {
        const entry = directory.readSync();
        if (!entry) break;
        if (names.length >= limits.maxFiles - usedFiles) capacity();
        if (
          !pattern.test(entry.name) ||
          !entry.isFile() ||
          entry.isSymbolicLink()
        )
          fail("has an unexpected journal evidence entry");
        names.push(entry.name);
      }
    } finally {
      directory.closeSync();
    }
    return names.sort();
  };
  try {
    observe(anchor, true);
    ancestors.add(anchor);
    if (realpathSync(anchor) !== anchor)
      fail("requires a canonical directory anchor");
    let parent = anchor;
    for (const component of relative(anchor, dirname(path))
      .split(sep)
      .filter(Boolean)) {
      parent = join(parent, component);
      observe(parent, true);
      ancestors.add(parent);
    }
    const snapshot = observe(path, false, true);
    const segments = observe(segmentDirectory, true, true);
    if (!snapshot && segments) fail("retains segments without a snapshot");
    files = snapshot ? 1 : 0;
    const names = segments ? enumerate() : [];
    let file:
      | TelegramUpdateJournalFile
      | TelegramUnifiedInputJournalCandidate
      | undefined;
    let candidate: TelegramTextInputSourceJournalCandidate | undefined;
    let knownBotId = expected.botId;
    const identity = (value: {
      profile: string;
      botIdentity: TelegramUpdateJournalBotIdentity;
    }) => {
      if (
        value.profile !== input.profile ||
        value.botIdentity.tokenSha256 !== expected.tokenSha256 ||
        (knownBotId !== undefined &&
          value.botIdentity.botId !== undefined &&
          knownBotId !== value.botIdentity.botId)
      ) {
        throw createJournalError(
          "identity-mismatch",
          path,
          "belongs to another exact journal identity",
        );
      }
      knownBotId ??= value.botIdentity.botId;
    };
    if (snapshot && selectedVersion === 5) {
      if (names.length) fail("candidate source does not admit snapshot/segment mixing");
      candidate = decodeTelegramTextInputSourceJournalCandidate(JSON.stringify(read(path, snapshot)), path);
      identity(candidate);
      snapshotRevision = candidate.revision ?? 0;
    }
    if (snapshot && selectedVersion !== 5) {
      const raw = read(path, snapshot);
      if (!isRecord(raw)) {
        throw createJournalError(
          "unsupported-version",
          path,
          "has an unsupported snapshot version",
        );
      }
      const snapshotVersion = raw.version;
      if (
        snapshotVersion !== 1 && snapshotVersion !== 2 && snapshotVersion !== 3 &&
        snapshotVersion !== 4 &&
        !(snapshotVersion === TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION &&
          (selectedVersion === snapshotVersion || (selectedVersion === undefined && inspectRetention)))
      ) {
        throw createJournalError(
          "unsupported-version",
          path,
          "has an unsupported snapshot version",
        );
      }
      if (selectedVersion !== undefined)
        assertSupportedJournalVersion(raw, path, selectedVersion);
      file =
        snapshotVersion === TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION
          ? parseJournalFile(raw, path, snapshotVersion)
          : parseJournalFile(raw, path, snapshotVersion);
      snapshotRevision = file.revision ?? 0;
      identity(file);
      for (const name of names) {
        const target = join(segmentDirectory, name);
        const metadata = observe(target, false)!;
        const previousWork = work;
        let rawSegment: unknown;
        try {
          rawSegment = read(target, metadata);
        } catch (error) {
          if (error instanceof SyntaxError && inspectRetention && file.version === 1 &&
              /^journal\.[a-f0-9]{16}\.json$/u.test(basename(path)) &&
              name === names.at(-1) && Number(name.slice(0, 16)) === (file.revision ?? 0) + 1 &&
              !file.operatorDispositions?.length && !status(`${path}.retained`) &&
              !file.entries.some(entry => entry.queueOwner || entry.queueReceiptId || entry.queueHandoff || entry.inputClaim))
            throw new DamagedRecipientTail("invalid", path, "Invalid final recipient journal segment.", { cause: error });
          throw error;
        }
        const segment = parseJournalSegment(rawSegment, target, file.version);
        acquiredSegments.push({
          name,
          bytes: Number(metadata.size),
          work: work - previousWork,
          ...(segment.botIdentity.botId !== undefined
            ? { botId: segment.botIdentity.botId }
            : {}),
        });
        files += 1;
        identity(segment);
        if (
          segment.revision !== Number(name.slice(0, 16)) ||
          segment.previousRevision !== segment.revision - 1
        )
          fail("has an invalid intrinsic segment revision");
        const dispositionIds = new Set<string>();
        for (const disposition of segment.operatorDispositions ?? []) {
          if (dispositionIds.has(disposition.failureId))
            fail("has duplicate segment disposition failure ids");
          dispositionIds.add(disposition.failureId);
        }
        const revision = file.revision ?? 0;
        if (segment.revision <= revision) continue;
        if (
          segment.revision !== revision + 1 ||
          segment.previousRevision !== revision
        )
          fail("has a newer revision gap");
        if (segmentRegressesAdmissionCursor(file, segment)) fail("regresses the admission cursor");
        const { next } = projectJournalSegment(file, segment, target, journalRequiresExclusion(file.version), (entryCount) => {
          if (entryCount >= limits.maxEntries) capacity();
        });
        charge(next);
        file = parseJournalFile(next, target, file.version) as typeof file;
      }
    }
    const retainedInputs: TelegramUpdateJournalRetentionInspection["retainedInputs"] =
      [];
    const retentionDirectory = `${path}.retained`;
    const retention = inspectRetention
      ? observe(retentionDirectory, true, true)
      : undefined;
    const retentionPattern = /^abandon-[a-f0-9]{64}\.json$/u;
    const retentionNames = retention
      ? enumerate(retentionDirectory, retentionPattern)
      : [];
    if (retentionNames.length > limits.maxEntries) capacity();
    if (retention) {
      if (!file || !supportsRoutingCustody(file.version))
        fail("private retention requires an exact routing journal snapshot");
      const current = file!;
      const bindingKeys = new Set(
        [expected ?? current.botIdentity, current.botIdentity].map((botIdentity) =>
          createTelegramUpdateJournalBindingKey({
            path,
            profileName: input.profile,
            botIdentity,
          }),
        ),
      );
      const updateIds = new Set<number>();
      for (const name of retentionNames) {
        const target = join(retentionDirectory, name);
        const before = observe(target, false)!;
        if (before.nlink !== 1n) fail("has linked private retention evidence");
        const raw = read(target, before);
        files += 1;
        if (limits.maxWork - work < 2) capacity();
        work += 2;
        if (!isRecord(raw))
          throw createJournalError(
            "invalid",
            target,
            "private retention is not an evidence record",
          );
        if (
          typeof raw.journalBindingKey !== "string" ||
          !bindingKeys.has(raw.journalBindingKey)
        )
          throw createJournalError(
            "invalid",
            target,
            "has foreign private retention evidence",
          );
        const entry = validateJournalEntry(raw.entry, target, current.version);
        const disposition = validateJournalOperatorDisposition(
          raw.requestedDisposition,
          target,
        );
        const digest = createHash("sha256")
          .update(
            JSON.stringify({ journalBindingKey: raw.journalBindingKey, entry }),
          )
          .digest("hex");
        if (
          !("dispositionKind" in disposition) ||
          disposition.dispositionKind !== "legacy-custody" ||
          disposition.action !== "discard" ||
          entry.state !== "pending" ||
          disposition.updateId !== entry.updateId ||
          disposition.evidenceSha256 !== digest ||
          disposition.failureId !== `abandon-${digest}` ||
          name !== `${disposition.failureId}.json` ||
          !isDeepStrictEqual(raw, {
            version: 1,
            kind: "pending-input-retention",
            journalBindingKey: raw.journalBindingKey,
            entry,
            requestedDisposition: disposition,
          })
        )
          fail("has inconsistent private retention evidence");
        if (updateIds.has(entry.updateId))
          fail("has duplicate private retention sources");
        updateIds.add(entry.updateId);
        const abandonment = disposition as TelegramUpdateJournalLegacyCustodyDisposition;
        const terminal = current.operatorDispositions?.find(
          (value) => value.failureId === disposition.failureId || value.updateId === entry.updateId,
        );
        const committed = isDeepStrictEqual(terminal, disposition);
        if (terminal && (current.entries.some(value => value.updateId === entry.updateId) ||
            (!committed && !matchesInterruptedRoutingExpiry(entry, abandonment, terminal))))
          fail("private retention contradicts its journal disposition");
        const originalTarget = committed
          ? projectCommittedAbandonmentTarget(entry, abandonment.operatorAuthorityId) : undefined;
        const waitingTextAddress = !terminal ? projectWaitingTextAddress(entry, abandonment) : undefined;
        const cancelledRoutingText = committed && abandonment.committedAtMs === abandonment.authorizedAtMs
          ? projectWaitingRoutingText(entry, abandonment.operatorAuthorityId, abandonment.authorizedAtMs) : undefined;
        retainedInputs.push({
          path: target,
          journalBindingKey: raw.journalBindingKey,
          failureId: disposition.failureId,
          updateId: entry.updateId,
          state: committed ? "committed" : "uncommitted",
          ...(originalTarget ? { originalTarget } : {}),
          ...(cancelledRoutingText ? { cancelledRoutingText } : {}),
          ...(waitingTextAddress ? { waitingTextAddress } : {}),
        });
      }
    }
    if (
      inspectRetention &&
      file?.operatorDispositions?.some(
        (disposition) =>
          "dispositionKind" in disposition &&
          disposition.dispositionKind === "legacy-custody" &&
          disposition.action === "discard" &&
          /^abandon-[a-f0-9]{64}$/u.test(disposition.failureId) &&
          !retainedInputs.some(
            (original) =>
              original.updateId === disposition.updateId &&
              original.state === "committed",
          ),
      )
    )
      fail("committed abandonment lost its private original");
    // Re-enumeration has the same bound, rather than allocating an unbounded census.
    let observationLive = true, observing = false;
    const assertObserved = () => {
      if (!observationLive || observing) { observationLive = false; fail("source observation is no longer current"); }
      observing = true;
      try {
        if (selectedVersion === 5 && realpathSync(anchor) !== anchor) fail("changed source namespace");
        files = snapshot ? 1 : 0;
        if (segments && !isDeepStrictEqual(names, enumerate())) fail("changed segment namespace");
        files += names.length;
        if (retention && !isDeepStrictEqual(retentionNames, enumerate(retentionDirectory, retentionPattern))) fail("changed private retention namespace");
        files += retentionNames.length;
        for (const [target, before] of observed) {
          const after = status(target);
          const compare = (selectedVersion !== undefined || recountedAncestors) && ancestors.has(target) ? sameAncestor : same;
          if (before ? !after || !compare(before, after) : after !== undefined) fail("changed observed namespace or file");
        }
        if (!observationLive) fail("source observation reentered");
      } catch (error) { observationLive = false; throw error; }
      finally { observing = false; }
    };
    assertObserved();
    if (selectedVersion === 5) {
      if (candidate && createTelegramUpdateJournalReceiptScope({ profileName: input.profile, botIdentity: expected! }) !==
        createTelegramUpdateJournalReceiptScope({ profileName: candidate.profile, botIdentity: candidate.botIdentity }))
        throw createJournalError("identity-mismatch", path, "does not retain the candidate receipt scope");
      return { file: candidate, assertCurrent: assertObserved };
    }
    if (selectedVersion !== undefined) {
      if (realpathSync(anchor) !== anchor)
        fail("requires a canonical directory anchor");
      if (file) {
        if (file.version !== selectedVersion) {
          throw createJournalError(
            "unsupported-version",
            path,
            "does not match the selected source version",
          );
        }
        if (
          createTelegramUpdateJournalReceiptScope({
            profileName: input.profile,
            botIdentity: expected!,
          }) !==
          createTelegramUpdateJournalReceiptScope({
            profileName: file.profile,
            botIdentity: file.botIdentity,
          })
        ) {
          throw createJournalError(
            "identity-mismatch",
            path,
            "does not retain the expected receipt scope",
          );
        }
      }
    }
    return {
      assertCurrent: assertObserved,
      evidence: file
        ? {
            kind: "present",
            file,
            ...(knownBotId !== undefined ? { knownBotId } : {}),
            accounting: { files, bytes, work },
          }
        : { kind: "absent" },
      snapshotRevision,
      segments: acquiredSegments,
      ...(inspectRetention ? { retainedInputs } : {}),
    } as JournalSourceAcquisition | UnifiedInputSourceAcquisition;
  } catch (error) {
    if (error instanceof TelegramUpdateJournalError) throw error;
    throw createJournalError(
      "io",
      path,
      "could not establish strict journal evidence",
      error,
    );
  }
}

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

function sessionRecipientPath(directory: string, profile: string | undefined, sessionId: string, recipientBindingKey: string) {
  const session = encodeTelegramSessionDirectoryName(sessionId);
  if (!session || !recipientBindingKey) return undefined;
  return join(directory, "sessions", session,
    `journal.${getTelegramRecipientJournalHash(recipientBindingKey)}${getTelegramProfilePathSuffix(profile)}.json`);
}

export function isTelegramSessionRecipientMissing(
  namespace: TelegramJournalNamespaceInspection,
  sessionId: string,
  recipientBindingKey: string,
  recoveryKey: string,
): boolean {
  const scope = namespace.sessionRecipientScope;
  const path = scope && sessionRecipientPath(scope.directory, scope.profile, sessionId, recipientBindingKey);
  if (!scope || !path) return false;
  return recoveryKey === createTelegramUpdateJournalBindingKey({ path, profileName: scope.profile, botIdentity: scope.botIdentity }) &&
    !namespace.sources.some(source => source.path === path);
}

export function inspectTelegramProfileJournalNamespace(
  input: TelegramJournalNamespaceInspectionInput,
): TelegramJournalNamespaceInspection {
  return inspectTelegramJournalNamespace(input, false);
}

/** Read-only evidence over polling, retained flat recipients and role-neutral session journals. */
export function inspectTelegramSessionJournalNamespace(
  input: TelegramJournalNamespaceInspectionInput,
): TelegramJournalNamespaceInspection {
  return inspectTelegramJournalNamespace(input, true);
}

const journalNamespaceLimits = Object.freeze({
  maxDirectoryEntries: 10_000, maxFiles: 4096, maxBytes: 64 * 1024 * 1024,
  maxEntries: 10_000, maxWork: 100_000,
});

/** Resolve the current profile and identical inspection limits for both Workspace paths. */
export function createTelegramWorkspaceJournalAccess(deps: {
  getBotToken: () => string | undefined;
  getBotId: () => number | undefined;
  getProfileName: () => string | undefined;
  getDirectory: () => string;
  getPollingPath: (profile?: string) => string;
  serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
}) {
  const namespace = (): TelegramJournalNamespaceInspectionInput => {
    const botToken = deps.getBotToken();
    if (!botToken)
      throw new Error(
        "Telegram namespace inspection requires current bot identity.",
      );
    const directory = deps.getDirectory();
    deps.serialize.assertRoot?.(directory);
    return {
      directory,
      profile: deps.getProfileName() ?? "default",
      pollingPath: deps.getPollingPath(
        deps.getProfileName(),
      ),
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken,
        botId: deps.getBotId(),
      }),
      limits: { ...journalNamespaceLimits },
    };
  };
  return {
    inspect: () => inspectTelegramSessionJournalNamespace(namespace()),
    async recover(isCurrent: () => boolean, canReset: (path: string) => boolean) {
      return isCurrent() && recoverTelegramWorkspaceJournalTail(namespace(), deps.serialize, isCurrent, canReset);
    },
  };
}

/** Explicit allocation pressure only. The caller holds profile admission and the Workspace gate.
 * Do not turn a failed census into permission to retire: selection always takes a fresh snapshot. */
export function recoverTelegramWorkspaceJournalTail(
  input: TelegramJournalNamespaceInspectionInput,
  serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>,
  isCurrent: () => boolean,
  canReset: (path: string) => boolean,
): boolean {
  serialize.assertRoot?.(input.directory);
  return serialize(() => {
    try {
      inspectTelegramSessionJournalNamespace(input);
    } catch (error) {
      if (!(error instanceof DamagedRecipientTail) || error.path === input.pollingPath ||
          dirname(dirname(dirname(error.path))) !== input.directory ||
          basename(dirname(dirname(error.path))) !== "sessions" || !canReset(error.path) || !isCurrent()) return false;
      let reset = false;
      // This ordinary store owns the family transaction, version checks and segment-first reset.
      openRecoveryStore(serialize, {
        path: error.path, profileName: input.profile, botIdentity: input.botIdentity,
        onRecovery(event) { reset = event.kind === "reset"; },
      }).read();
      return reset;
    }
    return false;
  }, "try");
}

function inspectTelegramJournalNamespace(
  input: TelegramJournalNamespaceInspectionInput,
  includeSessions: boolean,
): TelegramJournalNamespaceInspection {
  const { directory, profile, limits } = input;
  const fail = (message: string): never => {
    throw createJournalError("invalid", directory, message);
  };
  const capacity = (): never => {
    throw createJournalError(
      "capacity",
      directory,
      "exceeds namespace inspection resource limits",
    );
  };
  for (const key of [
    "maxDirectoryEntries",
    "maxFiles",
    "maxBytes",
    "maxEntries",
    "maxWork",
  ] as const) {
    if (!isSafePositiveInteger(limits[key]))
      fail("requires positive safe-integer limits");
  }
  if (!/^[a-z0-9]{1,32}$/u.test(profile))
    fail("requires a canonical profile namespace");
  const expected = validateBotIdentity(input.botIdentity, directory);
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    fail("requires a canonical directory anchor");
  const metadata = (target: string, runtimeKind?: "file" | "directory", stage = false) => {
    const value = lstatSync(target, { bigint: true });
    if (stage && !isTelegramJournalStageFile(value)) fail("has an invalid staged journal entry");
    if (runtimeKind && (value.isSymbolicLink() || (runtimeKind === "file" ? !value.isFile() || value.nlink !== 1n : !value.isDirectory())))
      fail("has a linked or unexpected runtime entry");
    // Only known non-source runtime payloads may churn; directories retain their original physical identity.
    return {
      dev: value.dev,
      ino: runtimeKind === "file" ? undefined : value.ino,
      mode: value.mode,
      uid: value.uid,
      gid: value.gid,
      nlink: runtimeKind ? undefined : value.nlink,
      size: runtimeKind ? undefined : value.size,
      mtimeNs: runtimeKind ? undefined : value.mtimeNs,
      ctimeNs: runtimeKind ? undefined : value.ctimeNs,
    };
  };
  const suffix = profile === "default" ? "" : `.${profile}`;
  const pollingPath =
    input.pollingPath ?? join(directory, `inbox${suffix}.json`);
  const polling = relative(directory, pollingPath);
  if (!isTelegramPollingJournalPath(pollingPath, directory, profile))
    fail("requires a canonical polling journal path");
  try {
    const root = lstatSync(directory);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      realpathSync(directory) !== directory
    )
      fail("requires a canonical directory anchor");
    const beforeRoot = metadata(directory);
    const census = () => {
      const entries = new Map<string, ReturnType<typeof metadata>>();
      const families = new Map<string, "follower" | "session">(),
        profiles = new Set<string>();
      const scan = (
        parent: string,
        visit: (name: string, target: string) => void,
        allowStage = false,
      ): void => {
        const handle = opendirSync(parent, { bufferSize: 1 });
        try {
          for (;;) {
            const entry = handle.readSync();
            if (!entry) break;
            if (entries.size >= limits.maxDirectoryEntries) capacity();
            const target = join(parent, entry.name);
            const key = relative(directory, target);
            if (entries.has(key)) fail("repeated an observed namespace entry");
            const runtimeKind = includeSessions && parent === directory
              ? entry.name === "state.json" || entry.name === "logs.jsonl" ? "file"
                : entry.name === "runtime" || entry.name === "logs" ? "directory" : undefined
              : undefined;
            const stage = allowStage && TELEGRAM_JOURNAL_STAGE_NAME.test(entry.name);
            const guard = allowStage && getTelegramSessionGuardSnapshotName(entry.name);
            entries.set(key, metadata(target, guard ? "file" : runtimeKind, stage));
            if (!stage) visit(entry.name, target);
          }
        } finally {
          handle.closeSync();
        }
      };
      const requireType = (target: string, isDirectory: boolean): void => {
        const value = lstatSync(target);
        if (
          value.isSymbolicLink() ||
          !(isDirectory ? value.isDirectory() : value.isFile()) ||
          (!isDirectory && value.nlink !== 1)
        )
          fail("has a linked or unexpected journal type");
      };
      const evidenceDirectory = (target: string, retained: boolean): void =>
        scan(target, (name, path) => {
          if (
            !(
              retained ? /^abandon-[a-f0-9]{64}\.json$/u : /^\d{16}\.json$/u
            ).test(name)
          )
            fail("has an unclassified journal evidence entry");
          requireType(path, false);
        });
      const session = (target: string): void => {
        const guards = new Map<string, string[]>();
        scan(target, (name, path) => {
          if (name === "recovery" || recordSessionGuardName(guards, name)) return;
          const match =
            /^(?:journal\.[a-f0-9]{16}|inbox)(?:\.([a-z0-9]{1,32}))?\.json(\.(?:segments|retained))?$/u.exec(
              name,
            );
          if (!match || match[1] === "default")
            fail("has an unclassified session journal entry");
          requireType(path, !!match![2]);
          if (match![2]) evidenceDirectory(path, match![2] === ".retained");
          const base = path.replace(/\.(?:segments|retained)$/u, ""),
            familyProfile = match![1] ?? "default";
          profiles.add(familyProfile);
          if (familyProfile === profile && base !== pollingPath)
            families.set(base, "session");
        }, true);
        for (const [snapshot, names] of guards) inspectSessionGuardNames(join(target, snapshot), names);
      };
      scan(directory, (name, target) => {
        // Legacy quarantine folders are disposable housekeeping, never journal authority.
        if (name.toLowerCase() === "recovery") return;
        if (name.toLowerCase() === "sessions") {
          if (!includeSessions)
            fail("requires session-qualified namespace inspection");
          if (name !== "sessions") fail("has a noncanonical session root");
          requireType(target, true);
          scan(target, (sessionName, sessionPath) => {
            if (decodeTelegramSessionDirectoryName(sessionName) === undefined)
              fail("has a noncanonical session directory");
            requireType(sessionPath, true);
            session(sessionPath);
          });
          return;
        }
        if (includeSessions && /^journal\./iu.test(name))
          fail("has a misplaced session journal");
        if (!/inbox/iu.test(name)) return;
        const match = TELEGRAM_FLAT_JOURNAL_NAME.exec(name);
        if (
          !match ||
          match[2] === "default" ||
          (!includeSessions && match[3] === ".retained")
        )
          fail("has a noncanonical journal-like entry");
        requireType(target, !!match![3]);
        if (includeSessions && match![3])
          evidenceDirectory(target, match![3] === ".retained");
        const base = target.replace(/\.(?:segments|retained)$/u, ""),
          familyProfile = match![2] ?? "default";
        profiles.add(familyProfile);
        if (familyProfile === profile && base !== pollingPath)
          families.set(base, match![1] === "inbox" ? "session" : "follower");
      }, true);
      return {
        entries: [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        families: [...families].sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
        profiles: [...profiles].sort(),
      };
    };
    const before = census();
    const sourceInventory = [
      [pollingPath, "polling"],
      ...before.families,
    ] as const;
    const sources: TelegramJournalNamespaceInspection["sources"] = [];
    const retainedInputs: NonNullable<
      TelegramJournalNamespaceInspection["retainedInputs"]
    > = [];
    const accounting = {
      directoryEntries: before.entries.length,
      files: 0,
      bytes: 0,
      work: 0,
    };
    let knownBotId = expected.botId;
    for (const [path, role] of sourceInventory) {
      const remaining = {
        maxFiles: limits.maxFiles - accounting.files,
        maxBytes: limits.maxBytes - accounting.bytes,
        maxWork: limits.maxWork - accounting.work,
        maxEntries: limits.maxEntries,
      };
      if (
        remaining.maxFiles <= 0 ||
        remaining.maxBytes <= 0 ||
        remaining.maxWork <= 0
      )
        capacity();
      const acquire = () =>
        acquireTelegramUpdateJournalFamily(
          {
            directory,
            path,
            profile,
            botIdentity: {
              ...expected,
              ...(knownBotId !== undefined ? { botId: knownBotId } : {}),
            },
            limits: remaining,
          },
          undefined,
          includeSessions,
          includeSessions,
        );
      const acquired = input.withSourceReference
        ? input.withSourceReference(path, acquire)
        : acquire();
      const evidence = acquired.evidence;
      retainedInputs.push(
        ...(acquired.retainedInputs ?? []).map((original) => ({
          ...original,
          journalPath: path,
        })),
      );
      if (
        evidence.kind === "absent" &&
        (role !== "polling" ||
          before.entries.some(
            ([entry]) => entry === polling || entry === `${polling}.segments`,
          ))
      ) {
        fail("lost a discovered journal family");
      }
      if (evidence.kind === "present") {
        knownBotId = evidence.knownBotId;
        accounting.files += evidence.accounting.files;
        accounting.bytes += evidence.accounting.bytes;
      }
      accounting.work +=
        evidence.kind === "present" ? Math.max(1, evidence.accounting.work) : 1;
      sources.push({ role, path, evidence });
    }
    const rootCurrent = (): boolean => {
      const after = metadata(directory);
      return includeSessions
        ? realpathSync(directory) === directory && beforeRoot.dev === after.dev && beforeRoot.ino === after.ino &&
          beforeRoot.mode === after.mode && beforeRoot.uid === after.uid && beforeRoot.gid === after.gid
        : isDeepStrictEqual(beforeRoot, after);
    };
    const namespaceCurrent = (): boolean => {
      try {
        // Every name and journal/evidence metadata is re-counted; root timestamps also reflect unrelated state writes.
        return rootCurrent() && isDeepStrictEqual(before, census()) && rootCurrent();
      } catch {
        return false;
      }
    };
    if (!namespaceCurrent())
      fail("changed observed root namespace or identity");
    return {
      sources,
      accounting,
      ...(includeSessions ? {
        retainedInputs,
        sessionRecipientScope: { directory, profile, botIdentity: expected },
      } : {}),
      ...(knownBotId !== undefined ? { knownBotId } : {}),
    };
  } catch (error) {
    if (error instanceof TelegramUpdateJournalError) throw error;
    throw createJournalError(
      "io",
      directory,
      "could not establish canonical namespace evidence",
      error,
    );
  }
}

/** Whether an update addresses this private-chat Thread anywhere in its payload (message, callback, reaction, …). */
export function doesTelegramJournalUpdateNameThread(
  update: unknown,
  target: { chatId: number; threadId: number },
): boolean {
  const matches = (value: unknown, depth: number): boolean => {
    if (depth > 8 || !value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    if (record.message_thread_id === target.threadId) {
      const chat = record.chat as { id?: unknown } | undefined;
      if (!chat || typeof chat !== "object" || chat.id === target.chatId)
        return true;
    }
    return Object.values(record).some((child) => matches(child, depth + 1));
  };
  return matches(update, 0);
}

/** A button tap alone carries no input, so it never keeps a tab whose inputs are resolved (the in-flight Cancel itself). */
export function isTelegramJournalLoneCallbackUpdate(update: unknown): boolean {
  if (!update || typeof update !== "object") return false;
  const kinds = Object.keys(update).filter((key) => key !== "update_id");
  return kinds.length === 1 && kinds[0] === "callback_query";
}

/** Plain inbound kinds whose address is readable; anything else stays protective. */
const TELEGRAM_CLEANUP_PLAIN_UPDATE_KINDS = [
  "message",
  "edited_message",
  "callback_query",
  "message_reaction",
] as const;

/** Exact creation and first-source evidence from a resolved one-shot Forward frame only. */
export interface TelegramForwardedTabJournalScope {
  journalBindingKey: string;
  updateId: number;
  createdAtMs: number;
}

export function withTelegramThreadCleanupIssuance<T>(
  owned: TelegramLockRuntime<{ cwd: string }>["withOwnedTransport"],
  serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>,
  clear: () => boolean,
  issue: () => T,
): T | "blocked" | undefined {
  // Only pre-entry contention at either guard is an exact unsent veto. Never
  // reinterpret an error from inspection, issuance or guard release as retryable.
  let enteredState = false;
  try {
    return owned(() => {
      enteredState = true;
      let enteredSource = false;
      try {
        return serialize(() => {
          enteredSource = true;
          return clear() ? issue() : "blocked" as const;
        }, "try");
      } catch (error) {
        if (!enteredSource && error instanceof TelegramFileTransactionBusyError) return "blocked" as const;
        throw error;
      }
    }, "try");
  } catch (error) {
    if (!enteredState && error instanceof TelegramFileTransactionBusyError) return "blocked";
    throw error;
  }
}

/** The Worker and Pi use the same bounded namespace and per-family reference lifetime. */
export function prepareTelegramThreadCleanupInspection(
  scope: Omit<Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0], "limits" | "withSourceReference">,
  references: Pick<ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>, "withReference">,
): Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0] {
  return {
    ...scope,
    limits: { ...journalNamespaceLimits },
    withSourceReference(path, operation) {
      return references.withReference({ referenceClass: "operator-disposition",
        recoveryKey: createTelegramUpdateJournalBindingKey({ path, profileName: scope.profile, botIdentity: scope.botIdentity }),
      }, operation);
    },
  };
}

/** Complete-empty protection only; caller holds source serialization through consumption. Never deletion authority. */
export function isTelegramThreadCleanupJournalNamespaceClear(
  input: TelegramJournalNamespaceInspectionInput & {
    requiredJournalBindingKeys: readonly string[];
    withSourceReference: NonNullable<
      TelegramJournalNamespaceInspectionInput["withSourceReference"]
    >;
    /**
     * The tab being cleaned and its own recorded inputs. When given, a plain pending input with no custody that
     * neither names this tab nor belongs to it cannot be delivered here and does not protect it, nor does a plain
     * button tap even in this tab; without it, every non-empty journal protects, as before.
     */
    cleanup?: {
      target: { chatId: number; threadId: number };
      ownInputs: readonly {
        journalBindingKey: string;
        updateIds: readonly number[];
      }[];
      forwardedTab?: TelegramForwardedTabJournalScope;
    };
  },
): boolean {
  if (
    !input.requiredJournalBindingKeys.length ||
    input.requiredJournalBindingKeys.length > input.limits.maxDirectoryEntries
  )
    throw new Error(
      "Telegram temporary cleanup requires bounded exact journal references.",
    );
  const requiredPaths = new Set<string>();
  for (const key of input.requiredJournalBindingKeys) {
    const path = getTelegramUpdateJournalBindingPath(key);
    const identities = [
      input.botIdentity,
      { tokenSha256: input.botIdentity.tokenSha256 },
    ];
    if (
      !path ||
      !identities.some(
        (botIdentity) =>
          key ===
          createTelegramUpdateJournalBindingKey({
            path,
            profileName: input.profile,
            botIdentity,
          }),
      )
    )
      throw new Error(
        "Telegram temporary cleanup has foreign or malformed journal references.",
      );
    requiredPaths.add(path);
  }
  const namespace = inspectTelegramSessionJournalNamespace(input);
  if (
    namespace.sources.filter((source) => source.role === "polling").length !==
      1 ||
    [...requiredPaths].some(
      (path) =>
        !namespace.sources.some(
          (source) =>
            source.path === path && source.evidence.kind === "present",
        ),
    )
  )
    return false;
  const cleanup = input.cleanup;
  const ownPaths = new Map<string, Set<number>>();
  for (const own of cleanup?.ownInputs ?? []) {
    const path = getTelegramUpdateJournalBindingPath(own.journalBindingKey);
    if (!path) return false;
    const ids = ownPaths.get(path) ?? new Set<number>();
    for (const id of own.updateIds) ids.add(id);
    ownPaths.set(path, ids);
  }
  const unconfirmed = namespace.retainedInputs?.filter(original => original.state !== "committed");
  if (unconfirmed?.length) {
    const tab = cleanup?.forwardedTab;
    const pollingPath = namespace.sources.find(source => source.role === "polling")!.path;
    if (!cleanup || !tab || !input.requiredJournalBindingKeys.includes(tab.journalBindingKey) ||
        getTelegramUpdateJournalBindingPath(tab.journalBindingKey) !== pollingPath ||
        !cleanup.ownInputs.some(group => group.journalBindingKey === tab.journalBindingKey && group.updateIds.includes(tab.updateId)) ||
        !isSafePositiveInteger(tab.createdAtMs)) return false;
    const activeIds = new Set<number>();
    for (const { evidence } of namespace.sources)
      if (evidence.kind === "present") for (const entry of evidence.file.entries) activeIds.add(entry.updateId);
    const ownIds = new Set(cleanup.ownInputs.flatMap(group => group.updateIds));
    // Clear only this tab's protection. The archive remains unconfirmed in every other consumer.
    if (unconfirmed.some(original => {
      const address = original.waitingTextAddress;
      return !address || original.journalPath !== pollingPath || original.journalBindingKey !== tab.journalBindingKey ||
        original.updateId >= tab.updateId || ownIds.has(original.updateId) || activeIds.has(original.updateId) ||
        address.chatId !== cleanup.target.chatId || address.threadId === cleanup.target.threadId ||
        address.authorizedAtMs >= tab.createdAtMs;
    })) return false;
  }
  // Custody-bearing, failed or unreadable work protects every tab: its reply target is not its message address.
  const isUnrelatedPlainInput = (
    entry: TelegramUpdateJournalEntry,
    path: string,
  ): boolean => {
    const kinds = Object.keys(entry.update).filter(
      (key) => key !== "update_id",
    );
    return (
      !!cleanup &&
      entry.state === "pending" &&
      !entry.queueOwner &&
      !entry.queueReceiptId &&
      !entry.queueKind &&
      !entry.queueHandoff &&
      !entry.inputClaim &&
      !("inputProvenance" in entry) &&
      !entry.failure &&
      kinds.length === 1 &&
      (TELEGRAM_CLEANUP_PLAIN_UPDATE_KINDS as readonly string[]).includes(
        kinds[0]!,
      ) &&
      (isTelegramJournalLoneCallbackUpdate(entry.update) ||
        !doesTelegramJournalUpdateNameThread(entry.update, cleanup.target)) &&
      !ownPaths.get(path)?.has(entry.updateId)
    );
  };
  return namespace.sources.every(
    (source) =>
      source.evidence.kind === "absent" ||
      source.evidence.file.entries.every((entry) =>
        isUnrelatedPlainInput(entry, source.path),
      ),
  );
}

/** Demand-driven recovery only; caller holds temporary-cleanup admission. Never a deletion grant. */
export function recoverTelegramThreadCleanupDeadQueueOwners(
  input: Parameters<typeof isTelegramThreadCleanupJournalNamespaceClear>[0] & {
    recoveryOwner: TelegramUpdateJournalQueueOwnerIdentity;
    isCurrent: () => boolean;
    withSourceSerialization: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
    getQueueProcessLiveness?: TelegramUpdateJournalStoreOptions["getQueueProcessLiveness"];
  },
): number {
  input.withSourceSerialization.assertRoot?.(input.directory);
  return input.withSourceSerialization(() => {
    const assertCurrent = () => {
      if (!input.isCurrent()) throw new Error("Temporary cleanup queue recovery lost authority.");
    };
    assertCurrent();
    if (!input.cleanup) return 0;
    // Validate exact references and complete namespace coverage before considering any mutation.
    if (isTelegramThreadCleanupJournalNamespaceClear(input)) return 0;
    const namespace = inspectTelegramSessionJournalNamespace(input);
    if (namespace.retainedInputs?.some(value => value.state !== "committed") ||
        input.requiredJournalBindingKeys.some(key => !namespace.sources.some(source =>
          source.path === getTelegramUpdateJournalBindingPath(key) && source.evidence.kind === "present"))) return 0;
    const plans: Array<{ path: string; recovery: TelegramUpdateJournalDeadQueueOwnerRecoveryInput }> = [];
    for (const source of namespace.sources) {
      if (source.evidence.kind !== "present") continue;
      const file = source.evidence.file;
      if (file.version !== TELEGRAM_UPDATE_JOURNAL_VERSION) continue;
      const groups = new Map<string, TelegramUpdateJournalEntry[]>();
      for (const entry of file.entries) {
        if (!entry.queueReceiptId) continue;
        const group = groups.get(entry.queueReceiptId) ?? [];
        group.push(entry);
        groups.set(entry.queueReceiptId, group);
      }
      for (const group of groups.values()) {
        const entry = group[0]!;
        if (entry.state !== "queued" || !entry.queueReceiptId || !entry.queueOwner ||
            !entry.queueKind || entry.queueHandoff || entry.inputClaim) continue;
        if (group.some(value => value.state !== "queued" || value.queueHandoff || value.inputClaim ||
            value.queueKind !== entry.queueKind || !isDeepStrictEqual(value.queueOwner, entry.queueOwner))) continue;
        plans.push({ path: source.path, recovery: {
          queueKind: entry.queueKind, receiptId: entry.queueReceiptId,
          sourceUpdateIds: group.map(value => value.updateId).sort((a, b) => a - b),
          deadOwner: cloneJournalQueueOwner(entry.queueOwner), recoveryOwner: { ...input.recoveryOwner },
        } });
      }
    }
    const liveness = input.getQueueProcessLiveness ?? getTelegramProcessLiveness;
    const dead = plans.filter(plan => {
      assertCurrent();
      const result = liveness(plan.recovery.deadOwner);
      assertCurrent();
      return result === "dead";
    });
    let removed = 0;
    for (const plan of dead) {
      assertCurrent();
      removed += input.withSourceReference(plan.path, () => {
        const journal = openRecoveryStore(input.withSourceSerialization, {
          path: plan.path, profileName: input.profile, botIdentity: input.botIdentity,
          queueRuntimeIdentity: input.recoveryOwner,
          sourceAccess: { directory: dirname(plan.path), limits: input.limits },
          getQueueProcessLiveness(owner) {
            assertCurrent();
            const result = liveness(owner);
            assertCurrent();
            return result;
          },
          withWriterAdmission(operation) { assertCurrent(); return operation(); },
        }, assertCurrent);
        // The journal transaction rechecks whole-group identity, absence of handoff and fresh process-death proof.
        return journal.recoverDeadQueueOwner(plan.recovery).recoveredUpdateIds.length;
      });
    }
    assertCurrent();
    return removed;
  }, "try");
}

function cloneEntry(
  entry: TelegramUpdateJournalEntry,
): TelegramUpdateJournalEntry {
  return {
    ...entry,
    update: structuredClone(entry.update),
    ...(entry.privateTextReply ? { privateTextReply: structuredClone(entry.privateTextReply) } : {}),
    ...(entry.inputClaim
      ? { inputClaim: structuredClone(entry.inputClaim) }
      : {}),
    ...(entry.inputProvenance
      ? { inputProvenance: structuredClone(entry.inputProvenance) }
      : {}),
    ...(entry.queueOwner
      ? { queueOwner: cloneJournalQueueOwner(entry.queueOwner) }
      : {}),
    ...(entry.queueHandoff
      ? { queueHandoff: cloneJournalQueueHandoff(entry.queueHandoff) }
      : {}),
    ...(entry.failure ? { failure: { ...entry.failure } } : {}),
    ...(entry.routingInput ? { routingInput: structuredClone(entry.routingInput) } : {}),
  };
}

function cloneFile(file: TelegramUpdateJournalFile): TelegramUpdateJournalFile {
  return {
    version: file.version,
    ...(file.revision !== undefined ? { revision: file.revision } : {}),
    ...(file.acceptedThroughUpdateId !== undefined
      ? { acceptedThroughUpdateId: file.acceptedThroughUpdateId }
      : {}),
    ...(file.emptyProbeStop ? { emptyProbeStop: { ...file.emptyProbeStop } } : {}),
    ...(file.pollingBatch ? { pollingBatch: file.pollingBatch.map(item => ({ ...item })) } : {}),
    profile: file.profile,
    botIdentity: { ...file.botIdentity },
    entries: file.entries.map(cloneEntry),
    ...(file.sourceCompletions?.length
      ? {
          sourceCompletions: file.sourceCompletions.map((completion) => ({
            ...completion,
          })),
        }
      : {}),
    ...(file.operatorDispositions?.length
      ? {
          operatorDispositions: file.operatorDispositions.map(
            (disposition) => ({ ...disposition }),
          ),
        }
      : {}),
  };
}

function serializeJournalFile(file: TelegramUpdateJournalCodecFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

function getTelegramUpdateJournalSegmentDirectory(path: string): string {
  return `${path}.segments`;
}

function getTelegramUpdateJournalSegmentPath(
  path: string,
  revision: number,
): string {
  return join(
    getTelegramUpdateJournalSegmentDirectory(path),
    `${String(revision).padStart(16, "0")}.json`,
  );
}

function publishTelegramUpdateJournalSegmentUnlocked(
  path: string,
  segment: TelegramUpdateJournalCodecSegment,
  onPublicationBoundary?: TelegramUpdateJournalStoreOptions["onPublicationBoundary"],
): TelegramUpdateJournalSegmentPublicationResult {
  const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
  const segmentPath = getTelegramUpdateJournalSegmentPath(
    path,
    segment.revision,
  );
  const serialized = `${JSON.stringify(segment, null, 2)}\n`;
  mkdirSync(segmentDirectory, { recursive: true, mode: 0o700 });
  const revisions = readdirSync(segmentDirectory)
    .flatMap((name) => {
      const match = name.match(/^(\d{16})\.json$/u);
      return match ? [Number(match[1])] : [];
    })
    .filter(Number.isSafeInteger);
  let snapshotRevision = 0;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    snapshotRevision =
      parseJournalFile(parsed, path, segment.version).revision ?? 0;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ENOENT") throw error;
  }
  const latestRevision = Math.max(snapshotRevision, ...revisions, 0);
  if (latestRevision >= segment.revision) {
    try {
      if (readFileSync(segmentPath, "utf8") === serialized) {
        return {
          path: segmentPath,
          revision: segment.revision,
          serializedBytes: Buffer.byteLength(serialized),
        };
      }
    } catch {
      // A compacted snapshot may already contain this revision.
    }
    throw new Error("Telegram update journal segment revision conflicts.");
  }
  if (latestRevision !== segment.previousRevision) {
    throw new Error("Telegram update journal segment revision has a gap.");
  }
  writeJournalFile(path, serialized, onPublicationBoundary, segmentPath);
  return {
    path: segmentPath,
    revision: segment.revision,
    serializedBytes: Buffer.byteLength(serialized),
  };
}

const SESSION_JOURNAL_SNAPSHOT = /^(?:journal\.[a-f0-9]{16}|inbox)(?:\.(?!default\.)[a-z0-9]{1,32})?\.json$/u;
const JOURNAL_MUTEX_SUFFIX = ".mutex.sqlite";
const SESSION_GUARD_GENERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const heldJournalSources = new Set<string>();

function isSessionJournal(path: string): boolean {
  return basename(dirname(dirname(path))) === "sessions" && SESSION_JOURNAL_SNAPSHOT.test(basename(path));
}

export function getTelegramSessionGuardSnapshotName(name: string): string | undefined {
  const mutex = name.endsWith("-journal") ? name.slice(0, -8) : name;
  if (isTelegramSessionPollingMutexName(name)) return mutex.slice(0, -JOURNAL_MUTEX_SUFFIX.length);
  if (!mutex.endsWith(JOURNAL_MUTEX_SUFFIX)) return undefined;
  const stem = mutex.slice(0, -JOURNAL_MUTEX_SUFFIX.length), split = stem.lastIndexOf(".");
  const snapshot = stem.slice(0, split);
  if (snapshot.startsWith("journal.") && SESSION_JOURNAL_SNAPSHOT.test(snapshot) &&
      SESSION_GUARD_GENERATION.test(stem.slice(split + 1))) return snapshot;
}

function recordSessionGuardName(guards: Map<string, string[]>, name: string): boolean {
  const snapshot = getTelegramSessionGuardSnapshotName(name);
  if (!snapshot) return false;
  const names = guards.get(snapshot);
  if (names) names.push(name);
  else guards.set(snapshot, [name]);
  return true;
}

/** SQLite files are metadata only. Only one mutex and its own rollback sidecar can describe a family. */
function inspectSessionGuardNames(path: string, names: readonly string[]): string | undefined {
  if (!names.length) return undefined;
  const mutexName = names.find(name => name.endsWith(JOURNAL_MUTEX_SUFFIX));
  if (!mutexName || names.length > 2 || names.some(name => name !== mutexName && name !== `${mutexName}-journal`))
    throw createJournalError("conflict", path, "has an unclassified journal guard generation");
  for (const name of names) {
    const file = join(dirname(path), name);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat && name !== mutexName) continue; // SQLite may have just closed its rollback sidecar.
    if (!stat?.isFile() || stat.nlink !== 1n || !isTelegramOwnerControlled(stat))
      throw createJournalError("conflict", file, "requires a single owner-controlled journal guard");
  }
  return join(dirname(path), mutexName);
}

function inspectSessionRecipientGuard(path: string): string | undefined {
  const parent = dirname(path), snapshot = basename(path), prefix = `${snapshot}.`;
  if (!lstatSync(parent, { throwIfNoEntry: false })) return undefined;
  observeJournalPublicationDirectory(parent);
  const handle = opendirSync(parent);
  const names: string[] = [];
  try {
    for (let entry; (entry = handle.readSync());) {
      if (!entry.name.toLowerCase().startsWith(prefix) || !/\.mutex\.sqlite(?:-journal)?$/iu.test(entry.name)) continue;
      if (getTelegramSessionGuardSnapshotName(entry.name) !== snapshot || names.length === 2)
        throw createJournalError("conflict", path, "has an unclassified journal guard generation");
      names.push(entry.name);
    }
  } finally { handle.closeSync(); }
  return inspectSessionGuardNames(path, names);
}

function assertJournalSourceHeld(path: string): void {
  if (!heldJournalSources.has(join(getTelegramUpdateJournalRoot(path), "runtime", JOURNAL_SOURCE_MUTEX)))
    throw createJournalError("conflict", path, "requires source exclusion before opening a session journal guard");
}

/** Read-only locator for the current guard; never creates a generation. */
export function getTelegramJournalFamilyMutexPath(path: string): string {
  const root = getTelegramUpdateJournalRoot(path);
  if (isSessionJournal(path)) {
    if (basename(path).startsWith("inbox.")) return `${path}${JOURNAL_MUTEX_SUFFIX}`;
    const mutex = inspectSessionRecipientGuard(path);
    if (!mutex) throw createJournalError("conflict", path, "has no published session journal guard");
    return mutex;
  }
  // Flat families keep their stable guard in runtime/. Fold aliases before choosing a name.
  const key = relative(root, path).normalize("NFC").toUpperCase().normalize("NFC");
  const flatName = key.toLowerCase();
  const match = TELEGRAM_FLAT_JOURNAL_NAME.exec(flatName);
  if (match && !match[3]) return join(root, "runtime", `${flatName}${JOURNAL_MUTEX_SUFFIX}`);
  const digest = createHash("sha256").update(key).digest("hex");
  return join(root, "runtime", `journal-family.${digest}${JOURNAL_MUTEX_SUFFIX}`);
}

function withJournalMutex<T>(mutex: string, operation: () => T): T {
  const attempt = tryTelegramSqliteTransaction(mutex, operation);
  if (!attempt.acquired) throw new TelegramFileTransactionBusyError(`Telegram journal family SQLite mutex is busy: ${mutex}`);
  return attempt.result;
}

/** Standalone publications and stores open and close the guard inside source exclusion. */
export function withTelegramJournalFamilyTransaction<T>(path: string, operation: () => T): T {
  if (!isSessionJournal(path)) return withJournalMutex(getTelegramJournalFamilyMutexPath(path), operation);
  assertJournalSourceHeld(path);
  // Validate existing ancestors before SQLite can create the session directory.
  const parent = dirname(path);
  if (lstatSync(parent, { throwIfNoEntry: false })) observeJournalPublicationDirectory(parent);
  else if (lstatSync(dirname(parent), { throwIfNoEntry: false })) observeJournalPublicationDirectory(dirname(parent));
  const mutex = basename(path).startsWith("inbox.") ? `${path}${JOURNAL_MUTEX_SUFFIX}`
    : inspectSessionRecipientGuard(path) ?? `${path}.${randomUUID()}${JOURNAL_MUTEX_SUFFIX}`;
  return withJournalMutex(mutex, operation);
}

/** The outer source stays held through guard close and unlink. */
export function retireTelegramSessionJournalFamily(path: string, remove: () => boolean): boolean {
  if (!isSessionJournal(path) || !basename(path).startsWith("journal."))
    throw createJournalError("conflict", path, "is not a sweepable journal family");
  assertJournalSourceHeld(path);
  const mutex = inspectSessionRecipientGuard(path);
  if (!mutex) return remove();
  if (!withJournalMutex(mutex, remove)) return false;
  // SQLite can leave a cold rollback sidecar after abrupt death. Acquisition has resolved
  // any hot transaction, and the source guard still excludes all new opens.
  rmSync(`${mutex}-journal`, { force: true });
  unlinkSync(mutex);
  return true;
}

/** Best-effort cleanup; only the caller's fresh State proof grants retirement authority. */
export function discardRetiredTelegramSessionJournal(input: {
  directory: string;
  path: string;
  botIdentity: TelegramUpdateJournalBotIdentity;
  serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
  stillRetired: () => boolean;
}): boolean {
  const { directory, path, botIdentity, serialize, stillRetired } = input;
  const attempt = rootedSourceAttempts.get(serialize);
  const match = /^journal\.[a-f0-9]{16}(?:\.(?!default\.)([a-z0-9]{1,32}))?\.json$/u.exec(basename(path));
  if (!attempt || !match || !isSessionJournal(path)) return false;
  try {
    if (getTelegramUpdateJournalRoot(path) !== directory) return false;
    serialize.assertRoot!(directory, dirname(path));
    const result = attempt(() => {
      const parent = dirname(path);
      serialize.assertRoot!(directory, parent);
      if (!lstatSync(parent, { throwIfNoEntry: false })) return stillRetired() === true;
      observeJournalPublicationDirectory(parent);
      const snapshot = basename(path), segmentsDir = `${path}.segments`, retainedDir = `${path}.retained`;
      const allowed = new Set([snapshot, basename(segmentsDir), basename(retainedDir)]);
      for (const name of readdirSync(parent)) {
        const folded = name.toLowerCase();
        if ((folded === snapshot || folded.startsWith(`${snapshot}.`)) && !allowed.has(name) &&
            getTelegramSessionGuardSnapshotName(name) !== snapshot) return false;
      }
      return retireTelegramSessionJournalFamily(path, () => {
        const inspected = acquireTelegramUpdateJournalFamily({ directory, path, botIdentity, profile: match[1] ?? TELEGRAM_DEFAULT_PROFILE_NAME,
          limits: { maxFiles: 1024, maxBytes: TELEGRAM_UPDATE_JOURNAL_MAX_BYTES * 2,
            maxEntries: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES, maxWork: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES * 1024 },
        }, undefined, true, true, true);
        if (inspected.retainedInputs?.length || (inspected.evidence.kind === "present" && (
          inspected.evidence.file.operatorDispositions?.length || inspected.evidence.file.sourceCompletions?.length ||
          inspected.evidence.file.entries.some(entry => entry.inputClaim || entry.inputProvenance || entry.privateTextReply ||
            entry.queueHandoff || entry.queueOwner?.handoffId)))) return false;
        if (stillRetired() !== true) return false;
        serialize.assertRoot!(directory, parent);
        inspected.assertCurrent();
        for (const segment of inspected.segments.slice().reverse()) unlinkSync(join(segmentsDir, segment.name));
        for (const folder of [segmentsDir, retainedDir]) {
          if (lstatSync(folder, { throwIfNoEntry: false })) rmdirSync(folder);
        }
        if (inspected.evidence.kind === "present") unlinkSync(path);
        return true;
      });
    });
    return result.acquired && result.result;
  } catch {
    return false;
  }
}

export function publishTelegramUpdateJournalSegment(
  path: string,
  segment: TelegramUpdateJournalSegment,
): TelegramUpdateJournalSegmentPublicationResult {
  if (
    segment.version !== TELEGRAM_UPDATE_JOURNAL_VERSION ||
    !isSafePositiveInteger(segment.revision) ||
    segment.previousRevision !== segment.revision - 1 ||
    !isNonEmptyString(segment.profile) ||
    !Array.isArray(segment.upsertedEntries) ||
    !Array.isArray(segment.removedUpdateIds)
  ) {
    throw new Error("Telegram update journal segment is invalid.");
  }
  const { assertStorage, underNamespace } = bindJournalStorage(path, undefined);
  return underNamespace(() => {
    assertStorage();
    return withTelegramJournalFamilyTransaction(path, () => publishTelegramUpdateJournalSegmentUnlocked(path, segment));
  });
}

function normalizeCapacityLimit(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(
      `Telegram update journal ${label} must be a positive integer.`,
    );
  }
  return resolved;
}

function identitiesMatch(
  left: TelegramUpdateJournalBotIdentity,
  right: TelegramUpdateJournalBotIdentity,
): boolean {
  if (
    left.botId !== undefined &&
    right.botId !== undefined &&
    left.botId !== right.botId
  ) {
    return false;
  }
  return (
    (left.botId !== undefined && left.botId === right.botId) ||
    left.tokenSha256 === right.tokenSha256
  );
}

function mergeBotIdentity(
  stored: TelegramUpdateJournalBotIdentity,
  current: TelegramUpdateJournalBotIdentity,
): TelegramUpdateJournalBotIdentity {
  return {
    ...(current.botId !== undefined
      ? { botId: current.botId }
      : stored.botId !== undefined
        ? { botId: stored.botId }
        : {}),
    tokenSha256: current.tokenSha256,
  };
}

function createPendingRetentionReference(input: {
  path: string;
  journalBindingKey: string;
  entry: TelegramUpdateJournalEntry;
  maxBytes: number;
}) {
  const { path, journalBindingKey, entry, maxBytes } = input;
  const evidenceSha256 = createHash("sha256")
    .update(JSON.stringify({ journalBindingKey, entry }))
    .digest("hex");
  const failureId = `abandon-${evidenceSha256}`;
  const retainedDirectory = `${path}.retained`;
  const retainedPath = join(retainedDirectory, `${failureId}.json`);
  const read = (): TelegramUpdateJournalRetainedInput | undefined => {
    let directory;
    try {
      directory = lstatSync(retainedDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      throw createJournalError(
        "invalid",
        retainedDirectory,
        "retention directory is not a regular directory",
      );
    }
    let stat;
    try {
      stat = lstatSync(retainedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > maxBytes + 4096
    ) {
      throw createJournalError(
        "invalid",
        retainedPath,
        "retained input is not a bounded regular file",
      );
    }
    const retained: unknown = JSON.parse(readFileSync(retainedPath, "utf8"));
    if (!isRecord(retained))
      throw createJournalError(
        "invalid",
        retainedPath,
        "retained input is not an evidence record",
      );
    const disposition = validateJournalOperatorDisposition(
      retained.requestedDisposition,
      retainedPath,
    );
    if (
      !("dispositionKind" in disposition) ||
      disposition.dispositionKind !== "legacy-custody" ||
      disposition.failureId !== failureId ||
      disposition.updateId !== entry.updateId ||
      disposition.action !== "discard" ||
      disposition.evidenceSha256 !== evidenceSha256 ||
      !isDeepStrictEqual(retained, {
        version: 1,
        kind: "pending-input-retention",
        journalBindingKey,
        entry,
        requestedDisposition: disposition,
      })
    ) {
      throw createJournalError(
        "conflict",
        retainedPath,
        "retained input does not match abandonment evidence",
      );
    }
    return {
      version: 1,
      kind: "pending-input-retention",
      journalBindingKey,
      entry,
      requestedDisposition: disposition,
    };
  };
  return { evidenceSha256, failureId, retainedPath, read };
}

function isUnclaimedOperatorMessage(entry: TelegramUpdateJournalEntry, chatId: number) {
  const message = entry.update.message;
  return !entry.preApprovalExcluded && !entry.queueKind && !entry.queueReceiptId && !entry.queueOwner &&
    !entry.queueHandoff && !entry.inputClaim && !entry.inputProvenance && !entry.privateTextReply && !entry.failure &&
    Object.keys(entry.update).length === 2 && isRecord(message) &&
    isSafePositiveInteger(message.message_id) &&
    isRecord(message.chat) && message.chat.type === "private" && message.chat.id === chatId &&
    isRecord(message.from) && message.from.id === chatId && message.from.is_bot === false;
}

function isRetainableTextCarrier(entry: TelegramUpdateJournalEntry, chatId: number) {
  const message = entry.update.message;
  return isUnclaimedOperatorMessage(entry, chatId) && isRecord(message) && typeof message.text === "string" &&
    hasOnlyKeys(message, ["chat", "date", "entities", "from", "is_topic_message", "message_id", "message_thread_id", "reply_to_message", "text"]);
}

/** Shape only. Album membership requires whole-group admission by the transport. */
export function isTelegramUnquotedAllAttachment(entry: TelegramUpdateJournalEntry, operator: number) {
  const message = entry.update.message;
  if (entry.state !== "pending" || !isSafePositiveInteger(operator) || !isUnclaimedOperatorMessage(entry, operator) ||
      !isRecord(message)) return false;
  const album = "media_group_id" in message;
  if (album && (typeof message.media_group_id !== "string" || !message.media_group_id.trim())) return false;
  const kind = (album ? ["document", "photo", "video", "audio"]
    : ["animation", "audio", "document", "photo", "sticker", "video", "video_note", "voice"]).find(key => key in message);
  if (!kind || (message.caption !== undefined && typeof message.caption !== "string")) return false;
  const keys = ["chat", "date", "from", "message_id", "caption", "caption_entities", "media_group_id", kind];
  // Telegram also exposes the same animation as a document for compatibility.
  if (kind === "animation" && isRecord(message.animation) && isRecord(message.document) &&
      message.animation.file_id === message.document.file_id) keys.push("document");
  if (kind === "photo" || kind === "video" || kind === "animation") {
    if (message.show_caption_above_media === true) keys.push("show_caption_above_media");
    if (message.has_media_spoiler === true) keys.push("has_media_spoiler");
  }
  if (!hasOnlyKeys(message, keys)) return false;
  const files = kind === "photo" ? message.photo : [message[kind]];
  return Array.isArray(files) && files.length > 0 && files.every(file =>
    isRecord(file) && typeof file.file_id === "string" && !!file.file_id.trim());
}

/** Shape only: neither a fresh polling receipt nor a grant to route a historical entry. */
export function isTelegramUnquotedAllText(entry: TelegramUpdateJournalEntry, operator: number) {
  const message = entry.update.message;
  return entry.state === "pending" && isSafePositiveInteger(operator) && isRetainableTextCarrier(entry, operator) &&
    isRecord(message) && message.message_thread_id === undefined && message.is_topic_message === undefined &&
    message.reply_to_message === undefined;
}

/** Presentation eligibility only. The clock, callback and original must still match at disposition. */
export function canRetainTelegramRoutingText(entry: TelegramUpdateJournalEntry, operator: number, nowMs = Date.now()) {
  return entry.routingInput ? !!projectWaitingRoutingText(entry, `telegram-owner:${operator}`, nowMs) : isCancellableText(entry, operator);
}

function isCancellableText(entry: TelegramUpdateJournalEntry, operator: number) {
  const message = entry.update.message;
  if (!isRecord(message)) return false;
  if (message.message_thread_id === undefined) return message.text === "/start" && isTelegramUnquotedAllText(entry, operator);
  return entry.state === "pending" && isSafePositiveInteger(operator) && isRetainableTextCarrier(entry, operator) &&
    isSafePositiveInteger(message.message_thread_id) && message.is_topic_message === true && message.reply_to_message === undefined &&
    typeof message.text === "string" && !!message.text.trim() && !message.text.trimStart().startsWith("/");
}

function projectWaitingTextAddress(
  entry: TelegramUpdateJournalEntry,
  disposition: Pick<TelegramUpdateJournalLegacyCustodyDisposition, "operatorAuthorityId" | "authorizedAtMs">,
): TelegramUpdateJournalRetentionInspection["retainedInputs"][number]["waitingTextAddress"] {
  const message = entry.update.message, lifetime = entry.routingInput, chooser = lifetime?.chooser;
  // Exclude unknown carriers, custody, and any evidence that the original could already have routed.
  if (lifetime?.phase !== "waiting" || !chooser || !isSafePositiveInteger(chooser.chatId) || chooser.threadId === undefined ||
      disposition.authorizedAtMs < lifetime.publishedAtMs || !isRecord(message) || !isRetainableTextCarrier(entry, chooser.chatId) ||
      lifetime.operatorUserId !== chooser.chatId || disposition.operatorAuthorityId !== `telegram-owner:${chooser.chatId}`)
    return undefined;
  if (message.message_thread_id === undefined) {
    if (message.is_topic_message !== undefined || message.reply_to_message !== undefined) return undefined;
  } else {
    if (message.message_thread_id !== chooser.threadId || message.is_topic_message !== true) return undefined;
    const reply = message.reply_to_message;
    if (reply !== undefined && (!isRecord(reply) || !isRecord(reply.chat) || reply.chat.id !== chooser.chatId ||
        reply.message_thread_id !== chooser.threadId || reply.reply_to_message !== undefined || reply.external_reply !== undefined)) return undefined;
  }
  return { chatId: chooser.chatId, threadId: chooser.threadId, authorizedAtMs: disposition.authorizedAtMs };
}

/** Projects body-free locator facts only after the caller has validated committed original retention. */
function projectCommittedAbandonmentTarget(
  entry: TelegramUpdateJournalEntry,
  operatorAuthorityId: string,
): TelegramUpdateJournalAbandonedPendingEvidence["originalTarget"] {
  const update = entry.update, message = update.message;
  // Only an original human bot-chat message supplies this locator. Other cancellation proofs remain useful,
  // but callbacks, business/edited/ambiguous envelopes cannot lend their display target to orphan cleanup.
  return Object.keys(update).length === 2 && "update_id" in update && "message" in update &&
    isRecord(message) && isRecord(message.chat) && isRecord(message.from) &&
    message.chat.type === "private" && isSafePositiveInteger(message.chat.id) &&
    message.from.id === message.chat.id && message.from.is_bot === false &&
    operatorAuthorityId === `telegram-owner:${message.chat.id}` &&
    message.business_connection_id === undefined && message.sender_chat === undefined &&
    isSafePositiveInteger(message.message_thread_id) && isSafePositiveInteger(message.message_id)
    ? Object.freeze({ chatId: message.chat.id, threadId: message.message_thread_id, messageId: message.message_id,
        sourceSha256: createTelegramUpdateJournalEntryDigest(entry).sourceSha256 })
    : undefined;
}

const TELEGRAM_JOURNAL_STAGE_PREFIX = ".pt-journal-";
const TELEGRAM_JOURNAL_STAGE_NAME = /^\.pt-journal-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/u;

function isTelegramJournalStageFile(stat: BigIntStats): boolean {
  return stat.isFile() && stat.nlink === 1n && isTelegramOwnerPrivate(stat);
}

function observeJournalPublicationDirectory(destination: string): BigIntStats {
  const view = lstatSync(destination, { bigint: true });
  if (!view.isDirectory() || !isTelegramOwnerControlled(view) || realpathSync(destination) !== destination)
    throw createJournalError("conflict", destination, "requires a canonical owner-controlled journal directory");
  return view;
}

function writeJournalFile(
  path: string,
  serialized: string,
  onPublicationBoundary?: TelegramUpdateJournalStoreOptions["onPublicationBoundary"],
  target = path,
): void {
  const staging = dirname(path), destination = dirname(target);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  onPublicationBoundary?.("before-write", target);
  // Stay with the exact source's session, but outside evidence subtrees that reset and sweep remove.
  const before = observeJournalPublicationDirectory(staging);
  const parent = destination === staging ? before : observeJournalPublicationDirectory(destination);
  if (before.dev !== parent.dev)
    throw createJournalError("conflict", destination, "requires staging on the publication filesystem");
  const tempPath = join(staging, `${TELEGRAM_JOURNAL_STAGE_PREFIX}${randomUUID()}.tmp`);
  const fd = openSync(tempPath, "wx", 0o600);
  let file: BigIntStats | undefined;
  const ownsTemp = () => {
    const after = observeJournalPublicationDirectory(staging);
    if (before.dev !== after.dev || before.ino !== after.ino) return false;
    const current = lstatSync(tempPath, { bigint: true, throwIfNoEntry: false });
    return file && current && isTelegramJournalStageFile(current) &&
      current.dev === before.dev && current.ino === file.ino && current.dev === file.dev;
  };
  try {
    try {
      file = fstatSync(fd, { bigint: true });
      writeFileSync(fd, serialized, "utf8");
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    onPublicationBoundary?.("after-write-before-rename", target);
    const after = destination === staging ? undefined : observeJournalPublicationDirectory(destination);
    if ((after && (after.dev !== parent.dev || after.ino !== parent.ino)) || !ownsTemp())
      throw createJournalError("conflict", target, "publication storage changed");
    // A mount boundary may still reject rename despite equal device numbers. Never copy or restage.
    if (!renameTelegramPathWithRetry(tempPath, target))
      throw new Error("Temporary journal file disappeared before publication.");
  } catch (error) {
    try {
      if (ownsTemp()) unlinkSync(tempPath);
    } catch {
      // Unpublished private residue is not journal evidence. Preserve the original failure.
    }
    throw error;
  }
}

function getTelegramUpdateJournalRoot(path: string): string {
  if (!isNonEmptyString(path)) {
    throw new Error("Telegram update journal requires a path.");
  }
  if (!isAbsolute(path) || resolve(path) !== path)
    throw createJournalError("conflict", path, "requires a canonical journal path");
  const parent = dirname(path);
  const grandparent = dirname(parent);
  if (basename(grandparent) !== "sessions") return parent;
  if (decodeTelegramSessionDirectoryName(basename(parent)) === undefined)
    throw createJournalError("conflict", path, "requires a canonical session directory");
  return dirname(grandparent);
}

/** Stable profile+bot polling source scope; independent of the current polling host path or session folder. */
export function getTelegramUpdateJournalLowCursorStopPath(input: {
  path: string;
  profileName?: string;
  botIdentity: TelegramUpdateJournalBotIdentity;
}): string {
  if (!isNonEmptyString(input.path)) {
    throw new Error("Telegram low-cursor stop requires a journal path.");
  }
  const profile = input.profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  if (!isNonEmptyString(profile)) {
    throw new Error("Telegram low-cursor stop requires a profile.");
  }
  const botIdentity = validateBotIdentity(input.botIdentity, input.path);
  const profileHash = createHash("sha256").update(profile).digest("hex");
  return join(
    getTelegramUpdateJournalRoot(input.path),
    "journals",
    `low-cursor-stop.${profileHash}.${botIdentity.tokenSha256}.json`,
  );
}

function validateLowCursorStopShape(
  value: unknown,
  path: string,
): TelegramUpdateJournalLowCursorStop {
  if (
    !isRecord(value) ||
    !isSafeNonNegativeInteger(value.savedCursor) ||
    !isSafeNonNegativeInteger(value.first) ||
    !isSafeNonNegativeInteger(value.last) ||
    !isSafePositiveInteger(value.count) ||
    value.first > value.last ||
    value.first > value.savedCursor ||
    (value.count === 1 && value.first !== value.last) ||
    value.count > 100 || value.count > value.last - value.first + 1
  ) {
    throw createJournalError("invalid", path, "has invalid low-cursor stop evidence");
  }
  return {
    savedCursor: value.savedCursor,
    first: value.first,
    last: value.last,
    count: value.count,
  };
}

function recordPollingStop(
  path: string, profile: string, expectedIdentity: TelegramUpdateJournalBotIdentity,
  input: Parameters<TelegramUpdateJournalStore["recordLowCursorStop"]>[0],
  transact: (commit: (cursor: number | undefined) => TelegramUpdateJournalLowCursorStop) => TelegramUpdateJournalLowCursorStop,
) {
  const validated = validateLowCursorStopInput(input, path);
  const stop: TelegramUpdateJournalLowCursorStop = {
    savedCursor: validated.savedCursor,
    first: validated.first,
    last: validated.last,
    count: validated.count,
  };
  const root = getTelegramUpdateJournalRoot(path);
  const guardPath = getTelegramUpdateJournalLowCursorStopPath({
    path,
    profileName: profile,
    botIdentity: expectedIdentity,
  });
  return transact(cursor => {
    const assertCurrent = (): void => {
      if (!validated.isCurrent()) {
        throw createJournalError(
          "conflict",
          guardPath,
          "low-cursor stop authority ended",
        );
      }
    };
    assertCurrent();
    if (cursor !== stop.savedCursor) {
      throw createJournalError(
        "conflict",
        guardPath,
        "low-cursor stop does not match the current saved cursor",
      );
    }
    const existing = readLowCursorStopEvidence(
      guardPath,
      root,
      profile,
      expectedIdentity.tokenSha256,
    );
    if (existing !== undefined) {
      throw createJournalError(
        "conflict",
        guardPath,
        "low-cursor stop is already recorded",
      );
    }
    assertCurrent();
    prepareLowCursorStopDirectory(root);
    assertCurrent();
    const serialized = serializeLowCursorStopRecord({
      profile,
      tokenSha256: expectedIdentity.tokenSha256,
      ...stop,
    });
    try {
      writeFileSync(guardPath, serialized, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      chmodSync(guardPath, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw createJournalError(
          "conflict",
          guardPath,
          "low-cursor stop is already recorded",
          error,
        );
      }
      throw createJournalError(
        "io",
        guardPath,
        "could not be written",
        error,
      );
    }
    assertCurrent();
    const recorded = readLowCursorStopEvidence(
      guardPath,
      root,
      profile,
      expectedIdentity.tokenSha256,
    );
    assertCurrent();
    if (recorded === undefined || !isDeepStrictEqual(recorded, stop)) {
      throw createJournalError(
        "conflict",
        guardPath,
        "low-cursor stop changed during publication",
      );
    }
    return recorded;
  });
}

function validateLowCursorStopInput(
  value: unknown,
  path: string,
): TelegramUpdateJournalLowCursorStopInput {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["savedCursor", "first", "last", "count", "isCurrent"]) ||
    typeof value.isCurrent !== "function"
  ) {
    throw createJournalError("invalid", path, "received an invalid low-cursor stop input");
  }
  return {
    ...validateLowCursorStopShape(value, path),
    isCurrent: value.isCurrent as () => boolean,
  };
}

function parseLowCursorStopRecord(
  value: unknown,
  path: string,
  expectedProfile: string,
  expectedTokenSha256: string,
): TelegramUpdateJournalLowCursorStop {
  if (!isRecord(value)) {
    throw createJournalError("invalid", path, "has a malformed low-cursor stop schema");
  }
  if (Number.isSafeInteger(value.version) && value.version !== TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_VERSION) {
    throw createJournalError(
      "unsupported-version",
      path,
      `uses unsupported low-cursor stop version ${String(value.version)}`,
    );
  }
  if (
    !hasOnlyKeys(value, [
      "version",
      "profile",
      "tokenSha256",
      "savedCursor",
      "first",
      "last",
      "count",
    ]) ||
    value.version !== TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_VERSION ||
    !isNonEmptyString(value.profile) ||
    typeof value.tokenSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.tokenSha256)
  ) {
    throw createJournalError("invalid", path, "has a malformed low-cursor stop schema");
  }
  if (value.profile !== expectedProfile || value.tokenSha256 !== expectedTokenSha256) {
    throw createJournalError(
      "identity-mismatch",
      path,
      "low-cursor stop belongs to another exact polling source scope",
    );
  }
  return validateLowCursorStopShape(value, path);
}

function readLowCursorStopEvidence(
  guardPath: string,
  root: string,
  expectedProfile: string,
  expectedTokenSha256: string,
): TelegramUpdateJournalLowCursorStop | undefined {
  const directory = (target: string): boolean => {
    let stat: BigIntStats;
    try {
      stat = lstatSync(target, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw createJournalError("io", target, "could not be inspected", error);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createJournalError(
        "invalid",
        target,
        "has an unexpected low-cursor stop directory type",
      );
    }
    return true;
  };
  if (!directory(root) || !directory(dirname(guardPath))) return undefined;
  let before: BigIntStats;
  try {
    before = lstatSync(guardPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw createJournalError("io", guardPath, "could not be inspected", error);
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) {
    throw createJournalError(
      "invalid",
      guardPath,
      "has an unexpected low-cursor stop file type",
    );
  }
  if (before.size > BigInt(TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_MAX_BYTES)) {
    throw createJournalError(
      "capacity",
      guardPath,
      "low-cursor stop exceeds its byte limit",
    );
  }
  const same = (left: BigIntStats, right: BigIntStats): boolean =>
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
  let buffer: Buffer;
  try {
    const fd = openSync(guardPath, TELEGRAM_STRICT_READ_FLAGS);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !same(before, opened)) {
        throw createJournalError(
          "invalid",
          guardPath,
          "changed before low-cursor stop read",
        );
      }
      const length = Number(opened.size);
      buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const count = readSync(fd, buffer, offset, length - offset, offset);
        if (!count) {
          throw createJournalError(
            "invalid",
            guardPath,
            "shrank during low-cursor stop read",
          );
        }
        offset += count;
      }
      if (
        readSync(fd, Buffer.alloc(1), 0, 1, length) !== 0 ||
        !same(opened, fstatSync(fd, { bigint: true }))
      ) {
        throw createJournalError(
          "invalid",
          guardPath,
          "changed during low-cursor stop read",
        );
      }
      let after: BigIntStats | undefined;
      try {
        after = lstatSync(guardPath, { bigint: true });
      } catch {
        after = undefined;
      }
      if (!after || !same(opened, after)) {
        throw createJournalError(
          "invalid",
          guardPath,
          "changed path during low-cursor stop read",
        );
      }
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof TelegramUpdateJournalError) throw error;
    throw createJournalError(
      "io",
      guardPath,
      "could not read strict low-cursor stop evidence",
      error,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer),
    );
  } catch (error) {
    throw createJournalError("invalid", guardPath, "contains invalid JSON", error);
  }
  return parseLowCursorStopRecord(
    parsed,
    guardPath,
    expectedProfile,
    expectedTokenSha256,
  );
}

function prepareLowCursorStopDirectory(root: string): void {
  let rootExists = true;
  try {
    lstatSync(root, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") rootExists = false;
    else throw createJournalError("io", root, "could not be inspected", error);
  }
  if (!rootExists) {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw createJournalError("io", root, "could not be created", error);
    }
  }
  let rootStat: BigIntStats;
  try {
    rootStat = lstatSync(root, { bigint: true });
  } catch (error) {
    throw createJournalError("io", root, "could not be inspected", error);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw createJournalError("invalid", root, "has an unexpected low-cursor stop root type");
  }
  const journals = join(root, "journals");
  let journalsExist = true;
  try {
    lstatSync(journals, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") journalsExist = false;
    else throw createJournalError("io", journals, "could not be inspected", error);
  }
  if (!journalsExist) {
    try {
      mkdirSync(journals, { mode: 0o700 });
    } catch (error) {
      throw createJournalError("io", journals, "could not be created", error);
    }
  }
  let journalsStat: BigIntStats;
  try {
    journalsStat = lstatSync(journals, { bigint: true });
  } catch (error) {
    throw createJournalError("io", journals, "could not be inspected", error);
  }
  if (journalsStat.isSymbolicLink() || !journalsStat.isDirectory()) {
    throw createJournalError(
      "invalid",
      journals,
      "has an unexpected low-cursor stop directory type",
    );
  }
}

function serializeLowCursorStopRecord(input: {
  profile: string;
  tokenSha256: string;
  savedCursor: number;
  first: number;
  last: number;
  count: number;
}): string {
  return `${JSON.stringify(
    {
      version: TELEGRAM_UPDATE_JOURNAL_LOW_CURSOR_STOP_VERSION,
      profile: input.profile,
      tokenSha256: input.tokenSha256,
      savedCursor: input.savedCursor,
      first: input.first,
      last: input.last,
      count: input.count,
    },
    null,
    2,
  )}\n`;
}

export function createTelegramUpdateQueueHandoffToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createTelegramUpdateJournalBotIdentity(input: {
  botToken: string;
  botId?: number;
}): TelegramUpdateJournalBotIdentity {
  if (!input.botToken) {
    throw new Error("Telegram update journal requires a configured bot token.");
  }
  if (input.botId !== undefined && !isSafePositiveInteger(input.botId)) {
    throw new Error("Telegram update journal bot id must be a safe integer.");
  }
  return {
    ...(input.botId !== undefined ? { botId: input.botId } : {}),
    tokenSha256: createHash("sha256").update(input.botToken).digest("hex"),
  };
}

export function createTelegramUpdateJournalReceiptScope(input: {
  profileName?: string;
  botIdentity: TelegramUpdateJournalBotIdentity;
}): string {
  const profile = (input.profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME).trim();
  if (!profile) {
    throw new Error(
      "Telegram update journal receipt scope requires a profile.",
    );
  }
  if (
    input.botIdentity.botId !== undefined &&
    !isSafePositiveInteger(input.botIdentity.botId)
  ) {
    throw new Error("Telegram update journal bot id must be a safe integer.");
  }
  if (!/^[a-f0-9]{64}$/u.test(input.botIdentity.tokenSha256)) {
    throw new Error(
      "Telegram update journal receipt scope requires a SHA-256 token fingerprint.",
    );
  }
  return JSON.stringify({
    version: TELEGRAM_UPDATE_JOURNAL_IDENTITY_VERSION,
    profile,
    bot:
      input.botIdentity.botId === undefined
        ? { tokenSha256: input.botIdentity.tokenSha256 }
        : { botId: input.botIdentity.botId },
  });
}

export function createTelegramUpdateJournalBindingKey(input: {
  path: string;
  profileName?: string;
  botIdentity: TelegramUpdateJournalBotIdentity;
}): string {
  if (!input.path) {
    throw new Error("Telegram update journal binding requires a path.");
  }
  return JSON.stringify({
    version: TELEGRAM_UPDATE_JOURNAL_IDENTITY_VERSION,
    path: input.path,
    receiptScope: createTelegramUpdateJournalReceiptScope(input),
  });
}

export function getTelegramUpdateJournalBindingPath(
  journalBindingKey: string,
): string | undefined {
  try {
    const value = JSON.parse(journalBindingKey) as Record<string, unknown>;
    return value.version === TELEGRAM_UPDATE_JOURNAL_IDENTITY_VERSION &&
      typeof value.path === "string" &&
      value.path.length > 0 &&
      typeof value.receiptScope === "string"
      ? value.path
      : undefined;
  } catch {
    return undefined;
  }
}

export function createTelegramUpdateJournalReceiptScopeResolver(deps: {
  getProfileName: () => string | undefined;
  getBotToken: () => string | undefined;
  getBotId: () => number | undefined;
}): () => string | undefined {
  let identityKey: string | undefined;
  let receiptScope: string | undefined;
  return () => {
    const botToken = deps.getBotToken();
    if (!botToken) {
      identityKey = undefined;
      receiptScope = undefined;
      return undefined;
    }
    const profileName = deps.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
    const botIdentity = createTelegramUpdateJournalBotIdentity({
      botToken,
      botId: deps.getBotId(),
    });
    const nextIdentityKey = `${profileName}\u0000${botIdentity.tokenSha256}`;
    if (nextIdentityKey === identityKey && receiptScope) return receiptScope;
    identityKey = nextIdentityKey;
    receiptScope = createTelegramUpdateJournalReceiptScope({
      profileName,
      botIdentity,
    });
    return receiptScope;
  };
}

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
    journalBindingKey: string; updateId: number; retainedPath: string;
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

export function createTelegramUpdateJournalRuntimeBindingResolver(
  deps: TelegramUpdateJournalRuntimeBindingResolverDeps,
): () => TelegramUpdateJournalRuntimeBinding | undefined {
  return () => {
    const botToken = deps.getBotToken();
    if (!botToken) return undefined;
    const configuredProfileName = deps.getProfileName();
    const profileName = configuredProfileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
    const botIdentity = createTelegramUpdateJournalBotIdentity({
      botToken,
      botId: deps.getBotId(),
    });
    const path = deps.getJournalPath(configuredProfileName);
    const storage = bindJournalStorage(path, deps.withSourceSerialization);
    const workspaceAdmission = deps.getWorkspaceAdmission?.();
    if (deps.getWorkspaceAdmission && !workspaceAdmission)
      throw new TelegramWorkspaceAdmissionError("state-unavailable", "Telegram journal Workspace admission authority is unavailable.");
    const sourceAccess = telegramJournalSourceAccess(path);
    const options: TelegramUpdateJournalStoreOptions = {
      path,
      profileName,
      botIdentity,
      ...(deps.getQueueRuntimeIdentity
        ? { queueRuntimeIdentity: deps.getQueueRuntimeIdentity() }
        : {}),
      ...(workspaceAdmission ? { workspaceAdmission } : {}),
      ...(deps.withWriterAdmission
        ? { withWriterAdmission: deps.withWriterAdmission }
        : {}),
      ...(deps.onRecovery ? { onRecovery: deps.onRecovery } : {}),
    };
    const journal = openJournalStore(options, storage);
    // Scoped completion and receipt observation always use strict private handles; see TELEGRAM_STRICT_READ_FLAGS.
    const strict = deps.strictSourceAccess ?? true;
    const completionJournal = storage.withSourceSerialization
      ? openJournalStore({ ...options, ...(strict ? { sourceAccess } : {}) }, storage)
      : undefined;
    // Queue receipt readiness gates every ordinary prompt; without strict handles it uses the ordinary journal read.
    const observeQueuedReceipt = (
      expected: TelegramUpdateJournalQueuedCompletion,
    ) =>
      strict
        ? completionJournal!.inspectQueuedReceipt(expected)
        : inspectJournalQueuedReceipt(
            journal.read(),
            {
              ...expected,
              queueOwner: validateQueuedReceiptObservation(expected, path),
            },
            path,
          );
    const recoveryKey = createTelegramUpdateJournalBindingKey({ path, profileName, botIdentity });
    const readProtectedFile = () => {
      storage.assertStorage();
      const { evidence } = inspectTelegramUpdateJournalRetention({ ...sourceAccess, path, profile: profileName, botIdentity });
      return evidence.kind === "present" ? evidence.file : undefined;
    };
    return {
      runtimeKey: JSON.stringify({ path, profileName, botIdentity }),
      recoveryKey,
      ...(strict && completionJournal?.acceptAdmitted && options.queueRuntimeIdentity ? {
        acceptHandoffForSettlement: createHandoffAcceptance(path, recoveryKey, completionJournal),
      } : {}),
      readUnifiedPollingCursor() {
        return storage.withSourceSerialization?.(() => {
          storage.assertStorage();
          const source = readTelegramUpdateJournalSource({ ...sourceAccess, path, profile: profileName, botIdentity,
            version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION });
          return source.kind === "present" ? source.file.acceptedThroughUpdateId : undefined;
        }, "try");
      },
      readForProtection() {
        // Protection must never turn corruption/recovery into empty-work evidence.
        return { entries: readProtectedFile()?.entries ?? [] };
      },
      inspectRoutingCancellations() {
        storage.assertStorage();
        return inspectTelegramUpdateJournalRetention({ ...sourceAccess, path, profile: profileName, botIdentity })
          .retainedInputs.flatMap(row => row.journalBindingKey === recoveryKey && row.cancelledRoutingText
            ? [{ journalBindingKey: row.journalBindingKey, updateId: row.updateId, ...row.cancelledRoutingText,
                retainedPath: row.path, originalTarget: row.originalTarget }] : []);
      },
      inspectGroupExpiryForProtection(updateIds) {
        const file = readProtectedFile();
        return file && inspectRoutingGroupExpiry(file, recoveryKey, updateIds);
      },
      journal: completionJournal
        ? {
            ...journal,
            removeCompletedExact(
              updateIds,
              expectedSources,
              completions,
              isCurrent,
            ) {
              return completions !== undefined
                ? completionJournal.removeCompletedExact(
                    updateIds,
                    expectedSources,
                    completions,
                    isCurrent,
                  )
                : journal.removeCompletedExact(
                    updateIds,
                    expectedSources,
                    undefined,
                    isCurrent,
                  );
            },
            completeQueuedExact(receipts, completions) {
              return completionJournal.completeQueuedExact(
                receipts,
                completions,
              );
            },
            inspectSourceCompletion(expected) {
              return completionJournal.inspectSourceCompletion(expected);
            },
            inspectQueuedReceipt: observeQueuedReceipt,
            isQueueReceiptCurrent(receipt, owner) {
              if (receipt.journalBindingKey !== recoveryKey) return false;
              return (
                observeQueuedReceipt({
                  queueKind: receipt.queueKind,
                  receiptId: receipt.receiptId,
                  sourceUpdateIds: [...receipt.sourceUpdateIds],
                  queueOwner: { ...owner },
                }) !== undefined
              );
            },
          }
        : journal,
    };
  };
}

export type TelegramUpdateJournalReferenceClass =
  | "leader-lifecycle"
  | "follower-lifecycle"
  | "polling-cursor"
  | "polling-bootstrap"
  | "workspace-retirement"
  | "operator-disposition"
  | "private-source-observation"
  | "queue-handoff";

export function createTelegramUpdateJournalReferenceRegistry(
  input: {
    maxActive?: number;
  } = {},
) {
  const maxActive = input.maxActive ?? 64;
  let sequence = 0;
  const active = new Map<
    number,
    { referenceClass: TelegramUpdateJournalReferenceClass; recoveryKey: string }
  >();
  return {
    acquire(reference: {
      referenceClass: TelegramUpdateJournalReferenceClass;
      recoveryKey: string;
    }): () => void {
      if (!reference.recoveryKey || active.size >= maxActive)
        throw new Error(
          "Telegram update journal reference registry is unavailable or full.",
        );
      const id = ++sequence;
      active.set(id, { ...reference });
      let released = false;
      return () => {
        if (released || !active.delete(id))
          throw new Error("Telegram update journal reference lease is stale.");
        released = true;
      };
    },
    list: () => [...active.values()].map((reference) => ({ ...reference })),
    withReference<T>(
      reference: {
        referenceClass: TelegramUpdateJournalReferenceClass;
        recoveryKey: string;
      },
      operation: () => T,
    ): T {
      const release = this.acquire(reference);
      try {
        const result = operation();
        if (
          result &&
          typeof (result as { finally?: unknown }).finally === "function"
        )
          return (result as unknown as Promise<unknown>).finally(release) as T;
        release();
        return result;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

/** The legacy transfer precedes worker creation; its caller holds the exact polling reference. */
export function captureTelegramLegacyCursorTransfer(
  binding: TelegramUpdateJournalRuntimeBinding,
  resolve: () => TelegramUpdateJournalRuntimeBinding | undefined,
  isCurrent: () => boolean,
  isPending: () => boolean,
  withCursor: (publish: () => void) => void,
  onReleaseError: (error: unknown) => void,
  unifiedReferences?: CursorReferences,
) {
  const { readCursorSource, appendAdmitted, withUnifiedCursorRemoval } = binding.journal;
  if (!readCursorSource || !appendAdmitted || (unifiedReferences && !withUnifiedCursorRemoval))
    throw new Error("Telegram legacy cursor admission is unavailable.");
  const { runtimeKey, recoveryKey } = binding;
  const current = () => {
    if (!isCurrent()) return false;
    const live = resolve();
    return live?.runtimeKey === runtimeKey && live.recoveryKey === recoveryKey;
  };
  const assertCurrent = () => {
    if (!current()) throw new Error("Telegram legacy cursor transfer authority changed.");
  };
  let original: TelegramUpdateJournalFile | undefined;
  return {
    assertCurrent,
    guardRemoval: unifiedReferences && ((remove: () => void) => withUnifiedCursorRemoval!(unifiedReferences, remove)),
    readJournal() {
      const file = readCursorSource();
      original ??= file;
      return file;
    },
    publishJournalCursor(cursor: number) {
      if (!original) throw new Error("Missing Telegram legacy cursor predecessor.");
      const legacy = original;
      original = undefined;
      return appendAdmitted([], current, () => {
        if (!isPending()) throw new Error("Telegram legacy cursor transfer was superseded.");
      }, onReleaseError, { legacy, cursor, withCursor, unifiedReferences });
    },
  };
}

export function withTelegramResolvedUpdateJournalReference<T>(input: {
  registry: ReturnType<typeof createTelegramUpdateJournalReferenceRegistry>;
  resolveBinding(): TelegramUpdateJournalRuntimeBinding | undefined;
  referenceClass: TelegramUpdateJournalReferenceClass;
  operation(binding: TelegramUpdateJournalRuntimeBinding): T;
}): T | undefined {
  const binding = input.resolveBinding();
  if (!binding) return undefined;
  return input.registry.withReference(
    { referenceClass: input.referenceClass, recoveryKey: binding.recoveryKey },
    () => input.operation(binding),
  );
}

function validateQueuedReceiptObservation(
  expected: TelegramUpdateJournalQueuedCompletion,
  path: string,
): TelegramUpdateJournalQueueOwner {
  if (
    !isRecord(expected) ||
    !hasOnlyKeys(expected, [
      "queueKind",
      "receiptId",
      "sourceUpdateIds",
      "queueOwner",
    ]) ||
    (expected.queueKind !== "prompt" && expected.queueKind !== "control") ||
    !isNonEmptyString(expected.receiptId) ||
    !Array.isArray(expected.sourceUpdateIds) ||
    expected.sourceUpdateIds.length === 0 ||
    expected.sourceUpdateIds.length > TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES ||
    expected.sourceUpdateIds.some(
      (id, index) =>
        !isSafeNonNegativeInteger(id) ||
        (index > 0 && id <= expected.sourceUpdateIds[index - 1]!),
    )
  ) {
    throw createJournalError(
      "invalid",
      path,
      "received invalid queue receipt observation authority",
    );
  }
  return validateJournalQueueOwner(expected.queueOwner, path);
}

function matchJournalQueuedGroup(
  rows: readonly TelegramUpdateJournalEntry[],
  expected: TelegramUpdateJournalQueuedCompletion,
  offer?: Pick<TelegramUpdateJournalQueueHandoff, "handoffId" | "recipientOwner">,
) {
  const { queueOwner } = expected;
  const entries = rows.filter(
    (entry) => entry.queueReceiptId === expected.receiptId,
  );
  if (
    entries.length !== expected.sourceUpdateIds.length ||
    entries.some(
      (entry, index) =>
        entry.updateId !== expected.sourceUpdateIds[index] ||
        entry.state !== "queued" ||
        entry.queueKind !== expected.queueKind ||
        entry.queueHandoff?.handoffId !== offer?.handoffId ||
        !isDeepStrictEqual(entry.queueHandoff?.recipientOwner, offer?.recipientOwner) ||
        !isDeepStrictEqual(entry.queueOwner, queueOwner),
    )
  )
    return undefined;
  return entries;
}

function inspectJournalQueuedReceipt(
  file: TelegramUpdateJournalCodecFile,
  expected: TelegramUpdateJournalQueuedCompletion,
  path: string,
  offer?: Pick<TelegramUpdateJournalQueueHandoff, "handoffId" | "recipientOwner">,
): TelegramUpdateJournalQueuedReceiptEvidence | undefined {
  if (!supportsRoutingCustody(file.version))
    throw createJournalError(
      "invalid",
      path,
      "queue receipt observation requires a supported custody source",
    );
  const { queueOwner } = expected;
  const entries = matchJournalQueuedGroup(file.entries, expected, offer);
  if (!entries || (isTelegramUnifiedInputJournalVersion(file.version) &&
      entries.some(row => !row.inputProvenance || row.preApprovalExcluded !== false))) return undefined;
  return {
    receipt: {
      queueKind: expected.queueKind,
      receiptId: expected.receiptId,
      sourceUpdateIds: [...expected.sourceUpdateIds],
      queueOwner: { ...queueOwner },
    },
    sources: entries.map(createTelegramUpdateJournalEntryDigest),
    queueOwnerSha256: createHash("sha256")
      .update(JSON.stringify(queueOwner))
      .digest("hex"),
  };
}

function inspectJournalSourceCompletion(
  file: TelegramUpdateJournalCodecFile,
  completion: TelegramUpdateJournalSourceCompletion,
  path: string,
): TelegramUpdateJournalSourceCompletion | undefined {
  if (!supportsRoutingCustody(file.version) && file.version !== TELEGRAM_UPDATE_JOURNAL_PRIVATE_TEXT_VERSION)
    throw createJournalError(
      "invalid",
      path,
      "source completion requires a legacy v1 or explicit v4 source",
    );
  const retained = file.sourceCompletions?.find(
    (value) => value.updateId === completion.updateId,
  );
  if (!retained) return undefined;
  if (!isDeepStrictEqual(retained, completion))
    throw createJournalError(
      "conflict",
      path,
      "source completion belongs to another exact scope",
    );
  return { ...retained };
}

/** Operator-distinct authority: routing never treats it as an owner cancellation. */
export const TELEGRAM_SESSION_ADOPTION_AUTHORITY_PREFIX = "session-successor:";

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

function isAdoptablePendingEntry(entry: TelegramUpdateJournalEntry): boolean {
  return (
    entry.state === "pending" &&
    !entry.inputClaim &&
    !entry.inputProvenance &&
    !entry.routingInput &&
    !entry.queueOwner &&
    !entry.queueHandoff &&
    !entry.queueReceiptId &&
    !entry.queueKind &&
    !entry.failure &&
    entry.preApprovalExcluded !== true
  );
}

export interface TelegramUpdateJournalBindingRuntime {
  resolveLeader: () => TelegramUpdateJournalRuntimeBinding | undefined;
  resolveFollower: () => TelegramUpdateJournalRuntimeBinding | undefined;
  resolveActive: () => TelegramUpdateJournalRuntimeBinding | undefined;
  getActiveRecoveryKey: () => string | undefined;
  /** Exact historical proof lookup; no store, admission, execution, recovery or mutation port. */
  inspectSourceAbandonment: (
    journalBindingKey: string,
    updateId: number,
  ) => TelegramUpdateJournalAbandonedPendingEvidence | undefined;
  inspectSourceGroupExpiry: (
    journalBindingKey: string,
    updateIds: readonly number[],
  ) => TelegramRoutingInputExpiryEvidence[] | undefined;
  inspectSourceCompletion: (
    journalBindingKey: string,
    expected: TelegramUpdateJournalSourceCompletion,
  ) => TelegramUpdateJournalSourceCompletion | undefined;
  inspectQueuedReceipt: (
    journalBindingKey: string,
    expected: TelegramUpdateJournalQueuedCompletion,
  ) => TelegramUpdateJournalQueuedReceiptEvidence | undefined;
  /** Process-bound recipient view of an exact published source, never a wire path resolver. */
  resolveHandoffSource: (source: { sessionId: string; recipientBindingKey: string }) => TelegramUpdateJournalRuntimeBinding | undefined;
  /** Read-only leader routing proof; the key must come from local custody, never the wire receipt. */
  hasQueueHandoffOffer: (localKey: string, input: TelegramUpdateJournalQueueHandoffInput) => boolean;
  /** In-process `/new` succession: move unclaimed predecessor pending inputs into the successor session journal. */
  adoptPredecessorPending: (
    input: TelegramSessionPendingAdoptionInput,
  ) => Promise<TelegramSessionPendingAdoptionResult>;
  /** Process-local: adopts from the previously prepared session of the same recipient key, then records the active one. */
  prepareActiveFollowerSuccession: (
    isCurrent: () => boolean,
  ) => Promise<TelegramSessionPendingAdoptionResult | undefined>;
  createRecipientResolver: (
    recipientBindingKey: string,
    sessionId?: string,
  ) => () => TelegramUpdateJournalRuntimeBinding | undefined;
  createLegacyRecipientResolver: (
    recipientBindingKey: string,
  ) => () => TelegramUpdateJournalRuntimeBinding | undefined;
  createPathResolver: (
    path: string,
  ) => () => TelegramUpdateJournalRuntimeBinding | undefined;
}

/** Strict historical evidence only. A transport broker never opens a Pi recipient lifecycle. */
export function createTelegramJournalSourceInspector(deps: {
  base: Pick<TelegramUpdateJournalRuntimeBindingResolverDeps, "getProfileName" | "getBotToken" | "getBotId" | "withSourceSerialization">;
  getRuntimeDir?: () => string;
  getLeaderJournalPath: (profileName?: string) => string;
}) {
  const inspectHistoricalSource = <T>(
    journalBindingKey: string,
    operation: (
      file: TelegramUpdateJournalCodecFile,
      originals: TelegramUpdateJournalRetentionInspection["retainedInputs"],
      path: string,
    ) => T | undefined,
  ): T | undefined => {
    const path = getTelegramUpdateJournalBindingPath(journalBindingKey);
    const token = deps.base.getBotToken(),
      botId = deps.base.getBotId();
    const profile = deps.base.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
    if (!path || !token) return undefined;
    const botIdentity = createTelegramUpdateJournalBotIdentity({
      botToken: token,
      botId,
    });
    const keys = [botIdentity, { tokenSha256: botIdentity.tokenSha256 }].map(
      (identity) =>
        createTelegramUpdateJournalBindingKey({
          path,
          profileName: profile,
          botIdentity: identity,
        }),
    );
    if (!keys.includes(journalBindingKey)) return undefined;
    const getRoot = () =>
      deps.getRuntimeDir?.() ?? dirname(deps.getLeaderJournalPath(profile));
    const root = getRoot();
    deps.base.withSourceSerialization?.assertRoot?.(root);
    const parts = relative(root, path).split(sep);
    const suffix = escapeTelegramJournalPathPattern(
      getTelegramProfilePathSuffix(profile),
    );
    const flat = new RegExp(
      `^(?:inbox|follower-inbox-[a-f0-9]{16})${suffix}\\.json$`,
      "u",
    );
    const session = new RegExp(
      `^(?:journal\\.[a-f0-9]{16}|inbox)${suffix}\\.json$`,
      "u",
    );
    if (
      !isAbsolute(root) ||
      resolve(root) !== root ||
      !isAbsolute(path) ||
      resolve(path) !== path ||
      !(
        (parts.length === 1 && flat.test(parts[0]!)) ||
        (parts.length === 3 &&
          parts[0] === "sessions" &&
          decodeTelegramSessionDirectoryName(parts[1]!) !== undefined &&
          session.test(parts[2]!))
      )
    )
      return undefined;
    const current = () =>
      deps.base.getBotToken() === token &&
      deps.base.getBotId() === botId &&
      (deps.base.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME) ===
        profile &&
      getRoot() === root;
    const inspect = () => {
      if (!current()) return undefined;
      const observed = inspectTelegramUpdateJournalRetention({
        directory: root,
        path,
        profile,
        botIdentity,
        limits: {
          maxFiles: 1024,
          maxBytes: TELEGRAM_UPDATE_JOURNAL_MAX_BYTES * 2,
          maxEntries: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES,
          maxWork: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES * 1024,
        },
      });
      if (observed.evidence.kind !== "present" || !current()) return undefined;
      return operation(observed.evidence.file, observed.retainedInputs, path);
    };
    const result = deps.base.withSourceSerialization
      ? deps.base.withSourceSerialization(inspect)
      : inspect();
    return current() ? result : undefined;
  };
  const hasQueueHandoffOffer: TelegramUpdateJournalBindingRuntime["hasQueueHandoffOffer"] = (localKey, input) => {
    const expected = { queueKind: input.queueKind, receiptId: input.receiptId,
      sourceUpdateIds: input.sourceUpdateIds, queueOwner: input.expectedOwner };
    const queueOwner = validateQueuedReceiptObservation(expected, "queue handoff");
    const recipientOwner = validateJournalQueueOwnerIdentity(input.recipientOwner, "queue handoff");
    const handoffId = createTelegramUpdateQueueHandoffId({ ...input, recipientOwner });
    return inspectHistoricalSource(localKey, (file, _originals, path) =>
      !!inspectJournalQueuedReceipt(file, { ...expected, queueOwner }, path, { handoffId, recipientOwner })) === true;
  };
  return { inspectHistoricalSource, hasQueueHandoffOffer };
}

export function createTelegramUpdateJournalBindingRuntime(deps: {
  base: Omit<TelegramUpdateJournalRuntimeBindingResolverDeps, "getJournalPath">;
  getLeaderJournalPath: (profileName?: string) => string;
  /** Runtime root; defaults to the leader journal's directory for flat layouts. */
  getRuntimeDir?: () => string;
  getFollowerJournalPath: (
    bindingKey: string,
    profileName?: string,
    sessionId?: string,
  ) => string;
  getActiveFollowerBindingKey: () => string;
  getActiveFollowerSessionId?: () => string | undefined;
  isFollowerRegistered: () => boolean;
  /** Historical inspection remains available; this only gates active replay and succession. */
  canReplayFollowerSource?: (source: { sessionId: string; recipientBindingKey: string }) => boolean;
}): TelegramUpdateJournalBindingRuntime {
  const resolveLeader = createTelegramUpdateJournalRuntimeBindingResolver({
    ...deps.base,
    getJournalPath: deps.getLeaderJournalPath,
  });
  // Follower and path journals share identity and admission ports, never the leader's queue identity or strict source mode.
  const getSharedResolverPorts = (): Omit<
    TelegramUpdateJournalRuntimeBindingResolverDeps,
    "getJournalPath" | "getQueueRuntimeIdentity" | "strictSourceAccess"
  > => ({
    getProfileName: deps.base.getProfileName,
    getBotToken: deps.base.getBotToken,
    getBotId: deps.base.getBotId,
    ...(deps.base.withWriterAdmission
      ? { withWriterAdmission: deps.base.withWriterAdmission }
      : {}),
    // Follower journals need the same strict exact-receipt ports as the leader; without them queue publication cannot complete.
    ...(deps.base.withSourceSerialization
      ? { withSourceSerialization: deps.base.withSourceSerialization }
      : {}),
    ...(deps.base.getWorkspaceAdmission
      ? { getWorkspaceAdmission: deps.base.getWorkspaceAdmission }
      : {}),
    ...(deps.base.onRecovery ? { onRecovery: deps.base.onRecovery } : {}),
  });
  const createFollowerResolver = (
    bindingKey: string,
    includeQueueRuntimeIdentity: boolean,
    sessionId?: string,
    legacy = false,
  ) => {
    // Session-aware composition must not fall back to a process journal before preparation supplies its ID.
    if (!legacy && deps.getActiveFollowerSessionId && !sessionId)
      return () => undefined;
    return createTelegramUpdateJournalRuntimeBindingResolver({
      ...getSharedResolverPorts(),
      ...(includeQueueRuntimeIdentity && deps.base.getQueueRuntimeIdentity
        ? { getQueueRuntimeIdentity: deps.base.getQueueRuntimeIdentity }
        : {}),
      getJournalPath(profileName) {
        return deps.getFollowerJournalPath(bindingKey, profileName, sessionId);
      },
    });
  };
  const canReplay = (recipientBindingKey: string, sessionId: string | undefined) =>
    sessionId === undefined || deps.canReplayFollowerSource?.({ sessionId, recipientBindingKey }) !== false;
  const resolveFollower = () => {
    const key = deps.getActiveFollowerBindingKey(), sessionId = deps.getActiveFollowerSessionId?.();
    return canReplay(key, sessionId) ? createFollowerResolver(key, true, sessionId)() : undefined;
  };
  const resolveActive = () =>
    deps.isFollowerRegistered() ? resolveFollower() : resolveLeader();
  const { inspectHistoricalSource, hasQueueHandoffOffer } = createTelegramJournalSourceInspector(deps);
  let preparedFollower:
    { recipientBindingKey: string; sessionId: string } | undefined;
  const runtime: TelegramUpdateJournalBindingRuntime = {
    resolveLeader,
    resolveFollower,
    resolveActive,
    getActiveRecoveryKey: () => resolveActive()?.recoveryKey,
    async prepareActiveFollowerSuccession(isCurrent) {
      const recipientBindingKey = deps.getActiveFollowerBindingKey();
      const sessionId = deps.getActiveFollowerSessionId?.();
      if (!sessionId) return undefined;
      const previous = preparedFollower;
      const result =
        previous &&
        previous.recipientBindingKey === recipientBindingKey &&
        previous.sessionId !== sessionId
          ? await runtime.adoptPredecessorPending({
              recipientBindingKey,
              predecessorSessionId: previous.sessionId,
              successorSessionId: sessionId,
              isCurrent,
            })
          : undefined;
      // Only an acknowledged preparation may advance the predecessor.
      const assertSuccessor = () => {
        if (previous !== preparedFollower || !isCurrent() || deps.getActiveFollowerBindingKey() !== recipientBindingKey ||
            deps.getActiveFollowerSessionId?.() !== sessionId)
          throw new Error("Telegram session adoption lost successor authority.");
      };
      assertSuccessor();
      // An idle recipient can become a predecessor before its first append. Establish its
      // namespace now, never by creating a missing historical directory during inspection.
      if (previous?.sessionId !== sessionId || previous.recipientBindingKey !== recipientBindingKey) {
        const profile = deps.base.getProfileName();
        const path = deps.getFollowerJournalPath(recipientBindingKey, profile, sessionId);
        if (isSessionJournal(path) && !lstatSync(dirname(path), { throwIfNoEntry: false })) {
          const storage = bindJournalStorage(path, deps.base.withSourceSerialization);
          const token = deps.base.getBotToken(), botId = deps.base.getBotId();
          const assertPreparing = () => {
            assertSuccessor();
            if (deps.base.getProfileName() !== profile || deps.base.getBotToken() !== token || deps.base.getBotId() !== botId ||
                deps.getFollowerJournalPath(recipientBindingKey, profile, sessionId) !== path)
              throw new Error("Telegram session adoption lost successor authority.");
          };
          const prepare = () => storage.underNamespace(() => {
            storage.assertStorage();
            assertPreparing();
            if (!canReplay(recipientBindingKey, sessionId)) throw new Error("Telegram session adoption lost successor authority.");
            withTelegramJournalFamilyTransaction(path, storage.assertStorage);
          }, "try");
          const serialize = storage.withSourceSerialization, attempt = serialize && rootedSourceAttempts.get(serialize);
          if (attempt) {
            const pending = runRootedSourcePhase(attempt, assertPreparing, prepare);
            if (pending) await pending;
            assertPreparing();
          } else if (serialize) serialize(prepare, "try");
          else prepare();
        }
      }
      preparedFollower = { recipientBindingKey, sessionId };
      return result;
    },
    inspectSourceAbandonment(journalBindingKey, updateId) {
      if (!isSafeNonNegativeInteger(updateId))
        throw new Error(
          "Telegram abandonment proof requires an exact update ID.",
        );
      return inspectHistoricalSource(journalBindingKey, (file, originals) => {
        const original = originals.find(
          (value) =>
            value.updateId === updateId &&
            value.state === "committed" &&
            value.journalBindingKey === journalBindingKey,
        );
        if (!original) return undefined;
        const disposition = file.operatorDispositions?.find(
          (value) => value.failureId === original.failureId,
        );
        if (
          !disposition ||
          !("dispositionKind" in disposition) ||
          disposition.dispositionKind !== "legacy-custody"
        )
          return undefined;
        return {
          journalBindingKey,
          updateId,
          retainedPath: original.path,
          operatorAuthorityId: disposition.operatorAuthorityId,
          ...(original.originalTarget ? { originalTarget: original.originalTarget } : {}),
        };
      });
    },
    inspectSourceGroupExpiry(journalBindingKey, updateIds) {
      return inspectHistoricalSource(journalBindingKey, (file) =>
        inspectRoutingGroupExpiry(file, journalBindingKey, updateIds),
      );
    },
    inspectSourceCompletion(journalBindingKey, expected) {
      const completion = validateJournalSourceCompletion(
        expected,
        getTelegramUpdateJournalBindingPath(journalBindingKey) ?? "journal",
      );
      return inspectHistoricalSource(
        journalBindingKey,
        (file, _originals, path) =>
          inspectJournalSourceCompletion(file, completion, path),
      );
    },
    inspectQueuedReceipt(journalBindingKey, expected) {
      const queueOwner = validateQueuedReceiptObservation(
        expected,
        getTelegramUpdateJournalBindingPath(journalBindingKey) ?? "journal",
      );
      return inspectHistoricalSource(
        journalBindingKey,
        (file, _originals, path) =>
          inspectJournalQueuedReceipt(file, { ...expected, queueOwner }, path),
      );
    },
    resolveHandoffSource(source) {
      const root = deps.getRuntimeDir?.(), profile = deps.base.getProfileName();
      if (!root || !deps.base.withSourceSerialization?.assertRoot) return undefined;
      deps.base.withSourceSerialization.assertRoot(root);
      const expected = sessionRecipientPath(root, profile, source.sessionId, source.recipientBindingKey);
      if (!expected) return undefined;
      const binding = createFollowerResolver(source.recipientBindingKey, true, source.sessionId)();
      return binding?.acceptHandoffForSettlement && getTelegramUpdateJournalBindingPath(binding.recoveryKey) === expected
        ? binding : undefined;
    },
    hasQueueHandoffOffer,
    async adoptPredecessorPending(input) {
      const {
        recipientBindingKey,
        predecessorSessionId,
        successorSessionId,
        isCurrent,
      } = input;
      if (
        !recipientBindingKey ||
        !predecessorSessionId ||
        !successorSessionId ||
        predecessorSessionId === successorSessionId ||
        typeof isCurrent !== "function"
      ) {
        throw new Error(
          "Telegram session adoption requires distinct exact session identities.",
        );
      }
      if (!canReplay(recipientBindingKey, predecessorSessionId)) return { adoptedUpdateIds: [], retainedUpdateIds: [] };
      const sourcesCurrent = () => isCurrent() && canReplay(recipientBindingKey, predecessorSessionId) &&
        canReplay(recipientBindingKey, successorSessionId);
      const assertCurrent = () => {
        if (!sourcesCurrent())
          throw new Error(
            "Telegram session adoption lost successor authority.",
          );
      };
      assertCurrent();
      const predecessor = createFollowerResolver(
        recipientBindingKey,
        false,
        predecessorSessionId,
      )();
      const successor = createFollowerResolver(
        recipientBindingKey,
        false,
        successorSessionId,
      )();
      if (
        !predecessor?.readForProtection ||
        !successor?.readForProtection ||
        predecessor.recoveryKey === successor.recoveryKey
      ) {
        throw new Error(
          "Telegram session adoption requires exact predecessor and successor journals.",
        );
      }
      const result: TelegramSessionPendingAdoptionResult = {
        adoptedUpdateIds: [],
        retainedUpdateIds: [],
      };
      // Non-repairing selection; the abandonment CAS rechecks each exact entry under the source lock.
      const candidates = predecessor
        .readForProtection()
        .entries.filter(isAdoptablePendingEntry)
        .sort((left, right) => left.updateId - right.updateId);
      for (const entry of candidates) {
        assertCurrent();
        // Commit away first: a crash afterwards preserves the private original instead of duplicating execution.
        const committed = predecessor.journal.abandonPending({
          journalBindingKey: predecessor.recoveryKey,
          entry,
          operatorAuthorityId: `${TELEGRAM_SESSION_ADOPTION_AUTHORITY_PREFIX}${successorSessionId}`,
          isCurrent: sourcesCurrent,
        });
        if (committed.duplicate) {
          result.retainedUpdateIds.push(entry.updateId);
          continue;
        }
        assertCurrent();
        if (successor.journal.appendAdmitted) {
          // A release failure cannot undo publication, but must stop this sequence
          // before another predecessor entry is committed away.
          let releaseFailure: { error: unknown } | undefined;
          await successor.journal.appendAdmitted([entry.update], sourcesCurrent, assertCurrent,
            error => { releaseFailure = { error }; });
          if (releaseFailure) throw releaseFailure.error;
        } else {
          successor.journal.appendBatch([entry.update], undefined, sourcesCurrent);
        }
        assertCurrent();
        const saved = successor.readForProtection().entries.find(candidate => candidate.updateId === entry.updateId);
        if (!saved || !isAdoptablePendingEntry(saved) || !isDeepStrictEqual(saved.update, entry.update))
          throw new Error("Telegram session adoption could not confirm successor custody.");
        assertCurrent();
        result.adoptedUpdateIds.push(entry.updateId);
      }
      return result;
    },
    createRecipientResolver: (bindingKey, sessionId) =>
      createFollowerResolver(bindingKey, false, sessionId),
    createLegacyRecipientResolver: (bindingKey) =>
      createFollowerResolver(bindingKey, false, undefined, true),
    createPathResolver: (path) =>
      createTelegramUpdateJournalRuntimeBindingResolver({
        ...getSharedResolverPorts(),
        getJournalPath: () => path,
      }),
  };
  return runtime;
}

/** Only a refused source acquisition, never an exception from inside the source loan. */
export class TelegramJournalSourceBusyError extends TelegramFileTransactionBusyError {}

// Release State before yielding on source contention. Neither an entered mutation
// nor an ambiguous State close may be repeated.
export function runTelegramJournalStatePhase<T>(
  withState: <R>(operation: () => R) => R, current: () => boolean, commit: () => T,
  onWait?: (guard: "state" | "source") => void,
  afterRelease?: (result: T) => void,
): T | Promise<T> {
  const deadline = performance.now() + 2_000;
  let reported = false;
  function attempt(): T | Promise<T> {
    if (!current()) throw new Error("Telegram journal disposition authority changed.");
    let entered = false, completed = false;
    try {
      const published = withState(() => {
        entered = true;
        if (!current()) throw new Error("Telegram journal disposition authority changed.");
        const result = commit();
        completed = true;
        return result;
      });
      // Prepare before yielding even on delayed entry. A preparation fault cannot replay the commit.
      afterRelease?.(published);
      return published;
    } catch (error) {
      if (completed || !(error instanceof TelegramFileTransactionBusyError) ||
          (entered && !(error instanceof TelegramJournalSourceBusyError))) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      if (!reported && remaining < 1_950) {
        reported = true;
        onWait?.(entered ? "source" : "state");
      }
      return delay(Math.min(5, remaining)).then(() => {
        if (performance.now() >= deadline) throw error;
        return attempt();
      });
    }
  }
  return attempt();
}

const JOURNAL_SOURCE_MUTEX = "journals.mutex.sqlite";
type SourceSerializer = NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>;
type RootedSourceAttempt = <T>(operation: () => T) => { acquired: false } | { acquired: true; result: T };
const rootedSourceAttempts = new WeakMap<SourceSerializer, RootedSourceAttempt>();

// Only a native pre-entry refusal can yield. Never catch a callback or close failure,
// and keep polling preparation synchronous with publication after the guard closes.
function runRootedSourcePhase<T>(trySource: RootedSourceAttempt, assertCurrent: () => void,
  enter: (waited: boolean) => T, afterRelease?: (result: T) => void): void | Promise<void> {
  const deadline = performance.now() + 2_000;
  function attempt(waited: boolean): void | Promise<void> {
    if (!waited || performance.now() < deadline) {
      assertCurrent();
      const result = trySource(() => enter(waited));
      if (result.acquired) { afterRelease?.(result.result); return; }
      const remaining = deadline - performance.now();
      if (remaining > 0) return delay(Math.min(5, remaining)).then(() => attempt(true));
    }
    throw new TelegramFileTransactionBusyError("Telegram journal source SQLite mutex is busy.");
  }
  return attempt(false);
}

export function getTelegramJournalSourceMutexPath(runtimeDir: string): string {
  return join(runtimeDir, JOURNAL_SOURCE_MUTEX);
}

/**
 * Journal-owned cross-family source serializer, lock-only and never authorization. Its guard lives
 * in the runtime service directory, so journal work never touches `telegram.json` or its
 * transaction. Acquire Workspace admission and any sender (config) admission first; never acquire
 * owners inside it. Callbacks must be synchronous: a returned promise is unprotected after its
 * synchronous prefix.
 */
export function createTelegramJournalSourceSerialization(
  getTransactionPath: () => string = () =>
    getTelegramJournalSourceMutexPath(resolveTelegramRuntimeDir()),
): SourceSerializer {
  const guard = getTransactionPath();
  if (!isAbsolute(guard) || resolve(guard) !== guard || !guard.endsWith(".mutex.sqlite"))
    throw createJournalError("conflict", guard, "requires a canonical source mutex");
  const directory = dirname(guard);
  const rooted = basename(directory) === "runtime";
  if (rooted && guard !== getTelegramJournalSourceMutexPath(directory))
    throw createJournalError("conflict", guard, "requires the common journal source mutex");
  const root = rooted ? dirname(directory) : undefined;
  let lost = false;
  const changed = (): never => {
    lost = true;
    throw createJournalError("conflict", guard, "source serialization root changed");
  };
  const bindDirectory = (directory: string) => {
    let identity: BigIntStats | undefined;
    return () => {
      const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (identity) {
        if (!current || current.dev !== identity.dev || current.ino !== identity.ino) changed();
      } else if (current) {
        if (!current.isDirectory() || realpathSync(directory) !== directory) changed();
        identity = current;
      }
      return current !== undefined;
    };
  };
  const checkRoot = root ? bindDirectory(root) : undefined;
  const checkDirectory = bindDirectory(directory);
  const assertCurrent = () => {
    if (lost || getTransactionPath() !== guard) changed();
    checkRoot?.();
    checkDirectory();
  };
  const assertRoot = (directory: string, familyDirectory?: string) => {
    assertCurrent();
    // Reject a foreign explicit path without invalidating unrelated bindings on the correct root.
    if (directory !== root)
      throw createJournalError("conflict", directory, "is outside the serialized journal root");
    if (familyDirectory && familyDirectory !== root) {
      // Only sessions/<id> can intervene. Neither component may redirect an otherwise exact path.
      for (const component of [dirname(familyDirectory), familyDirectory]) {
        const stat = lstatSync(component, { throwIfNoEntry: false });
        if (!stat) break;
        if (!stat.isDirectory()) throw createJournalError("conflict", component, "requires an unlinked session directory");
      }
    }
  };
  const checked = <T>(operation: () => T) => () => {
    assertCurrent();
    heldJournalSources.add(guard);
    try {
      const result = operation();
      assertCurrent();
      return result;
    } finally { heldJournalSources.delete(guard); }
  };
  const serialize = <T>(operation: () => T, mode?: "try"): T => {
    let entered = false;
    try {
      return withTelegramSynchronousSqliteTransaction(guard, checked(() => {
        entered = true;
        return operation();
      }), `Telegram journal source SQLite mutex is busy: ${guard}`, { mode, budgetMs: 2_000, beforeAttempt: assertCurrent });
    } catch (error) {
      if (!entered && error instanceof TelegramFileTransactionBusyError)
        throw new TelegramJournalSourceBusyError(error.message, { cause: error });
      throw error;
    }
  };
  // An extra unrooted gate cannot certify a family root or lend its mutex to an append.
  if (!root) return serialize;
  const serializer = Object.freeze(Object.assign(serialize, { assertRoot }));
  rootedSourceAttempts.set(serializer, operation => {
    assertCurrent();
    return tryTelegramSqliteTransaction(guard, checked(operation));
  });
  return serializer;
}

/** Exact unhanded queued receipt member: requested id, queue kind and owner identity. */
function isExactQueuedReceiptEntry(
  entry: TelegramUpdateJournalEntry,
  requestedIds: ReadonlySet<number>,
  queueKind: TelegramUpdateJournalEntry["queueKind"],
  owner: Parameters<typeof areTelegramUpdateJournalQueueOwnersEqual>[1],
): boolean {
  return (
    requestedIds.has(entry.updateId) &&
    entry.state === "queued" &&
    entry.queueKind === queueKind &&
    !!entry.queueOwner &&
    entry.queueHandoff === undefined &&
    areTelegramUpdateJournalQueueOwnersEqual(entry.queueOwner, owner)
  );
}

type TelegramJournalRunMutation<
  F extends TelegramUpdateJournalCodecFile = TelegramUpdateJournalFile,
> = <T>(
  operation: (read: () => ReadTelegramUpdateJournalResult<F>) => T,
  mode?: "try",
) => T;

/** Store-owned scope, strict reads and the single publisher shared by the receipt, disposition and routing operations. */
interface TelegramJournalOperationContext<F extends TelegramUpdateJournalCodecFile = TelegramUpdateJournalFile> {
  readonly path: string;
  readonly profile: string;
  readonly version: F["version"];
  readonly expectedIdentity: TelegramUpdateJournalBotIdentity;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly sourceAccess: TelegramUpdateJournalStoreOptions["sourceAccess"];
  readonly queueRuntimeIdentity: TelegramUpdateJournalStoreOptions["queueRuntimeIdentity"];
  readonly recoveryBinding?: { recipientBindingKey: string; isCurrent: () => boolean };
  readonly getNowMs: () => number;
  readonly getQueueProcessLiveness: typeof getTelegramProcessLiveness;
  readonly onPublicationBoundary: TelegramUpdateJournalStoreOptions["onPublicationBoundary"];
  readonly runMutation: TelegramJournalRunMutation<F>;
  /** Serialized like `runMutation` but outside the optional writer admission. */
  readonly runMutationCore: TelegramJournalRunMutation<F>;
  readonly readCurrentStrict: (
    allowReconciliation?: boolean,
  ) => ReadTelegramUpdateJournalResult<F>;
  readonly publishMutation: (
    current: ReadTelegramUpdateJournalResult<F>,
    entries: TelegramUpdateJournalEntry[],
    contentChanged: boolean,
    operatorDispositions?: TelegramUpdateJournalFile["operatorDispositions"],
    acceptedThroughUpdateId?: number,
    publicationBoundary?: TelegramUpdateJournalStoreOptions["onPublicationBoundary"],
    sourceCompletions?: TelegramUpdateJournalFile["sourceCompletions"],
    pollingBatch?: TelegramUpdateJournalEntryDigest[],
    emptyProbeStop?: TelegramUpdateJournalLowCursorStop,
  ) => { file: TelegramUpdateJournalCodecFile; serializedBytes: number };
}

function createEmptyProbeCompletion<F extends TelegramUpdateJournalCodecFile>(context: TelegramJournalOperationContext<F>):
  TelegramUpdateJournalStore["completeEmptyProbe"] {
  const { path, profile, expectedIdentity, runMutation, sourceAccess, readCurrentStrict, publishMutation, onPublicationBoundary } = context;
  return (stop, revision, isCurrent) => {
    const root = getTelegramUpdateJournalRoot(path);
    const guard = getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity: expectedIdentity });
    runMutation(read => {
      const check = () => {
        if (!isCurrent() || !isDeepStrictEqual(readLowCursorStopEvidence(guard, root, profile, expectedIdentity.tokenSha256), stop))
          throw createJournalError("conflict", path, "empty probe authority changed");
      };
      check();
      const current = sourceAccess ? read() : readCurrentStrict(false);
      const file = current.file;
      if ((file.revision ?? 0) !== revision || stop.last >= stop.savedCursor || file.entries.length ||
          file.operatorDispositions?.length || file.sourceCompletions?.length)
        throw createJournalError("conflict", path, "empty probe custody changed");
      if (file.acceptedThroughUpdateId === stop.savedCursor) {
        // Cursor zero means no historical ACK. Persist the exact receipt before retiring the shared guard.
        publishMutation(current, [], true, undefined, 0, (phase, target) => {
          onPublicationBoundary?.(phase, target);
          if (phase === "after-write-before-rename") check();
        }, undefined, undefined, stop);
      } else if (file.acceptedThroughUpdateId !== 0 || !isDeepStrictEqual(file.emptyProbeStop, stop)) {
        throw createJournalError("conflict", path, "empty probe predecessor changed");
      }
      check();
      unlinkSync(guard);
    });
  };
}

function createTelegramJournalQueueReceiptOperations<F extends TelegramUpdateJournalCodecFile>(
  context: TelegramJournalOperationContext<F>,
): Pick<
  TelegramUpdateJournalStore<TelegramUpdateJournalFile["version"]>,
  | "markQueued"
  | "cancelQueuedHandoff"
  | "completeQueued"
  | "completeQueuedExact"
  | "discardQueued"
  | "recoverDeadQueueOwner"
  | "inspectQueuedReceipt"
> & {
  offer: (input: TelegramUpdateJournalQueueHandoffInput, run: TelegramJournalRunMutation<F>) => TelegramUpdateJournalQueueHandoffOfferResult;
  accept: (input: TelegramUpdateJournalQueueHandoffInput, run: TelegramJournalRunMutation<F>) => TelegramUpdateJournalQueueHandoffAcceptResult;
} {
  const {
    path,
    queueRuntimeIdentity,
    runMutation,
    sourceAccess,
    version,
    publishMutation,
    onPublicationBoundary,
    getNowMs,
    getQueueProcessLiveness,
    runMutationCore,
  } = context;
  // Handoff and dead-owner disposal may change only proven custody, never repair a damaged family.
  const readCustody = (read: () => ReadTelegramUpdateJournalResult<F>) =>
    sourceAccess ? read() : context.readCurrentStrict(false);
  const assertCurrentHandoff = (input: TelegramUpdateJournalQueueHandoffInput) => {
    if (input.isCurrent && !input.isCurrent()) {
      throw createJournalError("conflict", path, "queue handoff authority is no longer current");
    }
  };
  const validateQueueHandoffInput = (
    input: TelegramUpdateJournalQueueHandoffInput,
    operation: "offer" | "accept" | "cancel",
  ): {
    expectedOwner: TelegramUpdateJournalQueueOwner;
    recipientOwner: TelegramUpdateJournalQueueOwnerIdentity;
    requestedIds: Set<number>;
    handoffId: string;
  } => {
    if (
      (input.queueKind !== "prompt" && input.queueKind !== "control") ||
      !isNonEmptyString(input.receiptId) ||
      !Array.isArray(input.sourceUpdateIds) ||
      input.sourceUpdateIds.length === 0 ||
      !isBoundedString(
        input.handoffToken,
        TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_TOKEN_MAX_LENGTH,
      ) ||
      input.handoffToken.length <
        TELEGRAM_UPDATE_JOURNAL_QUEUE_HANDOFF_TOKEN_MIN_LENGTH
    ) {
      throw createJournalError(
        "invalid",
        path,
        `received an invalid queue handoff ${operation}`,
      );
    }
    const expectedOwner = validateJournalQueueOwner(input.expectedOwner, path);
    const recipientOwner = validateJournalQueueOwnerIdentity(
      input.recipientOwner,
      path,
    );
    const runtimeIdentity =
      operation === "accept" ? recipientOwner : expectedOwner;
    if (
      queueRuntimeIdentity &&
      (runtimeIdentity.instanceId !== queueRuntimeIdentity.instanceId ||
        runtimeIdentity.processId !== queueRuntimeIdentity.processId ||
        runtimeIdentity.processBirthId !== queueRuntimeIdentity.processBirthId)
    ) {
      throw createJournalError(
        "conflict",
        path,
        operation === "accept"
          ? `cannot accept queue receipt ${input.receiptId} for another runtime`
          : `cannot ${operation} foreign queue receipt ${input.receiptId}`,
      );
    }
    const requestedIds = new Set<number>();
    for (const updateId of input.sourceUpdateIds) {
      if (!isSafeNonNegativeInteger(updateId) || requestedIds.has(updateId)) {
        throw createJournalError(
          "invalid",
          path,
          `received invalid queue handoff ${operation} update ids`,
        );
      }
      requestedIds.add(updateId);
    }
    return {
      expectedOwner,
      recipientOwner,
      requestedIds,
      handoffId: createTelegramUpdateQueueHandoffId({
        handoffToken: input.handoffToken,
        queueKind: input.queueKind,
        receiptId: input.receiptId,
        sourceUpdateIds: [...requestedIds],
        expectedOwner,
        recipientOwner,
      }),
    };
  };
  const getExactQueuedReceiptEntries = (
    current: ReadTelegramUpdateJournalResult<F>,
    input: Pick<
      TelegramUpdateJournalQueueHandoffInput,
      "queueKind" | "receiptId"
    >,
    requestedIds: ReadonlySet<number>,
  ): TelegramUpdateJournalEntry[] => {
    const receiptEntries = current.file.entries.filter(
      (entry) => entry.queueReceiptId === input.receiptId,
    );
    if (
      receiptEntries.length !== requestedIds.size ||
      receiptEntries.some(
        (entry) =>
          !requestedIds.has(entry.updateId) ||
          entry.state !== "queued" ||
          entry.queueKind !== input.queueKind,
      )
    ) {
      throw createJournalError(
        "conflict",
        path,
        `cannot hand off stale queue receipt ${input.receiptId}`,
      );
    }
    return receiptEntries;
  };
  const completeQueued = (
    receipts: readonly TelegramUpdateJournalQueuedCompletion[],
    completionInput?: readonly TelegramUpdateJournalSourceCompletion[],
    exact = false,
    isCurrent?: () => boolean,
  ): TelegramUpdateJournalRemoveResult =>
    runMutation((readCurrent) => {
      if (exact && !sourceAccess)
        throw createJournalError(
          "invalid",
          path,
          "source completion requires an exact source handle",
        );
      const completions = exact
        ? validateJournalSourceCompletions(completionInput, path, version)
        : undefined;
      if (!Array.isArray(receipts) || receipts.length === 0)
        throw createJournalError(
          "invalid",
          path,
          "received no queued receipts to complete",
        );
      const current = readCurrent();
      const receiptIds = new Set<string>(),
        requestedUpdateIds = new Set<number>();
      const queueGroups = new Map<string, TelegramUpdateJournalEntry[]>();
      for (const entry of current.file.entries) {
        if (!entry.queueReceiptId) continue;
        const group = queueGroups.get(entry.queueReceiptId) ?? [];
        group.push(entry);
        queueGroups.set(entry.queueReceiptId, group);
      }
      for (const receipt of receipts) {
        if (
          (receipt.queueKind !== "prompt" && receipt.queueKind !== "control") ||
          !isNonEmptyString(receipt.receiptId) ||
          receiptIds.has(receipt.receiptId) ||
          !Array.isArray(receipt.sourceUpdateIds) ||
          receipt.sourceUpdateIds.length === 0
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid queued completion receipt",
          );
        }
        receiptIds.add(receipt.receiptId);
        const queueOwner = validateJournalQueueOwner(receipt.queueOwner, path);
        if (
          queueRuntimeIdentity &&
          (queueOwner.instanceId !== queueRuntimeIdentity.instanceId ||
            queueOwner.processId !== queueRuntimeIdentity.processId ||
            queueOwner.processBirthId !== queueRuntimeIdentity.processBirthId)
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot complete foreign queue receipt ${receipt.receiptId}`,
          );
        }
        const sourceUpdateIds = new Set<number>();
        for (const updateId of receipt.sourceUpdateIds) {
          if (
            !isSafeNonNegativeInteger(updateId) ||
            sourceUpdateIds.has(updateId) ||
            requestedUpdateIds.has(updateId)
          ) {
            throw createJournalError(
              "invalid",
              path,
              "received overlapping queued completion update ids",
            );
          }
          sourceUpdateIds.add(updateId);
          requestedUpdateIds.add(updateId);
        }
        const persistedReceiptEntries = queueGroups.get(receipt.receiptId) ?? [];
        if (
          persistedReceiptEntries.length !== sourceUpdateIds.size ||
          persistedReceiptEntries.some(
            (entry) =>
              !sourceUpdateIds.has(entry.updateId) ||
              entry.state !== "queued" ||
              entry.queueKind !== receipt.queueKind ||
              !entry.queueOwner ||
              entry.queueHandoff !== undefined ||
              !areTelegramUpdateJournalQueueOwnersEqual(
                entry.queueOwner,
                queueOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot complete stale or foreign queue receipt ${receipt.receiptId}`,
          );
        }
      }
      const removedEntries = current.file.entries.filter((entry) =>
        requestedUpdateIds.has(entry.updateId),
      );
      const removedUpdateIds = removedEntries.map((entry) => entry.updateId);
      if (removedUpdateIds.length !== requestedUpdateIds.size)
        throw createJournalError(
          "conflict",
          path,
          "queued completion did not resolve every source update",
        );
      if (completions) {
        const sources = new Map(
          removedEntries.map((entry) => [
            entry.updateId,
            createTelegramUpdateJournalEntryDigest(entry).sourceSha256,
          ]),
        );
        if (
          completions.some(
            (completion) =>
              sources.get(completion.updateId) !== completion.sourceSha256,
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            "queued completion source changed or belongs to another receipt",
          );
        }
      }
      const sourceCompletions = completions
        ? [...(current.file.sourceCompletions ?? []), ...completions].sort(
            (a, b) => a.updateId - b.updateId,
          )
        : current.file.sourceCompletions;
      if (sourceCompletions?.length)
        validateJournalSourceCompletions(sourceCompletions, path, version);
      if (isCurrent && !isCurrent())
        throw createJournalError("conflict", path, "queued completion authority changed");
      const published = publishMutation(
        current,
        current.file.entries.filter(
          (entry) => !requestedUpdateIds.has(entry.updateId),
        ),
        true,
        current.file.operatorDispositions,
        current.file.acceptedThroughUpdateId,
        onPublicationBoundary,
        sourceCompletions,
      );
      return {
        removedUpdateIds,
        entryCount: published.file.entries.length,
        serializedBytes: published.serializedBytes,
        ...(completions
          ? {
              sourceCompletions: completions.map((completion) => ({
                ...completion,
              })),
            }
          : {}),
      };
    });
  return {
    markQueued(receipt) {
      return runMutation((readCurrent) => {
        if (
          (receipt.queueKind !== "prompt" && receipt.queueKind !== "control") ||
          !isNonEmptyString(receipt.receiptId) ||
          !Array.isArray(receipt.sourceUpdateIds) ||
          receipt.sourceUpdateIds.length === 0
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid queue receipt",
          );
        }
        const requestedOwner = validateJournalQueueOwnerIdentity(
          receipt.owner,
          path,
        );
        if (
          queueRuntimeIdentity &&
          (requestedOwner.instanceId !== queueRuntimeIdentity.instanceId ||
            requestedOwner.processId !== queueRuntimeIdentity.processId ||
            requestedOwner.processBirthId !==
              queueRuntimeIdentity.processBirthId)
        ) {
          throw createJournalError(
            "conflict",
            path,
            "cannot acquire a queue receipt for another runtime process generation",
          );
        }
        const requestedIds = new Set<number>();
        for (const updateId of receipt.sourceUpdateIds) {
          if (
            !isSafeNonNegativeInteger(updateId) ||
            requestedIds.has(updateId)
          ) {
            throw createJournalError(
              "invalid",
              path,
              "received invalid or duplicate queue receipt update ids",
            );
          }
          requestedIds.add(updateId);
        }
        const current = readCurrent();
        const existingReceiptEntries: TelegramUpdateJournalEntry[] = [];
        const entriesById = new Map<number, TelegramUpdateJournalEntry>();
        for (const entry of current.file.entries) {
          entriesById.set(entry.updateId, entry);
          if (entry.queueReceiptId === receipt.receiptId) {
            existingReceiptEntries.push(entry);
          }
        }
        const existingReceiptIds = new Set(
          existingReceiptEntries.map((entry) => entry.updateId),
        );
        if (
          existingReceiptIds.size > 0 &&
          (existingReceiptIds.size !== requestedIds.size ||
            [...existingReceiptIds].some(
              (updateId) => !requestedIds.has(updateId),
            ))
        ) {
          throw createJournalError(
            "conflict",
            path,
            `has a conflicting queue receipt ${receipt.receiptId}`,
          );
        }
        let queueOwner = existingReceiptEntries[0]?.queueOwner;
        if (existingReceiptEntries.length === 0) {
          const acquiredAtMs = getNowMs();
          if (!isSafeNonNegativeInteger(acquiredAtMs)) {
            throw createJournalError(
              "invalid",
              path,
              "received an invalid queue acquisition timestamp",
            );
          }
          queueOwner = {
            ...requestedOwner,
            acquisitionId: randomUUID(),
            acquiredAtMs,
          };
        }
        const queuedUpdateIds: number[] = [];
        const duplicateUpdateIds: number[] = [];
        for (const updateId of receipt.sourceUpdateIds) {
          const entry = entriesById.get(updateId);
          if (!entry) {
            throw createJournalError(
              "conflict",
              path,
              `cannot queue missing update ${updateId}`,
            );
          }
          if (entry.preApprovalExcluded) {
            throw createJournalError(
              "pairing-evidence",
              path,
              `cannot queue excluded update ${updateId}`,
            );
          }
          if (entry.state === "queued") {
            if (
              entry.queueKind !== receipt.queueKind ||
              entry.queueReceiptId !== receipt.receiptId
            ) {
              throw createJournalError(
                "conflict",
                path,
                `update ${updateId} belongs to another queue receipt`,
              );
            }
            duplicateUpdateIds.push(updateId);
            continue;
          }
          if (entry.state === "failed") {
            throw createJournalError(
              "conflict",
              path,
              `cannot queue failed update ${updateId}`,
            );
          }
          entriesById.set(updateId, {
            updateId: entry.updateId,
            update: entry.update,
            admittedAtMs: entry.admittedAtMs,
            ...(entry.preApprovalExcluded !== undefined
              ? { preApprovalExcluded: entry.preApprovalExcluded }
              : {}),
            ...(entry.routingInput
              ? { routingInput: { ...entry.routingInput } }
              : {}),
            ...(entry.privateTextReply ? { privateTextReply: structuredClone(entry.privateTextReply) } : {}),
            state: "queued",
            queueKind: receipt.queueKind,
            queueReceiptId: receipt.receiptId,
            queueOwner: cloneJournalQueueOwner(queueOwner!),
          });
          queuedUpdateIds.push(updateId);
        }
        const contentChanged = queuedUpdateIds.length > 0;
        const published = publishMutation(
          current,
          contentChanged
            ? current.file.entries.map((entry) =>
                entriesById.get(entry.updateId)!,
              )
            : current.file.entries,
          contentChanged,
        );
        return {
          queuedUpdateIds,
          duplicateUpdateIds,
          ...(queueOwner
            ? { queueOwner: cloneJournalQueueOwner(queueOwner) }
            : {}),
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    offer(input, run) {
      return run((readCurrent) => {
        const { expectedOwner, recipientOwner, requestedIds, handoffId } =
          validateQueueHandoffInput(input, "offer");
        if (
          isTelegramUpdateJournalQueueOwnerProcess(
            expectedOwner,
            recipientOwner,
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot hand queue receipt ${input.receiptId} to the same runtime process`,
          );
        }
        const current = readCustody(readCurrent);
        const receiptEntries = getExactQueuedReceiptEntries(
          current,
          input,
          requestedIds,
        );
        if (
          receiptEntries.some(
            (entry) =>
              !entry.queueOwner ||
              !areTelegramUpdateJournalQueueOwnersEqual(
                entry.queueOwner,
                expectedOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot offer stale queue receipt ${input.receiptId}`,
          );
        }
        const existingHandoff = receiptEntries[0]?.queueHandoff;
        if (existingHandoff) {
          if (
            existingHandoff.handoffId !== handoffId ||
            !isDeepStrictEqual(existingHandoff.recipientOwner, recipientOwner)
          ) {
            throw createJournalError(
              "conflict",
              path,
              `queue receipt ${input.receiptId} already has another handoff offer`,
            );
          }
          return {
            handoff: cloneJournalQueueHandoff(existingHandoff),
            previousOwner: cloneJournalQueueOwner(expectedOwner),
            offeredUpdateIds: [...requestedIds].sort((a, b) => a - b),
            duplicate: true,
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        const offeredAtMs = getNowMs();
        if (!isSafeNonNegativeInteger(offeredAtMs)) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid queue handoff offer timestamp",
          );
        }
        const handoff: TelegramUpdateJournalQueueHandoff = {
          handoffId,
          offeredAtMs,
          recipientOwner,
        };
        assertCurrentHandoff(input);
        const published = publishMutation(
          current,
          current.file.entries.map((entry) =>
            requestedIds.has(entry.updateId)
              ? { ...entry, queueHandoff: cloneJournalQueueHandoff(handoff) }
              : entry,
          ),
          true,
        );
        return {
          handoff: cloneJournalQueueHandoff(handoff),
          previousOwner: cloneJournalQueueOwner(expectedOwner),
          offeredUpdateIds: [...requestedIds].sort((a, b) => a - b),
          duplicate: false,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    accept(input, run) {
      return run((readCurrent) => {
        const { expectedOwner, recipientOwner, requestedIds, handoffId } =
          validateQueueHandoffInput(input, "accept");
        const current = readCustody(readCurrent);
        const receiptEntries = getExactQueuedReceiptEntries(
          current,
          input,
          requestedIds,
        );
        const existingOwner = receiptEntries[0]?.queueOwner;
        if (
          existingOwner &&
          existingOwner.handoffId === handoffId &&
          isTelegramUpdateJournalQueueOwnerProcess(
            existingOwner,
            recipientOwner,
          )
        ) {
          if (
            receiptEntries.some(
              (entry) =>
                !entry.queueOwner ||
                !areTelegramUpdateJournalQueueOwnersEqual(
                  entry.queueOwner,
                  existingOwner,
                ) ||
                entry.queueHandoff !== undefined,
            )
          ) {
            throw createJournalError(
              "conflict",
              path,
              `queue receipt ${input.receiptId} has inconsistent accepted handoff authority`,
            );
          }
          return {
            handoffId,
            queueOwner: cloneJournalQueueOwner(existingOwner),
            acceptedUpdateIds: [...requestedIds].sort((a, b) => a - b),
            duplicate: true,
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        if (
          receiptEntries.some(
            (entry) =>
              !entry.queueOwner ||
              !areTelegramUpdateJournalQueueOwnersEqual(
                entry.queueOwner,
                expectedOwner,
              ) ||
              entry.queueHandoff?.handoffId !== handoffId ||
              !isDeepStrictEqual(
                entry.queueHandoff.recipientOwner,
                recipientOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot accept stale or unauthenticated queue handoff ${input.receiptId}`,
          );
        }
        const acquiredAtMs = getNowMs();
        if (!isSafeNonNegativeInteger(acquiredAtMs)) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid queue handoff acquisition timestamp",
          );
        }
        const queueOwner: TelegramUpdateJournalQueueOwner = {
          ...recipientOwner,
          acquisitionId: randomUUID(),
          acquiredAtMs,
          handoffId,
        };
        assertCurrentHandoff(input);
        const published = publishMutation(
          current,
          current.file.entries.map((entry) =>
            requestedIds.has(entry.updateId)
              ? {
                  updateId: entry.updateId,
                  update: entry.update,
                  admittedAtMs: entry.admittedAtMs,
                  ...(entry.preApprovalExcluded !== undefined
                    ? { preApprovalExcluded: entry.preApprovalExcluded }
                    : {}),
                  ...(entry.privateTextReply ? { privateTextReply: structuredClone(entry.privateTextReply) } : {}),
                  ...(entry.routingInput ? { routingInput: structuredClone(entry.routingInput) } : {}),
                  state: "queued" as const,
                  queueKind: input.queueKind,
                  queueReceiptId: input.receiptId,
                  queueOwner: cloneJournalQueueOwner(queueOwner),
                  ...(entry.inputProvenance
                    ? {
                        inputProvenance: structuredClone(entry.inputProvenance),
                      }
                    : {}),
                }
              : entry,
          ),
          true,
        );
        return {
          handoffId,
          previousOwner: cloneJournalQueueOwner(expectedOwner),
          queueOwner: cloneJournalQueueOwner(queueOwner),
          acceptedUpdateIds: [...requestedIds].sort((a, b) => a - b),
          duplicate: false,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    cancelQueuedHandoff(input) {
      return runMutation((readCurrent) => {
        const { expectedOwner, recipientOwner, requestedIds, handoffId } =
          validateQueueHandoffInput(input, "cancel");
        const current = readCustody(readCurrent);
        const receiptEntries = getExactQueuedReceiptEntries(
          current,
          input,
          requestedIds,
        );
        if (
          receiptEntries.some(
            (entry) =>
              !entry.queueOwner ||
              !areTelegramUpdateJournalQueueOwnersEqual(
                entry.queueOwner,
                expectedOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot cancel stale queue handoff ${input.receiptId}`,
          );
        }
        const existingHandoff = receiptEntries[0]?.queueHandoff;
        if (!existingHandoff) {
          throw createJournalError(
            "conflict",
            path,
            `cannot cancel missing queue handoff offer ${input.receiptId}`,
          );
        }
        if (
          existingHandoff.handoffId !== handoffId ||
          !isDeepStrictEqual(existingHandoff.recipientOwner, recipientOwner)
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot cancel another queue handoff offer ${input.receiptId}`,
          );
        }
        const published = publishMutation(
          current,
          current.file.entries.map((entry) => {
            if (!requestedIds.has(entry.updateId)) return entry;
            const { queueHandoff: _queueHandoff, ...retained } = entry;
            return retained;
          }),
          true,
        );
        return {
          handoffId,
          previousOwner: cloneJournalQueueOwner(expectedOwner),
          cancelledUpdateIds: [...requestedIds].sort((a, b) => a - b),
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    completeQueued(receipts, isCurrent) {
      return completeQueued(receipts, undefined, false, isCurrent);
    },
    completeQueuedExact(receipts, completions) {
      return completeQueued(receipts, completions, true);
    },
    discardQueued(input) {
      return runMutation((readCurrent) => {
        if (
          (input.queueKind !== "prompt" && input.queueKind !== "control") ||
          !isNonEmptyString(input.receiptId) ||
          !Array.isArray(input.sourceUpdateIds) ||
          input.sourceUpdateIds.length === 0
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid queue discard",
          );
        }
        const expectedOwner = validateJournalQueueOwner(
          input.expectedOwner,
          path,
        );
        if (
          queueRuntimeIdentity &&
          (expectedOwner.instanceId !== queueRuntimeIdentity.instanceId ||
            expectedOwner.processId !== queueRuntimeIdentity.processId ||
            expectedOwner.processBirthId !==
              queueRuntimeIdentity.processBirthId)
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot discard foreign queue receipt ${input.receiptId}`,
          );
        }
        const requestedIds = new Set<number>();
        for (const updateId of input.sourceUpdateIds) {
          if (
            !isSafeNonNegativeInteger(updateId) ||
            requestedIds.has(updateId)
          ) {
            throw createJournalError(
              "invalid",
              path,
              "received invalid queue discard update ids",
            );
          }
          requestedIds.add(updateId);
        }
        const current = readCurrent();
        const receiptEntries = current.file.entries.filter(
          (entry) => entry.queueReceiptId === input.receiptId,
        );
        if (
          receiptEntries.length !== requestedIds.size ||
          receiptEntries.some(
            (entry) =>
              !isExactQueuedReceiptEntry(
                entry,
                requestedIds,
                input.queueKind,
                expectedOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot discard stale queue receipt ${input.receiptId}`,
          );
        }
        const removedUpdateIds = [...requestedIds].sort((a, b) => a - b);
        const published = publishMutation(
          current,
          current.file.entries.filter(
            (entry) => !requestedIds.has(entry.updateId),
          ),
          true,
        );
        return {
          previousOwner: cloneJournalQueueOwner(expectedOwner),
          removedUpdateIds,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    recoverDeadQueueOwner(input) {
      return runMutation((readCurrent) => {
        if (!getQueueProcessLiveness) {
          throw createJournalError(
            "conflict",
            path,
            "cannot recover queue authority without a process-liveness proof",
          );
        }
        const deadOwner = validateJournalQueueOwner(input.deadOwner, path);
        let ownerLiveness: TelegramProcessLiveness;
        try {
          ownerLiveness = getQueueProcessLiveness({
            processId: deadOwner.processId,
            processBirthId: deadOwner.processBirthId,
          });
        } catch (error) {
          throw createJournalError(
            "io",
            path,
            "could not prove queued owner liveness",
            error,
          );
        }
        const recoveryOwner = validateJournalQueueOwnerIdentity(
          input.recoveryOwner,
          path,
        );
        if (
          queueRuntimeIdentity &&
          (recoveryOwner.instanceId !== queueRuntimeIdentity.instanceId ||
            recoveryOwner.processId !== queueRuntimeIdentity.processId ||
            recoveryOwner.processBirthId !==
              queueRuntimeIdentity.processBirthId)
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot recover queue receipt ${input.receiptId} for another runtime`,
          );
        }
        const requestedIds = new Set<number>();
        for (const updateId of input.sourceUpdateIds) {
          if (
            !isSafeNonNegativeInteger(updateId) ||
            requestedIds.has(updateId)
          ) {
            throw createJournalError(
              "invalid",
              path,
              "received invalid queue recovery update ids",
            );
          }
          requestedIds.add(updateId);
        }
        const current = readCustody(readCurrent);
        const receiptEntries = current.file.entries.filter(
          (entry) => entry.queueReceiptId === input.receiptId,
        );
        if (
          (input.queueKind !== "prompt" && input.queueKind !== "control") ||
          !isNonEmptyString(input.receiptId) ||
          requestedIds.size === 0 ||
          receiptEntries.length !== requestedIds.size ||
          receiptEntries.some(
            (entry) =>
              !isExactQueuedReceiptEntry(
                entry,
                requestedIds,
                input.queueKind,
                deadOwner,
              ),
          )
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot recover stale queue receipt ${input.receiptId}`,
          );
        }
        if (ownerLiveness !== "dead") {
          return {
            status:
              ownerLiveness === "alive"
                ? ("owner-alive" as const)
                : ("owner-unverifiable" as const),
            previousOwner: cloneJournalQueueOwner(deadOwner),
            recoveredUpdateIds: [] as [],
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        const scope = context.recoveryBinding;
        if (isTelegramUnifiedInputJournalVersion(version) && (!scope?.isCurrent() || deadOwner.handoffId ||
            receiptEntries.some(row => row.inputProvenance?.recipientBindingKey !== scope.recipientBindingKey ||
              row.preApprovalExcluded !== false || row.queueHandoff)))
          throw createJournalError("conflict", path, "queued recovery requires exact untransferred recipient custody");
        const recoveredUpdateIds = [...requestedIds].sort((a, b) => a - b);
        const published = publishMutation(
          current,
          current.file.entries.filter(
            (entry) => !requestedIds.has(entry.updateId),
          ),
          true, undefined, undefined, scope ? (stage, target) => {
            context.onPublicationBoundary?.(stage, target);
            if (!scope.isCurrent()) throw createJournalError("conflict", path, "queued recovery authority changed");
          } : context.onPublicationBoundary,
        );
        return {
          status: "recovered" as const,
          previousOwner: cloneJournalQueueOwner(deadOwner),
          recoveredUpdateIds,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      }, "try");
    },
    inspectQueuedReceipt(expected) {
      return runMutationCore((readCurrent) => {
        if (
          !sourceAccess ||
          !isTelegramUpdateJournalLegacyFamilyVersion(version)
        ) {
          throw createJournalError(
            "invalid",
            path,
            "queue receipt observation requires an exact legacy v1 source handle",
          );
        }
        const queueOwner = validateQueuedReceiptObservation(expected, path);
        const current = readCurrent();
        return inspectJournalQueuedReceipt(
          current.file,
          { ...expected, queueOwner },
          path,
        );
      });
    },
  };
}

function validateJournalExecutionFailure(path: string, input: TelegramUpdateJournalFailureInput) {
  if (
    !isSafeNonNegativeInteger(input.updateId) ||
    !isSafeNonNegativeInteger(input.expectedAttemptCount) ||
    !isSafeNonNegativeInteger(input.failedAtMs) ||
    !isBoundedString(
      input.failureClass,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_CLASS_MAX_LENGTH,
    ) ||
    !isBoundedString(
      input.summary,
      TELEGRAM_UPDATE_JOURNAL_FAILURE_SUMMARY_MAX_LENGTH,
    ) ||
    (input.disposition !== "retry-wait" && input.disposition !== "failed")
  ) {
    throw createJournalError(
      "invalid",
      path,
      "received invalid execution failure metadata",
    );
  }
  if (
    input.disposition === "retry-wait" &&
    (!isSafeNonNegativeInteger(input.nextRetryAtMs) ||
      input.nextRetryAtMs < input.failedAtMs ||
      input.terminalReason !== undefined)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "received invalid retry-wait disposition",
    );
  }
  if (
    input.disposition === "failed" &&
    (!isBoundedString(
      input.terminalReason,
      TELEGRAM_UPDATE_JOURNAL_TERMINAL_REASON_MAX_LENGTH,
    ) ||
      input.nextRetryAtMs !== undefined)
  ) {
    throw createJournalError(
      "invalid",
      path,
      "received invalid terminal failure disposition",
    );
  }
}

function prepareJournalExecutionFailure(
  path: string, input: TelegramUpdateJournalFailureInput, entry: TelegramUpdateJournalEntry | undefined,
): TelegramUpdateJournalEntry {
  if (!entry) {
    throw createJournalError(
      "conflict",
      path,
      `cannot fail missing update ${input.updateId}`,
    );
  }
  if (entry.state !== "pending" && entry.state !== "retry-wait") {
    throw createJournalError(
      "conflict",
      path,
      `cannot fail ${entry.state} update ${input.updateId}`,
    );
  }
  const previousAttemptCount = entry.failure?.attemptCount ?? 0;
  if (previousAttemptCount !== input.expectedAttemptCount ||
      (input.expectedSourceSha256 !== undefined && createTelegramUpdateJournalEntryDigest(entry).sourceSha256 !== input.expectedSourceSha256)) {
    throw createJournalError(
      "conflict",
      path,
      `update ${input.updateId} execution attempt changed`,
    );
  }
  const failure: TelegramUpdateJournalFailure = {
    attemptCount: previousAttemptCount + 1,
    failedAtMs: input.failedAtMs,
    failureClass: input.failureClass,
    summary: input.summary,
  };
  const terminalFailureId =
    input.disposition === "failed"
      ? createTelegramUpdateTerminalFailureId({
          updateId: entry.updateId,
          attemptCount: failure.attemptCount,
          failedAtMs: failure.failedAtMs,
          failureClass: failure.failureClass,
          terminalAtMs: input.failedAtMs,
          terminalReason: input.terminalReason!,
        })
      : undefined;
  return {
    updateId: entry.updateId,
    update: entry.update,
    admittedAtMs: entry.admittedAtMs,
    ...(entry.routingInput
      ? { routingInput: { ...entry.routingInput } }
      : {}),
    ...(entry.preApprovalExcluded !== undefined
      ? { preApprovalExcluded: entry.preApprovalExcluded }
      : {}),
    ...(entry.privateTextReply ? { privateTextReply: structuredClone(entry.privateTextReply) } : {}),
    state: input.disposition,
    failure,
    ...(input.disposition === "retry-wait"
      ? { nextRetryAtMs: input.nextRetryAtMs! }
      : {
          terminalAtMs: input.failedAtMs,
          terminalReason: input.terminalReason!,
          terminalFailureId: terminalFailureId!,
        }),
  };
}

function createTelegramJournalDispositionOperations<F extends TelegramUpdateJournalCodecFile>(
  context: TelegramJournalOperationContext<F>,
): Pick<
  TelegramUpdateJournalStore<TelegramUpdateJournalFile["version"]>,
  | "markExecutionFailure"
  | "applyOperatorDisposition"
  | "inspectPendingRetention"
  | "abandonPending"
> {
  const {
    runMutation,
    path,
    publishMutation,
    getNowMs,
    version,
    sourceAccess,
    readCurrentStrict,
    profile,
    expectedIdentity,
    maxBytes,
    onPublicationBoundary,
  } = context;

  return {
    markExecutionFailure(input) {
      return runMutation((readCurrent) => {
        validateJournalExecutionFailure(path, input);
        const current = readCurrent();
        const nextEntry = prepareJournalExecutionFailure(path, input,
          current.file.entries.find(candidate => candidate.updateId === input.updateId));
        const published = publishMutation(
          current,
          current.file.entries.map((candidate) =>
            candidate.updateId === input.updateId ? nextEntry : candidate,
          ),
          true,
        );
        return {
          entry: cloneEntry(nextEntry),
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    applyOperatorDisposition(input) {
      return runMutation((readCurrent) => {
        if (
          !isSafeNonNegativeInteger(input.updateId) ||
          !isBoundedString(
            input.failureId,
            TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
          ) ||
          (input.action !== "retry" && input.action !== "discard")
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid operator disposition",
          );
        }
        const current = readCurrent();
        const existingDisposition = current.file.operatorDispositions?.find(
          (candidate) => candidate.failureId === input.failureId,
        );
        if (existingDisposition) {
          if ("dispositionKind" in existingDisposition)
            throw createJournalError(
              "conflict",
              path,
              `terminal failure ${input.failureId} collides with legacy custody authority`,
            );
          if (
            existingDisposition.updateId !== input.updateId ||
            existingDisposition.action !== input.action
          ) {
            throw createJournalError(
              "conflict",
              path,
              `terminal failure ${input.failureId} already has another operator disposition`,
            );
          }
          return {
            disposition: { ...existingDisposition },
            duplicate: true,
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        const entry = current.file.entries.find(
          (candidate) => candidate.updateId === input.updateId,
        );
        if (
          entry?.state !== "failed" ||
          !entry.failure ||
          entry.terminalAtMs === undefined ||
          !entry.terminalReason ||
          entry.terminalFailureId !== input.failureId
        ) {
          throw createJournalError(
            "conflict",
            path,
            `cannot apply a stale disposition to terminal failure ${input.failureId}`,
          );
        }
        const nowMs = getNowMs();
        if (!isSafeNonNegativeInteger(nowMs)) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid operator disposition timestamp",
          );
        }
        const disposition: TelegramUpdateJournalOperatorDisposition = {
          failureId: entry.terminalFailureId,
          updateId: entry.updateId,
          action: input.action,
          committedAtMs: Math.max(nowMs, entry.terminalAtMs),
          attemptCount: entry.failure.attemptCount,
          failureClass: entry.failure.failureClass,
          terminalAtMs: entry.terminalAtMs,
          terminalReason: entry.terminalReason,
        };
        const nextEntries =
          input.action === "retry"
            ? current.file.entries.map((candidate) =>
                candidate.updateId === entry.updateId
                  ? {
                      updateId: entry.updateId,
                      update: entry.update,
                      admittedAtMs: entry.admittedAtMs,
                      ...(entry.preApprovalExcluded !== undefined
                        ? { preApprovalExcluded: entry.preApprovalExcluded }
                        : {}),
                      ...(entry.privateTextReply ? { privateTextReply: structuredClone(entry.privateTextReply) } : {}),
                      state: "retry-wait" as const,
                      failure: entry.failure,
                      nextRetryAtMs: disposition.committedAtMs,
                    }
                  : candidate,
              )
            : current.file.entries.filter(
                (candidate) => candidate.updateId !== entry.updateId,
              );
        const published = publishMutation(current, nextEntries, true, [
          ...(current.file.operatorDispositions ?? []),
          disposition,
        ]);
        return {
          disposition: { ...disposition },
          duplicate: false,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
    inspectPendingRetention(entry, scope) {
      return runMutation(readCurrent => {
        if (!supportsRoutingCustody(version)) {
          throw createJournalError(
            "unsupported-version",
            path,
            "pending retention requires the legacy v1 source",
          );
        }
        const expected = validateJournalEntry(entry, path, version);
        if (expected.state !== "pending")
          throw createJournalError(
            "conflict",
            path,
            "retention inspection requires a pending source",
          );
        if (scope === "current") {
          const current = sourceAccess ? readCurrent() : readCurrentStrict(false);
          if (!isDeepStrictEqual(current.file.entries.find(row => row.updateId === expected.updateId), expected))
            throw createJournalError("conflict", path, "pending source changed before retention inspection");
        }
        const journalBindingKey = createTelegramUpdateJournalBindingKey({
          path,
          profileName: profile,
          botIdentity: expectedIdentity,
        });
        const reference = createPendingRetentionReference({
          path,
          journalBindingKey,
          entry: expected,
          maxBytes,
        });
        const retained = reference.read();
        return retained
          ? {
              journalBindingKey,
              retainedPath: reference.retainedPath,
              requestedDisposition: retained.requestedDisposition,
            }
          : undefined;
      });
    },
    abandonPending(input) {
      return runMutation((readCurrent) => {
        if (!supportsRoutingCustody(version)) {
          throw createJournalError(
            "unsupported-version",
            path,
            "pending abandonment requires the legacy v1 source",
          );
        }
        const journalBindingKey = createTelegramUpdateJournalBindingKey({
          path,
          profileName: profile,
          botIdentity: expectedIdentity,
        });
        if (input.journalBindingKey !== journalBindingKey) {
          throw createJournalError(
            "identity-mismatch",
            path,
            "pending abandonment belongs to another source",
          );
        }
        if (
          !isBoundedString(
            input.operatorAuthorityId,
            TELEGRAM_UPDATE_JOURNAL_FAILURE_ID_MAX_LENGTH,
          ) ||
          !input.operatorAuthorityId.trim() ||
          typeof input.isCurrent !== "function"
        ) {
          throw createJournalError(
            "invalid",
            path,
            "pending abandonment requires explicit operator authority",
          );
        }
        const assertCurrent = () => {
          if (!input.isCurrent())
            throw createJournalError(
              "conflict",
              path,
              "pending abandonment lost authority",
            );
        };
        assertCurrent();
        const expected = validateJournalEntry(input.entry, path, version);
        if (
          expected.state !== "pending" ||
          expected.inputClaim ||
          expected.inputProvenance ||
          expected.queueOwner ||
          expected.queueHandoff ||
          expected.queueReceiptId ||
          expected.failure
        ) {
          throw createJournalError(
            "conflict",
            path,
            "only an exact unclaimed pending source may be abandoned",
          );
        }
        // Never repair/quarantine source evidence while deciding an operator cancellation.
        const readStrict = sourceAccess
          ? readCurrent
          : () => readCurrentStrict(false);
        const current = readStrict();
        const {
          evidenceSha256,
          failureId,
          retainedPath,
          read: readRetention,
        } = createPendingRetentionReference({
          path,
          journalBindingKey,
          entry: expected,
          maxBytes,
        });
        const chooser = expected.routingInput?.chooser, callback = input.expectedCallback;
        if (chooser?.allText && (chooser.allText !== true || !callback))
          throw createJournalError("conflict", path, "Worker text has no cancellation grant");
        const guarded = chooser?.allStartCopyId !== undefined || chooser?.allText === true;
        if (callback && (!guarded || !callback.update.callback_query || callback.updateId === expected.updateId ||
            !isDeepStrictEqual(current.file.entries.find(row => row.updateId === callback.updateId), callback)))
          throw createJournalError("conflict", path, "routing cancellation callback changed before abandonment");
        const assertWaiting = (at: number) => {
          if (guarded && !projectWaitingRoutingText(expected, input.operatorAuthorityId, at))
            throw createJournalError("conflict", path, "routing cancellation requires the waiting owner before expiry");
        };
        const fencePublication = (boundary: TelegramUpdateJournalPublicationBoundary, target: string) => {
          onPublicationBoundary?.(boundary, target);
          assertCurrent();
          if (guarded) assertWaiting(getNowMs());
        };
        const existing = current.file.operatorDispositions?.find(
          (item) =>
            item.failureId === failureId || item.updateId === expected.updateId,
        );
        const currentEntry = current.file.entries.find(
          (entry) => entry.updateId === expected.updateId,
        );
        const assertRetention = (
          retained: TelegramUpdateJournalRetainedInput | undefined,
          disposition: TelegramUpdateJournalLegacyCustodyDisposition,
        ): void => {
          if (
            !retained ||
            (guarded && (disposition.operatorAuthorityId !== input.operatorAuthorityId ||
              disposition.committedAtMs !== disposition.authorizedAtMs ||
              !projectWaitingRoutingText(expected, disposition.operatorAuthorityId, disposition.authorizedAtMs))) ||
            !isDeepStrictEqual(retained.requestedDisposition, disposition)
          ) {
            throw createJournalError(
              "conflict",
              retainedPath,
              "retained input does not match abandonment evidence",
            );
          }
        };
        if (existing) {
          if (
            currentEntry ||
            !("dispositionKind" in existing) ||
            existing.dispositionKind !== "legacy-custody" ||
            existing.failureId !== failureId ||
            existing.action !== "discard" ||
            existing.evidenceSha256 !== evidenceSha256
          ) {
            throw createJournalError(
              "conflict",
              path,
              "pending source already has another disposition",
            );
          }
          assertRetention(readRetention(), existing);
          assertCurrent();
          return {
            disposition: existing,
            retainedPath,
            duplicate: true,
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        if (!currentEntry || !isDeepStrictEqual(currentEntry, expected)) {
          throw createJournalError(
            "conflict",
            path,
            "pending source changed before abandonment",
          );
        }
        const nowMs = getNowMs();
        if (!isSafeNonNegativeInteger(nowMs))
          throw createJournalError(
            "invalid",
            path,
            "invalid abandonment timestamp",
          );
        assertWaiting(nowMs);
        const retained = readRetention();
        if (callback && retained) throw createJournalError("conflict", path, "routing input has protected retention");
        let disposition: TelegramUpdateJournalLegacyCustodyDisposition;
        if (retained) {
          disposition = retained.requestedDisposition;
        } else {
          // Reuse the existing legacy discard tombstone so older v1 readers also refuse replay.
          // This is an operator disposition, not a fabricated execution failure or completion.
          disposition = {
            dispositionKind: "legacy-custody",
            failureId,
            updateId: expected.updateId,
            action: "discard",
            committedAtMs: nowMs,
            evidenceSha256,
            operatorAuthorityId: input.operatorAuthorityId,
            authorizedAtMs: nowMs,
          };
          const copy: TelegramUpdateJournalRetainedInput = {
            version: 1,
            kind: "pending-input-retention",
            journalBindingKey,
            entry: expected,
            requestedDisposition: disposition,
          };
          writeJournalFile(
            path,
            `${JSON.stringify(copy)}\n`,
            fencePublication,
            retainedPath,
          );
        }
        assertCurrent();
        assertRetention(readRetention(), disposition);
        const committed = (snapshot: ReadTelegramUpdateJournalResult<F>) =>
          !snapshot.file.entries.some(
            (entry) => entry.updateId === expected.updateId,
          ) &&
          snapshot.file.operatorDispositions?.some((item) =>
            isDeepStrictEqual(item, disposition),
          );
        try {
          const published = publishMutation(
            current,
            current.file.entries.filter(
              (entry) => entry.updateId !== expected.updateId,
            ),
            true,
            [...(current.file.operatorDispositions ?? []), disposition],
            current.file.acceptedThroughUpdateId,
            fencePublication,
          );
          return {
            disposition,
            retainedPath,
            duplicate: false,
            entryCount: published.file.entries.length,
            serializedBytes: published.serializedBytes,
          };
        } catch (error) {
          // A segment may be durable even if later snapshot compaction failed.
          // Only exact read-back can turn that unknown acknowledgement into success.
          let observed: ReadTelegramUpdateJournalResult<F>;
          try {
            observed = readStrict();
          } catch {
            throw error;
          }
          if (!committed(observed)) throw error;
          assertRetention(readRetention(), disposition);
          return {
            disposition,
            retainedPath,
            duplicate: false,
            entryCount: observed.file.entries.length,
            serializedBytes: observed.serializedBytes,
          };
        }
      });
    },
  };
}

/** Private-v1 chooser input lifetime: arm, select and the fixed-deadline donor discard. */
function createTelegramJournalRoutingInputs<F extends TelegramUpdateJournalCodecFile>(
  context: TelegramJournalOperationContext<F>,
): NonNullable<TelegramUpdateJournalStore["routingInputs"]> {
  const {
    runMutation,
    version,
    path,
    profile,
    expectedIdentity,
    maxEntries,
    sourceAccess,
    readCurrentStrict,
    getNowMs,
    maxBytes,
    publishMutation,
    onPublicationBoundary,
  } = context;
  const mutateRoutingInputs = (
    input: TelegramRoutingInputAuthority,
    select: boolean,
    publishedAtMs?: number,
    chooser?: TelegramUpdateJournalRoutingChooser,
  ) =>
    runMutation((readCurrent) => {
      if (!supportsRoutingCustody(version))
        throw createJournalError(
          "unsupported-version",
          path,
          "routing input lifetime requires a private v1 source",
        );
      const binding = createTelegramUpdateJournalBindingKey({
        path,
        profileName: profile,
        botIdentity: expectedIdentity,
      });
      if (
        input.journalBindingKey !== binding ||
        !isSafePositiveInteger(input.operatorUserId) ||
        typeof input.isCurrent !== "function" ||
        !Array.isArray(input.entries) ||
        !input.entries.length ||
        input.entries.length > maxEntries
      ) {
        throw createJournalError(
          "invalid",
          path,
          "invalid routing input lifetime authority",
        );
      }
      const assertCurrent = () => {
        if (!input.isCurrent())
          throw createJournalError(
            "conflict",
            path,
            "routing input lifetime authority ended",
          );
      };
      assertCurrent();
      const expected = input.entries.map((entry) =>
        validateJournalEntry(entry, path, version),
      );
      if (
        new Set(expected.map((entry) => entry.updateId)).size !==
        expected.length
      )
        throw createJournalError(
          "invalid",
          path,
          "duplicate routing input sources",
        );
      const current = sourceAccess ? readCurrent() : readCurrentStrict(false);
      const nowMs = select ? getNowMs() : publishedAtMs;
      if (
        !isSafeNonNegativeInteger(nowMs) ||
        !Number.isSafeInteger(nowMs + TELEGRAM_ROUTING_INPUT_TTL_MS) ||
        (!select && nowMs > getNowMs())
      )
        throw createJournalError(
          "invalid",
          path,
          "invalid routing input lifetime clock",
        );
      let issued = false;
      const changed = new Map<number, TelegramUpdateJournalEntry>();
      const result = expected.map((original) => {
        const entry = current.file.entries.find(
          (value) => value.updateId === original.updateId,
        );
        if (
          !entry ||
          entry.state !== "pending" ||
          entry.preApprovalExcluded ||
          original.state !== "pending" ||
          entry.inputClaim ||
          entry.inputProvenance ||
          entry.queueOwner
        ) {
          throw createJournalError(
            "conflict",
            path,
            "routing input source is not unclaimed pending work",
          );
        }
        const withoutLifetime = (value: TelegramUpdateJournalEntry) => {
          const copy = cloneEntry(value);
          delete copy.routingInput;
          return copy;
        };
        if (
          !isDeepStrictEqual(entry, original) &&
          (!isDeepStrictEqual(
            withoutLifetime(entry),
            withoutLifetime(original),
          ) ||
            (original.routingInput &&
              !isDeepStrictEqual(original.routingInput, entry.routingInput)))
        ) {
          throw createJournalError(
            "conflict",
            path,
            "routing input source changed",
          );
        }
        const lifetime = entry.routingInput;
        if (lifetime && lifetime.operatorUserId !== input.operatorUserId)
          throw createJournalError(
            "conflict",
            path,
            "routing input belongs to another operator",
          );
        if (
          createPendingRetentionReference({
            path,
            journalBindingKey: binding,
            entry,
            maxBytes,
          }).read()
        ) {
          throw createJournalError(
            "conflict",
            path,
            "routing input has protected retention",
          );
        }
        if (select) {
          if (
            !lifetime ||
            (lifetime.phase === "waiting" && nowMs >= lifetime.expiresAtMs)
          )
            throw createJournalError(
              "conflict",
              path,
              "routing input choice expired or was not armed",
            );
          if (lifetime.phase === "selected") return cloneEntry(entry);
          issued = true;
          const selected = {
            ...cloneEntry(entry),
            routingInput: { ...lifetime, phase: "selected" as const },
          };
          changed.set(entry.updateId, selected);
          return cloneEntry(selected);
        }
        if (lifetime) {
          if (lifetime.phase !== "waiting")
            throw createJournalError(
              "conflict",
              path,
              "selected routing input cannot renew its choice",
            );
          return cloneEntry(entry);
        }
        if (nowMs < entry.admittedAtMs)
          throw createJournalError(
            "conflict",
            path,
            "routing input publication predates admission",
          );
        issued = true;
        const armed = {
          ...cloneEntry(entry),
          routingInput: {
            operatorUserId: input.operatorUserId,
            publishedAtMs: nowMs,
            expiresAtMs: nowMs + TELEGRAM_ROUTING_INPUT_TTL_MS,
            phase: "waiting" as const,
            ...(chooser ? { chooser: structuredClone(chooser) } : {}),
          },
        };
        changed.set(entry.updateId, armed);
        return cloneEntry(armed);
      });
      assertCurrent();
      if (
        select &&
        issued &&
        result.some((entry) => !changed.has(entry.updateId))
      )
        throw createJournalError(
          "conflict",
          path,
          "routing input selection has mixed prior phases",
        );
      if (changed.size)
        publishMutation(
          current,
          current.file.entries.map(
            (entry) => changed.get(entry.updateId) ?? entry,
          ),
          true,
          current.file.operatorDispositions,
          current.file.acceptedThroughUpdateId,
          (boundary, target) => {
            onPublicationBoundary?.(boundary, target);
            assertCurrent();
          },
        );
      assertCurrent();
      return { issued, entries: result };
    });
  return {
    arm(input) {
      if (
        input.chooser !== undefined &&
        !isTelegramUpdateJournalRoutingChooser(input.chooser)
      )
        throw createJournalError(
          "invalid",
          path,
          "invalid routing input chooser location",
        );
      return mutateRoutingInputs(
        input,
        false,
        input.publishedAtMs,
        input.chooser,
      ).entries;
    },
    select(input) {
      return mutateRoutingInputs(input, true);
    },
    inspectExpiry(updateId) {
      return runMutation((readCurrent) => {
        if (!isSafeNonNegativeInteger(updateId))
          throw createJournalError(
            "invalid",
            path,
            "invalid routing expiry update ID",
          );
        return inspectRoutingInputExpiry(
          readCurrent().file,
          createTelegramUpdateJournalBindingKey({
            path,
            profileName: profile,
            botIdentity: expectedIdentity,
          }),
          updateId,
        );
      });
    },
    inspectGroupExpiry(updateIds) {
      return runMutation((readCurrent) =>
        inspectRoutingGroupExpiry(
          readCurrent().file,
          createTelegramUpdateJournalBindingKey({
            path,
            profileName: profile,
            botIdentity: expectedIdentity,
          }),
          updateIds,
        ),
      );
    },
    expire(input) {
      return runMutation((readCurrent) => {
        const original = validateJournalEntry(input.entry, path, version),
          lifetime = original.routingInput;
        const binding = createTelegramUpdateJournalBindingKey({
          path,
          profileName: profile,
          botIdentity: expectedIdentity,
        });
        if (
          !lifetime ||
          original.state !== "pending" ||
          original.inputClaim ||
          original.inputProvenance ||
          original.queueOwner ||
          original.queueReceiptId ||
          original.queueHandoff ||
          original.failure ||
          input.journalBindingKey !== binding ||
          lifetime.operatorUserId !== input.operatorUserId ||
          !isSafePositiveInteger(input.operatorUserId) ||
          typeof input.isCurrent !== "function"
        ) {
          throw createJournalError(
            "conflict",
            path,
            "routing expiry requires an exact unclaimed chooser source",
          );
        }
        const assertCurrent = () => {
          const now = getNowMs();
          if (
            !isSafeNonNegativeInteger(now) ||
            now < lifetime.expiresAtMs ||
            !input.isCurrent()
          )
            throw createJournalError(
              "conflict",
              path,
              "routing source has not expired under current authority",
            );
        };
        assertCurrent();
        const current = sourceAccess
          ? readCurrent()
          : readCurrentStrict(false);
        const evidenceSha256 = routingExpiryDigest(original);
        const failureId = `routing-expiry:${evidenceSha256}`;
        const existing = current.file.operatorDispositions?.find(
          (value) => value.updateId === original.updateId,
        );
        const entry = current.file.entries.find(
          (value) => value.updateId === original.updateId,
        );
        if (existing) {
          if (
            entry ||
            !("dispositionKind" in existing) ||
            existing.dispositionKind !== "legacy-custody" ||
            existing.action !== "discard" ||
            existing.failureId !== failureId ||
            existing.evidenceSha256 !== evidenceSha256 ||
            existing.operatorAuthorityId !==
              `telegram-owner:${input.operatorUserId}`
          )
            throw createJournalError(
              "conflict",
              path,
              "routing source has contradictory expiry evidence",
            );
          assertCurrent();
          return {
            disposition: existing,
            duplicate: true,
            entryCount: current.file.entries.length,
            serializedBytes: current.serializedBytes,
          };
        }
        if (!entry || !isDeepStrictEqual(entry, original))
          throw createJournalError(
            "conflict",
            path,
            "routing source changed before expiry",
          );
        // A discard tombstone prevents old readers and delayed reports from replaying; no prompt-body archive is written.
        const now = getNowMs();
        const disposition: TelegramUpdateJournalLegacyCustodyDisposition = {
          dispositionKind: "legacy-custody",
          failureId,
          updateId: original.updateId,
          action: "discard",
          committedAtMs: now,
          authorizedAtMs: now,
          evidenceSha256,
          operatorAuthorityId: `telegram-owner:${input.operatorUserId}`,
        };
        const published = publishMutation(
          current,
          current.file.entries.filter(
            (value) => value.updateId !== original.updateId,
          ),
          true,
          [...(current.file.operatorDispositions ?? []), disposition],
          current.file.acceptedThroughUpdateId,
          (boundary, target) => {
            onPublicationBoundary?.(boundary, target);
            assertCurrent();
          },
        );
        assertCurrent();
        return {
          disposition,
          duplicate: false,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
      });
    },
  };
}

/** Only private synchronous recovery stores may borrow their enclosing source transaction. */
function openRecoveryStore(
  serialize: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]>,
  options: Omit<TelegramUpdateJournalStoreOptions, "withSourceSerialization">,
  assertCurrent?: () => void,
) {
  const held = Object.assign(<T>(operation: () => T) => {
    assertCurrent?.();
    return operation();
  }, { assertRoot: serialize.assertRoot });
  return openJournalStore(options, bindJournalStorage(options.path, held), "try");
}

/** Ordinary and strict views share one physical namespace, independently of receipt capabilities. */
function bindSessionJournalLifetime(path: string): () => void {
  if (!isSessionJournal(path)) {
    // Do not let a noncanonical spelling of a session snapshot select a different guard.
    if (isAbsolute(path) && basename(dirname(dirname(path))).toLowerCase() === "sessions" &&
        (SESSION_JOURNAL_SNAPSHOT.test(basename(path).toLowerCase()) ||
          lstatSync(path, { throwIfNoEntry: false }) && realpathSync(path) !== path))
      throw createJournalError("conflict", path, "requires a canonical session journal path");
    return () => {};
  }
  // Polling families are never retired by the session sweep.
  if (basename(path).startsWith("inbox.")) return () => {};
  let mutex = inspectSessionRecipientGuard(path);
  // Before the first new-protocol writer, an existing legacy snapshot can disappear at sweep.
  const legacy = !mutex ? lstatSync(path, { bigint: true, throwIfNoEntry: false }) : undefined;
  return () => {
    if (mutex) {
      if (lstatSync(mutex, { throwIfNoEntry: false })) return;
    } else {
      const current = legacy && lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!legacy || current && legacy.dev === current.dev && legacy.ino === current.ino &&
          legacy.birthtimeNs === current.birthtimeNs && legacy.ctimeNs === current.ctimeNs) {
        mutex = inspectSessionRecipientGuard(path);
        return;
      }
    }
    throw createJournalError("conflict", path, "session journal guard generation was retired or replaced");
  };
}

function bindJournalStorage(path: string, withSourceSerialization: TelegramUpdateJournalStoreOptions["withSourceSerialization"]) {
  const inherited = withSourceSerialization?.assertRoot;
  const directory = dirname(path);
  if (inherited) {
    const root = getTelegramUpdateJournalRoot(path);
    inherited(root, directory);
    const assertLifetime = bindSessionJournalLifetime(path);
    const assertStorage = () => { inherited(root, directory); assertLifetime(); };
    // The rooted serializer (or its synchronous recovery borrower) already encloses these operations.
    return { path, withSourceSerialization, assertStorage, assertLifetime, underNamespace: <T>(operation: () => T) => operation() };
  }
  // An unrooted injection is only an additional gate. Wait for strict reference checks before
  // creating any directories. Never resolve a relative evidence key against the process cwd.
  let independent: ReturnType<typeof createTelegramJournalSourceSerialization> | undefined;
  const assertLifetime = bindSessionJournalLifetime(path);
  const assertStorage = () => {
    if (independent) independent.assertRoot!(getTelegramUpdateJournalRoot(path), directory);
    assertLifetime();
  };
  const underNamespace = <T>(operation: () => T, mode?: "try"): T => {
    if (!independent) {
      const guard = getTelegramJournalSourceMutexPath(join(getTelegramUpdateJournalRoot(path), "runtime"));
      independent = createTelegramJournalSourceSerialization(() => guard);
    }
    assertStorage();
    return independent(operation, mode);
  };
  return { path, withSourceSerialization, assertStorage, assertLifetime, underNamespace };
}

type TelegramJournalStorageBinding = ReturnType<typeof bindJournalStorage>;

function createJournalMutationRuntime<
  F extends TelegramUpdateJournalCodecFile,
>(input: {
  path: string;
  storage: TelegramJournalStorageBinding;
  sourceAccess: TelegramUpdateJournalStoreOptions["sourceAccess"];
  transactionMode?: "try";
  acquireSource: () => JournalSourceAcquisition<F> | undefined;
  emptyFile: () => F;
  assertCapacity: (file: TelegramUpdateJournalCodecFile) => number;
  readCurrent: () => ReadTelegramUpdateJournalResult<F>;
  withWriterAdmission?: <T>(operation: () => T) => T;
}): {
  readAcquiredSource: (source: JournalSourceAcquisition<F>) => ReadTelegramUpdateJournalResult<F>;
  runJournalTransaction: <T>(
    operation: (read: () => ReadTelegramUpdateJournalResult<F>) => T,
    mode?: "try",
  ) => T;
  runMutationCore: TelegramJournalRunMutation<F>;
  withWriterAdmission: <T>(operation: () => T) => T;
  runMutation: TelegramJournalRunMutation<F>;
} {
  const { path, storage, acquireSource, emptyFile, assertCapacity, readCurrent } = input;
  const { withSourceSerialization, underNamespace, assertStorage, assertLifetime } = storage;
  const readAcquiredSource = (
    source: JournalSourceAcquisition<F>,
  ): ReadTelegramUpdateJournalResult<F> => {
    const file =
      source.evidence.kind === "present" ? source.evidence.file : emptyFile();
    return {
      file,
      exists: source.evidence.kind === "present",
      serializedBytes: assertCapacity(file),
      source,
    };
  };
  const runJournalTransaction = <T>(
    operation: (read: () => ReadTelegramUpdateJournalResult<F>) => T,
    mode = input.transactionMode,
  ): T => {
    try {
      assertStorage();
      const source = acquireSource();
      const readSource = (): ReadTelegramUpdateJournalResult<F> =>
        source ? readAcquiredSource(source) : readCurrent();
      return underNamespace(() => {
        assertLifetime();
        return withTelegramJournalFamilyTransaction(path, () => {
          assertLifetime();
          source?.assertCurrent();
          return operation(readSource);
        });
      }, mode);
    } catch (error) {
      if (error instanceof TelegramUpdateJournalError) throw error;
      throw createJournalError("io", path, "mutation failed", error);
    }
  };
  const runMutationCore: TelegramJournalRunMutation<F> = (operation, mode) =>
    withSourceSerialization
      ? withSourceSerialization(() => runJournalTransaction(operation, mode), mode)
      : runJournalTransaction(operation, mode);
  const withWriterAdmission = <T>(operation: () => T): T => {
    assertStorage();
    return input.withWriterAdmission
      ? input.withWriterAdmission(() => { assertStorage(); return operation(); })
      : operation();
  };
  const runMutation: TelegramJournalRunMutation<F> = (operation, mode) =>
    withWriterAdmission(() => runMutationCore(operation, mode));
  return {
    readAcquiredSource,
    runJournalTransaction,
    runMutationCore,
    withWriterAdmission,
    runMutation,
  };
}

function createJournalPublication<
  F extends TelegramUpdateJournalCodecFile,
>(input: {
  path: string;
  profile: string;
  version: TelegramUpdateJournalCodecVersion;
  expectedIdentity: TelegramUpdateJournalBotIdentity;
  maxEntries: number;
  maxBytes: number;
  sourceAccess: TelegramUpdateJournalStoreOptions["sourceAccess"];
  pairingEvidence: boolean;
  onPublicationBoundary: TelegramUpdateJournalStoreOptions["onPublicationBoundary"];
}) {
  const { path, profile, version, expectedIdentity, maxEntries, maxBytes, sourceAccess, pairingEvidence, onPublicationBoundary } = input;
  const assertCapacity = (
    file: TelegramUpdateJournalCodecFile,
    serialized = serializeJournalFile(file),
  ): number => {
    if (file.entries.length > maxEntries) {
      throw createJournalError("capacity", path, `exceeds its ${maxEntries}-entry limit`);
    }
    if ((file.operatorDispositions?.length ?? 0) > maxEntries) {
      throw createJournalError("capacity", path, `exceeds its ${maxEntries}-operator-disposition limit`);
    }
    if ((file.sourceCompletions?.length ?? 0) > maxEntries) {
      throw createJournalError("capacity", path, `exceeds its ${maxEntries}-source-completion limit`);
    }
    const serializedBytes = Buffer.byteLength(serialized);
    if (serializedBytes > maxBytes) {
      throw createJournalError("capacity", path, `exceeds its ${maxBytes}-byte limit`);
    }
    return serializedBytes;
  };
  const assertSourceResources = (
    files: number,
    bytes: number,
    work: number,
    collections: readonly number[],
  ): void => {
    if (!sourceAccess) return;
    const limits = sourceAccess.limits;
    if (
      files > limits.maxFiles ||
      bytes > limits.maxBytes ||
      work > limits.maxWork ||
      collections.some((length) => length > limits.maxEntries)
    ) {
      throw createJournalError(
        "capacity",
        path,
        "publication would exceed source inspection resource limits",
      );
    }
  };
  const publishSourceSegment = (
    current: ReadTelegramUpdateJournalResult<F>,
    file: TelegramUpdateJournalCodecFile,
    segment: TelegramUpdateJournalCodecSegment,
    publicationBoundary: TelegramUpdateJournalStoreOptions["onPublicationBoundary"],
  ): { file: TelegramUpdateJournalCodecFile; serializedBytes: number } => {
    const source = current.source!;
    if (source.evidence.kind !== "present")
      throw createJournalError(
        "invalid",
        path,
        "requires existing source evidence",
      );
    const revisedFile = { ...file, revision: segment.revision };
    const serialized = serializeJournalFile(revisedFile);
    const serializedBytes = assertCapacity(revisedFile, serialized);
    const segmentText = `${JSON.stringify(segment, null, 2)}\n`;
    const segmentBytes = Buffer.byteLength(segmentText);
    const collections = [
      segment.upsertedEntries.length,
      segment.removedUpdateIds.length,
      segment.operatorDispositions?.length ?? 0,
      file.entries.length,
      file.operatorDispositions?.length ?? 0,
      segment.sourceCompletions?.length ?? 0,
      file.sourceCompletions?.length ?? 0,
    ];
    const segmentWork =
      collections[0]! + collections[1]! + collections[2]! + collections[5]!;
    const fileWork = collections[3]! + collections[4]! + collections[6]!;
    const accounting = source.evidence.accounting;
    // Both the segment-first state and snapshot-first cleanup residue must fit.
    assertSourceResources(
      accounting.files + 1,
      accounting.bytes + segmentBytes,
      accounting.work + segmentWork + fileWork,
      collections,
    );
    const unapplied = source.segments.filter(
      (item) => Number(item.name.slice(0, 16)) > source.snapshotRevision,
    );
    const compact =
      unapplied.length + 1 >=
        TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT ||
      unapplied.reduce((sum, item) => sum + item.bytes, segmentBytes) >=
        TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES;
    if (compact) {
      assertSourceResources(
        accounting.files + 1,
        serializedBytes +
          source.segments.reduce((sum, item) => sum + item.bytes, segmentBytes),
        fileWork +
          source.segments.reduce((sum, item) => sum + item.work, segmentWork),
        collections,
      );
    }
    const segmentPath = getTelegramUpdateJournalSegmentPath(
      path,
      segment.revision,
    );
    writeJournalFile(path, segmentText, publicationBoundary, segmentPath);
    if (compact) {
      writeJournalFile(path, serialized, publicationBoundary);
      // Snapshot scope must not change. Preserve a validated redundant ID witness instead.
      const witness =
        file.botIdentity.botId === undefined
          ? source.segments.find((item) => item.botId !== undefined)?.name
          : undefined;
      const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
      const names = [
        ...source.segments.map((item) => item.name),
        basename(segmentPath),
      ];
      for (const name of names) {
        if (name === witness) continue;
        try {
          unlinkSync(join(segmentDirectory, name));
        } catch {
          // Every subset of redundant cleanup residue was admitted above.
        }
      }
      try {
        rmdirSync(segmentDirectory);
      } catch {
        /* Retained witness or cleanup residue. */
      }
    }
    return { file: revisedFile, serializedBytes };
  };
  const publishMutation = (
    current: ReadTelegramUpdateJournalResult<F>,
    entries: TelegramUpdateJournalEntry[],
    contentChanged: boolean,
    operatorDispositions = current.file.operatorDispositions,
    acceptedThroughUpdateId = current.file.acceptedThroughUpdateId,
    publicationBoundary = onPublicationBoundary,
    sourceCompletions = current.file.sourceCompletions,
    pollingBatch = acceptedThroughUpdateId === current.file.acceptedThroughUpdateId ? current.file.pollingBatch : undefined,
    emptyProbeStop?: TelegramUpdateJournalLowCursorStop,
  ): { file: TelegramUpdateJournalCodecFile; serializedBytes: number } => {
    const botIdentity = current.source
      ? current.file.botIdentity
      : mergeBotIdentity(current.file.botIdentity, expectedIdentity);
    if (
      !contentChanged &&
      isDeepStrictEqual(current.file.botIdentity, botIdentity) &&
      isDeepStrictEqual(
        current.file.operatorDispositions ?? [],
        operatorDispositions ?? [],
      ) &&
      current.file.acceptedThroughUpdateId === acceptedThroughUpdateId &&
      isDeepStrictEqual(
        current.file.sourceCompletions ?? [],
        sourceCompletions ?? [],
      )
    ) {
      return { file: current.file, serializedBytes: current.serializedBytes };
    }
    const file: TelegramUpdateJournalCodecFile = {
      version,
      profile,
      botIdentity,
      entries,
      ...(emptyProbeStop ? { emptyProbeStop } : {}),
      ...(pollingBatch ? { pollingBatch } : {}),
      ...(acceptedThroughUpdateId !== undefined
        ? { acceptedThroughUpdateId }
        : {}),
      ...(operatorDispositions?.length ? { operatorDispositions } : {}),
      ...(sourceCompletions?.length ? { sourceCompletions } : {}),
    };
    assertJournalRoutingInputContinuity(current.file, entries, path);
    const previousEntries = new Map(
      current.file.entries.map((entry) => [entry.updateId, entry]),
    );
    if (pairingEvidence || current.source)
      parseJournalFile(file, path, version);
    else assertJournalCursorCoverage(path, acceptedThroughUpdateId, entries);
    const serialized = serializeJournalFile(file);
    const serializedBytes = assertCapacity(file, serialized);
    const changed =
      contentChanged ||
      current.file.acceptedThroughUpdateId !== acceptedThroughUpdateId ||
      !isDeepStrictEqual(current.file.botIdentity, file.botIdentity) ||
      !isDeepStrictEqual(
        current.file.sourceCompletions ?? [],
        sourceCompletions ?? [],
      );
    if (!changed) {
      return { file, serializedBytes: current.serializedBytes };
    }
    if (!current.exists) {
      if (current.source) {
        const collections = [
          file.entries.length,
          file.operatorDispositions?.length ?? 0,
          file.sourceCompletions?.length ?? 0,
        ];
        assertSourceResources(
          1,
          serializedBytes,
          collections[0]! + collections[1]! + collections[2]!,
          collections,
        );
      }
      writeJournalFile(path, serialized, publicationBoundary);
      return { file, serializedBytes };
    }
    if (
      pairingEvidence &&
      entries.some((entry) => {
        const previous = previousEntries.get(entry.updateId);
        return (
          previous && previous.preApprovalExcluded !== entry.preApprovalExcluded
        );
      })
    ) {
      throw createJournalError(
        "pairing-evidence",
        path,
        "changes immutable exclusion evidence",
      );
    }
    const nextEntries = new Map(
      entries.map((entry) => [entry.updateId, entry]),
    );
    const upsertedEntries = entries.filter(
      (entry) =>
        !previousEntries.has(entry.updateId) ||
        !isDeepStrictEqual(previousEntries.get(entry.updateId), entry),
    );
    const removedUpdateIds = current.file.entries
      .filter((entry) => !nextEntries.has(entry.updateId))
      .map((entry) => entry.updateId);
    const revision = (current.file.revision ?? 0) + 1;
    const segment: TelegramUpdateJournalCodecSegment = {
      version,
      revision,
      previousRevision: revision - 1,
      ...(emptyProbeStop ? { emptyProbeStop } : {}),
      ...(!emptyProbeStop && acceptedThroughUpdateId !== undefined && current.file.acceptedThroughUpdateId !== undefined &&
        acceptedThroughUpdateId < current.file.acceptedThroughUpdateId
        ? { reopenedFrom: current.file.acceptedThroughUpdateId } : {}),
      profile,
      botIdentity: file.botIdentity,
      upsertedEntries,
      removedUpdateIds,
      ...(pollingBatch && pollingBatch !== current.file.pollingBatch ? { pollingBatch } : {}),
      ...(acceptedThroughUpdateId !== undefined
        ? { acceptedThroughUpdateId }
        : {}),
      ...(!isDeepStrictEqual(
        current.file.operatorDispositions ?? [],
        operatorDispositions ?? [],
      )
        ? { operatorDispositions: operatorDispositions ?? [] }
        : {}),
      ...(!isDeepStrictEqual(
        current.file.sourceCompletions ?? [],
        sourceCompletions ?? [],
      )
        ? { sourceCompletions: sourceCompletions ?? [] }
        : {}),
    };
    if (current.source) {
      if (!isSafePositiveInteger(revision))
        throw createJournalError(
          "capacity",
          path,
          "exhausted source revisions",
        );
      return publishSourceSegment(
        current,
        file,
        segment,
        publicationBoundary,
      );
    }
    publishTelegramUpdateJournalSegmentUnlocked(
      path,
      segment,
      publicationBoundary,
    );
    const revisedFile: TelegramUpdateJournalCodecFile = { ...file, revision };
    const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
    const segmentNames = readdirSync(segmentDirectory).filter((name) =>
      /^\d{16}\.json$/u.test(name),
    );
    let snapshotRevision = 0;
    try {
      snapshotRevision =
        parseJournalFile(
          JSON.parse(readFileSync(path, "utf8")) as unknown,
          path,
          version,
        ).revision ?? 0;
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") throw error;
    }
    const unappliedSegmentNames = segmentNames.filter(
      (name) => Number(name.slice(0, 16)) > snapshotRevision,
    );
    const segmentBytes = unappliedSegmentNames.reduce(
      (total, name) => total + statSync(join(segmentDirectory, name)).size,
      0,
    );
    if (
      unappliedSegmentNames.length >=
        TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT ||
      segmentBytes >= TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES
    ) {
      const compacted = serializeJournalFile(revisedFile);
      const compactedBytes = assertCapacity(revisedFile, compacted);
      writeJournalFile(path, compacted, publicationBoundary);
      for (const name of segmentNames) {
        if (Number(name.slice(0, 16)) <= revision) {
          try {
            unlinkSync(join(segmentDirectory, name));
          } catch {
            // The published snapshot already owns this revision; redundant
            // segments are safe and will be ignored on reconstruction.
          }
        }
      }
      try {
        rmdirSync(segmentDirectory);
      } catch {
        // Interrupted cleanup may leave an empty directory or old segments.
      }
      return { file: revisedFile, serializedBytes: compactedBytes };
    }
    return { file: revisedFile, serializedBytes };
  };
  return { assertCapacity, publishMutation };
}

export function telegramJournalSourceAccess(path: string) {
  return {
    directory: dirname(path),
    limits: {
      maxFiles: 1024,
      maxBytes: TELEGRAM_UPDATE_JOURNAL_MAX_BYTES * 2,
      maxEntries: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES,
      maxWork: TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES * 1024,
    },
  };
}

function normalizeJournalAppend(updates: readonly TelegramUpdateJournalInput[], path: string) {
  const canonicalUpdates = updates.map((update) =>
    normalizeIncomingJournaledUpdate(update, path),
  );
  const normalizedUpdates: TelegramJournaledUpdate[] = [];
  for (const normalized of canonicalUpdates) {
    const previous = normalizedUpdates.at(-1);
    if (previous && normalized.update_id < previous.update_id) {
      throw createJournalError(
        "invalid",
        path,
        "received an unordered update batch",
      );
    }
    if (previous?.update_id === normalized.update_id) {
      if (!isDeepStrictEqual(previous, normalized)) {
        throw createJournalError(
          "conflict",
          path,
          `received conflicting update ${normalized.update_id}`,
        );
      }
      continue;
    }
    normalizedUpdates.push(normalized);
  }
  // Workspace operation identity covers the full input sequence, including repeated IDs.
  return { canonicalUpdates, normalizedUpdates };
}

function mergeJournalAppend(
  file: TelegramUpdateJournalCodecFile, path: string, normalizedUpdates: readonly TelegramJournaledUpdate[],
  previousAcceptedThroughUpdateId: number | undefined, getNowMs: () => number, preApprovalExcluded?: boolean,
) {
  const entriesById = new Map(
    file.entries.map((entry) => [entry.updateId, entry]),
  );
  const discardedUpdateIds = new Set([
    ...(file.operatorDispositions ?? [])
      .filter((disposition) => disposition.action === "discard")
      .map((disposition) => disposition.updateId),
    ...(file.sourceCompletions ?? []).map(
      (completion) => completion.updateId,
    ),
  ]);
  let admittedAtMs: number | undefined;
  const addedUpdateIds: number[] = [];
  const duplicateUpdateIds: number[] = [];
  for (const update of normalizedUpdates) {
    if (discardedUpdateIds.has(update.update_id)) {
      duplicateUpdateIds.push(update.update_id);
      continue;
    }
    const existing = entriesById.get(update.update_id);
    if (existing) {
      if (!isDeepStrictEqual(existing.update, update)) {
        throw createJournalError(
          "conflict",
          path,
          `received conflicting update ${update.update_id}`,
        );
      }
      duplicateUpdateIds.push(update.update_id);
      continue;
    }
    if (
      preApprovalExcluded !== undefined &&
      previousAcceptedThroughUpdateId !== undefined &&
      update.update_id <= previousAcceptedThroughUpdateId
    ) {
      duplicateUpdateIds.push(update.update_id);
      continue;
    }
    if (admittedAtMs === undefined) {
      admittedAtMs = getNowMs();
      if (!isSafeNonNegativeInteger(admittedAtMs)) {
        throw createJournalError(
          "invalid",
          path,
          "received an invalid admission timestamp",
        );
      }
    }
    const entry: TelegramUpdateJournalEntry = {
      updateId: update.update_id,
      update,
      ...(preApprovalExcluded !== undefined
        ? { preApprovalExcluded }
        : {}),
      admittedAtMs,
      state: "pending",
    };
    entriesById.set(entry.updateId, entry);
    addedUpdateIds.push(entry.updateId);
  }

  return { entriesById, addedUpdateIds, duplicateUpdateIds };
}

const handoffAdmission = (ledger: NonNullable<TelegramUpdateJournalStoreOptions["workspaceAdmission"]>) => ({
  ledger, operationId: `journal-handoff:${randomUUID()}`, operationKind: "queue.handoff",
  scopes: [{ kind: "profile" }] as const,
});

function createAdmittedHandoff<F extends TelegramUpdateJournalCodecFile>(path: string,
  workspaceAdmission: NonNullable<TelegramUpdateJournalStoreOptions["workspaceAdmission"]>,
  assertStorage: () => void, runMutationCore: TelegramJournalRunMutation<F>) {
  return <T>(mutate: (input: TelegramUpdateJournalQueueHandoffInput, run: TelegramJournalRunMutation<F>) => T):
    AdmittedHandoff<T> => async (input, assertActive, onReleaseError) => {
    assertStorage();
    const { isCurrent, ...data } = input;
    const request = { ...structuredClone(data), isCurrent };
    return runWithTelegramWorkspaceAdmissionsAsync({
      ...handoffAdmission(workspaceAdmission), assertCurrent: assertActive, onReleaseError,
      async operation() {
        assertStorage();
        // Full donor/recipient proof outside State, then again at the fresh family CAS.
        if (!isCurrent()) throw createJournalError("conflict", path, "queue handoff authority is no longer current");
        return mutate(request, runMutationCore);
      },
    });
  };
}

function createHandoffAcceptance(path: string, recoveryKey: string,
  completionJournal: Pick<TelegramUpdateJournalStore, "acceptAdmitted" | "completeQueued">):
  NonNullable<TelegramUpdateJournalRuntimeBinding["acceptHandoffForSettlement"]> {
  return async function (sourceKey: string, input: TelegramUpdateJournalQueueHandoffInput & { isCurrent: () => boolean },
    assertActive: () => void, onReleaseError?: (error: unknown) => void) {
    if (sourceKey !== recoveryKey) throw createJournalError("conflict", path, "mismatched handoff source binding");
    const group = { queueKind: input.queueKind, receiptId: input.receiptId, sourceUpdateIds: [...input.sourceUpdateIds] };
    validateQueuedReceiptObservation({ ...group, queueOwner: input.expectedOwner }, path);
    const accepted = await completionJournal.acceptAdmitted!(input, assertActive, onReleaseError);
    if (accepted.duplicate) return { accepted };
    const exact = { ...group, queueOwner: { ...accepted.queueOwner } };
    return { accepted, complete(isCurrent: () => boolean) {
      if (!isCurrent()) throw createJournalError("conflict", path, "requires current accepted handoff authority");
      return completionJournal.completeQueued([exact], isCurrent);
    } };
  };
}

export function telegramJournalAppendAdmission(workspaceAdmission: NonNullable<TelegramUpdateJournalStoreOptions["workspaceAdmission"]>,
  path: string, canonicalUpdates: readonly TelegramUpdateJournalInput[], requestedAcceptedThroughUpdateId?: number) {
  const operationHash = createHash("sha256").update(path).update("\0");
  for (const update of canonicalUpdates) {
    operationHash.update(String(update.update_id)).update("\0");
  }
  operationHash.update(
    String(requestedAcceptedThroughUpdateId ?? "none"),
  );
  return {
    ledger: workspaceAdmission,
    operationId: `journal:${operationHash.digest("hex")}`,
    operationKind: "journal.append",
    scopes: getTelegramUpdateJournalAdmissionScopes(canonicalUpdates),
  };
}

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

export type TelegramUnifiedInputJournalBeginInput =
  Omit<TelegramUpdateJournalInputBeginInput, "authority"> & {
    isCurrent?: () => boolean;
  };

export type TelegramUnifiedInputJournalQueueGroupInput =
  Omit<TelegramUpdateJournalInputQueueGroupInput, "authority"> & {
    isCurrent?: () => boolean;
  };

export type TelegramUnifiedInputJournalCompletionInput =
  Omit<TelegramUpdateJournalInputCompletionInput, "authority"> & {
    isCurrent?: () => boolean;
  };

type ForwardedInputAcquisition = {
  owner: TelegramUpdateJournalQueueOwnerIdentity;
  recipientBindingKey: string;
  sources: readonly (TelegramUpdateJournalEntryDigest & { journalBindingKey: string })[];
  updates: readonly TelegramJournaledUpdate[];
  nowMs: number;
  isCurrent: () => boolean;
};

type ForwardedInputResult =
  | Extract<TelegramUpdateJournalInputAcquisitionResult, { kind: "refused" }>
  | { kind: "acquired" | "duplicate"; entries: TelegramUpdateJournalEntry[] };

type ForwardedInputBeginResult =
  | Extract<TelegramUpdateJournalInputBeginResult, { kind: "refused" }>
  | { kind: "begun"; entries: TelegramUpdateJournalEntry[]; sources: TelegramUpdateJournalInputQueueGroupSource[] };

type ForwardingDisposition =
  | { kind: "refused"; reason: "unsupported-version" | "missing-source" | "conflict" }
  | { kind: "owned" | "absent" }
  | { kind: "retry-wait"; entry: TelegramUpdateJournalEntry };

type RunningFailureDisposition =
  | { kind: "refused"; reason: "unsupported-version" | "missing-source" | "conflict" }
  | { kind: "recorded"; entry: TelegramUpdateJournalEntry };

type QueuedInputDisposition =
  | { kind: "refused"; reason: "unsupported-version" | "missing-source" | "conflict" }
  | { kind: "ready" }
  | { kind: "completed"; removedUpdateIds: number[] };

export interface TelegramUnifiedInputJournalView {
  readonly journalBindingKey: string;
  readonly handoff?: Pick<TelegramUpdateJournalStore, "offerAdmitted" | "cancelQueuedHandoff"> &
    Pick<TelegramUpdateJournalRuntimeBinding, "acceptHandoffForSettlement">;
  readonly routingInputs: NonNullable<TelegramUpdateJournalStore["routingInputs"]>;
  inspectPendingRetention: TelegramUpdateJournalStore["inspectPendingRetention"];
  abandonPending: TelegramUpdateJournalStore["abandonPending"];
  /** Caller holds the rooted source guard; never enter it recursively. */
  readForProtection(): TelegramUnifiedInputJournalCandidate;
  completeTransport(source: TelegramUpdateJournalEntryDigest, isCurrent: () => boolean): boolean;
  beginSelected(input: TelegramUnifiedInputJournalAcquisitionInput & { isCurrent: () => boolean;
    executionUpdate: TelegramJournaledUpdate }): TelegramUpdateJournalInputBeginResult;
  recoverQueued(input: Parameters<TelegramUpdateJournalStore["recoverDeadQueueOwner"]>[0],
    recipientBindingKey: string, isCurrent: () => boolean): ReturnType<TelegramUpdateJournalStore["recoverDeadQueueOwner"]>;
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
    cutover?: Extract<TelegramPollingAppend, { prepare: unknown }>["cutover"];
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
    source: TelegramUpdateJournalEntryDigest & { journalBindingKey: string };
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
export class TelegramPollingCutoverRefusal extends TelegramUpdateJournalError {
  constructor(path: string, detail: string) {
    super("conflict", path, `Telegram update journal ${detail}: ${path}`);
  }
}

function occupiedPredecessor(file: TelegramUpdateJournalCodecFile) {
  return file.entries.length || file.operatorDispositions?.length || file.sourceCompletions?.length || file.emptyProbeStop;
}

/** State or Config already fences the caller; inspect under rooted source exclusion without repair. */
function inspectUnifiedPredecessors(path: string, profile: string, botIdentity: TelegramUpdateJournalBotIdentity,
  references?: CursorReferences) {
  const root = getTelegramUpdateJournalRoot(path);
  if (!isTelegramPollingJournalPath(path, root, profile))
    throw createJournalError("conflict", path, "requires a canonical polling source");
  // The elected path is the only polling authority. Even when it is already
  // unified, unclaimed work in another family must not be bypassed or copied.
  const namespace = inspectTelegramSessionJournalNamespace({
    directory: root, profile, pollingPath: path, botIdentity, limits: journalNamespaceLimits,
    withSourceReference: references && ((journalPath, read) => references.withReference({
      referenceClass: "polling-bootstrap",
      recoveryKey: createTelegramUpdateJournalBindingKey({ path: journalPath, profileName: profile, botIdentity }),
    }, read)),
  });
  const polling = namespace.sources.find(item => item.role === "polling")?.evidence;
  const hasCursor = polling?.kind === "present" && polling.file.acceptedThroughUpdateId !== undefined;
  for (const other of namespace.sources) {
    if (other.role === "polling") continue;
    const file = other.evidence.kind === "present" ? other.evidence.file : undefined;
    if (!file || file.version !== TELEGRAM_UPDATE_JOURNAL_VERSION || occupiedPredecessor(file) ||
        (!hasCursor && file.acceptedThroughUpdateId !== undefined && isTelegramPollingJournalPath(other.path, root, profile)) ||
        lstatSync(`${other.path}.retained`, { throwIfNoEntry: false }))
      throw new TelegramPollingCutoverRefusal(other.path, "independent journal requires custody reconciliation");
  }
  return polling?.kind === "present" ? polling.file : undefined;
}

function assertUnifiedCursorTransfer(path: string, profile: string, botIdentity: TelegramUpdateJournalBotIdentity,
  references: CursorReferences) {
  const file = inspectUnifiedPredecessors(path, profile, botIdentity, references);
  if ((file && (file.version !== TELEGRAM_UPDATE_JOURNAL_VERSION || occupiedPredecessor(file) ||
      !isDeepStrictEqual(file.botIdentity, botIdentity))) ||
      lstatSync(`${path}.retained`, { throwIfNoEntry: false }) ||
      readLowCursorStopEvidence(getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity }),
        getTelegramUpdateJournalRoot(path), profile, botIdentity.tokenSha256))
    throw createJournalError("conflict", path, "polling predecessor requires custody reconciliation");
}

/** Only the exact canonical v1 header can identify a torn, segmentless predecessor. */
function assertTornPollingPredecessor(path: string, empty: TelegramUpdateJournalFile, maxBytes: number, error: TelegramUpdateJournalError) {
  const { profile, botIdentity: expectedIdentity } = empty;
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > maxBytes || realpathSync(path) !== path ||
      !isTelegramOwnerControlled(stat) ||
      lstatSync(`${path}.retained`, { throwIfNoEntry: false }) ||
      readLowCursorStopEvidence(getTelegramUpdateJournalLowCursorStopPath({
        path, profileName: profile, botIdentity: expectedIdentity,
      }), getTelegramUpdateJournalRoot(path), profile, expectedIdentity.tokenSha256)) throw error;
  const bytes = readFileSync(path, "utf8");
  const header = serializeJournalFile(empty).split('"entries": []')[0] + '"entries": [';
  if (!bytes.startsWith(header) || /"(?:emptyProbeStop|reopenedFrom|operatorDispositions|sourceCompletions|queueOwner|queueHandoff|inputClaim)"\s*:/u.test(bytes))
    throw error;
  try { JSON.parse(bytes); throw error; }
  catch (cause) { if (!(cause instanceof SyntaxError)) throw cause; }
}

/** Elected polling startup only. Recipients never initialize, convert or repair their source. */
export function prepareTelegramUnifiedPollingSource(
  options: TelegramUnifiedInputJournalViewOptions & Pick<TelegramUpdateJournalStoreOptions, "onRecovery">, isCurrent: () => boolean,
  references?: CursorReferences,
): TelegramUnifiedInputJournalView {
  const view = createTelegramUnifiedInputJournalView(options);
  const { path, botIdentity, withSourceSerialization } = options;
  const profile = options.profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  const root = getTelegramUpdateJournalRoot(path);
  const storage = bindJournalStorage(path, withSourceSerialization);
  if (!isTelegramPollingJournalPath(path, root, profile))
    throw createJournalError("conflict", path, "requires a canonical polling source");
  const check = () => {
    storage.assertStorage();
    if (!isCurrent()) throw createJournalError("conflict", path, "polling startup authority changed");
  };
  const publish = (file: TelegramUpdateJournalCodecFile) => {
    const serialized = serializeJournalFile(file);
    if (Buffer.byteLength(serialized) > Math.min(options.maxBytes ?? TELEGRAM_UPDATE_JOURNAL_MAX_BYTES, options.sourceAccess.limits.maxBytes))
      throw createJournalError("capacity", path, "polling startup snapshot exceeds capacity");
    writeJournalFile(path, serialized, (phase, target) => {
      options.onPublicationBoundary?.(phase, target);
      check();
    });
  };
  options.withWriterAdmission(() => withSourceSerialization(() => withTelegramJournalFamilyTransaction(path, () => {
    check();
    try {
      inspectUnifiedPredecessors(path, profile, botIdentity, references);
    } catch (error) {
      if (!(error instanceof TelegramUpdateJournalError) || error.path !== path || error.code !== "io" ||
          !(error.cause instanceof SyntaxError) || lstatSync(getTelegramUpdateJournalSegmentDirectory(path), { throwIfNoEntry: false }))
        throw error;
      const reset: TelegramUpdateJournalFile = { version: TELEGRAM_UPDATE_JOURNAL_VERSION, profile, botIdentity, entries: [] };
      assertTornPollingPredecessor(path, reset, Math.min(options.maxBytes ?? TELEGRAM_UPDATE_JOURNAL_MAX_BYTES, options.sourceAccess.limits.maxBytes), error);
      publish(reset);
      options.onRecovery?.({ kind: "reset", path, deletedPaths: [path], reason: error.message });
      inspectUnifiedPredecessors(path, profile, botIdentity, references);
    }
    check();
    const scope = { ...options.sourceAccess, path, profile, botIdentity };
    let previous: JournalSourceAcquisition | undefined;
    try {
      const current = acquireTelegramUpdateJournalFamily(scope, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION);
      current.assertCurrent();
      if (current.evidence.kind === "present") return;
    } catch (error) {
      if (!(error instanceof TelegramUpdateJournalError) || error.code !== "unsupported-version" || error.path !== path)
        throw error;
      // Inspection only: an incompatible, occupied or ambiguous predecessor stays untouched.
      previous = acquireTelegramUpdateJournalFamily(scope, TELEGRAM_UPDATE_JOURNAL_VERSION);
      previous.assertCurrent();
      if (previous.evidence.kind !== "present") throw error;
    }
    if (lstatSync(`${path}.retained`, { throwIfNoEntry: false }) ||
        readLowCursorStopEvidence(getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity }),
          root, profile, botIdentity.tokenSha256))
      throw new TelegramPollingCutoverRefusal(path, "retained custody or stopped cursor prevents polling cutover");
    const prior = previous?.evidence.kind === "present" ? previous.evidence.file : undefined;
    if (prior && (occupiedPredecessor(prior) || !isDeepStrictEqual(prior.botIdentity, botIdentity) ||
        (prior.botIdentity.botId === undefined && previous?.segments.some(item => item.botId !== undefined))))
      throw new TelegramPollingCutoverRefusal(path, "polling predecessor requires custody reconciliation");
    const next = { ...(prior ?? { profile, botIdentity, entries: [] }), version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION } as const;
    parseJournalFile(next, path, next.version);
    if (prior && previous?.segments.length) {
      // Seal the validated predecessor first. Every interruption leaves a readable
      // v1 snapshot with at most redundant segments, never a mixed-version chain.
      publish(prior);
      for (const { name } of previous.segments) {
        check();
        unlinkSync(join(getTelegramUpdateJournalSegmentDirectory(path), name));
      }
    }
    publish(next);
    check();
  }), "try"));
  return view;
}

/** Explicit 0.75.0 unified input view; strict pre-existing family only, no raw mutation surface. */
export function createTelegramUnifiedInputJournalView(
  options: TelegramUnifiedInputJournalViewOptions,
): TelegramUnifiedInputJournalView {
  if (options.version !== TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION) {
    throw createJournalError(
      "unsupported-version",
      options.path,
      "unified input view requires version 0.75.0",
    );
  }
  if (!options.path) throw new Error("Telegram update journal path is required.");
  if (!options.sourceAccess) {
    throw new Error("Telegram unified input journal view requires strict source access.");
  }
  if (typeof options.withSourceSerialization?.assertRoot !== "function") {
    throw new Error("Telegram unified input journal view requires rooted source serialization.");
  }
  if (typeof options.withWriterAdmission !== "function") {
    throw new Error("Telegram unified input journal view requires writer admission.");
  }
  const path = options.path;
  const profile = options.profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  if (!profile) throw new Error("Telegram update journal profile is required.");
  const expectedIdentity = validateBotIdentity(options.botIdentity, path);
  const maxEntries = normalizeCapacityLimit(
    options.maxEntries,
    TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES,
    "entry limit",
  );
  const maxBytes = normalizeCapacityLimit(
    options.maxBytes,
    TELEGRAM_UPDATE_JOURNAL_MAX_BYTES,
    "byte limit",
  );
  const sourceAccess = {
    directory: options.sourceAccess.directory,
    limits: { ...options.sourceAccess.limits },
  };
  const storage = bindJournalStorage(path, options.withSourceSerialization);
  const onPublicationBoundary: TelegramUpdateJournalStoreOptions["onPublicationBoundary"] = (phase, target) => {
    options.onPublicationBoundary?.(phase, target);
    storage.assertStorage();
  };
  const { assertCapacity, publishMutation } = createJournalPublication<TelegramUnifiedInputJournalCandidate>({
    path,
    profile,
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    expectedIdentity,
    maxEntries,
    maxBytes,
    sourceAccess,
    pairingEvidence: false,
    onPublicationBoundary,
  });
  const emptyFile = (): TelegramUnifiedInputJournalCandidate => ({
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    profile,
    botIdentity: { ...expectedIdentity },
    entries: [],
  });
  const acquireSource = (): JournalSourceAcquisition<TelegramUnifiedInputJournalCandidate> =>
    acquireTelegramUpdateJournalFamily(
      { ...sourceAccess, path, profile, botIdentity: expectedIdentity },
      TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    );
  const readCurrent = (): ReadTelegramUpdateJournalResult<TelegramUnifiedInputJournalCandidate> => {
    throw createJournalError(
      "invalid",
      path,
      "unified input view requires strict source access",
    );
  };
  const runtime = createJournalMutationRuntime<TelegramUnifiedInputJournalCandidate>({
    path,
    storage,
    sourceAccess,
    acquireSource,
    emptyFile,
    assertCapacity,
    readCurrent,
    withWriterAdmission: options.withWriterAdmission,
  });
  const runUnifiedInputMutation = <
    TResult extends
      | TelegramUpdateJournalInputAcquisitionResult
      | ForwardedInputResult
      | ForwardedInputBeginResult
      | ForwardingDisposition
      | RunningFailureDisposition
      | QueuedInputDisposition
      | TelegramUpdateJournalInputBeginResult
      | TelegramUpdateJournalInputQueueGroupResult
      | TelegramUpdateJournalInputCompletionResult,
  >(
    label: string,
    input: { readonly isCurrent?: () => boolean },
    refuse: (
      reason: "unsupported-version" | "missing-source",
    ) => Extract<TResult, { readonly kind: "refused" }>,
    transition: (
      authority: TelegramUnifiedInputJournalCandidate,
    ) => TResult,
    publishedMutation: (
      result: TResult,
    ) =>
      | {
          readonly entries?: readonly TelegramUpdateJournalEntry[];
          readonly removedUpdateIds?: readonly number[];
        }
      | undefined,
  ): TResult =>
    runtime.runMutation((readCurrent): TResult => {
      const assertCurrent = (): void => {
        if (input.isCurrent && !input.isCurrent())
          throw createJournalError(
            "conflict",
            path,
            `${label} authority is no longer current`,
          );
      };
      assertCurrent();
      const current = readCurrent();
      if (!isTelegramUnifiedInputJournalVersion(current.file.version))
        return refuse("unsupported-version");
      if (!current.exists) return refuse("missing-source");
      const result = transition(current.file);
      const published = publishedMutation(result);
      if (!published) return result;
      assertCurrent();
      const updated = new Map<number, TelegramUpdateJournalEntry>(
        (published.entries ?? []).map((entry) => [entry.updateId, entry]),
      );
      const removedUpdateIds = new Set(published.removedUpdateIds ?? []);
      publishMutation(
        current,
        current.file.entries
          .filter((entry) => !removedUpdateIds.has(entry.updateId))
          .map((entry) => updated.get(entry.updateId) ?? entry),
        true,
        undefined,
        undefined,
        input.isCurrent
          ? (phase, target) => {
              onPublicationBoundary?.(phase, target);
              assertCurrent();
            }
          : onPublicationBoundary,
      );
      assertCurrent();
      return result;
    });
  const bindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: profile, botIdentity: expectedIdentity });
  const settleQueuedGroup: TelegramUnifiedInputJournalView["settleQueuedGroup"] = input =>
    runUnifiedInputMutation<QueuedInputDisposition>(
      "queued input settlement", input, reason => ({ kind: "refused", reason }),
      authority => {
        const owner = validateJournalQueueOwnerIdentity(input.owner, path);
        if (!input.receipts.length || (input.operation !== "verify" && input.operation !== "complete"))
          return { kind: "refused", reason: "conflict" };
        const ids = new Set<number>();
        for (const receipt of input.receipts) {
          const expected = validateQueuedReceiptObservation(receipt, path);
          if (!isTelegramUpdateJournalQueueOwnerProcess(expected, owner) || expected.sessionGeneration !== owner.sessionGeneration)
            return { kind: "refused", reason: "conflict" };
          const entries = matchJournalQueuedGroup(authority.entries, receipt);
          if (!entries || entries.some(row => !row.inputProvenance || row.preApprovalExcluded !== false || ids.has(row.updateId)))
            return { kind: "refused", reason: "conflict" };
          for (const row of entries) ids.add(row.updateId);
        }
        return input.operation === "verify" ? { kind: "ready" }
          : { kind: "completed", removedUpdateIds: [...ids] };
      },
      result => result.kind === "completed" ? { removedUpdateIds: result.removedUpdateIds } : undefined,
    );
  const context: TelegramJournalOperationContext<TelegramUnifiedInputJournalCandidate> = {
    path, profile, version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, sourceAccess, expectedIdentity, maxEntries, maxBytes,
    getNowMs: Date.now, getQueueProcessLiveness: getTelegramProcessLiveness, queueRuntimeIdentity: options.queueRuntimeIdentity,
    onPublicationBoundary, runMutation: runtime.runMutation, runMutationCore: runtime.runMutationCore,
    readCurrentStrict: () => runtime.readAcquiredSource(acquireSource()), publishMutation,
  };
  const { inspectPendingRetention, abandonPending } = createTelegramJournalDispositionOperations(context);
  const handoff = (() => {
    if (!options.workspaceAdmission || !options.queueRuntimeIdentity) return;
    const { offer, accept, cancelQueuedHandoff, completeQueued } = createTelegramJournalQueueReceiptOperations(context);
    const admitted = createAdmittedHandoff(path, options.workspaceAdmission, storage.assertStorage, runtime.runMutationCore);
    return { offerAdmitted: admitted(offer), cancelQueuedHandoff,
      acceptHandoffForSettlement: createHandoffAcceptance(path, bindingKey, { acceptAdmitted: admitted(accept), completeQueued }) };
  })();
  const readForProtection = () => {
    storage.assertStorage();
    const result = readTelegramUpdateJournalSource({ ...sourceAccess, path, profile, botIdentity: expectedIdentity,
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION });
    if (result.kind !== "present") throw createJournalError("conflict", path, "unified polling source is unavailable");
    return result.file;
  };
  function requireBootstrap(file: TelegramUnifiedInputJournalCandidate, cursor: number | undefined) {
    if (file.acceptedThroughUpdateId !== cursor || file.entries.length || file.pollingBatch ||
        file.emptyProbeStop || file.sourceCompletions?.length || file.operatorDispositions?.length ||
        readLowCursorStopEvidence(getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity: expectedIdentity }),
          getTelegramUpdateJournalRoot(path), profile, expectedIdentity.tokenSha256))
      throw createJournalError("conflict", path, "bootstrap requires unchanged empty custody");
  }
  return {
    journalBindingKey: bindingKey,
    routingInputs: createTelegramJournalRoutingInputs(context), inspectPendingRetention, abandonPending, readForProtection, handoff,
    completeEmptyProbe: createEmptyProbeCompletion(context),
    recoverQueued(input, recipientBindingKey, isCurrent) {
      if (!context.queueRuntimeIdentity || !recipientBindingKey || !isCurrent())
        throw createJournalError("conflict", path, "queued recovery requires a current recipient");
      return createTelegramJournalQueueReceiptOperations({ ...context, recoveryBinding: { recipientBindingKey, isCurrent } })
        .recoverDeadQueueOwner(input);
    },
    completeTransport(source, isCurrent) {
      // Only a Worker-local action can consume an unclaimed input. Recipient ACKs
      // use reconcileForwarding and never enter this removal transaction.
      return runtime.runMutation(read => {
        if (!isCurrent()) return false;
        const current = read();
        const entry = current.file.entries.find(row => row.updateId === source.updateId);
        if (!entry || entry.inputClaim || entry.inputProvenance || entry.preApprovalExcluded !== false ||
            (entry.state !== "pending" && entry.state !== "retry-wait") || entry.routingInput?.phase === "waiting" ||
            !isDeepStrictEqual(createTelegramUpdateJournalEntryDigest(entry), source)) return false;
        publishMutation(current, current.file.entries.filter(row => row !== entry), true, undefined, undefined, (phase, target) => {
          onPublicationBoundary(phase, target);
          if (!isCurrent()) throw createJournalError("conflict", path, "local disposition authority changed");
        });
        return true;
      }, "try");
    },
    recordLowCursorStop(input) {
      return recordPollingStop(path, profile, expectedIdentity, input, commit =>
        runtime.runMutation(read => commit(read().file.acceptedThroughUpdateId)));
    },
    assertBootstrap(cursor) { requireBootstrap(this.readSnapshot(), cursor); },
    bootstrap(cursor, isCurrent) {
      const check = () => {
        if (!isCurrent()) throw createJournalError("conflict", path, "bootstrap authority changed");
      };
      runtime.runMutation(read => {
        check();
        const current = read();
        if (!current.exists) throw createJournalError("conflict", path, "missing bootstrap source");
        requireBootstrap(current.file, undefined);
        if (cursor !== undefined) publishMutation(current, [], false, undefined, cursor, (phase, target) => {
          onPublicationBoundary(phase, target);
          check();
        });
        check();
      }, "try");
    },
    readLowCursorStop() {
      return options.withSourceSerialization(() => {
        storage.assertStorage();
        return readLowCursorStopEvidence(getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity: expectedIdentity }),
          getTelegramUpdateJournalRoot(path), profile, expectedIdentity.tokenSha256);
      }, "try");
    },
    readSnapshot() {
      return options.withSourceSerialization(readForProtection);
    },
    settleQueuedGroup,
    failRunning(input) {
      return runUnifiedInputMutation<RunningFailureDisposition>(
        "running input failure", input, reason => ({ kind: "refused", reason }),
        authority => {
          const { expectedClaim, failure } = input;
          const checked = transitionTelegramUpdateJournalInputCompletion({
            ...input, authority, executionUpdate: expectedClaim.executionUpdate,
          });
          if (checked.kind !== "completed" || checked.entry.updateId !== failure.updateId ||
              !expectedClaim.executionUpdate) return { kind: "refused", reason: "conflict" };
          const { inputClaim: _claim, routingInput, ...original } = checked.entry;
          // Failure digests describe the recipient view, not the donor's chooser.
          const projection = { ...original, update: expectedClaim.executionUpdate };
          validateJournalExecutionFailure(path, failure);
          const failed = prepareJournalExecutionFailure(path, failure, projection);
          // Retain the original packet. Only the live scheduler may retry its projection.
          // Rotate the acquisition so delayed completions cannot spend the retry.
          const entry = { ...failed, update: original.update, ...(routingInput ? { routingInput } : {}), ...(failed.state === "retry-wait" ? {
            inputClaim: { ...expectedClaim, owner: { ...expectedClaim.owner, acquisitionId: randomUUID() } },
          } : {}) };
          return { kind: "recorded", entry };
        },
        result => result.kind === "recorded" ? { entries: [result.entry] } : undefined,
      );
    },
    completeRunningGroup(input) {
      return runUnifiedInputMutation<QueuedInputDisposition>(
        "running input settlement", input, reason => ({ kind: "refused", reason }),
        authority => {
          const ids = new Set<number>();
          for (const source of input.sources) {
            const result = transitionTelegramUpdateJournalInputCompletion({ authority, ...source,
              owner: input.owner, recipientBindingKey: input.recipientBindingKey,
              executionUpdate: source.expectedClaim.executionUpdate });
            if (result.kind !== "completed" || ids.has(result.entry.updateId)) return { kind: "refused", reason: "conflict" };
            ids.add(result.entry.updateId);
          }
          return ids.size ? { kind: "completed", removedUpdateIds: [...ids] } : { kind: "refused", reason: "conflict" };
        },
        result => result.kind === "completed" ? { removedUpdateIds: result.removedUpdateIds } : undefined,
      );
    },
    appendPollingBatch(input) {
      // An empty initial sync leaves the cursor absent until the first fresh packet.
      const { expectedCursor, cursor, isCurrent } = input;
      const { normalizedUpdates: updates } = normalizeJournalAppend(input.updates, path);
      const evidence = structuredClone(input.evidence);
      parsePollingBatch({ pollingBatch: evidence, acceptedThroughUpdateId: cursor }, path);
      // The poll loop trims a proven replay suffix but retains its digests in the wire window.
      const replayCount = evidence.length - updates.length;
      if ((expectedCursor !== undefined && !isSafeNonNegativeInteger(expectedCursor)) || !updates.length || updates.length !== input.updates.length ||
          replayCount < 0 || !isDeepStrictEqual(evidence.slice(replayCount), updates.map(pollingDigest)))
        throw createJournalError("invalid", path, "polling packet does not match its evidence");
      const assertCurrent = () => {
        if (!isCurrent()) throw createJournalError("conflict", path, "polling admission authority changed");
      };
      assertCurrent();
      // Classify only fresh rows. The cursor and replay window describe the full wire response,
      // even when the last row or the entire fresh packet is RAM-only.
      let durable = updates;
      if (input.filterEphemeralUpdates) {
        const retained = input.filterEphemeralUpdates(structuredClone(updates));
        let index = 0;
        durable = updates.filter(row => {
          if (retained[index]?.update_id === row.update_id) { index++; return true; }
          const message = row.message ?? row.edited_message;
          if (!isRecord(message) || !isRecord(message.chat) ||
              (message.chat.type !== "group" && message.chat.type !== "supergroup") ||
              typeof message.chat.id !== "number" || message.chat.id >= 0)
            throw createJournalError("conflict", path, "ephemeral filter omitted non-group input");
          return false;
        });
        if (index !== retained.length) throw createJournalError("invalid", path, "ephemeral filter changed packet membership");
      }
      return runtime.withWriterAdmission(() => input.withPairingAdmission(excluded => runtime.runMutationCore(read => {
        assertCurrent();
        const current = read();
        if (expectedCursor === undefined) requireBootstrap(current.file, undefined);
        const reopen = input.cutover;
        if (reopen && (reopen.recoveryKey !== bindingKey || !reopen.current() || replayCount !== 0 ||
            !Object.hasOwn(reopen, "offset") || reopen.offset !== undefined ||
            (current.file.revision ?? 0) !== reopen.revision ||
            !isDeepStrictEqual(current.file.pollingBatch, reopen.previous) ||
            !permitsPollingCutover(current.file, [...evidence], updates.map(row => row.update_id))))
          throw createJournalError("conflict", path, "polling cutover is not authorized");
        if (!current.exists || current.file.acceptedThroughUpdateId !== expectedCursor ||
            (!reopen && expectedCursor !== undefined && updates[0]!.update_id <= expectedCursor) ||
            readLowCursorStopEvidence(
              getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity: expectedIdentity }),
              getTelegramUpdateJournalRoot(path), profile, expectedIdentity.tokenSha256))
          throw createJournalError("conflict", path, "polling cursor changed or stopped before admission");
        if (replayCount && !isDeepStrictEqual(current.file.pollingBatch?.slice(-replayCount), evidence.slice(0, replayCount)))
          throw createJournalError("conflict", path, "polling replay does not match the saved packet");
        if (typeof excluded !== "boolean") throw createJournalError("pairing-evidence", path, "missing exclusion evidence");
        const { entriesById, addedUpdateIds, duplicateUpdateIds } = mergeJournalAppend(
          current.file, path, durable, reopen ? undefined : expectedCursor, Date.now, excluded);
        assertCurrent();
        const published = publishMutation(current, [...entriesById.values()], addedUpdateIds.length > 0,
          current.file.operatorDispositions, cursor, (phase, target) => {
            onPublicationBoundary(phase, target);
            assertCurrent();
          }, current.file.sourceCompletions, [...evidence]);
        assertCurrent();
        return { addedUpdateIds, duplicateUpdateIds, nonExcludedUpdateIds: excluded ? [] : addedUpdateIds.slice(),
          entryCount: published.file.entries.length, serializedBytes: published.serializedBytes };
      }, "try")));
    },
    settleQueuedInput(input) {
      // Dispatch repeats the whole-receipt check under the removal lock. No transport lease is required.
      if (input.journalBindingKey !== bindingKey) return { kind: "refused", reason: "conflict" };
      return settleQueuedGroup({ ...input, receipts: [input.receipt] });
    },
    reconcileForwarding(input) {
      // An ACK never authorizes removal. Only the exact still-unowned attempt can receive a retry.
      return runUnifiedInputMutation<ForwardingDisposition>(
        "forwarding disposition", input, reason => ({ kind: "refused", reason }),
        authority => {
          const { source, failure } = input;
          if (source.journalBindingKey !== bindingKey) return { kind: "refused", reason: "conflict" };
          const entry = authority.entries.find(row => row.updateId === source.updateId);
          // No current transport work in this family. Neither absence nor custody proves delivery.
          if (!entry) return { kind: "absent" };
          if (entry.inputClaim || entry.inputProvenance) return { kind: "owned" };
          if (!failure || failure.disposition !== "retry-wait" || failure.updateId !== entry.updateId ||
              entry.preApprovalExcluded !== false || entry.routingInput?.phase === "waiting")
            return { kind: "refused", reason: "conflict" };
          validateJournalExecutionFailure(path, failure);
          return { kind: "retry-wait", entry: prepareJournalExecutionFailure(path,
            { ...failure, expectedSourceSha256: source.sourceSha256 }, entry) };
        },
        result => result.kind === "retry-wait" ? { entries: [result.entry] } : undefined,
      );
    },
    acquireForwarded(input) {
      // Validate every member against the same locked snapshot. Never fill gaps in a partially owned album.
      return runUnifiedInputMutation<ForwardedInputResult>(
        "forwarded input acquisition", input, reason => ({ kind: "refused", reason }),
        authority => {
          const { sources, updates, owner, recipientBindingKey, nowMs } = input;
          if (!sources.length || sources.length !== updates.length)
            return { kind: "refused", reason: "invalid-input" };
          const entries: TelegramUpdateJournalEntry[] = [];
          let kind: "acquired" | "duplicate" | undefined;
          for (const [index, source] of sources.entries()) {
            if (source.journalBindingKey !== bindingKey || source.updateId !== updates[index]!.update_id ||
                (index > 0 && source.updateId <= sources[index - 1]!.updateId))
              return { kind: "refused", reason: "stale-source" };
            const result = transitionTelegramUpdateJournalInputAcquisition({
              authority, expectedSource: source, executionUpdate: updates[index]!, owner, recipientBindingKey, nowMs,
            });
            if (result.kind === "refused") return result;
            if (kind && kind !== result.kind) return { kind: "refused", reason: "conflict" };
            kind = result.kind;
            entries.push(result.entry);
          }
          return { kind: kind!, entries };
        },
        result => result.kind === "acquired" ? { entries: result.entries } : undefined,
      );
    },
    beginSelected(input) {
      // A Live Rebind has already applied its destination. Publish only the
      // running claim, never a recoverable ready row between apply and release.
      return runUnifiedInputMutation<TelegramUpdateJournalInputBeginResult>(
        "selected input release", input, reason => ({ kind: "refused", reason }),
        authority => {
          const original = authority.entries.find(row => row.updateId === input.expectedSource.updateId);
          if (!original || original.state !== "pending" || original.routingInput?.phase !== "selected" ||
              original.inputClaim || original.routingInput.expiresAtMs <= input.nowMs)
            return { kind: "refused", reason: "stale-source" };
          // Cross-tab projection clears optional reply fields. Both halves of
          // this CAS and the warm execution proof must use the persisted shape.
          const executionUpdate = normalizeIncomingJournaledUpdate(input.executionUpdate, path);
          const acquired = transitionTelegramUpdateJournalInputAcquisition({ ...input, executionUpdate, authority });
          if (acquired.kind !== "acquired") return { kind: "refused", reason: "stale-source" };
          return transitionTelegramUpdateJournalInputBegin({ ...input, executionUpdate, expectedClaim: acquired.claim,
            authority: { ...authority, entries: authority.entries.map(row => row === original ? acquired.entry : row) } });
        },
        result => result.kind === "begun" ? { entries: [result.entry] } : undefined,
      );
    },
    beginForwarded(input) {
      // A stale final member must not strand the rest of an album in running state.
      return runUnifiedInputMutation<ForwardedInputBeginResult>(
        "forwarded input begin", input, reason => ({ kind: "refused", reason }),
        authority => {
          const { ready, owner, recipientBindingKey } = input;
          if (!ready.length) return { kind: "refused", reason: "invalid-input" };
          const entries: TelegramUpdateJournalEntry[] = [];
          const sources: TelegramUpdateJournalInputQueueGroupSource[] = [];
          for (const [index, row] of ready.entries()) {
            let expectedClaim = row.inputClaim;
            if (expectedClaim?.phase !== "ready" || !expectedClaim.executionUpdate ||
                (index > 0 && row.updateId <= ready[index - 1]!.updateId))
              return { kind: "refused", reason: "invalid-input" };
            let snapshot = authority;
            if (input.recoverDeadOwner) {
              // Death alone proves nothing about execution. Only an unchanged, unoffered
              // ready claim proves that begin never committed. Never release to pending.
              if (expectedClaim.recipientBindingKey !== recipientBindingKey || expectedClaim.handoff ||
                  expectedClaim.owner.handoffId || !isDeepStrictEqual(authority.entries.find(e => e.updateId === row.updateId), row) ||
                  getTelegramProcessLiveness(expectedClaim.owner) !== "dead")
                return { kind: "refused", reason: "stale-claim" };
              expectedClaim = { ...expectedClaim, owner: { ...owner, acquisitionId: randomUUID(), acquiredAtMs: Date.now() } };
              snapshot = { ...authority, entries: authority.entries.map(entry => entry.updateId === row.updateId
                ? { ...entry, inputClaim: expectedClaim } : entry) };
            }
            const result = transitionTelegramUpdateJournalInputBegin({
              authority: snapshot, owner, recipientBindingKey, expectedClaim,
              expectedSource: createTelegramUpdateJournalInputSourceDigest(row), executionUpdate: expectedClaim.executionUpdate,
            });
            if (result.kind === "refused") return result;
            entries.push(result.entry);
            sources.push({ expectedSource: result.source, expectedClaim: result.claim });
          }
          // Check original owners, not the replacement owner after dead-process recovery.
          if (!hasCompleteInputAlbum(ready.map(row => row.inputClaim!))) return { kind: "refused", reason: "conflict" };
          return { kind: "begun", entries, sources };
        },
        result => result.kind === "begun" ? { entries: result.entries } : undefined,
      );
    },
    acquireInput(input) {
      return runUnifiedInputMutation<TelegramUpdateJournalInputAcquisitionResult>(
        "input acquisition",
        input,
        (reason) => ({ kind: "refused", reason }),
        (authority) =>
          transitionTelegramUpdateJournalInputAcquisition({
            authority,
            expectedSource: input.expectedSource,
            owner: input.owner,
            recipientBindingKey: input.recipientBindingKey,
            ...(input.executionUpdate === undefined
              ? {}
              : { executionUpdate: input.executionUpdate }),
            nowMs: input.nowMs,
          }),
        (result) =>
          result.kind === "acquired" ? { entries: [result.entry] } : undefined,
      );
    },
    beginInput(input) {
      return runUnifiedInputMutation<TelegramUpdateJournalInputBeginResult>(
        "input begin",
        input,
        (reason) => ({ kind: "refused", reason }),
        (authority) =>
          transitionTelegramUpdateJournalInputBegin({
            authority,
            expectedSource: input.expectedSource,
            expectedClaim: input.expectedClaim,
            owner: input.owner,
            recipientBindingKey: input.recipientBindingKey,
            ...(input.executionUpdate === undefined
              ? {}
              : { executionUpdate: input.executionUpdate }),
          }),
        (result) =>
          result.kind === "begun" ? { entries: [result.entry] } : undefined,
      );
    },
    queueInputGroup(input) {
      return runUnifiedInputMutation<TelegramUpdateJournalInputQueueGroupResult>(
        "input queue group",
        input,
        (reason) => ({ kind: "refused", reason }),
        (authority) =>
          transitionTelegramUpdateJournalInputQueueGroup({
            authority,
            queueKind: input.queueKind,
            receiptId: input.receiptId,
            sourceUpdateIds: input.sourceUpdateIds,
            sources: input.sources,
            owner: input.owner,
            recipientBindingKey: input.recipientBindingKey,
            nowMs: input.nowMs,
          }),
        (result) =>
          result.kind === "queued" ? { entries: result.entries } : undefined,
      );
    },
    completeInput(input) {
      return runUnifiedInputMutation<TelegramUpdateJournalInputCompletionResult>(
        "input completion",
        input,
        (reason) => ({ kind: "refused", reason }),
        (authority) =>
          transitionTelegramUpdateJournalInputCompletion({
            authority,
            expectedSource: input.expectedSource,
            expectedClaim: input.expectedClaim,
            owner: input.owner,
            recipientBindingKey: input.recipientBindingKey,
            ...(input.executionUpdate === undefined
              ? {}
              : { executionUpdate: input.executionUpdate }),
          }),
        (result) =>
          result.kind === "completed"
            ? { removedUpdateIds: [result.entry.updateId] }
            : undefined,
      );
    },
  };
}

export function createTelegramUpdateJournalStore(
  options: TelegramUpdateJournalStoreOptions,
): TelegramUpdateJournalStore {
  return openJournalStore(options, bindJournalStorage(options.path, options.withSourceSerialization));
}

function openJournalStore(
  options: TelegramUpdateJournalStoreOptions,
  storage: TelegramJournalStorageBinding,
  transactionMode?: "try",
): TelegramUpdateJournalStore {
  const { path, withSourceSerialization, assertStorage, underNamespace } = storage;
  const profile = options.profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  if (!path) throw new Error("Telegram update journal path is required.");
  if (!profile) throw new Error("Telegram update journal profile is required.");
  const expectedIdentity = validateBotIdentity(options.botIdentity, path);
  const queueRuntimeIdentity = options.queueRuntimeIdentity;
  if (
    queueRuntimeIdentity !== undefined &&
    (!isBoundedString(
      queueRuntimeIdentity.instanceId,
      TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH,
    ) ||
      !isSafePositiveInteger(queueRuntimeIdentity.processId) ||
      !isBoundedString(
        queueRuntimeIdentity.processBirthId,
        TELEGRAM_UPDATE_JOURNAL_QUEUE_OWNER_ID_MAX_LENGTH,
      ))
  ) {
    throw new Error(
      "Telegram update journal queue process identity is invalid.",
    );
  }
  const maxEntries = normalizeCapacityLimit(
    options.maxEntries,
    TELEGRAM_UPDATE_JOURNAL_MAX_ENTRIES,
    "entry limit",
  );
  const maxBytes = normalizeCapacityLimit(
    options.maxBytes,
    TELEGRAM_UPDATE_JOURNAL_MAX_BYTES,
    "byte limit",
  );
  const getNowMs = options.getNowMs ?? Date.now;
  const workspaceAdmission = options.workspaceAdmission;
  const boundary = options.onPublicationBoundary;
  const onPublicationBoundary: typeof boundary = (phase, target) => {
    boundary?.(phase, target);
    assertStorage();
  };
  const sourceAccess = options.sourceAccess && {
    directory: options.sourceAccess.directory,
    limits: { ...options.sourceAccess.limits },
  };
  if (sourceAccess && !withSourceSerialization) {
    throw new Error(
      "Telegram journal source access requires source serialization.",
    );
  }
  const withPairingAdmission = options.withPairingAdmission;
  const withPairedAdmission = options.withPairedAdmission;
  if (withPairingAdmission && withPairedAdmission) {
    throw new Error("Telegram journal admission modes are mutually exclusive.");
  }
  const version = withPairingAdmission
    ? TELEGRAM_UPDATE_JOURNAL_EXCLUSION_VERSION
    : TELEGRAM_UPDATE_JOURNAL_VERSION;
  const notifyRecovery = (event: TelegramUpdateJournalRecoveryEvent): void => {
    try {
      options.onRecovery?.(event);
    } catch {
      // Recovery diagnostics must not break recovered journal authority.
    }
  };
  const getQueueProcessLiveness =
    options.getQueueProcessLiveness ?? getTelegramProcessLiveness;


  const { assertCapacity, publishMutation } = createJournalPublication<TelegramUpdateJournalFile>({
    path,
    profile,
    version,
    expectedIdentity,
    maxEntries,
    maxBytes,
    sourceAccess,
    pairingEvidence: !!withPairingAdmission,
    onPublicationBoundary,
  });

  const emptyFile = (): TelegramUpdateJournalFile => ({
    version,
    profile,
    botIdentity: { ...expectedIdentity },
    entries: [],
  });

  const readCurrentStrict = (
    allowReconciliation = true,
    observeValidatedPrefix?: (
      file: TelegramUpdateJournalFile,
      observedIdentity: TelegramUpdateJournalBotIdentity,
    ) => void,
  ): ReadTelegramUpdateJournalResult => {
    let source: string;
    let recoveringMissingSnapshot = false;
    try {
      const size = statSync(path).size;
      if (size > maxBytes) {
        throw createJournalError(
          "capacity",
          path,
          `exceeds its ${maxBytes}-byte limit`,
        );
      }
      source = readFileSync(path, "utf8");
    } catch (error) {
      if (error instanceof TelegramUpdateJournalError) throw error;
      if ((error as { code?: unknown })?.code === "ENOENT") {
        const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
        let orphanedSegmentNames: string[];
        try {
          orphanedSegmentNames = readdirSync(segmentDirectory).filter((name) =>
            /^\d{16}\.json$/u.test(name),
          );
        } catch (segmentError) {
          if ((segmentError as { code?: unknown })?.code === "ENOENT") {
            return { file: emptyFile(), exists: false, serializedBytes: 0 };
          }
          throw createJournalError(
            "io",
            segmentDirectory,
            "could not be read while the journal snapshot is missing",
            segmentError,
          );
        }
        if (orphanedSegmentNames.length > 0) {
          if (!allowReconciliation)
            throw createJournalError(
              "invalid",
              path,
              "requires explicit missing-snapshot reconciliation",
            );
          if (withPairingAdmission)
            throw createJournalError(
              "pairing-evidence",
              path,
              "requires explicit missing-snapshot reconciliation",
            );
          recoveringMissingSnapshot = true;
          source = serializeJournalFile(emptyFile());
        } else {
          return { file: emptyFile(), exists: false, serializedBytes: 0 };
        }
      } else {
        throw createJournalError("io", path, "could not be read", error);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(source) as unknown;
    } catch (error) {
      throw createJournalError("invalid", path, "contains invalid JSON", error);
    }
    let file = parseJournalFile(parsed, path, version);
    const storedProfile = file.profile;
    const storedIdentity = file.botIdentity;
    if (!recoveringMissingSnapshot) observeValidatedPrefix?.(file, storedIdentity);
    const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
    let segmentNames: string[] = [];
    try {
      segmentNames = readdirSync(segmentDirectory).filter((name) =>
        /^\d{16}\.json$/u.test(name),
      );
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") {
        throw createJournalError(
          "io",
          segmentDirectory,
          "could not be read",
          error,
        );
      }
    }
    segmentNames.sort();
    let revision = file.revision ?? 0;
    let unappliedSegmentBytes = 0;
    let orphanRecoverySawUpsert = false;
    let orphanRecoverySawBaseRemoval = false;
    let orphanRecoveryUnsafe = false;
    for (const name of segmentNames) {
      const nameRevision = Number(name.slice(0, 16));
      if (nameRevision <= revision) continue;
      const segmentPath = join(segmentDirectory, name);
      let segment: TelegramUpdateJournalCodecSegment<typeof version>;
      try {
        const segmentSize = statSync(segmentPath).size;
        if (segmentSize > maxBytes) {
          throw createJournalError(
            "capacity",
            segmentPath,
            `exceeds its ${maxBytes}-byte limit`,
          );
        }
        unappliedSegmentBytes += segmentSize;
        if (unappliedSegmentBytes > maxBytes) {
          throw createJournalError(
            "capacity",
            segmentDirectory,
            `exceeds its ${maxBytes}-byte unapplied-segment limit`,
          );
        }
        segment = parseJournalSegment(
          JSON.parse(readFileSync(segmentPath, "utf8")) as unknown,
          segmentPath,
          version,
        );
      } catch (error) {
        if (error instanceof TelegramUpdateJournalError) throw error;
        throw createJournalError(
          "invalid",
          segmentPath,
          "contains invalid JSON",
          error,
        );
      }
      if (segment.revision !== nameRevision) {
        throw createJournalError(
          "invalid",
          segmentPath,
          "revision does not match its file name",
        );
      }
      if (segment.previousRevision !== revision) {
        throw createJournalError(
          "invalid",
          segmentPath,
          `has a revision gap after ${revision}`,
        );
      }
      if (segmentRegressesAdmissionCursor(file, segment)) {
        throw createJournalError(
          "invalid",
          segmentPath,
          "regresses the admission cursor",
        );
      }
      if (
        segment.profile !== storedProfile ||
        !identitiesMatch(segment.botIdentity, storedIdentity) ||
        (withPairingAdmission &&
          segment.botIdentity.tokenSha256 !== storedIdentity.tokenSha256)
      ) {
        throw createJournalError(
          "identity-mismatch",
          segmentPath,
          "belongs to another journal identity",
        );
      }
      const { next, removedMissingEntry } = projectJournalSegment(file, segment, segmentPath, !!withPairingAdmission);
      if (recoveringMissingSnapshot && removedMissingEntry) {
        orphanRecoverySawBaseRemoval = true;
        if (orphanRecoverySawUpsert) orphanRecoveryUnsafe = true;
      }
      if (segment.upsertedEntries.length > 0) orphanRecoverySawUpsert = true;
      file = parseJournalFile(
        { ...next, botIdentity: mergeBotIdentity(file.botIdentity, segment.botIdentity) },
        segmentPath,
        version,
      );
      revision = segment.revision;
      if (!recoveringMissingSnapshot) observeValidatedPrefix?.(file, segment.botIdentity);
    }
    const identityChanged =
      storedProfile !== profile ||
      !identitiesMatch(file.botIdentity, expectedIdentity) ||
      ((withPairingAdmission || !!file.sourceCompletions?.length) &&
        file.botIdentity.tokenSha256 !== expectedIdentity.tokenSha256);
    if (identityChanged) {
      if (
        file.entries.length > 0 ||
        file.sourceCompletions?.length ||
        withPairingAdmission ||
        !allowReconciliation
      ) {
        throw createJournalError(
          "identity-mismatch",
          path,
          storedProfile !== profile
            ? `belongs to profile ${storedProfile}, not ${profile}`
            : "belongs to another Telegram bot identity",
        );
      }
      file = {
        version,
        ...(file.revision !== undefined ? { revision: file.revision } : {}),
        profile,
        botIdentity: { ...expectedIdentity },
        entries: [],
      };
      const rebound = serializeJournalFile(file);
      const reboundBytes = assertCapacity(file, rebound);
      writeJournalFile(path, rebound, onPublicationBoundary);
      for (const name of segmentNames) {
        if (Number(name.slice(0, 16)) <= revision) {
          try {
            unlinkSync(join(segmentDirectory, name));
          } catch {
            // The rebound snapshot owns the current revision and no old
            // identity authority; redundant cleanup remains best-effort.
          }
        }
      }
      try {
        rmdirSync(segmentDirectory);
      } catch {
        // Redundant old segments are ignored at or below the snapshot revision.
      }
      return { file, exists: true, serializedBytes: reboundBytes };
    }
    if (recoveringMissingSnapshot) {
      if (
        orphanRecoveryUnsafe ||
        !orphanRecoverySawBaseRemoval ||
        file.entries.length > 0
      ) {
        throw createJournalError(
          "invalid",
          path,
          `is missing while ${segmentDirectory} retains revision segments`,
        );
      }
      const recovered = serializeJournalFile(file);
      const recoveredBytes = assertCapacity(file, recovered);
      writeJournalFile(path, recovered, onPublicationBoundary);
      notifyRecovery({
        kind: "repaired",
        path,
        revision: file.revision,
        reason:
          "Recovered a missing snapshot from a complete empty segment history.",
      });
      return { file, exists: true, serializedBytes: recoveredBytes };
    }
    const serializedBytes = assertCapacity(file);
    return { file, exists: true, serializedBytes };
  };

  const readCurrent = (): ReadTelegramUpdateJournalResult => {
    let validatedPrefix: TelegramUpdateJournalFile | undefined;
    let exactRecoveryIdentity = true;
    try {
      return readCurrentStrict(true, (file, observedIdentity) => {
        exactRecoveryIdentity &&= file.profile === profile &&
          observedIdentity.botId === expectedIdentity.botId &&
          observedIdentity.tokenSha256 === expectedIdentity.tokenSha256;
        validatedPrefix = exactRecoveryIdentity ? file : undefined;
      });
    } catch (error) {
      if (
        withPairingAdmission ||
        !(error instanceof TelegramUpdateJournalError) ||
        error.code !== "invalid"
      ) {
        throw error;
      }
      let snapshotExists = false;
      try {
        statSync(path);
        snapshotExists = true;
      } catch (snapshotError) {
        if ((snapshotError as { code?: unknown })?.code !== "ENOENT")
          throw error;
      }
      const segmentDirectory = getTelegramUpdateJournalSegmentDirectory(path);
      let segmentNames: string[];
      try {
        segmentNames = readdirSync(segmentDirectory)
          .filter((name) => /^\d{16}\.json$/u.test(name))
          .sort();
      } catch (directoryError) {
        if ((directoryError as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        segmentNames = [];
      }
      if (!segmentNames.length) {
        // With no segment witness, only a torn snapshot with our complete v1
        // header proves the affected family. Never infer identity from its path.
        if (!snapshotExists || !(error.cause instanceof SyntaxError) || error.path !== path ||
            version !== TELEGRAM_UPDATE_JOURNAL_VERSION) throw error;
        assertTornPollingPredecessor(path, emptyFile(), maxBytes, error);
        const reset = emptyFile(), serialized = serializeJournalFile(reset);
        const serializedBytes = assertCapacity(reset, serialized);
        writeJournalFile(path, serialized, onPublicationBoundary);
        notifyRecovery({ kind: "reset", path, deletedPaths: [path], reason: error.message });
        return { file: reset, exists: true, serializedBytes };
      }

      // Earlier corruption must not hide a newer schema behind repair or reset.
      let recoverySegmentBytes = 0;
      for (const candidatePath of [
        ...(snapshotExists ? [path] : []),
        ...segmentNames.map((name) => join(segmentDirectory, name)),
      ]) {
        const size = statSync(candidatePath).size;
        if (candidatePath !== path) recoverySegmentBytes += size;
        if (size > maxBytes || recoverySegmentBytes > maxBytes) {
          throw createJournalError(
            "capacity",
            candidatePath,
            "exceeds the recovery inspection byte limit",
          );
        }
        try {
          const candidate = JSON.parse(readFileSync(candidatePath, "utf8"));
          assertSupportedJournalVersion(candidate, candidatePath);
          // A broken transition chain cannot establish which side owns admission.
          // Never erase its predecessor or receipt through generic corruption recovery.
          if (isRecord(candidate) && (Object.hasOwn(candidate, "emptyProbeStop") || Object.hasOwn(candidate, "reopenedFrom")))
            throw createJournalError("conflict", candidatePath, "cannot repair across polling cutover evidence");
        } catch (inspectionError) {
          if (!(inspectionError instanceof SyntaxError)) throw inspectionError;
        }
      }

      if (snapshotExists) {
        try {
          const snapshot = parseJournalFile(
            JSON.parse(readFileSync(path, "utf8")) as unknown,
            path,
          );
          const firstSegmentPath = join(segmentDirectory, segmentNames[0]);
          const firstSegment = parseJournalSegment(
            JSON.parse(readFileSync(firstSegmentPath, "utf8")) as unknown,
            firstSegmentPath,
          );
          if (
            snapshot.revision === undefined &&
            firstSegment.previousRevision > 0 &&
            snapshot.profile === firstSegment.profile &&
            identitiesMatch(snapshot.botIdentity, firstSegment.botIdentity)
          ) {
            writeJournalFile(
              path,
              serializeJournalFile({
                ...snapshot,
                revision: firstSegment.previousRevision,
              }),
              onPublicationBoundary,
            );
            const repaired = readCurrentStrict();
            notifyRecovery({
              kind: "repaired",
              path,
              revision: repaired.file.revision,
              reason: `Recovered a revisionless snapshot from segment revision ${firstSegment.revision}.`,
            });
            return repaired;
          }
        } catch (recoveryError) {
          if (recoveryError instanceof TelegramUpdateJournalError) {
            if (recoveryError.code !== "invalid") throw recoveryError;
          } else if (!(recoveryError instanceof SyntaxError)) {
            throw recoveryError;
          }
          // Only known schema/JSON corruption may fall through to reset.
        }
      }

      // Approved corruption policy: delete damaged evidence instead of quarantining it under recovery/.
      // Segments go first so a fresh revisionless snapshot can never replay them; a crash repeats the reset.
      const deletedPaths: string[] = [];
      const deleteDamaged = (target: string, label: string): void => {
        try {
          lstatSync(target);
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") return;
          throw createJournalError(
            "io",
            target,
            `could not inspect an unrecoverable ${label}`,
            statError,
          );
        }
        try {
          rmSync(target, { recursive: true, force: true });
        } catch (removeError) {
          throw createJournalError(
            "io",
            target,
            `could not delete an unrecoverable ${label}`,
            removeError,
          );
        }
        deletedPaths.push(target);
      };
      const reset = emptyFile();
      const lastSegmentName = segmentNames.at(-1)!;
      const lastSegmentRevision = Number(lastSegmentName.slice(0, 16));
      // A single torn terminal segment cannot supersede a proven discard. An unverified
      // predecessor, later suffix, or changed identity cannot earn this preservation path.
      const provedDiscards = validatedPrefix?.version === TELEGRAM_UPDATE_JOURNAL_VERSION &&
        Number.isSafeInteger(lastSegmentRevision) && lastSegmentRevision < Number.MAX_SAFE_INTEGER &&
        lastSegmentRevision === (validatedPrefix.revision ?? 0) + 1 &&
        error.cause instanceof SyntaxError && error.path === join(segmentDirectory, lastSegmentName)
        ? validatedPrefix.operatorDispositions?.filter(disposition =>
            "dispositionKind" in disposition && disposition.dispositionKind === "legacy-custody" && disposition.action === "discard" &&
            /^abandon-[a-f0-9]{64}$/u.test(disposition.failureId))
        : undefined;
      if (provedDiscards?.length) {
        // Seal the terminal evidence before removing its only durable predecessors.
        // Leave the invalid tail above the seal so the next writable reader can resume an interrupted removal.
        reset.revision = validatedPrefix?.revision;
        reset.operatorDispositions = provedDiscards;
      }
      const serialized = serializeJournalFile(reset);
      const serializedBytes = assertCapacity(reset, serialized);
      // The segment-first reset must also reject a known unusable layout before erasing history.
      if (provedDiscards?.length) writeJournalFile(path, serialized, onPublicationBoundary);
      else observeJournalPublicationDirectory(dirname(path));
      deleteDamaged(segmentDirectory, "journal segment history");
      // Keep the original segment-first reset when there is no terminal evidence to preserve.
      if (!provedDiscards?.length) {
        if (snapshotExists && !lstatSync(path).isFile()) deleteDamaged(path, "journal snapshot");
        writeJournalFile(path, serialized, onPublicationBoundary);
      }
      if (snapshotExists && !deletedPaths.includes(path))
        deletedPaths.push(path);
      notifyRecovery({
        kind: "reset",
        path,
        deletedPaths,
        reason: error.message,
      });
      return { file: reset, exists: true, serializedBytes };
    }
  };

  const acquireSource = (): JournalSourceAcquisition | undefined =>
    sourceAccess
      ? acquireTelegramUpdateJournalFamily(
          {
            ...sourceAccess,
            path,
            profile,
            botIdentity: expectedIdentity,
          },
          version,
        )
      : undefined;
  const {
    readAcquiredSource,
    runJournalTransaction,
    runMutationCore,
    withWriterAdmission,
    runMutation,
  } = createJournalMutationRuntime<TelegramUpdateJournalFile>({
    path,
    storage,
    sourceAccess,
    transactionMode,
    acquireSource,
    emptyFile,
    assertCapacity,
    readCurrent,
    withWriterAdmission: options.withWriterAdmission,
  });


  const runHandoffMutation: TelegramJournalRunMutation = (operation) => {
    if (!workspaceAdmission) return runMutation(operation);
    return withWriterAdmission(() => runWithTelegramWorkspaceAdmissions({
      ...handoffAdmission(workspaceAdmission), operation: () => runMutationCore(operation),
    }));
  };

  const removeCompleted = (
    updateIds: readonly number[],
    expectedSources?: readonly TelegramUpdateJournalEntryDigest[],
    exact = false,
    completionInput?: readonly TelegramUpdateJournalSourceCompletion[],
    isCurrent?: () => boolean,
  ): TelegramUpdateJournalRemoveResult =>
    runMutation((readCurrent) => {
      const assertCurrent = () => {
        if (isCurrent && !isCurrent())
          throw createJournalError(
            "conflict",
            path,
            "exact removal authority ended",
          );
      };
      assertCurrent();
      const current =
        exact && !sourceAccess ? readCurrentStrict(false) : readCurrent();
      if (completionInput !== undefined && !sourceAccess)
        throw createJournalError(
          "invalid",
          path,
          "source completion requires an exact source handle",
        );
      const completions =
        completionInput === undefined
          ? undefined
          : validateJournalSourceCompletions(completionInput, path, version);
      if (exact && expectedSources === undefined)
        throw createJournalError(
          "invalid",
          path,
          "received no exact completion sources",
        );
      const requestedIds = new Set<number>();
      for (const updateId of updateIds) {
        if (!isSafeNonNegativeInteger(updateId))
          throw createJournalError(
            "invalid",
            path,
            "received an invalid removal update id",
          );
        requestedIds.add(updateId);
      }
      if (expectedSources !== undefined) {
        if (!Array.isArray(expectedSources) || !expectedSources.length)
          throw createJournalError(
            "invalid",
            path,
            "received no exact completion sources",
          );
        const expectedIds = new Set<number>();
        for (const expected of expectedSources) {
          if (
            !isRecord(expected) ||
            Object.keys(expected).some(
              (key) => !["updateId", "sourceSha256"].includes(key),
            ) ||
            !isSafeNonNegativeInteger(expected.updateId) ||
            !requestedIds.has(expected.updateId) ||
            expectedIds.has(expected.updateId) ||
            typeof expected.sourceSha256 !== "string" ||
            !/^[a-f0-9]{64}$/u.test(expected.sourceSha256)
          ) {
            throw createJournalError(
              "invalid",
              path,
              "received an invalid exact completion source",
            );
          }
          expectedIds.add(expected.updateId);
          const entry = current.file.entries.find(
            (value) => value.updateId === expected.updateId,
          );
          if (
            !entry ||
            createTelegramUpdateJournalEntryDigest(entry).sourceSha256 !==
              expected.sourceSha256
          ) {
            throw createJournalError(
              "conflict",
              path,
              "exact completion source changed or disappeared",
            );
          }
        }
      }
      if (completions) {
        const guards = new Map(
          (expectedSources ?? []).map((source) => [
            source.updateId,
            source.sourceSha256,
          ]),
        );
        if (
          completions.some(
            (completion) =>
              guards.get(completion.updateId) !== completion.sourceSha256,
          )
        ) {
          throw createJournalError(
            "invalid",
            path,
            "source completion has no matching exact guard",
          );
        }
      }
      const requestedEntries = current.file.entries.filter((entry) =>
        requestedIds.has(entry.updateId),
      );
      const protectedEntry = requestedEntries.find(
        (entry) => entry.state === "failed" || entry.state === "queued",
      );
      if (protectedEntry)
        throw createJournalError(
          "conflict",
          path,
          protectedEntry.state === "failed"
            ? `cannot complete terminal update ${protectedEntry.updateId} without an operator disposition`
            : `cannot complete queued update ${protectedEntry.updateId} without its exact owner receipt`,
        );
      const removedUpdateIds = requestedEntries.map((entry) => entry.updateId);
      const sourceCompletions = completions
        ? [...(current.file.sourceCompletions ?? []), ...completions].sort(
            (a, b) => a.updateId - b.updateId,
          )
        : current.file.sourceCompletions;
      if (sourceCompletions?.length)
        validateJournalSourceCompletions(sourceCompletions, path, version);
      assertCurrent();
      const published = publishMutation(
        current,
        current.file.entries.filter(
          (entry) => !requestedIds.has(entry.updateId),
        ),
        removedUpdateIds.length > 0,
        current.file.operatorDispositions,
        current.file.acceptedThroughUpdateId,
        isCurrent
          ? (boundary, target) => {
              onPublicationBoundary?.(boundary, target);
              assertCurrent();
            }
          : onPublicationBoundary,
        sourceCompletions,
      );
      assertCurrent();
      return {
        removedUpdateIds,
        entryCount: published.file.entries.length,
        serializedBytes: published.serializedBytes,
        ...(completions
          ? {
              sourceCompletions: completions.map((completion) => ({
                ...completion,
              })),
            }
          : {}),
      };
    });
  const projectRead = (current: ReadTelegramUpdateJournalResult) => ({
    ...cloneFile(current.file),
    exists: current.exists,
    serializedBytes: current.serializedBytes,
  });
  const operations: TelegramJournalOperationContext = {
    path,
    profile,
    version,
    expectedIdentity,
    maxBytes,
    maxEntries,
    sourceAccess,
    queueRuntimeIdentity,
    getNowMs,
    getQueueProcessLiveness,
    onPublicationBoundary,
    runMutation,
    runMutationCore,
    readCurrentStrict,
    publishMutation,
  };
  const readProjected = <T>(project: (current: ReadTelegramUpdateJournalResult) => T): T => {
    // Atomic publication makes a repair-free read safe without serialization, so idle
    // status and polling cursor reads create no guards. Any read that needs reconciliation,
    // or races a compaction, falls back to the serialized path that owns repair.
    const attempt = (): ReadTelegramUpdateJournalResult | undefined => {
      try {
        const source = acquireSource();
        return source ? readAcquiredSource(source) : readCurrentStrict(false);
      } catch {
        return undefined;
      }
    };
    const current = withWriterAdmission(attempt);
    return current
      ? project(current)
      : runMutation((readCurrent) => project(readCurrent()));
  };
  function assertBootstrap(file: TelegramUpdateJournalFile, cursor: number | undefined) {
    if (file.acceptedThroughUpdateId !== cursor || file.entries.length || file.pollingBatch ||
        file.emptyProbeStop || file.sourceCompletions?.length || file.operatorDispositions?.length)
      throw createJournalError("conflict", path, "bootstrap requires unchanged empty custody");
  }
  function prepareAppend(poll: TelegramPollingAppend | undefined, ...[updates, requestedAcceptedThroughUpdateId, isCurrent, pollingBatch, reopen]:
    Parameters<TelegramUpdateJournalStore["appendBatch"]>) {
    if (pollingBatch) parsePollingBatch({ pollingBatch, acceptedThroughUpdateId: requestedAcceptedThroughUpdateId }, path);
    const assertAppendAuthority = () => {
      if (isCurrent !== undefined && isCurrent() !== true) {
        throw createJournalError("conflict", path, "append authority is no longer current");
      }
    };
    const { canonicalUpdates, normalizedUpdates } = normalizeJournalAppend(updates, path);
    // Config encloses legacy publication only. Neither journal guard may wait inside it.
    const mode = withPairedAdmission || withPairingAdmission || poll && "legacy" in poll ? "try" : undefined;
    const transactionalAppendWithEvidence = (preApprovalExcluded?: boolean) =>
      runJournalTransaction((readCurrent) => {
        // A refused append must not enter the recovery-capable read path.
        assertAppendAuthority();
        if (
          withPairingAdmission &&
          (typeof preApprovalExcluded !== "boolean" ||
            requestedAcceptedThroughUpdateId === undefined)
        ) {
          throw createJournalError(
            "pairing-evidence",
            path,
            "requires exclusion evidence and an admission cursor",
          );
        }
        if (
          requestedAcceptedThroughUpdateId !== undefined &&
          !isSafeNonNegativeInteger(requestedAcceptedThroughUpdateId)
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an invalid admission cursor",
          );
        }
        let current: ReadTelegramUpdateJournalResult;
        try {
          if (poll && "legacy" in poll && poll.unifiedReferences) {
            if (!withSourceSerialization?.assertRoot) throw createJournalError("conflict", path, "requires rooted cursor serialization");
            assertUnifiedCursorTransfer(path, profile, expectedIdentity, poll.unifiedReferences);
          }
          current = poll && !sourceAccess ? readCurrentStrict(false) : readCurrent();
          if (poll && "legacy" in poll) {
            if (current.file.acceptedThroughUpdateId !== undefined || !isDeepStrictEqual(current.file, poll.legacy))
              throw createJournalError("conflict", path, "legacy cursor source changed before admission");
          } else if (poll?.bootstrap) assertBootstrap(current.file, undefined);
          else if (poll && current.file.acceptedThroughUpdateId !== poll.expectedCursor)
            throw createJournalError("conflict", path, "polling cursor changed before admission");
        } catch (error) {
          // A retry through the ordinary cursor reader could repair or replace this evidence.
          if (poll && "preventRetry" in poll) poll.preventRetry();
          throw error;
        }
        if (reopen) {
          if (!isCurrent || (current.file.revision ?? 0) !== reopen.revision ||
              !isDeepStrictEqual(current.file.pollingBatch, reopen.previous) ||
              !permitsPollingCutover(current.file, pollingBatch, normalizedUpdates.map(update => update.update_id)) ||
              !Object.hasOwn(reopen, "offset") || reopen.offset !== undefined ||
              readLowCursorStopEvidence(
                getTelegramUpdateJournalLowCursorStopPath({ path, profileName: profile, botIdentity: expectedIdentity }),
                getTelegramUpdateJournalRoot(path), profile, expectedIdentity.tokenSha256))
            throw createJournalError("conflict", path, "polling cutover is not authorized");
        }
        const previousAcceptedThroughUpdateId = reopen ? undefined : current.file.acceptedThroughUpdateId;
        const { entriesById, addedUpdateIds, duplicateUpdateIds } = mergeJournalAppend(
          current.file, path, normalizedUpdates, previousAcceptedThroughUpdateId, getNowMs,
          withPairingAdmission ? preApprovalExcluded : undefined,
        );
        const batchLastUpdateId = normalizedUpdates.at(-1)?.update_id;
        if (
          requestedAcceptedThroughUpdateId !== undefined &&
          batchLastUpdateId !== undefined &&
          requestedAcceptedThroughUpdateId < batchLastUpdateId
        ) {
          throw createJournalError(
            "invalid",
            path,
            "received an admission cursor behind its batch",
          );
        }
        if (
          requestedAcceptedThroughUpdateId !== undefined &&
          previousAcceptedThroughUpdateId !== undefined &&
          requestedAcceptedThroughUpdateId < previousAcceptedThroughUpdateId
        ) {
          throw createJournalError(
            "conflict",
            path,
            "received a regressing admission cursor",
          );
        }
        const acceptedThroughUpdateId =
          requestedAcceptedThroughUpdateId ?? previousAcceptedThroughUpdateId;
        const contentChanged = addedUpdateIds.length > 0;
        // Duplicates still acknowledge admission to the caller.
        assertAppendAuthority();
        const published = publishMutation(
          current,
          contentChanged
            ? Array.from(entriesById.values()).sort(
                (left, right) => left.updateId - right.updateId,
              )
            : current.file.entries,
          contentChanged,
          current.file.operatorDispositions,
          acceptedThroughUpdateId,
          poll && "preventRetry" in poll ? (stage, target) => {
            if (stage === "after-write-before-rename") poll.preventRetry();
            onPublicationBoundary?.(stage, target);
          } : onPublicationBoundary,
          current.file.sourceCompletions,
          pollingBatch,
        );
        const result = {
          nonExcludedUpdateIds: normalizedUpdates.flatMap((update) => {
            const entry = entriesById.get(update.update_id);
            return entry && entry.preApprovalExcluded !== true
              ? [entry.updateId]
              : [];
          }),
          addedUpdateIds,
          duplicateUpdateIds,
          entryCount: published.file.entries.length,
          serializedBytes: published.serializedBytes,
        };
        return result;
      }, mode);
    // Sender admission is the outer config authority; journal serialization nests inside it.
    const serializedAppend = (preApprovalExcluded?: boolean) =>
      withSourceSerialization
        ? withSourceSerialization(() =>
            transactionalAppendWithEvidence(preApprovalExcluded),
            mode,
          )
        : transactionalAppendWithEvidence(preApprovalExcluded);
    const append = () => {
      if (withPairedAdmission) {
        const result = withPairedAdmission(normalizedUpdates, () =>
          serializedAppend(),
        );
        if (!result.admitted)
          throw createJournalError(
            "sender-denied",
            path,
            "refused paired-only sender admission",
          );
        return result.value;
      }
      if (withPairingAdmission)
        return withPairingAdmission(serializedAppend);
      return serializedAppend();
    };
    const admission = () => {
      if (!workspaceAdmission) return undefined;
      return telegramJournalAppendAdmission(workspaceAdmission, path, canonicalUpdates, requestedAcceptedThroughUpdateId);
    };
    return { append, admission, appendUnderSource: () => transactionalAppendWithEvidence() };
  }
  const { offer, accept, ...queueOperations } = createTelegramJournalQueueReceiptOperations(operations);
  const journal: TelegramUpdateJournalStore<TelegramUpdateJournalFile["version"]> = {
    read: () => readProjected(projectRead),
    readPollingCursor: () => readProjected(current => current.file.acceptedThroughUpdateId),
    readLowCursorStop() {
      const root = getTelegramUpdateJournalRoot(path);
      const guardPath = getTelegramUpdateJournalLowCursorStopPath({
        path,
        profileName: profile,
        botIdentity: expectedIdentity,
      });
      const readEvidence = () => {
        // Validate live source authority without entering journal staging or recovery.
        const source = acquireSource();
        return underNamespace(() => {
          source?.assertCurrent();
          return readLowCursorStopEvidence(guardPath, root, profile, expectedIdentity.tokenSha256);
        });
      };
      const readSerialized = () => withSourceSerialization
        ? withSourceSerialization(readEvidence)
        : readEvidence();
      return withWriterAdmission(readSerialized);
    },
    completeEmptyProbe: createEmptyProbeCompletion(operations),
    recordLowCursorStop(input) {
      return recordPollingStop(path, profile, expectedIdentity, input, commit =>
        runMutation(read => commit((sourceAccess ? read() : readCurrentStrict(false)).file.acceptedThroughUpdateId)));
    },
    appendBatch(...args) {
      const prepared = prepareAppend(undefined, ...args);
      return withWriterAdmission(() => {
        const input = prepared.admission();
        return input ? runWithTelegramWorkspaceAdmissions({ ...input, operation: prepared.append }) : prepared.append();
      });
    },
    removeCompleted(updateIds) {
      return removeCompleted(updateIds);
    },
    removeCompletedExact(updateIds, expectedSources, completions, isCurrent) {
      return removeCompleted(
        updateIds,
        expectedSources,
        true,
        completions,
        isCurrent,
      );
    },
    inspectSourceCompletion(expected) {
      return runMutation((readCurrent) => {
        if (!sourceAccess)
          throw createJournalError(
            "invalid",
            path,
            "source completion requires an exact source handle",
          );
        const completion = validateJournalSourceCompletion(expected, path);
        const current = readCurrent();
        return inspectJournalSourceCompletion(current.file, completion, path);
      });
    },
    ...queueOperations,
    offerQueuedHandoff: input => offer(input, runHandoffMutation),
    acceptQueuedHandoff: input => accept(input, runHandoffMutation),
    ...createTelegramJournalDispositionOperations(operations),
  };
  // A synchronous writer loan must never escape into an admission wait.
  if (workspaceAdmission && !options.withWriterAdmission) {
    const readCursorSource = () => {
      assertStorage();
      return readCurrentStrict(false).file;
    };
    const admittedHandoff = createAdmittedHandoff(path, workspaceAdmission, assertStorage, runMutationCore);
    journal.offerAdmitted = admittedHandoff(offer);
    journal.acceptAdmitted = admittedHandoff(accept);
    journal.readCursorSource = readCursorSource;
    if (withSourceSerialization?.assertRoot) journal.withUnifiedCursorRemoval = (references, remove) =>
      withSourceSerialization(() => {
        assertStorage();
        assertUnifiedCursorTransfer(path, profile, expectedIdentity, references);
        remove();
      }, "try");
    journal.assertBootstrap = cursor => assertBootstrap(readCursorSource(), cursor);
    const trySource = withSourceSerialization && rootedSourceAttempts.get(withSourceSerialization);
    journal.appendAdmitted = async (updates, isCurrent, assertActive, onReleaseError, polling, forwarded) => {
      assertStorage();
      if (polling && !("prepare" in polling) && updates.length)
        throw createJournalError("invalid", path, "cursor transfer cannot append history");
      const poll = polling && ("legacy" in polling
        ? { ...polling, legacy: structuredClone(polling.legacy) }
        : polling.bootstrap ? { ...polling } : { ...polling, evidence: structuredClone(polling.evidence) });
      const probe = poll && "prepare" in poll ? poll.cutover : undefined;
      const cutover = probe && { ...probe, previous: structuredClone(probe.previous) };
      const current = cutover ? () => isCurrent() && cutover.current() : isCurrent;
      const prepared = prepareAppend(poll, updates, poll?.cursor, current, poll?.evidence, cutover);
      const canWaitForSource = !withPairedAdmission && !withPairingAdmission &&
        (poll ? "prepare" in poll && !cutover : forwarded === true);
      await runWithTelegramWorkspaceAdmissionsAsync({
        ...prepared.admission()!,
        assertCurrent: assertActive,
        onReleaseError,
        async operation(assertLeasesCurrent) {
          assertStorage();
          if (poll && "legacy" in poll) {
            poll.withCursor(() => { prepared.append(); });
            return;
          }
          // Clearance observes Workspace and the journal namespace. Never recurse
          // into those guards from the State loan or the serialized family CAS.
          if (cutover && (!current() || cutover.clearanceRevision?.() !== cutover.revision))
            throw createJournalError("conflict", path, "polling cutover clearance changed");
          const prepareWorker = (result: TelegramUpdateJournalAppendResult) => {
            // Same synchronous turn as publication and mutex close, before any worker microtask.
            if (poll && "prepare" in poll && current()) poll.prepare(result);
          };
          if (!canWaitForSource || !trySource || !assertLeasesCurrent) {
            prepareWorker(prepared.append());
            return;
          }
          return runRootedSourcePhase(trySource, () => {
            assertActive();
            if (!current()) throw createJournalError("conflict", path, "append authority changed during source admission");
          }, waited => {
            if (waited) assertLeasesCurrent();
            return prepared.appendUnderSource();
          }, prepareWorker);
        },
      });
    };
  }
  if (isTelegramUpdateJournalLegacyFamilyVersion(version))
    journal.routingInputs = createTelegramJournalRoutingInputs(operations);
  // All reads validate the selected v1/v2 version before admitting entries.
  return journal as TelegramUpdateJournalStore;
}
