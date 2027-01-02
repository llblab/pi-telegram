/** Test-only Worker fetch bridge: forwards extension HTTP calls to the main test process's fetch double. */
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { getEnvironmentData, threadId } from "node:worker_threads";
import type { TelegramTemporaryThreadEntry } from "../../lib/threads.ts";

export type BridgeInput = string | URL | Request;

export const pollingLeaseBarrierKey = "pi-telegram:test-polling-lease";
export const healthClockKey = "pi-telegram:test-health-clock";

// Pause after the actual append grant closes State. Holding source before the
// HTTP return would instead block the poll controller's cursor observation.
function installPollingLeaseBarrier({ state, cells }: { state: string; cells: Int32Array }) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  const close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function () {
    let granted = false;
    try {
      if (Atomics.load(cells, 0) === 1 && this.location() === state + ".mutex.sqlite") {
        const profile = JSON.parse(readFileSync(state, "utf8")).profiles.default;
        granted = profile.admission?.leases.some((lease: { operationKind: string }) => lease.operationKind === "journal.append");
      }
    } finally { close.call(this); }
    if (!granted) return;
    DatabaseSync.prototype.close = close;
    if (Atomics.compareExchange(cells, 0, 1, 2) === 1 && Atomics.wait(cells, 0, 2, 3000) === "timed-out")
      throw new Error("Polling lease fixture was not released.");
  };
}

export const forwardCleanupWorkerConfigKey = "pi-telegram:test-forward-cleanup";

export interface ForwardCleanupBeforeIssue {
  statePath: string;
  guard: string;
  script: string;
  marker: string;
}

export interface ForwardCleanupWorkerConfig {
  expectedFamily: "auto" | "ipv4";
  probe?: { marker: string; script: string };
  beforeIssue?: ForwardCleanupBeforeIssue;
}

export interface ForwardCleanupBeforeIssueResolution {
  parseWorkspace: (value: unknown, profile: string) => {
    workspaceRestore?: { temporaryThreads?: readonly TelegramTemporaryThreadEntry[] };
  } | undefined;
  isForwardResolved: (entry: TelegramTemporaryThreadEntry) => boolean;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: UnknownRecord, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasProfileWideTemporaryThreadAdmission(admission: unknown): boolean {
  if (!isRecord(admission) || admission.version !== 1 || typeof admission.profileKey !== "string" ||
      !admission.profileKey.length || !Array.isArray(admission.leases)) return false;
  return (admission.leases as unknown[]).some(lease => isRecord(lease) &&
    hasExactKeys(lease, ["operationId", "operationKind", "profileKey", "scope", "owner", "acquiredAtMs"]) &&
    typeof lease.operationId === "string" && lease.operationId.length > 0 &&
    lease.operationKind === "workspace.temporary-thread" && lease.profileKey === admission.profileKey &&
    isRecord(lease.scope) && hasExactKeys(lease.scope, ["kind"]) && lease.scope.kind === "profile" &&
    isRecord(lease.owner) && hasExactKeys(lease.owner, ["processId", "processBirthId"]) &&
    isPositiveInteger(lease.owner.processId) && typeof lease.owner.processBirthId === "string" &&
    lease.owner.processBirthId.startsWith(`${lease.owner.processId}:`) &&
    typeof lease.acquiredAtMs === "number" && Number.isSafeInteger(lease.acquiredAtMs) && lease.acquiredAtMs >= 0);
}

// Exact fixture identity only: temporary Thread 42 from actual State, unissued, Forward-resolved, under profile admission.
function isForwardCleanupReadyForBeforeIssue(
  statePath: string,
  resolution: ForwardCleanupBeforeIssueResolution,
): boolean {
  let state: unknown;
  try { state = JSON.parse(readFileSync(statePath, "utf8")); } catch { return false; }
  if (!isRecord(state) || state.version !== 2 || !isRecord(state.profiles)) return false;
  const profile = state.profiles.default;
  if (!isRecord(profile) || profile.workspace === undefined) return false;
  try {
    const workspace = resolution.parseWorkspace(profile.workspace, "default");
    const tabs = workspace?.workspaceRestore?.temporaryThreads?.filter(tab => tab.target?.threadId === 42) ?? [];
    if (tabs.length !== 1) return false;
    const tab = tabs[0]!;
    if (tab.cleanupIssued !== undefined || tab.target?.threadId !== 42 || tab.target?.chatId !== tab.operatorUserId ||
        !resolution.isForwardResolved(tab)) return false;
    return hasProfileWideTemporaryThreadAdmission(profile.admission);
  } catch { return false; }
}

function publishScriptMarker(target: { marker: string; script: string }, phase: string, observations: number): void {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"], {
    input: target.script, encoding: "utf8", timeout: 12000,
  });
  const marker = {
    phase,
    observations,
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
    error: result.error ? { name: result.error.name, message: result.error.message } : null,
  };
  writeFileSync(target.marker + ".tmp", JSON.stringify(marker), "utf8");
  renameSync(target.marker + ".tmp", target.marker);
}

