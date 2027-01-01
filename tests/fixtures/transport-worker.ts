/** Native Worker, hosting client, and separate peer for the elected transport witness. Zones: test infrastructure, telegram */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { createServer, type RequestListener } from "node:http";
import { observeHeldRelay } from "./worker-relay.ts";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { TelegramBusEnvelope } from "../../lib/bus.ts";
import type { TelegramLockEntry } from "../../lib/locks.ts";
import type { TelegramTarget } from "../../lib/target.ts";
import type { TelegramSessionReplacementIntent } from "../../lib/threads.ts";

export type Variant = "source" | "dist";
const token = "123:synthetic";
const chatId = 7;
const targets = { host: { chatId, threadId: 11 }, peer: { chatId, threadId: 12 } };
type Client = keyof typeof targets;
interface Boot {
  variant: Variant;
  hostClient: import("../../lib/transport-worker.ts").TelegramTransportWorkerBoot["hostClient"];
  dir: string;
  path: string;
  profile: string;
  owner: TelegramLockEntry;
  endpoint: string;
  url: string;
  workspace: { botToken: string; botId?: number; botUsername: string; operatorUserId?: number; displayMode: "letters"; profileName?: string };
  explicitConnect?: boolean;
  refuseClassicListen?: "retry" | "stop-retry";
  duplicate?: boolean;
  holdStartup?: "listener" | "failure" | "pre-mode";
  holdPairing?: true;
  pollEntry?: Int32Array;
  modeReturn?: Int32Array;
  routingPublication?: "interrupt" | "recover" | "cancel-ack-lost";
  custody?: "startup" | "late-ack" | "lost-ack" | "orderly-stop";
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
    Polling: await load<typeof import("../../lib/polling.ts")>(variant, "polling"),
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
type WorkerBoot = Boot & { stopCell: SharedArrayBuffer; classicClientSecret?: string };
function launchWorker(m: Modules, boot: Boot, stopCell = m.Transport.createTelegramTransportWorkerStop().buffer) {
  const workerData: WorkerBoot = { ...boot, stopCell, classicClientSecret: randomUUID() };
  if ((!boot.custody && !boot.holdStartup) || boot.custody === "startup") {
    // Run the actual entry, preloading only the synthetic network boundary before it evaluates.
    return new Worker(m.Transport.getTelegramTransportWorkerEntry(), {
      execArgv: ["--experimental-strip-types", "--import", `${import.meta.url}?loopback`],
      workerData: { ...workerData, agentDir: boot.dir, legacyPollingCursor: boot.legacyPollingCursor },
    });
  }
  return new Worker(new URL(import.meta.url), { execArgv: ["--experimental-strip-types"], workerData });
}
function createWorkerFixtureServer(listener: RequestListener, capability: boolean | "missing" | "foreign" | RequestListener = true) {
  return createServer((req, res) => {
    if (req.url !== "/getMe") return listener(req, res);
    if (typeof capability === "function") return capability(req, res);
    req.resume();
    res.end(JSON.stringify({ ok: true, result: {
      id: capability === "foreign" ? 124 : 123, is_bot: true, first_name: "Fixture",
      ...(capability === "missing" ? {} : { has_topics_enabled: capability === true }),
    } }));
  });
}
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
    Bus.TELEGRAM_BUS_CAPABILITY_UNIFIED_INPUT,
    Bus.TELEGRAM_BUS_CAPABILITY_DURABLE_FOLLOWER_ADMISSION,
    Bus.TELEGRAM_BUS_CAPABILITY_GUARDED_API_AUTHORITY,
    Bus.TELEGRAM_BUS_CAPABILITY_API_REGISTRATION_AUTHORITY,
    Bus.TELEGRAM_BUS_CAPABILITY_WORKSPACE_THREAD_RENAME,
    Bus.TELEGRAM_BUS_CAPABILITY_WORKSPACE_FOLLOWER_AUTO_CONNECT,
    Bus.TELEGRAM_BUS_CAPABILITY_SESSION_REPLACEMENT_INTENT,
    Bus.TELEGRAM_BUS_CAPABILITY_THREAD_DISPLAY_MODE,
    Bus.TELEGRAM_BUS_CAPABILITY_DIRECTORY_DISPLAY_FORMAT,
    Bus.TELEGRAM_BUS_CAPABILITY_BINDING_EVICTION_READER,
    Bus.TELEGRAM_BUS_CAPABILITY_CONNECT_RECOVERY,
    Bus.TELEGRAM_BUS_CAPABILITY_LIVE_CONNECTION_EVICTION,
    Bus.TELEGRAM_BUS_CAPABILITY_SLOT_JOURNAL_RETIREMENT,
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

function legacyJournal(m: Modules, boot: Pick<Boot, "dir" | "path" | "owner" | "workspace">, client?: Client) {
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

function inputOptions(m: Modules, boot: Boot) {
  const path = boot.owner.journalPath!;
  return {
    path, profileName: boot.workspace.profileName, version: m.Journal.TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    botIdentity: m.Journal.createTelegramUpdateJournalBotIdentity({ botToken: token }),
    sourceAccess: m.Journal.telegramJournalSourceAccess(path),
    withSourceSerialization: m.Journal.createTelegramJournalSourceSerialization(() =>
      m.Journal.getTelegramJournalSourceMutexPath(m.Paths.resolveTelegramRuntimeDir(boot.dir))),
    withWriterAdmission<T>(operation: () => T) { return operation(); },
  } as const;
}

function journal(m: Modules, boot: Boot) {
  const view = m.Journal.createTelegramUnifiedInputJournalView(inputOptions(m, boot));
  // A journal-only observation needs no State loan. Nested source entry is try-only.
  const read = view.readSnapshot;
  const recipient = (client: Client) => ({
    read(snapshot = read()) {
      const entries = snapshot.entries.filter(row => row.inputClaim?.recipientBindingKey === binding(m, boot, client));
      return { entries: entries.map(row => ({ ...row, update: row.inputClaim!.executionUpdate! })) };
    },
  });
  return { ...view, read, recipient, readPollingCursor: () => read().acceptedThroughUpdateId };
}

// Only disposable fixtures seed cold polling packets. Clients never append a copy.
function seedPolling(m: Modules, boot: Boot, current: () => boolean, clock = Date.now) {
  const native = Date.now;
  // Admission and chooser publication must share the same historical clock.
  const seed = <T>(run: () => T) => {
    try {
      Date.now = clock;
      return m.Locks.withTelegramRuntimeStateTransaction(boot.path, run);
    } finally { Date.now = native; }
  };
  const view = seed(() => m.Journal.prepareTelegramUnifiedPollingSource(inputOptions(m, boot), current));
  return { ...view, read: view.readSnapshot,
    appendBatch(updates: readonly import("../../lib/journal.ts").TelegramJournaledUpdate[], cursor: number) {
      const expectedCursor = view.readSnapshot().acceptedThroughUpdateId;
      // A live Worker reader can win the source mutex after the cursor read.
      // Release State and restore the clock between pre-entry attempts.
      return m.Journal.runTelegramJournalStatePhase(seed, current, () => view.appendPollingBatch({
        updates, cursor, expectedCursor, isCurrent: current, withPairingAdmission: publish => publish(false),
        evidence: updates.map(m.Polling.pollingDigest),
      }));
    },
  };
}

async function installLoopback(boot: Boot) {
  // Hold native exit only after real teardown has exhausted the Worker's event loop.
  const gate = boot.pollEntry;
  if (gate?.length === 2) process.once("beforeExit", () => {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
    assert.notEqual(Atomics.wait(gate, 1, 1, 3000), "timed-out");
  });
  const Api = await load<Modules["Api"]>(boot.variant, "telegram-api");
  assert.match(boot.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const nativeFetch = globalThis.fetch;
  function loopback(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    const prefix = `/bot${token}/`;
    assert.equal(url.origin, "https://api.telegram.org");
    assert.ok(url.pathname.startsWith(prefix), "only this synthetic bot can reach loopback transport");
    const gate = boot.pollEntry;
    if (gate && url.pathname.endsWith("/getUpdates") && Atomics.load(gate, 0) !== 4)
      Atomics.store(gate, 0, -1);
    const request = nativeFetch(`${boot.url}/${url.pathname.slice(prefix.length)}`, init);
    const modeReturn = boot.modeReturn;
    if (modeReturn && url.pathname.endsWith("/getMe")) return request.then(async response => {
      // The response is complete, but the API's post-response authority check has not run.
      const bytes = await response.arrayBuffer();
      Atomics.store(modeReturn, 0, 1);
      assert.notEqual(Atomics.wait(modeReturn, 0, 1, 2000), "timed-out");
      return new Response(bytes, { status: response.status, headers: response.headers });
    });
    if (!gate || !url.pathname.endsWith("/deleteWebhook")) return request;
    return request.then(response => {
      // The next State entry is the first getUpdates issuance. Observe its actual SQLite
      // close while the sibling owns the mutex, not merely a polling phase change.
      const prototype = process.getBuiltinModule("node:sqlite")!.DatabaseSync.prototype;
      const close = prototype.close;
      prototype.close = function () {
        const state = this.location()?.endsWith("state.json.mutex.sqlite");
        close.call(this);
        if (!state) return;
        prototype.close = close;
        Atomics.store(gate, 0, 3);
        Atomics.notify(gate, 0);
      };
      Atomics.store(gate, 0, 1);
      assert.notEqual(Atomics.wait(gate, 0, 1, 2000), "timed-out", "sibling did not enter State");
      return response;
    });
  }
  globalThis.fetch = loopback;
  Api.setTelegramApiHttpsFetchForTesting(loopback);
}

async function runWorker(boot: WorkerBoot) {
  await installLoopback(boot);
  // Shorten only the retry witness's probe cadence, never the listener backoff.
  const dist = boot.variant === "dist";
  const worker = new URL(dist ? "../../dist/lib/transport-worker.js" : "../../lib/transport-worker.ts", import.meta.url);
  const polling = dist ? "./polling.js" : "./polling.ts";
  const hook = boot.refuseClassicListen === "retry" ? registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== worker.href || specifier !== polling) return next(specifier, context);
      const source = `export * from ${JSON.stringify(new URL(polling, worker).href)};
        export const TELEGRAM_THREAD_CAPABILITY_MONITOR_INTERVAL_MS = 2000;`;
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    },
  }) : undefined;
  const m = await modules(boot.variant).finally(() => hook?.deregister());
  const { Transport } = m;
  const stop = Transport.observeTelegramTransportWorkerStop(boot.stopCell);
  const input = { ...boot, agentDir: boot.dir, legacyPollingCursor: boot.legacyPollingCursor };
  if (boot.refuseClassicListen) {
    // Only the elected isolate listens here. Refuse its first replacement bind
    // before native issuance; leave both the old and retried listeners real.
    let binds = 0;
    Server.prototype.listen = new Proxy(Server.prototype.listen, {
      apply(listen, server: Server, args) {
        if (typeof args[0] === "string" && ++binds === 2) {
          publish(boot.dir, "classic-refused", String(now()));
          queueMicrotask(() => server.emit("error", Object.assign(new Error("Fixture exhausted descriptors"),
            { code: "EMFILE", syscall: "listen" })));
          return server;
        }
        if (binds === 3) publish(boot.dir, "classic-retry", String(now()));
        return Reflect.apply(listen, server, args);
      },
    });
  }
  if (boot.routingPublication) {
    // Intercept the actual consolidated State publication, not journal disposal or an API return.
    const watched = boot.routingPublication === "cancel-ack-lost" ? [5] : [1, 2];
    const rename = fs.renameSync;
    const cancelled = (path: string, id: number) => {
      const workspace = JSON.parse(readFileSync(path, "utf8")).profiles.default.workspace;
      return m.Threads.parseTelegramWorkspaceStateSection(workspace, "default")?.workspaceRestore?.temporaryThreads
        ?.some(tab => tab.source.updateId === id && tab.cancelledInputs?.length);
    };
    fs.renameSync = (from, to) => {
      if (to !== boot.path) return rename(from, to);
      const changed = watched.find(id => cancelled(String(from), id) && !cancelled(boot.path, id));
      if (!changed) return rename(from, to);
      if (boot.routingPublication === "recover") {
        rename(from, to);
        publish(boot.dir, "expiry-recovered", String(changed));
        return;
      }
      const interruption = `routing-interrupt-${changed}`;
      if (existsSync(marker(boot.dir, interruption))) return rename(from, to);
      if (changed !== 1) rename(from, to);
      publish(boot.dir, interruption, changed === 1 ? "before" : "after");
      throw new Error("Interrupted Workspace routing publication");
    };
    syncBuiltinESMExports();
  }
  if ((boot.workspace.profileName || boot.explicitConnect) && !boot.duplicate && !boot.custody && !boot.holdStartup) {
    // Hold actual staging before the guarded atomic Config rename, not a surrogate receipt callback.
    const chmod = fs.chmodSync;
    if (boot.holdPairing) {
      fs.chmodSync = (path, mode) => {
        chmod(path, mode);
        if (!String(path).startsWith(`${join(boot.dir, "telegram.json")}.tmp-`)) return;
        publish(boot.dir, "pairing-staged", "staged");
        const deadline = now() + 2000, wait = new Int32Array(new SharedArrayBuffer(4));
        while (!stop.isRequested() && now() < deadline) Atomics.wait(wait, 0, 0, 5);
        assert.ok(stop.isRequested(), "Pairing staging was not cancelled");
      };
      syncBuiltinESMExports();
    }
    try { await Transport.runTelegramTransportWorker(input, stop); }
    finally { if (boot.holdPairing) { fs.chmodSync = chmod; syncBuiltinESMExports(); } }
    return;
  }
  const restoreRelay = boot.custody === "late-ack" ? observeHeldRelay(m.Bus.parseTelegramBusEnvelope, boot.dir) : undefined;
  if (boot.duplicate) await until(() => existsSync(marker(boot.dir, "allow-duplicate-claim")) || undefined,
    "winner registered before competing claim");
  if (boot.custody === "orderly-stop") stop.signal.addEventListener("abort", () => {
    parentPort!.postMessage({ phase: "stop-signal", at: now() });
  }, { once: true });
  const holdStartup = (phase: string) => {
    writeFileSync(marker(boot.dir, "startup-held"), phase);
    const deadline = now() + 5000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(marker(boot.dir, "startup-release")) && now() < deadline) {
      if (stop.isRequested() && !existsSync(marker(boot.dir, "startup-stop-seen")))
        writeFileSync(marker(boot.dir, "startup-stop-seen"), "requested");
      Atomics.wait(wait, 0, 0, 5);
    }
  };
  try {
    await Transport.runTelegramTransportWorker(input, stop, () => {
      assert.ok(!boot.duplicate, "duplicate Worker entered composition");
      if (boot.holdStartup === "failure" || boot.holdStartup === "pre-mode") {
        holdStartup("composition");
        if (boot.holdStartup === "failure") throw new Error("Unrelated Worker startup failure after claim.");
      }
      return {
        bus: {
          ...(boot.custody === "lost-ack" && !boot.explicitConnect ? {
            followerPruneIntervalMs: 50,
            getNowMs: () => Date.now() + (existsSync(marker(boot.dir, "peer-exited")) ? 60_000 : 0),
          } : {}),
          recordRuntimeEvent(category, error, details) {
            if (details?.phase === "worker-transport-ended") {
              publish(boot.dir, "worker-transport-ended", JSON.stringify(details));
              throw new Error("Fixture recorder interrupted after transport loss");
            }
            if (boot.custody === "lost-ack" && details?.phase === "follower-confirmed-dead-preserved")
              publish(boot.dir, "peer-preserved", "observed");
            if (boot.holdStartup === "listener" && details?.phase === "leader-server-started") holdStartup("native-listener");
            if (details?.phase === "transport-settlement-wait" && details.guard === "source" &&
                (details.updateId === 104 || (boot.custody === "late-ack" && details.updateId === 102)))
              publish(boot.dir, "source-contended", String(details.updateId));
            recordFailure(category, error, details);
            if (boot.custody === "late-ack" && details?.phase === "foreign-update-forward-rejected" &&
                details.failureClass === "transport-failed" && details.sourceUpdateId === 102 &&
                typeof error === "string" && error.includes("Original transport recipient changed"))
              publish(boot.dir, "late-ack-refused", "registration-replaced");
            if (boot.custody === "orderly-stop" && details?.phase === "foreign-update-forward-rejected" &&
                details.failureClass === "acknowledgement-missing" && details.sourceUpdateId === 102)
              publish(boot.dir, "stop-relay-closed", "no-ack");
          },
          protocolIdentity: Transport.getTelegramTransportWorkerProtocol(),
        },
        groupIngress: {
          getProfileAccess: () => ({ groups: [-70, -71].map(chatId => ({ chatId, enabled: true, history: { enabled: true } })) }),
          ...(boot.workspace.profileName ? {} : { wantsGroupMessages: (chatId: number) => chatId === -71 }),
        },
      };
    });
    assert.ok(!boot.duplicate, "duplicate Worker unexpectedly ran");
  } catch (error) {
    if (!boot.duplicate) throw error;
    assert.match(String(error), /endpoint is already claimed/);
    writeFileSync(marker(boot.dir, "duplicate-refused"), "refused");
  } finally {
    restoreRelay?.();
  }
}

