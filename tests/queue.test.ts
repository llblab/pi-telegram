/**
 * Regression tests for Telegram queue and runtime decision helpers
 * Exercises queue ordering, mutation, dispatch planning, lifecycle plans, and model-switch guard behavior
 * Zones: telegram queue, pi agent lifecycle, scheduling
 */

import assert from "node:assert/strict";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerTelegramVoiceSynthesisProvider } from "../lib/voice.ts";
import { createTelegramActivityPublicationRuntime } from "../lib/activity.ts";
import { extractRunAssistantMessage } from "../lib/replies.ts";
import { buildTelegramBridgeSystemPrompt } from "../lib/prompts.ts";
import { TelegramApiCommitUnknownError } from "../lib/telegram-api.ts";
import { createTelegramPreviewController, createTelegramAssistantPreviewRuntime } from "../lib/preview.ts";
import {
  createTelegramQueuedOutboundAttachmentSender,
  createTelegramRichOutboundAttachmentSender,
} from "../lib/outbound-attachments.ts";
import test from "node:test";

import {
  createTelegramButtonActionStore,
  createTelegramOutboundReplyPlanner,
  createTelegramOutboundReplyArtifactSender,
  createTelegramOutboundTextPreviewRuntime,
} from "../lib/outbound.ts";
import {
  appendTelegramPromptTurnOnce,
  appendTelegramQueueItem,
  applyTelegramQueuePromptReactionDisposition,
  applyTelegramQueuePromptReactionDispositionRuntime,
  assertTelegramQueueItemAdmissionValid,
  buildPendingTelegramControlItem,
  buildTelegramAgentEndPlan,
  formatTelegramAgentFailure,
  buildTelegramAgentStartPlan,
  buildTelegramSessionShutdownState,
  buildTelegramSessionStartState,
  canDispatchTelegramTurnState,
  clearTelegramQueueItemsRuntime,
  compareTelegramQueueItems,
  consumeDispatchedTelegramPrompt,
  createTelegramActiveTurnStore,
  createTelegramAgentEndHook,
  createTelegramAgentLifecycleHooks,
  createTelegramAgentStartHook,
  createTelegramControlItemBuilder,
  createTelegramControlQueueController,
  createTelegramDeferredQueueDispatchRuntime,
  createTelegramDispatchReadinessChecker,
  createTelegramPromptEnqueueController,
  createTelegramQueueAdmissionReceipt,
  createTelegramQueueDispatchController,
  createTelegramQueueDispatchRuntime,
  createTelegramQueueDispatchWatchdogRuntime,
  createTelegramQueueHandoff,
  createTelegramQueueHandoffPayload,
  createTelegramQueueHandoffStagingRuntime,
  createTelegramQueueItemCountGetter,
  countExecutableTelegramQueueItems,
  createTelegramQueueMutationController,
  createTelegramQueueStore,
  createTelegramSteerBoundaryRuntime,
  createTelegramSessionLifecycleHooks,
  createTelegramSessionLifecycleRuntime,
  createTelegramSessionStateApplier,
  createTelegramToolExecutionHooks,
  createTelegramTransportStampedQueueStore,
  createTelegramTransportStampRuntime,
  enqueueTelegramPromptTurnRuntime,
  executeTelegramControlItemRuntime,
  executeTelegramQueueDispatchPlan,
  getNextTelegramToolExecutionCount,
  getTelegramQueueLaneContract,
  handleTelegramAgentEndRuntime,
  handleTelegramAgentStartRuntime,
  handleTelegramToolExecutionEndRuntime,
  handleTelegramToolExecutionStartRuntime,
  isTelegramQueueItemAdmissionValid,
  partitionTelegramQueueItemsForHistory,
  observeTelegramTargetQueueWork,
  planNextTelegramQueueAction,
  parseTelegramQueueHandoffPayload,
  planTelegramPromptEnqueue,
  planTelegramSteerPacket,
  removeTelegramQueueItemByReceipt,
  removeTelegramQueueItemsByMessageIds,
  removeTelegramQueueItemsByMessageIdsRuntime,
  restoreTelegramQueueHandoffPayload,
  shouldDispatchAfterTelegramAgentEnd,
  shutdownTelegramSessionRuntime,
  stageTelegramQueueHandoffPayload,
  startTelegramSessionRuntime,
  TELEGRAM_QUEUE_LANE_CONTRACTS,
  type PendingTelegramControlItem,
  type PendingTelegramTurn,
  type TelegramDispatchRuntimeDeps,
  TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES,
  type TelegramQueueItem,
} from "../lib/queue.ts";

function createQueueTestModel() {
  return { provider: "openai", id: "gpt-5" };
}

function createQueueTestPromptTurn(
  overrides: Partial<PendingTelegramTurn> = {},
): PendingTelegramTurn {
  return {
    kind: "prompt",
    chatId: 1,
    replyToMessageId: 2,
    sourceMessageIds: [2],
    queueOrder: 1,
    queueLane: "default",
    laneOrder: 1,
    queuedAttachments: [],
    content: [{ type: "text", text: "prompt" }],
    historyText: "prompt",
    statusSummary: "prompt",
    ...overrides,
  };
}

function createQueueTestControlItem<TContext = unknown>(
  overrides: Partial<PendingTelegramControlItem<TContext>> = {},
): PendingTelegramControlItem<TContext> {
  return {
    kind: "control",
    controlType: "status",
    chatId: 1,
    replyToMessageId: 2,
    queueOrder: 2,
    queueLane: "control",
    laneOrder: 0,
    statusSummary: "control",
    execute: async () => {},
    ...overrides,
  };
}

test("Live target queue work partitions current captured namespaces without resolving fallback targets", () => {
  const target = { chatId: 7, threadId: 10 };
  const cases = [
    { item: { chatId: 7, target }, protected: true, unknown: false },
    { item: { chatId: 7, target: { chatId: 7, threadId: 42 } }, protected: false, unknown: false },
    { item: { chatId: 8, target: { chatId: 8, threadId: 10 } }, protected: false, unknown: false },
    { item: { chatId: 7 }, protected: false, unknown: true },
    { item: { chatId: 8 }, protected: false, unknown: false },
    { item: { chatId: 7, target: { chatId: 8, threadId: 10 } }, protected: false, unknown: true },
    { item: { chatId: 7, target: { chatId: 7, threadId: 0 } }, protected: false, unknown: true },
  ];
  for (const { item, ...expected } of cases) {
    const before = structuredClone(item);
    assert.deepEqual(observeTelegramTargetQueueWork(target, item, []), expected);
    assert.deepEqual(observeTelegramTargetQueueWork(target, undefined, [item]), expected);
    assert.deepEqual(item, before);
  }
  assert.deepEqual(observeTelegramTargetQueueWork(target, undefined, []), { protected: false, unknown: false });
  assert.equal(observeTelegramTargetQueueWork({ ...target, threadId: 0 }, undefined, []).unknown, true);
});
test("Queue store owns queued item state helpers", () => {
  const item: PendingTelegramTurn = createQueueTestPromptTurn({
    queueOrder: 3,
    laneOrder: 3,
    statusSummary: "hello",
    content: [{ type: "text", text: "hello" }],
    historyText: "",
  });
  const store = createTelegramQueueStore([item]);
  assert.deepEqual(store.getQueuedItems(), [item]);
  assert.equal(store.hasQueuedItems(), true);
  store.setQueuedItems([]);
  assert.deepEqual(store.getQueuedItems(), []);
  assert.equal(store.hasQueuedItems(), false);
});

test("Transport stamp runtime owns profile and token generations", () => {
  let profile: string | undefined;
  let botToken: string | undefined = "token-a";
  const runtime = createTelegramTransportStampRuntime({
    getProfileName: () => profile,
    getBotToken: () => botToken,
  });

  const initial = runtime.getStamp();
  assert.deepEqual(initial, { profile: "default", generation: "1" });
  assert.equal(runtime.isActive(initial), true);
  assert.equal(runtime.isActive(undefined), false);

  profile = "work";
  const afterProfileChange = runtime.getStamp();
  assert.deepEqual(afterProfileChange, { profile: "work", generation: "2" });
  assert.equal(runtime.isActive(initial), false);

  botToken = "token-b";
  const afterTokenChange = runtime.getStamp();
  assert.deepEqual(afterTokenChange, { profile: "work", generation: "3" });
  assert.equal(runtime.isActive(afterProfileChange), false);
  assert.equal(runtime.isActive(afterTokenChange), true);
});

test("Transport-stamped queue store preserves admitted generations", () => {
  const runtime = createTelegramTransportStampRuntime({
    getProfileName: () => "work",
    getBotToken: () => "token",
  });
  const rawStore = createTelegramQueueStore<string>();
  const store = createTelegramTransportStampedQueueStore(
    rawStore,
    runtime.getStamp,
  );
  const unstamped = createQueueTestPromptTurn({ queueOrder: 1, laneOrder: 1 });
  const preserved = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    transportStamp: { profile: "old", generation: "9" },
  });

  store.setQueuedItems([unstamped, preserved]);

  assert.deepEqual(store.getQueuedItems()[0]?.transportStamp, {
    profile: "work",
    generation: "1",
  });
  assert.deepEqual(store.getQueuedItems()[1]?.transportStamp, {
    profile: "old",
    generation: "9",
  });
});

test("Active turn store owns active turn state helpers", () => {
  const store = createTelegramActiveTurnStore();
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 7,
    target: { chatId: 7, threadId: 70 },
    replyToMessageId: 8,
    statusSummary: "hello",
    sourceMessageIds: [8, 9],
    content: [{ type: "text", text: "hello" }],
    historyText: "",
  });
  assert.equal(store.has(), false);
  assert.equal(store.get(), undefined);
  store.set(turn);
  turn.chatId = 99;
  assert.equal(store.has(), true);
  assert.equal(store.get()?.chatId, 7);
  assert.equal(store.getChatId(), 7);
  assert.deepEqual(store.getTarget(), { chatId: 7, threadId: 70 });
  const target = store.getTarget();
  if (target) target.threadId = 99;
  assert.deepEqual(store.getTarget(), { chatId: 7, threadId: 70 });
  assert.equal(store.getReplyToMessageId(), 8);
  assert.deepEqual(store.getSourceMessageIds(), [8, 9]);
  const storedTurn = store.get();
  assert.equal(store.markNextAbortAnnouncement(), true);
  assert.equal(store.get(), storedTurn);
  assert.equal(store.get()?.announceNextAbortOnEnd, true);
  assert.equal(store.clearNextAbortAnnouncement(), true);
  assert.equal(store.get(), storedTurn);
  assert.equal(store.get()?.announceNextAbortOnEnd, undefined);
  assert.equal(store.clearNextAbortAnnouncement(), false);
  store.clear();
  assert.equal(store.has(), false);
  assert.equal(store.markNextAbortAnnouncement(), false);
  assert.equal(store.getChatId(), undefined);
  assert.equal(store.getTarget(), undefined);
});

test("Control item builder creates control-lane queue items", () => {
  const execute = async (): Promise<void> => {};
  const createControlItem = createTelegramControlItemBuilder({
    allocateItemOrder: () => 7,
    allocateControlOrder: () => 8,
  });
  assert.deepEqual(
    createControlItem({
      chatId: 1,
      replyToMessageId: 2,
      controlType: "status",
      statusSummary: "status",
      execute,
    }),
    {
      kind: "control",
      controlType: "status",
      chatId: 1,
      replyToMessageId: 2,
      queueOrder: 7,
      queueLane: "control",
      laneOrder: 8,
      statusSummary: "status",
      execute,
    },
  );
  assert.deepEqual(
    buildPendingTelegramControlItem({
      chatId: 1,
      replyToMessageId: 2,
      controlType: "status",
      queueOrder: 3,
      laneOrder: 4,
      statusSummary: "⚡ status",
      execute,
    }),
    {
      kind: "control",
      chatId: 1,
      replyToMessageId: 2,
      controlType: "status",
      queueOrder: 3,
      queueLane: "control",
      laneOrder: 4,
      statusSummary: "⚡ status",
      execute,
    },
  );
});

test("Queue lane contracts define admission modes and dispatch order", () => {
  assert.deepEqual(
    TELEGRAM_QUEUE_LANE_CONTRACTS.map((contract) => ({
      lane: contract.lane,
      admissionMode: contract.admissionMode,
      dispatchRank: contract.dispatchRank,
      allowedKinds: [...contract.allowedKinds],
    })),
    [
      {
        lane: "control",
        admissionMode: "control-queue",
        dispatchRank: 0,
        allowedKinds: ["control", "prompt"],
      },
      {
        lane: "steer",
        admissionMode: "steer-queue",
        dispatchRank: 1,
        allowedKinds: ["prompt"],
      },
      {
        lane: "priority",
        admissionMode: "priority-queue",
        dispatchRank: 2,
        allowedKinds: ["prompt"],
      },
      {
        lane: "default",
        admissionMode: "default-queue",
        dispatchRank: 3,
        allowedKinds: ["prompt"],
      },
    ],
  );
  assert.equal(getTelegramQueueLaneContract("priority").dispatchRank, 2);
  assert.equal(
    getTelegramQueueLaneContract("control").admissionMode,
    "control-queue",
  );
  assert.equal(
    isTelegramQueueItemAdmissionValid({ kind: "prompt", queueLane: "control" }),
    true,
  );
  assert.equal(
    isTelegramQueueItemAdmissionValid({
      kind: "control",
      queueLane: "default",
    }),
    false,
  );
  assert.throws(
    () =>
      assertTelegramQueueItemAdmissionValid({
        kind: "control",
        queueLane: "default",
      }),
    {
      message:
        "Invalid Telegram queue admission: control item cannot use default lane",
    },
  );
});

test("Steer packet planning preserves a fixed FIFO prefix of original complete items", () => {
  const receipt = createTelegramQueueAdmissionReceipt({ queueKind: "prompt", scope: "steer", sourceUpdateIds: [10, 11] })!;
  const first = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 3, laneOrder: 1,
    sourceMessageIds: [100, 101], admissionReceipts: [receipt], target: { chatId: 1, threadId: 7 },
    content: [{ type: "text", text: "album" }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] });
  const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2, target: first.target });
  const normal = createQueueTestPromptTurn({ queueOrder: 1 });
  const items = [second, normal, first];
  const plan = planTelegramSteerPacket(items, { blocked: false, isItemReady: () => true });
  assert.equal(plan.kind, "packet");
  if (plan.kind !== "packet") assert.fail("expected packet");
  assert.deepEqual(plan.items, [first, second]);
  assert.strictEqual(plan.items[0], first);
  assert.strictEqual(plan.items[0]!.admissionReceipts![0], receipt);
  assert.strictEqual(plan.items[0]!.content, first.content);
  assert.deepEqual(items, [second, normal, first]);
  assert.deepEqual(planNextTelegramQueueAction([first, normal], true), { kind: "none", remainingItems: [first, normal] });
  assert.throws(() => createTelegramQueueHandoffPayload(first), /requires compatible lane support/);
  assert.equal(isTelegramQueueItemAdmissionValid({ kind: "control", queueLane: "steer" }), false);
});

test("Steer packet planning yields to guarded work and cannot bypass an unready head", () => {
  const first = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 1, laneOrder: 1 });
  const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2 });
  assert.deepEqual(planTelegramSteerPacket([first, second], { blocked: true,
    isItemReady: () => { assert.fail("blocked selection must not inspect sources"); } }), { kind: "none" });
  assert.deepEqual(planTelegramSteerPacket([first, second], { blocked: false,
    isItemReady: (item) => item !== first }), { kind: "none" });
  const control = createQueueTestControlItem();
  assert.deepEqual(planTelegramSteerPacket([first, control], { blocked: false, isItemReady: () => true }), { kind: "none" });
  const ready = planTelegramSteerPacket([first, control, second], { blocked: false,
    isItemReady: (item) => item !== control, canAppend: (packet) => packet.length === 0 });
  assert.deepEqual(ready, { kind: "packet", items: [first] });
  assert.deepEqual(planTelegramSteerPacket([first], { blocked: false, isItemReady: () => true,
    canAppend: () => false }), { kind: "none" });
});

test("Steer packets do not cross suppression, guest, target, or profile-generation boundaries", () => {
  const first = createQueueTestPromptTurn({ queueLane: "steer", laneOrder: 1, queueOrder: 1,
    target: { chatId: 1, threadId: 7 }, transportStamp: { profile: "default", generation: "one" } });
  for (const changes of [
    { reactionSuppressionEmoji: "👎" },
    { guestQueryId: "guest" },
    { chatId: 2 },
    { target: { chatId: 1, threadId: 8 } },
    { transportStamp: { profile: "other", generation: "one" } },
    { transportStamp: { profile: "default", generation: "two" } },
  ]) {
    const barrier = createQueueTestPromptTurn({ ...first, queueOrder: 2, laneOrder: 2, ...changes });
    const later = createQueueTestPromptTurn({ ...first, queueOrder: 3, laneOrder: 3 });
    assert.deepEqual(planTelegramSteerPacket([later, barrier, first], { blocked: false,
      isItemReady: () => true }), { kind: "packet", items: [first] });
  }
  const skipped = createQueueTestPromptTurn({ ...first, reactionSuppressionEmoji: "👎" });
  assert.deepEqual(planTelegramSteerPacket([skipped, first], { blocked: false,
    isItemReady: () => true }), { kind: "skip", item: skipped });
  assert.deepEqual(planTelegramSteerPacket([skipped], { blocked: false,
    isItemReady: () => false }), { kind: "none" });
});

test("Steer lane transitions append at destination tail while Keep and Skip preserve lane identity", () => {
  const turn = createQueueTestPromptTurn({ queueOrder: 4 });
  const moved = applyTelegramQueuePromptReactionDisposition([turn], 2,
    { kind: "reaction-transition", promptLane: "steer", priorityEmoji: "🔥" }, 20);
  assert.equal(moved.items[0]!.queueLane, "steer");
  assert.equal(moved.items[0]!.queueOrder, 4);
  assert.equal(moved.items[0]!.laneOrder, 20);
  const skipped = applyTelegramQueuePromptReactionDisposition(moved.items, 2,
    { kind: "reaction-transition", suppressionEmoji: "👎" });
  assert.equal(skipped.items[0]!.queueLane, "steer");
  assert.equal(skipped.items[0]!.laneOrder, 20);
  const kept = applyTelegramQueuePromptReactionDisposition(skipped.items, 2,
    { kind: "reaction-transition", suppressionEmoji: null });
  assert.equal(kept.items[0]!.queueLane, "steer");
  assert.equal(kept.items[0]!.laneOrder, 20);
  const repeated = applyTelegramQueuePromptReactionDisposition(kept.items, 2,
    { kind: "reaction-transition", promptLane: "steer", priorityEmoji: "🔥" });
  assert.equal(repeated.changed, false);
  const priority = applyTelegramQueuePromptReactionDisposition(kept.items, 2,
    { kind: "reaction-transition", promptLane: "priority", priorityEmoji: "👍" }, 30);
  assert.equal(priority.items[0]!.queueLane, "priority");
  assert.equal(priority.items[0]!.laneOrder, 30);
});

test("Steer idle dispatch pins original objects and consumes one reply and voice owner at agent_start", () => {
  const attachment = { path: "/tmp/packet.txt", fileName: "packet.txt" };
  const first = createQueueTestPromptTurn({ queueLane: "steer", historyText: "first", target: { chatId: 1, threadId: 7 }, voiceReplyPreferred: true });
  const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
  const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2,
    target: first.target, sourceMessageIds: [3, 4], content: [image], historyText: "second",
    voiceReplyRequired: true, queuedAttachments: [attachment] });
  const normal = createQueueTestPromptTurn({ queueOrder: 3, laneOrder: 3 });
  const store = createTelegramQueueStore<string>();
  store.setQueuedItems([first, second, normal]);
  let pending = false;
  let sourceCalls = 0;
  const payloads: PendingTelegramTurn["content"][] = [];
  const controller = createTelegramQueueDispatchRuntime<string>({ ...store,
    isIdle: () => true, hasPendingMessages: () => false, hasActiveTurn: () => false,
    hasDispatchPending: () => pending, isCompactionInProgress: () => false,
    updateStatus: () => {}, sendTextReply: async () => undefined,
    steerDispatch: { commitPacket(items) {
      sourceCalls += 1;
      assert.deepEqual(items, [first, second]);
      assert.ok(items.every(item => item.steerAttempted));
      controller.dispatchNext("ctx"); // A source callback cannot re-enter the critical section.
      return true;
    } },
    onPromptDispatchStart: () => { pending = true; },
    onPromptDispatchFailure: () => assert.fail("No submission failure expected"),
    sendUserMessage: content => payloads.push(content),
  });
  controller.dispatchNext("ctx");
  controller.dispatchNext("ctx");
  assert.equal(sourceCalls, 1);
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0], [{ type: "text", text: "[telegram]\n" },
    ...first.content, { type: "text", text: "\n\n" }, image]);
  assert.equal(payloads[0]![3], image);
  const promptGuidance = buildTelegramBridgeSystemPrompt({
    prompt: payloads[0]!.filter(block => block.type === "text").map(block => block.text).join("\n"),
    systemPrompt: "base", localSystemPromptSuffix: "local", telegramTurnSystemPromptSuffix: "telegram",
  });
  assert.match(String(promptGuidance.systemPrompt), /The current user message came from Telegram/);
  assert.deepEqual(store.getQueuedItems(), [first, second, normal]);
  assert.deepEqual(first.sourceMessageIds, [2], "Original source groups are never rewritten");
  assert.equal(first.historyText, "first");
  assert.equal(countExecutableTelegramQueueItems(store.getQueuedItems()), 1);
  const control = createQueueTestControlItem<string>();
  const mutation = createTelegramQueueMutationController<string>({ ...store,
    hasPendingDispatch: () => pending, updateStatus: () => {} });
  mutation.append(control, "ctx");
  assert.equal(store.getQueuedItems()[0], first, "Control admission cannot displace Pi's owned packet head");
  const plan = buildTelegramAgentStartPlan({ queuedItems: store.getQueuedItems(), hasActiveTurn: false,
    hasPendingDispatch: pending });
  const active = plan.activeTurn!;
  assert.equal(active.replyToMessageId, first.replyToMessageId);
  assert.equal(active.target, first.target);
  assert.deepEqual(active.sourceMessageIds, [2, 3, 4]);
  assert.deepEqual(active.steerPacketSourceOrders, [1, 2]);
  assert.equal(active.steerPacketTail, undefined);
  assert.equal(active.voiceReplyPreferred, true);
  assert.equal(active.voiceReplyRequired, true);
  assert.equal(active.queuedAttachments[0], attachment);
  assert.deepEqual(active.content, payloads[0]);
  assert.equal(active.historyText, "first\n\nsecond");
  assert.deepEqual(plan.remainingItems, [control, normal]);
});

test("Steer idle readiness yields to native, compaction, active, pending, and source-head barriers", () => {
  for (const mode of ["native", "compaction", "active", "pending", "busy", "source", "mutation", "context", "missing-port", "capacity"] as const) {
    const first = createQueueTestPromptTurn({ queueLane: "steer",
      admissionReceipts: [createTelegramQueueAdmissionReceipt({ queueKind: "prompt", scope: "guard", sourceUpdateIds: [1] })!],
      ...(mode === "capacity" ? { content: [{ type: "text", text: "x".repeat(TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES) }] } : {}) });
    const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2 });
    const store = createTelegramQueueStore<string>(); store.setQueuedItems([first, second]);
    const controller = createTelegramQueueDispatchRuntime<string>({ ...store,
      isIdle: () => mode !== "busy", hasPendingMessages: () => mode === "native", hasActiveTurn: () => mode === "active",
      hasDispatchPending: () => mode === "pending", isCompactionInProgress: () => mode === "compaction",
      isQueueItemAdmissionReady: item => mode !== "source" || item !== first,
      isQueueItemTransportActive: item => mode !== "source" || item !== first,
      hasPendingInboundQueueMutationForItem: item => mode === "mutation" && item === first,
      ...(mode === "missing-port" ? {} : { steerDispatch: {
        isContextCurrent: () => mode !== "context", commitPacket: () => assert.fail(`No source mutation in ${mode}`),
      } }),
      updateStatus: () => {}, sendTextReply: async () => undefined,
      onPromptDispatchStart: () => assert.fail(`No pending head in ${mode}`),
      onPromptDispatchFailure: () => assert.fail(`Not an attempted failure in ${mode}`),
      sendUserMessage: () => assert.fail(`No input in ${mode}`),
    });
    controller.dispatchNext("ctx");
    assert.deepEqual(store.getQueuedItems(), [first, second]);
    assert.equal(first.steerAttempted, undefined);
    assert.equal(second.steerAttempted, undefined);
  }
});

test("Steer idle attempts freeze refused, partial, stale, and unknown outcomes without SDK replay", () => {
  for (const mode of ["refused", "partial", "throws", "native", "source", "generation", "unknown-send", "after-start"] as const) {
    const first = createQueueTestPromptTurn({ queueLane: "steer" });
    const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2 });
    const store = createTelegramQueueStore<string>(); store.setQueuedItems([first, second]);
    let generation = 1, commits = 0, submissions = 0, failures = 0;
    let native = false, source = true;
    const controller = createTelegramQueueDispatchController<string>({ ...store,
      canDispatch: () => !native, getDispatchGeneration: () => generation,
      isDispatchGenerationActive: captured => captured === generation,
      isQueueItemTransportActive: () => source, updateStatus: () => {}, sendTextReply: async () => undefined,
      steerDispatch: { canSubmit: () => !native, commitPacket(items) {
        commits += 1;
        assert.ok(items.every(item => item.steerAttempted));
        if (mode === "throws") throw Error("receipt unavailable");
        if (mode === "native") native = true;
        if (mode === "source") source = false;
        if (mode === "generation") generation = 2;
        return mode !== "refused" && mode !== "partial";
      } },
      onPromptDispatchStart: () => { if (mode === "after-start") native = true; },
      onPromptDispatchFailure: () => { failures += 1; },
      sendUserMessage: () => { submissions += 1; throw Error("SDK issuance outcome unknown"); },
    });
    controller.dispatchNext("ctx");
    native = false; source = true;
    controller.dispatchNext("ctx");
    assert.equal(commits, 1);
    assert.equal(submissions, mode === "unknown-send" ? 1 : 0);
    assert.equal(failures, mode === "generation" ? 0 : 1,
      "Same-session refusals clear our pending flag; obsolete failures cannot clear replacement flags");
    assert.deepEqual(store.getQueuedItems(), [first, second]);
    assert.ok(store.getQueuedItems().every(item => item.kind === "prompt" && item.steerAttempted));
    assert.equal(countExecutableTelegramQueueItems(store.getQueuedItems()), 0);
    assert.deepEqual(consumeDispatchedTelegramPrompt(store.getQueuedItems(), false).remainingItems, [first, second]);
  }
});

test("Next announces one Steer packet at the first original anchor and cancellation issues nothing", async () => {
  for (const cancel of [false, true]) {
    const first = createQueueTestPromptTurn({ queueLane: "steer", replyToMessageId: 10 });
    const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2, replyToMessageId: 11 });
    const store = createTelegramQueueStore<string>(); store.setQueuedItems([first, second]);
    const events: string[] = [];
    let release!: () => void;
    const notice = new Promise<void>(resolve => { release = resolve; });
    const controller = createTelegramQueueDispatchController<string>({ ...store,
      canDispatch: () => true, updateStatus: () => {},
      sendTextReply: async (_chatId, anchor) => { events.push(`notice:${anchor}`); await notice; return 99; },
      reconcileNextDispatchAnnouncementReplyOwnership: item => { events.push(`claim:${item.replyToMessageId}`); },
      steerDispatch: { commitPacket: packet => { assert.deepEqual(packet, [first, second]); events.push("commit"); return true; } },
      onPromptDispatchStart: () => { events.push("start"); },
      onPromptDispatchFailure: () => assert.fail("No failure expected"),
      sendUserMessage: () => { events.push("send"); },
    });
    controller.requestNextDispatchAnnouncement(); controller.dispatchNext("ctx");
    assert.deepEqual(events, ["notice:10"]);
    assert.equal(first.steerAttempted, undefined, "Notice preparation is still editable waiting input");
    if (cancel) controller.cancelNextDispatchAnnouncement();
    release(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, cancel ? ["notice:10", "claim:10"] : ["notice:10", "claim:10", "commit", "start", "send"]);
    assert.equal(first.steerAttempted, cancel ? undefined : true);
  }
});

