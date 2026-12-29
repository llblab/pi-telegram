/**
 * Telegram polling runtime domain helpers
 * Zones: telegram transport, polling runtime
 * Owns polling request builders, stop conditions, and the long-poll loop runtime for Telegram updates
 */

import { createHash } from "node:crypto";

type ProbeScope = {
  runtimeKey: string;
  recoveryKey: string;
  current: () => boolean;
  clearanceRevision?: () => number | undefined;
  withEmptyProbe?: (run: (journal: EmptyProbeJournal) => Promise<boolean>) => Promise<boolean>;
};
type EmptyProbeJournal = {
  current: () => boolean;
  readCursorSource: () => PollingSnapshot & { revision?: number; entries: readonly unknown[];
    sourceCompletions?: readonly unknown[]; operatorDispositions?: readonly unknown[] };
  readLowCursorStop: () => TelegramPollingLowCursorStop | undefined;
  completeEmptyProbe: (stop: TelegramPollingLowCursorStop, revision: number, current: () => boolean) => void;
};
type PollingDigest = { updateId: number; sourceSha256: string };
type PollingAdmissionReceipt = { nonExcludedUpdateIds: readonly number[]; addedUpdateIds?: readonly number[] };
type DisjointCutover = ProbeScope & { revision: number; previous: PollingDigest[]; offset: undefined };
type PollingGrant = {
  current: () => boolean;
  /** This exact port independently fences transport on ordinary polls only.
   * Bootstrap and low-cursor probes always retain their full local proof. */
  readonly ordinaryGuard?: {
    request: TelegramPollLoopTransportPorts<TelegramUpdate>["getUpdates"];
    assertGeneration: () => void;
  };
  assertBootstrap: (cursor: number | undefined) => void;
  bootstrap: (cursor: number | undefined) => Promise<void>;
};
type PollingSnapshot = { acceptedThroughUpdateId?: number; pollingBatch?: PollingDigest[]; emptyProbeStop?: TelegramPollingLowCursorStop };
export function pollingDigest(update: TelegramUpdate): PollingDigest {
  // Telegram may reorder JSON object keys on redelivery; array order remains material.
  const wire = JSON.stringify(update, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return { updateId: update.update_id, sourceSha256: createHash("sha256").update(wire).digest("hex") };
}

type MaybePromise<T> = T | Promise<T>;

/**
 * Structural port for run-collapsing diagnostics: a repeated identical failure extends its run instead of logging
 * again, and the closing success records one outcome. The composition root owns the collapsed implementation.
 */
export interface TelegramRepeatedFailureLogPort {
  record: (error: unknown, details?: Record<string, unknown>) => void;
  settled: () => void;
  reset: () => void;
}

/** A faulty diagnostics port must not break probes, the interval callback or a completed outcome. */
function guardTelegramRepeatedFailureLog(
  port: TelegramRepeatedFailureLogPort,
): TelegramRepeatedFailureLogPort {
  const guarded = <A extends unknown[]>(call: (...args: A) => void) =>
    (...args: A): void => {
      try {
        call(...args);
      } catch {
        // Diagnostics are best-effort.
      }
    };
  return {
    record: guarded((error, details) => port.record(error, details)),
    settled: guarded(() => port.settled()),
    reset: guarded(() => port.reset()),
  };
}

export interface TelegramPollingConfig {
  botToken?: string;
}

export interface TelegramUpdate {
  update_id: number;
}

const TELEGRAM_INITIAL_SYNC_OFFSET = -1;
const TELEGRAM_INITIAL_SYNC_LIMIT = 1;
const TELEGRAM_INITIAL_SYNC_TIMEOUT_SECONDS = 0;
const TELEGRAM_LONG_POLL_LIMIT = 10;
const TELEGRAM_LONG_POLL_TIMEOUT_SECONDS = 30;
const TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS = 2_500;
const TELEGRAM_THREAD_CAPABILITY_DISABLED_CONFIRMATION_PROBES = 2;
export const TELEGRAM_GET_UPDATES_CONFLICT_STOP_LIMIT = 10;
const TELEGRAM_GET_UPDATES_CONFLICT_FAST_RETRY_LIMIT = 3;
const TELEGRAM_GET_UPDATES_CONFLICT_FAST_RETRY_MS = 1_000;
const TELEGRAM_GET_UPDATES_CONFLICT_SLOW_RETRY_MS = 3_000;
const TELEGRAM_POLLING_RETRY_BASE_MS = 1_000;
const TELEGRAM_POLLING_RETRY_MAX_MS = 30_000;
const TELEGRAM_GET_UPDATES_GRACE_MS = 10_000;

// Standard Telegram DM polling does not expose ordinary message-deletion events.
// Business deletions belong to a separate namespace and default routing ignores them.
export const TELEGRAM_ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "callback_query",
  "message_reaction",
  "guest_message",
] as const;

export function buildTelegramInitialSyncRequest(): {
  offset: number;
  limit: number;
  timeout: number;
} {
  return {
    offset: TELEGRAM_INITIAL_SYNC_OFFSET,
    limit: TELEGRAM_INITIAL_SYNC_LIMIT,
    timeout: TELEGRAM_INITIAL_SYNC_TIMEOUT_SECONDS,
  };
}

export function buildTelegramLongPollRequest(lastUpdateId?: number): {
  offset?: number;
  limit: number;
  timeout: number;
  allowed_updates: readonly string[];
} {
  return {
    offset: lastUpdateId !== undefined ? lastUpdateId + 1 : undefined,
    limit: TELEGRAM_LONG_POLL_LIMIT,
    timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS,
    allowed_updates: TELEGRAM_ALLOWED_UPDATES,
  };
}

export function getLatestTelegramUpdateId(
  updates: readonly TelegramUpdate[],
): number | undefined {
  return updates.at(-1)?.update_id;
}

export class TelegramPersistentGetUpdatesConflictError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(
      `Telegram polling stopped after ${count} consecutive getUpdates conflicts.`,
    );
    this.name = "TelegramPersistentGetUpdatesConflictError";
    this.count = count;
  }
}

/** Exponential backoff for non-conflict polling/admission failures. */
export function getTelegramPollingRetryDelayMs(
  consecutiveFailures: number,
): number {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 16));
  return Math.min(
    TELEGRAM_POLLING_RETRY_BASE_MS * 2 ** exponent,
    TELEGRAM_POLLING_RETRY_MAX_MS,
  );
}

