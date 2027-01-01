/**
 * Telegram singleton lock helpers
 * Zones: telegram ownership, filesystem, transport authority
 * Owns filesystem authority, atomic runtime-section publication and Telegram bridge ownership semantics
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  decodeTelegramSessionDirectoryName,
  isTelegramPollingJournalPath,
  isTelegramSessionPollingMutexName,
  TELEGRAM_FLAT_JOURNAL_NAME,
  resolveTelegramTempDir,
  resolveTelegramArtifactDirectory,
  resolveTelegramOwnersPath,
  resolveTelegramSessionPollingJournalPath,
  resolveTelegramUpdateJournalPathForProfile,
} from "./paths.ts";
import {
  createTelegramEventLoopLagMonitor,
  recordTelegramSyncBlock,
} from "./loop-lag.ts";
import { isProcessAlive, readTelegramTransportProcessWitness } from "./process-identity.ts";
import { TelegramFollowerRegistrationCancelledError, type TelegramAutomaticStartup, type TelegramFollowerRegistrationOptions, type TelegramFollowerRegistrationResult } from "./polling.ts";
import { isWireRecord as runtimeStateRecord } from "./wire.ts";
import { delayTelegramBusTransportRetry, TELEGRAM_BUS_REGISTRATION_RETRY } from "./bus-transport.ts";

export const TELEGRAM_LOCK_KEY = "default";
export const TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS = 8_000;
export const TELEGRAM_OWNERSHIP_CHECK_MS = 1_000;
export const TELEGRAM_OWNERSHIP_REFRESH_MS = 2_000;
/** Consecutive unverified ownership checks tolerated before standing down; a concurrent shared-state replacement must not stop an owned transport. */
export const TELEGRAM_OWNERSHIP_CHECK_FAILURE_TOLERANCE = 2;
const TELEGRAM_LOCK_WRITE_RETRY_ATTEMPTS = 5;
const TELEGRAM_LOCK_WRITE_RETRY_DELAY_MS = 25;
const TELEGRAM_LOCK_TRANSACTION_ATTEMPTS = 80;
const TELEGRAM_LOCK_TRANSACTION_RETRY_DELAY_MS = 25;
const TELEGRAM_LOCK_RUNTIME_GENERATION_KEY =
  "__piTelegramLockRuntimeGeneration__";

function allocateTelegramLockRuntimeGeneration(): number {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals[TELEGRAM_LOCK_RUNTIME_GENERATION_KEY];
  const previousGeneration =
    typeof previous === "number" && Number.isSafeInteger(previous)
      ? previous
      : 0;
  const generation = Math.max(Date.now(), previousGeneration + 1);
  globals[TELEGRAM_LOCK_RUNTIME_GENERATION_KEY] = generation;
  return generation;
}

function getOwnersPath(): string {
  return resolveTelegramOwnersPath();
}

/**
 * Resolve the extension-local owner slot for the active Telegram profile.
 * Default profile → default
 * Named profile → the validated profile name
 */
export function resolveTelegramLockKey(activeProfile?: string): string {
  return activeProfile || TELEGRAM_LOCK_KEY;
}

interface TelegramActiveProfileGetter {
  getActiveProfileName: () => string | undefined;
}

export function createTelegramLockKeyResolver(
  activeProfile: TelegramActiveProfileGetter,
): () => string {
  return function getTelegramLockKey() {
    return resolveTelegramLockKey(activeProfile.getActiveProfileName());
  };
}

/** Structural session view; Locks never imports the lifecycle owner. */
interface TelegramOwnedStateSessionPort<TContext extends TelegramLockContext> {
  get: () => TContext | undefined;
  getGeneration: () => number;
  isCurrent: (ctx: TContext, generation?: number) => boolean;
}

/**
 * Captures exact context, session generation and owned leader epoch before awaits.
 * Session replacement, release or re-election revokes the grant; a successor never renews it.
 */
export function createTelegramOwnedStateAuthorityCapture<
  TContext extends TelegramLockContext,
>(
  lock: Pick<TelegramLockRuntime<TContext>, "owns" | "getOwnedLeaderEpoch">,
  session: TelegramOwnedStateSessionPort<TContext>,
): () => (() => boolean) | undefined {
  return () => {
    const ctx = session.get(),
      generation = session.getGeneration();
    if (ctx === undefined || !session.isCurrent(ctx, generation))
      return undefined;
    const epoch = lock.getOwnedLeaderEpoch();
    if (epoch === undefined) return undefined;
    const current = (): boolean =>
      session.isCurrent(ctx, generation) &&
      lock.owns(ctx) &&
      lock.getOwnedLeaderEpoch() === epoch;
    return current() ? current : undefined;
  };
}

export interface TelegramLockEntry {
  pid: number;
  cwd?: string;
  instanceId?: string;
  heartbeatMs?: number;
  leaderEpoch?: number | string;
  runtimeGeneration?: number;
  busSocketPath?: string;
  busSecret?: string;
  /** Polling journal custody; inherited by every successor and kept after release. */
  journalPath?: string;
}

export interface TelegramLockContext {
  cwd: string;
}

export type TelegramLockState =
  | { kind: "inactive" }
  | { kind: "active-here"; lock: TelegramLockEntry }
  | { kind: "active-elsewhere"; lock: TelegramLockEntry }
  | { kind: "stale"; lock: TelegramLockEntry };

interface TelegramLockAcquireOptions {
  handoffOwner?: TelegramLockEntry;
  force?: boolean;
  expectedOwner?: TelegramLockEntry;
  election?: boolean;
  /** A registered operator explicitly chose this Pi, not a stale-owner observation. */
  operatorTransfer?: boolean;
  /** Automatic resume may replace only this absent/dead observation, never a quiet live PID. */
  automaticResume?: boolean;
  /** Bus-proven unresponsive owner: treated as stale only while it is still exactly the current owner. */
  unresponsiveOwner?: TelegramLockEntry;
}

type TelegramLockAcquireResult =
  | { ok: true; lock: TelegramLockEntry; replacedStale: boolean; replacedUnresponsive?: true }
  | { ok: false; lock: TelegramLockEntry };

export type TelegramOwnedStatePublicationResult<T> =
  { committed: false } | { committed: true; result: T };

export interface TelegramLockRuntime<TContext extends TelegramLockContext> {
  acquire: (
    ctx: TContext,
    options?: TelegramLockAcquireOptions,
  ) => TelegramLockAcquireResult;
  acquireForStart?: (
    ctx: TContext, options: TelegramLockAcquireOptions, isCurrent: () => boolean,
  ) => TelegramLockAcquireResult | undefined | Promise<TelegramLockAcquireResult | undefined>;
  release: () => TelegramLockState;
  captureRelease?: () => (isCurrent: () => boolean) => Promise<TelegramLockState>;
  getState: () => TelegramLockState;
  /** Read-only original foreign owner/profile/endpoint scope; never polling acquisition or takeover authority. */
  captureFollowerRegistrationScope: (owner: TelegramLockEntry, workerEndpoint?: string) => (afterDrain?: TelegramLockEntry) => boolean;
  /** Selected consolidated storage coordinates; undefined for the independent legacy owners file. */
  getStorageScope: () => { path: string; profile: string } | undefined;
  getStatusLabel: () => string;
  getOwnedLeaderEpoch: () => number | string | undefined;
  owns: (ctx?: TelegramLockContext) => boolean;
  /** Accept the exact endpoint just published by this owner's elected Worker for local section writes. */
  adoptOwnedEndpoint?: (endpoint: string) => boolean;
  /** Capture the exact delegated epoch before stop; usable only after the caller joins confirmed drain. */
  captureWorkerElectionRenewal?: () => ((
    ctx: TContext, owner: TelegramLockEntry, isCurrent: () => boolean,
  ) => TelegramLockEntry | undefined | Promise<TelegramLockEntry | undefined>) | undefined;
  commitIfOwned: (commit: () => void) => boolean;
  /** Holds the exact owner transaction for the operation's synchronous prefix, not a returned promise's lifetime. */
  withOwnedTransport: <T>(operation: () => T, mode?: "try") => T | undefined;
  /** Consolidated-store publication; domain reducers retain their own exact payload/CAS rules. */
  publishStateSectionIfOwned?: <T>(
    section: "workspace" | "runtime",
    mutate: TelegramRuntimeStateSectionReducer<T>,
    options: TelegramOwnedStatePublicationOptions,
  ) => TelegramOwnedStatePublicationResult<T>;
  refresh: (ctx?: TelegramLockContext) => boolean;
  /** The retained polling journal for this profile, with or without a transport owner. */
  getJournalPath: () => string | undefined;
}

interface TelegramLockRuntimeOptions {
  key?: string | (() => string | undefined);
  locksPath?: string;
  /** Consolidated version-2 state envelope; exclusive with `locksPath`. */
  statePath?: string;
  stateTransaction?: TelegramRuntimeStateTransaction;
  statePublication?: Pick<
    TelegramRuntimeStatePublicationOptions,
    "onPublicationBoundary" | "publishRename"
  >;
  /** Read-only ownership file of releases that used another directory; a live fresh owner there blocks acquisition. */
  legacyLocksPath?: string;
  /** Read-only veto only. This namespace shares no custody with the Worker. */
  preWorkerStatePath?: string;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
  readProcessWitness?: (pid: number) => string | undefined;
  instanceId?: string;
  busSocketPath?: string;
  busSecret?: string;
  getNowMs?: () => number;
  mintLeaderEpoch?: () => number | string;
  runtimeGeneration?: number;
  staleHeartbeatMs?: number;
  /** Production journal namespace; independent lock stores can carry opaque references. */
  journalRoot?: string;
  /** First leader without an inherited pointer names the polling journal it creates. */
  createJournalPath?: (ctx: TelegramLockContext) => string | undefined;
}

function requirePollingPath(path: string, root: string, profile?: string): string {
  if (!isTelegramPollingJournalPath(path, root, profile))
    throw new TelegramRuntimeStateError("invalid", "Invalid retained Telegram polling journal path.");
  return path;
}

/**
 * Leader polling journal: the path transport names, else the session that would host it on acquisition.
 * Without a session identity, the flat root `inbox` remains the compatibility fallback.
 */
export function createTelegramLeaderJournalPathResolver(deps: {
  getNamedJournalPath: () => string | undefined;
  getSessionId: () => string | undefined;
  getProfileName: () => string | undefined;
}) {
  // An existing flat root journal keeps its custody; new installations never create one.
  const createOwn = (
    profileName = deps.getProfileName(),
  ): string | undefined => {
    const root = resolveTelegramUpdateJournalPathForProfile(profileName);
    if (existsSync(root)) return root;
    const sessionId = deps.getSessionId();
    return sessionId === undefined
      ? undefined
      : resolveTelegramSessionPollingJournalPath(
          sessionId,
          undefined,
          profileName,
        );
  };
  return {
    createJournalPath: () => createOwn(),
    resolve(profileName = deps.getProfileName()): string {
      const named = deps.getNamedJournalPath();
      if (named !== undefined) return requirePollingPath(named, resolveTelegramTempDir(), profileName);
      return (
        createOwn(profileName) ??
        resolveTelegramUpdateJournalPathForProfile(profileName)
      );
    },
  };
}

/** A released key keeps only `{ journalPath }`: no owner, but the successor's polling custody. */
export function readTelegramLockJournalPath(
  value: unknown,
): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const path = (value as Record<string, unknown>).journalPath;
  return typeof path === "string" && path ? path : undefined;
}

export function readLocks(path = getOwnersPath()): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readLocksForTransaction(path: string): Record<string, unknown> {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: unknown })?.code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid Telegram owner store: ${path}`);
  }
  return value as Record<string, unknown>;
}

function isRetryableLockWriteError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/** Blocks the whole event loop for `ms`; every wait is reported so a stall can be attributed to its cause. */
function sleepSync(ms: number, label: string): void {
  const startedAtMs = Date.now();
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
  recordTelegramSyncBlock(label, Date.now() - startedAtMs);
}

interface TelegramRenameRetryOptions {
  rename?: typeof renameSync;
  attempts?: number;
  retryDelayMs?: number;
}

export type TelegramPrivateFileFailure = "capacity" | "unsafe" | "changed";

/** Typed private-file refusal; owners map the failure into their own error vocabulary. */
export class TelegramPrivateFileError extends Error {
  readonly failure: TelegramPrivateFileFailure;
  constructor(failure: TelegramPrivateFileFailure, message: string) {
    super(message);
    this.failure = failure;
    this.name = "TelegramPrivateFileError";
  }
}

/**
 * Read flags for private runtime files. Where the platform offers them, no-follow and non-blocking opens refuse a
 * swapped link or FIFO at open time. Windows has neither flag and no FIFOs in the file namespace; there the
 * lstat-before/fstat-after identity binding every strict reader performs is the guard, so a link swapped in after
 * inspection opens a different file and is refused as changed.
 */
export const TELEGRAM_STRICT_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** POSIX owner and permission bits; Windows has no uid, so its ACL-protected agent directory carries privacy. */
export function isTelegramOwnerPrivate(stat: {
  uid: bigint;
  mode: bigint;
}): boolean {
  const uid = process.getuid?.();
  return (
    uid === undefined ||
    (stat.uid === BigInt(uid) && (stat.mode & 0o077n) === 0n)
  );
}

/**
 * Read one owner-private, single-link, bounded regular file without following links. Absence returns undefined;
 * an inode or metadata change between inspection and open refuses as `changed`.
 */
export function readTelegramPrivateFile(
  path: string,
  maxBytes: number,
): string | undefined {
  let before;
  try {
    before = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    !isTelegramOwnerPrivate(before) ||
    before.nlink !== 1n ||
    before.size > BigInt(maxBytes)
  ) {
    throw new TelegramPrivateFileError(
      before.size > BigInt(maxBytes) ? "capacity" : "unsafe",
      "Telegram private file is not a bounded no-follow regular file.",
    );
  }
  const fd = openSync(path, TELEGRAM_STRICT_READ_FLAGS);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.uid !== before.uid ||
      opened.nlink !== 1n ||
      !isTelegramOwnerPrivate(opened) ||
      opened.size !== before.size ||
      opened.mtimeNs !== before.mtimeNs
    ) {
      throw new TelegramPrivateFileError(
        "changed",
        "Telegram private file changed during inspection.",
      );
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Atomically publish owner-private contents through a unique staging file; the rename consumes staging. */
export function publishTelegramPrivateFile(
  path: string,
  temporaryBasePath: string,
  contents: string,
  label: string,
  onBoundary?: (boundary: "after-write-before-rename" | "after-rename") => void,
): void {
  const temporaryPath = `${temporaryBasePath}.${process.pid}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(temporaryPath), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
    chmodSync(temporaryPath, 0o600);
    onBoundary?.("after-write-before-rename");
    if (!renameTelegramPathWithRetry(temporaryPath, path))
      throw new Error(`${label} staging file disappeared before publication.`);
    chmodSync(path, 0o600);
    onBoundary?.("after-rename");
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch {
      /* Atomic rename consumes the temporary path. */
    }
  }
}

/** Rename one Telegram runtime artifact with bounded Windows sharing retries. */
export function renameTelegramPathWithRetry(
  sourcePath: string,
  destinationPath: string,
  options: TelegramRenameRetryOptions = {},
): boolean {
  const rename = options.rename ?? renameSync;
  const attempts = Math.max(
    1,
    options.attempts ?? TELEGRAM_LOCK_WRITE_RETRY_ATTEMPTS,
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? TELEGRAM_LOCK_WRITE_RETRY_DELAY_MS,
  );
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      rename(sourcePath, destinationPath);
      return true;
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return false;
      if (!isRetryableLockWriteError(error) || attempt === attempts - 1) {
        throw error;
      }
      sleepSync(retryDelayMs * (attempt + 1), "rename-retry-wait");
    }
  }
  return false;
}

interface TelegramLockTransactionOwner {
  pid: number;
  acquiredAtMs: number;
  generation: string;
}

const TELEGRAM_TRANSACTION_OWNER_PATTERN = /^owner\.([A-Za-z0-9-]+)\.json$/u;
const TELEGRAM_TRANSACTION_OWNER_MAX_BYTES = 4_096;

/** No callback entered at this acquisition site. Never use an inner refusal to replay an outer operation. */
export class TelegramFileTransactionBusyError extends Error {}

/** A refusal of guard evidence, never permission to clear the guard or retry its protected operation. */
export class TelegramFileTransactionGuardError extends Error {
  readonly code = "guard-unverifiable";
  readonly resource: string;
  readonly reason: "invalid-layout" | "invalid-owner" | "unavailable-owner";
  readonly phase: "acquire" | "release";
  constructor(resource: string, reason: TelegramFileTransactionGuardError["reason"], options?: ErrorOptions & { phase?: "acquire" | "release" }) {
    const phase = options?.phase ?? "acquire";
    super(`Cannot verify Telegram lock transaction guard (${reason}) during ${phase}: ${resource}`, options);
    this.name = "TelegramFileTransactionGuardError";
    this.resource = resource;
    this.reason = reason;
    this.phase = phase;
  }
}

function isLockTransactionPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}

function getLockTransactionOwnerFile(generation: string): string {
  return `owner.${generation}.json`;
}

function getLockTransactionOwnerPath(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isDirectory()) {
    const entries = readdirSync(path);
    // Enumeration may hold the old directory while its owner renames/releases it and publishes a successor.
    const current = lstatSync(path, { bigint: true });
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino ||
      current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs) return undefined;
    if (
      entries.length === 1 &&
      (TELEGRAM_TRANSACTION_OWNER_PATTERN.test(entries[0]) ||
        TELEGRAM_TRANSACTION_RECLAIM_PATTERN.test(entries[0]))
    ) {
      return join(path, entries[0]);
    }
    throw new TelegramFileTransactionGuardError(path, "invalid-layout");
  }
  if (stat.isFile()) return path;
  throw new TelegramFileTransactionGuardError(path, "invalid-layout");
}

function readLockTransactionOwner(
  path: string,
): TelegramLockTransactionOwner | undefined {
  try {
    const ownerPath = getLockTransactionOwnerPath(path);
    if (ownerPath === undefined) return undefined;
    const source = readTelegramPrivateFile(ownerPath, TELEGRAM_TRANSACTION_OWNER_MAX_BYTES);
    if (source === undefined) return undefined;
    let value: unknown;
    try { value = JSON.parse(source); }
    catch (cause) { throw new TelegramFileTransactionGuardError(path, "invalid-owner", { cause }); }
    if (!runtimeStateRecord(value) || !isLockTransactionPid(value.pid) || typeof value.acquiredAtMs !== "number" ||
      !Number.isSafeInteger(value.acquiredAtMs) || value.acquiredAtMs < 0 ||
      typeof value.generation !== "string" || !/^[A-Za-z0-9-]+$/u.test(value.generation))
      throw new TelegramFileTransactionGuardError(path, "invalid-owner");
    const ownerMatch = TELEGRAM_TRANSACTION_OWNER_PATTERN.exec(basename(ownerPath));
    if (ownerMatch && ownerMatch[1] !== value.generation)
      throw new TelegramFileTransactionGuardError(path, "invalid-owner");
    const reclaim = TELEGRAM_TRANSACTION_RECLAIM_PATTERN.exec(basename(ownerPath));
    if (reclaim && (!isLockTransactionPid(Number(reclaim[1])) || String(Number(reclaim[1])) !== reclaim[1]))
      throw new TelegramFileTransactionGuardError(path, "invalid-owner");
    if (getLockTransactionOwnerPath(path) !== ownerPath) return undefined;
    return { pid: value.pid, acquiredAtMs: value.acquiredAtMs, generation: value.generation };
  } catch (cause) {
    if (cause instanceof TelegramFileTransactionGuardError) throw cause;
    // A competing release/reclaim can consume the observed path; it never grants this attempt ownership.
    if ((cause as { code?: unknown })?.code === "ENOENT" ||
      cause instanceof TelegramPrivateFileError && cause.failure === "changed") return undefined;
    const reason = cause instanceof TelegramPrivateFileError
      ? cause.failure === "capacity" ? "invalid-owner" : "invalid-layout" : "unavailable-owner";
    throw new TelegramFileTransactionGuardError(path, reason, { cause });
  }
}