test("Steer boundary publishes one whole packet without consuming active reply ownership", () => {
  const first = createQueueTestPromptTurn({ queueLane: "steer", laneOrder: 1, queueOrder: 2,
    content: [{ type: "text", text: "first" }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] });
  const second = createQueueTestPromptTurn({ queueLane: "steer", laneOrder: 2, queueOrder: 3,
    content: [{ type: "text", text: "second" }] });
  const normal = createQueueTestPromptTurn({ queueOrder: 4 });
  const active = createQueueTestPromptTurn({ queueOrder: 1 });
  const store = createTelegramQueueStore([first, second, normal]);
  let commits = 0;
  const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => 1,
    isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => true,
    isItemReady: () => true, getActiveTurn: () => active, updateStatus: () => {}, discardItem: () => true,
    acquireActiveTurnProtection: () => assert.fail("Telegram active turn already owns its protection"),
    commitPacket(items) {
      commits++;
      assert.deepEqual(items, [first, second]);
      assert.ok(items.every(item => item.steerAttempted));
      return true;
    },
  });
  const result = runtime.onTurnEnd({ turnIndex: 2, outcome: "completed" }, "ctx");
  assert.equal(result?.continue, true);
  assert.equal(result?.entries?.length, 1);
  const entry = result!.entries![0]!;
  assert.equal(entry.type, "custom_message");
  if (entry.type !== "custom_message") assert.fail("expected custom message");
  assert.deepEqual(entry.content, [
    ...first.content, { type: "text", text: "\n\n" }, ...second.content,
  ]);
  assert.deepEqual(store.getQueuedItems(), [normal]);
  assert.equal(active.queueOrder, 1);
  assert.equal(runtime.onTurnEnd({ turnIndex: 3, outcome: "completed" }, "ctx"), undefined);
  assert.equal(commits, 1);
});

test("Native Steer protects the target before settlement and releases only the captured generation", () => {
  for (const releaseOldFirst of [true, false]) {
    const target = { chatId: 8, threadId: 10 };
    const makeTurn = () => createQueueTestPromptTurn({ chatId: target.chatId, target, queueLane: "steer" });
    const first = makeTurn();
    const store = createTelegramQueueStore([first]);
    const live = new Set<number>();
    const releases: number[] = [];
    let generation = 1, commits = 0, refused = true;
    const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => generation,
      isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => true,
      isItemReady: () => true, getActiveTurn: () => undefined, updateStatus: () => {}, discardItem: () => true,
      acquireActiveTurnProtection(requested) {
        assert.deepEqual(requested, target);
        if (refused) throw new Error("Workspace admission refused");
        const acquired = generation;
        assert.ok(!live.has(acquired), "do not acquire a second lease for this native run and target");
        live.add(acquired);
        return () => { assert.ok(live.delete(acquired)); releases.push(acquired); };
      },
      commitPacket() { assert.ok(live.has(generation)); commits++; return true; },
    });
    const step = () => runtime.onTurnEnd({ turnIndex: commits, outcome: "completed" }, "ctx");
    assert.equal(step(), undefined);
    assert.strictEqual(store.getQueuedItems()[0], first);
    assert.equal(first.steerAttempted, undefined);
    assert.equal(commits, 0);
    refused = false;
    assert.equal(step()?.continue, true);
    assert.equal(step(), undefined); // Local work alone does not acquire a lease.
    store.setQueuedItems([makeTurn()]);
    assert.equal(step()?.continue, true);
    if (releaseOldFirst) runtime.releaseNativeSteerProtection(1);
    generation++;
    store.setQueuedItems([makeTurn()]);
    assert.equal(step()?.continue, true);
    runtime.releaseNativeSteerProtection(1);
    runtime.releaseNativeSteerProtection(1);
    assert.deepEqual([...live], [2]);
    runtime.releaseNativeSteerProtection(2);
    runtime.releaseNativeSteerProtection(2);
    assert.deepEqual(releases, [1, 2]);
    assert.equal(commits, 3);
  }
});

for (const revoke of ["before-reuse", "commit", "status", "settled", "first-settled", "retargeted"] as const)
test(`Native Steer requires the original live protection for each packet (${revoke})`, () => {
  const turn = (order: number) => createQueueTestPromptTurn({ chatId: 7, target: { chatId: 7, threadId: 42 },
    queueLane: "steer", queueOrder: order, laneOrder: order });
  const reuse = revoke !== "first-settled" && revoke !== "retargeted";
  const pending = turn(reuse ? 2 : 1);
  const store = createTelegramQueueStore([reuse ? turn(1) : pending]);
  let current = true, commits = 0, acquisitions = 0, releases = 0;
  const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => 1,
    isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => true,
    isItemReady: () => true, getActiveTurn: () => undefined, discardItem: () => false,
    acquireActiveTurnProtection() {
      acquisitions++;
      return Object.assign(() => { releases++; }, {
        assertCurrent() { if (!current) throw new Error("Registration replaced"); },
      });
    },
    commitPacket(items) {
      commits++;
      if (items[0] === pending) {
        if (revoke === "commit") current = false;
        if (revoke === "settled" || revoke === "first-settled") runtime.releaseNativeSteerProtection(1);
        if (revoke === "retargeted") pending.target!.threadId = 43;
      }
      return true;
    },
    updateStatus() { if (commits === 2 && revoke === "status") current = false; },
  });
  const step = () => runtime.onTurnEnd({ turnIndex: commits, outcome: "completed" }, "ctx");
  if (reuse) {
    assert.equal(step()?.continue, true);
    store.setQueuedItems([pending]);
  }
  if (revoke === "before-reuse") current = false;
  assert.equal(step(), undefined);
  assert.equal(acquisitions, 1);
  assert.equal(releases, reuse && revoke !== "settled" ? 0 : 1, "Only the previous packet can retain a lease");
  if (revoke === "before-reuse") {
    assert.strictEqual(store.getQueuedItems()[0], pending);
    assert.equal(pending.steerAttempted, undefined);
    assert.equal(commits, 1);
  } else {
    assert.equal(pending.steerAttempted, true);
    current = true;
    assert.equal(step(), undefined, "An attempted packet cannot replay");
    assert.equal(commits, reuse ? 2 : 1);
  }
  runtime.releaseNativeSteerProtection(1);
  assert.equal(releases, 1);
});

test("Steer boundary withholds blocked or stale work before any source disposition", () => {
  for (const mode of ["blocked", "stale", "aborted", "error", "changed-during-read", "changed-during-acquire", "wrong-active-target"] as const) {
    const turn = createQueueTestPromptTurn({ queueLane: "steer" });
    const store = createTelegramQueueStore([turn]);
    let generation = 1, reads = 0, releases = 0;
    const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => generation,
      isContextCurrent: () => mode !== "stale", isBlocked: () => mode === "blocked",
      isItemCurrent: () => true,
      isItemReady: () => { if (mode === "changed-during-read" && ++reads === 1) generation++; return true; },
      getActiveTurn: () => mode === "wrong-active-target" ? createQueueTestPromptTurn({ chatId: 9 }) : undefined,
      acquireActiveTurnProtection: () => {
        assert.equal(mode, "changed-during-acquire");
        generation++;
        return () => { releases++; };
      },
      updateStatus: () => {}, discardItem: () => { assert.fail("no discard"); },
      commitPacket: () => { assert.fail("no commit"); },
    });
    const outcome = mode === "aborted" ? "aborted" : mode === "error" ? "error" : "completed";
    assert.equal(runtime.onTurnEnd({ turnIndex: 1, outcome }, "ctx"), undefined, mode);
    assert.equal(turn.steerAttempted, undefined, mode);
    assert.strictEqual(store.getQueuedItems()[0], turn);
    assert.equal(releases, mode === "changed-during-acquire" ? 1 : 0);
  }
});

test("Steer partial or failed settlement freezes exact objects and cannot replay or fold them", () => {
  for (const mode of ["partial", "throw", "lost-context", "lost-source", "lost-active-target", "removed"] as const) {
    const first = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 1, laneOrder: 1 });
    const second = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2 });
    const store = createTelegramQueueStore([first, second]);
    let generation = 1, commits = 0, releases = 0, sourceCurrent = true;
    let active: PendingTelegramTurn | undefined;
    const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => generation,
      isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => sourceCurrent,
      isItemReady: () => true, getActiveTurn: () => active, updateStatus: () => {}, discardItem: () => true,
      acquireActiveTurnProtection: () => () => { releases++; },
      commitPacket: () => {
        commits++;
        if (mode === "throw") throw new Error("settlement failed");
        if (mode === "lost-context") generation++;
        if (mode === "lost-source") sourceCurrent = false;
        if (mode === "lost-active-target") active = createQueueTestPromptTurn({ chatId: 8 });
        if (mode === "removed") store.setQueuedItems([]);
        return mode !== "partial";
      },
    });
    assert.equal(runtime.onTurnEnd({ turnIndex: 1, outcome: "completed" }, "ctx"), undefined, mode);
    assert.ok(first.steerAttempted && second.steerAttempted);
    runtime.releaseNativeSteerProtection(1);
    assert.equal(releases, 1);
    assert.equal(runtime.onTurnEnd({ turnIndex: 2, outcome: "completed" }, "ctx"), undefined, mode);
    assert.equal(commits, 1);
    assert.equal(createTelegramQueueItemCountGetter(store)(), 0);
    assert.deepEqual(partitionTelegramQueueItemsForHistory(store.getQueuedItems()).historyTurns, []);
    const reaction = applyTelegramQueuePromptReactionDisposition(store.getQueuedItems(), 2,
      { kind: "reaction-transition", promptLane: "default", suppressionEmoji: "👎" }, 8);
    assert.equal(reaction.changed, false);
    assert.equal(removeTelegramQueueItemsByMessageIds(store.getQueuedItems(), [2]).removedCount, 0);
  }
});

test("Waiting Steer cannot be absorbed by ordinary abort-history folding", () => {
  const steer = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2 });
  const normal = createQueueTestPromptTurn();
  const group = createQueueTestPromptTurn({ surface: "group", queueOrder: 3 });
  const guest = createQueueTestPromptTurn({ surface: "guest", guestQueryId: "guest", queueOrder: 4 });
  const partition = partitionTelegramQueueItemsForHistory([normal, steer, group, guest]);
  assert.deepEqual(partition.historyTurns, [normal]);
  assert.deepEqual(partition.remainingItems, [steer, group, guest]);
});

test("Group Steer preserves one idle reply per request and never joins an active run", () => {
  const items = [1, 2].map(n => createQueueTestPromptTurn({
    surface: "group", queueLane: "steer", queueOrder: n, laneOrder: n, requesterUserId: n,
    chatId: -7, target: { chatId: -7, threadId: 1 }, groupPlaceholderMessageId: n,
  }));
  assert.deepEqual(planTelegramSteerPacket(items, { blocked: false, isItemReady: () => true }),
    { kind: "packet", items: [items[0]] });
  for (const active of [undefined, items[1]]) {
    const store = createTelegramQueueStore(items);
    const boundary = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => 1,
      isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => true,
      isItemReady: () => true, getActiveTurn: () => active, updateStatus() {},
      discardItem: () => assert.fail(), commitPacket: () => assert.fail(),
    });
    assert.equal(boundary.onTurnEnd({ turnIndex: 1, outcome: "completed" }, "ctx"), undefined);
    assert.deepEqual(store.getQueuedItems(), items);
  }
});

test("Steer skip settles before removal and leaves later packet selection independent", () => {
  const skipped = createQueueTestPromptTurn({ queueLane: "steer", reactionSuppressionEmoji: "👎" });
  const kept = createQueueTestPromptTurn({ queueLane: "steer", queueOrder: 2, laneOrder: 2 });
  for (const settled of [false, true]) {
    const store = createTelegramQueueStore([skipped, kept]);
    let commits = 0;
    const runtime = createTelegramSteerBoundaryRuntime({ ...store, getGeneration: () => 1,
      isContextCurrent: () => true, isBlocked: () => false, isItemCurrent: () => true,
      isItemReady: () => true, getActiveTurn: () => undefined, updateStatus: () => {},
      discardItem: (item) => { assert.strictEqual(item, skipped); return settled; },
      commitPacket: (items) => { commits++; assert.deepEqual(items, [kept]); return true; },
    });
    const result = runtime.onTurnEnd({ turnIndex: 1, outcome: "completed" }, "ctx");
    assert.equal(result?.continue, settled ? true : undefined);
    if (settled) {
      const entry = result!.entries![0]!;
      assert.equal(entry.type, "custom_message");
      if (entry.type === "custom_message") assert.deepEqual(entry.content, kept.content, "A singleton adds no label or separator");
    }
    assert.equal(commits, settled ? 1 : 0);
    if (!settled) assert.strictEqual(store.getQueuedItems()[0], skipped);
  }
});

test("Queue planning rejects invalid queue admission", () => {
  assert.throws(
    () =>
      planNextTelegramQueueAction(
        [
          {
            kind: "control",
            controlType: "status",
            chatId: 1,
            replyToMessageId: 1,
            queueOrder: 1,
            queueLane: "default",
            laneOrder: 1,
            statusSummary: "invalid",
            execute: async () => {},
          },
        ],
        true,
      ),
    {
      message:
        "Invalid Telegram queue admission: control item cannot use default lane",
    },
  );
});

test("Queue prompt append-once prioritizes callbacks and deduplicates repeats", () => {
  const defaultTurn = createQueueTestPromptTurn({
    queueOrder: 1,
    laneOrder: 1,
    content: [{ type: "text", text: "queued first" }],
    historyText: "queued first",
  });
  const callbackTurn = createQueueTestPromptTurn({
    queueOrder: 2,
    queueLane: "priority",
    laneOrder: 2,
    content: [{ type: "text", text: "[callback] approve" }],
    historyText: "approve",
  });
  const first = appendTelegramPromptTurnOnce([defaultTurn], callbackTurn);
  assert.equal(first.appended, true);
  assert.deepEqual(first.items, [callbackTurn, defaultTurn]);

  const duplicate = appendTelegramPromptTurnOnce(first.items, {
    ...callbackTurn,
    queueOrder: 99,
    laneOrder: 99,
  });
  assert.equal(duplicate.appended, false);
  assert.equal(duplicate.items.length, 2);

  const distinct = appendTelegramPromptTurnOnce(first.items, {
    ...callbackTurn,
    content: [{ type: "text", text: "[callback] reject" }],
    historyText: "reject",
  });
  assert.equal(distinct.appended, true);
  assert.equal(distinct.items.length, 3);
});

test("Queue receipts are deterministic, canonical, and scope-bound", () => {
  const first = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [9, 7, 9],
  });
  const reordered = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [7, 9],
  });
  assert.deepEqual(first, reordered);
  assert.deepEqual(first?.sourceUpdateIds, [7, 9]);
  assert.equal(first?.journalBindingKey, "profile-a:bot-a");
  assert.match(first?.receiptId ?? "", /^telegram-prompt-v1-[a-f0-9]{64}$/u);
  assert.notEqual(
    first?.receiptId,
    createTelegramQueueAdmissionReceipt({
      queueKind: "control",
      scope: "profile-a:bot-a",
      sourceUpdateIds: [7, 9],
    })?.receiptId,
  );
  assert.notEqual(
    first?.receiptId,
    createTelegramQueueAdmissionReceipt({
      queueKind: "prompt",
      scope: "profile-b:bot-a",
      sourceUpdateIds: [7, 9],
    })?.receiptId,
  );
  assert.equal(
    createTelegramQueueAdmissionReceipt({
      queueKind: "prompt",
      scope: "profile-a:bot-a",
      sourceUpdateIds: [],
    }),
    undefined,
  );
  assert.throws(
    () =>
      createTelegramQueueAdmissionReceipt({
        queueKind: "prompt",
        scope: "",
        sourceUpdateIds: [7],
      }),
    /scope is required/u,
  );
});

test("Queue receipts retain structured journal bindings", () => {
  const binding = JSON.stringify({ version: 1, path: "/journal-a" });
  assert.equal(
    createTelegramQueueAdmissionReceipt({
      queueKind: "prompt",
      scope: binding,
      sourceUpdateIds: [7],
    })?.journalBindingKey,
    binding,
  );
});

test("Queue admission keeps identical receipt ids isolated by journal binding", () => {
  const first = {
    queueKind: "prompt" as const,
    receiptId: "shared-receipt",
    sourceUpdateIds: [7],
    journalBindingKey: "journal-a",
  };
  const second = { ...first, journalBindingKey: "journal-b" };
  const items = appendTelegramQueueItem([], createQueueTestPromptTurn({
    admissionReceipts: [first],
  }));
  const combined = appendTelegramQueueItem(items, createQueueTestPromptTurn({
    admissionReceipts: [second],
    queueOrder: 2,
    laneOrder: 2,
  }));
  assert.equal(combined.length, 2);
  const store = createTelegramQueueStore(combined);
  assert.equal(removeTelegramQueueItemByReceipt({ receipt: second, store }), true);
  assert.equal(
    store.getQueuedItems()[0]?.admissionReceipts?.[0]?.journalBindingKey,
    "journal-a",
  );
});

test("Queue admission deduplicates exact receipts and rejects conflicts", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [7],
  })!;
  const firstTurn = createQueueTestPromptTurn({
    admissionReceipts: [receipt],
    content: [{ type: "text", text: "first delivery" }],
  });
  const firstItems = appendTelegramQueueItem([], firstTurn);
  assert.equal(firstItems.length, 1);
  assert.equal(
    appendTelegramQueueItem(firstItems, {
      ...firstTurn,
      content: [{ type: "text", text: "redelivered text" }],
    }),
    firstItems,
  );

  const distinctReceipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [8],
  })!;
  const sameTextDifferentSource = appendTelegramPromptTurnOnce(firstItems, {
    ...firstTurn,
    admissionReceipts: [distinctReceipt],
  });
  assert.equal(sameTextDifferentSource.appended, true);
  assert.equal(sameTextDifferentSource.items.length, 2);

  assert.throws(
    () =>
      appendTelegramQueueItem(firstItems, {
        ...firstTurn,
        admissionReceipts: [
          {
            ...receipt,
            sourceUpdateIds: [99],
          },
        ],
      }),
    /Conflicting Telegram queue receipt/u,
  );
  assert.throws(
    () =>
      appendTelegramQueueItem(firstItems, {
        ...firstTurn,
        admissionReceipts: [receipt, distinctReceipt],
      }),
    /overlaps an existing receipt/u,
  );
});

test("Steer handoff codec preserves only compatible unspent input and refuses attempted projections", () => {
  const receipt = createTelegramQueueAdmissionReceipt({ queueKind: "prompt", scope: "steer-wire", sourceUpdateIds: [1, 2] })!;
  const prompt = createQueueTestPromptTurn({ queueLane: "steer", admissionReceipts: [receipt],
    priorityEmoji: "🔥", reactionSuppressionEmoji: "👎", target: { chatId: 1, threadId: 7 },
    content: [{ type: "text", text: "whole group" }, { type: "image", data: "AA==", mimeType: "image/png" }] });
  assert.throws(() => createTelegramQueueHandoffPayload(prompt), /requires compatible lane support/);
  const payload = createTelegramQueueHandoffPayload(prompt, { steerSupported: true });
  assert.deepEqual(parseTelegramQueueHandoffPayload(payload), payload);
  assert.deepEqual(restoreTelegramQueueHandoffPayload(payload, () => assert.fail("No closure")), prompt);
  for (const marker of [{ steerAttempted: true }, { steerAttempted: false }, { steerPacketTail: [] }, { steerPacketSourceOrders: [1] }]) {
    assert.equal(parseTelegramQueueHandoffPayload({ ...payload, ...marker }), undefined);
  }
  for (const marker of [{ steerAttempted: true as const }, { steerPacketTail: [] }, { steerPacketSourceOrders: [1] }]) {
    assert.throws(() => createTelegramQueueHandoffPayload({ ...prompt, ...marker }, { steerSupported: true }), /cannot be transferred/);
  }
  assert.equal(parseTelegramQueueHandoffPayload({ ...payload, guestQueryId: "guest" }), undefined);
  assert.throws(() => createTelegramQueueHandoffPayload({ ...prompt, guestQueryId: "guest" }, { steerSupported: true }), /Guest prompts/);
});

test("Queue handoff payload preserves prompts and reconstructs controls without serializing closures", async () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const prompt = createQueueTestPromptTurn({
    admissionReceipts: [receipt],
    target: { chatId: 1, threadId: 9 },
    reactionSuppressionEmoji: "👎",
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
    content: [
      { type: "text", text: "handoff prompt" },
      { type: "image", data: "image-data", mimeType: "image/png" },
    ],
  });
  const promptPayload = createTelegramQueueHandoffPayload(prompt);
  assert.throws(() => createTelegramQueueHandoffPayload({ ...prompt, queueLane: "control" }), /continuations/);
  assert.equal(parseTelegramQueueHandoffPayload({ ...promptPayload, queueLane: "control" }), undefined);
  const textEdit = { promptStart: 7, historyStart: 0, folded: false, parts: [[2, 6]], emptySummary: "" };
  const wire = { ...createTelegramQueueHandoffPayload(createQueueTestPromptTurn({
    admissionReceipts: [receipt], content: [{ type: "text", text: "handoff prompt" }],
  })), textEdit, historyText: "prompt" };
  assert.deepEqual(parseTelegramQueueHandoffPayload(wire), wire);
  for (const invalid of [{ promptStart: -1 }, { historyStart: 1 }, { parts: [[3, 6]] },
    { parts: [] }, { parts: [[2, 5]] }, { parts: [[2, 7]] }, { parts: [[2, 1], [2, 3]] }, { folded: true }]) {
    assert.equal(parseTelegramQueueHandoffPayload({ ...wire, textEdit: { ...textEdit, ...invalid } }), undefined);
  }
  assert.deepEqual(
    restoreTelegramQueueHandoffPayload(promptPayload, () =>
      assert.fail("prompt restore must not request a control execution"),
    ),
    prompt,
  );

  const controlReceipt = {
    ...receipt,
    queueKind: "control" as const,
    receiptId: "control-receipt",
  };
  const control = createQueueTestControlItem<string>({
    admissionReceipts: [controlReceipt],
    execute: async () => assert.fail("donor closure must not transfer"),
  });
  const controlPayload = createTelegramQueueHandoffPayload(control);
  assert.equal("execute" in controlPayload, false);
  assert.doesNotMatch(JSON.stringify(controlPayload), /donor closure/u);
  const calls: string[] = [];
  const restored = restoreTelegramQueueHandoffPayload<string>(
    controlPayload,
    (payload) => async (ctx) => {
      calls.push(`${payload.controlType}:${ctx}`);
    },
  );
  assert.equal(restored.kind, "control");
  if (restored.kind !== "control") assert.fail("expected restored control");
  await restored.execute("recipient");
  assert.deepEqual(calls, ["status:recipient"]);
});

test("Queue handoff staging is idempotent and requires one complete receipt", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const payload = createTelegramQueueHandoffPayload(
    createQueueTestPromptTurn({ admissionReceipts: [receipt] }),
  );
  const store = createTelegramQueueStore();
  const stage = () =>
    stageTelegramQueueHandoffPayload({
      payload,
      store,
      createControlExecution: () => async () => undefined,
    });
  assert.deepEqual(stage(), {
    status: "staged",
    receiptId: receipt.receiptId,
    sourceUpdateIds: [1],
  });
  assert.deepEqual(stage(), {
    status: "staged",
    receiptId: receipt.receiptId,
    sourceUpdateIds: [1],
  });
  assert.equal(store.getQueuedItems().length, 1);
  assert.throws(
    () =>
      stageTelegramQueueHandoffPayload({
        payload: {
          ...payload,
          admissionReceipts: [
            ...payload.admissionReceipts,
            { ...receipt, receiptId: "second" },
          ],
        },
        store,
        createControlExecution: () => async () => undefined,
      }),
    /requires exactly one complete receipt/u,
  );
});

test("Queue handoff staging keeps work non-dispatchable until journal acceptance", async () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "control",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const payload = createTelegramQueueHandoffPayload(
    createQueueTestControlItem<string>({
      admissionReceipts: [receipt],
      execute: async () => assert.fail("donor closure must not transfer"),
    }),
  );
  const liveStore = createTelegramQueueStore<string>();
  const calls: string[] = [];
  const staging = createTelegramQueueHandoffStagingRuntime({
    liveStore,
    createControlExecution: (control) => async (ctx) => {
      calls.push(`${control.controlType}:${ctx}`);
    },
  });

  assert.deepEqual(staging.stage(payload), {
    status: "staged",
    receiptId: receipt.receiptId,
    sourceUpdateIds: [1],
  });
  assert.equal(staging.hasStaged(receipt), true);
  assert.deepEqual(liveStore.getQueuedItems(), []);
  assert.equal(staging.accept(receipt), true);
  assert.equal(staging.hasStaged(receipt), false);
  assert.equal(liveStore.getQueuedItems().length, 1);
  assert.equal(staging.accept(receipt), true);
  const [accepted] = liveStore.getQueuedItems();
  assert.equal(accepted?.kind, "control");
  if (accepted?.kind !== "control") assert.fail("expected accepted control");
  await accepted.execute("recipient");
  assert.deepEqual(calls, ["status:recipient"]);
});

test("Queue receipt removal deletes only one exact donor item", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const otherReceipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [2],
  })!;
  const store = createTelegramQueueStore([
    createQueueTestPromptTurn({ admissionReceipts: [receipt] }),
    createQueueTestPromptTurn({ admissionReceipts: [otherReceipt] }),
  ]);
  assert.equal(removeTelegramQueueItemByReceipt({ receipt, store }), true);
  assert.equal(removeTelegramQueueItemByReceipt({ receipt, store }), false);
  assert.equal(
    store.getQueuedItems()[0]?.admissionReceipts?.[0]?.receiptId,
    otherReceipt.receiptId,
  );
});

test("Queue handoff staging rejects replay after recipient work is live", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const payload = createTelegramQueueHandoffPayload(
    createQueueTestPromptTurn({ admissionReceipts: [receipt] }),
  );
  const liveStore = createTelegramQueueStore();
  const staging = createTelegramQueueHandoffStagingRuntime({
    liveStore,
    createControlExecution: () => async () => undefined,
  });
  staging.stage(payload);
  assert.equal(staging.accept(receipt), true);
  assert.throws(() => staging.stage(payload), /is already live/u);
});

test("Queue handoff staging cancellation retains no dispatchable work", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  const payload = createTelegramQueueHandoffPayload(
    createQueueTestPromptTurn({ admissionReceipts: [receipt] }),
  );
  const liveStore = createTelegramQueueStore();
  const staging = createTelegramQueueHandoffStagingRuntime({
    liveStore,
    createControlExecution: () => async () => undefined,
  });
  staging.stage(payload);
  assert.equal(staging.cancel(receipt), true);
  assert.equal(staging.cancel(receipt), false);
  assert.equal(staging.accept(receipt), false);
  assert.deepEqual(liveStore.getQueuedItems(), []);
});

test("Queue handoff rejects authority-free and oversized payloads", () => {
  assert.throws(
    () => createTelegramQueueHandoffPayload(createQueueTestPromptTurn()),
    /requires durable admission receipts/u,
  );
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "handoff",
    sourceUpdateIds: [1],
  })!;
  assert.throws(
    () =>
      createTelegramQueueHandoff({
        handoffToken: "token",
        item: createQueueTestPromptTurn({
          admissionReceipts: [receipt],
          content: [
            {
              type: "text",
              text: "x".repeat(TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES),
            },
          ],
        }),
      }),
    /exceeds its byte limit/u,
  );
});

test("Control-lane items sort before priority and default prompt items", () => {
  const defaultPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [1],
    queueOrder: 10,
    laneOrder: 10,
    content: [{ type: "text", text: "default" }],
    historyText: "default",
    statusSummary: "default",
  });
  const priorityPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 11,
    queueLane: "priority",
    laneOrder: 0,
    content: [{ type: "text", text: "priority" }],
    historyText: "priority",
    statusSummary: "priority",
  });
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    replyToMessageId: 3,
    queueOrder: 12,
  });
  const items = [defaultPrompt, controlItem, priorityPrompt].sort(
    compareTelegramQueueItems,
  );
  assert.deepEqual(
    items.map((item) => item?.statusSummary),
    ["control", "priority", "default"],
  );
});

