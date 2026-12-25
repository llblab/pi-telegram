/** Native Worker, hosting client, and separate peer for the elected transport witness. Zones: test infrastructure, telegram */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { TelegramBusEnvelope } from "../../lib/bus.ts";
import type { TelegramLockEntry } from "../../lib/locks.ts";

export type Variant = "source" | "dist";
const token = "123:synthetic";
const chatId = 7;
const targets = { host: { chatId, threadId: 11 }, peer: { chatId, threadId: 12 } };
type Client = keyof typeof targets;
interface Boot {
  variant: Variant;
  dir: string;
  path: string;
  profile: string;
  owner: TelegramLockEntry;
  endpoint: string;
  url: string;
  workspace: { botToken: string; botUsername: string; operatorUserId: number; displayMode: "letters"; profileName?: string };
  duplicate?: boolean;
  custody?: "startup" | "late-ack" | "orderly-stop";
  legacyPollingCursor?: number;
}

function load<T>(variant: Variant, module: string): Promise<T> {
  return import(`../../${variant === "dist" ? "dist/" : ""}lib/${module}.${variant === "dist" ? "js" : "ts"}`);
}
async function modules(variant: Variant) {
  return {
    Bus: await load<typeof import("../../lib/bus.ts")>(variant, "bus"),
    Follower: await load<typeof import("../../lib/bus-follower.ts")>(variant, "bus-follower"),
    Journal: await load<typeof import("../../lib/journal.ts")>(variant, "journal"),
    Locks: await load<typeof import("../../lib/locks.ts")>(variant, "locks"),
    Paths: await load<typeof import("../../lib/paths.ts")>(variant, "paths"),
    Process: await load<typeof import("../../lib/process-identity.ts")>(variant, "process-identity"),
    Workspace: await load<typeof import("../../lib/workspace-admission.ts")>(variant, "workspace-admission"),
    Threads: await load<typeof import("../../lib/threads.ts")>(variant, "threads"),
    Api: await load<typeof import("../../lib/telegram-api.ts")>(variant, "telegram-api"),
    Transport: await load<typeof import("../../lib/transport-worker.ts")>(variant, "transport-worker"),
  };
}
type Modules = Awaited<ReturnType<typeof modules>>;
const marker = (dir: string, name: string) => join(dir, `test-${name}`);
function publish(dir: string, name: string, contents: string) {
  const path = marker(dir, name);
  writeFileSync(`${path}.tmp`, contents);
  renameSync(`${path}.tmp`, path);
}
function binding(m: Modules, boot: Pick<Boot, "workspace">, client: Client) {
  return m.Threads.getTelegramThreadOwnerKey({
    kind: "manual-follower", instanceId: client, telegramProfile: boot.workspace.profileName,
  });
}
const now = () => Number(process.hrtime.bigint() / 1_000_000n);
function recordFailure(category: string, error: unknown, details?: Record<string, unknown>) {
  if (error instanceof Error) console.error(`${category}/${details?.phase}: ${error.message}`);
}
function protocol({ Bus }: Modules) {
  return Bus.createTelegramCurrentBusProtocolIdentity([
    Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    Bus.TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
    Bus.TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
  ]);
}
async function until<T>(check: () => T | undefined, phase: string | (() => string), budgetMs = 6000): Promise<T> {
  const deadline = now() + budgetMs;
  for (;;) {
    const result = check();
    if (result !== undefined) return result;
    if (now() >= deadline) throw new Error(`Transport Worker fixture timed out: ${typeof phase === "string" ? phase : phase()}`);
    await delay(10);
  }
}

function admission({ Process, Workspace }: Modules, boot: Pick<Boot, "path" | "workspace">) {
  const ledger = Workspace.createTelegramWorkspaceAdmissionRuntimeBinding({
    getProfileName: () => boot.workspace.profileName,
    getBotToken: () => token,
    getStatePath: () => boot.path,
    owner: { processId: process.pid, processBirthId: Process.getTelegramProcessBirthIdentity(process.pid, 1) },
  }).resolve();
  assert.ok(ledger);
  return ledger;
}

function journal(m: Modules, boot: Pick<Boot, "dir" | "path" | "owner" | "workspace">, client?: Client) {
  const { Journal, Paths } = m;
  const { profileName } = boot.workspace;
  const path = client
    ? Paths.resolveTelegramSessionJournalPath(client, binding(m, boot, client), boot.dir, profileName)
    : boot.owner.journalPath!;
  return Journal.createTelegramUpdateJournalStore({
    path, profileName, botIdentity: Journal.createTelegramUpdateJournalBotIdentity({ botToken: token }),
    withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() =>
      Journal.getTelegramJournalSourceMutexPath(Paths.resolveTelegramRuntimeDir(boot.dir))),
    workspaceAdmission: admission(m, boot),
  });
}

function observeHeldRelay({ Bus }: Modules, dir: string): () => void {
  const write = Socket.prototype.write;
  const heldPath = marker(dir, "late-ack-held");
  const relayedPath = marker(dir, "late-ack-relayed");
  // The outer receive fence has the same failure for positive and negative relay ACKs.
  // Observe the actual Worker socket write without adding a production hook or recording payloads.
  Socket.prototype.write = function (this: Socket, chunk: unknown, ...args: unknown[]) {
    const result = Reflect.apply(write, this, [chunk, ...args]);
    if (typeof chunk !== "string" || !existsSync(heldPath) || existsSync(relayedPath)) return result;
    const ack = Bus.parseTelegramBusEnvelope(chunk);
    if (ack?.kind === "bus.ack") {
      const held = JSON.parse(readFileSync(heldPath, "utf8"));
      if (ack.requestId === held.requestId) publish(dir, "late-ack-relayed", JSON.stringify({
        requestId: ack.requestId, ok: ack.ok, exactReceipt: ack.ok && isDeepStrictEqual(ack.result, held.result),
      }));
    }
    return result;
  } as typeof write;
  return () => { Socket.prototype.write = write; };
}

async function runWorker(boot: Boot) {
  const m = await modules(boot.variant);
  const { Api, Transport } = m;
  const restoreRelay = boot.custody === "late-ack" ? observeHeldRelay(m, boot.dir) : undefined;
  const nativeFetch = globalThis.fetch;
  function loopback(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    const prefix = `/bot${token}/`;
    assert.equal(url.origin, "https://api.telegram.org");
    assert.ok(url.pathname.startsWith(prefix), "only this synthetic bot can reach loopback transport");
    return nativeFetch(`${boot.url}/${url.pathname.slice(prefix.length)}`, init);
  }
  globalThis.fetch = loopback;
  const restoreFamily = Api.setTelegramApiHttpsFetchForTesting(loopback);
  const stop = boot.custody === "orderly-stop" ? new AbortController() : undefined;
  const stopWatch = stop && setInterval(() => {
    if (!existsSync(marker(boot.dir, "request-worker-stop"))) return;
    clearInterval(stopWatch);
    const receivedAt = now();
    stop.abort();
    parentPort!.postMessage({ phase: "stop-signal", at: receivedAt });
  }, 8);
  try {
    await Transport.runTelegramTransportWorker({ ...boot, agentDir: boot.dir, legacyPollingCursor: boot.legacyPollingCursor }, () => {
      assert.ok(!boot.duplicate, "duplicate Worker entered composition");
      return {
        bus: {
          recordRuntimeEvent(category, error, details) {
            recordFailure(category, error, details);
            if (boot.custody === "late-ack" && details?.phase === "foreign-update-forward-rejected" &&
                details.failureClass === "transport-failed" && details.sourceUpdateId === 102 &&
                typeof error === "string" && error.includes("Original transport recipient changed"))
              publish(boot.dir, "late-ack-refused", "registration-replaced");
            if (boot.custody === "orderly-stop" && details?.phase === "foreign-update-forward-rejected" &&
                details.failureClass === "acknowledgement-missing" && details.sourceUpdateId === 102)
              publish(boot.dir, "stop-relay-closed", "no-ack");
          },
          protocolIdentity: protocol(m),
        },
        groupIngress: {
          getProfileAccess: () => ({ groups: [-70, -71].map(chatId => ({ chatId, enabled: true, history: { enabled: true } })) }),
          ...(boot.workspace.profileName ? {} : { wantsGroupMessages: (chatId: number) => chatId === -71 }),
        },
      };
    }, stop?.signal);
    assert.ok(!boot.duplicate, "duplicate Worker unexpectedly ran");
  } catch (error) {
    if (!boot.duplicate) throw error;
    assert.match(String(error), /endpoint is already claimed/);
    writeFileSync(marker(boot.dir, "duplicate-refused"), "refused");
  } finally {
    clearInterval(stopWatch);
    globalThis.fetch = nativeFetch;
    restoreFamily();
    restoreRelay?.();
  }
}