function createLockTransactionContentionError(path: string): Error {
  return Object.assign(
    new Error(`Telegram lock transaction guard already exists: ${path}`),
    { code: "EEXIST" },
  );
}

function isLockTransactionContentionError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return (
    code === "EEXIST" ||
    code === "ENOTEMPTY" ||
    code === "ENOTDIR" ||
    code === "EISDIR" ||
    isRetryableLockWriteError(error)
  );
}

function removeLockTransactionGuard(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function createLockTransactionGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner {
  const owner: TelegramLockTransactionOwner = {
    pid: process.pid,
    acquiredAtMs: Date.now(),
    generation: randomUUID(),
  };
  const stagedPath = mkdtempSync(`${path}.staged.`);
  try {
    chmodSync(stagedPath, 0o700);
    writeFileSync(
      join(stagedPath, getLockTransactionOwnerFile(owner.generation)),
      `${JSON.stringify(owner)}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    if (existsSync(path)) throw createLockTransactionContentionError(path);
    (options.publishRename ?? renameSync)(stagedPath, path);
    return owner;
  } finally {
    try {
      removeLockTransactionGuard(stagedPath);
    } catch {
      /* best effort */
    }
  }
}

function releaseLockTransactionGuard(
  path: string,
  owner: TelegramLockTransactionOwner,
): void {
  let current: TelegramLockTransactionOwner | undefined;
  try { current = readLockTransactionOwner(path); }
  catch (cause) {
    if (cause instanceof TelegramFileTransactionGuardError)
      throw new TelegramFileTransactionGuardError(path, cause.reason, { phase: "release", cause: cause.cause ?? cause });
    throw cause;
  }
  if (!current) {
    if (!existsSync(path)) return;
    throw new TelegramFileTransactionGuardError(path, "unavailable-owner", { phase: "release" });
  }
  if (
    current.pid !== owner.pid ||
    current.generation !== owner.generation ||
    current.acquiredAtMs !== owner.acquiredAtMs
  ) {
    throw new Error(
      `Telegram lock transaction guard changed ownership: ${path}`,
    );
  }
  const releasedPath = `${path}.released.${randomUUID()}`;
  if (!renameTelegramPathWithRetry(path, releasedPath)) return;
  try {
    removeLockTransactionGuard(releasedPath);
  } catch {
    /* released debris cannot retain transaction authority */
  }
}

function isAbandonedLockTransaction(path: string): boolean {
  const owner = readLockTransactionOwner(path);
  return owner ? !isProcessAlive(owner.pid) : false;
}

const TELEGRAM_TRANSACTION_RECLAIM_PATTERN =
  /^owner\.reclaim\.(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/u;
const TELEGRAM_ACTIVE_TRANSACTION_RECLAIMS = Symbol.for(
  "@llblab/pi-telegram/active-transaction-reclaims",
);

type TelegramTransactionGlobal = typeof globalThis & {
  [TELEGRAM_ACTIVE_TRANSACTION_RECLAIMS]?: Set<string>;
};

/** Opportunistic housekeeping never waits on or reclaims an occupied transaction. */
export const TELEGRAM_TRY_FILE_TRANSACTION = Object.freeze({ attempts: 1, recoverAbandoned: false } as const);

export interface TelegramFileTransactionOptions {
  recoveryRename?: typeof renameSync;
  publishRename?: typeof renameSync;
  /** Observation leases may contend but must not acquire abandoned-owner recovery authority. */
  recoverAbandoned?: boolean;
  attempts?: number;
  retryDelayMs?: number;
}

function getActiveTransactionReclaims(): Set<string> {
  const root = globalThis as TelegramTransactionGlobal;
  return (root[TELEGRAM_ACTIVE_TRANSACTION_RECLAIMS] ??= new Set());
}

function reclaimAbandonedDirectoryGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return false;
  } catch {
    return false;
  }
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    // Another recovery candidate may remove the observed guard after lstat.
    return false;
  }
  if (entries.length !== 1) return false;
  const entry = entries[0];
  let observedPid: number;
  let observedReclaimGeneration: string | undefined;
  const owner = readLockTransactionOwner(path);
  if (!owner) return false;
  if (TELEGRAM_TRANSACTION_OWNER_PATTERN.test(entry)) {
    observedPid = owner.pid;
  } else {
    const match = TELEGRAM_TRANSACTION_RECLAIM_PATTERN.exec(entry);
    if (!match) return false;
    observedPid = Number(match[1]);
    if (!isLockTransactionPid(observedPid) || String(observedPid) !== match[1])
      throw new TelegramFileTransactionGuardError(path, "invalid-owner");
    observedReclaimGeneration = match[2];
  }
  const activeReclaims = getActiveTransactionReclaims();
  if (observedPid === process.pid && observedReclaimGeneration !== undefined) {
    if (activeReclaims.has(observedReclaimGeneration)) return false;
  } else if (isProcessAlive(observedPid)) {
    return false;
  }

  const renameRecovery = options.recoveryRename ?? renameSync;
  const sourcePath = join(path, entry);
  const reclaimGeneration = randomUUID();
  const reclaimPath = join(
    path,
    `owner.reclaim.${process.pid}.${reclaimGeneration}.json`,
  );
  try {
    // Claim inside the still-occupied guard before making its stable path free.
    renameRecovery(sourcePath, reclaimPath);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code === "ENOENT") return false;
    // macOS may report EINVAL instead of ENOENT when another process wins
    // the same source rename. Only classify it as contention once the
    // observed source is actually gone; preserve unrelated EINVAL failures.
    if (code === "EINVAL" && !existsSync(sourcePath)) return false;
    throw error;
  }

  const renameWithRetry = (fromPath: string, toPath: string): boolean =>
    renameTelegramPathWithRetry(fromPath, toPath, { rename: renameRecovery });

  activeReclaims.add(reclaimGeneration);
  const stalePath = `${path}.stale.${process.pid}.${randomUUID()}`;
  try {
    try {
      if (!renameWithRetry(path, stalePath)) return false;
    } catch (renameError) {
      try {
        if (!renameWithRetry(reclaimPath, sourcePath)) throw renameError;
      } catch (rollbackError) {
        throw new AggregateError(
          [renameError, rollbackError],
          `Failed to reclaim or restore Telegram lock transaction guard: ${path}`,
        );
      }
      throw renameError;
    }
  } finally {
    activeReclaims.delete(reclaimGeneration);
  }
  try {
    removeLockTransactionGuard(stalePath);
  } catch {
    /* stale debris cannot retain transaction authority */
  }
  return true;
}

function acquireRecoverableDirectoryGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner | undefined {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return createLockTransactionGuard(path, options);
    } catch (error) {
      if (!isLockTransactionContentionError(error)) throw error;
      if (!reclaimAbandonedDirectoryGuard(path, options)) return undefined;
    }
  }
  return undefined;
}

function removeAbandonedLegacyRecoveryGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): boolean {
  try {
    if (!lstatSync(path).isFile() || !isAbandonedLockTransaction(path))
      return false;
  } catch {
    return false;
  }
  const migrationGuardPath = `${path}.migration`;
  const migrationOwner = acquireRecoverableDirectoryGuard(
    migrationGuardPath,
    options,
  );
  if (!migrationOwner) return false;
  try {
    try {
      if (!lstatSync(path).isFile() || !isAbandonedLockTransaction(path))
        return false;
    } catch {
      return false;
    }
    const stalePath = `${path}.stale.${process.pid}.${randomUUID()}`;
    try {
      renameSync(path, stalePath);
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return false;
      throw error;
    }
    try {
      removeLockTransactionGuard(stalePath);
    } catch {
      /* stale debris cannot retain transaction authority */
    }
    return true;
  } finally {
    releaseLockTransactionGuard(migrationGuardPath, migrationOwner);
  }
}

function acquireLegacyRecoveryGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner | undefined {
  let owner = acquireRecoverableDirectoryGuard(path, options);
  if (owner) return owner;
  if (!removeAbandonedLegacyRecoveryGuard(path, options)) return undefined;
  owner = acquireRecoverableDirectoryGuard(path, options);
  return owner;
}

function createRecoveredLockTransactionGuard(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner | undefined {
  try {
    return createLockTransactionGuard(path, options);
  } catch (error) {
    if (isLockTransactionContentionError(error)) return undefined;
    throw error;
  }
}

function recoverAbandonedLockTransaction(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner | undefined {
  if (!isAbandonedLockTransaction(path)) return undefined;
  let isDirectory: boolean;
  try {
    isDirectory = lstatSync(path).isDirectory();
  } catch {
    return undefined;
  }
  if (isDirectory) {
    if (!reclaimAbandonedDirectoryGuard(path, options)) return undefined;
    const recoveredOwner = createRecoveredLockTransactionGuard(path, options);
    try {
      reclaimAbandonedDirectoryGuard(`${path}.recovery`, options);
      return recoveredOwner;
    } catch (error) {
      if (recoveredOwner) {
        try {
          releaseLockTransactionGuard(path, recoveredOwner);
        } catch {
          /* preserve the recovery cleanup failure */
        }
      }
      throw error;
    }
  }

  const recoveryGuardPath = `${path}.recovery`;
  const recoveryOwner = acquireLegacyRecoveryGuard(recoveryGuardPath, options);
  if (!recoveryOwner) return undefined;
  let recoveredOwner: TelegramLockTransactionOwner | undefined;
  try {
    if (!isAbandonedLockTransaction(path)) return undefined;
    const stalePath = `${path}.stale.${process.pid}.${randomUUID()}`;
    try {
      renameSync(path, stalePath);
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      removeLockTransactionGuard(stalePath);
    } catch {
      /* stale debris cannot retain transaction authority */
    }
    recoveredOwner = createRecoveredLockTransactionGuard(path, options);
    return recoveredOwner;
  } finally {
    try {
      releaseLockTransactionGuard(recoveryGuardPath, recoveryOwner);
    } catch (error) {
      if (recoveredOwner) {
        try {
          releaseLockTransactionGuard(path, recoveredOwner);
        } catch {
          /* preserve the recovery cleanup failure */
        }
      }
      throw error;
    }
  }
}

export function isTelegramOwnerControlled(stat: { uid: bigint; mode: bigint }): boolean {
  const uid = process.getuid?.();
  return uid === undefined || (stat.uid === BigInt(uid) && (stat.mode & 0o022n) === 0n);
}

/** Metadata only. Closing even a read-only ordinary descriptor can drop another thread's POSIX locks. */
function inspectSqliteMutex(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1n || !isTelegramOwnerControlled(file)))
    throw new TelegramPrivateFileError("unsafe", "Telegram mutex requires a single owner-controlled file.");
  return file;
}

let sqliteTransactionDepth = 0;

/**
 * One non-waiting attempt on a dedicated, stable mutex file. Only the synchronous prefix is protected.
 * Every entrant uses the resource's same path while it is live. Only a higher-level lifetime
 * barrier that excludes all opens through close can retire a mutex; never unlink for contention.
 */
export function tryTelegramSqliteTransaction<T>(
  path: string,
  operation: () => T,
): { acquired: false } | { acquired: true; result: T } {
  if (!isAbsolute(path) || resolve(path) !== path || !path.endsWith(".mutex.sqlite"))
    throw new Error("Telegram mutex requires an absolute dedicated path.");
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = lstatSync(directory, { bigint: true });
  if (!parent.isDirectory() || !isTelegramOwnerControlled(parent))
    throw new TelegramPrivateFileError("unsafe", "Telegram mutex requires an owner-controlled directory.");
  const before = inspectSqliteMutex(path);
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("Telegram mutex requires node:sqlite.");
  const db = new sqlite.DatabaseSync(path);
  try {
    try {
      db.exec("PRAGMA busy_timeout = 0");
      // These databases contain no application data. Keep rollback bookkeeping off disk
      // without changing the file-backed exclusive transaction or SQLite's defensive mode.
      if (db.prepare("PRAGMA journal_mode = MEMORY").get()?.journal_mode !== "memory")
        throw new Error("Telegram mutex requires SQLite memory journal mode.");
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      // Only SQLITE_BUSY before callback entry permits retry. A callback can itself throw SQLITE_BUSY.
      if ((error as { errcode?: number }).errcode === 5) return { acquired: false };
      throw error;
    }
    const held = inspectSqliteMutex(path);
    if (!held || before && (before.dev !== held.dev || before.ino !== held.ino))
      throw new TelegramPrivateFileError("changed", "Telegram mutex changed during acquisition.");
    if (!isTelegramOwnerPrivate(held)) chmodSync(path, 0o600);
    const started = Date.now();
    sqliteTransactionDepth++;
    try {
      return { acquired: true, result: operation() };
    } finally {
      sqliteTransactionDepth--;
      recordTelegramSyncBlock("transaction-held", Date.now() - started);
    }
  } finally {
    // No application tables or writes. Closing rolls back and releases the exclusive transaction.
    db.close();
  }
}

/** Retry only before entry. Nested callers may not defer a mutation past their enclosing transaction. */
export async function withTelegramSqliteTransaction<T>(
  path: string,
  operation: () => T,
  timeoutMs = 2_000,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_000)
    throw new RangeError("Invalid Telegram mutex acquisition budget.");
  const deadline = performance.now() + timeoutMs;
  do {
    const attempt = tryTelegramSqliteTransaction(path, operation);
    if (attempt.acquired) return attempt.result;
    const remaining = deadline - performance.now();
    if (sqliteTransactionDepth || remaining <= 0) break;
    await delay(Math.min(remaining, 5));
  } while (performance.now() < deadline);
  throw new Error("Telegram mutex acquisition busy.");
}

/** One lazy physical layout per composition. Session authority remains with the caller across the await. */
export function createTelegramRuntimeStorageGate(getRoot: () => string) {
  const root = getRoot();
  let pending: Promise<void> | undefined;
  let ready = false, lost = false;
  const current = () => {
    if (!lost) {
      try { lost = getRoot() !== root; } catch { lost = true; }
    }
    return !lost;
  };
  const isReady = () => current() && ready;
  const assertCurrent = () => {
    if (!current()) throw new Error("Telegram runtime storage root changed.");
  };
  const statePath = join(root, "runtime", "state.json");
  const assertReady = (path = statePath) => {
    if (!isReady()) throw new Error("Telegram runtime storage is not ready.");
    if (path !== statePath) throw new Error("Telegram runtime storage path changed.");
  };
  const stateTransaction = Object.assign(<T>(path: string, operation: () => T, options?: TelegramRuntimeStateTransactionOptions) => {
    assertReady(path);
    return withTelegramRuntimeStateTransaction(path, () => {
      assertReady(path);
      return operation();
    }, options);
  }, { assertReady });
  return {
    isReady,
    assertReady,
    stateTransaction,
    prepare() {
      // Only a new explicit start retries a failed attempt. Never publish late readiness for another root.
      return pending ??= Promise.resolve().then(async () => {
        assertCurrent();
        if (ready) return;
        await relocateTelegramRuntimeFiles(root, undefined, assertCurrent);
        assertCurrent();
        assertTelegramStartupContinuity(root, statePath);
        ready = true;
      }).finally(() => { pending = undefined; });
    },
  };
}

/** Before diagnostics can recreate absent State, distinguish a new root from lost session custody. */
function assertTelegramStartupContinuity(root: string, statePath: string): void {
  const present = () => lstatSync(statePath, { throwIfNoEntry: false }) !== undefined;
  if (present()) return;
  const refuse = () => {
    // A concurrent fresh leader publishes State before creating its polling inbox.
    if (!present()) throw new Error("Missing Telegram State: polling continuity is unresolved.");
  };
  const entries = readdirSync(root, { withFileTypes: true });
  const snapshots = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  for (const entry of entries) {
    if (/^inbox\./iu.test(entry.name)) {
      const match = TELEGRAM_FLAT_JOURNAL_NAME.exec(entry.name);
      if (!match || match[2] === "default") return refuse();
      const suffix = match[3];
      if (suffix ? !entry.isDirectory() || !snapshots.has(entry.name.slice(0, -suffix.length)) : !entry.isFile())
        return refuse();
    }
    if (entry.name.toLowerCase() !== "sessions") continue;
    if (entry.name !== "sessions" || !entry.isDirectory()) return refuse();
    const sessions = join(root, entry.name);
    for (const session of readdirSync(sessions, { withFileTypes: true })) {
      if (!session.isDirectory() || decodeTelegramSessionDirectoryName(session.name) === undefined)
        return refuse();
      if (readdirSync(join(sessions, session.name)).some(name => /^inbox\./iu.test(name) && !isTelegramSessionPollingMutexName(name)))
        return refuse();
    }
  }
}

/** Coordinated upgrade only. A successful move says nothing about election or missing polling custody. */
export async function relocateTelegramRuntimeFiles(
  root: string,
  onBoundary?: (phase: "planned" | "linked" | "moved") => void,
  assertCurrent?: () => void,
): Promise<"absent" | "current" | "relocated"> {
  const runtime = join(root, "runtime");
  const previous = join(root, "logs");
  const intent = join(runtime, "relocation.json");
  const inspect = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const refuse = (): never => { throw new Error("Unresolved Telegram runtime relocation."); };
  if (!isAbsolute(root) || resolve(root) !== root) refuse();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // Older roots may be readable by others (0755), but only the owner may change their namespace.
  const identify = (path: string) => {
    const stat = inspect(path);
    if (!stat && path === previous) return null;
    if (!stat || !stat.isDirectory() || realpathSync(path) !== path || !isTelegramOwnerControlled(stat)) return refuse();
    return `${stat.dev}:${stat.ino}`;
  };
  const rootId = identify(root);
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const runtimeId = identify(runtime), previousId = identify(previous);
  const device = inspect(runtime)!.dev;
  const assertDirectories = () => {
    assertCurrent?.();
    if (identify(root) !== rootId || identify(runtime) !== runtimeId || identify(previous) !== previousId) refuse();
  };
  const pairs = ["logs._prev.jsonl", "logs.jsonl", "state.json"].map((name, i) =>
    [join(i === 0 ? previous : root, name), join(runtime, name)] as const);
  return withTelegramSqliteTransaction(join(runtime, "relocation.mutex.sqlite"), () => {
    const observe = (resuming: boolean) => {
      assertDirectories();
      const files = pairs.map(([from, to]) => [inspect(from), inspect(to)] as const);
      for (const pair of files) for (const file of pair) {
        if (file && (!file.isFile() || !isTelegramOwnerPrivate(file) || file.dev !== device ||
            file.nlink !== (pair[0] && pair[1] ? 2n : 1n))) refuse();
      }
      if (!files.some(([source]) => source) && !resuming) return { files };
      // A linked pair is the only permitted intermediate step. Never overwrite an existing destination.
      let pending = false;
      const plan = files.map(([source, target], index) => {
        if (!source && !target) return null;
        if (target && (!resuming || pending || (source && source.ino !== target.ino))) refuse();
        if (source) pending = true;
        const file = (source ?? target)!;
        const fd = openSync(pairs[index]![source ? 0 : 1], TELEGRAM_STRICT_READ_FLAGS);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (opened.ino !== file.ino || opened.dev !== file.dev || !isTelegramOwnerPrivate(opened) ||
              opened.nlink !== file.nlink || opened.size !== file.size || opened.mtimeNs !== file.mtimeNs) refuse();
          const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(65536);
          let count: number;
          while ((count = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
          return [String(file.ino), String(file.size), String(file.mtimeNs), hash.digest("hex")];
        } finally { closeSync(fd); }
      });
      if (!plan.some(Boolean)) refuse();
      const encoded = JSON.stringify({ version: 1, rootId, runtimeId, previousId, plan });
      return { files, encoded };
    };
    assertDirectories();
    const saved = readTelegramPrivateFile(intent, 4096);
    const { files, encoded } = observe(saved !== undefined);
    if (!encoded) return files.some(([, target]) => target) ? "current" : "absent";
    if (saved === undefined) {
      publishTelegramPrivateFile(intent, intent, encoded, "Telegram relocation");
      onBoundary?.("planned");
    } else if (saved !== encoded) refuse();
    for (const [index, [from, to]] of pairs.entries()) {
      const [source, target] = files[index]!;
      if (!source) continue;
      assertDirectories();
      if (!target) {
        const live = inspect(from);
        if (live?.ino !== source.ino || live.dev !== source.dev || live.ctimeNs !== source.ctimeNs ||
            live.nlink !== 1n || !isTelegramOwnerPrivate(live)) refuse();
        linkSync(from, to);
        onBoundary?.("linked");
        assertDirectories();
      }
      for (const path of [from, to]) {
        const file = inspect(path);
        if (file?.ino !== source.ino || file.dev !== source.dev || !isTelegramOwnerPrivate(file) || file.nlink !== 2n ||
            file.mtimeNs !== source.mtimeNs || file.size !== source.size) refuse();
      }
      unlinkSync(from);
      onBoundary?.("moved");
    }
    const final = observe(true);
    if (final.files.some(([source]) => source) || final.encoded !== encoded ||
        readTelegramPrivateFile(intent, 4096) !== encoded) refuse();
    assertDirectories();
    unlinkSync(intent);
    return "relocated";
  });
}

function acquireLockTransaction(
  path: string,
  options: TelegramFileTransactionOptions = {},
): TelegramLockTransactionOwner {
  const attempts = Math.max(
    1,
    options.attempts ?? TELEGRAM_LOCK_TRANSACTION_ATTEMPTS,
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? TELEGRAM_LOCK_TRANSACTION_RETRY_DELAY_MS,
  );
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return createLockTransactionGuard(path, options);
    } catch (error) {
      if (!isLockTransactionContentionError(error)) throw error;
      if (options.recoverAbandoned === false) readLockTransactionOwner(path);
      else {
        const recoveredOwner = recoverAbandonedLockTransaction(path, options);
        if (recoveredOwner !== undefined) return recoveredOwner;
      }
      if (attempt === attempts - 1) {
        throw new TelegramFileTransactionBusyError(
          `Timed out acquiring Telegram lock transaction: ${path}`,
        );
      }
      sleepSync(retryDelayMs, "transaction-lock-wait");
    }
  }
  throw new Error(`Failed to acquire Telegram lock transaction: ${path}`);
}

export function withTelegramFileTransaction<T>(
  transactionPath: string,
  operation: () => T,
  options: TelegramFileTransactionOptions = {},
): T {
  const owner = acquireLockTransaction(transactionPath, options);
  const heldAtMs = Date.now();
  try {
    return operation();
  } finally {
    releaseLockTransactionGuard(transactionPath, owner);
    recordTelegramSyncBlock("transaction-held", Date.now() - heldAtMs);
  }
}

type TelegramRuntimeStateTransactionOptions = Pick<TelegramFileTransactionOptions, "recoverAbandoned" | "attempts">;
export interface TelegramRuntimeStateTransaction {
  <T>(path: string, operation: () => T, options?: TelegramRuntimeStateTransactionOptions): T;
  /** Reads, including cache hits, must cross the same storage boundary as writers. */
  assertReady?: (path: string) => void;
}

// Only a live loan issued by the owner's exact transaction port can substitute for reacquisition.
const stateLoanIssuers = new WeakMap<TelegramRuntimeStateTransaction, TelegramRuntimeStateTransaction>();

// Yield only before entry. A callback or guard-release error can never authorize replay.
export function runTelegramRuntimeStatePhase(
  transact: TelegramRuntimeStateTransaction,
  path: string,
  operation: (loan: TelegramRuntimeStateTransaction, sourceUnavailable: () => void) => void,
  shouldEnter: () => boolean,
  options?: Pick<TelegramRuntimeStateTransactionOptions, "recoverAbandoned">,
): void | Promise<void> {
  const deadline = performance.now() + 2000;
  function attempt(): void | Promise<void> {
    if (!shouldEnter()) return;
    let entered = false, sourceBusy = false;
    try {
      transact(path, () => {
        entered = true;
        if (!shouldEnter()) return;
        let live = true;
        const assertReady = (actual: string) => {
          if (!live || actual !== path)
            throw new TelegramRuntimeStateError("authority-changed", "Telegram State transaction loan expired.");
          transact.assertReady?.(actual);
        };
        const loan = Object.assign(<T>(actual: string, commit: () => T) => {
          assertReady(actual);
          return commit();
        }, { assertReady });
        stateLoanIssuers.set(loan, transact);
        try { operation(loan, () => { sourceBusy = true; }); } finally { live = false; stateLoanIssuers.delete(loan); }
      }, { ...options, attempts: 1 });
      // Only a refused nested acquisition may defer entry. All outer guards must have closed normally.
      if (sourceBusy) return wait(new TelegramFileTransactionBusyError("Telegram journal source unavailable."));
    } catch (error) {
      if (entered || !(error instanceof TelegramFileTransactionBusyError)) throw error;
      return wait(error);
    }
  }
  function wait(error: TelegramFileTransactionBusyError) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw error;
    return delay(Math.min(5, remaining)).then(() => {
      if (performance.now() >= deadline) throw error;
      return attempt();
    });
  }
  return attempt();
}

const SYNCHRONOUS_SQLITE_BUDGET_MS = 40;

function waitForSynchronousSqliteEntry(deadline: number): boolean {
  const remaining = deadline - performance.now();
  if (sqliteTransactionDepth || remaining <= 0) return false;
  sleepSync(Math.min(5, remaining), "transaction-lock-wait");
  return performance.now() < deadline;
}

/** One synchronous overlap allowance shared by the observations of a single command.
 * Never yield into another Pi turn between semantic effects or retry an entered callback. */
export class TelegramCommandStateWindow {
  #deadline?: number;

  observe<T>(transact: TelegramRuntimeStateTransaction, path: string, operation: () => T): T {
    for (;;) {
      let entered = false;
      try {
        return transact(path, () => {
          entered = true;
          return operation();
        }, TELEGRAM_TRY_FILE_TRANSACTION);
      } catch (error) {
        if (entered || !(error instanceof TelegramFileTransactionBusyError)) throw error;
        this.#deadline ??= performance.now() + SYNCHRONOUS_SQLITE_BUDGET_MS;
        if (!waitForSynchronousSqliteEntry(this.#deadline)) throw error;
      }
    }
  }
}

/** Synchronous callers can absorb ordinary overlap, but never wait under another mutex. */
export function withTelegramSynchronousSqliteTransaction<T>(
  mutex: string, operation: () => T, contention: string,
  options?: { mode?: "try"; budgetMs?: number; beforeAttempt?: () => void },
): T {
  const deadline = performance.now() + (options?.budgetMs ?? SYNCHRONOUS_SQLITE_BUDGET_MS);
  for (;;) {
    options?.beforeAttempt?.();
    const attempt = tryTelegramSqliteTransaction(mutex, operation);
    if (attempt.acquired) return attempt.result;
    if (options?.mode === "try" || !waitForSynchronousSqliteEntry(deadline)) break;
  }
  throw new TelegramFileTransactionBusyError(contention);
}

export const withTelegramRuntimeStateTransaction: TelegramRuntimeStateTransaction = (path, operation, options) => {
  requireRuntimeStatePath(path);
  const mutex = join(resolveTelegramArtifactDirectory(path), `${basename(path)}.mutex.sqlite`);
  return withTelegramSynchronousSqliteTransaction(mutex, operation,
    "Telegram State SQLite mutex is busy.", { mode: options?.attempts === 1 ? "try" : undefined });
};


export type TelegramRuntimeStateSection =
  "transport" | "workspace" | "admission" | "runtime";
type TelegramRuntimeStateProfile = Partial<
  Record<TelegramRuntimeStateSection, unknown>
>;
interface TelegramRuntimeStateFile {
  version: 2;
  profiles: Record<string, TelegramRuntimeStateProfile>;
}
type TelegramRuntimeStateReadCondition =
  | "initial-unlinked"
  | "initial-replaced"
  | "device-mismatch"
  | "inode-mismatch"
  | "opened-links"
  | "opened-type"
  | "opened-mode"
  | "post-read-device-mismatch"
  | "post-read-inode-mismatch"
  | "post-read-size-mismatch"
  | "post-read-mtime-mismatch"
  | "post-read-ctime-mismatch";
export class TelegramRuntimeStateError extends Error {
  readonly code: "invalid" | "authority-changed" | "publication-unknown";
  readonly readCondition: TelegramRuntimeStateReadCondition | undefined;
  readonly observedReplacement: boolean;
  constructor(
    code: TelegramRuntimeStateError["code"],
    message: string,
    options?: ErrorOptions & { readCondition?: TelegramRuntimeStateReadCondition; detachedReplacement?: boolean },
  ) {
    super(message, options);
    this.name = "TelegramRuntimeStateError";
    this.code = code;
    this.readCondition = options?.readCondition;
    this.observedReplacement = this.readCondition === "initial-replaced" || this.readCondition === "inode-mismatch" ||
      this.readCondition === "post-read-inode-mismatch" ||
      (this.readCondition === "opened-links" && options?.detachedReplacement === true);
  }
}
const TELEGRAM_RUNTIME_STATE_SECTIONS: readonly TelegramRuntimeStateSection[] =
  ["transport", "workspace", "admission", "runtime"];
const TELEGRAM_ACTIVE_STATE_TRANSACTIONS = Symbol.for(
  "@llblab/pi-telegram/active-state-transactions",
);
type TelegramStateGlobal = typeof globalThis & {
  [TELEGRAM_ACTIVE_STATE_TRANSACTIONS]?: Set<string>;
};
function requireRuntimeStatePath(path: string): void {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path)
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram runtime state path must be canonical and absolute.",
    );
}
function requireRuntimeStateProfile(profile: string): void {
  if (
    typeof profile !== "string" ||
    !profile.length ||
    profile.length > 512 ||
    /[\x00-\x1f]/u.test(profile)
  )
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram runtime state profile is invalid.",
    );
}
// A rename can drop the last link before either lstat or fstat returns. Never read the
// detached descriptor or use a link-count change alone to justify another observation.
function replacedDetachedState(path: string, stat: import("node:fs").Stats): boolean {
  const next = lstatSync(path, { bigint: true });
  return next.isFile() && next.nlink === 1n && isTelegramOwnerPrivate(next) &&
    Number(next.uid) === stat.uid && Number(next.dev) === stat.dev && Number(next.ino) !== stat.ino;
}

/** Private single-link regular file read with identity continuity; initial absence only is positive. */
function readTelegramRuntimeSource(path: string): string | undefined {
  requireRuntimeStatePath(path);
  let source: string;
  let observed = false;
  try {
    const stat = lstatSync(path);
    observed = true;
    const privateFile = stat.isFile() && (process.platform === "win32" || (stat.mode & 0o077) === 0);
    if (privateFile && stat.nlink === 0) {
      throw new TelegramRuntimeStateError("invalid", "Telegram runtime state changed during observation.", {
        readCondition: replacedDetachedState(path, stat) ? "initial-replaced" : "initial-unlinked",
      });
    }
    if (!privateFile || stat.nlink !== 1)
      throw new TelegramRuntimeStateError(
        "invalid",
        "Telegram runtime state must be a private regular file.",
      );
    const fd = openSync(path, "r");
    try {
      const opened = fstatSync(fd);
      const readCondition: TelegramRuntimeStateReadCondition | undefined =
        opened.dev !== stat.dev ? "device-mismatch" :
        opened.ino !== stat.ino ? "inode-mismatch" :
        opened.nlink !== 1 ? "opened-links" :
        !opened.isFile() ? "opened-type" :
        process.platform !== "win32" && (opened.mode & 0o077) !== 0 ? "opened-mode" : undefined;
      if (readCondition) {
        let detachedReplacement = false;
        if (readCondition === "opened-links" && opened.nlink === 0) {
          try { detachedReplacement = replacedDetachedState(path, stat); }
          catch { /* Missing evidence cannot displace the original descriptor refusal. */ }
        }
        throw new TelegramRuntimeStateError(
          "invalid",
          "Telegram runtime state identity changed before reading.",
          { readCondition, detachedReplacement },
        );
      }
      source = readFileSync(fd).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const after = lstatSync(path);
    const readCondition: TelegramRuntimeStateReadCondition | undefined =
      after.dev !== stat.dev ? "post-read-device-mismatch" :
      after.ino !== stat.ino ? "post-read-inode-mismatch" :
      after.size !== stat.size ? "post-read-size-mismatch" :
      after.mtimeMs !== stat.mtimeMs ? "post-read-mtime-mismatch" :
      after.ctimeMs !== stat.ctimeMs ? "post-read-ctime-mismatch" : undefined;
    if (readCondition)
      throw new TelegramRuntimeStateError(
        "invalid",
        "Telegram runtime state changed during observation.",
        { readCondition },
      );
  } catch (error) {
    if (!observed && (error as { code?: unknown }).code === "ENOENT")
      return undefined;
    throw error;
  }
  return source;
}

/** Strict, observational envelope read; section owners validate their own payloads. Legacy state is never adopted here. */
export function readTelegramRuntimeState(
  path: string,
  observeDecoded?: (value: unknown) => void,
): TelegramRuntimeStateFile {
  const observed = readTelegramRuntimeSource(path);
  if (observed === undefined) return { version: 2, profiles: {} };
  let value: unknown;
  try {
    value = JSON.parse(observed);
  } catch (error) {
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram runtime state is unreadable.",
      { cause: error },
    );
  }
  observeDecoded?.(value);
  if (
    !runtimeStateRecord(value) ||
    value.version !== 2 ||
    !runtimeStateRecord(value.profiles) ||
    Object.keys(value).some((key) => key !== "version" && key !== "profiles")
  )
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram runtime state envelope is unsupported or malformed.",
    );
  for (const [profile, sections] of Object.entries(value.profiles)) {
    requireRuntimeStateProfile(profile);
    if (
      !runtimeStateRecord(sections) ||
      Object.keys(sections).some(
        (key) =>
          !TELEGRAM_RUNTIME_STATE_SECTIONS.includes(
            key as TelegramRuntimeStateSection,
          ),
      )
    )
      throw new TelegramRuntimeStateError(
        "invalid",
        "Telegram runtime state sections are malformed.",
      );
  }
  return value as unknown as TelegramRuntimeStateFile;
}

interface TelegramRuntimeStateFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mode: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/**
 * Reliable private regular-file identity for bounded read reuse. Missing, linked, non-private, non-regular or
 * unreadable files yield no identity, so callers skip reuse for weak evidence.
 */
function observeTelegramRuntimeStateFileIdentity(
  path: string,
): TelegramRuntimeStateFileIdentity | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1n ||
      (process.platform !== "win32" && (stat.mode & 0o077n) !== 0n)
    )
      return undefined;
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mode: stat.mode,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    return undefined;
  }
}

function hasSameTelegramRuntimeStateFileIdentity(
  left: TelegramRuntimeStateFileIdentity,
  right: TelegramRuntimeStateFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/**
 * One private reuse slot for a validated read-only runtime-state projection, keyed by exact path and scope.
 * Reuse requires a strict stable source identity before and after the read; errors and unreliable identities
 * explicitly clear the slot. Each factory instance owns its slot; no state is shared across instances.
 */
export function createTelegramRuntimeStateReadCache<T>(
  read: (path: string) => T,
): (path: string, scope: string) => T {
  let cached:
    | {
        path: string;
        scope: string;
        identity: TelegramRuntimeStateFileIdentity;
        value: T;
      }
    | undefined;
  return (path, scope) => {
    const before = observeTelegramRuntimeStateFileIdentity(path);
    if (
      cached &&
      cached.path === path &&
      cached.scope === scope &&
      before !== undefined &&
      hasSameTelegramRuntimeStateFileIdentity(before, cached.identity)
    )
      return cached.value;
    cached = undefined;
    try {
      const value = read(path);
      const after = observeTelegramRuntimeStateFileIdentity(path);
      if (
        before !== undefined &&
        after !== undefined &&
        hasSameTelegramRuntimeStateFileIdentity(before, after)
      )
        cached = { path, scope, identity: after, value };
      return value;
    } catch (error) {
      cached = undefined;
      throw error;
    }
  };
}

function serializeTelegramRuntimeState(file: TelegramRuntimeStateFile): string {
  return `${JSON.stringify(file)}\n`;
}

/** Connection preparation may wait for State, but never repeats validation or reset after entry. */
export function prepareTelegramRuntimeState(
  path: string,
  validateProfile: Parameters<typeof resetDamagedTelegramRuntimeState>[1],
  assertCurrent: () => void,
  transact: TelegramRuntimeStateTransaction,
  inspect?: TelegramRuntimeStateResetInspection,
): boolean | Promise<boolean> {
  let reset = false;
  const waiting = runTelegramRuntimeStatePhase(transact, path, loan => {
    reset = resetDamagedTelegramRuntimeState(path, validateProfile, assertCurrent, loan, inspect);
  }, () => {
    assertCurrent();
    transact.assertReady?.(path);
    return true;
  });
  return waiting ? waiting.then(() => reset) : reset;
}

type TelegramRuntimeStateResetInspection = (state: TelegramRuntimeStateFile, resetting: boolean) => void;

/**
 * Operator-approved optimistic recovery before leader acquisition: when the shared envelope, any transport section or a
 * caller-validated section is damaged, publish a fresh empty envelope instead of refusing. All profiles lose runtime
 * continuity. Filesystem access errors are not damage and still throw. Returns whether a reset was published.
 */
export function resetDamagedTelegramRuntimeState(
  path: string,
  validateProfile?: (
    profile: string,
    sections: Readonly<TelegramRuntimeStateProfile>,
  ) => void,
  assertAuthority?: () => void,
  transact: TelegramRuntimeStateTransaction = withTelegramRuntimeStateTransaction,
  inspect?: TelegramRuntimeStateResetInspection,
): boolean {
  requireRuntimeStatePath(path);
  const assertCurrent = () => {
    assertAuthority?.();
    transact.assertReady?.(path);
  };
  assertCurrent();
  const runtimeDir = resolveTelegramArtifactDirectory(path);
  return transact(
    path,
    () => {
      assertCurrent();
      let state: TelegramRuntimeStateFile | undefined;
      let decoded: unknown;
      let damaged = false;
      try { state = readTelegramRuntimeState(path, value => { decoded = value; }); }
      catch (error) {
        if (!(error instanceof TelegramRuntimeStateError) || error.readCondition) throw error;
        damaged = true;
      }
      // A protective refusal from the caller is not damaged State and cannot authorize a reset.
      if (state) inspect?.(state, false);
      try {
        for (const [profile, sections] of Object.entries(state?.profiles ?? {})) {
          assertTelegramStateTransport(sections.transport);
          try {
            validateProfile?.(profile, sections);
          } catch {
            damaged = true;
          }
        }
      } catch (error) {
        if (!(error instanceof TelegramRuntimeStateError)) throw error;
        damaged = true;
      }
      assertCurrent();
      if (!damaged) return false;
      if (state) inspect?.(state, true);
      else if (inspect && runtimeStateRecord(decoded) && runtimeStateRecord(decoded.profiles)) {
        // A bad envelope version or sibling section does not erase recognizable admission evidence.
        const profiles = Object.fromEntries(Object.entries(decoded.profiles).flatMap(([profile, sections]) =>
          runtimeStateRecord(sections) && Object.hasOwn(sections, "admission")
            ? [[profile, { admission: sections.admission }]] : []));
        inspect({ version: 2, profiles }, true);
      }
      assertCurrent();
      const tempPath = join(
        runtimeDir,
        `${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(
          tempPath,
          serializeTelegramRuntimeState({ version: 2, profiles: {} }),
          { encoding: "utf8", flag: "wx", mode: 0o600 },
        );
        if (!renameTelegramPathWithRetry(tempPath, path, {
          rename(from, to) {
            assertCurrent();
            renameSync(from, to);
          },
        }))
          throw new Error(
            "Telegram runtime state reset publication disappeared.",
          );
        assertCurrent();
      } finally {
        try {
          unlinkSync(tempPath);
        } catch (error) {
          if ((error as { code?: unknown }).code !== "ENOENT") throw error;
        }
      }
      return true;
    },
  );
}
/** Pure section reducer: receives the stored section and its profile, returns the next section and result. */
export type TelegramRuntimeStateSectionReducer<T> = (
  current: unknown,
  observed: Readonly<TelegramRuntimeStateProfile>,
) => TelegramRuntimeStateMutation<T>;

export interface TelegramRuntimeStateMutation<T> {
  value: unknown;
  result: T;
}
interface TelegramRuntimeStatePublicationOptions {
  stateTransaction?: TelegramRuntimeStateTransaction;
  transactionOptions?: TelegramRuntimeStateTransactionOptions;
  /** Exact domain authority, recaptured by the caller before invoking this synchronous transaction. */
  isCurrent: () => boolean;
  onPublicationBoundary?: (
    boundary: "before-write" | "after-write-before-rename" | "after-rename",
  ) => void;
  publishRename?: typeof renameSync;
}
export interface TelegramOwnedStatePublicationOptions extends TelegramRuntimeStatePublicationOptions {
  /** Optional caller-bound physical/logical identity; a mismatch cannot redirect an owner grant. */
  expectedScope?: { path: string; profile: string };
  stateLoan?: TelegramRuntimeStateTransaction;
}
/**
 * One physical read/check/write transaction for one named section. The caller supplies domain policy; copies expose
 * current sibling facts without granting writes to them. No await, nested transaction, repair or legacy import.
 */
export function mutateTelegramRuntimeStateSection<T>(
  path: string,
  profile: string,
  section: TelegramRuntimeStateSection,
  mutate: TelegramRuntimeStateSectionReducer<T>,
  options: TelegramRuntimeStatePublicationOptions,
): T {
  requireRuntimeStatePath(path);
  requireRuntimeStateProfile(profile);
  if (!TELEGRAM_RUNTIME_STATE_SECTIONS.includes(section))
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram runtime state section is invalid.",
    );
  const active = ((globalThis as TelegramStateGlobal)[
    TELEGRAM_ACTIVE_STATE_TRANSACTIONS
  ] ??= new Set<string>());
  if (active.has(path))
    throw new TelegramRuntimeStateError(
      "invalid",
      "Nested Telegram runtime state transaction is not allowed.",
    );
  const assertCurrent = (): void => {
    options.stateTransaction?.assertReady?.(path);
    if (!options.isCurrent())
      throw new TelegramRuntimeStateError(
        "authority-changed",
        "Telegram runtime state publication authority changed.",
      );
  };
  assertCurrent();
  active.add(path);
  try {
    const runtimeDir = resolveTelegramArtifactDirectory(path);
    return (options.stateTransaction ?? withTelegramRuntimeStateTransaction)(
      path,
      () => {
        assertCurrent();
        const file = readTelegramRuntimeState(path);
        const previous = Object.hasOwn(file.profiles, profile)
          ? file.profiles[profile]!
          : {};
        const outcome = mutate(
          structuredClone(previous[section]),
          structuredClone(previous),
        );
        if (
          !runtimeStateRecord(outcome) ||
          !Object.hasOwn(outcome, "value") ||
          !Object.hasOwn(outcome, "result") ||
          "then" in outcome
        )
          throw new TelegramRuntimeStateError(
            "invalid",
            "Telegram runtime state mutations must return a synchronous value and result.",
          );
        // Normalize intentional optional properties to their wire representation before comparison/publication.
        const next =
          outcome.value === undefined
            ? undefined
            : (JSON.parse(JSON.stringify(outcome.value)) as unknown);
        assertCurrent();
        if (isDeepStrictEqual(previous[section], next)) return outcome.result;
        const updated = { ...previous };
        if (next === undefined) delete updated[section];
        else updated[section] = next;
        if (Object.keys(updated).length)
          Object.defineProperty(file.profiles, profile, {
            value: updated,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        else delete file.profiles[profile];
        const tempPath = join(
          runtimeDir,
          `${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
        );
        try {
          options.onPublicationBoundary?.("before-write");
          assertCurrent();
          writeFileSync(tempPath, serializeTelegramRuntimeState(file), {
            encoding: "utf8",
            flag: "wx",
            mode: 0o600,
          });
          options.onPublicationBoundary?.("after-write-before-rename");
          assertCurrent();
          try {
            if (
              !renameTelegramPathWithRetry(tempPath, path, {
                rename(from, to) {
                  assertCurrent();
                  (options.publishRename ?? renameSync)(from, to);
                },
              })
            )
              throw new Error(
                "Telegram runtime state temporary publication disappeared.",
              );
            options.onPublicationBoundary?.("after-rename");
            assertCurrent();
          } catch (error) {
            throw new TelegramRuntimeStateError(
              "publication-unknown",
              "Telegram runtime state publication outcome is unknown.",
              { cause: error },
            );
          }
          return outcome.result;
        } finally {
          try {
            unlinkSync(tempPath);
          } catch (error) {
            if ((error as { code?: unknown }).code !== "ENOENT") throw error;
          }
        }
      },
      options.transactionOptions,
    );
  } finally {
    active.delete(path);
  }
}

function withLockTransaction<T>(
  locksPath: string,
  mutate: (locks: Record<string, unknown>) => {
    result: T;
    changed: boolean;
  },
  options?: TelegramRuntimeStateTransactionOptions,
): T {
  return withTelegramFileTransaction(`${locksPath}.transaction`, () => {
    const locks = readLocksForTransaction(locksPath);
    const outcome = mutate(locks);
    if (outcome.changed) writeLocks(locksPath, locks);
    return outcome.result;
  }, options);
}

export function writeLocks(path: string, locks: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload = `${JSON.stringify(locks, null, 2)}\n`;
  let lastError: unknown;
  for (
    let attempt = 0;
    attempt < TELEGRAM_LOCK_WRITE_RETRY_ATTEMPTS;
    attempt += 1
  ) {
    const tempPath = `${path}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    try {
      writeFileSync(tempPath, payload, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tempPath, path);
      return;
    } catch (error) {
      lastError = error;
      try {
        unlinkSync(tempPath);
      } catch {
        /* best effort */
      }
      if (
        !isRetryableLockWriteError(error) ||
        attempt === TELEGRAM_LOCK_WRITE_RETRY_ATTEMPTS - 1
      ) {
        throw error;
      }
      sleepSync(TELEGRAM_LOCK_WRITE_RETRY_DELAY_MS * (attempt + 1), "write-retry-wait");
    }
  }
  throw lastError;
}

export function parseTelegramLockEntry(
  value: unknown,
): TelegramLockEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.pid !== "number") return undefined;
  return {
    pid: record.pid,
    cwd: typeof record.cwd === "string" ? record.cwd : undefined,
    instanceId:
      typeof record.instanceId === "string" ? record.instanceId : undefined,
    heartbeatMs:
      typeof record.heartbeatMs === "number" ? record.heartbeatMs : undefined,
    leaderEpoch:
      typeof record.leaderEpoch === "number" ||
      typeof record.leaderEpoch === "string"
        ? record.leaderEpoch
        : undefined,
    runtimeGeneration:
      typeof record.runtimeGeneration === "number"
        ? record.runtimeGeneration
        : undefined,
    busSocketPath:
      typeof record.busSocketPath === "string"
        ? record.busSocketPath
        : undefined,
    busSecret:
      typeof record.busSecret === "string" ? record.busSecret : undefined,
    ...(readTelegramLockJournalPath(record)
      ? { journalPath: readTelegramLockJournalPath(record) }
      : {}),
  };
}

function formatTelegramLockEntry(lock: TelegramLockEntry): string {
  return lock.cwd ? `pid ${lock.pid}, cwd ${lock.cwd}` : `pid ${lock.pid}`;
}

function formatTelegramFollowerRegistrationFailure(message: string): string {
  if (/\b(?:ENOENT|ECONNREFUSED|ETIMEDOUT)\b/u.test(message)) {
    return (
      `live owner / unreachable bus endpoint after bounded retries (${message}); ` +
      "wait briefly for owner recovery, then retry /telegram-connect. " +
      "Do not force takeover while the owner remains live"
    );
  }
  return message;
}

// Keep the opaque epoch within IPC v4's selected-menu field limit (128 characters, at most 119 here).
const TRANSPORT_WITNESS_PATTERN = /^([0-9a-f]{32}):(?:([A-Za-z0-9_-]{22}):(\d{1,10}):(\d{1,20})|(darwin|win32):([0-9a-f]{1,32}))$/u;
const TRANSPORT_EPOCH_PATTERN = /^birth-v1\/([^/]+)\/[A-Za-z0-9_-]{22}$/u;

function parseTransportProcessWitness(value: string | undefined): RegExpExecArray | null {
  const match = TRANSPORT_WITNESS_PATTERN.exec(value ?? "");
  if (match?.[5] === "darwin" && match[6]?.length !== 32) return null;
  if (match?.[5] === "win32" && !/^\d{1,20}$/u.test(match[6]!)) return null;
  return match;
}

function provesTransportProcessReplacement(expected: RegExpExecArray, observed: RegExpExecArray): boolean {
  if (observed[1] !== expected[1] || observed[5] !== expected[5]) return false;
  if (expected[5]) return observed[6] !== expected[6];
  return observed[2] !== expected[2] || observed[3] === expected[3] && observed[4] !== expected[4];
}

function getLockState(
  lock: TelegramLockEntry | undefined,
  pid: number,
  isAlive: (lock: TelegramLockEntry) => boolean,
  options: { nowMs?: number; staleHeartbeatMs?: number } = {},
): TelegramLockState {
  if (!lock) return { kind: "inactive" };
  if (!isAlive(lock)) return { kind: "stale", lock };
  if (lock.pid === pid) return { kind: "active-here", lock };
  if (
    typeof lock.heartbeatMs === "number" &&
    typeof options.nowMs === "number" &&
    typeof options.staleHeartbeatMs === "number" &&
    options.nowMs - lock.heartbeatMs > options.staleHeartbeatMs
  ) {
    return { kind: "stale", lock };
  }
  return { kind: "active-elsewhere", lock };
}

function ownsLockContext(
  lock: TelegramLockEntry | undefined,
  pid: number,
  ctx?: TelegramLockContext,
): boolean {
  if (!lock || lock.pid !== pid) return false;
  return !lock.cwd || !ctx || lock.cwd === ctx.cwd;
}

function hasSameLockOwner(
  current: TelegramLockEntry | undefined,
  expected: TelegramLockEntry | undefined,
): boolean {
  if (!current || !expected) return false;
  return (
    current.pid === expected.pid &&
    current.cwd === expected.cwd &&
    current.instanceId === expected.instanceId &&
    current.leaderEpoch === expected.leaderEpoch &&
    current.runtimeGeneration === expected.runtimeGeneration
  );
}

/** Exact owner identity (pid, cwd, instance, leader epoch, runtime generation); absent entries never match. */
export function isSameTelegramLockOwner(
  current: TelegramLockEntry | undefined,
  expected: TelegramLockEntry | undefined,
): boolean {
  return hasSameLockOwner(current, expected);
}

function canSupersedeSameProcessOwner(
  current: TelegramLockEntry,
  pid: number,
  ctx: TelegramLockContext,
  instanceId: string | undefined,
  runtimeGeneration: number,
): boolean {
  if (
    current.pid !== pid ||
    (current.cwd !== undefined && current.cwd !== ctx.cwd) ||
    !instanceId
  ) {
    return false;
  }
  return (
    current.runtimeGeneration === undefined ||
    runtimeGeneration > current.runtimeGeneration
  );
}

function createLockEntry(
  pid: number,
  ctx: TelegramLockContext,
  options: {
    instanceId?: string;
    busSocketPath?: string;
    busSecret?: string;
    mintLeaderEpoch?: () => number | string;
    runtimeGeneration?: number;
    journalPath?: string;
  },
): TelegramLockEntry {
  const lock: TelegramLockEntry = { pid, cwd: ctx.cwd };
  if (options.journalPath) lock.journalPath = options.journalPath;
  if (options.instanceId) {
    lock.instanceId = options.instanceId;
    lock.leaderEpoch = options.mintLeaderEpoch?.() ?? randomUUID();
    lock.runtimeGeneration = options.runtimeGeneration;
  }
  if (options.busSocketPath) lock.busSocketPath = options.busSocketPath;
  if (options.busSecret) lock.busSecret = options.busSecret;
  return lock;
}

function formatLockState(state: TelegramLockState): string {
  switch (state.kind) {
    case "inactive":
      return "inactive";
    case "active-here":
      return "active here";
    case "active-elsewhere":
      return `active elsewhere (${formatTelegramLockEntry(state.lock)})`;
    case "stale":
      return `stale (${formatTelegramLockEntry(state.lock)})`;
  }
}

function assertTelegramStateTransport(value: unknown): void {
  if (value === undefined) return;
  if (!runtimeStateRecord(value))
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram state transport is malformed.",
    );
  const keys = [
    "pid",
    "cwd",
    "instanceId",
    "heartbeatMs",
    "leaderEpoch",
    "runtimeGeneration",
    "busSocketPath",
    "busSecret",
    "journalPath",
  ];
  if (
    Object.keys(value).some((key) => !keys.includes(key)) ||
    (value.pid === undefined
      ? Object.keys(value).length !== 1 || !readTelegramLockJournalPath(value)
      : !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) ||
    ["cwd", "instanceId", "busSocketPath", "busSecret", "journalPath"].some(
      (key) => value[key] !== undefined && typeof value[key] !== "string",
    ) ||
    ["heartbeatMs", "runtimeGeneration"].some(
      (key) =>
        value[key] !== undefined &&
        (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0),
    ) ||
    (value.journalPath !== undefined && !readTelegramLockJournalPath(value)) ||
    (value.leaderEpoch !== undefined &&
      (typeof value.leaderEpoch === "string"
        ? value.leaderEpoch.length === 0
        : !Number.isSafeInteger(value.leaderEpoch)))
  )
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram state transport is malformed.",
    );
}

/** Offline only: the operator must exclude every live poller before retiring an exact pre-witness owner. */
export function retireTelegramOfflineLegacyTransportOwner(
  path: string, profile: string, expected: { pid: number; instanceId: string; leaderEpoch: string },
): boolean {
  return mutateTelegramRuntimeStateSection(path, profile, "transport", raw => {
    assertTelegramStateTransport(raw);
    const owner = parseTelegramLockEntry(raw);
    if (!owner || !expected.instanceId || !expected.leaderEpoch ||
      owner.pid !== expected.pid || owner.instanceId !== expected.instanceId || owner.leaderEpoch !== expected.leaderEpoch ||
      expected.leaderEpoch.startsWith("birth-")) return { value: raw, result: false };
    return { value: owner.journalPath ? { journalPath: owner.journalPath } : undefined, result: true };
  }, { isCurrent: () => true });
}

function matchesWorkerTransport(
  observed: TelegramLockEntry | undefined,
  expected: TelegramLockEntry,
  endpoint: string | undefined,
): boolean {
  return !!observed && hasSameLockOwner(observed, expected) && observed.busSecret === expected.busSecret &&
    observed.busSocketPath === endpoint && observed.journalPath === expected.journalPath;
}

/** Pin the published Worker of an authenticated registration, not a path supplied by a delivery. */
export function captureTelegramWorkerInputSource(
  lock: Pick<TelegramLockRuntime<TelegramLockContext>, "getStorageScope" | "captureFollowerRegistrationScope">,
  registeredOwner: TelegramLockEntry,
  transact: TelegramRuntimeStateTransaction,
) {
  const scope = lock.getStorageScope();
  const owner = { ...registeredOwner };
  if (!scope || !owner.busSocketPath || !owner.busSecret || !owner.instanceId || !owner.journalPath ||
      owner.leaderEpoch === undefined || owner.runtimeGeneration === undefined)
    throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker input source is unavailable.");
  const { path, profile } = scope;
  const journalPath = requirePollingPath(owner.journalPath, dirname(dirname(path)), profile);
  const current = lock.captureFollowerRegistrationScope(owner);
  const assertCurrent = () => {
    const active = lock.getStorageScope();
    if (active?.path !== path || active.profile !== profile || !current())
      throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker input source changed.");
  };
  assertCurrent();
  return {
    journalPath, profile, assertCurrent,
    // Only acquiring new input depends on the election. Never hold State across wake or an ACK.
    acquire<T>(operation: () => T): T {
      return transact(path, () => { assertCurrent(); return operation(); }, { attempts: 1 });
    },
  };
}

function isUnclaimedWorkerElection(owner: TelegramLockEntry): boolean {
  return !!owner.instanceId && owner.leaderEpoch !== undefined && owner.runtimeGeneration !== undefined &&
    !!owner.busSecret && !!owner.journalPath && owner.busSocketPath === undefined;
}

/** Only an observed local stop can turn Worker startup cancellation into a drain receipt. */
export class TelegramElectedWorkerStopError extends Error {
  constructor() { super("Telegram transport Worker stop was requested."); }
}

/** Claim one Worker endpoint for an already elected epoch, never elect or release an owner. */
export async function claimTelegramElectedWorkerTransport(input: {
  path: string;
  profile: string;
  owner: TelegramLockEntry;
  endpoint: string;
  isBootCurrent: () => boolean;
}) {
  const { path, profile } = input;
  requireRuntimeStatePath(path);
  requireRuntimeStateProfile(profile);
  const { endpoint, isBootCurrent } = input;
  const expected = { ...input.owner };
  if (expected.pid !== process.pid || !isUnclaimedWorkerElection(expected) || !endpoint)
    throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker requires an unclaimed elected transport identity.");
  const requireBoot = () => {
    if (!isBootCurrent()) throw new TelegramElectedWorkerStopError();
    return true;
  };
  let claimed = false;
  const claim = runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, loan => {
    claimed = mutateTelegramRuntimeStateSection(path, profile, "transport", raw => {
      assertTelegramStateTransport(raw);
      if (!matchesWorkerTransport(parseTelegramLockEntry(raw), expected, undefined)) return { value: raw, result: false };
      return { value: { ...(raw as TelegramLockEntry), busSocketPath: endpoint }, result: true };
    }, { isCurrent: requireBoot, stateTransaction: loan });
  }, requireBoot);
  if (claim) await claim;
  if (!claimed) throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker endpoint is already claimed or the election changed.");
  const open = () => openWorkerMode(path, profile, expected, endpoint, isBootCurrent, requireBoot);
  let current = open();
  return {
    ...current,
    replaceMode() {
      current.assertCurrent();
      current.seal();
      current = open();
      return current;
    },
  };
}

