/** Test Worker entry loading synchronized dist modules through the main-process fetch bridge. */
import { getEnvironmentData, workerData } from "node:worker_threads";
import { observeHeldRelay } from "./worker-relay.ts";
import { createWorkerFetchBridge, forwardCleanupWorkerConfigKey, type ForwardCleanupWorkerConfig } from "./worker-fetch-bridge.ts";

const Transport = await import("../../dist/lib/transport-worker.js");
const Api = await import("../../dist/lib/telegram-api.js");
observeHeldRelay((await import("../../dist/lib/bus.js")).parseTelegramBusEnvelope);
const workerConfig = getEnvironmentData(forwardCleanupWorkerConfigKey) as ForwardCleanupWorkerConfig | undefined;
const Threads = workerConfig?.beforeIssue ? await import("../../dist/lib/threads.js") : undefined;
const bridge = createWorkerFetchBridge(Threads ? {
  parseWorkspace: Threads.parseTelegramWorkspaceStateSection,
  isForwardResolved: Threads.isTelegramTemporaryThreadForwardResolved,
} : undefined);
globalThis.fetch = bridge.fetch;
Api.setTelegramApiHttpsFetchForTesting((input: string | URL | Request, init: RequestInit, family: 4 | 6) => bridge.httpsFetch(input, init, family));
const stop = Transport.observeTelegramTransportWorkerStop(workerData.stopCell as SharedArrayBuffer);
await Transport.runTelegramTransportWorker(workerData, stop);
