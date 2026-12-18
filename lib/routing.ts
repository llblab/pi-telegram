/**
 * Telegram inbound routing composition
 * Zones: telegram inbound, orchestration, queue/menu/command composition
 * Wires authorized updates into known private SDK collection, menus, commands, media grouping, and prompt queueing; owns exact assistant-output target/route authority capture
 */

import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import * as Delivery from "./delivery.ts";
import {
  isTelegramGroupMessageAddressedToBot,
  type TelegramGroupMessageAddressingLike,
} from "./group-history.ts";
import type { TelegramInboundHandlerRuntime } from "./inbound.ts";
import * as Media from "./media.ts";
import * as Menu from "./menu.ts";
import * as Model from "./model.ts";
import * as OutboundHandlers from "./outbound.ts";
import type { TelegramMessageOwnershipOrigin, TelegramOriginalForwardOwnership } from "./ownership.ts";
import * as PromptTemplates from "./prompt-templates.ts";
import * as Queue from "./queue.ts";
import { escapeHtml } from "./rendering.ts";
import * as Replies from "./replies.ts";
import type { TelegramBridgeRuntime } from "./runtime.ts";
import type { TelegramSectionRegistry } from "./sections.ts";
import type {
  TelegramApiCallOptions,
  TelegramInputRichMessage,
} from "./telegram-api.ts";
import * as TelegramApi from "./telegram-api.ts";
import * as TextGroups from "./text-groups.ts";
import * as ThreadLiveRebind from "./thread-live-rebind.ts";
import type { TelegramRoutedMessage } from "./thread-live-rebind.ts";
import * as ThreadNaming from "./thread-naming.ts";

export type { TelegramRoutedMessage };
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as ThreadReroute from "./thread-reroute.ts";
import type { TelegramRoutedCallbackQuery } from "./thread-reroute.ts";
export type { TelegramRoutedCallbackQuery };
import type {
  TelegramInstanceThreadIdentityCandidate,
  TelegramTopicTargetRecord,
} from "./threads.ts";
import * as Turns from "./turns.ts";

interface TelegramPromptPeerView {
  id?: unknown;
  is_bot?: unknown;
  username?: unknown;
  first_name?: unknown;
  last_name?: unknown;
  title?: unknown;
}

function formatTelegramPromptPeer(
  peer: TelegramPromptPeerView | undefined,
): string | undefined {
  if (!peer) return undefined;
  if (typeof peer.username === "string" && peer.username.length > 0) {
    return peer.username;
  }
  const displayName = [peer.first_name, peer.last_name]
    .filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    )
    .join(" ");
  if (displayName) return displayName;
  if (typeof peer.title === "string" && peer.title.length > 0) {
    return peer.title;
  }
  return typeof peer.id === "number" ? String(peer.id) : undefined;
}

function isTelegramPromptOwnerPeer(
  peer: TelegramPromptPeerView | undefined,
  ownerUserId: number | undefined,
): boolean {
  return ownerUserId !== undefined && peer?.id === ownerUserId;
}

function isTelegramPromptBotPeer(
  peer: TelegramPromptPeerView | undefined,
): boolean {
  return peer?.is_bot === true;
}

export function resolveTelegramGuestPromptPeer(input: {
  chatType?: string;
  chat?: TelegramPromptPeerView;
  from?: TelegramPromptPeerView;
  replyFrom?: TelegramPromptPeerView;
  guestBotCallerUser?: TelegramPromptPeerView;
  guestBotCallerChat?: TelegramPromptPeerView;
  ownerUserId?: number;
}): string | undefined {
  if (input.chatType !== "private") {
    return formatTelegramPromptPeer(input.chat);
  }
  if (
    !isTelegramPromptOwnerPeer(input.from, input.ownerUserId) &&
    !isTelegramPromptBotPeer(input.from)
  ) {
    return formatTelegramPromptPeer(input.from);
  }
  for (const candidate of [
    input.chat,
    input.guestBotCallerUser,
    input.guestBotCallerChat,
    input.replyFrom,
  ]) {
    if (
      isTelegramPromptOwnerPeer(candidate, input.ownerUserId) ||
      isTelegramPromptBotPeer(candidate)
    ) {
      continue;
    }
    const peer = formatTelegramPromptPeer(candidate);
    if (peer) return peer;
  }
  return undefined;
}

/** Stable file scope of the remote Guest Mode peer: username, else numeric id; never the bot's own scope. */
export function resolveTelegramGuestFileScope(
  input: Parameters<typeof resolveTelegramGuestPromptPeer>[0],
): string {
  const candidates =
    input.chatType !== "private"
      ? [input.chat]
      : [
          input.from,
          input.chat,
          input.guestBotCallerUser,
          input.guestBotCallerChat,
          input.replyFrom,
        ];
  for (const candidate of candidates) {
    if (
      !candidate ||
      (input.chatType === "private" &&
        (isTelegramPromptOwnerPeer(candidate, input.ownerUserId) ||
          isTelegramPromptBotPeer(candidate)))
    )
      continue;
    if (typeof candidate.username === "string" && candidate.username.length > 0)
      return candidate.username;
    if (typeof candidate.id === "number" && Number.isSafeInteger(candidate.id))
      return String(Math.abs(candidate.id));
  }
  return "guest";
}

