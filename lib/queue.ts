/**
 * Telegram queue core contracts and pure planning helpers
 * Zones: telegram queue, pi agent lifecycle, scheduling
 * Owns queue item contracts, lane admission, mutations, dispatch planning, and protected Steer publication attempts
 */

import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { isPiStaleContextError, type TurnEndEvent, type TurnEndEventResult } from "./pi.ts";
import { escapeHtml } from "./rendering.ts";
import { isTelegramApiCommitUnknownError } from "./telegram-api.ts";
import { isVoiceTurn } from "./voice.ts";
import { isWireRecord as isQueuePayloadRecord } from "./wire.ts";

export interface QueuedAttachment {
  path: string;
  fileName: string;
}

export interface TelegramPromptTextContent {
  type: "text";
  text: string;
}

export interface TelegramPromptImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type TelegramPromptContent =
  TelegramPromptTextContent | TelegramPromptImageContent;

export type TelegramQueueItemKind = "prompt" | "control";
export type TelegramQueueLane = "control" | "steer" | "priority" | "default";
export type TelegramQueueReactionDisposition =
  | { kind: "default" }
  | { kind: "priority"; emoji: string }
  | { kind: "suppressed"; emoji: string }
  | {
      kind: "priority-suppressed";
      priorityEmoji: string;
      suppressionEmoji: string;
    }
  | {
      kind: "reaction-transition";
      promptLane?: Exclude<TelegramQueueLane, "control">;
      priorityEmoji?: string | null;
      suppressionEmoji?: string | null;
    };

export interface TelegramQueueAdmissionReceipt {
  queueKind: TelegramQueueItemKind;
  receiptId: string;
  sourceUpdateIds: readonly number[];
  journalBindingKey?: string;
}
export type TelegramQueueAdmissionMode =
  "control-queue" | "steer-queue" | "priority-queue" | "default-queue";

export interface TelegramQueueLaneContract {
  lane: TelegramQueueLane;
  admissionMode: TelegramQueueAdmissionMode;
  dispatchRank: number;
  allowedKinds: readonly TelegramQueueItemKind[];
}

export const TELEGRAM_QUEUE_LANE_CONTRACTS: readonly TelegramQueueLaneContract[] =
  [
    // Control lane intentionally accepts both direct controls and resume prompts.
    // Model-switch continuations need prompt semantics but must run before queued user work.
    // Do not admit ordinary user prompts here without an explicit control-flow reason.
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
  ] as const;

export interface TelegramQueueTarget {
  chatId: number;
  threadId?: number;
}

export interface TelegramTransportStamp {
  profile: string;
  generation: string;
}

export interface TelegramTransportStampRuntime {
  getStamp(): TelegramTransportStamp;
  isActive(stamp: TelegramTransportStamp | undefined): boolean;
}

export interface TelegramQueueItemBase {
  kind: TelegramQueueItemKind;
  chatId: number;
  target?: TelegramQueueTarget;
  transportStamp?: TelegramTransportStamp;
  replyToMessageId: number;
  guestQueryId?: string;
  guestInlineMessageId?: string;
  queueOrder: number;
  queueLane: TelegramQueueLane;
  laneOrder: number;
  statusSummary: string;
  admissionReceipts?: TelegramQueueAdmissionReceipt[];
}

/** UTF-16 offsets before the current body and ordered source lengths (excluding separators). */
interface TelegramTextEdit {
  promptStart: number;
  historyStart: number;
  folded: boolean;
  parts: [number, number][];
  emptySummary: string;
}

export interface PendingTelegramTurn extends TelegramQueueItemBase {
  textEdit?: TelegramTextEdit;
  kind: "prompt";
  sourceMessageIds: number[];
  queuedAttachments: QueuedAttachment[];
  content: TelegramPromptContent[];
  historyText: string;
  priorityEmoji?: string;
  reactionSuppressionEmoji?: string;
  /** Frozen before receipt mutation; failed/partial attempts must never become executable again. */
  steerAttempted?: true;
  /** Original tail objects of an issued idle packet; metadata only, not another waiting queue. */
  steerPacketTail?: readonly PendingTelegramTurn[];
  steerPacketSourceOrders?: readonly number[];
  /** Emit the explicit aborted-turn notice when /next settles this active turn. */
  announceNextAbortOnEnd?: boolean;

  /** Turn should preferably be delivered as voice (mirror mode + user sent voice) */
  voiceReplyPreferred?: boolean;
  /** Turn must be delivered as voice (voice mode) */
  voiceReplyRequired?: boolean;
  /** Access trust level of the turn's sender (`owner` by default; `allowed` for non-owner guest/group turns). */
  trustRole?: "owner" | "allowed";
  /** Originating delivery surface for isolation and placeholder/tool policies. */
  surface?: "private" | "guest" | "group";
  /** Human user ID that initiated this turn (used for group UI Kit tap authorization). */
  requesterUserId?: number;
  /** Reply-anchored working placeholder message ID sent in a group chat for edit-in-place finalization. */
  groupPlaceholderMessageId?: number;
  /** Original, structured text boundaries; callback turns have no editable message body. */
  groupEdit?: { prefix: string; suffix: string };
}

export interface PendingTelegramControlItem<
  TContext = unknown,
> extends TelegramQueueItemBase {
  kind: "control";
  controlType: "status" | "model";
  execute: (ctx: TContext) => Promise<void>;
}

export type TelegramQueueItem<TContext = unknown> =
  PendingTelegramTurn | PendingTelegramControlItem<TContext>;

export const TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;
const TELEGRAM_QUEUE_HANDOFF_MAX_RECEIPTS = 256;

export interface TelegramQueueHandoffBase {
  chatId: number;
  target?: TelegramQueueTarget;
  transportStamp?: TelegramTransportStamp;
  replyToMessageId: number;
  guestQueryId?: string;
  guestInlineMessageId?: string;
  queueOrder: number;
  queueLane: TelegramQueueLane;
  laneOrder: number;
  statusSummary: string;
  admissionReceipts: TelegramQueueAdmissionReceipt[];
}

export interface TelegramPromptQueueHandoffPayload extends TelegramQueueHandoffBase {
  textEdit?: TelegramTextEdit;
  kind: "prompt";
  sourceMessageIds: number[];
  queuedAttachments: QueuedAttachment[];
  content: TelegramPromptContent[];
  historyText: string;
  priorityEmoji?: string;
  reactionSuppressionEmoji?: string;
  voiceReplyPreferred?: boolean;
  voiceReplyRequired?: boolean;
}

export interface TelegramControlQueueHandoffPayload extends TelegramQueueHandoffBase {
  kind: "control";
  controlType: PendingTelegramControlItem<unknown>["controlType"];
}

export type TelegramQueueHandoffPayload =
  TelegramPromptQueueHandoffPayload | TelegramControlQueueHandoffPayload;

export interface TelegramQueueHandoff {
  handoffToken: string;
  payload: TelegramQueueHandoffPayload;
}

function parseQueuePayloadReceipt(
  value: unknown,
  kind: TelegramQueueItemKind,
): TelegramQueueAdmissionReceipt | undefined {
  if (
    !isQueuePayloadRecord(value) ||
    value.queueKind !== kind ||
    typeof value.receiptId !== "string" ||
    !value.receiptId ||
    (value.journalBindingKey !== undefined &&
      (typeof value.journalBindingKey !== "string" ||
        !value.journalBindingKey.trim())) ||
    !Array.isArray(value.sourceUpdateIds) ||
    value.sourceUpdateIds.length === 0 ||
    value.sourceUpdateIds.some(
      (id, index) =>
        !Number.isSafeInteger(id) ||
        id < 0 ||
        (index > 0 && id <= (value.sourceUpdateIds as number[])[index - 1]!),
    )
  )
    return undefined;
  return {
    queueKind: kind,
    receiptId: value.receiptId,
    sourceUpdateIds: value.sourceUpdateIds as number[],
    ...(typeof value.journalBindingKey === "string"
      ? { journalBindingKey: value.journalBindingKey }
      : {}),
  };
}

// Check offsets against both projections before a handoff can transfer editability.
function validTextEdit(
  edit: unknown, ids: number[], content: TelegramPromptContent[], history: string,
): edit is TelegramTextEdit {
  const block = content[0];
  if (!isQueuePayloadRecord(edit) || block?.type !== "text" ||
      typeof edit.folded !== "boolean" || typeof edit.emptySummary !== "string" ||
      !Array.isArray(edit.parts) || !edit.parts.length || edit.parts.length > ids.length ||
      typeof edit.promptStart !== "number" || typeof edit.historyStart !== "number" ||
      !Number.isSafeInteger(edit.promptStart) || edit.promptStart < 0 || edit.promptStart > block.text.length ||
      !Number.isSafeInteger(edit.historyStart) || edit.historyStart < 0 || edit.historyStart > history.length)
    return false;
  let previous = -1;
  let length = 0;
  for (const part of edit.parts) {
    if (!Array.isArray(part) || part.length !== 2 || !Number.isSafeInteger(part[0]) || part[0] <= 0 ||
        !Number.isSafeInteger(part[1]) || part[1] < 0) return false;
    previous = ids.indexOf(part[0], previous + 1);
    if (previous < 0) return false;
    if (part[1]) {
      if (length && !history.startsWith("\n\n", edit.historyStart + length)) return false;
      length += (length ? 2 : 0) + part[1];
      if (edit.historyStart + length > history.length) return false;
    }
  }
  const boundary = (text: string, end: number) => end === text.length || text.startsWith("\n\n", end);
  const body = history.slice(edit.historyStart, edit.historyStart + length);
  const separator = !length ? "" : edit.folded ? "\n" : body.startsWith("\n") ? "" : " ";
  return (length > 0 || history.startsWith("(no text)", edit.historyStart)) &&
    boundary(history, edit.historyStart + (length || "(no text)".length)) &&
    block.text.startsWith(separator + body, edit.promptStart) &&
    boundary(block.text, edit.promptStart + separator.length + length);
}

/** Data decoder shared by authenticated IPC and cold storage; decoding grants no admission. */
export function parseTelegramQueueHandoffPayload(
  value: unknown,
): TelegramQueueHandoffPayload | undefined {
  if (
    !isQueuePayloadRecord(value) ||
    (value.kind !== "prompt" && value.kind !== "control") ||
    value.steerAttempted !== undefined || value.steerPacketTail !== undefined || value.steerPacketSourceOrders !== undefined
  )
    return undefined;
  const target =
    isQueuePayloadRecord(value.target) &&
    typeof value.target.chatId === "number"
      ? {
          chatId: value.target.chatId,
          ...(typeof value.target.threadId === "number"
            ? { threadId: value.target.threadId }
            : {}),
        }
      : undefined;
  const transportStamp =
    isQueuePayloadRecord(value.transportStamp) &&
    typeof value.transportStamp.profile === "string" &&
    typeof value.transportStamp.generation === "string"
      ? {
          profile: value.transportStamp.profile,
          generation: value.transportStamp.generation,
        }
      : undefined;
  if (
    !Number.isSafeInteger(value.chatId) ||
    (value.target !== undefined && !target) ||
    (value.transportStamp !== undefined && !transportStamp) ||
    !Number.isSafeInteger(value.replyToMessageId) ||
    (value.guestQueryId !== undefined &&
      typeof value.guestQueryId !== "string") ||
    (value.guestInlineMessageId !== undefined &&
      typeof value.guestInlineMessageId !== "string") ||
    !Number.isSafeInteger(value.queueOrder) ||
    (value.queueLane !== "control" &&
      value.queueLane !== "steer" &&
      value.queueLane !== "priority" &&
      value.queueLane !== "default") ||
    !Number.isSafeInteger(value.laneOrder) ||
    typeof value.statusSummary !== "string" ||
    !Array.isArray(value.admissionReceipts)
  )
    return undefined;
  const admissionReceipts = value.admissionReceipts.map((receipt) =>
    parseQueuePayloadReceipt(receipt, value.kind as TelegramQueueItemKind),
  );
  if (
    admissionReceipts.length === 0 ||
    admissionReceipts.length > TELEGRAM_QUEUE_HANDOFF_MAX_RECEIPTS ||
    admissionReceipts.some((receipt) => !receipt)
  )
    return undefined;
  const base = {
    chatId: value.chatId as number,
    ...(target ? { target } : {}),
    ...(transportStamp ? { transportStamp } : {}),
    replyToMessageId: value.replyToMessageId as number,
    ...(typeof value.guestQueryId === "string"
      ? { guestQueryId: value.guestQueryId }
      : {}),
    ...(typeof value.guestInlineMessageId === "string"
      ? { guestInlineMessageId: value.guestInlineMessageId }
      : {}),
    queueOrder: value.queueOrder as number,
    queueLane: value.queueLane as TelegramQueueLane,
    laneOrder: value.laneOrder as number,
    statusSummary: value.statusSummary,
    admissionReceipts: admissionReceipts as TelegramQueueAdmissionReceipt[],
  };
  if (value.kind === "control") {
    return value.queueLane === "control" &&
      (value.controlType === "status" || value.controlType === "model")
      ? { kind: "control", controlType: value.controlType, ...base }
      : undefined;
  }
  if (
    value.queueLane === "control" ||
    (value.queueLane === "steer" && (value.guestQueryId !== undefined || value.guestInlineMessageId !== undefined)) ||
    !Array.isArray(value.sourceMessageIds) ||
    value.sourceMessageIds.some((id) => !Number.isSafeInteger(id)) ||
    !Array.isArray(value.queuedAttachments) ||
    value.queuedAttachments.some(
      (attachment) =>
        !isQueuePayloadRecord(attachment) ||
        typeof attachment.path !== "string" ||
        typeof attachment.fileName !== "string",
    ) ||
    !Array.isArray(value.content) ||
    value.content.some(
      (content) =>
        !isQueuePayloadRecord(content) ||
        (content.type === "text"
          ? typeof content.text !== "string"
          : content.type === "image"
            ? typeof content.data !== "string" ||
              typeof content.mimeType !== "string"
            : true),
    ) ||
    typeof value.historyText !== "string" ||
    (value.textEdit !== undefined && !validTextEdit(value.textEdit, value.sourceMessageIds, value.content, value.historyText)) ||
    (value.priorityEmoji !== undefined &&
      typeof value.priorityEmoji !== "string") ||
    (value.reactionSuppressionEmoji !== undefined &&
      typeof value.reactionSuppressionEmoji !== "string") ||
    (value.voiceReplyPreferred !== undefined &&
      typeof value.voiceReplyPreferred !== "boolean") ||
    (value.voiceReplyRequired !== undefined &&
      typeof value.voiceReplyRequired !== "boolean")
  )
    return undefined;
  return {
    kind: "prompt",
    ...base,
    sourceMessageIds: value.sourceMessageIds as number[],
    ...(value.textEdit !== undefined ? { textEdit: value.textEdit } : {}),
    queuedAttachments: value.queuedAttachments as QueuedAttachment[],
    content: value.content as TelegramPromptContent[],
    historyText: value.historyText,
    ...(typeof value.priorityEmoji === "string"
      ? { priorityEmoji: value.priorityEmoji }
      : {}),
    ...(typeof value.reactionSuppressionEmoji === "string"
      ? { reactionSuppressionEmoji: value.reactionSuppressionEmoji }
      : {}),
    ...(typeof value.voiceReplyPreferred === "boolean"
      ? { voiceReplyPreferred: value.voiceReplyPreferred }
      : {}),
    ...(typeof value.voiceReplyRequired === "boolean"
      ? { voiceReplyRequired: value.voiceReplyRequired }
      : {}),
  };
}

export interface TelegramQueueHandoffStageReceipt {
  status: "staged";
  receiptId: string;
  sourceUpdateIds: readonly number[];
}

export interface TelegramQueueHandoffAcceptedOwner {
  instanceId: string;
  processId: number;
  processBirthId: string;
  sessionGeneration: number;
  acquisitionId: string;
  acquiredAtMs: number;
  handoffId?: string;
}

export interface TelegramQueueHandoffStageResult extends TelegramQueueHandoffStageReceipt {
  queueOwner: TelegramQueueHandoffAcceptedOwner;
}

export interface TelegramQueueHandoffStagingRuntime {
  stage: (
    payload: TelegramQueueHandoffPayload,
  ) => TelegramQueueHandoffStageReceipt;
  accept: (receipt: TelegramQueueAdmissionReceipt) => boolean;
  cancel: (receipt: TelegramQueueAdmissionReceipt) => boolean;
  hasStaged: (receipt: TelegramQueueAdmissionReceipt) => boolean;
}

export interface TelegramQueueStore<TContext = unknown> {
  getQueuedItems: () => TelegramQueueItem<TContext>[];
  setQueuedItems: (items: TelegramQueueItem<TContext>[]) => void;
}

export interface TelegramQueueStateStore<
  TContext = unknown,
> extends TelegramQueueStore<TContext> {
  hasQueuedItems: () => boolean;
}

export interface TelegramActiveTurnStore<
  TTurn extends PendingTelegramTurn = PendingTelegramTurn,
> {
  get: () => TTurn | undefined;
  has: () => boolean;
  set: (turn: TTurn) => void;
  clear: () => void;
  markNextAbortAnnouncement: () => boolean;
  clearNextAbortAnnouncement: () => boolean;
  getChatId: () => number | undefined;
  getTarget: () => TelegramQueueTarget | undefined;
  getReplyToMessageId: () => number | undefined;
  getGuestQueryId: () => string | undefined;
  getSourceMessageIds: () => number[] | undefined;
}

export interface TelegramDispatchGuardState {
  compactionInProgress: boolean;
  hasActiveTelegramTurn: boolean;
  hasPendingTelegramDispatch: boolean;
  isIdle: boolean;
  hasPendingMessages: boolean;
}

export function createTelegramQueueAdmissionReceipt(options: {
  queueKind: TelegramQueueItemKind;
  scope: string;
  sourceUpdateIds: readonly number[];
}): TelegramQueueAdmissionReceipt | undefined {
  if (options.sourceUpdateIds.length === 0) return undefined;
  const scope = options.scope.trim();
  if (!scope) {
    throw new Error("Telegram queue admission receipt scope is required.");
  }
  if (options.queueKind !== "prompt" && options.queueKind !== "control") {
    throw new Error("Telegram queue admission receipt kind is invalid.");
  }
  const sourceUpdateIds = [...new Set(options.sourceUpdateIds)].sort(
    (left, right) => left - right,
  );
  if (
    sourceUpdateIds.some(
      (updateId) => !Number.isSafeInteger(updateId) || updateId < 0,
    )
  ) {
    throw new Error(
      "Telegram queue admission update ids must be safe integers.",
    );
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        scope,
        queueKind: options.queueKind,
        sourceUpdateIds,
      }),
    )
    .digest("hex");
  return {
    queueKind: options.queueKind,
    receiptId: `telegram-${options.queueKind}-v1-${digest}`,
    sourceUpdateIds,
    journalBindingKey: scope,
  };
}

export function getTelegramQueueLaneContract(
  lane: TelegramQueueLane,
): TelegramQueueLaneContract {
  const contract = TELEGRAM_QUEUE_LANE_CONTRACTS.find(
    (entry) => entry.lane === lane,
  );
  if (!contract) throw new Error(`Unknown Telegram queue lane: ${lane}`);
  return contract;
}

export function isTelegramQueueItemAdmissionValid(
  item: Pick<TelegramQueueItem, "kind" | "queueLane">,
): boolean {
  return getTelegramQueueLaneContract(item.queueLane).allowedKinds.includes(
    item.kind,
  );
}

export function assertTelegramQueueItemAdmissionValid(
  item: Pick<TelegramQueueItem, "kind" | "queueLane" | "admissionReceipts">,
): void {
  if (!isTelegramQueueItemAdmissionValid(item)) {
    throw new Error(
      `Invalid Telegram queue admission: ${item.kind} item cannot use ${item.queueLane} lane`,
    );
  }
  const receiptIds = new Set<string>();
  for (const receipt of item.admissionReceipts ?? []) {
    const sourceUpdateIds = new Set(receipt.sourceUpdateIds);
    if (
      receipt.queueKind !== item.kind ||
      !receipt.receiptId ||
      receiptIds.has(receipt.receiptId) ||
      receipt.sourceUpdateIds.length === 0 ||
      (receipt.journalBindingKey !== undefined &&
        receipt.journalBindingKey.trim().length === 0) ||
      sourceUpdateIds.size !== receipt.sourceUpdateIds.length ||
      receipt.sourceUpdateIds.some(
        (updateId, index) =>
          !Number.isSafeInteger(updateId) ||
          updateId < 0 ||
          (index > 0 && updateId <= receipt.sourceUpdateIds[index - 1]!),
      )
    ) {
      throw new Error(`Invalid Telegram queue receipt for ${item.kind} item`);
    }
    receiptIds.add(receipt.receiptId);
  }
}

