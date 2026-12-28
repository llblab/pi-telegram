/** Hold actual Worker registration boundaries in the isolated two-root integration child. Zones: telegram, tests. */
import assert from "node:assert/strict";
import { mock } from "node:test";
import * as Threads from "node:worker_threads";

// Only counters and a release latch cross isolates. Requests and ACKs still use the real sockets.
const fields = ["entered", "released", "completed", "leaderStarts", "leaderReady", "startupDelayed",
  "probeReceived", "received", "prepared", "returned", "wireReceipts", "refusals"] as const;
type Field = typeof fields[number];

export function observeRegistrationWorker(phase: string, artifact: "source" | "compiled") {
  const cells = new Int32Array(new SharedArrayBuffer(fields.length * Int32Array.BYTES_PER_ELEMENT));
  mock.module("node:worker_threads", { namedExports: { ...Threads, Worker: class extends Threads.Worker {
    constructor(entry: URL, options: Threads.WorkerOptions) {
      super(new URL(import.meta.url), { ...options, execArgv: [...options.execArgv!, "--experimental-test-module-mocks"],
        workerData: { ...options.workerData, observer: { phase, artifact, cells, entry: entry.href } } });
    }
  } } });
  const read = (field: Field) => Atomics.load(cells, fields.indexOf(field));
  return {
    read,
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
  const bus: typeof import("../../lib/bus.ts") = await import(url("bus"));
  mock.module(url("bus"), { namedExports: { ...bus, createTelegramBusLocalServer(options: Parameters<typeof bus.createTelegramBusLocalServer>[0]) {
    const server = bus.createTelegramBusLocalServer({ ...options,
      async handleEnvelope(request) {
        if (request.kind === "bus.probe" && request.requestId.startsWith("demand-probe:") &&
            !request.requestId.startsWith(`demand-probe:${host}:`)) mark("probeReceived");
        if (request.kind !== "follower.register" || request.registration.instanceId === host) return options.handleEnvelope(request);
        mark("received");
        const response = await options.handleEnvelope(request);
        assert.ok(response?.kind === "bus.ack");
        assert.equal(response.ok, phase !== "connect-protocol" && phase !== "connect-auth");
        if (phase === "connect-auth") assert.match(response.message ?? "", /Unauthorized/);
        if (phase === "connect-protocol") assert.match(response.message ?? "", /Incompatible/);
        if (response.ok) mark("prepared");
        if (phase === "ack" || phase === "ack-scope-loss") await hold();
        mark("returned");
        return response;
      },
      shouldDropResponse(request, response) {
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
  await import(entry);
}