function installForwardCleanupBeforeIssue(
  config: ForwardCleanupBeforeIssue,
  resolution: ForwardCleanupBeforeIssueResolution,
): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) return;
  const prototype = sqlite.DatabaseSync.prototype;
  const originalExec = prototype.exec;
  let fired = false;
  prototype.exec = function (sql: string) {
    if (!fired && sql === "BEGIN EXCLUSIVE" && this.location?.() === config.guard &&
        isForwardCleanupReadyForBeforeIssue(config.statePath, resolution)) {
      fired = true;
      prototype.exec = originalExec;
      publishScriptMarker(config, "before-issue", 1);
    }
    return originalExec.call(this, sql);
  };
}

async function bridgeUrl(): Promise<URL> {
  const file = process.env.PI_TELEGRAM_TEST_BRIDGE_FILE;
  if (!file) throw new Error("Telegram test Worker fetch bridge is not configured.");
  const deadline = Date.now() + 2000;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error("Telegram test Worker fetch bridge endpoint is unavailable.");
    await delay(5);
  }
  const value = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown };
  if (typeof value.url !== "string") throw new Error("Telegram test Worker fetch bridge endpoint is invalid.");
  return new URL(value.url);
}

async function readRequestBody(input: BridgeInput, init?: RequestInit): Promise<{
  kind: "none" | "string" | "buffer" | "formdata";
  body?: Buffer;
  url: string;
  method: string;
  headers: Headers;
  signal?: AbortSignal;
}> {
  const requestInput = input instanceof Request ? input : undefined;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? requestInput?.method ?? "GET";
  const headers = new Headers(init?.headers ?? requestInput?.headers);
  const signal = init?.signal ?? requestInput?.signal;
  const body = init?.body;
  if (body === undefined || body === null) return { kind: "none", url, method, headers, signal };
  if (typeof body === "string") return { kind: "string", body: Buffer.from(body), url, method, headers, signal };
  if (body instanceof FormData) {
    const entries: Array<Record<string, string>> = [];
    for (const [key, value] of body.entries()) {
      if (typeof value === "string") entries.push({ key, kind: "string", value });
      else entries.push({
        key, kind: "file", name: value.name, mime: value.type,
        data: Buffer.from(await value.arrayBuffer()).toString("base64"),
      });
    }
    return { kind: "formdata", body: Buffer.from(JSON.stringify(entries)), url, method, headers, signal };
  }
  if (body instanceof Blob) return { kind: "buffer", body: Buffer.from(await body.arrayBuffer()), url, method, headers, signal };
  if (body instanceof ArrayBuffer) return { kind: "buffer", body: Buffer.from(body), url, method, headers, signal };
  if (ArrayBuffer.isView(body)) return { kind: "buffer", body: Buffer.from(body.buffer, body.byteOffset, body.byteLength), url, method, headers, signal };
  const request = new Request(url, { ...init, body: body as BodyInit });
  return { kind: "buffer", body: Buffer.from(await request.arrayBuffer()), url, method, headers, signal };
}

const MAX_BRIDGE_ERROR_CAUSE_DEPTH = 8;

function createWorkerFetchBridgeError(detail: unknown, fallback = "Test fetch failed.", depth = 0): Error {
  if (!detail || typeof detail !== "object" || depth >= MAX_BRIDGE_ERROR_CAUSE_DEPTH) return new Error(fallback);
  const value = detail as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  const name = typeof value.name === "string" ? value.name : "Error";
  const message = typeof value.message === "string" ? value.message : fallback;
  const error = name === "TypeError" ? new TypeError(message) : new Error(message);
  if (error.name !== name) error.name = name;
  if (typeof value.code === "string") Object.assign(error, { code: value.code });
  if (value.cause !== undefined) error.cause = createWorkerFetchBridgeError(value.cause, fallback, depth + 1);
  return error;
}

export interface WorkerFetchBridge {
  fetch: typeof fetch;
  httpsFetch: (input: BridgeInput, init: RequestInit | undefined, family: 4 | 6) => Promise<Response>;
}