type ForwardResponseObserver = NonNullable<Parameters<Modules["Follower"]["createTelegramBusForwardedUpdateReceiverRuntime"]>[0]["shouldDropResponse"]>;

async function connect(m: Modules, boot: Boot, client: Client, custody?: {
  sessionGeneration: number;
  processBirthId: string;
  beforeRegister?: () => Promise<void>;
  afterAppend?: (id: number) => Promise<void>;
  observeResponse?: ForwardResponseObserver;
  endpoint?: string;
}) {
  const target = targets[client];
  const registrationGeneration = randomUUID();
  const { profileName } = boot.workspace;
  const recipientKey = binding(m, boot, client);
  const endpoint = custody?.endpoint ?? m.Bus.getTelegramBusFollowerSocketPath(client, boot.dir, process.platform, profileName);
  const inbox = journal(m, boot, client);
  const cwd = join(boot.dir, client);
  // Registration sends the native CWD; the published binding retains its canonical Workspace spelling.
  const workspaceCwd = m.Threads.normalizeTelegramWorkspacePath(cwd);
  assert.ok(workspaceCwd);
  const store = m.Threads.createTelegramTopicTargetStore({
    path: boot.path, telegramProfile: profileName,
    consolidated: { captureAuthority: () => undefined, publishIfOwned: () => ({ committed: false }) },
  });
  let slot: string | undefined, registered = false;
  const receiptOrder = client === "host" ? [104, 119] : [118, 120];
  let observedReceipts = 0;
  const published = () => !!slot && store.hasPublishedFollowerBinding({
    instanceId: client, cwd: workspaceCwd, sessionId: client, profileKey: recipientKey, target, slot,
  }, true);
  const send = async (envelope: TelegramBusEnvelope) => m.Bus.sendTelegramBusLocalEnvelope({
    socketPath: boot.endpoint, envelope: { auth: boot.owner.busSecret, ...envelope }, timeoutMs: 2000,
  });
  const receiver = m.Follower.createTelegramBusForwardedUpdateReceiverRuntime({
    socketPath: endpoint, instanceId: client, recordRuntimeEvent: recordFailure,
    shouldDropResponse: custody ? custody.observeResponse : (request, response) => {
      if (request.kind !== "leader.forwardMessage" || response.kind !== "bus.ack" || !response.ok) return false;
      const id = request.delivery.sourceUpdateId;
      if (!receiptOrder.includes(id)) return false;
      assert.equal(id, receiptOrder[observedReceipts++], "One recipient's positive ACKs preserve its source order");
      assert.equal(request.recipientRegistrationGeneration, registrationGeneration);
      assert.equal(request.requestId, response.requestId);
      const identity = m.Bus.createTelegramBusFollowerDeliveryIdentity({
        kind: request.kind, recipientBindingKey: recipientKey, sourceUpdateId: id,
      });
      assert.deepEqual(request.delivery, identity);
      assert.deepEqual(response.result, { sourceUpdateId: id, deliveryId: identity.deliveryId });
      const original = journal(m, boot).read().entries.find(entry => entry.updateId === id);
      assert.ok(original, "An exact receipt has not yet been sent for this polling row");
      if (id === 120) assert.ok(!journal(m, boot).read().entries.some(entry => entry.updateId === 118),
        "The earlier peer original must be exactly settled before the next peer receipt");
      const carrier = original.update.message;
      assert.ok(carrier && typeof carrier === "object");
      assert.deepEqual(request.message, { ...carrier, pi_telegram_source_update_id: id });
      publish(boot.dir, `isolation-ack-${id}`, "exact-positive-before-write");
      return false;
    },
    getAuthSecret: () => boot.owner.busSecret,
    getRegistrationGeneration: () => registered ? registrationGeneration : undefined,
    getRecipientBindingKey: () => recipientKey, getContext: () => client,
    captureAppendAuthority: () => () => registered && published(),
    durableAdmission: m.Follower.createTelegramBusFollowerDurableAdmissionRuntime({
      journal: { async appendForwarded(updates, current) {
        await inbox.appendAdmitted!(updates, current, () => assert.ok(current()), error => assert.fail(String(error)), undefined, true);
        const id = updates[0]?.update_id;
        if (custody?.afterAppend && id !== undefined) await custody.afterAppend(id);
        if (!custody && client === "host" && id === 104) {
          const original = journal(m, boot).read().entries.find(entry => entry.updateId === id);
          assert.ok(original);
          publish(boot.dir, "host-104-committed", JSON.stringify(original));
          await until(() => existsSync(marker(boot.dir, "release-host-ack")) || undefined, "release original host receipt");
        }
        return current;
      } },
      signalWorker() {
        if (custody) return;
        const ids = inbox.read().entries.map(entry => entry.updateId);
        const expected = client === "peer" ? [102, 103, 118, 120] : [104, 109, 110, 111, 116, 119];
        assert.deepEqual(ids, expected.slice(0, ids.length));
        if (client === "peer" ? ids.length === 2 : ids.length === expected.length)
          publish(boot.dir, `${client}-admitted`, JSON.stringify({ at: now(), ids }));
      },
    }),
  });
  await receiver.start();
  try {
    if (custody?.beforeRegister) await custody.beforeRegister();
    const register: TelegramBusEnvelope = { kind: "follower.register", requestId: registrationGeneration, registration: {
      instanceId: client, registrationGeneration, cwd,
      connectedAtMs: Date.now(), profileKey: recipientKey,
      protocol: protocol(m), busSocketPath: endpoint, pid: process.pid, sessionId: client,
      sessionGeneration: custody?.sessionGeneration ?? 1,
      ...(custody ? { processBirthId: custody.processBirthId } : {}),
    } };
    if (!custody) {
      const refused = await send({ ...register, auth: "wrong" });
      assert.equal(refused?.kind === "bus.ack" && refused.ok, false);
      assert.equal(store.getWorkspaceBindingByTarget(target, client), undefined);
    }
    const ack = await send(register);
    assert.ok(ack?.kind === "bus.ack" && ack.ok, JSON.stringify(ack));
    const assigned = ack.result as { chatId: number; threadId: number; slot: string; apiRegistrationIncarnation: string };
    assert.deepEqual({ chatId: assigned.chatId, threadId: assigned.threadId }, target);
    slot = assigned.slot;
    // Observe the canonical binding under the shared State guard, independently of concurrent notice/lease writes.
    await m.Locks.runTelegramRuntimeStatePhase(m.Locks.withTelegramRuntimeStateTransaction, boot.path, () => {
      assert.ok(published(), "registration ACK must name the exact published Workspace and journal source");
    }, () => true);
    registered = true;
    const heartbeat = async (generation: string = registrationGeneration) => send({
      kind: "follower.heartbeat", requestId: randomUUID(), instanceId: client,
      registrationGeneration: generation, sentAtMs: Date.now(),
    });
    if (!custody) {
      const stale = await heartbeat("stale");
      assert.equal(stale?.kind === "bus.ack" && stale.ok, false);
    }
    const tick = await heartbeat();
    assert.equal(tick?.kind === "bus.ack" && tick.ok, true);
    const { apiRegistrationIncarnation } = assigned;
    assert.ok(apiRegistrationIncarnation);
    const sendMessage = (text: string, thread = target.threadId, guarded = true) => send({
      kind: "follower.callApi", requestId: randomUUID(), instanceId: client,
      registrationGeneration, ...(guarded ? { apiRegistrationIncarnation } : {}), method: "call", sentAtMs: Date.now(),
      args: ["sendMessage", { chat_id: chatId, message_thread_id: thread, text },
        { maxAttempts: guarded ? 1 : 3, retrySafety: "non-idempotent" }],
    });
    if (!custody) {
      for (const thread of [target.threadId + 100, target.threadId]) {
        const answer = await sendMessage("proof", thread);
        assert.equal(answer?.kind === "bus.ack" && answer.ok, thread === target.threadId, JSON.stringify(answer));
      }
      const unknown = await sendMessage("unconfirmed-effect", target.threadId, false);
      assert.ok(unknown?.kind === "bus.ack" && !unknown.ok);
      assert.deepEqual(unknown.error, { code: "commit-unknown", method: "sendMessage" });
    }
    return { inbox, sendMessage, registrationGeneration, slot, endpoint, stop() { registered = false; return receiver.stop(); } };
  } catch (error) {
    await receiver.stop();
    throw error;
  }
}

