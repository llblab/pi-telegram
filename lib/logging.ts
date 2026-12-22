/**
 * Telegram diagnostics logs
 * Zones: telegram diagnostics, filesystem, session observability
 * Owns bounded JSONL runtime evidence files, previous-log preservation, and profile-aware log paths without becoming routing state
 */

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { TelegramFileTransactionBusyError, tryTelegramSqliteTransaction } from "./locks.ts";
import {
  resolveTelegramArtifactDirectory,
  resolveTelegramPreviousSharedRuntimeLogPath,
  resolveTelegramRuntimeLogPath,
} from "./paths.ts";
import * as Status from "./status.ts";

/** Sink shape shared with the runtime event recorder this domain already owns. */
export type TelegramFailureRecordSink = (
  category: string,
  errorOrMessage: unknown,
  details: Record<string, unknown>,
) => void;

export interface TelegramFailureRunSummary {
  signature: string;
  failedAttempts: number;
  suppressedFailures: number;
  failedForMs: number;
}

export interface TelegramFailureRunLog {
  /** Records one failure; a repeated identical failure only extends the current run and returns false. */
  record: (error: unknown, details?: Record<string, unknown>) => boolean;
  /** Closes the run after a success, emitting its single outcome record. */
  settled: () => TelegramFailureRunSummary | undefined;
  /** Ends the run without an outcome record, for a stop or replacement that reports its own outcome. */
  reset: () => void;
}

export interface TelegramFailureRunLogInput {
  category: string;
  failurePhase: string;
  outcomePhase: string;
  /** Human-readable subject for the outcome record, e.g. `follower heartbeat`. */
  label: string;
  record?: TelegramFailureRecordSink;
  /** Static context reapplied to every record of this phase, e.g. a session or profile key. */
  context?: () => Record<string, unknown>;
  getNowMs?: () => number;
}

/** Stable identity of one failure kind: errno when present, otherwise the failure text. */
export function getTelegramFailureSignature(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && code) return code;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Consecutive identical failure runs for one diagnostic phase: a repeat extends the run instead of logging again,
 * and a closing success or reset emits at most one outcome record. This never gates detection or recovery.
 */
export function createTelegramFailureRunLog(
  input: TelegramFailureRunLogInput,
): TelegramFailureRunLog {
  const getNowMs = input.getNowMs ?? Date.now;
  let run: { signature: string; suppressed: number; startedAtMs: number; details: Record<string, unknown> } | undefined;
  const emit = (errorOrMessage: unknown, details: Record<string, unknown>): void => {
    try {
      input.record?.(input.category, errorOrMessage, {
        ...(input.context?.() ?? {}),
        ...details,
      });
    } catch {
      // A diagnostic sink never converts a recorded failure into another failure.
    }
  };
  return {
    record(error, details) {
      const signature = getTelegramFailureSignature(error);
      const admitted = { ...(details ?? {}) };
      if (run?.signature === signature) {
        run.suppressed += 1;
        Object.assign(run.details, admitted);
        return false;
      }
      const previous = run;
      run = { signature, suppressed: 0, startedAtMs: getNowMs(), details: admitted };
      emit(error, {
        ...admitted,
        phase: input.failurePhase,
        failureSignature: signature,
        ...(previous
          ? {
              previousFailureSignature: previous.signature,
              previousFailedAttempts: previous.suppressed + 1,
              previousFailedForMs: getNowMs() - previous.startedAtMs,
            }
          : {}),
      });
      return true;
    },
    settled() {
      const closed = run;
      if (!closed) return undefined;
      run = undefined;
      const summary: TelegramFailureRunSummary = {
        signature: closed.signature,
        failedAttempts: closed.suppressed + 1,
        suppressedFailures: closed.suppressed,
        failedForMs: getNowMs() - closed.startedAtMs,
      };
      emit(`Telegram ${input.label} recovered after ${summary.failedAttempts} failed attempts.`, {
        ...closed.details,
        phase: input.outcomePhase,
        failureSignature: summary.signature,
        failedAttempts: summary.failedAttempts,
        suppressedFailures: summary.suppressedFailures,
        failedForMs: summary.failedForMs,
      });
      return summary;
    },
    reset() {
      run = undefined;
    },
  };
}

type TelegramLogPathInput = string | (() => string);

interface TelegramRuntimeJsonlEvent {
  at: number;
  category: string;
  message: string;
  details?: Record<string, unknown>;
}

