/** Independent recipient process with its own transport isolate. Zones: telegram IPC tests. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { getTelegramBusFollowerSocketPath } from "../../lib/bus.ts";
import { createTelegramBusFollowerDurableAdmissionRuntime, createTelegramBusForwardedUpdateReceiverRuntime } from "../../lib/bus-follower.ts";
import { createTelegramJournalSourceSerialization, createTelegramUpdateJournalBotIdentity,
  TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION } from "../../lib/journal.ts";
import { createTelegramLockRuntime, withTelegramRuntimeStateTransaction, type TelegramLockEntry } from "../../lib/locks.ts";
import { selectTelegramSharedHostRoute, type TelegramUpdateFlow } from "../../lib/updates.ts";
import type { TelegramProfileAccessConfig } from "../../lib/config.ts";
import { getTelegramProcessBirthIdentity } from "../../lib/process-identity.ts";
import { buildTelegramAgentStartPlan, createTelegramQueueAdmissionReceipt, createTelegramQueueDispatchRuntime,
  createTelegramQueueStore, enqueueTelegramPromptTurnRuntime, type TelegramQueueItem } from "../../lib/queue.ts";

const [boot] = await once(process, "message");
const { registeredOwner, statePath, recipient, binding, lastId, groupAccess } = boot as {
  registeredOwner: Required<Pick<TelegramLockEntry, "runtimeGeneration" | "pid" | "journalPath">> & TelegramLockEntry;
  statePath: string; recipient: string; binding: string; lastId: number; groupAccess?: TelegramProfileAccessConfig;
};
assert.equal(registeredOwner.pid, process.pid);
const dir = dirname(dirname(statePath));
const incumbent = recipient === "old-pi";
const promptId = incumbent ? 5 : lastId;
const prompt = groupAccess ? "@my_bot hello" : `prompt ${promptId}`;
const processBirthId = getTelegramProcessBirthIdentity(process.pid, registeredOwner.runtimeGeneration);
const executed: number[] = [], dropped: number[] = [], handlers: Promise<boolean>[] = [];
const release = Promise.withResolvers<void>();
process.once("disconnect", release.resolve);
let released = false;
process.once("message", command => { assert.equal(command, "release"); released = true; release.resolve(); });
const socketPath = getTelegramBusFollowerSocketPath(recipient, dir);
const secret = `classic-${recipient}`;
const lock = createTelegramLockRuntime({ statePath, key: () => "default", instanceId: recipient });
const current = lock.captureFollowerRegistrationScope(registeredOwner);
const getOwner = () => ({ instanceId: recipient, processId: process.pid, processBirthId,
  sessionGeneration: registeredOwner.runtimeGeneration });
const store = createTelegramQueueStore<string>();
const submitted: string[] = [];
let pending = false;
let settle: ((item: TelegramQueueItem<string>, operation: "verify" | "complete") => boolean) | undefined;
const dispatch = createTelegramQueueDispatchRuntime<string>({ ...store,
  isCompactionInProgress: () => false, hasActiveTurn: () => false, hasDispatchPending: () => pending,
  isIdle: () => !incumbent || released, hasPendingMessages: () => false,
  updateStatus() {}, sendTextReply: async () => assert.fail("Unexpected reply"),
  isQueueItemAdmissionReady: item => settle?.(item, "verify") === true,
  commitPromptDispatch: item => settle?.(item, "complete") === true,
  onPromptDispatchStart() { pending = true; }, onPromptDispatchFailure(_ctx, message) { assert.fail(message); },
  sendUserMessage(content) {
    assert.equal(content[0]?.type, "text");
    submitted.push(content[0].text);
  },
});
const receiver = createTelegramBusForwardedUpdateReceiverRuntime({ socketPath, instanceId: recipient,
  getAuthSecret: () => secret, getContext: () => recipient, getSessionId: () => binding,
  getRegistrationGeneration: () => groupAccess ? "host-registration" : recipient, getRecipientBindingKey: () => binding,
  getConfirmedRecipientTarget: () => ({ chatId: 7 }), captureAppendAuthority: () => current,
  durableAdmission: createTelegramBusFollowerDurableAdmissionRuntime<string>({
    source: { registeredOwner, lock, stateTransaction: withTelegramRuntimeStateTransaction,
      journal: { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture" }),
        withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dirname(statePath), "journals.mutex.sqlite")),
        withWriterAdmission(operation) { return operation(); } } }, getOwner,
    signalWorker(_ctx, wake) {
      const task = wake(async ([update], sources, settlement) => {
        const id = update!.update_id;
        if (groupAccess) {
          const route = selectTelegramSharedHostRoute(update as TelegramUpdateFlow, 7, groupAccess,
            { botId: 99, botUsername: "my_bot" });
          assert.equal(route?.surface, "group");
          assert.deepEqual(route.target, { chatId: -1001 });
        }
        executed.push(id);
        if (id === 6) await release.promise;
        const common = { owner: getOwner(), recipientBindingKey: binding };
        if (id === 6) {
          assert.equal(settlement.completeInput({ ...common, ...sources[0]!,
            executionUpdate: sources[0]!.expectedClaim.executionUpdate }).kind, "completed");
          return;
        }
        const message = update!.message as { text: string; message_id: number; chat: { id: number } };
        const receipt = createTelegramQueueAdmissionReceipt({ scope: settlement.journalBindingKey,
          queueKind: "prompt", sourceUpdateIds: [id] })!;
        await enqueueTelegramPromptTurnRuntime([message], { ...store, hasPendingDispatch: () => pending,
          getFoldQueuedPromptsIntoHistory: () => false, setFoldQueuedPromptsIntoHistory() {}, updateStatus() {},
          async prepareTurn([input]) {
            return () => ({ kind: "prompt", chatId: input!.chat.id, replyToMessageId: input!.message_id,
              sourceMessageIds: [input!.message_id], queueOrder: 1, queueLane: "default", laneOrder: 1,
              queuedAttachments: [], content: [{ type: "text", text: input!.text }], historyText: input!.text,
              statusSummary: input!.text, admissionReceipts: [receipt] });
          },
          onQueued(turn) {
            assert.equal(store.getQueuedItems()[0], turn);
            const claim = settlement.queueInputGroup({ ...common, sources, sourceUpdateIds: receipt.sourceUpdateIds,
              queueKind: receipt.queueKind, receiptId: receipt.receiptId, nowMs: Date.now() });
            assert.equal(claim.kind, "queued");
            settle = (item, operation) => {
              const [actual] = item.admissionReceipts ?? [];
              if (!actual?.journalBindingKey || item.admissionReceipts?.length !== 1) return false;
              const { journalBindingKey, ...fields } = actual;
              const result = settlement.settleQueuedInput({ operation, journalBindingKey,
                receipt: { ...fields, queueOwner: claim.queueOwner }, isCurrent: () => true });
              return operation === "verify" ? result.kind === "ready" : result.kind === "completed";
            };
          },
          dispatchNextQueuedTelegramTurn: () => dispatch.dispatchNext(recipient),
        });
      });
      handlers.push(task);
      void task.catch(() => {}); // Joined after the parent releases the held handler.
    },
  }),
  shouldDropResponse(request, response) {
    if (!incumbent || request.kind !== "leader.forwardMessage" ||
        response.kind !== "bus.ack" || !response.ok) return false;
    dropped.push(request.delivery.sourceUpdateId);
    return true;
  },
});
try {
  await receiver.start();
  const worker = new Worker(new URL("./forwarding-worker.ts", import.meta.url), {
    execArgv: ["--experimental-strip-types"], workerData: { statePath, owner: registeredOwner, socketPath, secret, recipient, binding, lastId, groupAccess, processBirthId },
  });
  const threadId = worker.threadId;
  let report: unknown, failure: unknown;
  worker.on("message", value => { report = value; });
  worker.on("error", error => { failure = error; });
  const code = await new Promise<number>(resolve => worker.once("exit", resolve));
  if (failure) throw failure;
  assert.equal(code, 0);
  assert.deepEqual(report, { threadId, outcomes: incumbent
    ? [[5, "transport-failed"], [6, "transport-failed"]]
    : groupAccess ? [[lastId, "transport-failed"], [lastId, "accepted"]] : [[lastId, "accepted"]] });
  assert.deepEqual(submitted, incumbent ? [] : [prompt]);
  process.send!({ pid: process.pid, executed, dropped, submitted });
  await release.promise;
  assert.ok(released);
  assert.equal(current(), !incumbent);
  await Promise.all(handlers);
  dispatch.dispatchNext(recipient);
  dispatch.dispatchNext(recipient);
  const start = buildTelegramAgentStartPlan({ queuedItems: store.getQueuedItems(), hasPendingDispatch: pending, hasActiveTurn: false });
  assert.deepEqual(start.activeTurn?.sourceMessageIds, [promptId]);
  assert.equal(settle!(start.activeTurn!, "complete"), false, "A spent queue receipt cannot be committed twice");
  store.setQueuedItems(start.remainingItems);
  pending = false;
  dispatch.dispatchNext(recipient);
  assert.deepEqual(submitted, [prompt]);
} finally {
  release.resolve();
  if (process.connected) process.disconnect?.();
  try { await receiver.stop(); } finally {
    assert.ok((await Promise.all(handlers)).every(Boolean));
  }
}