async function runPeer(boot: Boot) {
  const m = await modules(boot.variant);
  let requests = 0, concurrent = 0, maxConcurrent = 0, webhook = 0;
  const uncertain = new Map<number, number>();
  let issuedBeforeRevocation = 0;
  const delivered: number[] = [], offsets: number[] = [], created: { threadId: number; at: number }[] = [];
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
    if (req.url === "/deleteWebhook") {
      assert.equal(body.drop_pending_updates, false);
      webhook++;
      reply(true);
      return;
    }
    if (req.url === "/createForumTopic") {
      const threadId = 11 + created.length;
      assert.equal(body.chat_id, chatId);
      assert.ok(threadId <= 12, "each registration may issue exactly one topic creation");
      created.push({ threadId, at: now() });
      reply({ message_thread_id: threadId, name: body.name });
      return;
    }
    if (req.url === "/sendMessage") {
      assert.ok(Object.values(targets).some(target => target.chatId === body.chat_id && target.threadId === body.message_thread_id));
      if (body.text === "unconfirmed-effect") {
        uncertain.set(body.message_thread_id, 1 + (uncertain.get(body.message_thread_id) ?? 0));
        res.statusCode = 502;
        res.end(JSON.stringify({ ok: false, error_code: 502, description: "Synthetic unconfirmed effect" }));
        return;
      }
      if (body.text === "late-positive") {
        issuedBeforeRevocation++;
        writeFileSync(marker(boot.dir, "late-api-issued"), "issued");
        while (!res.destroyed && !existsSync(marker(boot.dir, "release-api"))) await delay(5);
        if (res.destroyed) return;
      }
      reply({ message_id: body.message_thread_id, chat: { id: body.chat_id }, message_thread_id: body.message_thread_id });
      return;
    }
    assert.equal(req.url, "/getUpdates");
    requests++;
    maxConcurrent = Math.max(maxConcurrent, ++concurrent);
    try {
      const { offset } = body;
      offsets.push(offset);
      if (offset === 121) writeFileSync(marker(boot.dir, "polling-121"), "issued");
      if (offset === -1) {
        assert.equal(body.limit, 1);
        assert.equal(body.timeout, 0);
        // Bootstrap observes the newest ID without executing historical input.
        reply([{ update_id: 101, message: { text: "history" } }]);
        return;
      }
      const next = offset === 102 || offset === 118 ? "peer" : offset === 104 ? "host" : undefined;
      const flag = offset === 118 ? "send-isolation" : next === "peer" ? "peer-ready" : "send-host";
      if (next && !delivered.includes(offset)) {
        while (!res.destroyed && !existsSync(marker(boot.dir, flag))) await delay(5);
        if (res.destroyed) return;
        delivered.push(offset);
        const from = { id: chatId, is_bot: false };
        const chat = { id: chatId, type: "private" };
        const message = (id: number, text: string, thread = targets[next].threadId) => ({
          message_id: id, date: 1, chat, from, message_thread_id: thread, text,
        });
        if (offset === 118) {
          reply([118, 119, 120].map(id => ({
            update_id: id, message: message(id, "separate recipient probe", id === 119 ? targets.host.threadId : targets.peer.threadId),
          })));
          return;
        }
        if (next === "peer") {
          reply([{ update_id: 102, message: message(102, "comment") },
            { update_id: 103, message: { ...message(103, "forwarded"), forward_origin: { type: "hidden_user", sender_user_name: "Fixture", date: 1 } } }]);
          return;
        }
        const group = (id: number, groupId: number, text: string) => ({ update_id: id,
          message: { ...message(id, text), chat: { id: groupId, type: "supergroup" } } });
        reply([
          { update_id: 104, message: message(104, "host") },
          group(105, -70, "background"), group(106, -71, "subscribed background"), group(107, -70, "/group"),
          { update_id: 108, message: { ...message(108, "not the owner"), from: { ...from, id: chatId + 1 } } },
          { update_id: 109, callback_query: { id: "known", from, message: { message_id: 11, chat }, data: "action" } },
          { update_id: 110, message_reaction: { chat, user: from, message_id: 104, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] } },
          { update_id: 111, edited_message: { ...message(104, "edit"), edit_date: 2 } },
          { update_id: 112, message: message(112, "unregistered", 99) },
          { update_id: 113, callback_query: { id: "unproved", from, message: message(999, "unknown publication"), data: "action" } },
          { update_id: 114, message: { ...message(114, "private reply"), reply_to_message: message(11, "reply source") } },
          { update_id: 115, message_reaction: { chat, user: { ...from, id: chatId + 1 }, message_id: 104, old_reaction: [], new_reaction: [] } },
          { update_id: 116, message: message(116, "independent after refused route") },
          { update_id: 117, message: { ...group(117, -70, "@fixture_bot question").message,
            entities: [{ type: "mention", offset: 0, length: 12 }] } },
        ]);
      } else {
        while (!res.destroyed && !existsSync(marker(boot.dir, "stop-peer"))) await delay(10);
        if (!res.destroyed) reply([]);
      }
    } finally { concurrent--; }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  publish(boot.dir, "url", `http://127.0.0.1:${address.port}`);
  // The host may spend two separate 6 s budgets proving Worker readiness
  // and duplicate refusal. Neither is peer latency. Keep the synchronous
  // barrier: an IPC flush could itself require the stalled host event loop.
  await until(() => existsSync(marker(boot.dir, "stall")) || undefined, "host setup before stall", 20_000);
  const peer = await connect(m, boot, "peer");
  try {
    writeFileSync(marker(boot.dir, "peer-ready"), "ready");
    await until(() => existsSync(marker(boot.dir, "stop-peer")) || undefined, "peer stop");
    writeFileSync(marker(boot.dir, "poll-proof"), JSON.stringify({
      requests, maxConcurrent, webhook, delivered, created, offsets, uncertain: [...uncertain], issuedBeforeRevocation,
    }));
  } finally {
    await peer.stop();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
}