interface TelegramRuntimeJsonlLogOptions {
  path: TelegramLogPathInput;
  previousPath: TelegramLogPathInput;
  getProfileName: () => string | undefined;
  captureAuthority: () => (() => boolean) | undefined;
  isStorageReady?: () => boolean;
  maxBytes?: number;
  getNowMs?: () => number;
  canReset?: () => boolean;
  commitReset?: (commit: () => void) => boolean;
}

interface TelegramRuntimeJsonlLog {
  reset: (reason: string, scope?: Record<string, unknown>) => void;
  resetIfScopeChanged: (
    scopeKey: string,
    reason: string,
    scope?: Record<string, unknown>,
  ) => void;
  record: (event: TelegramRuntimeJsonlEvent) => void;
}

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;

function safeJsonLine(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Error) return item.message;
    if (typeof item === "bigint") return item.toString();
    if (typeof item === "function" || typeof item === "symbol")
      return undefined;
    return item;
  });
}

interface LogEvent {
  path: string;
  previousPath: string;
  line: string;
  profile: string;
  rotationCurrent: () => boolean;
  deadline: number;
}

type LogBatch = { path: string; previousPath: string; entries: LogEvent[] };
type PendingLogRow = { bytes: number; ready: boolean; path: string; deadline: number } &
  ({ marker: () => boolean } | LogEvent);

// Diagnostics are best effort. Bound retained wire data to one rotation segment and
// independently cap small records (including captured authority and in-flight work).
const MAX_PENDING_LOG_ROWS = 1024;
const LOG_WAIT_MS = 2000;

function createLogQueue(writeBatch: (batch: LogBatch) => void, isReady = () => true) {
  let rows: PendingLogRow[] = [];
  let earliestExpiry = Infinity;
  const ready = () => {
    try { return isReady(); } catch { return false; }
  };
  let bytes = 0, inFlight = 0, running = false, scheduled = false;
  let retry: NodeJS.Timeout | undefined;
  const prune = () => {
    const now = performance.now();
    // Marker priority can reorder deadlines. A stale lower bound costs one scan, not one per refusal.
    if (now < earliestExpiry) return;
    earliestExpiry = Infinity;
    rows = rows.filter(row => {
      if (row.deadline > now) {
        earliestExpiry = Math.min(earliestExpiry, row.deadline);
        return true;
      }
      bytes -= row.bytes;
      return false;
    });
  };
  function drain() {
    if (running || retry) return;
    running = true;
    try {
      while (rows[0]?.ready) {
        if (!ready()) {
          rows = [];
          bytes = 0;
          earliestExpiry = Infinity;
          return;
        }
        const first = rows[0];
        if (performance.now() >= first.deadline) { prune(); continue; }
        let count = 1;
        if (!("marker" in first)) {
          for (; count < rows.length; count++) {
            const row = rows[count]!;
            if (!row.ready || "marker" in row || row.path !== first.path || row.previousPath !== first.previousPath) break;
          }
        }
        // Detach before calling any reentrant port, but keep charging capacity.
        const group = rows.splice(0, count);
        inFlight = count;
        let busy = false;
        try {
          const mutex = join(resolveTelegramArtifactDirectory(first.path), basename(first.path) + ".mutex.sqlite");
          const result = tryTelegramSqliteTransaction(mutex, () => {
            if (!ready()) return true;
            const now = performance.now();
            if ("marker" in first) return now >= first.deadline || first.marker();
            const entries = group.filter((row): row is PendingLogRow & LogEvent => !("marker" in row) && row.deadline > now);
            if (entries.length) writeBatch({ path: first.path, previousPath: first.previousPath, entries });
            return true;
          });
          busy = !result.acquired || !result.result;
        } catch {
          // A failed append, rotation or close may already have published. Never replay it.
        }
        inFlight = 0;
        if (busy) {
          for (const row of group) earliestExpiry = Math.min(earliestExpiry, row.deadline);
          rows.unshift(...group);
          retry = setTimeout(() => { retry = undefined; drain(); }, 5);
          retry.unref();
          break;
        }
        for (const row of group) bytes -= row.bytes;
      }
    } finally { running = false; }
  }
  const full = (size: number) => rows.length + inFlight >= MAX_PENDING_LOG_ROWS || bytes + size > DEFAULT_MAX_LOG_BYTES;
  const submit = (row: PendingLogRow) => {
    if (row.bytes > DEFAULT_MAX_LOG_BYTES) return;
    if (full(row.bytes)) {
      prune();
      if (full(row.bytes)) return;
    }
    bytes += row.bytes;
    earliestExpiry = Math.min(earliestExpiry, row.deadline);
    if ("marker" in row) {
      // Synchronous scope markers precede only the current turn's unsealed event tail.
      const tail = rows.findIndex(item => !item.ready);
      rows.splice(tail < 0 ? rows.length : tail, 0, row);
      drain();
    } else {
      rows.push(row);
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        for (const item of rows) item.ready = true;
        drain();
      });
    }
  };
  return { submit, idle: () => rows.length === 0 && !running };
}

