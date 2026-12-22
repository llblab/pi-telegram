/**
 * Regression tests for Telegram synchronization helpers
 * Covers demand-driven reconciliation triggers and pure sync-slice state transitions
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  TELEGRAM_SYNC_SLICES,
  createTelegramLeaderHealthRuntime,
  createTelegramPreservedLeaderQuitHandler,
  createTelegramManualThreadDisconnectHandler,
  createTelegramObservedTopicLifecycleSyncHandler,
  createTelegramProvisioningActivityRuntime,
  createTelegramSyncStateRuntime,
  createTelegramThreadDisconnectAssembly,
  createTelegramTopicLifecycleSyncHandler,
  createUnknownTelegramSyncState,
  ensureTelegramLeaderThreadBinding,
  markTelegramSyncSliceFresh,
  markTelegramSyncSliceSuspect,
  recoverStaleTelegramTopicApiError,
  settleStaleTelegramTopicExecutionFailure,
  createTelegramStaleTopicApiErrorRecoveryRuntime,
} from "../lib/sync.ts";
import { delayedWorkspaceAdmission } from "./fixtures/workspace.ts";
import { TelegramApiStaleTargetError, TelegramApiCommitUnknownError } from "../lib/telegram-api.ts";
import {
  createTelegramWorkspaceAdmissionLedger,
  runWithTelegramWorkspaceAdmissionsAsync,
  TelegramWorkspaceAdmissionError,
} from "../lib/workspace-admission.ts";
import {
  createTelegramTopicTargetStore,
  createTelegramWorkspaceBindingIdentity,
} from "../lib/threads.ts";
import {
  createTelegramWorkspaceOperationRuntime,
  createTelegramWorkspaceSlotRotation,
} from "../lib/workspace-retirement.ts";
import { TelegramWorkspaceSlotUnavailableError } from "../lib/workspace-slots.ts";

async function runWorkspaceOperation<T>(
  _input: {
    operationId: string;
    operationKind: string;
    scopes: readonly [{ kind: "profile" }];
  },
  operation: () => Promise<T>,
): Promise<T> {
  return operation();
}

test("Telegram sync state runtime owns transitions and nested provisioning activity", () => {
  const syncState = createTelegramSyncStateRuntime();
  syncState.markConfigChange("profile-change");
  assert.equal(syncState.getState()["bot-identity"]?.status, "fresh");
  syncState.markSliceFresh("target-bindings", {
    nowMs: 10,
    action: "binding-restored",
  });
  assert.deepEqual(syncState.getState()["target-bindings"], {
    status: "fresh",
    updatedAtMs: 10,
    lastReconcileAction: "binding-restored",
  });

  const provisioning = createTelegramProvisioningActivityRuntime();
  provisioning.start();
  provisioning.start();
  provisioning.end();
  assert.equal(provisioning.isActive(), true);
  provisioning.end();
  provisioning.end();
  assert.equal(provisioning.isActive(), false);
});

function createTopicStore(
  records: Array<{
    profileKey?: string;
    target: { chatId: number; threadId: number };
    status?: "active" | "offline" | "stale" | "pending" | "starting" | "failed";
    createdAtMs?: number;
    updatedAtMs?: number;
  }> = [],
) {
  const normalizedRecords = records.map((record, index) => ({
    profileKey: record.profileKey ?? `topic:${index}`,
    target: record.target,
    status: record.status ?? "active",
    createdAtMs: record.createdAtMs ?? 1000,
    updatedAtMs: record.updatedAtMs ?? 1000,
  }));
  return {
    persisted: false,
    records: normalizedRecords,
    async load() {},
    list() {
      return this.records;
    },
    listReservations() {
      return [];
    },
    listPendingProvisions() {
      return [];
    },
    markStaleByTarget(target: { chatId: number; threadId?: number }) {
      const record = this.records.find(
        (item) =>
          item.target.chatId === target.chatId &&
          item.target.threadId === target.threadId,
      );
      if (!record) return false;
      record.status = "stale";
      return true;
    },
    removePendingProvision() {
      return false;
    },
    markActiveByTarget(target: { chatId: number; threadId?: number }) {
      const record = this.records.find(
        (item) =>
          item.target.chatId === target.chatId &&
          item.target.threadId === target.threadId,
      );
      if (!record) return false;
      record.status = "active";
      return true;
    },
    async persist() {
      this.persisted = true;
    },
  };
}

test("Telegram sync recovers stale topic API errors outside the entrypoint", async () => {
  const store = createTopicStore([
    { target: { chatId: 7, threadId: 42 }, status: "active" },
  ]);
  let state = createUnknownTelegramSyncState();
  const events: Array<{
    category: string;
    phase?: unknown;
    threadId?: unknown;
  }> = [];

  const recovered = await recoverStaleTelegramTopicApiError(
    { chat_id: 7, message_thread_id: 42 },
    new Error("Telegram API sendMessage failed: TOPIC_ID_INVALID"),
    {
      topicTargetStore: store,
      getNowMs: () => 1234,
      getSyncState: () => state,
      setSyncState: (nextState) => {
        state = nextState;
      },
      recordEvent: (category, _message, details) => {
        events.push({
          category,
          phase: details?.phase,
          threadId: details?.threadId,
        });
      },
    },
  );

  assert.equal(recovered, true);
  assert.equal(store.records[0]?.status, "stale");
  assert.equal(store.persisted, true);
  assert.equal(state["topic-state"]?.status, "suspect");
  assert.equal(
    state["transport-health"]?.lastReconcileAction,
    "topic-target-stale",
  );
  assert.deepEqual(events, [
    { category: "bus", phase: "topic-target-stale", threadId: 42 },
  ]);
});

test("Stale target recovery obeys exact retained-fence scope before mutation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-stale-recovery-fence-"));
  const admission = createTelegramWorkspaceAdmissionLedger({
    path: join(dir, "workspace-admission.json"),
    profileKey: "profile:stale-recovery",
    owner: {
      processId: process.pid,
      processBirthId: `${process.pid}:stale-recovery-test`,
    },
    getProcessLiveness: () => "alive",
  });
  const fence = admission.acquireRetirementFence({
    operationId: "stale-recovery-fence",
    retirementIntentId: "stale-recovery-intent",
    bindingKey: "stale-recovery-binding",
    slot: "A",
    target: { chatId: 7, threadId: 42 },
    leaderEpoch: 1,
    retirementRequestedAtMs: 1,
  });
  assert.equal(fence.kind, "acquired");
  const store = createTopicStore([
    { target: { chatId: 7, threadId: 42 }, status: "active" },
    { target: { chatId: 7, threadId: 43 }, status: "active" },
  ]);
  let state = createUnknownTelegramSyncState();
  const deps = {
    topicTargetStore: store,
    getWorkspaceAdmission: () => admission,
    getSyncState: () => state,
    setSyncState(nextState: typeof state) {
      state = nextState;
    },
    recordEvent() {},
  };
  try {
    await assert.rejects(
      recoverStaleTelegramTopicApiError(
        { chat_id: 7, message_thread_id: 42 },
        new Error("Telegram API sendMessage failed: TOPIC_ID_INVALID"),
        deps,
      ),
      /blocked by retirement/u,
    );
    assert.equal(store.records[0]?.status, "active");
    assert.equal(store.persisted, false);

    assert.equal(
      await recoverStaleTelegramTopicApiError(
        { chat_id: 7, message_thread_id: 43 },
        new Error("Telegram API sendMessage failed: TOPIC_ID_INVALID"),
        deps,
      ),
      true,
    );
    assert.equal(store.records[1]?.status, "stale");
    assert.deepEqual(admission.read().leases, []);
  } finally {
    if (fence.kind === "acquired") {
      admission.releaseUnissuedRetirementFence(fence.fence);
    }
    await rm(dir, { recursive: true, force: true });
  }
});

for (const mode of ["stale", "multipart", "unaddressed", "unrelated", "server"] as const)
test(`Stale proxy and worker preserve exact journal disposition under busy State (${mode})`, async t => {
  const { withTelegramRuntimeStateTransaction } = await import("../lib/locks.ts");
  const { readTelegramSyncBlockTotals } = await import("../lib/loop-lag.ts");
  const { createTelegramBusLeaderApiProxy } = await import("../lib/bus-leader.ts");
  const { createTelegramUpdateAdmissionWorkerRuntime } = await import("../lib/updates.ts");
  const { createTelegramUpdateJournalStore, createTelegramUpdateJournalBotIdentity } = await import("../lib/journal.ts");
  const { createTelegramApiClient, setTelegramApiHttpsFetchForTesting } = await import("../lib/telegram-api.ts");
  const { setTestFetch } = await import("./fixtures/shared.ts");
  const dir = await mkdtemp(join(tmpdir(), "stale-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { admission } = delayedWorkspaceAdmission(dir, () => {}, "default", "123:test", () => false);
  const target = { chatId: 7, threadId: 42 };
  const store = createTopicStore([{ target, status: "active" }]);
  const phases: unknown[] = [], executed: number[] = [], completed: number[] = [];
  const deps = { topicTargetStore: store, getWorkspaceAdmission: () => admission,
    getSyncState: createUnknownTelegramSyncState, setSyncState() {},
    recordEvent(_category: string, _error: unknown, details?: Record<string, unknown>) { phases.push(details?.phase); } };
  const recover = createTelegramStaleTopicApiErrorRecoveryRuntime(deps);
  const waits = () => readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0;
  const before = waits();
  const busy = <T>(run: () => T) => withTelegramRuntimeStateTransaction(join(dir, "admission-state.json"), run);
  let requests = 0, original: unknown, propagated: unknown;
  const status = mode === "server" ? 503 : 400;
  const description = mode === "unrelated" ? "Bad Request: message is too long" : "Bad Request: message thread not found";
  const respond = async () => {
    requests++;
    return Response.json({ ok: false, error_code: status, description }, { status });
  };
  t.after(setTestFetch(respond));
  t.after(setTelegramApiHttpsFetchForTesting(respond));
  const client = createTelegramApiClient(() => "123:test");
  const proxy = createTelegramBusLeaderApiProxy({
    call: client.call, callMultipart: client.callMultipart, async downloadFile() { assert.fail("Unexpected download"); },
    recoverStaleTargetError(body, error) { original = error; return busy(() => recover(body, error)); },
  });
  const path = join(dir, "journal.json");
  const open = () => createTelegramUpdateJournalStore({ path, profileName: "default",
    botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "123:test" }) });
  const journal = open();
  const worker = createTelegramUpdateAdmissionWorkerRuntime({
    journal, hasAuthority: () => true, isContextCurrent: () => true, getJournalBindingKey: () => "fixture",
    async defaultHandle(update) {
      executed.push(update.update_id);
      if (update.update_id !== 1) return;
      const body = { chat_id: "7", ...(mode === "unaddressed" ? {} : { message_thread_id: "42" }) };
      if (mode === "multipart") await proxy("callMultipart", ["sendDocument", body, "document", path, "test.json", { maxAttempts: 1 }]);
      else await proxy("call", ["sendMessage", { ...body, text: "test" }, { maxAttempts: 1 }]);
    },
    settleTerminalExecutionFailure(error) {
      propagated = error;
      return busy(() => settleStaleTelegramTopicExecutionFailure(error, deps));
    },
    onUpdateCompleted(id) { completed.push(id); },
    // A second signal is not a retry deadline; leave nonterminal work scheduled.
    getNowMs: () => 1000, scheduleRetry: () => 1, cancelRetry() {},
  });
  try {
    worker.start("ctx"); await worker.waitForDrain();
    journal.appendBatch([1, 2].map(update_id => ({ update_id, message: { message_id: update_id, chat: { id: 7 }, text: "work" } })));
    worker.signal(); await worker.waitForDrain();
    worker.signal(); await worker.waitForDrain();
    const terminal = mode === "stale" || mode === "multipart";
    assert.equal(requests, 1);
    assert.ok(original instanceof Error);
    if (mode === "server") assert.ok(original instanceof TelegramApiCommitUnknownError);
    else assert.ok(original.message.includes(description));
    assert.equal(propagated, original);
    assert.deepEqual(executed, [1, 2]);
    assert.deepEqual(completed, terminal ? [1, 2] : [2]);
    assert.deepEqual(open().read().entries.map(e => [e.updateId, e.state]), terminal ? [] : [[1, "retry-wait"]]);
    assert.equal(waits(), before);
    assert.deepEqual(phases, terminal ? ["stale-target-recovery-failed", "stale-target-recovery-failed"] : []);
    assert.equal(store.records[0]?.status, "active");
    assert.equal(store.persisted, false);
    assert.deepEqual(admission.read().leases, []);
  } finally { await worker.stop(); }
});

test("Telegram sync terminally settles authenticated stale evidence after leader recovery", async () => {
  const store = createTopicStore([]);
  let state = createUnknownTelegramSyncState();
  const settled = await settleStaleTelegramTopicExecutionFailure(
    new TelegramApiStaleTargetError(
      "Telegram API sendMessage failed: Bad Request: message thread not found",
      { chatId: 7, threadId: 42 },
    ),
    {
      topicTargetStore: store,
      getSyncState: () => state,
      setSyncState: (nextState) => {
        state = nextState;
      },
      recordEvent() {},
    },
  );

  assert.equal(settled, true);
  assert.equal(store.persisted, false);
  assert.equal(state["topic-state"]?.status, "unknown");
});

test("Telegram sync ignores non-stale topic API errors", async () => {
  const store = createTopicStore([
    { target: { chatId: 7, threadId: 42 }, status: "active" },
  ]);
  let state = createUnknownTelegramSyncState();

  const recovered = await recoverStaleTelegramTopicApiError(
    { chat_id: 7, message_thread_id: 42 },
    new Error("network down"),
    {
      topicTargetStore: store,
      getSyncState: () => state,
      setSyncState: (nextState) => {
        state = nextState;
      },
      recordEvent: () => undefined,
    },
  );

  assert.equal(recovered, false);
  assert.equal(store.records[0]?.status, "active");
  assert.equal(store.persisted, false);
});

test("Telegram leader health runtime refreshes sync slices outside the entrypoint", async () => {
  let state = createUnknownTelegramSyncState();
  let calls = 0;
  const runtime = createTelegramLeaderHealthRuntime({
    intervalMs: 1,
    getNowMs: () => 1234,
    callGetMe: async () => {
      calls += 1;
    },
    getSyncState: () => state,
    setSyncState: (nextState) => {
      state = nextState;
    },
    recordEvent: () => undefined,
  });
  runtime.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  runtime.stop();

  assert.equal(calls > 0, true);
  assert.equal(state["transport-health"]?.status, "fresh");
  assert.equal(state["bot-identity"]?.status, "fresh");
  assert.equal(
    state["transport-health"]?.lastReconcileAction,
    "leader-health-tick",
  );
});

test("Telegram leader health runtime owns one generation-fenced probe", async () => {
  let state = createUnknownTelegramSyncState();
  let calls = 0;
  const releases: Array<() => void> = [];
  const runtime = createTelegramLeaderHealthRuntime({
    intervalMs: 1,
    callGetMe: () =>
      new Promise<void>((resolve) => {
        calls += 1;
        releases.push(resolve);
      }),
    getSyncState: () => state,
    setSyncState: (nextState) => {
      state = nextState;
    },
    recordEvent: () => undefined,
  });
  runtime.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  runtime.stop();
  releases[0]?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state["transport-health"]?.status, "unknown");

  runtime.start();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 2);
  releases[1]?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state["transport-health"]?.status, "fresh");
  runtime.stop();
});

test("Telegram leader health runtime marks transport suspect on probe failure", async () => {
  let state = createUnknownTelegramSyncState();
  const events: Array<{ category: string; phase?: unknown }> = [];
  const runtime = createTelegramLeaderHealthRuntime({
    intervalMs: 1,
    getNowMs: () => 1234,
    callGetMe: async () => {
      throw new Error("boom");
    },
    getSyncState: () => state,
    setSyncState: (nextState) => {
      state = nextState;
    },
    recordEvent: (category, _message, details) => {
      events.push({ category, phase: details?.phase });
    },
  });
  runtime.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  runtime.stop();

  assert.equal(state["transport-health"]?.status, "suspect");
  assert.equal(
    state["transport-health"]?.lastReconcileAction,
    "leader-health-tick",
  );
  assert.deepEqual(events.at(-1), {
    category: "telegram",
    phase: "leader-health-tick",
  });
});

test("Telegram sync model includes every local assumption slice", () => {
  assert.deepEqual(TELEGRAM_SYNC_SLICES, [
    "bot-identity",
    "bot-capabilities",
    "pairing",
    "allowed-user",
    "topic-capability",
    "topic-state",
    "target-bindings",
    "reservations",
    "transport-health",
  ]);
  assert.deepEqual(createUnknownTelegramSyncState()["reservations"], {
    status: "unknown",
  });
});

test("Telegram sync slice state records suspect and fresh transitions", () => {
  const suspect = markTelegramSyncSliceSuspect({}, "topic-state", {
    nowMs: 1000,
    reason: "topic closed",
    action: "lifecycle-closed",
  });
  assert.deepEqual(suspect["topic-state"], {
    status: "suspect",
    suspectAtMs: 1000,
    reason: "topic closed",
    lastReconcileAction: "lifecycle-closed",
  });

  const fresh = markTelegramSyncSliceFresh(suspect, "topic-state", {
    nowMs: 2000,
    action: "startup-probe",
  });
  assert.deepEqual(fresh["topic-state"], {
    status: "fresh",
    updatedAtMs: 2000,
    lastReconcileAction: "startup-probe",
  });
});

test("Explicit leader connect resets unknown creation while automatic startup remains protective", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-connect-recovery-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  let creates = 0;
  const deps = {
    getAllowedUserId: () => 7, instanceId: "leader", cwd: "/repo", sessionId: "session",
    getCurrentLeaderEpoch: () => "epoch", topicTargetStore: store, recordEvent() {},
    async callApi<TResponse>(method: string) {
      assert.equal(method, "createForumTopic", "Recovery does not delete or probe unknown targets");
      if (++creates === 1) throw new TelegramApiCommitUnknownError(method, new Error("response lost"));
      return { message_thread_id: 42 } as TResponse;
    },
  };
  try {
    await assert.rejects(ensureTelegramLeaderThreadBinding(deps), /may have committed/);
    await assert.rejects(ensureTelegramLeaderThreadBinding(deps), /unfinished Thread|remains ambiguous/);
    assert.equal(creates, 1);
    const result = await ensureTelegramLeaderThreadBinding({ ...deps, forceFreshUnnamed: true });
    assert.equal(result?.target.threadId, 42);
    assert.equal(creates, 2);
    assert.deepEqual(store.listPendingProvisions(), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Leader thread sync creates a visible leader thread when no binding exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 11 },
      slot: "A",
      threadName: "Atlas",
      reused: false,
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
    ]);
    assert.deepEqual(store.getByProfileKey("cwd:/repo")?.target, {
      chatId: 7,
      threadId: 11,
    });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync reuses same-profile topic across reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-prev-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const events: Array<Record<string, unknown>> = [];
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      threadName: "🧭 Axial",
      instanceId: "previous-instance",
      slot: "A",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent(_category, _message, details) {
        if (details) events.push(details);
      },
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 10 },
      slot: "A",
      threadName: "🧭 Axial",
      reused: true,
    });
    assert.deepEqual(calls, []);
    const record = store.getByProfileKey("cwd:/repo");
    assert.equal(record?.target.threadId, 10);
    assert.equal(record?.instanceId, "leader-a");
    assert.deepEqual(record?.owner, {
      kind: "leader",
      cwd: "/repo",
      instanceId: "leader-a",
    });
    assert.equal(record?.threadName, "🧭 Axial");
    assert.equal(store.listReservations().length, 0);
    assert.equal(
      events.some(
        (event) => event.phase === "leader-topic-same-profile-preserve",
      ),
      true,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync rejects reused binding after load loses epoch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-reuse-epoch-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  let leaderEpoch: number | undefined = 1;
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await store.persist();
    const epochLosingStore = {
      ...store,
      async load() {
        await store.load();
        leaderEpoch = undefined;
      },
    };

    await assert.rejects(
      ensureTelegramLeaderThreadBinding({
        getAllowedUserId: () => 7,
        instanceId: "leader-a",
        cwd: "/repo",
        getCurrentLeaderEpoch: () => leaderEpoch,
        topicTargetStore: epochLosingStore,
        async callApi<TResponse>() {
          return {} as TResponse;
        },
        recordEvent() {},
      }),
      /lost ownership \(after-load\)/,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync reuses same-process legacy leader topic across reload", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-sync-same-pid-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const events: Array<Record<string, unknown>> = [];
  try {
    store.upsert({
      profileKey: "leader:3824869:1782087343414",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      threadName: "Nexus",
      instanceId: "3824869:1782087343414",
      slot: "N",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "3824869:1782088512458",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent(_category, _message, details) {
        if (details) events.push(details);
      },
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 10 },
      slot: "N",
      threadName: "Nexus",
      reused: true,
    });
    assert.deepEqual(calls, []);
    const record = store.getByProfileKey("cwd:/repo");
    assert.equal(record?.target.threadId, 10);
    assert.equal(record?.instanceId, "3824869:1782088512458");
    assert.equal(record?.threadName, "Nexus");
    assert.equal(
      store.getByProfileKey("leader:3824869:1782087343414"),
      undefined,
    );
    assert.equal(store.listReservations().length, 0);
    assert.equal(
      events.some(
        (event) => event.phase === "leader-thread-reused",
      ),
      true,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader Workspace recovery publishes the canonical retained slot for the exact session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-canonical-slot-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    const retained = createTelegramWorkspaceBindingIdentity("/repo", 0, "old-session")!;
    store.upsertWorkspaceBinding({
      ...retained,
      target: { chatId: 7, threadId: 41 },
      threadName: "Xylem",
      slot: "X",
      updatedAtMs: 1,
    });
    store.upsert({
      profileKey: "leader:42:1",
      owner: { kind: "leader", cwd: "/repo", instanceId: "42:1" },
      target: { chatId: 7, threadId: 41 },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "42:1",
      threadName: "Xylem",
      slot: "X",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "42:2",
      cwd: "/repo",
      sessionId: "old-session",
      topicTargetStore: store,
      async probeWorkspaceBinding() {},
      async callApi<TResponse>() {
        assert.fail("same-session recovery must not call Telegram");
        return {} as TResponse;
      },
      recordEvent() {},
    });

    assert.equal(result?.target.threadId, 41);
    assert.equal(result?.slot, "X");
    assert.equal(result?.threadName, "Xylem");
    assert.equal(store.getByProfileKey("cwd:/repo")?.slot, "X");
    assert.equal(store.list().find((record) => record.instanceId === "42:2")?.slot, "X");
    assert.equal(store.allocateSlot("manual:follower"), "Y");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Only fresh explicit leader assignment initializes meaningful Workspace use", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-leader-assignment-use-"));
  try {
    for (const explicitReconnect of [false, true]) {
      const path = join(dir, `${explicitReconnect}.json`);
      const open = () => createTelegramTopicTargetStore({ path });
      const target = { chatId: 7, threadId: 41 };
      const deps = {
        cwd: "/repo", sessionId: "session", instanceId: "42:1",
        getAllowedUserId: () => target.chatId,
        recordEvent() {},
      };
      const fresh = await ensureTelegramLeaderThreadBinding({
        ...deps, explicitReconnect, topicTargetStore: open(), getNowMs: () => 1000,
        async callApi<T>(method: string): Promise<T> {
          assert.equal(method, "createForumTopic");
          return { message_thread_id: target.threadId } as T;
        },
      });
      assert.equal(fresh?.reused, false);
      const assertPersistedUse = async () => {
        const store = open();
        await store.load();
        const binding = store.getWorkspaceBinding("/repo", "a", "session");
        assert.deepEqual(binding?.target, target);
        assert.equal(binding?.lastMeaningfulUseAtMs, explicitReconnect ? 1000 : undefined);
      };
      await assertPersistedUse();

      for (const automaticStartup of [undefined, "exact-thread"] as const) {
        const reused = await ensureTelegramLeaderThreadBinding({
          ...deps, explicitReconnect: true, automaticStartup,
          topicTargetStore: open(), getNowMs: () => 2000,
          async callApi<T>(): Promise<T> { return assert.fail("No fresh provisioning"); },
        });
        assert.equal(reused?.reused, true);
        assert.deepEqual(reused?.target, target);
        await assertPersistedUse();
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Exact-thread leader resume recovers a non-first binding and never provisions on refusal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-exact-thread-")), path = join(dir, "state.json");
  const store = createTelegramTopicTargetStore({ path });
  const target = { chatId: 7, threadId: 42 };
  try {
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 1, "A")!,
      target, slot: "B", threadName: "Briar", updatedAtMs: 1 });
    await store.persist();
    const deps = { automaticStartup: "exact-thread" as const, getAllowedUserId: () => 7, cwd: "/repo", instanceId: "42:2",
      topicTargetStore: store, async callApi<T>(): Promise<T> { return assert.fail("No fresh provisioning"); }, recordEvent() {} };
    await assert.rejects(ensureTelegramLeaderThreadBinding({ ...deps, sessionId: "other" }), /binding is unavailable/);
    await assert.rejects(ensureTelegramLeaderThreadBinding({ ...deps, sessionId: "A" }), /could not be restored/);
    let probes = 0;
    const result = await ensureTelegramLeaderThreadBinding({ ...deps, sessionId: "A",
      async probeWorkspaceBinding(binding) { assert.deepEqual(binding.target, target); probes++; } });
    assert.equal(probes, 1); assert.deepEqual(result?.target, target); assert.equal(result?.slot, "B");
    assert.equal(store.listWorkspaceBindings().length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("A retired leader Workspace eviction survives restart and a refused reconnect publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-leader-eviction-"));
  const path = join(dir, "state.json");
  const open = () => createTelegramTopicTargetStore({ path });
  const target = { chatId: 7, threadId: 41 };
  const replacement = { chatId: 7, threadId: 42 };
  try {
    const store = open();
    const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "evicted")!,
      target, slot: "A", updatedAtMs: 1 };
    store.upsertWorkspaceBinding(binding);
    store.upsert({ profileKey: "cwd:/repo", owner: { kind: "leader", cwd: "/repo", instanceId: "41:1" },
      instanceId: "41:1", target, slot: "A", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    assert.equal(await store.detachTargetOwner(store.list()[0]!, () => true,
      { eviction: { operationId: "evict" } }), true);
    assert.ok(store.upsertWorkspaceRetirementIntent({ id: "retire", reason: "pressure", profileKey: "default",
      binding: store.getWorkspaceBinding("/repo", "a", "evicted")!, leaderEpoch: 1, requestedAtMs: Date.now() }));
    await store.persist();
    assert.equal(await store.commitWorkspaceRetirement(store.listWorkspaceRetirementIntents()[0]!, () => true), true);

    let creates = 0;
    const deps = { getAllowedUserId: () => 7, cwd: "/repo", sessionId: "evicted", instanceId: "42:2",
      async callApi<T>(method: string): Promise<T> {
        assert.equal(method, "createForumTopic");
        creates++;
        return { message_thread_id: replacement.threadId } as T;
      }, recordEvent() {} };
    for (const options of [{}, { forceFreshUnnamed: true },
      { automaticStartup: "exact-thread", explicitReconnect: true },
      { automaticStartup: "same-cwd", explicitReconnect: true }] as const) {
      await assert.rejects(ensureTelegramLeaderThreadBinding({ ...deps, ...options, topicTargetStore: open() }),
        /identity is already claimed|remembered session binding is unavailable/);
    }
    assert.equal(creates, 0);

    const refused = createTelegramTopicTargetStore({ path, commitPersist(commit) {
      if (refused.getWorkspaceBinding("/repo", "a", "evicted")) return false;
      commit();
      return true;
    } });
    const reconnect = { ...deps, explicitReconnect: true, forceFreshUnnamed: true };
    await assert.rejects(ensureTelegramLeaderThreadBinding({ ...reconnect, topicTargetStore: refused }),
      /lost exact transport ownership/);
    assert.equal(creates, 1);
    const cold = open();
    await cold.load();
    assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, true);
    await assert.rejects(ensureTelegramLeaderThreadBinding({ ...deps, topicTargetStore: cold }), /identity is already claimed/);

    const result = await ensureTelegramLeaderThreadBinding({ ...reconnect, topicTargetStore: cold });
    assert.deepEqual(result?.target, replacement);
    assert.equal(result?.reused, true);
    assert.equal(creates, 1, "Reconnect reused the exact known pending target");
    const reopened = open();
    await reopened.load();
    assert.equal(reopened.getWorkspaceReaderRequirements().bindingEviction, false);
    const rebound = reopened.getWorkspaceBinding("/repo", "a", "evicted");
    assert.deepEqual(rebound?.target, replacement);
    assert.equal(rebound?.lastMeaningfulUseAtMs, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Leader Workspace recovery commits claim-assigned legacy slots before activation", async () => {
  for (const duplicate of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-slot-migration-"));
    const path = join(dir, "telegram-targets.json");
    try {
      const store = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
      store.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity("/repo")!,
        target: { chatId: 7, threadId: 41 },
        ...(duplicate ? { slot: "A" } : {}),
        updatedAtMs: 1,
      });
      store.upsert({
        profileKey: "cwd:/repo",
        owner: { kind: "leader", cwd: "/repo", instanceId: "leader" },
        target: { chatId: 7, threadId: 41 },
        status: "probe-required",
        createdAtMs: 1,
        updatedAtMs: 1,
        instanceId: "leader",
      });
      await store.persist();
      if (duplicate) {
        const snapshot = JSON.parse(await readFile(path, "utf8"));
        snapshot.workspaceBindings.push({
          ...createTelegramWorkspaceBindingIdentity("/other")!,
          target: { chatId: 7, threadId: 42 },
          slot: "A",
          updatedAtMs: 1,
        });
        await writeFile(path, JSON.stringify(snapshot));
      }
      const restored = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
      let apiCalls = 0;
      const result = await ensureTelegramLeaderThreadBinding({
        getAllowedUserId: () => 7,
        instanceId: "leader",
        cwd: "/repo",
        topicTargetStore: restored,
        async callApi<TResponse>() {
          apiCalls += 1;
          return {} as TResponse;
        },
        recordEvent() {},
      });
      const expectedSlot = duplicate ? "B" : "A";
      assert.equal(result?.slot, expectedSlot);
      assert.equal(restored.getWorkspaceBinding("/repo")?.slot, expectedSlot);
      assert.equal(restored.getByProfileKey("cwd:/repo")?.slot, expectedSlot);
      assert.equal(restored.getByProfileKey("cwd:/repo")?.status, "active");
      assert.equal(apiCalls, 0);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
});

test("Leader thread sync does not visibly probe same-profile topic during reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-defer-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "previous-instance",
      slot: "A",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 10 },
      slot: "A",
      threadName: "Atlas",
      reused: true,
    });
    assert.deepEqual(calls, []);
    assert.equal(store.getByProfileKey("cwd:/repo")?.target.threadId, 10);
    assert.equal(store.listReservations().length, 0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync proactively deletes known reservations on startup", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-reservation-cleanup-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.reserveThread({
      target: { chatId: 7, threadId: 9 },
      slot: "A",
      reason: "previous-process-still-probes-alive",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      expiresAtMs: 10_000,
    });
    await store.persist();

    await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        if (method === "sendChatAction" && body.message_thread_id === 9) {
          throw new Error(
            "Telegram API sendChatAction failed: HTTP 400: Bad Request: message thread not found",
          );
        }
        return { message_thread_id: 10 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(
      calls.slice(0, 3).map((call) => call.method),
      ["closeForumTopic", "deleteForumTopic", "createForumTopic"],
    );
    assert.deepEqual(
      store.listReservations().map((reservation) => reservation.target),
      [{ chatId: 7, threadId: 9 }],
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync preserves follower records from previous instances", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-preserve-followers-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.upsert({
      profileKey: "manual:follower-a",
      owner: { kind: "manual-follower", instanceId: "follower-a" },
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "follower-a",
      slot: "T",
    });
    await store.persist();

    await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(store.getByProfileKey("manual:follower-a")?.target, {
      chatId: 7,
      threadId: 10,
    });
    assert.equal(store.getByProfileKey("manual:follower-a")?.status, "active");
    assert.equal(
      calls.some(
        (call) =>
          (call.method === "closeForumTopic" ||
            call.method === "deleteForumTopic") &&
          call.body.message_thread_id === 10,
      ),
      false,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync cleans previous leader records regardless of profile key", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-cross-profile-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "leader:previous-id",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "previous-instance",
      slot: "B",
    });
    await store.persist();

    await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>() {
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.equal(store.getByProfileKey("leader:previous-id"), undefined);
    const [reservation] = store.listReservations();
    assert.deepEqual(reservation?.target, { chatId: 7, threadId: 10 });
    assert.equal(reservation?.slot, "B");
    assert.equal(
      reservation?.reason,
      "previous-process-cleaned-without-visible-probe",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync preserves previous leader state when deletion is unconfirmed", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-cleanup-unconfirmed-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "leader:previous-id",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "previous-instance",
      slot: "B",
    });
    await store.persist();

    await assert.rejects(
      ensureTelegramLeaderThreadBinding({
        getAllowedUserId: () => 7,
        instanceId: "leader-a",
        cwd: "/repo",
        topicTargetStore: store,
        async callApi<TResponse>(method: string) {
          if (method === "deleteForumTopic") {
            throw new Error("temporary Bot API failure");
          }
          return {} as TResponse;
        },
        recordEvent() {},
      }),
      /deletion was not confirmed/,
    );

    assert.equal(store.getByProfileKey("leader:previous-id")?.status, "active");
    assert.deepEqual(store.listReservations(), []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync aborts local previous-leader cleanup after ownership loss", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-leader-cleanup-epoch-loss-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  let currentEpoch: number | undefined = 1;
  const calls: string[] = [];
  try {
    store.upsert({
      profileKey: "leader:previous-id",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "previous-instance",
      slot: "B",
    });
    await store.persist();

    await assert.rejects(
      ensureTelegramLeaderThreadBinding({
        getAllowedUserId: () => 7,
        instanceId: "leader-a",
        cwd: "/repo",
        topicTargetStore: store,
        getCurrentLeaderEpoch: () => currentEpoch,
        async callApi<TResponse>(method: string) {
          calls.push(method);
          currentEpoch = undefined;
          return {} as TResponse;
        },
        recordEvent() {},
      }),
      /ownership changed during topic reconciliation/,
    );

    assert.deepEqual(calls, ["closeForumTopic"]);
    assert.equal(store.getByProfileKey("leader:previous-id")?.status, "active");
    assert.deepEqual(store.listReservations(), []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader Workspace sync claims the first free global slot while D remains reserved", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-d-to-e-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "leader:old-a",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "previous-instance",
      slot: "D",
    });
    await store.persist();

    await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>() {
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    const [reservation] = store.listReservations();
    assert.equal(reservation?.slot, "D");
    assert.equal(
      reservation?.reason,
      "previous-process-cleaned-without-visible-probe",
    );
    const newRecord = store.getByProfileKey("cwd:/repo");
    assert.equal(newRecord?.slot, "A");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync does not reuse a target with pending cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-deleted-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  const staleRecord = {
    profileKey: "cwd:/repo",
    target: { chatId: 7, threadId: 10 },
    status: "active" as const,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "leader-a",
    slot: "A",
  };
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.upsert(staleRecord);
    store.upsertPendingCleanup({
      id: "cleanup:leader-a:runtime-1:7:10",
      owner: "leader",
      instanceId: "leader-a",
      runtimeGeneration: "runtime-1",
      profileKey: "cwd:/repo",
      target: staleRecord.target,
      requestedAtMs: 1500,
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.equal(result?.target.threadId, 11);
    assert.equal(result?.reused, false);
    assert.equal(calls[0]?.method, "createForumTopic");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync can force-refresh unnamed stale-prone leader bindings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-sync-refresh-"));
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      forceFreshUnnamed: true,
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 11 },
      slot: "A",
      threadName: "Atlas",
      reused: false,
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
      {
        method: "closeForumTopic",
        body: { chat_id: 7, message_thread_id: 10 },
      },
    ]);
    assert.equal(store.getByProfileKey("cwd:/repo")?.target.threadId, 11);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Leader thread sync force-refresh preserves promoted follower bindings", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-promoted-follower-refresh-"),
  );
  const store = createTelegramTopicTargetStore({
    path: join(dir, "state.json"),
    getNowMs: () => 2000,
  });
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  try {
    store.upsert({
      profileKey: "manual:follower-b",
      owner: { kind: "manual-follower", instanceId: "follower-b" },
      target: { chatId: 7, threadId: 12 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "follower-b",
      slot: "B",
    });
    await store.persist();

    const result = await ensureTelegramLeaderThreadBinding({
      getAllowedUserId: () => 7,
      instanceId: "follower-b",
      cwd: "/repo",
      forceFreshUnnamed: true,
      topicTargetStore: store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 99 } as TResponse;
      },
      recordEvent() {},
    });

    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 12 },
      slot: "B",
      reused: true,
    });
    assert.deepEqual(calls, []);
    assert.equal(
      store.getActiveByInstanceId("follower-b")?.target.threadId,
      12,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Topic lifecycle sync rechecks execution authority after loading bindings", async () => {
  let current = true;
  let reconciled = 0;
  const handler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: {
      async load() {
        current = false;
      },
      list: () => [],
      listReservations: () => [],
      listPendingProvisions: () => [],
      markStaleByTarget: () => {
        reconciled += 1;
        return true;
      },
      markActiveByTarget: () => {
        reconciled += 1;
        return true;
      },
      removePendingProvision: () => false,
      persist: async () => {
        reconciled += 1;
      },
    },
    isBusEnabled: () => true,
    async callApi<TResponse>() {
      return undefined as TResponse;
    },
    assertExecutionCurrent() {
      if (!current) throw new DOMException("Aborted", "AbortError");
    },
  });

  await assert.rejects(
    handler({
      kind: "closed",
      target: { chatId: 7, threadId: 42 },
      message: {},
    }),
    /Abort/u,
  );
  assert.equal(reconciled, 0);
});

test("Topic lifecycle sync marks known topics stale or active", async () => {
  const store = createTopicStore([
    { target: { chatId: 7, threadId: 42 }, status: "active" },
  ]);
  const events: Array<Record<string, unknown>> = [];
  const handler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: store,
    isBusEnabled: () => true,
    async callApi() {
      throw new Error("unexpected API call");
    },
    recordEvent(_category, _message, details) {
      events.push(details ?? {});
    },
  });

  await handler({
    kind: "closed",
    target: { chatId: 7, threadId: 42 },
    message: {},
  });
  assert.equal(store.records[0]?.status, "stale");
  assert.equal(store.persisted, true);
  assert.equal(events[0]?.phase, "topic-lifecycle");
  assert.equal(events[0]?.changed, true);

  store.persisted = false;
  await handler({
    kind: "reopened",
    target: { chatId: 7, threadId: 42 },
    message: {},
  });
  assert.equal(store.records[0]?.status, "active");
  assert.equal(store.persisted, true);
});

test("Topic lifecycle sync loads persisted bindings before deleting created topics", async () => {
  const calls: Array<{ method: string; body: unknown }> = [];
  let loaded = false;
  const store = {
    persisted: false,
    records: [] as Array<{
      profileKey: string;
      target: { chatId: number; threadId: number };
      status: "active";
      createdAtMs: number;
      updatedAtMs: number;
    }>,
    async load() {
      loaded = true;
      this.records = [
        {
          profileKey: "manual:follower",
          target: { chatId: 7, threadId: 42 },
          status: "active",
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
      ];
    },
    list() {
      return this.records;
    },
    listReservations() {
      return [];
    },
    listPendingProvisions() {
      return [];
    },
    markStaleByTarget() {
      return false;
    },
    markActiveByTarget() {
      return false;
    },
    removePendingProvision() {
      return false;
    },
    async persist() {
      this.persisted = true;
    },
  };
  const handler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: store,
    isBusEnabled: () => true,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
  });

  await handler({
    kind: "created",
    target: { chatId: 7, threadId: 42 },
    message: {},
  });

  assert.equal(loaded, true);
  assert.deepEqual(calls, []);
  assert.equal(store.persisted, false);
});

test("Topic lifecycle sync observes unknown created topics without deleting them", async () => {
  const store = createTopicStore();
  const calls: Array<{ method: string; body: unknown }> = [];
  const events: Array<Record<string, unknown>> = [];
  const handler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: store,
    isBusEnabled: () => true,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
    recordEvent(_category, _message, details) {
      events.push(details ?? {});
    },
  });

  await handler({
    kind: "created",
    target: { chatId: 7, threadId: 42 },
    message: {},
  });
  assert.deepEqual(calls, []);
  assert.equal(store.persisted, false);
  assert.equal(events[0]?.phase, "topic-lifecycle-unknown-created-observed");

  const classicCalls: Array<{ method: string; body: unknown }> = [];
  store.persisted = false;
  const classicHandler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: store,
    isBusEnabled: () => false,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      classicCalls.push({ method, body });
      return {} as TResponse;
    },
  });
  await classicHandler({
    kind: "created",
    target: { chatId: 7, threadId: 43 },
    message: {},
  });
  assert.deepEqual(classicCalls, []);
  assert.equal(store.persisted, false);
});

test("Topic lifecycle sync does not delete unknown created topics during provisioning", async () => {
  const store = createTopicStore();
  const calls: Array<{ method: string; body: unknown }> = [];
  const events: Array<Record<string, unknown>> = [];
  const handler = createTelegramTopicLifecycleSyncHandler({
    topicTargetStore: store,
    isBusEnabled: () => true,
    isTopicProvisioningActive: () => true,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
    recordEvent(_category, _message, details) {
      events.push(details ?? {});
    },
  });

  await handler({
    kind: "created",
    target: { chatId: 7, threadId: 44 },
    message: {},
  });

  assert.deepEqual(calls, []);
  assert.equal(store.persisted, false);
  assert.equal(events[0]?.phase, "topic-lifecycle-provisioning-skip");
});

for (const loss of ["none", "acquire", "gate", "release"] as const) {
  test(`Topic lifecycle preserves its original epoch across State and local waits (${loss})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-sync-wait-"));
    try {
      let epoch = 1, writes = 0;
      const { admission, attempts } = delayedWorkspaceAdmission(dir, phase => {
        if (phase === loss) epoch++;
      });
      const runtime = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => admission });
      const store = createTelegramTopicTargetStore({ path: join(dir, "targets.json") });
      const handler = createTelegramObservedTopicLifecycleSyncHandler({
        topicTargetStore: store, isBusEnabled: () => false, callApi: async () => { throw new Error("unexpected API"); },
        getCurrentLeaderEpoch: () => epoch, assertExecutionCurrent() {}, runWorkspaceOperation: runtime.run,
        getSyncState: createUnknownTelegramSyncState, setSyncState() { writes++; },
      });
      const pending = handler({ kind: "closed", target: { chatId: 7, threadId: 42 }, message: {} });
      if (loss === "gate") await runtime.runExclusive(async () => {
        const deadline = performance.now() + 1000;
        while (!admission.read().leases.length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
        assert.equal(admission.read().leases.length, 1);
        epoch++;
      });
      if (loss === "none") await pending;
      else await assert.rejects(pending, /ownership/u);
      assert.equal(writes, loss === "none" || loss === "release" ? 2 : 0);
      assert.equal(attempts(), loss === "acquire" ? 2 : 4);
      assert.deepEqual(admission.read().leases, []);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("Observed topic lifecycle stops before state or store mutation behind retained fences", async () => {
  for (const phase of ["fenced", "deletion-issued"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-lifecycle-admission-"));
    try {
      const store = createTelegramTopicTargetStore({
        path: join(dir, "telegram-targets.json"),
        getNowMs: () => 2000,
      });
      store.upsert({
        profileKey: "cwd:/repo",
        owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
        target: { chatId: 7, threadId: 42 },
        status: "active",
        createdAtMs: 1000,
        updatedAtMs: 1000,
        instanceId: "leader-a",
        slot: "A",
      });
      await store.persist();
      const admission = createTelegramWorkspaceAdmissionLedger({
        path: join(dir, "workspace-admission.json"),
        profileKey: "profile:lifecycle",
        owner: {
          processId: process.pid,
          processBirthId: `${process.pid}:lifecycle-admission-test`,
        },
        getProcessLiveness: () => "alive",
      });
      const acquired = admission.acquireRetirementFence({
        operationId: `lifecycle-fence:${phase}`,
        retirementIntentId: `lifecycle-intent:${phase}`,
        bindingKey: "lifecycle-binding",
        slot: "A",
        target: { chatId: 7, threadId: 42 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      });
      assert.equal(acquired.kind, "acquired");
      if (acquired.kind !== "acquired") continue;
      if (phase === "deletion-issued") {
        assert.equal(admission.issueDeletionPermit(acquired.fence).kind, "issued");
      }
      const operationRuntime = createTelegramWorkspaceOperationRuntime({
        getWorkspaceAdmission: () => admission,
      });
      let syncState = createUnknownTelegramSyncState();
      let syncWrites = 0;
      const handler = createTelegramObservedTopicLifecycleSyncHandler({
        topicTargetStore: store,
        isBusEnabled: () => true,
        callApi: async <TResponse>() => ({ ok: true }) as TResponse,
        getCurrentLeaderEpoch: () => 1,
        runWorkspaceOperation: operationRuntime.run,
        getSyncState: () => syncState,
        setSyncState(state) {
          syncWrites += 1;
          syncState = state;
        },
      });

      await assert.rejects(
        () => handler({
          kind: "closed",
          target: { chatId: 7, threadId: 42 },
          message: {},
        }),
        (error) => error instanceof TelegramWorkspaceAdmissionError &&
          error.code === "admission-blocked",
      );
      assert.equal(syncWrites, 0);
      assert.equal(store.list()[0]?.status, "active");
      assert.deepEqual(store.listSyncObservations(), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Preserved leader quit requires unchanged authority, completed suspension and profile admission", async () => {
  for (const race of ["none", "unowned", "running", "cleanup-enabled", "policy-unknown", "pending-cleanup", "early-profile", "session", "epoch", "profile", "resumed", "replacement", "fenced"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-preserved-leader-"));
    const path = join(dir, "state.json");
    let epoch: number | undefined = race === "unowned" ? undefined : 1;
    let profile = "default";
    let current = true;
    let suspended = false;
    let armed = false;
    let loads = 0;
    const ledger = race === "none" ? delayedWorkspaceAdmission(dir, () => {}).admission :
      createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"),
      profileKey: "default", owner: { processId: process.pid, processBirthId: `${process.pid}:leader-quit` },
      getProcessLiveness: () => "alive" });
    const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => ledger });
    const target = { chatId: 7, threadId: 42 };
    const record = { profileKey: "cwd:/repo", owner: { kind: "leader" as const, cwd: "/repo", instanceId: "leader" },
      instanceId: "leader", target, status: "active" as const, slot: "A", createdAtMs: 1, updatedAtMs: 1 };
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000,
      commitPersist(commit) {
        if (armed) {
          assert.ok(ledger.read().leases.some((lease) => lease.operationKind === "workspace.preserve-leader-quit"));
          if (race === "session") current = false;
          if (race === "epoch") epoch = 2;
          if (race === "profile") profile = "other";
          if (race === "resumed") suspended = false;
          if (race === "replacement") store.upsert({ ...record, instanceId: "replacement",
            owner: { ...record.owner, instanceId: "replacement" } });
        }
        commit();
        return true;
      },
    });
    const load = store.load;
    store.load = async () => { if (armed) loads++; await load(); };
    try {
      store.upsert(record);
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
        target, slot: "A", updatedAtMs: 1, journalBindingKeys: [], journalBindingsComplete: true });
      if (race === "pending-cleanup") store.upsertPendingCleanup({
        id: "pending", owner: "leader", instanceId: "leader", runtimeGeneration: "leader:1",
        target, requestedAtMs: 1,
      });
      await store.persist();
      const prepare = createTelegramPreservedLeaderQuitHandler({
        instanceId: "leader", topicTargetStore: store, getCurrentLeaderEpoch: () => epoch,
        getProfileName: () => profile, isPollingSuspended: () => suspended,
        resolveAutomaticThreadCleanupEnabled: () => race === "policy-unknown"
          ? undefined as unknown as boolean : race === "cleanup-enabled",
        runWorkspaceOperation: operations.run,
      });
      const preserve = prepare(() => current);
      assert.equal(typeof preserve, race === "unowned" ? "undefined" : "function");
      assert.equal(loads, 0, "preparation does not access Thread state outside admission");
      if (race === "early-profile") profile = "other";
      if (race === "fenced") assert.equal(ledger.acquireRetirementFence({
        operationId: "retirement", retirementIntentId: "intent", bindingKey: "other", slot: "B",
        target: { chatId: 7, threadId: 99 }, leaderEpoch: 1, retirementRequestedAtMs: 1,
      }).kind, "acquired");
      suspended = race !== "running";
      armed = true;
      if (race === "fenced" || race === "replacement") {
        await assert.rejects(preserve!, race === "fenced" ? /blocked by retirement/ : /not committed/);
      } else await preserve?.();
      const saved = createTelegramTopicTargetStore({ path });
      await saved.load();
      assert.equal(saved.list().length, race === "none" ? 0 : 1, race);
      assert.equal(saved.listWorkspaceBindings()[0]?.inactiveSinceMs, race === "none" ? 1000 : undefined, race);
      assert.deepEqual(saved.listSyncObservations(), []);
      assert.equal(saved.listWorkspaceBindings()[0]?.slot, "A");
      if (["unowned", "running", "cleanup-enabled", "policy-unknown", "early-profile", "fenced"].includes(race)) {
        assert.equal(loads, 0, race);
      }
      if (race === "pending-cleanup") assert.equal(saved.listPendingCleanups().length, 1);
      assert.deepEqual(ledger.read().leases, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Thread disconnect assembly distinguishes manual stop from restart suspension", async (t) => {
  const events: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "pt-disconnect-wait-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let generation = 1, follower = 1;
  let epoch: number | undefined = 1;
  let delayed = delayedWorkspaceAdmission(dir, () => {});
  const assembly = createTelegramThreadDisconnectAssembly({
    instanceId: "runtime:1",
    getCurrentThreadRecord: () => undefined,
    topicTargetStore: {
      list: () => [],
      markStaleByTarget: () => false,
      persist: async () => {},
      upsertPendingCleanup: () => {},
      removePendingCleanup: () => false,
    },
    callApi: async () => {
      throw new Error("Unexpected Telegram API call.");
    },
    getLeaderTarget: () => undefined,
    clearLeaderTarget: () => {},
    getSyncState: createUnknownTelegramSyncState,
    setSyncState: () => {},
    stopPolling: async () => {
      events.push("stop");
      return "stopped";
    },
    suspendPolling: async () => {
      events.push("suspend");
    },
    recordRuntimeEvent: () => {},
    getFollowerGeneration: () => follower,
    getCurrentLeaderEpoch: () => epoch,
    captureStopPolling() {
      const expected = generation;
      return { isCurrent: () => generation === expected, async stop() {
        assert.equal(generation, expected);
        generation++;
        events.push("captured-stop");
        return "stopped";
      } };
    },
    runWorkspaceOperation: createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => delayed.admission }).run,
  });

  assert.equal(await assembly.disconnect(), "stopped");
  assert.equal(delayed.attempts(), 4);
  delayed = delayedWorkspaceAdmission(dir, () => {});
  assert.equal(
    await assembly.cleanupForSessionRestart(),
    "Telegram bridge suspended for session restart.",
  );
  assert.equal(delayed.attempts(), 4);
  delayed = delayedWorkspaceAdmission(dir, () => { generation++; });
  await assert.rejects(assembly.cleanupForSessionRestart(), /superseded/);
  assert.equal(delayed.attempts(), 2);
  assert.deepEqual(delayed.admission.read().leases, []);
  delayed = delayedWorkspaceAdmission(dir, () => { follower++; });
  await assert.rejects(assembly.disconnect(), /superseded/);
  assert.equal(delayed.attempts(), 2);
  delayed = delayedWorkspaceAdmission(dir, () => { epoch = undefined; });
  assert.match(await assembly.disconnect(), /cleanup was not confirmed/);
  assert.equal(delayed.attempts(), 2);
  assert.deepEqual(events, ["captured-stop", "suspend", "captured-stop"]);
});

test("Thread disconnect and restart cleanup stop before mutation behind every retained fence phase", async () => {
  const cases = [
    { entrypoint: "disconnect" as const, operationKind: "workspace.disconnect-thread" },
    {
      entrypoint: "cleanupForSessionRestart" as const,
      operationKind: "workspace.cleanup-session-restart",
    },
  ];
  for (const phase of ["fenced", "deletion-issued"] as const) {
    for (const testCase of cases) {
      const dir = await mkdtemp(join(tmpdir(), "pi-telegram-disconnect-admission-"));
      try {
        const ledger = createTelegramWorkspaceAdmissionLedger({
          path: join(dir, "workspace-admission.json"),
          profileKey: "profile:test",
          owner: { processId: 101, processBirthId: "101:start:owner" },
          getNowMs: () => 1000,
          getProcessLiveness: () => "alive",
        });
        const acquired = ledger.acquireRetirementFence({
          operationId: `retirement:${phase}:${testCase.entrypoint}`,
          retirementIntentId: `intent:${phase}:${testCase.entrypoint}`,
          bindingKey: "binding-one",
          slot: "A",
          target: { chatId: 7, threadId: 42 },
          leaderEpoch: "epoch-one",
          retirementRequestedAtMs: 900,
        });
        assert.equal(acquired.kind, "acquired");
        if (acquired.kind !== "acquired") continue;
        if (phase === "deletion-issued") {
          assert.equal(
            ledger.issueDeletionPermit(acquired.fence).kind,
            "issued",
          );
        }
        const mutations: string[] = [];
        const operationKinds: string[] = [];
        const assembly = createTelegramThreadDisconnectAssembly({
          instanceId: "leader-runtime:1",
          getCurrentThreadRecord: () => {
            mutations.push("read-current-record");
            return {
              owner: { kind: "leader" },
              instanceId: "leader-runtime:1",
              target: { chatId: 7, threadId: 42 },
            };
          },
          topicTargetStore: {
            list: () => {
              mutations.push("list");
              return [];
            },
            markStaleByTarget: () => {
              mutations.push("mark-stale");
              return true;
            },
            upsertPendingCleanup: () => {
              mutations.push("upsert-cleanup");
            },
            removePendingCleanup: () => {
              mutations.push("remove-cleanup");
              return true;
            },
            persist: async () => {
              mutations.push("persist");
            },
          },
          callApi: async <TResponse>() => {
            mutations.push("api");
            return { ok: true } as TResponse;
          },
          getCurrentLeaderEpoch: () => 1,
          getLeaderTarget: () => ({ chatId: 7, threadId: 42 }),
          clearLeaderTarget: () => {
            mutations.push("clear-leader-target");
          },
          getSyncState: createUnknownTelegramSyncState,
          setSyncState: () => {
            mutations.push("set-sync-state");
          },
          stopPolling: async () => {
            mutations.push("stop-polling");
            return "stopped";
          },
          suspendPolling: async () => {
            mutations.push("suspend-polling");
          },
          recordRuntimeEvent: () => undefined,
          runWorkspaceOperation(input, operation) {
            operationKinds.push(input.operationKind);
            return runWithTelegramWorkspaceAdmissionsAsync({
              ledger,
              ...input,
              operation,
            });
          },
        });

        if (testCase.entrypoint === "disconnect") {
          // A blocked Workspace admission must never leave the local transport running.
          const message = await assembly.disconnect();
          assert.equal(message, "stopped. Thread cleanup was not confirmed. Check /telegram-status --debug.");
          assert.deepEqual(mutations, ["stop-polling"]);
        } else {
          await assert.rejects(
            () => assembly[testCase.entrypoint](),
            (error) => error instanceof TelegramWorkspaceAdmissionError &&
              error.code === "admission-blocked",
          );
          assert.deepEqual(mutations, []);
        }
        assert.deepEqual(operationKinds, [testCase.operationKind]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
});

test("Manual disconnect stops the transport when Workspace admission reports corruption", async () => {
  const events: string[] = [];
  const assembly = createTelegramThreadDisconnectAssembly({
    instanceId: "leader-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "leader" },
      instanceId: "leader-runtime:1",
      target: { chatId: 7, threadId: 42 },
    }),
    topicTargetStore: {
      list: () => [],
      markStaleByTarget: () => false,
      persist: async () => {},
      upsertPendingCleanup: () => {},
      removePendingCleanup: () => false,
    },
    callApi: async <TResponse>() => ({ ok: true }) as TResponse,
    getCurrentLeaderEpoch: () => 1,
    getLeaderTarget: () => undefined,
    clearLeaderTarget: () => {
      events.push("clear-leader-target");
    },
    getSyncState: createUnknownTelegramSyncState,
    setSyncState: () => {
      events.push("set-sync-state");
    },
    stopPolling: async () => {
      events.push("stop-polling");
      return "Telegram bridge disconnected.";
    },
    suspendPolling: async () => {
      events.push("suspend-polling");
    },
    recordRuntimeEvent: (category, error, details) => {
      const message = error instanceof Error ? error.message : String(error);
      events.push(`event:${category}:${message}:${details?.phase}`);
    },
    runWorkspaceOperation() {
      // Mirrors a malformed or unreadable Workspace admission state file.
      throw new Error("Telegram Workspace admission state is malformed.");
    },
  });

  assert.equal(
    await assembly.disconnect(),
    "Telegram bridge disconnected. Thread cleanup was not confirmed. Check /telegram-status --debug.",
  );
  assert.deepEqual(events, [
    "event:connection:Telegram Workspace admission state is malformed.:disconnect-cleanup",
    "stop-polling",
  ]);
});

test("Manual disconnect fences cleanup and fallback stop across connection replacement", async () => {
  // Forum chat id: its close step before delete is the race window this test injects into.
  for (const replaceAt of ["admission", "intent-persist", "api-reply"] as const) {
    let generation = 1;
    let captures = 0;
    let stops = 0;
    let reads = 0;
    const apiCalls: string[] = [];
    const mutations: string[] = [];
    const assembly = createTelegramThreadDisconnectAssembly({
      instanceId: "leader-runtime:1",
      captureStopPolling() {
        captures++;
        const expected = generation;
        return {
          isCurrent: () => generation === expected,
          async stop() {
            if (generation !== expected) throw new Error("Telegram disconnect was superseded by a new connection.");
            stops++;
            return "stopped";
          },
        };
      },
      getCurrentThreadRecord() {
        reads++;
        return { owner: { kind: "leader" }, instanceId: "leader-runtime:1", target: { chatId: -1007, threadId: 42 } };
      },
      topicTargetStore: {
        list: () => [],
        upsertPendingCleanup: () => { mutations.push("intent"); },
        persist: async () => { if (replaceAt === "intent-persist") generation++; },
        markStaleByTarget: () => { mutations.push("mark-stale"); return false; },
        removePendingCleanup: () => { mutations.push("remove-intent"); return false; },
      },
      async callApi<TResponse>(method: string) {
        apiCalls.push(method);
        if (replaceAt === "api-reply") generation++;
        return { ok: true } as TResponse;
      },
      getCurrentLeaderEpoch: () => 1,
      getLeaderTarget: () => ({ chatId: -1007, threadId: 42 }),
      clearLeaderTarget: () => { mutations.push("clear-target"); },
      getSyncState: createUnknownTelegramSyncState,
      setSyncState: () => { mutations.push("sync"); },
      stopPolling: async () => { assert.fail("Uncaptured stop must not touch the replacement"); },
      suspendPolling: async () => {},
      recordRuntimeEvent: () => {},
      async runWorkspaceOperation(_input, operation) {
        if (replaceAt === "admission") generation++;
        return operation();
      },
    });
    await assert.rejects(assembly.disconnect(), /superseded by a new connection/);
    assert.equal(captures, 1);
    assert.equal(stops, 0);
    assert.deepEqual(apiCalls, replaceAt === "api-reply" ? ["closeForumTopic"] : []);
    assert.deepEqual(mutations, replaceAt === "admission" ? [] : ["intent"]);
    assert.equal(reads, replaceAt === "admission" ? 0 : 1);
  }
});

test("Manual disconnect does not retry failed stop or claim uncertain cleanup was skipped", async () => {
  for (const failureAt of ["admission", "follower-reply", "stop"] as const) {
    let stops = 0;
    const apiCalls: string[] = [];
    const diagnostics: string[] = [];
    const assembly = createTelegramThreadDisconnectAssembly({
      instanceId: "leader-runtime:1",
      getCurrentThreadRecord: () => failureAt === "stop" ? undefined : {
        owner: { kind: failureAt === "follower-reply" ? "manual-follower" : "leader" },
        instanceId: "leader-runtime:1", target: { chatId: 7, threadId: 42 },
      },
      async disconnectFollowerThread() {
        apiCalls.push("follower.disconnect");
        throw new Error("Follower deletion reply unknown: private details");
      },
      topicTargetStore: {
        list: () => [],
        upsertPendingCleanup: () => {},
        persist: async () => {},
        markStaleByTarget: () => false,
        removePendingCleanup: () => false,
      },
      async callApi<TResponse>(method: string) {
        apiCalls.push(method);
        return { ok: true } as TResponse;
      },
      getCurrentLeaderEpoch: () => failureAt === "follower-reply" ? undefined : 1,
      getLeaderTarget: () => undefined,
      clearLeaderTarget: () => {},
      getSyncState: createUnknownTelegramSyncState,
      setSyncState: () => {},
      async stopPolling() {
        stops++;
        if (failureAt === "stop") throw new Error("Release reply unknown");
        return "Telegram bridge disconnected.";
      },
      suspendPolling: async () => {},
      recordRuntimeEvent: (_category, _error, details) => { diagnostics.push(String(details?.phase)); },
      async runWorkspaceOperation(_input, operation) {
        if (failureAt === "admission") throw new Error("Admission unavailable: private details");
        return operation();
      },
    });
    if (failureAt === "stop") {
      await assert.rejects(assembly.disconnect(), /Release reply unknown/);
    } else {
      assert.equal(await assembly.disconnect(),
        "Telegram bridge disconnected. Thread cleanup was not confirmed. Check /telegram-status --debug.");
      assert.ok(diagnostics.includes("disconnect-cleanup"));
    }
    assert.equal(stops, 1, "An uncertain stop outcome cannot authorize another teardown");
    if (failureAt === "stop") assert.deepEqual(diagnostics, ["disconnect-stop"]);
    assert.deepEqual(apiCalls, failureAt === "follower-reply" ? ["follower.disconnect"] : []);
  }
});

test("Manual follower disconnect delegates thread deletion to its live leader", async () => {
  const calls: unknown[] = [];
  let followerDisconnects = 0;
  let persisted = 0;
  let syncState = createUnknownTelegramSyncState();
  const disconnect = createTelegramManualThreadDisconnectHandler({
    instanceId: "follower-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "manual-follower" },
      instanceId: "follower-runtime:1",
      target: { chatId: 7, threadId: 42 },
    }),
    topicTargetStore: {
      list: () => [],
      markStaleByTarget: () => false,
      upsertPendingCleanup: () => undefined,
      removePendingCleanup: () => false,
      persist: async () => {
        persisted += 1;
      },
    },
    callApi: async <TResponse>(method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getLeaderTarget: () => undefined,
    clearLeaderTarget: () => undefined,
    disconnectFollowerThread: async () => {
      followerDisconnects += 1;
      return true;
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    stopPolling: async () => "stopped",
    recordRuntimeEvent: () => undefined,
    runWorkspaceOperation,
    getNowMs: () => 2000,
  });

  assert.equal(await disconnect(), "stopped");
  assert.deepEqual(calls, []);
  assert.equal(followerDisconnects, 1);
  assert.equal(persisted, 0);
});

test("Manual follower disconnect without a live leader stops locally and keeps the Thread", async () => {
  const calls: unknown[] = [];
  let stops = 0;
  let syncState = createUnknownTelegramSyncState();
  const disconnect = createTelegramManualThreadDisconnectHandler({
    instanceId: "follower-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "manual-follower" },
      instanceId: "follower-runtime:1",
      target: { chatId: 7, threadId: 42 },
    }),
    topicTargetStore: {
      list: () => [],
      markStaleByTarget: () => false,
      upsertPendingCleanup: () => undefined,
      removePendingCleanup: () => false,
      persist: async () => undefined,
    },
    callApi: async <TResponse>(method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return { ok: true } as TResponse;
    },
    getLeaderTarget: () => undefined,
    clearLeaderTarget: () => undefined,
    disconnectFollowerThread: async () => false,
    getSyncState: () => syncState,
    setSyncState: (state) => {
      syncState = state;
    },
    stopPolling: async () => {
      stops += 1;
      return "stopped";
    },
    recordRuntimeEvent: () => undefined,
    runWorkspaceOperation,
    getNowMs: () => 2000,
  });

  assert.equal(await disconnect(), "Telegram bridge disconnected. Thread kept: no live leader could delete it.");
  assert.equal(stops, 1, "The operator can always stop a follower whose leader is gone or in classic mode");
  assert.deepEqual(calls, [], "No direct Bot API deletion is attempted");
});

test("Confirmed leader disconnect and restart cleanup preserve pressure-reclaimable slots across restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-leader-cleanup-rotation-"));
  const path = join(dir, "state.json");
  let nowMs = 1000;
  try {
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "admission.json"), profileKey: "default",
      owner: { processId: process.pid, processBirthId: `${process.pid}:cleanup-fixture` },
      getProcessLiveness: () => "alive",
    });
    const operations = createTelegramWorkspaceOperationRuntime({ getWorkspaceAdmission: () => admission });
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs,
      getExternalReservedSlots: admission.listReservedSlots });
    let syncState = createUnknownTelegramSyncState();
    let deletions = 0;
    for (let index = 0; index < 26; index++) {
      const cwd = `/repo/${index}`;
      const instanceId = `leader-${index}`;
      const slot = String.fromCharCode(65 + index);
      const target = { chatId: -1007, threadId: 40 + index };
      store.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity(cwd, 0, `session-${index}`)!,
        target, slot, updatedAtMs: 1, journalBindingKeys: [], journalBindingsComplete: true,
      });
      const record = { profileKey: `cwd:${cwd}`, owner: { kind: "leader" as const, cwd, instanceId },
        instanceId, target, slot, status: "active" as const, createdAtMs: 1, updatedAtMs: 1 };
      store.upsert(record);
      await store.persist();
      const cleanup = createTelegramThreadDisconnectAssembly({
        instanceId, getCurrentThreadRecord: () => record, topicTargetStore: store,
        async callApi<TResponse>(method: string) {
          if (method === "deleteForumTopic") deletions++;
          return true as TResponse;
        },
        getCurrentLeaderEpoch: () => 1, getLeaderTarget: () => target, clearLeaderTarget() {},
        getSyncState: () => syncState, setSyncState(state) { syncState = state; },
        async stopPolling() { return "stopped"; }, async suspendPolling() {}, recordRuntimeEvent() {},
        runWorkspaceOperation: operations.run, getNowMs: () => nowMs,
      });
      if (index % 2) await cleanup.cleanupForSessionRestart();
      else await cleanup.disconnect();
      assert.equal(store.getWorkspaceBinding(cwd, "a", `session-${index}`)?.inactiveSinceMs, nowMs);
      nowMs++;
    }
    const restored = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs,
      getExternalReservedSlots: admission.listReservedSlots });
    await restored.load();
    assert.equal(deletions, 26);
    assert.equal(restored.list().length, 0);
    assert.equal(restored.listWorkspaceBindings().length, 26);
    const clear = () => ({ liveOwner: "clear" as const, acceptedWork: "clear" as const,
      deliveryAuthority: "clear" as const });
    assert.ok(restored.captureWorkspaceSlotOccupancy(clear).bindings.every(binding => binding.protection === "eligible"));
    const rotation = createTelegramWorkspaceSlotRotation({
      store: restored, getAdmission: () => admission, getLeaderEpoch: () => 2,
      runExclusive: operations.runExclusive, getExternalProtection: clear, recordEvent() {},
      async deleteThread(authorize) {
        assert.deepEqual(authorize(), { chatId: -1007, threadId: 40 });
        throw Object.assign(new Error("Bad Request: message thread not found"), { status: 400 });
      },
    });
    const slot = await rotation(() => operations.run({ operationId: "fresh-leader",
      operationKind: "workspace.provision-leader", scopes: [{ kind: "profile" }] }, async () => {
      const claim = restored.claimWorkspaceIdentity("/fresh", "new-leader", undefined, { sessionId: "new-session" });
      if (!claim) throw new TelegramWorkspaceSlotUnavailableError();
      return claim.slot;
    }));
    assert.equal(slot, "A");
    assert.equal(restored.listWorkspaceBindings().length, 25);
    assert.equal(admission.read().fence, undefined);
    assert.deepEqual(admission.read().leases, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Manual leader disconnect releases transport after cleanup loses epoch", async () => {
  // Forum chat id: its close step before delete is the race window this test injects into.
  const trace: string[] = [];
  let currentEpoch: number | undefined = 1;
  let syncState = createUnknownTelegramSyncState();
  const disconnect = createTelegramManualThreadDisconnectHandler({
    instanceId: "leader-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "leader" },
      instanceId: "leader-runtime:1",
      target: { chatId: -1007, threadId: 42 },
    }),
    topicTargetStore: {
      markStaleByTarget: () => {
        trace.push("mark-stale");
        return true;
      },
      upsertPendingCleanup: () => {
        trace.push("upsert-intent");
      },
      removePendingCleanup: () => {
        trace.push("remove-intent");
        return true;
      },
      persist: async () => {
        trace.push("persist");
      },
      list: () => [],
    },
    callApi: async <TResponse>(method: string) => {
      trace.push(method);
      currentEpoch = undefined;
      return { ok: true } as TResponse;
    },
    getCurrentLeaderEpoch: () => currentEpoch,
    getLeaderTarget: () => {
      trace.push("get-leader-target");
      return { chatId: -1007, threadId: 42 };
    },
    clearLeaderTarget: () => {
      trace.push("clear-leader-target");
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      trace.push("set-sync-state");
      syncState = state;
    },
    stopPolling: async () => {
      trace.push("stop-polling");
      return "stopped";
    },
    recordRuntimeEvent: () => undefined,
    runWorkspaceOperation,
  });

  assert.equal(
    await disconnect(),
    "stopped Telegram thread cleanup remains pending for the next leader.",
  );
  assert.deepEqual(trace, [
    "upsert-intent",
    "persist",
    "closeForumTopic",
    "get-leader-target",
    "clear-leader-target",
    "set-sync-state",
    "stop-polling",
  ]);
});

test("Promoted leader deletes its inherited follower thread under owned epoch", async () => {
  const trace: string[] = [];
  let currentEpoch: number | undefined = 1;
  let syncState = createUnknownTelegramSyncState();
  const disconnect = createTelegramManualThreadDisconnectHandler({
    instanceId: "leader-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "manual-follower" },
      instanceId: "leader-runtime:1",
      target: { chatId: 7, threadId: 42 },
    }),
    topicTargetStore: {
      markStaleByTarget: () => {
        trace.push("mark-stale");
        return true;
      },
      upsertPendingCleanup: () => {
        trace.push("upsert-intent");
      },
      removePendingCleanup: () => {
        trace.push("remove-intent");
        return true;
      },
      persist: async () => {
        trace.push("persist");
      },
      list: () => [],
    },
    callApi: async <TResponse>(method: string) => {
      trace.push(method);
      return { ok: true } as TResponse;
    },
    getCurrentLeaderEpoch: () => currentEpoch,
    getLeaderTarget: () => {
      trace.push("get-leader-target");
      return { chatId: 7, threadId: 42 };
    },
    clearLeaderTarget: () => {
      trace.push("clear-leader-target");
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      trace.push("set-sync-state");
      syncState = state;
    },
    stopPolling: async () => {
      trace.push("stop-polling");
      return "stopped";
    },
    recordRuntimeEvent: () => undefined,
    runWorkspaceOperation,
  });

  assert.equal(await disconnect(), "stopped");
  assert.deepEqual(trace, [
    "upsert-intent",
    "persist",
    "deleteForumTopic",
    "mark-stale",
    "remove-intent",
    "persist",
    "get-leader-target",
    "clear-leader-target",
    "set-sync-state",
    "stop-polling",
  ]);
});

test("Promoted leader disconnect releases leadership when deletion is unconfirmed", async () => {
  const trace: string[] = [];
  let syncState = createUnknownTelegramSyncState();
  const disconnect = createTelegramManualThreadDisconnectHandler({
    instanceId: "leader-runtime:1",
    getCurrentThreadRecord: () => ({
      owner: { kind: "manual-follower" },
      instanceId: "leader-runtime:1",
      target: { chatId: 7, threadId: 42 },
    }),
    topicTargetStore: {
      markStaleByTarget: () => {
        trace.push("mark-stale");
        return true;
      },
      upsertPendingCleanup: () => {
        trace.push("upsert-intent");
      },
      removePendingCleanup: () => {
        trace.push("remove-intent");
        return true;
      },
      persist: async () => {
        trace.push("persist");
      },
      list: () => [],
    },
    callApi: async <TResponse>(method: string) => {
      trace.push(method);
      if (method === "deleteForumTopic") {
        throw new Error("temporary Bot API failure");
      }
      return { ok: true } as TResponse;
    },
    getCurrentLeaderEpoch: () => 1,
    getLeaderTarget: () => ({ chatId: 7, threadId: 42 }),
    clearLeaderTarget: () => {
      trace.push("clear-leader-target");
    },
    getSyncState: () => syncState,
    setSyncState: (state) => {
      trace.push("set-sync-state");
      syncState = state;
    },
    stopPolling: async () => {
      trace.push("stop-polling");
      return "stopped";
    },
    recordRuntimeEvent: () => undefined,
    runWorkspaceOperation,
  });

  assert.equal(
    await disconnect(),
    "stopped Telegram thread cleanup remains pending for the next leader.",
  );
  assert.deepEqual(trace, [
    "upsert-intent",
    "persist",
    "deleteForumTopic",
    "clear-leader-target",
    "set-sync-state",
    "stop-polling",
  ]);
});
