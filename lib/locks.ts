/**
 * Telegram singleton lock helpers
 * Zones: telegram ownership, filesystem, transport authority
 * Owns filesystem authority, private kernel admission, atomic runtime-section publication and Telegram bridge ownership semantics
 */

import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { release as osRelease } from "node:os";
import { fileURLToPath } from "node:url";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  type Stats,
  type BigIntStats,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  isTelegramSessionPollingJournalPath,
  resolveTelegramOwnersPath,
  resolveTelegramSessionPollingJournalPath,
  resolveTelegramStatePath,
  resolveTelegramUpdateJournalPathForProfile,
} from "./paths.ts";
import {
  createTelegramEventLoopLagMonitor,
  recordTelegramSyncBlock,
} from "./loop-lag.ts";
import { isProcessAlive } from "./process-identity.ts";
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
  force?: boolean;
  expectedOwner?: TelegramLockEntry;
  election?: boolean;
  /** Automatic resume may replace only this absent/dead observation, never a quiet live PID. */
  automaticResume?: boolean;
  /** Bus-proven unresponsive owner: treated as stale only while it is still exactly the current owner. */
  unresponsiveOwner?: TelegramLockEntry;
}

type TelegramLockAcquireResult =
  | { ok: true; lock: TelegramLockEntry; replacedStale: boolean }
  | { ok: false; lock: TelegramLockEntry };

export type TelegramOwnedStatePublicationResult<T> =
  { committed: false } | { committed: true; result: T };

export interface TelegramLockRuntime<TContext extends TelegramLockContext> {
  acquire: (
    ctx: TContext,
    options?: TelegramLockAcquireOptions,
  ) => TelegramLockAcquireResult;
  release: () => TelegramLockState;
  getState: () => TelegramLockState;
  /** Read-only original foreign owner/profile/endpoint scope; never polling acquisition or takeover authority. */
  captureFollowerRegistrationScope: (owner: TelegramLockEntry) => () => boolean;
  /** Selected consolidated storage coordinates; undefined for the independent legacy owners file. */
  getStorageScope: () => { path: string; profile: string } | undefined;
  getStatusLabel: () => string;
  getOwnedLeaderEpoch: () => number | string | undefined;
  owns: (ctx?: TelegramLockContext) => boolean;
  commitIfOwned: (commit: () => void) => boolean;
  /** Holds the exact owner transaction for the operation's synchronous prefix, not a returned promise's lifetime. */
  withOwnedTransport: <T>(operation: () => T) => T | undefined;
  /** Consolidated-store publication; domain reducers retain their own exact payload/CAS rules. */
  publishStateSectionIfOwned?: <T>(
    section: "workspace" | "runtime",
    mutate: TelegramRuntimeStateSectionReducer<T>,
    options: TelegramOwnedStatePublicationOptions,
  ) => TelegramOwnedStatePublicationResult<T>;
  refresh: (ctx?: TelegramLockContext) => boolean;
  /** The polling journal named by owners.json for this key, owned or not. */
  getJournalPath: () => string | undefined;
}

interface TelegramLockOwnershipGuard<TContext extends TelegramLockContext> {
  ownsContext: (ctx: TContext) => boolean;
}

interface TelegramLockContextStore<TContext extends TelegramLockContext> {
  get: () => TContext | undefined;
}

interface TelegramLockRuntimeOptions {
  key?: string | (() => string | undefined);
  locksPath?: string;
  /** Consolidated version-2 state envelope; exclusive with `locksPath`. */
  statePath?: string;
  stateTransaction?: TelegramRuntimeStateTransaction;
  assertStateAuthority?: (path: string) => void;
  /** A retired Workspace format may block transport even when the shared envelope is valid. */
  assertWorkspaceCanActivate?: (workspace: unknown) => void;
  statePublication?: Pick<
    TelegramRuntimeStatePublicationOptions,
    "onPublicationBoundary" | "publishRename"
  >;
  /** Read-only ownership file of releases that used another directory; a live fresh owner there blocks acquisition. */
  legacyLocksPath?: string;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
  instanceId?: string;
  busSocketPath?: string;
  busSecret?: string;
  getNowMs?: () => number;
  mintLeaderEpoch?: () => number | string;
  runtimeGeneration?: number;
  staleHeartbeatMs?: number;
  /** First leader without an inherited pointer names the polling journal it creates. */
  createJournalPath?: (ctx: TelegramLockContext) => string | undefined;
}

/**
 * Leader polling journal: the path owners.json names, else the session that would host it on acquisition.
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
    resolve(profileName?: string): string {
      const named = deps.getNamedJournalPath();
      if (
        named &&
        (isTelegramSessionPollingJournalPath(named) ||
          named === resolveTelegramUpdateJournalPathForProfile(profileName))
      )
        return named;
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

function telegramLegacyTransactionBarrierBody(path: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || resolve(path) !== path || !basename(path).endsWith(".transaction"))
    throw new Error("Telegram legacy transaction barrier requires an exact absolute transaction path.");
  // This record deliberately has no legacy owner shape, including during a partial write.
  return `pi-telegram:kernel-cutover-v1:${createHash("sha256").update(path).digest("hex")}\n`;
}

const TELEGRAM_LEGACY_CUTOVER_MARKER = "kernel-cutover-v1";

function assertLegacyBarrierDirectoryCurrent(path: string, original: BigIntStats, afterPublication = false): void {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || !isTelegramOwnerPrivate(current) || current.dev !== original.dev || current.ino !== original.ino ||
      (!afterPublication && (current.mtimeNs !== original.mtimeNs || current.ctimeNs !== original.ctimeNs)))
    throw new Error("Telegram legacy transaction barrier directory changed.");
}

function readLegacyBarrierDirectory(path: string, original: BigIntStats): { marker: boolean; owner?: string } {
  if (!original.isDirectory() || !isTelegramOwnerPrivate(original))
    throw new Error("Telegram legacy transaction barrier directory is not private.");
  const dir = opendirSync(path, { bufferSize: 3 });
  let marker = false, owner: string | undefined;
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (entry.isFile() && entry.name === TELEGRAM_LEGACY_CUTOVER_MARKER && !marker) marker = true;
      else if (entry.isFile() && TELEGRAM_TRANSACTION_OWNER_PATTERN.test(entry.name) && !owner) owner = entry.name;
      else throw new Error("Telegram legacy transaction barrier directory has an unsupported layout.");
    }
  } finally { dir.closeSync(); }
  assertLegacyBarrierDirectoryCurrent(path, original);
  return { marker, owner };
}

function assertTelegramLegacyTransactionBarrier(path: string, expected: string): void {
  const original = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (original?.isDirectory()) {
    const { marker } = readLegacyBarrierDirectory(path, original);
    if (marker && readTelegramPrivateFile(join(path, TELEGRAM_LEGACY_CUTOVER_MARKER), expected.length) === expected) {
      assertLegacyBarrierDirectoryCurrent(path, original);
      return;
    }
  } else if (readTelegramPrivateFile(path, expected.length) === expected) return;
  throw new Error("Telegram legacy transaction barrier is missing or does not match this path.");
}

/**
 * Close one legacy admission pathname during authorized cold maintenance.
 * Drain predecessor processes and exclude relaunch first; this marker only closes future entry.
 * An explicit directory conversion adds one marker to a supported damaged guard without replacing its pathname or bytes.
 */
