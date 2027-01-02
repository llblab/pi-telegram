/** Hold actual Worker registration boundaries in the isolated two-root integration child. Zones: telegram, tests. */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mock } from "node:test";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Threads from "node:worker_threads";

// Application requests and ACKs use real sockets. Only namespace tests need
// a fixture port to stage and resume the same Worker-owned dormant operation.
type NamespaceStep = { action: "prepare"; sourceKey: string; issued: boolean; retainForRefresh?: boolean } | { action: "inspect" | "finish" | "replace-root" };
const fields = ["entered", "released", "completed", "leaderStarts", "leaderReady", "startupDelayed",
  "probeReceived", "received", "prepared", "returned", "wireReceipts", "refusals", "peerPid", "apiCaptured", "apiCurrent", "apiStale", "apiAccepted", "apiRejected", "apiUnconfirmed", "httpDone", "checks",
  "armFault", "faults", "nativeReturn", "nativeError", "authorityError", "issuedError", "ack", "correlated", "authorityRefusal",
  "sdkLine", "sdkCaller", "sdkCause", "sdkNested",
  "physicalId", "records", "receiverReplacements", "confirmedOrigin", "heldReleases", "heldCompletions", "lateHeldCompletions"] as const;
type Field = typeof fields[number];

// Only the isolated host and its elected Worker opt in. Keep production identities unchanged.
export function observeRegistrationWorker(phase: string, artifact: "source" | "compiled", holdLeaderRejoin = false) {
  const cells = new Int32Array(new SharedArrayBuffer((fields.length + 256) * Int32Array.BYTES_PER_ELEMENT));
  let namespace: Threads.MessagePort | undefined;
  mock.module("node:worker_threads", { namedExports: { ...Threads, Worker: class extends Threads.Worker {
    constructor(entry: URL, options: Threads.WorkerOptions) {
      // App/tool Workers must retain their native entry and lifetime.
      if (!options?.workerData?.stopCell || !options.workerData.owner?.instanceId) {
        super(entry, options);
        return;
      }
      const channel = phase === "warm-original" || phase === "os-original" ? new Threads.MessageChannel() : undefined;
      super(new URL(import.meta.url), { ...options, execArgv: [...(options.execArgv ?? []), "--experimental-test-module-mocks"],
        transferList: [...(options.transferList ?? []), ...(channel ? [channel.port2] : [])],
        workerData: { ...options.workerData, observer: { phase, artifact, cells, entry: entry.href, port: channel?.port2, holdLeaderRejoin } } });
      this.once("error", (error: Error) => {
        const frames = error.stack?.match(/[\w-]+\.(?:ts|js):\d+:\d+/g)?.slice(0, 6);
        const reason = /busy|conflict|invalid|unavailable|refused|changed|unconfirmed|stopped|expired|aborted|did not start/i.exec(error.message)?.[0];
        console.error("transport-worker-failure", { phase, reason, frames });
      });
      if (channel) {
        namespace = channel.port1;
        namespace.unref();
        channel.port1.once("close", () => { if (namespace === channel.port1) namespace = undefined; });
        this.once("exit", () => channel.port1.close());
      }
    }
  } } });
  const read = (field: Field) => Atomics.load(cells, fields.indexOf(field));
  return {
    read,
    closeNamespace() { namespace?.close(); },
    async namespace(step: NamespaceStep) {
      const port = namespace;
      assert.ok(port);
      return new Promise<string>((resolve, reject) => {
        const closed = () => reject(new Error("Original Workspace Worker stopped"));
        port.once("close", closed);
        port.once("message", (result: string) => {
          port.off("close", closed);
          if (result.startsWith("error:")) reject(new Error(result));
          else resolve(result);
        });
        port.postMessage(step);
      });
    },
    observeMessage: (id: number) => { Atomics.store(cells, fields.indexOf("physicalId"), id); },
    httpDone: () => { Atomics.store(cells, fields.indexOf("httpDone"), 1); },
    armFault: () => { Atomics.store(cells, fields.indexOf("armFault"), 1); },
    peerPids() {
      const received = read("received");
      assert.ok(received <= 1, "The same peer must not repeat registration");
      return received ? [read("peerPid")] : [];
    },
    transportChecks() {
      const count = read("checks");
      assert.ok(count <= cells.length - fields.length, "Original API transport observation overflow");
      return Array.from({ length: count }, (_, index) => {
        const sample = Atomics.load(cells, fields.length + index);
        return { current: !!(sample & 2), completed: sample & 1 };
      });
    },
    snapshot: () => Object.fromEntries(fields.map(field => [field, read(field)])),
    release() {
      const latch = fields.indexOf("released");
      Atomics.store(cells, latch, 1);
      Atomics.notify(cells, latch);
    },
  };
}