async function elect(dir: string, variant: Variant, profileName?: string) {
  const m = await modules(variant);
  const { Bus, Locks, Paths } = m;
  const path = Paths.resolveTelegramStatePath(dir);
  const profile = Locks.resolveTelegramLockKey(profileName);
  const endpoint = Bus.getTelegramBusSocketPath(dir, process.platform, profileName);
  const lock = Locks.createTelegramLockRuntime({
    key: profile, statePath: path, journalRoot: Paths.resolveTelegramTempDir(dir), instanceId: "host", busSecret: randomUUID(),
    legacyLocksPath: Paths.resolveLegacyTelegramOwnersPath(dir),
    createJournalPath: () => Paths.resolveTelegramSessionPollingJournalPath("host", dir, profileName),
  });
  const ctx = { cwd: dir };
  const acquired = lock.acquire(ctx);
  assert.ok(acquired.ok);
  const boot: Boot = { variant, dir, path, profile, owner: acquired.lock, endpoint, url: "",
    workspace: { botToken: token, botUsername: "fixture_bot", operatorUserId: chatId, displayMode: "letters", profileName } };
  return { m, lock, ctx, boot };
}

export async function witness(dir: string, variant: Variant, profileName?: string) {
  const { m, lock, ctx, boot } = await elect(dir, variant, profileName);
  const { Bus, Locks } = m;
  const { path, profile, endpoint } = boot;
  const directPoll = lock.capturePollingOwner({ get: () => ctx, getGeneration: () => 1, isCurrent: () => true });
  assert.ok(directPoll());
  const source = journal(m, boot);
  if (profileName) source.appendBatch([], 101);
  const fixture = new URL(import.meta.url);
  const args = ["--experimental-strip-types"];
  const peer = spawn(process.execPath, [...args, fileURLToPath(fixture), "peer", JSON.stringify(boot)], { timeout: 30_000, stdio: ["ignore", "ignore", "inherit"] });
  const peerExit = once(peer, "close");
  let peerFailure: Error | undefined;
  void peerExit.then(([code, signal]) => {
    peerFailure ??= new Error(`Transport peer exited before admission (code=${code}, signal=${signal})`);
  }, error => { peerFailure = error; });
  let worker: Worker | undefined, duplicate: Worker | undefined, host: Awaited<ReturnType<typeof connect>> | undefined;
  let failure: unknown;
  try {
    boot.url = await until(() => existsSync(marker(dir, "url")) ? readFileSync(marker(dir, "url"), "utf8") : undefined, "synthetic API");
    worker = new Worker(fixture, { execArgv: args, workerData: boot });
    worker.on("error", error => { failure = error; });
    const workerExit = once(worker, "exit");
    void workerExit.catch(() => {});
    // Endpoint visibility alone is not readiness: the real authenticated probe must ACK.
    const deadline = now() + 6000;
    while (true) {
      if (failure) throw failure;
      assert.ok(now() < deadline, "Worker endpoint did not become ready");
      const reply = await Bus.sendTelegramBusLocalEnvelope({ socketPath: endpoint, timeoutMs: 200,
        envelope: { kind: "bus.probe", requestId: randomUUID(), auth: boot.owner.busSecret } }).catch(() => undefined);
      if (reply?.kind === "bus.ack" && reply.ok) break;
      await delay(10);
    }
    const beforeRefresh = readFileSync(path);
    assert.equal(Locks.parseTelegramLockEntry(Locks.readTelegramRuntimeState(path).profiles[profile]?.transport)?.busSocketPath, endpoint);
    assert.ok(lock.refresh(ctx), "the host still owns its election");
    assert.deepEqual(readFileSync(path), beforeRefresh, "incumbent refresh cannot rewrite the delegated endpoint");
    assert.ok(!directPoll(), "the incumbent polling grant cannot survive Worker claim");
    assert.equal(await lock.commitEndpointPublication(() => assert.fail("incumbent endpoint publication")), false);
    const localPublication = lock.publishStateSectionIfOwned!("workspace", () => assert.fail("incumbent Workspace publication"), { isCurrent: () => true });
    assert.deepEqual(localPublication, { committed: false });
    host = await connect(m, boot, "host");
    duplicate = new Worker(fixture, { execArgv: args, workerData: { ...boot, duplicate: true } });
    const duplicateExit = await Promise.race([once(duplicate, "exit"), delay(6000, undefined, { ref: false })]);
    assert.deepEqual(duplicateExit, [0], "duplicate Worker did not refuse and exit");
    assert.ok(existsSync(marker(dir, "duplicate-refused")));
    await until(() => source.readPollingCursor() === 101 || undefined, "bootstrap or retained cursor");
    assert.deepEqual(source.read().entries, [], "history cannot enter the polling journal during bootstrap");
    const stalledAt = now();
    writeFileSync(marker(dir, "stall"), "go");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2400);
    const resumedAt = now();
    const peerAdmission = await until(() => {
      if (failure) throw failure;
      if (peerFailure) throw peerFailure;
      if (existsSync(marker(dir, "peer-admitted"))) return JSON.parse(readFileSync(marker(dir, "peer-admitted"), "utf8"));
    }, () => `peer durable append (registered=${existsSync(marker(dir, "peer-ready"))}, cursor=${source.readPollingCursor()})`);
    assert.deepEqual(peerAdmission.ids, [102, 103]);
    assert.ok(peerAdmission.at >= stalledAt && peerAdmission.at < resumedAt, "peer admission must commit during the real host stall");
    assert.equal(host.inbox.read().entries.length, 0, "peer admission cannot touch the host journal");
    await until(() => source.read().entries.length === 0 && source.readPollingCursor() === 103 || undefined, "exact peer ACK and cursor settlement");
    const peerInbox = journal(m, boot, "peer");
    const peerEntries = peerInbox.read().entries;
    const positions: [number, string][] = [];
    for (const { update } of peerEntries) m.Follower.prepareTelegramBusFollowerJournaledUpdateForExecution(update,
      (_message, position) => positions.push([update.update_id, position]));
    assert.deepEqual(positions, [[102, "comment"], [103, "forward"]], "recipient preparation must see both batch positions");
    writeFileSync(marker(dir, "send-host"), "go");
    const heldHostOriginal = await until(() => existsSync(marker(dir, "host-104-committed"))
      ? JSON.parse(readFileSync(marker(dir, "host-104-committed"), "utf8")) : undefined, "host recipient committed before ACK");
    assert.deepEqual(host.inbox.read().entries.map(e => e.updateId), [104]);
    assert.deepEqual(source.read().entries.find(entry => entry.updateId === 104), heldHostOriginal,
      "Recipient commit without ACK cannot settle the polling source");
    writeFileSync(marker(dir, "send-isolation"), "go");
    await until(() => existsSync(marker(dir, "polling-121")) || undefined, "native long poll after admitting the isolation batch");

    // Keep the observation inside the native leader-to-recipient relay's one-second default.
    const observationStarted = now(), observationDeadline = observationStarted + 400;
    let isolation;
    for (;;) {
      const snapshot = source.read();
      const remainingIds = new Set(snapshot.entries.map(entry => entry.updateId));
      const peerIds = peerInbox.read().entries.map(entry => entry.updateId).filter(id => id >= 118);
      const settled = [118, 120].filter(id => !remainingIds.has(id));
      for (const id of settled) {
        assert.ok(peerIds.includes(id) && existsSync(marker(dir, `isolation-ack-${id}`)),
          "Disappearance from polling requires a durable append and exact native receipt");
      }
      assert.deepEqual(peerIds, [118, 120].slice(0, peerIds.length), "Peer inputs cannot overtake one another");
      assert.equal(snapshot.acceptedThroughUpdateId, 120);
      assert.deepEqual(snapshot.entries.find(entry => entry.updateId === 104), heldHostOriginal, "The held host attempt has neither settled nor recorded a new failure");
      assert.ok(!existsSync(marker(dir, "isolation-ack-104")));
      assert.ok(remainingIds.has(119), "Later work for the same recipient remains behind its outstanding ACK");
      assert.deepEqual(host.inbox.read().entries.map(row => row.updateId), [104]);
      isolation = { peerCommittedBeforeRelease: peerIds, peerSettledBeforeRelease: settled, windowMs: now() - observationStarted };
      if (settled.length === 2) break;
      assert.ok(now() < observationDeadline,
        `Peer did not durably settle both originals before releasing host ACK: ${JSON.stringify(isolation)}`);
      await delay(12);
    }
    const releasedAt = now();
    writeFileSync(marker(dir, "release-host-ack"), "release");
    await until(() => existsSync(marker(dir, "host-admitted")) || undefined, "host follows the same authenticated path");
    assert.deepEqual(host.inbox.read().entries.map(e => e.updateId), [104, 109, 110, 111, 116, 119]);
    const held = [...(profileName ? [105] : []), 106, 107, 108, 112, 113, 114, 115, 117];
    const retained = await until(() => {
      const snapshot = source.read();
      return snapshot.acceptedThroughUpdateId === 120 && snapshot.entries.map(entry => entry.updateId).join() === held.join() ? snapshot : undefined;
    }, "exact host and peer receipts, retained unsupported sources and group exclusion");
    const allSettledByMsAfterRelease = now() - releasedAt;
    assert.deepEqual(peerInbox.read().entries.map(e => e.updateId), [102, 103, 118, 120]);
    for (const id of [104, 118, 119, 120]) assert.ok(existsSync(marker(dir, `isolation-ack-${id}`)), `Exact emitted ACK for ${id}`);
    assert.equal(retained.entries.find(entry => entry.updateId === 112)?.state, "retry-wait");
    const late = host.sendMessage("late-positive").then(ack => ack?.kind === "bus.ack" && ack.ok, () => false);
    await until(() => existsSync(marker(dir, "late-api-issued")) || undefined, "native API issuance before revocation");
    // The effect has issued but the reply is blocked. Revocation must not wait on that network operation.
    lock.release();
    writeFileSync(marker(dir, "release-api"), "reply");
    assert.equal(await late, false, "the former epoch cannot acknowledge a late positive reply");
    const exit = await Promise.race([workerExit, delay(6000, undefined, { ref: false })]);
    assert.deepEqual(exit, [0], "Worker did not drain after exact authority loss");
    writeFileSync(marker(dir, "stop-peer"), "stop");
    assert.deepEqual(await peerExit, [0, null]);
    const proof = JSON.parse(readFileSync(marker(dir, "poll-proof"), "utf8"));
    assert.equal(proof.webhook, 1);
    assert.deepEqual(proof.uncertain, [[11, 1], [12, 1]], "uncertain API effects must not be replayed");
    assert.equal(proof.issuedBeforeRevocation, 1);
    assert.equal(proof.maxConcurrent, 1);
    assert.deepEqual(proof.delivered, [102, 104, 118]);
    assert.deepEqual(proof.offsets.slice(0, profileName ? 4 : 5), profileName ? [102, 104, 118, 121] : [-1, 102, 104, 118, 121]);
    assert.equal(proof.offsets.filter((offset: number) => offset === -1).length, profileName ? 0 : 1);
    assert.deepEqual(proof.created.map(({ threadId }: { threadId: number }) => threadId), [11, 12]);
    assert.ok(proof.created[1].at >= stalledAt && proof.created[1].at < resumedAt,
      "peer Workspace creation must occur during the real host stall");
    return { ...isolation, allSettledByMsAfterRelease };
  } finally {
    if (host) writeFileSync(marker(dir, "release-host-ack"), "release");
    await host?.stop();
    await duplicate?.terminate();
    await worker?.terminate();
    peer.kill();
    await peerExit;
    if (lock.owns()) lock.release();
  }
}