export function createTelegramRuntimeJsonlLog(
  options: TelegramRuntimeJsonlLogOptions,
): TelegramRuntimeJsonlLog {
  const { path: pathSource, previousPath: previousSource, getProfileName, captureAuthority, canReset, commitReset } = options;
  const resolvePath = () => typeof pathSource === "function" ? pathSource() : pathSource;
  const resolvePreviousPath = () => typeof previousSource === "function" ? previousSource() : previousSource;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const getNowMs = options.getNowMs ?? Date.now;
  const scopeKeys = new Map<string, string | undefined>();
  const getProfile = () => getProfileName() ?? "default";
  const captureRotation = (path: string, previousPath: string, profile: string) => {
    const authority = captureAuthority();
    return () =>
      authority?.() === true &&
      resolvePath() === path &&
      resolvePreviousPath() === previousPath &&
      getProfile() === profile;
  };

  const ensureParent = (path: string) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  };

  const preserveCurrentLog = (path: string, previousPath: string) => {
    if (!existsSync(path)) return;
    mkdirSync(dirname(previousPath), { recursive: true, mode: 0o700 });
    copyFileSync(path, previousPath);
  };

  const rotateSegment = (path: string, previousPath: string, profile: string, isCurrent: () => boolean): boolean => {
    const line = safeJsonLine({ at: getNowMs(), kind: "reset", reason: "max-bytes", scope: { maxBytes }, previousPath, profile }) + "\n";
    if (!isCurrent()) return false;
    ensureParent(path);
    preserveCurrentLog(path, previousPath);
    if (!isCurrent()) return false;
    writeFileSync(path, line, { mode: 0o600 });
    return true;
  };

  // Only definite State contention before the callback allows a marker retry.
  // Rotation after a partial flush instead skips rotation and continues appending.
  const commitUnderOwner = (commit: () => void): boolean => {
    if (!commitReset) { commit(); return true; }
    let entered = false;
    try {
      commitReset(() => { entered = true; commit(); });
      return true;
    } catch (error) {
      if (!entered && error instanceof TelegramFileTransactionBusyError) return false;
      throw error;
    }
  };

  const writeScopeMarker = (reason: string, scope?: Record<string, unknown>, next?: string) => {
    const path = resolvePath(), previousPath = resolvePreviousPath(), profile = getProfile();
    const key = JSON.stringify([path, profile]);
    if (next !== undefined && scopeKeys.get(key) === next && queue.idle()) return;
    const isCurrent = captureRotation(path, previousPath, profile);
    if (canReset && !canReset()) return;
    const deadline = performance.now() + LOG_WAIT_MS;
    const line = safeJsonLine({ at: getNowMs(), kind: "reset", reason, scope, profile }) + "\n";
    const saved = next ?? (scope ? safeJsonLine(scope) : undefined);
    queue.submit({
      ready: true, path, deadline,
      bytes: Buffer.byteLength(line) + Buffer.byteLength(key) + Buffer.byteLength(previousPath) + Buffer.byteLength(saved ?? ""),
      marker() {
        if ((next !== undefined && scopeKeys.get(key) === next) || !isCurrent()) return true;
        return commitUnderOwner(() => {
          if (performance.now() >= deadline || !isCurrent()) return;
          ensureParent(path);
          if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > maxBytes &&
              !rotateSegment(path, previousPath, profile, isCurrent)) return;
          if (!isCurrent()) return;
          appendFileSync(path, line, { mode: 0o600 });
          scopeKeys.set(key, saved);
        });
      },
    });
  };

  const writeBatch = (group: LogBatch) => {
    ensureParent(group.path);
    let currentSize = existsSync(group.path)
      ? statSync(group.path).size
      : 0;
    let chunk = "";
    let chunkBytes = 0;
    const flushChunk = () => {
      if (!chunk) return;
      appendFileSync(group.path, chunk, { mode: 0o600 });
      currentSize += chunkBytes;
      chunk = "";
      chunkBytes = 0;
    };
    const rotate = (entry: LogEvent): void => {
      if ((canReset && !canReset()) || !entry.rotationCurrent()) return;
      commitUnderOwner(() => {
        if (performance.now() >= entry.deadline || !entry.rotationCurrent()) return;
        if (rotateSegment(group.path, group.previousPath, entry.profile, entry.rotationCurrent))
          currentSize = statSync(group.path).size;
      });
    };
    for (const entry of group.entries) {
      const line = entry.line;
      const lineBytes = Buffer.byteLength(line);
      if (
        currentSize + chunkBytes > 0 &&
        currentSize + chunkBytes + lineBytes > maxBytes
      ) {
        flushChunk();
        rotate(entry);
      }
      chunk += line;
      chunkBytes += lineBytes;
    }
    flushChunk();
  };
  const queue = createLogQueue(writeBatch, options.isStorageReady);

  const appendEvent = (event: TelegramRuntimeJsonlEvent) => {
    const path = resolvePath(), previousPath = resolvePreviousPath(), profile = getProfile();
    const rotationCurrent = captureRotation(path, previousPath, profile);
    const line = safeJsonLine({ kind: "event", ...event, profile }) + "\n";
    queue.submit({ path, previousPath, profile, line, rotationCurrent, ready: false,
      deadline: performance.now() + LOG_WAIT_MS,
      bytes: Buffer.byteLength(line) + Buffer.byteLength(path) + Buffer.byteLength(previousPath) + Buffer.byteLength(profile) });
  };

  return {
    reset(reason, scope) {
      try { writeScopeMarker(reason, scope); } catch { /* Best effort. */ }
    },
    resetIfScopeChanged(nextScopeKey, reason, scope) {
      try { writeScopeMarker(reason, scope, nextScopeKey); } catch { /* Best effort. */ }
    },
    record(event) {
      try {
        appendEvent(event);
      } catch {
        // Diagnostics must never break Telegram runtime behavior.
      }
    },
  };
}

