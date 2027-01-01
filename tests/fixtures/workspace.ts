/**
 * Native Workspace fixtures shared by binding, Restore transition, routing and IPC tests.
 * Zones: telegram
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramFileTransactionBusyError, withTelegramRuntimeStateTransaction } from "../../lib/locks.ts";
import { createTelegramWorkspaceAdmissionLedger, createTelegramWorkspaceAdmissionProfileKey } from "../../lib/workspace-admission.ts";

import { createTelegramTopicTargetStore, createTelegramWorkspaceBindingIdentity,
  type TelegramWorkspaceRestore, type TelegramWorkspaceRestoreOptions, type TelegramWorkspaceRestoreAuthority,
  type TelegramWorkspaceRestoreRequest, type TelegramTopicTargetStore } from "../../lib/threads.ts";

export function sweepFromPeer(dir: string, profile = "work", botToken = "123:fixture", kept: string[] = []) {
  const sessions = join(dir, "sessions");
  const result = spawnSync(process.execPath, ["--input-type=module"], { timeout: 10000, encoding: "utf8", input: `
    import assert from "node:assert/strict";
    import { createTelegramLockRuntime } from "${new URL("../../dist/lib/locks.js", import.meta.url)}";
    import { createTelegramJournalSourceSerialization, createTelegramUpdateJournalBotIdentity } from "${new URL("../../dist/lib/journal.js", import.meta.url)}";
    import { createTelegramSessionFolderSweeper } from "${new URL("../../dist/lib/recovery.js", import.meta.url)}";
    import { readTelegramSyncBlockTotals } from "${new URL("../../dist/lib/loop-lag.js", import.meta.url)}";
    const lock = createTelegramLockRuntime({ statePath: ${JSON.stringify(join(dir, "state.json"))}, key: ${JSON.stringify(profile)}, instanceId: "sweeper" });
    assert.ok(lock.acquire({ cwd: "/fixture" }).ok);
    const serialize = createTelegramJournalSourceSerialization(() => ${JSON.stringify(join(dir, "runtime", "journals.mutex.sqlite"))});
    const removed = createTelegramSessionFolderSweeper({ serialize, withOwnedTransport: lock.withOwnedTransport,
      getBotIdentity: () => createTelegramUpdateJournalBotIdentity({ botToken: ${JSON.stringify(botToken)} }),
      getSessionsDir: () => ${JSON.stringify(sessions)}, getKeptSessionIds: () => ${JSON.stringify(kept)}, getProfileName: () => ${JSON.stringify(profile)} }).sweep();
    assert.equal(readTelegramSyncBlockTotals()["transaction-lock-wait"], undefined);
    lock.release();
    console.log(JSON.stringify(removed));
  ` });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout) as string[];
}

/** A prior leader already chose A. Recovery must finish that exact intent before allocation. */
export async function persistRetainedRetirement(store: TelegramTopicTargetStore) {
  const binding = store.listWorkspaceBindings().find(row => row.slot === "A");
  assert.ok(binding);
  assert.ok(store.upsertWorkspaceRetirementIntent({
    id: "retained:a", reason: "pressure", profileKey: "default", binding, leaderEpoch: 1, requestedAtMs: Date.now(),
  }));
  await store.persist();
  return binding;
}

export function delayedWorkspaceAdmission(dir: string, onWait: (phase: "acquire" | "release") => void,
  profileName = "default", botToken = "123:test", enabled = () => true) {
  let attempts = 0;
  const admission = createTelegramWorkspaceAdmissionLedger({
    path: join(dir, "admission-state.json"), stateProfile: profileName,
    profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName, botToken }),
    owner: { processId: process.pid, processBirthId: `${process.pid}:sync-wait` },
    getProcessLiveness: () => "alive", getNowMs: () => 100,
    stateTransaction(path, run, options) {
      const attempt = enabled() ? ++attempts : 0;
      if (attempt === 1 || attempt === 3) {
        const phase = attempt === 1 ? "acquire" : "release";
        queueMicrotask(() => onWait(phase));
        throw new TelegramFileTransactionBusyError("held lifecycle State");
      }
      return withTelegramRuntimeStateTransaction(path, run, options);
    },
  });
  return { admission, attempts: () => attempts };
}

export async function withWorkspaceRelocationFixture(
  role: "leader" | "follower",
  run: (store: ReturnType<typeof createTelegramTopicTargetStore>, path: string) => Promise<void>,
  options: Omit<Parameters<typeof createTelegramTopicTargetStore>[0], "path"> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "telegram-workspace-relocation-"));
  const path = join(root, "state.json");
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000, ...options });
  try {
    const target = { chatId: 7, threadId: 10 };
    const owner = role === "leader"
      ? { kind: "leader" as const, cwd: "/repo", instanceId: "old" }
      : { kind: "manual-follower" as const, instanceId: "owner" };
    store.upsert({ profileKey: role === "leader" ? "cwd:/repo" : "manual:owner",
      owner, instanceId: "old", target, status: "active", slot: "A", threadName: "Atlas",
      syncStatus: "open", lastSyncObservedAtMs: 1, lastSyncProbeAtMs: 1,
      lastSyncError: "old target error", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
      target, slot: "A", threadName: "Atlas", manualThreadName: "My workspace", displayTitle: "Old title",
      journalBindingKeys: ["manual:old"], journalBindingsComplete: true, updatedAtMs: 1 });
    await store.persist();
    await store.load();
    await run(store, path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export { fixture as withWorkspaceRestoreFixture, recipient as restoreFixtureRecipient };

const authority = (): TelegramWorkspaceRestoreAuthority => ({ executor: { instanceId: "leader", leaderEpoch: "epoch" },
  operatorUserId: 7, isCurrent: () => true });
const recipient = (kind: "leader" | "follower") => ({ kind, instanceId: "old", sessionId: "session", generation: "registration" });

type FixtureRestoreOptions = Partial<TelegramWorkspaceRestoreOptions> & { threadStore?: TelegramTopicTargetStore };
async function fixture(run: (f: {
  store: TelegramWorkspaceRestore;
  open: (overrides?: FixtureRestoreOptions) => TelegramWorkspaceRestore;
  threads: Parameters<Parameters<typeof withWorkspaceRelocationFixture>[1]>[0];
  request: TelegramWorkspaceRestoreRequest; path: string; auth: TelegramWorkspaceRestoreAuthority;
}) => Promise<void>, role: "leader" | "follower" = "leader",
  overrides: FixtureRestoreOptions = {},
  threadOptions: Parameters<typeof withWorkspaceRelocationFixture>[2] = {}) {
  await withWorkspaceRelocationFixture(role, async (threads, path) => {
    const open = (extra: typeof overrides = {}) => {
      const { threadStore = threads, ...scope } = { ...overrides, ...extra };
      return threadStore.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000, ...scope });
    };
    const request: TelegramWorkspaceRestoreRequest = { operationId: "restore", binding: threads.listWorkspaceBindings()[0]!,
      owner: threads.list()[0]!, target: { chatId: 7, threadId: 42 },
      source: { journalBindingKey: "source-journal", updateIds: [100, 101] } };
    await run({ store: open(), open, threads, request, path, auth: authority() });
  }, threadOptions);
}