export async function witnessCursorRefusal(dir: string, variant: Variant, mode: "cursorless" | "uncertain-bootstrap" | "legacy") {
  const { m, lock, boot } = await elect(dir, variant);
  const source = journal(m, boot);
  if (mode === "cursorless") source.appendBatch([{ update_id: 41, message: { text: "retained" } }]);
  const original = source.read(), stateBefore = readFileSync(boot.path);
  const offsets: number[] = [];
  let webhook = 0;
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/deleteWebhook") {
      assert.equal(body.drop_pending_updates, false);
      webhook++;
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }
    assert.equal(req.url, "/getUpdates");
    offsets.push(body.offset);
    res.statusCode = 502;
    res.end(JSON.stringify({ ok: false, error_code: 502, description: "Synthetic unconfirmed bootstrap" }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  if (mode === "legacy") boot.legacyPollingCursor = 75;
  let worker: Worker | undefined;
  try {
    const started = worker = new Worker(new URL(import.meta.url), { execArgv: ["--experimental-strip-types"], workerData: boot });
    const exit = new Promise<{ code: number; failure?: unknown }>(resolve => {
      let failure: unknown;
      started.on("error", error => { failure = error; });
      started.once("exit", code => resolve({ code, failure }));
    });
    const outcome = await Promise.race([exit, delay(7000, undefined, { ref: false })]);
    assert.ok(outcome, "refused polling source must drain naturally");
    if (mode === "legacy") {
      assert.match(String(outcome.failure), /requires prior Config-owned cursor cutover/);
      assert.deepEqual(readFileSync(boot.path), stateBefore, "legacy cursor refusal precedes the endpoint claim");
    } else if (mode === "cursorless") {
      assert.match(String(outcome.failure), /cursor is missing.*journal is non-empty/);
    } else {
      assert.equal(outcome.code, 0, String(outcome.failure));
    }
    assert.equal(webhook, mode === "uncertain-bootstrap" ? 1 : 0);
    assert.deepEqual(offsets, mode === "uncertain-bootstrap" ? [-1] : []);
    assert.deepEqual(source.read(), original, "a refused or unconfirmed bootstrap must not write a cursor or consume custody");
  } finally {
    await worker?.terminate();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    lock.release();
  }
}

const startupOriginals = [102, 103].map(id => ({ update_id: id, message: {
  message_id: id, date: 1, chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false },
  message_thread_id: targets.peer.threadId, text: id === 102 ? "comment" : "forwarded",
  ...(id === 103 ? { forward_origin: { type: "hidden_user", sender_user_name: "Fixture", date: 1 } } : {}),
} }));

