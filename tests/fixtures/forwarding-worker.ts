/** One isolated transport drain incarnation. Zones: telegram IPC tests, durable admission. */
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { dirname, join } from "node:path";
import { parentPort, threadId, workerData } from "node:worker_threads";
import { getTelegramProcessBirthIdentity } from "../../lib/process-identity.ts";
import { createTelegramBusFollowerRegistry, createTelegramBusProtocolIdentity, TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
  createTelegramBusForeignOwnedUpdateForwarder } from "../../lib/bus.ts";
import { createTelegramLockRuntime, withTelegramRuntimeStateTransaction, type TelegramLockEntry } from "../../lib/locks.ts";
import { createTelegramJournalSourceSerialization, createTelegramUnifiedInputJournalView,
  createTelegramUpdateJournalBindingKey, createTelegramUpdateJournalBotIdentity, readTelegramUpdateJournalSource,
  telegramJournalSourceAccess, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION } from "../../lib/journal.ts";
import { createTelegramBusMessageOwnershipRuntime } from "../../lib/ownership.ts";
import { selectTelegramRegisteredTransportRoute, selectTelegramSharedHostRoute, type TelegramUpdateFlow } from "../../lib/updates.ts";
import type { TelegramProfileAccessConfig } from "../../lib/config.ts";
import { selectTelegramRegisteredTransportAttempt, captureTelegramSharedHostRecipient, createTelegramTransportDrain } from "../../lib/transport-worker.ts";
import { createTelegramGroupHistoryBatchFilter, createTelegramGroupHistoryBuffer } from "../../lib/group-history.ts";
import { runTelegramPollLoop, pollingDigest } from "../../lib/polling.ts";

const { statePath, owner, socketPath, recipient, binding, secret, lastId, groupAccess, processBirthId } = workerData as {
  statePath: string; owner: TelegramLockEntry; socketPath: string; recipient: string; binding: string; secret: string; lastId: number; processBirthId: string; groupAccess?: TelegramProfileAccessConfig;
};
const lock = createTelegramLockRuntime({ statePath, key: () => "default", instanceId: owner.instanceId! });
const current = lock.captureFollowerRegistrationScope(owner);
assert.ok(current());
const path = owner.journalPath!;
const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture" });
const journalBindingKey = createTelegramUpdateJournalBindingKey({ path, botIdentity });
const version = TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
const sourceAccess = telegramJournalSourceAccess(path);
const serialize = createTelegramJournalSourceSerialization(() => join(dirname(statePath), "journals.mutex.sqlite"));
let interrupt = false, authorized = true;
const buffer = createTelegramGroupHistoryBuffer();
const access = groupAccess ?? { groups: [{ chatId: -1001, enabled: true }] };
const filterEphemeralUpdates = createTelegramGroupHistoryBatchFilter({
  buffer, getActiveProfileName: () => "default", getProfileAccess: () => access,
  getAllowedUserId: () => 7, getBotIdentity: () => ({ botId: 99, botUsername: "my_bot" }),
  wantsGroupMessages: chatId => !!groupAccess && chatId === -1001,
});
const forwarding = createTelegramUnifiedInputJournalView({ path, version, botIdentity, sourceAccess, filterEphemeralUpdates,
  onPublicationBoundary(phase) {
    if (interrupt && phase === "after-write-before-rename") authorized = false;
  },
  withSourceSerialization: serialize, withWriterAdmission(operation) { assert.ok(current()); return operation(); } });
const read = () => serialize(() => {
  const result = readTelegramUpdateJournalSource({ ...sourceAccess, path, version, botIdentity, profile: "default" });
  assert.equal(result.kind, "present");
  return result.file;
}, "try");
const packet = (ids: number[]) => ids.map(id => ({ update_id: id, message: { message_id: id,
  chat: { id: 7, type: "private" as const }, from: { id: 7, is_bot: false }, text: `prompt ${id}` } }));
const chatter = (id: number) => ({ update_id: id, message: { message_id: id, chat: { id: -1001, type: "supergroup" as const },
  from: { id: 42, is_bot: false }, text: `RAM only ${id}` } });