type ForwardResponseObserver = NonNullable<Parameters<Modules["Follower"]["createTelegramBusForwardedUpdateReceiverRuntime"]>[0]["shouldDropResponse"]>;

async function connect(m: Modules, boot: Boot, client: Client, custody?: {
  sessionGeneration: number;
  processBirthId: string;
  beforeRegister?: () => Promise<void>;
  beforeHeartbeat?: () => Promise<void>;
  afterAppend?: (id: number) => Promise<void>;
  observeResponse?: ForwardResponseObserver;
  endpoint?: string;
}, hosting?: ReturnType<Modules["Transport"]["startTelegramTransportWorker"]>, activation?: {
  config: Pick<ReturnType<typeof import("../../lib/config.ts").createTelegramConfigStore>, "observePairedOwner" | "getAllowedUserId">;
  host?: ReturnType<Modules["Transport"]["createTelegramTransportWorkerHost"]>;
  onWaitingPairing?: () => void;
  onRegistered?: () => void | Promise<void>;
  registered?: Promise<void>;
}, beforeHostAck?: () => void) {
  const classic = hosting && await hosting.currentMode() === "classic";
  const target: TelegramTarget = classic ? { chatId } : targets[client];
  let auth = boot.owner.busSecret;
  let registrationGeneration: string = randomUUID();
  const { profileName } = boot.workspace;
  const recipientKey = binding(m, boot, client);
  const endpoint = custody?.endpoint ?? m.Bus.getTelegramBusFollowerSocketPath(client, boot.dir, process.platform, profileName);
  const source = journal(m, boot), inbox = source.recipient(client);
  const sessionGeneration = custody?.sessionGeneration ?? 1;
  const processBirthId = custody?.processBirthId ?? m.Process.getTelegramProcessBirthIdentity(process.pid, sessionGeneration);
  const lock = m.Locks.createTelegramLockRuntime({ statePath: boot.path, key: boot.profile, instanceId: client });
  const registeredOwner = { ...boot.owner, busSocketPath: boot.endpoint };
  const getOwner = () => ({ instanceId: client, processId: process.pid, processBirthId, sessionGeneration });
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
  const state = m.Follower.createTelegramBusFollowerRegistrationState();
  const published = () => classic ? state.isRegistered() && state.getGeneration() === registrationGeneration
    : !!slot && target.threadId !== undefined && store.hasPublishedFollowerBinding({
      instanceId: client, cwd: workspaceCwd, sessionId: client, profileKey: recipientKey, target: { ...target, threadId: target.threadId }, slot,
    }, true);
  const send = async (envelope: TelegramBusEnvelope) => m.Bus.sendTelegramBusLocalEnvelope({
    socketPath: boot.endpoint, envelope: { auth, ...envelope }, timeoutMs: 2000,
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
      const snapshot = source.read();
      if (id === 118 || id === 120) {
        const running = inbox.read(snapshot).entries.filter(row => row.inputClaim?.phase === "running" && row.updateId >= 118);
        assert.deepEqual(running.map(row => row.updateId), id === 118 ? [118] : [118, 120], "Peer inputs cannot overtake one another");
        assert.deepEqual(source.recipient("host").read(snapshot).entries.map(row => row.updateId), [104]);
      }
      const original = snapshot.entries.find(entry => entry.updateId === id);
      assert.ok(original?.inputClaim?.phase === "running");
      assert.equal(original.inputClaim.owner.processId, process.pid);
      assert.equal(original.inputClaim.recipientBindingKey, recipientKey);
      if (id === 120) assert.ok(existsSync(marker(boot.dir, "isolation-ack-118")));
      const carrier = original.update.message;
      assert.ok(carrier && typeof carrier === "object");
      assert.deepEqual(request.message, { ...carrier, pi_telegram_source_update_id: id });
      if (id === 104) beforeHostAck?.();
      publish(boot.dir, `isolation-ack-${id}`, "exact-positive-before-write");
      return false;
    },
    getAuthSecret: () => auth,
    getRegistrationGeneration: () => registered ? registrationGeneration : undefined,
    getRecipientBindingKey: () => recipientKey, getContext: () => client,
    getConfirmedRecipientTarget: () => target, getSessionId: () => client,
    captureAppendAuthority: () => () => registered && published(),
    durableAdmission: m.Follower.createTelegramBusFollowerDurableAdmissionRuntime<string>({
      source: { lock, registeredOwner, stateTransaction: m.Locks.withTelegramRuntimeStateTransaction,
        journal: inputOptions(m, boot) }, getOwner,
      async signalWorker(_ctx, wake) {
        assert.ok(await wake(async ([update], claims) => {
          const id = update!.update_id;
          assert.equal(claims[0]!.expectedClaim.phase, "running");
          assert.equal(claims[0]!.expectedClaim.owner.processBirthId, processBirthId);
          assert.equal(claims[0]!.expectedClaim.owner.sessionGeneration, sessionGeneration);
          assert.equal(existsSync(m.Paths.resolveTelegramSessionJournalPath(client, recipientKey, boot.dir, profileName)), false);
          if (custody) return custody.afterAppend?.(id);
          if (client === "host" && id === 104) {
            const original = source.read().entries.find(entry => entry.updateId === id);
            assert.deepEqual(original?.inputClaim, claims[0]!.expectedClaim);
            publish(boot.dir, "host-104-committed", JSON.stringify(original));
            await until(() => existsSync(marker(boot.dir, "release-host-ack")) || undefined, "release original host receipt");
          }
          const ids = inbox.read().entries.map(entry => entry.updateId);
          const expected = classic ? [102, 105] : client === "peer" ? [102, 103, 118, 120] : hostAdmissionIds(profileName);
          assert.deepEqual(ids, expected.slice(0, ids.length));
          if (client === "peer" ? ids.length === 2 : ids.length === expected.length)
            publish(boot.dir, `${client}-admitted`, JSON.stringify({ at: now(), ids }));
        }));
      },
    }),
  });
  const registration = hosting && m.Follower.createTelegramBusFollowerRegistrationRuntime({
    instanceId: client, protocolIdentity: protocol(m), createRequestId: randomUUID,
    registrationState: state, getProfileKey: () => recipientKey, getActiveProfileName: () => profileName,
    getSessionId: () => client, getSessionGeneration: () => 1, getFollowerBusSocketPath: () => endpoint,
    getProcessBirthId: () => m.Process.getTelegramProcessBirthIdentity(process.pid, 1),
    startReceiving: receiver.start, stopReceiving: receiver.stop,
    setActiveAuthSecret(value) { auth = value; },
  });
  if (!registration) await receiver.start();
  try {
    if (custody?.beforeRegister) await custody.beforeRegister();
    const register: TelegramBusEnvelope = { kind: "follower.register", requestId: registrationGeneration,
      ...(boot.explicitConnect ? { recoverConnection: true, demandNewConnection: true } : {}), registration: {
      instanceId: client, registrationGeneration, cwd,
      connectedAtMs: Date.now(), profileKey: recipientKey,
      protocol: protocol(m), busSocketPath: endpoint, pid: process.pid, sessionId: client,
      sessionGeneration: custody?.sessionGeneration ?? 1,
      processBirthId,
    } };
    if (!custody) {
      const refused = await send({ ...register, auth: "wrong" });
      assert.equal(refused?.kind === "bus.ack" && refused.ok, false);
      if (target.threadId !== undefined)
        assert.equal(store.getWorkspaceBindingByTarget({ ...target, threadId: target.threadId }, client), undefined);
    }
    let apiRegistrationIncarnation: string | undefined;
    if (hosting && registration) {
      if (activation) {
        if (activation.host) {
          assert.equal(await activation.host.activateHost({
            ctx: { cwd }, registration, config: activation.config, waitForPairing: true, pollIntervalMs: 10,
            ...(activation.onRegistered ? { onRegistered: activation.onRegistered } : {}),
          }), "waiting-pairing");
          activation.onWaitingPairing?.();
          await activation.registered;
        } else assert.equal(await hosting.activateHost({ cwd }, registration, activation.config,
          { recoverConnection: boot.explicitConnect }), "registered");
      } else assert.equal(await hosting.registerHost({ cwd }, registration), true);
      assert.ok(state.isRegistered());
      assert.deepEqual(state.getTarget(), target);
      slot = state.getSlot();
      registrationGeneration = state.getGeneration()!;
      apiRegistrationIncarnation = state.capturePublicationRegistration?.()?.apiIncarnation;
    } else {
      const restoring = boot.custody === "startup" && custody?.sessionGeneration === 2;
      if (restoring) {
        const requestId = randomUUID();
        const refused = await send({ kind: "follower.restoreWorkspace", requestId,
          registration: { ...register.registration, registrationGeneration: requestId, sessionId: "unremembered" } });
        assert.ok(refused?.kind === "bus.ack" && !refused.ok && refused.error?.code === "workspace-binding-unavailable",
          JSON.stringify(refused));
      }
      const ack = await send(restoring ? { ...register, kind: "follower.restoreWorkspace" } : register);
      assert.ok(ack?.kind === "bus.ack" && ack.ok, JSON.stringify(ack));
      const assigned = ack.result as { chatId: number; threadId: number; slot: string; apiRegistrationIncarnation: string };
      assert.deepEqual({ chatId: assigned.chatId, threadId: assigned.threadId }, target);
      slot = assigned.slot;
      apiRegistrationIncarnation = assigned.apiRegistrationIncarnation;
    }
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
    await custody?.beforeHeartbeat?.();
    const tick = await heartbeat();
    assert.equal(tick?.kind === "bus.ack" && tick.ok, true);
    assert.ok(apiRegistrationIncarnation);
    const callApi = (method: string, body: Record<string, unknown>, guarded = true) => send({
      kind: "follower.callApi", requestId: randomUUID(), instanceId: client,
      registrationGeneration, ...(guarded ? { apiRegistrationIncarnation } : {}), method: "call", sentAtMs: Date.now(),
      args: [method, body, { maxAttempts: guarded ? 1 : 3, retrySafety: "non-idempotent" }],
    });
    const sendMessage = (text: string, thread = target.threadId, guarded = true) =>
      callApi("sendMessage", { chat_id: chatId, message_thread_id: thread, text }, guarded);
    const renameThread = () => send({
      kind: "follower.renameThread", requestId: randomUUID(), auth, instanceId: client, registrationGeneration,
      target: { ...target, threadId: target.threadId! }, threadName: "Renamed", sentAtMs: Date.now(),
    });
    const resetThreadName = () => send({
      kind: "follower.resetThreadName", requestId: randomUUID(), auth, instanceId: client, registrationGeneration,
      target: { ...target, threadId: target.threadId! }, sentAtMs: Date.now(),
    });
    const setThreadDisplayMode = (mode: "names" | "letters") => send({
      kind: "follower.setThreadDisplayMode", requestId: randomUUID(), auth, instanceId: client, registrationGeneration, mode,
    });
    const publishSessionReplacement = (intent: TelegramSessionReplacementIntent) => send({
      kind: "follower.publishSessionReplacement", requestId: randomUUID(), auth, instanceId: client,
      registrationGeneration, intent, sentAtMs: Date.now(),
    });
    if (!custody && target.threadId !== undefined) {
      for (const thread of [target.threadId + 100, target.threadId]) {
        const answer = await sendMessage("proof", thread);
        assert.equal(answer?.kind === "bus.ack" && answer.ok, thread === target.threadId, JSON.stringify(answer));
      }
      const unknown = await sendMessage("unconfirmed-effect", target.threadId, false);
      assert.ok(unknown?.kind === "bus.ack" && !unknown.ok);
      assert.deepEqual(unknown.error, { code: "commit-unknown", method: "sendMessage" });
    }
    return { inbox, sendMessage, callApi, registrationGeneration, slot, endpoint, renameThread,
      resetThreadName, setThreadDisplayMode, publishSessionReplacement,
      threadCapability: () => state.getRelayedThreadCapability(),
      stop() { registered = false; registration?.stop(); return receiver.stop(); } };
  } catch (error) {
    registration?.stop();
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
  const api = createWorkerFixtureServer(async (req, res) => {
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
          message: { message_id: id, date: 1, from, text, chat: { id: groupId, type: "supergroup" } } });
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
    // The parent owns the service lifetime, including the host stall and revocation.
    while (!existsSync(marker(boot.dir, "stop-peer"))) await delay(10);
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
  let ownerWrites = 0;
  const lock = Locks.createTelegramLockRuntime({
    key: profile, statePath: path, journalRoot: Paths.resolveTelegramTempDir(dir), instanceId: "host", busSecret: randomUUID(),
    statePublication: { onPublicationBoundary(phase) { if (phase === "before-write") ownerWrites++; } },
    legacyLocksPath: Paths.resolveLegacyTelegramOwnersPath(dir),
    createJournalPath: () => Paths.resolveTelegramSessionPollingJournalPath("host", dir, profileName),
  });
  const ctx = { cwd: dir };
  const acquired = lock.acquire(ctx);
  assert.ok(acquired.ok);
  const workspace = { botToken: token, botUsername: "fixture_bot", operatorUserId: chatId, displayMode: "letters", profileName } as const;
  const boot: Boot = { variant, dir, path, profile, owner: acquired.lock, endpoint, url: "", workspace,
    hostClient: { sessionId: "host", sessionGeneration: 1, bindingKey: binding(m, { workspace }, "host") } };
  return { m, lock, ctx, boot, getOwnerWrites: () => ownerWrites };
}