for (const mode of ["waiting", "dispatched-head", "behind-dispatched-head", "unknown-dispatch", "missing-settlement", "settlement-failure", "positive"] as const) {
  test(`Continuation reactions cancel only waiting source-owned control prompts (${mode})`, () => {
    const continuation = createQueueTestPromptTurn({ chatId: 100, replyToMessageId: 12, sourceMessageIds: [12],
      queueOrder: 2, queueLane: "control", laneOrder: 1, statusSummary: "continue", admissionReceipts: [{ queueKind: "prompt", receiptId: "continue-12", sourceUpdateIds: [1] }] });
    const synthetic = createQueueTestPromptTurn({ chatId: 100, sourceMessageIds: [], queueOrder: 3, queueLane: "control", laneOrder: 2, statusSummary: "model-resume" });
    const ordinary = createQueueTestPromptTurn({ chatId: 100, replyToMessageId: 22, sourceMessageIds: [22] });
    const before = mode === "behind-dispatched-head" ? [ordinary, continuation, synthetic] : [continuation, synthetic, ordinary];
    let items: TelegramQueueItem<string>[] = [...before], discarded = 0;
    const mutation = createTelegramQueueMutationController<string>({
      getQueuedItems: () => items, setQueuedItems: next => { items = next; }, updateStatus() {},
      ...(mode === "unknown-dispatch" ? {} : { hasPendingDispatch: () => mode === "dispatched-head" || mode === "behind-dispatched-head" }),
      ...(mode === "missing-settlement" ? {} : { onItemsDiscarded(removed: readonly TelegramQueueItem<string>[]) {
        assert.deepEqual(removed, [continuation]);
        assert.deepEqual(items, before, "Durable settlement precedes memory removal");
        if (mode === "settlement-failure") throw new Error("fixture continuation receipt unavailable");
        discarded++;
      } }),
      allocateLaneOrder() { assert.fail("A continuation reaction never changes its control lane or other FIFO positions"); },
    });
    if (mode === "behind-dispatched-head") {
      items = [ordinary, synthetic]; mutation.append(continuation, "ctx");
      assert.deepEqual(items, before, "Appending a control continuation cannot displace Pi's pending head");
    }
    assert.equal(mutation.applyReactionByMessageId(12, { kind: "suppressed", emoji: "👎" }, "ctx", { chatId: 200 }), false);
    const reaction = mode === "positive" ? { kind: "priority" as const, emoji: "👍" } : { kind: "suppressed" as const, emoji: "👎" };
    if (mode === "settlement-failure") assert.throws(() => mutation.applyReactionByMessageId(12, reaction, "ctx", { chatId: 100 }), /receipt unavailable/);
    else assert.equal(mutation.applyReactionByMessageId(12, reaction, "ctx", { chatId: 100 }), mode === "waiting" || mode === "behind-dispatched-head");
    const cancelled = mode === "waiting" || mode === "behind-dispatched-head";
    assert.deepEqual(items, cancelled ? before.filter(item => item !== continuation) : before);
    assert.equal(discarded, cancelled ? 1 : 0);
    if (cancelled) assert.equal(mutation.applyReactionByMessageId(12, reaction, "ctx", { chatId: 100 }), false, "Duplicate reactions do not settle again");
    assert.equal(continuation.queueLane, "control");
    assert.equal(continuation.reactionSuppressionEmoji, undefined);
  });
}

test("Queue mutation helpers remove prompt items by Telegram message id", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [11, 12],
    historyText: "prompt history",
  });
  const controlItem: TelegramQueueItem = createQueueTestControlItem();
  const result = removeTelegramQueueItemsByMessageIds(
    [promptItem, controlItem],
    [12],
  );
  assert.equal(result.removedCount, 1);
  assert.deepEqual(
    result.items.map((item) => item.statusSummary),
    ["control"],
  );
});

test("Queue mutation controller binds queue accessors to runtime mutations", () => {
  const events: string[] = [];
  const promptItem: PendingTelegramTurn = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [11],
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const controlItem = buildPendingTelegramControlItem<string>({
    chatId: 1,
    replyToMessageId: 3,
    controlType: "status",
    queueOrder: 1,
    laneOrder: 0,
    statusSummary: "control",
    execute: async () => {},
  });
  let queuedItems: TelegramQueueItem<string>[] = [promptItem, controlItem];
  let nextLaneOrder = 7;
  const controller = createTelegramQueueMutationController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    allocateLaneOrder: () => nextLaneOrder++,
    onItemsDiscarded: (items, ctx) => {
      events.push(
        `discard:${ctx}:${items.map((item) => item.statusSummary).join(",")}`,
      );
    },
    updateStatus: (ctx) => {
      events.push(ctx);
    },
  });
  controller.reorder("a");
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "prompt"],
  );
  controller.append(
    {
      ...promptItem,
      replyToMessageId: 12,
      sourceMessageIds: [12],
      queueOrder: 4,
      laneOrder: 2,
      statusSummary: "appended",
      guestQueryId: "guest-appended",
    },
    "append",
  );
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "prompt", "appended"],
  );
  assert.equal(
    controller.applyReactionByMessageId(
      11,
      { kind: "priority", emoji: "❤" },
      "b",
    ),
    true,
  );
  assert.equal(nextLaneOrder, 8);
  const reprioritized = queuedItems.find((item) => item.replyToMessageId === 1);
  assert.equal(
    reprioritized?.kind === "prompt" ? reprioritized.priorityEmoji : undefined,
    "❤",
  );
  assert.equal(
    controller.applyReactionByMessageId(11, { kind: "default" }, "c"),
    true,
  );
  assert.equal(nextLaneOrder, 9);
  assert.equal(controller.removeByMessageIds([11], "d"), 1);
  assert.equal(
    controller.removeGuestPromptByQueueOrder?.(4, "guest-skip"),
    true,
  );
  assert.equal(controller.clear("e"), 1);
  assert.deepEqual(queuedItems, []);
  assert.deepEqual(events, [
    "a",
    "append",
    "b",
    "c",
    "discard:d:prompt",
    "d",
    "discard:guest-skip:appended",
    "guest-skip",
    "discard:e:control",
    "e",
  ]);
});

test("Guest Skip cannot discard Pi's pending head but can discard a waiting guest behind it", () => {
  const head = createQueueTestPromptTurn({ queueOrder: 1, guestQueryId: "issued", guestInlineMessageId: "issued-inline" });
  const waiting = createQueueTestPromptTurn({ queueOrder: 2, guestQueryId: "waiting", guestInlineMessageId: "waiting-inline" });
  const store = createTelegramQueueStore<string>([head, waiting]);
  const discarded: TelegramQueueItem<string>[] = [];
  const controller = createTelegramQueueMutationController<string>({ ...store,
    hasPendingDispatch: () => true, onItemsDiscarded: items => { discarded.push(...items); },
    updateStatus: () => {},
  });
  assert.equal(controller.removeGuestPromptByQueueOrder?.(1, "ctx"), false);
  assert.deepEqual(discarded, []);
  assert.deepEqual(store.getQueuedItems(), [head, waiting]);
  assert.equal(controller.removeGuestPromptByQueueOrder?.(2, "ctx"), true);
  assert.deepEqual(discarded, [waiting]);
  const consumed = consumeDispatchedTelegramPrompt(store.getQueuedItems(), true);
  assert.strictEqual(consumed.activeTurn, head, "agent_start keeps the exact issued reply owner");
  assert.deepEqual(consumed.remainingItems, []);
});

test("Queue order discard retains a guest prompt when durable settlement fails", () => {
  const item = createQueueTestPromptTurn({
    queueOrder: 17,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
  });
  let queuedItems: TelegramQueueItem<string>[] = [item];
  const controller = createTelegramQueueMutationController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    allocateLaneOrder: () => 1,
    onItemsDiscarded: () => {
      throw new Error("durable settlement failed");
    },
    updateStatus: () => {},
  });

  assert.throws(
    () => controller.removeGuestPromptByQueueOrder?.(17, "ctx"),
    /durable settlement failed/,
  );
  assert.deepEqual(queuedItems, [item]);
});

test("Queue clear retains live items when durable discard fails", () => {
  const item = createQueueTestPromptTurn();
  let queuedItems: TelegramQueueItem<string>[] = [item];
  assert.throws(
    () =>
      clearTelegramQueueItemsRuntime({
        ctx: "ctx",
        getQueuedItems: () => queuedItems,
        setQueuedItems: (items) => {
          queuedItems = items;
        },
        onItemsDiscarded: () => {
          throw new Error("journal publication failed");
        },
        updateStatus: () => {},
      }),
    /journal publication failed/,
  );
  assert.deepEqual(queuedItems, [item]);
});

test("Queue Skip preserves durable receipts while the item is waiting", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [7],
  })!;
  const item = createQueueTestPromptTurn({
    sourceMessageIds: [7],
    admissionReceipts: [receipt],
  });
  let queuedItems: TelegramQueueItem<string>[] = [item];
  const discarded: TelegramQueueItem<string>[][] = [];
  const controller = createTelegramQueueMutationController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    onItemsDiscarded: (items) => discarded.push([...items]),
    updateStatus: () => {},
  });

  assert.equal(
    controller.applyReactionByMessageId(
      7,
      { kind: "suppressed", emoji: "👎" },
      "ctx",
    ),
    true,
  );
  assert.equal(discarded.length, 0);
  assert.deepEqual(queuedItems[0]?.admissionReceipts, [receipt]);
  assert.equal(
    queuedItems[0]?.kind === "prompt"
      ? queuedItems[0].reactionSuppressionEmoji
      : undefined,
    "👎",
  );
});

test("Queue mutation controller does not publish exact receipt replays", () => {
  const receipt = createTelegramQueueAdmissionReceipt({
    queueKind: "prompt",
    scope: "profile-a:bot-a",
    sourceUpdateIds: [7],
  })!;
  const item = createQueueTestPromptTurn({ admissionReceipts: [receipt] });
  let queuedItems: TelegramQueueItem<string>[] = [item];
  const events: string[] = [];
  const controller = createTelegramQueueMutationController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push("set");
    },
    updateStatus: () => events.push("status"),
  });

  controller.append({ ...item }, "ctx");

  assert.deepEqual(queuedItems, [item]);
  assert.deepEqual(events, []);
});

test("Queue mutation runtime removes, sorts, and reprioritizes prompts", () => {
  const events: string[] = [];
  const promptItem: PendingTelegramTurn = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [11],
  });
  const priorityPrompt: PendingTelegramTurn = {
    ...promptItem,
    replyToMessageId: 2,
    sourceMessageIds: [22],
    queueOrder: 2,
    queueLane: "priority",
    laneOrder: 0,
    statusSummary: "priority",
  };
  const controlItem = buildPendingTelegramControlItem<string>({
    chatId: 1,
    replyToMessageId: 3,
    controlType: "status",
    queueOrder: 3,
    laneOrder: 0,
    statusSummary: "control",
    execute: async () => {},
  });
  let queuedItems: TelegramQueueItem<string>[] = [
    promptItem,
    controlItem,
    priorityPrompt,
  ];
  let nextLaneOrder = 5;
  const deps = {
    ctx: "ctx",
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items: TelegramQueueItem<string>[]) => {
      queuedItems = items;
      events.push(`items:${items.map((item) => item.statusSummary).join(",")}`);
    },
    allocateLaneOrder: () => {
      const order = nextLaneOrder++;
      events.push(`order:${order}`);
      return order;
    },
    updateStatus: (ctx: string) => {
      events.push(`status:${ctx}`);
    },
  };
  assert.equal(
    applyTelegramQueuePromptReactionDispositionRuntime<string>(
      22,
      { kind: "default" },
      deps,
    ),
    true,
  );
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "prompt", "priority"],
  );
  assert.equal(
    applyTelegramQueuePromptReactionDispositionRuntime<string>(
      11,
      { kind: "priority", emoji: "⚡" },
      deps,
    ),
    true,
  );
  assert.equal(nextLaneOrder, 7);
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "prompt", "priority"],
  );
  assert.equal(
    removeTelegramQueueItemsByMessageIdsRuntime<string>([11], deps),
    1,
  );
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "priority"],
  );
  assert.equal(clearTelegramQueueItemsRuntime<string>(deps), 2);
  assert.deepEqual(queuedItems, []);
  assert.equal(clearTelegramQueueItemsRuntime<string>(deps), 0);
  assert.deepEqual(events, [
    "order:5",
    "items:control,prompt,priority",
    "status:ctx",
    "order:6",
    "items:control,prompt,priority",
    "status:ctx",
    "items:control,priority",
    "status:ctx",
    "items:",
    "status:ctx",
  ]);
});

test("Queue mutation runtime swallows only stale context status errors", () => {
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn()];
  const baseDeps = {
    ctx: "ctx",
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items: TelegramQueueItem<string>[]) => {
      queuedItems = items;
    },
  };
  assert.doesNotThrow(() =>
    clearTelegramQueueItemsRuntime<string>({
      ...baseDeps,
      updateStatus: () => {
        throw new Error("ctx is stale after session reload");
      },
    }),
  );
  queuedItems = [createQueueTestPromptTurn()];
  assert.throws(
    () =>
      clearTelegramQueueItemsRuntime<string>({
        ...baseDeps,
        updateStatus: () => {
          throw new Error("status broke");
        },
      }),
    /status broke/,
  );
});

test("Queue mutation helpers scope message-id mutations by chat and thread", () => {
  const privateTurn = createQueueTestPromptTurn({
    chatId: 1,
    sourceMessageIds: [10],
    statusSummary: "private",
  });
  const threadTurn = createQueueTestPromptTurn({
    chatId: 1,
    target: { chatId: 1, threadId: 2 },
    sourceMessageIds: [10],
    statusSummary: "thread",
  });
  const otherChatTurn = createQueueTestPromptTurn({
    chatId: 2,
    sourceMessageIds: [10],
    statusSummary: "other",
  });

  assert.deepEqual(
    removeTelegramQueueItemsByMessageIds(
      [privateTurn, threadTurn, otherChatTurn],
      [10],
      { chatId: 1, threadId: 2 },
    ).items.map((item) => item.statusSummary),
    ["private", "other"],
  );

  const prioritized = applyTelegramQueuePromptReactionDisposition(
    [privateTurn, otherChatTurn],
    10,
    { kind: "priority", emoji: "⚡" },
    5,
    { chatId: 2 },
  ).items;
  assert.equal(
    prioritized[0]?.kind === "prompt" ? prioritized[0].queueLane : undefined,
    "default",
  );
  assert.equal(
    prioritized[1]?.kind === "prompt" ? prioritized[1].queueLane : undefined,
    "priority",
  );

  const cleared = applyTelegramQueuePromptReactionDisposition(
    prioritized,
    10,
    { kind: "default" },
    6,
    { chatId: 2 },
  ).items;
  assert.equal(
    cleared[1]?.kind === "prompt" ? cleared[1].queueLane : undefined,
    "default",
  );
});

test("Queue reaction disposition reversibly suppresses and restores prompts", () => {
  const prompt = createQueueTestPromptTurn({
    sourceMessageIds: [11],
    queueOrder: 4,
    laneOrder: 4,
  });
  const control = createQueueTestControlItem({ queueOrder: 5 });
  const suppressed = applyTelegramQueuePromptReactionDisposition(
    [prompt, control],
    11,
    { kind: "suppressed", emoji: "👎" },
  );
  assert.equal(suppressed.changed, true);
  assert.equal(suppressed.items[0]?.queueLane, "default");
  assert.equal(suppressed.items[1]?.queueLane, "control");
  assert.equal(
    suppressed.items[0]?.kind === "prompt"
      ? suppressed.items[0].reactionSuppressionEmoji
      : undefined,
    "👎",
  );
  const unchanged = applyTelegramQueuePromptReactionDisposition(
    suppressed.items,
    11,
    { kind: "suppressed", emoji: "👎" },
  );
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.items, suppressed.items);

  const prioritized = applyTelegramQueuePromptReactionDisposition(
    suppressed.items,
    11,
    { kind: "priority", emoji: "👍" },
    1,
  );
  assert.equal(prioritized.items[0]?.queueLane, "priority");
  assert.equal(
    prioritized.items[0]?.kind === "prompt"
      ? prioritized.items[0].reactionSuppressionEmoji
      : "unexpected",
    undefined,
  );
  assert.equal(
    prioritized.items[0]?.kind === "prompt"
      ? prioritized.items[0].priorityEmoji
      : undefined,
    "👍",
  );

  const restored = applyTelegramQueuePromptReactionDisposition(
    prioritized.items,
    11,
    { kind: "default" },
    2,
  );
  assert.equal(restored.items[0]?.queueLane, "default");
  assert.equal(
    restored.items[0]?.kind === "prompt"
      ? restored.items[0].priorityEmoji
      : "unexpected",
    undefined,
  );
});

test("Queue reaction disposition preserves independent priority and skip flags", () => {
  const prompt = createQueueTestPromptTurn({
    queueLane: "priority",
    laneOrder: 3,
    priorityEmoji: "👍",
  });
  const combined = applyTelegramQueuePromptReactionDisposition(
    [prompt],
    prompt.sourceMessageIds[0]!,
    {
      kind: "reaction-transition",
      suppressionEmoji: "💩",
    },
    99,
  );
  const skipped = combined.items[0];
  assert.equal(skipped?.queueLane, "priority");
  assert.equal(skipped?.laneOrder, 3);
  assert.equal(
    skipped?.kind === "prompt" ? skipped.priorityEmoji : undefined,
    "👍",
  );
  assert.equal(
    skipped?.kind === "prompt"
      ? skipped.reactionSuppressionEmoji
      : undefined,
    "💩",
  );

  const kept = applyTelegramQueuePromptReactionDisposition(
    combined.items,
    prompt.sourceMessageIds[0]!,
    { kind: "reaction-transition", suppressionEmoji: null },
    99,
  ).items[0];
  assert.equal(kept?.queueLane, "priority");
  assert.equal(kept?.laneOrder, 3);
  assert.equal(
    kept?.kind === "prompt" ? kept.reactionSuppressionEmoji : "unexpected",
    undefined,
  );
});

test("Queue Keep and Skip preserve exact order while lane changes alone reposition prompts", () => {
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({
      sourceMessageIds: [1],
      queueOrder: 40,
      queueLane: "priority",
      laneOrder: 1,
      statusSummary: "priority",
    }),
    createQueueTestPromptTurn({
      sourceMessageIds: [10],
      queueOrder: 10,
      laneOrder: 10,
      statusSummary: "before",
    }),
    createQueueTestPromptTurn({
      sourceMessageIds: [20],
      queueOrder: 20,
      laneOrder: 20,
      statusSummary: "target",
    }),
    createQueueTestPromptTurn({
      sourceMessageIds: [30],
      queueOrder: 30,
      laneOrder: 30,
      statusSummary: "after",
    }),
  ];
  const deps = {
    ctx: "ctx",
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items: TelegramQueueItem<string>[]) => {
      queuedItems = items;
    },
    allocateLaneOrder: (() => {
      let nextLaneOrder = 100;
      return () => nextLaneOrder++;
    })(),
    updateStatus: () => {},
  };
  const order = () => queuedItems.map((item) => item.statusSummary);

  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    { kind: "suppressed", emoji: "💩" },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "before", "target", "after"]);
  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    { kind: "default" },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "before", "target", "after"]);

  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    { kind: "priority", emoji: "👍" },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "target", "before", "after"]);
  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    {
      kind: "priority-suppressed",
      priorityEmoji: "👍",
      suppressionEmoji: "💩",
    },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "target", "before", "after"]);
  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    { kind: "priority", emoji: "👍" },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "target", "before", "after"]);

  assert.equal(applyTelegramQueuePromptReactionDispositionRuntime(
    20,
    { kind: "default" },
    deps,
  ), true);
  assert.deepEqual(order(), ["priority", "before", "after", "target"]);
});

test("Queue priority reactions apply to attachment-only prompt turns", () => {
  const attachmentPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    sourceMessageIds: [21],
    queuedAttachments: [{ path: "/tmp/voice.ogg", fileName: "voice.ogg" }],
    content: [{ type: "text", text: "[telegram] voice transcript" }],
    historyText: "voice transcript",
    statusSummary: "📎 voice.ogg",
  });
  const prioritized = applyTelegramQueuePromptReactionDisposition(
    [attachmentPrompt],
    21,
    { kind: "priority", emoji: "⚡" },
    0,
  );
  assert.equal(prioritized.changed, true);
  assert.equal(prioritized.items[0]?.queueLane, "priority");
  assert.equal(prioritized.items[0]?.statusSummary, "📎 voice.ogg");
});

test("Executable queue counts include controls and exclude suppressed prompts", () => {
  const priorityPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [11],
    queueOrder: 4,
    queueLane: "priority",
    laneOrder: 0,
    priorityEmoji: "❤",
    historyText: "prompt history",
  });
  const defaultPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    sourceMessageIds: [12],
    queueOrder: 5,
    laneOrder: 5,
    content: [{ type: "text", text: "default" }],
    historyText: "default history",
    statusSummary: "default",
  });
  const skippedPrompt: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 2,
    sourceMessageIds: [13],
    queueOrder: 6,
    laneOrder: 6,
    reactionSuppressionEmoji: "👎",
    historyText: "skipped history",
  });
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    replyToMessageId: 3,
    queueOrder: 7,
    statusSummary: "⚡ status",
  });
  const items = [controlItem, priorityPrompt, skippedPrompt, defaultPrompt];
  assert.equal(countExecutableTelegramQueueItems(items), 3);
  assert.equal(
    createTelegramQueueItemCountGetter({ getQueuedItems: () => items })(),
    3,
  );
  assert.equal(countExecutableTelegramQueueItems([skippedPrompt]), 0);
});

test("Queue enqueue planning folds queued prompts into history when requested", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [11],
    historyText: "prompt history",
  });
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    controlType: "model",
  });
  assert.deepEqual(planTelegramPromptEnqueue([promptItem], false), {
    historyTurns: [],
    remainingItems: [promptItem],
  });
  const plan = planTelegramPromptEnqueue([promptItem, controlItem], true);
  assert.deepEqual(plan.historyTurns, [promptItem]);
  assert.deepEqual(plan.remainingItems, [controlItem]);
  assert.deepEqual(appendTelegramQueueItem(plan.remainingItems, promptItem), [
    controlItem,
    promptItem,
  ]);
  assert.throws(
    () =>
      appendTelegramQueueItem(plan.remainingItems, {
        ...controlItem,
        queueLane: "default",
      }),
    {
      message:
        "Invalid Telegram queue admission: control item cannot use default lane",
    },
  );
});

test("History partition keeps control items queued and extracts prompt items", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [1],
    historyText: "prompt history",
  });
  const controlItem: TelegramQueueItem = createQueueTestControlItem();
  const result = partitionTelegramQueueItemsForHistory([
    promptItem,
    controlItem,
  ]);
  assert.deepEqual(
    result.historyTurns.map((item) => item.statusSummary),
    ["prompt"],
  );
  assert.deepEqual(
    result.remainingItems.map((item) => item.statusSummary),
    ["control"],
  );
});

test("Dispatch planning returns the prompt item when dispatch is allowed", () => {
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    replyToMessageId: 1,
    queueOrder: 1,
  });
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const result = planNextTelegramQueueAction([promptItem, controlItem], true);
  assert.equal(result.kind, "prompt");
  assert.equal(
    result.kind === "prompt" ? result.item.statusSummary : "",
    "prompt",
  );
  assert.deepEqual(
    result.remainingItems.map((item) => item.statusSummary),
    ["prompt", "control"],
  );
});

test("Dispatch planning runs control items before normal prompts", () => {
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    replyToMessageId: 1,
    queueOrder: 1,
  });
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const result = planNextTelegramQueueAction([controlItem, promptItem], true);
  assert.equal(result.kind, "control");
  assert.equal(
    result.kind === "control" ? result.item.statusSummary : "",
    "control",
  );
  assert.deepEqual(
    result.remainingItems.map((item) => item.statusSummary),
    ["prompt"],
  );
});

test("Dispatch planning returns none when dispatch is blocked", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const result = planNextTelegramQueueAction([promptItem], false);
  assert.equal(result.kind, "none");
  assert.deepEqual(
    result.remainingItems.map((item) => item.statusSummary),
    ["prompt"],
  );
});

test("Control-item dispatch sequencing hands off to the next prompt", () => {
  const controlItem: TelegramQueueItem = createQueueTestControlItem({
    replyToMessageId: 1,
    queueOrder: 1,
  });
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const firstStep = planNextTelegramQueueAction(
    [controlItem, promptItem],
    true,
  );
  assert.equal(firstStep.kind, "control");
  const secondStep = planNextTelegramQueueAction(
    firstStep.remainingItems,
    true,
  );
  assert.equal(secondStep.kind, "prompt");
  assert.equal(
    secondStep.kind === "prompt" ? secondStep.item.statusSummary : "",
    "prompt",
  );
});

test("Abort-history leaves queued prompts waiting for explicit continuation", () => {
  assert.equal(
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: true,
      stopReason: "aborted",
      foldQueuedPromptsIntoHistory: true,
    }),
    false,
  );
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const blockedDispatch = planNextTelegramQueueAction(
    [promptItem],
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: true,
      stopReason: "aborted",
      foldQueuedPromptsIntoHistory: true,
    }),
  );
  assert.equal(blockedDispatch.kind, "none");
  assert.deepEqual(
    blockedDispatch.remainingItems.map((item) => item.statusSummary),
    ["prompt"],
  );
});

test("Agent end dispatch policy resumes after success and error, but not abort-history", () => {
  assert.equal(
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: false,
      foldQueuedPromptsIntoHistory: false,
    }),
    true,
  );
  assert.equal(
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: true,
      stopReason: "error",
      foldQueuedPromptsIntoHistory: false,
    }),
    true,
  );
  assert.equal(
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: true,
      stopReason: "aborted",
      foldQueuedPromptsIntoHistory: false,
    }),
    true,
  );
  assert.equal(
    shouldDispatchAfterTelegramAgentEnd({
      hasTurn: true,
      stopReason: "aborted",
      foldQueuedPromptsIntoHistory: true,
    }),
    false,
  );
});

test("Agent end runtime clears previews and sends attachments before the final reply", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    waitForTypingIdle: async () => {
      events.push("typing-idle");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown) => {
      events.push(`finalize:${markdown}`);
      return false;
    },
    sendMarkdownReply: async (_chatId, _replyToMessageId, markdown) => {
      events.push(`markdown:${markdown}`);
    },
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      events.push(`text:${text}`);
    },
    sendQueuedAttachments: async (nextTurn) => {
      events.push(`attachments:${nextTurn.queuedAttachments.length}`);
    },
  });
  assert.deepEqual(events, [
    "reset",
    "typing-idle",
    "status",
    "clear:1",
    "preview:",
    "attachments:1",
    "markdown:final",
    "preview:",
    "dispatch",
  ]);
});

test("Agent end runtime delivers one Rich attachment result without duplicate text or upload", async () => {
  const events: string[] = [];
  const turn = createQueueTestPromptTurn({
    queuedAttachments: [{ path: "/tmp/demo.png", fileName: "demo.png" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("preview"),
    finalizeMarkdownPreview: async () => {
      events.push("unexpected:finalize");
      return false;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachment");
    },
    sendRichAttachmentReply: async (_nextTurn, markdown) => {
      events.push(`rich:${markdown}`);
      return true;
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "rich:final",
    "clear",
    "preview",
    "dispatch",
  ]);
});

test("Agent end runtime never falls back after ambiguous Rich attachment delivery", async () => {
  const events: string[] = [];
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn({
      queuedAttachments: [{ path: "/tmp/demo.png", fileName: "demo.png" }],
    }),
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {
      events.push("unexpected:clear");
    },
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => {
      events.push("unexpected:finalize");
      return false;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachment");
    },
    sendRichAttachmentReply: async () => {
      throw new Error("commit unknown");
    },
    recordRuntimeEvent: (_category, _error, details) =>
      events.push(`record:${details?.phase}`),
  });
  assert.deepEqual(events, [
    "record:rich-attachment-commit-unknown",
    "dispatch",
  ]);
});

test("Agent end runtime delivers one Guest Mode attachment instead of a text article", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final caption" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {
      events.push("unexpected:ordinary");
    },
    sendGuestReply: async () => {
      events.push("unexpected:text");
    },
    sendGuestAttachment: async (nextTurn, attachment, caption) => {
      events.push([
        "guest-attachment",
        nextTurn.guestQueryId,
        attachment.path,
        caption,
      ]);
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    ["guest-attachment", "guest-1", "/tmp/demo.txt", "final caption"],
    "dispatch",
  ]);
});

test("Agent end runtime routes Guest Mode voice markup through one media result", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "voice markup" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachment");
    },
    sendGuestReply: async () => {
      events.push("unexpected:text");
    },
    planOutboundReply: () => ({
      markdown: "visible caption",
      voiceText: "spoken result",
    }),
    sendGuestVoiceReply: async (nextTurn, plan, caption) => {
      events.push([
        "guest-voice",
        nextTurn.guestQueryId,
        plan.voiceText,
        caption,
      ]);
    },
  });
  assert.deepEqual(events, [
    ["guest-voice", "guest-1", "spoken result", "visible caption"],
    "dispatch",
  ]);
});

test("Agent end runtime records Guest Mode attachment failure without a second answer", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final caption" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    answerGuestQuery: async () => {
      events.push("unexpected:fallback");
    },
    sendGuestReply: async () => {
      events.push("unexpected:text");
    },
    sendGuestAttachment: async () => {
      events.push("attachment");
      throw new Error("ambiguous answer failure");
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    "attachment",
    "record:guest-attachment",
    "dispatch",
  ]);
});

test("Agent end runtime records Guest Mode text answer failure without rejecting the hook", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final answer" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    answerGuestQuery: async () => {
      events.push("unexpected:fallback");
    },
    sendGuestReply: async () => {
      events.push("text");
      throw new Error(
        "Telegram API answerGuestQuery failed: HTTP 400: Bad Request: query is too old and response timeout expired or query ID is invalid",
      );
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, ["text", "record:guest-reply", "dispatch"]);
});

test("Agent end runtime records Guest Mode failure notice answer failure without rejecting the hook", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { stopReason: "error", errorMessage: "fixture failure" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    answerGuestQuery: async () => {
      events.push("error-answer");
      throw new Error("query is too old");
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    "error-answer",
    "record:guest-error-reply",
    "dispatch",
  ]);
});

