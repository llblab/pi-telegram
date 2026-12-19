/** Cross-suite test primitives: global fetch swap, bounded condition wait and the accepted foreign-settlement fixture. Zones: shared utils. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";

/** CI-only partition of complete integration test names; absent configuration preserves local execution. */
export function createIntegrationShardSelector(specification?: string): (name: string) => boolean {
  if (specification === undefined) return () => true;
  const match = /^(0|[1-9]\d?)\/(4|8|11)$/u.exec(specification);
  if (!match || Number(match[1]) >= Number(match[2])) throw new Error("Integration shard must be a valid index/4, index/8 or index/11");
  const index = Number(match[1]), count = Number(match[2]);
  return name => createHash("sha256").update(name).digest().readUInt32BE(0) % count === index;
}

/** Installs a fetch double and returns its restorer. */
export function setTestFetch(fetchImpl: typeof fetch): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  return () => {
    globalThis.fetch = originalFetch;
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