export function installTelegramLegacyTransactionBarrier(
  path: string,
  isMaintenanceCurrent: () => boolean,
  options: { allowDamagedDirectory?: true } = {},
): "installed" | "already-installed" {
  const expected = telegramLegacyTransactionBarrierBody(path);
  const assertMaintenance = () => {
    if (isMaintenanceCurrent() !== true)
      throw new Error("Telegram legacy transaction barrier requires current cold maintenance authority.");
  };
  assertMaintenance();
  const existing = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  let destination = path, retainedOwner = false;
  if (existing?.isDirectory() && options.allowDamagedDirectory === true) {
    const { marker, owner } = readLegacyBarrierDirectory(path, existing);
    if (marker) {
      assertTelegramLegacyTransactionBarrier(path, expected);
      assertMaintenance();
      return "already-installed";
    }
    retainedOwner = owner !== undefined;
    destination = join(path, TELEGRAM_LEGACY_CUTOVER_MARKER);
  } else if (!existing) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertMaintenance();
  if (retainedOwner) {
    let invalid = false;
    try { readLockTransactionOwner(path); }
    catch (error) {
      if (!(error instanceof TelegramFileTransactionGuardError) || error.reason !== "invalid-owner") throw error;
      invalid = true;
    }
    if (!invalid) throw new Error("Telegram legacy transaction barrier cannot convert a verifiable or changing owner.");
  }
  if (destination !== path) assertLegacyBarrierDirectoryCurrent(path, existing!);
  try {
    // Exclusive creation refuses overlap. A partial marker blocks legacy entry but cannot admit the successor.
    writeFileSync(destination, expected, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "EEXIST") throw error;
    assertTelegramLegacyTransactionBarrier(path, expected);
    assertMaintenance();
    return "already-installed";
  }
  if (destination !== path) assertLegacyBarrierDirectoryCurrent(path, existing!, true);
  assertTelegramLegacyTransactionBarrier(path, expected);
  assertMaintenance();
  return "installed";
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

/** Private per-resource port; callers own immutable anchor placement and backend admission.
 * Kernel exclusion grants no reset, old-writer closure or authority to select cutover mode. */
export interface TelegramFileTransactionKernel {
  readonly anchorPath: string;
  readonly signal?: AbortSignal;
  tryAcquire(anchorPath: string): object | undefined;
  release(lease: object): boolean;
}

export interface TelegramFileTransactionKernelBackend extends Readonly<Pick<TelegramFileTransactionKernel, "tryAcquire" | "release">> {
  readonly backendKind: string;
  readonly napi: 8;
}

export class TelegramKernelBackendError extends Error {
  readonly code = "kernel-backend-refused";
  readonly reason: "unsupported-host" | "invalid-distribution" | "load-failed";
  constructor(reason: TelegramKernelBackendError["reason"], options?: ErrorOptions) {
    super(`Telegram kernel backend ${reason}.`, options);
    this.name = "TelegramKernelBackendError";
    this.reason = reason;
  }
}

/** Package code, not runtime state: bounded descriptor read with observed path continuity. No ancestry/hostile-updater proof. */
function readTelegramKernelAsset(path: string, limit: number) {
  const original = lstatSync(path);
  const matches = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.dev === original.dev && stat.ino === original.ino &&
    stat.size === original.size && stat.mtimeMs === original.mtimeMs && stat.ctimeMs === original.ctimeMs;
  if (!matches(original) || original.size <= 0 || original.size > limit) throw new Error("Invalid kernel package file.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    if (!matches(fstatSync(fd))) throw new Error("Kernel package file changed before reading.");
    const buffer = Buffer.alloc(original.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== original.size || !matches(fstatSync(fd))) throw new Error("Kernel package file changed during reading.");
    bytes = buffer.subarray(0, length);
  } finally { closeSync(fd); }
  const recheck = () => { if (!matches(lstatSync(path))) throw new Error("Kernel package file identity changed."); };
  recheck();
  return { bytes, recheck };
}

/** Explicit private admission only. No default caller, resource creation, recovery, downloads or native compilation. */
export function loadTelegramFileTransactionKernelBackend(): TelegramFileTransactionKernelBackend {
  const atLeast = (value: unknown, floor: readonly [number, number, number]) => {
    const match = typeof value === "string" && /^(\d+)\.(\d+)(?:\.(\d+))?$/u.exec(value);
    if (!match) return false;
    const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3] ?? 0);
    return [major, minor, patch].every(Number.isSafeInteger) &&
      (major > floor[0] || major === floor[0] && (minor > floor[1] || minor === floor[1] && patch >= floor[2]));
  };
  try {
    if (process.release.name !== "node" || process.versions.electron || process.versions.bun || process.arch !== "x64" ||
        !["linux", "darwin", "win32"].includes(process.platform) || !atLeast(process.versions.node, [22, 19, 0]) ||
        !/^\d+$/u.test(process.versions.napi ?? "") || !Number.isSafeInteger(Number(process.versions.napi)) || Number(process.versions.napi) < 8)
      throw new Error("Unsupported Node/platform/ABI tuple.");
    if (process.platform === "linux") {
      const report: unknown = process.report?.getReport();
      if (!runtimeStateRecord(report) || !runtimeStateRecord(report.header) || !atLeast(report.header.glibcVersionRuntime, [2, 28, 0]))
        throw new Error("Kernel backend requires the qualified GLIBC baseline.");
    } else if (!atLeast(osRelease(), process.platform === "darwin" ? [20, 0, 0] : [10, 0, 0])) {
      throw new Error("Unsupported kernel OS baseline.");
    }
  } catch (cause) { throw new TelegramKernelBackendError("unsupported-host", { cause }); }
  let loading = false;
  try {
    // Both declared code layouts use one package-level image, outside the replaceable dist tree.
    const assetPath = new URL(import.meta.url).pathname.endsWith("/dist/lib/locks.js") ? "../../native/" : "../native/";
    const directory = fileURLToPath(new URL(assetPath, import.meta.url));
    const catalog = readTelegramKernelAsset(join(directory, "catalog.json"), 16384);
    const index: unknown = JSON.parse(catalog.bytes.toString("utf8"));
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
    if (!runtimeStateRecord(index) || index.version !== 1 || !isHash(index.sourceSha256) || !runtimeStateRecord(index.targets) ||
        Object.keys(index.targets).sort().join(",") !== "darwin-x64,linux-x64,win32-x64") throw new Error("Invalid kernel catalog.");
    const entry = index.targets[`${process.platform}-x64`];
    if (!runtimeStateRecord(entry) || !isHash(entry.binarySha256) || !isHash(entry.manifestSha256)) throw new Error("Invalid kernel target identity.");
    const base = join(directory, "prebuilds", `${process.platform}-x64`);
    const manifest = readTelegramKernelAsset(join(base, "manifest.json"), 16384);
    if (hash(manifest.bytes) !== entry.manifestSha256) throw new Error("Kernel manifest identity mismatch.");
    const metadata: unknown = JSON.parse(manifest.bytes.toString("utf8"));
    const kind = `pi-telegram-kernel-v1-${process.platform}`;
    if (!runtimeStateRecord(metadata) || metadata.version !== 1 || metadata.backendKind !== kind || metadata.napi !== 8 ||
        metadata.platform !== process.platform || metadata.arch !== "x64" || metadata.minimumNode !== "22.19.0" ||
        !runtimeStateRecord(metadata.source) || metadata.source.file !== "locks.c" || metadata.source.sha256 !== index.sourceSha256 ||
        !Number.isSafeInteger(metadata.source.bytes) || (metadata.source.bytes as number) <= 0 || (metadata.source.bytes as number) > 1048576 ||
        !runtimeStateRecord(metadata.binary) || metadata.binary.file !== "locks.node" || metadata.binary.sha256 !== entry.binarySha256)
      throw new Error("Kernel manifest ABI/source tuple mismatch.");
    const binaryPath = join(base, `${entry.binarySha256}.node`);
    const image = readTelegramKernelAsset(binaryPath, 10 * 1024 * 1024);
    if (image.bytes.length !== metadata.binary.bytes || hash(image.bytes) !== entry.binarySha256) throw new Error("Kernel image identity mismatch.");
    const recheck = () => { catalog.recheck(); manifest.recheck(); image.recheck(); };
    recheck();
    loading = true;
    // Content-addressed names avoid reusing an old require-cache entry for changed bytes. Never clear or replay that cache.
    const native: unknown = createRequire(import.meta.url)(binaryPath);
    recheck();
    if (!runtimeStateRecord(native) || Reflect.ownKeys(native).sort().join(",") !== "backendKind,napi,release,tryAcquire")
      throw new Error("Unexpected kernel module exports.");
    const fields = Object.getOwnPropertyDescriptors(native);
    if (fields.backendKind?.value !== kind || fields.napi?.value !== 8 ||
        typeof fields.tryAcquire?.value !== "function" || typeof fields.release?.value !== "function") throw new Error("Invalid kernel module ABI.");
    const acquire = fields.tryAcquire.value as TelegramFileTransactionKernel["tryAcquire"], release = fields.release.value as TelegramFileTransactionKernel["release"];
    return Object.freeze({ backendKind: kind, napi: 8 as const,
      tryAcquire: (path: string) => Reflect.apply(acquire, native, [path]) as object | undefined,
      release: (lease: object) => Reflect.apply(release, native, [lease]) as boolean });
  } catch (cause) { throw new TelegramKernelBackendError(loading ? "load-failed" : "invalid-distribution", { cause }); }
}