// A mode change retires every captured port before another listener can serve.
// Only the original claimant can renew, never a second Worker reading the epoch.
function openWorkerMode(path: string, profile: string, expected: TelegramLockEntry, endpoint: string,
  isBootCurrent: () => boolean, requireBoot: () => boolean) {
  // Capture the terminal observation at refusal, not by reading a possibly different
  // election during teardown. Never retain the exception, State or owner identity.
  let sealed: "closed" | {
    reason: "owner-absent" | "owner-mismatch" | "owner-replaced" | "transport-mismatch" | "state-interrupted" | "state-invalid" | "state-unavailable";
    observations: number;
    stateReadCondition?: TelegramRuntimeStateReadCondition;
  } | undefined;
  const isCurrent = () => {
    if (sealed) return false;
    for (let observations = 1; ; observations++) {
      if (!isBootCurrent()) return false;
      try {
        const { profiles } = readTelegramRuntimeState(path);
        const raw = Object.hasOwn(profiles, profile) ? profiles[profile]?.transport : undefined;
        assertTelegramStateTransport(raw);
        const observed = parseTelegramLockEntry(raw);
        if (matchesWorkerTransport(observed, expected, endpoint)) return isBootCurrent();
        // The successor waits for our listener before claiming the same polling journal.
        // An epoch change alone is revocation, not a transfer to another Pi.
        const replaced = observed && isUnclaimedWorkerElection(observed) && observed.journalPath === expected.journalPath &&
          observed.instanceId !== expected.instanceId && observed.leaderEpoch !== expected.leaderEpoch;
        const reason = !observed ? "owner-absent" : replaced ? "owner-replaced" :
          hasSameLockOwner(observed, expected) ? "transport-mismatch" : "owner-mismatch";
        sealed = { reason, observations };
      } catch (error) {
        // A shared-State rename can race a strict read. Never retry a decoded mismatch or damaged file.
        const stateReadCondition = error instanceof TelegramRuntimeStateError ? error.readCondition : undefined;
        if (stateReadCondition && stateReadCondition !== "initial-unlinked" && observations < 3) continue;
        sealed = stateReadCondition ? { reason: "state-interrupted", observations, stateReadCondition }
          : { reason: error instanceof TelegramRuntimeStateError ? "state-invalid" : "state-unavailable", observations };
      }
      return false;
    }
  };
  const assertCurrent = () => {
    if (isCurrent()) return;
    if (!sealed) requireBoot();
    throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker transport authority changed.");
  };
  const shouldPublish = () => { assertCurrent(); return true; };
  const withOwnedTransport = <T>(operation: () => T, mode?: "try"): T =>
    withTelegramRuntimeStateTransaction(path, () => {
      assertCurrent();
      return operation();
    }, mode === "try" ? { attempts: 1 } : undefined);
  assertCurrent();
  return {
    isCurrent,
    assertCurrent,
    seal() {
      sealed ??= "closed";
      return sealed === "closed" ? undefined : { ...sealed };
    },
    withOwnedTransport,
    // The guard covers the native request call, not the lifetime of the returned Promise.
    withRequestIssuance: withOwnedTransport<Promise<Response>>,
    publishIfOwned<T>(
      section: "workspace" | "runtime",
      mutate: TelegramRuntimeStateSectionReducer<T>,
      publication: TelegramOwnedStatePublicationOptions,
    ): TelegramOwnedStatePublicationResult<T> {
      const { expectedScope, stateLoan } = publication;
      if (section !== "workspace" || expectedScope?.path !== path || expectedScope.profile !== profile)
        return { committed: false };
      const current = () => isCurrent() && publication.isCurrent();
      if (!current()) return { committed: false };
      if (stateLoan && stateLoanIssuers.get(stateLoan) !== withTelegramRuntimeStateTransaction)
        throw new TelegramRuntimeStateError("authority-changed", "Telegram Worker State publication loan is unavailable.");
      return mutateTelegramRuntimeStateSection<TelegramOwnedStatePublicationResult<T>>(
        path, profile, section,
        (previous, observed) => {
          assertTelegramStateTransport(observed.transport);
          if (!matchesWorkerTransport(parseTelegramLockEntry(observed.transport), expected, endpoint))
            return { value: previous, result: { committed: false } };
          const next = mutate(previous, observed);
          return { value: next.value, result: { committed: true, result: next.result } };
        },
        { ...publication, isCurrent: current, stateTransaction: stateLoan },
      );
    },
    async commitEndpointPublication(commit: () => void) {
      let published = false;
      const waiting = runTelegramRuntimeStatePhase(withTelegramRuntimeStateTransaction, path, () => {
        assertCurrent();
        commit();
        published = true;
      }, shouldPublish);
      if (waiting) await waiting;
      assertCurrent();
      return published;
    },
  };
}

