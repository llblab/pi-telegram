/**
 * Regression tests for the Telegram polling runtime domain
 * Covers polling request helpers, stop conditions, and the long-poll loop runtime in one suite
 * Zones: telegram transport, polling runtime
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  admitTelegramPollingUpdateBatch,
  applyTelegramThreadCapability,
  buildTelegramInitialSyncRequest,
  buildTelegramLongPollRequest,
  canProbeTelegramThreadCapability,
  createTelegramDurablePollingRuntimeAssembly,
  createTelegramPollingActivityReader,
  createTelegramPollingAdmissionRuntime,
  createTelegramPollingController,
  createTelegramPollingControllerRuntime,
  createTelegramPollingControllerState,
  createTelegramPollingStateReader,
  createTelegramPollLoopRunner,
  createTelegramThreadAwarePollingPorts,
  createTelegramThreadCapabilityMonitor,
  createTelegramThreadCapabilityOrchestration,
  createTelegramThreadCapabilityStateRuntime,
  type TelegramThreadCapabilityState,
  type TelegramPollingFirstObservation,
  type TelegramPollingLowCursorStopInput,
  type TelegramPollLoopDeps,
  createTelegramThreadTargetObservationBinding,
  cutOverTelegramPollingCursor,
  getLatestTelegramUpdateId,
  getTelegramGetUpdatesRequestBudgetMs,
  getTelegramPollingRetryDelayMs,
  isTelegramGetUpdatesConflictError,
  isTelegramPollingControllerActive,
  runTelegramPollLoop,
  shouldStartTelegramPolling,
  shouldStopTelegramPolling,
  sleepTelegramPollingRetry,
  startTelegramPollingRuntime,
  stopTelegramPollingRuntime,
  TELEGRAM_ALLOWED_UPDATES,
  TELEGRAM_GET_UPDATES_CONFLICT_STOP_LIMIT,
  TelegramPersistentGetUpdatesConflictError,
  TelegramGetUpdatesTimeoutError,
  TelegramPollingBatchCursorRegressionError,
  TelegramPollingBatchStaleCursorError,
  TelegramPollingBatchValidationError,
  TelegramPollingCursorBootstrapError,
  TelegramPollingLowCursorStopError,
} from "../lib/polling.ts";
import * as Journal from "../lib/journal.ts";
import { createTelegramConfigStore } from "../lib/config.ts";
import { createTelegramBusAwareApiRuntime } from "../lib/bus-api.ts";
import { createTelegramApiClient, createTelegramBridgeApiRuntime, setTelegramApiHttpsFetchForTesting, TelegramApiAuthorityError } from "../lib/telegram-api.ts";
import { delayedWorkspaceAdmission } from "./fixtures/workspace.ts";
import { createTelegramPollingCursorPreparation, createTelegramUpdateAdmissionLifecycleRuntime, createTelegramUpdateWorkerRuntime } from "../lib/updates.ts";
import { createTelegramWorkspaceAdmissionLedger, createTelegramWorkspaceAdmissionProfileKey } from "../lib/workspace-admission.ts";
import { createTelegramLockRuntime, TelegramFileTransactionBusyError, tryTelegramSqliteTransaction, withTelegramRuntimeStateTransaction } from "../lib/locks.ts";
import { createPassthroughFailureLog } from "./fixtures/failure-log.ts";
import { createTelegramFailureRunLog } from "../lib/logging.ts";

const TEST_CONTEXT = "ctx";
const NOOP_JOURNAL_ADMISSION = {
  appendUpdateBatch: (_updates: readonly { update_id: number }[]) => undefined,
  getAcceptedThroughUpdateId: () => 1,
  getJournalEntryCount: () => 0,
  signalUpdateWorker: () => {},
};

async function waitForPollingCondition(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

type ObservedUpdate = { update_id: number; message: { text: string } };
function firstObservationHarness() {
  const controller = new AbortController(), events: string[] = [], errors: unknown[] = [];
  const raw: ObservedUpdate[] = [{ update_id: 2, message: { text: "original" } }];
  let captured: Readonly<TelegramPollingFirstObservation<ObservedUpdate>> | undefined;
  const deps: TelegramPollLoopDeps<ObservedUpdate, string> = {
    ctx: "original-context", signal: controller.signal, config: { botToken: "123:offline-polling-observation" },
    async deleteWebhook() {}, async getUpdates() { events.push("fetch"); return raw; },
    getAcceptedThroughUpdateId() { events.push("cursor"); return 1; }, getJournalEntryCount: () => 0,
    onFirstUpdateBatch(scope) { events.push("first"); captured = scope; scope.assertCurrent(scope.updates[0]); },
    onSuccessfulResponse() { events.push("response"); }, onPhaseChange(phase) { events.push(phase); },
    appendUpdateBatch() { events.push("append"); }, signalUpdateWorker() { events.push("signal"); controller.abort(); },
    onErrorStatus() { events.push("error"); }, onStatusReset() {},
    async sleep() { events.push("retry"); controller.abort(); }, recordRuntimeEvent(_owner, error) { errors.push(error); },
  };
  return { deps, controller, events, errors, raw, get scope() { return captured; }, run: () => runTelegramPollLoop(deps) };
}

for (const artifact of ["source", "compiled"] as const)
test(`Native polling retains journal authority across an unverifiable source guard (${artifact})`, async () => {
  const journalModule = artifact === "source" ? await import("../lib/journal.ts") : await import("../dist/lib/journal.js");
  const polling = artifact === "source" ? { runTelegramPollLoop } : await import("../dist/lib/polling.js");
  const lag = artifact === "source" ? await import("../lib/loop-lag.ts") : await import("../dist/lib/loop-lag.js");
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-poll-guard-")), path = join(dir, "journal.json"), guard = join(dir, "runtime", "journals.mutex.sqlite");
  const serialize = journalModule.createTelegramJournalSourceSerialization(() => guard);
  const journal = journalModule.createTelegramUpdateJournalStore({ path, withSourceSerialization: serialize,
    botIdentity: journalModule.createTelegramUpdateJournalBotIdentity({ botToken: "123:offline-polling-observation", botId: 77 }) });
  const h = firstObservationHarness(); let retries = 0, signals = 0;
  try {
    journal.appendBatch([{ update_id: 1, message: { text: "already accepted" } }], 1);
    const original = journal.read(), originalBytes = fs.readFileSync(path, "utf8");
    const alias = join(dir, "linked-source-mutex");
    fs.linkSync(guard, alias);
    const inode = fs.lstatSync(guard).ino;
    const waits = lag.readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0;
    h.deps.getAcceptedThroughUpdateId = () => journal.read().acceptedThroughUpdateId;
    h.deps.getJournalEntryCount = () => journal.read().entries.length;
    h.deps.appendUpdateBatch = (updates, cursor) => { journal.appendBatch(updates, cursor); };
    h.deps.signalUpdateWorker = () => { signals++; h.controller.abort(); };
    h.deps.sleep = async delay => {
      retries++; assert.equal(retries, 1); assert.equal(delay, 1000);
      assert.equal(signals, 0); assert.equal(h.errors.length, 1);
      assert.ok(h.errors[0] instanceof Error); assert.equal(h.errors[0].name, "TelegramPrivateFileError");
      assert.deepEqual(journal.read(), original); assert.equal(fs.readFileSync(path, "utf8"), originalBytes);
      assert.equal(fs.lstatSync(guard).ino, inode);
      assert.equal(fs.lstatSync(alias).ino, inode);
      assert.equal(lag.readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0, waits);
      // This fixture is the sole writer: simulate a separately authorized repair, never automatic cleanup.
      fs.unlinkSync(alias);
    };
    await polling.runTelegramPollLoop(h.deps);
    assert.equal(retries, 1); assert.equal(signals, 1);
    assert.equal(journal.read().acceptedThroughUpdateId, 2);
    assert.deepEqual(journal.read().entries.map(entry => entry.updateId), [1, 2]);
    assert.deepEqual(journal.read().entries[0], original.entries[0]); assert.equal(fs.lstatSync(guard).ino, inode);
  } finally { h.controller.abort(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Polling first observation verifies unchanged owner and cursor before response, phase, append and signal callbacks", async () => {
  const h = firstObservationHarness(); await h.run();
  const seen = h.events.slice(h.events.indexOf("fetch"));
  assert.deepEqual(seen, ["fetch", "cursor", "first", "response", "cursor", "persisting-journal", "append", "signal"]);
  assert.deepEqual(h.errors, []); assert.ok(h.scope); assert.ok(Object.isFrozen(h.scope) && Object.isFrozen(h.scope.updates));
  assert.ok(Object.isFrozen(h.scope.updates[0])); assert.notEqual(h.scope.updates[0], h.raw[0]);
  assert.equal(h.scope.requestedAfterUpdateId, 1); assert.throws(h.scope.assertCurrent);
});

for (const owner of ["runner", "controller"] as const)
test(`Polling first observation reaches the native ${owner} without a new polling owner`, async () => {
  const h = firstObservationHarness();
  if (owner === "runner") {
    const run = createTelegramPollLoopRunner({ ...h.deps, getConfig: () => h.deps.config, updateStatus() {} });
    await run(h.deps.ctx, h.controller.signal);
  } else {
    const controller = createTelegramPollingControllerRuntime({ ...h.deps, getConfig: () => h.deps.config,
      hasBotToken: () => true, stopTypingLoop() {}, updateStatus() {}, createAbortController: () => h.controller });
    try {
      controller.start(h.deps.ctx);
      await waitForPollingCondition(() => h.events.includes("signal"), "Native controller did not forward the first-observation port");
    } finally { await controller.stop(); }
  }
  assert.ok(h.scope); assert.throws(h.scope.assertCurrent); assert.deepEqual(h.errors, []);
});

for (const loss of ["generation", "transport", "replaced-port"] as const)
test(`Ordinary polling retains both fences inside the request (${loss})`, async () => {
  const h = firstObservationHarness();
  let elected = true, entered = 0, localChecks = 0;
  h.deps.onFirstUpdateBatch = undefined;
  const request: typeof h.deps.getUpdates = async (_body, _signal, assertLocal) => {
    entered++;
    await Promise.resolve();
    if (loss === "generation") h.deps.ctx = "successor";
    else elected = false;
    if (loss !== "replaced-port" && !elected) throw new Error("Transport revoked");
    assertLocal!();
    h.events.push("issued");
    return h.raw;
  };
  h.deps.getUpdates = request;
  h.deps.capturePollingAdmission = current => {
    if (loss === "replaced-port") h.deps.getUpdates = (...args) => request(...args);
    return {
      current: () => current() && elected,
      ordinaryGuard: { request, assertGeneration() { localChecks++; if (!current()) throw new Error("Generation revoked"); } },
      assertBootstrap: () => assert.fail(), bootstrap: async () => assert.fail(), append: async () => assert.fail(),
    };
  };
  await h.run();
  assert.deepEqual([entered, localChecks, h.events.includes("issued"), h.events.includes("signal")],
    [1, loss === "generation" ? 1 : 0, false, false]);
});

test("Polling first observation is closed before ordinary response and append callbacks", async () => {
  const h = firstObservationHarness();
  h.deps.onSuccessfulResponse = () => { assert.ok(h.scope); assert.throws(h.scope.assertCurrent); h.events.push("response"); };
  h.deps.appendUpdateBatch = () => { assert.ok(h.scope); assert.throws(h.scope.assertCurrent); h.events.push("append"); };
  await h.run(); assert.deepEqual(h.errors, []); assert.ok(h.events.includes("append"));
});

test("Polling first observation binds exact scoped records, not equal DTOs or restored failed attempts", async () => {
  const h = firstObservationHarness(); let original: (() => void) | undefined, refusedCopy = false, refusedRestoration = false;
  h.deps.onFirstUpdateBatch = scope => {
    original = scope.assertCurrent;
    try { scope.assertCurrent(structuredClone(scope.updates[0]!)); } catch { refusedCopy = true; }
    try { scope.assertCurrent(scope.updates[0]); } catch { refusedRestoration = true; }
  };
  await h.run(); assert.ok(original); assert.throws(original); assert.equal(refusedCopy, true); assert.equal(refusedRestoration, true);
  assert.ok(h.events.includes("retry")); assert.equal(h.events.includes("response"), false); assert.equal(h.events.includes("append"), false);
});

for (const side of ["raw", "snapshot"] as const)
test(`Polling first observation refuses ${side} mutation without ordinary fallback`, async () => {
  const h = firstObservationHarness(); let refusedMutation = false, refusedRestoration = false;
  h.deps.onFirstUpdateBatch = scope => {
    const data = side === "raw" ? h.raw[0]! : scope.updates[0]!;
    data.message.text = "changed"; try { scope.assertCurrent(); } catch { refusedMutation = true; } data.message.text = "original";
    try { scope.assertCurrent(); } catch { refusedRestoration = true; }
  };
  await h.run(); assert.equal(refusedMutation, true); assert.equal(refusedRestoration, true);
  assert.equal(h.events.includes("append"), false); assert.equal(h.events.includes("signal"), false);
});

test("Polling first observation refuses Promise continuations and never spans an await", async () => {
  const h = firstObservationHarness(); let later: Promise<void> | undefined;
  h.deps.onFirstUpdateBatch = async scope => {
    later = Promise.resolve().then(() => { assert.throws(scope.assertCurrent); }); await later;
  };
  await h.run(); await later; assert.ok(h.events.includes("retry")); assert.equal(h.events.includes("append"), false);
});

test("Polling first observation callback refusal is not swallowed as diagnostic success", async () => {
  const h = firstObservationHarness(); h.deps.onFirstUpdateBatch = () => { throw new Error("Controlled private refusal"); };
  await h.run(); assert.ok(h.events.includes("retry")); assert.equal(h.events.includes("response"), false);
  assert.equal(h.events.includes("append"), false); assert.equal(h.events.includes("signal"), false);
  assert.ok(h.errors.length > 0); assert.equal(h.errors.some(error => error instanceof Error && error.message.includes("Controlled private refusal")), false);
});

for (const port of ["ctx", "config", "token", "getUpdates", "getUpdatesRequestBudgetMs", "appendUpdateBatch", "getAcceptedThroughUpdateId", "signalUpdateWorker", "onFirstUpdateBatch"] as const)
test(`Polling first observation refuses in-flight ${port} renewal before granting a scope`, async () => {
  const h = firstObservationHarness(); let observations = 0;
  h.deps.onFirstUpdateBatch = () => { observations++; };
  const read = h.deps.getUpdates;
  h.deps.getUpdates = async (...args) => {
    const updates = await read(...args);
    if (port === "ctx") h.deps.ctx = "other-context";
    else if (port === "config") h.deps.config = { ...h.deps.config };
    else if (port === "token") h.deps.config.botToken = "123:changed";
    else if (port === "getUpdates") h.deps.getUpdates = h.deps.getUpdates.bind(h.deps);
    else if (port === "getUpdatesRequestBudgetMs") h.deps.getUpdatesRequestBudgetMs = () => 10_000;
    else if (port === "appendUpdateBatch") h.deps.appendUpdateBatch = () => {};
    else if (port === "getAcceptedThroughUpdateId") h.deps.getAcceptedThroughUpdateId = () => 1;
    else if (port === "signalUpdateWorker") h.deps.signalUpdateWorker = () => {};
    else h.deps.onFirstUpdateBatch = () => {};
    return updates;
  };
  await h.run(); assert.equal(observations, 0); assert.ok(h.events.includes("retry")); assert.equal(h.events.includes("append"), false);
});

test("Polling first observation pins the actual request callable before deferred issue, not only after restoration", async () => {
  const h = firstObservationHarness(); let wrongTransportCalls = 0, observations = 0;
  const original = h.deps.getUpdates;
  h.deps.onFirstUpdateBatch = () => { observations++; };
  h.deps.getUpdatesRequestBudgetMs = () => {
    h.deps.getUpdates = async () => { wrongTransportCalls++; h.deps.getUpdates = original; return h.raw; };
    return 10_000;
  };
  await h.run(); assert.equal(wrongTransportCalls, 0); assert.equal(observations, 0);
  assert.ok(h.events.includes("retry")); assert.equal(h.events.includes("append"), false);
});

test("Polling first observation refuses source-owner descriptor substitution without executing its getter", async () => {
  const h = firstObservationHarness(); let getterCalls = 0;
  h.deps.onFirstUpdateBatch = scope => {
    const signal = h.deps.signalUpdateWorker;
    Object.defineProperty(h.deps, "signalUpdateWorker", { configurable: true, get() { getterCalls++; return signal; } });
    assert.throws(scope.assertCurrent);
  };
  await h.run(); assert.equal(getterCalls, 0); assert.equal(h.events.includes("append"), false);
});

test("Polling first observation poisons caught data-observation reentry", async () => {
  const h = firstObservationHarness(); let nested = false, refusedOuter = false, refusedRestoration = false;
  h.deps.onFirstUpdateBatch = scope => {
    Object.assign(h.raw[0]!.message, { toJSON() {
      try { scope.assertCurrent(); } catch { nested = true; }
      return { text: "original" };
    } });
    try { scope.assertCurrent(); } catch { refusedOuter = true; }
    try { scope.assertCurrent(); } catch { refusedRestoration = true; }
  };
  await h.run(); assert.equal(nested, true); assert.equal(refusedOuter, true); assert.equal(refusedRestoration, true);
  assert.equal(h.events.includes("append"), false);
});

test("Polling first observation rejects non-monotonic and oversized incoming packets before callbacks", async () => {
  for (const raw of [[{ update_id: 3, message: { text: "first" } }, { update_id: 2, message: { text: "descending" } }],
    Array.from({ length: 11 }, (_, i) => ({ update_id: i + 2, message: { text: "over limit" } }))]) {
    const h = firstObservationHarness(); h.deps.getUpdates = async () => raw;
    await h.run(); assert.equal(h.events.includes("first"), false); assert.equal(h.events.includes("response"), false);
    assert.equal(h.events.includes("append"), false); assert.equal(h.events.includes("signal"), false);
  }
});

test("Polling first observation refuses a stale owner before low-cursor classification or payload exposure", async () => {
  const h = firstObservationHarness();
  const secret = "private-stale-owner-payload";
  let observations = 0;
  h.deps.getAcceptedThroughUpdateId = () => 5;
  h.deps.getUpdates = async () => {
    h.deps.config.botToken = "123:changed-token-secret";
    return [{ update_id: 5, message: { text: secret } }];
  };
  h.deps.onFirstUpdateBatch = () => { observations += 1; };
  await h.run();
  assert.equal(observations, 0);
  assert.equal(h.events.includes("response"), false);
  assert.equal(h.events.includes("append"), false);
  assert.equal(h.events.includes("signal"), false);
  assert.ok(h.events.includes("retry"));
  assert.equal(h.errors.some(error => String(error).includes(secret)), false);
  assert.equal(h.errors.some(error => String(error).includes("changed-token-secret")), false);
  assert.equal(h.errors.some(error => error instanceof TelegramPollingBatchCursorRegressionError), false);
});

for (const observation of ["first-observation", "ordinary"] as const)
for (const scenario of [
  { name: "advances", requested: 5, current: 20, updates: [6, 7] },
  { name: "decreases", requested: 20, current: 5, updates: [21, 22] },
  { name: "clears to undefined", requested: 5, current: undefined, updates: [6, 7] },
] as const)
test(`Polling refuses a stale response when the saved cursor ${scenario.name} after await (${observation})`, async () => {
  const h = firstObservationHarness();
  const events: string[] = [];
  const secret = "private-stale-cursor-payload";
  let cursor: number | undefined = scenario.requested;
  let observations = 0;
  h.deps.getAcceptedThroughUpdateId = () => { events.push(`cursor:${String(cursor)}`); return cursor; };
  h.deps.getUpdates = async (body) => {
    assert.equal(body.offset, scenario.requested + 1);
    cursor = scenario.current;
    return scenario.updates.map(updateId => ({ update_id: updateId, message: { text: secret } }));
  };
  if (observation === "ordinary") h.deps.onFirstUpdateBatch = undefined;
  else h.deps.onFirstUpdateBatch = () => { observations += 1; };
  h.deps.appendUpdateBatch = () => { events.push("append"); };
  h.deps.signalUpdateWorker = () => { events.push("signal"); h.controller.abort(); };
  h.deps.recordRuntimeEvent = (_category, error) => {
    events.push(`error:${error instanceof Error ? error.name : String(error)}`);
    h.errors.push(error);
  };
  await h.run();
  assert.equal(observations, 0);
  assert.equal(h.events.includes("response"), false);
  assert.equal(events.includes("append"), false);
  assert.equal(events.includes("signal"), false);
  assert.ok(h.events.includes("retry"));
  const stale = h.errors.find(error => error instanceof TelegramPollingBatchStaleCursorError);
  assert.ok(stale instanceof TelegramPollingBatchStaleCursorError);
  assert.equal(stale.requestedCursor, scenario.requested);
  assert.equal(stale.currentCursor, scenario.current);
  assert.equal(h.errors.some(error => error instanceof TelegramPollingBatchCursorRegressionError), false);
  assert.equal(h.errors.some(error => String(error).includes(secret)), false);
});

test("Webhook teardown cannot leave a stale bootstrap or acknowledgement decision", async () => {
  for (const before of [undefined, 20]) {
    const h = firstObservationHarness();
    let cursor = before;
    h.deps.onFirstUpdateBatch = undefined;
    h.deps.deleteWebhook = async () => { cursor = 7; };
    h.deps.getAcceptedThroughUpdateId = () => cursor;
    h.deps.getPollingSnapshot = () => ({ acceptedThroughUpdateId: cursor,
      pollingBatch: cursor === 7 ? [{ updateId: 7, sourceSha256: "a".repeat(64) }] : undefined });
    const offsets: unknown[] = [];
    h.deps.getUpdates = async request => {
      offsets.push(request.offset);
      throw new DOMException("stop", "AbortError");
    };
    await h.run();
    assert.deepEqual(offsets, [undefined]);
  }
});

test("Polling refuses a bootstrap undefined cursor that changes during initial sync or long poll", async () => {
  const initial = firstObservationHarness();
  let initialCursor: number | undefined, initialFetches = 0;
  initial.deps.getAcceptedThroughUpdateId = () => initialCursor;
  initial.deps.getUpdates = async (body) => {
    initialFetches += 1;
    if (initialFetches === 1) {
      assert.equal(body.offset, -1);
      initialCursor = 5;
      return [{ update_id: 10, message: { text: "private-bootstrap-payload" } }];
    }
    assert.equal(body.offset, 6);
    initial.controller.abort();
    throw new Error("stop");
  };
  await initial.run();
  assert.equal(initialFetches, 2);
  assert.equal(initial.events.includes("append"), false);
  assert.equal(initial.events.includes("signal"), false);
  assert.equal(initial.errors.some(error => error instanceof TelegramPollingBatchStaleCursorError), true);
  assert.equal(initial.errors.some(error => error instanceof TelegramPollingBatchCursorRegressionError), false);
  assert.equal(initial.errors.some(error => String(error).includes("private-bootstrap-payload")), false);

  const poll = firstObservationHarness();
  let pollCursor: number | undefined, pollFetches = 0, observations = 0;
  poll.deps.getAcceptedThroughUpdateId = () => pollCursor;
  poll.deps.getUpdates = async (body) => {
    pollFetches += 1;
    if (pollFetches === 1) {
      assert.equal(body.offset, -1);
      return [];
    }
    assert.equal(body.offset, undefined);
    pollCursor = 5;
    return [{ update_id: 6, message: { text: "private-long-poll-payload" } }];
  };
  poll.deps.onFirstUpdateBatch = () => { observations += 1; };
  poll.deps.appendUpdateBatch = () => { poll.events.push("append"); };
  poll.deps.signalUpdateWorker = () => { poll.events.push("signal"); };
  await poll.run();
  assert.equal(observations, 0);
  assert.equal(pollFetches, 2);
  assert.equal(poll.events.includes("append"), false);
  assert.equal(poll.events.includes("signal"), false);
  assert.ok(poll.events.includes("retry"));
  assert.equal(poll.errors.some(error => error instanceof TelegramPollingBatchStaleCursorError), true);
  assert.equal(poll.errors.some(error => error instanceof TelegramPollingBatchCursorRegressionError), false);
  assert.equal(poll.errors.some(error => String(error).includes("private-long-poll-payload")), false);
});

test("Polling first observation is not minted for empty responses or historical cursor bootstrap", async () => {
  const h = firstObservationHarness(); let cursor: number | undefined, fetches = 0, observations = 0;
  h.deps.getAcceptedThroughUpdateId = () => cursor;
  h.deps.getUpdates = async () => ++fetches === 1 ? [{ update_id: 10, message: { text: "history" } }] : [{ update_id: 11, message: { text: "new" } }];
  h.deps.appendUpdateBatch = (updates, accepted) => { if (!updates.length) cursor = accepted; else { assert.equal(updates[0]!.update_id, 11); h.events.push("append"); } };
  h.deps.onFirstUpdateBatch = scope => { observations++; assert.equal(scope.requestedAfterUpdateId, 10); assert.equal(scope.updates[0]!.update_id, 11); };
  await h.run(); assert.equal(observations, 1); assert.equal(fetches, 2); assert.ok(h.events.includes("append"));
  const empty = firstObservationHarness(); empty.deps.getUpdates = async () => [];
  empty.deps.onSuccessfulResponse = () => { empty.controller.abort(); };
  await empty.run(); assert.equal(empty.scope, undefined); assert.deepEqual(empty.errors, []);
});

for (const observe of [false, true])
test(`Empty bootstrap leaves the first ordinary request without a cursor (observation: ${observe})`, async () => {
  const h = firstObservationHarness();
  const offsets: unknown[] = [];
  if (!observe) h.deps.onFirstUpdateBatch = undefined;
  h.deps.getAcceptedThroughUpdateId = () => undefined;
  h.deps.getUpdates = async request => {
    offsets.push(request.offset);
    return offsets.length === 1 ? [] : h.raw;
  };
  await h.run();
  assert.deepEqual(offsets, [-1, undefined]);
  assert.equal(h.scope, undefined);
  assert.deepEqual(h.events.filter(event => ["append", "signal", "retry"].includes(event)),
    observe ? ["retry"] : ["append", "signal"]);
});

test("Polling first observation cannot treat a failed cursor bootstrap as incoming-source authority", async () => {
  const h = firstObservationHarness(); let fetches = 0;
  h.deps.getAcceptedThroughUpdateId = () => undefined;
  h.deps.getUpdates = async () => { if (++fetches === 1) throw new Error("bootstrap unavailable"); return h.raw; };
  await h.run(); assert.equal(fetches, 2); assert.equal(h.scope, undefined); assert.equal(h.events.includes("append"), false);
});

test("Polling first observation observes owner abort without source publication or fallback", async () => {
  const h = firstObservationHarness(); h.deps.onFirstUpdateBatch = scope => { h.controller.abort(); assert.throws(scope.assertCurrent); };
  await h.run(); assert.equal(h.events.includes("response"), false); assert.equal(h.events.includes("append"), false);
});

test("Polling helpers build the initial sync request", () => {
  assert.deepEqual(buildTelegramInitialSyncRequest(), {
    offset: -1,
    limit: 1,
    timeout: 0,
  });
});

test("Polling helpers build long-poll requests with and without lastUpdateId", () => {
  assert.deepEqual(buildTelegramLongPollRequest(), {
    offset: undefined,
    limit: 10,
    timeout: 30,
    allowed_updates: TELEGRAM_ALLOWED_UPDATES,
  });
  assert.deepEqual(buildTelegramLongPollRequest(41), {
    offset: 42,
    limit: 10,
    timeout: 30,
    allowed_updates: TELEGRAM_ALLOWED_UPDATES,
  });
});

test("Polling getUpdates budgets derive from the declared long-poll timeout", () => {
  assert.equal(
    getTelegramGetUpdatesRequestBudgetMs(buildTelegramInitialSyncRequest()),
    10_000,
  );
  assert.equal(
    getTelegramGetUpdatesRequestBudgetMs(buildTelegramLongPollRequest()),
    40_000,
  );
  assert.equal(getTelegramGetUpdatesRequestBudgetMs({ timeout: 2 }, 500), 2_500);
});

test("Polling helpers extract the latest update id", () => {
  assert.equal(getLatestTelegramUpdateId([]), undefined);
  assert.equal(
    getLatestTelegramUpdateId([{ update_id: 1 }, { update_id: 7 }]),
    7,
  );
});

test("Polling cursor cutover is journal-first, idempotent, and preserves existing authority", async () => {
  let legacyCursor: number | undefined = 5;
  let journalCursor: number | undefined;
  const entries = [{ updateId: 7 }];
  const events: string[] = [];
  let failRemoval = true;
  const cutOver = () =>
    cutOverTelegramPollingCursor({
      getLegacyCursor: () => legacyCursor,
      readJournal: () => ({
        ...(journalCursor !== undefined
          ? { acceptedThroughUpdateId: journalCursor }
          : {}),
        entries,
      }),
      publishJournalCursor(cursor) {
        events.push(`journal:${cursor}`);
        journalCursor = cursor;
      },
      removeLegacyCursor() {
        events.push("config:remove");
        if (failRemoval) throw new Error("config publication failed");
        legacyCursor = undefined;
      },
    });

  await assert.rejects(cutOver(), /config publication failed/u);
  assert.equal(journalCursor, 7);
  assert.equal(legacyCursor, 5);
  failRemoval = false;
  await cutOver();
  assert.equal(journalCursor, 7);
  assert.equal(legacyCursor, undefined);
  assert.deepEqual(events, ["journal:7", "config:remove", "config:remove"]);

  // Even a higher leftover config value must not skip the next journal update.
  for (const leftover of [5, 99]) {
    legacyCursor = leftover;
    events.length = 0;
    await cutOver();
    assert.deepEqual(events, ["config:remove"]);
    assert.equal(journalCursor, 7);
    assert.equal(legacyCursor, undefined);
  }
});

test("Polling cursor cutover never removes config authority when journal publication fails", async () => {
  let removeCalls = 0;
  await assert.rejects(
    cutOverTelegramPollingCursor({
      getLegacyCursor: () => 5,
      readJournal: () => ({ entries: [] }),
      publishJournalCursor() {
        throw new Error("journal publication failed");
      },
      removeLegacyCursor() {
        removeCalls += 1;
      },
    }),
    /journal publication failed/u,
  );
  await assert.rejects(cutOverTelegramPollingCursor({
    getLegacyCursor: () => 5, readJournal: () => ({ entries: [] }),
    publishJournalCursor: async () => {}, removeLegacyCursor() { removeCalls++; },
  }), /not confirmed/);
  assert.equal(removeCalls, 0);
});

for (const fault of ["clear", "named-occupied", "recipient", "other-cursor", "before-remove", "existing-occupied"] as const)
test(`Unified legacy cursor transfer guards the named source and Config removal (${fault})`, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pt-unified-cursor-")));
  try {
    const session = join(dir, "sessions", "named"), path = join(session, "inbox.work.json");
    const configPath = join(dir, "telegram.json"), botToken = "123:test";
    const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken, botId: 123 });
    const config = createTelegramConfigStore({ agentDir: dir, configPath });
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ profiles: { work: { botToken, botId: 123, lastUpdateId: 5 } } }), { mode: 0o600 });
    const before = fs.readFileSync(configPath);
    await config.load();
    assert.ok(config.activateProfile("work"));
    const base = { version: 1, profile: "work", botIdentity, revision: 1, entries: [] };
    const occupied = { ...base, entries: [{ updateId: 4, update: { update_id: 4 }, admittedAtMs: 1, state: "pending" }] };
    const other = fault === "other-cursor" ? join(dir, "inbox.work.json") : join(session, "journal.aaaaaaaaaaaaaaaa.work.json");
    const write = (target: string, value: unknown) => fs.writeFileSync(target, JSON.stringify(value), { mode: 0o600 });
    if (fault === "named-occupied") write(path, occupied);
    if (fault === "existing-occupied") write(path, { ...occupied, acceptedThroughUpdateId: 9 });
    if (fault === "other-cursor") write(other, { ...base, acceptedThroughUpdateId: 17 });
    const bytes = (target: string) => fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    let namedBytes = bytes(path), otherBytes = bytes(other), removals = 0;
    const { admission } = delayedWorkspaceAdmission(dir, phase => {
      if (phase === "acquire" && fault === "recipient") {
        write(other, occupied);
        otherBytes = bytes(other);
      }
    }, "work", botToken);
    const references = Journal.createTelegramUpdateJournalReferenceRegistry();
    const prepare = createTelegramPollingCursorPreparation({ unifiedInput: true, references,
      config: { ...config, captureLegacyPollingCursor(expected) {
        const cursor = config.captureLegacyPollingCursor(expected);
        return { ...cursor, remove(confirm, guard) {
          removals++;
          if (fault === "before-remove") {
            namedBytes = bytes(path);
            assert.equal(JSON.parse(namedBytes!.toString()).acceptedThroughUpdateId, 5);
            write(other, occupied);
            otherBytes = bytes(other);
          }
          return cursor.remove(confirm, guard);
        } };
      } },
      resolveBinding: Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "work",
        getBotToken: () => botToken, getBotId: () => 123, getJournalPath: () => path, getWorkspaceAdmission: () => admission,
        withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() =>
          Journal.getTelegramJournalSourceMutexPath(join(dir, "runtime"))) }),
      capturePollingOwner: () => () => true, onConfigChange() {}, onReleaseError(error) { throw error; },
    });
    const transfer = prepare(() => true, () => true, path);
    if (fault === "clear") {
      await transfer;
      assert.equal(JSON.parse(fs.readFileSync(path, "utf8")).acceptedThroughUpdateId, 5);
      assert.equal(config.getLegacyPollingCursor(), undefined);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).profiles.work.lastUpdateId, undefined);
    } else {
      await assert.rejects(transfer, /requires custody reconciliation/);
      assert.deepEqual(bytes(configPath), before);
      assert.equal(config.getLegacyPollingCursor(), 5);
      assert.deepEqual(bytes(path), namedBytes);
      assert.deepEqual(bytes(other), otherBytes);
      if (fault === "recipient" || fault === "before-remove") assert.ok(otherBytes);
    }
    assert.equal(removals, Number(["clear", "before-remove", "existing-occupied"].includes(fault)));
    assert.deepEqual(references.list(), []);
    assert.deepEqual(admission.read().leases, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const fault of ["none", "binding", "pending", "cancel", "owner", "release", "lost", "disk", "token", "profile", "existing", "early-disk", "early-token", "queued-before", "queued-after", "source-busy", "family-busy"] as const)
test(`Legacy cursor transfer pins the journal through confirmed config cleanup (${fault})`, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-legacy-")), path = join(dir, "inbox.work.json"), configPath = join(dir, "telegram.json");
  const botToken = "123:test", botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken, botId: 123 });
  const disk = { profiles: { work: { botToken, lastUpdateId: 5 }, default: { botToken: "456:other", lastUpdateId: 90 } } };
  fs.writeFileSync(configPath, JSON.stringify(disk), { mode: 0o600 });
  const config = createTelegramConfigStore({ agentDir: dir, configPath });
  const registry = Journal.createTelegramUpdateJournalReferenceRegistry({ maxActive: 1 });
  const peer = Journal.createTelegramUpdateJournalStore({ path, botIdentity, profileName: "work" });
  let pending = true, owned = true, selected = path, cleanup = 0, publications = 0, configChanges = 0;
  const phases: string[] = [], releaseErrors: unknown[] = [];
  let queued: Promise<void> | undefined;
  try {
    await config.load();
    assert.ok(config.activateProfile("work"));
    peer.appendBatch([{ update_id: 7 }], fault === "existing" ? 8 : undefined);
    const { admission } = delayedWorkspaceAdmission(dir, phase => {
      assert.deepEqual(registry.list(), [{ referenceClass: "polling-cursor", recoveryKey }]);
      assert.equal(fs.existsSync(`${configPath}.transaction`), false);
      assert.equal(config.getLegacyPollingCursor(), 5);
      phases.push(phase);
      if (phase === "acquire") {
        if (fault === "binding") selected = join(dir, "foreign.work.json");
        if (fault === "pending") peer.appendBatch([{ update_id: 9 }]);
        if (fault === "cancel") pending = false;
        if (fault === "owner") owned = false;
        if (fault === "early-disk" || fault === "early-token") {
          if (fault === "early-disk") disk.profiles.work.lastUpdateId = 12;
          else disk.profiles.work.botToken = "789:changed";
          fs.writeFileSync(configPath, JSON.stringify(disk));
        }
      } else if (fault === "release") pending = false;
    }, "work", botToken);
    const resolve = Journal.createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "work",
      getBotToken: () => botToken, getBotId: () => 123, getJournalPath: () => selected, getWorkspaceAdmission: () => admission,
      withSourceSerialization(run, mode) {
        assert.equal(mode, "try");
        assert.ok(fs.existsSync(`${configPath}.transaction`));
        if (fault === "source-busy") {
          const attempt = tryTelegramSqliteTransaction(join(dir, "runtime", "journals.mutex.sqlite"), run);
          assert.ok(attempt.acquired);
          return attempt.result;
        }
        if (fault === "family-busy") return Journal.withTelegramJournalFamilyTransaction(path, run);
        const result = run();
        publications++;
        if (fault === "lost") throw new Error("lost cursor ACK");
        return result;
      } });
    const recoveryKey = resolve()!.recoveryKey;
    const prepare = createTelegramPollingCursorPreparation({ references: registry, resolveBinding: resolve,
      capturePollingOwner: () => () => owned, onConfigChange: () => { configChanges++; }, onReleaseError: error => releaseErrors.push(error),
      config: { ...config, captureLegacyPollingCursor(expected) {
        const cursor = config.captureLegacyPollingCursor(expected);
        return { ...cursor, remove(confirm) {
          cleanup++;
          const persist = () => config.persist({ ...config.get(), botUsername: "queued" });
          if (fault === "queued-before") queued = persist();
          const removal = cursor.remove(() => {
            assert.equal(registry.list()[0]?.recoveryKey, recoveryKey);
            confirm();
          });
          if (fault === "queued-after") queued = persist();
          if (fault === "profile") { config.activateProfile("default"); config.activateProfile("work"); }
          if (fault === "disk") disk.profiles.work.lastUpdateId = 12;
          if (fault === "token") disk.profiles.work.botToken = "789:changed";
          disk.profiles.default.lastUpdateId = 91;
          fs.writeFileSync(configPath, JSON.stringify(disk));
          return removal;
        } };
      } },
    });
    const operation = prepare(() => pending, () => pending);
    const success = fault === "none" || fault === "existing" || fault === "queued-after";
    if (success) await operation;
    else if (fault.endsWith("-busy")) await assert.rejects(operation,
      error => error instanceof Journal.TelegramUpdateJournalError && error.cause instanceof TelegramFileTransactionBusyError);
    else await assert.rejects(operation);
    await queued;
    assert.deepEqual(registry.list(), []);
    assert.deepEqual(releaseErrors, []);
    assert.deepEqual(admission.read().leases, []);
    assert.deepEqual(phases, fault === "existing" ? [] : fault === "cancel" ? ["acquire"] : ["acquire", "release"]);
    assert.equal(configChanges, Number(success));
    const published = !["existing", "binding", "pending", "cancel", "owner", "early-disk", "early-token", "source-busy", "family-busy"].includes(fault);
    assert.equal(publications, Number(published));
    assert.equal(cleanup, Number(success || ["disk", "token", "profile", "queued-before"].includes(fault)));
    assert.equal(peer.readPollingCursor(), fault === "existing" ? 8 : published ? 7 : undefined);
    assert.deepEqual(peer.read().entries.map(entry => entry.updateId), fault === "pending" ? [7, 9] : [7]);
    assert.equal(config.getLegacyPollingCursor(), success ? undefined : 5);
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(saved.profiles.work.lastUpdateId, success ? undefined : disk.profiles.work.lastUpdateId);
    assert.equal(saved.profiles.work.botToken, disk.profiles.work.botToken);
    if (fault.startsWith("queued-")) assert.equal(saved.profiles.work.botUsername, "queued");
    assert.equal(saved.profiles.default.lastUpdateId, disk.profiles.default.lastUpdateId);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Polling batch admission journals one latest cursor before worker signal", async () => {
  let acceptedThroughUpdateId = 5;
  const events: string[] = [];
  const result = await admitTelegramPollingUpdateBatch({
    updates: [{ update_id: 6 }, { update_id: 7 }],
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    appendBatch(updates, cursor) {
      events.push(
        `append:${updates.map((update) => update.update_id).join(",")}:${cursor}`,
      );
      acceptedThroughUpdateId = cursor!;
    },
    signalWorker() {
      events.push("signal");
    },
    onPhaseChange(phase, updateId) {
      events.push(`phase:${phase}:${updateId}`);
    },
  });
  assert.deepEqual(result, { updateCount: 2, latestUpdateId: 7 });
  assert.equal(acceptedThroughUpdateId, 7);
  assert.deepEqual(events, [
    "phase:persisting-journal:6",
    "append:6,7:7",
    "signal",
  ]);
});

test("Polling batch admission leaves offset and worker untouched when journal append fails", async () => {
  const cursor = { acceptedThrough: 5 };
  let signalCalls = 0;
  await assert.rejects(
    admitTelegramPollingUpdateBatch({
      updates: [{ update_id: 6 }, { update_id: 7 }],
      getAcceptedThroughUpdateId: () => cursor.acceptedThrough,
      appendBatch() {
        throw new Error("journal unavailable");
      },
      signalWorker() {
        signalCalls += 1;
      },
    }),
    /journal unavailable/u,
  );
  assert.equal(cursor.acceptedThrough, 5);
  assert.equal(signalCalls, 0);
});

test("Polling batch admission leaves cursor and worker untouched when atomic journal publication fails", async () => {
  let acceptedThroughUpdateId = 5;
  let signalCalls = 0;
  await assert.rejects(
    admitTelegramPollingUpdateBatch({
      updates: [{ update_id: 6 }],
      getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
      appendBatch() {
        throw new Error("journal commit failed");
      },
      signalWorker() {
        signalCalls += 1;
      },
    }),
    /journal commit failed/u,
  );
  assert.equal(acceptedThroughUpdateId, 5);
  assert.equal(signalCalls, 0);
});

for (const scenario of [
  { name: "malformed negative id", updates: [{ update_id: -1 }, { update_id: 6 }], savedCursor: 5, currentCursor: 5, kind: "base" },
  { name: "malformed non-integer id", updates: [{ update_id: 1.5 }], savedCursor: 5, currentCursor: 5, kind: "base" },
  { name: "internally descending ids", updates: [{ update_id: 7 }, { update_id: 6 }], savedCursor: 5, currentCursor: 5, kind: "base" },
  { name: "malformed negative id with changed cursor", updates: [{ update_id: -1 }, { update_id: 6 }], savedCursor: 5, currentCursor: 20, kind: "base" },
  { name: "equal saved cursor", updates: [{ update_id: 5 }, { update_id: 6 }], savedCursor: 5, currentCursor: 5, kind: "regression", first: 5, last: 6, count: 2 },
  { name: "below saved cursor", updates: [{ update_id: 3 }, { update_id: 4 }, { update_id: 8 }], savedCursor: 5, currentCursor: 5, kind: "regression", first: 3, last: 8, count: 3 },
  { name: "advanced cursor after await", updates: [{ update_id: 6 }, { update_id: 7 }], savedCursor: 5, currentCursor: 20, kind: "stale" },
  { name: "decreased cursor after await", updates: [{ update_id: 21 }, { update_id: 22 }], savedCursor: 20, currentCursor: 5, kind: "stale" },
  { name: "bootstrap cursor set after await", updates: [{ update_id: 5 }, { update_id: 6 }], savedCursor: undefined, currentCursor: 5, kind: "stale" },
  { name: "ordinary batch above saved cursor", updates: [{ update_id: 6 }, { update_id: 7 }], savedCursor: 5, currentCursor: 5, kind: "accepted", first: 6, last: 7, count: 2 },
] as const)
test(`Polling batch admission classifies ${scenario.name} without payload leaks or side effects`, async () => {
  const events: string[] = [];
  const secret = "private-update-payload-0123456789";
  const attempt = admitTelegramPollingUpdateBatch({
    updates: scenario.updates.map(update => ({ ...update, message: { text: secret } })),
    getAcceptedThroughUpdateId: () => scenario.currentCursor,
    getRequestedSavedCursor: () => scenario.savedCursor,
    appendBatch(batch, cursor) {
      events.push(`append:${batch.length}:${cursor}`);
    },
    signalWorker() {
      events.push("signal");
    },
    onPhaseChange(phase, updateId) {
      events.push(`phase:${phase}:${updateId}`);
    },
  });
  if (scenario.kind === "accepted") {
    const result = await attempt;
    assert.deepEqual(result, { updateCount: scenario.count, latestUpdateId: scenario.last });
    assert.deepEqual(events, [
      `phase:persisting-journal:${scenario.first}`,
      `append:${scenario.count}:${scenario.last}`,
      "signal",
    ]);
    return;
  }
  let caught: unknown;
  await attempt.then(() => assert.fail("expected batch refusal"), error => { caught = error; });
  assert.deepEqual(events, []);
  assert.ok(caught instanceof TelegramPollingBatchValidationError);
  assert.equal(String(caught).includes(secret), false);
  if (scenario.kind === "base") {
    assert.equal(caught instanceof TelegramPollingBatchCursorRegressionError, false);
    assert.equal(caught instanceof TelegramPollingBatchStaleCursorError, false);
    assert.equal(caught.name, "TelegramPollingBatchValidationError");
    return;
  }
  if (scenario.kind === "stale") {
    assert.ok(caught instanceof TelegramPollingBatchStaleCursorError);
    assert.equal(caught.name, "TelegramPollingBatchStaleCursorError");
    assert.equal(caught.requestedCursor, scenario.savedCursor);
    assert.equal(caught.currentCursor, scenario.currentCursor);
    assert.equal(caught instanceof TelegramPollingBatchCursorRegressionError, false);
    return;
  }
  assert.ok(caught instanceof TelegramPollingBatchCursorRegressionError);
  assert.equal(caught.name, "TelegramPollingBatchCursorRegressionError");
  assert.equal(caught.first, scenario.first);
  assert.equal(caught.last, scenario.last);
  assert.equal(caught.count, scenario.count);
  assert.equal(caught.savedCursor, scenario.savedCursor);
  assert.deepEqual(Object.keys(caught).sort(), ["count", "first", "last", "name", "savedCursor"]);
  assert.deepEqual(JSON.parse(JSON.stringify(caught)), {
    name: "TelegramPollingBatchCursorRegressionError",
    first: scenario.first,
    last: scenario.last,
    count: scenario.count,
    savedCursor: scenario.savedCursor,
  });
});

test("Poll loop stops on one low batch, preserves custody, and guards restart before any request", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-poll-low-cursor-"));
  const path = join(dir, "journal.json");
  const open = (journalPath: string) => Journal.createTelegramUpdateJournalStore({
    path: journalPath,
    botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:abc", botId: 77 }),
    withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dir, "journal.mutex.sqlite")),
  });
  try {
    const owner = (instanceId: string, pid: number) => createTelegramLockRuntime({
      locksPath: join(dir, "owners.json"), instanceId, pid, isProcessAlive: () => true,
      createJournalPath: () => instanceId === "first" ? path : join(dir, "successor.json"),
    });
    const first = owner("first", 101);
    assert.ok(first.acquire({ cwd: dir }).ok);
    const firstPath = first.getJournalPath();
    assert.ok(firstPath);
    const previous = open(firstPath);
    previous.appendBatch([{ update_id: 20 }], 20);
    previous.removeCompleted([20]);
    first.release();
    const successor = owner("successor", 202);
    assert.ok(successor.acquire({ cwd: dir }).ok);
    const inherited = successor.getJournalPath();
    assert.equal(inherited, path);
    const journal = open(inherited);
    assert.equal(journal.read().entries.length, 0);
    const original = journal.read(), originalBytes = fs.readFileSync(path, "utf8");
    const requests: number[] = [];
    const stopWrites: TelegramPollingLowCursorStopInput[] = [];
    const runtimeEvents: string[] = [];
    let appended = 0, signals = 0;
    const deps: TelegramPollLoopDeps<{ update_id: number }, string> = {
      ctx: TEST_CONTEXT,
      signal: new AbortController().signal,
      config: { botToken: "123:abc" },
      deleteWebhook: async () => {},
      getUpdates: async (body) => {
        requests.push(Number(body.offset));
        return [{ update_id: 18 }, { update_id: 20 }];
      },
      appendUpdateBatch: () => { appended += 1; },
      getAcceptedThroughUpdateId: () => journal.read().acceptedThroughUpdateId,
      getJournalEntryCount: () => journal.read().entries.length,
      signalUpdateWorker: () => { signals += 1; },
      readLowCursorStop: () => journal.readLowCursorStop(),
      recordLowCursorStop(input) {
        assert.equal(input.isCurrent(), true);
        stopWrites.push(input);
        return journal.recordLowCursorStop(input);
      },
      onErrorStatus: () => {},
      onStatusReset: () => {},
      sleep: async () => { assert.fail("low-cursor stop must not retry"); },
      recordRuntimeEvent: (_category, error, details) => {
        runtimeEvents.push(`${String(details?.phase)}:${String(details?.reason)}:${error instanceof Error ? error.name : String(error)}`);
      },
    };

    // Losing the request and losing its response are locally indistinguishable.
    // Model only Telegram's documented acknowledgement of ordinary sequential IDs.
    for (const reachedServer of [false, true]) {
      const remote = [20, 21];
      const lost = new AbortController();
      const offsets: unknown[] = [];
      await runTelegramPollLoop({ ...deps, signal: lost.signal, getUpdates: async body => {
        offsets.push(body.offset);
        if (reachedServer) while (remote.length && remote[0]! < Number(body.offset)) remote.shift();
        lost.abort();
        throw new Error("transport interrupted");
      } });
      assert.deepEqual(offsets, [21]);
      assert.deepEqual(remote, reachedServer ? [21] : [20, 21]);
      assert.deepEqual(open(inherited).read(), original);
      assert.equal(journal.readLowCursorStop(), undefined);
    }

    await assert.rejects(runTelegramPollLoop(deps), error =>
      error instanceof TelegramPollingBatchCursorRegressionError &&
      error.savedCursor === 20 && error.first === 18 && error.last === 20 && error.count === 2);
    assert.deepEqual(requests, [21]);
    assert.equal(appended, 0);
    assert.equal(signals, 0);
    assert.deepEqual(journal.read(), original);
    assert.equal(fs.readFileSync(path, "utf8"), originalBytes);
    assert.deepEqual(journal.readLowCursorStop(), { savedCursor: 20, first: 18, last: 20, count: 2 });
    assert.equal(stopWrites.length, 1);
    assert.equal(stopWrites[0]?.savedCursor, 20);
    assert.equal(stopWrites[0]?.first, 18);
    assert.equal(stopWrites[0]?.last, 20);
    assert.equal(stopWrites[0]?.count, 2);
    assert.equal(typeof stopWrites[0]?.isCurrent, "function");
    assert.deepEqual(runtimeEvents, [
      "low-cursor-stop:cursor-regression:TelegramPollingBatchCursorRegressionError",
    ]);

    const restarted = open(inherited);
    let restartRequests = 0, restartWebhooks = 0;
    await assert.rejects(runTelegramPollLoop({
      ...deps,
      getAcceptedThroughUpdateId: () => restarted.read().acceptedThroughUpdateId,
      getJournalEntryCount: () => restarted.read().entries.length,
      deleteWebhook: async () => { restartWebhooks += 1; },
      getUpdates: async () => { restartRequests += 1; throw new Error("restart must not request updates"); },
      readLowCursorStop: () => restarted.readLowCursorStop(),
      recordLowCursorStop: input => restarted.recordLowCursorStop(input),
    }), error =>
      error instanceof TelegramPollingLowCursorStopError &&
      error.reason === "existing-stop" &&
      error.savedCursor === 20 && error.first === 18 && error.last === 20 && error.count === 2);
    assert.equal(restartRequests, 0);
    assert.equal(restartWebhooks, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Poll loop stops terminally when low-cursor stop evidence cannot be written", async () => {
  const writeFailure = new Error("fixture low-cursor stop write failed");
  const writes: TelegramPollingLowCursorStopInput[] = [];
  const events: string[] = [];
  let requests = 0, sleeps = 0;
  await assert.rejects(runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config: { botToken: "123:abc" },
    deleteWebhook: async () => {},
    getUpdates: async () => {
      requests += 1;
      return [{ update_id: 6 }, { update_id: 7 }];
    },
    appendUpdateBatch: () => { events.push("append"); },
    getAcceptedThroughUpdateId: () => 10,
    getJournalEntryCount: () => 0,
    signalUpdateWorker: () => { events.push("signal"); },
    readLowCursorStop: () => undefined,
    recordLowCursorStop(input) {
      assert.equal(input.isCurrent(), true);
      writes.push(input);
      throw writeFailure;
    },
    onErrorStatus: () => { events.push("status"); },
    onStatusReset: () => { events.push("reset"); },
    sleep: async () => { sleeps += 1; },
    recordRuntimeEvent: (_category, error, details) => {
      events.push(`runtime:${String(details?.phase)}:${String(details?.reason)}:${error instanceof Error ? error.name : String(error)}`);
    },
  }), error =>
    error instanceof TelegramPollingLowCursorStopError &&
    error.reason === "record-failed" &&
    error.cause === writeFailure &&
    error.savedCursor === 10 && error.first === 6 && error.last === 7 && error.count === 2);
  assert.equal(requests, 1);
  assert.equal(sleeps, 0);
  assert.equal(writes.length, 1);
  assert.equal(events.includes("append"), false);
  assert.equal(events.includes("signal"), false);
  assert.equal(events.includes("reset"), false);
  assert.deepEqual(events, [
    "runtime:low-cursor-stop:record-failed:TelegramPollingLowCursorStopError",
    "status",
  ]);
});

test("Polling restart replays journal authority after offset commit but before worker signal", async () => {
  let acceptedThroughUpdateId = 5;
  const journal = new Set<number>();
  await admitTelegramPollingUpdateBatch({
    updates: [{ update_id: 6 }],
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    appendBatch(updates, cursor) {
      for (const update of updates) journal.add(update.update_id);
      acceptedThroughUpdateId = cursor!;
    },
    signalWorker() {
      throw new Error("process exited before worker signal");
    },
  });
  assert.equal(acceptedThroughUpdateId, 6);
  assert.deepEqual([...journal], [6]);

  const replayedOnRestart: number[] = [];
  for (const updateId of journal) replayedOnRestart.push(updateId);
  assert.deepEqual(replayedOnRestart, [6]);
  journal.delete(6);
  assert.deepEqual([...journal], []);
});

test("Polling batch admission contains worker signal failures after durable offset", async () => {
  let acceptedThroughUpdateId = 5;
  const runtimeEvents: Array<{
    error: unknown;
    details?: Record<string, unknown>;
  }> = [];
  await admitTelegramPollingUpdateBatch({
    updates: [{ update_id: 6 }],
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    appendBatch(_updates, cursor) {
      acceptedThroughUpdateId = cursor!;
    },
    signalWorker() {
      throw new Error("worker unavailable");
    },
    recordRuntimeEvent(_category, error, details) {
      runtimeEvents.push({ error, details });
    },
  });
  assert.equal(acceptedThroughUpdateId, 6);
  assert.equal(runtimeEvents.length, 1);
  assert.match(String(runtimeEvents[0]?.error), /worker unavailable/u);
  assert.deepEqual(runtimeEvents[0]?.details, {
    phase: "worker-signal",
    updateCount: 1,
    latestUpdateId: 6,
  });
});

test("Polling activity reports lifecycle ownership without inventing health", () => {
  const state = createTelegramPollingControllerState();
  const isActive = createTelegramPollingActivityReader(state);
  const readState = createTelegramPollingStateReader(state);

  assert.equal(isActive(), false);
  assert.deepEqual(readState(), {
    phase: "stopped",
    phaseStartedAtMs: undefined,
    currentUpdateId: undefined,
    startedAtMs: undefined,
    stoppedAtMs: undefined,
    lastSuccessfulResponseAtMs: undefined,
    lastSuccessfulResponseUpdateCount: undefined,
    stopReason: "not-started",
  });

  state.pollingPromise = new Promise<void>(() => {});
  state.phase = "persisting-journal";
  state.currentUpdateId = 42;
  assert.equal(isActive(), true);
  assert.equal(readState().phase, "persisting-journal");
  assert.equal(readState().currentUpdateId, 42);

  state.pollingPromise = undefined;
  assert.equal(isActive(), false);
});

test("Thread capability probes require direct or registered follower authority", () => {
  assert.equal(
    canProbeTelegramThreadCapability(TEST_CONTEXT, {
      ownsLock: () => false,
      isFollowerRegistered: () => false,
    }),
    false,
  );
  assert.equal(
    canProbeTelegramThreadCapability(TEST_CONTEXT, {
      ownsLock: () => true,
      isFollowerRegistered: () => false,
    }),
    true,
  );
  assert.equal(
    canProbeTelegramThreadCapability(TEST_CONTEXT, {
      ownsLock: () => false,
      isFollowerRegistered: () => true,
    }),
    true,
  );
});

test("Thread capability monitor stays passive before transport authorization", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0;
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createPassthroughFailureLog(),
    getAllowedUserId: () => 7,
    callApi: async <TResponse>() => {
      calls += 1;
      return {} as TResponse;
    },
    topicTargetStore: {
      load: async () => {},
      persist: async () => {},
      getBotState: () => ({}),
      setBotState: () => {},
    },
    ownsLock: () => false,
    isFollowerRegistered: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {},
    setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {},
    startClassicPolling: () => {},
    stopClassicPolling: () => {},
    startBusPolling: () => {},
    stopBusPolling: () => {},
    startLeaderHealth: () => {},
    stopLeaderHealth: () => {},
    updateStatus: () => {},
    recordEvent: () => {},
    intervalMs: 1,
  });

  monitor.start(TEST_CONTEXT);
  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  monitor.stop();
  assert.equal(calls, 0);
});

for (const scenario of ["relayed", "leader-probes", "stale-relay"] as const)
test(`Thread capability monitor uses the leader relay only for a follower with a fresh value (${scenario})`, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let apiCalls = 0;
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createPassthroughFailureLog(),
    getAllowedUserId: () => 7,
    callApi: async <TResponse>() => { apiCalls += 1; return { has_topics_enabled: true } as TResponse; },
    topicTargetStore: { load: async () => {}, persist: async () => {},
      getBotState: () => ({ threadMode: "enabled" as const }), setBotState: () => {} },
    ownsLock: () => scenario === "leader-probes",
    isFollowerRegistered: () => scenario !== "leader-probes",
    getRelayedThreadCapability: () => (scenario === "stale-relay" ? undefined : true),
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {}, setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {}, startClassicPolling: () => {},
    stopClassicPolling: () => {}, startBusPolling: () => {}, stopBusPolling: () => {},
    startLeaderHealth: () => {}, stopLeaderHealth: () => {}, updateStatus: () => {}, recordEvent: () => {},
    intervalMs: 1,
  });
  monitor.start(TEST_CONTEXT);
  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  monitor.stop();
  if (scenario === "relayed") assert.equal(apiCalls, 0, "A follower with a fresh relayed capability makes no getMe call");
  else assert.ok(apiCalls > 0, "The leader and a follower without a fresh relay still probe Telegram");
});

test("Thread capability monitor stops after synchronous stale-context preflight", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ownershipReads = 0;
  let records = 0;
  let apiCalls = 0;
  const recordEvent = (_category: string, error: unknown) => {
    assert.match(String(error), /ctx is stale/);
    records += 1;
    throw new Error("diagnostic sink failed");
  };
  const staleContext = { get cwd(): string {
    ownershipReads += 1;
    throw new Error("This extension ctx is stale after session replacement or reload.");
  } };
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createPassthroughFailureLog((error) => recordEvent("bus", error)),
    getAllowedUserId: () => 7,
    callApi: async <TResponse>() => { apiCalls += 1; return {} as TResponse; },
    topicTargetStore: { load: async () => {}, persist: async () => {},
      getBotState: () => ({}), setBotState: () => {} },
    ownsLock: (ctx: typeof staleContext) => ctx.cwd === "/project",
    isFollowerRegistered: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {}, setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {}, startClassicPolling: () => {},
    stopClassicPolling: () => {}, startBusPolling: () => {}, stopBusPolling: () => {},
    startLeaderHealth: () => {}, stopLeaderHealth: () => {}, updateStatus: () => {},
    recordEvent,
    intervalMs: 1,
  });
  monitor.start(staleContext);
  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(ownershipReads, 1);
  assert.equal(apiCalls, 0);
  assert.equal(records, 1);
  monitor.stop();
});

test("Thread capability monitor collapses a sustained probe failure and reports its recovery", async () => {
  const events: Array<{ details?: Record<string, unknown> }> = [];
  let failing = true;
  let probes = 0;
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createTelegramFailureRunLog({
      category: "bus",
      failurePhase: "capability-monitor",
      outcomePhase: "capability-monitor-recovered",
      label: "Threaded Mode capability probe",
      record: (_category, _errorOrMessage, details) => events.push({ details }),
    }),
    getAllowedUserId: () => 7,
    callApi: async <TResponse>() => {
      probes += 1;
      if (failing) throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
      return { has_topics_enabled: true } as TResponse;
    },
    topicTargetStore: { load: async () => {}, persist: async () => {},
      getBotState: () => ({}), setBotState: () => {} },
    ownsLock: () => true,
    isFollowerRegistered: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {}, setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {}, startClassicPolling: () => {},
    stopClassicPolling: () => {}, startBusPolling: () => {}, stopBusPolling: () => {},
    startLeaderHealth: () => {}, stopLeaderHealth: () => {}, updateStatus: () => {},
    recordEvent: (_category, _error, details) => events.push({ details }),
    intervalMs: 5,
  });
  const failures = () => events.filter((event) => event.details?.phase === "capability-monitor");
  const recovered = () => events.find((event) => event.details?.phase === "capability-monitor-recovered");
  try {
    monitor.start(TEST_CONTEXT);
    for (let tick = 0; tick < 50 && (probes < 3 || failures().length === 0); tick += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(probes >= 3, `expected repeated probes, saw ${probes}`);
    assert.equal(failures().length, 1, "a repeated identical probe failure is logged once");
    assert.equal(failures()[0]?.details?.failureSignature, "ENOENT");
    failing = false;
    for (let tick = 0; tick < 50 && !recovered(); tick += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(recovered(), "a successful probe closes the failure run");
    assert.ok(Number(recovered()?.details?.failedAttempts) >= 3);
  } finally {
    monitor.stop();
  }
});

test("Thread capability monitor invalidates a replaced session before reading its context", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const reads = { old: 0, current: 0 };
  let records = 0;
  const oldContext = { session: "old" as const };
  const currentContext = { session: "current" as const };
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createPassthroughFailureLog(),
    getAllowedUserId: () => 7, callApi: async <TResponse>() => ({} as TResponse),
    topicTargetStore: { load: async () => {}, persist: async () => {},
      getBotState: () => ({}), setBotState: () => {} },
    ownsLock: (ctx: typeof oldContext | typeof currentContext) => {
      reads[ctx.session] += 1;
      if (ctx.session === "old") throw new Error("old context was read");
      return false;
    },
    isFollowerRegistered: () => false, getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {}, setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {}, startClassicPolling: () => {},
    stopClassicPolling: () => {}, startBusPolling: () => {}, stopBusPolling: () => {},
    startLeaderHealth: () => {}, stopLeaderHealth: () => {}, updateStatus: () => {},
    recordEvent: () => { records += 1; }, intervalMs: 1,
  });
  monitor.start(oldContext);
  monitor.start(currentContext);
  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  monitor.stop();
  assert.equal(reads.old, 0);
  assert.ok(reads.current > 0);
  assert.equal(records, 0);
});

test("Thread capability monitor serializes probes across lifecycle generations", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0;
  let state: { threadMode?: "enabled" | "disabled" | "unknown" } = {};
  const releases: Array<(value: unknown) => void> = [];
  const monitor = createTelegramThreadCapabilityMonitor({
    failureLog: createPassthroughFailureLog(),
    getAllowedUserId: () => 7,
    callApi: <TResponse>() =>
      new Promise<TResponse>((resolve) => {
        calls += 1;
        releases.push(resolve as (value: unknown) => void);
      }),
    topicTargetStore: {
      load: async () => {},
      persist: async () => {},
      getBotState: () => state,
      setBotState: (next) => {
        state = { ...state, ...next };
      },
    },
    ownsLock: () => true,
    isFollowerRegistered: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus: () => {},
    setTopicModeUnavailable: () => {},
    stopFollowerRegistration: () => {},
    startClassicPolling: () => {},
    stopClassicPolling: () => {},
    startBusPolling: () => {},
    stopBusPolling: () => {},
    startLeaderHealth: () => {},
    stopLeaderHealth: () => {},
    updateStatus: () => {},
    recordEvent: () => {},
    intervalMs: 1,
  });

  const tick = async () => {
    t.mock.timers.tick(5);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  monitor.start(TEST_CONTEXT);
  await tick();
  assert.equal(calls, 1);
  monitor.stop();
  monitor.start(TEST_CONTEXT);
  await tick();
  assert.equal(calls, 1);
  releases[0]?.({ id: 1, has_topics_enabled: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await tick();
  assert.equal(calls, 2);
  assert.equal(state.threadMode, undefined);
  releases[1]?.({ id: 1, has_topics_enabled: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.threadMode, "enabled");
  monitor.stop();
});

test("Thread target observation binding supports late runtime composition", async () => {
  const events: string[] = [];
  const binding = createTelegramThreadTargetObservationBinding<string>();

  await binding.handle("before");
  binding.set(async (ctx) => {
    events.push(ctx);
  });
  await binding.handle("after");

  assert.deepEqual(events, ["after"]);
});

test("Thread capability state runtime owns transition flags", () => {
  const state = createTelegramThreadCapabilityStateRuntime();

  assert.equal(state.isBusPollingStarted(), false);
  assert.equal(state.isTopicModeUnavailable(), false);
  assert.equal(state.shouldForceFreshLeaderThread(), false);
  assert.equal(state.getRequestedThreadName(), undefined);

  state.setBusPollingStarted(true);
  state.setTopicModeUnavailable(true);
  state.setForceFreshLeaderThread(true);
  state.setRequestedThreadName("Navigator");

  assert.equal(state.isBusPollingStarted(), true);
  assert.equal(state.isTopicModeUnavailable(), true);
  assert.equal(state.shouldForceFreshLeaderThread(), true);
  assert.equal(state.getRequestedThreadName(), "Navigator");
});

function createCapabilityLifecycleFixture(hooks: {
  getMe: () => Promise<boolean | undefined>;
  initialBot?: TelegramThreadCapabilityState;
  ownsLock?: () => boolean;
  isFollowerRegistered?: () => boolean;
  persist?: () => Promise<void>;
  hasRememberedWorkspaceBinding?: () => boolean;
  startBus?: (automaticStartup?: "same-cwd" | "exact-thread", explicitReconnect?: true) => Promise<void>;
}) {
  const state = createTelegramThreadCapabilityStateRuntime();
  let bot: TelegramThreadCapabilityState = hooks.initialBot ?? {};
  const calls: string[] = [];
  const runtime = createTelegramThreadCapabilityOrchestration<string, unknown>({
    failureLog: createPassthroughFailureLog(),
    state, getAllowedUserId: () => 1,
    callApi: async <TResponse,>() => ({ has_topics_enabled: await hooks.getMe() }) as TResponse,
    topicTargetStore: {
      load: async () => {},
      persist: async () => { calls.push("persist"); await hooks.persist?.(); },
      getBotState: () => bot,
      setBotState: (value) => { bot = value; calls.push(`bot:${value.threadMode}`); },
    },
    ownsLock: hooks.ownsLock ?? (() => true), isFollowerRegistered: hooks.isFollowerRegistered,
    isBusRuntimeEnabled: state.isBusRuntimeEnabled,
    startClassicPolling: () => { calls.push("classic-start"); },
    stopClassicPolling: async () => { calls.push("classic-stop"); },
    hasRememberedWorkspaceBinding: hooks.hasRememberedWorkspaceBinding,
    startBusLeaderPolling: async (_ctx, automaticStartup, explicitReconnect) => {
      calls.push("bus-start");
      await hooks.startBus?.(automaticStartup, explicitReconnect);
    },
    stopBusLeaderPolling: async () => { calls.push("bus-stop"); },
    startLeaderHealth: () => { calls.push("health-start"); },
    stopLeaderHealth: () => { calls.push("health-stop"); },
    registerFollowerWithLeader: async () => false, stopFollowerRegistration: () => {},
    isTopicModeUnavailableError: () => true,
    updateStatus: () => { calls.push("status"); },
    recordEvent: () => { calls.push("event"); },
  });
  return { runtime, state, calls, getBotState: () => bot };
}

test("Thread-aware leader polling forwards explicit reconnect only for that attempt", async () => {
  const starts: unknown[] = [];
  const { runtime } = createCapabilityLifecycleFixture({
    getMe: async () => true,
    hasRememberedWorkspaceBinding: () => true,
    startBus: async (automaticStartup, explicitReconnect) => {
      starts.push([automaticStartup, explicitReconnect]);
    },
  });
  const { startPolling, stopPolling } = runtime.pollingPorts;
  try {
    await startPolling(TEST_CONTEXT, { forceFreshLeaderThread: true });
    await stopPolling();
    await startPolling(TEST_CONTEXT);
    await stopPolling();
    await startPolling(TEST_CONTEXT, { automaticStartup: "exact-thread", forceFreshLeaderThread: true });
    assert.deepEqual(starts, [[undefined, true], [undefined, undefined], ["exact-thread", undefined]]);
  } finally {
    await stopPolling();
  }
});

test("A fresh positive probe restores the bus after startup timeout with retained enabled mode", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let probes = 0;
  const fixture = createCapabilityLifecycleFixture({
    initialBot: { threadMode: "enabled" },
    getMe: async () => {
      if (++probes === 1) throw new Error("connect ETIMEDOUT");
      return probes === 2 ? undefined : true;
    },
  });
  const { runtime, state, calls } = fixture;
  const tick = async () => { t.mock.timers.tick(2500); await new Promise<void>(resolve => setImmediate(resolve)); };
  try {
    await runtime.pollingPorts.startPolling("ctx");
    assert.equal(fixture.getBotState().threadMode, "enabled");
    assert.equal(state.isBusPollingStarted(), false);
    assert.equal(state.isTopicModeUnavailable(), true);
    assert.ok(calls.includes("classic-start"));
    runtime.monitor.start("ctx");
    await tick();
    assert.equal(state.isBusPollingStarted(), false, "An unknown response is not fresh capability proof");
    await tick();
    assert.equal(state.isBusPollingStarted(), true);
    assert.equal(state.isTopicModeUnavailable(), false);
    assert.equal(calls.filter(call => call === "bus-start").length, 1);
    assert.ok(calls.indexOf("classic-stop") < calls.indexOf("bus-start"));
    assert.equal(calls.filter(call => call === "health-start").length, 1);
    await tick();
    assert.equal(calls.filter(call => call === "bus-start").length, 1, "Healthy bus is not restarted");
  } finally {
    runtime.monitor.stop();
    await runtime.pollingPorts.stopPolling();
  }
});

test("An enabled-mode follower probe does not acquire or start a leader bus", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let probes = 0;
  const { runtime, state, calls } = createCapabilityLifecycleFixture({
    initialBot: { threadMode: "enabled" }, ownsLock: () => false, isFollowerRegistered: () => true,
    getMe: async () => { probes++; return true; },
  });
  try {
    runtime.monitor.start("follower");
    t.mock.timers.tick(2500);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(probes, 1);
    assert.equal(state.isBusPollingStarted(), false);
    assert.deepEqual(calls, []);
  } finally {
    runtime.monitor.stop();
  }
});

test("Obsolete startup probes cannot overwrite a replacement after query or persistence awaits", async () => {
  for (const boundary of ["query", "persist"] as const) {
    for (const oldMode of [false, true]) {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      const pause = async () => { entered(); await gate; };
      let queries = 0;
      let writes = 0;
      const fixture = createCapabilityLifecycleFixture({
        getMe: async () => {
          if (++queries !== 1) return !oldMode;
          if (boundary === "query") await pause();
          return oldMode;
        },
        persist: async () => { if (++writes === 1 && boundary === "persist") await pause(); },
      });
      const { runtime, state, calls } = fixture;
      try {
        const stale = runtime.pollingPorts.startPolling("old");
        await waiting;
        await runtime.pollingPorts.stopPolling();
        await runtime.pollingPorts.startPolling("replacement");
        const replacementCalls = [...calls];
        release();
        await stale;
        assert.deepEqual(calls, replacementCalls, `${boundary}/${oldMode}`);
        assert.equal(fixture.getBotState().threadMode, oldMode ? "disabled" : "enabled");
        assert.equal(state.isTopicModeUnavailable(), oldMode);
        assert.equal(state.isBusPollingStarted(), !oldMode);
      } finally {
        release();
        runtime.monitor.stop();
        await runtime.pollingPorts.stopPolling();
      }
    }
  }
});

test("Stopped capability transitions cannot restart health, fall back, or mutate a replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const source of ["monitor", "observation"] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      for (const replace of [false, true]) {
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const waiting = new Promise<void>((resolve) => { entered = resolve; });
        let queries = 0;
        let busStarts = 0;
        const fixture = createCapabilityLifecycleFixture({
          getMe: async () => ++queries > 1,
          startBus: async () => {
            if (++busStarts !== 1) return;
            entered();
            await gate;
            if (outcome === "reject") throw new Error("Old transition failed");
          },
        });
        const { runtime, state, calls } = fixture;
        try {
          await runtime.pollingPorts.startPolling("ctx");
          let observation: Promise<void> | undefined;
          if (source === "monitor") {
            runtime.monitor.start("ctx");
            t.mock.timers.tick(2500);
          } else {
            observation = runtime.observeTarget("ctx");
          }
          await waiting;
          runtime.monitor.stop();
          await runtime.pollingPorts.stopPolling();
          if (replace) await runtime.pollingPorts.startPolling("replacement");
          const retainedCalls = [...calls];
          const retainedBot = structuredClone(fixture.getBotState());
          release();
          await observation;
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.deepEqual(calls, retainedCalls, `${source}/${outcome}/${replace}`);
          assert.deepEqual(fixture.getBotState(), retainedBot);
          assert.equal(calls.filter((call) => call === "health-start").length, replace ? 1 : 0);
          assert.equal(state.isBusPollingStarted(), replace);
        } finally {
          release();
          runtime.monitor.stop();
          await runtime.pollingPorts.stopPolling();
        }
      }
    }
  }
});

for (const mode of ["disabled", "unknown", "enabled", undefined] as const)
test(`Thread-aware polling distinguishes pending mode from classic takeover (${mode ?? "missing"})`, async () => {
  let registrations = 0;
  const callApi = async <TResponse,>(): Promise<TResponse> => ({}) as TResponse;
  const store = {
    async load() {},
    async persist() {},
    getBotState() {
      return { threadMode: mode };
    },
    setBotState() {},
    list() {
      return [
        {
          status: "active",
          target: { chatId: 42, threadId: 7 },
        },
      ];
    },
  };
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42,
    callApi,
    topicTargetStore: store,
    isBusRuntimeEnabled: () => false,
    isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus() {},
    setForceFreshLeaderThreadOnNextStart() {},
    setTopicModeUnavailable() {},
    startClassicPolling() {},
    async stopClassicPolling() {},
    async startBusLeaderPolling() {},
    async stopBusLeaderPolling() {},
    startLeaderHealth() {},
    stopLeaderHealth() {},
    registerFollowerWithLeader: async () => { registrations++; return true; },
    stopFollowerRegistration() {},
    recordEvent() {},
  });

  assert.equal(
    await ports.registerFollowerWithOwner?.(TEST_CONTEXT, { pid: 1 }),
    mode === "disabled" ? undefined : mode === "enabled" ? true : "pending",
  );
  assert.equal(registrations, mode === "enabled" ? 1 : 0, "Unknown capability cannot authorize registration from retained history");
});

for (const fault of ["none", "caller-loss", "stop", "superseded", "delegate-replaced", "lifecycle-loss", "reentry", "callback-replaced"] as const)
test(`Follower refresh carries its original attempt to delegation (${fault})`, async () => {
  let release!: () => void, entered!: () => void, refreshes = 0, registrations = 0, effects = 0, current = true, lifecycleCurrent = true;
  let forwarded: (() => void) | undefined, reenter = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const deps = {
    getAllowedUserId: () => 42, callApi: async <TResponse,>() => ({}) as TResponse,
    topicTargetStore: { async load() {}, async refresh() { if (++refreshes === 1) { entered(); await gate; } },
      async persist() {}, getBotState: () => ({ threadMode: "enabled" as const }), setBotState() {} },
    lifecycle: { capture: () => () => lifecycleCurrent, invalidate() { lifecycleCurrent = false; } },
    isBusRuntimeEnabled: () => false, isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false, setPollingStartedWithTelegramBus() {}, setForceFreshLeaderThreadOnNextStart() {}, setTopicModeUnavailable() {},
    startClassicPolling() {}, async stopClassicPolling() {}, async startBusLeaderPolling() {}, async stopBusLeaderPolling() {}, startLeaderHealth() {}, stopLeaderHealth() {},
    registerFollowerWithLeader: async (_ctx: typeof TEST_CONTEXT, _owner: { pid: number }, options?: { assertAuthority?: () => void }) => {
      registrations++;
      assert.ok(options?.assertAuthority, "Native registration must receive the original process-local guard");
      if (fault === "reentry") { forwarded = options.assertAuthority; reenter = true; }
      options.assertAuthority(); effects++; return true;
    }, stopFollowerRegistration() {}, recordEvent() {},
  };
  const ports = createTelegramThreadAwarePollingPorts(deps);
  const options = { recoverConnection: true, assertAuthority() {
    if (reenter) { reenter = false; try { forwarded!(); } catch { /* Producer catches the original reentry refusal. */ } }
    if (!current) throw new Error("Fixture original caller ended");
  } };
  const pending = ports.registerFollowerWithOwner(TEST_CONTEXT, { pid: 1 }, options).then(value => ({ value }), error => ({ error }));
  try {
    await waiting;
    if (fault === "caller-loss") current = false;
    if (fault === "callback-replaced") { current = false; options.assertAuthority = () => {}; }
    if (fault === "stop") ports.stopFollowerRegistration();
    if (fault === "lifecycle-loss") lifecycleCurrent = false;
    if (fault === "delegate-replaced") deps.registerFollowerWithLeader = async () => { registrations++; return true; };
    if (fault === "superseded") assert.equal(await ports.registerFollowerWithOwner(TEST_CONTEXT, { pid: 1 }), true);
    release();
    const outcome = await pending;
    if (fault === "none") assert.deepEqual(outcome, { value: true });
    else assert.ok("error" in outcome && outcome.error instanceof Error, "A stale refresh cannot delegate after its original scope ends");
    assert.equal(registrations, fault === "none" || fault === "superseded" || fault === "reentry" ? 1 : 0);
    assert.equal(effects, fault === "none" || fault === "superseded" ? 1 : 0, "Caught reentry cannot restore the original authority");
  } finally { release(); await pending; }
});