export class TelegramFileTransactionKernelError extends Error {
  readonly code = "kernel-transaction-refused";
  readonly resource: string;
  readonly reason: "busy" | "invalid-port" | "acquire-failed" | "release-unconfirmed";
  readonly phase: "acquire" | "release";
  constructor(
    resource: string,
    reason: TelegramFileTransactionKernelError["reason"],
    phase: TelegramFileTransactionKernelError["phase"],
    options?: ErrorOptions,
  ) {
    super(`Telegram kernel transaction ${reason} during ${phase}: ${resource}`, options);
    this.name = "TelegramFileTransactionKernelError";
    this.resource = resource;
    this.reason = reason;
    this.phase = phase;
  }
}

export interface TelegramFileTransactionOptions {
  /** Dormant until an admitted backend is supplied; no default loader or recovery activation. */
  kernel?: TelegramFileTransactionKernel;
  /** Explicit cutover selection, established independently of the marker. Missing proof never falls back to legacy. */
  requireLegacyBarrier?: true;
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
        throw new Error(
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
  const kernel = options.kernel, requireBarrier = options.requireLegacyBarrier;
  if (requireBarrier !== undefined && (requireBarrier !== true || !kernel))
    throw new TelegramFileTransactionKernelError(transactionPath, "invalid-port", "acquire");
  if (!kernel) return withLegacyFileTransaction(transactionPath, operation, options);
  const barrierBody = requireBarrier ? telegramLegacyTransactionBarrierBody(transactionPath) : undefined;
  const { anchorPath, signal, tryAcquire, release } = kernel;
  // This is lexical validation only, not proof of stable ancestry or writer closure.
  const guard = resolve(transactionPath), anchor = typeof anchorPath === "string" ? resolve(anchorPath) : "";
  const placement = relative(guard, anchor);
  if (typeof anchorPath !== "string" || !isAbsolute(anchorPath) || anchorPath.includes("\0") ||
      !placement || (!isAbsolute(placement) && placement !== ".." && !placement.startsWith(`..${sep}`)) ||
      typeof tryAcquire !== "function" || typeof release !== "function")
    throw new TelegramFileTransactionKernelError(transactionPath, "invalid-port", "acquire");
  signal?.throwIfAborted();
  let lease: object | undefined;
  try { lease = tryAcquire.call(kernel, anchorPath); }
  catch (cause) { throw new TelegramFileTransactionKernelError(transactionPath, "acquire-failed", "acquire", { cause }); }
  if (lease === undefined) throw new TelegramFileTransactionKernelError(transactionPath, "busy", "acquire");
  if (!lease || typeof lease !== "object" || "then" in lease)
    throw new TelegramFileTransactionKernelError(transactionPath, "invalid-port", "acquire");
  let failed = false, operationError: unknown;
  try {
    signal?.throwIfAborted();
    if (barrierBody !== undefined) {
      assertTelegramLegacyTransactionBarrier(transactionPath, barrierBody);
      signal?.throwIfAborted();
      return operation();
    }
    return withLegacyFileTransaction(transactionPath, () => {
      signal?.throwIfAborted();
      return operation();
    }, options);
  } catch (error) {
    failed = true; operationError = error;
    throw error;
  } finally {
    try {
      // One attempt only. False, a thrown error or a Promise is not positive retirement.
      if (release.call(kernel, lease) !== true) throw new Error("Kernel lease retirement lacks a positive acknowledgement.");
    } catch (cause) {
      throw new TelegramFileTransactionKernelError(transactionPath, "release-unconfirmed", "release", {
        cause: failed ? new AggregateError([operationError, cause], "Transaction and kernel retirement both failed.") : cause,
      });
    }
  }
}

function withLegacyFileTransaction<T>(
  transactionPath: string,
  operation: () => T,
  options: TelegramFileTransactionOptions,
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

type TelegramRuntimeStateTransactionOptions = Pick<TelegramFileTransactionOptions, "recoverAbandoned">;
export type TelegramRuntimeStateTransaction = <T>(
  path: string,
  operation: () => T,
  options?: TelegramRuntimeStateTransactionOptions,
) => T;

export function withTelegramRuntimeStateTransaction<T>(
  path: string,
  operation: () => T,
  options?: TelegramRuntimeStateTransactionOptions,
): T {
  requireRuntimeStatePath(path);
  const runtime = join(dirname(path), "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  return withTelegramFileTransaction(join(runtime, `${basename(path)}.transaction`), operation, options);
}

const activeRuntimeKernelTransactions = new Set<string>();

/** Cold-maintenance and transaction port for the one shared runtime envelope, never for arbitrary journal paths. */
export function createTelegramRuntimeStateCutover(agentDir: string) {
  if (!isAbsolute(agentDir) || resolve(agentDir) !== agentDir || agentDir.includes("\0"))
    throw new Error("Telegram runtime cutover requires an exact absolute agent directory.");
  const agent = realpathSync(agentDir), tmp = join(agent, "tmp"), root = join(tmp, "pi-telegram");
  const runtime = join(root, "runtime"), guard = join(runtime, "state.json.transaction");
  const assertScope = () => {
    const aliased = (path: string) => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      return entry !== undefined && (!entry.isDirectory() || realpathSync(path) !== path);
    };
    if (realpathSync(agentDir) !== agent || [tmp, root, runtime].some(aliased))
      throw new Error("Telegram runtime cutover storage scope is unavailable or aliased.");
  };
  const directory = join(agent, "telegram-kernel-cutover"), anchorPath = join(directory, "state.lock"), modePath = join(directory, "state.mode");
  let backend: TelegramFileTransactionKernelBackend | undefined, observed = false;
  const directoryPresent = () => {
    const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!current) return false;
    observed = true;
    if (!current.isDirectory() || !isTelegramOwnerPrivate(current))
      throw new Error("Telegram runtime cutover directory is not private.");
    return true;
  };
  const anchorBody = () => {
    const anchor = lstatSync(anchorPath, { bigint: true, throwIfNoEntry: false });
    if (!anchor?.isFile() || !isTelegramOwnerPrivate(anchor) || anchor.size !== 0n || anchor.nlink !== 1n)
      throw new Error("Telegram runtime cutover anchor is unavailable or invalid.");
    const scope = createHash("sha256").update(guard).digest("hex");
    return `pi-telegram:runtime-kernel-v1:${scope}:${anchor.dev}:${anchor.ino}\n`;
  };
  const getOptions = () => ({
    kernel: { ...(backend ??= loadTelegramFileTransactionKernelBackend()), anchorPath },
    requireLegacyBarrier: true as const,
  });
  function assertMode(expected: string): void {
    assertScope();
    if (!directoryPresent() || readTelegramPrivateFile(modePath, expected.length) !== expected || anchorBody() !== expected)
      throw new Error("Telegram runtime cutover mode is incomplete or changed.");
  }
  function assertAuthority(path: string): void {
    if (!directoryPresent() && !observed) return;
    if (path !== join(root, "state.json")) throw new Error("Telegram runtime cutover storage scope changed.");
    assertMode(anchorBody());
    assertTelegramLegacyTransactionBarrier(guard, telegramLegacyTransactionBarrierBody(guard));
  }
  const runFor: TelegramRuntimeStateTransaction = (path, operation, options) => {
    if (!directoryPresent() && !observed) {
      return withTelegramRuntimeStateTransaction(path, () => {
        if (directoryPresent() || observed) throw new Error("Telegram runtime cutover began during legacy admission.");
        return operation();
      }, options);
    }
    assertScope();
    if (path !== join(root, "state.json")) throw new Error("Telegram runtime cutover storage scope changed.");
    const expected = anchorBody();
    assertMode(expected);
    const barrier = telegramLegacyTransactionBarrierBody(guard);
    assertTelegramLegacyTransactionBarrier(guard, barrier);
    const native = getOptions();
    const attempts = activeRuntimeKernelTransactions.has(anchorPath) ? 1 : TELEGRAM_LOCK_TRANSACTION_ATTEMPTS;
    return withTelegramFileTransaction(guard, () => {
      assertMode(expected);
      activeRuntimeKernelTransactions.add(anchorPath);
      try { return operation(); }
      finally { activeRuntimeKernelTransactions.delete(anchorPath); }
    }, { ...native, kernel: { ...native.kernel, tryAcquire(path) {
      // Only definite contention before entry can wait. Never replay a callback or a release.
      for (let attempt = 1; ; attempt++) {
        const lease = native.kernel.tryAcquire(path);
        if (lease !== undefined || attempt === attempts) return lease;
        assertMode(expected);
        assertTelegramLegacyTransactionBarrier(guard, barrier);
        sleepSync(TELEGRAM_LOCK_TRANSACTION_RETRY_DELAY_MS, "transaction-lock-wait");
      }
    } } });
  };
  return {
    runFor,
    assertAuthority,
    install(isMaintenanceCurrent: () => boolean): void {
      const assertMaintenance = () => {
        if (isMaintenanceCurrent() !== true) throw new Error("Telegram runtime cutover requires current cold maintenance authority.");
      };
      assertScope();
      assertMaintenance();
      // Admit the existing backend before publishing a durable startup refusal.
      const options = getOptions();
      assertMaintenance();
      if (!directoryPresent()) {
        if (observed) throw new Error("Telegram runtime cutover directory disappeared.");
        try { mkdirSync(directory, { mode: 0o700 }); }
        catch (error) { if ((error as { code?: unknown })?.code !== "EEXIST") throw error; }
      }
      if (!directoryPresent()) throw new Error("Telegram runtime cutover directory disappeared.");
      const retainedMode = lstatSync(modePath, { throwIfNoEntry: false });
      if (!retainedMode) {
        try { writeFileSync(anchorPath, "", { flag: "wx", mode: 0o600 }); }
        catch (error) { if ((error as { code?: unknown })?.code !== "EEXIST") throw error; }
      }
      const expected = anchorBody();
      assertScope();
      // Retained mode may be re-observed, but a missing barrier after completion needs its own recovery protocol.
      if (retainedMode) assertMode(expected);
      else installTelegramLegacyTransactionBarrier(guard, isMaintenanceCurrent, { allowDamagedDirectory: true });
      withTelegramFileTransaction(guard, () => {
        assertMaintenance();
        if (anchorBody() !== expected) throw new Error("Telegram runtime cutover anchor changed.");
        try { writeFileSync(modePath, expected, { flag: "wx", mode: 0o600 }); }
        catch (error) { if ((error as { code?: unknown })?.code !== "EEXIST") throw error; }
        assertMode(expected);
        assertMaintenance();
      }, options);
    },
    run<T>(operation: () => T, options?: TelegramRuntimeStateTransactionOptions): T {
      assertScope();
      return runFor(join(root, "state.json"), operation, options);
    },
  };
}

/** Keep one lazily captured cutover owner across the extension's envelope consumers and transport observations. */
export function createTelegramRuntimeStateAccess(agentDir: string) {
  let cutover: ReturnType<typeof createTelegramRuntimeStateCutover> | undefined;
  const getCutover = () => (cutover ??= createTelegramRuntimeStateCutover(agentDir));
  const transact: TelegramRuntimeStateTransaction = (path, operation, options) => getCutover().runFor(path, operation, options);
  return { transact, assertAuthority: (path: string) => getCutover().assertAuthority(path) };
}

/** Defensive refusal of a live recorded PID, not a complete census or proof that the operator drained writers. */
export function prepareTelegramRuntimeStateColdCutover(agentDir: string): void {
  const cutover = createTelegramRuntimeStateCutover(agentDir);
  const statePath = resolveTelegramStatePath(agentDir);
  cutover.install(() => {
    const source = readTelegramRuntimeSource(statePath);
    if (source === undefined) return true;
    let value: unknown;
    try { value = JSON.parse(source); }
    catch { return true; } // The operator's cold exclusion, not unreadable metadata, is the prerequisite.
    if (!runtimeStateRecord(value) || !runtimeStateRecord(value.profiles)) return true;
    for (const sections of Object.values(value.profiles)) {
      if (!runtimeStateRecord(sections) || !runtimeStateRecord(sections.transport)) continue;
      const pid = sections.transport.pid;
      if (isLockTransactionPid(pid) && isProcessAlive(pid))
        throw new Error("A live process is still recorded as a Telegram transport owner. Cold cutover refused.");
    }
    return true;
  });
}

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
  constructor(
    code: TelegramRuntimeStateError["code"],
    message: string,
    options?: ErrorOptions & { readCondition?: TelegramRuntimeStateReadCondition },
  ) {
    super(message, options);
    this.name = "TelegramRuntimeStateError";
    this.code = code;
    this.readCondition = options?.readCondition;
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
/** Private single-link regular file read with identity continuity; initial absence only is positive. */
function readTelegramRuntimeSource(path: string): string | undefined {
  requireRuntimeStatePath(path);
  let source: string;
  let observed = false;
  try {
    const stat = lstatSync(path);
    observed = true;
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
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
      if (readCondition)
        throw new TelegramRuntimeStateError(
          "invalid",
          "Telegram runtime state identity changed before reading.",
          { readCondition },
        );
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

function assertRuntimeWorkspaceActivation(
  value: unknown,
  assertWorkspace: ((workspace: unknown) => void) | undefined,
): void {
  if (!assertWorkspace || !runtimeStateRecord(value) || !runtimeStateRecord(value.profiles)) return;
  for (const sections of Object.values(value.profiles))
    if (runtimeStateRecord(sections)) assertWorkspace(sections.workspace);
}

/** Caller must have stopped every writer; the guarded read also refuses a still-live recorded transport PID. */
export function inspectStoppedTelegramRuntimeState(
  agentDir: string,
  inspectProfile: (profile: string, sections: Readonly<TelegramRuntimeStateProfile>) => void,
): void {
  const access = createTelegramRuntimeStateAccess(agentDir);
  const path = resolveTelegramStatePath(agentDir);
  access.transact(path, () => {
    const profiles = Object.entries(readTelegramRuntimeState(path).profiles);
    for (const [, sections] of profiles) {
      assertTelegramStateTransport(sections.transport);
      if (runtimeStateRecord(sections.transport) && isLockTransactionPid(sections.transport.pid) && isProcessAlive(sections.transport.pid))
        throw new Error("A live process is still recorded as a Telegram transport owner.");
    }
    for (const [profile, sections] of profiles) inspectProfile(profile, sections);
  }, { recoverAbandoned: false });
}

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
  assertCurrent?: () => void,
  transact: TelegramRuntimeStateTransaction = withTelegramRuntimeStateTransaction,
  assertWorkspaceCanActivate?: (workspace: unknown) => void,
): boolean {
  requireRuntimeStatePath(path);
  assertCurrent?.();
  const runtimeDir = join(dirname(path), "runtime");
  return transact(
    path,
    () => {
      assertCurrent?.();
      let damaged = false;
      let decoded: unknown;
      try {
        for (const [profile, sections] of Object.entries(
          readTelegramRuntimeState(path, (value) => { decoded = value; }).profiles,
        )) {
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
      // A valid but retired Workspace also refuses. Sibling damage cannot hide it or authorize its removal.
      assertRuntimeWorkspaceActivation(decoded, assertWorkspaceCanActivate);
      assertCurrent?.();
      if (!damaged) return false;
      const tempPath = join(
        runtimeDir,
        `${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(
          tempPath,
          `${JSON.stringify({ version: 2, profiles: {} }, null, 2)}\n`,
          { encoding: "utf8", flag: "wx", mode: 0o600 },
        );
        if (!renameTelegramPathWithRetry(tempPath, path, {
          rename(from, to) {
            assertCurrent?.();
            renameSync(from, to);
          },
        }))
          throw new Error(
            "Telegram runtime state reset publication disappeared.",
          );
        assertCurrent?.();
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
  assertWorkspaceCanActivate?: (workspace: unknown) => void;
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
    if (!options.isCurrent())
      throw new TelegramRuntimeStateError(
        "authority-changed",
        "Telegram runtime state publication authority changed.",
      );
  };
  assertCurrent();
  active.add(path);
  try {
    const runtimeDir = join(dirname(path), "runtime");
    return (options.stateTransaction ?? withTelegramRuntimeStateTransaction)(
      path,
      () => {
        assertCurrent();
        const file = readTelegramRuntimeState(path);
        assertRuntimeWorkspaceActivation(file, options.assertWorkspaceCanActivate);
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
          writeFileSync(tempPath, `${JSON.stringify(file, null, 2)}\n`, {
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
): T {
  return withTelegramFileTransaction(`${locksPath}.transaction`, () => {
    const locks = readLocksForTransaction(locksPath);
    const outcome = mutate(locks);
    if (outcome.changed) writeLocks(locksPath, locks);
    return outcome.result;
  });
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

function getLockState(
  lock: TelegramLockEntry | undefined,
  pid: number,
  isAlive: (pid: number) => boolean,
  options: { nowMs?: number; staleHeartbeatMs?: number } = {},
): TelegramLockState {
  if (!lock) return { kind: "inactive" };
  if (lock.pid === pid) return { kind: "active-here", lock };
  if (
    typeof lock.heartbeatMs === "number" &&
    typeof options.nowMs === "number" &&
    typeof options.staleHeartbeatMs === "number" &&
    options.nowMs - lock.heartbeatMs > options.staleHeartbeatMs
  ) {
    return { kind: "stale", lock };
  }
  if (isAlive(lock.pid)) return { kind: "active-elsewhere", lock };
  return { kind: "stale", lock };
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

export function createTelegramLockRuntime<TContext extends TelegramLockContext>(
  options: TelegramLockRuntimeOptions = {},
): TelegramLockRuntime<TContext> {
  const key = options.key ?? TELEGRAM_LOCK_KEY;
  if (options.statePath && options.locksPath)
    throw new TelegramRuntimeStateError(
      "invalid",
      "Telegram transport must select one storage identity.",
    );
  const { statePath, stateTransaction, assertStateAuthority, assertWorkspaceCanActivate } = options;
  const locksPath = options.locksPath ?? getOwnersPath();
  const pid = options.pid ?? process.pid;
  const isAlive = options.isProcessAlive ?? isProcessAlive;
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
  const verifyStateAuthority = (path: string): boolean => {
    try { assertStateAuthority?.(path); return true; }
    catch { deliveryRevoked = true; return false; }
  };
  const readOwners = (): Record<string, unknown> => {
    if (!statePath) return readLocks(locksPath);
    if (!verifyStateAuthority(statePath)) return {};
    // Read-only ownership queries fail closed (no owner); acquisition/publication still refuse malformed state.
    // A strict read racing a concurrent atomic replace fails transiently, so retry before failing closed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const file = readTelegramRuntimeState(statePath);
        assertRuntimeWorkspaceActivation(file, assertWorkspaceCanActivate);
        const transports = Object.fromEntries(
          Object.entries(file.profiles)
            .filter(([, value]) => Object.hasOwn(value, "transport"))
            .map(([profile, value]) => [profile, value.transport]),
        );
        assertTelegramStateTransport(transports[resolveEffectiveKey()]);
        return verifyStateAuthority(statePath) ? transports : {};
      } catch {
        // Retry; a persistent failure falls through to no owner.
      }
    }
    return {};
  };
  const transactOwners = <T>(
    mutate: (locks: Record<string, unknown>) => { result: T; changed: boolean },
  ): T => {
    if (!statePath) return withLockTransaction(locksPath, mutate);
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
        stateTransaction,
        assertWorkspaceCanActivate,
        isCurrent: () => resolveEffectiveKey() === profile,
      },
    );
  };
  const readLock = () => {
    const effectiveKey = resolveEffectiveKey();
    return parseTelegramLockEntry(readOwners()[effectiveKey]);
  };
  // A live older-release leader polls the same bot from its own directory. Only identity is exposed: its bus
  // endpoint, secret and epoch belong to another protocol and must never become a follower target.
  const readLegacyOwner = (
    effectiveKey: string,
  ): TelegramLockEntry | undefined => {
    if (
      !options.legacyLocksPath ||
      options.legacyLocksPath === (statePath ?? locksPath)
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
        getLockState(legacy, -1, isAlive, stateOptions()).kind !==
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
  const withOwnedTransport = <T>(operation: () => T): T | undefined => {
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
      const result = operation();
      // External effects cannot be recalled; never acknowledge them under a changed unified owner.
      const current = !statePath || (!deliveryRevoked &&
        hasSameLockOwner(parseTelegramLockEntry(readOwners()[effectiveKey]), ownedLock));
      return { result: current ? result : undefined, changed: false };
    });
  };
  return {
    acquire: (ctx, acquireOptions = {}) =>
      transactOwners<TelegramLockAcquireResult>((locks) => {
        const effectiveKey = resolveEffectiveKey();
        const legacy = readLegacyOwner(effectiveKey);
        if (legacy)
          return {
            result: { ok: false, lock: legacy } as const,
            changed: false,
          };
        const current = parseTelegramLockEntry(locks[effectiveKey]);
        if (acquireOptions.automaticResume) {
          const expected = acquireOptions.expectedOwner;
          if (current && (!hasSameLockOwner(current, expected) || isAlive(current.pid)))
            return { result: { ok: false, lock: current } as const, changed: false };
          if (!current && expected)
            return { result: { ok: false, lock: expected } as const, changed: false };
        }
        const observedState = getLockState(
          current,
          pid,
          isAlive,
          stateOptions(),
        );
        const state: TelegramLockState =
          observedState.kind === "active-elsewhere" &&
          hasSameLockOwner(current, acquireOptions.unresponsiveOwner)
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
          !deliveryRevoked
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
        if (acquireOptions.election && current) {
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
          !acquireOptions.election &&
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
        const lock = createLockEntry(pid, ctx, {
          journalPath,
          instanceId: options.instanceId,
          busSocketPath: options.busSocketPath,
          busSecret: options.busSecret,
          mintLeaderEpoch: options.mintLeaderEpoch,
          runtimeGeneration,
        });
        locks[effectiveKey] = lock;
        ownedLockKey = effectiveKey;
        ownedLock = lock;
        deliveryRevoked = false;
        return {
          result: {
            ok: true,
            lock,
            replacedStale: state.kind === "stale",
          } as const,
          changed: true,
        };
      }),
    release: () => {
      // Withdraw local send authority even if the durable release fails.
      deliveryRevoked = true;
      return transactOwners((locks) => {
        const effectiveKey = resolveEffectiveKey();
        const state = getLockState(
          parseTelegramLockEntry(locks[effectiveKey]),
          pid,
          isAlive,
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
      });
    },
    getState: () => getLockState(readLock(), pid, isAlive, stateOptions()),
    getStorageScope: () => statePath ? { path: statePath, profile: resolveEffectiveKey() } : undefined,
    captureFollowerRegistrationScope(owner) {
      const expected = { ...owner }, profile = resolveEffectiveKey();
      let lost = false, checking = false;
      const current = () => {
        if (lost || checking) { lost = true; return false; }
        checking = true;
        try {
          if (resolveEffectiveKey() !== profile) lost = true;
          if (!lost) {
            const observed = parseTelegramLockEntry(readOwners()[profile]);
            if (!hasSameLockOwner(observed, expected) || observed?.busSocketPath !== expected.busSocketPath ||
              observed?.busSecret !== expected.busSecret || resolveEffectiveKey() !== profile) lost = true;
          }
        } catch { lost = true; }
        finally { checking = false; }
        return !lost;
      };
      current();
      return current;
    },
    getJournalPath: () =>
      readTelegramLockJournalPath(readOwners()[resolveEffectiveKey()]),
    getStatusLabel: () =>
      formatLockState(getLockState(readLock(), pid, isAlive, stateOptions())),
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
    withOwnedTransport,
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
      const isCurrent = (): boolean =>
        !deliveryRevoked &&
        resolveEffectiveKey() === profile &&
        ownedLockKey === profile &&
        hasSameLockOwner(ownedLock, expected) &&
        publication.isCurrent() &&
        hasSameLockOwner(
          parseTelegramLockEntry(readOwners()[profile]),
          expected,
        );
      if (!isCurrent()) return { committed: false };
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
        { ...publication, stateTransaction, isCurrent },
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
          ...(options.busSocketPath
            ? { busSocketPath: options.busSocketPath }
            : {}),
          ...(busSecret !== undefined ? { busSecret } : {}),
          ...(lock.journalPath ? { journalPath: lock.journalPath } : {}),
        };
      };
      // Parsed entries carry explicit `undefined` fields; compare only the published ones.
      const isCurrentEntry = (lock: TelegramLockEntry): boolean =>
        lock.leaderEpoch !== undefined &&
        isDeepStrictEqual(
          Object.fromEntries(
            Object.entries(lock).filter(([, value]) => value !== undefined),
          ),
          refreshedEntry(lock),
        );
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
      });
    },
  };
}

export function createTelegramLockOwnershipGuard<
  TContext extends TelegramLockContext,
>(lock: TelegramLockRuntime<TContext>): TelegramLockOwnershipGuard<TContext> {
  return {
    ownsContext: (ctx) => lock.owns(ctx),
  };
}

export function createTelegramDirectDeliveryOwnershipChecker<
  TContext extends TelegramLockContext,
>(deps: {
  lock: TelegramLockRuntime<TContext>;
  contextStore: TelegramLockContextStore<TContext>;
}): () => boolean {
  return () => {
    const ctx = deps.contextStore.get();
    return ctx ? deps.lock.owns(ctx) : false;
  };
}

interface TelegramLockedPollingStartOptions {
  assertAuthority?: () => void;
  force?: boolean;
  forceFreshLeaderThread?: boolean;
  /** Automatic stale-owner recovery cannot provision an unremembered Thread. */
  automaticStartup?: TelegramAutomaticStartup;
  requestedThreadName?: string;
  election?: { expectedOwner?: TelegramLockEntry; unresponsive?: boolean };
  onAcquired?: () => Promise<void> | void;
}

type TelegramLockedPollingStartResult =
  | { ok: true; message?: string; canTakeover?: false }
  | { ok: false; message: string; canTakeover?: boolean; owner?: string };

export interface TelegramLockedPollingRuntime<
  TContext extends TelegramLockContext,
> {
  start: (
    ctx: TContext,
    options?: TelegramLockedPollingStartOptions,
  ) => Promise<TelegramLockedPollingStartResult>;
  /** Explicit-connect preparation before profile teardown; does not acquire transport or grant cleanup authority. */
  prepareConnection: (ctx: TContext, isCurrent: () => boolean) => boolean;
  stop: () => Promise<string>;
  /** Capture one disconnect attempt before cleanup awaits; a newer start revokes it. */
  captureStop: () => { isCurrent: () => boolean; stop: () => Promise<string> };
  suspend: () => Promise<void>;
  isSuspended: () => boolean;
  /** Fence one owned polling generation; suspension, restart, conflict or lock loss revokes it. */
  captureTransportAuthority: (ctx: TContext) => (() => boolean) | undefined;
  /** Capture the owner's real startup context without lending it to a caller; observed loss is terminal. */
  captureCurrentTransportAuthority: () => (() => boolean) | undefined;
  onPersistentConflict: (ctx: TContext, count: number) => Promise<void>;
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
  resetDamagedState?: (assertCurrent: () => void) => boolean;
  captureConfigScope?: (profile?: string) => () => boolean;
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
  const eventLoopLagMonitor = createTelegramEventLoopLagMonitor({
    record: ({ lagMs, blocked, cpuMs }) =>
      deps.recordRuntimeEvent?.(
        "lock",
        `Telegram event loop was blocked for ${lagMs} ms.`,
        { phase: "event-loop-stall", lagMs, blocked, ...(cpuMs !== undefined ? { cpuMs } : {}) },
      ),
  });
  let activeContext: TContext | undefined;
  let activeSessionId: string | undefined;
  let artifactTransportRevoked = false;
  let ownershipCheckFailures = 0;
  let takeoverCandidate: TelegramLockEntry | undefined;
  let sessionAutoStartRun: Promise<void> | undefined;
  let pollingGeneration = 0;
  let suspendedGeneration: number | undefined;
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
      if (sessionAutoStartRun) {
        await sessionAutoStartRun;
        if (generation !== pollingGeneration) return;
        deps.stopFollowerRegistration?.();
      }
      if (ownershipStop) {
        await ownershipStop;
        return;
      }
      await deps.stopPolling();
      // Unsettled starts, overlapping stops or stale completion cannot certify quiescence.
      if (
        generation === pollingGeneration &&
        suspensionsInFlight === 1 &&
        startupsInFlight === 0
      ) {
        suspendedGeneration = generation;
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
  const runOwnedPollingStart = async (
    ctx: TContext,
    options: TelegramLockedPollingStartOptions,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    if (!isCurrent()) return false;
    // Clear first: a throwing identity read must not leave the previous session ID attached to this context.
    activeSessionId = undefined;
    activeSessionId = deps.getSessionId?.(ctx);
    artifactTransportRevoked = false;
    activeContext = ctx;
    startOwnershipWatcher(ctx);
    startupsInFlight += 1;
    try {
      if (!deps.lock.refresh(snapshotLockContext(ctx))) {
        stopOwnershipWatcher();
        return false;
      }
      await options.onAcquired?.();
      if (!isCurrent()) return false;
      await deps.startPolling(ctx, options);
    } catch (error) {
      if (!isCurrent()) return false;
      stopOwnershipWatcher();
      try {
        await deps.stopPolling();
      } catch (stopError) {
        deps.recordRuntimeEvent?.("lock", stopError, {
          phase: "startup-rollback",
        });
      }
      if (!isCurrent()) return false;
      deps.lock.release();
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
  const prepareConnection = (ctx: TContext, isCurrent: () => boolean): boolean => {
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
    try {
      const reset = deps.resetDamagedState?.(assertCurrent) ?? false;
      if (reset)
        deps.recordRuntimeEvent?.("lock", new Error(
          "Damaged Telegram runtime state was reset; previous runtime continuity was discarded.",
        ), { phase: "state-reset" });
      assertCurrent();
      return reset;
    } catch (error) {
      deps.recordRuntimeEvent?.("lock", error, { phase: "state-reset" });
      throw error;
    }
  };
  const stop = async (): Promise<string> => {
    const generation = pollingGeneration + 1;
    await suspendPolling();
    if (generation !== pollingGeneration)
      throw new Error(
        "Telegram disconnect was superseded by a new connection.",
      );
    const state = deps.lock.release();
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
        try { if (configCurrent?.() === false || storageCurrent?.() === false) lost = true; } catch { lost = true; }
        return isCurrent();
      };
      const draining = ownershipStop;
      let priorOwner: TelegramLockEntry | undefined, priorOwnerCurrent: (() => boolean) | undefined;
      if (draining) {
        const state = deps.lock.getState();
        if (state.kind === "active-elsewhere") {
          priorOwner = Object.freeze({ ...state.lock });
          priorOwnerCurrent = deps.lock.captureFollowerRegistrationScope(priorOwner);
        }
        await draining;
      }
      if (!selectedCurrent()) return cancelled;
      if (!options.election) prepareConnection(ctx, isCurrent);
      let acquired = deps.lock.acquire(ctx, {
        force: options.force,
        expectedOwner:
          options.election?.expectedOwner ??
          (options.force ? takeoverCandidate : undefined),
        election: options.election !== undefined,
        unresponsiveOwner: options.election?.unresponsive
          ? options.election.expectedOwner
          : undefined,
      });
      if (!acquired.ok && !options.election) {
        const currentState = deps.lock.getState();
        if (
          currentState.kind === "active-here" &&
          hasSameLockOwner(currentState.lock, acquired.lock)
        ) {
          acquired = deps.lock.acquire(ctx, {
            force: true,
            expectedOwner: acquired.lock,
          });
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
          if (draining && (!priorOwner || !hasSameLockOwner(priorOwner, originalOwner) ||
            priorOwner.busSocketPath !== originalOwner.busSocketPath || priorOwner.busSecret !== originalOwner.busSecret)) return cancelled;
          const ownerCurrent = priorOwnerCurrent ?? deps.lock.captureFollowerRegistrationScope(originalOwner);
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
          let observationsLeft = Math.ceil(TELEGRAM_BUS_LEADER_STALE_HEARTBEAT_MS / readinessDelayMs) + 1;
          const readiness = {
            remainingMs: getReadinessRemainingMs,
            async wait() {
              const remaining = getReadinessRemainingMs();
              if (remaining <= 0) return false;
              if (--observationsLeft <= 0) { readinessExpired = true; return false; }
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
              deps.proveOwnerUnresponsive &&
              (await deps.proveOwnerUnresponsive(unresponsiveOwner))
            ) {
              if (!registrationCurrent()) return cancelled;
              acquired = deps.lock.acquire(ctx, { unresponsiveOwner });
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
      if (!(await runOwnedPollingStart(ctx, options, isCurrent))) {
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
    onPersistentConflict: async (ctx, count) => {
      if (activeContext === undefined || ownershipStop) return;
      if (!(deps.isContextCurrent?.(ctx) ?? activeContext === ctx)) return;
      activeContext = undefined;
      pollingGeneration += 1;
      stopOwnershipWatcher();
      deps.transportMonitor?.stop();
      let ownership = "unverifiable";
      const cleanupErrors: string[] = [];
      try {
        ownership = deps.lock.owns(snapshotLockContext(ctx)) ? "owned" : "lost";
      } catch (error) {
        cleanupErrors.push(String(error));
      }
      try {
        deps.lock.release();
      } catch (error) {
        ownership = "unverifiable";
        cleanupErrors.push(String(error));
      }
      ownershipStop = Promise.resolve()
        .then(() => deps.stopPolling())
        .catch((error) => {
          cleanupErrors.push(String(error));
        })
        .finally(() => {
          ownershipStop = undefined;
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
          deps.updateStatus(ctx);
        });
      deps.onTransportAvailabilityChanged?.();
      await ownershipStop;
    },
    onSessionStart: async (_event, ctx) => {
      if (!deps.hasBotToken()) return;
      if (!canStartPolling(ctx)) return;
      const ownsCurrentLock = deps.lock.owns(ctx);
      const state = ownsCurrentLock ? undefined : deps.lock.getState();
      const sessionId = deps.getSessionId?.(ctx);
      let automaticStartup: TelegramAutomaticStartup | undefined;
      if (state?.kind === "stale" && state.lock.cwd === ctx.cwd) automaticStartup = "same-cwd";
      else if (sessionId && deps.canAutoStartSession && (state?.kind === "inactive" || state?.kind === "stale"))
        automaticStartup = "exact-thread";
      const canHandoffSameProcess =
        state?.kind === "active-here" &&
        (!state.lock.cwd || state.lock.cwd === ctx.cwd);
      const canRestoreRememberedFollower =
        state?.kind === "active-elsewhere" &&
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
      const generation = ++pollingGeneration;
      const scope = automaticStartup && deps.lock.getStorageScope();
      const configCurrent = automaticStartup && deps.captureConfigScope?.(scope?.profile);
      const storageCurrent = automaticStartup && deps.captureStorageScope?.(scope);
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
        origin: canHandoffSameProcess ? "same-process" : automaticStartup === "same-cwd" ? "stale-same-cwd" : state?.kind ?? "owned",
      });
      const run = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (ownershipStop) await ownershipStop;
        if (!isCurrent()) return;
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
          if (configCurrent?.() === false || storageCurrent?.() === false) return;
          const allowed = await deps.canAutoStartSession(ctx, automaticStartup);
          if (!isCurrent() || configCurrent?.() === false || storageCurrent?.() === false) return;
          if (allowed !== true) {
            deps.recordRuntimeEvent?.("lock", "Telegram automatic startup skipped: no binding for this session.", {
              phase: "auto-start-skip", reason: "session-binding-unavailable", sessionId,
            });
            return;
          }
        }
        if (automaticStartup || canHandoffSameProcess) {
          const acquired = deps.lock.acquire(
            ctx,
            canHandoffSameProcess
              ? { force: true, expectedOwner: state?.lock }
              : { automaticResume: true, expectedOwner: state?.kind === "stale" ? state.lock : undefined },
          );
          if (!acquired.ok) {
            deps.recordRuntimeEvent?.("lock", "Telegram automatic startup did not acquire transport.", {
              phase: "auto-start-skip", reason: "owner-not-replaceable", sessionId,
            });
            return;
          }
        }
        if (!isCurrent()) return;
        if (!(await runOwnedPollingStart(ctx, { automaticStartup }, isCurrent))) return;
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