test("Agent end runtime edits the Guest Mode ACK message with the final answer", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final answer" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachment");
    },
    sendGuestReply: async () => {
      events.push("unexpected:text");
    },
    editGuestReply: async (inlineMessageId, markdown) => {
      events.push(["guest-ack-edit", inlineMessageId, markdown]);
    },
    stopGuestPlaceholder: async (inlineMessageId) => {
      events.push(["guest-placeholder-stop", inlineMessageId]);
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    ["guest-placeholder-stop", "inline-1"],
    ["guest-ack-edit", "inline-1", "final answer"],
    "record:guest-ack-edited",
    "dispatch",
  ]);
});

test("Agent end hook keeps the preserved Guest Mode answer when the final run message is suppressed", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
  });
  const hook = createTelegramAgentEndHook<
    PendingTelegramTurn,
    { id: string },
    unknown
  >({
    getActiveTurn: () => turn,
    extractAssistant: extractRunAssistantMessage,
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx.id}`);
    },
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      dispatch({ id: "session" });
    },
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachment");
    },
    sendGuestReply: async () => {
      events.push("unexpected:guest-text");
    },
    editGuestReply: async (inlineMessageId, markdown) => {
      events.push(["guest-ack-edit", inlineMessageId, markdown]);
    },
    stopGuestPlaceholder: async (inlineMessageId) => {
      events.push(["guest-placeholder-stop", inlineMessageId]);
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  await hook(
    {
      messages: [
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "preserved answer" }],
        },
        { role: "custom", customType: "state-flow-validation" },
        { role: "assistant", stopReason: "stop", content: [] },
      ],
    },
    { id: "session" },
  );
  assert.deepEqual(events, [
    ["guest-placeholder-stop", "inline-1"],
    ["guest-ack-edit", "inline-1", "preserved answer"],
    "record:guest-ack-edited",
    "dispatch:session",
  ]);
});

test("Agent end hook does not republish a recovered answer already admitted as an intermediate reply", async () => {
  const events: string[] = [];
  const turn = createQueueTestPromptTurn({ chatId: 7, replyToMessageId: 11 });
  const hook = createTelegramAgentEndHook<PendingTelegramTurn, { id: string }, unknown>({
    getActiveTurn: () => turn,
    extractAssistant: extractRunAssistantMessage,
    isAssistantAlreadyPublished: (assistant) => assistant.text === "preserved answer",
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => dispatch({ id: "session" }),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => { events.push("unexpected:reply"); },
    sendTextReply: async () => { events.push("unexpected:text"); },
    sendQueuedAttachments: async () => { events.push("unexpected:attachment"); },
  });
  await hook({ messages: [
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "preserved answer" }] },
    { role: "custom", customType: "state-flow-validation" },
    { role: "assistant", stopReason: "stop", content: [] },
  ] }, { id: "session" });
  assert.equal(events.includes("unexpected:reply"), false);
  assert.equal(events.includes("unexpected:text"), false);
});

test("Agent end hook does not duplicate an ordinary answer already admitted as an intermediate reply", async () => {
  const events: string[] = [];
  const turn = createQueueTestPromptTurn({ chatId: 7, replyToMessageId: 11 });
  const hook = createTelegramAgentEndHook<PendingTelegramTurn, { id: string }, unknown>({
    getActiveTurn: () => turn,
    extractAssistant: extractRunAssistantMessage,
    isAssistantAlreadyPublished: (assistant) => assistant.text === "same answer",
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => dispatch({ id: "session" }),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => { events.push("unexpected:reply"); },
    sendTextReply: async () => { events.push("unexpected:text"); },
    sendQueuedAttachments: async () => { events.push("unexpected:attachment"); },
  });
  await hook({ messages: [
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "same answer" }] },
  ] }, { id: "session" });
  assert.equal(events.includes("unexpected:reply"), false);
  assert.equal(events.includes("unexpected:text"), false);
});

test("Agent end runtime edits the Guest Mode ACK message with the failure notice", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { stopReason: "error", errorMessage: "fixture failure" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    answerGuestQuery: async () => {
      events.push("unexpected:answer");
    },
    editGuestReply: async (_inlineMessageId, markdown) => {
      events.push(`edit:${markdown}`);
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    "edit:Telegram bridge: Pi failed while processing the request.",
    "record:guest-ack-edited",
    "dispatch",
  ]);
});

test("Agent end runtime records Guest Mode ACK edit failure without rejecting the hook", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 0,
    replyToMessageId: 0,
    guestQueryId: "guest-1",
    guestInlineMessageId: "inline-1",
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final answer" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    sendGuestReply: async () => {
      events.push("unexpected:text");
    },
    editGuestReply: async () => {
      throw new Error(
        "Telegram API editMessageText failed: HTTP 400: Bad Request: message to edit not found",
      );
    },
    recordRuntimeEvent: (_category, _error, details) => {
      events.push(`record:${details?.phase}`);
    },
  });
  assert.deepEqual(events, ["record:guest-ack-edit", "dispatch"]);
});

for (const text of [undefined, "final caption"]) {
  test(`Agent end runtime delivers a Guest Mode ACK attachment before text (caption=${!!text})`, async () => {
    const events: unknown[] = [];
    const turn: PendingTelegramTurn = createQueueTestPromptTurn({
      chatId: 0,
      replyToMessageId: 0,
      guestQueryId: "guest-1",
      guestInlineMessageId: "inline-1",
      queuedAttachments: [{ path: "/tmp/photo.png", fileName: "photo.png" }],
    });
    await handleTelegramAgentEndRuntime({
      turn,
      assistant: { text },
      foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => {},
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
      clearPreview: async () => {},
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: async () => assert.fail("Guest media cannot use chat delivery"),
      sendTextReply: async () => {},
      sendQueuedAttachments: async () => assert.fail("Guest media cannot use chat uploads"),
      answerGuestQuery: async () => assert.fail("The guest query is already answered"),
      stopGuestPlaceholder: async (id) => { events.push(["stop", id]); },
      sendGuestAttachment: async (capturedTurn, attachment, caption) => {
        assert.equal(capturedTurn, turn);
        events.push(["attachment", capturedTurn.guestInlineMessageId, attachment.path, caption]);
      },
      editGuestReply: async () => assert.fail("Text must not replace queued media"),
      recordRuntimeEvent: (_category, _error, details) => { events.push(`record:${details?.phase}`); },
    });
    assert.deepEqual(events, [
      ["stop", "inline-1"],
      ["attachment", "inline-1", "/tmp/photo.png", text],
      "dispatch",
    ]);
  });
}

for (const scenario of ["upload-failure", "unknown-edit", "voice", "retired-placeholder", "missing-sender"] as const) {
  test(`Guest ACK completion handles ${scenario} explicitly`, async () => {
    const events: string[] = [];
    let active = true;
    await handleTelegramAgentEndRuntime({
      turn: createQueueTestPromptTurn({
        guestQueryId: "guest", guestInlineMessageId: "inline",
        queuedAttachments: scenario === "voice" ? [] : [{ path: "photo.png", fileName: "photo.png" }],
      }),
      assistant: { text: "result" }, foldQueuedPromptsIntoHistory: false,
      resetRuntimeState() {}, updateStatus() {}, isSessionActive: () => active,
      dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
      clearPreview: async () => {}, setPreviewPendingText() {}, finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: async () => {}, sendTextReply: async () => {}, sendQueuedAttachments: async () => {},
      answerGuestQuery: async () => assert.fail("Already answered"),
      planOutboundReply: () => scenario === "voice" ? { markdown: "", voiceText: "spoken" } : { markdown: "result" },
      sendGuestVoiceReply: async () => assert.fail("Inline voice edit is unsupported"),
      stopGuestPlaceholder: async () => { if (scenario === "retired-placeholder") active = false; },
      sendGuestAttachment: scenario === "missing-sender" ? undefined : async (_turn, _file, _caption, options) => {
        assert.equal(options?.isDeliveryActive?.(), true);
        events.push("attachment");
        if (scenario === "unknown-edit") throw new TelegramApiCommitUnknownError("editMessageMedia", new Error("timeout"));
        throw new Error("upload failed");
      },
      editGuestReply: async (_id, text) => {
        assert.match(text, scenario === "voice" ? /cannot replace.*voice note/ : /could not deliver.*attachment/);
        events.push("notice");
      },
      recordRuntimeEvent: (_category, _error, details) => events.push(`record:${details?.phase}`),
    });
    assert.deepEqual(events, scenario === "retired-placeholder" ? []
      : scenario === "unknown-edit" ? ["attachment", "record:guest-attachment", "dispatch"]
      : scenario === "voice" ? ["notice", "record:guest-ack-edited", "dispatch"]
      : scenario === "missing-sender" ? ["record:guest-attachment", "notice", "record:guest-ack-edited", "dispatch"]
      : ["attachment", "record:guest-attachment", "notice", "record:guest-ack-edited", "dispatch"]);
  });
}

for (const [boundary, stage] of [
  ["turn", "synthesis"], ["session", "synthesis"],
  ["turn", "action"], ["session", "action"],
] as const) {
test(`Agent end voice preparation fences ${boundary} replacement during ${stage}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tg-voice-fence-"));
  const effects: string[] = [];
  let active = true;
  let syntheses = 0;
  let release!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pause = async () => { markStarted(); await gate; };
  const voiceAction = async (name: string) => {
    effects.push(name);
    if (stage === "action") await pause();
  };
  const unregister = registerTelegramVoiceSynthesisProvider(async () => {
    syntheses += 1;
    if (stage === "synthesis") await pause();
    const path = join(dir, "voice.ogg");
    await writeFile(path, "fixture voice bytes");
    return path;
  }, { id: "queue-authority-fixture" });
  const unregisterFallback = registerTelegramVoiceSynthesisProvider(async () => {
    syntheses += 1;
    return undefined;
  }, { id: "queue-authority-fixture-fallback" });
  let delivery: Promise<void> | undefined;
  try {
    delivery = handleTelegramAgentEndRuntime({
      turn: createQueueTestPromptTurn(),
      assistant: { text: "Spoken answer" },
      foldQueuedPromptsIntoHistory: false,
      isTurnTransportActive: () => boundary !== "turn" || active,
      isSessionActive: () => boundary !== "session" || active,
      resetRuntimeState: () => {},
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => {},
      clearPreview: async () => {},
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: async () => { effects.push("fallback"); },
      sendTextReply: async () => { effects.push("text"); },
      sendQueuedAttachments: async () => {},
      planOutboundReply: () => ({ markdown: "", voiceReplies: [{ text: "First answer" }, { text: "Second answer" }] }),
      sendOutboundReplyArtifacts: createTelegramOutboundReplyArtifactSender({
        execCommand: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
        sendRecordVoiceAction: boundary === "turn" ? () => voiceAction("record-voice") : undefined,
        sendChatAction: () => voiceAction("chat-action"),
        sendMultipart: async () => { effects.push("voice"); return { message_id: 1 }; },
      }),
    });
    await started;
    active = false;
    release();
    await delivery;
    assert.deepEqual(effects, stage === "synthesis" ? [] : [boundary === "turn" ? "record-voice" : "chat-action"]);
    assert.equal(syntheses, 1);
  } finally {
    release();
    await delivery;
    unregister();
    unregisterFallback();
    await rm(dir, { recursive: true, force: true });
  }
});
}

for (const boundary of ["turn", "session"] as const) {
for (const stage of ["stat", "upload", "failure", "rich-upload", "rich-unknown"] as const) {
test(`Agent end attachment delivery fences ${boundary} replacement during ${stage}`, async () => {
  let active = true;
  let release!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pause = async () => { markStarted(); await gate; };
  const effects: string[] = [];
  const attachments = stage.startsWith("rich-")
    ? [{ path: "/fixture/photo.jpg", fileName: "photo.jpg" }]
    : [{ path: "/fixture/one.txt", fileName: "one.txt" }, { path: "/fixture/two.txt", fileName: "two.txt" }];
  const expectedAttachments = attachments.map((attachment) => ({ ...attachment }));
  const turn = createQueueTestPromptTurn({ queuedAttachments: attachments });
  const sendMultipart = async () => {
    effects.push("upload");
    if (stage !== "stat") await pause();
    if (stage === "failure") throw new Error("fixture upload failure");
    if (stage === "rich-unknown") throw Object.assign(new Error("fixture lost acknowledgement"), { kind: "commit-unknown" });
    return { message_id: 7 };
  };
  const delivery = handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "Final caption" },
    foldQueuedPromptsIntoHistory: false,
    isTurnTransportActive: () => boundary !== "turn" || active,
    isSessionActive: () => boundary !== "session" || active,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => { effects.push("dispatch"); },
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => true,
    sendMarkdownReply: async () => { effects.push("text"); },
    sendTextReply: async () => { effects.push("notice"); },
    sendQueuedAttachments: createTelegramQueuedOutboundAttachmentSender({
      statPath: async () => { if (stage === "stat") await pause(); return { size: 1 }; },
      sendMultipart,
      sendTextReply: async () => { effects.push("fallback"); },
    }),
    sendRichAttachmentReply: stage.startsWith("rich-")
      ? createTelegramRichOutboundAttachmentSender({
          getRenderingMode: () => "rich",
          sendMultipart,
          recordOwnership: () => { effects.push("ownership"); },
        })
      : undefined,
  });
  try {
    await started;
    active = false;
    release();
    await delivery;
    assert.deepEqual(effects, stage === "stat" ? [] : ["upload"]);
    assert.deepEqual(turn.queuedAttachments, expectedAttachments);
  } finally {
    release();
    await delivery;
  }
});
}
}

test("Agent end runtime can schedule active-turn final delivery without blocking", async () => {
  const events: string[] = [];
  let scheduledTask: (() => Promise<void>) | undefined;
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    scheduleActiveTurnDelivery: (task) => {
      events.push("scheduled");
      scheduledTask = task;
    },
    waitForActivityIdle: async () => {
      events.push("activity-idle");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown) => {
      events.push(`finalize:${markdown}`);
      return true;
    },
    sendMarkdownReply: async (_chatId, _replyToMessageId, markdown) => {
      events.push(`markdown:${markdown}`);
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async (nextTurn) => {
      events.push(`attachments:${nextTurn.queuedAttachments.length}`);
    },
  });
  assert.deepEqual(events, ["reset", "status", "scheduled"]);
  assert.ok(scheduledTask);
  await scheduledTask();
  assert.deepEqual(events, [
    "reset",
    "status",
    "scheduled",
    "activity-idle",
    "clear:1",
    "preview:",
    "attachments:1",
    "markdown:final",
    "preview:",
    "dispatch",
  ]);
});

test("Final delivery never clears a replacement preview after an awaited completion", async () => {
  for (const mode of ["finalized", "fallback", "rich"] as const) {
    for (const authority of ["session", "transport"] as const) {
      let active = true;
      let pending = "old";
      const replace = async () => {
        await Promise.resolve();
        active = false;
        pending = "replacement preview";
      };
      await handleTelegramAgentEndRuntime({
        turn: createQueueTestPromptTurn(), assistant: { text: "old final" },
        foldQueuedPromptsIntoHistory: false,
        isSessionActive: () => authority !== "session" || active,
        isTurnTransportActive: () => authority !== "transport" || active,
        resetRuntimeState: () => {}, updateStatus: () => {},
        dispatchNextQueuedTelegramTurn: () => assert.fail("Stale completion dispatched next work"),
        setPreviewPendingText: (text) => { pending = text; },
        clearPreview: async () => { if (mode === "rich") await replace(); },
        sendRichAttachmentReply: async () => mode === "rich",
        finalizeMarkdownPreview: async () => {
          if (mode === "finalized") await replace();
          return mode === "finalized";
        },
        sendMarkdownReply: async () => { await replace(); },
        sendTextReply: async () => assert.fail("Unexpected error reply"),
        sendQueuedAttachments: async () => assert.fail("Stale completion sent attachments"),
      });
      assert.equal(pending, "replacement preview", `${mode}/${authority}`);
    }
  }
});

test("Successful final delivery clears pending text across consecutive turns on every text path", async () => {
  for (const mode of ["finalized", "fallback", "rich"] as const) {
    let pending = "";
    const delivered: string[] = [];
    for (const text of ["first answer", "second answer"]) {
      assert.equal(pending, "", "The next turn must not inherit a completed answer");
      await handleTelegramAgentEndRuntime({
        turn: createQueueTestPromptTurn(), assistant: { text },
        foldQueuedPromptsIntoHistory: false,
        resetRuntimeState: () => {}, updateStatus: () => {},
        dispatchNextQueuedTelegramTurn: () => {},
        setPreviewPendingText: (value) => { pending = value; },
        clearPreview: async () => {},
        sendRichAttachmentReply: async (_turn, value) => {
          if (mode === "rich") delivered.push(value);
          return mode === "rich";
        },
        finalizeMarkdownPreview: async (_chat, value) => {
          if (mode === "finalized") delivered.push(value);
          return mode === "finalized";
        },
        sendMarkdownReply: async (_chat, _reply, value) => { delivered.push(value); },
        sendTextReply: async () => {}, sendQueuedAttachments: async () => {},
      });
      assert.equal(pending, "", mode);
    }
    assert.deepEqual(delivered, ["first answer", "second answer"], mode);
  }
});

test("Agent end scheduled delivery stops after session generation loss", async () => {
  const events: string[] = [];
  let active = true;
  let scheduledTask: (() => Promise<void>) | undefined;
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn(),
    assistant: { text: "stale final" },
    foldQueuedPromptsIntoHistory: false,
    isSessionActive: () => active,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    scheduleActiveTurnDelivery: (task) => {
      scheduledTask = task;
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("preview"),
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async () => events.push("send"),
    sendTextReply: async () => events.push("text"),
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
  });
  active = false;
  await scheduledTask?.();

  assert.deepEqual(events, ["reset", "status"]);
});

test("Agent end Rich attachment delivery never starts through a replacement session", async () => {
  const events: string[] = [];
  let active = true;
  let scheduledTask: (() => Promise<void>) | undefined;
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn({
      queuedAttachments: [{ path: "/tmp/demo.png", fileName: "demo.png" }],
    }),
    assistant: { text: "stale rich final" },
    foldQueuedPromptsIntoHistory: false,
    isSessionActive: () => active,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    scheduleActiveTurnDelivery: (task) => {
      scheduledTask = task;
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("preview"),
    sendRichAttachmentReply: async () => {
      events.push("rich");
      return true;
    },
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("markdown");
    },
    sendTextReply: async () => {
      events.push("text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
  });
  active = false;
  await scheduledTask?.();

  assert.deepEqual(events, ["reset", "status"]);
});

test("Agent end Rich attachment delivery stops stale continuation after replacement", async () => {
  const events: string[] = [];
  let active = true;
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn({
      queuedAttachments: [{ path: "/tmp/demo.png", fileName: "demo.png" }],
    }),
    assistant: { text: "in-flight rich final" },
    foldQueuedPromptsIntoHistory: false,
    isSessionActive: () => active,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("preview"),
    sendRichAttachmentReply: async () => {
      events.push("rich");
      active = false;
      return true;
    },
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("markdown");
    },
    sendTextReply: async () => {
      events.push("text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
  });

  assert.deepEqual(events, ["reset", "status", "rich"]);
});

test("Agent end stops old-profile delivery after preview finalization yields", async () => {
  const events: string[] = [];
  let transportActive = true;
  const turn = createQueueTestPromptTurn();
  turn.transportStamp = { profile: "a", generation: "epoch-a" };
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "old profile final" },
    foldQueuedPromptsIntoHistory: false,
    isTurnTransportActive: () => transportActive,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("preview"),
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      transportActive = false;
      return false;
    },
    sendMarkdownReply: async () => events.push("send"),
    sendTextReply: async () => events.push("text"),
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
  });

  assert.deepEqual(events, ["reset", "status", "preview", "finalize"]);
});

test("Agent end runtime keeps plain notices in the active turn target", async () => {
  const replies: Array<{ text: string; target?: unknown }> = [];
  const target = { chatId: 1, threadId: 42 };
  const baseDeps = {
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => {},
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {},
    sendTextReply: async (
      _chatId: number,
      _replyToMessageId: number,
      text: string,
      options?: { target?: unknown },
    ) => {
      replies.push({ text, target: options?.target });
    },
    sendQueuedAttachments: async () => {},
  };
  await handleTelegramAgentEndRuntime({
    ...baseDeps,
    turn: createQueueTestPromptTurn({ target }),
    assistant: { stopReason: "error", errorMessage: "boom" },
  });
  await handleTelegramAgentEndRuntime({
    ...baseDeps,
    turn: createQueueTestPromptTurn({
      target,
      queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
    }),
    assistant: {},
  });
  assert.deepEqual(replies, [
    { text: "<b>🛑 Agent stopped unexpectedly.</b>\n\n<code>boom</code>", target },
    { text: "Attached requested file(s).", target },
  ]);
});

test("Agent end runtime records final delivery failures and dispatches", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn();
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async () => {
      throw new Error("fetch failed");
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    recordRuntimeEvent: (category, _error, details) => {
      events.push(`${category}:${details?.phase}`);
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "preview:final",
    "delivery:final-text",
    "attachments",
    "dispatch",
  ]);
});

test("Agent end runtime leaves proactive local output to Activity projection", async () => {
  const events: string[] = [];
  await handleTelegramAgentEndRuntime({
    turn: undefined,
    assistant: { text: "done" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("status"),
    dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
  });
  assert.deepEqual(events, ["reset", "status", "dispatch"]);
});

test("Agent end runtime keeps queued Telegram turn delivery independent from polling ownership", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    queuedAttachments: [{ path: "/tmp/demo.txt", fileName: "demo.txt" }],
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "final" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (chatId, markdown) => {
      events.push(`finalize:${chatId}:${markdown}`);
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    sendOutboundReplyArtifacts: async () => {
      events.push("unexpected:voice");
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "clear:1",
    "preview:",
    "attachments",
    "markdown",
    "preview:",
    "dispatch",
  ]);
});

test("Agent end runtime plans assistant button comments for active Telegram replies", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    target: { chatId: 1, threadId: 42 },
  });
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: {
      text: 'Choose one:\n\n<!-- telegram_button label="Continue" prompt="Continue with context." -->',
    },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown, _replyTo, options) => {
      events.push({
        finalize: markdown,
        replyMarkup: options?.replyMarkup,
        target: options?.target,
      });
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: createTelegramOutboundReplyPlanner(
      createTelegramButtonActionStore(),
    ),
  });
  assert.equal(events[0], "reset");
  assert.equal(events[1], "status");
  assert.equal(events[2], "preview:Choose one:");
  assert.equal(events[4], "preview:");
  assert.equal(events[5], "attachments");
  assert.equal(events[6], "dispatch");
  const finalDelivery = events[3] as {
    finalize: string;
    target?: { chatId: number; threadId?: number };
    replyMarkup?: {
      inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
    };
  };
  assert.equal(finalDelivery.finalize, "Choose one:");
  assert.deepEqual(finalDelivery.target, { chatId: 1, threadId: 42 });
  assert.equal(
    finalDelivery.replyMarkup?.inline_keyboard?.[0]?.[0]?.text,
    "Continue",
  );
  assert.match(
    finalDelivery.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? "",
    /^tgbtn:/,
  );
});

test("Agent end runtime passes assistant button markup to final text delivery", async () => {
  const events: unknown[] = [];
  const replyMarkup = {
    inline_keyboard: [[{ text: "Continue", callback_data: "btn:1" }]],
  };
  const turn: PendingTelegramTurn = createQueueTestPromptTurn();
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: {
      text: 'Answer\n\n<!-- telegram_button value="Continue" -->',
    },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown, _replyTo, options) => {
      events.push({ finalize: markdown, replyMarkup: options?.replyMarkup });
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: () => ({ markdown: "Answer", replyMarkup }),
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "preview:Answer",
    { finalize: "Answer", replyMarkup },
    "preview:",
    "attachments",
    "dispatch",
  ]);
});

test("Agent end runtime splits assistant voice markup into text and voice delivery", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn();
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: {
      text: [
        "Full technical text.",
        "",
        '<!-- telegram_voice text="Short voice summary." lang="ru" rate="+20%" -->',
      ].join("\n"),
    },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown) => {
      events.push(`finalize:${markdown}`);
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: (markdown) => ({
      markdown: "Full technical text.",
      voiceText: markdown.includes("telegram_voice")
        ? "Short voice summary."
        : undefined,
      lang: "ru",
      rate: "+20%",
    }),
    sendOutboundReplyArtifacts: async (_turn, plan, options) => {
      events.push(
        `voice:${plan.voiceText}:${plan.lang}:${plan.rate}:${options?.replyToPrompt}`,
      );
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "preview:Full technical text.",
    "finalize:Full technical text.",
    "preview:",
    "voice:Short voice summary.:ru:+20%:false",
    "attachments",
    "dispatch",
  ]);
});

test("Agent end transparently intercepts text reply for voice-preferred turn", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = {
    ...createQueueTestPromptTurn(),
    voiceReplyPreferred: true,
  };
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "Hello from voice reply" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => {
      events.push("preview");
    },
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("text");
    },
    sendTextReply: async () => {
      events.push("fallback");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: (markdown) => ({
      markdown,
    }),
    sendOutboundReplyArtifacts: async (_turn, plan, options) => {
      events.push(`voice:${plan.voiceText}:${options?.replyToPrompt}`);
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "clear",
    "voice:Hello from voice reply:true",
    "attachments",
    "dispatch",
  ]);
});

test("Agent end falls back to text when voice handler throws in always mode", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = {
    ...createQueueTestPromptTurn(),
    voiceReplyRequired: true,
  };
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "Fallback text reply" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => {
      events.push("preview");
    },
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async (_chatId, _replyToMessageId, markdown) => {
      events.push(`text:${markdown}`);
    },
    sendTextReply: async () => {
      events.push("fallback");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: (markdown) => ({ markdown }),
    sendOutboundReplyArtifacts: async () => {
      throw new Error("TTS service unavailable");
    },
    recordRuntimeEvent: (category, error, _details) => {
      events.push(`error:${category}:${(error as Error).message}`);
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "clear",
    "error:delivery:TTS service unavailable",
    "text:Fallback text reply",
    "attachments",
    "dispatch",
  ]);
});

test("Agent end falls back to text when voice handler throws in voice-received mode", async () => {
  const events: unknown[] = [];
  const turn: PendingTelegramTurn = {
    ...createQueueTestPromptTurn(),
    voiceReplyPreferred: true,
  };
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "Fallback text reply" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => {
      events.push("preview");
    },
    finalizeMarkdownPreview: async () => {
      events.push("finalize");
      return true;
    },
    sendMarkdownReply: async (_chatId, _replyToMessageId, markdown) => {
      events.push(`text:${markdown}`);
    },
    sendTextReply: async () => {
      events.push("fallback");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
    planOutboundReply: (markdown) => ({ markdown }),
    sendOutboundReplyArtifacts: async () => {
      throw new Error("TTS service unavailable");
    },
    recordRuntimeEvent: (category, error, _details) => {
      events.push(`error:${category}:${(error as Error).message}`);
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "clear",
    "error:delivery:TTS service unavailable",
    "text:Fallback text reply",
    "attachments",
    "dispatch",
  ]);
});

for (const scenario of [
  "explicit-voice-markup",
  "no-planner",
  "text-and-voice",
  "voice-replies",
  "whitespace-only",
  "undefined-plan-fallback",
] as const) {
  test(`Agent end voice-interception policy handles ${scenario}`, async () => {
    const events: string[] = [];
    const turn: PendingTelegramTurn = {
      ...createQueueTestPromptTurn(),
      ...(scenario === "voice-replies" || scenario === "whitespace-only" || scenario === "undefined-plan-fallback"
        ? { voiceReplyPreferred: true }
        : { voiceReplyRequired: true }),
    };
    const text = scenario === "whitespace-only" ? "   \n\t  "
      : scenario === "undefined-plan-fallback" ? "Raw text fallback"
      : scenario === "explicit-voice-markup" ? "Hello with explicit voice"
      : "Hello world";
    const planOutboundReply = scenario === "no-planner" || scenario === "whitespace-only" ? undefined
      : scenario === "explicit-voice-markup" ? () => ({ markdown: "", voiceText: "Explicit voice text" })
      : scenario === "text-and-voice" ? (raw: string) => ({ markdown: raw, voiceText: raw })
      : scenario === "voice-replies" ? (raw: string) => ({ markdown: raw, voiceReplies: [{ text: raw, lang: "en" }] })
      : () => undefined as any;
    await handleTelegramAgentEndRuntime({
      turn,
      assistant: { text },
      foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => { events.push("reset"); },
      updateStatus: () => { events.push("status"); },
      clearPreview: async () => { events.push("clear"); },
      setPreviewPendingText: () => { events.push("preview"); },
      finalizeMarkdownPreview: async (_chatId, _text, replyToMessageId) => {
        events.push(`finalize:${replyToMessageId}`);
        return true;
      },
      sendMarkdownReply: async () => { events.push("text"); },
      sendTextReply: async () => { events.push("fallback"); },
      sendQueuedAttachments: async () => { events.push("attachments"); },
      ...(planOutboundReply ? { planOutboundReply } : {}),
      sendOutboundReplyArtifacts: async (_turn, reply, options) => {
        events.push(reply.voiceReplies
          ? `voiceReplies:${reply.voiceReplies.length}:replyToPrompt=${options?.replyToPrompt}`
          : `voice:${reply.voiceText}:replyToPrompt=${options?.replyToPrompt}`);
      },
      recordRuntimeEvent: () => {},
      dispatchNextQueuedTelegramTurn: () => { events.push("dispatch"); },
    });
    if (scenario === "explicit-voice-markup") {
      assert.deepEqual(events, ["reset", "status", "clear", "voice:Explicit voice text:replyToPrompt=true", "attachments", "dispatch"]);
    } else if (scenario === "no-planner" || scenario === "whitespace-only") {
      assert.equal(events.some(event => event.startsWith("voice")), false);
    } else if (scenario === "text-and-voice") {
      assert.ok(events.some(event => event.startsWith("finalize:")));
      assert.ok(events.includes("voice:Hello world:replyToPrompt=false"));
    } else if (scenario === "voice-replies") {
      assert.ok(events.includes("voiceReplies:1:replyToPrompt=false"));
    } else {
      assert.ok(events.includes("voice:Raw text fallback:replyToPrompt=true"));
    }
  });
}

