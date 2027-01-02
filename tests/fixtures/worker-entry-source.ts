/** Test Worker entry loading source modules through the main-process fetch bridge. */
import { getEnvironmentData, workerData } from "node:worker_threads";
import { observeHeldRelay } from "./worker-relay.ts";
import { observeTelegramTransportWorkerStop, runTelegramTransportWorker } from "../../lib/transport-worker.ts";
import { setTelegramApiHttpsFetchForTesting } from "../../lib/telegram-api.ts";
import { createWorkerFetchBridge, forwardCleanupWorkerConfigKey, type ForwardCleanupWorkerConfig } from "./worker-fetch-bridge.ts";

observeHeldRelay((await import("../../lib/bus.ts")).parseTelegramBusEnvelope);
const workerConfig = getEnvironmentData(forwardCleanupWorkerConfigKey) as ForwardCleanupWorkerConfig | undefined;
const Threads = workerConfig?.beforeIssue ? await import("../../lib/threads.ts") : undefined;
const bridge = createWorkerFetchBridge(Threads ? {
  parseWorkspace: Threads.parseTelegramWorkspaceStateSection,
  isForwardResolved: Threads.isTelegramTemporaryThreadForwardResolved,
} : undefined);
globalThis.fetch = bridge.fetch;
setTelegramApiHttpsFetchForTesting((input, init, family) => bridge.httpsFetch(input, init, family));
const stop = observeTelegramTransportWorkerStop(workerData.stopCell as SharedArrayBuffer);
await runTelegramTransportWorker(workerData, stop);