for (const outcome of ["enabled", "classic", "timeout", "late-refresh", "long-ack", "rejected", "negative", "restore", "cancelled", "getter-replaced", "constant-clock", "logging"] as const)
test(`Original readiness observation ends before one native registration (${outcome})`, async () => {
  let now = 0, mode: "unknown" | "enabled" | "disabled" = "unknown", waits = 0, refreshes = 0, issues = 0, current = true;
  const original = new Error("Fixture protected refusal");
  const records: unknown[] = [];
  const store = { async load() {}, async refresh() {
    refreshes++;
    if (waits && outcome === "restore") throw original;
    if (waits && outcome === "late-refresh") { await Promise.resolve(); now = 600; mode = "enabled"; }
  }, async persist() {}, getBotState: () => ({ threadMode: mode }), setBotState() {} };
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42, callApi: async <T,>() => ({}) as T, topicTargetStore: store,
    isBusRuntimeEnabled: () => false, isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false, setPollingStartedWithTelegramBus() {}, setForceFreshLeaderThreadOnNextStart() {}, setTopicModeUnavailable() {},
    startClassicPolling() { assert.fail("Readiness cannot poll"); }, async stopClassicPolling() {}, async startBusLeaderPolling() { assert.fail("Readiness cannot lead"); },
    async stopBusLeaderPolling() {}, startLeaderHealth() {}, stopLeaderHealth() {}, stopFollowerRegistration() {},
    registerFollowerWithLeader: async (_ctx, _owner, options) => {
      assert.equal(Object.hasOwn(options!, "readiness"), false, "The local readiness budget never enters native registration");
      options?.assertAuthority?.(); issues++;
      if (outcome === "long-ack") { now = 60_000; await Promise.resolve(); options?.assertAuthority?.(); }
      if (outcome === "rejected") throw original;
      return outcome !== "negative";
    }, recordEvent(_category, _error, details) { records.push(details?.phase); if (outcome === "logging") throw original; },
  });
  const pending = ports.registerFollowerWithOwner(TEST_CONTEXT, { pid: 1 }, {
    readiness: {
      remainingMs: () => outcome === "constant-clock" ? 600 : 600 - now,
      async wait() {
        waits++; now += 150;
        if (outcome === "cancelled") current = false;
        if (outcome === "getter-replaced") store.getBotState = () => ({ threadMode: "enabled" });
        if (!["timeout", "late-refresh", "restore", "constant-clock"].includes(outcome)) mode = outcome === "classic" ? "disabled" : "enabled";
        return waits < 4;
      },
    },
    assertAuthority() { if (!current) throw original; },
  });
  if (["rejected", "restore", "cancelled", "getter-replaced"].includes(outcome))
    await assert.rejects(pending, error => outcome === "getter-replaced" ? error instanceof Error : error === original);
  else assert.equal(await pending, ["timeout", "late-refresh", "constant-clock"].includes(outcome) ? "readiness-expired" : outcome === "classic" ? undefined : outcome !== "negative");
  assert.equal(issues, ["enabled", "long-ack", "rejected", "negative", "logging"].includes(outcome) ? 1 : 0);
  assert.equal(records.filter(phase => phase === "follower-readiness-wait").length, 1);
  assert.ok(waits <= 4 && refreshes <= 5, "A frozen clock cannot extend the original observation count");
});