function appendTelegramSourceAttachmentSection(
  text: string,
  from: string | undefined,
  files: Pick<Media.DownloadedTelegramFile, "path">[],
  outputs: readonly string[] = [],
): string {
  if (files.length === 0 && outputs.length === 0) return text;
  const dirs = [...new Set(files.map((file) => dirname(file.path)))];
  const sameDir = dirs.length === 1;
  const source = from ? `|from:${from}` : "";
  const header = sameDir
    ? `[attachments${source}] ${dirs[0]}`
    : `[attachments${source}]`;
  const items = sameDir
    ? files.map((file) => `/${basename(file.path)}`)
    : files.map((file) => file.path);
  const sections = text ? [text] : [];
  if (items.length > 0) {
    sections.push(`${header}\n${items.map((item) => `- ${item}`).join("\n")}`);
  }
  if (outputs.length > 0) {
    const outputHeader = `[outputs${source}]`;
    sections.push(
      `${outputHeader}\n${outputs.map((output) => `- ${output}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}




function hasActiveLeaderTopic(
  records: Threads.TelegramTopicTargetRecord[],
  profileKey: string | undefined,
  instanceId: string | undefined,
): boolean {
  return records.some((record) => {
    if (record.status !== "active") return false;
    return ThreadReroute.isCurrentLeaderTopicRecord(record, profileKey, instanceId);
  });
}

const TELEGRAM_SLOT_CAPACITY_MESSAGE =
  "No Telegram instance slot is available. Automatic reclamation is disabled for safety.";






















import * as Threads from "./threads.ts";
import type { TelegramUser } from "./updates.ts";
import * as Updates from "./updates.ts";
import { getTelegramVoiceReplyMode } from "./voice.ts";


async function deleteReservedTelegramTopicThroughReconciler(
  deps: {
    callApi?: <TResponse>(
      method: string,
      body: Record<string, unknown>,
    ) => Promise<TResponse>;
    threadStore?: Pick<
      Threads.TelegramTopicTargetStore,
      | "list"
      | "listReservations"
      | "listSyncObservations"
      | "markStaleByTarget"
      | "persist"
    >;
    getCurrentLeaderEpoch?: () => number | string | undefined;
    getThreadReconciliationMachineState?: () =>
      ThreadReconciler.ThreadReconciliationMachineState | undefined;
    recordThreadReconciliationPlan?: (
      plan: ThreadReconciler.ThreadReconciliationPlan,
    ) => void;
    recordRuntimeEvent?: (
      category: string,
      error: unknown,
      details?: Record<string, unknown>,
    ) => void;
  },
  target: { chatId: number; threadId: number },
  messageId: number,
): Promise<boolean> {
  if (!deps.threadStore) return false;
  const nowMs = Date.now();
  const currentLeaderEpoch = deps.getCurrentLeaderEpoch?.();
  const plan = ThreadReconciler.planThreadReconciliation({
    nowMs,
    currentLeaderEpoch,
    previousState: deps.getThreadReconciliationMachineState?.(),
    records: deps.threadStore.list(),
    reservations: deps.threadStore.listReservations(),
    observations: deps.threadStore.listSyncObservations(),
    reservedMessages: [
      {
        target,
        observedAtMs: nowMs,
        messageId,
        ...(currentLeaderEpoch !== undefined
          ? { leaderEpoch: currentLeaderEpoch }
          : {}),
      },
    ],
  });
  deps.recordThreadReconciliationPlan?.(plan);
  await ThreadReconciler.applyThreadReconciliationPlan(plan, {
    isCleanupTargetProtected: Threads.createTelegramCleanupTargetProtection(
      deps.threadStore,
    ),
    callApi: deps.callApi,
    markStaleByTarget: (staleTarget, syncStatus, lastSyncError) =>
      deps.threadStore?.markStaleByTarget(
        staleTarget,
        syncStatus,
        lastSyncError,
      ) ?? false,
    persist: () => deps.threadStore?.persist() ?? Promise.resolve(),
    getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  return plan.actions.some(
    (action) => action.kind === "close-delete-reserved-topic",
  );
}


export function isTelegramAllTabCommandExpired(
  message: { date?: number; message_thread_id?: number },
  nowMs = Date.now(),
): boolean {
  return (
    message.message_thread_id === undefined &&
    typeof message.date === "number" &&
    Number.isFinite(message.date) &&
    message.date > 0 &&
    Number.isFinite(nowMs) &&
    nowMs - message.date * 1000 >= ThreadReroute.TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS
  );
}


// Forwarded text belongs to the prompt, not to the operator's command surface.

export interface TelegramInboundBusProjectionRuntime {
  getTargetOwnership: Updates.TelegramTargetOwnershipLookup;
  getLiveThreadTargets(): Queue.TelegramQueueTarget[];
  getLocalThreadLabelForTarget(
    target: Queue.TelegramQueueTarget,
  ): string | undefined;
}

export function createTelegramInboundBusProjectionRuntime(deps: {
  instanceId: string;
  listFollowers(): readonly Bus.TelegramBusFollowerView[];
  listThreadRecords(): readonly TelegramTopicTargetRecord[];
  getLeaderTarget(): Queue.TelegramQueueTarget | undefined;
  isFollowerRegistered(): boolean;
  getFollowerTarget(): Queue.TelegramQueueTarget | undefined;
  getCurrentIdentity(
    target?: Queue.TelegramQueueTarget,
  ): TelegramInstanceThreadIdentityCandidate;
}): TelegramInboundBusProjectionRuntime {
  return {
    getTargetOwnership(target) {
      return Bus.getTelegramFollowerTargetOwnership({
        target,
        followers: deps.listFollowers(),
        activeThreadRecords: deps.listThreadRecords(),
        currentInstanceId: deps.instanceId,
      });
    },
    getLiveThreadTargets() {
      return Bus.listTelegramBusLiveThreadTargets({
        leaderTarget: deps.getLeaderTarget(),
        followers: deps.listFollowers(),
      });
    },
    getLocalThreadLabelForTarget(target) {
      const followerTarget = deps.getFollowerTarget();
      const leaderTarget = deps.getLeaderTarget();
      const isLocalFollowerTarget =
        deps.isFollowerRegistered() &&
        followerTarget?.chatId === target.chatId &&
        followerTarget.threadId === target.threadId;
      const isLocalLeaderTarget =
        leaderTarget?.chatId === target.chatId &&
        leaderTarget.threadId === target.threadId;
      if (!isLocalFollowerTarget && !isLocalLeaderTarget) return undefined;
      return deps.getCurrentIdentity(target).threadName;
    },
  };
}



/** Known SDK sources only; unknown-reply/history and foreign custody remain publication gates. */
export interface TelegramPrivateDeliveryReplyPorts {
  getBotId: () => number | undefined;
  getOriginalOwnership: (chatId: number, messageId: number) => TelegramMessageOwnershipOrigin | undefined;
  captureOriginalOwnership: (chatId: number, messageId: number) => TelegramOriginalForwardOwnership | undefined;
}

/** Reject-only privacy fence. Attachment input cannot certify disposition through the Text/ordinary lanes. */
export function createTelegramAttachmentReplyPrivacyGuard(
  ports: Pick<TelegramPrivateDeliveryReplyPorts, "getBotId">,
): (message: TelegramRoutedMessage) => void {
  const { getBotId } = ports;
  let live = true;
  const assertBinding = () => {
    if (!live || ports.getBotId !== getBotId) { live = false; throw new Error("Private Attachment reply authority is unavailable."); }
  };
  return message => {
    const assertSource = Updates.createTelegramUpdateExecutionFenceGuard(message);
    assertSource();
    assertBinding();
    const source = Delivery.readTelegramAttachmentReplySource(message, getBotId());
    assertSource();
    assertBinding();
    if (source) throw new Error("Private Attachment input disposition is unavailable.");
  };
}

export function createTelegramPrivateTextReplyClassifier(
  ports: TelegramPrivateDeliveryReplyPorts,
  getCurrentInstanceId: () => string | undefined,
): Updates.TelegramPrivateTextReplyClassifier {
  const { getBotId, getOriginalOwnership, captureOriginalOwnership } = ports;
  return (message, assertSource) => {
    assertSource();
    if (!message || typeof message !== "object") return { kind: "not-private" };
    const input = message as TelegramRoutedMessage;
    const replyId = input.reply_to_message?.message_id;
    if (!Number.isSafeInteger(replyId) || replyId! <= 0) return {
      kind: Delivery.readTelegramTextInputReplySource(message, getBotId()) ? "unavailable" : "not-private",
    };
    const botId = getBotId(), source = Delivery.readTelegramTextInputReplySource(message, botId);
    const original = getOriginalOwnership(input.chat?.id, replyId!);
    if (!source && !original) return { kind: "not-private" };
    assertSource();
    if (!source || source.kind === "unavailable" || !original || input.chat?.type !== "private" ||
        source.target.chatId !== input.chat?.id || source.target.threadId !== input.message_thread_id ||
        original.record.target.chatId !== source.target.chatId || original.record.target.threadId !== source.target.threadId) return { kind: "unavailable" };
    const captured = captureOriginalOwnership(input.chat.id, replyId!);
    if (!captured) return { kind: "unavailable" };
    // Capture callable and original identities before the next observation; never read a replaced fence later.
    const { assertCurrent: assertOriginal } = captured;
    const ownership = structuredClone(captured.ownership), recipient = captured.recipient && structuredClone(captured.recipient);
    const localInstanceId = getCurrentInstanceId(), local = ownership.instanceId === localInstanceId;
    let live = true, checking = false;
    const unavailable = () => new Error("Private Delivery reply authority is unavailable.");
    const assertCurrent = () => {
      if (!live || checking) { live = false; throw unavailable(); }
      checking = true;
      try {
        assertSource();
        if (getBotId() !== botId || getCurrentInstanceId() !== localInstanceId) throw unavailable();
        assertOriginal();
        assertSource();
        if (!live || getBotId() !== botId || getCurrentInstanceId() !== localInstanceId) throw unavailable();
        // A captured observation may catch a nested refusal; it still ends this guard.
        if (!live) throw unavailable();
      } catch (error) { live = false; throw error; }
      finally { checking = false; }
    };
    if (local) return { kind: "local", requestNonce: source.requestId, assertCurrent };
    if (!localInstanceId || !recipient || !ownership.recipientBindingKey || !recipient.registrationGeneration ||
        recipient.sessionGeneration === undefined || !recipient.processBirthId ||
        !recipient.protocol || !recipient.sessionId || !recipient.pid || !recipient.cwd || !recipient.busSocketPath ||
        recipient.instanceId !== ownership.instanceId || recipient.profileKey !== ownership.recipientBindingKey)
      return { kind: "foreign-unavailable" };
    return { kind: "foreign", botId: botId!, assertCurrent, destination: {
      sourceTarget: { ...source.target }, sourceMessageId: input.message_id!,
      publicationTarget: { ...source.target }, publicationMessageId: source.messageId, requestNonce: source.requestId,
      receiver: { instanceId: recipient.instanceId, profileKey: recipient.profileKey, bindingKey: ownership.recipientBindingKey,
        registrationGeneration: recipient.registrationGeneration, sessionId: recipient.sessionId, sessionGeneration: recipient.sessionGeneration,
        pid: recipient.pid, processBirthId: recipient.processBirthId, cwd: recipient.cwd, endpoint: recipient.busSocketPath,
        ...(recipient.slot ? { slot: recipient.slot } : {}), ...(recipient.target ? { target: { ...recipient.target } } : {}),
        protocol: { ...recipient.protocol, capabilities: [...recipient.protocol.capabilities] } },
    } };
  };
}

export function createTelegramLocalTextInputReplyHandler(
  ports: TelegramPrivateDeliveryReplyPorts,
  getCurrentInstanceId: () => string | undefined,
): (message: TelegramRoutedMessage, edited: boolean) => boolean {
  const classify = createTelegramPrivateTextReplyClassifier(ports, getCurrentInstanceId);
  return (message, edited) => {
    const result = classify(message, Updates.createTelegramUpdateExecutionFenceGuard(message));
    if (result.kind === "not-private") return false;
    if (result.kind === "foreign" || result.kind === "foreign-unavailable") throw new Error("Private foreign input disposition is unavailable.");
    if (result.kind === "local") {
      result.assertCurrent();
      Delivery.acceptTelegramTextInputReply(message, result.requestNonce, result.assertCurrent, edited);
    }
    return true;
  };
}

export interface TelegramInboundRouteRuntimeDeps<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
> extends ThreadReroute.TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext> {
  privateDeliveryReplies?: TelegramPrivateDeliveryReplyPorts;
  notifyRoutingHold?: (ctx: TContext, message: string) => void;
  /** Only a proven unrelated recipient may fall through to unbound routing; missing authority must retry. */
  captureRecreatedFollowerStartRecipient?: (
    source: Updates.TelegramFollowerStartSource,
    ctx: TContext,
  ) => (() => boolean) | "unchanged" | "unrelated" | "unavailable";
  getCommandReplyTarget?:
    Commands.TelegramCommandTargetRuntimeDeps<TContext>["getReplyTarget"];
  getMessageOwnership?: Updates.TelegramMessageOwnershipLookup;
  recordMessageOwnership?: Updates.TelegramMessageOwnershipRecorder;
  getLocalThreadLabelForTarget?: (
    target: Queue.TelegramQueueTarget,
  ) => string | undefined;
  handleTelegramTopicLifecycleUpdate?: (
    lifecycle: Updates.TelegramTopicLifecycleUpdate<TMessage>,
    ctx: TContext,
  ) => Promise<void> | void;
  handleTelegramThreadTargetObserved?: (
    target: Threads.TelegramTopicTargetRecord["target"],
    ctx: TContext,
  ) => Promise<void> | void;
  bridgeRuntime: TelegramBridgeRuntime;
  mediaGroupRuntime: Media.TelegramMediaGroupController<TMessage, TContext>;
  textGroupRuntime: TextGroups.TelegramTextGroupController<TMessage, TContext>;
  queueMutationRuntime: Queue.TelegramQueueMutationController<TContext>;
  modelMenuRuntime: Menu.TelegramModelMenuRuntime<TModel>;
  currentModelRuntime: Model.CurrentModelRuntime<TContext, TModel>;
  modelSwitchController: Model.TelegramModelSwitchController<
    TContext,
    Model.ScopedTelegramModel<TModel>
  >;
  menuActions: Menu.TelegramMenuActionRuntime<TContext, TModel>;
  /** Thinking controls refuse while the active Telegram turn expects a voice reply. */
  isVoiceReplyActive?: () => boolean;
  updateSettingsMenuMessage?: (
    state: Menu.TelegramModelMenuState<TModel>,
    ctx: TContext,
  ) => Promise<void>;
  openQueueMenu: (
    chatId: number,
    replyToMessageId: number,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  settingsMenuCallbackHandler?: (
    query: TCallbackQuery,
    ctx: TContext,
    assertCurrent?: () => void,
  ) => Promise<boolean>;
  queueMenuCallbackHandler: (
    query: TCallbackQuery,
    ctx: TContext,
  ) => Promise<boolean>;
  buttonActionStore?: OutboundHandlers.TelegramButtonActionStore;
  invokeBoundButtonAction?: (
    action: OutboundHandlers.TelegramOutboundButtonAction,
    query: TCallbackQuery,
    ctx: TContext,
  ) => Promise<false | "new" | "edit">;
  inboundHandlerRuntime: TelegramInboundHandlerRuntime<TContext>;
  updateStatus: (ctx: TContext, error?: string) => void;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  requestNextDispatchAnnouncement?: () => void;
  requestDeferredDispatchNextQueuedTelegramTurn?: (
    dispatch: (ctx: TContext) => void,
  ) => void;
  hasDeferredDispatchContext?: () => boolean;
  startTypingLoop?: (
    ctx: TContext,
    chatId?: number,
    options?: { target?: { chatId: number; threadId?: number } },
  ) => void;
  stopTypingLoop?: () => void;
  editSelectionMessage?: (
    chatId: number,
    messageId: number,
    markdown: string,
    rendering: "rich" | "html",
    replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup,
    options: TelegramApi.TelegramApiUiAuthorityOptions,
  ) => Promise<void>;
  editMessageReplyMarkup?: (
    chatId: number,
    messageId: number,
    replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup,
    options?: TelegramApi.TelegramApiUiAuthorityOptions,
  ) => Promise<void>;
  answerGuestQuery: (
    guestQueryId: string,
    text?: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
  /** Answers the guest query immediately and returns its inline message id. */
  answerGuestQueryForInlineMessage?: (
    guestQueryId: string,
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<string | undefined>;
  /** Starts the animated placeholder on an answered guest inline message. */
  startGuestPlaceholder?: (inlineMessageId: string) => void;
  /** Starts the animated working placeholder on a reply-anchored group message. */
  startGroupPlaceholder?: (
    chatId: number,
    messageId: number,
    target?: { chatId: number; threadId?: number },
  ) => void;
  dismissGroupPlaceholder?: (chatId: number, messageId: number, isCurrent: () => boolean) => Promise<void>;

  accessControls?: Commands.TelegramCommandRuntimeDeps<
    TMessage,
    TContext
  >["accessControls"];
  setMyCommands: Commands.TelegramBotCommandRegistrationDeps["setMyCommands"];
  validateThreadName?: (threadName: string) => string | undefined;
  getCommands: () => Parameters<
    typeof PromptTemplates.getTelegramPromptTemplateCommands
  >[0];
  downloadFile: Media.DownloadTelegramMessageFilesDeps["downloadFile"];
  resolveTimeLine?: (chatId: number) => string | null;
  getThinkingLevel: () => Model.ThinkingLevel;
  setThinkingLevel: (level: Model.ThinkingLevel) => void;
  persistScopedModelPatterns?: (
    patterns: string[],
    ctx: TContext,
  ) => Promise<void>;
  setModel: (model: TModel) => Promise<boolean>;
  sendUserMessage?: (
    message: string,
    options?: Queue.TelegramPromptDeliveryOptions,
  ) => void;
  hasPendingMessages: (ctx: TContext) => boolean;
  requestNewSession?: (source: unknown) => void;
  requestQuit?: (source: unknown) => void;
  confirmations?: Delivery.TelegramDeliveryConfirmationPort & Partial<Delivery.TelegramDeliveryChoicePort & Delivery.TelegramDeliveryTaskViewPort>;
  compact: (
    ctx: TContext,
    callbacks: { onComplete: () => void; onError: (error: unknown) => void },
  ) => void;
  beginCommandEffectWork?: Commands.TelegramCommandRuntimeDeps<
    TMessage,
    TContext
  >["beginCommandEffectWork"];
  sectionRegistry?: TelegramSectionRegistry;
  sendSectionRichMessage?: (
    chatId: number,
    message: TelegramInputRichMessage,
    options?: { target?: { chatId: number; threadId?: number } },
  ) => Promise<number | undefined>;
}

const TELEGRAM_OWNED_CALLBACK_PREFIXES = [
  "allmenu:",
  ThreadReroute.TELEGRAM_UNBOUND_REROUTE_CALLBACK_PREFIX,
  ThreadReroute.TELEGRAM_UNBOUND_REROUTE_CANCEL_CALLBACK_PREFIX,
  "compact:",
  "menu:",
  "model:",
  "new:",
  "queue:",
  "section:",
  "settings:",
  "status:",
  "tgbtn:",
  "thinking:",
] as const;

function isTelegramOwnedCallbackData(data: string): boolean {
  return TELEGRAM_OWNED_CALLBACK_PREFIXES.some((prefix) =>
    data.startsWith(prefix),
  );
}

interface TelegramRouteCallbackHandlerContext<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
> {
  readonly deps: TelegramInboundRouteRuntimeDeps<
    TMessage,
    TCallbackQuery,
    TContext,
    TModel
  >;
  readonly createAdmissionReceipts: (
    queueKind: Queue.TelegramQueueItemKind,
    sources: readonly unknown[],
  ) => Queue.TelegramQueueAdmissionReceipt[];
  readonly reportQueueAdmission: (
    sources: readonly unknown[],
    receipts: readonly Queue.TelegramQueueAdmissionReceipt[],
  ) => void;
  readonly requestDispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  readonly handleCancellationReview: (
    query: TCallbackQuery,
    ctx: TContext,
  ) => Promise<boolean>;
  readonly handleUnboundRerouteCancelCallback: (
    query: TCallbackQuery,
    ctx: TContext,
  ) => Promise<boolean>;
  readonly withPendingRerouteSelection: (
    rerouteId: string,
    query: TCallbackQuery,
    operation: () => Promise<boolean>,
  ) => Promise<boolean>;
  readonly executeUnboundRerouteRestoreMenuCallback: (
    query: TCallbackQuery,
    _ctx: TContext,
  ) => Promise<boolean>;
  readonly handleUnboundRerouteCallback: (
    query: TCallbackQuery,
    ctx: TContext,
  ) => Promise<boolean>;
  readonly resolveTelegramThreadLabel: (
    message: { chat: { id: number; }; message_thread_id?: number; },
  ) => string | undefined;
  readonly threadNameDialog: ReturnType<
    typeof ThreadNaming.createTelegramThreadNameDialogRuntime
  >;
  readonly getThreadNameDialogScope: () => string;
}

function isTelegramGroupChatType(chatType: unknown): boolean {
  return typeof chatType === "string" && chatType !== "private";
}

function isTelegramBoundAppMethodPrompt(prompt: string | undefined): boolean {
  return typeof prompt === "string" && /^[a-z][a-z0-9_-]*::[a-z][a-z0-9_-]*(?:\s|$)/iu.test(prompt.trim());
}

function isTelegramReservedSlashPrompt(prompt: string | undefined): boolean {
  if (typeof prompt !== "string") return false;
  const trimmed = prompt.trim();
  if (!trimmed.startsWith("/")) return false;
  const parsed = Commands.parseTelegramCommand(trimmed);
  return !!parsed && Commands.isTelegramReservedCommandName(parsed.name);
}

export { isTelegramGroupMessageAddressedToBot };

function formatTelegramGroupPromptSender(
  from: { id?: number; username?: string; first_name?: string; last_name?: string } | undefined,
): string | undefined {
  if (!from) return undefined;
  if (typeof from.username === "string" && from.username.trim()) {
    return `@${from.username.trim().replace(/^@/u, "")}`;
  }
  const fullName = [from.first_name, from.last_name]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map((part) => part.trim())
    .join(" ");
  if (fullName) return fullName;
  return typeof from.id === "number" ? String(from.id) : undefined;
}

function createTelegramRouteCallbackHandler<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
>(
  context: TelegramRouteCallbackHandlerContext<TMessage, TCallbackQuery, TContext, TModel>,
) {
  const {
    deps,
    createAdmissionReceipts,
    reportQueueAdmission,
    requestDispatchNextQueuedTelegramTurn,
    handleCancellationReview,
    handleUnboundRerouteCancelCallback,
    withPendingRerouteSelection,
    executeUnboundRerouteRestoreMenuCallback,
    handleUnboundRerouteCallback,
    resolveTelegramThreadLabel,
    threadNameDialog,
    getThreadNameDialogScope,
  } = context;
  const menuCallbackHandler = Menu.createTelegramMenuCallbackHandlerForContext<
    TCallbackQuery,
    TContext,
    TModel
  >({
    getStoredModelMenuState: deps.modelMenuRuntime.getState,
    getActiveModel: deps.currentModelRuntime.get,
    getThinkingLevel: deps.getThinkingLevel,
    setThinkingLevel: deps.setThinkingLevel,
    updateStatus: deps.updateStatus,
    updateModelMenuMessage: deps.menuActions.updateModelMenuMessage,
    updateThinkingMenuMessage: deps.menuActions.updateThinkingMenuMessage,
    updateStatusMessage: deps.menuActions.updateStatusMessage,
    updateSettingsMenuMessage: deps.updateSettingsMenuMessage,
    answerCallbackQuery: deps.answerCallbackQuery,
    isIdle: deps.isIdle,
    hasAbortHandler: deps.modelSwitchController.canOfferInFlightSwitch,
    getActiveToolExecutions:
      deps.bridgeRuntime.lifecycle.getActiveToolExecutions,
    persistScopedModelPatterns: deps.persistScopedModelPatterns,
    setModel: deps.setModel,
    setCurrentModel: deps.currentModelRuntime.setCurrentModel,
    stagePendingModelSwitch: deps.modelSwitchController.stagePendingSwitch,
    restartInterruptedTelegramTurn:
      deps.modelSwitchController.restartInterruptedTurn,
    sectionRegistry: deps.sectionRegistry,
    editInteractiveMessage: deps.editInteractiveMessage,
    sendInteractiveMessage: deps.sendInteractiveMessage,
    sendSectionRichMessage: deps.sendSectionRichMessage,
    deleteMessage: deps.deleteMessage,
    isVoiceReplyActive: deps.isVoiceReplyActive,
    enqueueSectionPrompt: async (
      prompt: string,
      ctx: TContext,
      target?: Queue.TelegramQueueTarget,
      source?: unknown,
    ) => {
      const chatId = target?.chatId ?? deps.configStore.getAllowedUserId();
      if (typeof chatId !== "number") return;
      const order = deps.bridgeRuntime.queue.allocateItemOrder();
      const admissionReceipts = createAdmissionReceipts(
        "prompt",
        source === undefined ? [] : [source],
      );
      const turn: Queue.PendingTelegramTurn = {
        kind: "prompt",
        chatId,
        ...(target ? { target } : {}),
        replyToMessageId: 0,
        sourceMessageIds: [],
        queueOrder: order,
        queueLane: "default",
        laneOrder: order,
        queuedAttachments: [],
        content: [
          {
            type: "text",
            text: `[telegram] ${prompt}`,
          },
        ],
        historyText: Turns.truncateTelegramQueueSummary(prompt),
        statusSummary: Turns.truncateTelegramQueueSummary(prompt),
        ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
      };
      deps.queueMutationRuntime.append(turn, ctx);
      reportQueueAdmission(
        source === undefined ? [] : [source],
        admissionReceipts,
      );
      deps.updateStatus(ctx);
      requestDispatchNextQueuedTelegramTurn(ctx);
    },
  });
  const callbackHandler = async (
    query: TCallbackQuery,
    ctx: TContext,
  ): Promise<void> => {
    const assertExecutionCurrent =
      Updates.createTelegramUpdateExecutionFenceGuard(query);
    assertExecutionCurrent();
    const task = deps.confirmations?.acceptTaskCancel
      ? deps.confirmations.acceptTaskCancel(query, assertExecutionCurrent)
      : Delivery.acceptTelegramTaskViewCallback(query, assertExecutionCurrent);
    if (task.handled) {
      const assertTaskCurrent = () => { assertExecutionCurrent(); if (task.accepted) task.assertCurrent(); };
      await deps.answerCallbackQuery(query.id, task.accepted ? "Cancellation requested" : "Task View is no longer available",
        { assertLocalAuthority: assertTaskCurrent });
      assertTaskCurrent();
      return;
    }
    const attachment = Delivery.acceptTelegramAttachmentQuestionCallback(query, assertExecutionCurrent);
    if (attachment.handled) {
      const assertAttachmentCurrent = () => { assertExecutionCurrent(); if (attachment.accepted) attachment.assertCurrent(); };
      await deps.answerCallbackQuery(query.id, attachment.accepted ? "Cancelled" : "Attachment request is no longer available",
        { assertLocalAuthority: assertAttachmentCurrent });
      assertAttachmentCurrent();
      return;
    }
    const input = Delivery.acceptTelegramTextInputCallback(query, assertExecutionCurrent);
    if (input.handled) {
      const assertInputCurrent = () => { assertExecutionCurrent(); if (input.accepted) input.assertCurrent(); };
      await deps.answerCallbackQuery(query.id, input.accepted ? "Cancelled" : "Input request is no longer available",
        { assertLocalAuthority: assertInputCurrent });
      assertInputCurrent();
      return;
    }
    const choice = deps.confirmations?.acceptChoice
      ? deps.confirmations.acceptChoice(query, assertExecutionCurrent)
      : Delivery.acceptTelegramChoiceCallback(query, assertExecutionCurrent);
    if (choice.handled) {
      const assertChoiceCurrent = () => { assertExecutionCurrent(); if (choice.accepted) choice.assertCurrent(); };
      await deps.answerCallbackQuery(query.id, choice.accepted
        ? choice.decision.status === "selected" ? "Selected" : "Cancelled"
        : "Choice expired", { assertLocalAuthority: assertChoiceCurrent });
      assertChoiceCurrent();
      return;
    }
    const isGroupCallback = isTelegramGroupChatType(query.message?.chat?.type);
    const ownerUserIdForCallback = deps.configStore.getAllowedUserId();
    const tapUserId = query.from.id;
    const isOwnerTap =
      ownerUserIdForCallback !== undefined &&
      tapUserId === ownerUserIdForCallback;

    const confirmation = isGroupCallback
      ? ({ handled: false } as const)
      : deps.confirmations
        ? deps.confirmations.acceptConfirmation(query, assertExecutionCurrent)
        : Delivery.acceptTelegramConfirmationCallback(query, assertExecutionCurrent);
    const ownedConfirmation = confirmation.handled && confirmation.accepted &&
      /^(new|compact|quit):(confirm|cancel)$/u.test(confirmation.callbackData ?? "") ? confirmation : undefined;
    const assertCallbackCurrent = () => {
      assertExecutionCurrent();
      if (confirmation.handled && confirmation.accepted) confirmation.assertCurrent();
    };
    if (!isGroupCallback) {
      if (confirmation.handled && !ownedConfirmation) {
        await deps.answerCallbackQuery(query.id, confirmation.accepted
          ? confirmation.decision.status === "confirmed" ? "Confirmed" : "Cancelled"
          : "Confirmation expired", { assertLocalAuthority: assertCallbackCurrent });
        assertCallbackCurrent();
        return;
      }
      if (await handleCancellationReview(query, ctx)) return;
      if (await handleUnboundRerouteCancelCallback(query, ctx)) return;
      const restore = ThreadReroute.parseTelegramUnboundRerouteRestoreMenuCallbackData(
        query.data,
      );
      if (
        restore &&
        (await withPendingRerouteSelection(restore.rerouteId, query, () =>
          executeUnboundRerouteRestoreMenuCallback(query, ctx),
        ))
      )
        return;
      if (await handleUnboundRerouteCallback(query, ctx)) return;
    }
    if (deps.buttonActionStore) {
      const handled = await OutboundHandlers.handleTelegramButtonCallbackQuery(
        query,
        ctx,
        {
          peekAction: deps.buttonActionStore.peek,
          authorizeTap: (buttonQuery, peeked) => {
            if (!isGroupCallback) return { allowed: true };
            const requesterId = peeked?.requesterUserId;
            const callerId = buttonQuery.from?.id ?? tapUserId;
            if (
              requesterId !== undefined &&
              callerId !== requesterId &&
              callerId !== ownerUserIdForCallback
            ) {
              return {
                allowed: false,
                toast: "Only the requester or owner can use this button",
              };
            }
            if (
              !isOwnerTap &&
              (isTelegramBoundAppMethodPrompt(peeked?.prompt) ||
                isTelegramReservedSlashPrompt(peeked?.prompt))
            ) {
              return {
                allowed: false,
                toast: "Only the owner can run this action",
              };
            }
            return { allowed: true };
          },
          resolveAction: deps.buttonActionStore.resolve,
          answerCallbackQuery: deps.answerCallbackQuery,
          ...(deps.invokeBoundButtonAction && isOwnerTap
            ? {
                invokeBoundAction: (buttonQuery, action, context) =>
                  deps.invokeBoundButtonAction!(
                    action,
                    buttonQuery as TCallbackQuery,
                    context,
                  ),
              }
            : {}),
          updateSelectionMessage: deps.editSelectionMessage
            ? async (buttonQuery, markdown, rendering, replyMarkup, assertSelectionCurrent) => {
                const edit = deps.editSelectionMessage!;
                const assertCurrent = () => {
                  assertExecutionCurrent();
                  assertSelectionCurrent();
                  if (deps.editSelectionMessage !== edit)
                    throw new Error("Telegram selection transport changed.");
                };
                assertCurrent();
                await edit(buttonQuery.message!.chat!.id!, buttonQuery.message!.message_id!, markdown, rendering, replyMarkup,
                  { assertLocalAuthority: assertCurrent });
                assertCurrent();
              }
            : undefined,
          updateSelectionKeyboard: deps.editMessageReplyMarkup
            ? async (buttonQuery, replyMarkup, assertSelectionCurrent) => {
                const edit = deps.editMessageReplyMarkup!;
                const assertCurrent = () => {
                  assertExecutionCurrent();
                  assertSelectionCurrent();
                  if (deps.editMessageReplyMarkup !== edit)
                    throw new Error("Telegram selection transport changed.");
                };
                assertCurrent();
                await edit(buttonQuery.message!.chat!.id!, buttonQuery.message!.message_id!, replyMarkup,
                  { assertLocalAuthority: assertCurrent });
                assertCurrent();
              }
            : undefined,
          editMessageReplyMarkup: deps.editMessageReplyMarkup
            ? async (chatId, messageId, replyMarkup) => {
                try {
                  const edit = deps.editMessageReplyMarkup!;
                  const assertCurrent = () => {
                    assertExecutionCurrent();
                    if (deps.editMessageReplyMarkup !== edit)
                      throw new Error("Telegram button transport changed.");
                  };
                  assertCurrent();
                  await edit(chatId, messageId, replyMarkup, { assertLocalAuthority: assertCurrent });
                  assertCurrent();
                } catch (error) {
                  deps.recordRuntimeEvent?.("telegram", error, {
                    phase: "button-selection-mark",
                    chatId,
                    messageId,
                  });
                }
              }
            : undefined,
          enqueueButtonPrompt: (buttonQuery, action, context) => {
            const chatId = buttonQuery.message?.chat?.id;
            const messageId = buttonQuery.message?.message_id;
            if (typeof chatId !== "number" || typeof messageId !== "number")
              return false;
            const queueOrder = deps.bridgeRuntime.queue.allocateItemOrder();
            const admissionReceipts = createAdmissionReceipts("prompt", [
              buttonQuery,
            ]);
            const threadId =
              typeof buttonQuery.message?.message_thread_id === "number"
                ? buttonQuery.message.message_thread_id
                : undefined;
            const target =
              threadId !== undefined ? { chatId, threadId } : { chatId };
            const senderLabel = formatTelegramGroupPromptSender(
              buttonQuery.from ?? query.from,
            );
            const groupLabel =
              isGroupCallback
                ? (typeof buttonQuery.message?.chat?.title === "string" &&
                    buttonQuery.message.chat.title.trim()) ||
                  String(chatId)
                : undefined;
            const telegramPrefix = isGroupCallback
              ? Turns.createTelegramTurnPrefix({
                  group: groupLabel,
                  ...(threadId !== undefined ? { thread: String(threadId) } : {}),
                  ...(senderLabel ? { from: senderLabel } : {}),
                  ...(!isOwnerTap ? { trust: "allowed" } : {}),
                })
              : Turns.createTelegramTurnPrefix({
                  thread: resolveTelegramThreadLabel({
                    chat: { id: chatId },
                    message_thread_id: threadId,
                  }),
                });
            const baseTurn = OutboundHandlers.createTelegramButtonPromptTurn({
              chatId,
              target,
              replyToMessageId: messageId,
              queueOrder,
              action,
              telegramPrefix,
            });
            const annotatedContent = isGroupCallback
              ? baseTurn.content.map((part, index) =>
                  index === 0 && part.type === "text"
                    ? {
                        ...part,
                        text: [
                          part.text,
                          Turns.TELEGRAM_GROUP_TURN_NOTE,
                          ...(!isOwnerTap
                            ? [Turns.TELEGRAM_ALLOWED_USER_TURN_NOTE]
                            : []),
                        ].join("\n\n"),
                      }
                    : part,
                )
              : baseTurn.content;
            const turn: Queue.PendingTelegramTurn = {
              ...baseTurn,
              content: annotatedContent,
              ...(isGroupCallback
                ? {
                    surface: "group" as const,
                    trustRole: isOwnerTap
                      ? ("owner" as const)
                      : ("allowed" as const),
                    requesterUserId: tapUserId,
                  }
                : {}),
              ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
            };
            const result = Queue.appendTelegramPromptTurnOnce(
              deps.telegramQueueStore.getQueuedItems(),
              turn,
            );
            if (!result.appended) {
              reportQueueAdmission([buttonQuery], admissionReceipts);
              return false;
            }
            Updates.assertTelegramUpdateExecutionCurrent(buttonQuery);
            deps.telegramQueueStore.setQueuedItems(result.items);
            reportQueueAdmission([buttonQuery], admissionReceipts);
            deps.updateStatus(context);
            requestDispatchNextQueuedTelegramTurn(context);
            return true;
          },
        },
      );
      assertExecutionCurrent();
      if (handled) return;
    }
    if (isGroupCallback) {
      // Group chats never enter private owner menus, reroute dialogs, or admin confirmations.
      await deps.answerCallbackQuery(query.id);
      return;
    }
    if (query.data?.startsWith("thread-name:")) {
      const chatId = query.message?.chat?.id;
      const dialogMessageId = query.message?.message_id;
      if (typeof chatId !== "number" || typeof dialogMessageId !== "number") {
        await deps.answerCallbackQuery(query.id, "Rename dialog expired");
        return;
      }
      const target =
        typeof query.message?.message_thread_id === "number"
          ? { chatId, threadId: query.message.message_thread_id }
          : { chatId };
      const action = query.data.slice("thread-name:".length);
      if (action !== "reset" && action !== "cancel") {
        await deps.answerCallbackQuery(query.id, "Rename dialog expired");
        return;
      }
      const queryId = query.id;
      const {
        resetCurrentThreadName,
        editInteractiveMessage,
        answerCallbackQuery,
      } = deps;
      const lifetime = threadNameDialog.capture({
        scope: getThreadNameDialogScope(),
        target,
        dialogMessageId,
      });
      if (!lifetime) {
        await answerCallbackQuery(queryId, "Rename dialog expired");
        return;
      }
      const portsCurrent = () =>
        deps.resetCurrentThreadName === resetCurrentThreadName &&
        deps.editInteractiveMessage === editInteractiveMessage &&
        deps.answerCallbackQuery === answerCallbackQuery;
      const isCurrent = () =>
        portsCurrent() && lifetime.isCurrent() && portsCurrent();
      const assertRecipient = lifetime.assertAuthority;
      const assertInputAuthority = assertRecipient
        ? () => {
            if (!isCurrent())
              throw new Error(
                "Telegram Thread name callback lost owner authority.",
              );
          }
        : undefined;
      const ownerOptions: [] | [{ assertAuthority: () => void }] =
        assertInputAuthority ? [{ assertAuthority: assertInputAuthority }] : [];
      // Detached effects retain recipient/port authority, never the ended or expiring input handle.
      const assertEffectAuthority = assertRecipient
        ? () => {
            assertRecipient();
            const current = portsCurrent();
            assertRecipient();
            if (!current || !portsCurrent())
              throw new Error(
                "Telegram Thread name callback lost port authority.",
              );
          }
        : undefined;
      const editOptions:
        | []
        | [{ target: Queue.TelegramQueueTarget; assertAuthority: () => void }] =
        assertEffectAuthority
          ? [{ target: { ...target }, assertAuthority: assertEffectAuthority }]
          : [];
      const answerOptions: [] | [{ assertAuthority: () => void }] =
        assertEffectAuthority
          ? [{ assertAuthority: assertEffectAuthority }]
          : [];
      if (!isCurrent()) {
        lifetime.finish();
        return;
      }
      const selected = lifetime.select(action);
      if (selected.kind === "expired") {
        lifetime.finish();
        return;
      }
      if (selected.kind === "cancel") {
        // Cancellation terminalizes exact input before independent recipient/API delivery.
        if (!portsCurrent()) return;
        assertEffectAuthority?.();
        await editInteractiveMessage?.(
          chatId,
          dialogMessageId,
          "<b>✖ Rename cancelled.</b>",
          "html",
          { inline_keyboard: [] },
          ...editOptions,
        );
        if (portsCurrent()) {
          assertEffectAuthority?.();
          if (assertEffectAuthority)
            await answerCallbackQuery(queryId, undefined, {
              assertAuthority: assertEffectAuthority,
            });
          else await answerCallbackQuery(queryId);
          assertEffectAuthority?.();
        }
        return;
      }
      let reopen = false;
      try {
        if (!isCurrent()) return;
        const result = await resetCurrentThreadName?.(
          { ...target },
          ...ownerOptions,
        );
        if (!isCurrent()) return;
        if (!result?.ok) {
          throw new Error(
            result?.message ?? "Thread display name reset is unavailable.",
          );
        }
        const replyText = result.message
          ? Commands.formatTelegramInformationHeading("✅", result.message)
          : Commands.formatTelegramAutomaticThreadDisplayNameRestoredHeading(
              result.threadName ?? "automatic",
            );
        if (!isCurrent()) return;
        assertEffectAuthority?.();
        await editInteractiveMessage?.(
          chatId,
          dialogMessageId,
          replyText,
          "html",
          { inline_keyboard: [] },
          ...editOptions,
        );
        if (!isCurrent()) return;
        assertEffectAuthority?.();
        if (assertEffectAuthority)
          await answerCallbackQuery(queryId, undefined, {
            assertAuthority: assertEffectAuthority,
          });
        else await answerCallbackQuery(queryId);
        assertEffectAuthority?.();
      } catch (error) {
        if (!isCurrent()) return;
        reopen = true;
        deps.recordRuntimeEvent?.("telegram-command", error, {
          command: "name",
          phase: "reset",
        });
        if (isCurrent()) {
          assertEffectAuthority?.();
          await answerCallbackQuery(
            queryId,
            "Thread name reset failed",
            ...answerOptions,
          );
          assertEffectAuthority?.();
        }
      } finally {
        if (reopen && isCurrent()) lifetime.reopen();
        lifetime.finish();
      }
      return;
    }
    if (await Commands.handleTelegramQuitConfirmationCallback(query, {
      assertCurrent: assertCallbackCurrent,
      answerCallbackQuery: (id, text) => deps.answerCallbackQuery(id, text, { assertLocalAuthority: assertCallbackCurrent }),
      editInteractiveMessage: (chat, message, text, mode, markup) => deps.editInteractiveMessage?.(chat, message, text, mode, markup,
        { target: ownedConfirmation?.handle.target, assertLocalAuthority: assertCallbackCurrent }) ?? Promise.resolve(),
      requestQuit: deps.requestQuit ? () => deps.requestQuit!(query) : undefined,
    }, ownedConfirmation)) return;
    const handledByNew = await Commands.handleTelegramNewConfirmationCallback(
      query,
      {
        ctx,
        assertCurrent: assertCallbackCurrent,
        answerCallbackQuery: (id, text) => deps.answerCallbackQuery(id, text, { assertLocalAuthority: assertCallbackCurrent }),
        editInteractiveMessage: (chat, message, text, mode, markup) => deps.editInteractiveMessage?.(chat, message, text, mode, markup,
          { target: ownedConfirmation?.handle.target, assertLocalAuthority: assertCallbackCurrent }) ?? Promise.resolve(),
        deleteMessage: (chat, message) => deps.deleteMessage?.(chat, message, { assertAuthority: assertCallbackCurrent }) ?? Promise.resolve(),
        runNew: async (newCtx) => {
          await Commands.handleTelegramNewCommand({
            isIdle: () => deps.isIdle(newCtx),
            hasPendingMessages: () => deps.hasPendingMessages(newCtx),
            hasActiveTelegramTurn: deps.activeTurnRuntime.has,
            hasDispatchPending: deps.bridgeRuntime.lifecycle.hasDispatchPending,
            hasQueuedTelegramItems: deps.telegramQueueStore.hasQueuedItems,
            isCompactionInProgress:
              deps.bridgeRuntime.lifecycle.isCompactionInProgress,
            requestNewSession: deps.requestNewSession
              ? () => deps.requestNewSession!(query)
              : undefined,
            sendTextReply: async (text) => {
              const chatId = query.message?.chat?.id;
              const messageId = query.message?.message_id;
              if (typeof chatId !== "number" || typeof messageId !== "number")
                return;
              await deps.editInteractiveMessage?.(
                chatId,
                messageId,
                text,
                "html",
                { inline_keyboard: [] },
              );
            },
            recordRuntimeEvent: deps.recordRuntimeEvent,
          });
        },
      },
      ownedConfirmation,
    );
    assertExecutionCurrent();
    if (handledByNew) return;
    const handledByCompact =
      await Commands.handleTelegramCompactConfirmationCallback(query, {
        ctx,
        assertCurrent: assertCallbackCurrent,
        answerCallbackQuery: (id, text) => deps.answerCallbackQuery(id, text, { assertLocalAuthority: assertCallbackCurrent }),
        editInteractiveMessage: (chat, message, text, mode, markup) => deps.editInteractiveMessage?.(chat, message, text, mode, markup,
          { target: ownedConfirmation?.handle.target, assertLocalAuthority: assertCallbackCurrent }) ?? Promise.resolve(),
        runCompact: async (compactCtx, chatId, replyToMessageId, target) => {
          await Commands.handleTelegramCompactCommand({
            isIdle: () => deps.isIdle(compactCtx),
            hasPendingMessages: () => deps.hasPendingMessages(compactCtx),
            hasActiveTelegramTurn: deps.activeTurnRuntime.has,
            hasDispatchPending: deps.bridgeRuntime.lifecycle.hasDispatchPending,
            hasQueuedTelegramItems: deps.telegramQueueStore.hasQueuedItems,
            isCompactionInProgress:
              deps.bridgeRuntime.lifecycle.isCompactionInProgress,
            setCompactionInProgress:
              deps.bridgeRuntime.lifecycle.setCompactionInProgress,
            updateStatus: () => deps.updateStatus(compactCtx),
            dispatchNextQueuedTelegramTurn: () =>
              deps.dispatchNextQueuedTelegramTurn(compactCtx),
            requestDeferredDispatchNextQueuedTelegramTurn:
              deps.requestDeferredDispatchNextQueuedTelegramTurn
                ? (dispatch) =>
                    deps.requestDeferredDispatchNextQueuedTelegramTurn?.(() =>
                      dispatch(),
                    )
                : undefined,
            compact: (callbacks) => deps.compact(compactCtx, callbacks),
            startTypingLoop: deps.startTypingLoop
              ? () =>
                  deps.startTypingLoop?.(compactCtx, chatId, {
                    target,
                  })
              : undefined,
            stopTypingLoop: deps.stopTypingLoop,
            sendTextReply: (text, options) =>
              deps
                .sendTextReply(chatId, replyToMessageId, text, {
                  target,
                  parseMode: options?.parseMode,
                })
                .then(() => {}),
            suppressStartNotice: true,
            recordRuntimeEvent: deps.recordRuntimeEvent,
          });
        },
      }, ownedConfirmation);
    assertExecutionCurrent();
    if (handledByCompact) return;
    const handledByQueue = await deps.queueMenuCallbackHandler(query, ctx);
    assertExecutionCurrent();
    if (handledByQueue) return;
    const handledBySettings = await deps.settingsMenuCallbackHandler?.(
      query,
      ctx,
      assertExecutionCurrent,
    );
    assertExecutionCurrent();
    if (handledBySettings) return;
    const callbackData = query.data;
    if (callbackData && !isTelegramOwnedCallbackData(callbackData)) {
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id;
      if (typeof chatId === "number" && typeof messageId === "number") {
        const queueOrder = deps.bridgeRuntime.queue.allocateItemOrder();
        const target =
          typeof query.message?.message_thread_id === "number"
            ? { chatId, threadId: query.message.message_thread_id }
            : { chatId };
        const admissionReceipts = createAdmissionReceipts("prompt", [query]);
        const turn: Queue.PendingTelegramTurn = {
          kind: "prompt",
          chatId,
          target,
          replyToMessageId: messageId,
          sourceMessageIds: [messageId],
          queueOrder,
          queueLane: "priority",
          laneOrder: queueOrder,
          queuedAttachments: [],
          content: [{ type: "text", text: `[callback] ${callbackData}` }],
          historyText: callbackData,
          statusSummary: callbackData,
          ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
        };
        const result = Queue.appendTelegramPromptTurnOnce(
          deps.telegramQueueStore.getQueuedItems(),
          turn,
        );
        if (result.appended) {
          Updates.assertTelegramUpdateExecutionCurrent(query);
          deps.telegramQueueStore.setQueuedItems(result.items);
          reportQueueAdmission([query], admissionReceipts);
          deps.updateStatus(ctx);
          requestDispatchNextQueuedTelegramTurn(ctx);
        } else {
          reportQueueAdmission([query], admissionReceipts);
        }
      }
      await deps.answerCallbackQuery(query.id);
      return;
    }
    await menuCallbackHandler(query, ctx);
  };

  return {
    callbackHandler,
  };
}

interface TelegramRouteGuestHandlerContext<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
> {
  readonly deps: TelegramInboundRouteRuntimeDeps<
    TMessage,
    TCallbackQuery,
    TContext,
    TModel
  >;
  readonly TELEGRAM_GUEST_ACK_HTML: string;
  readonly createAdmissionReceipts: (
    queueKind: Queue.TelegramQueueItemKind,
    sources: readonly unknown[],
  ) => Queue.TelegramQueueAdmissionReceipt[];
  readonly reportQueueAdmission: (
    sources: readonly unknown[],
    receipts: readonly Queue.TelegramQueueAdmissionReceipt[],
  ) => void;
  readonly requestDispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
}

function createTelegramRouteGuestHandler<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
>(
  context: TelegramRouteGuestHandlerContext<TMessage, TCallbackQuery, TContext, TModel>,
) {
  const {
    deps,
    TELEGRAM_GUEST_ACK_HTML,
    createAdmissionReceipts,
    reportQueueAdmission,
    requestDispatchNextQueuedTelegramTurn,
  } = context;
  const handleAuthorizedTelegramGuestMessage = async (
    guestMessage: Updates.TelegramGuestMessage & { from: TelegramUser },
    ctx: TContext,
  ): Promise<void> => {
    const assertExecutionCurrent =
      Updates.createTelegramUpdateExecutionFenceGuard(guestMessage);
    assertExecutionCurrent();
    // Owner-only reply commands in Guest Mode (e.g. `@bot /allow` or `/allow` replying to a user)
    // execute immediately without starting a placeholder or queueing a Pi turn.
    const rawGuestText = guestMessage.text ?? guestMessage.caption ?? "";
    const ownerUserIdForAccess = deps.configStore.getAllowedUserId();
    if (
      deps.accessControls &&
      ownerUserIdForAccess !== undefined &&
      guestMessage.from.id === ownerUserIdForAccess
    ) {
      const accessCommand = Commands.parseTelegramAccessCommand(
        rawGuestText,
        deps.configStore.get().botUsername,
        { allowLeadingMention: true },
      );
      if (accessCommand) {
        const replyHtml = await Commands.executeTelegramAccessCommand({
          command: accessCommand.name,
          args: accessCommand.args,
          message: guestMessage as unknown as Parameters<
            typeof Commands.executeTelegramAccessCommand
          >[0]["message"],
          accessControls: deps.accessControls,
          isGuestMessage: true,
          ownerUserId: ownerUserIdForAccess,
          assertCurrent: assertExecutionCurrent,
        });
        assertExecutionCurrent();
        await deps.answerGuestQuery(guestMessage.guest_query_id, replyHtml, {
          parseMode: "HTML",
        });
        return;
      }
    }
    let guestInlineMessageId: string | undefined;
    if (deps.answerGuestQueryForInlineMessage) {
      try {
        guestInlineMessageId = await deps.answerGuestQueryForInlineMessage(
          guestMessage.guest_query_id,
          TELEGRAM_GUEST_ACK_HTML,
          { parseMode: "HTML" },
        );
        if (guestInlineMessageId) {
          deps.startGuestPlaceholder?.(guestInlineMessageId);
        }
        deps.recordRuntimeEvent?.(
          "guest",
          new Error("Guest ACK answered the guest query"),
          {
            phase: "guest-ack-sent",
            guestQueryId: guestMessage.guest_query_id,
            hasInlineMessageId: !!guestInlineMessageId,
          },
        );
      } catch (error) {
        deps.recordRuntimeEvent?.("guest", error, {
          phase: "guest-ack-failed",
          guestQueryId: guestMessage.guest_query_id,
        });
      }
      assertExecutionCurrent();
    }
    // Media messages carry the user's text as a caption.
    const text = guestMessage.text ?? guestMessage.caption ?? "";
    const gm = guestMessage as unknown as Record<string, unknown>;
    // Build telegram prefix with guest context
    const chatRaw = gm.chat as Record<string, unknown>;
    const chatType = chatRaw?.type as string;
    const fromRaw = gm.from as Record<string, unknown> | undefined;
    const replyMsg = gm.reply_to_message as Record<string, unknown> | undefined;
    const replyFromRaw = replyMsg?.from as Record<string, unknown> | undefined;
    const guestBotCallerUser = gm.guest_bot_caller_user as
      Record<string, unknown> | undefined;
    const guestBotCallerChat = gm.guest_bot_caller_chat as
      Record<string, unknown> | undefined;
    const ownerUserId = deps.configStore.getAllowedUserId();
    const replyPeer = formatTelegramPromptPeer(replyFromRaw);
    const guestPeer = resolveTelegramGuestPromptPeer({
      chatType,
      chat: chatRaw,
      from: fromRaw,
      replyFrom: replyFromRaw,
      guestBotCallerUser,
      guestBotCallerChat,
      ownerUserId,
    });
    const isAllowedGuestUser =
      ownerUserId !== undefined && guestMessage.from.id !== ownerUserId;
    const prefixParts = ["telegram"];
    if (guestPeer) {
      prefixParts.push(`guest:${guestPeer}`);
    } else if (chatType === "private") {
      deps.recordRuntimeEvent?.(
        "guest",
        new Error("Private Guest Mode remote peer could not be resolved"),
        {
          phase: "peer-attribution",
          chatId: typeof chatRaw?.id === "number" ? chatRaw.id : undefined,
          fromId: typeof fromRaw?.id === "number" ? fromRaw.id : undefined,
          hasReplyFrom: !!replyFromRaw,
          hasCallerUser: !!guestBotCallerUser,
          hasCallerChat: !!guestBotCallerChat,
        },
      );
    }
    if (isAllowedGuestUser) {
      const senderLabel = formatTelegramGroupPromptSender(
        fromRaw as { id?: number; username?: string; first_name?: string; last_name?: string } | undefined,
      );
      if (senderLabel) prefixParts.push(`from:${senderLabel}`);
      prefixParts.push("trust:allowed");
    }
    const telegramPrefix = `[${prefixParts.join("|")}]`;
    // Extract reply context
    const replyText = replyMsg
      ? ((replyMsg.text as string) || (replyMsg.caption as string) || "").trim()
      : "";
    // Download files, run inbound handlers
    const guestMsg = guestMessage as unknown as Media.TelegramMediaMessage;
    // Guest message IDs belong to the peer's chat; scope files to that peer so they cannot collide with bot-chat files.
    const guestScope = resolveTelegramGuestFileScope({
      chatType,
      chat: chatRaw,
      from: fromRaw,
      replyFrom: replyFromRaw,
      guestBotCallerUser,
      guestBotCallerChat,
      ownerUserId,
    });
    const downloadGuestFile: typeof deps.downloadFile = (
      fileId,
      fileName,
      source,
    ) =>
      deps.downloadFile(
        fileId,
        fileName,
        source ? { ...source, scope: guestScope } : source,
      );
    const replyFiles = guestMsg.reply_to_message
      ? await Media.downloadTelegramMessageFiles(
          [guestMsg.reply_to_message as Media.TelegramMediaMessage],
          { downloadFile: downloadGuestFile },
        )
      : [];
    assertExecutionCurrent();
    const processedReply =
      replyFiles.length > 0
        ? await deps.inboundHandlerRuntime.process(replyFiles, "", ctx, assertExecutionCurrent)
        : undefined;
    assertExecutionCurrent();
    const files = await Media.downloadTelegramMessageFiles([guestMsg], {
      downloadFile: downloadGuestFile,
    });
    assertExecutionCurrent();
    const processed = await deps.inboundHandlerRuntime.process(
      files,
      text,
      ctx,
      assertExecutionCurrent,
    );
    assertExecutionCurrent();
    const rawText = processed.rawText || text;
    let sourceContext = "";
    if (replyMsg) {
      const replyHeader = replyPeer ? `[reply|from:${replyPeer}]` : "[reply]";
      const replyBlock = replyText
        ? `${replyHeader} ${replyText}`
        : replyHeader;
      sourceContext = appendTelegramSourceAttachmentSection(
        replyBlock,
        replyPeer,
        processedReply?.promptFiles ?? replyFiles,
        processedReply?.handlerOutputs,
      );
    }
    const promptText = Turns.buildTelegramTurnPrompt({
      telegramPrefix,
      rawText,
      files,
      promptFiles: processed.promptFiles,
      handlerOutputs: processed.handlerOutputs,
      sourceContext,
      // Guest Mode allows exactly one reply within Telegram's limited response
      // window; the note travels with the turn text so the agent sees it at
      // execution time without a guest-specific system prompt variant.
      guestTurn: true,
      allowedUserTurn: isAllowedGuestUser,
    });
    const order = deps.bridgeRuntime.queue.allocateItemOrder();
    const content: Queue.TelegramPromptContent[] = [
      { type: "text", text: promptText },
    ];
    for (const file of processed.promptFiles) {
      if (file.isImage && file.mimeType) {
        try {
          const buffer = await readFile(file.path);
          assertExecutionCurrent();
          content.push({
            type: "image",
            data: Buffer.from(buffer).toString("base64"),
            mimeType: file.mimeType,
          });
        } catch {
          // skip unreadable files
        }
      }
    }
    const admissionReceipts = createAdmissionReceipts("prompt", [guestMessage]);
    const guestTurn: Queue.PendingTelegramTurn = {
      kind: "prompt",
      chatId: 0,
      replyToMessageId: 0,
      guestQueryId: guestMessage.guest_query_id,
      ...(guestInlineMessageId ? { guestInlineMessageId } : {}),
      sourceMessageIds: [],
      queueOrder: order,
      queueLane: "default",
      laneOrder: order,
      queuedAttachments: [],
      content,
      historyText: Turns.formatTelegramTurnStatusSummary(
        processed.rawText || text,
        processed.promptFiles,
        processed.handlerOutputs,
      ),
      statusSummary: Turns.truncateTelegramQueueSummary(
        processed.rawText || text,
      ),
      surface: "guest",
      trustRole: isAllowedGuestUser ? "allowed" : "owner",
      requesterUserId: guestMessage.from.id,
      ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
    };
    const items = deps.telegramQueueStore.getQueuedItems();
    Updates.assertTelegramUpdateExecutionCurrent(guestMessage);
    deps.telegramQueueStore.setQueuedItems(
      Queue.appendTelegramQueueItem(items, guestTurn),
    );
    reportQueueAdmission([guestMessage], admissionReceipts);
    deps.updateStatus(ctx);
    requestDispatchNextQueuedTelegramTurn(ctx);
  };

  return {
    handleAuthorizedTelegramGuestMessage,
  };
}

interface TelegramLiveRebindInputContinuationContext<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
> {
  readonly deps: TelegramInboundRouteRuntimeDeps<
    TMessage,
    TCallbackQuery,
    TContext,
    TModel
  >;
  readonly promptEnqueueController: Queue.TelegramPromptEnqueueController<TMessage, TContext>;
  readonly resolveTelegramThreadLabel: (
    message: { chat: { id: number; }; message_thread_id?: number; },
  ) => string | undefined;
  readonly requestDispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
}

function createTelegramLiveRebindInputContinuation<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
>(
  context: TelegramLiveRebindInputContinuationContext<TMessage, TCallbackQuery, TContext, TModel>,
) {
  const {
    deps,
    promptEnqueueController,
    resolveTelegramThreadLabel,
    requestDispatchNextQueuedTelegramTurn,
  } = context;
  const continueLiveRebindInput = async (
    originals: readonly TMessage[],
    ctx: TContext,
    selectedTarget: Queue.TelegramQueueTarget & { threadId: number },
    isCurrent: () => boolean,
    generated?: {
      prompt: string;
      assertRegistrationCurrent(): void;
      onQueued(turn: Queue.PendingTelegramTurn): void;
    },
  ): Promise<boolean> => {
    const messages = [...originals],
      target = { ...selectedTarget };
    const operatorUserId = deps.configStore.getAllowedUserId(),
      journalBindingKey = deps.getAdmissionJournalBinding?.();
    const scope = deps.getAdmissionScope?.(),
      generation = deps.getSessionGeneration?.();
    const sources = messages.map(Updates.inspectTelegramDeferredSource);
    const fences = messages.map(Updates.getTelegramUpdateExecutionFence);
    const ids = Updates.collectTelegramAdmissionSourceUpdateIds(messages);
    const current = () =>
      isCurrent() &&
      !!operatorUserId &&
      !!journalBindingKey &&
      !!scope &&
      generation !== undefined &&
      deps.isContextActive?.(ctx) === true &&
      deps.getSessionGeneration?.() === generation &&
      deps.configStore.getAllowedUserId() === operatorUserId &&
      deps.getAdmissionScope?.() === scope &&
      deps.getAdmissionJournalBinding?.() === journalBindingKey &&
      messages.length > 0 &&
      ids.length === messages.length &&
      Number.isSafeInteger(target.threadId) &&
      target.threadId > 0 &&
      messages.every(
        (message, index) =>
          message.chat.type === "private" &&
          message.chat.id === target.chatId &&
          message.from?.id === operatorUserId &&
          !message.from?.is_bot &&
          fences[index]?.isCurrent() === true &&
          Updates.getTelegramUpdateExecutionFence(message) === fences[index] &&
          sources[index]?.journalBindingKey === journalBindingKey &&
          !sources[index]?.completionSha256,
      );
    const assertCurrent = () => {
      generated?.assertRegistrationCurrent();
      if (
        !current() ||
        !messages.every((message, index) =>
          isDeepStrictEqual(
            Updates.inspectTelegramDeferredSource(message),
            sources[index],
          ),
        )
      )
        throw new Error("Live-rebind input admission authority changed.");
    };
    const references: Array<() => void> = [];
    let admitted = false;
    try {
      assertCurrent();
      for (const message of messages)
        references.push(Updates.acquireTelegramUpdateRouting(message));
      assertCurrent();
      const routed = messages.map((message) => {
        const sameTarget = message.message_thread_id === target.threadId;
        return Updates.carryTelegramUpdateExecutionFence(message, {
          ...message,
          message_thread_id: target.threadId,
          ...(sameTarget ? {} : { message_id: 0, reply_to_message: undefined }),
        } as TMessage);
      });
      const enqueue = async (values: TMessage[], turnCtx: TContext) => {
        assertCurrent();
        await promptEnqueueController.enqueue(
          values,
          turnCtx,
          (turn) => {
            assertCurrent();
            admitted = Updates.reportTelegramQueueAdmission(
              messages,
              turn.admissionReceipts ?? [],
            );
            if (!admitted)
              throw new Error(
                "Live-rebind original receipt admission was not confirmed.",
              );
          },
          { preserveQueued: true, assertCurrent },
        );
      };
      if (generated) {
        if (routed.length !== 1) return false;
        await Queue.enqueueTelegramPromptTurnRuntime(routed, {
          ...deps.telegramQueueStore,
          hasPendingDispatch: deps.bridgeRuntime.lifecycle.hasDispatchPending,
          getFoldQueuedPromptsIntoHistory:
            deps.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory,
          setFoldQueuedPromptsIntoHistory:
            deps.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory,
          preserveQueued: true,
          assertExecutionCurrent: assertCurrent,
          async prepareTurn(values) {
            // Only the captured producer text enters the normal turn builder; raw command media/handlers never run.
            const turn = await Turns.buildTelegramPromptTurnRuntime({
              messages: values,
              telegramPrefix: Turns.createTelegramTurnPrefix({
                thread: resolveTelegramThreadLabel(values[0]!),
              }),
              rawText: generated.prompt,
              files: [],
              queueOrder: deps.bridgeRuntime.queue.allocateItemOrder(),
              inferImageMimeType: Media.guessMediaType,
              timeLine: deps.resolveTimeLine?.(target.chatId),
              voiceReplyMode: getTelegramVoiceReplyMode(deps.configStore.get()),
              admissionScope: scope,
              admissionJournalBinding: journalBindingKey,
            });
            assertCurrent();
            if (
              turn.kind !== "prompt" ||
              turn.queueLane !== "default" ||
              turn.historyText !== generated.prompt ||
              !isDeepStrictEqual(turn.target, target) ||
              turn.admissionReceipts?.length !== 1 ||
              turn.admissionReceipts[0]?.queueKind !== "prompt" ||
              turn.admissionReceipts[0]?.journalBindingKey !==
                journalBindingKey ||
              !isDeepStrictEqual(
                turn.admissionReceipts[0]?.sourceUpdateIds,
                ids,
              )
            )
              throw new Error("Live-rebind generated payload/receipt changed.");
            return (history) => {
              if (history.length)
                throw new Error(
                  "Live-rebind generated admission cannot fold queued history.",
                );
              return turn;
            };
          },
          onQueued(turn) {
            assertCurrent();
            generated.onQueued(turn);
            admitted = Updates.reportTelegramQueueAdmission(
              messages,
              turn.admissionReceipts ?? [],
            );
            if (!admitted)
              throw new Error(
                "Live-rebind generated receipt report was not confirmed.",
              );
          },
          updateStatus: () => deps.updateStatus(ctx),
          dispatchNextQueuedTelegramTurn: () =>
            requestDispatchNextQueuedTelegramTurn(ctx),
        });
      } else await enqueue(routed, ctx);
      return admitted && current();
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "live-rebind-input-admission",
      });
      return false;
    } finally {
      for (const release of references) release();
    }
  };

  return {
    continueLiveRebindInput,
  };
}

export function createTelegramInboundRouteRuntime<
  TUpdate extends Updates.TelegramUpdateFlow & {
    message?: TMessage;
    edited_message?: TMessage;
    callback_query?: TCallbackQuery;
  },
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
  TModel extends Model.MenuModel,
>(
  deps: TelegramInboundRouteRuntimeDeps<
    TMessage,
    TCallbackQuery,
    TContext,
    TModel
  >,
): Updates.TelegramUpdateRuntimeController<TContext, TUpdate> & {
  expireRoutingInput: NonNullable<
    Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["expireRoutingInput"]
  >;
  shouldReviewHistoricalInput: NonNullable<
    Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["shouldReviewHistoricalInput"]
  >;
  shouldHoldPendingInput: NonNullable<
    Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["shouldHoldPendingInput"]
  >;
  forgetPreviousWorld(
    input: Updates.TelegramHeldSourcePreparation<TContext>,
    captureTransport?: (ctx: TContext) => (() => boolean) | undefined,
  ): Promise<{ forgotten: number; deleted: number }>;
  prepareHeldQueueReceipt: NonNullable<
    Updates.TelegramUpdateWorkerRuntimeDeps<TContext>["beforeQueueReceiptPublished"]
  >;
  onTemporaryInputCompleted(
    updateIds: readonly number[],
    ctx: TContext,
    journalBindingKey?: string,
  ): void;
  waitForRestoreSettlement(): Promise<void>;
  /** Commands-owned registry port for dormant scoped recipient assembly, not ordinary update replay. */
  prepareHeldCommand: ReturnType<
    typeof Commands.createTelegramCommandHandlerTargetRuntime<
      TMessage,
      TContext
    >
  >["prepareHeldCommand"];
  canPrepareHeldCommand: ReturnType<
    typeof Commands.createTelegramCommandHandlerTargetRuntime<
      TMessage,
      TContext
    >
  >["canPrepareHeldCommand"];
  /** Agent-settled hint: wakes waiting leader cleanup retries early; every readiness gate is still sampled fresh. */
  onSessionSettled(ctx: TContext): void;
  /** Lifetime-fenced hint from drained publication/activity/delivery/API owners; never a cleanup grant. */
  onDeliverySettled(ctx: TContext): void;
  /** Fresh body-free recipient observation only; never reconstructs an attempt or grants cleanup. */
  observeLiveRebindLeaderWork(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ): Promise<Bus.TelegramBusLiveRebindWorkObservation | undefined>;
  /** Fresh non-destructive candidate only; no retained idle, cleanup action or deletion grant. */
  prepareLiveRebindLeaderCleanup(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ): Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
  /** Requires the authenticated peer's exact retained released carrier; never recreates save/apply/release. */
  prepareLiveRebindFollowerCleanup(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ): Promise<ThreadReconciler.TelegramLiveRebindCleanupPreparation | undefined>;
  /**
   * One cleanup attempt under fresh admission: a fresh clear sample, then the durable issue marker, one unretried
   * deletion and the terminal record. `not-ready` leaves the released row unissued; `undefined` is lost authority.
   */
  issueLiveRebindLeaderCleanup(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ): Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
  issueLiveRebindFollowerCleanup(
    intent: Threads.TelegramWorkspaceLiveRebindIntent,
    ctx: TContext,
  ): Promise<ThreadLiveRebind.TelegramLiveRebindCleanupIssue | undefined>;
  /** Coordinator-only prompt admission; caller retains Workspace/canonical and exact recipient authority. */
  continueLiveRebindPrompt(
    messages: readonly TMessage[],
    ctx: TContext,
    target: Queue.TelegramQueueTarget & { threadId: number },
    isCurrent: () => boolean,
  ): Promise<boolean>;
} {
  const {
    handleCancellationReview,
    handleUnboundRerouteCancelCallback,
    withPendingRerouteSelection,
    executeUnboundRerouteRestoreMenuCallback,
    handleUnboundRerouteCallback,
    implicitThreadCreations,
    captureTemporaryThreadAuthority,
    getKnownTelegramAllTabCommand,
    sendAllTabTemporaryInputChooser,
    routeAllTabAlbum,
    reviewMessage,
    isReviewText,
    needsHistoricalReview,
    sendUnboundRerouteChooser,
    expireRoutingInput,
    shouldReviewHistoricalInput,
    shouldHoldPendingInput,
    forgetPreviousWorld,
    retireCompletedTemporaryThread,
    onSessionSettled,
    onDeliverySettled,
    observeLiveRebindLeaderWork,
    prepareLiveRebindLeaderCleanup,
    prepareLiveRebindFollowerCleanup,
    issueLiveRebindLeaderCleanup,
    issueLiveRebindFollowerCleanup,
    restoreSettlementTasks,
  } = ThreadReroute.createTelegramThreadRerouteRuntime<TContext, TMessage, TCallbackQuery>(deps, {
    get commandHandler() { return commandHandler; },
    continueLiveRebindInput: (...args) => continueLiveRebindInput(...args),
    promptEnqueue: (messages, ctx) => promptEnqueue(messages, ctx),
    getPromptTemplateCommands: () => getPromptTemplateCommands(),
    expandPromptTemplateCommand: (name, args) => expandPromptTemplateCommand(name, args),
    reservedCommandNames: () => reservedCommandNames(),
    dispatchCommandOrPrompt: (messages, ctx) => dispatchCommandOrPrompt(messages, ctx),
    reportHeldRoutingInput: (ctx, input) => {
      const count = input.updateIds.length;
      deps.notifyRoutingHold?.(
        ctx,
        `Telegram input held: ${count === 1 ? "1 message" : `${count} messages`}${input.forwarded ? " (forwarded)" : ""}. Routing Thread creation is unconfirmed. The original remains pending; check /telegram-status before resending.`,
      );
    },
  });
  const requestDispatchNextQueuedTelegramTurn = (ctx: TContext): void => {
    deps.dispatchNextQueuedTelegramTurn(ctx);
    if (
      deps.requestDeferredDispatchNextQueuedTelegramTurn &&
      deps.hasDeferredDispatchContext?.() !== false
    ) {
      deps.requestDeferredDispatchNextQueuedTelegramTurn(
        deps.dispatchNextQueuedTelegramTurn,
      );
    }
  };
  const resolveTelegramThreadLabel = (message: {
    chat: { id: number };
    message_thread_id?: number;
  }): string | undefined => {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    if (!threadId) return undefined;
    const localLabel =
      deps.getDisplayTitle?.({ chatId, threadId }) ??
      deps.getLocalThreadLabelForTarget?.({ chatId, threadId });
    if (localLabel) return localLabel;
    if (!deps.threadStore) return undefined;
    const records = deps.threadStore.list();
    const currentInstanceId = deps.getCurrentInstanceId?.();
    for (const record of records) {
      if (
        record.target.chatId !== chatId ||
        record.target.threadId !== threadId
      ) {
        continue;
      }
      if (
        currentInstanceId &&
        record.instanceId &&
        record.instanceId !== currentInstanceId
      ) {
        continue;
      }
      return record.threadName &&
        ThreadNaming.isTelegramTopicThreadNameValidForSlot(
          record.threadName,
          record.slot,
        )
        ? record.threadName
        : ThreadNaming.getTelegramRestoredThreadName(record, record.slot ?? "");
    }
    return undefined;
  };
  const createAdmissionReceipts = (
    queueKind: Queue.TelegramQueueItemKind,
    sources: readonly unknown[],
  ): Queue.TelegramQueueAdmissionReceipt[] => {
    const sourceUpdateIds =
      Updates.collectTelegramAdmissionSourceUpdateIds(sources);
    if (sourceUpdateIds.length === 0) return [];
    const receipt = Queue.createTelegramQueueAdmissionReceipt({
      queueKind,
      scope: deps.getAdmissionScope?.() ?? "",
      sourceUpdateIds,
    });
    const journalBindingKey = deps.getAdmissionJournalBinding?.();
    return receipt
      ? [
          {
            ...receipt,
            ...(journalBindingKey ? { journalBindingKey } : {}),
          },
        ]
      : [];
  };
  const reportQueueAdmission = (
    sources: readonly unknown[],
    receipts: readonly Queue.TelegramQueueAdmissionReceipt[],
  ): void => {
    Updates.reportTelegramQueueAdmission(sources, receipts);
  };
  const threadNameDialog = ThreadNaming.createTelegramThreadNameDialogRuntime();
  const getThreadNameDialogScope = () =>
    deps.getCurrentInstanceId?.() ?? "local";
  const {
    callbackHandler,
  } = createTelegramRouteCallbackHandler<TMessage, TCallbackQuery, TContext, TModel>({
    deps,
    createAdmissionReceipts,
    reportQueueAdmission,
    requestDispatchNextQueuedTelegramTurn,
    handleCancellationReview,
    handleUnboundRerouteCancelCallback,
    withPendingRerouteSelection,
    executeUnboundRerouteRestoreMenuCallback,
    handleUnboundRerouteCallback,
    resolveTelegramThreadLabel,
    threadNameDialog,
    getThreadNameDialogScope,
  });
  type ObservedTerminalFileDownloadError =
    | TelegramApi.TelegramInboundFileSizeLimitError
    | TelegramApi.TelegramCloudFileTooBigError
    | TelegramApi.TelegramFileContentHttpError
    | TelegramApi.TelegramFileIdInvalidError;
  const isObservedTerminalFileDownloadError = (
    error: unknown,
  ): error is ObservedTerminalFileDownloadError =>
    error instanceof TelegramApi.TelegramInboundFileSizeLimitError ||
    error instanceof TelegramApi.TelegramCloudFileTooBigError ||
    error instanceof TelegramApi.TelegramFileContentHttpError ||
    error instanceof TelegramApi.TelegramFileIdInvalidError;
  const observedTerminalFileDownloads = new WeakMap<
    ObservedTerminalFileDownloadError,
    { fileId: string; source?: Media.TelegramAttachmentSource }
  >();
  const downloadPromptTurnFile: typeof deps.downloadFile = async (
    fileId,
    fileName,
    source,
  ) => {
    try {
      return await deps.downloadFile(fileId, fileName, source);
    } catch (error) {
      if (isObservedTerminalFileDownloadError(error)) {
        observedTerminalFileDownloads.set(error, { fileId, source });
      }
      throw error;
    }
  };
  const TELEGRAM_OVERSIZE_FILE_NOTICE = Commands.formatTelegramInformationHeading(
    "⚠️",
    "File is too large to download.",
  );
  const TELEGRAM_INVALID_FILE_ID_NOTICE =
    Commands.formatTelegramInformationHeading(
      "❌",
      "File reference is invalid.",
    );
  type TerminalFileNoticeCandidate = {
    message: TMessage;
    messageId: number;
    target: { chatId: number; threadId?: number };
    fileId: string;
    fileKind: Media.TelegramFileInfo["kind"];
    leaderEpoch: number | string;
    execution: Updates.TelegramUpdateExecutionFence | undefined;
  };
  const captureTerminalFileNoticeCandidate = (
    messages: readonly TMessage[],
  ): TerminalFileNoticeCandidate | undefined => {
    if (messages.length !== 1) return undefined;
    const message = messages[0]!;
    const messageId = message.message_id;
    const chat = message.chat;
    if (
      !chat ||
      chat.type !== "private" ||
      !Number.isSafeInteger(chat.id) ||
      chat.id <= 0 ||
      typeof messageId !== "number" ||
      !Number.isSafeInteger(messageId) ||
      messageId <= 0
    )
      return undefined;
    if (
      Reflect.has(message, "business_connection_id") ||
      Reflect.has(message, "guest_query_id") ||
      Reflect.has(message, "ephemeral_message_id") ||
      Reflect.has(message, "direct_messages_topic") ||
      Reflect.has(message, "direct_messages_topic_id") ||
      message.media_group_id !== undefined
    )
      return undefined;
    if (
      message.reply_to_message &&
      Media.collectTelegramFileInfos([
        message.reply_to_message as Media.TelegramMediaMessage,
      ]).length > 0
    )
      return undefined;
    const files = Media.collectTelegramFileInfos([message]);
    const file = files[0];
    if (files.length !== 1 || !file) return undefined;
    const target = Updates.getTelegramMessageTarget(message);
    if (
      !target ||
      target.chatId !== chat.id ||
      target.threadId !== message.message_thread_id ||
      (target.threadId !== undefined &&
        (!Number.isSafeInteger(target.threadId) || target.threadId <= 0))
    )
      return undefined;
    const leaderEpoch = deps.getCurrentLeaderEpoch?.();
    if (leaderEpoch === undefined) return undefined;
    if (
      deps.threadStore &&
      typeof message.message_thread_id !== "number" &&
      deps.threadStore.getBotState().threadMode !== "disabled"
    )
      return undefined;
    const execution = Updates.getTelegramUpdateExecutionFence(message);
    if (execution && !execution.isCurrent()) return undefined;
    return {
      message,
      messageId,
      target,
      fileId: file.file_id,
      fileKind: file.kind,
      leaderEpoch,
      execution,
    };
  };
  const matchesDownloadFailure = (candidate: TerminalFileNoticeCandidate, error: unknown): boolean => {
    if (error instanceof TelegramApi.TelegramFileContentHttpError &&
        !([404, 408, 410, 413].includes(error.status) || (error.status >= 500 && error.status < 600))) return false;
    const observed = isObservedTerminalFileDownloadError(error)
      ? observedTerminalFileDownloads.get(error)
      : undefined;
    if (
      !observed ||
      observed.fileId !== candidate.fileId ||
      !observed.source ||
      observed.source.messageId !== candidate.messageId ||
      observed.source.kind !== candidate.fileKind ||
      observed.source.scope !== undefined ||
      (observed.source.chat &&
        (observed.source.chat.id !== candidate.target.chatId ||
          observed.source.chat.type !== "private"))
    )
      return false;
    return true;
  };
  const notifyDirectPrivateSingleFileTerminalFailure = async (
    candidate: TerminalFileNoticeCandidate,
    error: unknown,
  ): Promise<boolean> => {
    if (!matchesDownloadFailure(candidate, error)) return false;
    if (error instanceof TelegramApi.TelegramFileContentHttpError) {
      if (!candidate.execution?.isCurrent() || candidate.leaderEpoch !== deps.getCurrentLeaderEpoch?.()) return false;
      if ((candidate.execution.priorFileFailureAttempts ?? 0) < 2) {
        Updates.observeTelegramFileFailure(error, candidate.execution);
        return false;
      }
    }
    const recordNoticeFailure = (phase: string, failure: unknown): void => {
      deps.recordRuntimeEvent?.("routing", failure, {
        phase,
        chatId: candidate.target.chatId,
        ...(candidate.target.threadId !== undefined
          ? { threadId: candidate.target.threadId }
          : {}),
        replyToMessageId: candidate.messageId,
      });
    };
    const isInvalidFileId = error instanceof TelegramApi.TelegramFileIdInvalidError;
    const exhausted = error instanceof TelegramApi.TelegramFileContentHttpError;
    const noticeText = exhausted ? Commands.formatTelegramInformationHeading("⚠️", "Attachment unavailable after repeated download attempts.") : isInvalidFileId
      ? TELEGRAM_INVALID_FILE_ID_NOTICE
      : TELEGRAM_OVERSIZE_FILE_NOTICE;
    const noticePhase = exhausted ? "inbound-download-unavailable-notice" : isInvalidFileId
      ? "inbound-invalid-file-id-notice"
      : "inbound-oversize-notice";
    const noticeLabel = exhausted ? "attachment unavailable notice" : isInvalidFileId ? "invalid file_id notice" : "oversize notice";
    const assertAuthority = (): void => {
      if (deps.getCurrentLeaderEpoch?.() !== candidate.leaderEpoch)
        throw new Error(
          `Telegram ${noticeLabel} lost direct transport authority.`,
        );
      if (candidate.execution) {
        if (!candidate.execution.isCurrent())
          throw new Error(
            `Telegram ${noticeLabel} lost source execution authority.`,
          );
      } else {
        Updates.assertTelegramUpdateExecutionCurrent(candidate.message);
      }
      if (
        candidate.message.message_id !== candidate.messageId ||
        candidate.message.chat?.type !== "private" ||
        candidate.message.chat?.id !== candidate.target.chatId ||
        candidate.message.message_thread_id !== candidate.target.threadId ||
        !isDeepStrictEqual(
          Updates.getTelegramMessageTarget(candidate.message),
          candidate.target,
        )
      )
        throw new Error(`Telegram ${noticeLabel} lost its exact source target.`);
    };
    let noticeMessageId: number | undefined;
    try {
      assertAuthority();
      noticeMessageId = await deps.sendTextReply(
        candidate.target.chatId,
        candidate.messageId,
        noticeText,
        TelegramApi.withTelegramInternalDirectOversizeNoticeIntent({
          parseMode: "HTML" as const,
          target: candidate.target,
          assertAuthority,
        }),
      );
      assertAuthority();
    } catch (noticeError) {
      recordNoticeFailure(noticePhase, noticeError);
      // The notice is secondary to the primary terminal failure: its stale-target
      // rejection must not terminal-settle the admitted source or invalidate the
      // Thread binding. Recheck authority, then keep the primary typed failure.
      const isStaleNotice =
        TelegramApi.getTelegramApiErrorRequestTarget(noticeError) !== undefined &&
        Threads.isTelegramTopicTargetStaleError(noticeError);
      assertAuthority();
      throw isStaleNotice ? error : noticeError;
    }
    if (
      typeof noticeMessageId !== "number" ||
      !Number.isSafeInteger(noticeMessageId) ||
      noticeMessageId <= 0
    ) {
      const ackError = new Error(
        `Telegram inbound ${noticeLabel} did not return a positive safe message id.`,
      );
      recordNoticeFailure(`${noticePhase}-ack`, ackError);
      throw ackError;
    }
    return true;
  };
  const preparePromptTurn = Turns.createTelegramPromptTurnRuntimePreparer<
    TMessage,
    TContext
  >({
    allocateQueueOrder: deps.bridgeRuntime.queue.allocateItemOrder,
    downloadFile: downloadPromptTurnFile,
    captureUnavailableCaption(messages) {
      const caption = messages[0]?.caption;
      if (!caption?.trim() || (Updates.getTelegramUpdateExecutionFence(messages[0])?.priorFileFailureAttempts ?? 0) < 2)
        return undefined;
      const candidate = captureTerminalFileNoticeCandidate(messages);
      if (!candidate) return undefined;
      return error => {
        if (!(error instanceof TelegramApi.TelegramFileContentHttpError) || !matchesDownloadFailure(candidate, error)) return undefined;
        if (!candidate.execution?.isCurrent() || candidate.leaderEpoch !== deps.getCurrentLeaderEpoch?.() ||
            candidate.message.caption !== caption || candidate.message.message_id !== candidate.messageId ||
            !isDeepStrictEqual(Updates.getTelegramMessageTarget(candidate.message), candidate.target)) throw error;
        return `${caption}\n\n[Attachment unavailable after repeated download attempts.]`;
      };
    },
    processAttachments: deps.inboundHandlerRuntime.process,
    resolveTimeLine: deps.resolveTimeLine,
    getAllowedUserId: deps.configStore.getAllowedUserId,
    getAdmissionScope: deps.getAdmissionScope,
    getAdmissionJournalBinding: deps.getAdmissionJournalBinding,
    assertExecutionCurrent(message) {
      Updates.assertTelegramUpdateExecutionCurrent(message);
    },

    // Voice policy resolves missing, invalid, and legacy manual config to hidden.
    getVoiceReplyMode: () => getTelegramVoiceReplyMode(deps.configStore.get()),
    getTelegramThreadLabel: resolveTelegramThreadLabel,
  });
  const enqueueContinueTurn = async (
    message: TMessage,
    ctx: TContext,
    admission?: {
      assertCurrent: () => void;
      report: (turn: Queue.PendingTelegramTurn) => void;
    },
  ): Promise<void> => {
    admission?.assertCurrent();
    Updates.assertTelegramUpdateExecutionCurrent(message);
    if (!admission)
      deps.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory(false);
    const continueMessage = Updates.carryTelegramUpdateExecutionFence(message, {
      ...message,
      text: "continue",
      caption: undefined,
    } as TMessage);
    const buildTurn = await preparePromptTurn([continueMessage], ctx);
    admission?.assertCurrent();
    const turn = buildTurn([]);
    const continueTurn = {
      ...turn,
      queueLane: "control" as const,
      laneOrder: deps.bridgeRuntime.queue.allocateControlOrder(),
      statusSummary: "continue",
    };
    admission?.assertCurrent();
    Updates.assertTelegramUpdateExecutionCurrent(message);
    deps.queueMutationRuntime.append(continueTurn, ctx);
    if (admission) admission.report(continueTurn);
    else
      reportQueueAdmission(
        [continueMessage],
        continueTurn.admissionReceipts ?? [],
      );
    requestDispatchNextQueuedTelegramTurn(ctx);
  };
  const reservedCommandNames = () =>
    new Set(Commands.getTelegramReservedCommandNames());
  const getPromptTemplateCommands = () =>
    PromptTemplates.getTelegramPromptTemplateCommands(
      deps.getCommands(),
      reservedCommandNames(),
    );
  const expandPromptTemplateCommand = (name: string, args: string) =>
    PromptTemplates.expandTelegramPromptTemplateCommand(
      name,
      args,
      getPromptTemplateCommands(),
    );
  const recreatedStartRecipients = new WeakMap<TMessage, () => boolean>();
  const commandHandler = Commands.createTelegramCommandHandlerTargetRuntime<
    TMessage,
    TContext
  >({
    assertExecutionCurrent(message) {
      Updates.assertTelegramUpdateExecutionCurrent(message);
      if (recreatedStartRecipients.get(message)?.() === false)
        throw new Error("Recreated Telegram /start recipient changed.");
    },
    hasAbortHandler: deps.bridgeRuntime.abort.hasHandler,
    clearPendingModelSwitch: deps.modelSwitchController.clearPendingSwitch,
    hasQueuedTelegramItems: deps.telegramQueueStore.hasQueuedItems,
    clearQueuedTelegramItems: deps.queueMutationRuntime.clear,
    setFoldQueuedPromptsIntoHistory:
      deps.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory,
    abortCurrentTurn: deps.bridgeRuntime.abort.abortTurn,
    isIdle: deps.isIdle,
    hasPendingMessages: deps.hasPendingMessages,
    hasActiveTelegramTurn: deps.activeTurnRuntime.has,
    hasDispatchPending: deps.bridgeRuntime.lifecycle.hasDispatchPending,
    isCompactionInProgress: deps.bridgeRuntime.lifecycle.isCompactionInProgress,
    setCompactionInProgress:
      deps.bridgeRuntime.lifecycle.setCompactionInProgress,
    updateStatus: deps.updateStatus,
    isContextActive: deps.isContextActive,
    beginCommandEffectWork: deps.beginCommandEffectWork,
    dispatchNextQueuedTelegramTurn: deps.dispatchNextQueuedTelegramTurn,
    requestNextDispatchAnnouncement: deps.requestNextDispatchAnnouncement,
    cancelNextTransitionAnnouncements: () => {
      deps.activeTurnRuntime.clearNextAbortAnnouncement();
      deps.cancelNextDispatchAnnouncement?.();
    },
    requestDeferredDispatchNextQueuedTelegramTurn:
      deps.requestDeferredDispatchNextQueuedTelegramTurn,
    startTypingLoop: deps.startTypingLoop,
    stopTypingLoop: deps.stopTypingLoop,
    enqueueContinueTurn,
    heldTurn: {
      templates: {
        getCommands: getPromptTemplateCommands,
        expand: expandPromptTemplateCommand,
      },
      async enqueue(message, ctx, kind, admission) {
        admission.assertCurrent();
        if (kind === "continue")
          await enqueueContinueTurn(message, ctx, {
            assertCurrent: admission.assertCurrent,
            report: (turn) => admission.report(turn.admissionReceipts ?? []),
          });
        else
          await promptEnqueueController.enqueue(
            [message],
            ctx,
            (turn) => admission.report(turn.admissionReceipts ?? []),
            { preserveQueued: true, assertCurrent: admission.assertCurrent },
          );
      },
    },
    compact: deps.compact,
    requestNewSession: deps.requestNewSession,
    allocateItemOrder: deps.bridgeRuntime.queue.allocateItemOrder,
    allocateControlOrder: deps.bridgeRuntime.queue.allocateControlOrder,
    appendControlItem: deps.queueMutationRuntime.append,
    getAdmissionScope: deps.getAdmissionScope,
    getAdmissionJournalBinding: deps.getAdmissionJournalBinding,
    getReplyTarget: deps.getCommandReplyTarget,
    onControlQueued: (message, receipt) =>
      reportQueueAdmission([message], [receipt]),
    showStatus: deps.menuActions.sendStatusMessage,
    openModelMenu: deps.menuActions.openModelMenu,
    openThinkingMenu: (message, ctx, options) => {
      const target = Commands.getTelegramCommandMessageTarget(message);
      return deps.menuActions.openThinkingMenu(
        target.chatId,
        target.replyToMessageId,
        ctx,
        target.threadId,
        options,
      );
    },
    openQueueMenu: (message, ctx, options) => {
      const target = Commands.getTelegramCommandMessageTarget(message);
      return deps.openQueueMenu(
        target.chatId,
        target.replyToMessageId,
        ctx,
        target.threadId,
        options,
      );
    },
    openSettingsMenu: deps.openSettingsMenu,
    accessControls: deps.accessControls,
    getBotUsername: () => deps.configStore.get().botUsername,
    getAllowedUserId: deps.configStore.getAllowedUserId,
    persistAllowedUserId: deps.configStore.persistAllowedUserId,
    setMyCommands: deps.setMyCommands,
    validateThreadName: deps.validateThreadName,
    renameCurrentThread: deps.renameCurrentThread,
    resetCurrentThreadName: deps.resetCurrentThreadName,
    openThreadNameDialog: async (message, ctx, admission) => {
      const assertSemanticCurrent = admission?.assertSemanticCurrent;
      const assertSelectedRecipient = admission?.assertRecipientCurrent;
      assertSemanticCurrent?.();
      const address = Updates.getTelegramMessageTarget(message);
      const target = address && { ...address };
      const {
        sendInteractiveMessage,
        getCurrentInstanceId,
        getSessionGeneration,
        isContextActive,
        getCurrentLeaderEpoch,
        getAdmissionScope,
        getAdmissionJournalBinding,
        captureThreadNameRecipientAuthority,
      } = deps;
      const configStore = deps.configStore,
        threadStore = deps.threadStore;
      const getAllowedUserId = configStore.getAllowedUserId;
      if (!sendInteractiveMessage || !target) {
        if (admission) return;
        await deps.sendTextReply(
          message.chat.id,
          message.message_id,
          Commands.formatTelegramInformationHeading(
            "🏷️",
            "Usage: /name Navigator",
          ),
          { parseMode: "HTML", target },
        );
        return;
      }
      const assertRecipient = captureThreadNameRecipientAuthority?.(
        { ...target },
        ctx,
      );
      if (admission && !assertRecipient) return;
      const scope = getCurrentInstanceId?.() ?? "local",
        generation = getSessionGeneration?.();
      const operator = getAllowedUserId(),
        epoch = getCurrentLeaderEpoch?.();
      const admissionScope = getAdmissionScope?.(),
        journalBinding = getAdmissionJournalBinding?.();
      const portsCurrent = () =>
        deps.sendInteractiveMessage === sendInteractiveMessage &&
        deps.configStore === configStore &&
        configStore.getAllowedUserId === getAllowedUserId &&
        deps.threadStore === threadStore &&
        deps.getCurrentInstanceId === getCurrentInstanceId &&
        deps.getSessionGeneration === getSessionGeneration &&
        deps.isContextActive === isContextActive &&
        deps.getCurrentLeaderEpoch === getCurrentLeaderEpoch &&
        deps.getAdmissionScope === getAdmissionScope &&
        deps.getAdmissionJournalBinding === getAdmissionJournalBinding &&
        deps.captureThreadNameRecipientAuthority ===
          captureThreadNameRecipientAuthority;
      const isCurrent = () => {
        assertSelectedRecipient?.();
        assertRecipient?.();
        const current =
          portsCurrent() &&
          (!isContextActive || isContextActive(ctx) === true) &&
          getAllowedUserId() === operator &&
          getCurrentLeaderEpoch?.() === epoch &&
          getAdmissionScope?.() === admissionScope &&
          getAdmissionJournalBinding?.() === journalBinding &&
          (getCurrentInstanceId?.() ?? "local") === scope &&
          getSessionGeneration?.() === generation;
        assertRecipient?.();
        assertSelectedRecipient?.();
        return current && portsCurrent();
      };
      // This delivery guard outlives input settlement; it never borrows the expiring dialog handle.
      const assertAuthority = assertRecipient
        ? () => {
            if (!isCurrent())
              throw new Error(
                "Telegram Thread name dialog lost recipient authority.",
              );
          }
        : undefined;
      // Reserve the exact existing owner entry before delivery; late results cannot replace a successor.
      const lifetime = threadNameDialog.prepare({
        scope,
        target,
        isCurrent,
        assertAuthority,
      });
      if (!lifetime) return;
      let published = false;
      try {
        const hasManualName =
          threadStore
            ?.listWorkspaceBindings()
            .some(
              (binding) =>
                binding.target.chatId === target.chatId &&
                binding.target.threadId === target.threadId &&
                typeof binding.manualThreadName === "string",
            ) ?? false;
        const instructions = hasManualName
          ? "<b>🏷️ Send a new Thread name using printable ASCII, or reset to automatic.</b>"
          : "<b>🏷️ Send a Thread name using printable ASCII.</b>";
        const buttons = hasManualName
          ? [
              {
                text: "↩️ Reset to automatic",
                callback_data: "thread-name:reset",
              },
              { text: "❌ Cancel", callback_data: "thread-name:cancel" },
            ]
          : [{ text: "❌ Cancel", callback_data: "thread-name:cancel" }];
        assertSemanticCurrent?.();
        if (!lifetime.isCurrent()) return;
        const dialogMessageId = await sendInteractiveMessage(
          target.chatId,
          instructions,
          "html",
          { inline_keyboard: buttons.map((button) => [button]) },
          {
            target: { ...target },
            ...(assertAuthority ? { assertAuthority } : {}),
          },
        );
        assertAuthority?.();
        assertSemanticCurrent?.();
        if (typeof dialogMessageId === "number")
          published = !!lifetime.publish(
            dialogMessageId,
            assertSemanticCurrent,
          );
        if (published)
          return {
            assertPublished() {
              if (!lifetime.isCurrent())
                throw new Error(
                  "Telegram Thread name dialog publication is no longer current.",
                );
            },
          };
      } finally {
        if (!published) lifetime.finish();
      }
    },
    getPromptTemplateCommands,
    sendTextReply: deps.sendTextReply,
    markActiveTurnNextAbortAnnouncement:
      deps.activeTurnRuntime.markNextAbortAnnouncement,
    getActiveTurnReply: () => {
      const activeTurn = deps.activeTurnRuntime.get();
      if (!activeTurn) return undefined;
      return async (text, options) => {
        await deps.sendTextReply(
          activeTurn.chatId,
          activeTurn.replyToMessageId,
          text,
          { target: activeTurn.target, parseMode: options?.parseMode },
        );
      };
    },
    sendInteractiveMessage: deps.sendInteractiveMessage,
    confirmations: deps.confirmations,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  const promptEnqueueController = Queue.createTelegramPromptEnqueueController<
    TMessage,
    TContext
  >({
    ...deps.telegramQueueStore,
    hasPendingDispatch: deps.bridgeRuntime.lifecycle.hasDispatchPending,
    getFoldQueuedPromptsIntoHistory:
      deps.bridgeRuntime.lifecycle.shouldFoldQueuedPromptsIntoHistory,
    setFoldQueuedPromptsIntoHistory:
      deps.bridgeRuntime.lifecycle.setFoldQueuedPromptsIntoHistory,
    prepareTurn: async (messages, turnCtx) => {
      const buildTurn = await preparePromptTurn(messages, turnCtx);
      return (historyTurns) => {
        const turn = buildTurn(historyTurns);
        return turn.replyToMessageId > 0
          ? turn
          : { ...turn, replyToMessageId: 0 };
      };
    },
    updateStatus: deps.updateStatus,
    dispatchNextQueuedTelegramTurn: requestDispatchNextQueuedTelegramTurn,
    assertExecutionCurrent: (messages) =>
      Updates.assertTelegramUpdateExecutionCurrent(messages[0]),
  });
  const promptEnqueue = async (
    messages: TMessage[],
    ctx: TContext,
  ): Promise<Queue.PendingTelegramTurn> => {
    return promptEnqueueController.enqueue(messages, ctx, (turn) => {
      reportQueueAdmission(messages, turn.admissionReceipts ?? []);
    });
  };
  const continueLiveRebindPrompt = (
    originals: readonly TMessage[],
    ctx: TContext,
    selectedTarget: Queue.TelegramQueueTarget & { threadId: number },
    isCurrent: () => boolean,
  ): Promise<boolean> =>
    continueLiveRebindInput(originals, ctx, selectedTarget, isCurrent);
  const {
    continueLiveRebindInput,
  } = createTelegramLiveRebindInputContinuation<TMessage, TCallbackQuery, TContext, TModel>({
    deps,
    promptEnqueueController,
    resolveTelegramThreadLabel,
    requestDispatchNextQueuedTelegramTurn,
  });
  const dispatchCommandOrPrompt =
    Commands.createTelegramCommandOrPromptDispatcher<TMessage, TContext>({
      extractRawText: Commands.getTelegramOperatorCommandText,
      assertExecutionCurrent(message) {
        Updates.assertTelegramUpdateExecutionCurrent(message);
      },
      shouldIgnoreMessages: (messages) =>
        !Media.hasTelegramMessagesPromptContent(messages),
      consumeThreadNameInput: async (messages) => {
        const message = messages[0];
        if (!message || messages.length !== 1 || Media.isTelegramForwardedMessage(message)) return false;
        const address = Updates.getTelegramMessageTarget(message);
        if (!address) return false;
        const target = { ...address },
          replyToMessageId = message.message_id;
        const candidate = threadNameDialog.inspect(target);
        if (!candidate || candidate.scope !== getThreadNameDialogScope())
          return false;
        const {
          validateThreadName,
          renameCurrentThread,
          resetCurrentThreadName,
          sendTextReply,
        } = deps;
        const lifetime = threadNameDialog.capture(candidate);
        if (!lifetime) return false;
        const portsCurrent = () =>
          deps.validateThreadName === validateThreadName &&
          deps.renameCurrentThread === renameCurrentThread &&
          deps.resetCurrentThreadName === resetCurrentThreadName &&
          deps.sendTextReply === sendTextReply;
        const isCurrent = () =>
          portsCurrent() && lifetime.isCurrent() && portsCurrent();
        const assertRecipient = lifetime.assertAuthority;
        const assertInputAuthority = assertRecipient
          ? () => {
              if (!isCurrent())
                throw new Error(
                  "Telegram Thread name input lost owner authority.",
                );
            }
          : undefined;
        const ownerOptions: [] | [{ assertAuthority: () => void }] =
          assertInputAuthority
            ? [{ assertAuthority: assertInputAuthority }]
            : [];
        // Result effects may outlive input settlement, but never recipient or captured-port loss.
        const assertResultAuthority = assertRecipient
          ? () => {
              assertRecipient();
              if (!portsCurrent())
                throw new Error(
                  "Telegram Thread name result lost port authority.",
                );
              assertRecipient();
            }
          : undefined;
        const replyOptions = () => ({
          parseMode: "HTML" as const,
          target: { ...target },
          ...(assertResultAuthority
            ? { assertAuthority: assertResultAuthority }
            : {}),
        });
        const name = Media.extractFirstTelegramMessageText(messages).trim();
        if (Commands.parseTelegramCommand(name)) return false;
        if (!isCurrent()) {
          lifetime.finish();
          return true;
        }
        const reset = /^[A-Z]$/.test(name) && !!resetCurrentThreadName;
        if (!reset) {
          const validationError = validateThreadName?.(name);
          if (!isCurrent()) {
            lifetime.finish();
            return true;
          }
          if (!name || validationError) {
            await sendTextReply(
              target.chatId,
              replyToMessageId,
              validationError
                ? Commands.formatTelegramInvalidInstanceName(validationError)
                : Commands.formatTelegramInformationHeading(
                    "⚠️",
                    "Send 1–96 printable ASCII characters.",
                  ),
              replyOptions(),
            );
            return true;
          }
        }
        let reopen = false;
        try {
          if (!isCurrent()) return true;
          const consumed = lifetime.consumeName(name);
          if (consumed.kind !== "name" || !isCurrent()) return true;
          const result = reset
            ? await resetCurrentThreadName!({ ...target }, ...ownerOptions)
            : await renameCurrentThread?.(
                { ...target },
                consumed.name,
                ...ownerOptions,
              );
          if (!isCurrent()) return true;
          reopen = !result?.ok;
          const replyText =
            result?.ok && !result.message
              ? reset
                ? Commands.formatTelegramAutomaticThreadDisplayNameRestoredHeading(
                    result.threadName ?? name,
                  )
                : Commands.formatTelegramThreadDisplayNameSavedHeading(
                    result.threadName ?? consumed.name,
                  )
              : Commands.formatTelegramInformationHeading(
                  result?.ok ? "✅" : "⚠️",
                  result?.message ??
                    (reset
                      ? "Thread display name reset failed."
                      : "Thread display name update failed."),
                );
          if (result?.ok) {
            Updates.assertTelegramUpdateExecutionCurrent(message);
            if (!isCurrent()) return true;
            Updates.reportTelegramUpdateCompleted(message);
            if (!isCurrent()) return true;
            // Input completion cannot lend its ended handle to detached recipient/API effects.
            void sendTextReply(
              target.chatId,
              replyToMessageId,
              replyText,
              replyOptions(),
            ).catch((error) =>
              deps.recordRuntimeEvent?.("telegram-command", error, {
                command: "name",
                phase: reset ? "reset-result" : "rename-result",
              }),
            );
            return true;
          }
          if (!isCurrent()) return true;
          await sendTextReply(
            target.chatId,
            replyToMessageId,
            replyText,
            replyOptions(),
          );
          return true;
        } finally {
          if (reopen && isCurrent()) lifetime.reopen();
          lifetime.finish();
        }
      },
      handleCommand: commandHandler,
      executeExtensionCommand: async (command, message, ctx) => {
        const extensionCommand = Commands.findTelegramExtensionCommand(
          command.name,
        );
        if (!extensionCommand) return false;
        const sourceTarget = Updates.getTelegramMessageTarget(message);
        const assertExecutionCurrent =
          Updates.createTelegramUpdateExecutionFenceGuard(message);
        try {
          assertExecutionCurrent();
          await extensionCommand.handler({
            name: command.name,
            args: command.args,
            reply: async (text) => {
              assertExecutionCurrent();
              await deps.sendTextReply(
                message.chat.id,
                message.message_id,
                text,
                { target: sourceTarget },
              );
              assertExecutionCurrent();
            },
            enqueuePrompt: async (prompt) => {
              assertExecutionCurrent();
              await promptEnqueue(
                [
                  {
                    ...message,
                    text: prompt,
                    caption: undefined,
                  } as TMessage,
                ],
                ctx,
              );
            },
          });
          assertExecutionCurrent();
        } catch (error) {
          deps.recordRuntimeEvent?.("telegram-command", error, {
            command: command.name,
          });
          assertExecutionCurrent();
          await deps.sendTextReply(
            message.chat.id,
            message.message_id,
            "Command failed.",
            { target: sourceTarget },
          );
        }
        return true;
      },
      expandPromptTemplateCommand,
      isKnownCommandName: (name) =>
        Commands.isTelegramReservedCommandName(name) ||
        !!Commands.findTelegramExtensionCommand(name) ||
        getPromptTemplateCommands().some((template) => template.command === name) ||
        deps.getCommands().some((command) => command.name.toLowerCase() === name),
      async discoverSlash(discovery, message) {
        // Captions and media keep their ordinary path; only a plain text message asks for discovery.
        if (typeof message.text !== "string") return false;
        const sourceTarget = Updates.getTelegramMessageTarget(message);
        const assertExecutionCurrent =
          Updates.createTelegramUpdateExecutionFenceGuard(message);
        assertExecutionCurrent();
        await deps.sendTextReply(
          message.chat.id,
          message.message_id,
          Commands.buildTelegramSlashCatalogueHtml({
            ...(discovery.kind === "unknown"
              ? { unknownName: discovery.name }
              : {}),
            promptTemplates: getPromptTemplateCommands().map(PromptTemplates.telegramPromptTemplateMenuEntry),
          }),
          { parseMode: "HTML", target: sourceTarget },
        );
        assertExecutionCurrent();
        return true;
      },
      replaceMessageText: (message, text) =>
        Updates.carryTelegramUpdateExecutionFence(message, {
          ...message,
          text,
          caption: undefined,
        } as TMessage),
      enqueueTurn: async (messages, ctx) => {
        const terminalFileNoticeCandidate =
          captureTerminalFileNoticeCandidate(messages);
        try {
          await promptEnqueue(messages, ctx);
        } catch (error) {
          if (
            terminalFileNoticeCandidate &&
            (await notifyDirectPrivateSingleFileTerminalFailure(
              terminalFileNoticeCandidate,
              error,
            ))
          )
            return;
          throw error;
        }
      },
    });
  const mediaDispatch = Media.createTelegramMediaGroupDispatchRuntime<
    TMessage,
    TContext
  >({
    mediaGroups: deps.mediaGroupRuntime,
    dispatchMessages: dispatchCommandOrPrompt,
    onDeferredMessage: Updates.reportTelegramUpdateDeferred,
  });
  const textDispatch = TextGroups.createTelegramTextGroupDispatchRuntime<
    TMessage,
    TContext
  >({
    textGroups: deps.textGroupRuntime,
    dispatchMessages: dispatchCommandOrPrompt,
    dispatchSingleMessage: mediaDispatch.handleMessage,
    onDeferredMessage: Updates.reportTelegramUpdateDeferred,
  });
  const editRuntime = Turns.createTelegramQueuedPromptEditRuntime<
    TMessage,
    TContext
  >({
    ...deps.telegramQueueStore,
    hasPendingDispatch: deps.bridgeRuntime.lifecycle.hasDispatchPending,
    getGroupEditText(message) {
      const addressing = isTelegramGroupMessageAddressedToBot(message, deps.configStore.get());
      return addressing.addressed ? addressing.strippedText : undefined;
    },
    updateStatus: deps.updateStatus,
  });
  const handleTelegramTopicLifecycleUpdate = async (
    lifecycle: Updates.TelegramTopicLifecycleUpdate<TMessage>,
    ctx: TContext,
  ): Promise<void> => {
    const assertExecutionCurrent =
      Updates.createTelegramUpdateExecutionFenceGuard(lifecycle.message);
    assertExecutionCurrent();
    await deps.handleTelegramTopicLifecycleUpdate?.(lifecycle, ctx);
    assertExecutionCurrent();
    const key = ThreadReroute.formatTelegramTargetKey(lifecycle.target);
    if (lifecycle.kind !== "created" || !deps.threadStore) {
      implicitThreadCreations.delete(key);
      return;
    }
    await deps.threadStore.load();
    assertExecutionCurrent();
    const message = lifecycle.message,
      created = message.forum_topic_created;
    const [updateId] = Updates.collectTelegramAdmissionSourceUpdateIds([
      message,
    ]);
    const cap = captureTemporaryThreadAuthority(
      ctx,
      () =>
        Updates.getTelegramUpdateExecutionFence(message)?.isCurrent() === true,
    );
    if (
      created &&
      typeof created === "object" &&
      "is_name_implicit" in created &&
      created.is_name_implicit === true &&
      cap &&
      deps.runWorkspaceOperation &&
      updateId !== undefined &&
      !Updates.isTelegramHistoricalInput(message) &&
      message.chat.type === "private" &&
      message.chat.id === cap.operatorUserId &&
      message.from?.id === cap.operatorUserId &&
      message.from.is_bot === false &&
      cap.isCurrent() &&
      implicitThreadCreations.size < 100
    ) {
      implicitThreadCreations.set(key, {
        ctx,
        updateId,
        operatorUserId: cap.operatorUserId,
        journalBindingKey: cap.journalBindingKey,
        executor: structuredClone(cap.authority.executor),
        generation: deps.getSessionGeneration?.(),
        scope: deps.getAdmissionScope?.(),
        target: {
          chatId: lifecycle.target.chatId,
          threadId: lifecycle.target.threadId!,
        },
        name:
          "name" in created && typeof created.name === "string"
            ? created.name
            : "",
        createdAtSec: message.date ?? 0,
      });
    } else implicitThreadCreations.delete(key);
  };
  // Answer the guest query immediately so the agent-end edit can replace the
  // early ACK once the turn settles. The ACK is the first placeholder frame and
  // the loop rotates through the remaining frames until the replacement.
  const TELEGRAM_GUEST_ACK_HTML = Replies.buildTelegramGuestPlaceholderFrame(0);
  const {
    handleAuthorizedTelegramGuestMessage,
  } = createTelegramRouteGuestHandler<TMessage, TCallbackQuery, TContext, TModel>({
    deps,
    TELEGRAM_GUEST_ACK_HTML,
    createAdmissionReceipts,
    reportQueueAdmission,
    requestDispatchNextQueuedTelegramTurn,
  });
  const privateTextReply = deps.privateDeliveryReplies
    ? createTelegramLocalTextInputReplyHandler(deps.privateDeliveryReplies, deps.getCurrentInstanceId ?? (() => undefined)) : undefined;
  const privateAttachmentReply = deps.privateDeliveryReplies ? createTelegramAttachmentReplyPrivacyGuard(deps.privateDeliveryReplies) : undefined;
  const runtime = Updates.createTelegramPairedUpdateRuntime<TContext, TUpdate>({
    getAllowedUserId: deps.configStore.getAllowedUserId,
    getProfileAccess: () =>
      deps.accessControls?.getProfileAccess() ?? deps.configStore.get().access,
    getCurrentInstanceId: deps.getCurrentInstanceId,
    getMessageOwnership: deps.getMessageOwnership,
    getTargetOwnership: deps.getTargetOwnership,
    recordMessageOwnership: deps.recordMessageOwnership,
    handleTelegramTopicLifecycleUpdate,
    foreignOwnedUpdateForwarder: deps.foreignOwnedUpdateForwarder,
    persistAllowedUserId: deps.configStore.persistAllowedUserId,
    updateStatus: deps.updateStatus,
    removePendingMediaGroupMessages: deps.mediaGroupRuntime.removeMessages,
    flushPendingMediaGroupMessage: deps.mediaGroupRuntime.flushMessage,
    flushPendingTextGroupMessage: deps.textGroupRuntime.flushMessage,
    removeQueuedTelegramTurnsByMessageIds:
      deps.queueMutationRuntime.removeByMessageIds,
    applyQueuedTelegramTurnReactionByMessageId:
      deps.queueMutationRuntime.applyReactionByMessageId,
    answerCallbackQuery: deps.answerCallbackQuery,
    answerGuestQuery: deps.answerGuestQuery,
    handleAuthorizedTelegramCallbackQuery: callbackHandler,
    sendTextReply: deps.sendTextReply,
    handleAuthorizedTelegramDeliveryReply: privateTextReply ? async (message, _ctx, edited) => {
      // Private Delivery input lanes are private-chat only: group traffic always belongs to group routing.
      if (message.chat?.type !== "private") return false;
      privateAttachmentReply?.(message);
      return privateTextReply(message, edited);
    } : undefined,
    handleAuthorizedTelegramMessage: async (message, ctx) => {
      const assertExecutionCurrent =
        Updates.createTelegramUpdateExecutionFenceGuard(message);
      assertExecutionCurrent();
      const text = Media.extractFirstTelegramMessageText([
        message as TMessage,
      ]).trim();
      if (message.chat.type !== "private") {
        // Group/supergroup messages never enter private Threaded Mode or All-tab routing.
        const ownerUserId = deps.configStore.getAllowedUserId();
        const isOwnerSender =
          ownerUserId !== undefined && message.from?.id === ownerUserId;
        const botConfig = deps.configStore.get();
        if (deps.accessControls && isOwnerSender) {
          const accessCommand = Commands.parseTelegramAccessCommand(
            text,
            botConfig.botUsername,
          );
          if (accessCommand) {
            const replyHtml = await Commands.executeTelegramAccessCommand({
              command: accessCommand.name,
              args: accessCommand.args,
              message: message as unknown as Parameters<
                typeof Commands.executeTelegramAccessCommand
              >[0]["message"],
              accessControls: deps.accessControls,
              isGuestMessage: false,
              ownerUserId,
              assertCurrent: assertExecutionCurrent,
            });
            assertExecutionCurrent();
            const target = Updates.getTelegramMessageTarget(message);
            await deps.sendTextReply(
              message.chat.id,
              message.message_id,
              replyHtml,
              {
                parseMode: "HTML",
                ...(target ? { target } : {}),
              },
            );
            return;
          }
        }
        const profileAccess =
          deps.accessControls?.getProfileAccess() ?? botConfig.access;
        const groupEnabled = profileAccess?.groups?.some(
          (entry) => entry.chatId === message.chat.id && entry.enabled,
        );
        if (!groupEnabled) return;
        const addressing = isTelegramGroupMessageAddressedToBot(
          message as unknown as TelegramGroupMessageAddressingLike,
          { botId: botConfig.botId, botUsername: botConfig.botUsername },
        );

        if (!addressing.addressed) return;
        const senderId = message.from?.id;
        if (typeof senderId !== "number") return;
        const role: "owner" | "allowed" = isOwnerSender ? "owner" : "allowed";
        const target = Updates.getTelegramMessageTarget(message) ?? {
          chatId: message.chat.id,
        };
        const admissionReceipts = createAdmissionReceipts("prompt", [message]);
        let groupPlaceholderMessageId: number | undefined;
        try {
          groupPlaceholderMessageId = await deps.sendTextReply(
            message.chat.id,
            message.message_id,
            TELEGRAM_GUEST_ACK_HTML,
            { parseMode: "HTML", target, assertAuthority: assertExecutionCurrent },
          );
          assertExecutionCurrent();
          if (typeof groupPlaceholderMessageId === "number") {
            deps.startGroupPlaceholder?.(
              message.chat.id,
              groupPlaceholderMessageId,
              target,
            );
          }
        } catch (error) {
          deps.recordRuntimeEvent?.("group", error, {
            phase: "group-placeholder-send",
            chatId: message.chat.id,
            replyToMessageId: message.message_id,
          });
        }
        let queued = false;
        try {
          assertExecutionCurrent();
          const groupScope = `group:${message.chat.id}`;
          const downloadGroupFile: typeof deps.downloadFile = (
            fileId,
            fileName,
            source,
          ) =>
            deps.downloadFile(
              fileId,
              fileName,
              source ? { ...source, scope: groupScope } : source,
            );
          const mediaMessage = message as unknown as Media.TelegramMediaMessage;
          const files = await Media.downloadTelegramMessageFiles([mediaMessage], {
            downloadFile: downloadGroupFile,
          });
          assertExecutionCurrent();
          const strippedText = addressing.strippedText ?? text;
          const processed = await deps.inboundHandlerRuntime.process(
            files,
            strippedText,
            ctx,
            assertExecutionCurrent,
          );
          assertExecutionCurrent();
          const rawText = processed.rawText || strippedText;
          const chatTitle = (message.chat as { title?: unknown }).title;
          const groupLabel =
            typeof chatTitle === "string" && chatTitle.trim()
              ? chatTitle.trim()
              : String(message.chat.id);
          const senderLabel = formatTelegramGroupPromptSender(
            message.from as {
              id?: number;
              username?: string;
              first_name?: string;
              last_name?: string;
            },
          );
          const telegramPrefix = Turns.createTelegramTurnPrefix({
            group: groupLabel,
            ...(target.threadId !== undefined
              ? { thread: String(target.threadId) }
              : {}),
            ...(senderLabel ? { from: senderLabel } : {}),
            ...(role === "allowed" ? { trust: "allowed" } : {}),
          });
          const replyMsg = (message as unknown as Record<string, unknown>)
            .reply_to_message as Record<string, unknown> | undefined;
          let sourceContext = "";
          if (replyMsg) {
            const replyText = (
              (replyMsg.text as string) ||
              (replyMsg.caption as string) ||
              ""
            ).trim();
            const replyFrom = replyMsg.from as
              | {
                  id?: number;
                  username?: string;
                  first_name?: string;
                  last_name?: string;
                }
              | undefined;
            const replySender = formatTelegramGroupPromptSender(replyFrom);
            if (replyText) {
              sourceContext = replySender
                ? `[reply|from:${replySender}] ${replyText}`
                : `[reply] ${replyText}`;
            }
          }
          const suffix = Turns.buildTelegramTurnPrompt({
            telegramPrefix,
            rawText: "",
            files,
            promptFiles: processed.promptFiles,
            handlerOutputs: processed.handlerOutputs,
            sourceContext: sourceContext || undefined,
            groupTurn: true,
            allowedUserTurn: role === "allowed",
          }).slice(telegramPrefix.length);
          const groupEdit = { prefix: telegramPrefix, suffix };
          const promptText = Turns.renderTelegramGroupPrompt(groupEdit, rawText);
          const content: Queue.TelegramPromptContent[] = [
            { type: "text", text: promptText },
          ];
          for (const file of processed.promptFiles) {
            if (file.isImage && file.mimeType) {
              try {
                const buffer = await readFile(file.path);
                assertExecutionCurrent();
                content.push({
                  type: "image",
                  data: Buffer.from(buffer).toString("base64"),
                  mimeType: file.mimeType,
                });
              } catch {
                // skip unreadable files
              }
            }
          }
          const order = deps.bridgeRuntime.queue.allocateItemOrder();
          const groupTurn: Queue.PendingTelegramTurn = {
            kind: "prompt",
            chatId: message.chat.id,
            target,
            replyToMessageId: message.message_id,
            sourceMessageIds: [message.message_id],
            queueOrder: order,
            queueLane: "default",
            laneOrder: order,
            queuedAttachments: [],
            content,
            historyText: Turns.formatTelegramTurnStatusSummary(
              rawText,
              processed.promptFiles,
              processed.handlerOutputs,
            ),
            statusSummary: Turns.truncateTelegramQueueSummary(rawText),
            surface: "group",
            trustRole: role,
            requesterUserId: senderId,
            groupEdit,
            ...(typeof groupPlaceholderMessageId === "number"
              ? { groupPlaceholderMessageId }
              : {}),
            ...(admissionReceipts.length > 0 ? { admissionReceipts } : {}),
          };
          const items = deps.telegramQueueStore.getQueuedItems();
          Updates.assertTelegramUpdateExecutionCurrent(message);
          const next = Queue.appendTelegramQueueItem(items, groupTurn);
          if (next !== items) {
            deps.telegramQueueStore.setQueuedItems(next);
            queued = true;
          }
        } finally {
          if (!queued && groupPlaceholderMessageId !== undefined) {
            const execution = Updates.getTelegramUpdateExecutionFence(message);
            await deps.dismissGroupPlaceholder?.(message.chat.id, groupPlaceholderMessageId,
              () => !execution || execution.isCurrent());
          }
        }
        assertExecutionCurrent();
        reportQueueAdmission([message], admissionReceipts);
        deps.updateStatus(ctx);
        requestDispatchNextQueuedTelegramTurn(ctx);
        return;
      }
      if (typeof message.message_thread_id === "number") {
        await deps.handleTelegramThreadTargetObserved?.(
          {
            chatId: message.chat.id,
            threadId: message.message_thread_id,
          },
          ctx,
        );
        assertExecutionCurrent();
      }
      if (deps.threadStore && typeof message.message_thread_id !== "number") {
        await deps.threadStore.load();
        assertExecutionCurrent();
        if (deps.threadStore.getBotState().threadMode === "disabled") {
          await textDispatch.handleMessage(message as TMessage, ctx);
          return;
        }
        const records = deps.threadStore.list();
        const bindings = ThreadReroute.getTelegramRoutableThreadRecords(
          records,
          deps.getLiveThreadTargets?.(),
        );
        const command = getKnownTelegramAllTabCommand([message]);
        const [sourceUpdateId] =
          Updates.collectTelegramAdmissionSourceUpdateIds([message]);
        const presented =
          sourceUpdateId !== undefined &&
          deps
            .getWorkspaceRestoreStore?.()
            ?.listTemporaryThreads()
            .some(
              (entry) =>
                entry.source.updateId === sourceUpdateId &&
                entry.source.journalBindingKey ===
                  deps.getAdmissionJournalBinding?.(),
            ) === true;
        const needsThread = deps.threadStore.getBotState().threadMode === "enabled" || bindings.length > 0 || presented;
        // Returning before deferral lets the admission worker terminally settle expired replay; a presented tab is not expiry.
        if (
          command &&
          command.name !== "thread" &&
          !presented &&
          isTelegramAllTabCommandExpired(message)
        )
          return;
        if (
          needsThread &&
          typeof message.text === "string" &&
          message.text.trim() &&
          (await sendAllTabTemporaryInputChooser(
            command,
            text,
            [message as TMessage],
            ctx,
          ))
        )
          return;
        // Voice notes, files, stickers and albums from All get the same routing tab as text, whether or not the
        // client opened a tab for them; an album first gathers into one input so it opens one tab.
        if (
          !command &&
          needsThread &&
          typeof message.text !== "string" &&
          Media.hasTelegramMessagesPromptContent([message as TMessage])
        ) {
          if (message.media_group_id) {
            deps.mediaGroupRuntime.queueMessage({
              message: message as TMessage,
              context: ctx,
              dispatchMessages: (messages, queuedCtx) =>
                routeAllTabAlbum(messages, queuedCtx ?? ctx),
            });
            Updates.reportTelegramUpdateDeferred(message as TMessage);
            return;
          }
          if (
            await sendAllTabTemporaryInputChooser(
              undefined,
              text,
              [message as TMessage],
              ctx,
            )
          )
            return;
        }
        if (needsThread) {
          const probeTarget = bindings[0]?.target;
          if (!command && !text.startsWith("/") && probeTarget?.threadId && deps.callApi) {
            try {
              await deps.callApi("sendChatAction", {
                chat_id: probeTarget.chatId,
                message_thread_id: probeTarget.threadId,
                action: "typing",
              });
            } catch (error) {
              if (
                Threads.isTelegramTopicModeUnavailableError(error)
              ) {
                deps.threadStore.setBotState({
                  threadMode: "disabled",
                  updatedAtMs: Date.now(),
                  lastReconcileAction:
                    "thread-mode-unavailable-threadless-prompt",
                });
                await deps.threadStore.persist();
                assertExecutionCurrent();
                await textDispatch.handleMessage(message as TMessage, ctx);
                return;
              }
              deps.recordRuntimeEvent?.("telegram", error, {
                phase: "threadless-topic-capability-check",
                chatId: probeTarget.chatId,
                threadId: probeTarget.threadId,
              });
            }
          }
          throw new Error(ThreadReroute.TELEGRAM_THREADED_ROUTING_UNAVAILABLE_ERROR);
        }
      }
      await textDispatch.handleMessage(message as TMessage, ctx);
    },
    handleAuthorizedTelegramEditedMessage: editRuntime.updateFromEditedMessage,
    handleAuthorizedTelegramGuestMessage,
    handleUnboundTelegramTopicMessage: async (message, ctx) => {
      // Sender admission and foreign routing have already run. The Forward source need not be
      // the admitted recipient's Thread; the existing command path resolves the live reply target.
      const source = Updates.getTelegramFollowerStartSource(message);
      if (source && source.chatId === deps.configStore.getAllowedUserId()) {
        const addressedBot = message.text?.trim().split(/\s/u, 1)[0]?.split("@")[1];
        const isAddressedHere = () => !addressedBot ||
          addressedBot.toLowerCase() === deps.configStore.get().botUsername?.toLowerCase();
        const command = Commands.parseTelegramCommand(message.text!);
        if (command?.name === "start" && isAddressedHere()) {
          const recipient = deps.captureRecreatedFollowerStartRecipient?.(source, ctx) ?? "unavailable";
          if (recipient === "unavailable")
            throw new Error("Journaled Telegram /start recipient is unavailable.");
          if (recipient === "unchanged") {
            await textDispatch.handleMessage(message as TMessage, ctx);
            return;
          }
          if (typeof recipient === "function") {
            const execution = Updates.getTelegramUpdateExecutionFence(message)!;
            const isCurrent = () => execution.isCurrent() &&
              Updates.getTelegramUpdateExecutionFence(message) === execution &&
              Updates.getTelegramFollowerStartSource(message) === source &&
              source.chatId === deps.configStore.getAllowedUserId() && isAddressedHere() && recipient();
            if (!isCurrent()) throw new Error("Recreated Telegram /start recipient changed.");
            recreatedStartRecipients.set(message as TMessage, isCurrent);
            // Effect guards fence delivery. A handled command does not regain replay authority when they go stale.
            if (!await commandHandler(command.name, message as TMessage, ctx, command.args))
              throw new Error("Recreated Telegram /start was not handled.");
            return;
          }
        }
      }
      const operation = async (): Promise<void> => {
        const assertExecutionCurrent =
          Updates.createTelegramUpdateExecutionFenceGuard(message);
        assertExecutionCurrent();
        if (!deps.threadStore) {
          await textDispatch.handleMessage(message as TMessage, ctx);
          return;
        }
        await deps.threadStore.load();
        assertExecutionCurrent();
        if (
          Updates.isTelegramHistoricalInput(
            message,
            (entry) => reviewMessage(entry) !== undefined,
          ) &&
          isReviewText(message as TMessage) &&
          deps.getCurrentLeaderEpoch?.() !== undefined &&
          needsHistoricalReview(message as TMessage)
        ) {
          if (!Updates.reportTelegramHistoricalRoutingReview(message))
            throw new Error("Historical routing hold is unavailable.");
          return;
        }
        if (deps.threadStore.getBotState().threadMode === "disabled") {
          await textDispatch.handleMessage(message as TMessage, ctx);
          return;
        }
        const target = Updates.getTelegramMessageTarget(message);
        if (!target?.threadId) {
          await textDispatch.handleMessage(message as TMessage, ctx);
          return;
        }
        const instanceId = deps.getCurrentInstanceId?.();
        const leaderProfileKey = ThreadReroute.getLeaderTopicProfileKey(ctx, instanceId);
        const unboundTarget = {
          chatId: target.chatId,
          threadId: target.threadId,
        };
        /** Rebinds the leader record to this unbound tab, publishes its identity and handles the message there. */
        // The leader's own Workspace binding follows a reclaimed tab, keeping its slot and name; without it, the tab
        // would gain a second slot while Restore, labels and titles still pointed at the deleted target.
        const leaderWorkspaceCwd =
          typeof (ctx as { cwd?: unknown }).cwd === "string"
            ? (ctx as { cwd: string }).cwd
            : undefined;
        const claimLeaderWorkspaceBinding = ():
          Threads.TelegramWorkspaceThreadBinding | undefined => {
          const sessionId = deps.workspaceRestoreRecipient?.getSessionId(ctx);
          if (!leaderWorkspaceCwd || !sessionId || !instanceId)
            return undefined;
          const identity = deps.threadStore!.claimWorkspaceIdentity(
            leaderWorkspaceCwd,
            instanceId,
            undefined,
            { existingBindingOnly: true, sessionId },
          );
          const binding = identity
            ? deps.threadStore!.getWorkspaceBinding(
                identity.cwd,
                identity.instanceSlot,
                identity.sessionId,
              )
            : undefined;
          if (!binding) deps.threadStore!.releaseWorkspaceClaim(instanceId);
          return binding;
        };
        const reclaimUnboundTargetForLeader = async (
          base: Partial<Threads.TelegramTopicTargetRecord> &
            Pick<Threads.TelegramTopicTargetRecord, "createdAtMs">,
          profileKey: string,
          slot: string,
          threadName: string,
          event: string,
          details: Record<string, unknown>,
          leaderBinding?: Threads.TelegramWorkspaceThreadBinding,
        ): Promise<void> => {
          if (leaderBinding) {
            const {
              inactiveSinceMs: _inactiveSinceMs,
              displayTitle: _displayTitle,
              ...moved
            } = leaderBinding;
            const committed = deps.threadStore!.upsertWorkspaceBinding(
              {
                ...moved,
                target: { ...unboundTarget },
                updatedAtMs: Date.now(),
              },
              instanceId,
            );
            deps.threadStore!.releaseWorkspaceClaim(instanceId!);
            if (committed) threadName = committed.threadName ?? threadName;
          }
          deps.threadStore!.upsert({
            ...base,
            profileKey,
            owner: {
              kind: "leader",
              cwd:
                typeof (ctx as { cwd?: unknown }).cwd === "string"
                  ? (ctx as { cwd?: string }).cwd
                  : undefined,
              instanceId,
            },
            target: { ...unboundTarget },
            status: "active",
            updatedAtMs: Date.now(),
            threadName,
            instanceId,
            slot,
          });
          await deps.threadStore!.persist();
          assertExecutionCurrent();
          deps.setCurrentLeaderIdentity?.({
            target: { ...unboundTarget },
            slot,
            threadName,
          });
          deps.recordRuntimeEvent?.("bus", event, {
            ...details,
            ...unboundTarget,
            slot,
            profileKey,
          });
          if (leaderBinding && deps.callApi) {
            const title = deps.getDisplayTitle?.(unboundTarget);
            if (title)
              try {
                await deps.callApi("editForumTopic", {
                  chat_id: unboundTarget.chatId,
                  message_thread_id: unboundTarget.threadId,
                  name: title,
                });
                const current = deps
                  .threadStore!.listWorkspaceBindings()
                  .find(
                    (value) =>
                      value.bindingKey === leaderBinding.bindingKey &&
                      isDeepStrictEqual(value.target, unboundTarget),
                  );
                if (current) {
                  deps.threadStore!.upsertWorkspaceBinding({
                    ...current,
                    displayTitle: title,
                  });
                  await deps.threadStore!.persist();
                }
              } catch (error) {
                deps.recordRuntimeEvent?.("bus", error, {
                  phase: "leader-topic-reclaim-title",
                });
              }
          }
          await textDispatch.handleMessage(message as TMessage, ctx);
        };
        const records = deps.threadStore.list();
        const routableRecords = ThreadReroute.getTelegramRoutableThreadRecords(
          records,
          deps.getLiveThreadTargets?.(),
        );
        const hasAnyRoutableThread = routableRecords.length > 0;
        const existing = records.find((r) => {
          return (
            r.target.chatId === target.chatId &&
            r.target.threadId === target.threadId
          );
        });
        if (existing) {
          const isLeaderTopic =
            (instanceId && existing.instanceId === instanceId) ||
            (!!leaderProfileKey && existing.profileKey === leaderProfileKey);
          if (existing.status === "active" && isLeaderTopic) {
            if (typeof existing.rerouteConfirmedAtMs !== "number") {
              const nowMs = Date.now();
              deps.threadStore.upsert({
                ...existing,
                updatedAtMs: nowMs,
                rerouteConfirmedAtMs: nowMs,
              });
              await deps.threadStore.persist();
              assertExecutionCurrent();
            }
            await textDispatch.handleMessage(message as TMessage, ctx);
            return;
          }
          if (existing.status === "starting") {
            await deps.sendTextReply(
              target.chatId,
              message.message_id,
              "Instance " +
                ThreadReroute.getTelegramThreadRecordLabel(existing, deps.getDisplayTitle) +
                " is starting. Please wait…",
              { target },
            );
            return;
          }
          if (existing.status === "active") {
            await deps.sendTextReply(
              target.chatId,
              message.message_id,
              "Instance " +
                escapeHtml(
                  ThreadReroute.getTelegramThreadRecordLabel(existing, deps.getDisplayTitle),
                ) +
                ` is not currently registered with the Telegram bus. This thread is preserved; retry shortly. If it does not recover, run ${Commands.formatTelegramPiCommandHtml("/telegram-connect")} in that Pi instance.`,
              { parseMode: "HTML", target },
            );
            return;
          }
          await deps.sendTextReply(
            target.chatId,
            message.message_id,
            "Topic " +
              (existing.slot ?? "?") +
              " is " +
              existing.status +
              ". Start a Pi instance to claim it.",
            { target },
          );
          return;
        }
        const deletedObservation = deps.threadStore
          .listSyncObservations()
          .find(
            (observation) =>
              observation.syncStatus === "deleted" &&
              observation.target.chatId === target.chatId &&
              observation.target.threadId === target.threadId,
          );
        if (deletedObservation) {
          deps.recordRuntimeEvent?.(
            "inbound-worker",
            "Discarded update from a confirmed deleted Telegram thread",
            {
              phase: "discard-deleted-thread",
              chatId: target.chatId,
              threadId: target.threadId,
              messageId: message.message_id,
            },
          );
          return;
        }
        const reservations = deps.threadStore.listReservations();
        const reservation = reservations.find(
          (reservation) =>
            reservation.target.chatId === target.chatId &&
            reservation.target.threadId === target.threadId,
        );
        if (reservation) {
          await deps.sendTextReply(
            target.chatId,
            message.message_id,
            "Previous leader thread (" +
              (reservation.slot ?? "?") +
              "). Closing and deleting this old topic. Use the current thread tab instead.",
            { target },
          );
          await deleteReservedTelegramTopicThroughReconciler(
            deps,
            { chatId: target.chatId, threadId: target.threadId },
            message.message_id,
          );
          return;
        }
        const command = getKnownTelegramAllTabCommand([message]);
        if (command && hasAnyRoutableThread) {
          await sendUnboundRerouteChooser(message as TMessage, ctx);
          return;
        }
        if (leaderProfileKey && deps.callApi) {
          const currentLeaderRecord = records.find((record) => {
            if (record.status !== "active") return false;
            if (instanceId && record.instanceId === instanceId) return true;
            return record.profileKey === leaderProfileKey;
          });
          if (
            currentLeaderRecord &&
            (currentLeaderRecord.target.chatId !== target.chatId ||
              currentLeaderRecord.target.threadId !== target.threadId)
          ) {
            let currentLeaderIsStale = false;
            try {
              await deps.callApi("sendChatAction", {
                chat_id: currentLeaderRecord.target.chatId,
                message_thread_id: currentLeaderRecord.target.threadId,
                action: "typing",
              });
            } catch (error) {
              currentLeaderIsStale =
                Threads.isTelegramTopicTargetStaleError(error);
              if (!currentLeaderIsStale) throw error;
            }
            if (currentLeaderIsStale) {
              const leaderBinding = claimLeaderWorkspaceBinding();
              const slot = deps.threadStore.allocateSlot(
                leaderProfileKey,
                leaderBinding?.slot,
                leaderBinding?.bindingKey,
              );
              if (leaderBinding && leaderBinding.slot !== slot)
                deps.threadStore.releaseWorkspaceClaim(instanceId!);
              if (!slot) {
                deps.threadStore.markStaleByTarget(
                  currentLeaderRecord.target,
                  "deleted",
                  "Current leader thread is stale during unbound prompt routing.",
                );
                await deps.threadStore.persist();
                assertExecutionCurrent();
                await deps.sendTextReply(
                  target.chatId,
                  message.message_id,
                  TELEGRAM_SLOT_CAPACITY_MESSAGE,
                  { target },
                );
                return;
              }
              deps.threadStore.markStaleByTarget(
                currentLeaderRecord.target,
                "deleted",
                "Current leader thread is stale during unbound prompt routing.",
              );
              const threadName = ThreadNaming.getTelegramRestoredThreadName(
                currentLeaderRecord,
                slot,
              );
              await reclaimUnboundTargetForLeader(
                currentLeaderRecord,
                leaderProfileKey,
                slot,
                threadName,
                "Bus leader reclaimed stale-current unbound thread",
                {
                  phase: "leader-topic-unbound-stale-reclaim",
                  staleThreadId: currentLeaderRecord.target.threadId,
                },
                leaderBinding?.slot === slot ? leaderBinding : undefined,
              );
              return;
            }
          }
        }
        if (
          leaderProfileKey &&
          !hasActiveLeaderTopic(records, leaderProfileKey, instanceId) &&
          !hasAnyRoutableThread
        ) {
          const priorLeaderRecord =
            deps.threadStore.getByProfileKey(leaderProfileKey);
          const priorLeaderIdentity =
            deps.threadStore.getIdentityByProfileKey(leaderProfileKey);
          const leaderBinding = claimLeaderWorkspaceBinding();
          const slot = deps.threadStore.allocateSlot(
            leaderProfileKey,
            leaderBinding?.slot ??
              priorLeaderRecord?.slot ??
              priorLeaderIdentity?.slot,
            leaderBinding?.bindingKey,
          );
          if (leaderBinding && leaderBinding.slot !== slot)
            deps.threadStore.releaseWorkspaceClaim(instanceId!);
          if (!slot) {
            await deps.sendTextReply(
              target.chatId,
              message.message_id,
              TELEGRAM_SLOT_CAPACITY_MESSAGE,
              { target },
            );
            return;
          }
          const identityThreadName =
            priorLeaderIdentity?.threadName &&
            ThreadNaming.isTelegramTopicThreadNameValidForSlot(
              priorLeaderIdentity.threadName,
              slot,
            )
              ? priorLeaderIdentity.threadName
              : undefined;
          const threadName =
            priorLeaderRecord?.threadName ??
            identityThreadName ??
            ThreadNaming.chooseTelegramThreadName({ slot }) ??
            "Pi";
          await reclaimUnboundTargetForLeader(
            { createdAtMs: priorLeaderRecord?.createdAtMs ?? Date.now() },
            leaderProfileKey,
            slot,
            threadName,
            "Bus leader reclaimed unbound thread",
            { phase: "leader-topic-reclaim" },
            leaderBinding?.slot === slot ? leaderBinding : undefined,
          );
          return;
        }
        await sendUnboundRerouteChooser(message as TMessage, ctx);
        return;
      };
      if (!deps.runWorkspaceOperation) return operation();
      return deps.runWorkspaceOperation(
        {
          operationId: `workspace-unbound:${message.chat.id}:${message.message_id}`,
          operationKind: "workspace.route-unbound-thread",
          scopes: [{ kind: "profile" }],
        },
        operation,
      );
    },
  });
  return {
    ...runtime,
    expireRoutingInput,
    shouldReviewHistoricalInput,
    shouldHoldPendingInput,
    forgetPreviousWorld,
    prepareHeldQueueReceipt: commandHandler.prepareHeldQueueReceipt,
    onTemporaryInputCompleted(updateIds, ctx, journalBindingKey) {
      if (!journalBindingKey) return;
      for (const updateId of updateIds)
        retireCompletedTemporaryThread(updateId, ctx, journalBindingKey);
    },
    prepareHeldCommand: commandHandler.prepareHeldCommand,
    canPrepareHeldCommand: commandHandler.canPrepareHeldCommand,
    onSessionSettled,
    onDeliverySettled,
    observeLiveRebindLeaderWork,
    prepareLiveRebindLeaderCleanup,
    prepareLiveRebindFollowerCleanup,
    issueLiveRebindLeaderCleanup,
    issueLiveRebindFollowerCleanup,
    continueLiveRebindPrompt,
    async waitForRestoreSettlement() {
      await Promise.all([...restoreSettlementTasks]);
    },
  };
}

// --- Assistant Output Delivery Authority ---

export interface TelegramAssistantOutputAuthority<TTransportStamp> {
  transportStamp: TTransportStamp;
  route: "direct" | "follower" | "none";
  directEpoch?: number | string;
  followerGeneration?: string;
  target?: Queue.TelegramQueueTarget;
}

export interface TelegramAssistantOutputAuthorityRuntime<TTransportStamp> {
  captureAuthority: () => TelegramAssistantOutputAuthority<TTransportStamp>;
  isAuthorityActive: (
    authority: TelegramAssistantOutputAuthority<TTransportStamp>,
  ) => boolean;
  canDeliver: () => boolean;
}

export function createTelegramAssistantOutputAuthorityRuntime<
  TTransportStamp,
>(deps: {
  getPreferredTarget: () => Queue.TelegramQueueTarget | undefined;
  getFallbackChatId: () => number | undefined;
  getTransportStamp: () => TTransportStamp;
  isTransportStampActive: (stamp: TTransportStamp) => boolean;
  ownsDirect: () => boolean;
  getDirectEpoch: () => number | string | undefined;
  isFollowerRegistered: () => boolean;
  getFollowerGeneration: () => string | undefined;
}): TelegramAssistantOutputAuthorityRuntime<TTransportStamp> {
  const getCurrentTarget = (): Queue.TelegramQueueTarget | undefined => {
    const preferred = deps.getPreferredTarget();
    if (preferred) return { ...preferred };
    const chatId = deps.getFallbackChatId();
    return chatId === undefined ? undefined : { chatId };
  };
  return {
    captureAuthority() {
      const target = getCurrentTarget();
      const directEpoch = deps.ownsDirect() ? deps.getDirectEpoch() : undefined;
      const followerGeneration = deps.isFollowerRegistered()
        ? deps.getFollowerGeneration()
        : undefined;
      return {
        transportStamp: deps.getTransportStamp(),
        route:
          directEpoch !== undefined
            ? "direct"
            : followerGeneration !== undefined
              ? "follower"
              : "none",
        directEpoch,
        followerGeneration,
        target,
      };
    },
    isAuthorityActive(authority) {
      if (!deps.isTransportStampActive(authority.transportStamp)) return false;
      const target = getCurrentTarget();
      if (
        authority.target === undefined ||
        target?.chatId !== authority.target.chatId ||
        target?.threadId !== authority.target.threadId
      ) {
        return false;
      }
      if (authority.route === "direct") {
        return (
          deps.ownsDirect() && deps.getDirectEpoch() === authority.directEpoch
        );
      }
      if (authority.route === "follower") {
        return (
          !deps.ownsDirect() &&
          deps.isFollowerRegistered() &&
          deps.getFollowerGeneration() === authority.followerGeneration
        );
      }
      return false;
    },
    canDeliver() {
      return deps.ownsDirect() || deps.isFollowerRegistered();
    },
  };
}