// Unknown interest retains both background messages. A scoped subscription retains
// only its group. Neither the owner command nor mention may go to the peer.
function hostAdmissionIds(profileName?: string) {
  return [104, ...(profileName ? [105] : []), 106, 107, 109, 110, 111, 114, 116, 117, 119];
}

export async function witness(dir: string, variant: Variant, profileName?: string) {
  const { m, lock, ctx, boot, getOwnerWrites } = await elect(dir, variant, profileName);
  const { Locks } = m;
  const { path, profile, endpoint } = boot;
  const directPoll = lock.capturePollingOwner({ get: () => ctx, getGeneration: () => 1, isCurrent: () => true });
  assert.ok(directPoll());
  const source = journal(m, boot);
  writeFileSync(join(dir, "telegram.json"), JSON.stringify({ activeProfile: profileName, profiles: {
    [profileName ?? "default"]: { botToken: token, allowedUserId: chatId, access: {
      groups: [-70, -71].map(id => ({ chatId: id, enabled: true })),
    } },
  } }), { mode: 0o600 });
  if (profileName) legacyJournal(m, boot).appendBatch([], 101);
  const fixture = new URL(import.meta.url);
  const args = ["--experimental-strip-types"];
  const peer = spawn(process.execPath, [...args, fileURLToPath(fixture), "peer", JSON.stringify(boot)], { timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
  // The dot reporter drops inherited child stderr. Keep only a known phase and fixture locations.
  let stderr = "";
  peer.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  const peerDiagnostic = () => [
    stderr.match(/Transport Worker fixture timed out: host setup before stall/)?.[0],
    ...new Set(stderr.match(/transport-worker\.ts:\d+:\d+/g)),
  ].filter(Boolean).join(" ");
  const peerExit = once(peer, "close");
  let peerFailure: Error | undefined;
  void peerExit.then(([code, signal]) => {
    peerFailure ??= new Error(`Transport peer exited before admission (code=${code}, signal=${signal}) ${peerDiagnostic()}`);
  }, error => { peerFailure = error; });
  let worker: ReturnType<Modules["Transport"]["startTelegramTransportWorker"]> | undefined;
  let duplicate: typeof worker, host: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    boot.url = await until(() => existsSync(marker(dir, "url")) ? readFileSync(marker(dir, "url"), "utf8") : undefined, "synthetic API");
    const launch = (candidate = boot) => m.Transport.startTelegramTransportWorker({
      entry: fixture, boot: { ...candidate, agentDir: dir, legacyPollingCursor: undefined }, protocol: protocol(m), timeoutMs: 6000,
      currentOwner() {
        const state = lock.getState();
        return state.kind === "active-here" ? state.lock : undefined;
      },
    });
    const cancelled = launch();
    await Promise.all([cancelled.stop(), assert.rejects(cancelled.ready, /stopped or expired/)]);
    assert.equal(cancelled.getExitCode(), 0);
    assert.ok(directPoll(), "Pre-claim cancellation cannot delegate the election");
    // Both launches see the unclaimed election. Only the winner serves probes while the other is held.
    duplicate = launch({ ...boot, duplicate: true });
    const competingReady = duplicate.ready.then(() => true, () => false);
    worker = launch();
    assert.equal(await worker.ready, "threaded");
    assert.throws(launch, /fresh election/, "A claimed endpoint cannot qualify a second launch");
    // The Worker can publish other State sections concurrently. Attribute writes to the incumbent itself.
    const transport = () => Locks.readTelegramRuntimeState(path).profiles[profile]?.transport;
    const delegated = transport(), beforeRefresh = getOwnerWrites();
    assert.ok(beforeRefresh > 0, "the incumbent published the election");
    assert.equal(Locks.parseTelegramLockEntry(delegated)?.busSocketPath, endpoint);
    assert.ok(lock.refresh(ctx), "the host still owns its election");
    assert.equal(getOwnerWrites(), beforeRefresh, "incumbent refresh must not stage a write");
    assert.ok(isDeepStrictEqual(transport(), delegated), "the delegated transport must remain intact");
    assert.ok(!directPoll(), "the incumbent polling grant cannot survive Worker claim");
    assert.equal(await lock.commitEndpointPublication(() => assert.fail("incumbent endpoint publication")), false);
    const localPublication = lock.publishStateSectionIfOwned!("workspace", () => assert.fail("incumbent Workspace publication"), { isCurrent: () => true });
    assert.deepEqual(localPublication, { committed: false });
    let blocker: import("node:sqlite").DatabaseSync | undefined;
    host = await connect(m, boot, "host", undefined, worker, undefined, () => {
      if (profileName) return; // Named profiles exercise the uninstrumented production entry.
      blocker = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(
        m.Journal.getTelegramJournalSourceMutexPath(m.Paths.resolveTelegramRuntimeDir(dir)));
      // The peer ACK precedes its journal settlement. Let that writer leave before
      // injecting contention, or the fixture itself can reject the host ACK.
      blocker.exec("PRAGMA busy_timeout = 250; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    });
    writeFileSync(marker(dir, "allow-duplicate-claim"), "claim");
    await assert.rejects(duplicate.exited, /without confirmed drain/);
    assert.equal(duplicate.getExitCode(), 0);
    assert.equal(await competingReady, false, "The winner's authenticated probe cannot qualify a competing isolate");
    assert.ok(existsSync(marker(dir, "duplicate-refused")));
    await until(() => source.readPollingCursor() === 101 || undefined, "bootstrap or retained cursor");
    assert.deepEqual(source.read().entries, [], "history cannot enter the polling journal during bootstrap");
    const stalledAt = now();
    writeFileSync(marker(dir, "stall"), "go");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2400);
    const resumedAt = now();
    const peerAdmission = await until(() => {
      if (!worker?.isRunning()) throw new Error(`Transport Worker stopped before peer admission (code=${worker?.getExitCode()})`);
      if (peerFailure) throw peerFailure;
      if (existsSync(marker(dir, "peer-admitted"))) return JSON.parse(readFileSync(marker(dir, "peer-admitted"), "utf8"));
    }, () => `peer durable append (registered=${existsSync(marker(dir, "peer-ready"))}, cursor=${source.readPollingCursor()})`);
    assert.deepEqual(peerAdmission.ids, [102, 103]);
    assert.ok(peerAdmission.at >= stalledAt && peerAdmission.at < resumedAt, "peer admission must commit during the real host stall");
    assert.deepEqual(host.inbox.read().entries, [], "peer claims cannot authorize the host");
    assert.equal(source.readPollingCursor(), 103);
    const peerInbox = source.recipient("peer");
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
    // The peer proves each ordered ACK under the same journal mutex. Don't compete
    // with that proof: wait for both markers, then verify the entire held snapshot.
    const peerAcks = [118, 120].map(id => marker(dir, `isolation-ack-${id}`));
    while (now() < observationDeadline && !peerAcks.every(path => existsSync(path))) await delay(12);
    const snapshot = source.read();
    const remainingIds = new Set(snapshot.entries.map(entry => entry.updateId));
    const peerIds = peerInbox.read(snapshot).entries.filter(row => row.inputClaim?.phase === "running" && row.updateId >= 118).map(row => row.updateId);
    const acknowledged = peerIds.filter(id => existsSync(marker(dir, `isolation-ack-${id}`)));
    assert.deepEqual(peerIds, [118, 120]);
    assert.equal(snapshot.acceptedThroughUpdateId, 120);
    assert.deepEqual(snapshot.entries.find(entry => entry.updateId === 104), heldHostOriginal, "The held host attempt has neither settled nor recorded a new failure");
    assert.ok(!existsSync(marker(dir, "isolation-ack-104")));
    assert.ok(remainingIds.has(119), "Later work for the same recipient remains behind its outstanding ACK");
    assert.deepEqual(host.inbox.read(snapshot).entries.map(row => row.updateId), [104]);
    const isolation = { peerCommittedBeforeRelease: peerIds, peerAckedBeforeRelease: acknowledged, windowMs: now() - observationStarted };
    assert.ok(acknowledged.length === 2 && now() < observationDeadline,
      `Peer did not claim and acknowledge both originals before releasing host ACK: ${JSON.stringify(isolation)}`);
    const releasedAt = now();
    try {
      writeFileSync(marker(dir, "release-host-ack"), "release");
      if (!profileName) {
        await until(() => existsSync(marker(dir, "source-contended")) || undefined, "source contention after the exact host ACK");
        assert.ok(existsSync(marker(dir, "isolation-ack-104")));
      }
    } finally { blocker?.close(); }
    await until(() => existsSync(marker(dir, "host-admitted")) || undefined, "host follows the same authenticated path");
    assert.deepEqual(host.inbox.read().entries.map(e => e.updateId), hostAdmissionIds(profileName));
    const held = [108, 112, 113, 115];
    const retained = await until(() => {
      const snapshot = source.read();
      return snapshot.acceptedThroughUpdateId === 120 && snapshot.entries.filter(row => !row.inputClaim).map(entry => entry.updateId).join() === held.join() ? snapshot : undefined;
    }, "exact host and peer receipts, retained unsupported sources and group exclusion");
    const allSettledByMsAfterRelease = now() - releasedAt;
    assert.deepEqual(peerInbox.read().entries.map(e => e.updateId), [102, 103, 118, 120]);
    for (const id of [104, 118, 119, 120]) assert.ok(existsSync(marker(dir, `isolation-ack-${id}`)), `Exact emitted ACK for ${id}`);
    assert.equal(retained.entries.find(entry => entry.updateId === 112)?.state, "pending");
    const late = host.sendMessage("late-positive").then(ack => ack?.kind === "bus.ack" && ack.ok, () => false);
    await until(() => existsSync(marker(dir, "late-api-issued")) || undefined, "native API issuance before revocation");
    // The effect has issued but the reply is blocked. Revocation must not wait on that network operation.
    await lock.captureRelease!()(() => true);
    await assert.rejects(worker.registerHost(ctx, { registerWithLeader: async () => assert.fail("Revoked host issued registration") }),
      /election changed|lost its elected transport/);
    writeFileSync(marker(dir, "release-api"), "reply");
    assert.equal(await late, false, "the former epoch cannot acknowledge a late positive reply");
    await assert.rejects(Promise.race([worker.exited, delay(6000, undefined, { ref: false })]),
      /without confirmed drain/, "Revocation alone must not confirm an orderly host stop");
    assert.equal(worker.getExitCode(), 0, "Worker must still exit cleanly after exact authority loss");
    const loss = profileName
      ? readFileSync(m.Paths.resolveTelegramRuntimeLogPath(dir), "utf8").trim().split("\n")
          .map(line => JSON.parse(line).details).find(details => details?.phase === "worker-transport-ended")
      : JSON.parse(readFileSync(marker(dir, "worker-transport-ended"), "utf8"));
    assert.equal(loss.reason, "owner-absent");
    assert.equal(loss.stopRequested, false);
    writeFileSync(marker(dir, "stop-peer"), "stop");
    const exit = await Promise.race([peerExit, delay(6000, undefined, { ref: false })]);
    assert.deepEqual(exit, [0, null], exit ? peerDiagnostic() || undefined : "Transport Worker fixture timed out: peer stop");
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
    writeFileSync(marker(dir, "allow-duplicate-claim"), "cleanup");
    await duplicate?.stop().catch(() => {});
    await worker?.stop().catch(() => {});
    peer.kill();
    await peerExit;
    if (lock.owns()) lock.release();
  }
}

export async function witnessClassicWorker(dir: string, variant: Variant, scenario: "known" | "first-contact" | "pairing-stop" | "activation-stop") {
  const firstContact = scenario !== "known";
  const { m, lock, boot } = await elect(dir, variant, "classic");
  const source = journal(m, boot), configPath = join(dir, "telegram.json");
  const unpairedConfig = JSON.stringify({ profiles: { classic: { botToken: token } } });
  if (firstContact) {
    delete boot.workspace.operatorUserId;
    if (scenario === "pairing-stop") boot.holdPairing = true;
    writeFileSync(configPath, unpairedConfig);
  } else {
    writeFileSync(configPath, JSON.stringify({ profiles: { classic: { botToken: token, allowedUserId: chatId } } }));
    legacyJournal(m, boot).appendBatch([], 101);
  }
  const message = { message_id: 50, date: 1, chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, text: firstContact ? "/start" : "input" };
  const updates = [
    { update_id: 102, message },
    { update_id: 103, message: { ...message, message_id: 51, message_thread_id: 11 } },
    { update_id: 104, message: { ...message, chat: { ...message.chat, id: 8 } } },
    { update_id: 105, message: { ...message, message_id: 52, reply_to_message: message } },
    { update_id: 106, message: { ...message, business_connection_id: "synthetic-business" } },
  ];
  const effects: Array<{ method: string | undefined; body: Record<string, unknown> }> = [];
  let published = false;
  const api = createWorkerFixtureServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const send = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
    if (req.url === "/deleteWebhook") { send(true); return; }
    if (req.url === "/getUpdates") {
      if (scenario === "activation-stop") {
        // Only bootstrap returns immediately. Keep the empty long poll open through cancellation.
        if (body.offset === -1) send([]);
        else published = true;
        return;
      }
      if (firstContact && body.offset === -1) {
        send([{ update_id: 101, message: { ...message, chat: { id: 8, type: "private" }, from: { id: 8, is_bot: false } } }]);
        return;
      }
      if (body.offset === 102 && !published) {
        published = true;
        await until(() => existsSync(marker(dir, "classic-send")) || undefined, "Classic polling response released");
        send(updates);
      }
      return;
    }
    effects.push({ method: req.url, body });
    if (firstContact && effects.length === 1) { res.destroy(); return; } // Lost notice response must not block or repeat delivery.
    if (req.url === "/setMyCommands") { send(true); return; }
    send({ ...message, from: { id: 123, is_bot: true }, text: body.text });
  }, false);
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  let worker: ReturnType<Modules["Transport"]["startTelegramTransportWorker"]> | undefined;
  let transportHost: ReturnType<Modules["Transport"]["createTelegramTransportWorkerHost"]> | undefined;
  let activationConfig: Pick<ReturnType<typeof import("../../lib/config.ts").createTelegramConfigStore>, "observePairedOwner" | "getAllowedUserId"> | undefined;
  let activation: Parameters<typeof connect>[5];
  let host: Awaited<ReturnType<typeof connect>> | undefined;
  const currentOwner = () => {
    const state = lock.getState();
    return state.kind === "active-here" ? state.lock : undefined;
  };
  try {
    if (firstContact) {
      const Config = await load<typeof import("../../lib/config.ts")>(variant, "config");
      const config = Config.createTelegramConfigStore({ agentDir: dir, configPath });
      await config.load();
      assert.ok(config.activateProfile("classic"));
      activationConfig = config;
      transportHost = m.Transport.createTelegramTransportWorkerHost({
        prepareCursor: async () => {}, getLegacyPollingCursor: () => undefined,
      });
      worker = await transportHost.start({
        boot: { ...boot, agentDir: dir }, entry: new URL(import.meta.url), protocol: protocol(m), timeoutMs: 6000,
        currentOwner, isCurrent: () => true,
      });
      assert.equal(await worker.ready, "classic");
      assert.equal(transportHost.hasActivatedHost(worker), false);
      assert.equal(await worker.activateHost({ cwd: dir }, {
        registerWithLeader: async () => assert.fail("An unpaired Config cannot open host registration"),
      }, config, {}), "waiting-pairing");
      if (scenario === "activation-stop") {
        await until(() => published || undefined, "Classic long poll before activation stop");
        let registrations = 0;
        assert.equal(await transportHost.activateHost({
          ctx: { cwd: dir }, config, waitForPairing: true, pollIntervalMs: 5, isCurrent: () => true,
          registration: { registerWithLeader: async () => { registrations++; return false; } },
          onError: error => assert.fail(String(error)),
        }), "waiting-pairing");
        await delay(20);
        await transportHost.stop();
        assert.equal(worker.getExitCode(), 0, "Waiting activation still requires confirmed Worker drain");
        await delay(30);
        assert.equal(registrations, 0, "Stopped activation cannot invoke registration after cancellation");
        return;
      }
    } else {
      worker = m.Transport.startTelegramTransportWorker({ boot: { ...boot, agentDir: dir, legacyPollingCursor: undefined },
        entry: new URL(import.meta.url), protocol: protocol(m), timeoutMs: 6000,
        currentOwner,
      });
      assert.equal(await worker.ready, "classic");
    }
    const refuseRegistration = async (auth: string | undefined, changes: {
      instanceId?: Client; sessionId?: string; sessionGeneration?: number; profileKey?: string;
    } = {}) => {
      const requestId = randomUUID();
      const answer = await m.Bus.sendTelegramBusLocalEnvelope({ socketPath: boot.endpoint, envelope: {
        kind: "follower.register", requestId, auth, registration: {
          instanceId: "host", connectedAtMs: Date.now(), profileKey: binding(m, boot, "host"), target: { chatId },
          cwd: join(dir, "host"), sessionId: "host", sessionGeneration: 1, pid: process.pid,
          protocol: protocol(m), registrationGeneration: requestId,
          busSocketPath: m.Bus.getTelegramBusFollowerSocketPath("host", dir, process.platform, boot.workspace.profileName),
          ...changes,
        },
      }, timeoutMs: 2000 });
      assert.ok(answer?.kind === "bus.ack" && !answer.ok, "only the exact elected Classic session can register");
    };
    await refuseRegistration(boot.owner.busSecret);
    const registered = Promise.withResolvers<void>();
    if (firstContact) {
      await until(() => published || undefined, "fresh Classic polling completed cursor bootstrap");
      assert.equal(readFileSync(configPath, "utf8"), unpairedConfig, "bootstrap history cannot pair");
      if (scenario === "pairing-stop") {
        writeFileSync(marker(dir, "classic-send"), "send");
        await until(() => existsSync(marker(dir, "pairing-staged")) || undefined, "Config temp file staged before cancellation");
        await transportHost!.stop();
        assert.equal(readFileSync(configPath, "utf8"), unpairedConfig);
        assert.deepEqual(source.read().entries.map(row => row.update), updates);
        assert.deepEqual(effects, []);
        return;
      }
      activation = {
        config: activationConfig!, host: transportHost!, registered: registered.promise,
        onRegistered: () => registered.resolve(),
        onWaitingPairing() {
          assert.equal(transportHost!.hasActivatedHost(worker!), false);
          assert.equal(readFileSync(configPath, "utf8"), unpairedConfig, "Waiting activation observes no grant before pairing");
          assert.deepEqual(effects, [], "Waiting activation issues no recipient API calls");
          writeFileSync(marker(dir, "classic-send"), "send");
        },
      };
    }
    host = await connect(m, boot, "host", undefined, worker, activation);
    if (transportHost) assert.equal(transportHost.hasActivatedHost(worker), true);
    assert.equal(host.slot, undefined);
    assert.equal(host.threadCapability(), false);
    await worker.registerHost({}, { async registerWithLeader(_ctx, leader) {
      for (const changes of [{ sessionId: "replacement" }, { sessionGeneration: 2 }, { instanceId: "peer" as const }, { profileKey: binding(m, boot, "peer") }])
        await refuseRegistration(leader?.busSecret, changes);
      return false;
    } });
    writeFileSync(marker(dir, "classic-send"), "send");
    await until(() => published && existsSync(marker(dir, "host-admitted")) || undefined,
      "single Classic recipient durable admission and shared original claims");
    assert.equal(source.readPollingCursor(), 106);
    assert.deepEqual(host.inbox.read().entries.map(row => row.updateId), [102, 105]);
    assert.equal((host.inbox.read().entries[0]?.update.message as { text?: string })?.text, message.text);
    assert.deepEqual(source.read().entries.map(row => row.update), updates);
    const allowed = await host.sendMessage("classic proof");
    assert.ok(allowed?.kind === "bus.ack" && allowed.ok);
    const commands = [{ command: "start", description: "Start" }];
    for (const [label, attempt] of [
      ["Thread", () => host!.sendMessage("wrong Thread", 11)],
      ["business namespace", () => host!.callApi("sendMessage", { chat_id: chatId, text: "wrong namespace", business_connection_id: "synthetic-business" })],
      ["global commands", () => host!.callApi("setMyCommands", { commands })],
      ["another chat's commands", () => host!.callApi("setMyCommands", { commands, scope: { type: "chat", chat_id: 8 } })],
    ] as const) {
      const denied = await attempt();
      assert.ok(denied?.kind === "bus.ack" && !denied.ok, label);
    }
    const scopedCommands = { commands, scope: { type: "chat", chat_id: chatId } };
    const menu = await host.callApi("setMyCommands", scopedCommands);
    assert.ok(menu?.kind === "bus.ack" && menu.ok);
    if (firstContact) assert.deepEqual(effects.shift(), { method: "/sendMessage", body: { chat_id: chatId,
      text: "Telegram bridge paired with this account.", reply_parameters: { message_id: 50, allow_sending_without_reply: true } } });
    assert.deepEqual(effects, [{ method: "/sendMessage", body: { chat_id: chatId, text: "classic proof" } },
      { method: "/setMyCommands", body: scopedCommands }]);
    const state = m.Locks.readTelegramRuntimeState(boot.path).profiles[boot.profile];
    const workspace = m.Threads.parseTelegramWorkspaceStateSection(state?.workspace, boot.workspace.profileName ?? "default");
    assert.equal(workspace?.bot.threadMode, "disabled", "Classic Worker records its observed mode");
    assert.equal(workspace?.threads.length, 0, "Classic registration provisions no Thread");
    assert.equal(workspace?.workspaceBindings?.length ?? 0, 0, "Classic registration allocates no Workspace binding");
    assert.equal(workspace?.reservations?.length ?? 0, 0, "Classic registration allocates no slot");
    assert.equal(workspace?.pendingProvisions?.length ?? 0, 0, "Classic registration creates no Thread intent");
  } finally {
    if (!existsSync(marker(dir, "classic-send"))) writeFileSync(marker(dir, "classic-send"), "release");
    try { await host?.stop(); await transportHost?.stop(); await worker?.stop(); }
    finally {
      api.closeAllConnections();
      await new Promise<void>(resolve => api.close(() => resolve()));
      lock.release();
    }
  }
}

function fillWorkerPool(m: Modules, seed: import("../../lib/threads.ts").TelegramTopicTargetStore, dir: string, first: 0 | 1) {
  const at = Date.now();
  for (let index = first; index < 26; index++) {
    const identity = m.Threads.createTelegramWorkspaceBindingIdentity(join(dir, `prior-${index}`), 0, `session-${index}`)!;
    const updatedAtMs = index === 0 ? at - 60_000 : at;
    assert.ok(seed.upsertWorkspaceBinding({ ...identity, slot: String.fromCharCode(65 + index),
      target: { chatId, threadId: 100 + index }, updatedAtMs, inactiveSinceMs: updatedAtMs,
      journalBindingKeys: [], journalBindingsComplete: true }));
  }
}

function startWorkspaceWorker(m: Modules, boot: Boot, lock: Awaited<ReturnType<typeof elect>>["lock"]) {
  return m.Transport.startTelegramTransportWorker({
    boot: { ...boot, agentDir: boot.dir, legacyPollingCursor: undefined }, entry: new URL(import.meta.url),
    protocol: protocol(m), timeoutMs: 6000,
    currentOwner() {
      const state = lock.getState();
      return state.kind === "active-here" ? state.lock : undefined;
    },
  });
}

export async function witnessWorkerChooserExpiry(dir: string, variant: Variant, kind: "start" | "text" | "siblings") {
  const { m, lock, boot } = await elect(dir, variant);
  const threads = m.Threads.createTelegramTopicTargetStore({
    path: boot.path, canPersist: lock.owns,
    consolidated: { captureAuthority: () => lock.owns, publishIfOwned: lock.publishStateSectionIfOwned! },
  });
  await threads.load();
  const store = m.Threads.createTelegramWorkspaceRestoreResolver({ getProfileName: () => undefined,
    getBotToken: () => token, agentDir: dir, threadStore: threads })()!;
  const path = boot.owner.journalPath!, botIdentity = m.Journal.createTelegramUpdateJournalBotIdentity({ botToken: token });
  const journalBindingKey = m.Journal.createTelegramUpdateJournalBindingKey({ path, botIdentity, profileName: "default" });
  const publishedAtMs = Date.now() - m.Journal.TELEGRAM_ROUTING_INPUT_TTL_MS - 1000;
  let now = publishedAtMs;
  const serialize = m.Journal.createTelegramJournalSourceSerialization(() =>
    m.Journal.getTelegramJournalSourceMutexPath(m.Paths.resolveTelegramRuntimeDir(dir)));
  const source = seedPolling(m, boot, lock.owns, () => now);
  const granted = { isCurrent: lock.owns, operatorUserId: chatId, executor: { instanceId: "previous", leaderEpoch: "old" } };
  const deadline = publishedAtMs + m.Journal.TELEGRAM_ROUTING_INPUT_TTL_MS + 3000;
  writeFileSync(join(dir, "telegram.json"), JSON.stringify({ profiles: { default: { botToken: token, allowedUserId: chatId } } }));
  if (kind === "siblings") {
    const message = (id: number, threadId: number) => ({ update_id: id, message: { message_id: id, text: "input",
      message_thread_id: threadId, is_topic_message: true, chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false } } });
    // The previous executor committed expiry (1) and Cancel (5) but never published either to Workspace.
    const targets = [44, 41, 43, 41, 45];
    for (const [index, threadId] of targets.entries()) {
      const id = index + 1, target = { chatId, threadId };
      if (id === 3) now += 3000;
      if (id === 4) {
        const tab = store.listTemporaryThreads().find(row => row.target?.threadId === 41)!;
        assert.ok(store.recordTemporaryThreadInput(tab, { journalBindingKey, updateIds: [id] }, granted));
      } else {
        const reserved = store.reserveTemporaryThread({ journalBindingKey, updateId: id }, String(id).repeat(32), granted)!;
        assert.ok(store.acknowledgeTemporaryThread(reserved.entry, target, granted));
      }
      await source.appendBatch([message(id, target.threadId)], id);
      const [armed] = source.routingInputs!.arm({ ...granted, journalBindingKey, publishedAtMs: now,
        entries: source.read().entries.filter(row => row.updateId === id), chooser: { ...target, messageId: 90 + id, allText: true } });
      assert.equal(armed.routingInput?.expiresAtMs, id <= 2 ? deadline - 3000 : deadline);
    }
    const tap = { update_id: 6, callback_query: { id: "cancel", data: `reroutecancel:${"f".repeat(38)}`,
      from: { id: chatId, is_bot: false }, message: { chat: { id: chatId, type: "private" }, message_id: 95, message_thread_id: 45 } } };
    await source.appendBatch([tap], 6);
    const [expired, , , , cancelled, expectedCallback] = source.read().entries;
    assert.ok(cancelled && expectedCallback);
    const { disposition } = source.abandonPending({ entry: cancelled, expectedCallback, journalBindingKey,
      operatorAuthorityId: `telegram-owner:${chatId}`, isCurrent: lock.owns });
    now = deadline - 3000;
    source.routingInputs!.expire({ ...granted, journalBindingKey, entry: expired! });
    assert.ok(store.listTemporaryThreads().every(tab => !tab.cancelledInputs));
    const late = message(7, 43), deletes: unknown[] = [], unexpected: string[] = [];
    // Observe the permit and retirement without racing the Worker's atomic State replacement.
    const readTabs = () => m.Locks.withTelegramRuntimeStateTransaction(boot.path, () => store.listTemporaryThreads());
    let waiting: number | undefined;
    const api = createWorkerFixtureServer(async (req, res) => {
      if (req.url === "/getUpdates") { req.resume(); return; }
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body || "{}");
      if (req.url === "/editMessageText" && [91, 95].includes(payload.message_id)) unexpected.push("replayed chooser notice");
      if (req.url === "/editMessageText" && payload.message_id === 92) {
        waiting = source.read().entries.find(row => row.updateId === 4)?.routingInput?.expiresAtMs;
      }
      if (req.url === "/editMessageText" && payload.message_id === 93) {
        await source.appendBatch([late], 7);
        return res.destroy();
      }
      if (req.url === "/deleteForumTopic") {
        const tab = readTabs().find(row => row.target?.threadId === payload.message_thread_id);
        const due = payload.message_thread_id === 44 ? deadline - 3000 : deadline;
        deletes.push([payload, tab?.cleanupIssued, tab?.cancelledInputs?.map(group => group.updateIds),
          payload.message_thread_id === 45 ? !!source.inspectPendingRetention(cancelled) : Date.now() >= due]);
      } else if (req.url !== "/deleteWebhook" && req.url !== "/editMessageText") unexpected.push(req.url!);
      res.end(JSON.stringify({ ok: true, result: true }));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const address = api.address();
    assert.ok(address && typeof address === "object");
    boot.url = `http://127.0.0.1:${address.port}`;
    // Lose the successor’s acknowledgement *after* recovering the committed Cancel.
    const worker = startWorkspaceWorker(m, { ...boot, routingPublication: "cancel-ack-lost" }, lock);
    try {
      assert.equal(await worker.ready, "threaded");
      await until(() => {
        if (deletes.length !== 3) return;
        let entered = false;
        try {
          return m.Locks.withTelegramRuntimeStateTransaction(boot.path, () => {
            entered = true;
            return store.listTemporaryThreads().every(row => row.target?.threadId === 43) || undefined;
          }, m.Locks.TELEGRAM_TRY_FILE_TRANSACTION);
        } catch (error) {
          if (entered || !(error instanceof m.Locks.TelegramFileTransactionBusyError)) throw error;
          return;
        }
      },
        "retirement after recovered Cancel, expiry and last sibling expiry", 4500);
    } finally {
      try { await worker.stop(); } finally { api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve())); lock.release(); }
    }
    assert.deepEqual(unexpected, []);
    assert.equal(waiting, deadline);
    assert.equal(readFileSync(marker(dir, "routing-interrupt-5"), "utf8"), "after");
    assert.deepEqual(source.read().operatorDispositions?.find(row => row.updateId === 5), disposition);
    assert.deepEqual(new Set(deletes), new Set([
      [{ chat_id: chatId, message_thread_id: 41 }, true, [[2], [4]], true],
      [{ chat_id: chatId, message_thread_id: 44 }, true, [[1]], true],
      [{ chat_id: chatId, message_thread_id: 45 }, true, [[5]], true],
    ]));
    for (const id of [1, 2, 3, 4]) assert.equal(source.routingInputs!.inspectExpiry(id)?.journalBindingKey, journalBindingKey);
    assert.deepEqual(source.read().entries.map(row => row.update), [tap, late]);
    const [protectedTab] = store.listTemporaryThreads();
    assert.equal(protectedTab.target?.threadId, 43);
    assert.deepEqual(protectedTab.cancelledInputs, [{ journalBindingKey, updateIds: [3] }]);
    assert.equal(protectedTab.cleanupIssued, undefined);
    return;
  }
  const controls: import("../../lib/threads.ts").TelegramTemporaryThreadEntry[] = [];
  for (const id of [1, 2, 3, 4]) {
    const target = { chatId, threadId: 40 + id };
    const group = { journalBindingKey, updateIds: [id] };
    const reserved = store.reserveTemporaryThread({ journalBindingKey, updateId: id }, String(id).repeat(32), granted)!;
    const tab = store.acknowledgeTemporaryThread(reserved.entry, target, granted)!;
    const operatorUserId = id === 4 ? chatId + 1 : chatId;
    const authority = { ...granted, operatorUserId, journalBindingKey };
    await source.appendBatch([{ update_id: id, message: { message_id: id, text: kind === "start" ? "/start" : "ordinary text", chat: { id: operatorUserId, type: "private" },
      from: { id: operatorUserId, is_bot: false } } }], id);
    const entries = source.routingInputs!.arm({ ...authority, publishedAtMs: now,
      entries: source.read().entries.filter(row => row.updateId === id), chooser: { ...target, chatId: operatorUserId, messageId: 90 + id,
        ...(kind === "start" ? { allStartCopyId: 80 + id } : { allText: true as const }) } });
    if (kind === "text" && id === 1) assert.throws(() => source.abandonPending({ entry: entries[0]!, journalBindingKey,
      operatorAuthorityId: `telegram-owner:${chatId}`, isCurrent: lock.owns }), /no cancellation grant/);
    if (id !== 1) {
      const selection = source.routingInputs!.select({ ...authority, entries });
      assert.ok(selection.issued);
      const issued = store.recordTemporaryThreadForwardIssued(tab, group, granted);
      assert.ok(issued);
      if (id === 4) controls.push(issued); // An exact update ID under another operator is insufficient.
      if (id >= 3) {
        // Previous Worker died after donor expiry but before updating Workspace.
        now += m.Journal.TELEGRAM_ROUTING_INPUT_TTL_MS;
        source.routingInputs!.expire({ ...authority, entry: selection.entries[0]! });
      }
    }
    if (id === 1) now += 3000;
  }
  for (const id of [5, 6]) {
    const key = id === 5 ? journalBindingKey : `${journalBindingKey}-other`;
    const reserved = store.reserveTemporaryThread({ journalBindingKey: key, updateId: id === 5 ? 5 : 3 }, String(id).repeat(32), granted)!;
    controls.push(store.acknowledgeTemporaryThread(reserved.entry, { chatId, threadId: 40 + id }, granted)!);
  }
  // A lost release ACK leaves the peer's queued original immune to chooser expiry.
  let checkRestored: ((complete?: boolean) => void) | undefined;
  if (kind === "text") {
    const { publishTelegramAllInputChooser } = await load<typeof import("../../lib/thread-reroute.ts")>(variant, "thread-reroute");
    const profileKey = binding(m, boot, "peer"), sessionId = "restored", target = { chatId, threadId: 47 };
    const owner = { kind: "manual-follower" as const, instanceId: "peer" };
    await threads.load();
    threads.upsert({ owner, instanceId: "peer", profileKey, target: targets.peer, slot: "B", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    threads.upsertWorkspaceBinding({ ...m.Threads.createTelegramWorkspaceBindingIdentity(join(dir, sessionId), 0, sessionId)!,
      target: targets.peer, slot: "B", updatedAtMs: 1, journalSources: [{ sessionId, recipientBindingKey: profileKey }] });
    await threads.persist();
    now = publishedAtMs + 3000; // Same fixed deadline as the unbound selected control.
    const group = { journalBindingKey, updateIds: [6] };
    const original = { update_id: 6, message: { message_id: 6, text: "selected Restore", chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false } } };
    await source.appendBatch([original], 6);
    const entry = source.read().entries.find(row => row.updateId === 6)!;
    // Date the real copy proof at publication, without advancing Worker, lease or test clocks.
    const clock = Date.now;
    let view;
    try {
      Date.now = () => now;
      view = await publishTelegramAllInputChooser({ kind: "text", store, group, authority: granted, canRestore: true,
        records: threads.list(), messageId: 6, sourceSha256: m.Journal.createTelegramUpdateJournalEntryDigest(entry).sourceSha256,
        phase: async run => run(granted), record: recordFailure, async callApi(method) {
          if (method === "createForumTopic") return { message_thread_id: target.threadId } as never;
          assert.ok(method === "forwardMessage" || method === "sendMessage");
          return { message_id: method === "forwardMessage" ? 86 : 96 } as never;
        } });
    } finally { Date.now = clock; }
    assert.ok(view?.copyId && view.choices.initialRoot.canRestore);
    const authority = { ...granted, journalBindingKey };
    const entries = source.routingInputs!.arm({ ...authority, entries: [entry], publishedAtMs: view.publishedAtMs, chooser: view.chooser });
    const selection = source.routingInputs!.select({ ...authority, entries });
    assert.ok(selection.issued);
    assert.equal(selection.entries[0]!.routingInput?.expiresAtMs, deadline);
    const queueOwner = { instanceId: "peer", sessionGeneration: 1, processId: process.pid, processBirthId: m.Process.getTelegramProcessBirthIdentity(process.pid, 1) };
    const inbox = m.Journal.createTelegramUnifiedInputJournalView({ ...inputOptions(m, boot), queueRuntimeIdentity: queueOwner });
    const moved = await store.commitLiveRebind({ operationId: "restore", binding: threads.getWorkspaceBindingByTarget(targets.peer)!,
      owner: threads.list().find(row => row.instanceId === "peer")!, source: group, target },
      { kind: "follower", instanceId: "peer", sessionId, generation: "registered" }, granted, { holdInput: true });
    assert.ok(moved);
    const released = store.advanceLiveRebind(moved, "release", granted)!;
    const issued = store.advanceLiveRebind(released, "issue-input", granted)!;
    assert.equal(issued.inputRelease, "issued");
    const receipt = { queueKind: "prompt" as const, receiptId: "waiting", sourceUpdateIds: [6] };
    const common = { owner: queueOwner, recipientBindingKey: profileKey, isCurrent: lock.owns, nowMs: now };
    const begun = inbox.beginSelected({ ...common, packet: [{ expectedSource: m.Journal.createTelegramUpdateJournalEntryDigest(selection.entries[0]!),
      executionUpdate: { update_id: 6, message: { ...original.message, message_id: view.copyId, message_thread_id: target.threadId } } }] });
    assert.equal(begun.kind, "begun");
    const acquisition = inbox.queueInputGroup({ ...common, ...receipt, sources: begun.sources });
    assert.equal(acquisition.kind, "queued");
    const queued = inbox.readSnapshot().entries.find(row => row.updateId === 6), bound = threads.getWorkspaceBindingByTarget(target, sessionId);
    assert.ok(bound && queued?.queueReceiptId === receipt.receiptId);
    checkRestored = complete => {
      assert.equal(source.routingInputs.inspectExpiry(6), undefined);
      assert.ok(!source.read().operatorDispositions?.some(row => row.updateId === 6));
      assert.deepEqual(store.listLiveRebindings(), [issued]);
      assert.deepEqual(threads.getWorkspaceBindingByTarget(target, sessionId), bound);
      assert.ok(!store.listTemporaryThreads().some(tab => tab.target?.threadId === target.threadId));
      assert.deepEqual(inbox.readSnapshot().entries.find(row => row.updateId === 6), queued);
      if (complete) assert.deepEqual(inbox.settleQueuedInput({ operation: "complete", journalBindingKey,
        receipt: { ...receipt, queueOwner: acquisition.queueOwner }, owner: queueOwner, isCurrent: () => true }),
        { kind: "completed", removedUpdateIds: [6] });
    };
  }
  const edits: { message_id: number; text: string; chat_id: number; reply_markup: unknown }[] = [], unexpected: string[] = [];
  const observed: { at: number; expired: boolean }[] = [];
  const arrival = (id: number, threadId: number) => ({ update_id: id, message: { message_id: 100 + id, text: "late input",
    message_thread_id: threadId, chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false } } });
  const late = arrival(7, 41);
  let recovering = false, releaseArrival: (() => void) | undefined, admitted = false;
  const api = createWorkerFixtureServer(async (req, res) => {
    if (req.url === "/getUpdates") {
      if (!recovering) { req.resume(); return; }
      let body = "";
      for await (const chunk of req) body += chunk;
      if (JSON.parse(body).offset === 8) admitted = true;
      else releaseArrival = () => res.end(JSON.stringify({ ok: true, result: [late] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/editMessageText") {
      const view = JSON.parse(body);
      observed.push({ at: Date.now(), expired: !!source.routingInputs!.inspectExpiry(view.message_id - 90) });
      edits.push(view);
      if (view.message_id === 91) return res.destroy(); // Unknown UI outcome must not retry or obstruct the next deadline.
    } else if (req.url !== "/deleteWebhook") unexpected.push(req.url!);
    res.end(JSON.stringify({ ok: true, result: true }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  // Once paired, resolved temporary tabs can be deleted independently of inactive-Workspace cleanup.
  // Hold real turn protections across both elections while inspecting the separate journal veto below.
  const ledger = admission(m, boot);
  const protections: Array<() => void | Promise<void>> = [];
  try {
    for (const threadId of [41, 42, 43]) {
      const turn = ledger.acquireActiveTurn({ chatId, threadId });
      assert.equal(turn.kind, "acquired");
      protections.push(turn.release);
    }
    boot.routingPublication = "interrupt";
    const worker = startWorkspaceWorker(m, boot, lock);
    try {
      assert.equal(await worker.ready, "threaded");
      const until = performance.now() + 4500;
      // The warm expiry edits do not join the independent cold metadata scan.
      let reconciled = false;
      while (performance.now() < until) {
        if (edits.length >= 2) {
          await m.Locks.runTelegramRuntimeStatePhase(m.Locks.withTelegramRuntimeStateTransaction, boot.path, () => {
            reconciled = store.listTemporaryThreads().some(tab => tab.source.updateId === 3 && tab.cancelledInputs?.length);
          }, () => performance.now() < until);
          if (reconciled) break;
        }
        await delay(10);
      }
      assert.ok(reconciled, "Independent cold proof must be visible before stopping the Worker");
      assert.deepEqual(edits.map(view => [view.chat_id, view.message_id]), [[chatId, 91], [chatId, 92]]);
      assert.match(edits[0]!.text, /not delivered/);
      assert.match(edits[1]!.text, /unconfirmed/);
      assert.deepEqual(observed.map(item => item.expired), [true, true]);
      assert.ok(observed[1]!.at >= deadline);
      for (const edit of edits) assert.deepEqual(edit.reply_markup, { inline_keyboard: [] });
    } finally { await worker.stop(); }
    assert.equal(readFileSync(marker(dir, "routing-interrupt-1"), "utf8"), "before");
    assert.equal(readFileSync(marker(dir, "routing-interrupt-2"), "utf8"), "after");
    await threads.load();
    checkRestored?.();
    const before = store.listTemporaryThreads();
    assert.ok(before.find(tab => tab.target?.threadId === 43)?.cancelledInputs?.length, "Independent cold proof was reconciled");
    const interrupted = before.find(tab => tab.source.updateId === 1);
    assert.ok(interrupted);
    assert.equal(interrupted.cancelledInputs, undefined, "Cold scan cannot retry a new warm failure");
    const committed = before.find(tab => tab.source.updateId === 2)!;
    assert.ok(committed.cancelledInputs?.length);
    lock.release();
    const next = await elect(dir, variant);
    assert.notEqual(next.boot.owner.leaderEpoch, boot.owner.leaderEpoch);
    assert.equal(next.boot.owner.journalPath, path);
    recovering = true;
    const successor = startWorkspaceWorker(m, { ...next.boot, url: boot.url, routingPublication: "recover" }, next.lock);
    try {
      assert.equal(await successor.ready, "threaded");
      const deliverLate = await until(() => existsSync(marker(dir, "expiry-recovered")) ? releaseArrival : undefined,
        "cold expiry reconciliation and polling", 3000);
      await threads.load();
      // Independent, read-only observer. No Pi-local work proof or deletion permit is supplied.
      const references = m.Journal.createTelegramUpdateJournalReferenceRegistry({ maxActive: 1 });
      const clear = (threadId: number) => {
        const tab = store.listTemporaryThreads().find(row => row.target?.threadId === threadId)!;
        assert.ok(tab.target && m.Threads.isTelegramTemporaryThreadFullyResolved(tab));
        const ownInputs = m.Threads.getTelegramTemporaryThreadInputs(tab);
        const input = m.Journal.prepareTelegramThreadCleanupInspection({ directory: m.Paths.resolveTelegramTempDir(dir),
          profile: "default", botIdentity, pollingPath: path, requiredJournalBindingKeys: [journalBindingKey, ...ownInputs.map(row => row.journalBindingKey)],
          cleanup: { target: tab.target, ownInputs } }, references);
        // This observer holds no outer guard. Wait for source entry, never retry the census.
        return serialize(() => m.Journal.isTelegramThreadCleanupJournalNamespaceClear(input));
      };
      if (checkRestored) {
        assert.equal(clear(41), false, "The peer's queued All original still protects the namespace past the chooser deadline");
        checkRestored(true);
      }
      assert.deepEqual([clear(41), clear(42), clear(43)], [true, true, true]);
      const sibling = legacyJournal(m, next.boot, "peer");
      sibling.appendBatch([arrival(8, 42)]);
      const retained = sibling.read();
      assert.deepEqual([clear(41), clear(42), clear(43)], [true, false, true], "Unlisted recipient journal participates");
      deliverLate();
      await until(() => admitted || undefined, "Worker committed the late arrival", 2000);
      const donor = source.read();
      assert.deepEqual(donor.entries.map(row => row.update), [late]);
      assert.deepEqual([clear(41), clear(42), clear(43)], [false, false, true], "Late input vetoes fresh clearance for its own tab");
      const release = references.acquire({ referenceClass: "operator-disposition", recoveryKey: journalBindingKey });
      try {
        assert.throws(() => clear(43), (error: unknown) => error instanceof Error && error.cause instanceof Error &&
          /reference registry is unavailable or full/.test(error.cause.message));
      }
      finally { release(); }
      assert.deepEqual(references.list(), []);
      assert.deepEqual(source.read(), donor);
      assert.deepEqual(sibling.read(), retained);
    } finally {
      try { await successor.stop(); } finally { next.lock.release(); }
    }
    assert.equal(readFileSync(marker(dir, "expiry-recovered"), "utf8"), "1");
    assert.equal(edits.length, 2, "Recovery must not repeat the lost UI acknowledgement");
    await threads.load();
    assert.deepEqual(store.listTemporaryThreads().find(tab => tab.source.updateId === 2), committed);
  } finally {
    try { await Promise.all(protections.map(async release => release())); }
    finally {
      api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve()));
      if (lock.owns()) lock.release();
    }
  }
  assert.deepEqual(unexpected, []);
  assert.deepEqual(source.read().entries.map(row => row.update), [late]);
  await threads.load();
  const tabs = store.listTemporaryThreads();
  for (const id of [3, 1, 2]) {
    assert.equal(source.routingInputs!.inspectExpiry(id)?.journalBindingKey, journalBindingKey);
    const tab = tabs.find(row => row.target?.threadId === 40 + id)!;
    assert.deepEqual(tab.cancelledInputs, [{ journalBindingKey, updateIds: [id] }], `Expired source ${id}`);
    assert.equal(tab.forwardedInputs, undefined);
    assert.equal(tab.completedInputs, undefined);
    assert.equal(tab.cleanupIssued, undefined);
  }
  for (const control of controls) assert.deepEqual(tabs.find(tab => tab.token === control.token), control);
}

export async function witnessWorkerRetirementFence(dir: string, variant: Variant, phase: "unissued" | "issued") {
  const { m, lock, boot } = await elect(dir, variant);
  const ledger = admission(m, boot);
  const store = m.Threads.createTelegramTopicTargetStore({
    path: boot.path, canPersist: lock.owns,
    consolidated: { captureAuthority: () => lock.owns, publishIfOwned: lock.publishStateSectionIfOwned! },
  });
  await store.load();
  fillWorkerPool(m, store, dir, 0);
  const victim = store.listWorkspaceBindings().find(row => row.slot === "A")!;
  const intent = { id: "interrupted", reason: "pressure" as const, binding: victim,
    profileKey: ledger.getProfileKey(), leaderEpoch: "previous", requestedAtMs: Date.now() - 1000 };
  assert.ok(store.upsertWorkspaceRetirementIntent(intent));
  await store.persist();
  const before = store.listWorkspaceBindings();
  const acquired = ledger.acquireRetirementFence({ operationId: "legacy", retirementIntentId: intent.id,
    bindingKey: victim.bindingKey, slot: "A", target: victim.target, leaderEpoch: intent.leaderEpoch,
    retirementRequestedAtMs: intent.requestedAtMs });
  assert.equal(acquired.kind, "acquired");
  if (phase === "issued") assert.equal(ledger.issueDeletionPermit(acquired.fence).kind, "issued");
  const fence = ledger.read().fence;
  const effects: string[] = [];
  const api = createWorkerFixtureServer((req, res) => {
    req.resume();
    if (req.url === "/deleteWebhook") return void res.end(JSON.stringify({ ok: true, result: true }));
    if (req.url === "/getUpdates") return;
    effects.push(req.url!);
    res.end(JSON.stringify({ ok: true, result: true }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  const worker = startWorkspaceWorker(m, boot, lock);
  try {
    assert.equal(await worker.ready, "threaded");
    const requestId = randomUUID();
    const ack = await m.Bus.sendTelegramBusLocalEnvelope({ socketPath: boot.endpoint, timeoutMs: 2000, envelope: {
      kind: "follower.register", requestId, auth: boot.owner.busSecret, recoverConnection: true, demandNewConnection: true,
      registration: { instanceId: "host", registrationGeneration: requestId, cwd: join(dir, "host"),
        connectedAtMs: Date.now(), profileKey: binding(m, boot, "host"), protocol: protocol(m),
        busSocketPath: m.Bus.getTelegramBusFollowerSocketPath("host", dir), pid: process.pid,
        processBirthId: m.Process.getTelegramProcessBirthIdentity(process.pid, 1), sessionId: "host", sessionGeneration: 1 },
    } });
    assert.ok(ack?.kind === "bus.ack" && !ack.ok && ack.requestId === requestId);
    assert.match(ack.message ?? "", /protection-changed/);
  } finally {
    try { await worker.stop(); }
    finally { api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve())); lock.release(); }
  }
  await store.load();
  assert.deepEqual(effects, []);
  assert.deepEqual(store.listWorkspaceBindings(), before);
  assert.deepEqual(store.listWorkspaceRetirementIntents(), [intent]);
  assert.deepEqual(ledger.read().fence, fence);
  assert.deepEqual(ledger.read().leases, []);
}

export async function witnessWorkerWorkspaceOperations(dir: string, variant: Variant, scenario: "free" | "keep" | "delete" | "mode" | "retry" | "stop-retry") {
  const { m, lock, boot } = await elect(dir, variant);
  boot.explicitConnect = scenario !== "free";
  if (scenario === "retry" || scenario === "stop-retry") boot.refuseClassicListen = scenario;
  const switching = scenario === "mode" || boot.refuseClassicListen;
  const seed = m.Threads.createTelegramTopicTargetStore({
    path: boot.path, canPersist: lock.owns,
    consolidated: { captureAuthority: () => lock.owns, publishIfOwned: lock.publishStateSectionIfOwned! },
  });
  await seed.load();
  const retired = { sessionId: "peer", recipientBindingKey: binding(m, boot, "peer") };
  const retiredPath = m.Paths.resolveTelegramSessionJournalPath(retired.sessionId, retired.recipientBindingKey, dir);
  legacyJournal(m, boot, "peer").appendBatch([], 42);
  assert.ok(existsSync(retiredPath));
  const old = m.Threads.createTelegramWorkspaceBindingIdentity(join(dir, "old"), 0, retired.sessionId)!;
  assert.ok(seed.upsertWorkspaceBinding({ ...old, slot: "A", target: { chatId, threadId: 42 },
    threadName: "Old", updatedAtMs: Date.now(), journalSources: [retired], journalBindingsComplete: true }));
  await seed.persist();
  const polling = seedPolling(m, boot, lock.owns);
  await polling.appendBatch([42, 43].map(id => ({ update_id: id, message: { message_id: id, date: 1,
    chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, message_thread_id: id, text: "pending" } })), 43);
  assert.ok(await seed.releaseWorkspaceSlot(seed.getWorkspaceBindingByTarget({ chatId, threadId: 42 }, retired.sessionId)!,
    undefined, "retirement", admission(m, boot).getProfileKey(), lock.owns));
  assert.equal(seed.getWorkspaceReaderRequirements().slotJournalRetirement, true);
  assert.equal(seed.canReplayWorkspaceJournalSource(retired), false);
  const full = scenario === "keep" || scenario === "delete";
  if (full) fillWorkerPool(m, seed, dir, 0);
  await seed.persist();
  const configPath = join(dir, "telegram.json");
  writeFileSync(configPath, JSON.stringify({
    profiles: { default: { botToken: token, allowedUserId: chatId } }, threads: { displayMode: "letters", automaticCleanup: scenario === "delete" },
  }));
  const Config = await load<typeof import("../../lib/config.ts")>(variant, "config");
  const config = Config.createTelegramConfigStore({ agentDir: dir, configPath });
  await config.load();
  const deletes: number[] = [];
  const expectedDeletes = scenario === "delete" ? [100] : [];
  const edits: string[] = [];
  let enabled = true, negatives = 0, classicSends = 0;
  const secondProbe = Promise.withResolvers<void>();
  const api = createWorkerFixtureServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
    if (req.url === "/deleteWebhook") { reply(true); return; }
    if (req.url === "/getUpdates") {
      if (body.offset === -1) reply([]);
      else {
        res.statusCode = 502;
        res.end(JSON.stringify({ ok: false, error_code: 502, description: "fixture backoff" }));
      }
      return;
    }
    if (req.url === "/createForumTopic") { reply({ message_thread_id: 11, name: body.name }); return; }
    if (req.url === "/deleteForumTopic") {
      assert.equal(body.chat_id, chatId);
      deletes.push(body.message_thread_id); reply(true); return;
    }
    if (req.url === "/editForumTopic") {
      assert.equal(body.chat_id, chatId); assert.equal(body.message_thread_id, 11);
      edits.push(body.name); reply(true); return;
    }
    if (req.url === "/editMessageText") {
      assert.equal(body.chat_id, chatId);
      reply({ message_id: body.message_id, chat: { id: chatId }, message_thread_id: 11,
        from: { id: 123, is_bot: true } });
      return;
    }
    if (req.url === "/sendMessage") {
      if (switching && body.text === "classic proof") {
        assert.equal(body.chat_id, chatId);
        assert.equal(body.message_thread_id, undefined);
        classicSends++;
        reply({ message_id: 51, chat: { id: chatId, type: "private" } });
        return;
      }
      assert.equal(body.chat_id, chatId); assert.equal(body.message_thread_id, 11);
      if (body.text === "unconfirmed-effect") {
        res.statusCode = 502;
        res.end(JSON.stringify({ ok: false, error_code: 502, description: "Synthetic unconfirmed effect" }));
        return;
      }
      reply({ message_id: 50, chat: { id: chatId }, message_thread_id: 11,
        from: { id: 123, is_bot: true } });
      return;
    }
    assert.fail(`Unexpected Worker API request: ${req.url}`);
  }, !switching ? true : async (req, res) => {
    req.resume();
    if (!enabled && ++negatives === 2) await secondProbe.promise;
    res.end(JSON.stringify({ ok: true, result: { id: 123, is_bot: true, has_topics_enabled: enabled } }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  let worker: ReturnType<Modules["Transport"]["startTelegramTransportWorker"]> | undefined;
  let host: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    worker = startWorkspaceWorker(m, boot, lock);
    assert.equal(await worker.ready, "threaded");
    host = await connect(m, boot, "host", undefined, worker, { config });
    await until(() => !seed.getWorkspaceReaderRequirements().slotJournalRetirement || undefined, "Worker retired journal cleanup");
    assert.equal(existsSync(retiredPath), false);
    assert.equal(seed.canReplayWorkspaceJournalSource(retired), true);
    assert.equal(host.threadCapability(), true);
    const store = m.Threads.createTelegramTopicTargetStore({
      path: boot.path, telegramProfile: boot.workspace.profileName, canPersist: () => false,
      consolidated: { captureAuthority: () => undefined, publishIfOwned: () => ({ committed: false }) },
    });
    const binding = async () => {
      await store.load();
      return store.getWorkspaceBindingByTarget({ chatId, threadId: 11 }, "host");
    };
    const initialBinding = await binding();
    assert.ok(initialBinding);
    assert.equal(initialBinding.slot, "A");
    assert.equal(store.listWorkspaceBindings().length, full ? 26 : 1);
    assert.equal(store.isRetiredWorkspaceTarget({ chatId, threadId: 100 }), full);
    assert.equal(store.isRetiredWorkspaceTarget({ chatId, threadId: 101 }), false);
    await until(() => !polling.read().entries.some(entry => entry.updateId === 42) || undefined, "retired polling source settlement");
    assert.deepEqual(polling.read().entries.map(entry => [entry.updateId, entry.state]), [[43, "pending"]]);
    assert.deepEqual(host.inbox.read().entries, []);
    if (switching) {
      const epoch = boot.owner.leaderEpoch;
      enabled = false;
      await until(() => negatives >= 1 || undefined, "first live capability probe", 5500);
      assert.equal(negatives, 1);
      await until(() => negatives >= 2 || undefined, "second live capability probe", 5500);
      assert.equal(negatives, 2);
      assert.equal(await worker.currentMode(), "threaded");
      assert.deepEqual(await binding(), initialBinding);
      assert.equal(store.getBotState().threadMode, "enabled");
      const reply = await host.sendMessage("proof", 11);
      assert.ok(reply?.kind === "bus.ack" && reply.ok, "A pending probe cannot block host delivery");
      secondProbe.resolve();
      if (boot.refuseClassicListen) {
        const refused = marker(dir, "classic-refused"), retried = marker(dir, "classic-retry");
        const log = m.Paths.resolveTelegramRuntimeLogPath(dir);
        await until(() => existsSync(refused) && existsSync(log) &&
          readFileSync(log, "utf8").includes('"classic-listen-refused"') || undefined, "first Classic listener refusal", 1800);
        assert.equal(lock.owns(), true);
        if (scenario === "stop-retry") {
          await worker.stop();
          assert.equal(existsSync(retried), false);
          assert.deepEqual(polling.read().entries.map(entry => [entry.updateId, entry.state]), [[43, "pending"]]);
          return;
        }
        await until(() => existsSync(retried) || !worker!.isRunning() || undefined, "Classic listener recovery", 4500);
        assert.ok(existsSync(retried), "The elected Worker exited after the first Classic bind was refused");
        assert.ok(Number(readFileSync(retried, "utf8")) - Number(readFileSync(refused, "utf8")) >= 2400);
      }
      const deadline = performance.now() + 2800;
      while (await worker.currentMode(deadline) !== "classic") await delay(20);
      await store.load();
      assert.equal(store.getBotState().threadMode, "disabled");
      const stale = await host.sendMessage("proof", 11);
      assert.ok(stale?.kind === "bus.ack" && !stale.ok);
      await host.stop();
      host = await connect(m, boot, "host", undefined, worker, { config });
      assert.equal(host.threadCapability(), false);
      const delivered = await host.sendMessage("classic proof");
      assert.ok(delivered?.kind === "bus.ack" && delivered.ok, JSON.stringify(delivered));
      assert.equal(classicSends, 1);
      assert.ok(worker.isRunning() && lock.owns());
      const election = lock.getState();
      assert.equal(election.kind === "active-here" && election.lock.leaderEpoch, epoch);
      assert.deepEqual(await binding(), initialBinding);
      assert.deepEqual(polling.read().entries.map(entry => [entry.updateId, entry.state]), [[43, "pending"]]);
      return;
    }
    if (scenario === "delete") await until(() => deletes.length || undefined, "released Thread deletion");
    if (scenario !== "free") return;
    const nowMs = Date.now();
    const intent = {
      continuity: "workspace-thread" as const,
      cwd: m.Threads.normalizeTelegramWorkspacePath(join(dir, "host"))!,
      profileName: "default",
      sourceSessionId: "host",
      sourceUpdateId: 1,
      target: { chatId, threadId: 11 },
      messageId: 1,
      slot: initialBinding.slot,
      threadName: initialBinding.threadName,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 20_000,
      sourceInstanceId: "host",
    };
    const published = await host.publishSessionReplacement(intent);
    assert.ok(published?.kind === "bus.ack" && published.ok, JSON.stringify(published));
    await store.load();
    assert.deepEqual(store.getSessionReplacementIntent(), intent);
    const renamed = await host.renameThread();
    assert.ok(renamed?.kind === "bus.ack" && renamed.ok, JSON.stringify(renamed));
    assert.equal((await binding())?.manualThreadName, "Renamed");
    assert.equal(edits.at(-1), "Renamed");
    const reset = await host.resetThreadName();
    assert.ok(reset?.kind === "bus.ack" && reset.ok, JSON.stringify(reset));
    assert.equal((await binding())?.manualThreadName, undefined);
    const names = await host.setThreadDisplayMode("names");
    assert.ok(names?.kind === "bus.ack" && names.ok, JSON.stringify(names));
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).threads.displayMode, "names");
    const letters = await host.setThreadDisplayMode("letters");
    assert.ok(letters?.kind === "bus.ack" && letters.ok, JSON.stringify(letters));
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).threads.displayMode, "letters");
    assert.ok(edits.length >= 2, "Mode and reset effects reach the shared Bot API boundary");
  } finally {
    secondProbe.resolve();
    try {
      await host?.stop();
      await worker?.stop();
    } finally {
      api.closeAllConnections();
      await new Promise<void>(resolve => api.close(() => resolve()));
      if (lock.owns()) lock.release();
    }
    assert.deepEqual(deletes, expectedDeletes);
  }
}

export async function witnessWorkerPollEntry(dir: string, variant: Variant, mode: "release" | "stop" | "epoch" | "epoch-stop" | "absent" | "invalid") {
  const { m, lock, boot } = await elect(dir, variant);
  const epoch = mode === "epoch" || mode === "epoch-stop";
  const servingLoss = mode === "absent" || mode === "invalid";
  const polls = servingLoss || mode === "release";
  const gate = boot.pollEntry = new Int32Array(new SharedArrayBuffer(servingLoss || mode === "epoch-stop" ? 8 : 4));
  const source = journal(m, boot);
  const offsets: number[] = [];
  let webhooks = 0;
  const api = createWorkerFixtureServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/deleteWebhook") {
      webhooks++;
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }
    assert.equal(req.url, "/getUpdates");
    const { offset } = JSON.parse(Buffer.concat(chunks).toString());
    offsets.push(offset);
    if (offset === -1) res.end(JSON.stringify({ ok: true, result: [{ update_id: 101 }] }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  const lifetime = m.Transport.launchTelegramTransportWorker(buffer => launchWorker(m, boot, buffer));
  const exit = lifetime.exited.then(() => "drained", () => "unconfirmed");
  try {
    await until(() => Atomics.load(gate, 0) === 1 || undefined, "webhook response before bootstrap");
    m.Locks.mutateTelegramRuntimeStateSection(boot.path, boot.profile, epoch ? "transport" : "runtime",
      prior => ({ value: epoch ? { ...prior as TelegramLockEntry, leaderEpoch: "replacement" } : { sample: 1 }, result: true }),
      { isCurrent: () => true, onPublicationBoundary(phase) {
        if (phase === "after-rename") assert.equal(Atomics.compareExchange(gate, 0, 3, 4), 3, "premature getUpdates");
        if (phase !== "after-write-before-rename") return;
        Atomics.store(gate, 0, 2);
        Atomics.notify(gate, 0);
        Atomics.wait(gate, 0, 2, 2000);
        assert.equal(Atomics.load(gate, 0), 3, "Worker never contended for the State guard");
        if (mode === "stop") void lifetime.stop();
        if (mode === "release") Atomics.wait(gate, 0, 3, 100);
      } });
    if (polls) {
      await until(() => offsets.length >= 2 || !lifetime.isRunning() || undefined, "bootstrap and cursor acknowledgement");
      if (servingLoss) {
        const reply = await m.Bus.sendTelegramBusLocalEnvelope({ socketPath: boot.endpoint, timeoutMs: 1500,
          envelope: { kind: "bus.probe", requestId: randomUUID(), auth: boot.owner.busSecret } });
        assert.ok(reply?.kind === "bus.ack" && reply.ok);
        if (mode === "absent") lock.release();
        else writeFileSync(boot.path, "{");
      } else void lifetime.stop();
    }
    if (gate.length === 2) {
      await Atomics.waitAsync(gate, 1, 0, 5000).value;
      assert.equal(Atomics.load(gate, 1), 1, "Worker did not reach native beforeExit");
      void lifetime.stop();
      Atomics.store(gate, 1, 2);
      Atomics.notify(gate, 1);
    }
    assert.equal(await Promise.race([exit, delay(2500, undefined, { ref: false })]), epoch ? "unconfirmed" : "drained");
    assert.equal(lifetime.getExitCode(), 0);
    assert.equal(webhooks, 1);
    assert.deepEqual(offsets, polls ? [-1, 102] : []);
    if (polls) assert.equal(source.readPollingCursor(), 101);
    else assert.deepEqual([source.readPollingCursor(), source.read().entries], [undefined, []]);
  } finally {
    if (lifetime.isRunning()) await lifetime.stop().catch(() => {});
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    if (mode !== "invalid" && lock.owns()) lock.release();
  }
}

export async function witnessWorkerBootstrap(dir: string, variant: Variant, mode: "cursorless" | "uncertain-bootstrap" | "legacy" | "pre-stopped" | "missing-mode" | "wrong-bot" | "mode-stop" | "pre-mode-stop" | "mode-return-stop" | "mode-return-loss") {
  const { m, lock, boot } = await elect(dir, variant);
  const source = legacyJournal(m, boot);
  if (mode === "cursorless") source.appendBatch([{ update_id: 41, message: { text: "retained" } }]);
  const original = source.read(), stateBefore = readFileSync(boot.path);
  const offsets: number[] = [];
  let webhook = 0, modeIssued = false, modeClosed = false;
  const preMode = mode === "pre-mode-stop";
  if (preMode) boot.holdStartup = "pre-mode";
  const lostElection = mode === "mode-return-loss";
  if (lostElection || mode === "mode-return-stop") boot.modeReturn = new Int32Array(new SharedArrayBuffer(4));
  const { modeReturn } = boot;
  const api = createWorkerFixtureServer(async (req, res) => {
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
  }, mode === "missing-mode" ? "missing" : mode === "wrong-bot" ? "foreign" : mode === "mode-stop" || preMode ? (req, res) => {
    req.resume();
    res.once("close", () => { modeClosed = true; });
    modeIssued = true;
  } : true);
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  if (mode === "legacy") boot.legacyPollingCursor = 75;
  if (mode === "wrong-bot") boot.workspace.botId = 123;
  let worker: Worker | undefined;
  try {
    const stop = m.Transport.createTelegramTransportWorkerStop();
    if (mode === "pre-stopped") stop.request();
    if (mode === "mode-stop" || preMode || modeReturn) {
      const lifetime = m.Transport.launchTelegramTransportWorker(buffer => worker = launchWorker(m, boot, buffer));
      try {
        await until(() => (modeReturn ? Atomics.load(modeReturn, 0) === 1 : preMode ? existsSync(marker(dir, "startup-held")) : modeIssued) || undefined,
          "exact Worker bootstrap phase before cancellation");
        assert.equal(m.Locks.parseTelegramLockEntry(m.Locks.readTelegramRuntimeState(boot.path).profiles[boot.profile]?.transport)?.busSocketPath, boot.endpoint);
        if (lostElection) m.Locks.mutateTelegramRuntimeStateSection(boot.path, boot.profile, "transport",
          prior => ({ value: { ...prior as TelegramLockEntry, leaderEpoch: "replacement" }, result: undefined }), { isCurrent: () => true });
      } finally {
        if (!lostElection) void lifetime.stop();
        if (preMode) writeFileSync(marker(dir, "startup-release"), "release");
        if (modeReturn) { Atomics.store(modeReturn, 0, 2); Atomics.notify(modeReturn, 0); }
      }
      const exit = lostElection ? assert.rejects(lifetime.exited, /without confirmed drain/) : lifetime.exited;
      assert.equal(await Promise.race([exit.then(() => true), delay(2000, false, { ref: false })]), true,
        "Only an explicit startup stop can confirm drain");
      if (preMode) assert.equal(modeIssued, false, "stopped startup cannot issue getMe");
      if (mode === "mode-stop") await until(() => modeClosed || undefined, "getMe socket closed after stop");
      assert.equal(webhook, 0);
      assert.deepEqual(offsets, []);
      assert.deepEqual(source.read(), original);
      return;
    }
    const started = worker = launchWorker(m, boot, stop.buffer);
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
      assert.equal(outcome.code, 0, "occupied predecessor refuses before polling with confirmed drain");
    } else if (mode === "missing-mode" || mode === "wrong-bot") {
      assert.match(String(outcome.failure), /requires fresh bot identity and private Thread capability/);
    } else {
      assert.equal(outcome.code, 0, String(outcome.failure));
      if (mode === "pre-stopped") assert.deepEqual(readFileSync(boot.path), stateBefore,
        "A stop already requested at isolate entry must not claim or release the endpoint");
    }
    assert.equal(webhook, mode === "uncertain-bootstrap" ? 1 : 0);
    assert.deepEqual(offsets, mode === "uncertain-bootstrap" ? [-1] : []);
    if (mode === "uncertain-bootstrap") {
      const snapshot = journal(m, boot).read();
      assert.deepEqual([snapshot.acceptedThroughUpdateId, snapshot.entries], [undefined, []]);
    } else assert.deepEqual(source.read(), original, "refusal cannot consume custody");
  } finally {
    await worker?.terminate();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    lock.release();
  }
}

export async function witnessWorkerCursorHandoff(dir: string, variant: Variant,
  mode: "ready" | "session" | "config" | "disk" | "election" | "journal" | "stop" | "startup-revoked" | "startup-stop" | "startup-failure") {
  const { m, lock, ctx, boot } = await elect(dir, variant, "cursor");
  const { Locks, Paths, Journal, Transport } = m;
  boot.holdStartup = mode === "startup-failure" ? "failure"
    : mode === "startup-revoked" || mode === "startup-stop" ? "listener" : undefined;
  const Config = await load<typeof import("../../lib/config.ts")>(variant, "config");
  const Updates = await load<typeof import("../../lib/updates.ts")>(variant, "updates");
  const configPath = join(dir, "telegram.json");
  const profileName = boot.workspace.profileName!;
  writeFileSync(configPath, JSON.stringify({ profiles: { [profileName]: { botToken: token, lastUpdateId: 75 },
    other: { botToken: "456:synthetic" } } }), { mode: 0o600 });
  const config = Config.createTelegramConfigStore({ agentDir: dir, configPath });
  await config.load();
  assert.ok(config.activateProfile(profileName));
  const currentOwner = () => {
    const state = lock.getState();
    return state.kind === "active-here" ? state.lock : undefined;
  };
  const pollingJournal = legacyJournal(m, boot);
  const references = Journal.createTelegramUpdateJournalReferenceRegistry();
  const ledger = admission(m, boot);
  let generation = 1, preparations = 0;
  let stopping: Promise<string> | undefined, replacementEpoch: TelegramLockEntry["leaderEpoch"], startupError: unknown;
  let worker: Awaited<ReturnType<ReturnType<typeof Transport.createTelegramTransportWorkerHost>["start"]>> | undefined;
  let pollClosed = false, webhook = 0;
  const offsets: number[] = [];
  const api = createWorkerFixtureServer(async (req, res) => {
    if (req.url === "/deleteWebhook") { webhook++; res.end(JSON.stringify({ ok: true, result: true })); return; }
    assert.equal(req.url, "/getUpdates");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    offsets.push(JSON.parse(Buffer.concat(chunks).toString()).offset);
    res.once("close", () => { pollClosed = true; });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  boot.url = `http://127.0.0.1:${address.port}`;
  const prepareCursor = Updates.createTelegramPollingCursorPreparation({
    config, references, capturePollingOwner: () => lock.capturePollingOwner({ get: () => ctx, getGeneration: () => generation,
      isCurrent: (_ctx, captured) => generation === captured }),
    resolveBinding: Journal.createTelegramUpdateJournalRuntimeBindingResolver({
      getProfileName: () => profileName, getBotToken: config.getBotToken, getBotId: () => undefined,
      getJournalPath: () => mode === "journal"
        ? Paths.resolveTelegramSessionPollingJournalPath("wrong", dir, profileName) : boot.owner.journalPath!,
      getWorkspaceAdmission: () => ledger,
      withSourceSerialization: Journal.createTelegramJournalSourceSerialization(() =>
        Journal.getTelegramJournalSourceMutexPath(Paths.resolveTelegramRuntimeDir(dir))),
    }),
    onReleaseError: error => assert.fail(String(error)),
    onConfigChange() {
      preparations++;
      assert.equal(pollingJournal.readPollingCursor(), 75, "journal commits before Config removes its pointer");
      assert.equal(currentOwner()?.busSocketPath, undefined);
      if (mode === "session") generation++;
      if (mode === "config") assert.ok(config.activateProfile("other"));
      if (mode === "election") {
        lock.release();
        const acquired = lock.acquire(ctx);
        assert.ok(acquired.ok);
        replacementEpoch = acquired.lock.leaderEpoch;
        assert.notEqual(replacementEpoch, boot.owner.leaderEpoch);
      }
      if (mode === "stop") stopping = locked.stop();
    },
  });
  const host = Transport.createTelegramTransportWorkerHost({
    prepareCursor(...args) {
      if (mode === "disk") {
        const disk = JSON.parse(readFileSync(configPath, "utf8"));
        disk.profiles[profileName].allowedUserId = 8;
        writeFileSync(configPath, JSON.stringify(disk));
      }
      return prepareCursor(...args);
    },
    getLegacyPollingCursor: config.getLegacyPollingCursor,
  });
  const locked = Locks.createTelegramLockedPollingRuntime({
    lock, hasBotToken: config.hasBotToken, updateStatus() {},
    isContextCurrent: () => mode !== "startup-revoked" || generation === 1,
    async startPolling() {
      const elected = currentOwner();
      assert.ok(Locks.isSameTelegramLockOwner(elected, boot.owner));
      const originalGeneration = generation, originalConfig = config.captureConnectionScope(profileName, { allowCursorCutover: true });
      try {
        worker = await host.start({ boot: { ...boot, agentDir: dir }, entry: new URL(import.meta.url),
          protocol: protocol(m), currentOwner, timeoutMs: 6000, isCurrent: () => generation === originalGeneration && originalConfig() });
      } catch (error) { startupError = error; throw error; }
    },
    async stopPolling() {
      const draining = host.stop();
      if (worker) assert.equal(host.stop(), draining);
      await draining;
      if (worker) assert.equal(worker.getExitCode(), 0);
      if (worker || mode === "startup-stop")
        assert.equal(currentOwner()?.leaderEpoch, boot.owner.leaderEpoch, "release follows confirmed native drain");
      if (mode === "startup-stop") {
        const { probeTelegramBusEndpoint } = await load<typeof import("../../lib/bus-transport.ts")>(variant, "bus-transport");
        assert.equal((await probeTelegramBusEndpoint({ endpoint: boot.endpoint, timeoutMs: 200 })).reachable, false,
          "the native listener is closed before the lock can release");
      }
    },
  });
  try {
    const started = locked.start(ctx);
    void started.catch(() => {});
    if (boot.holdStartup) {
      await until(() => existsSync(marker(dir, "startup-held")) || undefined, "held Worker phase before readiness");
      assert.equal(currentOwner()?.busSocketPath, boot.endpoint);
      if (mode === "startup-revoked") generation++;
      else {
        stopping = locked.stop();
        void stopping.catch(() => {});
      }
      try {
        await until(() => existsSync(marker(dir, "startup-stop-seen")) || undefined, "stop cell before native startup release");
      } finally { writeFileSync(marker(dir, "startup-release"), "release"); }
      assert.equal((await started).ok, false);
      if (mode === "startup-stop") {
        assert.equal(await stopping, "Telegram bridge disconnected.");
        assert.equal(currentOwner(), undefined);
      } else if (mode === "startup-failure") {
        assert.ok(stopping);
        await assert.rejects(stopping, /without confirmed drain/);
        assert.equal(currentOwner()?.leaderEpoch, boot.owner.leaderEpoch, "an unrelated startup failure preserves the epoch");
      } else {
        assert.match(String(startupError), /startup was superseded/, "scope revocation, not a readiness timeout, caused the stop");
        assert.equal(currentOwner()?.leaderEpoch, boot.owner.leaderEpoch, "stale startup may not release the elected epoch");
        const { probeTelegramBusEndpoint } = await load<typeof import("../../lib/bus-transport.ts")>(variant, "bus-transport");
        assert.equal((await probeTelegramBusEndpoint({ endpoint: boot.endpoint, timeoutMs: 200 })).reachable, false,
          "failed stale startup must not leave the native listener serving");
      }
    } else if (mode === "ready") {
      assert.equal((await started).ok, true);
      await until(() => offsets.length || undefined, "native poll at transferred offset");
      assert.deepEqual(offsets, [76]);
      assert.equal(await locked.stop(), "Telegram bridge disconnected.");
      await until(() => pollClosed || undefined, "native polling request closed");
      assert.equal(currentOwner(), undefined);
      const retained = Locks.readTelegramRuntimeState(boot.path).profiles[boot.profile]?.transport;
      assert.deepEqual(retained, { journalPath: boot.owner.journalPath });
    } else if (mode === "stop") {
      assert.equal((await started).ok, false);
      assert.ok(stopping);
      await stopping;
      assert.equal(currentOwner(), undefined);
    } else {
      await assert.rejects(started, /superseded|election changed|journal binding is unavailable/);
      assert.equal(currentOwner()?.busSocketPath, undefined);
      if (mode === "election") assert.equal(currentOwner()?.leaderEpoch, replacementEpoch);
    }
    assert.equal(preparations, mode === "journal" ? 0 : 1);
    assert.deepEqual(references.list(), []);
    assert.deepEqual(offsets, mode === "ready" ? [76] : []);
    if (mode !== "ready") assert.equal(webhook, 0);
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(saved.profiles[profileName].lastUpdateId, mode === "journal" ? 75 : undefined);
    assert.equal((["ready", "startup-revoked", "startup-stop"].includes(mode) ? journal(m, boot) : pollingJournal).readPollingCursor(), mode === "journal" ? undefined : 75);
  } finally {
    if (boot.holdStartup) writeFileSync(marker(dir, "startup-release"), "release");
    try { await host.stop().catch(() => {}); }
    finally {
      api.closeAllConnections();
      await new Promise<void>(resolve => api.close(() => resolve()));
      lock.release();
    }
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
    ...(boot.custody === "startup" && generation === 2 ? {
      async beforeHeartbeat() {
        publish(boot.dir, "startup-registration-ack", "receiver registered");
        await until(() => existsSync(marker(boot.dir, "startup-allow-heartbeat")) || undefined, "release ready heartbeat");
      },
    } : {}),
    async afterAppend(id) {
      if (predecessor || id !== 102) return;
      if (boot.custody === "startup") assert.ok(existsSync(marker(boot.dir, "startup-allow-heartbeat")), "Bootstrap ACK is not recipient readiness");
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
      if (boot.custody === "lost-ack") return true;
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
  let lifetime: ReturnType<Modules["Transport"]["launchTelegramTransportWorker"]> | undefined;
  let workerExit: Promise<unknown[]> | undefined, fixtureError: unknown;
  const peers = new Map<number, { child: ReturnType<typeof spawn>; exit: Promise<unknown[]>; stopping: boolean; diagnostic: () => string }>();
  const originals = mode === "startup" ? startupOriginals : startupOriginals.slice(0, 1);
  const ids = originals.map(update => update.update_id);
  const cursor = ids.at(-1)!;
  const source = journal(first.m, first.boot), inbox = source.recipient("peer");
  const { Bus, Locks, Threads } = first.m;
  const offsets: number[] = [];
  let provisions = 0, deletions = 0;
  let nextPollAt: number | undefined, closedPollAt: number | undefined;
  let requestedStopAt: number | undefined, workerStopSignalAt: number | undefined;
  const api = createWorkerFixtureServer(async (req, res) => {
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
          if ((mode === "lost-ack" || mode === "startup") && body.offset === undefined) return reply(originals); // Cold polling-batch probe.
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
        case "/deleteForumTopic":
          assert.equal(mode, "lost-ack");
          assert.equal(++deletions, 1);
          assert.equal(body.chat_id, chatId);
          assert.equal(body.message_thread_id, targets.peer.threadId);
          return reply(true);
        case "/createForumTopic":
          assert.ok(++provisions <= (mode === "lost-ack" ? 2 : 1));
          assert.equal(body.chat_id, chatId);
          return reply({ message_thread_id: provisions === 1 ? targets.peer.threadId : targets.host.threadId, name: body.name });
        case "/sendMessage":
          assert.equal(body.message_thread_id, provisions === 1 ? targets.peer.threadId : targets.host.threadId);
          return reply({ message_id: 500 + provisions, chat: { id: chatId }, message_thread_id: body.message_thread_id });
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
    if (hostStopCase) {
      lifetime = first.m.Transport.launchTelegramTransportWorker(buffer =>
        worker = launchWorker(first.m, current.boot, buffer));
      assert.ok(worker);
    } else worker = launchWorker(first.m, current.boot);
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
    assert.ok(lifetime);
    assert.equal(await Promise.race([lifetime.exited.then(() => true), delay(2000, false, { ref: false })]), true,
      "Worker confirms drain and exits without waiting for the outer relay deadline");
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
      assert.ok(lifetime);
      const draining = lifetime.stop();
      assert.equal(lifetime.stop(), draining, "Concurrent stops must join the original drain");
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
    const setCleanup = (automaticCleanup: boolean) => writeFileSync(join(dir, "telegram.json"), JSON.stringify({
      profiles: { default: { botToken: token, allowedUserId: chatId } }, threads: { automaticCleanup },
    }));
    setCleanup(false);
    legacyJournal(first.m, first.boot).appendBatch([], 101);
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
      current = await elect(dir, variant);
      await seedPolling(current.m, current.boot, current.lock.owns).appendBatch(originals, cursor);
      assert.deepEqual(readOriginals(), originals);
      assert.equal(current.boot.owner.journalPath, first.boot.owner.journalPath);
      assert.notEqual(current.boot.owner.leaderEpoch, first.boot.owner.leaderEpoch);
      startWorker();
      await sample(() => offsets.includes(cursor + 1) || undefined, "cold Worker entered its held long poll before registration");
      assert.deepEqual(inbox.read().entries, []);
    } else {
      const late = await sample(() => readMarker("late-ack-held"), "real predecessor receipt held before socket write");
      assertReceipt(late, cursor, old.registration);
      predecessorSnapshot = inbox.read();
      assert.deepEqual(predecessorSnapshot.entries.map(row => row.updateId), ids);
      assert.equal(source.readPollingCursor(), cursor);
      if (mode === "lost-ack") {
        assert.equal(source.read().entries[0]?.inputClaim?.phase, "running");
        await stopPeer(1);
        // Advance only the roster clock, after the OS child has actually exited.
        publish(dir, "peer-exited", "closed");
        await sample(() => existsSync(marker(dir, "peer-preserved")) || undefined, "confirmed-dead preservation");
        assert.ok((await retainedBinding())?.inactiveSinceMs, "Preservation must detach the confirmed-dead peer before slot pressure");
        assert.equal(deletions, 0);
        await stopWorker();
        setCleanup(true);
        assert.deepEqual(inbox.read(), predecessorSnapshot);
        assert.deepEqual(readOriginals(), originals);
        assert.equal(source.read().entries[0]?.failure, undefined);
        current = await elect(dir, variant);
        const { boot, lock, m } = current;
        assert.equal(boot.owner.journalPath, first.boot.owner.journalPath);
        const seed = Threads.createTelegramTopicTargetStore({
          path: boot.path, canPersist: lock.owns,
          consolidated: { captureAuthority: () => lock.owns, publishIfOwned: lock.publishStateSectionIfOwned! },
        });
        await seed.load();
        assert.equal(seed.getActiveByInstanceId("peer"), undefined);
        const stale = Date.now() - 60_000;
        assert.equal(originalBinding.slot, "A");
        // Ordinary upsert deliberately preserves activity. Age only the exact
        // detached fixture assignment under the fresh election before launch.
        assert.ok(lock.publishStateSectionIfOwned!("workspace", value => {
          const row = (value as { workspaceBindings: typeof originalBinding[] }).workspaceBindings
            .find(binding => binding?.bindingKey === originalBinding.bindingKey);
          assert.ok(row?.inactiveSinceMs);
          row.updatedAtMs = row.inactiveSinceMs = row.lastMeaningfulUseAtMs = stale;
          return { value, result: true };
        }, { isCurrent: lock.owns }).committed);
        await seed.load();
        fillWorkerPool(m, seed, dir, 1);
        await seed.persist();
        assert.equal((await retainedBinding())?.lastMeaningfulUseAtMs, stale);
        boot.explicitConnect = true;
        const previousPolls = offsets.length;
        startWorker();
        await sample(() => offsets.includes(cursor + 1, previousPolls) || undefined, "replacement Worker retained polling cursor");
        assert.deepEqual(readOriginals(), originals);
        const successor = await connect(m, boot, "host", {
          sessionGeneration: 1, processBirthId: m.Process.getTelegramProcessBirthIdentity(process.pid, 1),
          observeResponse() { fixtureError = new Error("Old delivery reached the recycled slot"); return true; },
        });
        try {
          assert.equal(successor.slot, old.slot);
          assert.equal(provisions, 2);
          assert.equal(await retainedBinding(), undefined);
          await sample(() => deletions === 1 || undefined, "released Thread cleanup after slot reuse");
        } finally { await successor.stop(); }
        await stopWorker();
        assert.deepEqual(inbox.read(), predecessorSnapshot, "slot reuse cannot replay or discard begun work");
        assert.equal(source.readPollingCursor(), cursor);
        if (fixtureError) throw fixtureError;
        await seed.load();
        assert.equal(seed.isRetiredWorkspaceTarget(targets.peer), true);
        assert.equal(seed.getWorkspaceBindingByTarget(targets.host, "host")?.slot, old.slot);
        assert.deepEqual(successor.inbox.read().entries, []);
        return;
      }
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
    const replacementPending = preparedReplacement ?? startPeer(2);
    if (mode === "startup") {
      await sample(() => existsSync(marker(dir, "startup-registration-ack")) || undefined, "replacement registered before its ready heartbeat");
      assert.deepEqual(inbox.read().entries, []);
      assert.deepEqual(readOriginals(), originals);
      writeFileSync(marker(dir, "startup-allow-heartbeat"), "ready");
    }
    const replacement = await replacementPending;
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
      const blocker = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(
        first.m.Journal.getTelegramJournalSourceMutexPath(first.m.Paths.resolveTelegramRuntimeDir(dir)));
      try {
        blocker.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
        writeFileSync(marker(dir, "late-ack-release"), "write original response");
        await sample(() => readMarker("source-contended") === 102 || undefined, "reconciliation waiting for journal source");
        assert.ok(existsSync(marker(dir, "late-ack-refused")));
        assert.ok(!existsSync(marker(dir, "startup-committed")), "No re-forward during acknowledgement reconciliation");
      } finally { blocker.close(); }
      await sample(() => {
        const relayed = readMarker("late-ack-relayed");
        if (!relayed) return undefined;
        assert.deepEqual(relayed, { requestId, ok: true, exactReceipt: true },
          "The relay must write the exact positive ACK, not a timeout or mismatched receipt");
        return existsSync(marker(dir, "late-ack-refused")) && source.read().entries[0]?.inputClaim?.phase === "running" || undefined;
      }, "old positive reached sender and was rejected by the registration fence");
      assert.equal(source.read().entries[0]?.failure, undefined);
      assert.deepEqual(readOriginals(), originals, "the former generation's exact positive receipt cannot settle custody");
      assert.deepEqual(inbox.read(), predecessorSnapshot, "old durable recipient custody remains unchanged");
      await stopPeer(1);
      await stopPeer(2);
      await stopWorker();
      assert.deepEqual(inbox.read(), predecessorSnapshot);
      assert.ok(!existsSync(marker(dir, "startup-committed")));
      return;
    }
    await sample(() => existsSync(marker(dir, "startup-committed")) || undefined, "first original present in replacement journal before ACK");
    assert.deepEqual(inbox.read().entries.map(row => row.updateId), [102]);
    assert.deepEqual(readOriginals(), originals);

    {
      assert.deepEqual(source.read().entries.map(row => [row.updateId, row.state]),
        ids.map(id => [id, "pending"]), "Waiting for registration did not spend a delivery attempt");
      assert.deepEqual(offsets, [102, undefined, cursor + 1], "Registration woke the drain without another polling response");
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
    }

    writeFileSync(marker(dir, "startup-release-ack"), "release");
    await sample(() => ids.every(id => existsSync(marker(dir, `startup-ack-${id}`))) || undefined, "current exact receipts for the retained polling rows");
    assert.equal(source.readPollingCursor(), cursor);
    assert.deepEqual(inbox.read().entries.map(({ update }) => update), originals.map(({ update_id, message }) => ({
      update_id, message: { ...message, pi_telegram_source_update_id: update_id },
    })));
    for (const id of ids) assertReceipt(readMarker(`startup-ack-${id}`), id, replacement.registration);
    assert.deepEqual(offsets, [102, undefined, cursor + 1]);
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

if (!isMainThread && new URL(import.meta.url).search === "?loopback") await installLoopback(workerData as WorkerBoot);
else if (!isMainThread) await runWorker(workerData as WorkerBoot);
else if (process.argv[2] === "peer") await runPeer(JSON.parse(process.argv[3]!) as Boot);
else if (process.argv[2] === "custody-peer") await runCustodyPeer(JSON.parse(process.argv[3]!) as Boot, Number(process.argv[4]));