for (const loggingFails of [false, true])
test(`Follower refresh refusal is local and preserves the original error (${loggingFails})`, async () => {
  const original = new Error("Workspace Restore evidence fixture refusal");
  const records: Array<{ error: unknown; details?: Record<string, unknown> }> = [];
  let registrations = 0;
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42, callApi: async <TResponse,>() => ({}) as TResponse,
    topicTargetStore: { async load() { throw original; }, async refresh() { throw original; }, async persist() {}, getBotState: () => ({ threadMode: "enabled" }), setBotState() {} },
    isBusRuntimeEnabled: () => false, isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false, setPollingStartedWithTelegramBus() {}, setForceFreshLeaderThreadOnNextStart() {}, setTopicModeUnavailable() {},
    startClassicPolling() {}, async stopClassicPolling() {}, async startBusLeaderPolling() {}, async stopBusLeaderPolling() {}, startLeaderHealth() {}, stopLeaderHealth() {},
    registerFollowerWithLeader: async () => { registrations++; return true; }, stopFollowerRegistration() {},
    recordEvent(_category, error, details) { records.push({ error, details }); if (loggingFails) throw new Error("Fixture diagnostics failed"); },
  });
  await assert.rejects(ports.registerFollowerWithOwner(TEST_CONTEXT, { pid: 1 }), error => error === original);
  assert.equal(registrations, 0, "Local view refusal cannot send a registration request");
  assert.equal(records.length, 1);
  assert.equal(records[0]?.error, original);
  assert.deepEqual(records[0]?.details, { phase: "follower-readiness-refresh-refused", source: "local" });
});

