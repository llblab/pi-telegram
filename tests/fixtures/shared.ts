/** Cross-suite test primitives: global fetch swap, bounded condition wait and the accepted foreign-settlement fixture. Zones: shared utils. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** CI-only partition of complete integration test names; absent configuration preserves local execution. */
export function createIntegrationShardSelector(specification?: string): (name: string) => boolean {
  if (specification === undefined) return () => true;
  const match = /^(0|[1-9]\d?)\/(4|8|11)$/u.exec(specification);
  if (!match || Number(match[1]) >= Number(match[2])) throw new Error("Integration shard must be a valid index/4, index/8 or index/11");
  const index = Number(match[1]), count = Number(match[2]);
  return name => createHash("sha256").update(name).digest().readUInt32BE(0) % count === index;
}

let activeTestFetch: typeof fetch | undefined;
let testFetchBridgeStarted = false;

type BridgeFormEntry = { key: string; kind: "string" | "file"; value?: string; name?: string; mime?: string; data?: string };

function serializeTestFetchBridgeError(error: unknown): unknown {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const code = (error as Error & { code?: unknown }).code;
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === "string" ? { code } : {}),
    ...(error.cause !== undefined ? { cause: serializeTestFetchBridgeError(error.cause) } : {}),
  };
}

/** A child hosting the Worker can reuse the parent fixture's loopback endpoint. */
export function installTestWorkerEntries() {
  (globalThis as Record<symbol, unknown>)[Symbol.for("@llblab/pi-telegram:test-worker-entry")] = {
    source: new URL("./worker-entry-source.ts", import.meta.url),
    dist: new URL("./worker-entry-dist.ts", import.meta.url),
  };
}

function ensureTestFetchBridge() {
  if (testFetchBridgeStarted) return;
  testFetchBridgeStarted = true;
  const dir = mkdtempSync(join(tmpdir(), "pi-tg-test-bridge-"));
  const endpointFile = join(dir, "endpoint.json");
  process.env.PI_TELEGRAM_TEST_BRIDGE_FILE = endpointFile;
  installTestWorkerEntries();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const fetchImpl = activeTestFetch;
    if (!fetchImpl) {
      res.statusCode = 503;
      res.end();
      return;
    }
    const url = req.headers["x-pi-telegram-test-url"];
    const method = req.headers["x-pi-telegram-test-method"];
    const encodedHeaders = req.headers["x-pi-telegram-test-request-headers"];
    const kind = req.headers["x-pi-telegram-test-body-kind"];
    if (typeof url !== "string" || typeof method !== "string" || typeof encodedHeaders !== "string" || typeof kind !== "string") {
      res.statusCode = 400;
      res.end();
      return;
    }
    const headerEntries = JSON.parse(Buffer.from(encodedHeaders, "base64").toString("utf8")) as Array<[string, string]>;
    const headers = new Headers(headerEntries);
    const raw = Buffer.concat(chunks);
    let body: BodyInit | undefined;
    if (kind === "string") body = raw.toString("utf8");
    else if (kind === "buffer") body = raw;
    else if (kind === "formdata") {
      const form = new FormData();
      for (const entry of JSON.parse(raw.toString("utf8")) as BridgeFormEntry[]) {
        if (entry.kind === "string") form.set(entry.key, entry.value ?? "");
        else form.set(entry.key, new File([Buffer.from(entry.data ?? "", "base64")], entry.name ?? "file", { type: entry.mime ?? "application/octet-stream" }));
      }
      body = form;
    }
    const apiMethod = (() => { try { return new URL(url).pathname.split("/").at(-1); } catch { return undefined; } })();
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", () => { if (!res.writableEnded) abort(); });
    try {
      const init = {
        testWorker: req.headers["x-pi-telegram-test-worker"],
        method, signal: controller.signal,
        ...(headerEntries.length ? { headers: Object.fromEntries(headers.entries()) } : {}),
        ...(body === undefined ? {} : { body }),
      };
      const response = await fetchImpl(url, init);
      let responseBody: Buffer;
      let responseStatus = typeof response.status === "number" ? response.status : 200;
      let responseStatusText = typeof response.statusText === "string" ? response.statusText : "";
      let responseHeaders = new Headers();
      try { if (response.headers) responseHeaders = new Headers(response.headers); } catch { /* fake header shape */ }
      if (typeof response.arrayBuffer === "function") responseBody = Buffer.from(await response.arrayBuffer());
      else if (typeof response.json === "function" || typeof response.text === "function") {
        const value = typeof response.json === "function" ? JSON.stringify(await response.json())
          : await response.text();
        responseBody = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
        if (!responseHeaders.has("content-type")) responseHeaders.set("content-type", "application/json");
      } else throw new Error("Test fetch returned an unsupported response.");
      if (apiMethod === "getMe") {
        try {
          const payload = JSON.parse(responseBody.toString("utf8")) as { result?: Record<string, unknown> };
          if (payload.result && typeof payload.result === "object" && payload.result.is_bot === undefined) {
            payload.result.is_bot = true;
            responseBody = Buffer.from(JSON.stringify(payload));
          }
        } catch { /* non-JSON or genuine invalid Telegram payload */ }
      }
      res.statusCode = 200;
      res.setHeader("x-pi-telegram-test-status", String(responseStatus));
      res.setHeader("x-pi-telegram-test-statustext", encodeURIComponent(responseStatusText));
      res.setHeader("x-pi-telegram-test-resp-headers", Buffer.from(JSON.stringify([...responseHeaders.entries()])).toString("base64"));
      res.end(responseBody);
    } catch (error) {
      if (controller.signal.aborted) {
        if (!res.destroyed) res.end();
        return;
      }
      if (apiMethod === "getMe" && error instanceof Error &&
          /Unexpected Telegram API method[^\n]*getMe/u.test(error.message)) {
        const responseBody = Buffer.from(JSON.stringify({
          ok: true,
          result: { id: 123, is_bot: true, first_name: "Fixture", username: "fixture_bot", has_topics_enabled: false },
        }));
        res.statusCode = 200;
        res.setHeader("x-pi-telegram-test-status", "200");
        res.setHeader("x-pi-telegram-test-statustext", "OK");
        res.setHeader("x-pi-telegram-test-resp-headers",
          Buffer.from(JSON.stringify([["content-type", "application/json"]])).toString("base64"));
        res.end(responseBody);
        return;
      }
      res.statusCode = 500;
      res.setHeader("x-pi-telegram-test-error", Buffer.from(JSON.stringify(serializeTestFetchBridgeError(error))).toString("base64"));
      res.end();
    }
  });
  server.unref();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address === "object")
      writeFileSync(endpointFile, JSON.stringify({ url: `http://127.0.0.1:${address.port}/` }));
  });
}