for (const richAttachment of [false, true]) {
  test(`Queued ${richAttachment ? "Rich attachment" : "text"} final cannot await or mutate a successor's preview`, async () => {
    const publication = createTelegramActivityPublicationRuntime();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocker = publication.enqueue(async () => { await gate; });
    const effects: string[] = [];
    const preview = createTelegramAssistantPreviewRuntime<{ text: string }>({
      getActiveTurn: () => ({ chatId: 7 }), isAssistantMessage: () => true,
      getMessageText: (message) => message.text, sendDraft: async () => {},
      sendMarkdownReply: async (_chat, _reply, text) => { effects.push(text); return 1; },
    });
    const prepared = createTelegramOutboundTextPreviewRuntime({
      finalizeMarkdownPreview: preview.finalizeMarkdown,
      preparePreviewDelivery: preview.prepareDelivery,
      execCommand: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
    });
    preview.resetState();
    let oldFinal: Promise<void> | undefined;
    let completed = false;
    await handleTelegramAgentEndRuntime({
      turn: { ...createQueueTestPromptTurn(), queuedAttachments: richAttachment ? [{ path: "/fixture/photo.png", fileName: "photo.png" }] : [] },
      assistant: { text: "A final" }, foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => {}, updateStatus: () => {}, dispatchNextQueuedTelegramTurn: () => {},
      preparePreviewDelivery: prepared.preparePreviewDelivery,
      finalizeMarkdownPreview: prepared.finalizeMarkdownPreview,
      clearPreview: preview.clear, setPreviewPendingText: preview.setPendingText,
      scheduleActiveTurnDelivery: (task) => { oldFinal = publication.enqueue(task).then(() => { completed = true; }); },
      sendMarkdownReply: async (_chat, _reply, text) => { effects.push(text); },
      sendRichAttachmentReply: richAttachment ? async () => { effects.push("A attachment"); return true; } : undefined,
      sendTextReply: async () => { assert.fail("Unexpected notice"); }, sendQueuedAttachments: async () => {},
    });
    preview.resetState();
    await preview.onMessageUpdate({ message: { text: "B checkpoint" } });
    await preview.flush(7);
    const nextPreparation = preview.preparePublication()!;
    const nextPublication = publication.enqueue(async () => {
      await nextPreparation.wait(); effects.push("B checkpoint");
    }).finally(nextPreparation.settle);
    await preview.onMessageStart({ message: { text: "" } });
    preview.setPendingText("B next draft");
    const successor = preview.getState();
    try {
      release(); await blocker;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(completed, true, "Old final must not wait for the publication behind itself");
      await oldFinal; await nextPublication;
      assert.deepEqual(effects, [richAttachment ? "A attachment" : "A final", "B checkpoint"]);
      assert.equal(preview.getState(), successor);
      assert.equal(successor?.pendingText, "B next draft");
      assert.notEqual(successor?.sealed, true);
    } finally {
      release(); nextPreparation.settle();
      await oldFinal; await nextPublication; preview.invalidate(); publication.reset();
    }
  });
}