test("Thread-aware polling refreshes owner-published enabled mode over stale local classic state", async () => {
  let followerRegistrations = 0;
  let threadMode: "disabled" | "enabled" = "disabled";
  const store = {
    async load() {},
    async refresh() {
      threadMode = "enabled";
    },
    async persist() {},
    getBotState() {
      return { threadMode };
    },
    setBotState() {},
    list() {
      return [];
    },
  };
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42,
    callApi: async <TResponse,>(): Promise<TResponse> => ({}) as TResponse,
    topicTargetStore: store,
    isBusRuntimeEnabled: () => false,
    isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus() {},
    setForceFreshLeaderThreadOnNextStart() {},
    setTopicModeUnavailable() {},
    startClassicPolling() {},
    async stopClassicPolling() {},
    async startBusLeaderPolling() {},
    async stopBusLeaderPolling() {},
    startLeaderHealth() {},
    stopLeaderHealth() {},
    async registerFollowerWithLeader() {
      followerRegistrations += 1;
      return true;
    },
    stopFollowerRegistration() {},
    recordEvent() {},
  });

  assert.equal(
    await ports.registerFollowerWithOwner?.(TEST_CONTEXT, { pid: 1 }),
    true,
  );
  assert.equal(followerRegistrations, 1);
});

for (const mode of ["enabled", "disabled", "unknown"] as const) for (const remembered of [false, true])
for (const classicOmitted of mode === "disabled" ? [false, true] : [false])
test(`Automatic leader eligibility requires remembered Thread continuity (${mode}, remembered=${remembered}, classicOmitted=${classicOmitted})`, async () => {
  let bus = false, unavailable = false, starts = 0, classic = 0, binding = remembered, loseDuringProbe = false;
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 7, callApi: async <T,>() => {
      if (loseDuringProbe) binding = false;
      return { has_topics_enabled: mode === "unknown" || classicOmitted ? undefined : mode === "enabled" } as T;
    },
    topicTargetStore: { async load() {}, async persist() {}, getBotState: () => ({ threadMode: mode }), setBotState() {} },
    isBusRuntimeEnabled: () => !unavailable, isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => bus, setPollingStartedWithTelegramBus: value => { bus = value; },
    setForceFreshLeaderThreadOnNextStart() {}, setTopicModeUnavailable: value => { unavailable = value; },
    startClassicPolling() { classic++; }, async stopClassicPolling() {}, async startBusLeaderPolling() { starts++; }, async stopBusLeaderPolling() {},
    startLeaderHealth() {}, stopLeaderHealth() {}, registerFollowerWithLeader: async () => true,
    hasRememberedWorkspaceBinding: () => binding, stopFollowerRegistration() {}, recordEvent() {},
  });
  assert.equal(await ports.canAutoStartSession(TEST_CONTEXT), remembered || mode === "disabled");
  assert.equal(await ports.canAutoStartSession(TEST_CONTEXT, "exact-thread"), remembered);
  if (mode !== "enabled") {
    await assert.rejects(ports.startPolling(TEST_CONTEXT, { automaticStartup: "exact-thread" }), /confirmed Threaded Mode/);
    assert.equal(starts + classic, 0);
  }
  if (!remembered && mode !== "disabled") {
    await assert.rejects(ports.startPolling(TEST_CONTEXT, { automaticStartup: "same-cwd" }), /remembered session binding/u);
    assert.equal(starts, 0); assert.equal(classic, 0);
  } else {
    await ports.startPolling(TEST_CONTEXT, { automaticStartup: "same-cwd" });
    assert.equal(starts + classic, 1);
    await ports.stopPolling();
  }
  if (remembered && mode === "enabled") {
    assert.equal(await ports.canAutoStartSession(TEST_CONTEXT), true);
    loseDuringProbe = true;
    await assert.rejects(ports.startPolling(TEST_CONTEXT, { automaticStartup: "same-cwd" }), /remembered session binding/u);
    assert.equal(starts, 1, "Preflight cannot lend a later missing binding to provisioning");
  }
  await ports.stopPolling();
});