function getTelegramQueueLaneRank(lane: TelegramQueueLane): number {
  return getTelegramQueueLaneContract(lane).dispatchRank;
}

function isPendingTelegramTurn<TContext = unknown>(
  item: TelegramQueueItem<TContext>,
): item is PendingTelegramTurn {
  return item.kind === "prompt";
}

type TelegramTurnProtectionRelease = (() => void) & { assertCurrent?: () => void };
/** Return undefined only where protection does not apply; a refused acquisition must throw. */
export type TelegramAcquireActiveTurnProtection = (
  target: TelegramQueueTarget,
  prompts: readonly PendingTelegramTurn[],
) => TelegramTurnProtectionRelease | undefined;

interface TelegramTurnProtection {
  retain: () => TelegramTurnProtectionRelease;
  release: TelegramTurnProtectionRelease;
}

const pendingTurnProtections = new WeakMap<PendingTelegramTurn, TelegramTurnProtection>();
const activeTurnProtections = new WeakMap<PendingTelegramTurn, TelegramTurnProtection>();

function takeTurnProtection(
  owners: WeakMap<PendingTelegramTurn, TelegramTurnProtection>,
  turn: PendingTelegramTurn,
): TelegramTurnProtection | undefined {
  const protection = owners.get(turn);
  owners.delete(turn);
  return protection;
}

function createTurnProtection(release: TelegramTurnProtectionRelease): TelegramTurnProtection {
  let references = 0;
  const retain = () => {
    references++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--references === 0) release();
    };
  };
  return { retain, release: retain() };
}

export function createTelegramQueueStore<TContext = unknown>(
  initialItems: TelegramQueueItem<TContext>[] = [],
): TelegramQueueStateStore<TContext> {
  let queuedItems = initialItems;
  return {
    getQueuedItems: () => queuedItems,
    setQueuedItems: (items) => {
      const previousHead = queuedItems[0];
      queuedItems = items;
      if (previousHead?.kind === "prompt" && pendingTurnProtections.has(previousHead) && !items.includes(previousHead)) {
        takeTurnProtection(pendingTurnProtections, previousHead)?.release();
      }
    },
    hasQueuedItems: () => queuedItems.length > 0,
  };
}

export function createTelegramTransportStampRuntime(deps: {
  getProfileName(): string | undefined;
  getBotToken(): string | undefined;
}): TelegramTransportStampRuntime {
  let profile: string | undefined;
  let botToken: string | undefined;
  let generation = 0;
  const getStamp = function (): TelegramTransportStamp {
    const nextProfile = deps.getProfileName() ?? "default";
    const nextBotToken = deps.getBotToken();
    if (nextProfile !== profile || nextBotToken !== botToken) {
      profile = nextProfile;
      botToken = nextBotToken;
      generation += 1;
    }
    return { profile: nextProfile, generation: String(generation) };
  };
  return {
    getStamp,
    isActive(stamp) {
      if (!stamp) return false;
      const current = getStamp();
      return (
        stamp.profile === current.profile &&
        stamp.generation === current.generation
      );
    },
  };
}

export function createTelegramTransportStampedQueueStore<TContext>(
  store: TelegramQueueStateStore<TContext>,
  getTransportStamp: () => TelegramTransportStamp,
): TelegramQueueStateStore<TContext> {
  return {
    getQueuedItems: store.getQueuedItems,
    hasQueuedItems: store.hasQueuedItems,
    setQueuedItems(items) {
      const stamp = getTransportStamp();
      store.setQueuedItems(
        items.map((item) =>
          item.transportStamp ? item : { ...item, transportStamp: stamp },
        ),
      );
    },
  };
}

function isTelegramQueueItemSkipped<TContext = unknown>(
  item: TelegramQueueItem<TContext>,
): boolean {
  return item.kind === "prompt" && Boolean(item.reactionSuppressionEmoji);
}

export function countExecutableTelegramQueueItems<TContext = unknown>(
  items: readonly TelegramQueueItem<TContext>[],
): number {
  return items.filter((item) => !isTelegramQueueItemSkipped(item) &&
    !(item.kind === "prompt" && item.steerAttempted)).length;
}

export function createTelegramQueueItemCountGetter<TContext = unknown>(
  store: Pick<TelegramQueueStore<TContext>, "getQueuedItems">,
): () => number {
  return () => countExecutableTelegramQueueItems(store.getQueuedItems());
}

export function createTelegramActiveTurnStore<
  TTurn extends PendingTelegramTurn = PendingTelegramTurn,
>(): TelegramActiveTurnStore<TTurn> {
  let activeTurn: TTurn | undefined;
  return {
    get: () => activeTurn,
    has: () => !!activeTurn,
    set: (turn) => {
      const previous = activeTurn;
      activeTurn = { ...turn };
      const protection = takeTurnProtection(activeTurnProtections, turn);
      if (protection) activeTurnProtections.set(activeTurn, protection);
      if (previous) takeTurnProtection(activeTurnProtections, previous)?.release();
    },
    clear: () => {
      const previous = activeTurn;
      activeTurn = undefined;
      if (previous) takeTurnProtection(activeTurnProtections, previous)?.release();
    },
    markNextAbortAnnouncement: () => {
      if (!activeTurn) return false;
      activeTurn.announceNextAbortOnEnd = true;
      return true;
    },
    clearNextAbortAnnouncement: () => {
      if (!activeTurn?.announceNextAbortOnEnd) return false;
      delete activeTurn.announceNextAbortOnEnd;
      return true;
    },
    getChatId: () => activeTurn?.chatId,
    getTarget: () =>
      activeTurn?.target ? { ...activeTurn.target } : undefined,
    getReplyToMessageId: () => activeTurn?.replyToMessageId,
    getGuestQueryId: () => activeTurn?.guestQueryId,
    getSourceMessageIds: () => activeTurn?.sourceMessageIds,
  };
}

/** Current captured targets only; skipped/receipt-held items remain work, never historical census. */
export function observeTelegramTargetQueueWork(
  target: TelegramQueueTarget & { threadId: number },
  activeTurn: Pick<TelegramQueueItemBase, "chatId" | "target"> | undefined,
  items: readonly Pick<TelegramQueueItemBase, "chatId" | "target">[],
): { protected: boolean; unknown: boolean } {
  let protectedWork = false,
    unknown =
      !Number.isSafeInteger(target.chatId) ||
      !Number.isSafeInteger(target.threadId) ||
      target.threadId <= 0;
  const observe = (item: Pick<TelegramQueueItemBase, "chatId" | "target">) => {
    if (item.chatId !== target.chatId && item.target?.chatId !== target.chatId)
      return;
    const captured = item.target;
    if (
      !captured ||
      captured.chatId !== item.chatId ||
      !Number.isSafeInteger(captured.threadId) ||
      !captured.threadId ||
      captured.threadId < 0
    ) {
      unknown = true;
      return;
    }
    if (
      captured.chatId === target.chatId &&
      captured.threadId === target.threadId
    )
      protectedWork = true;
  };
  if (activeTurn) observe(activeTurn);
  for (const item of items) observe(item);
  return { protected: protectedWork, unknown };
}

// --- Queue Mutations ---

export function partitionTelegramQueueItemsForHistory<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
): {
  historyTurns: PendingTelegramTurn[];
  remainingItems: TelegramQueueItem<TContext>[];
} {
  const historyTurns: PendingTelegramTurn[] = [];
  const remainingItems: TelegramQueueItem<TContext>[] = [];
  for (const item of items) {
    if (isPendingTelegramTurn(item) && item.queueLane !== "steer" && !item.steerAttempted &&
        item.surface !== "group" && item.surface !== "guest" && !item.guestQueryId) {
      historyTurns.push(item);
      continue;
    }
    remainingItems.push(item);
  }
  return { historyTurns, remainingItems };
}

export function planTelegramPromptEnqueue<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  foldQueuedPromptsIntoHistory: boolean,
): {
  historyTurns: PendingTelegramTurn[];
  remainingItems: TelegramQueueItem<TContext>[];
} {
  if (!foldQueuedPromptsIntoHistory) {
    return { historyTurns: [], remainingItems: items };
  }
  return partitionTelegramQueueItemsForHistory(items);
}

export function areTelegramQueueAdmissionReceiptsEqual(
  left: TelegramQueueAdmissionReceipt,
  right: TelegramQueueAdmissionReceipt,
): boolean {
  return (
    left.queueKind === right.queueKind &&
    left.receiptId === right.receiptId &&
    left.journalBindingKey === right.journalBindingKey &&
    left.sourceUpdateIds.length === right.sourceUpdateIds.length &&
    left.sourceUpdateIds.every(
      (updateId, index) => updateId === right.sourceUpdateIds[index],
    )
  );
}

function getTelegramQueueAdmissionReceiptKey(
  receipt: TelegramQueueAdmissionReceipt,
): string {
  return JSON.stringify([receipt.receiptId, receipt.journalBindingKey ?? null]);
}

function isDuplicateTelegramQueueAdmission<TContext>(
  items: TelegramQueueItem<TContext>[],
  item: TelegramQueueItem<TContext>,
): boolean {
  const incomingReceipts = item.admissionReceipts ?? [];
  if (incomingReceipts.length === 0) return false;
  const queuedReceipts = new Map<
    string,
    { receipt: TelegramQueueAdmissionReceipt; count: number }
  >();
  for (const queuedItem of items) {
    for (const receipt of queuedItem.admissionReceipts ?? []) {
      const key = getTelegramQueueAdmissionReceiptKey(receipt);
      const existing = queuedReceipts.get(key);
      if (existing) existing.count += 1;
      else queuedReceipts.set(key, { receipt, count: 1 });
    }
  }
  let duplicateCount = 0;
  for (const incoming of incomingReceipts) {
    const match = queuedReceipts.get(
      getTelegramQueueAdmissionReceiptKey(incoming),
    );
    if (!match) continue;
    if (
      match.count !== 1 ||
      !areTelegramQueueAdmissionReceiptsEqual(match.receipt, incoming)
    ) {
      throw new Error(
        `Conflicting Telegram queue receipt: ${incoming.receiptId}`,
      );
    }
    duplicateCount += 1;
  }
  if (duplicateCount === 0) return false;
  if (duplicateCount === incomingReceipts.length) return true;
  throw new Error("Telegram queue item overlaps an existing receipt.");
}

export function appendTelegramQueueItem<
  TContext = unknown,
  TItem extends TelegramQueueItem<TContext> = TelegramQueueItem<TContext>,
>(
  items: TelegramQueueItem<TContext>[],
  item: TItem,
): TelegramQueueItem<TContext>[] {
  assertTelegramQueueItemAdmissionValid(item);
  if (isDuplicateTelegramQueueAdmission(items, item)) return items;
  return [...items, item];
}

export function createTelegramQueueHandoff<TContext>(input: {
  handoffToken: string;
  item: TelegramQueueItem<TContext>;
  steerSupported?: boolean;
}): TelegramQueueHandoff {
  if (!input.handoffToken) {
    throw new Error("Telegram queue handoff token is required.");
  }
  const handoff = {
    handoffToken: input.handoffToken,
    payload: createTelegramQueueHandoffPayload(input.item, { steerSupported: input.steerSupported }),
  };
  if (
    Buffer.byteLength(JSON.stringify(handoff)) >
    TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES
  ) {
    throw new Error("Telegram queue handoff payload exceeds its byte limit.");
  }
  return handoff;
}

export function createTelegramQueueHandoffPayload<TContext>(
  item: TelegramQueueItem<TContext>,
  options: { steerSupported?: boolean } = {},
): TelegramQueueHandoffPayload {
  assertTelegramQueueItemAdmissionValid(item);
  if (item.kind === "prompt" && item.queueLane === "control") {
    throw new Error("Telegram continuations must remain in their original session.");
  }
  if (item.kind === "prompt" && (item.surface === "group" || item.surface === "guest")) {
    throw new Error("Shared Telegram requests must remain with their original reply owner.");
  }
  if (item.kind === "prompt" && (item.steerAttempted || item.steerPacketTail !== undefined || item.steerPacketSourceOrders !== undefined)) {
    throw new Error("Attempted Steer work cannot be transferred.");
  }
  if (item.queueLane === "steer" && (item.guestQueryId !== undefined || item.guestInlineMessageId !== undefined)) {
    throw new Error("Guest prompts cannot use Steer queue transfer.");
  }
  if (item.kind === "prompt" && item.textEdit !== undefined &&
      !validTextEdit(item.textEdit, item.sourceMessageIds, item.content, item.historyText)) {
    throw new Error("Invalid Telegram text edit ranges.");
  }
  if (item.queueLane === "steer" && options.steerSupported !== true) {
    throw new Error("Steer queue transfer requires compatible lane support.");
  }
  if (!item.admissionReceipts?.length) {
    throw new Error(
      "Telegram queue handoff requires durable admission receipts.",
    );
  }
  if (item.admissionReceipts.length > TELEGRAM_QUEUE_HANDOFF_MAX_RECEIPTS) {
    throw new Error("Telegram queue handoff has too many admission receipts.");
  }
  const base: TelegramQueueHandoffBase = {
    chatId: item.chatId,
    ...(item.target ? { target: item.target } : {}),
    ...(item.transportStamp ? { transportStamp: item.transportStamp } : {}),
    replyToMessageId: item.replyToMessageId,
    ...(item.guestQueryId ? { guestQueryId: item.guestQueryId } : {}),
    ...(item.guestInlineMessageId
      ? { guestInlineMessageId: item.guestInlineMessageId }
      : {}),
    queueOrder: item.queueOrder,
    queueLane: item.queueLane,
    laneOrder: item.laneOrder,
    statusSummary: item.statusSummary,
    admissionReceipts: item.admissionReceipts,
  };
  if (item.kind === "control") {
    return structuredClone({
      kind: item.kind,
      controlType: item.controlType,
      ...base,
    });
  }
  return structuredClone({
    kind: item.kind,
    ...base,
    sourceMessageIds: item.sourceMessageIds,
    ...(item.textEdit ? { textEdit: item.textEdit } : {}),
    queuedAttachments: item.queuedAttachments,
    content: item.content,
    historyText: item.historyText,
    ...(item.priorityEmoji ? { priorityEmoji: item.priorityEmoji } : {}),
    ...(item.reactionSuppressionEmoji
      ? { reactionSuppressionEmoji: item.reactionSuppressionEmoji }
      : {}),
    ...(item.voiceReplyPreferred !== undefined
      ? { voiceReplyPreferred: item.voiceReplyPreferred }
      : {}),
    ...(item.voiceReplyRequired !== undefined
      ? { voiceReplyRequired: item.voiceReplyRequired }
      : {}),
  });
}

export function restoreTelegramQueueHandoffPayload<TContext>(
  payload: TelegramQueueHandoffPayload,
  createControlExecution: (
    payload: TelegramControlQueueHandoffPayload,
  ) => PendingTelegramControlItem<TContext>["execute"],
): TelegramQueueItem<TContext> {
  const item: TelegramQueueItem<TContext> =
    payload.kind === "prompt"
      ? structuredClone(payload)
      : {
          ...structuredClone(payload),
          execute: createControlExecution(payload),
        };
  assertTelegramQueueItemAdmissionValid(item);
  return item;
}

function getTelegramQueueHandoffReceipt(
  payload: TelegramQueueHandoffPayload,
): TelegramQueueAdmissionReceipt {
  const receipt = payload.admissionReceipts[0];
  if (!receipt || payload.admissionReceipts.length !== 1) {
    throw new Error(
      "Telegram queue handoff requires exactly one complete receipt.",
    );
  }
  return receipt;
}

function findTelegramQueueReceiptItem<TContext>(
  items: readonly TelegramQueueItem<TContext>[],
  receipt: TelegramQueueAdmissionReceipt,
): TelegramQueueItem<TContext> | undefined {
  const receiptKey = getTelegramQueueAdmissionReceiptKey(receipt);
  let match: TelegramQueueItem<TContext> | undefined;
  let matchedReceipt: TelegramQueueAdmissionReceipt | undefined;
  for (const item of items) {
    for (const candidate of item.admissionReceipts ?? []) {
      if (getTelegramQueueAdmissionReceiptKey(candidate) !== receiptKey) {
        continue;
      }
      if (match) {
        throw new Error(
          `Conflicting Telegram queue receipt: ${receipt.receiptId}`,
        );
      }
      match = item;
      matchedReceipt = candidate;
    }
  }
  if (!match) return undefined;
  if (
    !matchedReceipt ||
    !areTelegramQueueAdmissionReceiptsEqual(matchedReceipt, receipt)
  ) {
    throw new Error(`Conflicting Telegram queue receipt: ${receipt.receiptId}`);
  }
  return match;
}

export function removeTelegramQueueItemByReceipt<TContext>(input: {
  receipt: TelegramQueueAdmissionReceipt;
  store: TelegramQueueStore<TContext>;
}): boolean {
  const current = input.store.getQueuedItems();
  const item = findTelegramQueueReceiptItem(current, input.receipt);
  if (!item) return false;
  input.store.setQueuedItems(current.filter((candidate) => candidate !== item));
  return true;
}

export function stageTelegramQueueHandoffPayload<TContext>(input: {
  payload: TelegramQueueHandoffPayload;
  store: TelegramQueueStore<TContext>;
  createControlExecution: (
    payload: TelegramControlQueueHandoffPayload,
  ) => PendingTelegramControlItem<TContext>["execute"];
}): TelegramQueueHandoffStageReceipt {
  const receipt = getTelegramQueueHandoffReceipt(input.payload);
  const item = restoreTelegramQueueHandoffPayload(
    input.payload,
    input.createControlExecution,
  );
  const current = input.store.getQueuedItems();
  const next = appendTelegramQueueItem(current, item);
  if (next !== current) input.store.setQueuedItems(next);
  return {
    status: "staged",
    receiptId: receipt.receiptId,
    sourceUpdateIds: [...receipt.sourceUpdateIds],
  };
}

export function createTelegramQueueHandoffStagingRuntime<TContext>(input: {
  liveStore: TelegramQueueStore<TContext>;
  createControlExecution: (
    payload: TelegramControlQueueHandoffPayload,
  ) => PendingTelegramControlItem<TContext>["execute"];
}): TelegramQueueHandoffStagingRuntime {
  const stagedStore = createTelegramQueueStore<TContext>();
  return {
    stage(payload) {
      const receipt = getTelegramQueueHandoffReceipt(payload);
      const liveItem = findTelegramQueueReceiptItem(
        input.liveStore.getQueuedItems(),
        receipt,
      );
      if (liveItem) {
        throw new Error(
          `Telegram queue handoff receipt ${receipt.receiptId} is already live.`,
        );
      }
      return stageTelegramQueueHandoffPayload({
        payload,
        store: stagedStore,
        createControlExecution: input.createControlExecution,
      });
    },
    accept(receipt) {
      const stagedItems = stagedStore.getQueuedItems();
      const stagedItem = findTelegramQueueReceiptItem(stagedItems, receipt);
      if (!stagedItem) {
        return Boolean(
          findTelegramQueueReceiptItem(
            input.liveStore.getQueuedItems(),
            receipt,
          ),
        );
      }
      const current = input.liveStore.getQueuedItems();
      const next = appendTelegramQueueItem(current, stagedItem);
      if (next !== current) input.liveStore.setQueuedItems(next);
      stagedStore.setQueuedItems(
        stagedItems.filter((candidate) => candidate !== stagedItem),
      );
      return true;
    },
    cancel(receipt) {
      const stagedItems = stagedStore.getQueuedItems();
      const stagedItem = findTelegramQueueReceiptItem(stagedItems, receipt);
      if (!stagedItem) return false;
      stagedStore.setQueuedItems(
        stagedItems.filter((candidate) => candidate !== stagedItem),
      );
      return true;
    },
    hasStaged(receipt) {
      return Boolean(
        findTelegramQueueReceiptItem(stagedStore.getQueuedItems(), receipt),
      );
    },
  };
}

function getTelegramPromptTextSignature(item: PendingTelegramTurn): string {
  return item.content
    .filter(
      (entry): entry is TelegramPromptTextContent => entry.type === "text",
    )
    .map((entry) => entry.text)
    .join("\n");
}

function isDuplicateTelegramPromptTurn(
  left: PendingTelegramTurn,
  right: PendingTelegramTurn,
): boolean {
  return (
    left.chatId === right.chatId &&
    left.target?.threadId === right.target?.threadId &&
    left.replyToMessageId === right.replyToMessageId &&
    getTelegramPromptTextSignature(left) ===
      getTelegramPromptTextSignature(right)
  );
}

