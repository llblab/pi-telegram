/** Standalone elected polling source for IPC and readiness tests. Zones: telegram, test infrastructure */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { getTelegramBusSocketPath } from "../../lib/bus.ts";
import { createTelegramUnifiedInputRuntime } from "../../lib/bus-follower.ts";
import * as Journal from "../../lib/journal.ts";
import { createTelegramLockRuntime, withTelegramRuntimeStateTransaction } from "../../lib/locks.ts";
import { createTelegramUpdateAdmissionLifecycleRuntime, type TelegramUpdateAdmissionLifecycleJournalBinding, type TelegramUpdateAdmissionLifecycleRuntime, type TelegramUpdateAdmissionLifecycleRuntimeDeps,
  type TelegramUpdateWorkerRuntime } from "../../lib/updates.ts";
import { pollingDigest } from "../../lib/polling.ts";
import { getTelegramProcessBirthIdentity } from "../../lib/process-identity.ts";

// Historical stores lack input provenance. Model the ordinary recipient projection
// independently of the unfiltered source used for exact handoff acceptance.
export function ordinaryRecipientView(journal: Journal.TelegramUpdateJournalStore) {
  return { ...journal, read() {
    const snapshot = journal.read();
    return { ...snapshot, entries: snapshot.entries.filter(row => !row.queueOwner?.handoffId) };
  } };
}

// Isolated command and coordinator suites exercise older multi-input carriers.
// Seed their synthetic rows only after the native command owner has allowed preparation.
// These stores model neither Worker publication nor its shared-custody proof.
type HistoricalSeed = Pick<Journal.TelegramUpdateJournalStore, "appendBatch">;

export function historicalSelection<T>(worker: TelegramUpdateWorkerRuntime<T>, journal: HistoricalSeed) {
  const prepare: NonNullable<TelegramUpdateAdmissionLifecycleRuntime<T>["prepareLiveInput"]> = (ctx, ids, current, updates) => {
    if (!updates) return;
    const held = worker.prepareLiveInput!(ctx, ids, current, updates);
    if (!held) return;
    let seeded = false;
    return { ...held, confirmSaved() {
      if (!seeded && held.isCurrent()) {
        seeded = true;
        journal.appendBatch(updates, undefined, current);
      }
      return held.confirmSaved();
    } };
  };
  return prepare;
}

export function historicalLiveLifecycle<T>(ctx: T, deps: Omit<TelegramUpdateAdmissionLifecycleRuntimeDeps<T>, "resolveBinding"> & {
  resolveBinding(): TelegramUpdateAdmissionLifecycleJournalBinding & { journal: HistoricalSeed };
}) {
  let worker: TelegramUpdateWorkerRuntime<T>;
  return createTelegramUpdateAdmissionLifecycleRuntime<T>({ ...deps,
    createWorker(journal, binding) { return worker = deps.createWorker(journal, binding); },
    resolveBinding() {
      const binding = deps.resolveBinding();
      return binding && { ...binding, prepareSelectedInput(updates, current) {
        return historicalSelection(worker, binding.journal)(ctx, updates.map(row => row.update_id), current, updates);
      } };
    },
  });
}

export function forwardingSource<T>(root: string, instanceId: string, bindingKey: string, signal: () => void,
  generation = () => 1) {
  const source = unregisteredForwardingSource<T>(root, instanceId, bindingKey, signal, generation);
  source.prepare();
  return { ...source, binding: source.input.resolveBinding()! };
}