test("Thread-aware polling auto-restores followers only for remembered Workspaces", async () => {
  let remembered = false;
  let restores = 0;
  let threadMode: "enabled" | "disabled" = "enabled";
  const reasons: string[] = [];
  const store = {
    async load() {},
    async refresh() {},
    async persist() {},
    getBotState() {
      return { threadMode };
    },
    setBotState() {},
    list() {
      return [];
    },
  };
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42,
    callApi: async <TResponse,>(): Promise<TResponse> => ({}) as TResponse,
    topicTargetStore: store,
    isBusRuntimeEnabled: () => false,
    isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus() {},
    setForceFreshLeaderThreadOnNextStart() {},
    setTopicModeUnavailable() {},
    startClassicPolling() {},
    async stopClassicPolling() {},
    async startBusLeaderPolling() {},
    async stopBusLeaderPolling() {},
    startLeaderHealth() {},
    stopLeaderHealth() {},
    registerFollowerWithLeader: async () => true,
    hasRememberedWorkspaceBinding: () => remembered,
    restoreFollowerWithLeader: async () => {
      restores += 1;
      return true;
    },
    stopFollowerRegistration() {},
    recordEvent(_category, _message, details) {
      if (typeof details?.reason === "string") reasons.push(details.reason);
    },
  });

  assert.equal(
    await ports.restoreFollowerWithOwner(TEST_CONTEXT, { pid: 1 }),
    undefined,
  );
  threadMode = "disabled";
  assert.equal(await ports.restoreFollowerWithOwner(TEST_CONTEXT, { pid: 1 }), undefined);
  threadMode = "enabled";
  remembered = true;
  assert.equal(
    await ports.restoreFollowerWithOwner(TEST_CONTEXT, { pid: 1 }),
    true,
  );
  assert.equal(restores, 1);
  assert.deepEqual(reasons, ["session-binding-unavailable", "thread-mode-unavailable"]);
});

test("Thread capability downgrade retries classic restore after failure", async () => {
  let state: {
    threadMode?: "enabled" | "disabled" | "unknown";
    updatedAtMs?: number;
    lastReconcileAction?: string;
  } = {
    threadMode: "enabled",
    lastReconcileAction: "capability-monitor-enabled",
  };
  let pollingStartedWithBus = true;
  let classicStarts = 0;
  let suspendedTargets = 0;
  let persisted = 0;
  const events: Array<{ category: string; details?: Record<string, unknown> }> = [];
  const store = {
    async load() {},
    async persist() {
      persisted += 1;
    },
    getBotState() {
      return state;
    },
    setBotState(next: typeof state) {
      state = { ...state, ...next };
    },
    list() {
      return [
        {
          status: "active",
          target: { chatId: 42, threadId: 7 },
        },
      ];
    },
  };
  const deps = {
    failureLog: createPassthroughFailureLog(),
    getAllowedUserId: () => 42,
    callApi: async <TResponse,>(): Promise<TResponse> => ({}) as TResponse,
    topicTargetStore: store,
    ownsLock: () => true,
    getPollingStartedWithTelegramBus: () => pollingStartedWithBus,
    setPollingStartedWithTelegramBus(started: boolean) {
      pollingStartedWithBus = started;
    },
    setTopicModeUnavailable() {},
    suspendLiveThreadTarget() {
      suspendedTargets += 1;
    },
    stopFollowerRegistration() {},
    startClassicPolling() {
      assert.equal(suspendedTargets, 1);
      classicStarts += 1;
      if (classicStarts === 1) throw new Error("classic unavailable");
    },
    async stopClassicPolling() {},
    async startBusPolling() {},
    async stopBusPolling() {},
    startLeaderHealth() {},
    stopLeaderHealth() {},
    isTopicModeUnavailableError: () => false,
    updateStatus() {},
    recordEvent(category: string, _error: unknown, details?: Record<string, unknown>) {
      events.push({ category, details });
    },
  };

  await applyTelegramThreadCapability(
    TEST_CONTEXT,
    false,
    "capability-monitor-disabled-confirmed",
    deps,
  );
  assert.equal(classicStarts, 1);
  assert.equal(
    state.lastReconcileAction,
    "capability-monitor-disabled-confirmed-classic-restore-failed",
  );
  assert.equal(pollingStartedWithBus, false);
  assert.equal(suspendedTargets, 1);

  await applyTelegramThreadCapability(
    TEST_CONTEXT,
    false,
    "capability-monitor-disabled-confirmed",
    deps,
  );
  assert.equal(classicStarts, 2);
  assert.equal(suspendedTargets, 1);
  assert.equal(state.lastReconcileAction, "capability-monitor-disabled-confirmed");
  assert.equal(persisted >= 3, true);
  assert.equal(events[0].details?.phase, "capability-monitor-disabled-confirmed-classic-restore");
});

test("Thread-aware polling still allows classic takeover path without thread bindings", async () => {
  const callApi = async <TResponse,>(): Promise<TResponse> => ({}) as TResponse;
  const store = {
    async load() {},
    async persist() {},
    getBotState() {
      return { threadMode: "disabled" as const };
    },
    setBotState() {},
    list() {
      return [];
    },
  };
  const ports = createTelegramThreadAwarePollingPorts({
    getAllowedUserId: () => 42,
    callApi,
    topicTargetStore: store,
    isBusRuntimeEnabled: () => false,
    isTopicModeUnavailableError: () => false,
    getPollingStartedWithTelegramBus: () => false,
    setPollingStartedWithTelegramBus() {},
    setForceFreshLeaderThreadOnNextStart() {},
    setTopicModeUnavailable() {},
    startClassicPolling() {},
    async stopClassicPolling() {},
    async startBusLeaderPolling() {},
    async stopBusLeaderPolling() {},
    startLeaderHealth() {},
    stopLeaderHealth() {},
    registerFollowerWithLeader: async () => true,
    stopFollowerRegistration() {},
    recordEvent() {},
  });

  assert.equal(
    await ports.registerFollowerWithOwner?.(TEST_CONTEXT, { pid: 1 }),
    undefined,
  );
});

test("Polling helpers start only when a bot token exists and polling is idle", () => {
  assert.equal(
    shouldStartTelegramPolling({
      hasBotToken: true,
      hasPollingPromise: false,
    }),
    true,
  );
  assert.equal(
    shouldStartTelegramPolling({
      hasBotToken: false,
      hasPollingPromise: false,
    }),
    false,
  );
  assert.equal(
    shouldStartTelegramPolling({
      hasBotToken: true,
      hasPollingPromise: true,
    }),
    false,
  );
});

test("Polling runtime starts and stops polling through state ports", async () => {
  const events: string[] = [];
  let pollingPromise: Promise<void> | undefined;
  let pollingController: AbortController | undefined;
  let finishPollLoop: (() => void) | undefined;
  const deps = {
    hasBotToken: () => true,
    getPollingPromise: () => pollingPromise,
    setPollingPromise: (promise: Promise<void> | undefined) => {
      pollingPromise = promise;
      events.push(`promise:${promise ? "set" : "clear"}`);
    },
    getPollingController: () => pollingController,
    setPollingController: (controller: AbortController | undefined) => {
      pollingController = controller;
      events.push(`controller:${controller ? "set" : "clear"}`);
    },
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    runPollLoop: async (_ctx: string, signal: AbortSignal) => {
      events.push(`run:${signal.aborted}`);
      await new Promise<void>((resolve) => {
        finishPollLoop = resolve;
      });
    },
    updateStatus: (ctx: string) => {
      events.push(`status:${ctx}`);
    },
    onPollingStarted: () => {
      events.push("polling:started");
    },
    onPollingStopped: () => {
      events.push("polling:stopped");
    },
  };
  startTelegramPollingRuntime("ctx", deps);
  assert.equal(!!pollingPromise, true);
  assert.equal(!!pollingController, true);
  const stopPromise = stopTelegramPollingRuntime(deps);
  assert.equal(pollingController?.signal.aborted, true);
  assert.equal(!!pollingController, true);
  finishPollLoop?.();
  await stopPromise;
  assert.deepEqual(events, [
    "controller:set",
    "polling:started",
    "run:false",
    "promise:set",
    "status:ctx",
    "typing:stop",
    "promise:clear",
    "controller:clear",
    "polling:stopped",
    "status:ctx",
  ]);
});

test("Polling runtime still aborts and settles when typing cleanup fails", async () => {
  const events: string[] = [];
  let pollingPromise: Promise<void> | undefined;
  let pollingController: AbortController | undefined;
  let finishPollLoop: (() => void) | undefined;
  const deps = {
    hasBotToken: () => true,
    getPollingPromise: () => pollingPromise,
    setPollingPromise: (promise: Promise<void> | undefined) => {
      pollingPromise = promise;
      events.push(`promise:${promise ? "set" : "clear"}`);
    },
    getPollingController: () => pollingController,
    setPollingController: (controller: AbortController | undefined) => {
      pollingController = controller;
      events.push(`controller:${controller ? "set" : "clear"}`);
    },
    stopTypingLoop: () => {
      events.push("typing:throw");
      throw new Error("typing cleanup failed");
    },
    runPollLoop: async (_ctx: string, signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finishPollLoop = () => {
          events.push(`run-finish:${signal.aborted}`);
          resolve();
        };
      });
    },
    updateStatus: () => {},
    recordRuntimeEvent: (
      category: string,
      error: unknown,
      details?: Record<string, unknown>,
    ) => {
      events.push(
        `${category}:${error instanceof Error ? error.message : String(error)}:${details?.phase}`,
      );
    },
  };
  startTelegramPollingRuntime("ctx", deps);
  const stopPromise = stopTelegramPollingRuntime(deps);
  assert.equal(pollingController?.signal.aborted, true);
  finishPollLoop?.();
  await stopPromise;
  assert.deepEqual(events, [
    "controller:set",
    "promise:set",
    "typing:throw",
    "polling:typing cleanup failed:typing-stop",
    "run-finish:true",
    "promise:clear",
    "controller:clear",
  ]);
});

test("Polling runtime ignores stale-context status failures during cleanup", async () => {
  let pollingPromise: Promise<void> | undefined;
  let pollingController: AbortController | undefined;
  let statusCalls = 0;
  const runtimeEvents: string[] = [];
  const deps = {
    hasBotToken: () => true,
    getPollingPromise: () => pollingPromise,
    setPollingPromise: (promise: Promise<void> | undefined) => {
      pollingPromise = promise;
    },
    getPollingController: () => pollingController,
    setPollingController: (controller: AbortController | undefined) => {
      pollingController = controller;
    },
    stopTypingLoop: () => {},
    runPollLoop: async () => {},
    updateStatus: () => {
      statusCalls += 1;
      if (statusCalls > 1) throw new Error("stale ctx");
    },
    recordRuntimeEvent: (
      category: string,
      error: unknown,
      details?: Record<string, unknown>,
    ) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeEvents.push(`${category}:${message}:${details?.phase}`);
    },
  };
  startTelegramPollingRuntime("ctx", deps);
  await pollingPromise;
  assert.equal(statusCalls, 2);
  assert.equal(pollingPromise, undefined);
  assert.equal(pollingController, undefined);
  assert.deepEqual(runtimeEvents, ["polling:stale ctx:status-update"]);
});

test("Polling runtime ignores stale-context status failures during start", () => {
  let pollingPromise: Promise<void> | undefined;
  let pollingController: AbortController | undefined;
  const runtimeEvents: string[] = [];
  const deps = {
    hasBotToken: () => true,
    getPollingPromise: () => pollingPromise,
    setPollingPromise: (promise: Promise<void> | undefined) => {
      pollingPromise = promise;
    },
    getPollingController: () => pollingController,
    setPollingController: (controller: AbortController | undefined) => {
      pollingController = controller;
    },
    stopTypingLoop: () => {},
    runPollLoop: async () => {},
    updateStatus: () => {
      throw new Error("stale ctx");
    },
    recordRuntimeEvent: (
      category: string,
      error: unknown,
      details?: Record<string, unknown>,
    ) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeEvents.push(`${category}:${message}:${details?.phase}`);
    },
  };

  assert.doesNotThrow(() => startTelegramPollingRuntime("ctx", deps));
  assert.equal(!!pollingPromise, true);
  assert.equal(!!pollingController, true);
  assert.deepEqual(runtimeEvents, ["polling:stale ctx:status-update"]);
});

test("Polling admission starts the session-owned worker before transport polling", async () => {
  const events: string[] = [];
  let failPollingStart = false;
  let failValidation = false;
  let failPreparation = false;
  const runtime = createTelegramPollingAdmissionRuntime<string>({
    prepareStart: () => {
      events.push("prepare");
      if (failPreparation) throw new Error("cutover failed");
    },
    validateStart: () => {
      events.push("validate");
      if (failValidation) throw new Error("cursor conflict");
    },
    polling: {
      isActive: () => false,
      start: () => {
        events.push("polling:start");
        if (failPollingStart) throw new Error("polling failed");
      },
      stop: async () => {
        events.push("polling:stop");
      },
    },
    worker: {
      onSessionStart: async (ctx) => {
        events.push(`worker:start:${ctx}`);
      },
    },
  });

  await runtime.start("ctx");
  await runtime.stop();
  assert.deepEqual(events, [
    "prepare",
    "validate",
    "worker:start:ctx",
    "polling:start",
    "polling:stop",
  ]);

  events.length = 0;
  failPollingStart = true;
  await assert.rejects(runtime.start("ctx-2"), /polling failed/u);
  assert.deepEqual(events, [
    "prepare",
    "validate",
    "worker:start:ctx-2",
    "polling:start",
  ]);

  events.length = 0;
  failValidation = true;
  await assert.rejects(runtime.start("ctx-3"), /cursor conflict/u);
  assert.deepEqual(events, ["prepare", "validate"]);

  events.length = 0;
  failValidation = false;
  failPreparation = true;
  await assert.rejects(runtime.start("ctx-4"), /cutover failed/u);
  assert.deepEqual(events, ["prepare"]);
});

test("Polling controller owns polling promise and abort-controller state", async () => {
  const events: string[] = [];
  let finishPollLoop: (() => void) | undefined;
  const state = createTelegramPollingControllerState();
  const isPollingActive = createTelegramPollingActivityReader(state);
  const controller = createTelegramPollingController({
    state,
    hasBotToken: () => true,
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    runPollLoop: async (_ctx: string, signal: AbortSignal) => {
      events.push(`run:${signal.aborted}`);
      await new Promise<void>((resolve) => {
        finishPollLoop = resolve;
      });
    },
    updateStatus: (ctx: string) => {
      events.push(`status:${ctx}`);
    },
  });
  controller.start("ctx");
  assert.equal(controller.isActive(), true);
  assert.equal(isTelegramPollingControllerActive(state), true);
  assert.equal(isPollingActive(), true);
  controller.start("ctx");
  const stopPromise = controller.stop();
  finishPollLoop?.();
  await stopPromise;
  assert.equal(controller.isActive(), false);
  assert.equal(isTelegramPollingControllerActive(state), false);
  assert.equal(isPollingActive(), false);
  assert.deepEqual(events, [
    "run:false",
    "status:ctx",
    "typing:stop",
    "status:ctx",
  ]);
});

test("Polling controller settles unexpected runner failures into diagnostics", async () => {
  const state = createTelegramPollingControllerState();
  const runtimeEvents: string[] = [];
  const controller = createTelegramPollingController({
    state,
    getNowMs: () => 2_000,
    hasBotToken: () => true,
    stopTypingLoop: () => {},
    runPollLoop: async () => {
      throw new Error("unexpected poll failure");
    },
    updateStatus: () => {},
    recordRuntimeEvent: (category, error, details) => {
      runtimeEvents.push(
        `${category}:${error instanceof Error ? error.message : String(error)}:${details?.phase}`,
      );
    },
  });

  controller.start(TEST_CONTEXT);
  await waitForPollingCondition(
    () => state.phase === "stopped",
    "failed polling controller did not settle",
  );

  assert.equal(controller.isActive(), false);
  assert.equal(state.stopReason, "failed");
  assert.equal(state.stoppedAtMs, 2_000);
  assert.deepEqual(runtimeEvents, [
    "polling:unexpected poll failure:controller",
  ]);
});