export function createTelegramLockRuntime<TContext extends TelegramLockContext>(
  options: TelegramLockRuntimeOptions = {},
): TelegramLockRuntime<TContext> & {
  capturePollingOwner(session: TelegramOwnedStateSessionPort<TContext>): () => boolean;
  commitEndpointPublication(commit: () => void): Promise<boolean>;
} {
  const key = options.key ?? TELEGRAM_LOCK_KEY;
  if (options.statePath && options.locksPath)
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram transport must select one storage identity.",
    );
  const { statePath, stateTransaction } = options;
  // Resolving the ambient flat default touches the filesystem; only the flat store needs it.
  const ownerPath = statePath || (options.locksPath ?? getOwnersPath());
  const pid = options.pid ?? process.pid;
  const isAlive = options.isProcessAlive ?? isProcessAlive;
  const readWitness = options.readProcessWitness ?? readTelegramTransportProcessWitness;
  const hasProcessWitness = !!statePath && (options.readProcessWitness !== undefined || pid === process.pid);
  const readOwnerWitness = (lock: TelegramLockEntry): RegExpExecArray | null => {
    const epoch = hasProcessWitness && typeof lock.leaderEpoch === "string" && TRANSPORT_EPOCH_PATTERN.exec(lock.leaderEpoch);
    return epoch ? parseTransportProcessWitness(epoch[1]) : null;
  };
  const hasPid = (lock: TelegramLockEntry): boolean => lock.pid === pid || isAlive(lock.pid);
  const fastProcessWitness = process.platform === "linux" || options.readProcessWitness !== undefined;
  const hasDifferentBirth = (lock: TelegramLockEntry): boolean => {
    const expected = readOwnerWitness(lock);
    if (!expected) return false;
    const observed = parseTransportProcessWitness(readWitness(lock.pid));
    return observed !== null && provesTransportProcessReplacement(expected, observed);
  };
  const isOwnerAlive = (lock: TelegramLockEntry): boolean => hasPid(lock) && !(fastProcessWitness && hasDifferentBirth(lock));
  const getNowMs = options.getNowMs ?? Date.now;
  const runtimeGeneration =
    options.runtimeGeneration ?? allocateTelegramLockRuntimeGeneration();
  let ownedLockKey: string | undefined;
  let ownedLock: TelegramLockEntry | undefined;
  let deliveryRevoked = false;
  const stateOptions = () => ({
    nowMs: getNowMs(),
    staleHeartbeatMs: options.staleHeartbeatMs,
  });
  const resolveEffectiveKey = (): string => {
    if (typeof key === "function") return key() || TELEGRAM_LOCK_KEY;
    return key;
  };
  const ownersFromState = (
    file: TelegramRuntimeStateFile,
  ): Record<string, unknown> => {
    const transports = Object.fromEntries(
      Object.entries(file.profiles)
        .filter(([, value]) => Object.hasOwn(value, "transport"))
        .map(([profile, value]) => [profile, value.transport]),
    );
    assertTelegramStateTransport(transports[resolveEffectiveKey()]);
    return transports;
  };
  const readOwnersOnce = (path: string): Record<string, unknown> =>
    ownersFromState(readTelegramRuntimeState(path));
  // Cached transport projections stay private: every public read parses a fresh entry with scalar fields,
  // so callers never receive a mutable alias to cached nested data.
  const readCachedOwners = createTelegramRuntimeStateReadCache(readOwnersOnce);
  const withOwnerReadRetries = (
    read: () => Record<string, unknown>,
    requireEvidence = false,
  ): Record<string, unknown> => {
    // Read-only ownership queries fail closed (no owner); acquisition/publication still refuse malformed state.
    // A strict read racing a concurrent atomic replace fails transiently, so retry before failing closed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return read();
      } catch (error) {
        // A missing owner may deny ownership, but cannot select a replacement polling family.
        if (requireEvidence && attempt === 2) throw error;
      }
    }
    return {};
  };
  // Fresh reads for transaction prefixes and cross-authority gates: never read from or populate the reuse slot.
  const readOwnersFresh = (): Record<string, unknown> => {
    if (!statePath) return readLocks(ownerPath);
    const path = statePath;
    stateTransaction?.assertReady?.(path);
    return withOwnerReadRetries(() => readOwnersOnce(path));
  };
  const readOwners = (requireEvidence = false): Record<string, unknown> => {
    if (!statePath) return readLocks(ownerPath);
    const path = statePath, scope = resolveEffectiveKey();
    stateTransaction?.assertReady?.(path);
    return withOwnerReadRetries(() => readCachedOwners(path, scope), requireEvidence);
  };
  const transactOwners = <T>(
    mutate: (locks: Record<string, unknown>) => { result: T; changed: boolean },
    mode?: "try" | "refresh",
    transaction = stateTransaction,
  ): T => {
    const attempt = mode === "try" ? TELEGRAM_TRY_FILE_TRANSACTION :
      mode === "refresh" && statePath ? { attempts: 1 } : undefined;
    if (!statePath) return withLockTransaction(ownerPath, mutate, attempt);
    const profile = resolveEffectiveKey();
    return mutateTelegramRuntimeStateSection(
      statePath,
      profile,
      "transport",
      (current) => {
        assertTelegramStateTransport(current);
        const locks = { [profile]: current };
        const outcome = mutate(locks);
        const value = outcome.changed ? locks[profile] : current;
        assertTelegramStateTransport(value);
        return { value, result: outcome.result };
      },
      {
        ...options.statePublication,
        stateTransaction: transaction,
        transactionOptions: attempt,
        isCurrent: () => resolveEffectiveKey() === profile,
      },
    );
  };
  const readLock = (fresh = false) => {
    const effectiveKey = resolveEffectiveKey();
    const owners = fresh ? readOwnersFresh() : readOwners();
    return parseTelegramLockEntry(owners[effectiveKey]);
  };
  // Only a recognizable live poller vetoes coordinated cutover. Do not validate
  // unrelated old sections or import endpoints, journals, epochs or grants.
  const readPreWorkerOwner = (profile: string): TelegramLockEntry | undefined => {
    const path = options.preWorkerStatePath;
    if (!path) return;
    const source = readTelegramRuntimeSource(path);
    if (source === undefined) return;
    let decoded: unknown;
    try { decoded = JSON.parse(source); } catch { return; }
    if (!runtimeStateRecord(decoded) || !runtimeStateRecord(decoded.profiles)) return;
    const section = decoded.profiles[profile];
    const prior = runtimeStateRecord(section) && parseTelegramLockEntry(section.transport);
    if (!prior || !Number.isSafeInteger(prior.pid) || prior.pid <= 0 ||
        !hasPid(prior) || hasDifferentBirth(prior)) return;
    return { pid: prior.pid };
  };
  // A live older-release leader polls the same bot from its own directory. Only identity is exposed: its bus
  // endpoint, secret and epoch belong to another protocol and must never become a follower target.
  const readLegacyOwner = (
    effectiveKey: string,
  ): TelegramLockEntry | undefined => {
    if (
      !options.legacyLocksPath ||
      options.legacyLocksPath === (statePath ?? ownerPath)
    )
      return undefined;
    try {
      const records = statePath
        ? readLocksForTransaction(options.legacyLocksPath)
        : readLocks(options.legacyLocksPath);
      if (statePath)
        for (const value of Object.values(records))
          assertTelegramStateTransport(value);
      const raw = records[effectiveKey];
      const legacy = parseTelegramLockEntry(raw);
      if (
        !legacy ||
        getLockState(legacy, -1, lock => isAlive(lock.pid), stateOptions()).kind !==
          "active-elsewhere"
      )
        return undefined;
      return {
        pid: legacy.pid,
        ...(legacy.cwd ? { cwd: legacy.cwd } : {}),
        ...(legacy.instanceId ? { instanceId: legacy.instanceId } : {}),
        ...(legacy.heartbeatMs !== undefined
          ? { heartbeatMs: legacy.heartbeatMs }
          : {}),
      };
    } catch (error) {
      if (statePath) throw error;
      return undefined;
    }
  };
  const adoptCompatibleOwnedLock = (
    effectiveKey: string,
    lock: TelegramLockEntry | undefined,
    ctx?: TelegramLockContext,
  ): TelegramLockEntry | undefined => {
    if (ownedLock) {
      return ownedLockKey === effectiveKey ? ownedLock : undefined;
    }
    if (!ownsLockContext(lock, pid, ctx)) return undefined;
    if (
      (lock?.instanceId !== undefined &&
        lock.instanceId !== options.instanceId) ||
      (lock?.runtimeGeneration !== undefined &&
        lock.runtimeGeneration !== runtimeGeneration)
    ) {
      return undefined;
    }
    ownedLockKey = effectiveKey;
    ownedLock = lock;
    return ownedLock;
  };
  // An endpoint already delegated within this election is not incumbent transport authority.
  let adoptedOwnedEndpoint: string | undefined;
  const hasIncumbentEndpoint = (lock: TelegramLockEntry | undefined): boolean =>
    adoptedOwnedEndpoint !== undefined
      ? !!ownedLock && matchesWorkerTransport(lock, ownedLock, adoptedOwnedEndpoint)
      : !statePath || lock?.busSocketPath === undefined || lock.busSocketPath === options.busSocketPath;
  const withOwnedTransport = <T>(operation: () => T, mode?: "try", transaction = stateTransaction): T | undefined => {
    if (deliveryRevoked) return undefined;
    return transactOwners<T | undefined>((locks) => {
      const effectiveKey = resolveEffectiveKey();
      const lock = parseTelegramLockEntry(locks[effectiveKey]);
      if (ownedLockKey !== effectiveKey || !hasSameLockOwner(lock, ownedLock)) {
        if (ownedLockKey === effectiveKey) {
          ownedLockKey = undefined;
          ownedLock = undefined;
        }
        return { result: undefined, changed: false };
      }
      if (!hasIncumbentEndpoint(lock)) return { result: undefined, changed: false };
      const result = operation();
      // External effects cannot be recalled; never acknowledge them under a changed unified owner.
      const observed = statePath ? parseTelegramLockEntry(readOwnersFresh()[effectiveKey]) : undefined;
      const current = !statePath || (!deliveryRevoked && hasIncumbentEndpoint(observed) &&
        hasSameLockOwner(observed, ownedLock));
      return { result: current ? result : undefined, changed: false };
    }, mode, transaction);
  };
  const releaseOwner = (transaction = stateTransaction) => {
    adoptedOwnedEndpoint = undefined;
    return transactOwners((locks) => {
      const effectiveKey = resolveEffectiveKey();
      const state = getLockState(
        parseTelegramLockEntry(locks[effectiveKey]),
        pid,
        isOwnerAlive,
        stateOptions(),
      );
      const changed =
        ownedLockKey === effectiveKey &&
        hasSameLockOwner(
          parseTelegramLockEntry(locks[effectiveKey]),
          ownedLock,
        );
      if (changed) {
        const journalPath = readTelegramLockJournalPath(locks[effectiveKey]);
        if (journalPath) locks[effectiveKey] = { journalPath };
        else delete locks[effectiveKey];
        ownedLockKey = undefined;
        ownedLock = undefined;
      }
      return { result: state, changed };
    }, undefined, transaction);
  };
  const prepareAcquisition = (ctx: TContext, acquireOptions: TelegramLockAcquireOptions, drainedWorker?: TelegramLockEntry) => {
    // Probe macOS/Windows outside the write guard; only an exact owner CAS may spend this evidence.
    const observedProfile = resolveEffectiveKey();
    const observed = fastProcessWitness || !hasProcessWitness ? undefined : readLock(true);
    const replacedProcess = observed && hasPid(observed) && hasDifferentBirth(observed) ? observed : undefined;
    const ownWitness = hasProcessWitness && options.instanceId && !options.mintLeaderEpoch ? readWitness(pid) : undefined;
    const mintLeaderEpoch = options.mintLeaderEpoch ?? (() => parseTransportProcessWitness(ownWitness)
      ? `birth-v1/${ownWitness}/${randomBytes(16).toString("base64url")}` : randomUUID());
    return (transaction = stateTransaction) => transactOwners<TelegramLockAcquireResult>((locks) => {
      const effectiveKey = resolveEffectiveKey();
      const legacy = readPreWorkerOwner(effectiveKey) ?? readLegacyOwner(effectiveKey);
      if (legacy)
        return {
          result: { ok: false, lock: legacy } as const,
          changed: false,
        };
      const current = parseTelegramLockEntry(locks[effectiveKey]);
      const renew = drainedWorker !== undefined;
      if (renew && !matchesWorkerTransport(current, drainedWorker, drainedWorker.busSocketPath))
        return { result: { ok: false, lock: current ?? drainedWorker } as const, changed: false };
      const ownerAlive = (lock: TelegramLockEntry) => isOwnerAlive(lock) &&
        !(effectiveKey === observedProfile && hasSameLockOwner(lock, replacedProcess));
      if (acquireOptions.automaticResume) {
        const expected = acquireOptions.expectedOwner;
        if (current && (!hasSameLockOwner(current, expected) || ownerAlive(current)))
          return { result: { ok: false, lock: current } as const, changed: false };
        if (!current && expected)
          return { result: { ok: false, lock: expected } as const, changed: false };
      }
      const observedState = getLockState(
        current,
        pid,
        ownerAlive,
        stateOptions(),
      );
      // A carried Thread may follow only its observed live election, never fill a vacancy.
      const prior = acquireOptions.handoffOwner;
      if (prior && ((observedState.kind !== "active-here" && observedState.kind !== "active-elsewhere") ||
          !hasSameLockOwner(current, prior)))
        return { result: { ok: false, lock: current ?? prior } as const, changed: false };
      const transfer = acquireOptions.operatorTransfer;
      if (transfer) {
        const expected = acquireOptions.expectedOwner;
        // Replace the exact serving epoch without a vacancy. The successor still
        // waits for the previous listener to close after polling drains.
        if (!expected) throw new Error("Telegram leadership requires a serving owner.");
        if (!acquireOptions.election || acquireOptions.unresponsiveOwner || !options.instanceId ||
            !expected.instanceId || expected.instanceId === options.instanceId || !expected.busSocketPath ||
            !expected.busSecret || !expected.journalPath || expected.leaderEpoch === undefined ||
            expected.runtimeGeneration === undefined ||
            (observedState.kind !== "active-elsewhere" && observedState.kind !== "active-here") ||
            !matchesWorkerTransport(current, expected, expected.busSocketPath))
          return { result: { ok: false, lock: current ?? expected } as const, changed: false };
      }
      const replacedUnresponsive = observedState.kind === "active-elsewhere" &&
        hasSameLockOwner(current, acquireOptions.unresponsiveOwner);
      const state: TelegramLockState = replacedUnresponsive
        ? { kind: "stale", lock: observedState.lock }
        : observedState;
      const expectedOwned = adoptCompatibleOwnedLock(
        effectiveKey,
        current,
        ctx,
      );
      if (
        state.kind === "active-here" &&
        hasSameLockOwner(current, expectedOwned) &&
        !deliveryRevoked && !renew
      ) {
        return {
          result: {
            ok: true,
            lock: current!,
            replacedStale: false,
          } as const,
          changed: false,
        };
      }
      if (acquireOptions.election && current && !transfer) {
        if (
          state.kind !== "stale" ||
          !hasSameLockOwner(current, acquireOptions.expectedOwner)
        ) {
          return {
            result: { ok: false, lock: current } as const,
            changed: false,
          };
        }
      }
      const expectedReplacementMatches = hasSameLockOwner(
        state.kind === "active-here" || state.kind === "active-elsewhere"
          ? state.lock
          : undefined,
        acquireOptions.expectedOwner,
      );
      const canReplaceCurrent =
        state.kind === "active-elsewhere" ||
        (state.kind === "active-here" &&
          canSupersedeSameProcessOwner(
            state.lock,
            pid,
            ctx,
            options.instanceId,
            runtimeGeneration,
          ));
      if (
        !acquireOptions.election && !renew &&
        (state.kind === "active-here" || state.kind === "active-elsewhere") &&
        !(deliveryRevoked && hasSameLockOwner(current, expectedOwned)) &&
        (!acquireOptions.force ||
          !expectedReplacementMatches ||
          !canReplaceCurrent)
      ) {
        return {
          result: { ok: false, lock: state.lock } as const,
          changed: false,
        };
      }
      const journalPath =
        readTelegramLockJournalPath(locks[effectiveKey]) ??
        options.createJournalPath?.(ctx);
      if (options.journalRoot !== undefined && journalPath !== undefined)
        requirePollingPath(journalPath, options.journalRoot, effectiveKey);
      const lock = createLockEntry(pid, ctx, {
        journalPath,
        instanceId: options.instanceId,
        busSocketPath: options.busSocketPath,
        busSecret: options.busSecret,
        mintLeaderEpoch,
        runtimeGeneration,
      });
      locks[effectiveKey] = lock;
      ownedLockKey = effectiveKey;
      ownedLock = { ...lock };
      adoptedOwnedEndpoint = undefined;
      deliveryRevoked = false;
      return {
        result: {
          ok: true,
          lock,
          replacedStale: state.kind === "stale",
          ...(replacedUnresponsive && { replacedUnresponsive }),
        } as const,
        changed: true,
      };
    }, undefined, transaction);
  };
  const acquireForStart = statePath ? (
    ctx: TContext, input: TelegramLockAcquireOptions, isCurrent: () => boolean, drainedWorker?: TelegramLockEntry,
  ) => {
    const profile = resolveEffectiveKey(), cwd = ctx.cwd, owner = ownedLock, revoked = deliveryRevoked;
    const acquire = prepareAcquisition(ctx, structuredClone(input), drainedWorker);
    let result: TelegramLockAcquireResult | undefined;
    const waiting = runTelegramRuntimeStatePhase(
      stateTransaction ?? withTelegramRuntimeStateTransaction, statePath,
      loan => { result = acquire(loan); },
      () => isCurrent() && ctx.cwd === cwd && resolveEffectiveKey() === profile &&
        ownedLock === owner && deliveryRevoked === revoked,
    );
    return waiting ? waiting.then(() => result) : result;
  } : undefined;
  return {
    acquire: (ctx, input = {}) => prepareAcquisition(ctx, input)(),
    acquireForStart,
    captureWorkerElectionRenewal() {
      const owned = ownedLock, profile = ownedLockKey, endpoint = adoptedOwnedEndpoint;
      if (!acquireForStart || !owned || !endpoint || deliveryRevoked) return undefined;
      const drained = { ...owned, busSocketPath: endpoint };
      return (ctx, owner, isCurrent) => {
        if (!hasSameLockOwner(owner, drained)) return owner; // Another successful acquisition already replaced it.
        const current = () => isCurrent() && ownedLock === owned && ownedLockKey === profile &&
          resolveEffectiveKey() === profile && adoptedOwnedEndpoint === endpoint && !deliveryRevoked;
        const acquired = (result: TelegramLockAcquireResult | undefined) => result?.ok ? result.lock : undefined;
        const result = acquireForStart(ctx, {}, current, drained);
        return result instanceof Promise ? result.then(acquired) : acquired(result);
      };
    },
    release: () => {
      deliveryRevoked = true;
      return releaseOwner();
    },
    captureRelease: statePath ? () => {
      const expected = ownedLock, profile = resolveEffectiveKey();
      return async isCurrent => {
        const check = () => {
          if (!isCurrent() || resolveEffectiveKey() !== profile || ownedLock !== expected)
            throw new Error("Telegram transport release was superseded.");
          return true;
        };
        check();
        // Revoke before yielding; an uncertain release never renews send authority.
        deliveryRevoked = true;
        let result: TelegramLockState | undefined;
        const waiting = runTelegramRuntimeStatePhase(
          stateTransaction ?? withTelegramRuntimeStateTransaction, statePath,
          loan => { result = releaseOwner(loan); }, check,
        );
        if (waiting) await waiting;
        if (!result || !isCurrent() || resolveEffectiveKey() !== profile || (ownedLock && ownedLock !== expected))
          throw new Error("Telegram transport release was superseded.");
        return result;
      };
    } : undefined,
    getState: () => getLockState(readLock(), pid, isOwnerAlive, stateOptions()),
    getStorageScope: () => statePath ? { path: statePath, profile: resolveEffectiveKey() } : undefined,
    captureFollowerRegistrationScope(owner, workerEndpoint) {
      const expected = { ...owner }, profile = resolveEffectiveKey();
      let lost = false, checking = false;
      const matches = (observed: TelegramLockEntry | undefined) => {
        // An election precedes its Worker claim. Pin that one publication, never a later removal or redirect.
        if (statePath && workerEndpoint && expected.busSocketPath === undefined && expected.journalPath &&
            expected.busSecret && expected.instanceId && expected.leaderEpoch !== undefined && expected.runtimeGeneration !== undefined &&
            observed?.busSocketPath === workerEndpoint) expected.busSocketPath = workerEndpoint;
        return matchesWorkerTransport(observed, expected, expected.busSocketPath);
      };
      const current = (afterDrain?: TelegramLockEntry) => {
        if (lost || checking) { lost = true; return false; }
        checking = true;
        try {
          if (resolveEffectiveKey() !== profile || (afterDrain && !matches(afterDrain))) lost = true;
          if (!lost && (!matches(parseTelegramLockEntry(readOwnersFresh()[profile])) || resolveEffectiveKey() !== profile)) lost = true;
        } catch { lost = true; }
        finally { checking = false; }
        return !lost;
      };
      current();
      return current;
    },
    capturePollingOwner(session) {
      const ctx = session.get(), generation = session.getGeneration();
      const profile = resolveEffectiveKey(), expected = ownedLock && { ...ownedLock };
      // Only a previously acquired local owner may start this check. Unlike a
      // boolean delivery probe, unreadable State must not certify replacement.
      const local = () => ctx !== undefined && session.isCurrent(ctx, generation) &&
        !deliveryRevoked && ownedLockKey === profile && resolveEffectiveKey() === profile &&
        expected?.leaderEpoch !== undefined && hasSameLockOwner(ownedLock, expected);
      return () => {
        if (!local()) return false;
        const observed = parseTelegramLockEntry(readOwners(true)[profile]);
        return hasSameLockOwner(observed, expected) && hasIncumbentEndpoint(observed) && local();
      };
    },
    getJournalPath: () =>
      readTelegramLockJournalPath(readOwners(true)[resolveEffectiveKey()]),
    getStatusLabel: () =>
      formatLockState(getLockState(readLock(), pid, isOwnerAlive, stateOptions())),
    getOwnedLeaderEpoch: () => {
      if (deliveryRevoked) return undefined;
      const effectiveKey = resolveEffectiveKey();
      const lock = parseTelegramLockEntry(readOwners()[effectiveKey]);
      const exactOwner = adoptCompatibleOwnedLock(effectiveKey, lock);
      return hasSameLockOwner(lock, exactOwner) ? lock?.leaderEpoch : undefined;
    },
    owns: (ctx) => {
      if (deliveryRevoked) return false;
      const effectiveKey = resolveEffectiveKey();
      const lock = parseTelegramLockEntry(readOwners()[effectiveKey]);
      return hasSameLockOwner(
        lock,
        adoptCompatibleOwnedLock(effectiveKey, lock, ctx),
      );
    },
    adoptOwnedEndpoint(endpoint) {
      if (!statePath || !ownedLock || deliveryRevoked) return false;
      const profile = resolveEffectiveKey();
      if (ownedLockKey !== profile) return false;
      const observed = parseTelegramLockEntry(readOwnersFresh()[profile]);
      if (!endpoint || (adoptedOwnedEndpoint !== undefined && adoptedOwnedEndpoint !== endpoint) ||
          !ownedLock.busSecret || !ownedLock.journalPath ||
          !matchesWorkerTransport(observed, ownedLock, endpoint)) return false;
      adoptedOwnedEndpoint = endpoint;
      return true;
    },
    withOwnedTransport: (operation, mode) => withOwnedTransport(operation, mode),
    async commitEndpointPublication(commit) {
      const expected = ownedLock, profile = resolveEffectiveKey();
      const current = () => !!expected && !deliveryRevoked && ownedLock === expected &&
        ownedLockKey === profile && resolveEffectiveKey() === profile;
      if (!statePath || !current()) return false;
      let published = false;
      const waiting = runTelegramRuntimeStatePhase(
        stateTransaction ?? withTelegramRuntimeStateTransaction, statePath,
        loan => { published = withOwnedTransport(() => { commit(); return true; }, undefined, loan) === true; },
        current,
      );
      if (waiting) await waiting;
      return published && current();
    },
    commitIfOwned: (commit) => withOwnedTransport(() => { commit(); return true; }) === true,
    publishStateSectionIfOwned<T>(
      section: "workspace" | "runtime",
      mutate: TelegramRuntimeStateSectionReducer<T>,
      publication: TelegramOwnedStatePublicationOptions,
    ): TelegramOwnedStatePublicationResult<T> {
      if (section !== "workspace" && section !== "runtime")
        throw new TelegramRuntimeStateError(
          "invalid",
          "Telegram owner section publication is restricted to Workspace and runtime observations.",
        );
      if (!statePath)
        throw new TelegramRuntimeStateError(
          "invalid",
          "Consolidated transport storage is not selected.",
        );
      const profile = resolveEffectiveKey(),
        expected = ownedLock ? { ...ownedLock } : undefined;
      if (
        publication.expectedScope &&
        (publication.expectedScope.path !== statePath ||
          publication.expectedScope.profile !== profile)
      )
        return { committed: false };
      if (
        deliveryRevoked ||
        ownedLockKey !== profile ||
        !expected ||
        !publication.isCurrent()
      )
        return { committed: false };
      const isCurrent = (): boolean => {
        if (deliveryRevoked || resolveEffectiveKey() !== profile || ownedLockKey !== profile ||
            !hasSameLockOwner(ownedLock, expected) || !publication.isCurrent()) return false;
        const observed = parseTelegramLockEntry(readOwnersFresh()[profile]);
        return hasSameLockOwner(observed, expected) && (section !== "workspace" || hasIncumbentEndpoint(observed));
      };
      if (!isCurrent()) return { committed: false };
      const loan = publication.stateLoan;
      if (loan && stateLoanIssuers.get(loan) !== (stateTransaction ?? withTelegramRuntimeStateTransaction))
        throw new TelegramRuntimeStateError("authority-changed", "Telegram State publication loan is unavailable.");
      return mutateTelegramRuntimeStateSection<
        TelegramOwnedStatePublicationResult<T>
      >(
        statePath,
        profile,
        section,
        (current, observed) => {
          assertTelegramStateTransport(observed.transport);
          if (
            !hasSameLockOwner(
              parseTelegramLockEntry(observed.transport),
              expected,
            )
          )
            return { value: current, result: { committed: false } as const };
          const outcome = mutate(current, observed);
          return {
            value: outcome.value,
            result: { committed: true, result: outcome.result } as const,
          };
        },
        { ...publication, stateTransaction: loan ?? stateTransaction, isCurrent },
      );
    },
    refresh: (ctx) => {
      if (deliveryRevoked) return false;
      // Owner fields only, never a timestamp: liveness is proven over the bus, so an exact owner needs no write.
      const refreshedEntry = (lock: TelegramLockEntry): TelegramLockEntry => {
        const busSecret = options.busSecret ?? lock.busSecret;
        return {
          pid: lock.pid,
          ...(lock.cwd ? { cwd: lock.cwd } : {}),
          instanceId: options.instanceId,
          leaderEpoch:
            lock.leaderEpoch ?? options.mintLeaderEpoch?.() ?? randomUUID(),
          runtimeGeneration: lock.runtimeGeneration ?? runtimeGeneration,
          ...(options.busSocketPath ? { busSocketPath: options.busSocketPath } : {}),
          ...(busSecret !== undefined ? { busSecret } : {}),
          ...(lock.journalPath ? { journalPath: lock.journalPath } : {}),
        };
      };
      // Refresh acknowledges the election without rewriting a Worker-owned row. For an incumbent
      // row compare only published fields; parsed entries also carry explicit `undefined` fields.
      const isCurrentEntry = (lock: TelegramLockEntry): boolean =>
        adoptedOwnedEndpoint !== undefined || !hasIncumbentEndpoint(lock) || (lock.leaderEpoch !== undefined &&
        isDeepStrictEqual(
          Object.fromEntries(
            Object.entries(lock).filter(([, value]) => value !== undefined),
          ),
          refreshedEntry(lock),
        ));
      const effectiveKey = resolveEffectiveKey();
      const observed = readLock();
      if (
        observed &&
        hasSameLockOwner(
          observed,
          adoptCompatibleOwnedLock(effectiveKey, observed, ctx),
        ) &&
        (!options.instanceId || isCurrentEntry(observed))
      ) {
        return true;
      }
      return transactOwners((locks) => {
        const lock = parseTelegramLockEntry(locks[effectiveKey]);
        const expectedOwner = adoptCompatibleOwnedLock(effectiveKey, lock, ctx);
        if (!lock || !hasSameLockOwner(lock, expectedOwner)) {
          if (ownedLockKey === effectiveKey) {
            ownedLockKey = undefined;
            ownedLock = undefined;
          }
          return { result: false, changed: false };
        }
        if (!options.instanceId) return { result: true, changed: false };
        if (isCurrentEntry(lock)) return { result: true, changed: false };
        const refreshedLock = refreshedEntry(lock);
        locks[effectiveKey] = refreshedLock;
        ownedLockKey = effectiveKey;
        ownedLock = refreshedLock;
        return { result: true, changed: true };
      // Watchers are synchronous: contention is unverifiable, not proof of ownership loss.
      }, "refresh");
    },
  };
}