interface TelegramRuntimeDiagnosticsStatusPorts<TContext> {
  instanceId: string;
  updateStatus(ctx: TContext, error?: string): void;
  getStatusState(): Status.TelegramBridgeStatusLineState;
  getStatusLines(options?: Status.TelegramBridgeStatusLineOptions): string[];
  persistSnapshot(
    snapshot: ReturnType<typeof Status.createTelegramStatusSnapshot>,
    isCurrent: () => boolean,
  ): Promise<void>;
  session?: {
    get(): TContext | undefined;
    getGeneration(): number;
    isCurrent(ctx: TContext, generation?: number): boolean;
  };
}

interface TelegramRuntimeDiagnosticsRuntime<TContext> {
  events: Status.TelegramRuntimeEventRecorder;
  recordRuntimeEvent(
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ): void;
  /** A phase-scoped failure log whose records travel through this runtime's own event pipeline. */
  createFailureLog(
    input: Omit<TelegramFailureRunLogInput, "record">,
  ): TelegramFailureRunLog;
  bindStorage(ports: {
    getBotToken(): string | undefined;
    getProfileName(): string | undefined;
    canReset(): boolean;
    commitReset(commit: () => void): boolean;
    captureAuthority?: () => (() => boolean) | undefined;
  }): void;
  bindStatus(ports: TelegramRuntimeDiagnosticsStatusPorts<TContext>): void;
  onSessionStart(): void;
  onSessionShutdown(): Promise<void>;
  updateStatus(ctx: TContext, error?: string): void;
  getStatusLines(options?: Status.TelegramBridgeStatusLineOptions): string[];
  scheduleSnapshotPersist(): void;
}