test("Durable polling assembly owns journal ports and cursor bootstrap validation", async () => {
  let bootstrapEntryCount = 1;
  let workerStarts = 0;
  const events: string[] = [];
  const assembly = createTelegramDurablePollingRuntimeAssembly<
    { update_id: number },
    string
  >({
    getConfig: () => ({ botToken: "123:abc" }),
    hasBotToken: () => true,
    deleteWebhook: async () => {
      events.push("deleteWebhook");
    },
    getUpdates: async () => {
      throw new DOMException("stop", "AbortError");
    },
    journal: {
      appendBatch: () => ({ nonExcludedUpdateIds: [] }),
      getAcceptedThroughUpdateId: () => undefined,
      readLowCursorStop: () => undefined,
      recordLowCursorStop: () => { throw new Error("unexpected low-cursor stop write"); },
      getEntryCount: () => 0,
      signalWorker: () => undefined,
      getBootstrapEntryCount: () => bootstrapEntryCount,
      onSessionStart: async () => {
        workerStarts += 1;
      },
    },
    stopTypingLoop: () => undefined,
    updateStatus: () => undefined,
  });

  await assert.rejects(
    () => assembly.admission.start("blocked"),
    TelegramPollingCursorBootstrapError,
  );
  assert.equal(workerStarts, 0);
  bootstrapEntryCount = 0;
  await assembly.admission.start("ctx");
  assert.equal(workerStarts, 1);
  assert.equal(assembly.controller.isActive(), true);
  await assembly.admission.stop();
  assert.equal(assembly.controller.isActive(), false);
  assert.deepEqual(events, ["deleteWebhook"]);
});

test("Durable polling prepares only admitted non-excluded runs before any microtask consumer", async () => {
  for (const scenario of ["included", "excluded", "barrier", "publication-failure", "preparation-failure", "diagnostic-failure"] as const) {
    const events: string[] = [];
    const prepared: number[][] = [];
    const diagnostics: unknown[] = [];
    let observed: number[][] | undefined;
    let calls = 0;
    let cursor = 0;
    let finished!: () => void;
    const received = new Promise<void>((resolve) => { finished = resolve; });
    const included = scenario === "excluded" ? [] : scenario === "barrier" ? [1, 3] : [1, 2, 3];
    const assembly = createTelegramDurablePollingRuntimeAssembly<{ update_id: number }, string>({
      getConfig: () => ({ botToken: "fixture" }), hasBotToken: () => true,
      deleteWebhook: async () => {},
      getUpdates: async () => {
        if (calls++ === 0) return [{ update_id: 1 }, { update_id: 2 }, { update_id: 3 }];
        finished();
        throw new DOMException("stop", "AbortError");
      },
      journal: {
        appendBatch(_updates, admittedCursor) {
          events.push("append");
          if (scenario === "publication-failure") throw new Error("fixture publication failed");
          cursor = admittedCursor!;
          // Models an already-draining consumer, not one started by signalWorker.
          queueMicrotask(() => { observed = prepared.map((batch) => [...batch]); events.push("reader"); });
          return { nonExcludedUpdateIds: included };
        },
        getAcceptedThroughUpdateId: () => cursor,
        readLowCursorStop: () => undefined,
        recordLowCursorStop: () => { throw new Error("unexpected low-cursor stop write"); },
        getEntryCount: () => 0, getBootstrapEntryCount: () => 0,
        signalWorker: () => { events.push("signal"); }, onSessionStart: async () => {},
      },
      prepareUpdateBatch: (updates) => {
        if (scenario === "preparation-failure" || scenario === "diagnostic-failure") throw new Error("fixture preparation failed");
        const ids = updates.map((update) => update.update_id);
        prepared.push(ids);
        events.push(`prepare:${ids.join(",")}`);
      },
      recordRuntimeEvent: (_category, _error, details) => {
        if (details?.phase !== "batch-preparation") return;
        diagnostics.push(details.phase);
        if (scenario === "diagnostic-failure") throw new Error("fixture diagnostics failed");
      },
      sleep: async () => {}, stopTypingLoop: () => {}, updateStatus: () => {},
    });
    try {
      await assembly.admission.start(TEST_CONTEXT);
      await received;
      const expected = scenario === "included" ? [[1, 2, 3]] : scenario === "barrier" ? [[1], [3]] : [];
      assert.deepEqual(prepared, expected, scenario);
      assert.deepEqual(diagnostics, scenario === "preparation-failure" || scenario === "diagnostic-failure" ? ["batch-preparation"] : [], scenario);
      assert.deepEqual(observed, scenario === "publication-failure" ? undefined : expected, scenario);
      assert.deepEqual(events, ["append", ...expected.map((ids) => `prepare:${ids.join(",")}`),
        ...(scenario === "publication-failure" ? [] : ["reader", "signal"])], scenario);
    } finally {
      await assembly.admission.stop();
    }
  }
});

test("Polling controller runtime binds loop runner and controller state", async () => {
  const events: string[] = [];
  const state = createTelegramPollingControllerState();
  const controller = createTelegramPollingControllerRuntime({
    state,
    getConfig: () => ({ botToken: "123:abc" }),
    hasBotToken: () => true,
    deleteWebhook: async () => {
      events.push("deleteWebhook");
    },
    getUpdates: async () => {
      throw new DOMException("stop", "AbortError");
    },
    ...NOOP_JOURNAL_ADMISSION,
    stopTypingLoop: () => {
      events.push("typing:stop");
    },
    updateStatus: (_ctx: string, message?: string) => {
      events.push(`status:${message ?? "ok"}`);
    },
  });
  controller.start("ctx");
  assert.equal(controller.isActive(), true);
  await controller.stop();
  assert.equal(controller.isActive(), false);
  assert.deepEqual(events, [
    "deleteWebhook",
    "status:ok",
    "typing:stop",
    "status:ok",
  ]);
});

test("Polling controller exposes exact phases and retained response evidence", async () => {
  let nowMs = 1_000;
  let getUpdatesCalls = 0;
  let acceptedThroughUpdateId = 5;
  let releaseAppend: (() => void) | undefined;
  let secondPollSignal: AbortSignal | undefined;
  const state = createTelegramPollingControllerState();
  const controller = createTelegramPollingControllerRuntime({
    state,
    getNowMs: () => nowMs,
    getConfig: () => ({ botToken: "123:abc", lastUpdateId: 5 }),
    hasBotToken: () => true,
    deleteWebhook: async () => {},
    getUpdates: async (_body, signal) => {
      getUpdatesCalls += 1;
      if (getUpdatesCalls === 1) return [{ update_id: 6 }];
      secondPollSignal = signal;
      return await new Promise<never>(() => {});
    },
    appendUpdateBatch: async (_updates, cursor) => {
      await new Promise<void>((resolve) => {
        releaseAppend = resolve;
      });
      acceptedThroughUpdateId = cursor!;
    },
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    getJournalEntryCount: () => 0,
    signalUpdateWorker: () => {},
    stopTypingLoop: () => {},
    updateStatus: () => {},
  });

  controller.start(TEST_CONTEXT);
  await waitForPollingCondition(
    () => state.phase === "persisting-journal" && !!releaseAppend,
    "polling did not enter persisting-journal",
  );
  assert.equal(state.currentUpdateId, 6);
  assert.equal(state.phaseStartedAtMs, 1_000);
  assert.equal(state.lastSuccessfulResponseAtMs, 1_000);
  assert.equal(state.lastSuccessfulResponseUpdateCount, 1);

  nowMs = 1_100;
  releaseAppend?.();
  await waitForPollingCondition(
    () => state.phase === "long-poll" && !!secondPollSignal,
    "polling did not resume long-polling",
  );
  assert.equal(acceptedThroughUpdateId, 6);
  assert.equal(state.currentUpdateId, undefined);
  assert.equal(state.phaseStartedAtMs, 1_100);

  nowMs = 1_300;
  await controller.stop();
  assert.equal(secondPollSignal?.aborted, true);
  assert.equal(state.phase, "stopped");
  assert.equal(state.phaseStartedAtMs, 1_300);
  assert.equal(state.stoppedAtMs, 1_300);
  assert.equal(state.stopReason, "requested");
  assert.equal(state.lastSuccessfulResponseAtMs, 1_000);
});

test("Polling helpers stop only for abort conditions", () => {
  assert.equal(shouldStopTelegramPolling(true, new Error("ignored")), true);
  assert.equal(
    shouldStopTelegramPolling(false, new DOMException("aborted", "AbortError")),
    true,
  );
  assert.equal(shouldStopTelegramPolling(false, new Error("network")), false);
});

test("Poll loop cancels stalled getUpdates at its owner-derived budget", async () => {
  const controller = new AbortController();
  const phases: string[] = [];
  const statusMessages: string[] = [];
  const runtimeEvents: Array<{
    error: unknown;
    details?: Record<string, unknown>;
  }> = [];
  let requestSignal: AbortSignal | undefined;

  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: controller.signal,
    config: { botToken: "123:abc" },
    deleteWebhook: async () => {},
    getUpdatesRequestBudgetMs: (body) => {
      assert.equal(body.timeout, 30);
      return 5;
    },
    getUpdates: async (_body, signal) => {
      requestSignal = signal;
      return await new Promise<never>(() => {});
    },
    ...NOOP_JOURNAL_ADMISSION,
    onErrorStatus: (message) => {
      statusMessages.push(message);
    },
    onStatusReset: () => {
      statusMessages.push("unexpected reset");
    },
    sleep: async (ms, signal) => {
      assert.equal(ms, 1_000);
      assert.equal(signal, controller.signal);
      controller.abort();
    },
    onPhaseChange: (phase, updateId) => {
      phases.push(`${phase}:${updateId ?? "none"}`);
    },
    recordRuntimeEvent: (_category, error, details) => {
      runtimeEvents.push({ error, details });
    },
  });

  assert.equal(requestSignal?.aborted, true);
  assert.ok(requestSignal?.reason instanceof TelegramGetUpdatesTimeoutError);
  assert.deepEqual(phases, ["long-poll:none", "retrying:none"]);
  assert.deepEqual(statusMessages, [
    "Telegram getUpdates timed out after 5 ms.",
  ]);
  assert.equal(runtimeEvents.length, 1);
  assert.ok(runtimeEvents[0]?.error instanceof TelegramGetUpdatesTimeoutError);
  assert.deepEqual(runtimeEvents[0]?.details, {
    phase: "long-poll",
    timeoutMs: 5,
  });
});

test("Poll loop runner binds config, status, and transport ports", async () => {
  const config: { botToken: string; lastUpdateId?: number } = {
    botToken: "123:abc",
    lastUpdateId: 5,
  };
  const events: string[] = [];
  let acceptedThroughUpdateId = 5;
  let calls = 0;
  const runPollLoop = createTelegramPollLoopRunner({
    getConfig: () => config,
    deleteWebhook: async () => {
      events.push("deleteWebhook");
    },
    getUpdates: async () => {
      calls += 1;
      if (calls === 1) return [{ update_id: 6 }];
      throw new DOMException("stop", "AbortError");
    },
    appendUpdateBatch: (updates, cursor) => {
      events.push(
        `append:${updates.map((update) => update.update_id).join(",")}:${cursor}`,
      );
      acceptedThroughUpdateId = cursor!;
    },
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    getJournalEntryCount: () => 0,
    signalUpdateWorker: () => {
      events.push("signal");
    },
    updateStatus: (ctx, message) => {
      events.push(`status:${ctx}:${message ?? "ok"}`);
    },
    sleep: async () => {
      events.push("sleep");
    },
    onPhaseChange: (phase, updateId) => {
      events.push(`phase:${phase}:${updateId ?? "none"}`);
    },
    onSuccessfulResponse: (updateCount) => {
      events.push(`response:${updateCount}`);
    },
  });
  await runPollLoop("ctx", new AbortController().signal);
  assert.deepEqual(events, [
    "deleteWebhook",
    "phase:long-poll:none",
    "response:1",
    "phase:persisting-journal:6",
    "append:6:6",
    "signal",
    "phase:long-poll:none",
  ]);
});

test("Poll loop runner ignores stale-context status failures while retrying", async () => {
  const config = { botToken: "123:abc", lastUpdateId: 1 };
  const events: string[] = [];
  const runtimeEvents: string[] = [];
  let calls = 0;
  const runPollLoop = createTelegramPollLoopRunner({
    getConfig: () => config,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      throw new DOMException("stop", "AbortError");
    },
    ...NOOP_JOURNAL_ADMISSION,
    updateStatus: (_ctx: string, message?: string) => {
      events.push(`status:${message ?? "ok"}`);
      throw new Error("stale ctx");
    },
    sleep: async (ms) => {
      events.push(`sleep:${ms}`);
    },
    recordRuntimeEvent: (category, error, details) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeEvents.push(`${category}:${message}:${details?.phase}`);
    },
  });
  await runPollLoop("ctx", new AbortController().signal);
  assert.deepEqual(events, ["status:network down", "sleep:1000", "status:ok"]);
  assert.deepEqual(runtimeEvents, [
    "polling:network down:loop",
    "polling:stale ctx:status-update",
    "polling:stale ctx:status-update",
  ]);
});

test("Journal-first poll loop advances before unresolved worker execution", async () => {
  const controller = new AbortController();
  const config = { botToken: "123:abc", lastUpdateId: 999 };
  let acceptedThroughUpdateId = 0;
  const events: string[] = [];
  let getUpdatesCalls = 0;
  let unresolvedWorker: Promise<void> | undefined;

  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: controller.signal,
    config,
    deleteWebhook: async () => undefined,
    getUpdates: async () => {
      getUpdatesCalls += 1;
      if (getUpdatesCalls === 1) return [{ update_id: 1 }];
      assert.equal(acceptedThroughUpdateId, 1);
      assert.ok(unresolvedWorker);
      controller.abort();
      throw new DOMException("stop", "AbortError");
    },
    appendUpdateBatch: (updates, cursor) => {
      events.push(
        `append:${updates.map((update) => update.update_id).join(",")}:${cursor}`,
      );
      acceptedThroughUpdateId = cursor!;
    },
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    getJournalEntryCount: () => 0,
    signalUpdateWorker: () => {
      events.push("signal");
      unresolvedWorker = new Promise<void>(() => {});
    },

    onErrorStatus: () => {},
    onStatusReset: () => {},
    sleep: async () => {},
    onPhaseChange: (phase) => events.push(`phase:${phase}`),
  });

  assert.equal(getUpdatesCalls, 2);
  assert.deepEqual(events, [
    "phase:long-poll",
    "phase:persisting-journal",
    "append:1:1",
    "signal",
    "phase:long-poll",
  ]);
});

test("Journal-first poll loop rejects a missing cursor with retained authority", async () => {
  let getUpdatesCalls = 0;
  await assert.rejects(
    runTelegramPollLoop({
      ctx: TEST_CONTEXT,
      signal: new AbortController().signal,
      config: { botToken: "123:abc" },
      deleteWebhook: async () => undefined,
      getUpdates: async () => {
        getUpdatesCalls += 1;
        return [];
      },
      appendUpdateBatch: () => undefined,
      getJournalEntryCount: () => 1,
      signalUpdateWorker: () => {},
      onErrorStatus: () => {},
      onStatusReset: () => {},
      sleep: async () => {},
    }),
    TelegramPollingCursorBootstrapError,
  );
  assert.equal(getUpdatesCalls, 0);
});

test("Only a durable empty-probe receipt retires offset 1 across restart", async () => {
  for (const receipt of [undefined, "empty-probe"] as const) {
    const h = firstObservationHarness();
    h.deps.onFirstUpdateBatch = undefined;
    h.deps.getAcceptedThroughUpdateId = () => 0;
    h.deps.getPollingSnapshot = () => ({ acceptedThroughUpdateId: 0,
      emptyProbeStop: receipt ? { savedCursor: 20, first: 7, last: 8, count: 2 } : undefined });
    const offsets: unknown[] = [];
    h.deps.getUpdates = async request => {
      offsets.push(request.offset);
      throw new DOMException("stop", "AbortError");
    };
    await h.run();
    assert.deepEqual(offsets, [receipt ? undefined : 1]);
  }
});