interface TelegramLockedPollingStartOptions {
  handoffOwner?: TelegramLockEntry;
  assertAuthority?: () => void;
  force?: boolean;
  forceFreshLeaderThread?: boolean;
  /** Automatic stale-owner recovery cannot provision an unremembered Thread. */
  automaticStartup?: TelegramAutomaticStartup;
  requestedThreadName?: string;
  election?: { expectedOwner?: TelegramLockEntry; unresponsive?: boolean; operatorTransfer?: () => boolean };
  onAcquired?: () => Promise<void> | void;
}

type TelegramLockedPollingStartResult =
  | { ok: true; message?: string; canTakeover?: false }
  | { ok: false; message: string; canTakeover?: boolean; owner?: string };

type TelegramConnectionProfiles = { selected: string; outgoing?: string; inspectOnly?: true };

export interface TelegramLockedPollingRuntime<
  TContext extends TelegramLockContext,
> {
  start: (
    ctx: TContext,
    options?: TelegramLockedPollingStartOptions,
  ) => Promise<TelegramLockedPollingStartResult>;
  /** Explicit-connect preparation before profile teardown; does not acquire transport or grant cleanup authority. */
  prepareConnection: (ctx: TContext, isCurrent: () => boolean, profiles?: TelegramConnectionProfiles) => boolean | Promise<boolean>;
  stop: () => Promise<string>;
  /** Capture one disconnect attempt before cleanup awaits; a newer start revokes it. */
  captureStop: () => { isCurrent: () => boolean; stop: () => Promise<string> };
  suspend: () => Promise<void>;
  isSuspended: () => boolean;
  /** Fence one owned polling generation; suspension, restart, conflict or lock loss revokes it. */
  captureTransportAuthority: (ctx: TContext) => (() => boolean) | undefined;
  /** Capture the owner's real startup context without lending it to a caller; observed loss is terminal. */
  captureCurrentTransportAuthority: () => (() => boolean) | undefined;
  onPersistentConflict: (ctx: TContext, count: number, worker?: {
    owner: TelegramLockEntry;
    assertCurrent: () => void;
  }) => Promise<void>;
  onSessionStart: (_event: unknown, ctx: TContext) => Promise<void>;
  registerFollowerWithOwner?: (
    ctx: TContext,
    owner: TelegramLockEntry,
    options?: TelegramFollowerRegistrationOptions,
  ) => TelegramFollowerRegistrationResult | Promise<TelegramFollowerRegistrationResult>;
  restoreFollowerWithOwner?: (
    ctx: TContext,
    owner: TelegramLockEntry,
  ) => boolean | undefined | Promise<boolean | undefined>;
  stopFollowerRegistration?: () => void;
}