for (const stopReason of ["error", "aborted"] as const) {
for (const replacement of ["none", "preview", "authority"] as const) {
for (const timing of ["queued", "flushing"] as const) {
  test(`Terminal ${stopReason} preview cleanup stays background with ${replacement} replacement while ${timing}`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = true;
    const effects: string[] = [];
    // A real issued draft whose request is still in flight: the draft send waits on the gate, the clear is recorded.
    const preview = createTelegramPreviewController({ minDraftIntervalMs: 0,
      sendDraft: async (_chat, _draft, text) => { if (text !== undefined) { await gate; return; } effects.push("clear"); } });
    preview.resetState(); preview.setPendingText("Draft in flight");
    const inFlight = preview.flush(7);
    const original = preview.getState()!;
    assert.equal(original.draftId, 1); assert.equal(preview.isFlushing(), true);
    let task: (() => Promise<void>) | undefined;
    let delivery: Promise<void> | undefined;
    let hook: Promise<void> | undefined;
    let settled = false;
    try {
      hook = handleTelegramAgentEndRuntime({
        turn: createQueueTestPromptTurn(),
        assistant: { text: "", stopReason, errorMessage: stopReason === "error" ? "fixture failure" : undefined },
        foldQueuedPromptsIntoHistory: false,
        resetRuntimeState: () => {}, updateStatus: () => {}, dispatchNextQueuedTelegramTurn: () => {},
        isTurnTransportActive: () => active,
        scheduleActiveTurnDelivery: (work) => { task = work; },
        preparePreviewClear: preview.prepareClear, clearPreview: preview.clear,
        setPreviewPendingText: preview.setPendingText, finalizeMarkdownPreview: async () => false,
        sendMarkdownReply: async () => { assert.fail("Unexpected Markdown"); },
        sendTextReply: async () => { effects.push("error"); }, sendQueuedAttachments: async () => {},
      });
      void hook.then(() => { settled = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, true, "Lifecycle hook must not wait for the flush acknowledgement");
      await hook;
      assert.ok(task, "Lifecycle hook must schedule delivery before the flush acknowledgement");
      assert.deepEqual(effects, []);
      if (timing === "flushing") {
        delivery = task();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (replacement === "preview") preview.resetState();
      const next = preview.getState();
      if (replacement === "authority") active = false;
      if (timing === "queued") delivery = task();
      release();
      await delivery;
      assert.deepEqual(effects, [
        ...(replacement === "none" ? ["clear"] : []),
        ...(stopReason === "error" && replacement !== "authority" ? ["error"] : []),
      ]);
      assert.equal(preview.getState()?.id, replacement === "none" ? undefined : replacement === "preview" ? next?.id : original.id);
    } finally {
      release(); await hook; await delivery; await inFlight; preview.invalidate();
    }
  });
}
}
}

for (const uncertain of [false, true]) {
  test(`Voice final ${uncertain ? "uncertainty suppresses replay" : "synthesis failure permits fallback"} without poisoning publication`, async () => {
    const failure = new TelegramApiCommitUnknownError("sendVoice", new Error("Lost acknowledgement"));
    const effects: string[] = [];
    const diagnostics: unknown[] = [];
    const publication = createTelegramActivityPublicationRuntime();
    const disposeFirst = registerTelegramVoiceSynthesisProvider(async () => {
      if (!uncertain) throw new Error("Synthesis unavailable");
      return "/fixture/first.opus";
    });
    const disposeNext = registerTelegramVoiceSynthesisProvider(async () => "/fixture/next.opus");
    let delivery: Promise<void> | undefined;
    try {
      await handleTelegramAgentEndRuntime({
        turn: createQueueTestPromptTurn(),
        assistant: { text: "One logical answer" },
        foldQueuedPromptsIntoHistory: false,
        resetRuntimeState: () => {}, updateStatus: () => {},
        clearPreview: async () => {}, setPreviewPendingText: () => {}, finalizeMarkdownPreview: async () => false,
        scheduleActiveTurnDelivery: (task) => { delivery = publication.enqueue(task); },
        planOutboundReply: () => ({ markdown: "", voiceReplies: [{ text: "First part" }, { text: "Second part" }] }),
        sendMarkdownReply: async () => { effects.push("fallback"); },
        sendTextReply: async () => { effects.push("notice"); },
        sendQueuedAttachments: async () => { effects.push("attachments"); },
        dispatchNextQueuedTelegramTurn: () => { effects.push("dispatch"); },
        recordRuntimeEvent: (_category, error) => { diagnostics.push(error); },
        sendOutboundReplyArtifacts: createTelegramOutboundReplyArtifactSender({
          execCommand: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
          sendMultipart: async () => {
            effects.push("upload");
            if (uncertain) throw failure;
            return { message_id: 1 };
          },
        }),
      });
      await delivery;
      await publication.enqueue(async () => { effects.push("later"); });
      assert.deepEqual(effects, uncertain
        ? ["upload", "dispatch", "later"]
        : ["upload", "upload", "attachments", "dispatch", "later"]);
      assert.deepEqual(diagnostics, uncertain ? [failure] : []);
    } finally {
      disposeFirst(); disposeNext(); publication.reset();
    }
  });
}

test("Agent end records event when voice fallback text delivery also fails", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = {
    ...createQueueTestPromptTurn(),
    voiceReplyRequired: true,
  };
  await handleTelegramAgentEndRuntime({
    turn,
    assistant: { text: "Fallback text reply" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => true,
    sendMarkdownReply: async () => {
      throw new Error("Text delivery also failed");
    },
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    planOutboundReply: (markdown) => ({ markdown }),
    sendOutboundReplyArtifacts: async () => {
      throw new Error("TTS service unavailable");
    },
    recordRuntimeEvent: (category, error, details) => {
      events.push(
        `error:${category}:${(error as Error).message}:${details?.phase ?? "none"}`,
      );
    },
    dispatchNextQueuedTelegramTurn: () => {},
  });
  assert.ok(events.some((e) => e.includes("voice-artifacts")));
  assert.ok(events.some((e) => e.includes("voice-fallback-text")));
});

test("Agent end skips voice artifact delivery for a text-only reply plan", async () => {
  const events: string[] = [];
  const textDeliveries: string[] = [];
  let artifactDeliveries = 0;
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn(),
    assistant: { text: "Plain text reply" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {},
    updateStatus: () => {},
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async (_chatId, markdown) => {
      textDeliveries.push(markdown);
      return true;
    },
    sendMarkdownReply: async (_chatId, _replyToMessageId, markdown) => {
      textDeliveries.push(markdown);
    },
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    planOutboundReply: (markdown) => ({ markdown }),
    sendOutboundReplyArtifacts: async () => {
      artifactDeliveries += 1;
    },
    recordRuntimeEvent: (category, error, details) => {
      events.push(
        `error:${category}:${(error as Error).message}:${details?.phase ?? "none"}`,
      );
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
  });
  assert.equal(artifactDeliveries, 0);
  assert.deepEqual(textDeliveries, ["Plain text reply"]);
  assert.deepEqual(events, ["dispatch"]);
});

test("Agent end runtime ignores stale status after typing cleanup", async () => {
  const events: string[] = [];
  await handleTelegramAgentEndRuntime({
    turn: undefined,
    assistant: {},
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    waitForTypingIdle: async () => {
      events.push("typing-idle");
    },
    updateStatus: () => {
      throw new Error("This extension ctx is stale after session replacement");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => true,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
  });

  assert.deepEqual(events, ["reset", "typing-idle", "dispatch"]);
});

test("Agent end runtime ignores stale status when session deactivates during typing cleanup", async () => {
  const events: string[] = [];
  let sessionActive = true;
  await handleTelegramAgentEndRuntime({
    turn: undefined,
    assistant: {},
    foldQueuedPromptsIntoHistory: false,
    isSessionActive: () => sessionActive,
    resetRuntimeState: () => {
      events.push("reset");
    },
    waitForTypingIdle: async () => {
      events.push("typing-idle");
      sessionActive = false;
    },
    updateStatus: () => {
      events.push("status");
      throw new Error("This extension ctx is stale after session replacement");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async () => {},
    setPreviewPendingText: () => {},
    finalizeMarkdownPreview: async () => true,
    sendMarkdownReply: async () => {},
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
  });

  assert.deepEqual(events, ["reset", "typing-idle", "status", "dispatch"]);
});

test("Agent end runtime rejects non-stale status after typing cleanup", async () => {
  await assert.rejects(
    handleTelegramAgentEndRuntime({
      turn: undefined,
      assistant: {},
      foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => {},
      waitForTypingIdle: async () => {},
      updateStatus: () => {
        throw new Error("status update broke");
      },
      dispatchNextQueuedTelegramTurn: () => {},
      clearPreview: async () => {},
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => true,
      sendMarkdownReply: async () => {},
      sendTextReply: async () => {},
      sendQueuedAttachments: async () => {},
    }),
    /status update broke/,
  );
});

for (const scenario of ["replacement", "cleared", "local-to-telegram"] as const) {
  test(`Agent end hook fences ${scenario} during config loading`, async () => {
    const effects: string[] = [];
    const original = createQueueTestPromptTurn();
    const replacement = createQueueTestPromptTurn({ chatId: 9, replyToMessageId: 10 });
    let current: PendingTelegramTurn | undefined = scenario === "local-to-telegram" ? undefined : original;
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const hook = createTelegramAgentEndHook<PendingTelegramTurn, { id: string }, string>({
      loadConfig: async () => { markStarted(); await gate; },
      getActiveTurn: () => current,
      extractAssistant: () => ({ text: "Old final" }),
      getFoldQueuedPromptsIntoHistory: () => false,
      resetRuntimeState: () => { effects.push("reset"); current = undefined; },
      updateStatus: () => { effects.push("status"); },
      dispatchNextQueuedTelegramTurn: () => { effects.push("dispatch"); },
      requestDeferredDispatchNextQueuedTelegramTurn: () => { effects.push("schedule"); },
      clearPreview: async () => { effects.push("clear"); },
      setPreviewPendingText: () => { effects.push("preview"); },
      finalizeMarkdownPreview: async () => { effects.push("finalize"); return true; },
      sendMarkdownReply: async () => { effects.push("markdown"); },
      sendTextReply: async () => { effects.push("text"); },
      sendQueuedAttachments: async () => { effects.push("attachments"); },
    });
    const ending = hook({ messages: ["Old final"] }, { id: "same-session" });
    try {
      await started;
      const expected = scenario === "cleared" ? undefined : replacement;
      current = expected;
      release();
      await ending;
      assert.deepEqual(effects, []);
      assert.equal(current, expected);
    } finally {
      release();
      await ending;
    }
  });
}

for (const outcome of ["final", "error", "empty", "replacement", "config-failure"] as const) {
  test(`Agent end reserves publication before config preparation: ${outcome}`, async () => {
    const publication = createTelegramActivityPublicationRuntime();
    const effects: string[] = [];
    let current = createQueueTestPromptTurn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hook = createTelegramAgentEndHook<PendingTelegramTurn, string, string>({
      loadConfig: async () => { await gate; if (outcome === "config-failure") throw new Error("config fixture"); },
      getActiveTurn: () => current,
      extractAssistant: () => outcome === "error"
        ? { stopReason: "error", errorMessage: "error" }
        : { text: outcome === "empty" ? "" : "final" },
      getFoldQueuedPromptsIntoHistory: () => false,
      resetRuntimeState: () => {},
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => {},
      requestDeferredDispatchNextQueuedTelegramTurn: () => {},
      reserveActiveTurnDelivery: () => {
        const slot = publication.reserve();
        return { schedule: (task) => { void slot.publish(task); }, cancel: slot.cancel };
      },
      clearPreview: async () => {},
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: async () => { effects.push("final"); },
      sendTextReply: async () => { effects.push("error"); },
      sendQueuedAttachments: async () => {},
    });
    const ending = hook({ messages: [] }, "session");
    const settled = outcome === "config-failure" ? assert.rejects(ending, /config fixture/) : ending;
    const later = publication.enqueue(async () => { effects.push("later"); });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(effects, outcome === "empty" ? ["later"] : []);
      if (outcome === "replacement") current = createQueueTestPromptTurn();
      release();
      await settled;
      await later;
      assert.deepEqual(effects, outcome === "final" || outcome === "error" ? [outcome, "later"] : ["later"]);
    } finally {
      release();
      await settled;
      publication.reset();
      await later;
    }
  });
}

test("Agent end hook binds assistant extraction and runtime ports", async () => {
  const events: string[] = [];
  const turn: PendingTelegramTurn = createQueueTestPromptTurn();
  const hook = createTelegramAgentEndHook<
    PendingTelegramTurn,
    { id: string },
    string
  >({
    getActiveTurn: () => turn,
    extractAssistant: (messages) => {
      events.push(`extract:${messages.join(",")}`);
      return { text: "final" };
    },
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: (ctx) => {
      events.push(`status:${ctx.id}`);
    },
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx.id}`);
    },
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      setTimeout(() => dispatch({ id: "ctx" }), 0);
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, markdown) => {
      events.push(`finalize:${markdown}`);
      return true;
    },
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async () => {
      events.push("unexpected:text");
    },
    sendQueuedAttachments: async () => {
      events.push("attachments");
    },
  });
  await hook({ messages: ["a", "b"] }, { id: "ctx" });
  assert.deepEqual(events, [
    "extract:a,b",
    "reset",
    "status:ctx",
    "preview:final",
    "finalize:final",
    "preview:",
    "attachments",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, [
    "extract:a,b",
    "reset",
    "status:ctx",
    "preview:final",
    "finalize:final",
    "preview:",
    "attachments",
    "dispatch:ctx",
  ]);
});

test("Agent end runtime renders the operation-aborted error as HTML", async () => {
  const events: string[] = [];
  await handleTelegramAgentEndRuntime({
    turn: {
      kind: "prompt",
      chatId: 1,
      replyToMessageId: 2,
      sourceMessageIds: [2],
      queueOrder: 1,
      queueLane: "default",
      laneOrder: 1,
      queuedAttachments: [],
      content: [{ type: "text", text: "prompt" }],
      historyText: "prompt",
      statusSummary: "prompt",
    },
    assistant: { stopReason: "error", errorMessage: "This operation was aborted" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => {
      events.push("reset");
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    clearPreview: async (chatId) => {
      events.push(`clear:${chatId}`);
    },
    setPreviewPendingText: () => {
      events.push("unexpected:preview");
    },
    finalizeMarkdownPreview: async () => true,
    sendMarkdownReply: async () => {
      events.push("unexpected:markdown");
    },
    sendTextReply: async (_chatId, _replyToMessageId, text, options) => {
      events.push(`text:${text}:${options?.parseMode ?? "plain"}`);
    },
    sendQueuedAttachments: async () => {
      events.push("unexpected:attachments");
    },
  });
  assert.deepEqual(events, [
    "reset",
    "status",
    "clear:1",
    "text:<b>⏹️ This operation was aborted.</b>:HTML",
    "dispatch",
  ]);
});

test("Next settlement announces an explicit aborted stop before the selected queued prompt", async () => {
  const events: string[] = [];
  const next = createQueueTestPromptTurn({
    chatId: 42,
    target: { chatId: 42, threadId: 7 },
    replyToMessageId: 99,
    content: [{ type: "text", text: "next prompt" }],
  });
  let queuedItems: TelegramQueueItem<string>[] = [next];
  const dispatch = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: () => events.push("queue-status"),
    sendTextReply: async (_chatId, replyToMessageId, text) => {
      events.push(`next:${replyToMessageId}:${text}`);
      return 100;
    },
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });
  dispatch.requestNextDispatchAnnouncement();
  await handleTelegramAgentEndRuntime({
    turn: createQueueTestPromptTurn({
      chatId: 42,
      replyToMessageId: 98,
      announceNextAbortOnEnd: true,
    }),
    assistant: { stopReason: "aborted" },
    foldQueuedPromptsIntoHistory: false,
    resetRuntimeState: () => events.push("reset"),
    updateStatus: () => events.push("turn-status"),
    dispatchNextQueuedTelegramTurn: () => dispatch.dispatchNext("ctx"),
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: () => events.push("unexpected:preview"),
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async () => events.push("unexpected:markdown"),
    sendTextReply: async (_chatId, replyToMessageId, text, options) => {
      events.push(`stop:${replyToMessageId}:${text}:${options?.parseMode ?? "plain"}`);
    },
    sendQueuedAttachments: async () => {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "reset",
    "turn-status",
    "clear",
    "stop:98:<b>⏹️ This operation was aborted.</b>:HTML",
    "queue-status",
    "next:99:<b>⏩ Dispatching next queued turn.</b>",
    "items:1",
    "start",
    "send",
  ]);
});

for (const [label, assistant] of [
  ["explicit aborted stop", { stopReason: "aborted" }],
  ["legacy abort error", { stopReason: "error", errorMessage: "This operation was aborted" }],
] as const) {
  test(`Next settlement continues dispatch when its ${label} notice fails`, async () => {
    const events: string[] = [];
    await handleTelegramAgentEndRuntime({
      turn: createQueueTestPromptTurn({ announceNextAbortOnEnd: true }),
      assistant,
      foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => events.push("reset"),
      updateStatus: () => events.push("status"),
      dispatchNextQueuedTelegramTurn: () => events.push("dispatch"),
      clearPreview: async () => {
        events.push("clear");
      },
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: async () => {},
      sendTextReply: async () => {
        events.push("abort-notice");
        throw new Error("Telegram unavailable");
      },
      sendQueuedAttachments: async () => {},
      recordRuntimeEvent: (category, error, details) => {
        events.push(
          `${category}:${details?.phase}:${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });
    assert.deepEqual(events, [
      "reset",
      "status",
      "clear",
      "abort-notice",
      "dispatch:next-abort-announcement:Telegram unavailable",
      "dispatch",
    ]);
  });
}

test("Agent end plan classifies turn outcomes correctly", () => {
  const noTurnPlan = buildTelegramAgentEndPlan({
    hasTurn: false,
    foldQueuedPromptsIntoHistory: false,
    hasFinalText: false,
    hasQueuedAttachments: false,
  });
  assert.equal(noTurnPlan.kind, "no-turn");
  assert.equal(noTurnPlan.shouldDispatchNext, true);
  const abortedPlan = buildTelegramAgentEndPlan({
    hasTurn: true,
    stopReason: "aborted",
    foldQueuedPromptsIntoHistory: true,
    hasFinalText: false,
    hasQueuedAttachments: true,
  });
  assert.equal(abortedPlan.kind, "aborted");
  assert.equal(abortedPlan.shouldClearPreview, true);
  assert.equal(abortedPlan.shouldDispatchNext, false);
  assert.equal(abortedPlan.shouldSendAbortMessage, false);
  const nextAbortedPlan = buildTelegramAgentEndPlan({
    hasTurn: true,
    stopReason: "aborted",
    foldQueuedPromptsIntoHistory: false,
    hasFinalText: false,
    hasQueuedAttachments: false,
    announceNextAbortOnEnd: true,
  });
  assert.equal(nextAbortedPlan.shouldDispatchNext, true);
  assert.equal(nextAbortedPlan.shouldSendAbortMessage, true);
  const errorPlan = buildTelegramAgentEndPlan({
    hasTurn: true,
    stopReason: "error",
    foldQueuedPromptsIntoHistory: false,
    hasFinalText: false,
    hasQueuedAttachments: false,
  });
  assert.equal(errorPlan.kind, "error");
  assert.equal(errorPlan.shouldSendErrorMessage, true);
  const attachmentPlan = buildTelegramAgentEndPlan({
    hasTurn: true,
    foldQueuedPromptsIntoHistory: false,
    hasFinalText: false,
    hasQueuedAttachments: true,
  });
  assert.equal(attachmentPlan.kind, "attachments-only");
  assert.equal(attachmentPlan.shouldSendAttachmentNotice, true);
  const textPlan = buildTelegramAgentEndPlan({
    hasTurn: true,
    foldQueuedPromptsIntoHistory: false,
    hasFinalText: true,
    hasQueuedAttachments: false,
  });
  assert.equal(textPlan.kind, "text");
  assert.equal(textPlan.shouldClearPreview, false);
});

test("Agent start runtime consumes dispatched prompts and initializes active preview", () => {
  const events: string[] = [];
  const prompt: PendingTelegramTurn = createQueueTestPromptTurn();
  let queuedItems: TelegramQueueItem[] = [prompt];
  let activeTurn: PendingTelegramTurn | undefined;
  let dispatchPending = true;
  handleTelegramAgentStartRuntime({
    queuedItems,
    hasPendingDispatch: dispatchPending,
    hasActiveTurn: false,
    resetToolExecutions: () => {
      events.push("tools");
    },
    resetPendingModelSwitch: () => {
      events.push("switch");
    },
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    clearDispatchPending: () => {
      dispatchPending = false;
      events.push("dispatch:false");
    },
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    setActiveTurn: (turn) => {
      activeTurn = turn;
      events.push(`turn:${turn.replyToMessageId}`);
    },
    onPromptHandedOff: (turn) => {
      events.push(`handoff:${turn.replyToMessageId}`);
      throw new Error("journal unavailable");
    },
    recordRuntimeEvent: (category, _error, details) => {
      events.push(`${category}:${details?.phase}`);
    },
    createPreviewState: () => {
      events.push("preview");
    },
    startTypingLoop: () => {
      events.push("typing");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  assert.equal(dispatchPending, false);
  assert.deepEqual(queuedItems, []);
  assert.equal(activeTurn?.replyToMessageId, 2);
  assert.deepEqual(events, [
    "tools",
    "switch",
    "items:0",
    "dispatch:false",
    "turn:2",
    "handoff:2",
    "queue:prompt-handoff-receipt-settlement",
    "preview",
    "typing",
    "status",
  ]);
});

test("Agent lifecycle hooks bind start, end, and tool lifecycle ports", async () => {
  const events: string[] = [];
  let activeToolExecutions = 0;
  const turn: PendingTelegramTurn = createQueueTestPromptTurn({
    chatId: 7,
    replyToMessageId: 8,
    sourceMessageIds: [8],
    content: [],
    historyText: "turn",
    statusSummary: "turn",
  });
  let activeTurn: PendingTelegramTurn | undefined;
  const hooks = createTelegramAgentLifecycleHooks<
    PendingTelegramTurn,
    string,
    { role: string; content?: unknown[] }
  >({
    setAbortHandler: (ctx) => {
      events.push(`abort:set:${ctx}`);
    },
    getQueuedItems: () => [turn],
    hasPendingDispatch: () => true,
    hasActiveTurn: () => !!activeTurn,
    resetToolExecutions: () => {
      activeToolExecutions = 0;
      events.push("tools:reset");
    },
    resetPendingModelSwitch: () => {
      events.push("switch:reset");
    },
    setQueuedItems: (items) => {
      events.push(`queued:${items.length}`);
    },
    clearDispatchPending: () => {
      events.push("dispatch:clear");
    },
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    setActiveTurn: (nextTurn) => {
      activeTurn = nextTurn;
      events.push(`active:${nextTurn.chatId}`);
    },
    createPreviewState: () => {
      events.push("preview:create");
    },
    startTypingLoop: (ctx) => {
      events.push(`typing:${ctx}`);
    },
    updateStatus: (ctx) => {
      events.push(`status:${ctx}`);
    },
    getActiveTurn: () => activeTurn,
    extractAssistant: () => ({ text: "done" }),
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => {
      activeTurn = undefined;
      events.push("runtime:reset");
    },
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx}`);
    },
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      setTimeout(() => dispatch("ctx"), 0);
    },
    clearPreview: async () => {
      events.push("preview:clear");
    },
    setPreviewPendingText: (text) => {
      events.push(`pending:${text}`);
    },
    finalizeMarkdownPreview: async () => false,
    sendMarkdownReply: async (_chatId, _replyToMessageId, text) => {
      events.push(`markdown:${text}`);
    },
    sendTextReply: async () => {},
    sendQueuedAttachments: async () => {},
    getActiveToolExecutions: () => activeToolExecutions,
    setActiveToolExecutions: (count) => {
      activeToolExecutions = count;
      events.push(`tools:${count}`);
    },
    triggerPendingModelSwitchAbort: (ctx) => {
      events.push(`switch:abort:${ctx}`);
    },
  });
  await hooks.onAgentStart(undefined, "ctx");
  hooks.onToolExecutionStart();
  hooks.onToolExecutionEnd(undefined, "ctx");
  await hooks.onAgentEnd({ messages: [] }, "ctx");
  assert.deepEqual(events, [
    "abort:set:ctx",
    "tools:reset",
    "switch:reset",
    "queued:0",
    "dispatch:clear",
    "active:7",
    "preview:create",
    "typing:ctx",
    "status:ctx",
    "tools:1",
    "tools:0",
    "switch:abort:ctx",
    "runtime:reset",
    "status:ctx",
    "pending:done",
    "preview:clear",
    "markdown:done",
    "pending:",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, [
    "abort:set:ctx",
    "tools:reset",
    "switch:reset",
    "queued:0",
    "dispatch:clear",
    "active:7",
    "preview:create",
    "typing:ctx",
    "status:ctx",
    "tools:1",
    "tools:0",
    "switch:abort:ctx",
    "runtime:reset",
    "status:ctx",
    "pending:done",
    "preview:clear",
    "markdown:done",
    "pending:",
    "dispatch:ctx",
  ]);
});

test("Agent lifecycle retains retryable errors until recovery or settlement", async () => {
  const events: string[] = [];
  const turn = createQueueTestPromptTurn({ chatId: 7, replyToMessageId: 8 });
  let activeTurn: PendingTelegramTurn | undefined = turn;
  const hooks = createTelegramAgentLifecycleHooks<
    PendingTelegramTurn,
    string,
    { result: "error" | "success" }
  >({
    setAbortHandler: () => {},
    getQueuedItems: () => [],
    hasPendingDispatch: () => false,
    hasActiveTurn: () => !!activeTurn,
    resetToolExecutions: () => {},
    resetPendingModelSwitch: () => {},
    setQueuedItems: () => {},
    clearDispatchPending: () => {},
    setFoldQueuedPromptsIntoHistory: () => {},
    setActiveTurn: (nextTurn) => {
      activeTurn = nextTurn;
    },
    createPreviewState: () => {},
    startTypingLoop: () => {},
    updateStatus: () => {},
    getActiveTurn: () => activeTurn,
    extractAssistant: ([message]) =>
      message?.result === "success"
        ? { text: "Recovered answer" }
        : { stopReason: "error", errorMessage: "WebSocket error" },
    getFoldQueuedPromptsIntoHistory: () => false,
    resetRuntimeState: () => {
      activeTurn = undefined;
      events.push("reset");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    requestDeferredDispatchNextQueuedTelegramTurn: (dispatch) => {
      dispatch("ctx");
    },
    clearPreview: async () => {
      events.push("clear");
    },
    setPreviewPendingText: (text) => {
      events.push(`preview:${text}`);
    },
    finalizeMarkdownPreview: async (_chatId, text) => {
      events.push(`final:${text}`);
      return true;
    },
    sendMarkdownReply: async () => {},
    sendTextReply: async (_chatId, _replyToMessageId, text) => {
      events.push(`error:${text}`);
    },
    sendQueuedAttachments: async () => {},
    getActiveToolExecutions: () => 0,
    setActiveToolExecutions: () => {},
    triggerPendingModelSwitchAbort: () => {},
    recordRuntimeEvent: (category, _error, details) => {
      events.push(`${category}:${details?.phase}`);
    },
  });

  await hooks.onAgentEnd({ messages: [{ result: "error" }] }, "ctx");
  assert.equal(activeTurn?.replyToMessageId, 8);
  assert.deepEqual(events, ["provider-retry:retained"]);

  await hooks.onAgentEnd({ messages: [{ result: "success" }] }, "ctx");
  assert.equal(activeTurn, undefined);
  assert.deepEqual(events, [
    "provider-retry:retained",
    "provider-retry:recovered",
    "reset",
    "preview:Recovered answer",
    "final:Recovered answer",
    "preview:",
    "dispatch",
  ]);

  activeTurn = turn;
  events.length = 0;
  await hooks.onAgentEnd({ messages: [{ result: "error" }] }, "ctx");
  await hooks.onAgentSettled({}, "ctx");
  assert.equal(activeTurn, undefined);
  assert.deepEqual(events, [
    "provider-retry:retained",
    "provider-retry:settled-failure",
    "reset",
    "clear",
    "error:<b>🛑 Agent stopped unexpectedly.</b>\n\n<code>WebSocket error</code>",
    "dispatch",
  ]);
  events.length = 0;
  await hooks.onAgentSettled({}, "ctx");
  assert.equal(events.length, 0);
  activeTurn = turn;
  await hooks.onAgentEnd({ messages: [{ result: "error" }] }, "ctx");
  const replacement = createQueueTestPromptTurn({ chatId: 99 });
  activeTurn = replacement;
  await hooks.onAgentSettled({}, "ctx");
  assert.equal(activeTurn, replacement, "An old error must not finalize a replacement turn");
  await hooks.onAgentEnd({ messages: [{ result: "error" }] }, "ctx");
  await hooks.onAgentSettled({ aborted: true }, "ctx");
  assert.equal(activeTurn, undefined);
  assert.equal(events.some(event => event.startsWith("error:")), false);
});

test("Terminal notices preserve an unfamiliar diagnostic without forwarding private material", () => {
  for (const [detail, reason] of [
    ["You have hit your ChatGPT usage limit (plus).", "usage limit reached"],
    ["insufficient_quota", "usage limit reached"],
    ["rate_limit_exceeded", "rate limit reached"],
    ["Provider finish_reason: content_filter", "safety policy restriction"],
    ["Your request was flagged for potential cybersecurity risk", "safety policy restriction"],
    ["invalid_api_key", "authentication failed"],
  ] as const) assert.equal(formatTelegramAgentFailure(`${detail}: <secret> user payload`), `<b>🛑 Agent stopped: ${reason}.</b>`);
  const generic = "<b>🛑 Agent stopped unexpectedly.</b>";
  for (const detail of [undefined, "", "unknown error: <sensitive>", "Bearer SECRET", "Authorization: Basic abc",
    "upstream failed: sk-testkey", "token: abc", "Request body: confidential", "prompt: do not copy", "failed: /home/alice/private",
    "failure at https://example.org", "alice@example.org", "oops\u202eabc", "x".repeat(513), "{broken", "<!-- telegram_button Leak -->"])
    assert.equal(formatTelegramAgentFailure(detail), generic);
  const diagnostic = "WebSocket connection closed before the response was completed.";
  for (const detail of [diagnostic, `\u001b[31m${diagnostic}\u001b[0m\nPrompt: hidden`,
    JSON.stringify({ error: { message: diagnostic }, request: { token: "hidden" } })])
    assert.equal(formatTelegramAgentFailure(detail), `${generic}\n\n<code>${diagnostic}</code>`);
  assert.equal(formatTelegramAgentFailure("Read & write failed"), `${generic}\n\n<code>Read &amp; write failed</code>`);
  assert.equal(formatTelegramAgentFailure('OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","message":"Try again in 15 minutes."},"prompt":"hidden"}'),
    "<b>🛑 Agent stopped: rate limit reached.</b>\n\n<code>HTTP 429: Try again in 15 minutes.</code>");
  assert.equal(formatTelegramAgentFailure('503: {"message":"secret: abc"}'), `${generic}\n\n<code>HTTP 503</code>`);
  assert.equal(formatTelegramAgentFailure("You have hit your ChatGPT usage limit. Try again in 2 hours."),
    "<b>🛑 Agent stopped: usage limit reached.</b>\n\n<code>You have hit your ChatGPT usage limit. Try again in 2 hours.</code>");
  assert.equal(formatTelegramAgentFailure("This operation was aborted."), undefined);
});

test("Agent start hook binds abort handler and runtime ports", async () => {
  const events: string[] = [];
  const prompt: PendingTelegramTurn = createQueueTestPromptTurn();
  let queuedItems: TelegramQueueItem<{ abort: () => void }>[] = [prompt];
  const hook = createTelegramAgentStartHook<
    PendingTelegramTurn,
    { abort: () => void }
  >({
    setAbortHandler: (ctx) => {
      ctx.abort();
      events.push("abort-handler");
    },
    getQueuedItems: () => queuedItems,
    hasPendingDispatch: () => true,
    hasActiveTurn: () => false,
    resetToolExecutions: () => {
      events.push("tools");
    },
    resetPendingModelSwitch: () => {
      events.push("switch");
    },
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    clearDispatchPending: () => {
      events.push("dispatch:false");
    },
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    setActiveTurn: (turn) => {
      events.push(`turn:${turn.replyToMessageId}`);
    },
    onPromptHandedOff: (turn) => {
      events.push(`handoff:${turn.replyToMessageId}`);
    },
    createPreviewState: () => {
      events.push("preview");
    },
    startTypingLoop: () => {
      events.push("typing");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  await hook({}, { abort: () => events.push("abort") });
  assert.deepEqual(events, [
    "abort",
    "abort-handler",
    "tools",
    "switch",
    "items:0",
    "dispatch:false",
    "turn:2",
    "handoff:2",
    "preview",
    "typing",
    "status",
  ]);
});

test("Agent start plan consumes a dispatched prompt and resets transient flags", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const plan = buildTelegramAgentStartPlan({
    queuedItems: [promptItem],
    hasPendingDispatch: true,
    hasActiveTurn: false,
  });
  assert.equal(plan.activeTurn?.statusSummary, "prompt");
  assert.equal(plan.shouldClearDispatchPending, true);
  assert.equal(plan.shouldClearAbortHistory, false);
  assert.equal(plan.shouldResetPendingModelSwitch, true);
  assert.equal(plan.shouldResetToolExecutions, true);
  assert.deepEqual(plan.remainingItems, []);
});

test("Agent start plan clears stale abort-history mode for local prompts", () => {
  const promptItem: TelegramQueueItem = createQueueTestPromptTurn({
    queueOrder: 2,
    laneOrder: 2,
    historyText: "prompt history",
  });
  const plan = buildTelegramAgentStartPlan({
    queuedItems: [promptItem],
    hasPendingDispatch: false,
    hasActiveTurn: false,
  });
  assert.equal(plan.activeTurn, undefined);
  assert.equal(plan.shouldClearDispatchPending, false);
  assert.equal(plan.shouldClearAbortHistory, true);
  assert.deepEqual(plan.remainingItems, [promptItem]);
});

test("Tool execution runtimes update counts and trigger delayed aborts", () => {
  const events: string[] = [];
  let count = 0;
  handleTelegramToolExecutionStartRuntime({
    getActiveToolExecutions: () => count,
    setActiveToolExecutions: (nextCount) => {
      count = nextCount;
      events.push(`count:${nextCount}`);
    },
  });
  handleTelegramToolExecutionEndRuntime({
    getActiveToolExecutions: () => count,
    setActiveToolExecutions: (nextCount) => {
      count = nextCount;
      events.push(`count:${nextCount}`);
    },
    triggerPendingModelSwitchAbort: () => {
      events.push("abort");
    },
  });
  assert.equal(count, 0);
  assert.deepEqual(events, ["count:1", "count:0", "abort"]);
});

test("Tool execution hooks bind counter and pending model-switch abort ports", () => {
  let count = 0;
  const events: string[] = [];
  const hooks = createTelegramToolExecutionHooks<{ id: string }>({
    getActiveToolExecutions: () => count,
    setActiveToolExecutions: (nextCount) => {
      count = nextCount;
      events.push(`count:${nextCount}`);
    },
    triggerPendingModelSwitchAbort: (ctx) => {
      events.push(`abort:${ctx.id}`);
    },
  });
  hooks.onToolExecutionStart();
  hooks.onToolExecutionEnd({}, { id: "ctx" });
  assert.equal(count, 0);
  assert.deepEqual(events, ["count:1", "count:0", "abort:ctx"]);
});

test("Tool execution count helper tracks every active agent run", () => {
  assert.equal(
    getNextTelegramToolExecutionCount({
      currentCount: 0,
      event: "start",
    }),
    1,
  );
  assert.equal(
    getNextTelegramToolExecutionCount({
      currentCount: 1,
      event: "end",
    }),
    0,
  );
  assert.equal(
    getNextTelegramToolExecutionCount({
      currentCount: 0,
      event: "end",
    }),
    0,
  );
});

test("Dispatch readiness checker binds live guard ports", () => {
  let compactionInProgress = false;
  let activeTurn = false;
  let dispatchPending = false;
  const canDispatch = createTelegramDispatchReadinessChecker<{
    idle: boolean;
    pending: boolean;
  }>({
    isCompactionInProgress: () => compactionInProgress,
    hasActiveTurn: () => activeTurn,
    hasDispatchPending: () => dispatchPending,
    isIdle: (ctx) => ctx.idle,
    hasPendingMessages: (ctx) => ctx.pending,
  });
  assert.equal(canDispatch({ idle: true, pending: false }), true);
  dispatchPending = true;
  assert.equal(canDispatch({ idle: true, pending: false }), false);
  dispatchPending = false;
  compactionInProgress = true;
  assert.equal(canDispatch({ idle: true, pending: false }), false);
  compactionInProgress = false;
  activeTurn = true;
  assert.equal(canDispatch({ idle: true, pending: false }), false);
});

test("Dispatch is allowed only when every guard is clear", () => {
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: false,
      hasActiveTelegramTurn: false,
      hasPendingTelegramDispatch: false,
      isIdle: true,
      hasPendingMessages: false,
    }),
    true,
  );
});

test("Dispatch is blocked during compaction", () => {
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: true,
      hasActiveTelegramTurn: false,
      hasPendingTelegramDispatch: false,
      isIdle: true,
      hasPendingMessages: false,
    }),
    false,
  );
});

test("Dispatch is blocked while a Telegram turn is active or pending", () => {
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: false,
      hasActiveTelegramTurn: true,
      hasPendingTelegramDispatch: false,
      isIdle: true,
      hasPendingMessages: false,
    }),
    false,
  );
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: false,
      hasActiveTelegramTurn: false,
      hasPendingTelegramDispatch: true,
      isIdle: true,
      hasPendingMessages: false,
    }),
    false,
  );
});

test("Dispatch is blocked when pi is busy or has pending messages", () => {
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: false,
      hasActiveTelegramTurn: false,
      hasPendingTelegramDispatch: false,
      isIdle: false,
      hasPendingMessages: false,
    }),
    false,
  );
  assert.equal(
    canDispatchTelegramTurnState({
      compactionInProgress: false,
      hasActiveTelegramTurn: false,
      hasPendingTelegramDispatch: false,
      isIdle: true,
      hasPendingMessages: true,
    }),
    false,
  );
});

test("Session state applier syncs start and shutdown state through live stores", () => {
  const events: string[] = [];
  const applier = createTelegramSessionStateApplier<string, { id: string }>({
    setQueuedItems: (items) => {
      events.push(`items:${items.join(",")}`);
    },
    setCurrentModel: (model) => {
      events.push(`model:${model?.id ?? "none"}`);
    },
    setPendingModelSwitch: (selection) => {
      events.push(`pending:${selection ?? "none"}`);
    },
    syncCounters: (state) => {
      events.push(`counters:${state.nextQueuedTelegramItemOrder ?? "none"}`);
    },
    syncFlags: (state) => {
      events.push(`flags:${state.telegramTurnDispatchPending}`);
    },
  });
  applier.applyStartState({
    currentTelegramModel: { id: "model" },
    activeTelegramToolExecutions: 0,
    pendingTelegramModelSwitch: undefined,
    nextQueuedTelegramItemOrder: 3,
    nextQueuedTelegramControlOrder: 4,
    telegramTurnDispatchPending: false,
    compactionInProgress: false,
  });
  applier.applyShutdownState({
    queuedTelegramItems: ["a", "b"],
    nextQueuedTelegramItemOrder: 5,
    nextQueuedTelegramControlOrder: 6,
    currentTelegramModel: undefined,
    activeTelegramToolExecutions: 0,
    pendingTelegramModelSwitch: undefined,
    telegramTurnDispatchPending: true,
    compactionInProgress: false,
    foldQueuedPromptsIntoHistory: false,
  });
  assert.deepEqual(events, [
    "model:model",
    "pending:none",
    "counters:3",
    "flags:false",
    "items:a,b",
    "counters:5",
    "flags:true",
    "model:none",
    "pending:none",
  ]);
});

test("Session runtime helper runs shutdown side effects in order", async () => {
  const events: string[] = [];
  await shutdownTelegramSessionRuntime<string>({
    unbindDeferredDispatchContext: () => {
      events.push("unbind");
    },
    discardQueuedItems: () => {
      events.push("discard");
    },
    applyState: (state) => {
      events.push(`state:${state.queuedTelegramItems.length}`);
    },
    clearPendingMediaGroups: () => {
      events.push("media");
    },
    clearModelMenuState: () => {
      events.push("menus");
    },
    getActiveTurnChatId: () => 42,
    clearPreview: async (chatId) => {
      events.push(`preview:${chatId}`);
    },
    clearActiveTurn: () => {
      events.push("turn");
    },
    clearAbort: () => {
      events.push("abort");
    },
    stopPolling: async () => {
      events.push("polling");
    },
  });
  assert.deepEqual(events, [
    "unbind",
    "polling",
    "discard",
    "state:0",
    "media",
    "menus",
    "preview:42",
    "turn",
    "abort",
  ]);
});

test("Session shutdown does not clear replacement state after polling await", async () => {
  const events: string[] = [];
  let active = true;
  await shutdownTelegramSessionRuntime<string>({
    isSessionActive: () => active,
    unbindDeferredDispatchContext: () => events.push("unbind"),
    applyState: () => events.push("state"),
    clearPendingMediaGroups: () => events.push("media"),
    clearModelMenuState: () => events.push("menus"),
    getActiveTurnChatId: () => 42,
    clearPreview: async () => {
      events.push("preview");
    },
    clearActiveTurn: () => events.push("turn"),
    clearAbort: () => events.push("abort"),
    stopPolling: async () => {
      events.push("polling");
      active = false;
    },
  });

  assert.deepEqual(events, ["unbind", "polling"]);
});

test("Session shutdown bounds a stuck preview clear", async () => {
  const events: string[] = [];
  await shutdownTelegramSessionRuntime<string>({
    applyState: () => events.push("state"),
    clearPendingMediaGroups: () => events.push("media"),
    clearModelMenuState: () => events.push("menus"),
    getActiveTurnChatId: () => 42,
    clearPreview: () => new Promise<void>(() => {}),
    previewShutdownTimeoutMs: 5,
    clearActiveTurn: () => events.push("turn"),
    clearAbort: () => events.push("abort"),
    stopPolling: async () => {
      events.push("polling");
    },
  });

  assert.deepEqual(events, [
    "polling",
    "state",
    "media",
    "menus",
    "turn",
    "abort",
  ]);
});

test("Control queue controller appends and dispatches control items", () => {
  const events: string[] = [];
  const execute = async (): Promise<void> => {};
  const item = buildPendingTelegramControlItem({
    chatId: 1,
    replyToMessageId: 2,
    queueOrder: 3,
    laneOrder: 4,
    controlType: "status",
    statusSummary: "status",
    execute,
  });
  const controller = createTelegramControlQueueController<string>({
    appendControlItem: (nextItem, ctx) => {
      events.push(`append:${nextItem.controlType}:${ctx}`);
    },
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx}`);
    },
  });
  controller.enqueue(item, "ctx", () => {
    events.push("queued");
  });
  assert.deepEqual(events, ["append:status:ctx", "queued", "dispatch:ctx"]);
});

test("Prompt enqueue controller binds runtime ports to context", async () => {
  const events: string[] = [];
  let items: TelegramQueueItem<string>[] = [];
  const controller = createTelegramPromptEnqueueController<number, string>({
    getQueuedItems: () => items,
    setQueuedItems: (nextItems) => {
      items = nextItems;
      events.push(`items:${nextItems.length}`);
    },
    getFoldQueuedPromptsIntoHistory: () => false,
    setFoldQueuedPromptsIntoHistory: (fold) => {
      events.push(`fold:${fold}`);
    },
    hasPendingDispatch: () => false,
    prepareTurn: async ([message]) => () => ({
      kind: "prompt",
      chatId: 1,
      replyToMessageId: 2,
      queueOrder: message ?? 0,
      queueLane: "default",
      laneOrder: message ?? 0,
      statusSummary: `message ${message}`,
      sourceMessageIds: [message ?? 0],
      queuedAttachments: [],
      content: [{ type: "text", text: String(message) }],
      historyText: "",
    }),
    updateStatus: (ctx) => {
      events.push(`status:${ctx}`);
    },
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx}`);
    },
  });
  await controller.enqueue([7], "ctx", () => {
    events.push("queued:ctx");
  });
  assert.deepEqual(events, [
    "fold:false",
    "items:1",
    "queued:ctx",
    "status:ctx",
    "dispatch:ctx",
  ]);
});

for (const boundary of ["current", "before", "prepared", "built"] as const) {
  test(`Prompt enqueue per-call authority preserves unrelated physical queue and fold policy (${boundary})`, async () => {
    const old = createQueueTestPromptTurn({ queueOrder: 1 });
    const next = createQueueTestPromptTurn({ queueOrder: 2 });
    let items: TelegramQueueItem[] = [old], fold = true, current = boundary !== "before", admitted = 0, dispatch = 0;
    const controller = createTelegramPromptEnqueueController<number>({
      getQueuedItems: () => items, setQueuedItems: value => { items = value; },
      getFoldQueuedPromptsIntoHistory: () => fold, setFoldQueuedPromptsIntoHistory: value => { fold = value; },
      hasPendingDispatch: () => false,
      async prepareTurn() {
        if (boundary === "prepared") current = false;
        return history => {
          assert.deepEqual(history, []);
          if (boundary === "built") current = false;
          return next;
        };
      }, updateStatus() {}, dispatchNextQueuedTelegramTurn() { dispatch++; },
    });
    const enqueue = () => controller.enqueue([2], undefined, () => { admitted++; }, {
      preserveQueued: true, assertCurrent() { if (!current) throw new Error("Caller authority changed"); },
    });
    if (boundary === "current") await enqueue();
    else await assert.rejects(enqueue, /Caller authority changed/);
    assert.deepEqual(items, boundary === "current" ? [old, next] : [old]);
    assert.equal(fold, true);
    assert.equal(admitted, boundary === "current" ? 1 : 0);
    assert.equal(dispatch, boundary === "current" ? 1 : 0);
  });
}

test("Prompt enqueue never restores a head consumed during asynchronous construction", async () => {
  const prompts = [1, 2, 3, 4].map((id) => createQueueTestPromptTurn({
    replyToMessageId: id,
    sourceMessageIds: [id],
    queueOrder: id,
    laneOrder: id,
    admissionReceipts: [createTelegramQueueAdmissionReceipt({
      queueKind: "prompt", scope: "enqueue-race", sourceUpdateIds: [id],
    })!],
  }));
  let items: TelegramQueueItem[] = prompts.slice(0, 3);
  const building = Promise.withResolvers<() => PendingTelegramTurn>();
  const enqueue = enqueueTelegramPromptTurnRuntime([4], {
    getQueuedItems: () => items,
    setQueuedItems: (next) => { items = next; },
    getFoldQueuedPromptsIntoHistory: () => false,
    setFoldQueuedPromptsIntoHistory: () => {},
    hasPendingDispatch: () => false,
    prepareTurn: () => building.promise,
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => {},
  });
  const consumed = consumeDispatchedTelegramPrompt(items, true);
  assert.equal(consumed.activeTurn, prompts[0]);
  items = consumed.remainingItems;
  building.resolve(() => prompts[3]!);
  await enqueue;
  assert.deepEqual(items, prompts.slice(1));
});

test("Prompt enqueue preserves live mutations and folds only surviving original identities", async () => {
  for (const fold of [false, true]) {
    const first = createQueueTestPromptTurn({ queueOrder: 1 });
    const second = createQueueTestPromptTurn({ queueOrder: 2 });
    const oldControl = createQueueTestControlItem({ queueOrder: 3 });
    let items: TelegramQueueItem[] = [oldControl, first, second];
    const prepared = Promise.withResolvers<(history: PendingTelegramTurn[]) => PendingTelegramTurn>();
    const enqueue = enqueueTelegramPromptTurnRuntime([6], {
      getQueuedItems: () => items,
      setQueuedItems: (next) => { items = next; },
      getFoldQueuedPromptsIntoHistory: () => fold,
      setFoldQueuedPromptsIntoHistory: () => {},
      hasPendingDispatch: () => false,
      prepareTurn: () => prepared.promise,
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => {},
    });
    const edited: PendingTelegramTurn = {
      ...second, historyText: "edited", queueLane: "priority", laneOrder: 10,
      priorityEmoji: "👍", reactionSuppressionEmoji: "👎",
    };
    const lateControl = createQueueTestControlItem({ queueOrder: 4 });
    const latePrompt = createQueueTestPromptTurn({ queueOrder: 5 });
    const nextTurn = createQueueTestPromptTurn({ queueOrder: 6 });
    // The old head/control left while another input and a reaction updated the queue.
    items = [lateControl, edited, latePrompt];
    let folded: PendingTelegramTurn[] = [];
    prepared.resolve((history) => { folded = history; return nextTurn; });
    await enqueue;
    assert.deepEqual(folded, fold ? [edited] : []);
    assert.deepEqual(items, fold
      ? [lateControl, latePrompt, nextTurn]
      : [lateControl, edited, latePrompt, nextTurn]);
  }
});

test("Prompt enqueue runtime folds queued prompts into history", async () => {
  const events: string[] = [];
  const historyPrompt: PendingTelegramTurn = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [1],
    queueLane: "default" as const,
    content: [{ type: "text" as const, text: "history" }],
    historyText: "history",
    statusSummary: "history",
  });
  const controlItem = buildPendingTelegramControlItem({
    chatId: 1,
    replyToMessageId: 2,
    controlType: "status",
    queueOrder: 2,
    laneOrder: 0,
    statusSummary: "control",
    execute: async () => {},
  });
  const newPrompt = {
    ...historyPrompt,
    replyToMessageId: 3,
    sourceMessageIds: [3],
    queueOrder: 3,
    laneOrder: 3,
    historyText: "new",
    statusSummary: "new",
  };
  let queuedItems: TelegramQueueItem[] = [historyPrompt, controlItem];
  let foldHistory = true;
  await enqueueTelegramPromptTurnRuntime(["message"], {
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.map((item) => item.statusSummary).join(",")}`);
    },
    getFoldQueuedPromptsIntoHistory: () => foldHistory,
    setFoldQueuedPromptsIntoHistory: (fold) => {
      foldHistory = fold;
      events.push(`fold:${fold}`);
    },
    hasPendingDispatch: () => false,
    prepareTurn: async () => (historyTurns) => {
      events.push(
        `history:${historyTurns.map((turn) => turn.historyText).join(",")}`,
      );
      return newPrompt;
    },
    updateStatus: () => {
      events.push("status");
    },
    dispatchNextQueuedTelegramTurn: () => {
      events.push("dispatch");
    },
    onQueued: () => {
      events.push("queued");
    },
  });
  assert.equal(foldHistory, false);
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["control", "new"],
  );
  assert.deepEqual(events, [
    "fold:false",
    "history:history",
    "items:control,new",
    "queued",
    "status",
    "dispatch",
  ]);
});

test("Prompt enqueue failures preserve intervening queue changes without finalizing", async () => {
  for (const failure of ["build", "stale"] as const) {
    const old = createQueueTestPromptTurn({ queueOrder: 1 });
    const replacement = createQueueTestPromptTurn({ queueOrder: 2 });
    let items: TelegramQueueItem[] = [old];
    let current = true;
    let publications = 0;
    const prepared = Promise.withResolvers<(history: PendingTelegramTurn[]) => PendingTelegramTurn>();
    const enqueue = enqueueTelegramPromptTurnRuntime([3], {
      getQueuedItems: () => items,
      setQueuedItems: (next) => { items = next; publications += 1; },
      getFoldQueuedPromptsIntoHistory: () => true,
      setFoldQueuedPromptsIntoHistory: () => {},
      hasPendingDispatch: () => false,
      prepareTurn: () => prepared.promise,
      assertExecutionCurrent() {
        if (!current) throw new Error("stale generation");
      },
      onQueued: () => { publications += 1; },
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => { publications += 1; },
    });
    items = [replacement];
    if (failure === "build") prepared.reject(new Error("build failed"));
    else {
      current = false;
      prepared.resolve(() => { throw new Error("must not finalize stale turn"); });
    }
    await assert.rejects(enqueue, failure === "build" ? /build failed/ : /stale generation/);
    assert.deepEqual(items, [replacement]);
    assert.equal(publications, 0);
  }
});