export function appendTelegramPromptTurnOnce<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  turn: PendingTelegramTurn,
): { items: TelegramQueueItem<TContext>[]; appended: boolean } {
  assertTelegramQueueItemAdmissionValid(turn);
  if (isDuplicateTelegramQueueAdmission(items, turn)) {
    return { items, appended: false };
  }
  const hasAdmissionReceipts = (turn.admissionReceipts?.length ?? 0) > 0;
  const duplicate =
    !hasAdmissionReceipts &&
    items.some(
      (item) =>
        isPendingTelegramTurn(item) &&
        (item.admissionReceipts?.length ?? 0) === 0 &&
        isDuplicateTelegramPromptTurn(item, turn),
    );
  if (duplicate) return { items, appended: false };
  return {
    items: [...items, turn].sort(compareTelegramQueueItems),
    appended: true,
  };
}

export function compareTelegramQueueItems<TContext = unknown>(
  left: TelegramQueueItem<TContext>,
  right: TelegramQueueItem<TContext>,
): number {
  assertTelegramQueueItemAdmissionValid(left);
  assertTelegramQueueItemAdmissionValid(right);
  const laneRankDelta =
    getTelegramQueueLaneRank(left.queueLane) -
    getTelegramQueueLaneRank(right.queueLane);
  if (laneRankDelta !== 0) return laneRankDelta;
  if (left.laneOrder !== right.laneOrder) {
    return left.laneOrder - right.laneOrder;
  }
  return left.queueOrder - right.queueOrder;
}

export interface TelegramQueueMessageScope {
  chatId?: number;
  threadId?: number;
}

function isTelegramQueueItemInMessageScope<TContext = unknown>(
  item: TelegramQueueItem<TContext>,
  scope: TelegramQueueMessageScope | undefined,
): boolean {
  if (!scope) return true;
  if (typeof scope.chatId === "number" && item.chatId !== scope.chatId) {
    return false;
  }
  if (typeof scope.threadId === "number") {
    return item.target?.threadId === scope.threadId;
  }
  return true;
}

export function removeTelegramQueueItemsByMessageIds<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  messageIds: number[],
  scope?: TelegramQueueMessageScope,
): {
  items: TelegramQueueItem<TContext>[];
  removedItems: TelegramQueueItem<TContext>[];
  removedCount: number;
} {
  if (messageIds.length === 0 || items.length === 0) {
    return { items, removedItems: [], removedCount: 0 };
  }
  const deletedMessageIds = new Set(messageIds);
  const nextItems: TelegramQueueItem<TContext>[] = [];
  const removedItems: TelegramQueueItem<TContext>[] = [];
  for (const item of items) {
    const shouldRemove =
      isPendingTelegramTurn(item) &&
      !item.steerAttempted &&
      isTelegramQueueItemInMessageScope(item, scope) &&
      item.sourceMessageIds.some((messageId) =>
        deletedMessageIds.has(messageId),
      );
    (shouldRemove ? removedItems : nextItems).push(item);
  }
  return {
    items: nextItems,
    removedItems,
    removedCount: removedItems.length,
  };
}

function removeTelegramQueuedGuestPromptByOrder<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  queueOrder: number,
): {
  items: TelegramQueueItem<TContext>[];
  removedItems: PendingTelegramTurn[];
  removedCount: number;
} {
  const index = items.findIndex((item) => {
    return (
      isPendingTelegramTurn(item) &&
      item.guestQueryId !== undefined &&
      item.queueOrder === queueOrder
    );
  });
  if (index < 0) return { items, removedItems: [], removedCount: 0 };
  const removedItem = items[index] as PendingTelegramTurn;
  return {
    items: [...items.slice(0, index), ...items.slice(index + 1)],
    removedItems: [removedItem],
    removedCount: 1,
  };
}

export function applyTelegramQueuePromptReactionDisposition<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  messageId: number,
  disposition: TelegramQueueReactionDisposition,
  destinationLaneOrder?: number,
  scope?: TelegramQueueMessageScope,
): { items: TelegramQueueItem<TContext>[]; changed: boolean } {
  if (
    disposition.kind === "reaction-transition" &&
    disposition.promptLane !== undefined &&
    !["steer", "priority", "default"].includes(disposition.promptLane)
  ) {
    throw new Error("Telegram prompt lane selection is invalid.");
  }
  let nextItems = items;
  for (const [index, item] of items.entries()) {
    if (
      !isPendingTelegramTurn(item) ||
      item.steerAttempted ||
      item.queueLane === "control" ||
      !isTelegramQueueItemInMessageScope(item, scope) ||
      !item.sourceMessageIds.includes(messageId)
    ) {
      continue;
    }
    const isPriority =
      disposition.kind === "reaction-transition"
        ? disposition.priorityEmoji === undefined
          ? item.queueLane === "priority"
          : disposition.priorityEmoji !== null
        : disposition.kind === "priority" ||
          disposition.kind === "priority-suppressed";
    const queueLane: TelegramQueueLane =
      disposition.kind === "reaction-transition"
        ? (disposition.promptLane ??
          (disposition.priorityEmoji === undefined
            ? item.queueLane
            : isPriority ? "priority" : "default"))
        : isPriority ? "priority" : "default";
    const laneOrder =
      item.queueLane === queueLane ? item.laneOrder : destinationLaneOrder;
    if (laneOrder === undefined) {
      throw new Error("Telegram destination lane order is unavailable.");
    }
    const priorityEmoji =
      disposition.kind === "reaction-transition"
        ? disposition.priorityEmoji === undefined
          ? item.priorityEmoji
          : (disposition.priorityEmoji ?? undefined)
        : disposition.kind === "priority"
          ? disposition.emoji
          : disposition.kind === "priority-suppressed"
            ? disposition.priorityEmoji
            : undefined;
    const reactionSuppressionEmoji =
      disposition.kind === "reaction-transition"
        ? disposition.suppressionEmoji === undefined
          ? item.reactionSuppressionEmoji
          : (disposition.suppressionEmoji ?? undefined)
        : disposition.kind === "suppressed"
          ? disposition.emoji
          : disposition.kind === "priority-suppressed"
            ? disposition.suppressionEmoji
            : undefined;
    if (
      item.queueLane === queueLane &&
      item.laneOrder === laneOrder &&
      item.priorityEmoji === priorityEmoji &&
      item.reactionSuppressionEmoji === reactionSuppressionEmoji
    ) {
      continue;
    }
    if (nextItems === items) nextItems = [...items];
    nextItems[index] = {
      ...item,
      queueLane,
      laneOrder,
      priorityEmoji,
      reactionSuppressionEmoji,
    };
  }
  return { items: nextItems, changed: nextItems !== items };
}

export function consumeDispatchedTelegramPrompt<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  hasPendingDispatch: boolean,
): {
  activeTurn?: PendingTelegramTurn;
  remainingItems: TelegramQueueItem<TContext>[];
} {
  if (!hasPendingDispatch) {
    return { activeTurn: undefined, remainingItems: items };
  }
  const nextItem = items[0];
  if (!nextItem || !isPendingTelegramTurn(nextItem)) {
    return { activeTurn: undefined, remainingItems: items };
  }
  if (nextItem.steerPacketTail !== undefined) {
    const packet = [nextItem, ...nextItem.steerPacketTail];
    const originals = new Set<TelegramQueueItem<TContext>>(packet);
    return { activeTurn: projectTelegramSteerPacketTurn(packet), remainingItems: items.filter(item => !originals.has(item)) };
  }
  return { activeTurn: nextItem, remainingItems: items.slice(1) };
}

export function truncateTelegramQueueSummary(
  text: string,
  maxWords = 5,
  maxLength = 40,
): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const words = normalized.split(" ");
  let summary = words.slice(0, maxWords).join(" ");
  if (summary.length === 0) summary = normalized;
  if (summary.length > maxLength) {
    summary = summary.slice(0, maxLength).trimEnd();
  }
  return summary.length < normalized.length || words.length > maxWords
    ? `${summary}…`
    : summary;
}

export function canDispatchTelegramTurnState(
  state: TelegramDispatchGuardState,
): boolean {
  return (
    !state.compactionInProgress &&
    !state.hasActiveTelegramTurn &&
    !state.hasPendingTelegramDispatch &&
    state.isIdle &&
    !state.hasPendingMessages
  );
}

export interface TelegramDispatchReadinessDeps<TContext> {
  isCompactionInProgress: () => boolean;
  hasActiveTurn: () => boolean;
  hasDispatchPending: () => boolean;
  isIdle: (ctx: TContext) => boolean;
  hasPendingMessages: (ctx: TContext) => boolean;
}

export function createTelegramDispatchReadinessChecker<TContext>(
  deps: TelegramDispatchReadinessDeps<TContext>,
): (ctx: TContext) => boolean {
  return (ctx) =>
    canDispatchTelegramTurnState({
      compactionInProgress: deps.isCompactionInProgress(),
      hasActiveTelegramTurn: deps.hasActiveTurn(),
      hasPendingTelegramDispatch: deps.hasDispatchPending(),
      isIdle: deps.isIdle(ctx),
      hasPendingMessages: deps.hasPendingMessages(ctx),
    });
}

export function buildPendingTelegramControlItem<TContext = unknown>(options: {
  chatId: number;
  target?: TelegramQueueTarget;
  replyToMessageId: number;
  controlType: PendingTelegramControlItem<TContext>["controlType"];
  queueOrder: number;
  laneOrder: number;
  statusSummary: string;
  admissionReceipts?: TelegramQueueAdmissionReceipt[];
  execute: PendingTelegramControlItem<TContext>["execute"];
}): PendingTelegramControlItem<TContext> {
  return {
    kind: "control",
    controlType: options.controlType,
    chatId: options.chatId,
    ...(options.target ? { target: options.target } : {}),
    replyToMessageId: options.replyToMessageId,
    queueOrder: options.queueOrder,
    queueLane: "control",
    laneOrder: options.laneOrder,
    statusSummary: options.statusSummary,
    ...(options.admissionReceipts?.length
      ? { admissionReceipts: structuredClone(options.admissionReceipts) }
      : {}),
    execute: options.execute,
  };
}

export interface TelegramControlItemBuilderDeps {
  allocateItemOrder: () => number;
  allocateControlOrder: () => number;
}

export function createTelegramControlItemBuilder<TContext = unknown>(
  deps: TelegramControlItemBuilderDeps,
): (options: {
  chatId: number;
  target?: TelegramQueueTarget;
  replyToMessageId: number;
  controlType: PendingTelegramControlItem<TContext>["controlType"];
  statusSummary: string;
  admissionReceipts?: TelegramQueueAdmissionReceipt[];
  execute: PendingTelegramControlItem<TContext>["execute"];
}) => PendingTelegramControlItem<TContext> {
  return (options) =>
    buildPendingTelegramControlItem<TContext>({
      ...options,
      queueOrder: deps.allocateItemOrder(),
      laneOrder: deps.allocateControlOrder(),
    });
}

// --- Dispatch Planning ---

export type TelegramQueueDispatchAction<TContext = unknown> =
  | { kind: "none"; remainingItems: TelegramQueueItem<TContext>[] }
  | { kind: "steer"; item: PendingTelegramTurn; packet: readonly PendingTelegramTurn[]; remainingItems: TelegramQueueItem<TContext>[] }
  | {
      kind: "control";
      item: PendingTelegramControlItem<TContext>;
      remainingItems: TelegramQueueItem<TContext>[];
    }
  | {
      kind: "prompt";
      item: PendingTelegramTurn;
      remainingItems: TelegramQueueItem<TContext>[];
    };

export type TelegramSteerPacketPlan =
  | { kind: "none" }
  | { kind: "skip"; item: PendingTelegramTurn }
  | { kind: "packet"; items: readonly PendingTelegramTurn[] };

/** Plan a fixed ready prefix; publication/settlement remain with the Queue effect shell. */
export function planTelegramSteerPacket<TContext>(
  items: readonly TelegramQueueItem<TContext>[],
  options: {
    blocked: boolean;
    isItemReady: (item: TelegramQueueItem<TContext>) => boolean;
    canAppend?: (packet: readonly PendingTelegramTurn[], item: PendingTelegramTurn) => boolean;
  },
): TelegramSteerPacketPlan {
  if (options.blocked) return { kind: "none" };
  const ordered = [...items].sort(compareTelegramQueueItems);
  if (ordered.some((item) => item.queueLane === "control" && options.isItemReady(item))) {
    return { kind: "none" };
  }
  const packet: PendingTelegramTurn[] = [];
  for (const item of ordered) {
    if (item.queueLane !== "steer" || !isPendingTelegramTurn(item)) continue;
    if (item.steerAttempted || !options.isItemReady(item) || item.guestQueryId !== undefined || item.guestInlineMessageId !== undefined) break;
    if (item.reactionSuppressionEmoji) {
      if (packet.length === 0) return { kind: "skip", item };
      break;
    }
    const first = packet[0];
    // Each group request owns a separate reply, even for the same requester and topic.
    if (first && (first.surface === "group" || item.surface === "group" || !isSameTelegramPromptNamespace(first, item))) break;
    if (options.canAppend && !options.canAppend(packet, item)) break;
    packet.push(item);
  }
  return packet.length > 0 ? { kind: "packet", items: packet } : { kind: "none" };
}

function buildTelegramSteerPacketContent(packet: readonly PendingTelegramTurn[], idleTask = false): TelegramPromptContent[] {
  const content = packet.flatMap((item, index) => [
    ...(index > 0 ? [{ type: "text" as const, text: "\n\n" }] : []), ...item.content,
  ]);
  // Ordinary idle prompts must retain origin detection by before_agent_start.
  return idleTask ? [{ type: "text", text: "[telegram]\n" }, ...content] : content;
}

function createTelegramSteerPacketBudget(idleTask = false) {
  let packetBytes = idleTask ? 64 : 0;
  return (packet: readonly PendingTelegramTurn[], item: PendingTelegramTurn): boolean => {
    const bytes = Buffer.byteLength(JSON.stringify(item.content)) +
      (packet.length > 0 ? Buffer.byteLength("\n\n") : 0) + 64;
    if (packetBytes + bytes > TELEGRAM_QUEUE_HANDOFF_PAYLOAD_MAX_BYTES) return false;
    packetBytes += bytes;
    return true;
  };
}

export function isTelegramSteerItemWithinIdleCapacity(item: PendingTelegramTurn): boolean {
  return createTelegramSteerPacketBudget(true)([], item);
}

function projectTelegramSteerPacketTurn(packet: readonly PendingTelegramTurn[]): PendingTelegramTurn {
  const first = packet[0];
  if (!first) throw new Error("Steer packet cannot be empty.");
  const projected: PendingTelegramTurn = {
    ...first,
    content: buildTelegramSteerPacketContent(packet, true),
    historyText: packet.map(item => item.historyText).join("\n\n"),
    sourceMessageIds: [...new Set(packet.flatMap(item => item.sourceMessageIds))],
    queuedAttachments: packet.flatMap(item => item.queuedAttachments),
    admissionReceipts: packet.flatMap(item => item.admissionReceipts ?? []),
    voiceReplyPreferred: packet.some(item => item.voiceReplyPreferred === true),
    voiceReplyRequired: packet.some(item => item.voiceReplyRequired === true),
    steerPacketSourceOrders: packet.map(item => item.queueOrder),
  };
  delete projected.steerPacketTail;
  return projected;
}

function isSameTelegramPromptNamespace(
  left: Pick<PendingTelegramTurn, "chatId" | "target" | "transportStamp">, right: PendingTelegramTurn,
): boolean {
  return left.chatId === right.chatId &&
    left.target?.chatId === right.target?.chatId &&
    left.target?.threadId === right.target?.threadId &&
    left.transportStamp?.profile === right.transportStamp?.profile &&
    left.transportStamp?.generation === right.transportStamp?.generation;
}

export interface TelegramSteerBoundaryRuntimeDeps<TContext> extends TelegramQueueStore<TContext> {
  isContextCurrent: (ctx: TContext) => boolean;
  isBlocked: (ctx: TContext) => boolean;
  getGeneration: () => number;
  isItemReady: (item: TelegramQueueItem<TContext>, ctx: TContext) => boolean;
  isItemCurrent: (item: PendingTelegramTurn, ctx: TContext) => boolean;
  getActiveTurn: () => PendingTelegramTurn | undefined;
  acquireActiveTurnProtection?: TelegramAcquireActiveTurnProtection;
  capturePacketAuthority?: (target: TelegramQueueTarget, packet: readonly PendingTelegramTurn[]) => (() => void) | undefined;
  commitPacket: (items: readonly PendingTelegramTurn[], ctx: TContext) => boolean;
  discardItem: (item: PendingTelegramTurn, ctx: TContext) => boolean;
  updateStatus: (ctx: TContext) => void;
  recordRuntimeEvent?: TelegramRuntimeEventRecorderPort["recordRuntimeEvent"];
}

/** One publication attempt; journal ACK is source disposition, never SDK/model-use confirmation. */
export function createTelegramSteerBoundaryRuntime<TContext>(deps: TelegramSteerBoundaryRuntimeDeps<TContext>) {
  const nativeProtections = new Map<number, Map<string, TelegramTurnProtectionRelease>>();
  const updateStatus = (ctx: TContext): void => {
    try { if (deps.isContextCurrent(ctx)) deps.updateStatus(ctx); } catch (error) {
      if (!isPiStaleContextError(error)) {
        try { deps.recordRuntimeEvent?.("queue", error, { phase: "steer-status" }); } catch { /* Diagnostic failure cannot replay input. */ }
      }
    }
  };
  const report = (error: unknown, phase: string, ctx: TContext): void => {
    try { deps.recordRuntimeEvent?.("queue", error, { phase }); } catch { /* Diagnostics cannot replay input. */ }
    updateStatus(ctx);
  };
  const releaseProtection = (release: TelegramTurnProtectionRelease): void => {
    try { release(); } catch (error) {
      try { deps.recordRuntimeEvent?.("queue", error, { phase: "steer-protection-release" }); } catch { /* Continue releasing other targets. */ }
    }
  };
  return {
    // Settlement and teardown must pass the generation they own, not look up its replacement.
    releaseNativeSteerProtection(generation: number): void {
      const protections = nativeProtections.get(generation);
      nativeProtections.delete(generation);
      for (const release of protections?.values() ?? []) releaseProtection(release);
    },
    onTurnEnd(event: Pick<TurnEndEvent, "turnIndex" | "outcome">, ctx: TContext): TurnEndEventResult | undefined {
      const generation = deps.getGeneration();
      let releaseUnpublished: TelegramTurnProtectionRelease | undefined;
      const current = () => deps.isContextCurrent(ctx) && generation === deps.getGeneration();
      const blocked = () => !current() || event.outcome !== "completed" || deps.isBlocked(ctx);
      try {
        if (blocked()) return;
        const matchesActive = (item: TelegramQueueItem<TContext>) => {
          const active = deps.getActiveTurn();
          return item.kind !== "prompt" || (item.surface !== "group" && active?.surface !== "group" &&
            !active?.guestQueryId && (!active || isSameTelegramPromptNamespace(active, item)));
        };
        const ready = (item: TelegramQueueItem<TContext>) => deps.isItemReady(item, ctx) && matchesActive(item);
        // Skipped heads settle under the same exact owner before recapturing a fresh packet.
        const budget = deps.getQueuedItems().length;
        for (let index = 0; index <= budget; index++) {
          const plan = planTelegramSteerPacket(deps.getQueuedItems(), {
            blocked: blocked(), isItemReady: ready, canAppend: createTelegramSteerPacketBudget(),
          });
          if (plan.kind === "none") return;
          if (plan.kind === "skip") {
            if (blocked() || !deps.discardItem(plan.item, ctx)) return;
            if (!current()) return;
            deps.setQueuedItems(deps.getQueuedItems().filter(item => item !== plan.item));
            continue;
          }
          const packet = plan.items;
          const content = buildTelegramSteerPacketContent(packet);
          const draft: NonNullable<TurnEndEventResult["entries"]>[number] = {
            type: "custom_message", customType: "telegram-steer", content, display: true,
            details: { boundaryTurnIndex: event.turnIndex, queueOrders: packet.map(item => item.queueOrder) },
          };
          const active = deps.getActiveTurn();
          const canCommit = () => !packet.some(item => !ready(item) || !deps.getQueuedItems().includes(item)) &&
            !blocked() && deps.getActiveTurn() === active;
          if (!canCommit()) return;
          const first = packet[0]!;
          const namespace = { chatId: first.chatId, target: first.target && { ...first.target },
            transportStamp: first.transportStamp && { ...first.transportStamp } };
          const target = namespace.target ?? { chatId: namespace.chatId };
          const protectionKey = JSON.stringify([target.chatId, target.threadId,
            namespace.transportStamp?.profile, namespace.transportStamp?.generation]);
          let protections = active ? undefined : nativeProtections.get(generation);
          const retained = protections?.get(protectionKey);
          if (!active && !retained && deps.acquireActiveTurnProtection) {
            // Settlement can close this run even before its first packet publishes a lease.
            if (!protections) nativeProtections.set(generation, protections = new Map());
            releaseUnpublished = deps.acquireActiveTurnProtection({ ...target }, packet);
            if (!canCommit()) return;
          }
          // A run can share its target lease, never an earlier packet's receipt proof.
          const assertPacket = active || retained ? deps.capturePacketAuthority?.({ ...target }, packet) : undefined;
          const assertProtection = () => {
            (retained ?? releaseUnpublished)?.assertCurrent?.();
            assertPacket?.();
            if ((protections && (nativeProtections.get(generation) !== protections || protections.get(protectionKey) !== retained)) ||
                packet.some(item => !isSameTelegramPromptNamespace(namespace, item)))
              throw new Error("Steer packet protection or destination changed before publication.");
          };
          assertProtection();
          // Keep the same Queue objects/receipts: a refused prefix cannot become a new attempt.
          for (const item of packet) item.steerAttempted = true;
          if (!deps.commitPacket(packet, ctx)) {
            report(new Error("Steer packet receipt settlement is unconfirmed."), "steer-settlement-unconfirmed", ctx);
            return;
          }
          if (blocked() || packet.some(item => !matchesActive(item) ||
              !deps.isItemCurrent(item, ctx) || !deps.getQueuedItems().includes(item))) {
            report(new Error("Steer packet authority changed before publication."), "steer-publication-refused", ctx);
            return;
          }
          assertProtection();
          const selected = new Set<TelegramQueueItem<TContext>>(packet);
          deps.setQueuedItems(deps.getQueuedItems().filter(item => !selected.has(item)));
          updateStatus(ctx);
          if (!current() || deps.isBlocked(ctx) || deps.getActiveTurn() !== active) {
            report(new Error("Steer publication was refused after source disposition."), "steer-publication-refused", ctx);
            return;
          }
          assertProtection();
          if (releaseUnpublished && protections) {
            protections.set(protectionKey, releaseUnpublished);
            releaseUnpublished = undefined;
          }
          return { entries: [draft], continue: true };
        }
      } catch (error) {
        report(error, "steer-attempt-failed", ctx);
      } finally {
        if (releaseUnpublished) releaseProtection(releaseUnpublished);
      }
      return undefined;
    },
  };
}