interface TelegramLockedPollingRuntimeDeps<
  TContext extends TelegramLockContext,
> {
  lock: TelegramLockRuntime<TContext>;
  /** Optimistically replaces a damaged shared runtime state before a non-election acquisition. */
  resetDamagedState?: (assertCurrent: () => void, profiles: TelegramConnectionProfiles) => boolean | Promise<boolean>;
  /** Observe admission without granting reset or cleanup authority on automatic starts. */
  assertConnectionAdmission?: (path: string, profiles: TelegramConnectionProfiles) => void;
  captureConfigScope?: (profile?: string, options?: { allowCursorCutover: true }) => () => boolean;
  captureStorageScope?: (expected?: { path: string; profile: string }) => () => boolean;
  /** Existing profile-derived locator for owners that do not publish an endpoint in their transport row. */
  getLeaderEndpoint?: () => string;
  hasBotToken: () => boolean;
  getBotTokenDiagnostic?: () => string | undefined;
  canStartPolling?: (ctx: TContext) => boolean;
  /** Read-only session eligibility before replacing stale transport continuity. */
  canAutoStartSession?: (ctx: TContext, mode: TelegramAutomaticStartup) => Promise<boolean>;
  isContextCurrent?: (ctx: TContext) => boolean;
  /** Actual session identity from the host owner; captured at polling startup, never synthesized by Delivery. */
  getSessionId?: (ctx: TContext) => string | undefined;
  formatStartBlockedMessage?: (ctx: TContext) => string;
  startPolling: (
    ctx: TContext,
    options?: TelegramLockedPollingStartOptions,
    replacedUnresponsive?: boolean,
  ) => void | Promise<void>;
  stopPolling: () => Promise<void>;
  registerFollowerWithOwner?: (
    ctx: TContext,
    owner: TelegramLockEntry,
    options?: TelegramFollowerRegistrationOptions,
  ) => TelegramFollowerRegistrationResult | Promise<TelegramFollowerRegistrationResult>;
  restoreFollowerWithOwner?: (
    ctx: TContext,
    owner: TelegramLockEntry,
  ) => boolean | undefined | Promise<boolean | undefined>;
  stopFollowerRegistration?: () => void;
  /** Threaded Mode takeover evidence after failed follower registration; replaces the retired file heartbeat. */
  proveOwnerUnresponsive?: (owner: TelegramLockEntry) => Promise<boolean>;
  onTransportAvailabilityChanged?: () => void;
  transportMonitor?: { start: (ctx: TContext) => void; stop: () => void };
  updateStatus: (ctx: TContext) => void;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
  ownershipCheckMs?: number;
  ownershipRefreshMs?: number;
  /** Monotonic original-attempt readiness clock; native registration keeps its independent ACK timeout. */
  readinessClock?: () => number;
  waitForReadiness?: (ms: number) => Promise<void>;
}

function snapshotLockContext(ctx: TelegramLockContext): TelegramLockContext {
  return { cwd: ctx.cwd };
}

export function createTelegramLockedPollingRuntime<
  TContext extends TelegramLockContext,