export function createTelegramRuntimeDiagnosticsRuntime<TContext>(
  options: {
    isStorageReady?: () => boolean;
    snapshotTimer?: Pick<
      Parameters<
        typeof Status.createTelegramRuntimeDiagnosticsSnapshotScheduler
      >[0],
      "setTimer" | "clearTimer"
    >;
  } = {},
): TelegramRuntimeDiagnosticsRuntime<TContext> {
  const storageReady = options.isStorageReady ?? (() => true);
  let getBotToken = (): string | undefined => undefined;
  let getProfileName = (): string | undefined => undefined;
  let canReset = (): boolean => false;
  let commitReset = (_commit: () => void): boolean => false;
  let captureAuthority = (): (() => boolean) | undefined => undefined;
  // Shutdown starts before the surrounding session store and transport owner are cleared.
  // Queued event text remains history; only the originating diagnostics session may rotate it.
  let logSession: symbol | undefined;
  let statusPorts: TelegramRuntimeDiagnosticsStatusPorts<TContext> | undefined;
  const events = Status.createTelegramRuntimeEventRecorder({
    getBotToken: () => getBotToken(),
  });
  const jsonl = createTelegramRuntimeJsonlLog({
    path: () => resolveTelegramRuntimeLogPath(),
    previousPath: () => resolveTelegramPreviousSharedRuntimeLogPath(),
    isStorageReady: storageReady,
    getProfileName: () => getProfileName(),
    captureAuthority() {
      const session = logSession;
      if (!session) return undefined;
      const owned = captureAuthority();
      return () => session === logSession && owned?.() === true && session === logSession;
    },
    canReset: () => canReset(),
    commitReset: (commit) => commitReset(commit),
  });
  const recordRuntimeEvent = function (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ): void {
    const session = logSession;
    events.record(category, error, details);
    // Only fully submitted records may outlive their session with captured profile and path.
    if (!storageReady() || session !== logSession) return;
    const latestEvent = events.getEvents().at(-1);
    if (latestEvent) jsonl.record(latestEvent);
    requestSnapshotPersist();
  };
  const captureSnapshotScope = (): (() => boolean) | undefined => {
    const ports = statusPorts;
    if (!ports || !storageReady()) return undefined;
    if (!ports.session) return () => statusPorts === ports && storageReady();
    const session = ports.session,
      ctx = session.get(),
      generation = session.getGeneration();
    if (ctx === undefined || !session.isCurrent(ctx, generation))
      return undefined;
    return () => statusPorts === ports && session.isCurrent(ctx, generation) && storageReady();
  };
  const requestSnapshotPersist =
    Status.createTelegramRuntimeDiagnosticsSnapshotScheduler({
      ...options.snapshotTimer,
      captureScope: captureSnapshotScope,
      async persistSnapshot(isCurrent) {
        const ports = statusPorts;
        // Fence the observation itself, not just its eventual publication.
        if (!ports || !isCurrent()) return;
        const snapshot = Status.createTelegramStatusSnapshot(
          ports.getStatusState(),
        );
        if (!isCurrent()) return;
        await ports.persistSnapshot(snapshot, isCurrent);
      },
      recordError(error) {
        events.record("telegram", error, {
          phase: "runtime-diagnostics-snapshot-persist",
        });
      },
    });
  const updateRuntimeLogScope = function (reason: string): void {
    const session = logSession;
    if (!statusPorts || !storageReady() || !session) return;
    const scope = Status.createTelegramRuntimeLogScope({
      state: statusPorts.getStatusState(),
      instanceId: statusPorts.instanceId,
    });
    if (storageReady() && session === logSession) jsonl.resetIfScopeChanged(JSON.stringify(scope), reason, scope);
  };
  return {
    events,
    createFailureLog: (input) =>
      createTelegramFailureRunLog({
        ...input,
        record: (category, errorOrMessage, details) =>
          recordRuntimeEvent(category, errorOrMessage, details),
      }),
    recordRuntimeEvent,
    bindStorage(ports) {
      getBotToken = ports.getBotToken;
      getProfileName = ports.getProfileName;
      canReset = ports.canReset;
      commitReset = ports.commitReset;
      captureAuthority = ports.captureAuthority ?? (() => undefined);
    },
    bindStatus(ports) {
      statusPorts = ports;
      if (ports.session) void requestSnapshotPersist.suspend();
    },
    onSessionStart() {
      logSession = Symbol();
      requestSnapshotPersist.resume();
    },
    onSessionShutdown() {
      logSession = undefined;
      return requestSnapshotPersist.suspend();
    },
    updateStatus(ctx, error) {
      if (!statusPorts || !storageReady() || statusPorts.session?.isCurrent(ctx) === false) return;
      const session = logSession;
      statusPorts.updateStatus(ctx, error);
      if (session === logSession) updateRuntimeLogScope("status-scope-change");
    },
    getStatusLines(options) {
      if (!statusPorts || !storageReady()) return [];
      requestSnapshotPersist();
      return statusPorts.getStatusLines(options);
    },
    scheduleSnapshotPersist() {
      requestSnapshotPersist();
    },
  };
}