export class TelegramGetUpdatesTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Telegram getUpdates timed out after ${timeoutMs} ms.`);
    this.name = "TelegramGetUpdatesTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function getTelegramGetUpdatesRequestBudgetMs(
  body: Record<string, unknown>,
  graceMs = TELEGRAM_GET_UPDATES_GRACE_MS,
): number {
  const timeoutSeconds =
    typeof body.timeout === "number" &&
    Number.isFinite(body.timeout) &&
    body.timeout >= 0
      ? body.timeout
      : 0;
  const normalizedGraceMs =
    Number.isFinite(graceMs) && graceMs > 0
      ? Math.floor(graceMs)
      : TELEGRAM_GET_UPDATES_GRACE_MS;
  return Math.floor(timeoutSeconds * 1_000) + normalizedGraceMs;
}

export function shouldStopTelegramPolling(
  signalAborted: boolean,
  error: unknown,
): boolean {
  return (
    signalAborted ||
    (error instanceof DOMException && error.name === "AbortError")
  );
}

export interface TelegramPollingStartState {
  hasBotToken: boolean;
  hasPollingPromise: boolean;
}

export type TelegramPollingWorkPhase =
  "long-poll" | "persisting-journal" | "persisting-offset" | "retrying";

export type TelegramPollingPhase =
  "stopped" | "starting" | TelegramPollingWorkPhase;

export type TelegramPollingStopReason =
  "not-started" | "requested" | "completed" | "failed" | "persistent-conflict";

export interface TelegramPollingStateSnapshot {
  phase: TelegramPollingPhase;
  phaseStartedAtMs?: number;
  currentUpdateId?: number;
  startedAtMs?: number;
  stoppedAtMs?: number;
  lastSuccessfulResponseAtMs?: number;
  lastSuccessfulResponseUpdateCount?: number;
  stopReason?: TelegramPollingStopReason;
}

export interface TelegramPollingControllerState extends TelegramPollingStateSnapshot {
  pollingPromise?: Promise<void>;
  pollingController?: AbortController;
}

export function createTelegramPollingControllerState(): TelegramPollingControllerState {
  return {
    phase: "stopped",
    stopReason: "not-started",
  };
}

function getTelegramPollingStateSnapshot(
  state: TelegramPollingControllerState,
): TelegramPollingStateSnapshot {
  return {
    phase: state.phase,
    phaseStartedAtMs: state.phaseStartedAtMs,
    currentUpdateId: state.currentUpdateId,
    startedAtMs: state.startedAtMs,
    stoppedAtMs: state.stoppedAtMs,
    lastSuccessfulResponseAtMs: state.lastSuccessfulResponseAtMs,
    lastSuccessfulResponseUpdateCount: state.lastSuccessfulResponseUpdateCount,
    stopReason: state.stopReason,
  };
}

export function createTelegramPollingStateReader(
  state: TelegramPollingControllerState,
): () => TelegramPollingStateSnapshot {
  return () => getTelegramPollingStateSnapshot(state);
}

export function isTelegramPollingControllerActive(
  state: TelegramPollingControllerState,
): boolean {
  return !!state.pollingPromise;
}

export function createTelegramPollingActivityReader(
  state: TelegramPollingControllerState,
): () => boolean {
  return () => isTelegramPollingControllerActive(state);
}

export interface TelegramPollingRuntimeDeps<
  TContext,
> extends TelegramRuntimeEventRecorderPort {
  hasBotToken: () => boolean;
  getPollingPromise: () => Promise<void> | undefined;
  setPollingPromise: (promise: Promise<void> | undefined) => void;
  getPollingController: () => AbortController | undefined;
  setPollingController: (controller: AbortController | undefined) => void;
  stopTypingLoop: () => unknown;
  runPollLoop: (ctx: TContext, signal: AbortSignal) => Promise<void>;
  updateStatus: (ctx: TContext, message?: string) => void;
  createAbortController?: () => AbortController;
  getNowMs?: () => number;
  onPollingStateChange?: () => void;
  onPersistentConflict?: (ctx: TContext, count: number) => MaybePromise<void>;
  onPollingStarted?: () => void;
  onPollingStopped?: (reason: TelegramPollingStopReason) => void;
}

export type TelegramPollingControllerDeps<TContext> = Omit<
  TelegramPollingRuntimeDeps<TContext>,
  | "getPollingPromise"
  | "setPollingPromise"
  | "getPollingController"
  | "setPollingController"
> & { state?: TelegramPollingControllerState };

export interface TelegramPollingController<TContext> {
  isActive: () => boolean;
  start: (ctx: TContext) => void;
  stop: () => Promise<void>;
}

export interface TelegramPollingAdmissionRuntime<TContext> {
  isActive: () => boolean;
  start: (ctx: TContext) => Promise<void>;
  stop: () => Promise<void>;
}

export function createTelegramPollingAdmissionRuntime<TContext>(deps: {
  polling: TelegramPollingController<TContext>;
  prepareStart?: (isCurrent: () => boolean, isPending: () => boolean) => MaybePromise<void>;
  canStart?: (ctx: TContext) => boolean;
  validateStart?: () => void;
  worker: {
    onSessionStart: (ctx: TContext) => Promise<void>;
  };
}): TelegramPollingAdmissionRuntime<TContext> {
  let generation = 0;
  return {
    isActive: deps.polling.isActive,
    async start(ctx) {
      if (!(deps.canStart?.(ctx) ?? true)) return;
      const expectedGeneration = ++generation;
      const isCurrent = () =>
        expectedGeneration === generation && (deps.canStart?.(ctx) ?? true);
      if (!isCurrent()) return;
      await deps.prepareStart?.(isCurrent, () => expectedGeneration === generation);
      if (!isCurrent()) return;
      deps.validateStart?.();
      await deps.worker.onSessionStart(ctx);
      if (!isCurrent()) return;
      deps.polling.start(ctx);
    },
    async stop() {
      generation += 1;
      await deps.polling.stop();
    },
  };
}

export interface TelegramDurablePollingRuntimeAssembly<TContext> {
  controller: TelegramPollingController<TContext>;
  admission: TelegramPollingAdmissionRuntime<TContext>;
}

export type TelegramDurablePollingRuntimeAssemblyDeps<
  TUpdate extends TelegramUpdate,
  TContext,
> = Omit<
  TelegramPollingControllerRuntimeDeps<TUpdate, TContext>,
  "appendUpdateBatch" | "getJournalEntryCount" | "signalUpdateWorker"
> & {
  canStart?: (ctx: TContext) => boolean;
  /** Optional ephemeral pre-journal filter (e.g. RAM-only group background chatter); monotonic cursor still advances. */
  filterEphemeralUpdates?: (updates: readonly TUpdate[]) => readonly TUpdate[];
  /** A duplicate can be prepared for grouping, but cannot confer fresh first-contact authority. */
  prepareUpdateBatch?: (updates: readonly TUpdate[], addedUpdateIds?: readonly number[]) => void;
  journal: {
    appendBatch: (
      updates: readonly TUpdate[],
      acceptedThroughUpdateId?: number,
      pollingBatch?: PollingDigest[],
      cutover?: DisjointCutover,
    ) => PollingAdmissionReceipt;
    capturePollingAppend?: (current: () => boolean) => PollingGrant & {
      append: (updates: readonly TUpdate[], polling: {
        expectedCursor: number | undefined; cursor: number; evidence?: PollingDigest[]; cutover?: DisjointCutover;
        preventRetry: () => void;
        prepare: (result: PollingAdmissionReceipt) => void;
      }) => Promise<void>;
    };
    getPollingSnapshot?: () => PollingSnapshot;
    getAcceptedThroughUpdateId: () => number | undefined;
    readLowCursorStop: () => TelegramPollingLowCursorStop | undefined;
    recordLowCursorStop: (
      input: TelegramPollingLowCursorStopInput,
    ) => TelegramPollingLowCursorStop;
    prepareCursorCutover?: (isCurrent: () => boolean, isPending: () => boolean) => MaybePromise<void>;
    getEntryCount: () => number;
    signalWorker: () => void;
    getBootstrapEntryCount: () => number;
    onSessionStart: (ctx: TContext) => Promise<void>;
  };
};

/** Own journal-first polling assembly and cursor bootstrap validation. */
export function createTelegramDurablePollingRuntimeAssembly<
  TUpdate extends TelegramUpdate,
  TContext,
>(
  deps: TelegramDurablePollingRuntimeAssemblyDeps<TUpdate, TContext>,
): TelegramDurablePollingRuntimeAssembly<TContext> {
  const prepare = (durableUpdates: readonly TUpdate[], result: PollingAdmissionReceipt) => {
    if (!deps.prepareUpdateBatch) return;
    // No await: an already-draining worker must not observe the new batch before preparation.
    try {
      const included = new Set(result.nonExcludedUpdateIds);
      let batch: TUpdate[] = [];
      for (const update of durableUpdates) {
        if (included.has(update.update_id)) batch.push(update);
        else if (batch.length > 0) {
          deps.prepareUpdateBatch(batch, result.addedUpdateIds);
          batch = [];
        }
      }
      if (batch.length > 0) deps.prepareUpdateBatch(batch, result.addedUpdateIds);
    } catch (error) {
      try {
        deps.recordRuntimeEvent?.("polling", error, {
          phase: "batch-preparation",
          updateCount: durableUpdates.length,
        });
      } catch {
        // Already-published input must still reach the worker if diagnostics fail.
      }
    }
  };
  const append: typeof deps.journal.appendBatch = (updates, cursor, evidence, cutover) => {
    const batch = evidence ?? (updates.length && deps.journal.getPollingSnapshot ? updates.map(pollingDigest) : undefined);
    const durable = deps.filterEphemeralUpdates?.(updates) ?? updates;
    const result = deps.journal.appendBatch(durable, cursor, batch, cutover);
    prepare(durable, result);
    return result;
  };
  const capture = deps.journal.capturePollingAppend;
  const controller = createTelegramPollingControllerRuntime<TUpdate, TContext>({
    ...deps,
    appendUpdateBatch: append,
    capturePollingAdmission: capture && (current => {
      const grant = capture(current);
      return {
        current: grant.current,
        ordinaryGuard: grant.ordinaryGuard,
        assertBootstrap: grant.assertBootstrap,
        bootstrap: grant.bootstrap,
        append(updates, cursor, expectedCursor, evidence, preventRetry, cutover) {
          const batch = evidence ?? updates.map(pollingDigest);
          const durable = structuredClone(deps.filterEphemeralUpdates?.(updates) ?? updates);
          if (cutover) {
            const packet = new Map(batch.map(entry => [entry.updateId, entry.sourceSha256]));
            if (durable.some(update => packet.get(update.update_id) !== pollingDigest(update).sourceSha256))
              throw new Error("Polling cutover input changed after classification.");
          }
          return grant.append(durable, { expectedCursor, cursor, evidence: batch, preventRetry, cutover, prepare: result => prepare(durable, result) });
        },
      };
    }),
    admitDisjointProbe(input) {
      const { scope, previous, received, updates, offset, isCurrent } = input;
      if (!scope || !isCurrent() || !scope.current()) return false;
      const revision = scope.clearanceRevision?.();
      if (revision === undefined || !isCurrent() || !scope.current()) return false;
      const cutover = { ...scope, previous, revision, offset, current: () => isCurrent() && scope.current() };
      if (input.publish) return input.publish(cutover, received).then(() => true);
      append(updates, received.at(-1)!.updateId, received, cutover);
      return true;
    },
    getPollingSnapshot: deps.journal.getPollingSnapshot,
    getAcceptedThroughUpdateId: deps.journal.getAcceptedThroughUpdateId,
    readLowCursorStop: deps.journal.readLowCursorStop,
    recordLowCursorStop: deps.journal.recordLowCursorStop,
    getJournalEntryCount: deps.journal.getEntryCount,
    signalUpdateWorker: deps.journal.signalWorker,
  });
  const admission = createTelegramPollingAdmissionRuntime({
    polling: controller,
    prepareStart: deps.journal.prepareCursorCutover,
    canStart: deps.canStart,
    validateStart() {
      if (deps.journal.getAcceptedThroughUpdateId() !== undefined) return;
      if (deps.journal.getBootstrapEntryCount() === 0) return;
      throw new TelegramPollingCursorBootstrapError(
        "Telegram polling cursor is missing while the durable update journal is non-empty.",
      );
    },
    worker: deps.journal,
  });
  return { controller, admission };
}

export type TelegramPollingControllerRuntimeDeps<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
> = Omit<
  TelegramPollLoopRunnerDeps<TUpdate, TContext>,
  "onPhaseChange" | "onSuccessfulResponse"
> & {
  state?: TelegramPollingControllerState;
  hasBotToken: () => boolean;
  stopTypingLoop: () => unknown;
  createAbortController?: () => AbortController;
  getNowMs?: () => number;
  onPollingStateChange?: () => void;
  onPersistentConflict?: (ctx: TContext, count: number) => MaybePromise<void>;
};

function notifyTelegramPollingStateChange(
  deps: Pick<
    TelegramPollingRuntimeDeps<unknown>,
    "onPollingStateChange" | "recordRuntimeEvent"
  >,
): void {
  try {
    deps.onPollingStateChange?.();
  } catch (error) {
    deps.recordRuntimeEvent?.("polling", error, {
      phase: "state-observer",
    });
  }
}

function transitionTelegramPollingState(
  state: TelegramPollingControllerState,
  phase: TelegramPollingPhase,
  nowMs: number,
  currentUpdateId?: number,
): void {
  state.phase = phase;
  state.phaseStartedAtMs = nowMs;
  state.currentUpdateId = currentUpdateId;
}

export function createTelegramPollingControllerRuntime<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
>(
  deps: TelegramPollingControllerRuntimeDeps<TUpdate, TContext>,
): TelegramPollingController<TContext> {
  const state = deps.state ?? createTelegramPollingControllerState();
  const getNowMs = deps.getNowMs ?? Date.now;
  const notifyStateChange = () =>
    notifyTelegramPollingStateChange({
      onPollingStateChange: deps.onPollingStateChange,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    });
  return createTelegramPollingController({
    state,
    hasBotToken: deps.hasBotToken,
    stopTypingLoop: deps.stopTypingLoop,
    runPollLoop: createTelegramPollLoopRunner<TUpdate, TContext>({
      getConfig: deps.getConfig,
      deleteWebhook: deps.deleteWebhook,
      captureProbeScope: deps.captureProbeScope,
      getPollingSnapshot: deps.getPollingSnapshot,
      admitDisjointProbe: deps.admitDisjointProbe,
      getUpdates: deps.getUpdates,
      getUpdatesRequestBudgetMs: deps.getUpdatesRequestBudgetMs,
      onFirstUpdateBatch: deps.onFirstUpdateBatch,
      appendUpdateBatch: deps.appendUpdateBatch,
      capturePollingAdmission: deps.capturePollingAdmission,
      getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId,
      readLowCursorStop: deps.readLowCursorStop,
      recordLowCursorStop: deps.recordLowCursorStop,
      getJournalEntryCount: deps.getJournalEntryCount,
      signalUpdateWorker: deps.signalUpdateWorker,
      updateStatus: deps.updateStatus,
      sleep: deps.sleep,
      onPhaseChange(phase, currentUpdateId) {
        transitionTelegramPollingState(
          state,
          phase,
          getNowMs(),
          currentUpdateId,
        );
        notifyStateChange();
      },
      onSuccessfulResponse(updateCount) {
        state.lastSuccessfulResponseAtMs = getNowMs();
        state.lastSuccessfulResponseUpdateCount = updateCount;
        notifyStateChange();
      },
      recordRuntimeEvent: deps.recordRuntimeEvent,
    }),
    updateStatus: deps.updateStatus,
    createAbortController: deps.createAbortController,
    getNowMs,
    onPollingStateChange: deps.onPollingStateChange,
    onPersistentConflict: deps.onPersistentConflict,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
}

export function createTelegramPollingController<TContext>(
  deps: TelegramPollingControllerDeps<TContext>,
): TelegramPollingController<TContext> {
  const state = deps.state ?? createTelegramPollingControllerState();
  const getNowMs = deps.getNowMs ?? Date.now;
  const notifyStateChange = () =>
    notifyTelegramPollingStateChange({
      onPollingStateChange: deps.onPollingStateChange,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    });
  const runtimeDeps: TelegramPollingRuntimeDeps<TContext> = {
    ...deps,
    getPollingPromise: () => state.pollingPromise,
    setPollingPromise: (promise) => {
      state.pollingPromise = promise;
    },
    getPollingController: () => state.pollingController,
    setPollingController: (controller) => {
      state.pollingController = controller;
    },
    onPollingStarted: () => {
      const nowMs = getNowMs();
      transitionTelegramPollingState(state, "starting", nowMs);
      state.startedAtMs = nowMs;
      state.stoppedAtMs = undefined;
      state.lastSuccessfulResponseAtMs = undefined;
      state.lastSuccessfulResponseUpdateCount = undefined;
      state.stopReason = undefined;
      notifyStateChange();
      deps.onPollingStarted?.();
    },
    onPollingStopped: (reason) => {
      const nowMs = getNowMs();
      transitionTelegramPollingState(state, "stopped", nowMs);
      state.stoppedAtMs = nowMs;
      state.stopReason = reason;
      notifyStateChange();
      deps.onPollingStopped?.(reason);
    },
  };
  return {
    isActive: () => isTelegramPollingControllerActive(state),
    start: (ctx) => startTelegramPollingRuntime(ctx, runtimeDeps),
    stop: () => stopTelegramPollingRuntime(runtimeDeps),
  };
}

export function shouldStartTelegramPolling(
  state: TelegramPollingStartState,
): boolean {
  return state.hasBotToken && !state.hasPollingPromise;
}

export async function stopTelegramPollingRuntime<TContext>(
  deps: TelegramPollingRuntimeDeps<TContext>,
): Promise<void> {
  const pollingPromise = deps.getPollingPromise();
  const pollingController = deps.getPollingController();
  try {
    deps.stopTypingLoop();
  } catch (error) {
    deps.recordRuntimeEvent?.("polling", error, { phase: "typing-stop" });
  }
  pollingController?.abort();
  await pollingPromise?.catch(() => undefined);
  let cleared = false;
  if (deps.getPollingPromise() === pollingPromise) {
    deps.setPollingPromise(undefined);
    cleared = pollingPromise !== undefined;
  }
  if (deps.getPollingController() === pollingController) {
    deps.setPollingController(undefined);
    cleared = cleared || pollingController !== undefined;
  }
  if (cleared) deps.onPollingStopped?.("requested");
}

function updateTelegramPollingStatusSafely<TContext>(
  updateStatus: (ctx: TContext, message?: string) => void,
  ctx: TContext,
  options: {
    message?: string;
    recordRuntimeEvent?: TelegramRuntimeEventRecorderPort["recordRuntimeEvent"];
  } = {},
): void {
  try {
    updateStatus(ctx, options.message);
  } catch (error) {
    // The polling loop can outlive the session context it captured.
    options.recordRuntimeEvent?.("polling", error, { phase: "status-update" });
  }
}

export function startTelegramPollingRuntime<TContext>(
  ctx: TContext,
  deps: TelegramPollingRuntimeDeps<TContext>,
): void {
  if (
    !shouldStartTelegramPolling({
      hasBotToken: deps.hasBotToken(),
      hasPollingPromise: !!deps.getPollingPromise(),
    })
  ) {
    return;
  }
  const controller = deps.createAbortController?.() ?? new AbortController();
  deps.setPollingController(controller);
  deps.onPollingStarted?.();
  let failed = false;
  let persistentConflict: TelegramPersistentGetUpdatesConflictError | undefined;
  let runPromise: Promise<void>;
  try {
    runPromise = deps.runPollLoop(ctx, controller.signal);
  } catch (error) {
    runPromise = Promise.reject(error);
  }
  let promise: Promise<void>;
  promise = runPromise
    .catch((error) => {
      if (shouldStopTelegramPolling(controller.signal.aborted, error)) return;
      if (error instanceof TelegramPersistentGetUpdatesConflictError) {
        persistentConflict = error;
        return;
      }
      failed = true;
      deps.recordRuntimeEvent?.("polling", error, {
        phase: "controller",
      });
    })
    .finally(async () => {
      const ownsPromise = deps.getPollingPromise() === promise;
      const ownsController = deps.getPollingController() === controller;
      if (ownsPromise) deps.setPollingPromise(undefined);
      if (ownsController) deps.setPollingController(undefined);
      if (!ownsPromise && !ownsController) return;
      deps.onPollingStopped?.(
        controller.signal.aborted
          ? "requested"
          : persistentConflict
            ? "persistent-conflict"
            : failed
              ? "failed"
              : "completed",
      );
      // Detach the inner promise before outer teardown calls polling.stop().
      if (persistentConflict && !controller.signal.aborted) {
        try {
          if (deps.onPersistentConflict) {
            await deps.onPersistentConflict(ctx, persistentConflict.count);
          } else {
            deps.stopTypingLoop();
            deps.recordRuntimeEvent?.("polling", persistentConflict, {
              phase: "persistent-conflict",
              count: persistentConflict.count,
            });
          }
        } catch (error) {
          deps.recordRuntimeEvent?.("polling", error, {
            phase: "conflict-stand-down",
          });
        }
        if (deps.getPollingController() || deps.getPollingPromise()) return;
      }
      updateTelegramPollingStatusSafely(deps.updateStatus, ctx, {
        recordRuntimeEvent: deps.recordRuntimeEvent,
      });
    });
  deps.setPollingPromise(promise);
  updateTelegramPollingStatusSafely(deps.updateStatus, ctx, {
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
}

export interface TelegramRuntimeEventRecorderPort {
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export type TelegramThreadCapabilityMode = "enabled" | "disabled" | "unknown";

export interface TelegramThreadCapabilityState {
  threadMode?: TelegramThreadCapabilityMode;
  updatedAtMs?: number;
  lastSlot?: string;
  lastReconcileAction?: string;
}

export interface TelegramThreadCapabilityRecordView {
  status?: string;
  target?: { chatId?: number; threadId?: number };
}

export interface TelegramThreadCapabilityStore {
  load: () => Promise<void>;
  refresh?: () => Promise<void>;
  persist: () => Promise<void>;
  getBotState: () => TelegramThreadCapabilityState;
  setBotState: (state: TelegramThreadCapabilityState) => void;
  list?: () => TelegramThreadCapabilityRecordView[];
}

export interface TelegramThreadCapabilityReaderDeps {
  observeGroupVisibility?: (canReadAll: boolean) => void;
  getAllowedUserId: () => number | undefined;
  callApi: <TResponse>(
    method: string,
    body: Record<string, unknown>,
  ) => Promise<TResponse>;
}

interface TelegramThreadCapabilityLifecycle {
  capture: () => () => boolean;
  invalidate: () => void;
}

export interface TelegramStartupThreadCapabilityProbeDeps extends TelegramThreadCapabilityReaderDeps {
  topicTargetStore: TelegramThreadCapabilityStore;
  recordEvent: (
    category: string,
    message: unknown,
    details?: Record<string, unknown>,
  ) => void;
  setTopicModeUnavailable: (unavailable: boolean) => void;
  getNowMs?: () => number;
}

export interface TelegramThreadCapabilityRuntimeDeps<
  TContext,
> extends TelegramThreadCapabilityReaderDeps {
  /** Collapses one sustained probe failure run; the caller supplies its owner. */
  failureLog: TelegramRepeatedFailureLogPort;
  lifecycle?: TelegramThreadCapabilityLifecycle;
  topicTargetStore: TelegramThreadCapabilityStore;
  ownsLock: (ctx: TContext) => boolean;
  isFollowerRegistered?: () => boolean;
  /** Fresh capability relayed by the leader; a registered follower consults it before probing Telegram itself. */
  getRelayedThreadCapability?: () => boolean | undefined;
  getPollingStartedWithTelegramBus: () => boolean;
  setPollingStartedWithTelegramBus: (started: boolean) => void;
  setTopicModeUnavailable: (unavailable: boolean) => void;
  suspendLiveThreadTarget?: () => void;
  stopFollowerRegistration: () => void;
  startClassicPolling: (ctx: TContext) => MaybePromise<void>;
  stopClassicPolling: () => MaybePromise<void>;
  startBusPolling: (ctx: TContext) => MaybePromise<void>;
  stopBusPolling: () => MaybePromise<void>;
  startLeaderHealth: () => void;
  stopLeaderHealth: () => void;
  isTopicModeUnavailableError?: (error: unknown) => boolean;
  updateStatus: (ctx: TContext) => void;
  recordEvent: (
    category: string,
    message: unknown,
    details?: Record<string, unknown>,
  ) => void;
  getNowMs?: () => number;
  intervalMs?: number;
}

export interface TelegramThreadCapabilityMonitor<TContext> {
  start: (ctx: TContext) => void;
  stop: () => void;
}

export interface TelegramThreadCapabilityStateRuntime {
  isBusPollingStarted(): boolean;
  setBusPollingStarted(started: boolean): void;
  isTopicModeUnavailable(): boolean;
  setTopicModeUnavailable(unavailable: boolean): void;
  isBusRuntimeEnabled(): boolean;
  shouldForceFreshLeaderThread(): boolean;
  setForceFreshLeaderThread(forceFresh: boolean): void;
  getRequestedThreadName(): string | undefined;
  setRequestedThreadName(threadName: string | undefined): void;
}

export type TelegramThreadTargetObservationHandler<TContext> = (
  ctx: TContext,
) => Promise<void>;

export interface TelegramThreadTargetObservationBinding<TContext> {
  handle: TelegramThreadTargetObservationHandler<TContext>;
  set(handler: TelegramThreadTargetObservationHandler<TContext>): void;
}

export function createTelegramThreadTargetObservationBinding<
  TContext,
>(): TelegramThreadTargetObservationBinding<TContext> {
  let handler: TelegramThreadTargetObservationHandler<TContext> | undefined;
  return {
    async handle(ctx) {
      await handler?.(ctx);
    },
    set(nextHandler) {
      handler = nextHandler;
    },
  };
}

/** Local registration observation: pending capability is neither classic fallback nor acknowledged membership. */
export type TelegramFollowerRegistrationResult = boolean | undefined | "pending" | "readiness-expired";

/** One original observation/connection budget; never applies to an issued request's ACK. */
export interface TelegramFollowerReadiness {
  remainingMs: () => number;
  wait: () => Promise<boolean>;
}

/** Process-local original-attempt evidence; never sent in registration packets. */
export interface TelegramFollowerRegistrationOptions {
  recoverConnection?: boolean;
  assertAuthority?: () => void;
  readiness?: TelegramFollowerReadiness;
}

/** Cancellation is not failed membership, endpoint unresponsiveness or takeover evidence. */
export class TelegramFollowerRegistrationCancelledError extends Error {
  constructor() { super("Telegram follower registration was cancelled or superseded."); this.name = "TelegramFollowerRegistrationCancelledError"; }
}

/** A compatible Classic Worker refused the demand probe before registration. */
export class TelegramClassicOnlyError extends Error {
  constructor() { super("Telegram Classic mode accepts only its elected host."); }
}

/** A native pre-issuance deadline is not membership failure or takeover proof. */
export class TelegramFollowerReadinessExpiredError extends Error {
  constructor() { super("Telegram original connection readiness expired."); this.name = "TelegramFollowerReadinessExpiredError"; }
}

export type TelegramAutomaticStartup = "same-cwd" | "exact-thread";

interface TelegramPollingStartOptions {
  forceFreshLeaderThread?: boolean;
  automaticStartup?: TelegramAutomaticStartup;
}

export interface TelegramThreadAwarePollingPorts<TContext, TOwner> {
  startPolling: (
    ctx: TContext,
    options?: TelegramPollingStartOptions,
  ) => Promise<void>;
  stopPolling: () => Promise<void>;
  canAutoStartSession: (ctx: TContext, mode?: TelegramAutomaticStartup) => Promise<boolean>;
  registerFollowerWithOwner: (
    ctx: TContext,
    owner: TOwner,
    options?: TelegramFollowerRegistrationOptions,
  ) => Promise<TelegramFollowerRegistrationResult>;
  restoreFollowerWithOwner: (
    ctx: TContext,
    owner: TOwner,
  ) => Promise<boolean | undefined>;
  stopFollowerRegistration: () => void;
}

/** Classic/leader polling and follower registration controls that thread-aware polling switches between. */
export interface TelegramThreadAwarePollingControls<TContext, TOwner> {
  startClassicPolling: (ctx: TContext) => MaybePromise<void>;
  stopClassicPolling: () => Promise<void>;
  startBusLeaderPolling: (ctx: TContext, automaticStartup?: TelegramAutomaticStartup, explicitReconnect?: true) => Promise<void>;
  stopBusLeaderPolling: () => Promise<void>;
  startLeaderHealth: () => void;
  stopLeaderHealth: () => void;
  registerFollowerWithLeader: (
    ctx: TContext,
    owner: TOwner,
    options?: { recoverConnection?: boolean; assertAuthority?: () => void; connectionReadiness?: TelegramFollowerReadiness },
  ) => Promise<boolean | undefined>;
  restoreFollowerWithLeader?: (
    ctx: TContext,
    owner: TOwner,
  ) => Promise<boolean | undefined>;
  hasRememberedWorkspaceBinding?: (ctx: TContext) => boolean;
  stopFollowerRegistration: () => void;
  isBusRuntimeEnabled: () => boolean;
  isTopicModeUnavailableError: (error: unknown) => boolean;
}

export interface TelegramThreadAwarePollingDeps<TContext, TOwner>
  extends
    TelegramStartupThreadCapabilityProbeDeps,
    TelegramThreadAwarePollingControls<TContext, TOwner> {
  lifecycle?: TelegramThreadCapabilityLifecycle;
  getPollingStartedWithTelegramBus: () => boolean;
  setPollingStartedWithTelegramBus: (started: boolean) => void;
  setForceFreshLeaderThreadOnNextStart: (forceFresh: boolean) => void;
}

export interface TelegramThreadCapabilityOrchestrationDeps<TContext, TOwner>
  extends
    TelegramThreadCapabilityReaderDeps,
    TelegramThreadAwarePollingControls<TContext, TOwner> {
  /** Collapses one sustained probe failure run; the composition root supplies its owner. */
  failureLog: TelegramRepeatedFailureLogPort;
  state: TelegramThreadCapabilityStateRuntime;
  topicTargetStore: TelegramThreadCapabilityStore;
  ownsLock: (ctx: TContext) => boolean;
  isFollowerRegistered?: () => boolean;
  getRelayedThreadCapability?: () => boolean | undefined;
  suspendLiveThreadTarget?: () => void;
  updateStatus: (ctx: TContext) => void;
  recordEvent: (
    category: string,
    message: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramThreadCapabilityOrchestration<TContext, TOwner> {
  monitor: TelegramThreadCapabilityMonitor<TContext>;
  observeTarget: TelegramThreadTargetObservationHandler<TContext>;
  pollingPorts: TelegramThreadAwarePollingPorts<TContext, TOwner>;
}

export function createTelegramThreadCapabilityStateRuntime(): TelegramThreadCapabilityStateRuntime {
  let busPollingStarted = false;
  let topicModeUnavailable = false;
  let forceFreshLeaderThread = false;
  let requestedThreadName: string | undefined;
  return {
    isBusPollingStarted: () => busPollingStarted,
    setBusPollingStarted(started) {
      busPollingStarted = started;
    },
    isTopicModeUnavailable: () => topicModeUnavailable,
    setTopicModeUnavailable(unavailable) {
      topicModeUnavailable = unavailable;
    },
    isBusRuntimeEnabled: () => !topicModeUnavailable,
    shouldForceFreshLeaderThread: () => forceFreshLeaderThread,
    setForceFreshLeaderThread(forceFresh) {
      forceFreshLeaderThread = forceFresh;
    },
    getRequestedThreadName: () => requestedThreadName,
    setRequestedThreadName(threadName) {
      requestedThreadName = threadName;
    },
  };
}

export function createTelegramThreadCapabilityOrchestration<TContext, TOwner>(
  deps: TelegramThreadCapabilityOrchestrationDeps<TContext, TOwner>,
): TelegramThreadCapabilityOrchestration<TContext, TOwner> {
  let generation = 0;
  const lifecycle: TelegramThreadCapabilityLifecycle = {
    capture() {
      const expected = generation;
      return () => expected === generation;
    },
    invalidate() {
      generation++;
    },
  };
  const capabilityDeps: TelegramThreadCapabilityRuntimeDeps<TContext> = {
    lifecycle,
    getAllowedUserId: deps.getAllowedUserId,
    callApi: deps.callApi,
    observeGroupVisibility: deps.observeGroupVisibility,
    topicTargetStore: deps.topicTargetStore,
    ownsLock: deps.ownsLock,
    isFollowerRegistered: deps.isFollowerRegistered,
    getRelayedThreadCapability: deps.getRelayedThreadCapability,
    getPollingStartedWithTelegramBus: deps.state.isBusPollingStarted,
    setPollingStartedWithTelegramBus: deps.state.setBusPollingStarted,
    setTopicModeUnavailable: deps.state.setTopicModeUnavailable,
    suspendLiveThreadTarget: deps.suspendLiveThreadTarget,
    stopFollowerRegistration: deps.stopFollowerRegistration,
    startClassicPolling: deps.startClassicPolling,
    stopClassicPolling: deps.stopClassicPolling,
    startBusPolling: deps.startBusLeaderPolling,
    stopBusPolling: deps.stopBusLeaderPolling,
    startLeaderHealth: deps.startLeaderHealth,
    stopLeaderHealth: deps.stopLeaderHealth,
    isTopicModeUnavailableError: deps.isTopicModeUnavailableError,
    updateStatus: deps.updateStatus,
    recordEvent: deps.recordEvent,
    failureLog: deps.failureLog,
  };
  return {
    monitor: createTelegramThreadCapabilityMonitor(capabilityDeps),
    observeTarget: createTelegramThreadTargetObservationHandler(capabilityDeps),
    pollingPorts: createTelegramThreadAwarePollingPorts({
      lifecycle,
      getAllowedUserId: deps.getAllowedUserId,
      callApi: deps.callApi,
      observeGroupVisibility: deps.observeGroupVisibility,
      topicTargetStore: deps.topicTargetStore,
      isBusRuntimeEnabled: deps.isBusRuntimeEnabled,
      isTopicModeUnavailableError: deps.isTopicModeUnavailableError,
      getPollingStartedWithTelegramBus: deps.state.isBusPollingStarted,
      setPollingStartedWithTelegramBus: deps.state.setBusPollingStarted,
      setForceFreshLeaderThreadOnNextStart:
        deps.state.setForceFreshLeaderThread,
      startClassicPolling: deps.startClassicPolling,
      stopClassicPolling: deps.stopClassicPolling,
      startBusLeaderPolling: deps.startBusLeaderPolling,
      stopBusLeaderPolling: deps.stopBusLeaderPolling,
      startLeaderHealth: deps.startLeaderHealth,
      stopLeaderHealth: deps.stopLeaderHealth,
      registerFollowerWithLeader: deps.registerFollowerWithLeader,
      restoreFollowerWithLeader: deps.restoreFollowerWithLeader,
      hasRememberedWorkspaceBinding: deps.hasRememberedWorkspaceBinding,
      stopFollowerRegistration: deps.stopFollowerRegistration,
      recordEvent: deps.recordEvent,
      setTopicModeUnavailable: deps.state.setTopicModeUnavailable,
    }),
  };
}

export function getTelegramPrivateThreadCapability(bot: { has_topics_enabled?: unknown }): boolean | undefined {
  return typeof bot.has_topics_enabled === "boolean" ? bot.has_topics_enabled : undefined;
}

async function readTelegramThreadCapability(
  deps: TelegramThreadCapabilityReaderDeps,
  isCurrent: () => boolean,
): Promise<boolean | undefined> {
  const bot = await deps.callApi<{ has_topics_enabled?: boolean; can_read_all_group_messages?: boolean }>("getMe", {});
  if (isCurrent()) deps.observeGroupVisibility?.(bot.can_read_all_group_messages === true);
  return getTelegramPrivateThreadCapability(bot);
}

async function probeTelegramStartupThreadCapability(
  deps: TelegramStartupThreadCapabilityProbeDeps,
  isCurrent: () => boolean = () => true,
): Promise<boolean | undefined> {
  if (!isCurrent()) return;
  const threadModeEnabled = await readTelegramThreadCapability(deps, isCurrent);
  if (!isCurrent() || threadModeEnabled === undefined) return;
  const mode = threadModeEnabled ? "enabled" : "disabled";
  const phase = `startup-bot-topics-${mode}`;
  deps.topicTargetStore.setBotState({
    ...(threadModeEnabled ? deps.topicTargetStore.getBotState() : {}),
    threadMode: mode,
    updatedAtMs: (deps.getNowMs ?? Date.now)(),
    lastReconcileAction: phase,
  });
  await deps.topicTargetStore.persist();
  if (!isCurrent()) return;
  if (!threadModeEnabled)
    deps.recordEvent("bus", "Telegram Threaded Mode unavailable on startup", { phase });
  deps.setTopicModeUnavailable(!threadModeEnabled);
  return threadModeEnabled;
}

function hasTelegramClassicRestoreFailure(
  state: TelegramThreadCapabilityState,
): boolean {
  return (
    state.lastReconcileAction?.endsWith("-classic-restore-failed") ?? false
  );
}

function hasTelegramThreadCapabilityBindings(
  store: TelegramThreadCapabilityStore,
): boolean {
  return (
    store.list?.().some((record) => {
      return (
        typeof record.target?.chatId === "number" &&
        typeof record.target.threadId === "number" &&
        record.status !== "deleted" &&
        record.status !== "offline" &&
        record.status !== "stale"
      );
    }) ?? false
  );
}

/** Falls back to classic polling, recording a failed restore durably; false once the attempt is stale. */
async function restoreTelegramClassicPolling<TContext>(
  ctx: TContext,
  phase: string,
  deps: TelegramThreadCapabilityRuntimeDeps<TContext>,
  isCurrent: () => boolean,
): Promise<boolean> {
  try {
    await deps.startClassicPolling(ctx);
    return isCurrent();
  } catch (classicError) {
    if (!isCurrent()) return false;
    deps.topicTargetStore.setBotState({
      threadMode: "disabled",
      updatedAtMs: (deps.getNowMs ?? Date.now)(),
      lastReconcileAction: `${phase}-classic-restore-failed`,
    });
    await deps.topicTargetStore.persist();
    if (!isCurrent()) return false;
    deps.recordEvent("bus", classicError, {
      phase: `${phase}-classic-restore`,
    });
    return true;
  }
}

export async function applyTelegramThreadCapability<TContext>(
  ctx: TContext,
  threadModeEnabled: boolean,
  phase: string,
  deps: TelegramThreadCapabilityRuntimeDeps<TContext>,
  isCurrent: () => boolean = deps.lifecycle?.capture() ?? (() => true),
): Promise<void> {
  if (!isCurrent()) return;
  await deps.topicTargetStore.load();
  if (!isCurrent()) return;
  const nowMs = (deps.getNowMs ?? Date.now)();
  const previousBotState = deps.topicTargetStore.getBotState();
  if (!threadModeEnabled) {
    if (
      hasTelegramThreadCapabilityBindings(deps.topicTargetStore) &&
      !phase.endsWith("-confirmed")
    ) {
      deps.recordEvent("bus", "Telegram Threaded Mode probe deferred", {
        phase,
        reason: "active-thread-bindings-present",
      });
      return;
    }
    deps.topicTargetStore.setBotState({
      threadMode: "disabled",
      updatedAtMs: nowMs,
      lastReconcileAction: phase,
    });
    await deps.topicTargetStore.persist();
    if (!isCurrent()) return;
    deps.setTopicModeUnavailable(true);
    deps.stopFollowerRegistration();
    const hadLiveThreadTransport = deps.getPollingStartedWithTelegramBus();
    if (
      hadLiveThreadTransport ||
      hasTelegramClassicRestoreFailure(previousBotState)
    ) {
      deps.stopLeaderHealth();
      await deps.stopBusPolling();
      if (!isCurrent()) return;
      deps.setPollingStartedWithTelegramBus(false);
      if (hadLiveThreadTransport) deps.suspendLiveThreadTarget?.();
      if (!(await restoreTelegramClassicPolling(ctx, phase, deps, isCurrent)))
        return;
    }
    deps.updateStatus(ctx);
    return;
  }
  deps.topicTargetStore.setBotState({
    ...deps.topicTargetStore.getBotState(),
    threadMode: "enabled",
    updatedAtMs: nowMs,
    lastReconcileAction: phase,
  });
  await deps.topicTargetStore.persist();
  if (!isCurrent()) return;
  deps.setTopicModeUnavailable(false);
  if (!deps.getPollingStartedWithTelegramBus() && deps.ownsLock(ctx)) {
    await deps.stopClassicPolling();
    if (!isCurrent()) return;
    deps.setPollingStartedWithTelegramBus(true);
    try {
      await deps.startBusPolling(ctx);
      if (!isCurrent()) return;
      deps.startLeaderHealth();
    } catch (error) {
      if (!isCurrent()) return;
      deps.setPollingStartedWithTelegramBus(false);
      const threadModeUnavailable =
        deps.isTopicModeUnavailableError?.(error) === true;
      if (threadModeUnavailable) {
        deps.topicTargetStore.setBotState({
          threadMode: "disabled",
          updatedAtMs: nowMs,
          lastReconcileAction: `${phase}-unavailable`,
        });
        await deps.topicTargetStore.persist();
        if (!isCurrent()) return;
        deps.setTopicModeUnavailable(true);
      }
      if (!(await restoreTelegramClassicPolling(ctx, phase, deps, isCurrent)))
        return;
      deps.updateStatus(ctx);
      if (threadModeUnavailable) return;
      throw error;
    }
  }
  deps.updateStatus(ctx);
}

export function createTelegramThreadAwarePollingPorts<TContext, TOwner>(
  deps: TelegramThreadAwarePollingDeps<TContext, TOwner>,
): TelegramThreadAwarePollingPorts<TContext, TOwner> {
  let generation = 0, followerGeneration = 0;
  const startPolling = async (
    ctx: TContext,
    options?: TelegramPollingStartOptions,
  ): Promise<void> => {
    const automaticStartup = options?.automaticStartup;
    const explicitReconnect = !automaticStartup && options?.forceFreshLeaderThread === true;
    const expectedGeneration = ++generation;
    deps.lifecycle?.invalidate();
    const isLifecycleCurrent = deps.lifecycle?.capture() ?? (() => true);
    const isCurrent = () =>
      expectedGeneration === generation && isLifecycleCurrent();
    await deps.topicTargetStore.load();
    if (!isCurrent()) return;
    let startupThreadCapability: boolean | undefined;
    try {
      startupThreadCapability = await probeTelegramStartupThreadCapability(
        deps,
        isCurrent,
      );
    } catch (error) {
      if (!isCurrent()) return;
      deps.recordEvent("bus", error, { phase: "startup-thread-mode-probe" });
    }
    if (!isCurrent()) return;
    const knownClassic = startupThreadCapability === false ||
      startupThreadCapability === undefined && deps.topicTargetStore.getBotState().threadMode === "disabled";
    const exactThreadOnly = automaticStartup === "exact-thread";
    if (exactThreadOnly && startupThreadCapability !== true)
      throw new Error("Telegram remembered Thread restore requires confirmed Threaded Mode.");
    if (automaticStartup && !knownClassic && !deps.hasRememberedWorkspaceBinding?.(ctx)) {
      deps.recordEvent("bus", "Telegram automatic Thread startup refused: session binding is unavailable.", {
        phase: "leader-auto-connect-skip", reason: "session-binding-unavailable",
      });
      throw new Error("Telegram automatic Thread startup requires a remembered session binding.");
    }
    deps.setTopicModeUnavailable(startupThreadCapability !== true);
    if (deps.isBusRuntimeEnabled()) {
      deps.setTopicModeUnavailable(false);
      try {
        deps.setPollingStartedWithTelegramBus(true);
        deps.setForceFreshLeaderThreadOnNextStart(explicitReconnect);
        await deps.startBusLeaderPolling(ctx, automaticStartup, explicitReconnect ? true : undefined);
        if (!isCurrent()) return;
        deps.startLeaderHealth();
        return;
      } catch (error) {
        if (!isCurrent()) return;
        deps.setPollingStartedWithTelegramBus(false);
        if (exactThreadOnly || !deps.isTopicModeUnavailableError(error)) throw error;
        deps.setTopicModeUnavailable(true);
        await deps.topicTargetStore.load();
        if (!isCurrent()) return;
        deps.topicTargetStore.setBotState({
          threadMode: "disabled",
          updatedAtMs: Date.now(),
          lastReconcileAction: "thread-mode-unavailable",
        });
        await deps.topicTargetStore.persist();
        if (!isCurrent()) return;
        deps.recordEvent("bus", error, { phase: "thread-mode-unavailable" });
      } finally {
        if (isCurrent()) deps.setForceFreshLeaderThreadOnNextStart(false);
      }
    }
    deps.setPollingStartedWithTelegramBus(false);
    if (exactThreadOnly) throw new Error("Telegram remembered Thread restore cannot start classic polling.");
    await deps.startClassicPolling(ctx);
  };
  const stopPolling = async (): Promise<void> => {
    const expectedGeneration = ++generation;
    deps.lifecycle?.invalidate();
    deps.setForceFreshLeaderThreadOnNextStart(false);
    deps.stopLeaderHealth();
    if (deps.getPollingStartedWithTelegramBus()) {
      await deps.stopBusLeaderPolling();
      if (expectedGeneration === generation)
        deps.setPollingStartedWithTelegramBus(false);
      return;
    }
    await deps.stopClassicPolling();
  };
  const refreshFollowerState = async (assertAuthority?: () => void) => {
    const store = deps.topicTargetStore, refresh = store.refresh ?? store.load;
    assertAuthority?.();
    try {
      await refresh.call(store);
    } catch (error) {
      try {
        deps.recordEvent("bus", error, { phase: "follower-readiness-refresh-refused", source: "local" });
      } catch { /* Diagnostics cannot replace the original local refusal. */ }
      throw error;
    }
    assertAuthority?.();
    return store.getBotState().threadMode;
  };
  const registerFollowerWithOwner = async (
    ctx: TContext,
    owner: TOwner,
    options?: TelegramFollowerRegistrationOptions,
  ): Promise<TelegramFollowerRegistrationResult> => {
    const request = ++followerGeneration, expectedGeneration = generation;
    const assertCaller = options?.assertAuthority, remainingMs = options?.readiness?.remainingMs, wait = options?.readiness?.wait;
    assertCaller?.();
    const recoverConnection = options?.recoverConnection;
    const store = deps.topicTargetStore, delegate = deps.registerFollowerWithLeader;
    const refresh = store.refresh, load = store.load, getState = store.getBotState, lifecycle = deps.lifecycle;
    const lifecycleCurrent = lifecycle?.capture() ?? (() => true);
    let lost = false, checking = false;
    const assertAuthority = () => {
      if (lost || checking) { lost = true; throw new TelegramFollowerRegistrationCancelledError(); }
      checking = true;
      try {
        assertCaller?.();
        if (request !== followerGeneration || expectedGeneration !== generation || deps.lifecycle !== lifecycle || !lifecycleCurrent() ||
          deps.topicTargetStore !== store || store.refresh !== refresh || store.load !== load || store.getBotState !== getState ||
          deps.registerFollowerWithLeader !== delegate || lost)
          throw new TelegramFollowerRegistrationCancelledError();
      } catch (error) { lost = true; throw error; }
      finally { checking = false; }
    };
    const readRemaining = () => {
      assertAuthority();
      const remaining = remainingMs?.();
      assertAuthority();
      return remaining;
    };
    const firstRemaining = readRemaining();
    if (firstRemaining !== undefined && (!Number.isFinite(firstRemaining) || firstRemaining <= 0)) return "readiness-expired";
    let waiting = false;
    for (;;) {
      const before = readRemaining();
      if (before !== undefined && (!Number.isFinite(before) || before <= 0)) return "readiness-expired";
      const mode = await refreshFollowerState(assertAuthority);
      const remaining = readRemaining();
      if (remaining !== undefined && (!Number.isFinite(remaining) || remaining <= 0)) return "readiness-expired";
      if (mode === "disabled") return undefined;
      if (mode === "enabled") break;
      if (remaining === undefined || !wait) return "pending";
      if (!waiting) {
        waiting = true;
        try { deps.recordEvent("bus", "Waiting for original Telegram leader Thread mode.", { phase: "follower-readiness-wait" }); }
        catch { /* Diagnostics cannot turn unknown readiness into registration failure. */ }
      }
      assertAuthority();
      const canObserve = await wait();
      assertAuthority();
      if (!canObserve) return "readiness-expired";
    }
    // The same original budget may wait for native connection only; the issued request keeps its independent ACK timeout.
    try {
      const result = await delegate.call(deps, ctx, owner, { ...(recoverConnection === undefined ? {} : { recoverConnection }), assertAuthority,
        ...(remainingMs && wait ? { connectionReadiness: { remainingMs, wait } } : {}), });
      assertAuthority();
      return result;
    } catch (error) {
      assertAuthority();
      if (error instanceof TelegramFollowerReadinessExpiredError) return "readiness-expired";
      throw error;
    }
  };
  const restoreFollowerWithOwner = async (
    ctx: TContext,
    owner: TOwner,
  ): Promise<boolean | undefined> => {
    if ((await refreshFollowerState()) !== "enabled") {
      deps.recordEvent(
        "bus",
        "Telegram follower auto-connect skipped: Threaded Mode is not enabled.",
        {
          phase: "follower-auto-connect-skip",
          reason: "thread-mode-unavailable",
        },
      );
      return undefined;
    }
    if (!deps.hasRememberedWorkspaceBinding?.(ctx)) {
      deps.recordEvent(
        "bus",
        "Telegram follower auto-connect skipped: no binding for this session.",
        {
          phase: "follower-auto-connect-skip",
          reason: "session-binding-unavailable",
        },
      );
      return undefined;
    }
    return deps.restoreFollowerWithLeader?.(ctx, owner);
  };
  return {
    startPolling,
    stopPolling,
    canAutoStartSession: async (ctx, mode) => {
      if (deps.topicTargetStore.refresh) await deps.topicTargetStore.refresh();
      else await deps.topicTargetStore.load();
      // Known classic continuity has no Workspace binding; unknown mode cannot authorize a new Thread.
      return deps.hasRememberedWorkspaceBinding?.(ctx) === true || (mode !== "exact-thread" && deps.topicTargetStore.getBotState().threadMode === "disabled");
    },
    registerFollowerWithOwner,
    restoreFollowerWithOwner,
    stopFollowerRegistration() { followerGeneration++; deps.stopFollowerRegistration(); },
  };
}

function createTelegramThreadTargetObservationHandler<TContext>(
  deps: TelegramThreadCapabilityRuntimeDeps<TContext>,
): TelegramThreadTargetObservationHandler<TContext> {
  let transitionPending = false;
  return async (ctx) => {
    if (transitionPending) return;
    if (deps.topicTargetStore.getBotState().threadMode === "enabled") return;
    transitionPending = true;
    const isCurrent = deps.lifecycle?.capture() ?? (() => true);
    try {
      await applyTelegramThreadCapability(
        ctx,
        true,
        "thread-target-observed",
        deps,
        isCurrent,
      );
    } catch (error) {
      if (!isCurrent()) return;
      deps.recordEvent("bus", error, { phase: "thread-target-observed" });
    } finally {
      transitionPending = false;
    }
  };
}

export function canProbeTelegramThreadCapability<TContext>(
  ctx: TContext,
  deps: Pick<
    TelegramThreadCapabilityRuntimeDeps<TContext>,
    "ownsLock" | "isFollowerRegistered"
  >,
): boolean {
  return deps.ownsLock(ctx) || deps.isFollowerRegistered?.() === true;
}

export function createTelegramThreadCapabilityMonitor<TContext>(
  deps: TelegramThreadCapabilityRuntimeDeps<TContext>,
): TelegramThreadCapabilityMonitor<TContext> {
  const intervalMs =
    deps.intervalMs ?? TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS;
  let interval: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let transitionPromise: Promise<void> | undefined;
  let consecutiveDisabledProbes = 0;
  // An absent leader endpoint repeats one identical probe failure every interval; the port collapses the run.
  const capabilityFailureLog = guardTelegramRepeatedFailureLog(deps.failureLog);
  const stop = (): void => {
    generation += 1;
    capabilityFailureLog.reset();
    if (interval) clearInterval(interval);
    interval = undefined;
    deps.lifecycle?.invalidate();
  };
  const check = (ctx: TContext): void => {
    if (transitionPromise || !canProbeTelegramThreadCapability(ctx, deps)) {
      return;
    }
    const expectedGeneration = generation;
    const isLifecycleCurrent = deps.lifecycle?.capture() ?? (() => true);
    const isCurrent = (): boolean =>
      generation === expectedGeneration && isLifecycleCurrent();
    let tracked: Promise<void>;
    // A registered follower learns the capability from the leader's heartbeat instead of probing through the bus.
    const relayed = deps.ownsLock(ctx) ? undefined : deps.getRelayedThreadCapability?.();
    tracked = (relayed !== undefined ? Promise.resolve(relayed) : readTelegramThreadCapability(deps, isCurrent))
      .then(async (threadModeEnabled) => {
        if (!isCurrent()) return;
        capabilityFailureLog.settled();
        if (threadModeEnabled === undefined) {
          if (
            deps.topicTargetStore.getBotState().threadMode !== "enabled" &&
            !deps.getPollingStartedWithTelegramBus() &&
            deps.ownsLock(ctx)
          ) {
            await applyTelegramThreadCapability(
              ctx,
              true,
              "capability-monitor-retry",
              deps,
              isCurrent,
            );
          }
          return;
        }
        if (threadModeEnabled) consecutiveDisabledProbes = 0;
        const botState = deps.topicTargetStore.getBotState();
        const current = botState.threadMode;
        // Persisted capability is not proof that this owner started its local bus.
        if (threadModeEnabled && current === "enabled" &&
            (deps.getPollingStartedWithTelegramBus() || !deps.ownsLock(ctx))) return;
        if (!threadModeEnabled && current === "disabled") {
          if (
            !deps.ownsLock(ctx) ||
            !hasTelegramClassicRestoreFailure(botState)
          ) {
            return;
          }
          await applyTelegramThreadCapability(
            ctx,
            false,
            "capability-monitor-disabled-confirmed",
            deps,
            isCurrent,
          );
          return;
        }
        if (
          !threadModeEnabled &&
          hasTelegramThreadCapabilityBindings(deps.topicTargetStore)
        ) {
          consecutiveDisabledProbes += 1;
          if (
            consecutiveDisabledProbes <
            TELEGRAM_THREAD_CAPABILITY_DISABLED_CONFIRMATION_PROBES
          ) {
            deps.recordEvent("bus", "Telegram Threaded Mode probe deferred", {
              phase: "capability-monitor-disabled",
              reason: "active-thread-bindings-present",
              consecutiveDisabledProbes,
            });
            return;
          }
        }
        await applyTelegramThreadCapability(
          ctx,
          threadModeEnabled,
          threadModeEnabled
            ? "capability-monitor-enabled"
            : consecutiveDisabledProbes >=
                TELEGRAM_THREAD_CAPABILITY_DISABLED_CONFIRMATION_PROBES
              ? "capability-monitor-disabled-confirmed"
              : "capability-monitor-disabled",
          deps,
          isCurrent,
        );
      })
      .catch((error) => {
        if (!isCurrent()) return;
        capabilityFailureLog.record(error);
      })
      .finally(() => {
        if (transitionPromise === tracked) transitionPromise = undefined;
      });
    transitionPromise = tracked;
  };
  return {
    start(ctx) {
      stop();
      // Disabled-mode confirmation counts consecutive probes of one run, never observations from before a restart.
      consecutiveDisabledProbes = 0;
      const expectedGeneration = generation;
      interval = setInterval(() => {
        if (generation !== expectedGeneration) return;
        try {
          check(ctx);
        } catch (error) {
          try {
            stop();
          } catch {
            /* Timer shutdown must not escape the callback. */
          }
          capabilityFailureLog.record(error);
        }
      }, intervalMs);
      interval.unref?.();
    },
    stop,
  };
}

export class TelegramPollingBatchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramPollingBatchValidationError";
  }
}

/**
 * The saved cursor changed while the request was in flight. This is an ordinary validation/stale
 * refusal, not a low-cursor anomaly: no batch classification, journal append or worker signal runs.
 */
export class TelegramPollingBatchStaleCursorError extends TelegramPollingBatchValidationError {
  readonly requestedCursor: number | undefined;
  readonly currentCursor: number | undefined;

  constructor(
    requestedCursor: number | undefined,
    currentCursor: number | undefined,
  ) {
    super(
      `Telegram polling saved cursor changed while getUpdates was in flight (requested ${String(requestedCursor)}, current ${String(currentCursor)}).`,
    );
    this.name = "TelegramPollingBatchStaleCursorError";
    this.requestedCursor = requestedCursor;
    this.currentCursor = currentCursor;
  }
}

/**
 * A structurally valid, strictly increasing response whose first update is at or below the exact
 * saved cursor used for the request. Carries only redacted numeric evidence for guarded diagnosis.
 */
export class TelegramPollingBatchCursorRegressionError extends TelegramPollingBatchValidationError {
  readonly first: number;
  readonly last: number;
  readonly count: number;
  readonly savedCursor: number;

  constructor(
    first: number,
    last: number,
    count: number,
    savedCursor: number,
  ) {
    super(
      `Telegram getUpdates returned a strictly increasing batch from ${first} to ${last} (${count} updates) at or below saved cursor ${savedCursor}.`,
    );
    this.name = "TelegramPollingBatchCursorRegressionError";
    this.first = first;
    this.last = last;
    this.count = count;
    this.savedCursor = savedCursor;
  }
}

/** Bounded, redacted evidence that polling stopped at the exact saved cursor; never a reset or replay grant. */
export interface TelegramPollingLowCursorStop {
  savedCursor: number;
  first: number;
  last: number;
  count: number;
}

export interface TelegramPollingLowCursorStopInput
  extends TelegramPollingLowCursorStop {
  /** Caller proves the exact current polling owner still holds authority through publication. */
  isCurrent: () => boolean;
}

export type TelegramPollingLowCursorStopFailureReason =
  | "existing-stop"
  | "unreadable-stop-evidence"
  | "unconfirmed-reopen"
  | "record-failed";

/** Terminal low-cursor stop refusal; the underlying journal or regression error stays available as `cause`. */
export class TelegramPollingLowCursorStopError extends Error {
  readonly reason: TelegramPollingLowCursorStopFailureReason;
  readonly savedCursor: number | undefined;
  readonly first: number | undefined;
  readonly last: number | undefined;
  readonly count: number | undefined;

  constructor(
    reason: TelegramPollingLowCursorStopFailureReason,
    message: string,
    options: {
      stop?: TelegramPollingLowCursorStop;
      cause?: unknown;
    } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "TelegramPollingLowCursorStopError";
    this.reason = reason;
    this.savedCursor = options.stop?.savedCursor;
    this.first = options.stop?.first;
    this.last = options.stop?.last;
    this.count = options.stop?.count;
  }
}

export class TelegramPollingCursorBootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramPollingCursorBootstrapError";
  }
}

export interface TelegramPollingCursorCutoverDeps {
  getLegacyCursor: () => number | undefined;
  readJournal: () => {
    acceptedThroughUpdateId?: number;
    entries: readonly { updateId: number }[];
  };
  publishJournalCursor: (acceptedThroughUpdateId: number) => MaybePromise<void>;
  removeLegacyCursor: (confirm: () => void) => MaybePromise<void>;
  assertCurrent?: () => void;
}

/** Transfer one legacy config cursor into journal authority before deleting it. */
export async function cutOverTelegramPollingCursor(
  deps: TelegramPollingCursorCutoverDeps,
): Promise<void> {
  const legacyCursor = deps.getLegacyCursor();
  if (legacyCursor === undefined) return;
  deps.assertCurrent?.();
  const snapshot = deps.readJournal();
  const expected = snapshot.acceptedThroughUpdateId ??
    Math.max(legacyCursor, snapshot.entries.at(-1)?.updateId ?? legacyCursor);
  if (snapshot.acceptedThroughUpdateId === undefined)
    await deps.publishJournalCursor(expected);
  const confirm = () => {
    deps.assertCurrent?.();
    if (deps.getLegacyCursor() !== legacyCursor || deps.readJournal().acceptedThroughUpdateId !== expected)
      throw new Error("Telegram legacy polling cursor transfer was not confirmed.");
  };
  confirm();
  await deps.removeLegacyCursor(confirm);
}

export interface TelegramPollingBatchAdmissionResult {
  updateCount: number;
  latestUpdateId?: number;
}

export interface TelegramPollingBatchAdmissionDeps<
  TUpdate extends TelegramUpdate,
> extends TelegramRuntimeEventRecorderPort {
  updates: readonly TUpdate[];
  appendBatch: (
    updates: readonly TUpdate[],
    acceptedThroughUpdateId?: number,
  ) => MaybePromise<unknown>;
  getAcceptedThroughUpdateId?: () => number | undefined;
  /** Exact saved cursor captured before the request await; the live cursor must still match it. */
  getRequestedSavedCursor?: () => number | undefined;
  signalWorker: () => void;
  onPhaseChange?: (
    phase: TelegramPollingWorkPhase,
    currentUpdateId?: number,
  ) => void;
}

function validateTelegramPollingBatchStructure(
  updates: readonly TelegramUpdate[],
): void {
  // Structural and internal ordering failures remain the public base error. Only a fully valid
  // strictly increasing batch below the exact requested saved cursor is a typed cursor anomaly.
  let previousUpdateId: number | undefined;
  for (const update of updates) {
    if (
      !Number.isSafeInteger(update.update_id) ||
      update.update_id < 0 ||
      (previousUpdateId !== undefined && update.update_id <= previousUpdateId)
    ) {
      throw new TelegramPollingBatchValidationError(
        `Telegram getUpdates returned non-monotonic update id ${String(update.update_id)} after ${String(previousUpdateId)}`,
      );
    }
    previousUpdateId = update.update_id;
  }
}

function validateTelegramPollingBatchCursor(
  updates: readonly TelegramUpdate[],
  lastUpdateId?: number,
): void {
  const first = updates[0]?.update_id;
  const last = updates.at(-1)?.update_id;
  if (
    lastUpdateId !== undefined &&
    Number.isSafeInteger(lastUpdateId) &&
    lastUpdateId >= 0 &&
    first !== undefined &&
    last !== undefined &&
    first <= lastUpdateId
  ) {
    throw new TelegramPollingBatchCursorRegressionError(
      first,
      last,
      updates.length,
      lastUpdateId,
    );
  }
}

function assertTelegramPollingBatchCursorUnchanged(
  updates: readonly TelegramUpdate[],
  requestedCursor: number | undefined,
  currentCursor: number | undefined,
): void {
  if (requestedCursor === currentCursor) return;
  // Genuine malformed payloads stay ordinary validation failures even when the cursor also moved.
  validateTelegramPollingBatchStructure(updates);
  throw new TelegramPollingBatchStaleCursorError(requestedCursor, currentCursor);
}

function validateTelegramPollingBatch(
  updates: readonly TelegramUpdate[],
  lastUpdateId?: number,
): void {
  validateTelegramPollingBatchStructure(updates);
  validateTelegramPollingBatchCursor(updates, lastUpdateId);
}

export async function admitTelegramPollingUpdateBatch<
  TUpdate extends TelegramUpdate,
>(
  deps: TelegramPollingBatchAdmissionDeps<TUpdate>,
): Promise<TelegramPollingBatchAdmissionResult> {
  const acceptedThroughUpdateId = deps.getAcceptedThroughUpdateId?.();
  const validationCursor = deps.getRequestedSavedCursor
    ? deps.getRequestedSavedCursor()
    : acceptedThroughUpdateId;
  assertTelegramPollingBatchCursorUnchanged(deps.updates, validationCursor, acceptedThroughUpdateId);
  validateTelegramPollingBatch(deps.updates, validationCursor);
  const latestUpdateId = getLatestTelegramUpdateId(deps.updates);
  if (latestUpdateId === undefined) return { updateCount: 0 };
  reportTelegramPollingPhase(
    deps,
    "persisting-journal",
    deps.updates[0]?.update_id,
  );
  await deps.appendBatch(deps.updates, latestUpdateId);
  try {
    deps.signalWorker();
  } catch (error) {
    deps.recordRuntimeEvent?.("polling", error, {
      phase: "worker-signal",
      updateCount: deps.updates.length,
      latestUpdateId,
    });
  }
  return { updateCount: deps.updates.length, latestUpdateId };
}

/** @internal One native incoming response only, not historical freshness, cursor ACK or execution authority. */
export interface TelegramPollingFirstObservation<TUpdate extends TelegramUpdate> {
  readonly requestedAfterUpdateId: number;
  readonly updates: readonly Readonly<TUpdate>[];
  /** A supplied update must be this exact scoped record, never a decoded/copied DTO. */
  readonly assertCurrent: (update?: Readonly<TUpdate>) => void;
}

function observeFirstTelegramPollingBatch<TUpdate extends TelegramUpdate>(
  updates: readonly TUpdate[], requestedAfterUpdateId: number | undefined,
  observe: (scope: Readonly<TelegramPollingFirstObservation<TUpdate>>) => void, assertOwner: () => void,
): void {
  const unavailable = () => new Error("Telegram polling first observation is unavailable.");
  assertOwner();
  if (!Number.isSafeInteger(requestedAfterUpdateId) || requestedAfterUpdateId! < 0 || updates.length > TELEGRAM_LONG_POLL_LIMIT) throw unavailable();
  validateTelegramPollingBatch(updates, requestedAfterUpdateId);
  if (!updates.length) return;
  const wire = JSON.stringify(updates), snapshot: TUpdate[] = JSON.parse(wire);
  const scoped = Object.freeze(snapshot.map(update => Object.freeze(update)));
  let active = true, lost = false, checking = false;
  const assertCurrent = (update?: Readonly<TUpdate>) => {
    if (!active || lost || checking) { lost = true; throw unavailable(); }
    checking = true;
    try {
      assertOwner();
      if ((update !== undefined && !scoped.includes(update)) || JSON.stringify(updates) !== wire || JSON.stringify(scoped) !== wire) throw unavailable();
      assertOwner();
      if (lost || !active) throw unavailable();
    } catch { lost = true; throw unavailable(); }
    finally { checking = false; }
  };
  try {
    assertCurrent();
    if (observe(Object.freeze({ requestedAfterUpdateId: requestedAfterUpdateId!, updates: scoped, assertCurrent })) !== undefined) throw unavailable();
    assertCurrent();
  } catch { lost = true; throw unavailable(); }
  finally { active = false; }
}

/** Bot API, journal and progress ports shared by one poll loop and its restartable runner. */
export interface TelegramPollLoopTransportPorts<
  TUpdate extends TelegramUpdate,
> extends TelegramRuntimeEventRecorderPort {
  deleteWebhook: (signal: AbortSignal) => Promise<unknown>;
  getUpdates: (
    body: Record<string, unknown>,
    signal: AbortSignal,
    assertAuthority?: () => void,
  ) => Promise<TUpdate[]>;
  getUpdatesRequestBudgetMs?: (body: Record<string, unknown>) => number;
  /** @internal Opt-in, synchronous and fail-closed; runs before response/cursor/phase/append callbacks. No scope may escape. */
  onFirstUpdateBatch?: (scope: Readonly<TelegramPollingFirstObservation<TUpdate>>) => void;
  appendUpdateBatch: (
    updates: readonly TUpdate[],
    acceptedThroughUpdateId?: number,
    evidence?: PollingDigest[],
  ) => MaybePromise<unknown>;
  capturePollingAdmission?: (current: () => boolean) => PollingGrant & {
    append: (updates: readonly TUpdate[], cursor: number, expectedCursor: number | undefined,
      evidence: PollingDigest[] | undefined, preventRetry: () => void, cutover?: DisjointCutover) => Promise<void>;
  };
  getPollingSnapshot?: () => PollingSnapshot;
  captureProbeScope?: () => ProbeScope | undefined;
  /** Clearance is revalidated after State admission, before the synchronous journal CAS. */
  admitDisjointProbe?: (input: {
    scope?: ProbeScope;
    updates: readonly TUpdate[];
    previous: PollingDigest[];
    received: PollingDigest[];
    offset: undefined;
    isCurrent: () => boolean;
    publish?: (cutover: DisjointCutover, received: PollingDigest[]) => Promise<void>;
  }) => MaybePromise<boolean>;
  getAcceptedThroughUpdateId?: () => number | undefined;
  /** Strict write-once stop evidence for this source scope; unreadable evidence stops polling. */
  readLowCursorStop?: () => TelegramPollingLowCursorStop | undefined;
  /** Publish stop evidence once, fenced by the exact current polling generation; failures stop polling. */
  recordLowCursorStop?: (
    input: TelegramPollingLowCursorStopInput,
  ) => TelegramPollingLowCursorStop;
  getJournalEntryCount: () => number;
  signalUpdateWorker: () => void;
  onPhaseChange?: (
    phase: TelegramPollingWorkPhase,
    currentUpdateId?: number,
  ) => void;
  onSuccessfulResponse?: (updateCount: number) => void;
}

export interface TelegramPollLoopDeps<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
> extends TelegramPollLoopTransportPorts<TUpdate> {
  ctx: TContext;
  signal: AbortSignal;
  config: TelegramPollingConfig;
  onErrorStatus: (message: string) => void;
  onStatusReset: () => void;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TelegramPollLoopRunnerDeps<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
> extends TelegramPollLoopTransportPorts<TUpdate> {
  getConfig: () => TelegramPollingConfig;
  updateStatus: (ctx: TContext, message?: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function sleepTelegramPollingRetry(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      finish();
    };
    timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function createTelegramPollLoopRunner<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
>(
  deps: TelegramPollLoopRunnerDeps<TUpdate, TContext>,
): (ctx: TContext, signal: AbortSignal) => Promise<void> {
  const sleep = deps.sleep ?? sleepTelegramPollingRetry;
  return (ctx, signal) =>
    runTelegramPollLoop({
      ctx,
      signal,
      config: deps.getConfig(),
      deleteWebhook: deps.deleteWebhook,
      captureProbeScope: deps.captureProbeScope,
      getPollingSnapshot: deps.getPollingSnapshot,
      admitDisjointProbe: deps.admitDisjointProbe,
      getUpdates: deps.getUpdates,
      getUpdatesRequestBudgetMs: deps.getUpdatesRequestBudgetMs,
      onFirstUpdateBatch: deps.onFirstUpdateBatch,
      appendUpdateBatch: deps.appendUpdateBatch,
      capturePollingAdmission: deps.capturePollingAdmission,
      getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId,
      readLowCursorStop: deps.readLowCursorStop,
      recordLowCursorStop: deps.recordLowCursorStop,
      getJournalEntryCount: deps.getJournalEntryCount,
      signalUpdateWorker: deps.signalUpdateWorker,
      onErrorStatus: (message) => {
        updateTelegramPollingStatusSafely(deps.updateStatus, ctx, {
          message,
          recordRuntimeEvent: deps.recordRuntimeEvent,
        });
      },
      onStatusReset: () => {
        updateTelegramPollingStatusSafely(deps.updateStatus, ctx, {
          recordRuntimeEvent: deps.recordRuntimeEvent,
        });
      },
      sleep,
      onPhaseChange: deps.onPhaseChange,
      onSuccessfulResponse: deps.onSuccessfulResponse,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    });
}

function getTelegramPollingErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isTelegramGetUpdatesConflictError(error: unknown): boolean {
  return getTelegramPollingErrorMessage(error).includes(
    "Conflict: terminated by other getUpdates request",
  );
}

function reportTelegramPollingPhase(
  deps: TelegramRuntimeEventRecorderPort & {
    onPhaseChange?: (
      phase: TelegramPollingWorkPhase,
      currentUpdateId?: number,
    ) => void;
  },
  phase: TelegramPollingWorkPhase,
  currentUpdateId?: number,
): void {
  try {
    deps.onPhaseChange?.(phase, currentUpdateId);
  } catch (error) {
    deps.recordRuntimeEvent?.("polling", error, {
      phase: "phase-observer",
    });
  }
}

function reportTelegramPollingResponse<
  TUpdate extends TelegramUpdate,
  TContext,
>(deps: TelegramPollLoopDeps<TUpdate, TContext>, updateCount: number): void {
  try {
    deps.onSuccessfulResponse?.(updateCount);
  } catch (error) {
    deps.recordRuntimeEvent?.("polling", error, {
      phase: "response-observer",
    });
  }
}

function getTelegramPollingAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

async function requestTelegramUpdatesWithinBudget<
  TUpdate extends TelegramUpdate,
  TContext,
>(
  deps: TelegramPollLoopDeps<TUpdate, TContext>,
  body: Record<string, unknown>,
  originalGetUpdates?: TelegramPollLoopDeps<TUpdate, TContext>["getUpdates"],
  assertAuthority?: () => void,
  ordinaryGuard?: PollingGrant["ordinaryGuard"],
): Promise<TUpdate[]> {
  if (deps.signal.aborted) throw getTelegramPollingAbortReason(deps.signal);
  const configuredBudgetMs = deps.getUpdatesRequestBudgetMs?.(body);
  const timeoutMs =
    typeof configuredBudgetMs === "number" &&
    Number.isFinite(configuredBudgetMs) &&
    configuredBudgetMs > 0
      ? Math.floor(configuredBudgetMs)
      : getTelegramGetUpdatesRequestBudgetMs(body);
  const controller = new AbortController();
  const abortFromOwner = () => {
    controller.abort(getTelegramPollingAbortReason(deps.signal));
  };
  deps.signal.addEventListener("abort", abortFromOwner, { once: true });
  if (deps.signal.aborted) abortFromOwner();
  const timeout = setTimeout(() => {
    controller.abort(new TelegramGetUpdatesTimeoutError(timeoutMs));
  }, timeoutMs);
  let onRequestAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onRequestAbort = () =>
      reject(getTelegramPollingAbortReason(controller.signal));
    controller.signal.addEventListener("abort", onRequestAbort, {
      once: true,
    });
    if (controller.signal.aborted) onRequestAbort();
  });
  const operation = Promise.resolve()
    .then(() => {
      if (controller.signal.aborted) {
        throw getTelegramPollingAbortReason(controller.signal);
      }
      if (originalGetUpdates) {
        const port = Object.getOwnPropertyDescriptor(deps, "getUpdates");
        if (!port || !Object.hasOwn(port, "value") || port.value !== originalGetUpdates)
          throw new Error("Telegram polling first-observation request port changed.");
      }
      const request = originalGetUpdates ?? deps.getUpdates;
      if (!assertAuthority) return request.call(deps, body, controller.signal);
      assertAuthority();
      const local = ordinaryGuard?.request === request ? ordinaryGuard.assertGeneration : assertAuthority;
      return request.call(deps, body, controller.signal, local);
    })
    .catch((error) => {
      if (controller.signal.aborted) {
        throw getTelegramPollingAbortReason(controller.signal);
      }
      throw error;
    });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    clearTimeout(timeout);
    deps.signal.removeEventListener("abort", abortFromOwner);
    if (onRequestAbort) {
      controller.signal.removeEventListener("abort", onRequestAbort);
    }
  }
}

function isTelegramPollingLowCursorStop(
  value: unknown,
): value is TelegramPollingLowCursorStop {
  if (!value || typeof value !== "object") return false;
  const stop = value as Record<string, unknown>;
  const isNonNegative = (field: unknown): field is number =>
    typeof field === "number" &&
    Number.isSafeInteger(field) &&
    field >= 0;
  const isPositive = (field: unknown): field is number =>
    typeof field === "number" &&
    Number.isSafeInteger(field) &&
    field > 0;
  return (
    isNonNegative(stop.savedCursor) &&
    isNonNegative(stop.first) &&
    isNonNegative(stop.last) &&
    isPositive(stop.count) &&
    stop.first <= stop.last &&
    stop.first <= stop.savedCursor &&
    stop.count <= stop.last - stop.first + 1
  );
}

function matchesPollingStop(stop: TelegramPollingLowCursorStop, value?: TelegramPollingLowCursorStop): boolean {
  return value?.savedCursor === stop.savedCursor && value.first === stop.first &&
    value.last === stop.last && value.count === stop.count;
}

function readTelegramPollingLowCursorStop(
  deps: Pick<TelegramPollLoopTransportPorts<TelegramUpdate>, "readLowCursorStop">,
):
  | { kind: "none" }
  | { kind: "present"; stop: TelegramPollingLowCursorStop }
  | { kind: "failed"; error: unknown } {
  if (!deps.readLowCursorStop) return { kind: "none" };
  try {
    const evidence = deps.readLowCursorStop();
    if (evidence === undefined) return { kind: "none" };
    if (!isTelegramPollingLowCursorStop(evidence)) {
      return {
        kind: "failed",
        error: new Error("Telegram low-cursor stop evidence has an invalid shape."),
      };
    }
    return {
      kind: "present",
      stop: {
        savedCursor: evidence.savedCursor,
        first: evidence.first,
        last: evidence.last,
        count: evidence.count,
      },
    };
  } catch (error) {
    return { kind: "failed", error };
  }
}

function reportTelegramPollingLowCursorStop(
  deps: TelegramRuntimeEventRecorderPort & {
    onErrorStatus?: (message: string) => void;
  },
  error: unknown,
  details: Record<string, unknown>,
): void {
  try {
    deps.recordRuntimeEvent?.("polling", error, {
      phase: "low-cursor-stop",
      ...details,
    });
  } catch {
    // Diagnostics cannot prevent the terminal stop.
  }
  try {
    deps.onErrorStatus?.(getTelegramPollingErrorMessage(error));
  } catch {
    // Polling status can outlive its context.
  }
}

function createTelegramPollingGenerationCurrentCheck<
  TUpdate extends TelegramUpdate,
  TContext,
>(deps: TelegramPollLoopDeps<TUpdate, TContext>): () => boolean {
  const signal = deps.signal;
  const config = deps.config;
  const botToken = config.botToken;
  const ctx = deps.ctx;
  return () =>
    !signal.aborted &&
    deps.signal === signal &&
    deps.config === config &&
    deps.config.botToken === botToken &&
    deps.ctx === ctx;
}

function stopTelegramPollingForLowCursorRegression<
  TUpdate extends TelegramUpdate,
  TContext,
>(
  deps: TelegramPollLoopDeps<TUpdate, TContext>,
  error: TelegramPollingBatchCursorRegressionError,
  isCurrent: () => boolean,
): TelegramPollingBatchCursorRegressionError | TelegramPollingLowCursorStopError {
  const stop: TelegramPollingLowCursorStop = {
    savedCursor: error.savedCursor,
    first: error.first,
    last: error.last,
    count: error.count,
  };
  const record = deps.recordLowCursorStop;
  if (!record) {
    const failure = new TelegramPollingLowCursorStopError(
      "record-failed",
      `Telegram polling stopped: durable low-cursor stop recorder is unavailable (saved cursor ${stop.savedCursor}, observed ${stop.first}..${stop.last}, ${stop.count} updates).`,
      { stop, cause: error },
    );
    reportTelegramPollingLowCursorStop(deps, failure, {
      reason: failure.reason,
      ...stop,
    });
    return failure;
  }
  try {
    record({
      savedCursor: stop.savedCursor,
      first: stop.first,
      last: stop.last,
      count: stop.count,
      isCurrent,
    });
  } catch (recordError) {
    const failure = new TelegramPollingLowCursorStopError(
      "record-failed",
      `Telegram polling stopped: durable low-cursor stop evidence could not be recorded (saved cursor ${stop.savedCursor}, observed ${stop.first}..${stop.last}, ${stop.count} updates).`,
      { stop, cause: recordError },
    );
    reportTelegramPollingLowCursorStop(deps, failure, {
      reason: failure.reason,
      ...stop,
    });
    return failure;
  }
  reportTelegramPollingLowCursorStop(deps, error, {
    reason: "cursor-regression",
    ...stop,
  });
  return error;
}

export async function runTelegramPollLoop<
  TUpdate extends TelegramUpdate,
  TContext = unknown,
>(deps: TelegramPollLoopDeps<TUpdate, TContext>): Promise<void> {
  if (!deps.config.botToken) return;
  const captured = deps.captureProbeScope?.();
  const probeScope = captured?.current() ? captured : undefined;
  const initialLowCursorStop = readTelegramPollingLowCursorStop(deps);
  if (initialLowCursorStop.kind === "failed") {
    const error = new TelegramPollingLowCursorStopError(
      "unreadable-stop-evidence",
      "Telegram polling stopped: durable low-cursor stop evidence could not be read.",
      { cause: initialLowCursorStop.error },
    );
    reportTelegramPollingLowCursorStop(deps, error, {
      reason: error.reason,
    });
    throw error;
  }
  const ordinary = deps.capturePollingAdmission?.(createTelegramPollingGenerationCurrentCheck(deps));
  if (initialLowCursorStop.kind === "present") {
    const stop = initialLowCursorStop.stop;
    // A legacy range cannot authenticate a non-empty response. Only an empty
    // offset-free head probe or the exact durable receipt can release this hold.
    let recovery = "unknown-custody";
    const owner = createTelegramPollingGenerationCurrentCheck(deps);
    const current = () => owner() && !!probeScope?.current() && (!ordinary || ordinary.current());
    const matches = (value?: TelegramPollingLowCursorStop) => matchesPollingStop(stop, value);
    let attempted = false;
    try {
      if (stop.last >= stop.savedCursor) recovery = "overlapping-range";
      else if (probeScope?.withEmptyProbe && !deps.onFirstUpdateBatch) {
        const reopened = await probeScope.withEmptyProbe(async journal => {
          const active = () => current() && journal.current();
          if (!active()) return false;
          const snapshot = journal.readCursorSource();
          const resume = snapshot.acceptedThroughUpdateId === 0 && matches(snapshot.emptyProbeStop);
          if (!resume && snapshot.acceptedThroughUpdateId !== stop.savedCursor) {
            recovery = "cursor-mismatch";
            return false;
          }
          const revision = snapshot.revision ?? 0;
          const assertClear = () => {
            if (!active() || probeScope.clearanceRevision?.() !== revision ||
                !matches(journal.readLowCursorStop()) || !active())
              throw new Error("Telegram empty probe clearance changed.");
          };
          recovery = snapshot.pollingBatch ? "retained-window" : "legacy-no-window";
          if (!resume) {
            const head = await requestTelegramUpdatesWithinBudget(deps, { timeout: 0, limit: 1 }, undefined, assertClear);
            if (!Array.isArray(head) || head.length) return false;
          }
          assertClear();
          // The commit callback runs under journal exclusion; never re-enter clearance there.
          attempted = true;
          journal.completeEmptyProbe(stop, revision, active);
          if (!active() || journal.readLowCursorStop() !== undefined) return false;
          const file = journal.readCursorSource();
          return file.acceptedThroughUpdateId === 0 && !file.pollingBatch && matches(file.emptyProbeStop) &&
            !file.entries.length && !file.sourceCompletions?.length && !file.operatorDispositions?.length && active();
        });
        if (reopened && current()) recovery = "reopened";
      } else if (probeScope) {
        const snapshot = deps.getPollingSnapshot?.();
        const cursor = snapshot ? snapshot.acceptedThroughUpdateId : deps.getAcceptedThroughUpdateId?.();
        if (cursor !== stop.savedCursor) recovery = "cursor-mismatch";
        else if (current() && probeScope.clearanceRevision?.() !== undefined)
          recovery = snapshot?.pollingBatch ? "retained-window" : "legacy-no-window";
      }
    } catch {
      // An unavailable or uncertain observation never authorizes a second probe or removal.
    }
    if (recovery !== "reopened") {
      const error = new TelegramPollingLowCursorStopError(
        attempted ? "unconfirmed-reopen" : "existing-stop",
        attempted ? "Telegram polling stopped: empty probe completion was not confirmed." :
        `Telegram polling stopped: durable low-cursor stop evidence is present (saved cursor ${stop.savedCursor}, observed ${stop.first}..${stop.last}, ${stop.count} updates).`,
        { stop },
      );
      reportTelegramPollingLowCursorStop(deps, error, { reason: error.reason, recovery, ...stop });
      throw error;
    }
  }
  let consecutiveGetUpdatesConflicts = 0;
  let consecutiveFailures = 0;
  const retryConflict = async () => {
    consecutiveGetUpdatesConflicts += 1;
    if (
      consecutiveGetUpdatesConflicts >= TELEGRAM_GET_UPDATES_CONFLICT_STOP_LIMIT
    ) {
      throw new TelegramPersistentGetUpdatesConflictError(
        consecutiveGetUpdatesConflicts,
      );
    }
    await deps.sleep(
      consecutiveGetUpdatesConflicts <
        TELEGRAM_GET_UPDATES_CONFLICT_FAST_RETRY_LIMIT
        ? TELEGRAM_GET_UPDATES_CONFLICT_FAST_RETRY_MS
        : TELEGRAM_GET_UPDATES_CONFLICT_SLOW_RETRY_MS,
      deps.signal,
    );
  };
  try {
    await deps.deleteWebhook(deps.signal);
  } catch {
    // ignore
  }
  if (deps.signal.aborted) return;
  // Webhook teardown may outlive a journal publication. Decide bootstrap and replay from one fresh snapshot.
  const snapshot = deps.getPollingSnapshot?.();
  const initialCursor = snapshot ? snapshot.acceptedThroughUpdateId : deps.getAcceptedThroughUpdateId?.();
  const emptyBarrier = !!snapshot?.emptyProbeStop;
  if (initialLowCursorStop.kind === "present") {
    const stop = initialLowCursorStop.stop;
    if (!probeScope?.current() || (ordinary && !ordinary.current()) || initialCursor !== 0 || snapshot?.pollingBatch ||
        !matchesPollingStop(stop, snapshot?.emptyProbeStop) || readTelegramPollingLowCursorStop(deps).kind !== "none") {
      const error = new TelegramPollingLowCursorStopError("unconfirmed-reopen",
        "Telegram polling stopped: empty probe receipt changed before polling.", { stop });
      reportTelegramPollingLowCursorStop(deps, error, { reason: error.reason, ...stop });
      throw error;
    }
  }
  if (initialCursor === undefined && deps.getJournalEntryCount() > 0) {
    throw new TelegramPollingCursorBootstrapError(
      "Telegram polling cursor is missing while the durable update journal is non-empty.",
    );
  }
  const assertOrdinaryOwner = ordinary && (() => {
    if (!ordinary.current()) throw new Error("Telegram polling request authority changed.");
  });
  if (initialCursor === undefined) {
    const assertInitial = ordinary && (() => ordinary.assertBootstrap(undefined));
    try {
      const request = buildTelegramInitialSyncRequest();
      reportTelegramPollingPhase(deps, "long-poll");
      const updates = await requestTelegramUpdatesWithinBudget(deps, request, undefined, assertInitial);
      if (ordinary) {
        if (!ordinary.current()) return;
        validateTelegramPollingBatchStructure(updates);
      } else {
        assertTelegramPollingBatchCursorUnchanged(updates, initialCursor, deps.getAcceptedThroughUpdateId?.());
      }
      reportTelegramPollingResponse(deps, updates.length);
      const lastUpdateId = getLatestTelegramUpdateId(updates);
      if (lastUpdateId !== undefined) reportTelegramPollingPhase(deps, "persisting-offset", lastUpdateId);
      if (ordinary) {
        // Even an empty response must not fall through over new cursorless custody.
        await ordinary.bootstrap(lastUpdateId);
        if (!ordinary.current()) return;
        ordinary.assertBootstrap(lastUpdateId);
      } else if (lastUpdateId !== undefined) await deps.appendUpdateBatch([], lastUpdateId);
      if (lastUpdateId !== undefined) {
        deps.recordRuntimeEvent?.(
          "polling",
          new Error("Initialized Telegram cursor without executing history."),
          { phase: "cursor-bootstrap", lastUpdateId },
        );
      }
    } catch (error) {
      if (shouldStopTelegramPolling(deps.signal.aborted, error)) return;
      if (ordinary) {
        if (!ordinary.current()) return;
        // A later successful authority read cannot certify the outcome of offset -1.
        throw error;
      }
      reportTelegramPollingPhase(deps, "retrying");
      if (isTelegramGetUpdatesConflictError(error)) {
        await retryConflict();
      } else
        deps.recordRuntimeEvent?.("polling", error, {
          phase: "initial-sync",
          ...(error instanceof TelegramGetUpdatesTimeoutError
            ? { timeoutMs: error.timeoutMs }
            : {}),
        });
    }
  }
  let currentUpdateId: number | undefined;
  let lowCursorStopHandled = false;
  // An empty successful response retires only this loop's exact transport ACK.
  // Keep the journal cursor for admission and recheck it across every await.
  if (emptyBarrier && initialCursor !== 0) throw new Error("Polling barrier cursor changed.");
  let acknowledgedCursor = emptyBarrier ? 0 : undefined;

  let probe = emptyBarrier ? undefined : snapshot?.pollingBatch;
  if (probe && probe.at(-1)?.updateId !== initialCursor) throw new Error("Polling evidence cursor changed.");
  while (!deps.signal.aborted) {
    lowCursorStopHandled = false;
    let unsafeRetry = false;
    try {
      currentUpdateId = undefined;
      if (ordinary && !ordinary.current()) return;
      const requestedAfterUpdateId = deps.getAcceptedThroughUpdateId?.();
      const request = buildTelegramLongPollRequest(
        probe || requestedAfterUpdateId === acknowledgedCursor ? undefined : requestedAfterUpdateId,
      );
      const admitProbe = probeScope && request.offset === undefined && !deps.onFirstUpdateBatch ? deps.admitDisjointProbe : undefined;
      const probeOwner = admitProbe ? createTelegramPollingGenerationCurrentCheck(deps) : undefined;
      reportTelegramPollingPhase(deps, "long-poll");
      const observe = deps.onFirstUpdateBatch;
      const owner = observe ? { ctx: deps.ctx, signal: deps.signal, config: deps.config, getUpdates: deps.getUpdates,
        getUpdatesRequestBudgetMs: deps.getUpdatesRequestBudgetMs, appendUpdateBatch: deps.appendUpdateBatch,
        getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId, signalUpdateWorker: deps.signalUpdateWorker, onFirstUpdateBatch: observe } : undefined;
      const token = owner?.config.botToken;
      let updates = await requestTelegramUpdatesWithinBudget(deps, request, owner?.getUpdates, assertOrdinaryOwner, ordinary?.ordinaryGuard);
      if (ordinary && !ordinary.current()) return;
      const observedPort = Object.getOwnPropertyDescriptor(deps, "onFirstUpdateBatch");
      if ((observedPort && !Object.hasOwn(observedPort, "value")) || observedPort?.value !== observe)
        throw new Error("Telegram polling first-observation port changed.");
      const assertFirstObservationOwner = () => {
        if (!owner) throw new Error("Telegram polling first-observation owner changed.");
        const fields = Object.getOwnPropertyDescriptors(deps), credential = Object.getOwnPropertyDescriptor(owner.config, "botToken");
        if (owner.signal.aborted || !credential || !Object.hasOwn(credential, "value") || credential.value !== token ||
          Object.entries(owner).some(([key, value]) => fields[key] ? !Object.hasOwn(fields[key], "value") || fields[key].value !== value : value !== undefined))
          throw new Error("Telegram polling first-observation owner changed.");
      };
      // Preserve first-observation ownership before reading the live cursor or classifying the response.
      if (observe && owner) assertFirstObservationOwner();
      assertTelegramPollingBatchCursorUnchanged(
        updates,
        requestedAfterUpdateId,
        deps.getAcceptedThroughUpdateId?.(),
      );
      let evidence: PollingDigest[] | undefined;
      validateTelegramPollingBatchStructure(updates);
      const previous = probe;
      if (previous && requestedAfterUpdateId === initialCursor && !observe && updates.length && initialCursor !== undefined) {
        const firstNew = updates.findIndex(update => update.update_id > initialCursor);
        const count = firstNew < 0 ? updates.length : firstNew;
        // A crash before confirmation can leave an exact suffix of the prior packet.
        // Preserve the full wire window if we crash again after admitting new work.
        if (count && count <= previous.length && updates.slice(0, count).every((update, index) => {
          const prior = previous[previous.length - count + index]!;
          return prior.updateId === update.update_id && prior.sourceSha256 === pollingDigest(update).sourceSha256;
        })) {
          updates = updates.slice(count);
          evidence = previous.slice(-count).concat(updates.map(pollingDigest));
        }
      }
      let cursorRegression: TelegramPollingBatchCursorRegressionError | undefined;
      try {
        validateTelegramPollingBatchCursor(updates, requestedAfterUpdateId);
      } catch (error) {
        if (error instanceof TelegramPollingBatchCursorRegressionError) {
          cursorRegression = error;
        } else {
          throw error;
        }
      }
      if (cursorRegression) {
        const isCurrent = createTelegramPollingGenerationCurrentCheck(deps);
        if (!isCurrent()) {
          throw new Error(
            "Telegram polling owner changed before low-cursor stop classification.",
          );
        }
        const window = previous ?? (admitProbe ? deps.getPollingSnapshot?.().pollingBatch : undefined);
        if (admitProbe && probeOwner && !observe && window?.length &&
            window.at(-1)?.updateId === requestedAfterUpdateId &&
            cursorRegression.last < window[0]!.updateId && updates.length <= TELEGRAM_LONG_POLL_LIMIT) {
          // The journal checks its own predecessor under serialization. Never re-enter it from the commit fence.
          const current = () => probeOwner() && request.offset === undefined && deps.admitDisjointProbe === admitProbe;
          if (!current() || deps.getAcceptedThroughUpdateId?.() !== requestedAfterUpdateId)
            throw new Error("Polling probe authority changed.");
          // A failed or uncertain cutover cannot become a fresh probe or stop write.
          const preventRetry = () => { unsafeRetry = true; };
          const admitted = admitProbe({ scope: probeScope, updates, previous: window, received: updates.map(pollingDigest),
            offset: undefined, isCurrent: current,
            publish: ordinary && ((cutover, received) => {
              preventRetry();
              return ordinary.append(updates, received.at(-1)!.updateId, requestedAfterUpdateId, received, preventRetry, cutover);
            }),
          });
          if (typeof admitted === "boolean" ? admitted : await admitted) {
            if (ordinary && (!ordinary.current() || !current() || !probeScope?.current())) return;
            probe = undefined;
            acknowledgedCursor = undefined;
            consecutiveGetUpdatesConflicts = consecutiveFailures = 0;
            reportTelegramPollingResponse(deps, updates.length);
            if (ordinary && (!ordinary.current() || !current() || !probeScope?.current())) return;
            deps.signalUpdateWorker();
            continue;
          }
        }
        lowCursorStopHandled = true;
        throw stopTelegramPollingForLowCursorRegression(
          deps,
          cursorRegression,
          isCurrent,
        );
      }
      if (observe && owner) observeFirstTelegramPollingBatch(updates, requestedAfterUpdateId, observe, assertFirstObservationOwner);
      reportTelegramPollingResponse(deps, updates.length);
      consecutiveGetUpdatesConflicts = 0;
      currentUpdateId = updates[0]?.update_id;
      await admitTelegramPollingUpdateBatch({
        updates,
        appendBatch: ordinary ? (batch, cursor) => ordinary.append(batch, cursor!, requestedAfterUpdateId, evidence,
          () => { unsafeRetry = true; })
          : evidence ? (batch, cursor) => deps.appendUpdateBatch(batch, cursor, evidence) : deps.appendUpdateBatch,
        getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId,
        // Admission rechecks exact cursor equality before classifying or journaling the response.
        getRequestedSavedCursor: () => requestedAfterUpdateId,
        signalWorker: () => { if (!ordinary || ordinary.current()) deps.signalUpdateWorker(); },
        onPhaseChange: deps.onPhaseChange,
        recordRuntimeEvent: deps.recordRuntimeEvent,
      });
      acknowledgedCursor = updates.length === 0 && !evidence ? requestedAfterUpdateId : undefined;
      probe = undefined;
      consecutiveFailures = 0;
      currentUpdateId = undefined;
    } catch (error) {
      if (lowCursorStopHandled || unsafeRetry) throw error;
      if (shouldStopTelegramPolling(deps.signal.aborted, error)) return;
      if (ordinary) {
        try {
          if (!ordinary.current()) return;
        } catch (unavailable) {
          // No status, conflict takeover or new request until the captured owner is verified.
          deps.recordRuntimeEvent?.("polling", unavailable, { phase: "owner-observation" });
          await deps.sleep(getTelegramPollingRetryDelayMs(++consecutiveFailures), deps.signal);
          continue;
        }
      }
      reportTelegramPollingPhase(deps, "retrying", currentUpdateId);
      if (isTelegramGetUpdatesConflictError(error)) {
        await retryConflict();
        continue;
      }
      deps.recordRuntimeEvent?.("polling", error, {
        phase:
          error instanceof TelegramGetUpdatesTimeoutError
            ? "long-poll"
            : "loop",
        ...(error instanceof TelegramGetUpdatesTimeoutError
          ? { timeoutMs: error.timeoutMs }
          : {}),
      });
      consecutiveGetUpdatesConflicts = 0;
      consecutiveFailures += 1;
      deps.onErrorStatus(getTelegramPollingErrorMessage(error));
      // Cap the pause, not retry count: outages must recover without manual reconnect.
      await deps.sleep(
        getTelegramPollingRetryDelayMs(consecutiveFailures),
        deps.signal,
      );
      if (deps.signal.aborted) return;
      deps.onStatusReset();
    }
  }
}