for (const fault of ["clear", "epoch", "binding", "posted", "missing", "wrong", "unreadable", "resume", "full", "webhook", "unlink-lost"] as const)
test(`Empty head probe keeps exact journal custody through confirmation (${fault})`, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-head-")), path = join(dir, "inbox.json");
  const registry = Journal.createTelegramUpdateJournalReferenceRegistry({ maxActive: 1 });
  const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture" });
  const store = Journal.createTelegramUpdateJournalStore({ path, botIdentity });
  const h = firstObservationHarness();
  const stop = { savedCursor: 20, first: 7, last: 8, count: 2 };
  const binding = { runtimeKey: "active", recoveryKey: "original", journal: store };
  let current = true, live = binding, probes = 0, completions = 0, webhooks = 0, ordinary = 0;
  const observed: string[] = [];
  const hold = fault === "full" ? registry.acquire({ referenceClass: "polling-cursor", recoveryKey: "other" }) : undefined;
  try {
    store.appendBatch([], 20);
    store.recordLowCursorStop({ ...stop, isCurrent: () => true });
    if (fault === "resume") {
      let checks = 0;
      assert.throws(() => store.completeEmptyProbe(stop, 0, () => ++checks < 3));
      assert.deepEqual(store.read().emptyProbeStop, stop);
    }
    const revision = store.read().revision ?? 0;
    h.deps.onFirstUpdateBatch = undefined;
    h.deps.getPollingSnapshot = () => {
      const file = store.read();
      if (webhooks && fault === "webhook") delete file.emptyProbeStop;
      return file;
    };
    h.deps.getAcceptedThroughUpdateId = store.readPollingCursor;
    h.deps.readLowCursorStop = store.readLowCursorStop;
    h.deps.captureProbeScope = () => ({ runtimeKey: binding.runtimeKey, recoveryKey: binding.recoveryKey,
      current: () => current, clearanceRevision: () => store.read().revision ?? 0,
      withEmptyProbe: async run => registry.withReference({ referenceClass: "polling-cursor", recoveryKey: binding.recoveryKey }, () => run({
        current: () => live === binding,
        readLowCursorStop() {
          if (completions && fault === "unreadable") throw new Error("stop unavailable");
          return store.readLowCursorStop();
        },
        readCursorSource() {
          const file = store.read();
          if (completions && fault === "missing") delete file.emptyProbeStop;
          if (completions && fault === "wrong") file.emptyProbeStop = { ...stop, savedCursor: 21 };
          return file;
        },
        completeEmptyProbe(expected, rev, check) {
          completions++;
          observed.push(...registry.list().map(entry => entry.recoveryKey));
          store.completeEmptyProbe(expected, rev, check);
          if (fault === "unlink-lost") throw new Error("lost unlink acknowledgement");
        },
      })),
    });
    h.deps.getUpdatesRequestBudgetMs = () => {
      if (fault === "epoch") queueMicrotask(() => { current = false; });
      if (fault === "binding") queueMicrotask(() => { live = { ...binding, recoveryKey: "foreign" }; });
      return 1000;
    };
    h.deps.getUpdates = async (body, _signal, assertAuthority) => {
      if (body.limit !== 1) { ordinary++; throw new DOMException("end", "AbortError"); }
      probes++;
      observed.push(...registry.list().map(entry => entry.recoveryKey));
      if (fault === "posted") {
        current = false;
        assertAuthority?.();
        observed.push("unguarded-response");
      }
      return [];
    };
    h.deps.deleteWebhook = async () => { webhooks++; };
    const ok = fault === "clear" || fault === "resume";
    if (ok) await h.run(); else await assert.rejects(h.run(), TelegramPollingLowCursorStopError);
    const completed = ok || ["missing", "wrong", "unreadable", "webhook", "unlink-lost"].includes(fault);
    assert.equal(probes, ["epoch", "binding", "resume", "full"].includes(fault) ? 0 : 1);
    assert.equal(completions, Number(completed));
    assert.deepEqual(observed, Array(probes + completions).fill("original"));
    assert.deepEqual([webhooks, ordinary], ok ? [1, 1] : fault === "webhook" ? [1, 0] : [0, 0]);
    assert.equal(registry.list().length, Number(!!hold));
    assert.deepEqual(store.readLowCursorStop(), completed ? undefined : stop);
    assert.equal(store.read().revision ?? 0, revision + Number(completed && fault !== "resume"));
    assert.deepEqual(store.read().emptyProbeStop, completed ? stop : undefined);
  } finally { hold?.(); h.controller.abort(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("A refused legacy probe never clears the stop or starts normal polling", async () => {
  for (const reason of ["nonempty", "lost", "stale", "revision", "zero"]) {
    const h = firstObservationHarness();
    h.deps.onFirstUpdateBatch = undefined;
    h.deps.getAcceptedThroughUpdateId = () => reason === "zero" ? 0 : 20;
    h.deps.readLowCursorStop = () => ({ savedCursor: 20, first: 7, last: 8, count: 2 });
    const requests: unknown[] = [];
    h.deps.captureProbeScope = () => ({ runtimeKey: "active", recoveryKey: "binding",
      current: () => !(reason === "stale" && requests.length),
      clearanceRevision: () => reason === "revision" ? requests.length : 0,
      withEmptyProbe: run => run({
        current: () => true,
        readCursorSource: () => ({ acceptedThroughUpdateId: reason === "zero" ? 0 : 20, entries: [] }),
        readLowCursorStop: h.deps.readLowCursorStop!,
        completeEmptyProbe: () => { h.events.push("clear"); },
      }) });
    h.deps.deleteWebhook = async () => { h.events.push("webhook"); };
    h.deps.getUpdates = async request => {
      requests.push(request.offset);
      if (reason === "lost") throw new Error("probe response lost");
      return reason === "nonempty" ? h.raw : [];
    };
    await assert.rejects(h.run(), TelegramPollingLowCursorStopError);
    assert.deepEqual(requests, reason === "zero" ? [] : [undefined]);
    assert.deepEqual(h.events.filter(event => ["clear", "webhook", "append", "signal"].includes(event)), []);
  }
});

test("Legacy stop preflight distinguishes clearance from replay authority before any transport", async () => {
  for (const [cursor, last, revision, expected] of [
    [21, 19, 0, "cursor-mismatch"], [20, 20, 0, "overlapping-range"],
    [20, 19, undefined, "unknown-custody"], [20, 19, 0, "legacy-no-window"],
  ] as const) {
    const h = firstObservationHarness();
    h.deps.getAcceptedThroughUpdateId = () => cursor;
    h.deps.readLowCursorStop = () => ({ savedCursor: 20, first: 18, last, count: 2 });
    h.deps.captureProbeScope = () => ({ runtimeKey: "active", recoveryKey: "binding", current: () => true,
      clearanceRevision: () => revision });
    h.deps.deleteWebhook = async () => { h.events.push("webhook"); };
    let recovery: unknown;
    h.deps.recordRuntimeEvent = (_, _error, details) => { recovery = details?.recovery; };
    await assert.rejects(h.run(), TelegramPollingLowCursorStopError);
    assert.equal(recovery, expected);
    assert.deepEqual(h.events.filter(event => ["webhook", "fetch", "append", "signal"].includes(event)), []);
  }
});

for (const fault of ["none", "acquire", "release", "cursor", "replace", "corrupt", "uncertain", "transient", "first-read"] as const)
test(`Ordinary polling prepares committed input before readers across State waits (${fault})`, { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-ordinary-"));
  const path = join(dir, "inbox.json"), botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:test" });
  const peer = Journal.createTelegramUpdateJournalStore({ path, botIdentity });
  peer.appendBatch([], 1);
  const events: string[] = [], state = createTelegramPollingControllerState();
  const wire = [{ update_id: 2, text: "original" }, { update_id: 3, text: "filtered" }];
  let current = true, refs = 0, calls = 0;
  let attempts = 0, busy = 0, publicationStarted = false, retries = 0, failedReads = 0;
  let captured = false, controllerFailures = 0;
  const transient = fault === "transient" || fault === "first-read";
  const onWait = (phase: "acquire" | "release") => {
    events.push(phase);
    assert.equal(refs, 2);
    if (fault === phase) current = false;
    if (phase === "acquire") {
      wire[0]!.text = "changed";
      if (fault === "cursor") peer.appendBatch([], 2);
      if (fault === "corrupt") fs.writeFileSync(path, "{");
      if (fault === "replace") void lifecycle.onTransportChanged("next");
    }
  };
  const admission = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "state.json"), stateProfile: "default",
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
    owner: { processId: process.pid, processBirthId: `${process.pid}:poll` }, getProcessLiveness: () => "alive",
    stateTransaction(candidate, run, options) {
      const attempt = ++attempts;
      if (attempt !== 1 && attempt !== 3) return withTelegramRuntimeStateTransaction(candidate, run, options);
      assert.equal(options?.attempts, 1);
      return withTelegramRuntimeStateTransaction(candidate, () => {
        try { return withTelegramRuntimeStateTransaction(candidate, run, options); }
        catch (error) {
          if (error instanceof TelegramFileTransactionBusyError) busy++;
          queueMicrotask(() => onWait(attempt === 1 ? "acquire" : "release"));
          throw error;
        }
      });
    } });
  const store = Journal.createTelegramUpdateJournalStore({ path, botIdentity, workspaceAdmission: admission,
    withSourceSerialization(run) {
      const value = run();
      if (publicationStarted && fault === "uncertain") throw new Error("lost publication acknowledgement");
      return value;
    },
    onPublicationBoundary(stage) {
      if (stage !== "after-write-before-rename") return;
      publicationStarted = true;
      queueMicrotask(() => events.push(`reader:${peer.readPollingCursor()}`));
    } });
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding() {
      if (captured && transient && calls === (fault === "first-read" ? 0 : 1) && failedReads === 0) {
        failedReads++;
        throw new Error("temporary binding read failure");
      }
      return { journal: store, runtimeKey: "same", recoveryKey: "same" };
    },
    acquireSourceReference() { refs++; return () => { refs--; }; },
    createWorker: journal => createTelegramUpdateWorkerRuntime({ journal, hasAuthority: () => false,
      executeUpdate: () => assert.fail("unexpected execution") }),
  });
  const assembly = createTelegramDurablePollingRuntimeAssembly<typeof wire[number], string>({
    state, getConfig: () => ({ botToken: "123:test" }), hasBotToken: () => true, deleteWebhook: async () => {},
    async getUpdates() {
      if (++calls === 1 || (fault === "transient" && calls === 2)) return wire;
      throw new DOMException("stop", "AbortError");
    },
    filterEphemeralUpdates: batch => batch.slice(0, 1),
    prepareUpdateBatch: batch => events.push(`prepare:${batch.map(update => update.text).join()}:${peer.readPollingCursor()}`),
    journal: {
      capturePollingAppend(check) {
        captured = true;
        return lifecycle.capturePollingAppend(() => current && check());
      },
      appendBatch: () => assert.fail("not bootstrap or cutover"),
      getPollingSnapshot: store.read, getAcceptedThroughUpdateId: store.readPollingCursor,
      readLowCursorStop: store.readLowCursorStop, recordLowCursorStop: store.recordLowCursorStop,
      getEntryCount: () => store.read().entries.length, getBootstrapEntryCount: () => 0,
      signalWorker: () => events.push("signal"), onSessionStart: lifecycle.onSessionStart,
    },
    recordRuntimeEvent(_category, _error, details) { if (details?.phase === "controller") controllerFailures++; },
    sleep: async () => { if (++retries > 1 || !transient) throw new Error("unexpected retry"); }, stopTypingLoop() {}, updateStatus() {},
  });
  try {
    await assembly.admission.start(TEST_CONTEXT);
    await state.pollingPromise;
    const signaled = fault === "none" || transient;
    assert.equal(calls, fault === "transient" ? 3 : signaled ? 2 : 1);
    assert.equal(controllerFailures, ["cursor", "corrupt", "uncertain"].includes(fault) ? 1 : 0);
    assert.equal(busy, fault === "replace" ? 1 : 2);
    const committed = signaled || fault === "release" || fault === "uncertain";
    assert.deepEqual(events, ["acquire", ...(committed && fault !== "uncertain" ? ["prepare:original:3"] : []),
      ...(committed ? ["reader:3"] : []), ...(fault === "replace" ? [] : ["release"]), ...(signaled ? ["signal"] : [])]);
    assert.equal(retries, transient ? 1 : 0);
    assert.equal(refs, 1);
    assert.deepEqual(admission.read().leases, []);
    if (fault === "corrupt") { assert.equal(fs.readFileSync(path, "utf8"), "{"); return; }
    const file = peer.read();
    assert.equal(file.acceptedThroughUpdateId, committed ? 3 : fault === "cursor" ? 2 : 1);
    assert.deepEqual(file.entries.map(entry => entry.update.text), committed ? ["original"] : []);
    if (committed) assert.deepEqual(file.pollingBatch?.map(entry => entry.updateId), [2, 3]);
  } finally { await assembly.admission.stop(); await lifecycle.onSessionShutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const fault of ["unavailable", "replaced-during-wait", "replacement", "binding", "microtask", "issuance", "healthy"] as const)
test(`Ordinary polling distinguishes owner evidence before the next request (${fault})`, { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-owner-")), statePath = join(dir, "state.json");
  const path = join(dir, "inbox.json"), ctx = { cwd: dir };
  const lock = createTelegramLockRuntime({ statePath, instanceId: "original", createJournalPath: () => path });
  const acquired = lock.acquire(ctx);
  assert.ok(acquired.ok);
  const admission = createTelegramWorkspaceAdmissionLedger({ path: statePath, stateProfile: "default",
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "123:test" }),
    owner: { processId: process.pid, processBirthId: `${process.pid}:poll` }, getProcessLiveness: () => "alive" });
  let token = "123:test", waits = 0, signals = 0;
  const unavailable = fault === "unavailable" || fault === "replaced-during-wait";
  const replace = () => {
    const peer = createTelegramLockRuntime({ statePath, instanceId: "peer", pid: process.pid + 1, isProcessAlive: () => true });
    assert.ok(peer.acquire(ctx, { force: true, expectedOwner: acquired.lock }).ok);
  };
  const resolveBinding = Journal.createTelegramUpdateJournalRuntimeBindingResolver({
    getProfileName: () => "default", getBotToken: () => token, getBotId: () => 123,
    getJournalPath: () => lock.getJournalPath()!, getWorkspaceAdmission: () => admission,
    withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite")),
  });
  const store = resolveBinding()!.journal;
  store.appendBatch([], 1);
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<typeof ctx>({ resolveBinding,
    createWorker: journal => createTelegramUpdateWorkerRuntime({ journal, hasAuthority: () => false,
      executeUpdate: () => assert.fail("unexpected execution") }),
  });
  const renew = () => {
    lock.release();
    assert.ok(lock.acquire(ctx).ok);
    assert.notEqual(lock.getOwnedLeaderEpoch(), acquired.lock.leaderEpoch);
  };
  const state = createTelegramPollingControllerState(), offsets: unknown[] = [];
  const assembly = createTelegramDurablePollingRuntimeAssembly<{ update_id: number }, typeof ctx>({
    state, getConfig: () => ({ botToken: "123:test" }), hasBotToken: () => true, deleteWebhook: async () => {},
    getUpdatesRequestBudgetMs() {
      if (fault === "microtask") queueMicrotask(renew);
      return 1000;
    },
    async getUpdates(request, _signal, assertAuthority) {
      if (fault === "issuance") {
        renew();
        assertAuthority?.();
      }
      offsets.push(request.offset);
      if (offsets.length === 1) {
        if (unavailable) {
          fs.renameSync(statePath, `${statePath}.held`);
          fs.mkdirSync(statePath);
        }
        if (fault === "binding") token = "456:other";
        if (fault === "replacement") replace();
      } else if (fault !== "unavailable" || offsets.length > 2) throw new DOMException("stop", "AbortError");
      return [{ update_id: 2 }];
    },
    journal: {
      capturePollingAppend(check) {
        const owned = lock.capturePollingOwner({ get: () => ctx, getGeneration: () => 1, isCurrent: () => true });
        return lifecycle.capturePollingAppend(() => check() && owned());
      },
      appendBatch: () => assert.fail("unexpected bootstrap"), getPollingSnapshot: store.read,
      getAcceptedThroughUpdateId: store.readPollingCursor, readLowCursorStop: store.readLowCursorStop,
      recordLowCursorStop: store.recordLowCursorStop, getEntryCount: () => 0, getBootstrapEntryCount: () => 0,
      signalWorker() { signals++; }, onSessionStart: lifecycle.onSessionStart,
    },
    async sleep() {
      if (++waits > 1 || !unavailable) throw new Error("unexpected retry");
      assert.deepEqual(store.read().entries, []);
      fs.rmdirSync(statePath);
      fs.renameSync(`${statePath}.held`, statePath);
      if (fault === "replaced-during-wait") replace();
    }, stopTypingLoop() {}, updateStatus() {},
  });
  try {
    await assembly.admission.start(ctx);
    await state.pollingPromise;
    const accepted = fault === "healthy" || fault === "unavailable";
    const renewed = fault === "microtask" || fault === "issuance";
    assert.deepEqual(offsets, renewed ? [] : fault === "unavailable" ? [2, 2, 3] : accepted ? [2, 3] : [2]);
    if (renewed) assert.notEqual(lock.getOwnedLeaderEpoch(), acquired.lock.leaderEpoch);
    assert.equal(signals, accepted ? 1 : 0);
    assert.equal(store.readPollingCursor(), accepted ? 2 : 1);
    assert.equal(waits, unavailable ? 1 : 0);
    assert.equal(lock.owns(ctx), fault !== "replacement" && fault !== "replaced-during-wait");
  } finally { await assembly.admission.stop(); await lifecycle.onSessionShutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const fault of ["none", "empty", "pending", "cursor", "corrupt", "uncertain", "release", "epoch", "webhook", "invalid"] as const)
test(`Initial sync preserves original empty custody across State admission (${fault})`, { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-initial-")), path = join(dir, "inbox.json");
  const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:test" });
  const peer = Journal.createTelegramUpdateJournalStore({ path, botIdentity });
  const offsets: unknown[] = [], phases: string[] = [], state = createTelegramPollingControllerState();
  let current = true, epoch = 1, staged = 0, failures = 0, prepared = 0, signals = 0, legacy = 0;
  const { admission } = delayedWorkspaceAdmission(dir, phase => {
    phases.push(phase);
    if (phase === "acquire") {
      if (fault === "pending") peer.appendBatch([{ update_id: 4 }]);
      if (fault === "cursor") peer.appendBatch([], 5);
      if (fault === "corrupt") fs.writeFileSync(path, "{", { mode: 0o600 });
    } else if (fault === "release") peer.appendBatch([{ update_id: 11 }], 11);
  });
  const store = Journal.createTelegramUpdateJournalStore({ path, botIdentity, workspaceAdmission: admission,
    onPublicationBoundary(stage) { if (stage === "after-write-before-rename") staged++; },
    withSourceSerialization(run) {
      const result = run();
      if (staged && fault === "uncertain") throw new Error("lost bootstrap acknowledgement");
      return result;
    } });
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding: () => ({ journal: store, runtimeKey: "initial", recoveryKey: "initial" }),
    createWorker: journal => createTelegramUpdateWorkerRuntime({ journal, hasAuthority: () => false,
      executeUpdate: () => assert.fail("unexpected execution") }),
  });
  const assembly = createTelegramDurablePollingRuntimeAssembly<{ update_id: number }, string>({
    state, getConfig: () => ({ botToken: "123:test" }), hasBotToken: () => true,
    async deleteWebhook() { if (fault === "webhook") epoch++; },
    getUpdatesRequestBudgetMs() { if (fault === "epoch") queueMicrotask(() => { current = false; }); return 1000; },
    async getUpdates(request, _signal, assertAuthority) {
      offsets.push(request.offset);
      if (offsets.length > 1) throw new DOMException("stop", "AbortError");
      assertAuthority?.();
      return fault === "empty" ? [] : [{ update_id: fault === "invalid" ? -1 : 10 }];
    },
    prepareUpdateBatch() { prepared++; },
    journal: {
      capturePollingAppend(check) {
        const original = epoch;
        return lifecycle.capturePollingAppend(() => current && epoch === original && check());
      },
      appendBatch() { legacy++; throw new Error("unexpected synchronous bootstrap"); },
      getPollingSnapshot: store.read, getAcceptedThroughUpdateId: store.readPollingCursor,
      readLowCursorStop: store.readLowCursorStop, recordLowCursorStop: store.recordLowCursorStop,
      getEntryCount: () => store.read().entries.length, getBootstrapEntryCount: () => 0,
      signalWorker() { signals++; }, onSessionStart: lifecycle.onSessionStart,
    },
    recordRuntimeEvent(_category, _error, details) { if (details?.phase === "controller") failures++; },
    sleep: async () => { throw new Error("unexpected retry"); }, stopTypingLoop() {}, updateStatus() {},
  });
  try {
    await assembly.admission.start(TEST_CONTEXT);
    await state.pollingPromise;
    const stale = fault === "epoch" || fault === "webhook";
    assert.deepEqual(offsets, fault === "none" ? [-1, 11] : fault === "empty" ? [-1, undefined] : stale ? [] : [-1]);
    assert.deepEqual([legacy, prepared, signals], [0, 0, 0]);
    assert.deepEqual(phases, stale || fault === "invalid" ? [] : ["acquire", "release"]);
    assert.deepEqual(admission.read().leases, []);
    assert.equal(staged, ["none", "uncertain", "release"].includes(fault) ? 1 : 0);
    assert.equal(failures, stale || fault === "none" || fault === "empty" ? 0 : 1);
    if (fault === "corrupt") { assert.equal(fs.readFileSync(path, "utf8"), "{"); return; }
    const cold = peer.read();
    assert.equal(cold.acceptedThroughUpdateId, fault === "cursor" ? 5 : fault === "release" ? 11 : staged ? 10 : undefined);
    assert.deepEqual(cold.entries.map(entry => entry.updateId), fault === "pending" ? [4] : fault === "release" ? [11] : []);
    assert.equal(cold.pollingBatch, undefined);
  } finally { await assembly.admission.stop(); await lifecycle.onSessionShutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const fault of ["before", "after", "unavailable", "transport", "network", "healthy"] as const)