async function runCustodyPeer(boot: Boot, generation: number) {
  const m = await modules(boot.variant);
  const source = journal(m, boot);
  const predecessor = boot.custody !== "startup" && generation === 1;
  const birth = m.Process.getTelegramProcessBirthIdentity(process.pid, generation);
  const peer = await connect(m, boot, "peer", {
    sessionGeneration: generation, processBirthId: birth,
    // Start the distinct receiver before the timed interval, but do not register it before the hold.
    ...(boot.custody === "late-ack" && generation === 2 ? {
      endpoint: m.Bus.getTelegramBusFollowerSocketPath("peer-replacement", boot.dir, process.platform, boot.workspace.profileName),
      async beforeRegister() {
        publish(boot.dir, "replacement-ready-to-register", "receiver started");
        await until(() => existsSync(marker(boot.dir, "replacement-release-register")) || undefined, "release replacement registration");
      },
    } : {}),
    async afterAppend(id) {
      if (predecessor || id !== 102) return;
      publish(boot.dir, "startup-committed", "before-ack");
      await until(() => existsSync(marker(boot.dir, "startup-release-ack")) || undefined, "release current receipt");
    },
    observeResponse(request, response) {
      if (request.kind !== "leader.forwardMessage" || response.kind !== "bus.ack" || !response.ok) return false;
      const id = request.delivery.sourceUpdateId;
      const original = startupOriginals.find(update => update.update_id === id);
      assert.ok(original);
      assert.deepEqual(source.read().entries.find(entry => entry.updateId === id)?.update, original,
        "The original must still exist when the recipient produces its positive ACK");
      publish(boot.dir, predecessor ? "late-ack-held" : `startup-ack-${id}`, JSON.stringify({
        requestId: request.requestId, responseId: response.requestId, generation: request.recipientRegistrationGeneration,
        position: request.forwardCommentBatchPosition, result: response.result, at: now(),
      }));
      if (predecessor) {
        // The real receiver has already admitted and created the reply. Suspend only its native write;
        // blocking this disposable OS child neither gates registration nor forges a new ACK.
        const deadline = now() + 5000;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(marker(boot.dir, "late-ack-release"))) {
          const remaining = deadline - now();
          assert.ok(remaining > 0, "fixture did not release the predecessor's exact ACK in time");
          Atomics.wait(sleeper, 0, 0, Math.min(remaining, 8));
        }
      }
      return false;
    },
  });
  try {
    publish(boot.dir, `startup-peer-${generation}`, JSON.stringify({
      pid: process.pid, birth,
      registration: peer.registrationGeneration, slot: peer.slot, endpoint: peer.endpoint,
    }));
    await until(() => existsSync(marker(boot.dir, `startup-stop-${generation}`)) || undefined, "custody peer stop");
  } finally { await peer.stop(); }
}