export function planNextTelegramQueueAction<TContext = unknown>(
  items: TelegramQueueItem<TContext>[],
  canDispatch: boolean,
): TelegramQueueDispatchAction<TContext> {
  if (!canDispatch || items.length === 0) {
    return { kind: "none", remainingItems: items };
  }
  const [firstItem, ...remainingItems] = items;
  if (!firstItem) {
    return { kind: "none", remainingItems: items };
  }
  assertTelegramQueueItemAdmissionValid(firstItem);
  if (isPendingTelegramTurn(firstItem)) {
    if (firstItem.steerAttempted) return { kind: "none", remainingItems: items };
    // Steer needs whole-packet idle/boundary dispatch, never this single-prompt fallback.
    if (firstItem.queueLane === "steer") return { kind: "none", remainingItems: items };
    return { kind: "prompt", item: firstItem, remainingItems: items };
  }
  return { kind: "control", item: firstItem, remainingItems };
}

export function shouldDispatchAfterTelegramAgentEnd(options: {
  hasTurn: boolean;
  stopReason?: string;
  foldQueuedPromptsIntoHistory: boolean;
}): boolean {
  if (!options.hasTurn) return true;
  if (options.stopReason === "aborted") {
    return !options.foldQueuedPromptsIntoHistory;
  }
  return true;
}

// --- Agent Runtime ---

export interface TelegramAgentStartPlan<TContext = unknown> {
  activeTurn?: PendingTelegramTurn;
  remainingItems: TelegramQueueItem<TContext>[];
  shouldResetPendingModelSwitch: boolean;
  shouldResetToolExecutions: boolean;
  shouldClearDispatchPending: boolean;
  shouldClearAbortHistory: boolean;
}

export interface TelegramAgentStartRuntimeDeps<
  TTurn extends PendingTelegramTurn,
  TContext = unknown,
> extends TelegramRuntimeEventRecorderPort {
  queuedItems: TelegramQueueItem<TContext>[];
  hasPendingDispatch: boolean;
  hasActiveTurn: boolean;
  resetToolExecutions: () => void;
  resetPendingModelSwitch: () => void;
  setQueuedItems: (items: TelegramQueueItem<TContext>[]) => void;
  clearDispatchPending: () => void;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  setActiveTurn: (turn: TTurn) => void;
  onPromptHandedOff?: (turn: TTurn) => void;
  createPreviewState: () => void;
  startTypingLoop: () => void;
  updateStatus: () => void;
}

export interface TelegramAgentStartHookRuntimeDeps<
  TTurn extends PendingTelegramTurn,
  TContext = unknown,
> extends TelegramRuntimeEventRecorderPort {
  setAbortHandler: (ctx: TContext) => void;
  getQueuedItems: () => TelegramQueueItem<TContext>[];
  hasPendingDispatch: () => boolean;
  hasActiveTurn: () => boolean;
  resetToolExecutions: () => void;
  resetPendingModelSwitch: () => void;
  setQueuedItems: (items: TelegramQueueItem<TContext>[]) => void;
  clearDispatchPending: () => void;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  setActiveTurn: (turn: TTurn) => void;
  onPromptHandedOff?: (turn: TTurn, ctx: TContext) => void;
  createPreviewState: () => void;
  startTypingLoop: (ctx: TContext) => void;
  updateStatus: (ctx: TContext) => void;
}

export type TelegramAgentStartHookEvent = unknown;

export interface TelegramToolExecutionRuntimeDeps {
  getActiveToolExecutions: () => number;
  setActiveToolExecutions: (count: number) => void;
}

export interface TelegramToolExecutionEndRuntimeDeps extends TelegramToolExecutionRuntimeDeps {
  triggerPendingModelSwitchAbort: () => void;
}

export interface TelegramToolExecutionHookRuntimeDeps<
  TContext,
> extends TelegramToolExecutionRuntimeDeps {
  triggerPendingModelSwitchAbort: (ctx: TContext) => unknown;
}

export type TelegramToolExecutionHookEvent = unknown;

export function buildTelegramAgentStartPlan<TContext = unknown>(options: {
  queuedItems: TelegramQueueItem<TContext>[];
  hasPendingDispatch: boolean;
  hasActiveTurn: boolean;
}): TelegramAgentStartPlan<TContext> {
  if (options.hasActiveTurn || !options.hasPendingDispatch) {
    return {
      activeTurn: undefined,
      remainingItems: options.queuedItems,
      shouldResetPendingModelSwitch: true,
      shouldResetToolExecutions: true,
      shouldClearDispatchPending: options.hasPendingDispatch,
      shouldClearAbortHistory:
        !options.hasActiveTurn && !options.hasPendingDispatch,
    };
  }
  const nextDispatch = consumeDispatchedTelegramPrompt(
    options.queuedItems,
    options.hasPendingDispatch,
  );
  return {
    activeTurn: nextDispatch.activeTurn,
    remainingItems: nextDispatch.remainingItems,
    shouldResetPendingModelSwitch: true,
    shouldResetToolExecutions: true,
    shouldClearDispatchPending: options.hasPendingDispatch,
    shouldClearAbortHistory: false,
  };
}

export function handleTelegramAgentStartRuntime<
  TTurn extends PendingTelegramTurn,
  TContext = unknown,
>(deps: TelegramAgentStartRuntimeDeps<TTurn, TContext>): void {
  const startPlan = buildTelegramAgentStartPlan({
    queuedItems: deps.queuedItems,
    hasPendingDispatch: deps.hasPendingDispatch,
    hasActiveTurn: deps.hasActiveTurn,
  });
  if (startPlan.shouldResetToolExecutions) deps.resetToolExecutions();
  if (startPlan.shouldResetPendingModelSwitch) deps.resetPendingModelSwitch();
  if (startPlan.shouldClearAbortHistory) {
    deps.setFoldQueuedPromptsIntoHistory(false);
  }
  const pendingHead = deps.queuedItems[0];
  const protection = startPlan.shouldClearDispatchPending && pendingHead?.kind === "prompt"
    ? takeTurnProtection(pendingTurnProtections, pendingHead)
    : undefined;
  let transferred = false;
  try {
    deps.setQueuedItems(startPlan.remainingItems);
    if (startPlan.shouldClearDispatchPending) deps.clearDispatchPending();
    if (startPlan.activeTurn) {
      if (protection) activeTurnProtections.set(startPlan.activeTurn, protection);
      deps.setActiveTurn(startPlan.activeTurn as TTurn);
      transferred = true;
    }
  } finally {
    if (!transferred && protection) {
      if (startPlan.activeTurn) activeTurnProtections.delete(startPlan.activeTurn);
      protection.release();
    }
  }
  if (startPlan.activeTurn) {
    const activeTurn = startPlan.activeTurn as TTurn;
    try {
      deps.onPromptHandedOff?.(activeTurn);
    } catch (error) {
      deps.recordRuntimeEvent?.("queue", error, {
        phase: "prompt-handoff-receipt-settlement",
      });
    }
    deps.createPreviewState();
    deps.startTypingLoop();
  }
  deps.updateStatus();
}

export function createTelegramAgentStartHook<
  TTurn extends PendingTelegramTurn,
  TContext = unknown,
>(deps: TelegramAgentStartHookRuntimeDeps<TTurn, TContext>) {
  return async (
    _event: TelegramAgentStartHookEvent,
    ctx: TContext,
  ): Promise<void> => {
    deps.setAbortHandler(ctx);
    handleTelegramAgentStartRuntime<TTurn, TContext>({
      queuedItems: deps.getQueuedItems(),
      hasPendingDispatch: deps.hasPendingDispatch(),
      hasActiveTurn: deps.hasActiveTurn(),
      resetToolExecutions: deps.resetToolExecutions,
      resetPendingModelSwitch: deps.resetPendingModelSwitch,
      setQueuedItems: deps.setQueuedItems,
      clearDispatchPending: deps.clearDispatchPending,
      setFoldQueuedPromptsIntoHistory: deps.setFoldQueuedPromptsIntoHistory,
      setActiveTurn: deps.setActiveTurn,
      onPromptHandedOff: (turn) => deps.onPromptHandedOff?.(turn, ctx),
      createPreviewState: deps.createPreviewState,
      recordRuntimeEvent: deps.recordRuntimeEvent,
      startTypingLoop: () => deps.startTypingLoop(ctx),
      updateStatus: () => deps.updateStatus(ctx),
    });
  };
}

export function getNextTelegramToolExecutionCount(options: {
  currentCount: number;
  event: "start" | "end";
}): number {
  if (options.event === "start") {
    return options.currentCount + 1;
  }
  return Math.max(0, options.currentCount - 1);
}

export function handleTelegramToolExecutionStartRuntime(
  deps: TelegramToolExecutionRuntimeDeps,
): void {
  deps.setActiveToolExecutions(
    getNextTelegramToolExecutionCount({
      currentCount: deps.getActiveToolExecutions(),
      event: "start",
    }),
  );
}

export function handleTelegramToolExecutionEndRuntime(
  deps: TelegramToolExecutionEndRuntimeDeps,
): void {
  deps.setActiveToolExecutions(
    getNextTelegramToolExecutionCount({
      currentCount: deps.getActiveToolExecutions(),
      event: "end",
    }),
  );
  deps.triggerPendingModelSwitchAbort();
}

export type TelegramAgentLifecycleHooksRuntimeDeps<
  TTurn extends PendingTelegramTurn,
  TContext,
  TMessage,
  TReplyMarkup = unknown,
> = TelegramAgentStartHookRuntimeDeps<TTurn, TContext> &
  TelegramAgentEndHookRuntimeDeps<TTurn, TContext, TMessage, TReplyMarkup> &
  TelegramToolExecutionHookRuntimeDeps<TContext>;

export function createTelegramAgentLifecycleHooks<
  TTurn extends PendingTelegramTurn,
  TContext,
  TMessage,
  TReplyMarkup = unknown,
>(
  deps: TelegramAgentLifecycleHooksRuntimeDeps<
    TTurn,
    TContext,
    TMessage,
    TReplyMarkup
  >,
) {
  const onAgentStart = createTelegramAgentStartHook<TTurn, TContext>(deps);
  const deliverAgentEnd = createTelegramAgentEndHook<
    TTurn,
    TContext,
    TMessage,
    TReplyMarkup
  >(deps);
  let retainedError: { turn: TTurn; assistant: TelegramAgentEndAssistantResult } | undefined;
  return {
    onAgentStart,
    async onAgentEnd(
      event: TelegramAgentEndHookEvent<TMessage>,
      ctx: TContext,
    ): Promise<void> {
      const turn = deps.getActiveTurn();
      const assistant = turn ? deps.extractAssistant(event.messages) : {};
      if (turn && assistant.stopReason === "error") {
        retainedError = { turn, assistant };
        deps.recordRuntimeEvent?.(
          "provider-retry",
          new Error("Retained Telegram turn after retryable agent error"),
          { phase: "retained", hasFinalText: !!assistant.text?.trim() },
        );
        return;
      }
      if (retainedError) {
        retainedError = undefined;
        deps.recordRuntimeEvent?.(
          "provider-retry",
          new Error("Recovered retained Telegram turn after agent retry"),
          { phase: "recovered" },
        );
      }
      await deliverAgentEnd(event, ctx, assistant);
    },
    async onAgentSettled(event: unknown, ctx: TContext): Promise<void> {
      const retained = retainedError;
      retainedError = undefined;
      if (!retained || retained.turn !== deps.getActiveTurn()) return;
      deps.recordRuntimeEvent?.(
        "provider-retry",
        new Error("Finalized retained Telegram turn after agent settled"),
        { phase: "settled-failure" },
      );
      await deliverAgentEnd({ messages: [] }, ctx, isAbortedSettlement(event) ? { stopReason: "aborted" } : retained.assistant);
    },
    clearRetainedAgentEnd(): void {
      retainedError = undefined;
    },
    ...createTelegramToolExecutionHooks<TContext>(deps),
  };
}

export function createTelegramToolExecutionHooks<TContext>(
  deps: TelegramToolExecutionHookRuntimeDeps<TContext>,
) {
  return {
    onToolExecutionStart: (): void => {
      handleTelegramToolExecutionStartRuntime(deps);
    },
    onToolExecutionEnd: (
      _event: TelegramToolExecutionHookEvent,
      ctx: TContext,
    ): void => {
      handleTelegramToolExecutionEndRuntime({
        getActiveToolExecutions: deps.getActiveToolExecutions,
        setActiveToolExecutions: deps.setActiveToolExecutions,
        triggerPendingModelSwitchAbort: () => {
          deps.triggerPendingModelSwitchAbort(ctx);
        },
      });
    },
  };
}

// --- Agent End Lifecycle ---

export interface TelegramAgentEndPlan {
  kind: "no-turn" | "aborted" | "error" | "text" | "attachments-only" | "empty";
  shouldClearPreview: boolean;
  shouldDispatchNext: boolean;
  shouldSendAbortMessage: boolean;
  shouldSendErrorMessage: boolean;
  shouldSendAttachmentNotice: boolean;
}

export function isAbortedSettlement(event: unknown): boolean {
  return isQueuePayloadRecord(event) && event.aborted === true;
}