test(`Native initial sync never reissues or falls through on lost evidence (${fault})`, { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-initial-http-")), path = join(dir, "inbox.json");
  const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:test" });
  const peer = Journal.createTelegramUpdateJournalStore({ path, botIdentity });
  const { admission } = delayedWorkspaceAdmission(dir, () => {});
  const journal = Journal.createTelegramUpdateJournalStore({ path, botIdentity, workspaceAdmission: admission });
  let unavailable = false, attempts = 0, requests = 0, sleeps = 0, failures = 0;
  const issued: boolean[] = [];
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding() {
      if (unavailable) { unavailable = false; throw new Error("transient post-issue evidence loss"); }
      return { journal, runtimeKey: "initial", recoveryKey: "initial" };
    },
    createWorker: source => createTelegramUpdateWorkerRuntime({ journal: source, hasAuthority: () => false,
      executeUpdate: () => assert.fail("unexpected execution") }),
  });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => {
    requests++;
    if (fault === "after") peer.appendBatch([{ update_id: 4 }]);
    if (fault === "unavailable") unavailable = true;
    if (fault === "network") throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    if (fault === "transport") return new Response(JSON.stringify({ ok: false, error_code: 503, description: "fixture" }), { status: 503 });
    return new Response(JSON.stringify({ ok: true, result: [{ update_id: 10 }] }));
  };
  const restore = setTelegramApiHttpsFetchForTesting(globalThis.fetch);
  const client = createTelegramApiClient(() => "123:test");
  const directRuntime = createTelegramBridgeApiRuntime({ client: { ...client, call(method, body, options) {
    if (fault === "before") peer.appendBatch([{ update_id: 4 }]);
    return client.call(method, body, { ...options, async sleep() { sleeps++; } });
  } }, tempDir: dir, maxFileSizeBytes: 1, tempFileMaxAgeMs: 1, recordRuntimeEvent() {} });
  const api = createTelegramBusAwareApiRuntime({ directRuntime, ownsDirect: () => true,
    callFollowerApi: async () => assert.fail("unexpected forwarding") });
  const state = createTelegramPollingControllerState();
  const assembly = createTelegramDurablePollingRuntimeAssembly<{ update_id: number }, string>({
    state, getConfig: () => ({ botToken: "123:test" }), hasBotToken: () => true, deleteWebhook: async () => {},
    async getUpdates(body, signal, guard) {
      if (++attempts > 1) throw new DOMException("stop", "AbortError");
      assert.deepEqual(body, { offset: -1, limit: 1, timeout: 0 });
      try { return await api.getUpdates(body, signal, guard); }
      catch (error) { if (error instanceof TelegramApiAuthorityError) issued.push(error.requestIssued); throw error; }
    },
    journal: {
      capturePollingAppend: lifecycle.capturePollingAppend, appendBatch: () => assert.fail("unexpected sync publication"),
      getPollingSnapshot: journal.read, getAcceptedThroughUpdateId: journal.readPollingCursor,
      readLowCursorStop: journal.readLowCursorStop, recordLowCursorStop: journal.recordLowCursorStop,
      getEntryCount: () => journal.read().entries.length, getBootstrapEntryCount: () => 0,
      signalWorker: () => assert.fail("history must not wake worker"), onSessionStart: lifecycle.onSessionStart,
    },
    recordRuntimeEvent(_category, _error, details) { if (details?.phase === "controller") failures++; },
    sleep: async () => { sleeps++; }, stopTypingLoop() {}, updateStatus() {},
  });
  try {
    await assembly.admission.start(TEST_CONTEXT);
    await state.pollingPromise;
    assert.deepEqual(issued, fault === "before" ? [false] : fault === "after" || fault === "unavailable" ? [true] : []);
    assert.equal(requests, fault === "before" ? 0 : 1);
    assert.equal(attempts, fault === "healthy" ? 2 : 1);
    assert.equal(sleeps, 0);
    assert.equal(failures, fault === "healthy" ? 0 : 1);
    assert.equal(peer.readPollingCursor(), fault === "healthy" ? 10 : undefined);
    assert.deepEqual(peer.read().entries.map(entry => entry.updateId), fault === "before" || fault === "after" ? [4] : []);
    assert.deepEqual(admission.read().leases, []);
  } finally {
    restore(); globalThis.fetch = previous;
    await assembly.admission.stop(); await lifecycle.onSessionShutdown(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const fault of ["none", "clearance", "revision", "packet", "authority", "release", "lost", "binding", "payload"] as const)
test(`Disjoint cutover revalidates the original packet after State wait (${fault})`, { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-disjoint-")), path = join(dir, "inbox.json");
  const botIdentity = Journal.createTelegramUpdateJournalBotIdentity({ botToken: "123:test" });
  const peer = Journal.createTelegramUpdateJournalStore({ path, botIdentity });
  const previous = [{ updateId: 100, sourceSha256: "a".repeat(64) }];
  peer.appendBatch([], 100, undefined, previous);
  const wire = [{ update_id: 7, text: "original" }, { update_id: 8, text: "filtered" }];
  const events: string[] = [], offsets: unknown[] = [], state = createTelegramPollingControllerState();
  let current = true, clear = true, staged = 0, retries = 0, stops = 0;
  const { admission } = delayedWorkspaceAdmission(dir, phase => {
    events.push(phase);
    if (phase === "acquire") {
      wire[0]!.text = "changed";
      if (fault === "clearance") clear = false;
      if (fault === "authority") current = false;
      if (fault === "revision") peer.appendBatch([], 101, undefined, [{ updateId: 101, sourceSha256: "b".repeat(64) }]);
      if (fault === "packet") {
        const file = JSON.parse(fs.readFileSync(path, "utf8"));
        file.pollingBatch[0].sourceSha256 = "c".repeat(64);
        fs.writeFileSync(path, JSON.stringify(file));
      }
    } else if (fault === "release") current = false;
  });
  const store = Journal.createTelegramUpdateJournalStore({ path, botIdentity, workspaceAdmission: admission,
    onPublicationBoundary(stage) {
      if (stage !== "after-write-before-rename") return;
      staged++;
      queueMicrotask(() => events.push(`reader:${peer.readPollingCursor()}`));
    },
    withSourceSerialization(run) {
      const result = run();
      if (staged && fault === "lost") throw new Error("lost cutover ACK");
      return result;
    } });
  const lifecycle = createTelegramUpdateAdmissionLifecycleRuntime<string>({
    resolveBinding: () => ({ journal: store, runtimeKey: "active", recoveryKey: "binding" }),
    createWorker: journal => createTelegramUpdateWorkerRuntime({ journal, hasAuthority: () => false,
      executeUpdate: () => assert.fail("unexpected execution") }),
  });
  const assembly = createTelegramDurablePollingRuntimeAssembly<typeof wire[number], string>({
    state, getConfig: () => ({ botToken: "123:test" }), hasBotToken: () => true, deleteWebhook: async () => {},
    captureProbeScope: () => ({ runtimeKey: "active", recoveryKey: fault === "binding" ? "foreign" : "binding",
      current: () => current, clearanceRevision() {
        assert.equal(withTelegramRuntimeStateTransaction(join(dir, "admission-state.json"), () => true, { attempts: 1 }), true,
          "Clearance observation runs outside the State admission phase");
        return clear ? peer.read().revision ?? 0 : undefined;
      } }),
    async getUpdates(request) {
      offsets.push(request.offset);
      if (offsets.length > 1) throw new DOMException("stop", "AbortError");
      return wire;
    },
    filterEphemeralUpdates: batch => fault === "payload" ? [{ ...batch[0]!, text: "substituted" }] : batch.slice(0, 1),
    prepareUpdateBatch: batch => events.push(`prepare:${batch.map(update => update.text).join()}`),
    journal: {
      capturePollingAppend: lifecycle.capturePollingAppend, appendBatch: () => assert.fail("unexpected synchronous cutover"),
      getPollingSnapshot: store.read, getAcceptedThroughUpdateId: store.readPollingCursor,
      readLowCursorStop: store.readLowCursorStop, recordLowCursorStop(input) { stops++; return store.recordLowCursorStop(input); },
      getEntryCount: () => 0, getBootstrapEntryCount: () => 0, signalWorker: () => events.push("signal"),
      onSessionStart: lifecycle.onSessionStart,
    },
    sleep: async () => { retries++; throw new Error("unexpected retry"); }, stopTypingLoop() {}, updateStatus() {},
  });
  try {
    await assembly.admission.start(TEST_CONTEXT);
    await state.pollingPromise;
    const committed = fault === "none" || fault === "lost" || fault === "release";
    assert.deepEqual(offsets, fault === "none" ? [undefined, 9] : [undefined]);
    assert.deepEqual([stops, retries, staged], [0, 0, Number(committed)]);
    assert.deepEqual(events, fault === "binding" || fault === "payload" ? [] : ["acquire", ...(committed && fault !== "lost" ? ["prepare:original"] : []),
      ...(committed ? ["reader:8"] : []), "release", ...(fault === "none" ? ["signal"] : [])]);
    assert.deepEqual(admission.read().leases, []);
    const cold = peer.read();
    assert.equal(cold.acceptedThroughUpdateId, committed ? 8 : fault === "revision" ? 101 : 100);
    assert.deepEqual(cold.entries.map(entry => entry.update.text), committed ? ["original"] : []);
    if (committed) assert.deepEqual(cold.pollingBatch?.map(entry => entry.updateId), [7, 8]);
    if (fault === "packet") assert.equal(cold.pollingBatch?.[0]?.sourceSha256, "c".repeat(64));
  } finally { await assembly.admission.stop(); await lifecycle.onSessionShutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Disjoint probe uses the durable filter, cutover CAS, preparation and worker in order", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pt-classic-probe-"));
  const path = join(dir, "journal.json");
  const open = () => Journal.createTelegramUpdateJournalStore({ path,
    botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture", botId: 99 }),
    withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => join(dir, "journal.mutex.sqlite")),
  });
  const store = open();
  const events: string[] = [];
  const done = Promise.withResolvers<void>();
  const assembly = createTelegramDurablePollingRuntimeAssembly<{ update_id: number }, object>({
    state: createTelegramPollingControllerState(),
    getConfig: () => ({ botToken: "fixture" }), hasBotToken: () => true,
    deleteWebhook: async () => {},
    captureProbeScope: () => ({ runtimeKey: "active", recoveryKey: "binding", current: () => true,
      clearanceRevision: () => store.read().revision ?? 0 }),
    getUpdates: async request => {
      events.push(`request:${request.offset}`);
      if (events.length === 1) return [{ update_id: 7 }, { update_id: 8 }];
      done.resolve();
      throw new DOMException("stop", "AbortError");
    },
    filterEphemeralUpdates: batch => batch.slice(0, 1),
    prepareUpdateBatch: batch => events.push(`prepare:${batch[0]!.update_id}`),
    journal: {
      getPollingSnapshot: store.read,
      appendBatch(batch, cursor, evidence, cutover) {
        const result = store.appendBatch(batch, cursor, cutover?.current, evidence, cutover);
        events.push(`commit:${open().read().acceptedThroughUpdateId}`);
        return result;
      },
      getAcceptedThroughUpdateId: () => store.read().acceptedThroughUpdateId,
      readLowCursorStop: store.readLowCursorStop, recordLowCursorStop: store.recordLowCursorStop,
      getEntryCount: () => store.read().entries.length, getBootstrapEntryCount: () => 0,
      signalWorker: () => events.push("signal"), onSessionStart: async () => {},
    },
    sleep: async () => { done.resolve(); }, stopTypingLoop: () => {}, updateStatus: () => {},
  });
  try {
    store.appendBatch([], 100, undefined, [{ updateId: 100, sourceSha256: "a".repeat(64) }]);
    await assembly.admission.start({});
    await done.promise;
    assert.deepEqual(events, ["request:undefined", "commit:8", "prepare:7", "signal", "request:9"]);
    assert.deepEqual(open().read().pollingBatch?.map(item => item.updateId), [7, 8]);
    assert.deepEqual(open().read().entries.map(entry => entry.updateId), [7]);
  } finally {
    await assembly.admission.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Restart refuses a matching ID with different content before admitting a new suffix", async () => {
  const h = firstObservationHarness();
  h.deps.onFirstUpdateBatch = undefined;
  h.deps.getPollingSnapshot = () => ({ acceptedThroughUpdateId: 1, pollingBatch: [{ updateId: 1, sourceSha256: "a".repeat(64) }] });
  h.deps.captureProbeScope = () => ({ runtimeKey: "active", recoveryKey: "binding", current: () => true });
  h.deps.admitDisjointProbe = () => assert.fail("overlap cannot authorize a cutover");
  const offsets: unknown[] = [];
  h.deps.getUpdates = async request => {
    offsets.push(request.offset);
    return [{ update_id: 1, message: { text: "conflict" } }, ...h.raw];
  };
  h.deps.recordLowCursorStop = ({ savedCursor, first, last, count }) => ({ savedCursor, first, last, count });
  await assert.rejects(h.run(), TelegramPollingBatchCursorRegressionError);
  assert.deepEqual(offsets, [undefined]);
  assert.deepEqual(h.events.filter(event => ["append", "signal", "retry"].includes(event)), []);
});

test("An empty ACK retires the wire offset until a new durable batch", async () => {
  const h = firstObservationHarness();
  h.deps.onFirstUpdateBatch = undefined;
  let cursor = 1;
  const offsets: unknown[] = [];
  h.deps.getAcceptedThroughUpdateId = () => cursor;
  h.deps.getUpdates = async request => {
    offsets.push(request.offset);
    if (offsets.length <= 2) return [];
    if (offsets.length === 3) return h.raw;
    throw new DOMException("stop", "AbortError");
  };
  h.deps.appendUpdateBatch = (_, id) => { cursor = id!; };
  h.deps.signalUpdateWorker = () => h.events.push("signal");
  await h.run();
  assert.deepEqual(offsets, [2, undefined, undefined, 3]);
  assert.deepEqual(h.events.filter(event => event === "signal"), ["signal"]);
  assert.deepEqual(h.errors, []);
});

test("Poll loop bootstraps once and journals each response batch", async () => {
  const lifecycle: string[] = [];
  const config: { botToken: string; lastUpdateId?: number } = {
    botToken: "123:abc",
  };
  let getUpdatesCalls = 0;
  let acceptedThroughUpdateId: number | undefined;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      getUpdatesCalls += 1;
      if (getUpdatesCalls === 1) return [{ update_id: 5 }];
      if (getUpdatesCalls === 2) return [{ update_id: 6 }, { update_id: 7 }];
      throw new DOMException("stop", "AbortError");
    },
    appendUpdateBatch: (updates, cursor) => {
      lifecycle.push(
        `append:${updates.map((update) => update.update_id).join(",")}:${cursor}`,
      );
      acceptedThroughUpdateId = cursor;
    },
    getAcceptedThroughUpdateId: () => acceptedThroughUpdateId,
    getJournalEntryCount: () => 0,
    signalUpdateWorker: () => lifecycle.push("signal"),

    onErrorStatus: () => {},
    onStatusReset: () => {},
    sleep: async () => {},
  });
  assert.equal(config.lastUpdateId, undefined);
  assert.equal(acceptedThroughUpdateId, 7);
  assert.deepEqual(lifecycle, [
    "append::5",
    "append:6,7:7",
    "signal",
  ]);
});

test("Polling retry sleep resolves immediately when aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await sleepTelegramPollingRetry(3000, controller.signal);
});

test("Poll loop stops without status reset when aborted during retry sleep", async () => {
  const config = { botToken: "123:abc", lastUpdateId: 1 };
  const controller = new AbortController();
  const statusMessages: string[] = [];
  let calls = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: controller.signal,
    config,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls += 1;
      throw new Error("network down");
    },
    ...NOOP_JOURNAL_ADMISSION,
    onErrorStatus: (message) => {
      statusMessages.push(`error:${message}`);
    },
    onStatusReset: () => {
      statusMessages.push("unexpected:reset");
    },
    sleep: async (_ms, signal) => {
      assert.equal(signal, controller.signal);
      controller.abort();
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(statusMessages, ["error:network down"]);
});

test("Poll loop suppresses getUpdates conflicts while another long poll drains", async () => {
  const config = { botToken: "123:abc", lastUpdateId: 1 };
  const statusMessages: string[] = [];
  const runtimeEvents: string[] = [];
  let calls = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config,
    ...NOOP_JOURNAL_ADMISSION,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls += 1;
      if (calls <= 4) {
        throw new Error(
          "Telegram API getUpdates failed: HTTP 409: Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
        );
      }
      throw new DOMException("stop", "AbortError");
    },
    onErrorStatus: (message) => {
      statusMessages.push(`error:${message}`);
    },
    onStatusReset: () => {
      statusMessages.push("reset");
    },
    sleep: async (ms) => {
      statusMessages.push(`sleep:${ms}`);
    },
    recordRuntimeEvent: (category, error, details) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeEvents.push(`${category}:${message}:${details?.phase}`);
    },
  });
  assert.equal(
    isTelegramGetUpdatesConflictError(
      new Error("HTTP 409: Conflict: terminated by other getUpdates request"),
    ),
    true,
  );
  assert.deepEqual(statusMessages, [
    "sleep:1000",
    "sleep:1000",
    "sleep:3000",
    "sleep:3000",
  ]);
  assert.equal(runtimeEvents.length, 0);
});

test("Poll loop bounds consecutive conflicts, including bootstrap, and resets on other outcomes", async () => {
  const limit = TELEGRAM_GET_UPDATES_CONFLICT_STOP_LIMIT;
  for (const cursor of [undefined, 1]) {
    for (const reset of [undefined, "success", "network"] as const) {
      const outcomes = [
        ...(reset ? [...Array(limit - 1).fill("conflict"), reset] : []),
        ...Array(limit).fill("conflict"),
      ];
      let calls = 0;
      let sleeps = 0;
      await assert.rejects(runTelegramPollLoop({
        ctx: TEST_CONTEXT, signal: new AbortController().signal,
        config: { botToken: "test-token" }, ...NOOP_JOURNAL_ADMISSION,
        getAcceptedThroughUpdateId: () => cursor,
        deleteWebhook: async () => {},
        getUpdates: async () => {
          const outcome = outcomes[calls++];
          if (outcome === "success") return [];
          if (outcome === "network") throw new Error("network down");
          if (!outcome) throw new DOMException("Test safety bound", "AbortError");
          throw new Error("HTTP 409: Conflict: terminated by other getUpdates request");
        },
        onErrorStatus: () => {}, onStatusReset: () => {},
        sleep: async () => { sleeps++; },
      }), (error: unknown) => error instanceof TelegramPersistentGetUpdatesConflictError && error.count === limit);
      assert.equal(calls, outcomes.length, `${cursor}/${reset}`);
      assert.equal(sleeps, (limit - 1) * (reset ? 2 : 1) + (reset === "network" ? 1 : 0));
    }
  }
});

test("Persistent conflict detaches the poller before awaited outer teardown", async () => {
  const state = createTelegramPollingControllerState();
  let notifications = 0;
  let typingStops = 0;
  const controller = createTelegramPollingController({
    state, hasBotToken: () => true, updateStatus: () => {},
    stopTypingLoop: () => { typingStops++; },
    runPollLoop: async () => { throw new TelegramPersistentGetUpdatesConflictError(10); },
    async onPersistentConflict(ctx, count): Promise<void> {
      assert.equal(ctx, TEST_CONTEXT);
      assert.equal(count, 10);
      assert.equal(state.pollingPromise, undefined);
      await controller.stop();
      notifications++;
    },
  });
  controller.start(TEST_CONTEXT);
  await state.pollingPromise;
  assert.equal(notifications, 1);
  assert.equal(typingStops, 1);
  assert.equal(state.stopReason, "persistent-conflict");
  assert.equal(state.phase, "stopped");
});

test("Rejected stale admission leaves the current pending startup intact", async () => {
  for (const boundary of ["prepare", "worker"] as const) {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pause = async () => { entered(); await pending; };
    const starts: string[] = [];
    const runtime = createTelegramPollingAdmissionRuntime({
      canStart: (ctx) => ctx === "current",
      prepareStart: () => boundary === "prepare" ? pause() : undefined,
      worker: { onSessionStart: async () => { if (boundary === "worker") await pause(); } },
      polling: {
        isActive: () => starts.length > 0,
        start: (ctx: string) => { starts.push(ctx); }, stop: async () => {},
      },
    });
    const current = runtime.start("current");
    await started;
    await runtime.start("obsolete");
    release();
    await current;
    assert.deepEqual(starts, ["current"], boundary);
  }
});

test("Admission startup cannot resurrect a stopped or unauthorized poller after an await", async () => {
  for (const boundary of ["prepare", "worker"] as const) {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let starts = 0;
    let allowed = true;
    const runtime = createTelegramPollingAdmissionRuntime({
      canStart: () => allowed,
      prepareStart: () => boundary === "prepare" ? pending : undefined,
      worker: { onSessionStart: async () => { if (boundary === "worker") await pending; } },
      polling: { isActive: () => false, start: () => { starts++; }, stop: async () => {} },
    });
    const start = runtime.start(TEST_CONTEXT);
    await Promise.resolve();
    await runtime.stop();
    release();
    await start;
    assert.equal(starts, 0);
    allowed = false;
    await runtime.start(TEST_CONTEXT);
    assert.equal(starts, 0);
    allowed = true;
    await runtime.start(TEST_CONTEXT);
    assert.equal(starts, 1);
  }
});

test("Poll loop reports retryable errors and sleeps before retrying", async () => {
  const config = { botToken: "123:abc", lastUpdateId: 1 };
  const statusMessages: string[] = [];
  const runtimeEvents: string[] = [];
  let calls = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config,
    ...NOOP_JOURNAL_ADMISSION,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("network down");
      }
      throw new DOMException("stop", "AbortError");
    },
    onErrorStatus: (message) => {
      statusMessages.push(`error:${message}`);
    },
    onStatusReset: () => {
      statusMessages.push("reset");
    },
    sleep: async (ms) => {
      statusMessages.push(`sleep:${ms}`);
    },
    recordRuntimeEvent: (category, error, details) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeEvents.push(`${category}:${message}:${details?.phase}`);
    },
  });
  assert.deepEqual(statusMessages, [
    "error:network down",
    "sleep:1000",
    "reset",
  ]);
  assert.deepEqual(runtimeEvents, ["polling:network down:loop"]);
});

test("Poll loop caps retry delay but recovers after a prolonged outage without reconnect", async () => {
  const sleeps: number[] = [];
  const responses: number[] = [];
  let calls = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config: { botToken: "123:abc" },
    ...NOOP_JOURNAL_ADMISSION,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls++;
      if (calls <= 12) throw new Error("network down");
      if (calls === 13) return [];
      throw new DOMException("stop", "AbortError");
    },
    onErrorStatus: () => {},
    onStatusReset: () => {},
    onSuccessfulResponse: (count) => { responses.push(count); },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(calls, 14);
  assert.deepEqual(sleeps, [1_000, 2_000, 4_000, 8_000, 16_000, ...Array(7).fill(30_000)]);
  assert.deepEqual(responses, [0], "The existing poller must recover without a new start");
});

test("Poll loop resets backoff after successful durable admission", async () => {
  const config = { botToken: "123:abc", lastUpdateId: 1 };
  const sleeps: number[] = [];
  let calls = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config,
    ...NOOP_JOURNAL_ADMISSION,
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls += 1;
      if (calls === 1 || calls === 3) throw new Error("network down");
      if (calls === 2) return [];
      throw new DOMException("stop", "AbortError");
    },
    onErrorStatus: () => {},
    onStatusReset: () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.deepEqual(sleeps, [1_000, 1_000]);
});

test("Polling retry delay saturates and never becomes non-finite", () => {
  assert.equal(getTelegramPollingRetryDelayMs(1), 1_000);
  assert.equal(getTelegramPollingRetryDelayMs(5), 16_000);
  assert.equal(getTelegramPollingRetryDelayMs(6), 30_000);
  assert.equal(getTelegramPollingRetryDelayMs(1_000), 30_000);
});

test("Successful HTTP responses do not reset backoff while durable admission fails", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  let admissions = 0;
  await runTelegramPollLoop({
    ctx: TEST_CONTEXT,
    signal: new AbortController().signal,
    config: { botToken: "123:abc" },
    ...NOOP_JOURNAL_ADMISSION,
    appendUpdateBatch: () => {
      admissions++;
      if (admissions <= 2) throw new Error("journal unavailable");
    },
    deleteWebhook: async () => {},
    getUpdates: async () => {
      calls++;
      if (calls === 5) throw new DOMException("stop", "AbortError");
      return [{ update_id: calls + 1 }];
    },
    onErrorStatus: () => {},
    onStatusReset: () => {},
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(admissions, 4);
  assert.deepEqual(sleeps, [1_000, 2_000]);
});