>(
  deps: TelegramLockedPollingRuntimeDeps<TContext>,
): TelegramLockedPollingRuntime<TContext> {
  let ownershipCheckInterval: ReturnType<typeof setInterval> | undefined;
  let ownershipRefreshInterval: ReturnType<typeof setInterval> | undefined;
  let ownershipStop: Promise<void> | undefined;
  let releasing: { state?: TelegramLockState; failure?: unknown; startupDrainRefusal?: { error: unknown } } | undefined;
  const unresolvedStartupDrains = new Map<string, TelegramLockEntry>();
  const snapshotOwnerIdentity = ({ pid, cwd, instanceId, leaderEpoch, runtimeGeneration }: TelegramLockEntry): TelegramLockEntry =>
    ({ pid, cwd, instanceId, leaderEpoch, runtimeGeneration });
  const storageScopeKey = (scope: NonNullable<ReturnType<typeof deps.lock.getStorageScope>>) => JSON.stringify([scope.path, scope.profile]);
  const startupDrainRefused = {
    ok: false as const, canTakeover: false as const, message: "Telegram startup rollback could not confirm polling stopped.",
  };
  const hasUnconfirmedStartupDrain = (scope: ReturnType<typeof deps.lock.getStorageScope>) => {
    if (!scope || unresolvedStartupDrains.size === 0) return false;
    const refused = unresolvedStartupDrains.get(storageScopeKey(scope));
    if (!refused) return false;
    try {
      const raw = readTelegramRuntimeState(scope.path).profiles[scope.profile]?.transport;
      assertTelegramStateTransport(raw);
      const observed = parseTelegramLockEntry(raw);
      return !observed || hasSameLockOwner(observed, refused);
    } catch { return true; } // Missing or unreadable evidence cannot identify a different owner.
  };
  const eventLoopLagMonitor = createTelegramEventLoopLagMonitor({
    record: ({ lagMs, blocked, cpuMs }) =>
      deps.recordRuntimeEvent?.(
        "lock",
        `Telegram event loop was blocked for ${lagMs} ms.`,
        { phase: "event-loop-stall", lagMs, blocked, ...(cpuMs !== undefined ? { cpuMs } : {}) },
      ),
  });
  let activeContext: TContext | undefined;
  let activeRelease: ReturnType<NonNullable<TelegramLockRuntime<TContext>["captureRelease"]>> | undefined;
  let activeSessionId: string | undefined;
  let artifactTransportRevoked = false;
  let ownershipCheckFailures = 0;
  let takeoverCandidate: TelegramLockEntry | undefined;
  let sessionAutoStartRun: Promise<void> | undefined;
  let pollingGeneration = 0;
  let suspendedGeneration: number | undefined;
  let renewSuspendedWorker: ReturnType<NonNullable<typeof deps.lock.captureWorkerElectionRenewal>>;
  let suspensionsInFlight = 0;
  let startupsInFlight = 0;
  const ownershipCheckMs = deps.ownershipCheckMs ?? TELEGRAM_OWNERSHIP_CHECK_MS;
  const ownershipRefreshMs =
    deps.ownershipRefreshMs ?? TELEGRAM_OWNERSHIP_REFRESH_MS;
  const stopOwnershipWatcher = () => {
    eventLoopLagMonitor.stop();
    if (ownershipCheckInterval) clearInterval(ownershipCheckInterval);
    if (ownershipRefreshInterval) clearInterval(ownershipRefreshInterval);
    ownershipCheckInterval = undefined;
    ownershipRefreshInterval = undefined;
  };
  const suspendPolling = async () => {
    const generation = ++pollingGeneration;
    suspensionsInFlight += 1;
    try {
      activeContext = undefined;
      deps.transportMonitor?.stop();
      deps.stopFollowerRegistration?.();
      stopOwnershipWatcher();
      const teardown = ownershipStop, joined = releasing;
      if (sessionAutoStartRun) {
        await sessionAutoStartRun;
        if (generation !== pollingGeneration) return;
        deps.stopFollowerRegistration?.();
      }
      if (teardown || ownershipStop) {
        const outcome = teardown ? joined : releasing;
        await (teardown ?? ownershipStop);
        if (outcome?.startupDrainRefusal) throw outcome.startupDrainRefusal.error;
        return;
      }
      const storageScope = deps.lock.getStorageScope(), scope = storageScope && storageScopeKey(storageScope);
      const refused = scope === undefined ? undefined : unresolvedStartupDrains.get(scope);
      const configCurrent = refused && deps.captureConfigScope?.(storageScope?.profile);
      const ownsRefusal = () => {
        try {
          const currentScope = deps.lock.getStorageScope();
          if (!refused || configCurrent?.() === false || !currentScope || scope !== storageScopeKey(currentScope) || !deps.lock.owns()) return false;
          const state = deps.lock.getState();
          return state.kind === "active-here" && hasSameLockOwner(state.lock, refused);
        } catch { return false; }
      };
      const stoppingRefusal = ownsRefusal();
      const renewElection = deps.lock.captureWorkerElectionRenewal?.();
      await deps.stopPolling();
      // Unsettled starts, overlapping stops or stale completion cannot certify quiescence.
      if (
        generation === pollingGeneration &&
        suspensionsInFlight === 1 &&
        startupsInFlight === 0
      ) {
        suspendedGeneration = generation;
        renewSuspendedWorker = renewElection;
        if (stoppingRefusal && scope !== undefined && unresolvedStartupDrains.get(scope) === refused && ownsRefusal())
          unresolvedStartupDrains.delete(scope);
      }
    } finally {
      suspensionsInFlight -= 1;
    }
  };
  const stopAfterOwnershipLoss = () => {
    if (ownershipStop) return;
    activeContext = undefined;
    deps.transportMonitor?.stop();
    stopOwnershipWatcher();
    deps.onTransportAvailabilityChanged?.();
    ownershipStop = deps
      .stopPolling()
      .catch((error) =>
        deps.recordRuntimeEvent?.("lock", error, { phase: "ownership-loss" }),
      )
      .finally(() => {
        ownershipStop = undefined;
      });
  };
  const startOwnershipWatcher = (ctx: TContext) => {
    const owner = snapshotLockContext(ctx);
    stopOwnershipWatcher();
    ownershipCheckFailures = 0;
    // A serialized "not the owner" answer is definitive and stands down at once; only an observation that
    // cannot be verified at all (both reads failed) counts toward the bounded tolerance.
    const verifyOwnership = (observe: () => boolean): void => {
      let owned: boolean | undefined;
      let failure: unknown;
      try {
        owned = observe();
      } catch (error) {
        failure = error;
      }
      if (owned === true) {
        ownershipCheckFailures = 0;
        return;
      }
      if (owned === false) {
        deps.recordRuntimeEvent?.(
          "lock",
          new Error("Telegram bridge ownership moved away from this instance."),
          { phase: "ownership-lost" },
        );
        stopAfterOwnershipLoss();
        return;
      }
      ownershipCheckFailures += 1;
      deps.recordRuntimeEvent?.("lock", failure, {
        phase: "ownership-check-failed",
        consecutiveFailures: ownershipCheckFailures,
        tolerance: TELEGRAM_OWNERSHIP_CHECK_FAILURE_TOLERANCE,
      });
      if (ownershipCheckFailures > TELEGRAM_OWNERSHIP_CHECK_FAILURE_TOLERANCE)
        stopAfterOwnershipLoss();
    };
    ownershipCheckInterval = setInterval(() => {
      // A lock-free miss can be a strict read racing an atomic replace; refresh confirms through the serialized path.
      verifyOwnership(() => deps.lock.owns(owner) || deps.lock.refresh(owner));
    }, ownershipCheckMs);
    ownershipRefreshInterval = setInterval(() => {
      verifyOwnership(() => deps.lock.refresh(owner));
    }, ownershipRefreshMs);
    ownershipCheckInterval.unref?.();
    ownershipRefreshInterval.unref?.();
    eventLoopLagMonitor.start();
  };
  const acquireForStart = (ctx: TContext, input: TelegramLockAcquireOptions, isCurrent: () => boolean) =>
    deps.lock.acquireForStart ? deps.lock.acquireForStart(ctx, input, isCurrent) : deps.lock.acquire(ctx, input);
  // Reconnect waits for this exact teardown. A concurrent disconnect joins its
  // outcome rather than stopping twice or retrying an uncertain release.
  const teardownOwner = (reason: "startup-rollback" | "persistent-conflict", report: (error: unknown) => void,
    drain?: { scopeKey: string; owner: TelegramLockEntry; assertCurrent?: () => void }) => {
    const outcome: NonNullable<typeof releasing> = {};
    const done = Promise.withResolvers<void>();
    releasing = outcome;
    ownershipStop = done.promise;
    const release = activeRelease;
    activeRelease = undefined;
    const withdraw = async () => {
      try {
        drain?.assertCurrent?.();
        if (!release && deps.lock.captureRelease) throw new Error("Telegram transport release scope is unavailable.");
        outcome.state = release ? await release(() => releasing === outcome) : deps.lock.release();
      } catch (error) {
        outcome.failure = error;
        report(error);
      }
    };
    const run = async () => {
      try {
        // A detached local poller can withdraw immediately. An elected Worker
        // must confirm native exit first, with reconnect already joining this teardown.
        const pending = reason === "persistent-conflict" && !drain ? withdraw() : undefined;
        if (pending) await Promise.resolve();
        try { await deps.stopPolling(); }
        catch (error) {
          // Keep the exact owner and notify joining callers on unconfirmed drain.
          if (reason === "startup-rollback" || drain) {
            outcome.startupDrainRefusal = { error };
            if (drain) unresolvedStartupDrains.set(drain.scopeKey, drain.owner);
          }
          report(error);
          if (outcome.startupDrainRefusal) return;
        }
        await (pending ?? withdraw());
      } finally {
        releasing = undefined;
        ownershipStop = undefined;
        done.resolve();
      }
    };
    return run();
  };
  const runOwnedPollingStart = async (
    ctx: TContext,
    options: TelegramLockedPollingStartOptions,
    isCurrent: () => boolean,
    owner: TelegramLockEntry,
    scopeKey?: string,
    replacedUnresponsive = false,
  ): Promise<boolean> => {
    if (!isCurrent()) return false;
    const renewElection = renewSuspendedWorker;
    if (renewElection) {
      const pending = renewElection(ctx, owner, isCurrent);
      const renewed = pending instanceof Promise ? await pending : pending;
      if (!renewed || !isCurrent()) return false;
      owner = renewed;
      if (renewSuspendedWorker === renewElection) renewSuspendedWorker = undefined;
    }
    const startup = scopeKey === undefined ? undefined : { scopeKey, owner: snapshotOwnerIdentity(owner) };
    // Clear first: a throwing identity read must not leave the previous session ID attached to this context.
    activeSessionId = undefined;
    activeSessionId = deps.getSessionId?.(ctx);
    artifactTransportRevoked = false;
    activeRelease = deps.lock.captureRelease?.();
    activeContext = ctx;
    startOwnershipWatcher(ctx);
    startupsInFlight += 1;
    try {
      if (!deps.lock.refresh(snapshotLockContext(ctx))) {
        stopOwnershipWatcher();
        return false;
      }
      activeRelease = deps.lock.captureRelease?.();
      if (startup && (owner.leaderEpoch === undefined || owner.runtimeGeneration === undefined || owner.instanceId === undefined)) {
        // Refresh can stamp an adopted owner before any polling startup effect is issued.
        const refreshed = deps.lock.getState();
        if (refreshed.kind === "active-here" && deps.lock.owns(ctx)) startup.owner = snapshotOwnerIdentity(refreshed.lock);
      }
      await options.onAcquired?.();
      if (!isCurrent()) return false;
      await deps.startPolling(ctx, options, replacedUnresponsive);
    } catch (error) {
      if (!isCurrent()) return false;
      if (activeContext === undefined || ownershipStop) return false;
      activeContext = undefined;
      stopOwnershipWatcher();
      await teardownOwner("startup-rollback", failure => {
        try { deps.recordRuntimeEvent?.("lock", failure, { phase: "startup-rollback" }); }
        catch { /* Diagnostics cannot replace the original startup refusal. */ }
      }, startup);
      if (!isCurrent()) return false;
      deps.onTransportAvailabilityChanged?.();
      throw error;
    } finally {
      startupsInFlight -= 1;
    }
    if (!isCurrent()) return false;
    if (deps.lock.owns(ctx)) {
      if (activeContext !== ctx) return false;
      deps.transportMonitor?.start(ctx);
      return true;
    }
    stopOwnershipWatcher();
    if (ownershipStop) await ownershipStop;
    if (!isCurrent()) return false;
    await deps.stopPolling();
    if (!isCurrent()) return false;
    deps.onTransportAvailabilityChanged?.();
    return false;
  };
  const canStartPolling = (ctx: TContext): boolean =>
    deps.canStartPolling?.(ctx) ?? true;
  const formatStartBlockedMessage = (ctx: TContext): string =>
    deps.formatStartBlockedMessage?.(ctx) ??
    "Telegram polling is unavailable in this Pi run mode.";
  const prepareConnection = (ctx: TContext, isCurrent: () => boolean, profiles?: TelegramConnectionProfiles): boolean | Promise<boolean> => {
    const generation = pollingGeneration;
    const sessionId = deps.getSessionId?.(ctx);
    let lost = false, checking = false;
    const assertCurrent = () => {
      if (lost || checking) {
        lost = true;
        throw new Error("Telegram connection preparation was cancelled or superseded.");
      }
      checking = true;
      try {
        const current = generation === pollingGeneration && isCurrent() &&
          deps.isContextCurrent?.(ctx) !== false && deps.getSessionId?.(ctx) === sessionId;
        if (lost || !current) throw new Error("Telegram connection preparation was cancelled or superseded.");
      } catch (error) {
        lost = true;
        throw error;
      } finally {
        checking = false;
      }
    };
    assertCurrent();
    if (!canStartPolling(ctx)) throw new Error(formatStartBlockedMessage(ctx));
    assertCurrent();
    const confirm = (reset: boolean) => {
      if (reset)
        deps.recordRuntimeEvent?.("lock", new Error(
          "Damaged Telegram runtime state was reset; previous runtime continuity was discarded.",
        ), { phase: "state-reset" });
      assertCurrent();
      return reset;
    };
    const failed = (error: unknown): never => {
      deps.recordRuntimeEvent?.("lock", error, { phase: "state-reset" });
      throw error;
    };
    try {
      const scope = deps.lock.getStorageScope();
      if (profiles?.inspectOnly) {
        if (scope) deps.assertConnectionAdmission?.(scope.path, profiles);
        assertCurrent();
        return false;
      }
      const selected = profiles?.selected ?? scope?.profile ?? "default";
      const selectedScope = scope && { path: scope.path, profile: selected };
      const assertPreparationCurrent = () => {
        assertCurrent();
        if (hasUnconfirmedStartupDrain(selectedScope)) throw new Error(startupDrainRefused.message);
      };
      assertPreparationCurrent();
      const result = deps.resetDamagedState?.(assertPreparationCurrent, profiles ?? { selected }) ?? false;
      return result instanceof Promise ? result.then(confirm).catch(failed) : confirm(result);
    } catch (error) { return failed(error); }
  };
  const stop = async (): Promise<string> => {
    const generation = pollingGeneration + 1;
    const joined = releasing;
    const release = joined ? undefined : deps.lock.captureRelease?.();
    await suspendPolling();
    if (generation !== pollingGeneration)
      throw new Error(
        "Telegram disconnect was superseded by a new connection.",
      );
    if (joined && !joined.state) throw joined.failure ?? new Error("Telegram transport release was not confirmed.");
    const state = joined?.state ?? (release ? await release(() => generation === pollingGeneration) : deps.lock.release());
    if (generation !== pollingGeneration)
      throw new Error("Telegram disconnect was superseded by a new connection.");
    deps.onTransportAvailabilityChanged?.();
    if (state.kind === "active-elsewhere") {
      return `Telegram bridge is active in another Pi instance (${formatTelegramLockEntry(state.lock)}).`;
    }
    if (state.kind === "stale") {
      return `Removed stale Telegram bridge lock (${formatTelegramLockEntry(state.lock)}).`;
    }
    return "Telegram bridge disconnected.";
  };
  return {
    start: async (ctx, options = {}) => {
      const cancelled = {
        ok: false as const, canTakeover: false as const,
        message: "Telegram polling startup was cancelled or superseded.",
      };
      const assertCaller = options.assertAuthority;
      const registerFollower = deps.registerFollowerWithOwner, clockProvider = deps.readinessClock, endpointProvider = deps.getLeaderEndpoint;
      const readinessClock = clockProvider ?? (() => performance.now());
      const waitProvider = deps.waitForReadiness, waitForReadiness = waitProvider ?? delayTelegramBusTransportRetry;
      const readinessDelayMs = TELEGRAM_BUS_REGISTRATION_RETRY.delayMs;
      const configCapture = deps.captureConfigScope, storageCapture = deps.captureStorageScope, scopeReader = deps.lock.getStorageScope;
      try { assertCaller?.(); } catch { return cancelled; }
      const coordinates = scopeReader();
      const selectedScope = coordinates ? Object.freeze({ ...coordinates }) : undefined;
      const configCurrent = configCapture?.(selectedScope?.profile), storageCurrent = storageCapture?.(selectedScope);
      if (!deps.hasBotToken()) {
        return {
          ok: false,
          message:
            deps.getBotTokenDiagnostic?.() ?? "Telegram bot is not configured.",
        };
      }
      if (!canStartPolling(ctx)) {
        return { ok: false, message: formatStartBlockedMessage(ctx) };
      }
      if (deps.isContextCurrent?.(ctx) === false) return cancelled;
      if (hasUnconfirmedStartupDrain(selectedScope)) return startupDrainRefused;
      const generation = ++pollingGeneration;
      const sessionReader = deps.getSessionId, contextReader = deps.isContextCurrent;
      const sessionId = sessionReader?.(ctx);
      let originalEndpoint: string | undefined;
      try { originalEndpoint = endpointProvider?.(); } catch { return cancelled; }
      let readinessStarted: number;
      try { readinessStarted = readinessClock(); } catch { readinessStarted = NaN; }
      let readinessLast = readinessStarted, readinessExpired = false;
      let lost = false, checking = false;
      const isCurrent = () => {
        if (lost || checking) { lost = true; return false; }
        checking = true;
        try {
          assertCaller?.();
          if (generation !== pollingGeneration || deps.getSessionId !== sessionReader || deps.isContextCurrent !== contextReader ||
            deps.captureConfigScope !== configCapture || deps.captureStorageScope !== storageCapture || deps.lock.getStorageScope !== scopeReader ||
            deps.registerFollowerWithOwner !== registerFollower || deps.readinessClock !== clockProvider || deps.waitForReadiness !== waitProvider || deps.getLeaderEndpoint !== endpointProvider ||
            endpointProvider?.() !== originalEndpoint ||
            sessionReader?.(ctx) !== sessionId || contextReader?.(ctx) === false) lost = true;
        } catch { lost = true; }
        finally { checking = false; }
        return !lost;
      };
      const selectedCurrent = () => {
        if (!isCurrent()) return false;
        try {
          const currentScope = scopeReader();
          if (currentScope?.path !== selectedScope?.path || currentScope?.profile !== selectedScope?.profile ||
            configCurrent?.() === false || storageCurrent?.() === false) lost = true;
        } catch { lost = true; }
        return isCurrent();
      };
      const draining = ownershipStop, joined = releasing;
      let priorOwnerCurrent: ((afterDrain?: TelegramLockEntry) => boolean) | undefined;
      if (draining) {
        const state = deps.lock.getState();
        if (state.kind === "active-elsewhere") {
          priorOwnerCurrent = deps.lock.captureFollowerRegistrationScope(state.lock, originalEndpoint);
        }
        await draining;
      }
      if (!selectedCurrent()) return cancelled;
      if (joined?.startupDrainRefusal || hasUnconfirmedStartupDrain(selectedScope)) return startupDrainRefused;
      let drainBlocked = false;
      const canAcquire = (current = selectedCurrent) => current() &&
        !(drainBlocked ||= hasUnconfirmedStartupDrain(selectedScope));
      const acquisitionCancelled = () => drainBlocked ? startupDrainRefused : cancelled;
      if (!options.election) {
        const preparation = prepareConnection(ctx, selectedCurrent, selectedScope && { selected: selectedScope.profile });
        if (preparation instanceof Promise) {
          await preparation;
          if (!selectedCurrent()) return cancelled;
        }
      } else if (selectedScope) {
        try { deps.assertConnectionAdmission?.(selectedScope.path, { selected: selectedScope.profile }); }
        catch (error) {
          deps.recordRuntimeEvent?.("lock", error, { phase: "election-admission" });
          return { ok: false, canTakeover: false, message: error instanceof Error ? error.message : "Telegram admission is unavailable." };
        }
        if (!selectedCurrent()) return cancelled;
      }
      if (!canAcquire()) return acquisitionCancelled();
      const initial = acquireForStart(ctx, {
        ...(options.handoffOwner && { handoffOwner: options.handoffOwner }),
        force: options.force,
        expectedOwner:
          options.election?.expectedOwner ??
          (options.force ? takeoverCandidate : undefined),
        election: options.election !== undefined,
        ...(options.election?.operatorTransfer && { operatorTransfer: true }),
        unresponsiveOwner: options.election?.unresponsive
          ? options.election.expectedOwner
          : undefined,
      }, () => canAcquire() && (options.election?.operatorTransfer?.() ?? true));
      let acquired = initial instanceof Promise ? await initial : initial;
      if (!acquired || !canAcquire()) return acquisitionCancelled();
      if (!acquired.ok && !options.election) {
        const currentState = deps.lock.getState();
        if (options.handoffOwner && ((currentState.kind !== "active-here" && currentState.kind !== "active-elsewhere") ||
            !hasSameLockOwner(currentState.lock, options.handoffOwner) || !hasSameLockOwner(acquired.lock, options.handoffOwner)))
          return cancelled;
        if (
          currentState.kind === "active-here" &&
          hasSameLockOwner(currentState.lock, acquired.lock)
        ) {
          const handoff = acquireForStart(ctx, { force: true, expectedOwner: acquired.lock,
            ...(options.handoffOwner && { handoffOwner: options.handoffOwner }) }, canAcquire);
          acquired = handoff instanceof Promise ? await handoff : handoff;
          if (!acquired || !canAcquire() || (options.handoffOwner && !acquired.ok)) return acquisitionCancelled();
        }
      }
      if (!acquired.ok) {
        takeoverCandidate = acquired.lock;
        if (options.election) {
          return {
            ok: false,
            canTakeover: false,
            owner: formatTelegramLockEntry(acquired.lock),
            message: "Telegram leadership election lost to another live owner.",
          };
        }
        if (registerFollower) {
          const originalOwner = Object.freeze({ ...acquired.lock });
          if (draining && !priorOwnerCurrent?.(originalOwner)) return cancelled;
          const ownerCurrent = priorOwnerCurrent ?? deps.lock.captureFollowerRegistrationScope(originalOwner, originalEndpoint);
          const registrationCurrent = () => {
            if (!selectedCurrent()) return false;
            try { if (!ownerCurrent()) lost = true; } catch { lost = true; }
            return selectedCurrent();
          };
          const canWait = !!(assertCaller && selectedScope && configCurrent && storageCurrent && sessionId && sessionReader &&
            originalOwner.instanceId && originalOwner.leaderEpoch !== undefined && (originalOwner.busSocketPath || originalEndpoint) && originalOwner.busSecret &&
            Number.isSafeInteger(originalOwner.runtimeGeneration));
          let readingReadiness = false;
          const getReadinessRemainingMs = () => {
            if (readingReadiness) { lost = true; throw new TelegramFollowerRegistrationCancelledError(); }
            readingReadiness = true;
            try {
              if (!registrationCurrent()) throw new TelegramFollowerRegistrationCancelledError();
              let now: number;
              try { now = readinessClock(); } catch { now = NaN; }
              if (!registrationCurrent()) throw new TelegramFollowerRegistrationCancelledError();
              if (!Number.isFinite(readinessStarted) || readinessStarted < 0 || readinessStarted > Number.MAX_SAFE_INTEGER ||
                !Number.isFinite(now) || now > Number.MAX_SAFE_INTEGER || now < readinessLast ||
                now - readinessStarted >= TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS) readinessExpired = true;
              readinessLast = now;
              return readinessExpired ? 0 : TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS - (now - readinessStarted);
            } finally { readingReadiness = false; }
          };
          const maxObservations = Math.ceil(TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS / readinessDelayMs);
          let observations = 0;
          const readiness = {
            remainingMs: getReadinessRemainingMs,
            async wait() {
              const remaining = getReadinessRemainingMs();
              if (remaining <= 0) return false;
              if (++observations > maxObservations) { readinessExpired = true; return false; }
              if (observations === 1) {
                try { deps.recordRuntimeEvent?.("bus", "Waiting for the original Telegram leader IPC endpoint.", { phase: "follower-readiness-wait" }); }
                catch { /* Diagnostics cannot grant or cancel registration. */ }
              }
              await waitForReadiness(Math.min(readinessDelayMs, remaining));
              return getReadinessRemainingMs() > 0;
            },
          };
          let failureMessage: string | undefined;
          try {
            if (!registrationCurrent()) return cancelled;
            const registered = await registerFollower.call(deps,
              ctx,
              originalOwner,
              { ...(options.forceFreshLeaderThread ? { recoverConnection: true } : {}),
                ...(canWait ? { readiness } : {}), assertAuthority() {
                if (!registrationCurrent()) throw new TelegramFollowerRegistrationCancelledError();
              } },
            );
            if (!registrationCurrent()) return cancelled;
            if (registered === "readiness-expired") {
              try { deps.recordRuntimeEvent?.("bus", "Original Telegram leader readiness deadline elapsed.", {
                phase: "follower-readiness-expired", reason: "readiness-deadline",
              }); } catch { /* A diagnostic failure is not registration or takeover evidence. */ }
              if (!registrationCurrent()) return cancelled;
              return { ok: false, canTakeover: false, message: "Timed out waiting for Telegram leader readiness." };
            }
            if (registered === "pending") {
              deps.recordRuntimeEvent?.("bus", "Telegram leader Thread mode is not yet known.", {
                phase: "follower-readiness-pending", reason: "thread-mode-unknown",
              });
              return {
                ok: false, canTakeover: false,
                message: "Telegram leader readiness is not yet established; Thread mode is still unknown.",
              };
            }
            if (registered === true) {
              deps.updateStatus(ctx);
              return { ok: true, canTakeover: false };
            }
            if (registered === false) failureMessage = "not registered";
          } catch (error) {
            if (error instanceof TelegramFollowerRegistrationCancelledError || !registrationCurrent()) return cancelled;
            failureMessage =
              error instanceof Error ? error.message : String(error);
            deps.recordRuntimeEvent?.("bus", error, {
              phase: "follower-register",
            });
          }
          if (!registrationCurrent()) return cancelled;
          if (failureMessage) {
            const unresponsiveOwner = acquired.lock;
            if (
              !options.handoffOwner && deps.proveOwnerUnresponsive &&
              (await deps.proveOwnerUnresponsive(unresponsiveOwner))
            ) {
              if (!registrationCurrent()) return cancelled;
              const takeover = acquireForStart(ctx, { unresponsiveOwner }, () => canAcquire(registrationCurrent));
              acquired = takeover instanceof Promise ? await takeover : takeover;
              // Successful takeover deliberately consumes the old owner's registration scope.
              if (!acquired || !canAcquire()) return acquisitionCancelled();
            }
            if (!acquired.ok) {
              const owner = formatTelegramLockEntry(acquired.lock);
              return {
                ok: false,
                canTakeover: false,
                owner,
                message: `Telegram bridge is active in another Pi instance (${owner}); follower registration failed: ${formatTelegramFollowerRegistrationFailure(failureMessage)}.`,
              };
            }
          }
        }
        if (!acquired.ok) {
          const owner = formatTelegramLockEntry(acquired.lock);
          return {
            ok: false,
            canTakeover: true,
            owner,
            message: `Telegram bridge is active in another Pi instance (${owner}).`,
          };
        }
      }
      takeoverCandidate = undefined;
      if (!(await runOwnedPollingStart(ctx, options, isCurrent, acquired.lock,
        selectedScope && storageScopeKey(selectedScope), acquired.replacedUnresponsive))) {
        if (!isCurrent()) return cancelled;
        return {
          ok: false,
          canTakeover: false,
          message: "Telegram leadership changed during polling startup.",
        };
      }
      if (!isCurrent()) return cancelled;
      deps.onTransportAvailabilityChanged?.();
      deps.updateStatus(ctx);
      const staleSuffix = acquired.replacedStale ? " Replaced stale lock." : "";
      return { ok: true, message: `Telegram bridge connected.${staleSuffix}` };
    },
    prepareConnection,
    stop,
    captureStop() {
      const generation = pollingGeneration;
      const isCurrent = () => generation === pollingGeneration;
      return {
        isCurrent,
        async stop() {
          if (!isCurrent())
            throw new Error(
              "Telegram disconnect was superseded by a new connection.",
            );
          return stop();
        },
      };
    },
    suspend: suspendPolling,
    captureTransportAuthority(ctx) {
      const generation = pollingGeneration;
      const current = () =>
        generation === pollingGeneration &&
        activeContext === ctx &&
        !ownershipStop &&
        (deps.isContextCurrent?.(ctx) ?? true) &&
        deps.lock.owns(snapshotLockContext(ctx));
      return current() ? current : undefined;
    },
    captureCurrentTransportAuthority() {
      const ctx = activeContext, generation = pollingGeneration, sessionId = activeSessionId;
      let lost = false;
      let epoch: number | string | undefined;
      try { epoch = deps.lock.getOwnedLeaderEpoch(); }
      catch { if (ctx !== undefined && generation === pollingGeneration) artifactTransportRevoked = true; return undefined; }
      if (ctx !== undefined && epoch === undefined && startupsInFlight === 0) artifactTransportRevoked = true;
      if (ctx === undefined || epoch === undefined || !deps.isContextCurrent || !deps.getSessionId || !sessionId ||
          artifactTransportRevoked || ownershipStop || suspensionsInFlight !== 0 || startupsInFlight !== 0) return undefined;
      const current = (): boolean => {
        if (lost) return false;
        try {
          lost = artifactTransportRevoked || generation !== pollingGeneration || activeContext !== ctx ||
            !!ownershipStop || suspensionsInFlight !== 0 || startupsInFlight !== 0 ||
            !deps.isContextCurrent!(ctx) || deps.getSessionId!(ctx) !== sessionId ||
            !deps.lock.owns(snapshotLockContext(ctx)) || deps.lock.getOwnedLeaderEpoch() !== epoch;
        } catch { lost = true; }
        if (lost && generation === pollingGeneration && activeContext === ctx) artifactTransportRevoked = true;
        return !lost;
      };
      return current() ? current : undefined;
    },
    isSuspended: () =>
      suspendedGeneration === pollingGeneration &&
      suspensionsInFlight === 0 &&
      startupsInFlight === 0 &&
      !sessionAutoStartRun &&
      !ownershipStop,
    onPersistentConflict: async (ctx, count, worker) => {
      if (activeContext === undefined || ownershipStop) return;
      if (!(deps.isContextCurrent?.(ctx) ?? activeContext === ctx)) return;
      const scope = worker && deps.lock.getStorageScope();
      if (worker && !scope) throw new Error("Worker conflict storage scope is unavailable.");
      activeContext = undefined;
      const generation = ++pollingGeneration;
      stopOwnershipWatcher();
      deps.transportMonitor?.stop();
      let ownership = "unverifiable";
      const cleanupErrors: string[] = [];
      try {
        ownership = deps.lock.owns(snapshotLockContext(ctx)) ? "owned" : "lost";
      } catch (error) {
        cleanupErrors.push(String(error));
      }
      const teardown = teardownOwner("persistent-conflict", error => {
        ownership = "unverifiable";
        cleanupErrors.push(String(error));
      }, worker && scope ? { ...worker, scopeKey: storageScopeKey(scope) } : undefined);
      deps.onTransportAvailabilityChanged?.();
      await teardown;
      deps.recordRuntimeEvent?.(
        "polling",
        ownership === "lost"
          ? "Telegram transport stopped: local ownership lost; check for another Pi instance."
          : "Telegram transport stopped: competing getUpdates client or ownership mismatch.",
        {
          phase: "persistent-conflict",
          count,
          ownership,
          ...(cleanupErrors.length ? { cleanupErrors } : {}),
        },
      );
      if (generation === pollingGeneration && deps.isContextCurrent?.(ctx) !== false) deps.updateStatus(ctx);
    },
    onSessionStart: async (_event, ctx) => {
      if (!deps.hasBotToken()) return;
      if (!canStartPolling(ctx)) return;
      const ownsCurrentLock = deps.lock.owns(ctx);
      const state = deps.lock.getState();
      const sessionId = deps.getSessionId?.(ctx);
      let automaticStartup: TelegramAutomaticStartup | undefined;
      if (!ownsCurrentLock && state.kind === "stale" && state.lock.cwd === ctx.cwd) automaticStartup = "same-cwd";
      else if (!ownsCurrentLock && sessionId && deps.canAutoStartSession && (state.kind === "inactive" || state.kind === "stale"))
        automaticStartup = "exact-thread";
      const canHandoffSameProcess =
        !ownsCurrentLock && state.kind === "active-here" &&
        (!state.lock.cwd || state.lock.cwd === ctx.cwd);
      const canRestoreRememberedFollower =
        !ownsCurrentLock && state.kind === "active-elsewhere" &&
        deps.restoreFollowerWithOwner !== undefined;
      if (
        !ownsCurrentLock &&
        !automaticStartup &&
        !canHandoffSameProcess &&
        !canRestoreRememberedFollower
      ) {
        return;
      }
      if (deps.isContextCurrent?.(ctx) === false) return;
      const scope = deps.lock.getStorageScope(), scopeKey = scope && storageScopeKey(scope);
      const blockedByRefusal = () => {
        if (!hasUnconfirmedStartupDrain(scope)) return false;
        deps.recordRuntimeEvent?.("lock", "Telegram automatic startup skipped: startup drain was not confirmed.", {
          phase: "auto-start-skip", reason: "startup-drain-unconfirmed",
        });
        return true;
      };
      if (blockedByRefusal()) return;
      const generation = ++pollingGeneration;
      // An elected startup can consume its own Config cursor before getMe.
      // Keep rollback armed across that exact cutover, not other Config edits.
      const configCurrent = deps.captureConfigScope?.(scope?.profile, automaticStartup ? { allowCursorCutover: true } : undefined);
      const storageCurrent = deps.captureStorageScope?.(scope);
      let sessionLost = false;
      const isCurrent = () => {
        if (sessionLost) return false;
        if (generation !== pollingGeneration || !(deps.isContextCurrent?.(ctx) ?? true) || deps.getSessionId?.(ctx) !== sessionId)
          sessionLost = true;
        return !sessionLost;
      };
      const startedAtMs = Date.now();
      deps.recordRuntimeEvent?.("lock", "Telegram auto-start scheduled", {
        phase: "auto-start-scheduled",
        mode: canRestoreRememberedFollower ? "follower-restore" : "leader", sessionId,
        origin: canHandoffSameProcess ? "same-process" : automaticStartup === "same-cwd" ? "stale-same-cwd" : ownsCurrentLock ? "owned" : state.kind,
      });
      const joined = releasing;
      const run = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const outcome = joined ?? releasing;
        if (ownershipStop) await ownershipStop;
        const selectedCurrent = () => {
          if (!isCurrent() || configCurrent?.() === false || storageCurrent?.() === false) return false;
          const current = deps.lock.getStorageScope();
          return current?.path === scope?.path && current?.profile === scope?.profile;
        };
        if (outcome?.startupDrainRefusal || !selectedCurrent() || blockedByRefusal()) return;
        if (scope) deps.assertConnectionAdmission?.(scope.path, { selected: scope.profile });
        if (!selectedCurrent()) return;
        if (
          canRestoreRememberedFollower &&
          state?.kind === "active-elsewhere"
        ) {
          const restored = await deps.restoreFollowerWithOwner?.(
            ctx,
            state.lock,
          );
          if (!isCurrent()) return;
          if (!restored) {
            deps.recordRuntimeEvent?.(
              "lock",
              "Telegram follower auto-connect did not restore this session.",
              { phase: "follower-auto-connect-unavailable" },
            );
            return;
          }
          deps.onTransportAvailabilityChanged?.();
          deps.updateStatus(ctx);
          deps.recordRuntimeEvent?.(
            "bus",
            "Telegram follower auto-connect completed",
            { phase: "follower-auto-connect" },
          );
          return;
        }
        if (automaticStartup && deps.canAutoStartSession) {
          if (!selectedCurrent()) return;
          const allowed = await deps.canAutoStartSession(ctx, automaticStartup);
          if (!selectedCurrent() || blockedByRefusal()) return;
          if (allowed !== true) {
            deps.recordRuntimeEvent?.("lock", "Telegram automatic startup skipped: no binding for this session.", {
              phase: "auto-start-skip", reason: "session-binding-unavailable", sessionId,
            });
            return;
          }
        }
        let owner = state.kind === "active-here" ? state.lock : undefined;
        if (automaticStartup || canHandoffSameProcess) {
          const pending = acquireForStart(
            ctx,
            canHandoffSameProcess
              ? { force: true, expectedOwner: state?.lock }
              : { automaticResume: true, expectedOwner: state?.kind === "stale" ? state.lock : undefined },
            () => selectedCurrent() && !hasUnconfirmedStartupDrain(scope),
          );
          const acquired = pending instanceof Promise ? await pending : pending;
          if (!selectedCurrent() || blockedByRefusal() || !acquired) return;
          if (!acquired.ok) {
            deps.recordRuntimeEvent?.("lock", "Telegram automatic startup did not acquire transport.", {
              phase: "auto-start-skip", reason: "owner-not-replaceable", sessionId,
            });
            return;
          }
          owner = acquired.lock;
        }
        if (!owner || !selectedCurrent()) return;
        if (!(await runOwnedPollingStart(ctx, { automaticStartup }, selectedCurrent, owner, scopeKey))) return;
        if (!isCurrent()) return;
        deps.onTransportAvailabilityChanged?.();
        deps.updateStatus(ctx);
        deps.recordRuntimeEvent?.("lock", "Telegram auto-start completed", {
          phase: "auto-start-complete", sessionId,
          durationMs: Date.now() - startedAtMs,
        });
      })()
        .catch((error) => {
          deps.recordRuntimeEvent?.("lock", error, { phase: "auto-start" });
        })
        .finally(() => {
          if (sessionAutoStartRun === run) sessionAutoStartRun = undefined;
        });
      sessionAutoStartRun = run;
    },
    registerFollowerWithOwner: deps.registerFollowerWithOwner
      ? async (ctx, owner, options) => {
          const registered = await deps.registerFollowerWithOwner?.(ctx, owner, options);
          if (registered === true) deps.updateStatus(ctx);
          return registered === "pending" ? "pending" : registered === true;
        }
      : undefined,
    restoreFollowerWithOwner: deps.restoreFollowerWithOwner
      ? async (ctx, owner) => {
          const restored = await deps.restoreFollowerWithOwner?.(ctx, owner);
          if (restored) deps.updateStatus(ctx);
          return restored === true;
        }
      : undefined,
    stopFollowerRegistration: deps.stopFollowerRegistration,
  };
}