type Packet = Array<ReturnType<typeof packet>[number] | ReturnType<typeof chatter>>;
const append = (updates: readonly Packet[number][], expectedCursor: number, cursor: number,
  evidence = updates.map(pollingDigest)) =>
  withTelegramRuntimeStateTransaction(statePath, () => forwarding.appendPollingBatch({
    updates, expectedCursor, cursor, evidence, isCurrent: () => authorized && current(),
    withPairingAdmission: publish => publish(false),
  }), { attempts: 1 });
const registry = createTelegramBusFollowerRegistry();
const readyRecipients = new Map<string, string>();
const protocol = createTelegramBusProtocolIdentity({ runtimeBuild: "fixture",
  capabilities: [TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION] });
const host = { instanceId: owner.instanceId!, pid: owner.pid,
  processBirthId: getTelegramProcessBirthIdentity(owner.pid, owner.runtimeGeneration!),
  sessionId: binding, sessionGeneration: owner.runtimeGeneration!, bindingKey: binding };
const captureHost = () => captureTelegramSharedHostRecipient({ host, registry, readyRecipients, protocol, operatorUserId: 7 });

let replaceHost: (() => void) | undefined;
let confirmHost: (() => void) | undefined;
const groupWrites: number[] = [];
function registerGroupHost() {
  const registration = { instanceId: recipient, pid: process.pid, processBirthId, sessionId: binding,
    sessionGeneration: owner.runtimeGeneration!, profileKey: binding, registrationGeneration: "host-registration",
    busSocketPath: socketPath, target: { chatId: 7, threadId: 41 }, connectedAtMs: Date.now(), protocol };
  const ready = (id: string) => readyRecipients.set(id, registry.get(id)!.registrationIncarnation!);
  registry.register({ ...registration, instanceId: "neighbor", sessionId: "neighbor", profileKey: "neighbor",
    busSocketPath: join(dirname(socketPath), "neighbor.sock"), target: { chatId: 7, threadId: 42 } });
  ready("neighbor");
  assert.equal(captureHost(), undefined);
  for (const change of [{ pid: process.pid + 1 }, { processBirthId: "other" }, { sessionId: "other" },
    { sessionGeneration: host.sessionGeneration + 1 }, { profileKey: "other" }, { target: { chatId: 8 } },
    { protocol: createTelegramBusProtocolIdentity({ runtimeBuild: "fixture" }) }]) {
    registry.register({ ...registration, ...change });
    ready(recipient);
    assert.equal(captureHost(), undefined);
  }
  registry.register(registration);
  assert.equal(captureHost(), undefined);
  ready(recipient);
  const old = captureHost();
  assert.ok(old);
  assert.ok(old.current());
  // Keep the receiver, endpoint and generation identical: only the registry incarnation changes.
  replaceHost = () => {
    assert.ok(old.current());
    registry.register(registration);
    assert.equal(old.current(), false);
    assert.equal(captureHost(), undefined);
    assert.ok(registry.get("neighbor"));
    confirmHost = () => {
      ready(recipient);
      assert.equal(old.current(), false);
      assert.ok(captureHost()?.current());
    };
  };
}
let signals = 0;
async function poll(response: Packet, fresh: Packet, retained = fresh) {
  const controller = new AbortController();
  const before = read();
  const offsets: unknown[] = [];
  let failure: unknown;
  await runTelegramPollLoop<Packet[number]>({
    ctx: undefined, signal: controller.signal, config: { botToken: "fixture" },
    deleteWebhook: async () => {}, getPollingSnapshot: read,
    getAcceptedThroughUpdateId: () => read().acceptedThroughUpdateId, getJournalEntryCount: () => read().entries.length,
    async getUpdates(body) {
      offsets.push(body.offset);
      if (offsets.length === 1) return structuredClone(response);
      controller.abort();
      return [];
    },
    appendUpdateBatch(batch, cursor, evidence) {
      assert.deepEqual(batch, fresh);
      assert.deepEqual(append(batch, before.acceptedThroughUpdateId!, cursor!, evidence).addedUpdateIds,
        retained.map(row => row.update_id));
    },
    signalUpdateWorker() { signals++; drain.signal(); },
    recordRuntimeEvent(_category, error) { failure = error; },
    onErrorStatus() {}, onStatusReset() {}, async sleep() { throw failure ?? new Error("Unexpected polling retry"); },
  });
  assert.deepEqual(offsets, [before.pollingBatch ? undefined : before.acceptedThroughUpdateId! + 1,
    response.at(-1)!.update_id + 1]);
}
async function initialize() {
  if (groupAccess) {
    registerGroupHost();
    const background = chatter(12);
    background.message.text = "hello";
    const mention = chatter(14);
    mention.message.text = "@my_bot hello";
    const denied = chatter(13);
    denied.message.text = mention.message.text;
    denied.message.from.id = 43;
    const batch = [background, denied, mention];
    await poll(batch, batch);
    const saved = read();
    assert.deepEqual(saved.entries.map(row => row.update), batch);
    assert.deepEqual(saved.pollingBatch, batch.map(pollingDigest));
    await poll(batch, []);
    assert.deepEqual(read(), saved);
    assert.equal(signals, 1);
    return;
  }
  if (lastId === 7) { drain.signal(); return; }
  const original = packet([5, 6, 7]);
  const before = read();
  assert.deepEqual(before.entries, []);
  const retained = lastId === 6 ? original : packet([8]);
  const fresh = lastId === 6 ? retained : [...retained, chatter(9)];
  const response = lastId === 6 ? fresh : [...original.slice(-2), ...fresh];
  const changed = structuredClone(response);
  changed.at(-1)!.message.text = "changed";
  assert.throws(() => append(fresh, before.acceptedThroughUpdateId!, fresh.at(-1)!.update_id, changed.map(pollingDigest)),
    { code: "invalid" });
  if (lastId === 6) {
    interrupt = true;
    await assert.rejects(poll(original, original), { code: "conflict" });
    assert.equal(authorized, false);
    interrupt = false;
    authorized = true;
  } else {
    await poll(original, []);
    assert.throws(() => append(original, 4, 7), { code: "conflict" });
    const stale = structuredClone(response);
    stale[0]!.message.text = "not the previous packet";
    assert.throws(() => append(fresh, 7, 9, stale.map(pollingDigest)), { code: "conflict" });
  }
  assert.equal(signals, 0);
  assert.deepEqual(read(), before);
  await poll(response, fresh, retained);
  assert.equal(signals, 1);
  const after = read();
  assert.equal(after.revision, before.revision! + 1);
  assert.equal(after.acceptedThroughUpdateId, fresh.at(-1)!.update_id);
  assert.deepEqual(after.pollingBatch, response.map(pollingDigest));
  assert.deepEqual(after.entries.map(row => row.update), retained);
  assert.ok(after.entries.every(row => row.preApprovalExcluded === false));
  if (lastId === 8) {
    const background = [chatter(10), chatter(11)];
    const mixedReplay = [chatter(9), ...background];
    await poll(mixedReplay, background, []);
    const advanced = read();
    assert.equal(advanced.revision, after.revision! + 1);
    assert.equal(advanced.acceptedThroughUpdateId, 11);
    assert.deepEqual(advanced.pollingBatch, mixedReplay.map(pollingDigest));
    assert.deepEqual(advanced.entries, after.entries);
    await poll(mixedReplay, []);
    assert.equal(signals, 2);
    assert.deepEqual(read(), advanced);
    assert.deepEqual(buffer.query({ profileName: "default", chatId: -1001, access }).entries.map(row => row.messageId), [9, 10, 11]);
  }
}
const outcomes: Array<[number, string]> = [];
const createForwarder = (endpoint: string) => createTelegramBusForeignOwnedUpdateForwarder({ socketPath: endpoint, getAuthSecret: () => secret,
  createRequestId: () => `${threadId}:${outcomes.length}`, timeoutMs: 1000 });