test("Local agent start prevents stale abort-history mode from absorbing old queue", async () => {
  const events: string[] = [];
  const oldPrompt: PendingTelegramTurn = createQueueTestPromptTurn({
    replyToMessageId: 1,
    sourceMessageIds: [1],
    queueOrder: 1,
    laneOrder: 1,
    content: [{ type: "text", text: "old" }],
    historyText: "old",
    statusSummary: "old",
  });
  const newPrompt: PendingTelegramTurn = createQueueTestPromptTurn({
    replyToMessageId: 2,
    sourceMessageIds: [2],
    queueOrder: 2,
    laneOrder: 2,
    content: [{ type: "text", text: "new" }],
    historyText: "new",
    statusSummary: "new",
  });
  let queuedItems: TelegramQueueItem[] = [oldPrompt];
  let foldHistory = true;
  handleTelegramAgentStartRuntime({
    queuedItems,
    hasPendingDispatch: false,
    hasActiveTurn: false,
    resetToolExecutions: () => {},
    resetPendingModelSwitch: () => {},
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    clearDispatchPending: () => {},
    setFoldQueuedPromptsIntoHistory: (fold) => {
      foldHistory = fold;
      events.push(`fold:${fold}`);
    },
    setActiveTurn: () => {},
    createPreviewState: () => {},
    startTypingLoop: () => {},
    updateStatus: () => {},
  });
  await enqueueTelegramPromptTurnRuntime(["message"], {
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.map((item) => item.statusSummary).join(",")}`);
    },
    getFoldQueuedPromptsIntoHistory: () => foldHistory,
    setFoldQueuedPromptsIntoHistory: (fold) => {
      foldHistory = fold;
      events.push(`fold:${fold}`);
    },
    hasPendingDispatch: () => false,
    prepareTurn: async () => (historyTurns) => {
      events.push(`history:${historyTurns.length}`);
      return newPrompt;
    },
    updateStatus: () => {},
    dispatchNextQueuedTelegramTurn: () => {},
  });
  assert.equal(foldHistory, false);
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["old", "new"],
  );
  assert.deepEqual(events, [
    "fold:false",
    "fold:false",
    "history:0",
    "items:old,new",
  ]);
});

test("Control runtime runs the control item and always settles", async () => {
  const events: string[] = [];
  await executeTelegramControlItemRuntime(
    {
      kind: "control",
      controlType: "status",
      chatId: 1,
      replyToMessageId: 2,
      queueOrder: 1,
      queueLane: "control",
      laneOrder: 0,
      statusSummary: "status",
      execute: async () => {
        events.push("execute");
      },
    },
    {
      ctx: {},
      sendTextReply: async () => {
        events.push("reply");
        return undefined;
      },
      onSettled: (item) => {
        events.push(`settled:${item.controlType}`);
      },
    },
  );
  assert.deepEqual(events, ["execute", "settled:status"]);
});

test("Control runtime reports failures before settling", async () => {
  const events: string[] = [];
  await executeTelegramControlItemRuntime(
    {
      kind: "control",
      controlType: "model",
      chatId: 3,
      replyToMessageId: 4,
      queueOrder: 2,
      queueLane: "control",
      laneOrder: 1,
      statusSummary: "model",
      execute: async () => {
        throw new Error("boom");
      },
    },
    {
      ctx: {},
      sendTextReply: async (_chatId, _replyToMessageId, text) => {
        events.push(text);
        return undefined;
      },
      recordRuntimeEvent: (category, error, details) => {
        const message = error instanceof Error ? error.message : String(error);
        events.push(`${category}:${message}:${details?.controlType}`);
      },
      onSettled: (item) => {
        events.push(`settled:${item.controlType}`);
      },
    },
  );
  assert.deepEqual(events, [
    "control:boom:model",
    "Telegram control action failed: boom",
    "settled:model",
  ]);
});

test("Deferred queue dispatch uses only the bound session context", () => {
  const events: string[] = [];
  const callbacks: Array<() => void> = [];
  const clearedTimers: number[] = [];
  const runtime = createTelegramDeferredQueueDispatchRuntime<{ id: string }>({
    setTimer: (callback) => {
      callbacks.push(callback);
      return callbacks.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      clearedTimers.push(timer as unknown as number);
    },
  });
  runtime.request((ctx) => {
    events.push(`dispatch:${ctx.id}`);
  });
  assert.equal(callbacks.length, 0);
  runtime.bind({ id: "old" });
  runtime.request((ctx) => {
    events.push(`dispatch:${ctx.id}`);
  });
  runtime.unbind();
  callbacks[0]?.();
  runtime.bind({ id: "new" });
  runtime.request((ctx) => {
    events.push(`dispatch:${ctx.id}`);
  });
  callbacks[1]?.();
  assert.deepEqual(clearedTimers, [1]);
  assert.deepEqual(events, ["dispatch:new"]);
});

test("Deferred dispatch and watchdog contain callback and diagnostic failure", () => {
  let deferredCallback: (() => void) | undefined;
  const deferred = createTelegramDeferredQueueDispatchRuntime<string>({
    setTimer(callback) {
      deferredCallback = callback;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    recordRuntimeEvent() {
      throw new Error("diagnostic failed");
    },
  });
  deferred.bind("ctx");
  deferred.request(() => {
    throw new Error("dispatch failed");
  });
  assert.doesNotThrow(() => deferredCallback?.());

  const watchdog = createTelegramQueueDispatchWatchdogRuntime<string>({
    hasQueuedItems: () => true,
    dispatchNextQueuedTelegramTurn() {
      throw new Error("watchdog dispatch failed");
    },
    recordRuntimeEvent() {
      throw new Error("watchdog diagnostic failed");
    },
  });
  assert.doesNotThrow(() => watchdog.poke());
  watchdog.stop();
});

test("Queue dispatch watchdog retries dispatch for queued work", () => {
  const events: string[] = [];
  let hasQueuedItems = false;
  let intervalCallback: (() => void) | undefined;
  const watchdog = createTelegramQueueDispatchWatchdogRuntime<{ id: string }>({
    hasQueuedItems: () => hasQueuedItems,
    dispatchNextQueuedTelegramTurn: (ctx) => {
      events.push(`dispatch:${ctx.id}`);
    },
    setInterval: (callback) => {
      intervalCallback = callback;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: () => {
      events.push("clear");
    },
  });
  watchdog.start({ id: "ctx" });
  assert.deepEqual(events, []);
  hasQueuedItems = true;
  watchdog.poke();
  intervalCallback?.();
  assert.deepEqual(events, ["dispatch:ctx", "dispatch:ctx"]);
  watchdog.stop();
  assert.deepEqual(events, ["dispatch:ctx", "dispatch:ctx", "clear"]);
});

test("Dispatch controller skips inactive stale contexts before readiness checks", () => {
  const events: string[] = [];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => {
      events.push("unexpected:items");
      return [];
    },
    setQueuedItems: () => {
      events.push("unexpected:set");
    },
    canDispatch: () => {
      events.push("unexpected:can-dispatch");
      return true;
    },
    hasDispatchContext: () => false,
    updateStatus: () => {
      events.push("unexpected:status");
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => {},
    sendUserMessage: () => {},
    onPromptDispatchFailure: () => {},
  });
  controller.dispatchNext("stale");
  assert.deepEqual(events, []);
});

test("Dispatch controller drops stale transport work before sending the next prompt", () => {
  const stale = createQueueTestPromptTurn({ chatId: 1, replyToMessageId: 11 });
  stale.transportStamp = { profile: "a", generation: "epoch-a" };
  const current = createQueueTestPromptTurn({
    chatId: 2,
    replyToMessageId: 22,
  });
  current.transportStamp = { profile: "b", generation: "epoch-b" };
  let items: TelegramQueueItem<string>[] = [stale, current];
  const sent: number[] = [];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => items,
    setQueuedItems: (next) => {
      items = next;
    },
    canDispatch: () => true,
    isQueueItemTransportActive: (item) =>
      item.transportStamp?.profile === "b" &&
      item.transportStamp.generation === "epoch-b",
    updateStatus: () => {},
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => sent.push(chatId),
    sendUserMessage: () => {},
    onPromptDispatchFailure: () => {},
  });

  controller.dispatchNext("ctx");

  assert.deepEqual(sent, [2]);
  assert.deepEqual(items, [current]);
});

test("Dispatch preserves inactive durable work while sending current transport work", () => {
  const stale = createQueueTestPromptTurn({
    chatId: 1,
    replyToMessageId: 11,
    admissionReceipts: [
      {
        queueKind: "prompt",
        receiptId: "stale-receipt",
        sourceUpdateIds: [101],
      },
    ],
  });
  stale.transportStamp = { profile: "a", generation: "epoch-a" };
  const current = createQueueTestPromptTurn({
    chatId: 2,
    replyToMessageId: 22,
  });
  current.transportStamp = { profile: "b", generation: "epoch-b" };
  let items: TelegramQueueItem<string>[] = [stale, current];
  const sent: number[] = [];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => items,
    setQueuedItems: (next) => {
      items = next;
    },
    canDispatch: () => true,
    isQueueItemTransportActive: (item) =>
      item.transportStamp?.profile === "b" &&
      item.transportStamp.generation === "epoch-b",
    isQueueItemAdmissionReady: () => true,
    updateStatus: () => {},
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => sent.push(chatId),
    sendUserMessage: () => {},
    onPromptDispatchFailure: () => {},
  });

  controller.dispatchNext("ctx");

  assert.deepEqual(sent, [2]);
  assert.deepEqual(items, [current, stale]);
});

test("Dispatch runtime idles on none and executes control items directly", () => {
  const events: string[] = [];
  executeTelegramQueueDispatchPlan(
    { kind: "none", remainingItems: [] },
    {
      executeControlItem: () => {
        events.push("control");
      },
      onPromptDispatchStart: () => {
        events.push("prompt-start");
      },
      sendUserMessage: () => {
        events.push("prompt");
      },
      onPromptDispatchFailure: (message) => {
        events.push(`error:${message}`);
      },
      onIdle: () => {
        events.push("idle");
      },
    },
  );
  executeTelegramQueueDispatchPlan(
    {
      kind: "control",
      item: {
        kind: "control",
        controlType: "status",
        chatId: 1,
        replyToMessageId: 1,
        queueOrder: 1,
        queueLane: "control",
        laneOrder: 0,
        statusSummary: "status",
        execute: async () => {},
      },
      remainingItems: [],
    },
    {
      executeControlItem: () => {
        events.push("control");
      },
      onPromptDispatchStart: () => {
        events.push("prompt-start");
      },
      sendUserMessage: () => {
        events.push("prompt");
      },
      onPromptDispatchFailure: (message) => {
        events.push(`error:${message}`);
      },
      onIdle: () => {
        events.push("idle");
      },
    },
  );
  assert.deepEqual(events, ["idle", "control"]);
});

test("Dispatch runtime sends prompt turns as normal user messages with the exact typing target", () => {
  const events: string[] = [];
  const target = { chatId: 2, threadId: 42 };
  executeTelegramQueueDispatchPlan(
    {
      kind: "prompt",
      item: {
        kind: "prompt",
        chatId: 2,
        replyToMessageId: 3,
        sourceMessageIds: [3],
        queueOrder: 2,
        queueLane: "default",
        laneOrder: 2,
        queuedAttachments: [],
        content: [{ type: "text", text: "prompt" }],
        historyText: "prompt",
        statusSummary: "prompt",
        target,
      },
      remainingItems: [],
    },
    {
      executeControlItem: () => {
        events.push("control");
      },
      onPromptDispatchStart: (chatId, selectedTarget) => {
        assert.deepEqual(selectedTarget, target);
        events.push(`start:${chatId}`);
      },
      sendUserMessage: (_content, options) => {
        events.push(`send:${options?.deliverAs ?? "default"}`);
      },
      onPromptDispatchFailure: (message) => {
        events.push(`error:${message}`);
      },
      onIdle: () => {
        events.push("idle");
      },
    },
  );
  assert.deepEqual(events, ["start:2", "send:default"]);
});

test("Dispatch runtime commits durable prompt authority before model dispatch", () => {
  const events: string[] = [];
  executeTelegramQueueDispatchPlan(
    {
      kind: "prompt",
      item: {
        kind: "prompt",
        chatId: 2,
        replyToMessageId: 3,
        sourceMessageIds: [3],
        queueOrder: 2,
        queueLane: "default",
        laneOrder: 2,
        queuedAttachments: [],
        content: [{ type: "text", text: "prompt" }],
        historyText: "prompt",
        statusSummary: "prompt",
      },
      remainingItems: [],
    },
    {
      executeControlItem: () => {},
      onPromptDispatchStart: () => events.push("start"),
      commitPromptDispatch: () => {
        events.push("commit");
        return false;
      },
      sendUserMessage: () => events.push("send"),
      onPromptDispatchFailure: (message) => events.push(`error:${message}`),
      onIdle: () => {},
    },
  );
  assert.deepEqual(events, [
    "start",
    "commit",
    "error:Telegram prompt dispatch could not be committed durably.",
  ]);
});

test("Dispatch runtime reports send failures after durable commitment", () => {
  const events: string[] = [];
  executeTelegramQueueDispatchPlan(
    {
      kind: "prompt",
      item: {
        kind: "prompt",
        chatId: 2,
        replyToMessageId: 3,
        sourceMessageIds: [3],
        queueOrder: 2,
        queueLane: "default",
        laneOrder: 2,
        queuedAttachments: [],
        content: [{ type: "text", text: "prompt" }],
        historyText: "prompt",
        statusSummary: "prompt",
      },
      remainingItems: [],
    },
    {
      executeControlItem: () => {
        events.push("control");
      },
      onPromptDispatchStart: (chatId) => {
        events.push(`start:${chatId}`);
      },
      commitPromptDispatch: () => {
        events.push("commit");
        return true;
      },
      sendUserMessage: () => {
        throw new Error("boom");
      },
      onPromptDispatchFailure: (message) => {
        events.push(`error:${message}`);
      },
      onIdle: () => {
        events.push("idle");
      },
    },
  );
  assert.deepEqual(events, ["start:2", "commit", "error:boom"]);
});

for (const stage of ["start", "send"])
test(`Queue dispatch reports ${stage} failures to the restoration hook`, () => {
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "prompt",
      chatId: 2,
      replyToMessageId: 3,
      sourceMessageIds: [3],
      queueOrder: 2,
      queueLane: "default",
      laneOrder: 2,
      queuedAttachments: [],
      content: [{ type: "text", text: "prompt" }],
      historyText: "prompt",
      statusSummary: "prompt",
    },
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: (_ctx, error) => {
      events.push(`status:${error ?? "ok"}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => {
      events.push(`start:${chatId}`);
      if (stage === "start") throw new Error("boom");
    },
    sendUserMessage: () => {
      assert.equal(stage, "send");
      throw new Error("boom");
    },
    onPromptDispatchFailure: (_ctx, message) => {
      events.push(`failure:${message}`);
    },
  });
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["items:1", "start:2", "failure:boom"]);
  assert.equal(queuedItems.length, 1);
});

test("Queue dispatch announces the exact selected prompt before one dispatch", async () => {
  const events: string[] = [];
  let noticeOptions: unknown;
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn({
    chatId: 42,
    target: { chatId: 42, threadId: 7 },
    replyToMessageId: 99,
    content: [{ type: "text", text: "next prompt" }],
  })];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: () => events.push("status"),
    sendTextReply: async (chatId, replyToMessageId, text, options) => {
      noticeOptions = options;
      events.push(`notice:${chatId}:${replyToMessageId}:${options?.target?.threadId}:${text}`);
      return 100;
    },
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
    reconcileNextDispatchAnnouncementReplyOwnership: (item) => {
      events.push(`claim:${item.replyToMessageId}`);
    },
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  assert.deepEqual(noticeOptions, { target: { chatId: 42, threadId: 7 }, parseMode: "HTML" });
  assert.deepEqual(events, [
    "status",
    "notice:42:99:7:<b>⏩ Dispatching next queued turn.</b>",
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "status",
    "notice:42:99:7:<b>⏩ Dispatching next queued turn.</b>",
    "claim:99",
    "items:1",
    "start",
    "send",
  ]);
});

test("Queue dispatch cancellation removes only the pending next announcement", async () => {
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn()];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => {
      events.push("notice");
      return 100;
    },
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });
  controller.requestNextDispatchAnnouncement();
  controller.cancelNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["items:1", "start", "send"]);
});

test("Queue dispatch cancellation fences an in-flight next announcement", async () => {
  let releaseNotice!: () => void;
  const noticePending = new Promise<void>((resolve) => {
    releaseNotice = resolve;
  });
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn()];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => {
      events.push("notice");
      await noticePending;
      return 100;
    },
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  controller.cancelNextDispatchAnnouncement();
  releaseNotice();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["status", "notice"]);
  assert.equal(queuedItems.length, 1);
});

test("Queue dispatch does not start an announced prompt cleared while its notice is pending", async () => {
  const events: string[] = [];
  let releaseNotice!: () => void;
  const notice = new Promise<void>((resolve) => { releaseNotice = resolve; });
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn({
    chatId: 42,
    replyToMessageId: 99,
    content: [{ type: "text", text: "next prompt" }],
  })];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => { queuedItems = items; },
    canDispatch: () => true,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => { events.push("notice"); await notice; return 100; },
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  assert.equal(queuedItems.length, 1);
  queuedItems = [];
  releaseNotice();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["status", "notice", "status"]);
});

test("Queue dispatch binds a blocked announcement request to its selected item", () => {
  for (const clearBeforeReplacement of [false, true]) {
    const first = createQueueTestPromptTurn({ replyToMessageId: 1 });
    const second = createQueueTestPromptTurn({ replyToMessageId: 2 });
    const replacement = createQueueTestPromptTurn({ replyToMessageId: 3 });
    let queuedItems: TelegramQueueItem<string>[] = [first, second];
    let firstReady = false;
    const notices: number[] = [];
    let dispatches = 0;
    const controller = createTelegramQueueDispatchController<string>({
      getQueuedItems: () => queuedItems,
      setQueuedItems: (items) => { queuedItems = items; },
      canDispatch: () => true,
      isQueueItemAdmissionReady: (item) => item !== first || firstReady,
      updateStatus: () => {},
      sendTextReply: async (_chatId, replyToMessageId) => {
        notices.push(replyToMessageId);
        return 100;
      },
      onPromptDispatchStart: () => {},
      sendUserMessage: () => { dispatches += 1; },
      onPromptDispatchFailure: () => {},
    });
    controller.requestNextDispatchAnnouncement();
    controller.dispatchNext("ctx");
    assert.deepEqual(notices, []);
    queuedItems = clearBeforeReplacement ? [] : [second];
    controller.dispatchNext("ctx");
    if (clearBeforeReplacement) {
      queuedItems = [replacement];
      controller.dispatchNext("ctx");
    }
    assert.deepEqual(notices, []);
    assert.equal(dispatches, 1);
    firstReady = true;
  }
});

test("Queue dispatch revalidates readiness after its notice settles", async () => {
  let releaseNotice!: () => void;
  const notice = new Promise<void>((resolve) => { releaseNotice = resolve; });
  const item = createQueueTestPromptTurn();
  let queuedItems: TelegramQueueItem<string>[] = [item];
  let canDispatch = true;
  let mutationPending = false;
  let notices = 0;
  let dispatches = 0;
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => { queuedItems = items; },
    canDispatch: () => canDispatch,
    hasPendingInboundQueueMutationForItem: () => mutationPending,
    updateStatus: () => {},
    sendTextReply: async () => { notices += 1; await notice; return 100; },
    onPromptDispatchStart: () => {},
    sendUserMessage: () => { dispatches += 1; },
    onPromptDispatchFailure: () => {},
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  canDispatch = false;
  mutationPending = true;
  releaseNotice();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dispatches, 0);
  assert.deepEqual(queuedItems, [item]);
  canDispatch = true;
  mutationPending = false;
  controller.dispatchNext("ctx");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notices, 2);
  assert.equal(dispatches, 1);
});

test("Queue dispatch does not transfer a notice across an inactive transport drop", async () => {
  let releaseNotice!: () => void;
  const notice = new Promise<void>((resolve) => { releaseNotice = resolve; });
  const first = createQueueTestPromptTurn({ replyToMessageId: 1 });
  const second = createQueueTestPromptTurn({ replyToMessageId: 2 });
  let queuedItems: TelegramQueueItem<string>[] = [first];
  let firstTransportActive = true;
  const notices: number[] = [];
  let dispatches = 0;
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => { queuedItems = items; },
    canDispatch: () => true,
    isQueueItemTransportActive: (item) => item !== first || firstTransportActive,
    updateStatus: () => {},
    sendTextReply: async (_chatId, replyToMessageId) => {
      notices.push(replyToMessageId);
      await notice;
      return 100;
    },
    onPromptDispatchStart: () => {},
    sendUserMessage: () => { dispatches += 1; },
    onPromptDispatchFailure: () => {},
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  firstTransportActive = false;
  releaseNotice();
  await new Promise((resolve) => setImmediate(resolve));
  controller.dispatchNext("ctx");
  assert.deepEqual(queuedItems, []);
  queuedItems = [second];
  controller.dispatchNext("ctx");
  assert.deepEqual(notices, [1]);
  assert.equal(dispatches, 1);
});

test("Queue dispatch does not transfer a notice from an inactive head to retained work", async () => {
  for (const protectedByReceipt of [false, true]) {
    let releaseNotice!: () => void;
    const notice = new Promise<void>((resolve) => { releaseNotice = resolve; });
    const first = createQueueTestPromptTurn({
      replyToMessageId: 1,
      admissionReceipts: protectedByReceipt ? [{
        queueKind: "prompt",
        receiptId: "receipt-1",
        sourceUpdateIds: [1],
      }] : undefined,
    });
    const second = createQueueTestPromptTurn({ replyToMessageId: 2 });
    let queuedItems: TelegramQueueItem<string>[] = [first, second];
    let firstTransportActive = true;
    const notices: number[] = [];
    let dispatches = 0;
    const controller = createTelegramQueueDispatchController<string>({
      getQueuedItems: () => queuedItems,
      setQueuedItems: (items) => { queuedItems = items; },
      canDispatch: () => true,
      isQueueItemTransportActive: (item) => item !== first || firstTransportActive,
      updateStatus: () => {},
      sendTextReply: async (_chatId, replyToMessageId) => {
        notices.push(replyToMessageId);
        await notice;
        return 100;
      },
      onPromptDispatchStart: () => {},
      sendUserMessage: () => { dispatches += 1; },
      onPromptDispatchFailure: () => {},
    });
    controller.requestNextDispatchAnnouncement();
    controller.dispatchNext("ctx");
    firstTransportActive = false;
    releaseNotice();
    await new Promise((resolve) => setImmediate(resolve));
    controller.dispatchNext("ctx");
    assert.deepEqual(notices, [1]);
    assert.equal(dispatches, 1);
  }
});

test("Queue dispatch does not overwrite work appended while its notice is pending", async () => {
  let releaseNotice!: () => void;
  const notice = new Promise<void>((resolve) => { releaseNotice = resolve; });
  const first = createQueueTestPromptTurn({ content: [{ type: "text", text: "first" }] });
  const appended = createQueueTestPromptTurn({ content: [{ type: "text", text: "appended" }] });
  let queuedItems: TelegramQueueItem<string>[] = [first];
  let dispatches = 0;
  let notices = 0;
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => { queuedItems = items; },
    canDispatch: () => true,
    updateStatus: () => {},
    sendTextReply: async () => { notices += 1; await notice; return 100; },
    onPromptDispatchStart: () => {},
    sendUserMessage: () => { dispatches += 1; },
    onPromptDispatchFailure: () => {},
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  queuedItems = [first, appended];
  releaseNotice();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notices, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notices, 2);
  assert.equal(dispatches, 1);
  assert.deepEqual(queuedItems, [first, appended]);
});

test("Queue dispatch re-announces a reordered head before dispatch", async () => {
  let releaseFirstNotice!: () => void;
  const firstNotice = new Promise<void>((resolve) => { releaseFirstNotice = resolve; });
  const first = createQueueTestPromptTurn({ replyToMessageId: 1 });
  const second = createQueueTestPromptTurn({ replyToMessageId: 2 });
  let queuedItems: TelegramQueueItem<string>[] = [first, second];
  const notices: number[] = [];
  const dispatched: number[] = [];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => { queuedItems = items; },
    canDispatch: () => true,
    updateStatus: () => {},
    sendTextReply: async (_chatId, replyToMessageId) => {
      notices.push(replyToMessageId);
      if (notices.length === 1) await firstNotice;
      return 100;
    },
    onPromptDispatchStart: () => {},
    sendUserMessage: () => { dispatched.push(2); },
    onPromptDispatchFailure: () => {},
  });
  controller.requestNextDispatchAnnouncement();
  controller.dispatchNext("ctx");
  queuedItems = [second, first];
  releaseFirstNotice();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(notices, [1, 2]);
  assert.equal(dispatched.length, 1);
});

test("Queue dispatch waits for durable admission without dropping the head item", () => {
  const events: string[] = [];
  let ready = false;
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({
      admissionReceipts: [
        {
          queueKind: "prompt",
          receiptId: "receipt-1",
          sourceUpdateIds: [1],
        },
      ],
    }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    isQueueItemAdmissionReady: () => ready,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.equal(queuedItems.length, 1);
  assert.deepEqual(events, ["status"]);
  ready = true;
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["status", "items:1", "start", "send"]);
});

test("Queue dispatch retains reaction-suppressed prompts until their turn, then drops them", () => {
  const events: string[] = [];
  let canDispatch = false;
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({
      sourceMessageIds: [10],
      queueOrder: 1,
      laneOrder: 1,
      statusSummary: "priority-suppressed",
      queueLane: "priority",
      priorityEmoji: "👍",
      reactionSuppressionEmoji: "💩",
    }),
    createQueueTestPromptTurn({
      sourceMessageIds: [20],
      queueOrder: 2,
      laneOrder: 2,
      statusSummary: "ready",
    }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    canDispatch: () => canDispatch,
    onPromptSkipped: (item) => {
      events.push(`skip:${item.statusSummary}`);
      return true;
    },
    updateStatus: () => events.push("status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: (content) => {
      canDispatch = false;
      events.push(`send:${content[0]?.type}`);
    },
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["status"]);
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["priority-suppressed", "ready"],
  );

  canDispatch = true;
  controller.dispatchNext("ctx");
  assert.deepEqual(events, [
    "status",
    "skip:priority-suppressed",
    "start",
    "send:text",
  ]);
  assert.deepEqual(
    queuedItems.map((item) => item.statusSummary),
    ["ready"],
  );
  controller.dispatchNext("ctx");
  assert.deepEqual(events, [
    "status",
    "skip:priority-suppressed",
    "start",
    "send:text",
    "status",
  ]);
});

test("Queue dispatch retains a skipped head when durable settlement fails", () => {
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({ reactionSuppressionEmoji: "👎" }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    onPromptSkipped: () => false,
    updateStatus: (_ctx, error) => events.push(error ?? "status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.equal(queuedItems.length, 1);
  assert.deepEqual(events, [
    "Telegram skipped prompt could not be settled durably.",
  ]);
});

test("Queue dispatch removes each settled Skip before a later Skip fails", () => {
  const first = createQueueTestPromptTurn({
    replyToMessageId: 1,
    statusSummary: "first",
    reactionSuppressionEmoji: "👎",
  });
  const second = createQueueTestPromptTurn({
    replyToMessageId: 2,
    statusSummary: "second",
    reactionSuppressionEmoji: "👎",
  });
  let queuedItems: TelegramQueueItem<string>[] = [first, second];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    canDispatch: () => true,
    onPromptSkipped: (item) => item.statusSummary === "first",
    updateStatus: () => {},
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => {},
    sendUserMessage: () => {},
    onPromptDispatchFailure: () => {},
  });

  controller.dispatchNext("ctx");
  assert.deepEqual(queuedItems, [second]);
});

test("Queue dispatch contains thrown Skip settlement failures", () => {
  const item = createQueueTestPromptTurn({ reactionSuppressionEmoji: "👎" });
  let queuedItems: TelegramQueueItem<string>[] = [item];
  const events: string[] = [];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
    },
    canDispatch: () => true,
    onPromptSkipped: () => {
      throw new Error("journal publication failed");
    },
    updateStatus: (_ctx, error) => events.push(error ?? "status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => {},
    sendUserMessage: () => {},
    onPromptDispatchFailure: () => {},
    recordRuntimeEvent: (_category, error) => {
      events.push(error instanceof Error ? error.message : String(error));
    },
  });

  assert.doesNotThrow(() => controller.dispatchNext("ctx"));
  assert.deepEqual(queuedItems, [item]);
  assert.deepEqual(events, [
    "journal publication failed",
    "Telegram skipped prompt could not be settled durably.",
  ]);
});

test("Queue dispatch clears a suppressed final item without a model turn", () => {
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({ reactionSuppressionEmoji: "👎" }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["items:0", "status"]);
  assert.equal(countExecutableTelegramQueueItems(queuedItems), 0);
});

test("Queue dispatch waits for earlier pending inbound queue mutations", () => {
  const events: string[] = [];
  let pending = true;
  let queuedItems: TelegramQueueItem<string>[] = [createQueueTestPromptTurn()];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    hasPendingInboundQueueMutationForItem: () => pending,
    updateStatus: () => events.push("status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: () => events.push("start"),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["status"]);
  pending = false;
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["status", "items:1", "start", "send"]);
});

test("Queue dispatch scopes unresolved reaction dependencies to the governed item", () => {
  const events: string[] = [];
  let dependencyPending = true;
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestPromptTurn({
      replyToMessageId: 20,
      sourceMessageIds: [20],
      queueOrder: 1,
      laneOrder: 1,
      statusSummary: "independent",
    }),
    createQueueTestPromptTurn({
      replyToMessageId: 10,
      sourceMessageIds: [10],
      queueOrder: 2,
      laneOrder: 2,
      statusSummary: "governed",
    }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    hasPendingInboundQueueMutationForItem: (item) =>
      dependencyPending &&
      item.kind === "prompt" &&
      item.sourceMessageIds.includes(10),
    updateStatus: () => events.push("status"),
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) =>
      events.push(`start:${chatId}`),
    sendUserMessage: () => events.push("send"),
    onPromptDispatchFailure: () => events.push("failure"),
  });

  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["items:2", "start:1", "send"]);
  queuedItems = queuedItems.slice(1);
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["items:2", "start:1", "send", "status"]);
  dependencyPending = false;
  controller.dispatchNext("ctx");
  assert.deepEqual(events, [
    "items:2",
    "start:1",
    "send",
    "status",
    "items:1",
    "start:1",
    "send",
  ]);
});