export function createWorkerFetchBridge(beforeIssueResolution?: ForwardCleanupBeforeIssueResolution): WorkerFetchBridge {
  const barrier = getEnvironmentData(pollingLeaseBarrierKey) as Parameters<typeof installPollingLeaseBarrier>[0] | undefined;
  if (barrier) installPollingLeaseBarrier(barrier);
  const offset = getEnvironmentData(healthClockKey) as Int32Array | undefined;
  if (offset) {
    // Only the elected test isolate advances; the parent's hang guard stays native.
    const now = performance.now.bind(performance);
    performance.now = () => now() + Atomics.load(offset, 0);
  }
  let endpoint: Promise<URL> | undefined;
  const config = getEnvironmentData(forwardCleanupWorkerConfigKey) as ForwardCleanupWorkerConfig | undefined;
  if (config?.beforeIssue) {
    if (!beforeIssueResolution) throw new Error("Forward cleanup beforeIssue resolution is unavailable.");
    installForwardCleanupBeforeIssue(config.beforeIssue, beforeIssueResolution);
  }
  let probeObservations = 0;
  const forward = async (channel: "global" | "https", family: 4 | 6 | undefined,
    input: BridgeInput, init?: RequestInit): Promise<Response> => {
    if (config) {
      const workerFamily = process.env.PI_TELEGRAM_NETWORK_FAMILY;
      if (workerFamily !== config.expectedFamily)
        throw new Error(`Forward cleanup Worker environment family ${String(workerFamily)} does not match expected ${config.expectedFamily}.`);
      if (config.expectedFamily === "auto" && channel !== "global")
        throw new Error(`Forward cleanup expected auto fetch, but the forced HTTPS channel was selected (family=${String(family)}).`);
      if (config.expectedFamily === "ipv4" && (channel !== "https" || family !== 4))
        throw new Error(`Forward cleanup expected ipv4 forced HTTPS, but ${channel === "global" ? "global fetch" : `family ${String(family)}`} was selected.`);
      if (config.probe) {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const rawMethod = init?.method ?? (input instanceof Request ? input.method : "GET");
        let pathname: string | undefined;
        try { pathname = new URL(rawUrl).pathname; } catch { /* invalid URLs still cross the normal bridge boundary */ }
        if (rawMethod.toUpperCase() === "POST" && pathname?.endsWith("/deleteForumTopic")) {
          probeObservations += 1;
          // Observe the competing writer synchronously before the first bridge await.
          publishScriptMarker(config.probe, "sync-before-first-await", probeObservations);
        }
      }
    }
    const target = await (endpoint ??= bridgeUrl());
    const request = await readRequestBody(input, init);
    if (request.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const payload = request.body;
    const headers: Record<string, string | number> = {
      "x-pi-telegram-test-url": request.url,
      "x-pi-telegram-test-worker": `${process.pid}:${threadId}`,
      "x-pi-telegram-test-method": request.method,
      "x-pi-telegram-test-request-headers": Buffer.from(JSON.stringify([...request.headers.entries()])).toString("base64"),
      "x-pi-telegram-test-body-kind": request.kind,
      "content-type": request.kind === "formdata" ? "application/json" : "application/octet-stream",
      "content-length": payload?.byteLength ?? 0,
    };
    return new Promise<Response>((resolve, reject) => {
      const req = http.request({
        hostname: target.hostname, port: target.port, path: target.pathname || "/", method: "POST", headers,
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const errorHeader = res.headers["x-pi-telegram-test-error"];
          if (typeof errorHeader === "string") {
            reject(createWorkerFetchBridgeError(JSON.parse(Buffer.from(errorHeader, "base64").toString("utf8"))));
            return;
          }
          const statusHeader = res.headers["x-pi-telegram-test-status"];
          const headersHeader = res.headers["x-pi-telegram-test-resp-headers"];
          if (typeof statusHeader !== "string" || typeof headersHeader !== "string") {
            reject(new Error("Telegram test Worker fetch bridge response is invalid."));
            return;
          }
          const responseHeaders = new Headers(JSON.parse(Buffer.from(headersHeader, "base64").toString("utf8")) as Array<[string, string]>);
          const status = Number(statusHeader);
          const statusText = decodeURIComponent(String(res.headers["x-pi-telegram-test-statustext"] ?? ""));
          const body = Buffer.concat(chunks);
          resolve(new Response(status === 204 || status === 304 || body.length === 0 ? null : body,
            { status, statusText, headers: responseHeaders }));
        });
      });
      req.on("error", reject);
      if (request.signal) {
        const abort = () => req.destroy(new DOMException("Aborted", "AbortError"));
        if (request.signal.aborted) abort();
        else request.signal.addEventListener("abort", abort, { once: true });
      }
      req.end(payload);
    });
  };
  return {
    fetch: (input, init) => forward("global", undefined, input, init),
    httpsFetch: (input, init, family) => forward("https", family, input, init),
  };
}