const messageOwnership = createTelegramBusMessageOwnershipRuntime({
  instanceId: owner.instanceId!, getProfileKey: () => "default", listFollowers: registry.list,
});
const forward = createForwarder(socketPath);
if (!groupAccess) {
  registry.register({ instanceId: recipient, pid: process.pid, processBirthId, sessionId: binding,
    sessionGeneration: host.sessionGeneration, profileKey: binding, registrationGeneration: recipient,
    busSocketPath: socketPath, target: { chatId: 7 }, connectedAtMs: Date.now(), protocol });
  readyRecipients.set(recipient, registry.get(recipient)!.registrationIncarnation!);
}
const done = Promise.withResolvers<void>();
const drain = createTelegramTransportDrain({ current, journalBindingKey, forwarding,
  read: () => read().entries,
  async journalPhase(id, valid, commit) {
    const result = withTelegramRuntimeStateTransaction(statePath, () => { assert.ok(valid()); return commit(); }, { attempts: 1 });
    if (confirmHost) {
      assert.deepEqual(groupWrites, []);
      assert.deepEqual(outcomes, [[lastId, "transport-failed"]]);
      const row = read().entries.find(entry => entry.updateId === lastId);
      assert.equal(row?.state, "retry-wait");
      assert.equal(row?.failure?.attemptCount, 1);
      assert.equal(row?.inputClaim, undefined);
      assert.equal(captureHost(), undefined);
      confirmHost();
      confirmHost = undefined;
    } else if (id === lastId) done.resolve();
    return result;
  },
  record(_category, error, details) {
    if (details?.phase !== "execute") done.reject(error);
  },
  select(entry) {
    if (!groupAccess) {
      const route = selectTelegramRegisteredTransportRoute(entry.update as TelegramUpdateFlow, 7,
        messageOwnership.getForwardOwnership, "classic", () => false);
      if (!route || route.kind === "retired") return;
      return selectTelegramRegisteredTransportAttempt(entry, route, {
        registry, readyRecipients, protocol, journalBindingKey, messageOwnership,
        forward: { ...forward, async forwardMessage(input) {
          const result = await forward.forwardMessage(input);
          outcomes.push([entry.updateId, result.status === "accepted" ? result.status : result.failureClass]);
          return result;
        } },
      });
    }
    const route = selectTelegramSharedHostRoute(entry.update as TelegramUpdateFlow,
      7, groupAccess, { botId: 99, botUsername: "my_bot" });
    if (route?.surface !== "group") return;
    const selected = captureHost();
    if (!selected) return;
    const { ownership } = selected;
    const forwarder = createForwarder(selected.socketPath);
    const message = route.message;
    return { targetKey: String(route.target.chatId),
      bindingKey: ownership.recipientBindingKey, canSend: true, async send(valid, expected) {
      const id = entry.updateId;
      const emit = Socket.prototype.emit;
      if (selected) {
        // Replace the registration after a real connection, before the bus's pre-write fence.
        Socket.prototype.emit = new Proxy(emit, {
          apply(target, socket: Socket, args) {
            if (args[0] === "connect") {
              Socket.prototype.emit = emit;
              const attempt = outcomes.length;
              socket.write = new Proxy(socket.write, {
                apply(write, client, parts) {
                  groupWrites.push(attempt);
                  return Reflect.apply(write, client, parts);
                },
              });
              replaceHost?.();
              replaceHost = undefined;
            }
            return Reflect.apply(target, socket, args);
          },
        });
      }
      const result = await forwarder.forwardMessage({ ctx: undefined,
        ownership,
        message: { ...message, pi_telegram_source_update_id: id },
        preparedSources: [{ ...expected, journalBindingKey }], assertAuthority() { assert.ok(valid() && selected.current()); } })
        .finally(() => { if (selected) Socket.prototype.emit = emit; });
      outcomes.push([id, result.status === "accepted" ? result.status : result.failureClass]);
      if (result.status !== "accepted") throw new Error(result.failureClass);
      return () => valid() && selected.current();
    } };
  },
});
// Keep the isolate alive even if the drain has no eligible input. A stalled lane must fail, not exit silently.
const guard = setTimeout(() => done.reject(new Error(`Drain stalled after ${outcomes.length} sends`)), 10000);
try { await initialize(); await done.promise; }
finally { clearTimeout(guard); await drain.stop(); }
if (groupAccess) assert.deepEqual(groupWrites, [1], "Only the re-confirmed attempt may write to IPC");
parentPort!.postMessage({ threadId, outcomes });