/** Only the summary line is eligible. Never flatten request dumps, traces or arbitrary JSON into chat. */
function agentFailureSummary(message: string): string | undefined {
  // Pi can prefix the provider body with either `429:` or `OpenAI API error (429):`.
  const prefix = /^(?:(?:[\w .-]{1,64} API error \()|(?:HTTP\s+)?)([45]\d{2})\)?:?\s+/i.exec(message);
  const status = prefix ? `HTTP ${prefix[1]}` : undefined;
  let value = message.slice(prefix?.[0].length ?? 0);
  if (value.startsWith("{")) {
    try {
      const envelope: unknown = JSON.parse(value);
      if (!isQueuePayloadRecord(envelope)) return status;
      const error = isQueuePayloadRecord(envelope.error) ? envelope.error : envelope;
      if (typeof error.message !== "string") return status;
      value = error.message;
    } catch { return status; }
  }
  const line = value.split(/[\r\n\u2028\u2029]/u, 1)[0]!.trim();
  // Withhold the whole line on evidence of private material, rather than trying to
  // guess where a credential, quoted input or embedded payload ends.
  if (!line || line.length > 512 || /[\p{Cc}\p{Cf}<>\[\]{}@\\/=`"]/u.test(line)) return status;
  if (/(?:authorization|bearer|cookie|credentials?|password|secret|private|api[ _-]?key|token\b|prompt|payload|user input|request body|headers?\s*:|messages?\s*:)/i.test(line)) return status;
  if (/\b(?:sk-|gh[pousr]_|eyJ|AKIA|AIza)|[\w-]{32,}|\d{7,}|\b[\w.-]+\.[a-z]{2,}\b/i.test(line)) return status;
  return status ? `${status}: ${line}` : line;
}

/** A category is optional enrichment, never the admission gate for a terminal error. */
export function formatTelegramAgentFailure(message?: string): string | undefined {
  const detail = typeof message === "string" ? stripVTControlCharacters(message.slice(0, 8192)).trim() : "";
  if (/^This operation was aborted\.?$/i.test(detail)) return undefined;
  const summary = agentFailureSummary(detail);
  const heading = agentFailureHeading(detail.split(/[\r\n]/, 1)[0]!);
  return `<b>${heading}</b>` + (summary ? `\n\n<code>${escapeHtml(summary)}</code>` : "");
}

function agentFailureHeading(detail: string): string {
  if (/\b(?:insufficient_quota|usage_limit_reached|(?:subscription_sharing_(?:workplace_individual_)?)?usage_limit_exceeded|usage limit (?:reached|exceeded)|you have hit your ChatGPT usage limit|you['’]ve reached your ChatGPT workspace['’]s usage limit)\b/i.test(detail))
    return "🛑 Agent stopped: usage limit reached.";
  if (/\b(?:rate_limit_exceeded|rate limit exceeded|too many requests)\b/i.test(detail))
    return "🛑 Agent stopped: rate limit reached.";
  if (/\b(?:content_policy_violation|safety_policy_violation|provider finish_reason: content_filter|blocked by (?:the )?safety policy|flagged for potential cybersecurity risk)\b/i.test(detail))
    return "🛑 Agent stopped: safety policy restriction.";
  if (/\b(?:invalid_api_key|authentication_error|invalid authentication credentials|incorrect API key provided)\b/i.test(detail))
    return "🛑 Agent stopped: authentication failed.";
  return "🛑 Agent stopped unexpectedly.";
}

export interface TelegramAgentEndAssistantResult {
  text?: string;
  stopReason?: string;
  errorMessage?: string;
  recoveredFromEarlier?: boolean;
}

export interface TelegramAgentEndOutboundVoiceReply {
  text: string;
  lang?: string;
  rate?: string;
}

export interface TelegramAgentEndOutboundReplyPlan<TReplyMarkup = unknown> {
  markdown: string;
  replyMarkup?: TReplyMarkup;
  voiceText?: string;
  voiceReplies?: TelegramAgentEndOutboundVoiceReply[];
  lang?: string;
  rate?: string;
}

export interface TelegramAgentEndRuntimeDeps<
  TTurn extends PendingTelegramTurn,
  TReplyMarkup = unknown,
> {
  turn: TTurn | undefined;
  assistant: TelegramAgentEndAssistantResult;
  foldQueuedPromptsIntoHistory: boolean;
  resetRuntimeState: () => void;
  isSessionActive?: () => boolean;
  isTurnTransportActive?: (turn: TTurn) => boolean;
  waitForTypingIdle?: () => Promise<void>;
  waitForActivityIdle?: () => Promise<void>;
  updateStatus: () => void;
  dispatchNextQueuedTelegramTurn: () => void;
  /** Return publication settlement (including skipped tasks) when using active-turn protection. */
  scheduleActiveTurnDelivery?: (task: () => Promise<void>) => void | Promise<void>;
  preparePreviewDelivery?: (
    isDeliveryActive: () => boolean,
  ) =>
    | Pick<
        TelegramAgentEndRuntimeDeps<TTurn, TReplyMarkup>,
        "clearPreview" | "setPreviewPendingText" | "finalizeMarkdownPreview"
      >
    | undefined;
  preparePreviewClear?: (
    chatId: number,
    options?: {
      target?: TelegramQueueTarget;
      isDeliveryActive?: () => boolean;
    },
  ) => () => Promise<void>;
  clearPreview: (
    chatId: number,
    options?: { target?: TelegramQueueTarget },
  ) => Promise<void>;
  setPreviewPendingText: (text: string) => void;
  finalizeMarkdownPreview: (
    chatId: number,
    markdown: string,
    replyToMessageId: number,
    options?: { replyMarkup?: TReplyMarkup; target?: TelegramQueueTarget },
  ) => Promise<boolean>;
  sendMarkdownReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    markdown: string,
    options?: {
      replyMarkup?: TReplyMarkup;
      target?: TelegramQueueTarget;
      assertAuthority?: () => void;
      placeholder?: { messageId: number; onReplaced(): void };
    },
  ) => Promise<unknown>;
  sendTextReply: (
    chatId: number,
    replyToMessageId: number,
    text: string,
    options?: { target?: TelegramQueueTarget; parseMode?: "HTML" },
  ) => Promise<unknown>;
  sendQueuedAttachments: (
    turn: TTurn,
    options?: { isDeliveryActive?: () => boolean },
  ) => Promise<void>;
  sendRichAttachmentReply?: (
    turn: TTurn,
    markdown: string,
    options?: { replyMarkup?: TReplyMarkup; isDeliveryActive?: () => boolean },
  ) => Promise<boolean>;
  answerGuestQuery?: (
    guestQueryId: string,
    text?: string,
    options?: { parseMode?: string },
  ) => Promise<void>;
  sendGuestReply?: (guestQueryId: string, markdown: string) => Promise<void>;
  /** Replaces the early guest ACK with the final text. */
  editGuestReply?: (
    inlineMessageId: string,
    markdown: string,
    options?: { assertAuthority?: () => void },
  ) => Promise<void>;
  /** Cancels the animated guest placeholder before the final edit. */
  stopGuestPlaceholder?: (inlineMessageId: string) => Promise<void>;
  /** Cancels the animated group working placeholder before final edit or deletion. */
  stopGroupPlaceholder?: (chatId: number, messageId: number) => Promise<void>;
  deleteGroupPlaceholder?: (chatId: number, messageId: number, options?: { assertAuthority?: () => void }) => Promise<void>;
  sendGuestAttachment?: (
    turn: TTurn,
    attachment: QueuedAttachment,
    caption?: string,
    options?: { isDeliveryActive?: () => boolean },
  ) => Promise<void>;
  sendGuestVoiceReply?: (
    turn: TTurn,
    plan: TelegramAgentEndOutboundReplyPlan<TReplyMarkup>,
    caption?: string,
  ) => Promise<void>;
  planOutboundReply?: (
    markdown: string,
    options?: {
      access?: { requesterUserId?: number; trustRole?: "owner" | "allowed" };
    },
  ) => TelegramAgentEndOutboundReplyPlan<TReplyMarkup>;
  sendOutboundReplyArtifacts?: (
    turn: TTurn,
    plan: TelegramAgentEndOutboundReplyPlan,
    options?: { replyToPrompt?: boolean; isDeliveryActive?: () => boolean },
  ) => Promise<void>;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramAgentEndHookRuntimeDeps<
  TTurn extends PendingTelegramTurn,
  TContext,
  TMessage,
  TReplyMarkup = unknown,
> {
  getActiveTurn: () => TTurn | undefined;
  loadConfig?: () => Promise<void>;
  extractAssistant: (
    messages: readonly TMessage[],
  ) => TelegramAgentEndAssistantResult;
  isAssistantAlreadyPublished?: (
    assistant: TelegramAgentEndAssistantResult,
  ) => boolean;
  getFoldQueuedPromptsIntoHistory: () => boolean;
  resetRuntimeState: () => void;
  isSessionActive?: (ctx: TContext) => boolean;
  isTurnTransportActive?: (turn: TTurn) => boolean;
  waitForTypingIdle?: () => Promise<void>;
  waitForActivityIdle?: () => Promise<void>;
  updateStatus: (ctx: TContext) => void;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  requestDeferredDispatchNextQueuedTelegramTurn: (
    dispatch: (ctx: TContext) => void,
  ) => void;
  scheduleActiveTurnDelivery?: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["scheduleActiveTurnDelivery"];
  reserveActiveTurnDelivery?: () => {
    schedule: NonNullable<TelegramAgentEndRuntimeDeps<TTurn, TReplyMarkup>["scheduleActiveTurnDelivery"]>;
    cancel: () => void;
  };
  preparePreviewDelivery?: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["preparePreviewDelivery"];
  preparePreviewClear?: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["preparePreviewClear"];
  clearPreview: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["clearPreview"];
  setPreviewPendingText: (text: string) => void;
  finalizeMarkdownPreview: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["finalizeMarkdownPreview"];
  sendMarkdownReply: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["sendMarkdownReply"];
  sendTextReply: TelegramAgentEndRuntimeDeps<TTurn>["sendTextReply"];
  sendQueuedAttachments: TelegramAgentEndRuntimeDeps<TTurn>["sendQueuedAttachments"];
  sendRichAttachmentReply?: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["sendRichAttachmentReply"];
  answerGuestQuery?: TelegramAgentEndRuntimeDeps<TTurn>["answerGuestQuery"];
  sendGuestReply?: TelegramAgentEndRuntimeDeps<TTurn>["sendGuestReply"];
  editGuestReply?: TelegramAgentEndRuntimeDeps<TTurn>["editGuestReply"];
  stopGuestPlaceholder?: TelegramAgentEndRuntimeDeps<TTurn>["stopGuestPlaceholder"];
  stopGroupPlaceholder?: TelegramAgentEndRuntimeDeps<TTurn>["stopGroupPlaceholder"];
  deleteGroupPlaceholder?: TelegramAgentEndRuntimeDeps<TTurn>["deleteGroupPlaceholder"];
  sendGuestAttachment?: TelegramAgentEndRuntimeDeps<TTurn>["sendGuestAttachment"];
  sendGuestVoiceReply?: TelegramAgentEndRuntimeDeps<TTurn>["sendGuestVoiceReply"];
  planOutboundReply?: TelegramAgentEndRuntimeDeps<
    TTurn,
    TReplyMarkup
  >["planOutboundReply"];
  sendOutboundReplyArtifacts?: TelegramAgentEndRuntimeDeps<TTurn>["sendOutboundReplyArtifacts"];
  recordRuntimeEvent?: TelegramAgentEndRuntimeDeps<TTurn>["recordRuntimeEvent"];
}

export interface TelegramAgentEndHookEvent<TMessage> {
  messages: readonly TMessage[];
}

export function buildTelegramAgentEndPlan(options: {
  hasTurn: boolean;
  stopReason?: string;
  hasFinalText: boolean;
  hasQueuedAttachments: boolean;
  foldQueuedPromptsIntoHistory: boolean;
  announceNextAbortOnEnd?: boolean;
}): TelegramAgentEndPlan {
  const shouldDispatchNext = shouldDispatchAfterTelegramAgentEnd({
    hasTurn: options.hasTurn,
    stopReason: options.stopReason,
    foldQueuedPromptsIntoHistory: options.foldQueuedPromptsIntoHistory,
  });
  if (!options.hasTurn) {
    return {
      kind: "no-turn",
      shouldClearPreview: false,
      shouldDispatchNext,
      shouldSendAbortMessage: false,
      shouldSendErrorMessage: false,
      shouldSendAttachmentNotice: false,
    };
  }
  if (options.stopReason === "aborted") {
    return {
      kind: "aborted",
      shouldClearPreview: true,
      shouldDispatchNext,
      shouldSendAbortMessage: options.announceNextAbortOnEnd === true,
      shouldSendErrorMessage: false,
      shouldSendAttachmentNotice: false,
    };
  }
  if (options.stopReason === "error") {
    return {
      kind: "error",
      shouldClearPreview: true,
      shouldDispatchNext,
      shouldSendAbortMessage: false,
      shouldSendErrorMessage: true,
      shouldSendAttachmentNotice: false,
    };
  }
  if (options.hasFinalText) {
    return {
      kind: "text",
      shouldClearPreview: false,
      shouldDispatchNext,
      shouldSendAbortMessage: false,
      shouldSendErrorMessage: false,
      shouldSendAttachmentNotice: false,
    };
  }
  if (options.hasQueuedAttachments) {
    return {
      kind: "attachments-only",
      shouldClearPreview: true,
      shouldDispatchNext,
      shouldSendAbortMessage: false,
      shouldSendErrorMessage: false,
      shouldSendAttachmentNotice: true,
    };
  }
  return {
    kind: "empty",
    shouldClearPreview: true,
    shouldDispatchNext,
    shouldSendAbortMessage: false,
    shouldSendErrorMessage: false,
    shouldSendAttachmentNotice: false,
  };
}

export function createTelegramAgentEndHook<
  TTurn extends PendingTelegramTurn,
  TContext,
  TMessage,
  TReplyMarkup = unknown,
>(
  deps: TelegramAgentEndHookRuntimeDeps<
    TTurn,
    TContext,
    TMessage,
    TReplyMarkup
  >,
) {
  return async (
    event: TelegramAgentEndHookEvent<TMessage>,
    ctx: TContext,
    assistantOverride?: TelegramAgentEndAssistantResult,
  ): Promise<void> => {
    if (deps.isSessionActive?.(ctx) === false) return;
    const turn = deps.getActiveTurn();
    const extractedAssistant =
      assistantOverride ?? (turn ? deps.extractAssistant(event.messages) : {});
    const assistant = extractedAssistant.stopReason !== "error" && deps.isAssistantAlreadyPublished?.(extractedAssistant)
      ? { stopReason: extractedAssistant.stopReason }
      : extractedAssistant;
    const hasPublication =
      !!assistant.text ||
      assistant.stopReason === "error" ||
      !!turn?.queuedAttachments.length;
    const reservation =
      turn && !turn.guestQueryId && hasPublication
        ? deps.reserveActiveTurnDelivery?.()
        : undefined;
    const scheduleDelivery =
      reservation?.schedule ?? deps.scheduleActiveTurnDelivery;
    const protection = turn && activeTurnProtections.get(turn);
    const releaseEndProtection = protection?.retain();
    try {
      await deps.loadConfig?.();
      if (
        deps.isSessionActive?.(ctx) === false ||
        deps.getActiveTurn() !== turn
      )
        return;
      await handleTelegramAgentEndRuntime({
        turn,
        assistant,
        foldQueuedPromptsIntoHistory: deps.getFoldQueuedPromptsIntoHistory(),
        resetRuntimeState: deps.resetRuntimeState,
        isSessionActive: () => deps.isSessionActive?.(ctx) ?? true,
        isTurnTransportActive: deps.isTurnTransportActive,
        waitForTypingIdle: deps.waitForTypingIdle,
        waitForActivityIdle: deps.waitForActivityIdle,
        updateStatus: () => deps.updateStatus(ctx),
        dispatchNextQueuedTelegramTurn: () => {
          deps.requestDeferredDispatchNextQueuedTelegramTurn(
            deps.dispatchNextQueuedTelegramTurn,
          );
        },
        scheduleActiveTurnDelivery: scheduleDelivery
          ? (task) => {
              const releasePublication = protection?.retain();
              try {
                const settlement = scheduleDelivery(async () => {
                  try {
                    if (deps.isSessionActive?.(ctx) !== false) await task();
                  } finally {
                    releasePublication?.();
                  }
                });
                // A generation reset can skip the task altogether.
                if (settlement && releasePublication) void settlement.then(releasePublication, releasePublication);
              } catch (error) {
                releasePublication?.();
                throw error;
              }
            }
          : undefined,
        preparePreviewDelivery: deps.preparePreviewDelivery,
        preparePreviewClear: deps.preparePreviewClear,
        clearPreview: deps.clearPreview,
        setPreviewPendingText: deps.setPreviewPendingText,
        finalizeMarkdownPreview: deps.finalizeMarkdownPreview,
        sendMarkdownReply: deps.sendMarkdownReply,
        sendTextReply: deps.sendTextReply,
        sendQueuedAttachments: deps.sendQueuedAttachments,
        sendRichAttachmentReply: deps.sendRichAttachmentReply,
        answerGuestQuery: deps.answerGuestQuery,
        sendGuestReply: deps.sendGuestReply,
        editGuestReply: deps.editGuestReply,
        stopGuestPlaceholder: deps.stopGuestPlaceholder,
        stopGroupPlaceholder: deps.stopGroupPlaceholder,
        deleteGroupPlaceholder: deps.deleteGroupPlaceholder,
        sendGuestAttachment: deps.sendGuestAttachment,
        sendGuestVoiceReply: deps.sendGuestVoiceReply,
        planOutboundReply: deps.planOutboundReply,
        sendOutboundReplyArtifacts: deps.sendOutboundReplyArtifacts,
        recordRuntimeEvent: deps.recordRuntimeEvent,
      });
    } finally {
      try { reservation?.cancel(); }
      finally { releaseEndProtection?.(); }
    }
  };
}

export async function handleTelegramAgentEndRuntime<
  TTurn extends PendingTelegramTurn,
  TReplyMarkup = unknown,
>(deps: TelegramAgentEndRuntimeDeps<TTurn, TReplyMarkup>): Promise<void> {
  const { turn, assistant } = deps;
  const rawFinalText = assistant.stopReason === "error" ? undefined : assistant.text;
  let outboundReply = rawFinalText
    ? deps.planOutboundReply?.(
        rawFinalText,
        turn?.surface === "group"
          ? {
              access: {
                requesterUserId: turn.requesterUserId,
                trustRole: turn.trustRole,
              },
            }
          : undefined,
      )
    : undefined;
  // Preserve the planned reply so voice-fallback can use stripped markdown + replyMarkup
  const plannedReply = outboundReply;

  // Transparent voice interception: when the turn is voice-tagged and the agent
  // did not explicitly use <!-- telegram_voice --> markup, we automatically
  // convert the whole response to voice.
  const voiceInterceptionGuard =
    turn &&
    isVoiceTurn(turn) &&
    rawFinalText?.trim() &&
    deps.planOutboundReply &&
    (!outboundReply ||
      (!outboundReply.voiceText && !outboundReply.voiceReplies?.length));
  if (voiceInterceptionGuard) {
    const voiceText =
      plannedReply !== undefined
        ? plannedReply.markdown?.trim() || ""
        : (rawFinalText ?? "");
    outboundReply = outboundReply
      ? { ...outboundReply, voiceText, markdown: "" }
      : { markdown: "", voiceText };
  }

  const finalText = outboundReply ? outboundReply.markdown : rawFinalText;
  const hasOutboundArtifacts =
    !!outboundReply?.voiceText || !!outboundReply?.voiceReplies?.length;
  const replyMarkup = outboundReply?.replyMarkup;
  const isDeliveryActive = (): boolean =>
    deps.isSessionActive?.() !== false &&
    (!turn || deps.isTurnTransportActive?.(turn) !== false);
  const preview =
    turn && !turn.guestQueryId && turn.surface !== "group"
      ? deps.preparePreviewDelivery?.(isDeliveryActive)
      : undefined;
  const setPreviewPendingText = turn?.surface === "group"
    ? () => {}
    : preview?.setPreviewPendingText ?? deps.setPreviewPendingText;
  const finalizeMarkdownPreview =
    preview?.finalizeMarkdownPreview ?? deps.finalizeMarkdownPreview;
  const clearPreview = turn && turn.surface !== "group"
    ? preview
      ? () => preview.clearPreview(turn.chatId, { target: turn.target })
      : (deps.preparePreviewClear?.(turn.chatId, {
          target: turn.target,
          isDeliveryActive,
        }) ?? (() => deps.clearPreview(turn.chatId, { target: turn.target })))
    : undefined;
  const updateStatusIgnoringStaleContext = (): void => {
    try {
      deps.updateStatus();
    } catch (error) {
      if (!isPiStaleContextError(error)) throw error;
    }
  };
  if (!isDeliveryActive()) {
    deps.resetRuntimeState();
    updateStatusIgnoringStaleContext();
    deps.dispatchNextQueuedTelegramTurn();
    return;
  }
  deps.resetRuntimeState();
  await deps.waitForTypingIdle?.();
  if (!isDeliveryActive()) {
    updateStatusIgnoringStaleContext();
    deps.dispatchNextQueuedTelegramTurn();
    return;
  }
  updateStatusIgnoringStaleContext();
  const endPlan = buildTelegramAgentEndPlan({
    hasTurn: !!turn,
    stopReason: assistant.stopReason,
    hasFinalText: !!finalText || hasOutboundArtifacts,
    hasQueuedAttachments: (turn?.queuedAttachments.length ?? 0) > 0,
    foldQueuedPromptsIntoHistory: deps.foldQueuedPromptsIntoHistory,
    announceNextAbortOnEnd: turn?.announceNextAbortOnEnd === true,
  });
  if (!turn) {
    if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
    return;
  }
  if (turn.guestQueryId) {
    if (turn.guestInlineMessageId && deps.stopGuestPlaceholder) {
      try {
        await deps.stopGuestPlaceholder(turn.guestInlineMessageId);
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "guest-placeholder-stop",
          guestQueryId: turn.guestQueryId,
        });
      }
    }
    if (!isDeliveryActive()) return;
    if (turn.guestInlineMessageId) {
      let experimentText = assistant.errorMessage
        ? "Telegram bridge: Pi failed while processing the request."
        : finalText;
      const [attachment] = turn.queuedAttachments;
      if (!assistant.errorMessage && attachment) {
        try {
          if (!deps.sendGuestAttachment) throw new Error("Guest attachment delivery is unavailable.");
          await deps.sendGuestAttachment(turn, attachment, finalText || undefined, { isDeliveryActive });
          if (isDeliveryActive() && endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
          return;
        } catch (error) {
          deps.recordRuntimeEvent?.("delivery", error, {
            phase: "guest-attachment", guestQueryId: turn.guestQueryId,
          });
          if (!isDeliveryActive()) return;
          if (isTelegramApiCommitUnknownError(error)) {
            if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
            return;
          }
          experimentText = "Telegram bridge could not deliver the requested attachment. Please retry in a normal bot chat.";
        }
      } else if (!assistant.errorMessage && hasOutboundArtifacts) {
        experimentText = [finalText, "Telegram Guest Mode cannot replace an inline placeholder with a voice note. Please request MP3 audio or use a normal bot chat."].filter(Boolean).join("\n\n");
      }
      if (!deps.editGuestReply) {
        deps.recordRuntimeEvent?.("delivery", new Error("Guest inline reply editing is unavailable."), {
          phase: "guest-ack-edit", guestQueryId: turn.guestQueryId,
        });
        if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
        return;
      }
      if (experimentText) {
        try {
          await deps.editGuestReply(turn.guestInlineMessageId, experimentText, {
            assertAuthority() {
              if (!isDeliveryActive()) throw new Error("Guest reply edit lost authority.");
            },
          });
          deps.recordRuntimeEvent?.(
            "guest",
            new Error("Guest ACK edited the guest answer"),
            { phase: "guest-ack-edited", guestQueryId: turn.guestQueryId },
          );
        } catch (error) {
          deps.recordRuntimeEvent?.("delivery", error, {
            phase: "guest-ack-edit",
            guestQueryId: turn.guestQueryId,
          });
        }
      } else {
        deps.recordRuntimeEvent?.(
          "delivery",
          new Error("Guest ACK turn produced no editable text"),
          { phase: "guest-ack-edit-empty", guestQueryId: turn.guestQueryId },
        );
      }
      if (!isDeliveryActive()) return;
      if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
      return;
    }
    if (assistant.errorMessage) {
      try {
        await deps.answerGuestQuery?.(
          turn.guestQueryId,
          "Telegram bridge: Pi failed while processing the request.",
        );
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "guest-error-reply",
          guestQueryId: turn.guestQueryId,
        });
      }
      if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
      return;
    }
    const [guestAttachment] = turn.queuedAttachments;
    if (guestAttachment && deps.sendGuestAttachment) {
      try {
        await deps.sendGuestAttachment(
          turn,
          guestAttachment,
          finalText || undefined,
          { isDeliveryActive },
        );
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "guest-attachment",
          guestQueryId: turn.guestQueryId,
        });
      }
    } else if (
      outboundReply &&
      (outboundReply.voiceText || outboundReply.voiceReplies?.length) &&
      deps.sendGuestVoiceReply
    ) {
      try {
        await deps.sendGuestVoiceReply(
          turn,
          outboundReply,
          finalText || undefined,
        );
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "guest-voice",
          guestQueryId: turn.guestQueryId,
        });
      }
    } else if (finalText) {
      try {
        if (deps.sendGuestReply) {
          await deps.sendGuestReply(turn.guestQueryId, finalText);
        } else {
          await deps.answerGuestQuery?.(turn.guestQueryId, finalText);
        }
      } catch (error) {
        // Guest queries expire after Telegram's response timeout, so a slow
        // turn can fail the only delivery attempt. Record and continue the
        // agent-end lifecycle instead of rejecting the extension hook.
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "guest-reply",
          guestQueryId: turn.guestQueryId,
        });
      }
    }
    if (!isDeliveryActive()) return;
    if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
    return;
  }
  if (!isDeliveryActive()) return;
  const deliverActiveTurn = async () => {
    await deps.waitForActivityIdle?.();
    if (!isDeliveryActive()) return;
    const isGroupTurn = turn.surface === "group";
    const groupPlaceholderId = isGroupTurn
      ? turn.groupPlaceholderMessageId
      : undefined;
    let groupPlaceholderHandled = false;
    if (groupPlaceholderId !== undefined) {
      await deps.stopGroupPlaceholder?.(turn.chatId, groupPlaceholderId);
      if (!isDeliveryActive()) return;
    }
    const assertGroupEditAuthority = () => {
      if (!isDeliveryActive()) {
        throw new Error("Group placeholder edit lost authority.");
      }
    };
    const cleanupUnusedGroupPlaceholder = async () => {
      if (groupPlaceholderId === undefined || groupPlaceholderHandled || !isDeliveryActive()) return;
      groupPlaceholderHandled = true;
      try {
        await deps.deleteGroupPlaceholder?.(turn.chatId, groupPlaceholderId, { assertAuthority: assertGroupEditAuthority });
      } catch (error) {
        deps.recordRuntimeEvent?.("group", error, {
          phase: "group-placeholder-delete",
          chatId: turn.chatId,
          messageId: groupPlaceholderId,
        });
      }
    };
    const sendGroupAnswer = async (markdown: string, markup?: TReplyMarkup) => {
      try {
        await deps.sendMarkdownReply(turn.chatId, turn.replyToMessageId, markdown, {
          target: turn.target, replyMarkup: markup, assertAuthority: assertGroupEditAuthority,
          ...(groupPlaceholderId !== undefined ? { placeholder: {
            messageId: groupPlaceholderId,
            onReplaced() { groupPlaceholderHandled = true; },
          } } : {}),
        });
      } catch (error) {
        const unknown = isTelegramApiCommitUnknownError(error);
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: groupPlaceholderHandled ? "group-overflow" : unknown ? "group-answer-commit-unknown" : "group-answer",
          chatId: turn.chatId, messageId: groupPlaceholderId,
        });
        if (unknown) groupPlaceholderHandled = true;
      }
    };
    let previewCleared = false;
    const clearTurnPreview = async () => {
      if (previewCleared) return;
      await clearPreview?.();
      previewCleared = true;
    };
    if (endPlan.shouldClearPreview || (!finalText && hasOutboundArtifacts)) {
      await clearTurnPreview();
      if (!isDeliveryActive()) return;
    }
    if (endPlan.shouldSendAbortMessage || endPlan.shouldSendErrorMessage) {
      const failure = endPlan.shouldSendErrorMessage ? formatTelegramAgentFailure(assistant.errorMessage) : undefined;
      const isOperationAborted = !failure;
      if (isGroupTurn) {
        await sendGroupAnswer(isOperationAborted
          ? "**⏹️ This operation was aborted.**"
          : "**⚠️ Pi could not complete this request.**");
        await cleanupUnusedGroupPlaceholder();
      } else {
        try {
          await deps.sendTextReply(
            turn.chatId,
            turn.replyToMessageId,
            failure ?? "<b>⏹️ This operation was aborted.</b>",
            { target: turn.target, parseMode: "HTML" },
          );
        } catch (error) {
          if (!isOperationAborted) throw error;
          deps.recordRuntimeEvent?.("dispatch", error, {
            phase: "next-abort-announcement",
          });
        }
      }
      if (!isDeliveryActive()) return;
      if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
      return;
    }
    if (finalText && turn.queuedAttachments.length === 0 && !isGroupTurn)
      setPreviewPendingText(finalText);

    if (!isDeliveryActive()) return;
    let richAttachmentDelivered = false;
    if (
      endPlan.kind === "text" &&
      finalText &&
      !hasOutboundArtifacts &&
      deps.sendRichAttachmentReply
    ) {
      try {
        richAttachmentDelivered = await deps.sendRichAttachmentReply(
          turn,
          finalText,
          { replyMarkup, isDeliveryActive },
        );
        if (!isDeliveryActive()) return;
        if (richAttachmentDelivered) {
          await clearTurnPreview();
          if (!isDeliveryActive()) return;
          setPreviewPendingText("");
          await cleanupUnusedGroupPlaceholder();
        }
      } catch (error) {
        if (!isDeliveryActive()) return;
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "rich-attachment-commit-unknown",
          chatId: turn.chatId,
        });
        if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
        return;
      }
    }
    if (!isDeliveryActive()) return;
    let queuedAttachmentsDelivered = false;
    if (!richAttachmentDelivered && turn.queuedAttachments.length > 0) {
      await clearTurnPreview();
      if (!isDeliveryActive()) return;
      setPreviewPendingText("");
      await deps.sendQueuedAttachments(turn, { isDeliveryActive });
      if (!isDeliveryActive()) return;
      queuedAttachmentsDelivered = true;
    }
    if (!richAttachmentDelivered && endPlan.kind === "text" && finalText) {
      try {
        if (queuedAttachmentsDelivered) {
          await deps.sendMarkdownReply(
            turn.chatId,
            turn.replyToMessageId,
            finalText,
            { replyMarkup, target: turn.target },
          );
          await cleanupUnusedGroupPlaceholder();
        } else if (isGroupTurn) {
          await sendGroupAnswer(finalText, replyMarkup);
        } else {
          const finalized = await finalizeMarkdownPreview(
            turn.chatId,
            finalText,
            turn.replyToMessageId,
            { replyMarkup, target: turn.target },
          );
          if (!isDeliveryActive()) return;
          if (!finalized) {
            await clearTurnPreview();
            if (!isDeliveryActive()) return;
            await deps.sendMarkdownReply(
              turn.chatId,
              turn.replyToMessageId,
              finalText,
              { replyMarkup, target: turn.target },
            );
          }
        }
        if (!isDeliveryActive()) return;
        setPreviewPendingText("");
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "final-text",
          chatId: turn.chatId,
          replyToMessageId: turn.replyToMessageId,
        });
      }
    }
    await cleanupUnusedGroupPlaceholder();
    if (!isDeliveryActive()) return;
    if (
      outboundReply &&
      hasOutboundArtifacts &&
      deps.sendOutboundReplyArtifacts
    ) {
      try {
        await deps.sendOutboundReplyArtifacts(turn, outboundReply, {
          replyToPrompt: !finalText,
          isDeliveryActive,
        });
        if (!isDeliveryActive()) return;
      } catch (error) {
        deps.recordRuntimeEvent?.("delivery", error, {
          phase: "voice-artifacts",
          chatId: turn.chatId,
        });
        if (!isDeliveryActive()) return;
        if (isTelegramApiCommitUnknownError(error)) {
          if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
          return;
        }
        // Fallback only when voice delivery is not uncertain and text wasn't already delivered.
        if (rawFinalText?.trim() && !finalText && hasOutboundArtifacts) {
          try {
            const fallbackMarkdown =
              plannedReply?.markdown ||
              outboundReply?.voiceText ||
              rawFinalText;
            await deps.sendMarkdownReply(
              turn.chatId,
              turn.replyToMessageId,
              fallbackMarkdown,
              plannedReply?.replyMarkup || turn.target
                ? {
                    replyMarkup: plannedReply?.replyMarkup,
                    target: turn.target,
                  }
                : undefined,
            );
          } catch (fallbackError) {
            deps.recordRuntimeEvent?.("delivery", fallbackError, {
              phase: "voice-fallback-text",
              chatId: turn.chatId,
            });
          }
        }
      }
    }
    if (!isDeliveryActive()) return;
    if (!richAttachmentDelivered && endPlan.shouldSendAttachmentNotice) {
      await deps.sendTextReply(
        turn.chatId,
        turn.replyToMessageId,
        "Attached requested file(s).",
        { target: turn.target },
      );
    }
    if (!isDeliveryActive()) return;
    if (!richAttachmentDelivered && !queuedAttachmentsDelivered) {
      await deps.sendQueuedAttachments(turn, { isDeliveryActive });
    }
    if (!isDeliveryActive()) return;
    if (endPlan.shouldDispatchNext) deps.dispatchNextQueuedTelegramTurn();
  };
  if (
    deps.scheduleActiveTurnDelivery &&
    (endPlan.kind === "text" ||
      endPlan.kind === "attachments-only" ||
      endPlan.shouldSendAbortMessage ||
      endPlan.shouldSendErrorMessage ||
      endPlan.shouldClearPreview)
  ) {
    deps.scheduleActiveTurnDelivery(deliverActiveTurn);
    return;
  }
  await deliverActiveTurn();
}

// --- Session Runtime ---

export interface TelegramSessionStartState<TModel = unknown> {
  currentTelegramModel: TModel | undefined;
  activeTelegramToolExecutions: number;
  pendingTelegramModelSwitch: undefined;
  nextQueuedTelegramItemOrder: number;
  nextQueuedTelegramControlOrder: number;
  telegramTurnDispatchPending: boolean;
  compactionInProgress: boolean;
}

export interface TelegramSessionShutdownState<TQueueItem> {
  queuedTelegramItems: TQueueItem[];
  nextQueuedTelegramItemOrder: number;
  nextQueuedTelegramControlOrder: number;
  currentTelegramModel: undefined;
  activeTelegramToolExecutions: number;
  pendingTelegramModelSwitch: undefined;
  telegramTurnDispatchPending: boolean;
  compactionInProgress: boolean;
  foldQueuedPromptsIntoHistory: boolean;
}

export interface TelegramSessionRuntimeCounterState {
  nextQueuedTelegramItemOrder?: number;
  nextQueuedTelegramControlOrder?: number;
}

export interface TelegramSessionRuntimeFlagState {
  activeTelegramToolExecutions?: number;
  telegramTurnDispatchPending?: boolean;
  compactionInProgress?: boolean;
  foldQueuedPromptsIntoHistory?: boolean;
}

export interface TelegramSessionStateApplierDeps<TQueueItem, TModel> {
  setQueuedItems: (items: TQueueItem[]) => void;
  setCurrentModel: (model: TModel | undefined) => void;
  setPendingModelSwitch: (selection: undefined) => void;
  syncCounters: (state: TelegramSessionRuntimeCounterState) => void;
  syncFlags: (state: TelegramSessionRuntimeFlagState) => void;
}

export interface TelegramSessionStateApplier<TQueueItem, TModel> {
  applyStartState: (state: TelegramSessionStartState<TModel>) => void;
  applyShutdownState: (state: TelegramSessionShutdownState<TQueueItem>) => void;
}

export interface TelegramSessionStartRuntimeDeps<TContext, TModel = unknown> {
  ctx: TContext;
  currentModel: TModel | undefined;
  loadConfig: () => Promise<void>;
  isSessionActive?: () => boolean;
  applyState: (state: TelegramSessionStartState<TModel>) => void;
  bindDeferredDispatchContext?: (ctx: TContext) => void;
  prepareTempDir: () => Promise<unknown>;
  updateStatus: () => void;
}

export interface TelegramSessionShutdownRuntimeDeps<TQueueItem> {
  isSessionActive?: () => boolean;
  unbindDeferredDispatchContext?: () => void;
  discardQueuedItems?: () => void;
  applyState: (state: TelegramSessionShutdownState<TQueueItem>) => void;
  clearPendingMediaGroups: () => void;
  clearModelMenuState: () => void;
  getActiveTurnChatId: () => number | undefined;
  getActiveTurnTarget?: () => TelegramQueueTarget | undefined;
  clearPreview: (
    chatId: number,
    options?: { target?: TelegramQueueTarget },
  ) => Promise<void>;
  previewShutdownTimeoutMs?: number;
  clearActiveTurn: () => void;
  clearAbort: () => void;
  stopPolling: () => Promise<void>;
}

export interface TelegramSessionLifecycleHookRuntimeDeps<
  TContext,
  TQueueItem,
  TModel = unknown,
>
  extends
    TelegramRuntimeEventRecorderPort,
    Omit<
      TelegramSessionShutdownRuntimeDeps<TQueueItem>,
      "isSessionActive" | "discardQueuedItems" | "applyState"
    > {
  getCurrentModel: (ctx: TContext) => TModel | undefined;
  loadConfig: () => Promise<void>;
  applySessionStartState: (state: TelegramSessionStartState<TModel>) => void;
  bindDeferredDispatchContext?: (ctx: TContext) => void;
  prepareTempDir: () => Promise<unknown>;
  updateStatus: (ctx: TContext) => void;
  isSessionActive?: (ctx: TContext) => boolean;
  discardQueuedItems?: (ctx: TContext) => void;
  applySessionShutdownState: (
    state: TelegramSessionShutdownState<TQueueItem>,
  ) => void;
}

export type TelegramSessionLifecycleHookEvent = unknown;

export function createTelegramSessionStateApplier<TQueueItem, TModel>(
  deps: TelegramSessionStateApplierDeps<TQueueItem, TModel>,
): TelegramSessionStateApplier<TQueueItem, TModel> {
  return {
    applyStartState: (state) => {
      deps.setCurrentModel(state.currentTelegramModel);
      deps.setPendingModelSwitch(state.pendingTelegramModelSwitch);
      deps.syncCounters(state);
      deps.syncFlags(state);
    },
    applyShutdownState: (state) => {
      deps.setQueuedItems(state.queuedTelegramItems);
      deps.syncCounters(state);
      deps.syncFlags(state);
      deps.setCurrentModel(state.currentTelegramModel);
      deps.setPendingModelSwitch(state.pendingTelegramModelSwitch);
    },
  };
}

export interface TelegramQueueMutationRuntimeDeps<TContext>
  extends TelegramQueueStore<TContext>, TelegramRuntimeEventRecorderPort {
  ctx: TContext;
  hasPendingDispatch?: () => boolean;
  allocateLaneOrder?: () => number;
  onItemsDiscarded?: (
    items: readonly TelegramQueueItem<TContext>[],
    ctx: TContext,
  ) => void;
  updateStatus: (ctx: TContext) => void;
}

export interface TelegramQueueMutationControllerDeps<TContext>
  extends TelegramQueueStore<TContext>, TelegramRuntimeEventRecorderPort {
  hasPendingDispatch?: () => boolean;
  allocateLaneOrder?: () => number;
  onItemsDiscarded?: (
    items: readonly TelegramQueueItem<TContext>[],
    ctx: TContext,
  ) => void;
  updateStatus: (ctx: TContext) => void;
}

export interface TelegramQueueMutationController<TContext> {
  append: (item: TelegramQueueItem<TContext>, ctx: TContext) => void;
  reorder: (ctx: TContext) => void;
  clear: (ctx: TContext) => number;
  removeByMessageIds: (
    messageIds: number[],
    ctx: TContext,
    scope?: TelegramQueueMessageScope,
  ) => number;
  removeGuestPromptByQueueOrder?: (
    queueOrder: number,
    ctx: TContext,
  ) => boolean;
  applyReactionByMessageId: (
    messageId: number,
    disposition: TelegramQueueReactionDisposition,
    ctx: TContext,
    scope?: TelegramQueueMessageScope,
  ) => boolean;
}

export interface TelegramControlQueueControllerDeps<TContext> {
  appendControlItem: (
    item: PendingTelegramControlItem<TContext>,
    ctx: TContext,
  ) => void;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
}

export interface TelegramControlQueueController<TContext> {
  enqueue: (
    item: PendingTelegramControlItem<TContext>,
    ctx: TContext,
    onQueued?: (item: PendingTelegramControlItem<TContext>) => void,
  ) => void;
}

export type TelegramPreparedPromptTurn = (
  historyTurns: PendingTelegramTurn[],
) => PendingTelegramTurn;

export interface TelegramPromptEnqueueRuntimeDeps<
  TMessage,
  TContext = unknown,
> extends TelegramQueueStore<TContext> {
  hasPendingDispatch: () => boolean;
  getFoldQueuedPromptsIntoHistory: () => boolean;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  prepareTurn: (messages: TMessage[]) => Promise<TelegramPreparedPromptTurn>;
  updateStatus: () => void;
  dispatchNextQueuedTelegramTurn: () => void;
  assertExecutionCurrent?: () => void;
  /** Input-specific relocation must not fold or replace unrelated queued work. */
  preserveQueued?: boolean;
  onQueued?: (turn: PendingTelegramTurn) => void;
}

export interface TelegramPromptEnqueueControllerDeps<
  TMessage,
  TContext = unknown,
> extends TelegramQueueStore<TContext> {
  hasPendingDispatch: () => boolean;
  getFoldQueuedPromptsIntoHistory: () => boolean;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  prepareTurn: (
    messages: TMessage[],
    ctx: TContext,
  ) => Promise<TelegramPreparedPromptTurn>;
  updateStatus: (ctx: TContext) => void;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  assertExecutionCurrent?: (messages: TMessage[]) => void;
}

export interface TelegramPromptEnqueueController<TMessage, TContext = unknown> {
  enqueue: (
    messages: TMessage[],
    ctx: TContext,
    onQueued?: (turn: PendingTelegramTurn) => void,
    options?: { assertCurrent?: () => void; preserveQueued?: boolean },
  ) => Promise<PendingTelegramTurn>;
}

export function buildTelegramSessionStartState<TModel = unknown>(
  currentModel: TModel | undefined,
): TelegramSessionStartState<TModel> {
  return {
    currentTelegramModel: currentModel,
    activeTelegramToolExecutions: 0,
    pendingTelegramModelSwitch: undefined,
    nextQueuedTelegramItemOrder: 0,
    nextQueuedTelegramControlOrder: 0,
    telegramTurnDispatchPending: false,
    compactionInProgress: false,
  };
}

export function buildTelegramSessionShutdownState<
  TQueueItem,
>(): TelegramSessionShutdownState<TQueueItem> {
  return {
    queuedTelegramItems: [],
    nextQueuedTelegramItemOrder: 0,
    nextQueuedTelegramControlOrder: 0,
    currentTelegramModel: undefined,
    activeTelegramToolExecutions: 0,
    pendingTelegramModelSwitch: undefined,
    telegramTurnDispatchPending: false,
    compactionInProgress: false,
    foldQueuedPromptsIntoHistory: false,
  };
}

export async function startTelegramSessionRuntime<TContext, TModel = unknown>(
  deps: TelegramSessionStartRuntimeDeps<TContext, TModel>,
): Promise<void> {
  await deps.loadConfig();
  if (deps.isSessionActive?.() === false) return;
  deps.applyState(buildTelegramSessionStartState(deps.currentModel));
  await deps.prepareTempDir();
  if (deps.isSessionActive?.() === false) return;
  try {
    deps.bindDeferredDispatchContext?.(deps.ctx);
  } catch (error) {
    if (!isPiStaleContextError(error)) throw error;
  }
  deps.updateStatus();
}

export async function shutdownTelegramSessionRuntime<TQueueItem>(
  deps: TelegramSessionShutdownRuntimeDeps<TQueueItem>,
): Promise<void> {
  if (deps.isSessionActive?.() === false) return;
  deps.unbindDeferredDispatchContext?.();
  await deps.stopPolling();
  if (deps.isSessionActive?.() === false) return;
  deps.discardQueuedItems?.();
  deps.applyState(buildTelegramSessionShutdownState<TQueueItem>());
  deps.clearPendingMediaGroups();
  deps.clearModelMenuState();
  const activeTurnChatId = deps.getActiveTurnChatId();
  if (activeTurnChatId !== undefined) {
    const target = deps.getActiveTurnTarget?.();
    const previewTimeoutMs = deps.previewShutdownTimeoutMs ?? 1000;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      deps.clearPreview(activeTurnChatId, target ? { target } : undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, previewTimeoutMs);
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    if (deps.isSessionActive?.() === false) return;
  }
  deps.clearActiveTurn();
  deps.clearAbort();
}

export type TelegramSessionLifecycleRuntimeDeps<
  TContext,
  TQueueItem,
  TModel = unknown,
> = Omit<
  TelegramSessionLifecycleHookRuntimeDeps<TContext, TQueueItem, TModel>,
  "applySessionStartState" | "applySessionShutdownState"
> &
  TelegramSessionStateApplierDeps<TQueueItem, TModel>;

export function createTelegramSessionLifecycleRuntime<
  TContext,
  TQueueItem,
  TModel = unknown,
>(deps: TelegramSessionLifecycleRuntimeDeps<TContext, TQueueItem, TModel>) {
  const stateApplier = createTelegramSessionStateApplier({
    setQueuedItems: deps.setQueuedItems,
    setCurrentModel: deps.setCurrentModel,
    setPendingModelSwitch: deps.setPendingModelSwitch,
    syncCounters: deps.syncCounters,
    syncFlags: deps.syncFlags,
  });
  return createTelegramSessionLifecycleHooks({
    getCurrentModel: deps.getCurrentModel,
    loadConfig: deps.loadConfig,
    applySessionStartState: stateApplier.applyStartState,
    bindDeferredDispatchContext: deps.bindDeferredDispatchContext,
    prepareTempDir: deps.prepareTempDir,
    updateStatus: deps.updateStatus,
    isSessionActive: deps.isSessionActive,
    unbindDeferredDispatchContext: deps.unbindDeferredDispatchContext,
    discardQueuedItems: deps.discardQueuedItems,
    applySessionShutdownState: stateApplier.applyShutdownState,
    clearPendingMediaGroups: deps.clearPendingMediaGroups,
    clearModelMenuState: deps.clearModelMenuState,
    getActiveTurnChatId: deps.getActiveTurnChatId,
    getActiveTurnTarget: deps.getActiveTurnTarget,
    clearPreview: deps.clearPreview,
    clearActiveTurn: deps.clearActiveTurn,
    clearAbort: deps.clearAbort,
    stopPolling: deps.stopPolling,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
}

export function createTelegramSessionLifecycleHooks<
  TContext,
  TQueueItem,
  TModel = unknown,
>(deps: TelegramSessionLifecycleHookRuntimeDeps<TContext, TQueueItem, TModel>) {
  return {
    onSessionStart: async (
      _event: TelegramSessionLifecycleHookEvent,
      ctx: TContext,
    ): Promise<void> => {
      try {
        await startTelegramSessionRuntime({
          ctx,
          currentModel: deps.getCurrentModel(ctx),
          loadConfig: deps.loadConfig,
          isSessionActive: () => deps.isSessionActive?.(ctx) ?? true,
          applyState: deps.applySessionStartState,
          bindDeferredDispatchContext: deps.bindDeferredDispatchContext,
          prepareTempDir: deps.prepareTempDir,
          updateStatus: () => deps.updateStatus(ctx),
        });
      } catch (error) {
        deps.recordRuntimeEvent?.("session", error, { phase: "start" });
        throw error;
      }
    },
    onSessionShutdown: async (
      _event?: TelegramSessionLifecycleHookEvent,
      ctx?: TContext,
    ): Promise<void> => {
      try {
        await shutdownTelegramSessionRuntime<TQueueItem>({
          isSessionActive: () =>
            ctx === undefined ? true : (deps.isSessionActive?.(ctx) ?? true),
          unbindDeferredDispatchContext: deps.unbindDeferredDispatchContext,
          discardQueuedItems:
            ctx === undefined || !deps.discardQueuedItems
              ? undefined
              : () => deps.discardQueuedItems!(ctx),
          applyState: deps.applySessionShutdownState,
          clearPendingMediaGroups: deps.clearPendingMediaGroups,
          clearModelMenuState: deps.clearModelMenuState,
          getActiveTurnChatId: deps.getActiveTurnChatId,
          getActiveTurnTarget: deps.getActiveTurnTarget,
          clearPreview: deps.clearPreview,
          previewShutdownTimeoutMs: deps.previewShutdownTimeoutMs,
          clearActiveTurn: deps.clearActiveTurn,
          clearAbort: deps.clearAbort,
          stopPolling: deps.stopPolling,
        });
      } catch (error) {
        deps.recordRuntimeEvent?.("session", error, { phase: "shutdown" });
        throw error;
      }
    },
  };
}

export function createTelegramQueueMutationController<TContext>(
  deps: TelegramQueueMutationControllerDeps<TContext>,
): TelegramQueueMutationController<TContext> {
  const buildRuntimeDeps = (
    ctx: TContext,
  ): TelegramQueueMutationRuntimeDeps<TContext> => ({
    ...deps,
    ctx,
  });
  return {
    append: (item, ctx) =>
      appendTelegramQueueItemRuntime(item, buildRuntimeDeps(ctx)),
    reorder: (ctx) => reorderTelegramQueueItemsRuntime(buildRuntimeDeps(ctx)),
    clear: (ctx) => clearTelegramQueueItemsRuntime(buildRuntimeDeps(ctx)),
    removeByMessageIds: (messageIds, ctx, scope) =>
      removeTelegramQueueItemsByMessageIdsRuntime(
        messageIds,
        buildRuntimeDeps(ctx),
        scope,
      ),
    removeGuestPromptByQueueOrder: (queueOrder, ctx) =>
      removeTelegramQueuedGuestPromptByOrderRuntime(
        queueOrder,
        buildRuntimeDeps(ctx),
      ),
    applyReactionByMessageId: (messageId, disposition, ctx, scope) =>
      applyTelegramQueuePromptReactionDispositionRuntime(
        messageId,
        disposition,
        buildRuntimeDeps(ctx),
        scope,
      ),
  };
}

function updateTelegramQueueStatusRuntime<TContext>(
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): void {
  try {
    deps.updateStatus(deps.ctx);
  } catch (error) {
    if (!isPiStaleContextError(error)) throw error;
  }
}

function commitReorderedTelegramQueueItemsRuntime<TContext>(
  items: TelegramQueueItem<TContext>[],
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): void {
  const pendingHead = deps.hasPendingDispatch?.()
    ? deps.getQueuedItems()[0]
    : undefined;
  const ordered = [...items].sort(compareTelegramQueueItems);
  if (pendingHead) {
    const index = ordered.findIndex(
      (item) =>
        item.queueOrder === pendingHead.queueOrder &&
        item.kind === pendingHead.kind &&
        item.chatId === pendingHead.chatId &&
        item.replyToMessageId === pendingHead.replyToMessageId,
    );
    if (index > 0) ordered.unshift(ordered.splice(index, 1)[0]!);
  }
  deps.setQueuedItems(ordered);
  updateTelegramQueueStatusRuntime(deps);
}

function appendTelegramQueueItemRuntime<TContext>(
  item: TelegramQueueItem<TContext>,
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): void {
  const currentItems = deps.getQueuedItems();
  const nextItems = appendTelegramQueueItem(currentItems, item);
  if (nextItems === currentItems) return;
  commitReorderedTelegramQueueItemsRuntime(nextItems, deps);
}

function reorderTelegramQueueItemsRuntime<TContext>(
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): void {
  commitReorderedTelegramQueueItemsRuntime(deps.getQueuedItems(), deps);
}

export function clearTelegramQueueItemsRuntime<TContext>(
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): number {
  const removedItems = deps.getQueuedItems();
  const removedCount = removedItems.length;
  if (removedCount === 0) return 0;
  deps.onItemsDiscarded?.(removedItems, deps.ctx);
  deps.setQueuedItems([]);
  updateTelegramQueueStatusRuntime(deps);
  return removedCount;
}

export function removeTelegramQueueItemsByMessageIdsRuntime<TContext>(
  messageIds: number[],
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
  scope?: TelegramQueueMessageScope,
): number {
  const { items, removedItems, removedCount } =
    removeTelegramQueueItemsByMessageIds(
      deps.getQueuedItems(),
      messageIds,
      scope,
    );
  if (removedCount === 0) return 0;
  deps.setQueuedItems(items);
  try {
    deps.onItemsDiscarded?.(removedItems, deps.ctx);
  } catch (error) {
    deps.recordRuntimeEvent?.("queue", error, {
      phase: "discard-receipt-settlement",
    });
  }
  updateTelegramQueueStatusRuntime(deps);
  return removedCount;
}

function removeTelegramQueuedGuestPromptByOrderRuntime<TContext>(
  queueOrder: number,
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
): boolean {
  const queuedItems = deps.getQueuedItems();
  const head = queuedItems[0];
  // agent_start must consume the issued guest, not adopt the next waiting reply owner.
  if (deps.hasPendingDispatch?.() && head?.queueOrder === queueOrder) return false;
  const { items, removedItems, removedCount } =
    removeTelegramQueuedGuestPromptByOrder(queuedItems, queueOrder);
  if (removedCount === 0) return false;
  // A menu Skip means permanent discard, so settle durable admission before
  // removing the live item. A failed settlement keeps the prompt retryable.
  deps.onItemsDiscarded?.(removedItems, deps.ctx);
  deps.setQueuedItems(items);
  updateTelegramQueueStatusRuntime(deps);
  return true;
}

export function applyTelegramQueuePromptReactionDispositionRuntime<TContext>(
  messageId: number,
  disposition: TelegramQueueReactionDisposition,
  deps: TelegramQueueMutationRuntimeDeps<TContext>,
  scope?: TelegramQueueMessageScope,
): boolean {
  const queuedItems = deps.getQueuedItems();
  const head = queuedItems[0];
  if (deps.hasPendingDispatch?.() && head?.kind === "prompt" &&
      isTelegramQueueItemInMessageScope(head, scope) && head.sourceMessageIds.includes(messageId)) return false;
  const suppression =
    disposition.kind === "reaction-transition"
      ? disposition.suppressionEmoji
      : disposition.kind === "suppressed"
        ? disposition.emoji
        : disposition.kind === "priority-suppressed"
          ? disposition.suppressionEmoji
          : undefined;
  // Source-addressed control-lane prompts are explicit continuations. Synthetic model-switch turns have no source IDs.
  // A Pi-owned dispatched head cannot be removed: agent_start must consume that exact item, not its successor.
  const cancelled =
    suppression && deps.hasPendingDispatch
      ? queuedItems.filter(
          (item, index) =>
            isPendingTelegramTurn(item) &&
            item.queueLane === "control" &&
            isTelegramQueueItemInMessageScope(item, scope) &&
            item.sourceMessageIds.includes(messageId) &&
            !(index === 0 && deps.hasPendingDispatch!()),
        )
      : [];
  if (cancelled.length) {
    if (
      cancelled.some((item) => (item.admissionReceipts?.length ?? 0) > 0) &&
      !deps.onItemsDiscarded
    )
      return false;
    deps.onItemsDiscarded?.(cancelled, deps.ctx);
    deps.setQueuedItems(
      queuedItems.filter((item) => !cancelled.includes(item)),
    );
    updateTelegramQueueStatusRuntime(deps);
    return true;
  }
  const changesLane = queuedItems.some((item) => {
    if (
      !isPendingTelegramTurn(item) ||
      item.steerAttempted ||
      item.queueLane === "control" ||
      !isTelegramQueueItemInMessageScope(item, scope) ||
      !item.sourceMessageIds.includes(messageId)
    ) {
      return false;
    }
    const queueLane: TelegramQueueLane =
      disposition.kind === "reaction-transition"
        ? (disposition.promptLane ?? (disposition.priorityEmoji === undefined
          ? item.queueLane
          : disposition.priorityEmoji === null ? "default" : "priority"))
        : disposition.kind === "priority" ||
            disposition.kind === "priority-suppressed"
          ? "priority"
          : "default";
    return item.queueLane !== queueLane;
  });
  const destinationLaneOrder = changesLane
    ? deps.allocateLaneOrder?.()
    : undefined;
  if (changesLane && destinationLaneOrder === undefined) return false;
  const { changed, items } = applyTelegramQueuePromptReactionDisposition(
    queuedItems,
    messageId,
    disposition,
    destinationLaneOrder,
    scope,
  );
  if (!changed) return false;
  commitReorderedTelegramQueueItemsRuntime(items, deps);
  return true;
}

export async function enqueueTelegramPromptTurnRuntime<
  TMessage,
  TContext = unknown,
>(
  messages: TMessage[],
  deps: TelegramPromptEnqueueRuntimeDeps<TMessage, TContext>,
): Promise<PendingTelegramTurn> {
  deps.assertExecutionCurrent?.();
  const historyOrders = new Set(
    deps.preserveQueued
      ? []
      : planTelegramPromptEnqueue(
          deps.getQueuedItems(),
          deps.getFoldQueuedPromptsIntoHistory(),
        ).historyTurns.map((turn) => turn.queueOrder),
  );
  if (!deps.preserveQueued) deps.setFoldQueuedPromptsIntoHistory(false);
  const buildTurn = await deps.prepareTurn(messages);
  deps.assertExecutionCurrent?.();
  // Preserve the Pi-owned head until agent_start, plus later arrivals and current edits/reactions.
  const pendingDispatch = deps.hasPendingDispatch();
  const historyTurns: PendingTelegramTurn[] = [];
  const remainingItems = deps.getQueuedItems().filter((item, index) => {
    if (
      (pendingDispatch && index === 0) ||
      !isPendingTelegramTurn(item) ||
      item.steerAttempted ||
      item.queueLane === "steer" ||
      !historyOrders.has(item.queueOrder)
    )
      return true;
    historyTurns.push(item);
    return false;
  });
  const turn = buildTurn(historyTurns);
  deps.assertExecutionCurrent?.();
  deps.setQueuedItems(appendTelegramQueueItem(remainingItems, turn));
  deps.onQueued?.(turn);
  deps.updateStatus();
  deps.dispatchNextQueuedTelegramTurn();
  return turn;
}

export function createTelegramPromptEnqueueController<
  TMessage,
  TContext = unknown,
>(
  deps: TelegramPromptEnqueueControllerDeps<TMessage, TContext>,
): TelegramPromptEnqueueController<TMessage, TContext> {
  return {
    enqueue: (messages, ctx, onQueued, options) =>
      enqueueTelegramPromptTurnRuntime(messages, {
        ...deps,
        prepareTurn: (nextMessages) => deps.prepareTurn(nextMessages, ctx),
        updateStatus: () => deps.updateStatus(ctx),
        dispatchNextQueuedTelegramTurn: () =>
          deps.dispatchNextQueuedTelegramTurn(ctx),
        assertExecutionCurrent: () => {
          deps.assertExecutionCurrent?.(messages);
          options?.assertCurrent?.();
        },
        preserveQueued: options?.preserveQueued,
        onQueued,
      }),
  };
}

export function createTelegramControlQueueController<TContext>(
  deps: TelegramControlQueueControllerDeps<TContext>,
): TelegramControlQueueController<TContext> {
  return {
    enqueue: (item, ctx, onQueued) => {
      deps.appendControlItem(item, ctx);
      onQueued?.(item);
      deps.dispatchNextQueuedTelegramTurn(ctx);
    },
  };
}

// --- Control Runtime ---

function getTelegramQueueErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TelegramRuntimeEventRecorderPort {
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramControlRuntimeDeps<
  TContext,
> extends TelegramRuntimeEventRecorderPort {
  ctx: TContext;
  sendTextReply: (
    chatId: number,
    replyToMessageId: number,
    text: string,
    options?: { target?: TelegramQueueTarget; parseMode?: "HTML" },
  ) => Promise<number | undefined>;
  onSettled: (item: PendingTelegramControlItem<TContext>) => void;
}

export async function executeTelegramControlItemRuntime<TContext>(
  item: PendingTelegramControlItem<TContext>,
  deps: TelegramControlRuntimeDeps<TContext>,
): Promise<void> {
  try {
    await item.execute(deps.ctx);
  } catch (error) {
    const message = getTelegramQueueErrorMessage(error);
    deps.recordRuntimeEvent?.("control", error, {
      controlType: item.controlType,
      chatId: item.chatId,
      replyToMessageId: item.replyToMessageId,
    });
    await deps.sendTextReply(
      item.chatId,
      item.replyToMessageId,
      `Telegram control action failed: ${message}`,
      { target: item.target },
    );
  } finally {
    deps.onSettled(item);
  }
}

// --- Deferred Dispatch Runtime ---

export interface TelegramDeferredQueueDispatchRuntimeDeps extends TelegramRuntimeEventRecorderPort {
  delayMs?: number;
  setTimer?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface TelegramDeferredQueueDispatchRuntime<TContext = unknown> {
  bind: (ctx: TContext) => void;
  unbind: () => void;
  isBound: () => boolean;
  getGeneration: () => number;
  isGenerationActive: (generation: number) => boolean;
  request: (dispatchNextQueuedTelegramTurn: (ctx: TContext) => void) => void;
}

/**
 * Production debounce for deferred queue dispatch; the factory defaults to this
 * so the entrypoint wires ports instead of policy constants.
 */
const TELEGRAM_DEFERRED_DISPATCH_DELAY_MS = 50;

export function createTelegramDeferredQueueDispatchRuntime<TContext = unknown>(
  deps: TelegramDeferredQueueDispatchRuntimeDeps = {},
): TelegramDeferredQueueDispatchRuntime<TContext> {
  let boundContext: TContext | undefined;
  let generation = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const delayMs = deps.delayMs ?? TELEGRAM_DEFERRED_DISPATCH_DELAY_MS;
  const setTimer =
    deps.setTimer ??
    ((callback: () => void, ms: number): ReturnType<typeof setTimeout> =>
      setTimeout(callback, ms));
  const clearTimer =
    deps.clearTimer ??
    ((timer: ReturnType<typeof setTimeout>): void => clearTimeout(timer));
  const clearTimers = (): void => {
    for (const timer of timers) clearTimer(timer);
    timers.clear();
  };
  return {
    bind: (ctx) => {
      boundContext = ctx;
      generation += 1;
    },
    unbind: () => {
      boundContext = undefined;
      generation += 1;
      clearTimers();
    },
    isBound: () => boundContext !== undefined,
    getGeneration: () => generation,
    isGenerationActive: (expectedGeneration) =>
      boundContext !== undefined && generation === expectedGeneration,
    request: (dispatchNextQueuedTelegramTurn) => {
      if (boundContext === undefined) return;
      const scheduledGeneration = generation;
      let timer: ReturnType<typeof setTimeout>;
      timer = setTimer(() => {
        timers.delete(timer);
        if (generation !== scheduledGeneration || boundContext === undefined)
          return;
        try {
          dispatchNextQueuedTelegramTurn(boundContext);
        } catch (error) {
          try {
            deps.recordRuntimeEvent?.("dispatch", error, {
              phase: "deferred-queue-dispatch",
              generation: scheduledGeneration,
            });
          } catch {
            // Timer diagnostics cannot escape the deferred owner.
          }
        }
      }, delayMs);
      timer.unref?.();
      timers.add(timer);
    },
  };
}

// --- Dispatch Watchdog Runtime ---

export interface TelegramQueueDispatchWatchdogRuntime<TContext = unknown> {
  start: (ctx: TContext) => void;
  stop: () => void;
  poke: () => void;
}

export interface TelegramQueueDispatchWatchdogRuntimeDeps<
  TContext = unknown,
> extends TelegramRuntimeEventRecorderPort {
  hasQueuedItems: () => boolean;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  intervalMs?: number;
  setInterval?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

export function createTelegramQueueDispatchWatchdogRuntime<TContext = unknown>(
  deps: TelegramQueueDispatchWatchdogRuntimeDeps<TContext>,
): TelegramQueueDispatchWatchdogRuntime<TContext> {
  const intervalMs = deps.intervalMs ?? 1000;
  const setIntervalFn: NonNullable<
    TelegramQueueDispatchWatchdogRuntimeDeps<TContext>["setInterval"]
  > = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms));
  const clearIntervalFn: NonNullable<
    TelegramQueueDispatchWatchdogRuntimeDeps<TContext>["clearInterval"]
  > = deps.clearInterval ?? ((timer) => clearInterval(timer));
  let ctx: TContext | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let dispatchInFlight = false;
  const tick = (): void => {
    if (ctx === undefined || dispatchInFlight || !deps.hasQueuedItems()) return;
    dispatchInFlight = true;
    try {
      deps.dispatchNextQueuedTelegramTurn(ctx);
    } catch (error) {
      try {
        deps.recordRuntimeEvent?.("dispatch", error, {
          phase: "queue-watchdog",
        });
      } catch {
        // Watchdog diagnostics cannot escape the interval owner.
      }
    } finally {
      dispatchInFlight = false;
    }
  };
  const stop = (): void => {
    ctx = undefined;
    if (!interval) return;
    clearIntervalFn(interval);
    interval = undefined;
  };
  return {
    start: (nextCtx) => {
      ctx = nextCtx;
      if (!interval) {
        const nextInterval = setIntervalFn(tick, intervalMs);
        interval = nextInterval;
        nextInterval.unref?.();
      }
      tick();
    },
    stop,
    poke: tick,
  };
}

// --- Dispatch Runtime ---

export interface TelegramPromptDeliveryOptions {
  deliverAs: "followUp";
}

export interface TelegramDispatchRuntimeDeps<TContext = unknown> {
  executeControlItem: (
    item: Extract<
      TelegramQueueDispatchAction<TContext>,
      { kind: "control" }
    >["item"],
  ) => void;
  onPromptDispatchStart: (
    chatId: number,
    target?: TelegramQueueTarget,
    item?: PendingTelegramTurn,
  ) => void;
  commitPromptDispatch?: (
    item: Extract<
      TelegramQueueDispatchAction<TContext>,
      { kind: "prompt" }
    >["item"],
  ) => boolean;
  sendUserMessage: (
    content: Extract<
      TelegramQueueDispatchAction,
      { kind: "prompt" }
    >["item"]["content"],
    options?: TelegramPromptDeliveryOptions,
  ) => void;
  onPromptDispatchFailure: (message: string) => void;
  onIdle: () => void;
}

export interface TelegramQueueDispatchControllerDeps<
  TContext = unknown,
> extends TelegramRuntimeEventRecorderPort {
  getQueuedItems: () => TelegramQueueItem<TContext>[];
  setQueuedItems: (items: TelegramQueueItem<TContext>[]) => void;
  canDispatch: (ctx: TContext) => boolean;
  hasDispatchContext?: () => boolean;
  getDispatchGeneration?: () => number;
  isDispatchGenerationActive?: (generation: number) => boolean;
  updateStatus: (ctx: TContext, error?: string) => void;
  sendTextReply: TelegramControlRuntimeDeps<TContext>["sendTextReply"];
  onPromptDispatchStart: (
    ctx: TContext,
    chatId: number,
    target?: TelegramQueueTarget,
    item?: PendingTelegramTurn,
  ) => void;
  commitPromptDispatch?: (
    item: Extract<
      TelegramQueueDispatchAction<TContext>,
      { kind: "prompt" }
    >["item"],
    ctx: TContext,
  ) => boolean;
  sendUserMessage: TelegramDispatchRuntimeDeps<TContext>["sendUserMessage"];
  onPromptDispatchFailure: (ctx: TContext, message: string) => void;
  reconcileNextDispatchAnnouncementReplyOwnership?: (
    item: PendingTelegramTurn,
  ) => void;
  acquireActiveTurnProtection?: TelegramAcquireActiveTurnProtection;
  steerDispatch?: {
    commitPacket: (items: readonly PendingTelegramTurn[], ctx: TContext) => boolean;
    isContextCurrent?: (ctx: TContext) => boolean;
    /** Rechecks idle/native/abort guards without rejecting this packet's own pending flag. */
    canSubmit?: (ctx: TContext) => boolean;
  };
  isQueueItemTransportActive?: (item: TelegramQueueItem<TContext>) => boolean;
  hasPendingInboundQueueMutationForItem?: (
    item: TelegramQueueItem<TContext>,
  ) => boolean;
  isQueueItemAdmissionReady?: (item: TelegramQueueItem<TContext>) => boolean;
  onControlSettled?: (
    item: PendingTelegramControlItem<TContext>,
    ctx: TContext,
  ) => void;
  onPromptSkipped?: (item: PendingTelegramTurn, ctx: TContext) => boolean;
}

export interface TelegramQueueDispatchController<TContext = unknown> {
  dispatchNext: (ctx: TContext) => void;
  requestNextDispatchAnnouncement: () => void;
  cancelNextDispatchAnnouncement: () => void;
}

export function executeTelegramQueueDispatchPlan<TContext = unknown>(
  plan: TelegramQueueDispatchAction<TContext>,
  deps: TelegramDispatchRuntimeDeps<TContext>,
): void {
  if (plan.kind === "none") {
    deps.onIdle();
    return;
  }
  if (plan.kind === "control") {
    deps.executeControlItem(plan.item);
    return;
  }
  if (plan.kind === "steer") throw new Error("Steer packet requires dedicated Queue dispatch.");
  try {
    deps.onPromptDispatchStart(plan.item.chatId, plan.item.target, plan.item);
    if (deps.commitPromptDispatch && !deps.commitPromptDispatch(plan.item)) {
      throw new Error(
        "Telegram prompt dispatch could not be committed durably.",
      );
    }
    deps.sendUserMessage(plan.item.content);
  } catch (error) {
    const message = getTelegramQueueErrorMessage(error);
    deps.onPromptDispatchFailure(message);
  }
}

export type TelegramQueueDispatchRuntimeDeps<TContext = unknown> = Omit<
  TelegramQueueDispatchControllerDeps<TContext>,
  "canDispatch"
> &
  TelegramDispatchReadinessDeps<TContext>;

export function createTelegramQueueDispatchRuntime<TContext = unknown>(
  deps: TelegramQueueDispatchRuntimeDeps<TContext>,
): TelegramQueueDispatchController<TContext> {
  return createTelegramQueueDispatchController({
    getQueuedItems: deps.getQueuedItems,
    setQueuedItems: deps.setQueuedItems,
    canDispatch: createTelegramDispatchReadinessChecker({
      isCompactionInProgress: deps.isCompactionInProgress,
      hasActiveTurn: deps.hasActiveTurn,
      hasDispatchPending: deps.hasDispatchPending,
      isIdle: deps.isIdle,
      hasPendingMessages: deps.hasPendingMessages,
    }),
    hasDispatchContext: deps.hasDispatchContext,
    getDispatchGeneration: deps.getDispatchGeneration,
    isDispatchGenerationActive: deps.isDispatchGenerationActive,
    updateStatus: deps.updateStatus,
    sendTextReply: deps.sendTextReply,
    onPromptDispatchStart: deps.onPromptDispatchStart,
    commitPromptDispatch: deps.commitPromptDispatch,
    sendUserMessage: deps.sendUserMessage,
    onPromptDispatchFailure: deps.onPromptDispatchFailure,
    reconcileNextDispatchAnnouncementReplyOwnership:
      deps.reconcileNextDispatchAnnouncementReplyOwnership,
    acquireActiveTurnProtection: deps.acquireActiveTurnProtection,
    steerDispatch: deps.steerDispatch,
    isQueueItemTransportActive: deps.isQueueItemTransportActive,
    hasPendingInboundQueueMutationForItem:
      deps.hasPendingInboundQueueMutationForItem,
    isQueueItemAdmissionReady: deps.isQueueItemAdmissionReady,
    onControlSettled: deps.onControlSettled,
    onPromptSkipped: deps.onPromptSkipped,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
}

export function createTelegramQueueDispatchController<TContext = unknown>(
  deps: TelegramQueueDispatchControllerDeps<TContext>,
): TelegramQueueDispatchController<TContext> {
  let controlDispatchPending = false;
  let nextDispatchAnnouncementRequested = false;
  let nextDispatchAnnouncementGeneration = 0;
  let nextDispatchAnnouncementAnchor: TelegramQueueItem<TContext> | undefined;
  const controller: TelegramQueueDispatchController<TContext> = {
    requestNextDispatchAnnouncement: () => {
      nextDispatchAnnouncementGeneration += 1;
      nextDispatchAnnouncementRequested = true;
      nextDispatchAnnouncementAnchor = undefined;
    },
    cancelNextDispatchAnnouncement: () => {
      nextDispatchAnnouncementGeneration += 1;
      nextDispatchAnnouncementRequested = false;
      nextDispatchAnnouncementAnchor = undefined;
    },
    dispatchNext: (ctx) => {
      if (deps.hasDispatchContext && !deps.hasDispatchContext()) return;
      if (controlDispatchPending) {
        deps.updateStatus(ctx);
        return;
      }
      const queuedItems = deps.getQueuedItems();
      const activeItems: TelegramQueueItem<TContext>[] = [];
      const protectedInactiveItems: TelegramQueueItem<TContext>[] = [];
      const retainedItems: TelegramQueueItem<TContext>[] = [];
      let droppedInactiveItemCount = 0;
      for (const item of queuedItems) {
        if (item.kind === "prompt" && item.steerAttempted) {
          protectedInactiveItems.push(item);
          retainedItems.push(item);
          continue;
        }
        if (
          !deps.isQueueItemTransportActive ||
          deps.isQueueItemTransportActive(item)
        ) {
          activeItems.push(item);
          retainedItems.push(item);
        } else if ((item.admissionReceipts?.length ?? 0) > 0) {
          protectedInactiveItems.push(item);
          retainedItems.push(item);
        } else {
          droppedInactiveItemCount += 1;
        }
      }
      if (droppedInactiveItemCount > 0) {
        deps.setQueuedItems(retainedItems);
        if (retainedItems.length === 0) {
          nextDispatchAnnouncementRequested = false;
          nextDispatchAnnouncementAnchor = undefined;
        }
        deps.recordRuntimeEvent?.(
          "dispatch",
          new Error(
            "Dropped queue work from an inactive Telegram transport generation.",
          ),
          { phase: "transport-generation" },
        );
      }
      const canDispatch = deps.canDispatch(ctx);
      let nextActiveIndex = 0;
      if (canDispatch) {
        while (nextActiveIndex < activeItems.length) {
          const candidate = activeItems[nextActiveIndex];
          if (
            !candidate ||
            candidate.kind !== "prompt" ||
            candidate.reactionSuppressionEmoji === undefined
          ) {
            break;
          }
          if (deps.hasPendingInboundQueueMutationForItem?.(candidate)) {
            deps.updateStatus(ctx);
            return;
          }
          if (
            deps.isQueueItemAdmissionReady &&
            !deps.isQueueItemAdmissionReady(candidate)
          ) {
            deps.updateStatus(ctx);
            return;
          }
          try {
            if (deps.onPromptSkipped && !deps.onPromptSkipped(candidate, ctx)) {
              deps.updateStatus(
                ctx,
                "Telegram skipped prompt could not be settled durably.",
              );
              return;
            }
          } catch (error) {
            deps.recordRuntimeEvent?.("dispatch", error, {
              phase: "skip-receipt-settlement",
            });
            deps.updateStatus(
              ctx,
              "Telegram skipped prompt could not be settled durably.",
            );
            return;
          }
          nextActiveIndex += 1;
          deps.setQueuedItems([
            ...activeItems.slice(nextActiveIndex),
            ...protectedInactiveItems,
          ]);
        }
      }
      const dispatchableItems = activeItems.slice(nextActiveIndex);
      const nextItem = dispatchableItems[0];
      if (nextDispatchAnnouncementRequested) {
        if (nextDispatchAnnouncementAnchor) {
          const anchorRetained = retainedItems.includes(
            nextDispatchAnnouncementAnchor,
          );
          const anchorTransportActive =
            deps.isQueueItemTransportActive?.(
              nextDispatchAnnouncementAnchor,
            ) !== false;
          if (!anchorRetained || !anchorTransportActive) {
            nextDispatchAnnouncementRequested = false;
            nextDispatchAnnouncementAnchor = undefined;
          }
        } else if (nextItem) {
          nextDispatchAnnouncementAnchor = nextItem;
        } else if (retainedItems.length === 0) {
          nextDispatchAnnouncementRequested = false;
        }
      }
      if (nextItem && deps.hasPendingInboundQueueMutationForItem?.(nextItem)) {
        deps.updateStatus(ctx);
        return;
      }
      if (
        nextItem &&
        deps.isQueueItemAdmissionReady &&
        !deps.isQueueItemAdmissionReady(nextItem)
      ) {
        deps.updateStatus(ctx);
        return;
      }
      const dispatchBasisItems = deps.getQueuedItems();
      let dispatchPlan = planNextTelegramQueueAction(dispatchableItems, canDispatch);
      if (canDispatch && nextItem?.kind === "prompt" && nextItem.queueLane === "steer" &&
          deps.steerDispatch && deps.steerDispatch.isContextCurrent?.(ctx) !== false &&
          deps.steerDispatch.canSubmit?.(ctx) !== false) {
        const packetPlan = planTelegramSteerPacket(deps.getQueuedItems(), {
          blocked: false,
          isItemReady: item => deps.isQueueItemTransportActive?.(item) !== false &&
            deps.hasPendingInboundQueueMutationForItem?.(item) !== true &&
            deps.isQueueItemAdmissionReady?.(item) !== false,
          canAppend: createTelegramSteerPacketBudget(true),
        });
        if (packetPlan.kind === "packet" && packetPlan.items[0] === nextItem) {
          dispatchPlan = { kind: "steer", item: nextItem, packet: packetPlan.items, remainingItems: dispatchableItems };
        }
      }
      const commitDispatchPlan = (): boolean => {
        if (dispatchPlan.kind === "none") return true;
        const currentItems = deps.getQueuedItems();
        if (dispatchPlan.kind === "prompt" || dispatchPlan.kind === "steer") {
          const inputs = dispatchPlan.kind === "steer" ? dispatchPlan.packet : [dispatchPlan.item];
          const queueDrifted =
            currentItems.length !== dispatchBasisItems.length ||
            currentItems.some(
              (item, index) => item !== dispatchBasisItems[index],
            );
          const dispatchEligibilityDrifted =
            !deps.canDispatch(ctx) ||
            (dispatchPlan.kind === "steer" && (deps.steerDispatch?.isContextCurrent?.(ctx) === false ||
              deps.steerDispatch?.canSubmit?.(ctx) === false)) ||
            inputs.some(item => deps.hasPendingInboundQueueMutationForItem?.(item) === true ||
              deps.isQueueItemAdmissionReady?.(item) === false || deps.isQueueItemTransportActive?.(item) === false);
          if (queueDrifted || dispatchEligibilityDrifted) {
            const selectedItemRetained = currentItems.includes(
              dispatchPlan.item,
            );
            const selectedTransportActive =
              deps.isQueueItemTransportActive?.(dispatchPlan.item) !== false;
            nextDispatchAnnouncementRequested =
              selectedItemRetained && selectedTransportActive;
            nextDispatchAnnouncementAnchor = nextDispatchAnnouncementRequested
              ? dispatchPlan.item
              : undefined;
            deps.updateStatus(ctx);
            if (
              nextDispatchAnnouncementRequested &&
              queueDrifted &&
              !dispatchEligibilityDrifted
            ) {
              controller.dispatchNext(ctx);
            }
            return false;
          }
        }
        deps.setQueuedItems([
          ...dispatchPlan.remainingItems,
          ...protectedInactiveItems,
        ]);
        nextDispatchAnnouncementAnchor = undefined;
        return true;
      };
      const executePlan = (): void => {
        const prompt = dispatchPlan.kind === "prompt" || dispatchPlan.kind === "steer" ? dispatchPlan.item : undefined;
        let protection: TelegramTurnProtection | undefined;
        let assertSubmissionCurrent: (() => void) | undefined;
        if (prompt && deps.acquireActiveTurnProtection) {
          if (pendingTurnProtections.has(prompt)) return;
          try {
            const release = deps.acquireActiveTurnProtection({ ...(prompt.target ?? { chatId: prompt.chatId }) },
              dispatchPlan.kind === "steer" ? dispatchPlan.packet : [prompt]);
            assertSubmissionCurrent = release?.assertCurrent;
            if (release) protection = createTurnProtection(() => {
              try { release(); } catch (error) {
                try { deps.recordRuntimeEvent?.("dispatch", error, { phase: "active-turn-protection-release" }); }
                catch { /* Diagnostics cannot change the disposition of native work. */ }
              }
            });
          } catch (error) {
            deps.recordRuntimeEvent?.("dispatch", error, { phase: "active-turn-protection-acquire" });
            deps.updateStatus(ctx);
            return;
          }
        }
        let handedOff = false;
        const submit: TelegramDispatchRuntimeDeps<TContext>["sendUserMessage"] = (...args) => {
          if (!prompt || !protection) return deps.sendUserMessage(...args);
          pendingTurnProtections.set(prompt, protection);
          handedOff = true;
          try {
            // Prompt hooks and durable receipt settlement may have outlived the assignment.
            assertSubmissionCurrent?.();
            deps.sendUserMessage(...args);
          } catch (error) {
            // A synchronous agent_start, if already observed, owns the handle now.
            if (pendingTurnProtections.get(prompt) === protection) {
              takeTurnProtection(pendingTurnProtections, prompt)?.release();
            }
            throw error;
          }
        };
        try {
          executeProtectedPlan(submit);
        } finally {
          if (!handedOff) protection?.release();
        }
      };
      const executeProtectedPlan = (submit: TelegramDispatchRuntimeDeps<TContext>["sendUserMessage"]): void => {
        if (!commitDispatchPlan()) return;
        if (dispatchPlan.kind === "steer") {
          const { packet, item: first } = dispatchPlan;
          const content = buildTelegramSteerPacketContent(packet, true);
          const generation = deps.getDispatchGeneration?.();
          const current = (): boolean => {
            try {
              return (!deps.hasDispatchContext || deps.hasDispatchContext()) &&
                (generation === undefined || deps.isDispatchGenerationActive?.(generation) !== false) &&
                deps.steerDispatch?.isContextCurrent?.(ctx) !== false;
            } catch { return false; }
          };
          const refuse = (message: string): void => {
            deps.recordRuntimeEvent?.("dispatch", new Error(message), { phase: "steer-idle-attempt" });
            if (current()) deps.onPromptDispatchFailure(ctx, message);
          };
          controlDispatchPending = true;
          try {
            for (const item of packet) item.steerAttempted = true;
            if (deps.steerDispatch?.commitPacket(packet, ctx) !== true) {
              refuse("Steer packet receipt settlement is unconfirmed.");
              return;
            }
            const sourceChanged = packet.some(item => !deps.getQueuedItems().includes(item) ||
              deps.isQueueItemTransportActive?.(item) === false || deps.hasPendingInboundQueueMutationForItem?.(item) === true);
            const readyControl = deps.getQueuedItems().some(item => item.queueLane === "control" &&
              deps.isQueueItemTransportActive?.(item) !== false && deps.isQueueItemAdmissionReady?.(item) !== false);
            if (!current() || deps.steerDispatch?.canSubmit?.(ctx) === false || !deps.canDispatch(ctx) || sourceChanged || readyControl) {
              refuse("Steer packet lost idle readiness before submission.");
              return;
            }
            first.steerPacketTail = packet.slice(1);
            // Pin the original head, retaining every original until agent_start consumes the packet.
            deps.setQueuedItems([first, ...deps.getQueuedItems().filter(item => item !== first)]);
            deps.onPromptDispatchStart(ctx, first.chatId, first.target, first);
            if (!current() || deps.steerDispatch?.canSubmit?.(ctx) === false || packet.some(item => !deps.getQueuedItems().includes(item) ||
                deps.isQueueItemTransportActive?.(item) === false || deps.hasPendingInboundQueueMutationForItem?.(item) === true)) {
              refuse("Steer packet authority changed before submission.");
              return;
            }
            submit(content);
          } catch (error) {
            refuse(getTelegramQueueErrorMessage(error));
          } finally {
            controlDispatchPending = false;
          }
          return;
        }
        executeTelegramQueueDispatchPlan(dispatchPlan, {
          executeControlItem: (item) => {
            controlDispatchPending = true;
            const dispatchGeneration = deps.getDispatchGeneration?.();
            deps.updateStatus(ctx);
            void executeTelegramControlItemRuntime(item, {
              ctx,
              sendTextReply: deps.sendTextReply,
              recordRuntimeEvent: deps.recordRuntimeEvent,
              onSettled: (settledItem) => {
                try {
                  deps.onControlSettled?.(settledItem, ctx);
                } catch (error) {
                  deps.recordRuntimeEvent?.("control", error, {
                    phase: "receipt-settlement",
                    controlType: settledItem.controlType,
                  });
                }
                controlDispatchPending = false;
                if (deps.hasDispatchContext && !deps.hasDispatchContext())
                  return;
                if (
                  dispatchGeneration !== undefined &&
                  deps.isDispatchGenerationActive &&
                  !deps.isDispatchGenerationActive(dispatchGeneration)
                ) {
                  return;
                }
                deps.updateStatus(ctx);
                controller.dispatchNext(ctx);
              },
            });
          },
          onPromptDispatchStart: (chatId, target, item) => {
            deps.onPromptDispatchStart(ctx, chatId, target, item);
          },
          commitPromptDispatch: deps.commitPromptDispatch
            ? (item) => deps.commitPromptDispatch!(item, ctx)
            : undefined,
          sendUserMessage: submit,
          onPromptDispatchFailure: (message) => {
            deps.onPromptDispatchFailure(ctx, message);
          },
          onIdle: () => {
            deps.updateStatus(ctx);
          },
        });
      };
      if ((dispatchPlan.kind === "prompt" || dispatchPlan.kind === "steer") && nextDispatchAnnouncementRequested) {
        nextDispatchAnnouncementRequested = false;
        controlDispatchPending = true;
        const announcementGeneration = nextDispatchAnnouncementGeneration;
        const dispatchGeneration = deps.getDispatchGeneration?.();
        deps.updateStatus(ctx);
        void deps
          .sendTextReply(
            dispatchPlan.item.chatId,
            dispatchPlan.item.replyToMessageId,
            "<b>⏩ Dispatching next queued turn.</b>",
            { target: dispatchPlan.item.target, parseMode: "HTML" },
          )
          .catch((error) => {
            deps.recordRuntimeEvent?.("dispatch", error, {
              phase: "next-announcement",
            });
          })
          .finally(() => {
            try {
              deps.reconcileNextDispatchAnnouncementReplyOwnership?.(
                dispatchPlan.item,
              );
            } catch (error) {
              deps.recordRuntimeEvent?.("dispatch", error, {
                phase: "next-announcement-reply-ownership",
              });
            }
            controlDispatchPending = false;
            if (deps.hasDispatchContext && !deps.hasDispatchContext()) return;
            if (
              dispatchGeneration !== undefined &&
              deps.isDispatchGenerationActive &&
              !deps.isDispatchGenerationActive(dispatchGeneration)
            )
              return;
            if (announcementGeneration !== nextDispatchAnnouncementGeneration) {
              if (nextDispatchAnnouncementRequested)
                controller.dispatchNext(ctx);
              return;
            }
            executePlan();
          });
        return;
      }
      executePlan();
    },
  };
  return controller;
}