if (!Threads.isMainThread) {
  const { phase, artifact, cells, entry }: { phase: string; artifact: string; cells: Int32Array; entry: string } = Threads.workerData.observer;
  const host = Threads.workerData.owner.instanceId;
  const mark = (field: Field) => Atomics.add(cells, fields.indexOf(field), 1);
  async function hold() {
    // Before listen there is no native handle to keep an async Atomics waiter alive.
    const keepAlive = setInterval(() => {}, 60_000);
    try {
      mark("entered");
      await Atomics.waitAsync(cells, fields.indexOf("released"), 0).value;
      mark("completed");
    } finally { clearInterval(keepAlive); }
  }
  const url = (name: string) => new URL(artifact === "source" ? `../../lib/${name}.ts` : `../../dist/lib/${name}.js`, import.meta.url).href;
  if (phase === "sdk-refusal") {
    const model: typeof import("../../lib/threads.ts") = await import(url("threads"));
    mock.module(url("threads"), { namedExports: { ...model, createTelegramTopicTargetStore(options: Parameters<typeof model.createTelegramTopicTargetStore>[0]) {
      const store = model.createTelegramTopicTargetStore(options), commit = store.commitWorkspaceRestoreRegistration;
      store.commitWorkspaceRestoreRegistration = async (candidate, publish, pending) => {
        // Force the canonical binding check to refuse without changing persisted State.
        try { await commit({ ...candidate, bindingKey: "fixture-mismatch" }, publish, pending); }
        catch (error) {
          mark("refusals");
          if (artifact === "compiled" && error instanceof Error) throw new Error(error.message + " private-fixture-detail");
          throw error;
        }
      };
      return store;
    } } });
  }
  if (phase === "publication" || phase === "connect-protocol") {
    const model: typeof import("../../lib/threads.ts") = await import(url("threads"));
    mock.module(url("threads"), { namedExports: { ...model, createTelegramTopicTargetStore(options: Parameters<typeof model.createTelegramTopicTargetStore>[0]) {
      const store = model.createTelegramTopicTargetStore(options), persist = store.persist;
      store.persist = async (...args) => {
        if (store.getBotState().threadMode === "enabled") {
          store.persist = persist;
          if (phase === "publication") await hold();
          else { mark("startupDelayed"); await new Promise(resolve => setTimeout(resolve, 2500)); }
        }
        return persist(...args);
      };
      return store;
    } } });
  }
  const original = new AsyncLocalStorage<boolean>();
  let checking = false;
  if (phase === "os-original") {
    const { default: defaultExport, ...fs } = await import("node:fs");
    mock.module("node:fs", { defaultExport, namedExports: { ...fs, openSync(...args: Parameters<typeof fs.openSync>) {
      if (checking && args[0] === Threads.workerData.path &&
          Atomics.exchange(cells, fields.indexOf("armFault"), 0)) {
        mark("faults");
        throw new Error("Fixture original ownership observation refused");
      }
      return fs.openSync(...args);
    } } });
  }
  const port: Threads.MessagePort | undefined = Threads.workerData.observer.port;
  if (port) {
    const model: typeof import("../../lib/threads.ts") = await import(url("threads"));
    const { createHash } = await import("node:crypto");
    const { profile, owner, workspace } = Threads.workerData;
    let store: ReturnType<typeof model.createTelegramTopicTargetStore> | undefined;
    mock.module(url("threads"), { namedExports: { ...model,
      createTelegramTopicTargetStore(options: Parameters<typeof model.createTelegramTopicTargetStore>[0]) {
        const created = model.createTelegramTopicTargetStore(options);
        if (options.consolidated) { assert.equal(store, undefined); store = created; }
        return created;
      },
    } });
    const locks: typeof import("../../lib/locks.ts") = await import(url("locks"));
    let resume: ((finish: boolean) => Promise<string>) | undefined;
    const run = async (step: NamespaceStep) => {
      assert.ok(store);
      if (step.action === "replace-root") {
        // This witness preserves transport. Do not expose a second fault
        // (missing State between renames) to the Worker's ownership checks.
        const warm = phase === "warm-original";
        assert.ok(warm || phase === "os-original");
        assert.ok(resume);
        const { agentDir, path } = Threads.workerData;
        const runtime = dirname(path);
        const paths: typeof import("../../lib/paths.ts") = await import(url("paths"));
        assert.equal(path, paths.resolveTelegramStatePath(agentDir));
        assert.match(agentDir, warm ? /[/\\]pt-warm-original-[^/\\]+$/u : /[/\\]pt-os-original-[^/\\]+$/u);
        const replacement = join(agentDir, warm ? "replacement-envelope.json" : "os-envelope.json");
        assert.ok(existsSync(replacement));
        renameSync(runtime, join(agentDir, warm ? "displaced-runtime-root" : "os-displaced-runtime"));
        mkdirSync(runtime, { mode: 0o700 });
        renameSync(replacement, path);
        return "replaced";
      }
      if (step.action !== "prepare") { assert.ok(resume); return resume(step.action === "finish"); }
      assert.equal(resume, undefined);
      // A replacement may drain the old transport before the second observation.
      // Retain only the fixture continuation, not a listener or election grant.
      if (step.retainForRefresh) port.ref();
      const binding = { ...model.createTelegramWorkspaceBindingIdentity("/os-dormant-original", 0, "original-session")!,
        slot: "C", threadName: "Atlas", target: { chatId: 77, threadId: 900 }, updatedAtMs: 1 };
      const source = { kind: "leader" as const, cwd: binding.cwd, instanceId: "original",
        ...(profile !== "default" ? { telegramProfile: profile } : {}) };
      const record = { profileKey: model.getTelegramThreadOwnerKey(source), owner: source, instanceId: source.instanceId,
        slot: binding.slot, threadName: binding.threadName, target: binding.target, status: "active" as const, createdAtMs: 1, updatedAtMs: 1 };
      store.upsert(record);
      store.upsertWorkspaceBinding(binding);
      await store.persist();
      const view = store.workspaceRestore({ profileName: profile, tokenSha256: createHash("sha256").update(workspace.botToken).digest("hex") });
      const auth = { executor: { instanceId: owner.instanceId, leaderEpoch: String(owner.leaderEpoch) }, operatorUserId: 77, isCurrent: () => true };
      const request = { operationId: "os-original", binding: store.listWorkspaceBindings().find(row => row.bindingKey === binding.bindingKey)!,
        owner: store.getByProfileKey(record.profileKey)!, target: { chatId: 77, threadId: 901 },
        source: { journalBindingKey: step.sourceKey, updateIds: [900] } };
      assert.ok(model.isTelegramWorkspaceRestoreRequest(request));
      const rebound = await view.commitLiveRebind(request, { kind: "leader", instanceId: "original", sessionId: "original-session",
        generation: "fixture-recipient" }, auth, { holdInput: true });
      assert.ok(rebound);
      const advance = async (intent: typeof rebound, action: "release" | "issue-input") => {
        let result: typeof rebound | undefined;
        await locks.runTelegramRuntimeStatePhase(locks.withTelegramRuntimeStateTransaction, Threads.workerData.path,
          stateLoan => { result = view.advanceLiveRebind(intent, action, { ...auth, stateLoan }); }, auth.isCurrent);
        assert.ok(result);
        return result;
      };
      const saved = step.issued ? await advance(rebound, "release") : rebound;
      resume = async finish => {
        if (!finish) { assert.deepEqual(view.listLiveRebindings(), [saved]); return "retained"; }
        // A refused original may be checked again after a later startup; never advance a successful one twice.
        try {
          await advance(saved, step.issued ? "issue-input" : "release");
          resume = undefined;
          return "ready";
        }
        catch (error) { if (error instanceof model.TelegramWorkspaceRestoreEvidenceError) return error.reason; throw error; }
      };
      return record.profileKey;
    };
    port.on("message", (step: NamespaceStep) => { void run(step).then(value => port.postMessage(value),
      error => {
        const frames = error instanceof Error ? error.stack?.match(/(?:threads|locks|registration-worker)\.(?:ts|js):\d+/g) : undefined;
        port.postMessage(`error:${step.action}:${error instanceof Error ? error.name : "unknown"}:${frames?.join(",")}`);
      }); });
    port.unref();
  }
  const carrier = phase === "sdk-peer" || phase === "sdk-replace";
  if (carrier) {
    const ownership: typeof import("../../lib/ownership.ts") = await import(url("ownership"));
    mock.module(url("ownership"), { namedExports: { ...ownership,
      createTelegramBusMessageOwnershipRuntime(...args: Parameters<typeof ownership.createTelegramBusMessageOwnershipRuntime>) {
        const runtime = ownership.createTelegramBusMessageOwnershipRuntime(...args), record = runtime.recordFollower;
        runtime.recordFollower = (...values) => {
          const stored = record(...values);
          if (values[0].messageId === Atomics.load(cells, fields.indexOf("physicalId"))) mark("records");
          return stored;
        };
        return runtime;
      },
    } });
  }
  let evictionStore: import("../../lib/threads.ts").TelegramTopicTargetStore | undefined;
  const pressure = phase === "queue-pressure";
  const registrationClock = new AsyncLocalStorage<number>();
  if (phase === "queue-revoke" || pressure) {
    const model: typeof import("../../lib/threads.ts") = await import(url("threads"));
    mock.module(url("threads"), { namedExports: { ...model,
      createTelegramTopicTargetStore(options: Parameters<typeof model.createTelegramTopicTargetStore>[0]) {
        const store = model.createTelegramTopicTargetStore(options);
        if (options.consolidated) evictionStore = store;
        if (pressure && options.consolidated) {
          const release = store.releaseWorkspaceSlot;
          store.releaseWorkspaceSlot = async (...args) => {
            assert.equal(args[0].target.threadId, 42);
            assert.ok(existsSync(join(Threads.workerData.agentDir, "recipient-staged")));
            const released = await release(...args);
            if (released) mark("receiverReplacements");
            return released;
          };
        }
        return store;
      },
    } });
  }
  const bus: typeof import("../../lib/bus.ts") = await import(url("bus"));
  let registry: ReturnType<typeof bus.createTelegramBusFollowerRegistry> | undefined;
  mock.module(url("bus"), { namedExports: { ...bus,
    ...(phase === "held-restore" ? {
      createTelegramBusLiveRebindController(deps: Parameters<typeof bus.createTelegramBusLiveRebindController>[0]) {
        const run = bus.createTelegramBusLiveRebindController(deps);
        let release: Pick<Parameters<typeof run>[0], "instanceId" | "operationId" | "preparedSource"> | undefined;
        return async (input: Parameters<typeof run>[0]) => {
          if ("mode" in input && input.mode === "release") {
            mark("heldReleases");
            release = { instanceId: input.instanceId, operationId: input.operationId, preparedSource: structuredClone(input.preparedSource) };
          }
          const result = await run(input);
          const dir = Threads.workerData.agentDir;
          if (result?.status === "observed" && "mode" in input && input.mode === "observe-held" &&
              existsSync(join(dir, "replace-held-registration"))) {
            const peer = registry?.get(input.instanceId);
            assert.ok(registry && peer?.registrationIncarnation);
            registry.register(peer);
            assert.notEqual(registry.get(input.instanceId)?.registrationIncarnation, peer.registrationIncarnation);
            renameSync(join(dir, "replace-held-registration"), join(dir, "held-registration-replaced"));
          }
          if (result?.status === "released" && "mode" in input && input.mode === "release" &&
              existsSync(join(dir, "lose-held-release-reply"))) {
            renameSync(join(dir, "lose-held-release-reply"), join(dir, "held-release-reply-lost"));
            return undefined;
          }
          if (result?.status === "command-observed" && result.command === "completed") {
            // /continue can finish enqueueing before the original's queued receipt settles.
            if (!result.sourceAck) {
              writeFileSync(join(Threads.workerData.agentDir, "held-awaiting-ack"), "observed");
              return result;
            }
            // Count before any assertion or I/O: the coordinator can contain observer errors.
            const ordinal = mark("heldCompletions");
            const late = "observationDeadline" in input && input.observationDeadline !== undefined;
            if (late) mark("lateHeldCompletions");
            assert.ok(input.preparedSource);
            assert.deepEqual(result.sourceAck, input.preparedSource);
            assert.deepEqual(result.sourceAck, release?.preparedSource);
            assert.equal(input.instanceId, release?.instanceId);
            assert.equal(input.operationId, release?.operationId);
            writeFileSync(join(dir, ordinal === 0 ? "held-ack" : `held-ack-${ordinal}`), JSON.stringify({
              instanceId: input.instanceId, operationId: input.operationId,
              journalBindingKey: result.sourceAck.journalBindingKey, updateId: result.sourceAck.updateId, late,
            }), { flag: "wx" });
          }
          return result;
        };
      },
    } : {}),
    ...(phase === "queue-prune" || phase === "queue-replace" || phase === "queue-revoke" ? {
    async sendTelegramBusLocalEnvelope(options: Parameters<typeof bus.sendTelegramBusLocalEnvelope>[0]) {
      const request = options.envelope;
      if (phase === "queue-revoke" && request.kind === "leader.offerQueueHandoff") {
        const pending = bus.sendTelegramBusLocalEnvelope(options);
        const drained = pending.catch(() => undefined);
        try {
          const dir = Threads.workerData.agentDir, deadline = performance.now() + 2000;
          while (!existsSync(join(dir, "recipient-staged"))) {
            if (performance.now() >= deadline) throw new Error("Missing recipient staging");
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          // Inject the committed eviction boundary, not a capacity decision or an election.
          const peer = registry?.get(request.recipientInstanceId);
          assert.ok(registry && evictionStore && peer?.target?.threadId && peer.sessionId && peer.profileKey &&
            peer.registrationIncarnation && peer.registrationGeneration === request.recipientRegistrationGeneration);
          const binding = evictionStore.getWorkspaceBindingByTarget(peer.target, peer.sessionId);
          const record = evictionStore.getByProfileKey(peer.profileKey);
          assert.ok(binding && record && !binding.eviction);
          registry.heartbeat(peer.instanceId, 1);
          assert.deepEqual(registry.pruneStale(24002, 24000).map(row => row.instanceId), [peer.instanceId]);
          const revokedWriter = { instanceId: peer.instanceId, registrationGeneration: peer.registrationGeneration,
            registrationIncarnation: peer.registrationIncarnation, profileKey: peer.profileKey, sessionId: peer.sessionId,
            bindingKey: binding.bindingKey, target: { chatId: peer.target.chatId, threadId: peer.target.threadId } };
          assert.ok(await evictionStore.detachTargetOwner(record, () => !registry?.get(peer.instanceId),
            { expectedBindingKey: binding.bindingKey, eviction: { operationId: "fixture-revoke", revokedWriter } }));
          assert.deepEqual(evictionStore.getWorkspaceBindingByTarget(peer.target)?.eviction?.revokedWriter, revokedWriter);
          mark("receiverReplacements");
          renameSync(join(dir, "recipient-staged"), join(dir, "recipient-revoked"));
        } finally { await drained; }
        return pending;
      }
      const reply = await bus.sendTelegramBusLocalEnvelope(options);
      if (request.kind === "leader.observeQueueHandoff" &&
          reply?.kind === "bus.ack" && reply.ok && reply.requestId === request.requestId) {
        // Cut the route after the real recipient reply, before the Worker's final authority check.
        const peer = registry?.get(request.recipientInstanceId);
        assert.ok(registry && peer?.registrationIncarnation);
        if (phase === "queue-prune") {
          registry.heartbeat(peer.instanceId, 1);
          assert.deepEqual(registry.pruneStale(8002, 8000).map(row => row.instanceId), [peer.instanceId]);
        } else {
          registry.register(peer);
          assert.notEqual(registry.get(peer.instanceId)?.registrationIncarnation, peer.registrationIncarnation);
        }
        mark("receiverReplacements");
      }
      return reply;
    },
    } : {}),
    createTelegramBusFollowerRegistry() {
      registry = bus.createTelegramBusFollowerRegistry();
      if (phase === "restore-gap") {
        const lookup = registry.getByTarget, dir = Threads.workerData.agentDir;
        registry.getByTarget = target => {
          const live = lookup(target);
          if (live && live.instanceId !== host && existsSync(join(dir, "miss-peer-once"))) {
            renameSync(join(dir, "miss-peer-once"), join(dir, "peer-missed"));
            return undefined;
          }
          return live;
        };
      }
      return registry;
    },
    createTelegramBusLocalServer(options: Parameters<typeof bus.createTelegramBusLocalServer>[0]) {
    const server = bus.createTelegramBusLocalServer({ ...options,
      async handleEnvelope(request) {
        if (phase === "sdk-replace" && request.kind === "follower.callApi" && JSON.stringify(request.args).includes("Carrier root SDK")) {
          const before = registry?.get(request.instanceId);
          assert.ok(registry && before?.registrationIncarnation);
          assert.equal(request.apiRegistrationIncarnation, before.registrationIncarnation);
          registry.register(before);
          assert.notEqual(registry.get(request.instanceId)?.registrationIncarnation, request.apiRegistrationIncarnation);
          mark("receiverReplacements");
        }
        if (phase === "sdk" && request.kind === "follower.callApi") {
          let outcome: Field = "apiUnconfirmed";
          try {
            const response = await original.run(true, () => options.handleEnvelope(request));
            if (response?.kind === "bus.ack" && response.requestId === request.requestId)
              outcome = response.ok ? "apiAccepted" : "apiRejected";
            return response;
          } finally { mark(outcome); }
        }
        if (phase === "os-original" && request.kind === "follower.callApi" && JSON.stringify(request.args).includes("os-held-original"))
          return original.run(true, async () => {
            const response = await options.handleEnvelope(request);
            if (response?.kind === "bus.ack") {
              if (response.requestId === request.requestId) mark("correlated");
              if (response.message === "Telegram API call authority is unavailable.") mark("authorityRefusal");
              Atomics.store(cells, fields.indexOf("ack"), response.ok ? 1 : -1);
            }
            return response;
          });
        if (request.kind === "bus.probe" && request.requestId.startsWith("demand-probe:") &&
            !request.requestId.startsWith(`demand-probe:${host}:`)) mark("probeReceived");
        if (pressure && request.kind === "follower.register" && request.registration.sessionId === "peer" &&
            request.demandNewConnection === true) {
          const store = evictionStore, target = { chatId: 7, threadId: 42 };
          const victim = registry?.getByTarget(target), binding = store?.getWorkspaceBindingByTarget(target);
          assert.ok(store && victim && binding?.slot && registry);
          assert.ok(existsSync(join(Threads.workerData.agentDir, "recipient-staged")));
          const signal = Math.max(victim.lastHeartbeatMs, binding.lastMeaningfulUseAtMs ?? 0);
          // Keep the remaining assignments fresh. Only the demand request sees the eligibility clock.
          if (store.listWorkspaceBindings().length === 2) {
            const model: typeof import("../../lib/threads.ts") = await import(url("threads"));
            for (let i = 2; i < 26; i++) {
              const identity = model.createTelegramWorkspaceBindingIdentity("/occupied-" + i, 0, "occupied-" + i)!;
              store.upsertWorkspaceBinding({ ...identity, slot: String.fromCharCode(65 + i),
                target: { chatId: 7, threadId: 100 + i }, updatedAtMs: signal + 24000 });
            }
            await store.persist();
          }
          assert.equal(new Set(store.listWorkspaceBindings().map(row => row.slot)).size, 26);
          const boundary = !existsSync(join(Threads.workerData.agentDir, "boundary-refused"));
          const reply = await registrationClock.run(signal + (boundary ? 24000 : 24001), () => options.handleEnvelope(request));
          assert.ok(reply?.kind === "bus.ack" && reply.requestId === request.requestId);
          if (boundary) {
            assert.ok(!reply.ok && /inactive slot/.test(reply.message ?? ""));
            assert.equal(registry.getByTarget(target)?.registrationIncarnation, victim.registrationIncarnation);
            assert.deepEqual(store.getWorkspaceBindingByTarget(target), binding);
            mkdirSync(join(Threads.workerData.agentDir, "boundary-refused"));
          } else {
            assert.ok(reply.ok && store.isRetiredWorkspaceTarget(target));
            assert.equal(registry.get(victim.instanceId), undefined);
            const next = registry.get(request.registration.instanceId);
            assert.equal(next?.slot, binding.slot);
            assert.equal(next?.target?.threadId, 43);
            assert.equal(store.listWorkspaceBindings().length, 26);
            renameSync(join(Threads.workerData.agentDir, "recipient-staged"), join(Threads.workerData.agentDir, "recipient-revoked"));
          }
          return reply;
        }
        if ((phase === "queue-revoke" || pressure) && (request.kind === "follower.restoreWorkspace" || request.kind === "follower.register") &&
            existsSync(join(Threads.workerData.agentDir, "recipient-revoked"))) {
          const reply = await options.handleEnvelope(request);
          if (reply?.kind === "bus.ack" && !reply.ok && reply.requestId === request.requestId &&
              !registry?.get(request.registration.instanceId) &&
              (pressure ? evictionStore?.isRetiredWorkspaceTarget({ chatId: 7, threadId: 42 }) :
                evictionStore?.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 })?.eviction?.revokedWriter))
            mark("authorityRefusal");
          return reply;
        }
        if (request.kind !== "follower.register" || request.registration.instanceId === host) return options.handleEnvelope(request);
        Atomics.store(cells, fields.indexOf("peerPid"), request.registration.pid!);
        mark("received");
        // Keep a fresh registration on the successor outside the old completion's snapshot window.
        if (Threads.workerData.observer.holdLeaderRejoin && request.registration.sessionId === "os-session-leader") await hold();
        const response = await options.handleEnvelope(request);
        assert.ok(response?.kind === "bus.ack" && response.requestId === request.requestId);
        if (carrier) {
          const live = registry?.get(request.registration.instanceId);
          if (response.ok) {
            assert.ok(live?.registrationIncarnation && live.registrationGeneration === request.requestId);
            assert.equal((response.result as { apiRegistrationIncarnation?: string })?.apiRegistrationIncarnation, live.registrationIncarnation);
            mark("confirmedOrigin");
          } else assert.equal(live, undefined);
        } else assert.equal(response.ok, phase !== "connect-protocol" && phase !== "connect-auth");
        if (phase === "connect-auth") assert.match(response.message ?? "", /Unauthorized/);
        if (phase === "connect-protocol") assert.match(response.message ?? "", /Incompatible/);
        if (response.ok) mark("prepared");
        if (phase === "ack" || phase === "ack-scope-loss") await hold();
        mark("returned");
        return response;
      },
      shouldDropResponse(request, response) {
        if (!pressure && request.kind === "follower.observeQueueHandoff" && response.kind === "bus.ack" && !response.ok &&
            response.requestId === request.requestId && response.result === undefined) mark("authorityRefusal");
        if (request.kind === "follower.register" && request.registration.instanceId !== host) {
          assert.equal(response.requestId, request.requestId);
          mark("wireReceipts");
          if (response.kind === "bus.ack" && !response.ok) mark("refusals");
        }
        return options.shouldDropResponse?.(request, response) ?? false;
      },
    });
    return { ...server, async start(...args: Parameters<typeof server.start>) {
      mark("leaderStarts");
      if (phase.startsWith("ipc")) await hold();
      await server.start(...args);
      mark("leaderReady");
    } };
  } } });
  if (phase === "held-restore" && existsSync(join(Threads.workerData.agentDir, "short-cleanup"))) {
    const rebind: typeof import("../../lib/thread-live-rebind.ts") = await import(url("thread-live-rebind"));
    mock.module(url("thread-live-rebind"), { namedExports: { ...rebind,
      TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE: { ...rebind.TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE, delaysMs: [100], windowMs: 1 },
    } });
  }
  if (pressure) {
    const leader: typeof import("../../lib/bus-leader.ts") = await import(url("bus-leader"));
    mock.module(url("bus-leader"), { namedExports: { ...leader,
      createTelegramBusLeaderRuntimeAssembly(options: Parameters<typeof leader.createTelegramBusLeaderRuntimeAssembly>[0]) {
        return leader.createTelegramBusLeaderRuntimeAssembly({ ...options, runtime: { ...options.runtime,
          getNowMs: () => registrationClock.getStore() ?? Date.now() } });
      },
    } });
  }
  if (phase === "sdk" || phase === "sdk-refusal" || phase === "os-original") {
    const leader: typeof import("../../lib/bus-leader.ts") = await import(url("bus-leader"));
    const api: typeof import("../../lib/telegram-api.ts") = await import(url("telegram-api"));
    const locks: typeof import("../../lib/locks.ts") = await import(url("locks"));
    function recordRefusal(error: Error) {
      // Only fixed codes cross the Worker boundary; never retain the stack or cause.
      if (Atomics.compareExchange(cells, fields.indexOf("sdkCause"), 0, -1) !== 0) return;
      try {
        const lines = error.stack?.matchAll(/[/\\]telegram-api\.(?:ts|js):(\d+):\d+/g);
        for (const key of ["sdkLine", "sdkCaller"] as const)
          Atomics.store(cells, fields.indexOf(key), Number(lines?.next().value?.[1] ?? 0));
        const code = (cause: unknown) => cause === undefined ? 1 : cause instanceof locks.TelegramFileTransactionBusyError ? 2 :
          cause instanceof locks.TelegramRuntimeStateError ? 3 : 4;
        const cause = error.cause;
        Atomics.store(cells, fields.indexOf("sdkNested"), code(cause instanceof Error ? cause.cause : undefined));
        Atomics.store(cells, fields.indexOf("sdkCause"), code(cause));
      } catch { /* Leave the sample unpublished and propagate the original refusal. */ }
    }
    mock.module(url("bus-leader"), { namedExports: { ...leader,
      createTelegramBusLeaderRuntimeAssembly(options: Parameters<typeof leader.createTelegramBusLeaderRuntimeAssembly>[0]) {
        const capture = options.runtime.captureApiTransport, call = options.callApi;
        assert.ok(capture);
        return leader.createTelegramBusLeaderRuntimeAssembly({ ...options, runtime: { ...options.runtime,
          captureApiTransport() {
            const current = capture();
            if (!current || (phase === "os-original" && !original.getStore())) return current;
            mark("apiCaptured");
            return () => {
              checking = true;
              try {
                const valid = current(), done = Atomics.load(cells, fields.indexOf("httpDone"));
                mark(valid ? "apiCurrent" : "apiStale");
                if (phase === "os-original") {
                  const index = fields.length + Atomics.load(cells, fields.indexOf("checks"));
                  if (index < cells.length) Atomics.store(cells, index, (valid ? 2 : 0) | done);
                  mark("checks");
                }
                return valid;
              } finally { checking = false; }
            };
          },
        }, async callApi<T>(method: string, body: Record<string, unknown>, options?: Parameters<typeof call>[2]) {
          try {
            const result = await call<T>(method, body, options);
            if (original.getStore()) mark("nativeReturn");
            return result;
          } catch (error) {
            if (original.getStore()) {
              mark("nativeError");
              if (error instanceof api.TelegramApiAuthorityError) {
                mark("authorityError");
                if (error.requestIssued) mark("issuedError");
                else if (phase === "sdk") recordRefusal(error);
              }
            }
            throw error;
          }
        } });
      },
    } });
  }
  await import(entry);
}
