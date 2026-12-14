/**
 * Regression tests for Telegram thread lifecycle reconciliation planning
 * Covers pure proof-before-delete decisions before runtime side effects are wired
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applyThreadReconciliationPlan,
  createThreadReconciliationRuntime,
  isTelegramTopicDeletionConfirmed,
  issueLiveRebindThreadCleanup,
  prepareLiveRebindThreadCleanup,
  planThreadReconciliation,
  type ThreadReconciliationAction,
} from "../lib/thread-reconciler.ts";
import {
  createTelegramCleanupTargetProtection,
  createTelegramTopicTargetStore,
  createTelegramWorkspaceBindingIdentity,
} from "../lib/threads.ts";
import type {
  TelegramThreadReservation,
  TelegramTopicSyncObservation,
  TelegramTopicTargetRecord,
} from "../lib/threads.ts";

test("Topic deletion evidence separates confirmed forum deletion from private-chat unreachability", () => {
  const missing = new Error("Bad Request: message thread not found");
  assert.equal(isTelegramTopicDeletionConfirmed({ chatId: -100100 }, missing), true);
  assert.equal(isTelegramTopicDeletionConfirmed({ chatId: 7 }, missing), false);
  assert.equal(isTelegramTopicDeletionConfirmed({ chatId: 7 }, new Error("Bad Request: TOPIC_ID_INVALID")), false);
  assert.equal(isTelegramTopicDeletionConfirmed({ chatId: -100100 }, new Error("Bad Request: topic closed")), false);
  assert.equal(isTelegramTopicDeletionConfirmed({ chatId: -100100 }, new Error("transport failed")), false);
});

for (const fault of ["clear", "busy", "queued", "delivery", "unknown", "missing-work", "malformed-work", "protected", "missing-protection", "same-target", "foreign-chat", "invalid-target", "missing-operation", "missing-epoch"] as const) {
  test(`Live cleanup preparation is body-free evidence, never a destructive plan (${fault})`, () => {
    const input = { operationId: "live", oldTarget: { chatId: 7, threadId: 10 }, recipientTarget: { chatId: 7, threadId: 42 }, leaderEpoch: "epoch",
      targetProtected: false, work: { sessionBusy: false, targetWork: false, deliveryPending: false, unknown: false } as { sessionBusy: boolean; targetWork: boolean; deliveryPending: boolean; unknown: boolean } | undefined };
    if (fault === "busy") input.work!.sessionBusy = true;
    if (fault === "queued") input.work!.targetWork = true;
    if (fault === "delivery") input.work!.deliveryPending = true;
    if (fault === "unknown") input.work!.unknown = true;
    if (fault === "missing-work") input.work = undefined;
    if (fault === "malformed-work") input.work!.unknown = undefined!;
    if (fault === "protected") input.targetProtected = true;
    if (fault === "missing-protection") input.targetProtected = undefined!;
    if (fault === "same-target") input.recipientTarget.threadId = 10;
    if (fault === "foreign-chat") input.recipientTarget.chatId = 8;
    if (fault === "invalid-target") input.oldTarget.threadId = NaN;
    if (fault === "missing-operation") input.operationId = "";
    if (fault === "missing-epoch") input.leaderEpoch = "";
    const before = structuredClone(input), prepared = prepareLiveRebindThreadCleanup(input);
    assert.deepEqual(input, before);
    assert.equal(!!prepared, fault === "clear");
    if (prepared) {
      assert.deepEqual(prepared, { status: "prepared", operationId: "live", target: { chatId: 7, threadId: 10 }, recipientTarget: { chatId: 7, threadId: 42 }, leaderEpoch: "epoch" });
      input.oldTarget.threadId = 99; input.recipientTarget.threadId = 77;
      assert.equal(prepared.target.threadId, 10); assert.equal(prepared.recipientTarget.threadId, 42);
      assert.equal("actions" in prepared, false); assert.equal("kind" in prepared, false);
    }
  });
}

test("Restore cleanup cancels target reuse before close, between close/delete, and on retry", async () => {
  for (const reuseAt of [0, 1, 2]) {
    let protectedTarget = reuseAt === 0;
    const calls: string[] = [];
    const plan = { actions: [{ kind: "close-delete-previous-leader-topic" as const, target: { chatId: 100, threadId: 42 }, reason: "previous-leader" as const, leaderEpoch: 1 }] };
    const ports = {
      getCurrentLeaderEpoch: () => 1,
      isCleanupTargetProtected: () => protectedTarget,
      callApi: async <T>(method: string): Promise<T> => {
        calls.push(method);
        if (reuseAt === 1) protectedTarget = true;
        if (reuseAt === 2 && method === "deleteForumTopic") throw new Error("transient");
        return true as T;
      },
    };
    const first = await applyThreadReconciliationPlan(plan, ports);
    if (reuseAt === 2) {
      assert.equal(first.incompleteActions?.length, 1);
      protectedTarget = true;
      const retry = await applyThreadReconciliationPlan(plan, ports);
      assert.equal(retry.incompleteActions?.length ?? 0, 0);
    } else assert.equal(first.incompleteActions?.length ?? 0, 0);
    assert.deepEqual(calls, reuseAt === 0 ? [] : reuseAt === 1 ? ["closeForumTopic"] : ["closeForumTopic", "deleteForumTopic"]);
  }
});

for (const chatId of [-100100, 100]) {
test(`Every destructive cleanup origin preserves a target acquired before or during cleanup (${chatId > 0 ? "private chat" : "forum"})`, async () => {
  const target = { chatId, threadId: 42 };
  const actions: ThreadReconciliationAction[] = [
    { kind: "close-stale-replaced-topic", reason: "replaced-instance-binding", target },
    { kind: "close-delete-unbound-topic", reason: "unbound-user-message", target, observedAtMs: 1 },
    { kind: "close-delete-reserved-topic", reason: "startup-reservation", target, observedAtMs: 1 },
    { kind: "close-delete-replaced-follower-topic", reason: "replaced-follower", target },
    { kind: "close-delete-previous-leader-topic", reason: "previous-leader", target },
    { kind: "close-delete-graceful-shutdown-topic", reason: "graceful-shutdown", target, instanceId: "old", runtimeGeneration: "old-generation", cleanupIntentId: "intent" },
    { kind: "close-delete-expired-pending-provision-topic", reason: "expired-pending-provision", target, pendingProvisionId: "provision" },
  ];
  for (const action of actions) {
    for (const acquireBefore of [true, false]) {
      const replacement: TelegramTopicTargetRecord = { profileKey: "live", target, instanceId: "new", status: "active", createdAtMs: 2, updatedAtMs: 2 };
      let records: TelegramTopicTargetRecord[] = [];
      const isCleanupTargetProtected = createTelegramCleanupTargetProtection({ list: () => records });
      if (acquireBefore) records = [replacement];
      const calls: string[] = [];
      await applyThreadReconciliationPlan({ actions: [action] }, {
        isCleanupTargetProtected,
        callApi: async <T>(method: string) => {
          calls.push(method);
          records = [replacement];
          return true as T;
        },
        markStaleByTarget: () => assert.fail("must not invalidate a replacement binding"),
      });
      // A private-chat graceful cleanup has no close step, so its first call is the delete itself.
      const firstCall = chatId > 0 && action.kind === "close-delete-graceful-shutdown-topic"
        ? "deleteForumTopic" : "closeForumTopic";
      assert.deepEqual(calls, acquireBefore ? [] : [firstCall], action.kind);
      assert.equal(records[0], replacement);
    }
  }
});
}

test("Cleanup ownership survives equivalent record reconstruction but rejects changed binding identity", () => {
  const target = { chatId: 100, threadId: 42 };
  const original: TelegramTopicTargetRecord = { profileKey: "leader", instanceId: "owner", target, status: "active", createdAtMs: 1, updatedAtMs: 1, lastError: undefined };
  let records = [original];
  const intent = { id: "cleanup", owner: "leader" as const, instanceId: "owner", runtimeGeneration: "generation", target, requestedAtMs: 2 };
  const guard = createTelegramCleanupTargetProtection({ list: () => records, listPendingCleanups: () => [intent] }, original);
  const action: ThreadReconciliationAction = { kind: "close-delete-graceful-shutdown-topic", reason: "graceful-shutdown", target, cleanupIntentId: intent.id, instanceId: intent.instanceId, runtimeGeneration: intent.runtimeGeneration };
  records = [JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(original).reverse()))) as TelegramTopicTargetRecord];
  assert.equal(guard(target, action), false, "key order is not a binding replacement");
  records = [{ ...records[0]!, instanceId: "replacement" }];
  assert.equal(guard(target, action), true, "a replacement remains protected");
});

const nowMs = 10_000;

function record(
  threadId: number,
  status: TelegramTopicTargetRecord["status"] = "active",
): TelegramTopicTargetRecord {
  return {
    profileKey: `profile:${threadId}`,
    target: { chatId: 7, threadId },
    status,
    createdAtMs: nowMs - 1_000,
    updatedAtMs: nowMs - 1_000,
    instanceId: `inst:${threadId}`,
    slot: "A",
  };
}

function reservation(threadId: number): TelegramThreadReservation {
  return {
    target: { chatId: 7, threadId },
    slot: "B",
    reason: "test",
    createdAtMs: nowMs - 1_000,
    updatedAtMs: nowMs - 1_000,
    expiresAtMs: nowMs + 60_000,
  };
}

function observation(
  threadId: number,
  syncStatus: TelegramTopicSyncObservation["syncStatus"],
  observedAtMs = nowMs,
): TelegramTopicSyncObservation {
  return {
    target: { chatId: 7, threadId },
    syncStatus,
    observedAtMs,
  };
}

test("Thread reconciler treats unknown created topics as observations, not cleanup proof", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [],
    observations: [observation(42, "open")],
  });

  assert.deepEqual(plan.actions, []);
});

test("Thread reconciler marks current bindings active or stale from lifecycle observations", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [record(10), record(11)],
    observations: [observation(10, "open"), observation(11, "closed")],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "mark-topic-active",
      target: { chatId: 7, threadId: 10 },
      reason: "observed-open",
    },
    {
      kind: "mark-topic-stale",
      target: { chatId: 7, threadId: 11 },
      syncStatus: "closed",
      reason: "observed-closed",
    },
  ]);
});

test("Thread reconciler requires unbound user-message proof before destructive cleanup", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [],
    unboundMessages: [
      {
        target: { chatId: 7, threadId: 77 },
        observedAtMs: nowMs,
        messageId: 100,
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-delete-unbound-topic",
      target: { chatId: 7, threadId: 77 },
      observedAtMs: nowMs,
      messageId: 100,
      reason: "unbound-user-message",
    },
  ]);
});

test("Thread reconciler protects current, reserved, pending, and freshly-created targets from cleanup", () => {
  const plan = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 3,
    records: [record(20)],
    reservations: [reservation(21)],
    pendingProvisions: [
      {
        id: "pending-22",
        owner: "manual-follower",
        instanceId: "inst-22",
        target: { chatId: 7, threadId: 22 },
        startedAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 30_000,
        leaderEpoch: 3,
      },
    ],
    observations: [observation(23, "open", nowMs - 5_000)],
    unboundMessages: [20, 21, 22, 23].map((threadId) => ({
      target: { chatId: 7, threadId },
      observedAtMs: nowMs,
    })),
  });

  assert.deepEqual(plan.actions, []);
});

test("Thread reconciler runtime records state transitions and schedules snapshots", () => {
  const events: unknown[] = [];
  let snapshots = 0;
  const runtime = createThreadReconciliationRuntime({
    recordRuntimeEvent: (_category, _message, details) => events.push(details),
    scheduleSnapshotPersist: () => {
      snapshots += 1;
    },
  });

  runtime.recordPlan({
    actions: [],
    state: {
      phase: "stable",
      event: "settled",
      atMs: nowMs,
      pendingProvisionCount: 0,
      syncActionCount: 0,
      cleanupActionCount: 0,
    },
  });
  assert.equal(runtime.getState()?.phase, "stable");
  assert.equal(snapshots, 1);

  runtime.plan({
    nowMs,
    records: [],
    pendingProvisions: [
      {
        id: "pending-1",
        owner: "leader",
        instanceId: "leader",
        startedAtMs: nowMs,
      },
    ],
  });
  assert.equal(runtime.getState()?.phase, "provisioning");
  assert.equal(snapshots, 2);
  assert.deepEqual(events.at(-1), {
    phase: "thread-reconciliation-transition",
    from: "stable",
    to: "provisioning",
    event: "pending-provision",
  });
});

test("Thread reconciler exposes explicit reconciliation state transitions", () => {
  const provisioning = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 11,
    records: [],
    pendingProvisions: [
      {
        id: "pending-live",
        owner: "leader",
        instanceId: "leader-a",
        startedAtMs: nowMs - 100,
        expiresAtMs: nowMs + 60_000,
        leaderEpoch: 11,
      },
    ],
  });

  assert.deepEqual(provisioning.state, {
    phase: "provisioning",
    event: "pending-provision",
    atMs: nowMs,
    leaderEpoch: 11,
    pendingProvisionCount: 1,
    syncActionCount: 0,
    cleanupActionCount: 0,
  });

  const cleanup = planThreadReconciliation({
    nowMs: nowMs + 70_000,
    currentLeaderEpoch: 11,
    previousState: provisioning.state,
    records: [],
    pendingProvisions: [
      {
        id: "pending-live",
        owner: "leader",
        instanceId: "leader-a",
        target: { chatId: 7, threadId: 55 },
        startedAtMs: nowMs - 100,
        expiresAtMs: nowMs + 60_000,
        leaderEpoch: 11,
      },
    ],
  });

  assert.equal(cleanup.state?.phase, "cleanup-required");
  assert.deepEqual(cleanup.transition, {
    from: "provisioning",
    to: "cleanup-required",
    event: "cleanup-required",
    atMs: nowMs + 70_000,
  });
});

test("Thread reconciler plans replaced binding cleanup for same-instance old targets", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [
      { ...record(60), instanceId: "inst-a" },
      { ...record(61), instanceId: "inst-a" },
      { ...record(62), instanceId: "inst-b" },
    ],
    replacedBindings: [
      {
        instanceId: "inst-a",
        replacementTarget: { chatId: 7, threadId: 61 },
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-stale-replaced-topic",
      target: { chatId: 7, threadId: 60 },
      reason: "replaced-instance-binding",
      instanceId: "inst-a",
    },
  ]);
});

test("Thread reconciler plans previous leader cleanup from owner/profile evidence", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [
      {
        ...record(70),
        instanceId: "old-leader",
        ownerKind: "leader",
        profileKey: "cwd:/repo",
      },
      {
        ...record(71),
        instanceId: "legacy-leader",
        profileKey: "leader:old",
      },
      {
        ...record(72),
        instanceId: "follower",
        ownerKind: "manual-follower",
        profileKey: "manual:follower",
      },
      {
        ...record(73),
        instanceId: "current-leader",
        ownerKind: "leader",
        profileKey: "cwd:/repo",
      },
    ],
    previousLeaderCleanup: { currentInstanceId: "current-leader" },
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-delete-previous-leader-topic",
      target: { chatId: 7, threadId: 70 },
      reason: "previous-leader",
      instanceId: "current-leader",
    },
    {
      kind: "close-delete-previous-leader-topic",
      target: { chatId: 7, threadId: 71 },
      reason: "previous-leader",
      instanceId: "current-leader",
    },
  ]);
});

test("Thread reconciler plans proactive reservation cleanup", () => {
  const cleanup = planThreadReconciliation({
    nowMs,
    records: [],
    reservations: [reservation(86)],
    proactiveReservationCleanup: true,
  });
  assert.deepEqual(cleanup.actions, [
    {
      kind: "close-delete-reserved-topic",
      target: { chatId: 7, threadId: 86 },
      observedAtMs: nowMs,
      reason: "startup-reservation",
    },
  ]);
});

test("Thread reconciler plans reserved topic cleanup only with reservation proof", () => {
  const plan = planThreadReconciliation({
    nowMs,
    records: [],
    reservations: [reservation(88)],
    reservedMessages: [
      {
        target: { chatId: 7, threadId: 88 },
        observedAtMs: nowMs,
        messageId: 120,
      },
      {
        target: { chatId: 7, threadId: 89 },
        observedAtMs: nowMs,
        messageId: 121,
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-delete-reserved-topic",
      target: { chatId: 7, threadId: 88 },
      observedAtMs: nowMs,
      messageId: 120,
      reason: "reserved-user-message",
    },
  ]);
});

test("Thread reconciler plans expired targeted pending provision cleanup", () => {
  const plan = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 7,
    records: [record(94)],
    pendingProvisions: [
      {
        id: "pending-expired",
        owner: "leader",
        instanceId: "leader-a",
        target: { chatId: 7, threadId: 93 },
        startedAtMs: nowMs - 60_000,
        expiresAtMs: nowMs - 1,
        leaderEpoch: 6,
      },
      {
        id: "pending-untargeted",
        owner: "leader",
        instanceId: "leader-a",
        startedAtMs: nowMs - 60_000,
        expiresAtMs: nowMs - 1,
      },
      {
        id: "pending-current",
        owner: "leader",
        instanceId: "leader-a",
        target: { chatId: 7, threadId: 94 },
        startedAtMs: nowMs - 60_000,
        expiresAtMs: nowMs - 1,
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-delete-expired-pending-provision-topic",
      target: { chatId: 7, threadId: 93 },
      reason: "expired-pending-provision",
      pendingProvisionId: "pending-expired",
      instanceId: "leader-a",
      leaderEpoch: 7,
    },
  ]);
});

test("Thread reconciler plans persisted graceful cleanup under current leader authority", () => {
  const plan = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 7,
    records: [{ ...record(95), instanceId: "inst-95" }],
    pendingCleanups: [
      {
        id: "cleanup:inst-95:runtime-1:7:95",
        owner: "leader",
        instanceId: "inst-95",
        runtimeGeneration: "runtime-1",
        target: { chatId: 7, threadId: 95 },
        requestedAtMs: nowMs - 100,
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "close-delete-graceful-shutdown-topic",
      target: { chatId: 7, threadId: 95 },
      reason: "graceful-shutdown",
      cleanupIntentId: "cleanup:inst-95:runtime-1:7:95",
      instanceId: "inst-95",
      runtimeGeneration: "runtime-1",
      leaderEpoch: 7,
    },
  ]);
  assert.equal(plan.state?.phase, "cleanup-required");
});

test("Thread reconciler cancels persisted cleanup superseded by a replacement binding", async () => {
  const cleanupIntentId = "cleanup:old-runtime:runtime-1:7:95";
  const plan = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 7,
    records: [{ ...record(95), instanceId: "replacement-runtime" }],
    pendingCleanups: [
      {
        id: cleanupIntentId,
        owner: "manual-follower",
        instanceId: "old-runtime",
        runtimeGeneration: "runtime-1",
        profileKey: "profile:95",
        target: { chatId: 7, threadId: 95 },
        requestedAtMs: nowMs - 100,
      },
    ],
  });

  assert.deepEqual(plan.actions, [
    {
      kind: "cancel-superseded-graceful-shutdown-cleanup",
      target: { chatId: 7, threadId: 95 },
      reason: "replacement-registration",
      cleanupIntentId,
      instanceId: "old-runtime",
      runtimeGeneration: "runtime-1",
      leaderEpoch: 7,
    },
  ]);

  const calls: string[] = [];
  const removed: string[] = [];
  let persisted = 0;
  const result = await applyThreadReconciliationPlan(plan, {
    callApi: async <TResponse>(method: string) => {
      calls.push(method);
      return { ok: true } as TResponse;
    },
    removeCleanupIntentById: (id) => {
      removed.push(id);
      return true;
    },
    persist: async () => {
      persisted += 1;
    },
    getCurrentLeaderEpoch: () => 7,
  });

  assert.deepEqual(calls, []);
  assert.deepEqual(removed, [cleanupIntentId]);
  assert.equal(persisted, 1);
  assert.equal(result.changed, true);
});

test("Thread reconciler ignores stale-epoch cleanup observations", () => {
  const plan = planThreadReconciliation({
    nowMs,
    currentLeaderEpoch: 4,
    records: [],
    unboundMessages: [
      {
        target: { chatId: 7, threadId: 80 },
        observedAtMs: nowMs,
        leaderEpoch: 3,
      },
    ],
  });

  assert.deepEqual(plan.actions, []);
});

for (const [chatId, expectedCalls] of [
  [7, ["deleteForumTopic"]],
  [-1007, ["closeForumTopic", "deleteForumTopic"]],
] as const) {
test(`Thread reconciler removes graceful cleanup intent only after confirmed deletion (${chatId > 0 ? "private chat skips unsupported close" : "forum closes first"})`, async () => {
  const calls: string[] = [];
  const removed: string[] = [];
  const staleTargets: unknown[] = [];
  let persisted = 0;
  const action = {
    kind: "close-delete-graceful-shutdown-topic" as const,
    target: { chatId, threadId: 95 },
    reason: "graceful-shutdown" as const,
    cleanupIntentId: "cleanup:inst-95:runtime-1:7:95",
    instanceId: "inst-95",
    runtimeGeneration: "runtime-1",
    leaderEpoch: 7,
  };
  const result = await applyThreadReconciliationPlan(
    { actions: [action] },
    {
      async callApi<TResponse>(method: string) {
        calls.push(method);
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      removeCleanupIntentById(id) {
        removed.push(id);
        return true;
      },
      getCurrentLeaderEpoch: () => 7,
      async persist() {
        persisted += 1;
      },
    },
  );

  assert.deepEqual(calls, expectedCalls);
  assert.deepEqual(staleTargets, [
    { target: { chatId, threadId: 95 }, syncStatus: "deleted" },
  ]);
  assert.deepEqual(removed, ["cleanup:inst-95:runtime-1:7:95"]);
  assert.equal(persisted, 1);
  assert.equal(result.changed, true);
});
}

test("Thread reconciler preserves graceful cleanup intent after incomplete deletion", async () => {
  let removed = false;
  const action = {
    kind: "close-delete-graceful-shutdown-topic" as const,
    target: { chatId: 7, threadId: 95 },
    reason: "graceful-shutdown" as const,
    cleanupIntentId: "cleanup:inst-95:runtime-1:7:95",
    instanceId: "inst-95",
    runtimeGeneration: "runtime-1",
    leaderEpoch: 7,
  };
  const result = await applyThreadReconciliationPlan(
    { actions: [action] },
    {
      async callApi<TResponse>(method: string) {
        if (method === "deleteForumTopic") throw new Error("temporary failure");
        return {} as TResponse;
      },
      removeCleanupIntentById() {
        removed = true;
        return true;
      },
      getCurrentLeaderEpoch: () => 7,
    },
  );

  assert.equal(removed, false);
  assert.deepEqual(result.incompleteActions, [action]);
});

test("Thread reconciler apply closes replaced instance topics and marks them stale", async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const staleTargets: unknown[] = [];
  let persisted = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-stale-replaced-topic",
          target: { chatId: 7, threadId: 89 },
          reason: "replaced-instance-binding",
          instanceId: "inst-a",
        },
      ],
    },
    {
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      async persist() {
        persisted = true;
      },
    },
  );

  assert.deepEqual(calls, [
    {
      method: "closeForumTopic",
      body: { chat_id: 7, message_thread_id: 89 },
    },
  ]);
  assert.deepEqual(staleTargets, [
    { target: { chatId: 7, threadId: 89 }, syncStatus: "closed" },
  ]);
  assert.equal(persisted, true);
});

test("Thread reconciler reports failed replaced-topic closure as incomplete", async () => {
  const result = await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-stale-replaced-topic",
          target: { chatId: 7, threadId: 89 },
          reason: "replaced-instance-binding",
          instanceId: "inst-a",
        },
      ],
    },
    {
      async callApi() {
        throw new Error("temporary Bot API failure");
      },
    },
  );

  assert.equal(result.incompleteActions?.length, 1);
  assert.equal(result.changed, false);
});

test("Thread reconciler reports unfenced replaced-topic closure as incomplete", async () => {
  const result = await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-stale-replaced-topic",
          target: { chatId: 7, threadId: 89 },
          reason: "replaced-instance-binding",
          instanceId: "inst-a",
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => 2,
      async callApi<TResponse>() {
        return {} as TResponse;
      },
    },
  );

  assert.equal(result.incompleteActions?.length, 1);
  assert.equal(result.changed, false);
});

test("Thread reconciler apply skips destructive actions from stale leader epochs", async () => {
  const calls: unknown[] = [];
  const runtimeEvents: unknown[] = [];
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 92 },
          observedAtMs: nowMs,
          reason: "unbound-user-message",
          leaderEpoch: 1,
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => 2,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return {} as TResponse;
      },
      recordRuntimeEvent(category, error, details) {
        runtimeEvents.push({ category, error, details });
      },
    },
  );

  assert.deepEqual(calls, []);
  assert.deepEqual(runtimeEvents, [
    {
      category: "telegram",
      error: "Skipped stale-epoch thread reconciliation action",
      details: {
        phase: "thread-reconciler-stale-epoch-skip",
        action: "close-delete-unbound-topic",
        actionLeaderEpoch: 1,
        currentLeaderEpoch: 2,
        chatId: 7,
        threadId: 92,
      },
    },
  ]);
});

test("Thread reconciler rechecks leader epoch between close and delete", async () => {
  const calls: string[] = [];
  const staleTargets: unknown[] = [];
  let currentEpoch = 1;
  let persisted = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 92 },
          observedAtMs: nowMs,
          reason: "unbound-user-message",
          leaderEpoch: 1,
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => currentEpoch,
      async callApi<TResponse>(method: string) {
        calls.push(method);
        currentEpoch = 2;
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      async persist() {
        persisted = true;
      },
      recordRuntimeEvent() {},
    },
  );

  assert.deepEqual(calls, ["closeForumTopic"]);
  assert.deepEqual(staleTargets, []);
  assert.equal(persisted, false);
});

test("Thread reconciler rechecks leader epoch before cleanup persistence", async () => {
  let currentEpoch = 1;
  let persisted = false;
  const staleTargets: unknown[] = [];
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 92 },
          observedAtMs: nowMs,
          reason: "unbound-user-message",
          leaderEpoch: 1,
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => currentEpoch,
      async callApi<TResponse>() {
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        currentEpoch = 2;
        return true;
      },
      async persist() {
        persisted = true;
      },
      recordRuntimeEvent() {},
    },
  );

  assert.deepEqual(staleTargets, [
    { target: { chatId: 7, threadId: 92 }, syncStatus: "deleted" },
  ]);
  assert.equal(persisted, false);
});

test("Thread reconciler rechecks leader epoch before expired-pending mutation", async () => {
  let currentEpoch = 1;
  let removed = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-expired-pending-provision-topic",
          target: { chatId: 7, threadId: 93 },
          reason: "expired-pending-provision",
          pendingProvisionId: "pending-expired",
          leaderEpoch: 1,
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => currentEpoch,
      async callApi<TResponse>(method: string) {
        if (method === "deleteForumTopic") currentEpoch = 2;
        return {} as TResponse;
      },
      removePendingProvisionById() {
        removed = true;
        return true;
      },
      recordRuntimeEvent() {},
    },
  );

  assert.equal(removed, false);
});

test("Thread reconciler apply deletes expired pending topics and removes pending state", async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const removedIds: string[] = [];
  let persisted = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-expired-pending-provision-topic",
          target: { chatId: 7, threadId: 93 },
          reason: "expired-pending-provision",
          pendingProvisionId: "pending-expired",
          instanceId: "leader-a",
        },
      ],
    },
    {
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return {} as TResponse;
      },
      removePendingProvisionById(id) {
        removedIds.push(id);
        return true;
      },
      async persist() {
        persisted = true;
      },
    },
  );

  assert.deepEqual(calls, [
    {
      method: "closeForumTopic",
      body: { chat_id: 7, message_thread_id: 93 },
    },
    {
      method: "deleteForumTopic",
      body: { chat_id: 7, message_thread_id: 93 },
    },
  ]);
  assert.deepEqual(removedIds, ["pending-expired"]);
  assert.equal(persisted, true);
});

test("Thread reconciler apply keeps expired pending state when cleanup API fails", async () => {
  const removedIds: string[] = [];
  let persisted = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-expired-pending-provision-topic",
          target: { chatId: 7, threadId: 93 },
          reason: "expired-pending-provision",
          pendingProvisionId: "pending-expired",
          instanceId: "leader-a",
        },
      ],
    },
    {
      async callApi() {
        throw new Error("temporary Bot API failure");
      },
      removePendingProvisionById(id) {
        removedIds.push(id);
        return true;
      },
      async persist() {
        persisted = true;
      },
      recordRuntimeEvent() {},
    },
  );

  assert.deepEqual(removedIds, []);
  assert.equal(persisted, false);
});

test("Thread reconciler apply reports incomplete cleanup API failures", async () => {
  const staleTargets: unknown[] = [];
  const runtimeEvents: Array<{
    category: string;
    error: string;
    details?: Record<string, unknown>;
  }> = [];
  let persisted = false;
  const result = await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 90 },
          observedAtMs: nowMs,
          messageId: 123,
          reason: "unbound-user-message",
        },
      ],
    },
    {
      async callApi() {
        throw new Error("temporary Bot API failure");
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      async persist() {
        persisted = true;
      },
      recordRuntimeEvent(category, error, details) {
        runtimeEvents.push({ category, error: String(error), details });
      },
    },
  );

  assert.deepEqual(staleTargets, []);
  assert.equal(persisted, false);
  assert.equal(result.incompleteActions?.length, 1);
  assert.equal(
    runtimeEvents.some(
      (event) =>
        event.error === "Unbound Telegram topic deleted" ||
        event.details?.phase === "thread-reconciler-unbound-topic-delete",
    ),
    false,
  );
  assert.equal(
    runtimeEvents.some(
      (event) =>
        event.details?.phase === "thread-reconciler-cleanup-incomplete",
    ),
    true,
  );
});

for (const scenario of ["forum-missing", "forum-ok", "private-missing", "private-ok"] as const) {
  const chatId = scenario.startsWith("forum") ? -1007 : 7;
  const missing = scenario.endsWith("missing");
  const confirms = !missing || chatId < 0;
  test(`Thread reconciler ${scenario} ${confirms ? "confirms cleanup" : "retains a recoverable record"}`, async () => {
    const staleTargets: unknown[] = [];
    const runtimeEvents: Array<{ error: unknown; details?: Record<string, unknown> }> = [];
    let persisted = false;
    const result = await applyThreadReconciliationPlan(
      {
        actions: [
          {
            kind: "close-delete-unbound-topic",
            target: { chatId, threadId: 90 },
            observedAtMs: nowMs,
            messageId: 123,
            reason: "unbound-user-message",
          },
        ],
      },
      {
        async callApi(method) {
          if (method === "deleteForumTopic" && missing)
            throw new Error("Bad Request: message thread not found");
          return true as never;
        },
        markStaleByTarget(target, syncStatus) {
          staleTargets.push({ target, syncStatus });
          return true;
        },
        recordRuntimeEvent(_category, error, details) {
          runtimeEvents.push({ error, details });
        },
        async persist() {
          persisted = true;
        },
      },
    );

    if (confirms) {
      assert.deepEqual(staleTargets, [{ target: { chatId, threadId: 90 }, syncStatus: "deleted" }]);
      assert.equal(persisted, true);
      assert.equal(result.incompleteActions?.length ?? 0, 0);
    } else {
      assert.deepEqual(staleTargets, [], "Private-chat unreachability never marks the record deleted");
      assert.equal(persisted, false, "No deletion state is published");
      assert.equal(result.incompleteActions?.length, 1, "The recoverable action is retained for a later attempt");
      assert.ok(runtimeEvents.some(event => event.details?.phase === "thread-reconciler-cleanup-incomplete"));
      assert.equal(runtimeEvents.some(event => String(event.error).includes("topic deleted")), false);
    }
  });
}

for (const scenario of ["private-missing", "private-ok", "protected", "forum-missing"] as const) {
  test(`Thread reconciler persists cleanup evidence across restart (${scenario})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-reconcile-evidence-"));
    try {
      const path = join(dir, "state.json");
      const target = { chatId: scenario === "forum-missing" ? -1007 : 7, threadId: 90 };
      const seed = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
      seed.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity("/repo/thread", 0, "session")!,
        target,
        slot: "K",
        threadName: "WorkspaceK",
        updatedAtMs: 100,
      });
      seed.upsert({
        profileKey: "default",
        target,
        status: "active",
        createdAtMs: 100,
        updatedAtMs: 100,
        slot: "K",
        threadName: "WorkspaceK",
        instanceId: "owner",
      });
      await seed.persist();

      const calls: string[] = [];
      const run = async (ok: boolean, targetProtected = false) => {
        const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
        await store.load();
        const result = await applyThreadReconciliationPlan(
          {
            actions: [
              {
                kind: "close-delete-unbound-topic",
                target,
                observedAtMs: nowMs,
                messageId: 123,
                reason: "unbound-user-message",
              },
            ],
          },
          {
            async callApi(method) {
              calls.push(method);
              if (!ok) throw new Error("Bad Request: message thread not found");
              return true as never;
            },
            isCleanupTargetProtected: () => targetProtected,
            markStaleByTarget: (t, syncStatus, error) =>
              store.markStaleByTarget(t, syncStatus, error),
            persist: () => store.persist(),
          },
        );
        const reloaded = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
        await reloaded.load();
        const binding = reloaded.listWorkspaceBindings().find(
          (entry) => entry.target?.chatId === target.chatId && entry.target?.threadId === target.threadId,
        );
        const active = reloaded.listActiveTargets().some(
          (entry) => entry.chatId === target.chatId && entry.threadId === target.threadId,
        );
        return { result, binding, active };
      };

      if (scenario === "protected") {
        const { result, binding, active } = await run(true, true);
        assert.deepEqual(calls, [], "Protected tabs never issue a delete");
        assert.equal(active, true);
        assert.equal(binding?.slot, "K");
        assert.equal(binding?.inactiveSinceMs, undefined);
        assert.equal(result.incompleteActions?.length ?? 0, 0);
      } else if (scenario === "private-missing") {
        const first = await run(false);
        assert.deepEqual(calls, ["closeForumTopic", "deleteForumTopic"]);
        assert.equal(first.active, true, "Unreachable private Thread stays active after restart");
        assert.equal(first.binding?.slot, "K");
        assert.equal(first.binding?.inactiveSinceMs, undefined);
        assert.equal(first.result.incompleteActions?.length, 1);
        const second = await run(true);
        assert.equal(second.active, false, "A later confirmed delete still settles the retained record");
        assert.notEqual(second.binding?.inactiveSinceMs, undefined);
        assert.equal(second.result.incompleteActions?.length ?? 0, 0);
      } else {
        const { result, binding, active } = await run(scenario === "private-ok");
        assert.deepEqual(calls, ["closeForumTopic", "deleteForumTopic"]);
        assert.equal(active, false, "Confirmed deletion ends the active target");
        assert.notEqual(binding?.inactiveSinceMs, undefined);
        assert.equal(result.incompleteActions?.length ?? 0, 0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("Thread reconciler does not treat a closed-only topic as deleted", async () => {
  const staleTargets: unknown[] = [];
  let persisted = false;
  const result = await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 90 },
          observedAtMs: nowMs,
          messageId: 123,
          reason: "unbound-user-message",
        },
      ],
    },
    {
      async callApi<TResponse>(method: string) {
        if (method === "deleteForumTopic") {
          throw new Error("Bad Request: topic closed");
        }
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      async persist() {
        persisted = true;
      },
    },
  );

  assert.equal(result.incompleteActions?.length, 1);
  assert.deepEqual(staleTargets, []);
  assert.equal(persisted, false);
});

test("Thread reconciler fails closed when destructive action lacks leader epoch", async () => {
  let calls = 0;
  const runtimeEvents: Array<{
    category: string;
    error: unknown;
    details?: Record<string, unknown>;
  }> = [];
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 90 },
          observedAtMs: nowMs,
          reason: "unbound-user-message",
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => 5,
      async callApi<TResponse>() {
        calls += 1;
        return {} as TResponse;
      },
      recordRuntimeEvent(category, error, details) {
        runtimeEvents.push({ category, error, details });
      },
    },
  );

  assert.equal(calls, 0);
  assert.deepEqual(runtimeEvents.at(0), {
    category: "telegram",
    error: "Thread reconciliation destructive action has no leader epoch",
    details: {
      phase: "thread-reconciler-missing-leader-epoch",
      action: "close-delete-unbound-topic",
      currentLeaderEpoch: 5,
      chatId: 7,
      threadId: 90,
    },
  });
});

test("Thread reconciler fails closed when ownership probe returns undefined", async () => {
  const calls: string[] = [];
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 90 },
          observedAtMs: nowMs,
          reason: "unbound-user-message",
        },
      ],
    },
    {
      getCurrentLeaderEpoch: () => undefined,
      async callApi<TResponse>(method: string) {
        calls.push(method);
        return {} as TResponse;
      },
      recordRuntimeEvent() {},
    },
  );

  assert.deepEqual(calls, []);
});

test("Thread reconciler apply is the close/delete path for unbound cleanup actions", async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const staleTargets: unknown[] = [];
  let persisted = false;
  await applyThreadReconciliationPlan(
    {
      actions: [
        {
          kind: "close-delete-unbound-topic",
          target: { chatId: 7, threadId: 90 },
          observedAtMs: nowMs,
          messageId: 123,
          reason: "unbound-user-message",
        },
      ],
    },
    {
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return {} as TResponse;
      },
      markStaleByTarget(target, syncStatus) {
        staleTargets.push({ target, syncStatus });
        return true;
      },
      async persist() {
        persisted = true;
      },
    },
  );

  assert.deepEqual(calls, [
    {
      method: "closeForumTopic",
      body: { chat_id: 7, message_thread_id: 90 },
    },
    {
      method: "deleteForumTopic",
      body: { chat_id: 7, message_thread_id: 90 },
    },
  ]);
  assert.deepEqual(staleTargets, [
    { target: { chatId: 7, threadId: 90 }, syncStatus: "deleted" },
  ]);
  assert.equal(persisted, true);
});

test("Live-rebind cleanup issues one unretried deletion and classifies its outcome honestly", async () => {
  const prepared = { status: "prepared" as const, operationId: "live-op", target: { chatId: 7, threadId: 10 },
    recipientTarget: { chatId: 7, threadId: 42 }, leaderEpoch: "epoch" };
  for (const [name, behavior, failure, expected] of [
    ["success", "ok", "unknown", "confirmed"], ["absent", "throw", "absent", "confirmed"],
    ["rejected", "throw", "rejected", "failed"], ["lost", "throw", "unknown", "unknown"], ["stale", "stale", "unknown", "failed"],
  ] as const) {
    const calls: unknown[] = [], classified: unknown[] = [];
    const outcome = await issueLiveRebindThreadCleanup(prepared, {
      assertCurrent() { if (behavior === "stale") throw new Error("Recipient authority changed"); },
      async deleteTopic(target) { calls.push(target); if (behavior === "throw") throw new Error(name); },
      classifyFailure(error) { classified.push(error); return failure; },
    });
    assert.equal(outcome, expected, name);
    assert.deepEqual(calls, behavior === "stale" ? [] : [{ chatId: 7, threadId: 10 }], `${name}: at most one deletion request, never repeated`);
    assert.equal(classified.length, behavior === "throw" ? 1 : 0);
  }
  const target = { chatId: 7, threadId: 10 }, mutable = { ...prepared, target };
  await issueLiveRebindThreadCleanup(mutable, { assertCurrent() {}, async deleteTopic(value) { (value as { threadId: number }).threadId = 99; },
    classifyFailure: () => "unknown" });
  assert.deepEqual(target, { chatId: 7, threadId: 10 }, "The prepared target is copied before issuance");
});