test("Active-turn protection refuses before native dispatch or idle Steer receipt settlement", () => {
  for (const queueLane of ["default", "steer"] as const) {
    const target = { chatId: 7, threadId: 12 };
    const prompt = createQueueTestPromptTurn({ queueLane, chatId: target.chatId, target });
    const store = createTelegramQueueStore<string>([prompt]);
    let refuse = true;
    const events: string[] = [];
    const settle = () => { events.push("settle"); return true; };
    const dispatch = createTelegramQueueDispatchController<string>({ ...store,
      canDispatch: () => true, updateStatus: () => {}, sendTextReply: async () => {},
      acquireActiveTurnProtection: (requested) => {
        assert.deepEqual(requested, target);
        if (refuse) throw Error("retirement fenced");
        events.push("acquire");
        return () => { events.push("release"); };
      },
      steerDispatch: { commitPacket: settle }, commitPromptDispatch: settle,
      onPromptDispatchStart: () => { events.push("start"); },
      onPromptDispatchFailure: () => { events.push("failed"); },
      sendUserMessage: () => { events.push("send"); throw Error("native refusal"); },
    });
    dispatch.dispatchNext("ctx");
    assert.deepEqual(events, []);
    assert.deepEqual(store.getQueuedItems(), [prompt]);
    assert.equal(prompt.steerAttempted, undefined);
    refuse = false;
    dispatch.dispatchNext("ctx");
    assert.deepEqual(events, queueLane === "steer"
      ? ["acquire", "settle", "start", "send", "release", "failed"]
      : ["acquire", "start", "settle", "send", "release", "failed"]);
  }
});

for (const outcome of ["aborted", "retry-error", "skipped-publication"] as const) {
  test(`Active-turn protection survives ${outcome} and overlapping ownership`, async () => {
    const target = { chatId: 7, threadId: 12 };
    const first = createQueueTestPromptTurn({ queueLane: "steer", chatId: target.chatId, target });
    const second = createQueueTestPromptTurn({ chatId: target.chatId, target });
    const store = createTelegramQueueStore<string>([first, second]);
    const active = createTelegramActiveTurnStore();
    const live = new Set<number>();
    let next = 0;
    let pending = false;
    const start = () => handleTelegramAgentStartRuntime({
      queuedItems: store.getQueuedItems(), hasPendingDispatch: pending, hasActiveTurn: active.has(),
      setQueuedItems: store.setQueuedItems, setActiveTurn: active.set,
      clearDispatchPending: () => { pending = false; },
      resetToolExecutions: () => {}, resetPendingModelSwitch: () => {},
      setFoldQueuedPromptsIntoHistory: () => {}, createPreviewState: () => {},
      startTypingLoop: () => {}, updateStatus: () => {},
    });
    let submissions = 0;
    const dispatch = createTelegramQueueDispatchController<string>({ ...store,
      canDispatch: () => !pending && !active.has(), updateStatus: () => {}, sendTextReply: async () => {},
      acquireActiveTurnProtection: () => {
        const handle = ++next;
        live.add(handle);
        return () => { assert.ok(live.delete(handle)); };
      },
      steerDispatch: { commitPacket: () => true },
      onPromptDispatchStart: () => { pending = true; },
      onPromptDispatchFailure: () => assert.fail("No dispatch failure expected"),
      sendUserMessage: () => { submissions++; },
    });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let publication: Promise<void> | undefined;
    let deliveryCalls = 0;
    const deliver = async () => {
      deliveryCalls++;
      await gate;
      if (outcome === "retry-error") throw Error("delivery failed");
    };
    const hooks = createTelegramAgentLifecycleHooks<PendingTelegramTurn, string, string>({
      getQueuedItems: store.getQueuedItems, hasPendingDispatch: () => pending, hasActiveTurn: active.has,
      setQueuedItems: store.setQueuedItems, setActiveTurn: active.set, setAbortHandler: () => {},
      clearDispatchPending: () => { pending = false; }, resetToolExecutions: () => {},
      resetPendingModelSwitch: () => {}, setFoldQueuedPromptsIntoHistory: () => {},
      createPreviewState: () => {}, startTypingLoop: () => {},
      getActiveToolExecutions: () => 0, setActiveToolExecutions: () => {}, triggerPendingModelSwitchAbort: () => {},
      getActiveTurn: active.get, extractAssistant: ([stopReason]) => ({ stopReason, text: "answer" }),
      getFoldQueuedPromptsIntoHistory: () => false, resetRuntimeState: active.clear, updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => {}, requestDeferredDispatchNextQueuedTelegramTurn: () => {},
      scheduleActiveTurnDelivery: (task) => {
        publication = outcome === "skipped-publication" ? gate : task();
        return publication;
      },
      clearPreview: async () => {}, setPreviewPendingText: () => {}, finalizeMarkdownPreview: async () => false,
      sendMarkdownReply: deliver, sendTextReply: deliver, sendQueuedAttachments: async () => {},
    });
    start(); // A native start with no Telegram submission claims nothing.
    assert.equal(active.has(), false);
    assert.equal(next, 0);
    dispatch.dispatchNext("ctx");
    dispatch.dispatchNext("ctx");
    assert.equal(submissions, 1);
    assert.deepEqual([...live], [1]);
    start();
    assert.deepEqual([...live], [1]);
    if (outcome === "aborted") active.markNextAbortAnnouncement();
    await hooks.onAgentEnd({ messages: [outcome === "aborted" ? "aborted" : outcome === "retry-error" ? "error" : "stop"] }, "ctx");
    if (outcome === "retry-error") {
      assert.equal(publication, undefined);
      assert.ok(active.has());
      assert.deepEqual([...live], [1]);
      await hooks.onAgentSettled({}, "ctx");
    }
    assert.ok(publication);
    assert.equal(active.has(), false);
    dispatch.dispatchNext("ctx");
    start();
    assert.deepEqual([...live], [1, 2]);
    finish();
    if (outcome === "retry-error") await assert.rejects(publication, /delivery failed/);
    else await publication;
    assert.equal(deliveryCalls, outcome === "skipped-publication" ? 0 : 1);
    assert.deepEqual([...live], [2]);
    active.clear();
    assert.equal(live.size, 0);
  });
}

test("Queue dispatch runtime binds readiness guards to dispatch controller", () => {
  const events: string[] = [];
  let active = true;
  let queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "prompt",
      chatId: 2,
      replyToMessageId: 3,
      sourceMessageIds: [3],
      queueOrder: 2,
      queueLane: "default",
      laneOrder: 2,
      queuedAttachments: [],
      content: [{ type: "text", text: "prompt" }],
      historyText: "prompt",
      statusSummary: "prompt",
    },
  ];
  const controller = createTelegramQueueDispatchRuntime<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    isCompactionInProgress: () => false,
    hasActiveTurn: () => active,
    hasDispatchPending: () => false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    updateStatus: (_ctx, error) => {
      events.push(`status:${error ?? "ok"}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => {
      events.push(`start:${chatId}`);
    },
    sendUserMessage: () => {
      events.push("send");
    },
    onPromptDispatchFailure: () => {
      events.push("unexpected:failure");
    },
  });
  controller.dispatchNext("ctx");
  active = false;
  controller.dispatchNext("ctx");
  assert.deepEqual(events, ["status:ok", "items:1", "start:2", "send"]);
});

test("Queue dispatch controller executes control items and continues", async () => {
  const events: string[] = [];
  let queuedItems: TelegramQueueItem<string>[] = [
    {
      kind: "control",
      controlType: "status",
      chatId: 1,
      replyToMessageId: 2,
      queueOrder: 1,
      queueLane: "control",
      laneOrder: 1,
      statusSummary: "control",
      execute: async (ctx) => {
        events.push(`control:${ctx}`);
      },
    },
    {
      kind: "prompt",
      chatId: 3,
      replyToMessageId: 4,
      sourceMessageIds: [4],
      queueOrder: 2,
      queueLane: "default",
      laneOrder: 2,
      queuedAttachments: [],
      content: [{ type: "text", text: "prompt" }],
      historyText: "prompt",
      statusSummary: "prompt",
    },
  ];
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: (_ctx, error) => {
      events.push(`status:${error ?? "ok"}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => {
      events.push(`start:${chatId}`);
    },
    onControlSettled: (item, ctx) => {
      events.push(`settled:${item.controlType}:${ctx}`);
    },
    sendUserMessage: () => {
      events.push("send");
    },
    onPromptDispatchFailure: () => {
      events.push("unexpected:failure");
    },
  });
  controller.dispatchNext("ctx");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "items:1",
    "status:ok",
    "control:ctx",
    "settled:status:ctx",
    "status:ok",
    "items:1",
    "start:3",
    "send",
  ]);
});

test("Queue dispatch controller blocks reentrant prompt dispatch while control is pending", async () => {
  const events: string[] = [];
  let releaseControl: () => void = () => {};
  const controlSettled = new Promise<void>((resolve) => {
    releaseControl = resolve;
  });
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestControlItem<string>({
      queueOrder: 1,
      laneOrder: 1,
      execute: async (ctx) => {
        events.push(`control:start:${ctx}`);
        await controlSettled;
        events.push("control:end");
      },
    }),
  ];
  const prompt = createQueueTestPromptTurn({
    chatId: 3,
    replyToMessageId: 4,
    sourceMessageIds: [4],
    queueOrder: 2,
    laneOrder: 2,
  });
  const controller = createTelegramQueueDispatchController<string>({
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: (_ctx, error) => {
      events.push(`status:${error ?? "ok"}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => {
      events.push(`start:${chatId}`);
    },
    sendUserMessage: () => {
      events.push("send");
    },
    onPromptDispatchFailure: () => {
      events.push("unexpected:failure");
    },
  });
  controller.dispatchNext("ctx");
  queuedItems = [prompt];
  controller.dispatchNext("ctx");
  assert.equal(events.includes("send"), false);
  releaseControl();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "items:0",
    "status:ok",
    "control:start:ctx",
    "status:ok",
    "control:end",
    "status:ok",
    "items:1",
    "start:3",
    "send",
  ]);
});

test("Queue dispatch controller does not resume prompts after shutdown clears context during control", async () => {
  const events: string[] = [];
  let dispatchContextActive = true;
  let releaseControl: () => void = () => {};
  const controlSettled = new Promise<void>((resolve) => {
    releaseControl = resolve;
  });
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestControlItem<string>({
      queueOrder: 1,
      laneOrder: 1,
      execute: async () => {
        events.push("control:start");
        await controlSettled;
        events.push("control:end");
      },
    }),
    createQueueTestPromptTurn({
      chatId: 3,
      replyToMessageId: 4,
      sourceMessageIds: [4],
      queueOrder: 2,
      laneOrder: 2,
    }),
  ];
  const controller = createTelegramQueueDispatchController<string>({
    hasDispatchContext: () => dispatchContextActive,
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: (_ctx, error) => {
      events.push(`status:${error ?? "ok"}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (_ctx, chatId) => {
      events.push(`start:${chatId}`);
    },
    sendUserMessage: () => {
      events.push("send");
    },
    onPromptDispatchFailure: () => {
      events.push("unexpected:failure");
    },
  });
  controller.dispatchNext("ctx");
  dispatchContextActive = false;
  queuedItems = [];
  releaseControl();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "items:1",
    "status:ok",
    "control:start",
    "control:end",
  ]);
});

test("Queue dispatch controller fences old control settlement after session replacement", async () => {
  const events: string[] = [];
  let releaseControl: () => void = () => {};
  const controlSettled = new Promise<void>((resolve) => {
    releaseControl = resolve;
  });
  let queuedItems: TelegramQueueItem<string>[] = [
    createQueueTestControlItem<string>({
      execute: async (ctx) => {
        events.push(`control:start:${ctx}`);
        await controlSettled;
        events.push("control:end");
      },
    }),
  ];
  const deferredDispatch = createTelegramDeferredQueueDispatchRuntime<string>();
  deferredDispatch.bind("old");
  const controller = createTelegramQueueDispatchController<string>({
    hasDispatchContext: deferredDispatch.isBound,
    getDispatchGeneration: deferredDispatch.getGeneration,
    isDispatchGenerationActive: deferredDispatch.isGenerationActive,
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      queuedItems = items;
      events.push(`items:${items.length}`);
    },
    canDispatch: () => true,
    updateStatus: (ctx) => {
      events.push(`status:${ctx}`);
    },
    sendTextReply: async () => undefined,
    onPromptDispatchStart: (ctx, chatId) => {
      events.push(`start:${ctx}:${chatId}`);
    },
    sendUserMessage: () => {
      events.push("send");
    },
    onPromptDispatchFailure: () => {
      events.push("unexpected:failure");
    },
  });

  controller.dispatchNext("old");
  deferredDispatch.unbind();
  deferredDispatch.bind("new");
  queuedItems = [createQueueTestPromptTurn({ chatId: 3 })];
  releaseControl();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, [
    "items:0",
    "status:old",
    "control:start:old",
    "control:end",
  ]);

  controller.dispatchNext("new");
  assert.deepEqual(events.slice(-3), ["items:1", "start:new:3", "send"]);
});

test("Session runtime helper resets session start state", () => {
  const currentModel = createQueueTestModel();
  const state = buildTelegramSessionStartState(currentModel);
  assert.equal(state.currentTelegramModel, currentModel);
  assert.equal(state.activeTelegramToolExecutions, 0);
  assert.equal(state.nextQueuedTelegramItemOrder, 0);
  assert.equal(state.nextQueuedTelegramControlOrder, 0);
  assert.equal(state.telegramTurnDispatchPending, false);
  assert.equal(state.compactionInProgress, false);
});

test("Session runtime helper runs start side effects in order", async () => {
  const events: string[] = [];
  const currentModel = createQueueTestModel();
  await startTelegramSessionRuntime({
    ctx: "ctx",
    currentModel,
    loadConfig: async () => {
      events.push("load");
    },
    applyState: (state) => {
      events.push(`state:${state.currentTelegramModel?.id}`);
    },
    bindDeferredDispatchContext: (ctx) => {
      events.push(`bind:${ctx}`);
    },
    prepareTempDir: async () => {
      events.push("temp");
    },
    updateStatus: () => {
      events.push("status");
    },
  });
  assert.deepEqual(events, [
    "load",
    "state:gpt-5",
    "temp",
    "bind:ctx",
    "status",
  ]);
});

test("Session runtime start swallows only stale deferred-dispatch context binding", async () => {
  const currentModel = createQueueTestModel();
  const baseDeps = {
    ctx: "ctx",
    currentModel,
    loadConfig: async () => {},
    applyState: () => {},
    prepareTempDir: async () => {},
    updateStatus: () => {},
  };
  await assert.doesNotReject(() =>
    startTelegramSessionRuntime({
      ...baseDeps,
      bindDeferredDispatchContext: () => {
        throw new Error("ctx is stale after session replacement");
      },
    }),
  );
  await assert.rejects(
    () =>
      startTelegramSessionRuntime({
        ...baseDeps,
        bindDeferredDispatchContext: () => {
          throw new Error("bind broke");
        },
      }),
    /bind broke/,
  );
});

test("Session runtime helper clears shutdown state", () => {
  const state = buildTelegramSessionShutdownState<string>();
  assert.deepEqual(state.queuedTelegramItems, []);
  assert.equal(state.nextQueuedTelegramItemOrder, 0);
  assert.equal(state.nextQueuedTelegramControlOrder, 0);
  assert.equal(state.currentTelegramModel, undefined);
  assert.equal(state.activeTelegramToolExecutions, 0);
  assert.equal(state.telegramTurnDispatchPending, false);
  assert.equal(state.compactionInProgress, false);
  assert.equal(state.foldQueuedPromptsIntoHistory, false);
});

test("Session lifecycle runtime binds state applier into lifecycle hooks", async () => {
  const events: string[] = [];
  const hooks = createTelegramSessionLifecycleRuntime<
    string,
    TelegramQueueItem<string>,
    { provider: string; id: string }
  >({
    getCurrentModel: () => createQueueTestModel(),
    loadConfig: async () => {
      events.push("load");
    },
    setQueuedItems: (items) => {
      events.push(`queued:${items.length}`);
    },
    setCurrentModel: (model) => {
      events.push(`model:${model?.id ?? "none"}`);
    },
    setPendingModelSwitch: () => {
      events.push("pending:clear");
    },
    syncCounters: () => {
      events.push("counters");
    },
    syncFlags: () => {
      events.push("flags");
    },
    bindDeferredDispatchContext: (ctx) => {
      events.push(`bind:${ctx}`);
    },
    prepareTempDir: async () => {
      events.push("temp");
    },
    updateStatus: (ctx) => {
      events.push(`status:${ctx}`);
    },
    unbindDeferredDispatchContext: () => {
      events.push("unbind");
    },
    clearPendingMediaGroups: () => {
      events.push("media:clear");
    },
    clearModelMenuState: () => {
      events.push("menu:clear");
    },
    getActiveTurnChatId: () => undefined,
    clearPreview: async () => {
      events.push("preview:clear");
    },
    clearActiveTurn: () => {
      events.push("turn:clear");
    },
    clearAbort: () => {
      events.push("abort:clear");
    },
    stopPolling: async () => {
      events.push("polling:stop");
    },
  });
  await hooks.onSessionStart(undefined, "ctx");
  await hooks.onSessionShutdown();
  assert.deepEqual(events, [
    "load",
    "model:gpt-5",
    "pending:clear",
    "counters",
    "flags",
    "temp",
    "bind:ctx",
    "status:ctx",
    "unbind",
    "polling:stop",
    "queued:0",
    "counters",
    "flags",
    "model:none",
    "pending:clear",
    "media:clear",
    "menu:clear",
    "turn:clear",
    "abort:clear",
  ]);
});

test("Session lifecycle hooks bind start and shutdown runtime ports", async () => {
  const events: string[] = [];
  const hooks = createTelegramSessionLifecycleHooks<
    { model?: { id: string } },
    string,
    { id: string }
  >({
    getCurrentModel: (ctx) => ctx.model,
    loadConfig: async () => {
      events.push("load");
    },
    applySessionStartState: (state) => {
      events.push(`start:${state.currentTelegramModel?.id}`);
    },
    bindDeferredDispatchContext: (ctx) => {
      events.push(`bind:${ctx.model?.id ?? "none"}`);
    },
    prepareTempDir: async () => {
      events.push("temp");
    },
    updateStatus: (ctx) => {
      events.push(`status:${ctx.model?.id ?? "none"}`);
    },
    applySessionShutdownState: (state) => {
      events.push(`shutdown:${state.queuedTelegramItems.length}`);
    },
    unbindDeferredDispatchContext: () => {
      events.push("unbind");
    },
    clearPendingMediaGroups: () => {
      events.push("media");
    },
    clearModelMenuState: () => {
      events.push("menu");
    },
    getActiveTurnChatId: () => 7,
    getActiveTurnTarget: () => ({ chatId: 7, threadId: 77 }),
    clearPreview: async (chatId, options) => {
      events.push(`preview:${chatId}:${options?.target?.threadId ?? "none"}`);
    },
    clearActiveTurn: () => {
      events.push("turn");
    },
    clearAbort: () => {
      events.push("abort");
    },
    stopPolling: async () => {
      events.push("poll");
    },
  });
  await hooks.onSessionStart({}, { model: { id: "gpt-5" } });
  await hooks.onSessionShutdown();
  assert.deepEqual(events, [
    "load",
    "start:gpt-5",
    "temp",
    "bind:gpt-5",
    "status:gpt-5",
    "unbind",
    "poll",
    "shutdown:0",
    "media",
    "menu",
    "preview:7:77",
    "turn",
    "abort",
  ]);
});

// --- Dispatch ready-item contract ---
// When executeTelegramQueueDispatchPlan dispatches a prompt, it must call
// sendUserMessage as a normal turn (no followUp delivery option) because
// the caller already confirmed the agent is ready via canDispatch.
// Regression: followUp can queue idle prompts on some Pi-compatible runtimes.

await test("executeTelegramQueueDispatchPlan sends ready prompts as normal user turns", async (t) => {
  await t.test(
    "sendUserMessage is called without followUp delivery option for prompt plan",
    () => {
      let sendUserMessageArgs:
        { content: unknown; options: unknown } | undefined;
      let onPromptDispatchChatId: number | undefined;

      const deps: TelegramDispatchRuntimeDeps = {
        executeControlItem: () => {},
        onPromptDispatchStart: (chatId) => {
          onPromptDispatchChatId = chatId;
        },
        sendUserMessage: (content, options) => {
          sendUserMessageArgs = { content, options };
        },
        onPromptDispatchFailure: () => {},
        onIdle: () => {},
      };

      const item: PendingTelegramTurn = {
        kind: "prompt",
        chatId: 123456,
        sourceMessageIds: [1],
        replyToMessageId: 0,
        queueOrder: 0,
        queueLane: "default",
        laneOrder: 0,
        statusSummary: "test",
        content: [{ type: "text", text: "hello" }],
        historyText: "hello",
        queuedAttachments: [],
      };

      const plan = {
        kind: "prompt" as const,
        item,
        remainingItems: [] as TelegramQueueItem[],
      };

      executeTelegramQueueDispatchPlan(plan, deps);

      assert.equal(onPromptDispatchChatId, 123456);
      assert.ok(sendUserMessageArgs, "sendUserMessage was called");
      assert.deepStrictEqual(sendUserMessageArgs.content, item.content);
      assert.equal(
        sendUserMessageArgs.options,
        undefined,
        "sendUserMessage must be called WITHOUT followUp delivery option",
      );
    },
  );

  await t.test(
    "sendUserMessage receives no second argument (no followUp)",
    () => {
      let sendUserMessageArgCount = 0;

      const deps: TelegramDispatchRuntimeDeps = {
        executeControlItem: () => {},
        onPromptDispatchStart: () => {},
        sendUserMessage: (...args: unknown[]) => {
          sendUserMessageArgCount = args.length;
        },
        onPromptDispatchFailure: () => {},
        onIdle: () => {},
      };

      const item: PendingTelegramTurn = {
        kind: "prompt",
        chatId: 789,
        sourceMessageIds: [2],
        replyToMessageId: 0,
        queueOrder: 1,
        queueLane: "default",
        laneOrder: 1,
        statusSummary: "test",
        content: [{ type: "text", text: "arg count test" }],
        historyText: "arg count test",
        queuedAttachments: [],
      };

      executeTelegramQueueDispatchPlan(
        { kind: "prompt", item, remainingItems: [] },
        deps,
      );

      assert.equal(
        sendUserMessageArgCount,
        1,
        "sendUserMessage must receive exactly 1 argument (content only)",
      );
    },
  );
});

test("Group turn agent-end edits working placeholder in place, skips private previews, and cleans up empty/error turns", async () => {
  const { TelegramApiCommitUnknownError } = await import("../lib/telegram-api.ts");
  const { createTelegramRenderedMessageDeliveryRuntime } = await import("../lib/replies.ts");
  for (const scenario of ["edited", "fallback", "commit-unknown", "error", "empty", "overflow-rich", "overflow-html"] as const) {
    const events: string[] = [];
    const store = createTelegramButtonActionStore();
    const turn: PendingTelegramTurn = {
      kind: "prompt",
      chatId: -1001,
      target: { chatId: -1001, threadId: 9 },
      replyToMessageId: 10,
      sourceMessageIds: [10],
      queueOrder: 1,
      queueLane: "default",
      laneOrder: 1,
      statusSummary: "group q",
      content: [{ type: "text", text: "group q" }],
      historyText: "group q",
      queuedAttachments: [],
      surface: "group",
      trustRole: "allowed",
      requesterUserId: 42,
      groupPlaceholderMessageId: 55,
    };
    await handleTelegramAgentEndRuntime({
      turn,
      assistant:
        scenario === "error"
          ? { text: "", stopReason: "error", errorMessage: "Model timed out" }
          : scenario === "empty"
            ? { text: "" }
            : scenario.startsWith("overflow") ? { text: "long answer\n".repeat(4000) }
            : { text: 'Answer <!-- telegram_button {"text":"Next","prompt":"next step"} -->' },
      foldQueuedPromptsIntoHistory: false,
      resetRuntimeState: () => {},
      updateStatus: () => {},
      dispatchNextQueuedTelegramTurn: () => { events.push("dispatch"); },
      preparePreviewDelivery: () => {
        events.push("preview-used");
        return undefined;
      },
      clearPreview: async () => {},
      setPreviewPendingText: () => {},
      finalizeMarkdownPreview: async () => {
        events.push("finalize-preview");
        return false;
      },
      sendMarkdownReply: createTelegramRenderedMessageDeliveryRuntime({
        getAssistantRenderingMode: () => scenario === "overflow-html" ? "html" : "rich",
        async editMessage(body) {
          events.push(`edit:${body.chat_id}:${body.message_id}:${body.rich_message?.markdown ?? body.text}`);
          if (body.reply_markup) {
            const kb = body.reply_markup as { inline_keyboard: Array<Array<{ callback_data?: string }>> };
            const key = kb.inline_keyboard[0]?.[0]?.callback_data;
            events.push(`button:${store.peek?.(key)?.requesterUserId}:${store.peek?.(key)?.trustRole}`);
          }
          if (scenario === "fallback") throw new Error("known rejection");
          if (scenario === "commit-unknown") throw new TelegramApiCommitUnknownError("editMessageText", new Error("lost ack"));
        },
        async sendMessage() { events.push("overflow"); throw new Error("tail failed"); },
        async sendRichMessage(body) {
          if (scenario === "fallback") {
            events.push(`send-md:${body.rich_message.markdown}`);
            return { message_id: 66 };
          }
          events.push("overflow");
          throw new Error("tail failed");
        },
      }).sendMarkdownReply,
      recordRuntimeEvent: (_category, _error, details) => events.push(String(details?.phase)),
      sendTextReply: async (_chatId, _replyTo, text) => {
        events.push(`send-text:${text}`);
        return 67;
      },
      sendQueuedAttachments: async () => {},
      stopGroupPlaceholder: async (chatId, messageId) => {
        events.push(`stop:${chatId}:${messageId}`);
      },

      deleteGroupPlaceholder: async (chatId, messageId) => {
        events.push(`delete:${chatId}:${messageId}`);
      },
      planOutboundReply: createTelegramOutboundReplyPlanner(store),
    });

    assert.equal(events.includes("preview-used"), false, `${scenario}: group turns never stream private previews`);
    assert.equal(events.includes("stop:-1001:55"), true, `${scenario}: placeholder animation always stops first`);
    if (scenario === "edited") {
      assert.ok(events.some((e) => e.startsWith("edit:-1001:55:Answer")));
      assert.ok(events.includes("button:42:allowed"));
      assert.equal(events.some((e) => e.startsWith("delete:")), false);
    } else if (scenario === "fallback") {
      assert.ok(events.some((e) => e.startsWith("send-md:Answer")));
      assert.ok(events.includes("delete:-1001:55"));
    } else if (scenario === "commit-unknown") {
      assert.equal(events.some((e) => e.startsWith("send-md:")), false, "commit-unknown never duplicate-sends");
      assert.equal(events.some((e) => e.startsWith("delete:")), false, "commit-unknown never deletes placeholder");
    } else if (scenario === "error") {
      assert.ok(events.some(e => e.includes("could not complete")));
      assert.ok(!events.some(e => e.includes("Model timed out")));
    } else if (scenario.startsWith("overflow")) {
      assert.equal(events.filter(e => e === "overflow").length, 1);
      assert.ok(events.includes("group-overflow"));
      assert.ok(!events.includes("delete:-1001:55"));
    } else if (scenario === "empty") {
      assert.ok(events.includes("delete:-1001:55"), "empty reply cleans up orphaned placeholder");
    }
  }
});

test("createTelegramActiveToolFence narrows trust:allowed turns and restores owner tools deterministically", async () => {
  const { createTelegramActiveToolFence } = await import("../lib/active-tools.ts");
  let activeTools = ["read", "bash", "edit", "write", "codemode", "ffgrep", "telegram_message"];
  const allTools = [...activeTools, "telegram_group_history"].map((name) => ({ name }));
  const fence = createTelegramActiveToolFence({
    getActiveTools: () => activeTools,
    getAllTools: () => allTools,
    setActiveTools: (names) => { activeTools = [...names]; },
  });

  fence.narrowForTurn({ trustRole: "allowed", surface: "guest" });
  assert.equal(fence.isNarrowed(), true);
  assert.deepEqual(
    activeTools,
    [],
    "Local filesystem, shell, edit and delivery tools never reach a non-owner turn",
  );

  // Re-narrowing for a consecutive group turn keeps the owner snapshot and adds telegram_group_history
  fence.narrowForTurn({ trustRole: "allowed", surface: "group" });
  assert.deepEqual(activeTools, ["telegram_group_history"]);

  // Owner turn or explicit restore brings back exact owner tools
  fence.restore();
  assert.equal(fence.isNarrowed(), false);
  assert.deepEqual(activeTools, ["read", "bash", "edit", "write", "codemode", "ffgrep", "telegram_message"]);

  // Idempotent restore does nothing
  fence.restore();
  assert.equal(fence.isNarrowed(), false);
});