export async function witnessWorkerCustody(dir: string, variant: Variant, mode: NonNullable<Boot["custody"]> | "stop-refused") {
  const hostStopCase = mode === "orderly-stop" || mode === "stop-refused";
  const first = await elect(dir, variant);
  let current = first, worker: Worker | undefined;
  let workerExit: Promise<unknown[]> | undefined, fixtureError: unknown;
  const peers = new Map<number, { child: ReturnType<typeof spawn>; exit: Promise<unknown[]>; stopping: boolean; diagnostic: () => string }>();
  const originals = mode === "startup" ? startupOriginals : startupOriginals.slice(0, 1);
  const ids = originals.map(update => update.update_id);
  const cursor = ids.at(-1)!;
  const source = journal(first.m, first.boot), inbox = journal(first.m, first.boot, "peer");
  const { Bus, Locks, Threads } = first.m;
  const offsets: number[] = [];
  let provisions = 0;
  let nextPollAt: number | undefined, closedPollAt: number | undefined;
  let requestedStopAt: number | undefined, workerStopSignalAt: number | undefined;
  const api = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      switch (req.url) {
        case "/deleteWebhook":
          assert.equal(body.drop_pending_updates, false);
          return reply(true);
        case "/getUpdates":
          offsets.push(body.offset);
          if (mode !== "startup" && body.offset === 102) {
            // Keep both cold starts out of the held-reply window. The replacement listens but cannot register yet.
            while (!res.destroyed && (!existsSync(marker(dir, "startup-peer-1")) ||
                (mode === "late-ack" && !existsSync(marker(dir, "replacement-ready-to-register"))))) await delay(8);
            if (!res.destroyed) reply(originals);
          }
          if (hostStopCase && body.offset === cursor + 1) {
            nextPollAt = now();
            res.once("close", () => { closedPollAt = now(); });
          }
          return; // Hold subsequent long polls; bootstrap history is not part of this fixture.
        case "/createForumTopic":
          assert.equal(++provisions, 1);
          assert.equal(body.chat_id, chatId);
          return reply({ message_thread_id: targets.peer.threadId, name: body.name });
        case "/sendMessage":
          assert.equal(body.message_thread_id, targets.peer.threadId);
          return reply({ message_id: 501, chat: { id: chatId }, message_thread_id: targets.peer.threadId });
        default: assert.fail(`Unexpected synthetic Bot API method: ${req.url}`);
      }
    } catch (error) { fixtureError ??= error; res.destroy(); }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const fixture = new URL(import.meta.url), args = ["--experimental-strip-types"];
  const sample = <T>(read: () => T | undefined, phase: string | (() => string)) => until(() => {
    if (fixtureError) throw fixtureError;
    return read();
  }, phase);
  const readMarker = (name: string) => existsSync(marker(dir, name)) ? JSON.parse(readFileSync(marker(dir, name), "utf8")) : undefined;
  const retainedBinding = async () => {
    const { path, profile } = current.boot;
    // A registration ACK can precede the last notice write. Wait only for
    // transaction entry; never retry a decoded mismatch or a failed assertion.
    const read = () => Threads.parseTelegramWorkspaceStateSection(
      Locks.readTelegramRuntimeState(path).profiles[profile]?.workspace,
      profile,
    )?.workspaceBindings?.find(binding => binding.sessionId === "peer");
    let binding: ReturnType<typeof read>;
    await Locks.runTelegramRuntimeStatePhase(Locks.withTelegramRuntimeStateTransaction, path,
      () => { binding = read(); }, () => true, { recoverAbandoned: false });
    return binding;
  };
  const readOriginals = () => source.read().entries.map(row => row.update);
  const startWorker = () => {
    current.boot.url = url;
    current.boot.custody = mode === "stop-refused" ? "orderly-stop" : mode;
    worker = new Worker(fixture, { execArgv: args, workerData: current.boot });
    if (hostStopCase) worker.on("message", (message: { phase: string; at: number }) => {
      if (message.phase === "stop-signal") workerStopSignalAt = message.at;
    });
    worker.on("error", error => { fixtureError ??= error; });
    workerExit = once(worker, "exit");
    void workerExit.catch(() => {});
  };
  const readTransport = () => Locks.readTelegramRuntimeState(current.boot.path).profiles[current.boot.profile]?.transport;
  const stopRefusal = new Error("Fixture cannot confirm Worker drain.");
  let stopRequests = 0;
  const finishWorkerDrain = async () => {
    assert.deepEqual(await Promise.race([workerExit, delay(2000, undefined, { ref: false })]), [0],
      "Worker drains and exits without waiting for the outer relay deadline");
    worker = undefined;
  };
  const host = hostStopCase ? Locks.createTelegramLockedPollingRuntime({
    lock: first.lock,
    hasBotToken: () => true,
    startPolling: startWorker,
    async stopPolling() {
      assert.equal(++stopRequests, 1, "Host must not repeat an unresolved stop");
      const elected = readTransport();
      assert.equal(Locks.parseTelegramLockEntry(elected)?.busSocketPath, first.boot.endpoint);
      requestedStopAt = now();
      writeFileSync(marker(dir, "request-worker-stop"), "stop");
      if (mode === "stop-refused") {
        await sample(() => closedPollAt, "native long poll cancelled before host refuses drain confirmation");
        throw stopRefusal;
      }
      await finishWorkerDrain();
      assert.deepEqual(readTransport(), elected, "The exact epoch remains published when the drain port returns");
      const { probeTelegramBusEndpoint } = await load<typeof import("../../lib/bus-transport.ts")>(variant, "bus-transport");
      const probe = await probeTelegramBusEndpoint({ endpoint: first.boot.endpoint, timeoutMs: 200 });
      assert.equal(probe.reachable, false, "Native Worker endpoint is gone before host release");
    },
    updateStatus() {},
  }) : undefined;
  const stopWorker = async () => {
    current.lock.release();
    assert.deepEqual(await Promise.race([workerExit, delay(5500, undefined, { ref: false })]), [0]);
    worker = undefined;
  };
  const startPeer = async (generation: number) => {
    const { busSecret } = current.boot.owner;
    const child = spawn(process.execPath, [...args, fileURLToPath(fixture), "custody-peer", JSON.stringify(current.boot), String(generation)],
      { timeout: 16000, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 2048); });
    const diagnostic = () => {
      let detail = stderr.trim().replaceAll(token, "<fixture-token>");
      if (busSecret) detail = detail.replaceAll(busSecret, "<fixture-secret>");
      return detail ? `: ${detail}` : "";
    };
    const exit = once(child, "close"), peer = { child, exit, stopping: false, diagnostic };
    peers.set(generation, peer);
    void exit.then(([code, signal]) => {
      if (peer.stopping) return;
      // A settled child refusal (or unexpected clean exit) is not unobserved registration progress.
      fixtureError ??= new Error(`Transport Worker custody peer ${generation} exited before stop (code=${code ?? "none"}, signal=${signal ?? "none"})${diagnostic()}`);
    }, error => { fixtureError ??= error; });
    const registered = await sample(() => readMarker(`startup-peer-${generation}`), () => {
      const phase = mode === "late-ack" && generation === 2
        ? `; receiver ready=${existsSync(marker(dir, "replacement-ready-to-register"))}; registration released=${existsSync(marker(dir, "replacement-release-register"))}`
        : "";
      return `published peer registration (peer ${generation}${phase}; close unobserved)${diagnostic()}`;
    });
    assert.equal(registered.pid, child.pid);
    return registered as { pid: number; birth: string; registration: string; slot: string; endpoint: string };
  };
  const stopPeer = async (generation: number) => {
    const peer = peers.get(generation); assert.ok(peer);
    peer.stopping = true;
    writeFileSync(marker(dir, `startup-stop-${generation}`), "stop");
    assert.deepEqual(await peer.exit, [0, null], `Transport Worker custody peer ${generation} did not stop cleanly${peer.diagnostic()}`);
    peers.delete(generation);
  };
  const identity = (id: number) => Bus.createTelegramBusFollowerDeliveryIdentity({
    kind: "leader.forwardMessage", recipientBindingKey: binding(first.m, current.boot, "peer"), sourceUpdateId: id,
  });
  const assertReceipt = (ack: ReturnType<typeof readMarker>, id: number, generation: string) => {
    assert.ok(ack);
    assert.equal(ack.requestId, ack.responseId);
    assert.equal(ack.generation, generation);
    assert.equal(ack.position, undefined, "the fixture provides no pairing hint for this original");
    const { sourceUpdateId, deliveryId } = identity(id);
    assert.deepEqual(ack.result, { sourceUpdateId, deliveryId });
  };
  try {
    source.appendBatch([], 101);
    if (host) assert.equal((await host.start(first.ctx)).ok, true);
    else startWorker();
    await sample(() => offsets.includes(102) || undefined, "first Worker retained cursor");
    const preparedReplacement = mode === "late-ack" ? startPeer(2) : undefined;
    if (preparedReplacement) void preparedReplacement.catch(error => { fixtureError ??= error; });
    // Launch the predecessor without spending the replacement's existing registration budget on a serial cold start.
    const old = await startPeer(1);
    if (preparedReplacement)
      await sample(() => existsSync(marker(dir, "replacement-ready-to-register")) || undefined, "replacement receiver ready before old request");
    const originalBinding = await retainedBinding();
    assert.ok(originalBinding);
    assert.deepEqual(originalBinding.target, targets.peer);
    let predecessorSnapshot: ReturnType<typeof inbox.read> | undefined;
    if (mode === "startup") {
      await stopPeer(1);
      await stopWorker();
      assert.deepEqual(admission(first.m, first.boot).read().leases, [], "The previous Worker drained its admission before cold seeding");

      // Seed cold pending custody through the real journal, with no poller or live recipient.
      source.appendBatch(originals, cursor);
      assert.deepEqual(readOriginals(), originals);
      current = await elect(dir, variant);
      assert.equal(current.boot.owner.journalPath, first.boot.owner.journalPath);
      assert.notEqual(current.boot.owner.leaderEpoch, first.boot.owner.leaderEpoch);
      startWorker();
      await sample(() => offsets.includes(cursor + 1) && source.read().entries.filter(row => row.state === "retry-wait").length === ids.length || undefined,
        "cold pending originals retried without a registration");
      assert.deepEqual(inbox.read().entries, []);
    } else {
      const late = await sample(() => readMarker("late-ack-held"), "real predecessor receipt held before socket write");
      assertReceipt(late, cursor, old.registration);
      predecessorSnapshot = inbox.read();
      assert.deepEqual(predecessorSnapshot.entries.map(row => row.updateId), ids);
      assert.equal(source.readPollingCursor(), cursor);
      assert.equal(source.read().entries[0]?.state, "pending", "the original attempt must still be outstanding");
    }
    assert.deepEqual(readOriginals(), originals);
    assert.equal((await retainedBinding())?.bindingKey, originalBinding.bindingKey);

    if (host) {
      const before = source.read();
      const elected = readTransport();
      const { at } = readMarker("late-ack-held");
      const stopTiming = () => {
        const sinceHeld = (value: number | undefined) => value === undefined ? null : value - at;
        return { elapsedMs: now() - at, nextPollMs: sinceHeld(nextPollAt),
          stopRequestedMs: sinceHeld(requestedStopAt), workerSignalMs: sinceHeld(workerStopSignalAt), pollClosedMs: sinceHeld(closedPollAt) };
      };
      const beforeRelayDeadline = (phase: string) => {
        if (now() - at >= 850) assert.fail(`Held native relay deadline at ${phase}: ${JSON.stringify(stopTiming())}`);
      };
      await sample(() => {
        beforeRelayDeadline("awaiting long poll");
        return offsets.includes(cursor + 1) || undefined;
      }, "outstanding native long poll before stop");
      const stopped = host.stop();
      const result = mode === "stop-refused" ? assert.rejects(stopped, reason => reason === stopRefusal) : stopped;
      void result.catch(() => {});
      await sample(() => {
        beforeRelayDeadline("awaiting poll close");
        return closedPollAt;
      }, "Worker cancels native polling before the recipient ACK");
      if (mode === "stop-refused") await result;
      beforeRelayDeadline("checking held custody");
      assert.deepEqual(readTransport(), elected, "The host cannot release the exact epoch before confirmed drain");
      assert.equal(host.isSuspended(), false, "An incomplete or refused stop must not certify quiescence");
      assert.deepEqual(source.read(), before, "Stop must not turn a held receipt into settlement or retry");
      assert.ok(!existsSync(marker(dir, "stop-relay-closed")), "The relay is still draining the held recipient response");
      const releasedAt = now();
      const timing = stopTiming();
      writeFileSync(marker(dir, "late-ack-release"), "write original response");
      if (mode === "stop-refused") {
        await finishWorkerDrain();
        assert.equal(host.isSuspended(), false, "Later natural exit must not upgrade a refused stop");
        assert.deepEqual(readTransport(), elected, "Worker exit cannot release the epoch after a refused host stop");
      } else {
        assert.equal(await result, "Telegram bridge disconnected.");
        assert.ok(host.isSuspended());
        assert.deepEqual(readTransport(), { journalPath: first.boot.owner.journalPath }, "Host stop releases only the captured epoch and preserves its journal pointer");
      }
      const stoppedAfterAckMs = now() - releasedAt;
      assert.equal(stopRequests, 1);
      assert.ok(existsSync(marker(dir, "stop-relay-closed")), "The sealed outer relay closes without acknowledging custody");
      assert.deepEqual(source.read(), before, "Late ACK did not settle or reclassify the polling original");
      assert.deepEqual(inbox.read(), predecessorSnapshot, "Already accepted recipient custody is unchanged");
      assert.deepEqual(await retainedBinding(), originalBinding);
      assert.deepEqual(admission(first.m, first.boot).read().leases, []);
      assert.deepEqual(offsets, [102, cursor + 1]);
      await stopPeer(1);
      return { stoppedAfterAckMs, beforeAck: timing };
    }

    if (preparedReplacement) {
      assert.ok(!existsSync(marker(dir, "startup-peer-2")), "Prepared receiver has not registered while the old receipt was produced");
      writeFileSync(marker(dir, "replacement-release-register"), "register after old receipt is held");
    }
    const replacement = await (preparedReplacement ?? startPeer(2));
    assert.notEqual(replacement.birth, old.birth);
    assert.notEqual(replacement.registration, old.registration);
    assert.equal(replacement.slot, old.slot);
    assert.equal((await retainedBinding())?.bindingKey, originalBinding.bindingKey);
    assert.equal(provisions, 1, "fresh process reuses the retained Thread");
    if (mode === "late-ack") {
      assert.notEqual(replacement.endpoint, old.endpoint);
      assert.equal(source.read().entries[0]?.state, "pending", "replacement must precede the outstanding reply, not a timeout");
      assert.deepEqual(readOriginals(), originals);
      assert.ok(!existsSync(marker(dir, "late-ack-refused")));
      const { requestId } = readMarker("late-ack-held");
      writeFileSync(marker(dir, "late-ack-release"), "write original response");
      await sample(() => {
        const relayed = readMarker("late-ack-relayed");
        if (!relayed) return undefined;
        assert.deepEqual(relayed, { requestId, ok: true, exactReceipt: true },
          "The relay must write the exact positive ACK, not a timeout or mismatched receipt");
        return existsSync(marker(dir, "late-ack-refused")) && source.read().entries[0]?.state === "retry-wait" || undefined;
      }, "old positive reached sender and was rejected by the registration fence");
      assert.deepEqual(readOriginals(), originals, "the former generation's exact positive receipt cannot settle custody");
      assert.deepEqual(inbox.read(), predecessorSnapshot, "old durable recipient custody remains unchanged");
      await stopPeer(1);
    }
    await sample(() => existsSync(marker(dir, "startup-committed")) || undefined, "first original present in replacement journal before ACK");
    assert.deepEqual(inbox.read().entries.map(row => row.updateId), [102]);
    assert.deepEqual(readOriginals(), originals);

    if (mode === "startup") {
      // Authenticate with the current epoch, but address the original by the real superseded generation.
      const oldRequestId = randomUUID();
      const stale = await Bus.sendTelegramBusLocalEnvelope({ socketPath: replacement.endpoint, timeoutMs: 1800, envelope: {
        kind: "leader.forwardMessage", requestId: oldRequestId, auth: current.boot.owner.busSecret, recipientInstanceId: "peer",
        recipientRegistrationGeneration: old.registration, sentAtMs: Date.now(), delivery: identity(103),
        message: { ...startupOriginals[1]!.message, pi_telegram_source_update_id: 103 },
      } });
      assert.ok(stale?.kind === "bus.ack" && !stale.ok);
      assert.equal(stale.requestId, oldRequestId);
      assert.match(stale.message ?? "", /stale.*registration/i);
      assert.deepEqual(inbox.read().entries.map(row => row.updateId), [102]);
      assert.deepEqual(readOriginals(), originals, "neither recipient commit alone nor a stale request settles an original");
    } else assert.deepEqual(inbox.read(), predecessorSnapshot, "exact retry adds no second durable recipient row");

    writeFileSync(marker(dir, "startup-release-ack"), "release");
    await sample(() => source.read().entries.length === 0 || undefined, "current exact receipts settle the retained polling rows");
    assert.equal(source.readPollingCursor(), cursor);
    assert.deepEqual(inbox.read().entries.map(({ update }) => update), originals.map(({ update_id, message }) => ({
      update_id, message: { ...message, pi_telegram_source_update_id: update_id },
    })));
    for (const id of ids) assertReceipt(readMarker(`startup-ack-${id}`), id, replacement.registration);
    assert.deepEqual(offsets, [102, cursor + 1]);
    await stopPeer(2);
    await stopWorker();
  } finally {
    writeFileSync(marker(dir, "startup-release-ack"), "release");
    writeFileSync(marker(dir, "late-ack-release"), "release");
    for (const peer of peers.values()) { peer.stopping = true; peer.child.kill(); await peer.exit.catch(() => {}); }
    await worker?.terminate();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    // A refused host stop deliberately leaves its protective State row in the disposable root.
    if (mode !== "stop-refused" && current.lock.owns()) current.lock.release();
  }
}

if (!isMainThread) await runWorker(workerData as Boot);
else if (process.argv[2] === "peer") await runPeer(JSON.parse(process.argv[3]!) as Boot);
else if (process.argv[2] === "custody-peer") await runCustodyPeer(JSON.parse(process.argv[3]!) as Boot, Number(process.argv[4]));