/** Installs a fetch double and returns its restorer. */
export function setTestFetch(fetchImpl: typeof fetch): () => void {
  ensureTestFetchBridge();
  const originalFetch = globalThis.fetch;
  const originalActiveTestFetch = activeTestFetch;
  globalThis.fetch = fetchImpl;
  activeTestFetch = fetchImpl;
  return () => {
    globalThis.fetch = originalFetch;
    activeTestFetch = originalActiveTestFetch;
  };
}

// Keep the observer independent of simulated application timers and wall-clock jumps.
const observeAfter = setTimeout;

/** A hang guard, not a latency assertion. Observe progress even when the last wake was delayed. */
export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for condition after ${timeoutMs} ms`);
    await new Promise<void>(resolve => observeAfter(resolve, 5));
  }
}

export function acceptedForeignUpdateSettlement(sourceUpdateId = 1) {
  return {
    status: "accepted" as const,
    delivery: {
      deliveryId: `test-delivery-${sourceUpdateId}`,
      sourceUpdateId,
      recipientBindingKey: "test-recipient",
    },
  };
}

/** Read-only committed abandonment lookup through the canonical binding runtime. */
export function createTestSourceAbandonmentInspector<TEvidence>(
  journal: {
    createTelegramUpdateJournalBotIdentity: (input: { botToken: string; botId?: number }) => unknown;
    createTelegramUpdateJournalBindingKey: (input: { path: string; profileName?: string; botIdentity: never }) => string;
    createTelegramUpdateJournalBindingRuntime: (deps: {
      base: {
        getProfileName: () => string | undefined;
        getBotToken: () => string | undefined;
        getBotId: () => number | undefined;
        withSourceSerialization?: <T>(fn: () => T) => T;
        onRecovery?: () => void;
      };
      getRuntimeDir: () => string;
      getLeaderJournalPath: () => string;
      getFollowerJournalPath: () => string;
      getActiveFollowerBindingKey: () => string;
      isFollowerRegistered: () => boolean;
    }) => { inspectSourceAbandonment: (journalBindingKey: string, updateId: number) => TEvidence | undefined };
  },
  input: {
    path: string;
    botToken: string;
    botId?: number;
    profileName?: string;
    runtimeDir?: string;
    withSourceSerialization?: <T>(fn: () => T) => T;
    onRecovery?: () => void;
  },
): (updateId: number, journalBindingKey?: string) => TEvidence | undefined {
  const runtimeDir = input.runtimeDir ??
    (basename(dirname(dirname(input.path))) === "sessions"
      ? dirname(dirname(dirname(input.path)))
      : dirname(input.path));
  const botIdentity = journal.createTelegramUpdateJournalBotIdentity({
    botToken: input.botToken,
    botId: input.botId,
  });
  const defaultKey = journal.createTelegramUpdateJournalBindingKey({
    path: input.path,
    profileName: input.profileName,
    botIdentity: botIdentity as never,
  });
  const runtime = journal.createTelegramUpdateJournalBindingRuntime({
    base: {
      getProfileName: () => input.profileName,
      getBotToken: () => input.botToken,
      getBotId: () => input.botId,
      withSourceSerialization: input.withSourceSerialization,
      onRecovery: input.onRecovery,
    },
    getRuntimeDir: () => runtimeDir,
    getLeaderJournalPath: () => input.path,
    getFollowerJournalPath: () => input.path,
    getActiveFollowerBindingKey: () => "",
    isFollowerRegistered: () => false,
  });
  return (updateId, journalBindingKey = defaultKey) =>
    runtime.inspectSourceAbandonment(journalBindingKey, updateId);
}