export function unregisteredForwardingSource<T>(root: string, instanceId: string, bindingKey: string, signal: () => void,
  generation = () => 1, stateTransaction = withTelegramRuntimeStateTransaction) {
  const dir = mkdtempSync(join(realpathSync(root), "polling-"));
  mkdirSync(join(dir, "runtime"));
  const path = join(dir, "inbox.json"), statePath = join(dir, "runtime", "state.json");
  const leader = createTelegramLockRuntime({ statePath, stateTransaction, key: "default", instanceId: "worker", runtimeGeneration: 1,
    createJournalPath: () => path, busSecret: "synthetic", busSocketPath: getTelegramBusSocketPath(dir) });
  const acquired = leader.acquire({ cwd: "/leader" });
  assert.ok(acquired.ok);
  const owner = acquired.lock;
  const lock = createTelegramLockRuntime({ statePath, key: "default", instanceId });
  const current = lock.captureFollowerRegistrationScope(owner);
  const identity = { instanceId, processId: process.pid, processBirthId: getTelegramProcessBirthIdentity(process.pid, instanceId) };
  const getOwner = () => ({ ...identity, sessionGeneration: generation() });
  const getJournal = () => ({ version: Journal.TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }), queueRuntimeIdentity: identity,
    withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() => Journal.getTelegramJournalSourceMutexPath(join(dir, "runtime"))),
    withWriterAdmission<R>(operation: () => R) { return operation(); } } as const);
  const polling = withTelegramRuntimeStateTransaction(statePath, () => Journal.prepareTelegramUnifiedPollingSource({
    ...getJournal(), path, sourceAccess: Journal.telegramJournalSourceAccess(path),
  }, current));
  const input = createTelegramUnifiedInputRuntime<T>({ lock, getOwner, signal, getJournal, stateTransaction: withTelegramRuntimeStateTransaction });
  const prepare = () => input.prepare(owner, bindingKey);
  const proof = (id: number) => {
    const row = polling.readSnapshot().entries.find(entry => entry.updateId === id);
    assert.ok(row, `Missing polling source ${id}`);
    return { ...Journal.createTelegramUpdateJournalEntryDigest(row), journalBindingKey: polling.journalBindingKey };
  };
  function publish(updates: readonly Journal.TelegramJournaledUpdate[]) {
    const expectedCursor = polling.readSnapshot().acceptedThroughUpdateId;
    withTelegramRuntimeStateTransaction(statePath, () => polling.appendPollingBatch({ updates, expectedCursor,
      cursor: updates.at(-1)!.update_id, evidence: updates.map(pollingDigest), isCurrent: current,
      withPairingAdmission: commit => commit(false) }));
    return updates.map(row => proof(row.update_id));
  }
  function stageReady(updates: readonly Journal.TelegramJournaledUpdate[]) {
    const sources = publish(updates);
    const result = withTelegramRuntimeStateTransaction(statePath, () => polling.acquireForwarded({
      sources, updates, owner: getOwner(), recipientBindingKey: bindingKey, nowMs: Date.now(), isCurrent: current,
    }));
    assert.equal(result.kind, "acquired");
  }
  function select(id: number, arm = true, text = "move") {
    const update = { update_id: id, message: { message_id: id, chat: { id: 7, type: "private" },
      from: { id: 7, is_bot: false }, text } };
    publish([update]);
    if (!arm) return update;
    armChoice(id, { chatId: 7, threadId: 42, messageId: 8, allStartCopyId: 7 }, Date.now())();
    return update;
  }
  function armChoice(id: number, chooser: Journal.TelegramUpdateJournalRoutingChooser, publishedAtMs: number) {
    const scope = { journalBindingKey: polling.journalBindingKey, operatorUserId: 7, isCurrent: current };
    const entries = withTelegramRuntimeStateTransaction(statePath, () => polling.routingInputs.arm({
      ...scope, entries: polling.readSnapshot().entries.filter(row => row.updateId === id), publishedAtMs, chooser,
    }));
    return (authorized?: () => boolean) => withTelegramRuntimeStateTransaction(statePath, () => polling.routingInputs.select({
      ...scope, entries, isCurrent: () => current() && (!authorized || authorized()),
    }));
  }
  return { select, armChoice, statePath, leader, owner, stageReady, input, prepare, getOwner, publish, proof, read: polling.readSnapshot };
}
