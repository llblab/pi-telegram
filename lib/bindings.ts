/**
 * Telegram bridge binding composition
 * Zones: telegram, pi agent, orchestration
 * Owns pi-facing tool, command, and lifecycle hook registration for the entrypoint
 */

import * as ActivityVerbosity from "./activity-verbosity.ts";
import * as Activity from "./activity.ts";
import type { TelegramActiveToolFence } from "./active-tools.ts";
import * as BusApi from "./bus-api.ts";
import type { TelegramBusFollowerCommandOwner } from "./bus-follower.ts";
import type { TelegramBusLiveRebindWorkState, TelegramBusSelectedMenuDeliveryObservation, TelegramBusSelectedMenuTextEffect } from "./bus.ts";
import * as ChannelPosts from "./channel-posts.ts";
import * as CommandTemplates from "./command-templates.ts";
import * as Commands from "./commands.ts";
import * as Config from "./config.ts";
import * as Delivery from "./delivery.ts";
import * as GenerativeApps from "./generative-apps.ts";
import * as GroupHistory from "./group-history.ts";
import * as Keyboard from "./keyboard.ts";
import * as Lifecycle from "./lifecycle.ts";
import * as Locks from "./locks.ts";
import * as Menu from "./menu.ts";
import * as Model from "./model.ts";
import * as OutboundAttachments from "./outbound-attachments.ts";
import * as OutboundHandlers from "./outbound.ts";
import type { TelegramMessageOwnershipRecord, TelegramMessageOwnershipStore } from "./ownership.ts";
import { captureTelegramOrdinaryCallbackDispatch, hasTelegramOrdinaryCallbackOrigin } from "./outbound-buttons.ts";
import * as Pi from "./pi.ts";
import * as Preview from "./preview.ts";
import * as Prompts from "./prompts.ts";
import * as Queue from "./queue.ts";
import * as Replies from "./replies.ts";
import * as Routing from "./routing.ts";
import * as Runtime from "./runtime.ts";
import * as Setup from "./setup.ts";
import * as Status from "./status.ts";
import { isTelegramThreadTarget, type TelegramTarget } from "./target.ts";
import * as TelegramApi from "./telegram-api.ts";
import type { TelegramWorkspaceAdmissionLedger } from "./workspace-admission.ts";

/** Compose any registered held command over captured recipient effects; no ordinary follower API fallback. */
export function createTelegramFollowerSelectedCommandBinding<
  TContext,
  TModel extends Model.MenuModel = Model.MenuModel,
>(deps: {
  ctx: TContext;
  operationId: string;
  registrationGeneration: string;
  name: string;
  target: TelegramTarget & { threadId: number };
  recipient: Pick<
    TelegramBusFollowerCommandOwner<TContext>,
    "isCurrent" | "assertRecipientCurrent" | "assertRecipientCurrentBounded"
  >;
  command: Pick<
    ReturnType<
      typeof Commands.createTelegramCommandHandlerTargetRuntime<
        Commands.TelegramCommandRuntimeMessage,
        TContext
      >
    >,
    "prepareHeldCommand" | "canPrepareHeldCommand"
  >;
  menu?: Omit<
    Menu.TelegramMenuActionRuntimeDeps<TContext, TModel>,
    "sendTextReply" | "sendInteractiveMessage" | "editInteractiveMessage"
  >;
  deliver(
    effect: TelegramBusSelectedMenuTextEffect,
    assertAuthority: () => void,
    assertValidatedRecipient?: TelegramBusFollowerCommandOwner<TContext>["assertRecipientCurrentBounded"],
  ): Promise<TelegramBusSelectedMenuDeliveryObservation>;
  recordOwnership: (
    receipt: Parameters<Replies.TelegramReplyOwnershipRecorder["record"]>[0],
  ) => TelegramMessageOwnershipRecord | void;
  isCurrentMenuOwnership?: TelegramMessageOwnershipStore["isCurrent"];
}): TelegramBusFollowerCommandOwner<TContext> | undefined {
  const {
      ctx,
      operationId,
      registrationGeneration,
      name,
      recipient,
      command,
      deliver,
      recordOwnership,
      isCurrentMenuOwnership,
    } = deps,
    target = { ...deps.target };
  const prepare = command.prepareHeldCommand,
    canPrepare = command.canPrepareHeldCommand;
  const isCurrent = recipient.isCurrent,
    assertRecipientCurrent = recipient.assertRecipientCurrent,
    assertRecipientCurrentBounded = recipient.assertRecipientCurrentBounded,
    menu = deps.menu,
    menuPorts = menu && { ...menu };
  if (
    [
      prepare,
      canPrepare,
      isCurrent,
      assertRecipientCurrent,
      deliver,
      recordOwnership,
    ].some((port) => typeof port !== "function") ||
    (menuPorts &&
      [
        menuPorts.getModelMenuState,
        menuPorts.storeModelMenuState,
        menuPorts.getActiveModel,
        menuPorts.getThinkingLevel,
        menuPorts.buildStatusHtml,
        menuPorts.isIdle,
        menuPorts.canOfferInFlightModelSwitch,
      ].some((port) => typeof port !== "function"))
  )
    return undefined;
  const portsCurrent = () =>
    deps.ctx === ctx &&
    deps.operationId === operationId &&
    deps.registrationGeneration === registrationGeneration &&
    deps.name === name &&
    deps.recipient === recipient &&
    recipient.isCurrent === isCurrent &&
    recipient.assertRecipientCurrent === assertRecipientCurrent &&
    recipient.assertRecipientCurrentBounded === assertRecipientCurrentBounded &&
    deps.command === command &&
    command.prepareHeldCommand === prepare &&
    command.canPrepareHeldCommand === canPrepare &&
    deps.deliver === deliver &&
    deps.recordOwnership === recordOwnership &&
    deps.isCurrentMenuOwnership === isCurrentMenuOwnership &&
    deps.menu === menu &&
    (!menuPorts ||
      Object.entries(menuPorts).every(
        ([key, value]) => Reflect.get(menu!, key) === value,
      ));
  const current = () =>
    portsCurrent() && isCurrent.call(recipient) && portsCurrent();
  if (!current()) return undefined;
  const boundedRecipient = assertRecipientCurrentBounded && ((isScopeCurrent?: () => boolean, assertObserved?: () => void) =>
    assertRecipientCurrentBounded.call(recipient, () => (isScopeCurrent?.() ?? true) && current(), assertObserved));
  const api = BusApi.createTelegramSelectedMenuTextApi({
    operationId,
    registrationGeneration,
    target,
    assertAuthority: assertRecipientCurrent,
    assertResultAuthority: boundedRecipient,
    deliver(effect, assertAuthority) {
      return deliver.call(deps, effect, assertAuthority, boundedRecipient);
    },
  });
  const rendered =
    Replies.createTelegramRenderedMessageDeliveryRuntime<Menu.TelegramReplyMarkup>(
      {
        selectedSend: boundedRecipient && {
          assertAuthority: assertRecipientCurrent,
          observe: assertCurrent => boundedRecipient(undefined, assertCurrent),
        },
        sendMessage: api.sendMessage,
        editMessage: api.editMessageText,
        recordOwnership,
        async sendRichMessage() {
          throw new Error(
            "Selected command has no rich or ordinary API fallback.",
          );
        },
      },
      menuPorts && boundedRecipient && isCurrentMenuOwnership ? {
        assertAuthority: assertRecipientCurrent,
        publishOwnership({ chatId, messageId, target: receiptTarget }) {
          const refuseIssued = () => { throw new TelegramApi.TelegramApiAuthorityError(true); };
          if (chatId !== target.chatId || receiptTarget?.chatId !== chatId ||
            receiptTarget.threadId !== target.threadId || !Number.isSafeInteger(messageId) || messageId <= 0)
            refuseIssued();
          const observe = (isScopeCurrent?: () => boolean) => {
            try {
              return boundedRecipient(isScopeCurrent)?.catch(refuseIssued);
            } catch {
              refuseIssued();
            }
          };
          const recordAndObserve = () => {
            if (!current()) refuseIssued();
            const record = recordOwnership({ chatId, messageId, target: { ...target } });
            return observe(() => !!record && record.chatId === chatId && record.messageId === messageId &&
              record.target.chatId === chatId && record.target.threadId === target.threadId && isCurrentMenuOwnership(record));
          };
          // Both observations may wait for entry. The one-shot write is between them, outside State.
          const waiting = observe();
          return waiting ? waiting.then(recordAndObserve) : recordAndObserve();
        },
      } : undefined,
    );
  const menus =
    menuPorts &&
    Menu.createTelegramMenuActionRuntime({
      ...menuPorts,
      sendTextReply: rendered.sendTextReply,
      sendInteractiveMessage: rendered.sendInteractiveMessage,
      editInteractiveMessage: rendered.editInteractiveMessage,
    }, boundedRecipient ? {
      assertAuthority: assertRecipientCurrent,
      isCurrent: current,
      observe: check => boundedRecipient(undefined, check),
    } : undefined);
  const effects: Commands.TelegramHeldCommandEffects<TContext> = {
    sendTextReply: rendered.sendTextReply,
    ...(menus ? { showStatus: menus.sendStatusMessage, observeStatusRecipient: boundedRecipient } : {}),
  };
  if (!canPrepare.call(command, name, effects) || !current()) return undefined;
  return {
    isCurrent: current,
    assertRecipientCurrent,
    assertRecipientCurrentBounded: boundedRecipient,
    prepare(readiness, context, input) {
      if (
        !current() ||
        context !== ctx ||
        input.target.chatId !== target.chatId ||
        input.target.threadId !== target.threadId ||
        input.assertRecipientCurrent !== assertRecipientCurrent
      )
        return undefined;
      const plan = prepare.call(
        command,
        name,
        readiness,
        context,
        input,
        effects,
      );
      return current() ? plan : undefined;
    },
  };
}

type ActivePiModel = NonNullable<Pi.ExtensionContext["model"]>;

type TelegramRuntimeEventRecorder = (
  category: string,
  error: unknown,
  details?: Record<string, unknown>,
) => void;

type TelegramBridgeStatusUpdater =
  Status.TelegramStatusRuntime<Pi.ExtensionContext>["updateStatus"];

type TelegramAgentTargetResolver = NonNullable<
  OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["resolveAgentTarget"]
>;
type TelegramAgentMessageRouter = NonNullable<
  OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["routeAgentMessage"]
>;

export interface TelegramQueueBindingRuntime<TContext> {
  mutation: Queue.TelegramQueueMutationController<TContext>;
  dispatchNext: (ctx: TContext) => void;
  requestNextDispatchAnnouncement: () => void;
  cancelNextDispatchAnnouncement: () => void;
  watchdog: Queue.TelegramQueueDispatchWatchdogRuntime<TContext>;
  releaseNativeSteerProtection: (capturedGeneration: number) => void;
  onTurnEnd: (
    event: Pick<Pi.TurnEndEvent, "turnIndex" | "outcome">,
    ctx: TContext,
  ) => Pi.TurnEndEventResult | undefined;
}

export function createTelegramQueueBindingRuntime<TContext>(deps: {
  store: Queue.TelegramQueueStateStore<TContext>;
  queue: Pick<Runtime.TelegramBridgeRuntime["queue"], "allocateItemOrder">;
  lifecycle: Pick<
    Runtime.TelegramBridgeRuntime["lifecycle"],
    "isCompactionInProgress" | "hasDispatchPending"
  > & Partial<Pick<Runtime.TelegramBridgeRuntime["lifecycle"], "getActiveToolExecutions">>;
  activeTurn: Pick<Queue.TelegramActiveTurnStore, "has"> & Partial<Pick<Queue.TelegramActiveTurnStore, "get">>;
  admission: {
    getSettlement: () =>
      | {
          onItemsDiscarded: (
            items: readonly Queue.TelegramQueueItem<TContext>[],
            ctx: TContext,
          ) => boolean;
          isItemReady: (item: Queue.TelegramQueueItem<TContext>) => boolean;
          onPromptHandedOff?: (
            item: Pick<Queue.PendingTelegramTurn, "admissionReceipts">,
            ctx: TContext,
          ) => boolean;
          onControlSettled: (
            item: Queue.PendingTelegramControlItem<TContext>,
            ctx: TContext,
          ) => void;
        }
      | undefined;
    hasPendingQueueMutationForItem: (
      item: Queue.TelegramQueueItem<TContext>,
    ) => boolean;
  };
  transportStamp: Pick<Queue.TelegramTransportStampRuntime, "isActive">;
  deferredDispatch: Pick<
    Queue.TelegramDeferredQueueDispatchRuntime<TContext>,
    "isBound" | "getGeneration" | "isGenerationActive"
  >;
  promptDispatch: Runtime.TelegramPromptDispatchRuntime<TContext>;
  followerTurnProtection?: {
    captureRegistrationAuthority: (target: TelegramTarget, prompts: readonly Queue.PendingTelegramTurn[]) => (() => boolean) | undefined;
    getLedger: () => Pick<TelegramWorkspaceAdmissionLedger, "acquireActiveTurn"> | undefined;
  };
  isIdle: (ctx: TContext) => boolean;
  hasPendingMessages: (ctx: TContext) => boolean;
  isContextCurrent?: (ctx: TContext) => boolean;
  isContextAborted?: (ctx: TContext) => boolean;
  isShutdownRequested?: () => boolean;
  updateStatus: (ctx: TContext, error?: string) => void;
  sendTextReply: Queue.TelegramQueueDispatchRuntimeDeps<TContext>["sendTextReply"];
  sendUserMessage: Queue.TelegramQueueDispatchRuntimeDeps<TContext>["sendUserMessage"];
  reconcileNextDispatchAnnouncementReplyOwnership?: (
    item: Queue.PendingTelegramTurn,
  ) => void;
  activeToolFence?: TelegramActiveToolFence;
  dismissGroupPlaceholder?: Replies.TelegramGroupPlaceholderRuntime["dismiss"];
  recordRuntimeEvent?: TelegramRuntimeEventRecorder;
}): TelegramQueueBindingRuntime<TContext> {
  const settleDiscardedItems = (
    items: readonly Queue.TelegramQueueItem<TContext>[],
    ctx: TContext,
  ): boolean => {
    const durableItems = items.filter(
      (item) => (item.admissionReceipts?.length ?? 0) > 0,
    );
    if (durableItems.length && deps.admission.getSettlement()?.onItemsDiscarded(durableItems, ctx) !== true)
      return false;
    for (const item of items) {
      if (item.kind !== "prompt" || item.groupPlaceholderMessageId === undefined) continue;
      const current = () => deps.transportStamp.isActive(item.transportStamp) && deps.isContextCurrent?.(ctx) !== false;
      if (current()) void deps.dismissGroupPlaceholder?.(item.chatId, item.groupPlaceholderMessageId, current);
    }
    return true;
  };
  const settlePromptPacket = (items: readonly Queue.PendingTelegramTurn[], ctx: TContext): boolean => {
    const receipts = items.flatMap(item => item.admissionReceipts ?? []);
    return receipts.length === 0 || deps.admission.getSettlement()?.onPromptHandedOff?.({ admissionReceipts: receipts }, ctx) === true;
  };
  const mutation = Queue.createTelegramQueueMutationController({
    ...deps.store,
    hasPendingDispatch: deps.lifecycle.hasDispatchPending,
    allocateLaneOrder: deps.queue.allocateItemOrder,
    onItemsDiscarded(items, ctx) {
      if (!settleDiscardedItems(items, ctx)) {
        throw new Error("Telegram queue items could not be discarded durably.");
      }
    },
    updateStatus: deps.updateStatus,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  const capturePacketAuthority = (target: TelegramTarget, prompts: readonly Queue.PendingTelegramTurn[]) => {
    const ports = deps.followerTurnProtection;
    if (!ports || target.chatId <= 0 || !isTelegramThreadTarget(target)) return;
    const isRegistrationCurrent = ports.captureRegistrationAuthority(target, prompts);
    if (!isRegistrationCurrent) throw new Error("Telegram active turn requires exact follower registration.");
    return {
      target,
      assertCurrent() {
        if (!isRegistrationCurrent()) {
          throw new Error("Telegram follower registration is no longer published for the active turn.");
        }
      },
    };
  };
  const acquireActiveTurnProtection: Queue.TelegramAcquireActiveTurnProtection = (target, prompts) => {
    const authority = capturePacketAuthority(target, prompts);
    if (!authority) return;
    const { assertCurrent } = authority;
    const ledger = deps.followerTurnProtection?.getLedger();
    if (!ledger) {
      throw new Error("Telegram active turn requires exact follower registration and Workspace admission.");
    }
    const admission = ledger.acquireActiveTurn(authority.target);
    if (admission.kind !== "acquired") {
      throw new Error(`Telegram Workspace admission refused active-turn protection: ${admission.reason}.`);
    }
    const reportRelease = (error: unknown) => {
      try { deps.recordRuntimeEvent?.("dispatch", error, { phase: "active-turn-protection-release" }); }
      catch { /* Cleanup diagnostics cannot replace a registration or submission outcome. */ }
    };
    const release = () => {
      try { void admission.release()?.catch(reportRelease); }
      catch (error) { reportRelease(error); }
    };
    try { assertCurrent(); }
    catch (error) {
      release();
      throw error;
    }
    return Object.assign(release, { assertCurrent });
  };
  const dispatch = Queue.createTelegramQueueDispatchRuntime({
    ...deps.store,
    isCompactionInProgress: deps.lifecycle.isCompactionInProgress,
    hasActiveTurn: deps.activeTurn.has,
    hasDispatchPending: deps.lifecycle.hasDispatchPending,
    isIdle: deps.isIdle,
    hasPendingMessages: deps.hasPendingMessages,
    hasDispatchContext: () => !deps.isShutdownRequested?.() && deps.deferredDispatch.isBound(),
    getDispatchGeneration: deps.deferredDispatch.getGeneration,
    isDispatchGenerationActive: generation => !deps.isShutdownRequested?.() && deps.deferredDispatch.isGenerationActive(generation),
    isQueueItemTransportActive(item) {
      return deps.transportStamp.isActive(item.transportStamp);
    },
    hasPendingInboundQueueMutationForItem(item) {
      return deps.admission.hasPendingQueueMutationForItem(item);
    },
    isQueueItemAdmissionReady(item) {
      return (
        deps.admission.getSettlement()?.isItemReady(item) ??
        (item.admissionReceipts?.length ?? 0) === 0
      );
    },
    commitPromptDispatch(item, ctx) {
      if ((item.admissionReceipts?.length ?? 0) === 0) return true;
      const settlement = deps.admission.getSettlement();
      if (!settlement?.onPromptHandedOff) return false;
      return settlement.onPromptHandedOff(item, ctx) === true;
    },
    steerDispatch: {
      commitPacket: settlePromptPacket,
      isContextCurrent: (ctx: TContext) => !deps.isShutdownRequested?.() && deps.isContextCurrent?.(ctx) === true,
      canSubmit: (ctx: TContext) => !deps.isShutdownRequested?.() && deps.isContextAborted?.(ctx) === false &&
        deps.isIdle(ctx) && !deps.hasPendingMessages(ctx) && !deps.lifecycle.isCompactionInProgress() &&
        !deps.activeTurn.has() && (deps.lifecycle.getActiveToolExecutions?.() ?? 0) === 0,
    },
    onControlSettled(item, ctx) {
      deps.admission.getSettlement()?.onControlSettled(item, ctx);
    },
    onPromptSkipped(item, ctx) {
      return settleDiscardedItems([item], ctx);
    },
    updateStatus: deps.updateStatus,
    sendTextReply: deps.sendTextReply,
    reconcileNextDispatchAnnouncementReplyOwnership:
      deps.reconcileNextDispatchAnnouncementReplyOwnership,
    recordRuntimeEvent: deps.recordRuntimeEvent,
    ...deps.promptDispatch,
    acquireActiveTurnProtection,
    onPromptDispatchStart: (ctx, chatId, target, item) => {
      deps.activeToolFence?.narrowForTurn(item);
      deps.promptDispatch.onPromptDispatchStart(ctx, chatId, target);
    },
    onPromptDispatchFailure: (ctx, message) => {
      try { deps.activeToolFence?.restore(); }
      finally { deps.promptDispatch.onPromptDispatchFailure(ctx, message); }
    },
    sendUserMessage: deps.sendUserMessage,
  });
  const steer = Queue.createTelegramSteerBoundaryRuntime({
    ...deps.store,
    acquireActiveTurnProtection,
    capturePacketAuthority: (target, packet) => capturePacketAuthority(target, packet)?.assertCurrent,
    getGeneration: deps.deferredDispatch.getGeneration,
    isContextCurrent: (ctx: TContext) => !deps.isShutdownRequested?.() && deps.isContextCurrent?.(ctx) === true,
    isBlocked: (ctx: TContext) =>
      deps.isShutdownRequested?.() === true || deps.isContextAborted?.(ctx) !== false || !deps.deferredDispatch.isBound() ||
      deps.isIdle(ctx) || deps.hasPendingMessages(ctx) ||
      deps.lifecycle.isCompactionInProgress() || deps.lifecycle.hasDispatchPending() ||
      (deps.lifecycle.getActiveToolExecutions?.() ?? 0) > 0 ||
      (deps.activeTurn.has() && !deps.activeTurn.get?.()),
    isItemReady(item: Queue.TelegramQueueItem<TContext>) {
      return deps.transportStamp.isActive(item.transportStamp) &&
        !deps.admission.hasPendingQueueMutationForItem(item) &&
        (deps.admission.getSettlement()?.isItemReady(item) ?? (item.admissionReceipts?.length ?? 0) === 0);
    },
    isItemCurrent: (item) => deps.transportStamp.isActive(item.transportStamp) &&
      !deps.admission.hasPendingQueueMutationForItem(item),
    getActiveTurn: () => deps.activeTurn.get?.(),
    commitPacket: settlePromptPacket,
    discardItem: (item, ctx) => settleDiscardedItems([item], ctx),
    updateStatus: deps.updateStatus,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  return {
    mutation,
    onTurnEnd: steer.onTurnEnd,
    releaseNativeSteerProtection: steer.releaseNativeSteerProtection,
    dispatchNext: dispatch.dispatchNext,
    requestNextDispatchAnnouncement: dispatch.requestNextDispatchAnnouncement,
    cancelNextDispatchAnnouncement: dispatch.cancelNextDispatchAnnouncement,
    watchdog: Queue.createTelegramQueueDispatchWatchdogRuntime({
      hasQueuedItems: deps.store.hasQueuedItems,
      dispatchNextQueuedTelegramTurn: dispatch.dispatchNext,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    }),
  };
}

export interface TelegramGenerativeAppLiveSurfaceBinding {
  get: () =>
    | GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle>
    | undefined;
  set: (
    runtime:
      | GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle>
      | undefined,
  ) => void;
  shutdown: () => void;
}

export function createTelegramGenerativeAppLiveSurfaceBinding(): TelegramGenerativeAppLiveSurfaceBinding {
  let current:
    | GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle>
    | undefined;
  return {
    get() {
      return current;
    },
    set(runtime) {
      current?.shutdown();
      current = runtime;
    },
    shutdown() {
      current?.shutdown();
      current = undefined;
    },
  };
}

export function createTelegramGenerativeAppBoundButtonActionInvoker<
  TQuery extends {
    message?: {
      chat?: { id?: number };
      message_id?: number;
      message_thread_id?: number;
    };
  },
>(deps: {
  agentDir: string;
  /** @internal Native callback-worker ownership only; no disposition or successor permission. */
  callbackWorkerDrain?: true;
  /** @internal Only an originally bound callback can supply an app predecessor. */
  callbackSuccessor?: "bound";
  /** @internal Qualified mode joins issued native origins without requiring provenance for legacy execution. */
  callbackDispatch?: "qualified";
  onOwnerObserved?: GenerativeApps.GenerativeAppRuntimeOptions["onOwnerObserved"];
  assertExecutionCurrent: (query: TQuery) => void;
  getExecutionFence: (
    query: TQuery,
  ) => GenerativeApps.GenerativeAppExecutionFence | undefined;
  getActiveProfileName?: () => string | undefined;
  getLiveSurfaceRuntime?: () =>
    | GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle>
    | undefined;
  planOutput: ReturnType<
    typeof OutboundHandlers.createTelegramOutboundReplyPlanner
  >;
  sendMarkdownReply: (
    chatId: number,
    replyToMessageId: number,
    markdown: string,
    options?: { replyMarkup?: OutboundHandlers.TelegramOutboundButtonMarkup; target?: TelegramTarget },
  ) => Promise<unknown>;
  editInteractiveMessage?: (
    chatId: number,
    messageId: number,
    markdown: string,
    mode: "markdown",
    replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup,
  ) => Promise<void>;
  /** App output uses its configured Markdown carrier; harness-owned interactive menus stay HTML. */
  editMarkdownMessage?: (
    chatId: number,
    messageId: number,
    markdown: string,
    replyMarkup: OutboundHandlers.TelegramOutboundButtonMarkup,
    options?: Parameters<typeof Replies.editTelegramSingleMarkdownMessage>[6],
  ) => Promise<void>;
  recordRuntimeEvent: TelegramRuntimeEventRecorder;
}): (
  action: OutboundHandlers.TelegramOutboundButtonAction,
  query: TQuery,
) => Promise<false | "new" | "edit"> {
  const editMarkdownMessage = deps.editMarkdownMessage;
  const callbackWorkerDrain = deps.callbackWorkerDrain;
  if (callbackWorkerDrain !== undefined && callbackWorkerDrain !== true) throw new Error("Callback worker drain must be true or omitted.");
  const callbackSuccessor = deps.callbackSuccessor;
  if (callbackSuccessor !== undefined && (callbackSuccessor !== "bound" || !callbackWorkerDrain)) throw new Error("Callback successor requires bound and original worker drain.");
  const captureExecution = callbackWorkerDrain ? deps.getExecutionFence : undefined;
  const callbackDispatch = deps.callbackDispatch;
  if (callbackDispatch !== undefined && (callbackDispatch !== "qualified" || !callbackSuccessor)) throw new Error("Callback dispatch requires qualified and original successor policy.");
  if (callbackWorkerDrain && typeof captureExecution !== "function") throw new Error("Callback worker execution capture is unavailable.");
  return async (action, query) => {
    let boundAction: GenerativeApps.GenerativeAppBoundAction | undefined;
    let handedOff:
      | GenerativeApps.GenerativeAppLiveSurface<GenerativeApps.TelegramBindLiveHandle>
      | undefined;
    try {
      const originalBinding = callbackSuccessor ? action.binding : undefined;
      const getBinding = () => callbackSuccessor ? originalBinding : action.binding;
      const successorEnabled = originalBinding !== undefined;
      if (callbackDispatch && action.promptKind === "selection") return false;
      const dispatchRequired = callbackDispatch && hasTelegramOrdinaryCallbackOrigin(action);
      const capturedExecution = dispatchRequired && captureExecution ? Reflect.apply(captureExecution, deps, [query]) : undefined;
      const originalDispatchCheck = capturedExecution?.assertCurrent, originalDispatchSignal = capturedExecution?.signal;
      const dispatchExecution = capturedExecution && typeof originalDispatchCheck === "function" && originalDispatchSignal instanceof AbortSignal ?
        Object.freeze({ signal: originalDispatchSignal, assertCurrent: () => Reflect.apply(originalDispatchCheck, capturedExecution, []) }) : undefined;
      const dispatch = dispatchRequired ? captureTelegramOrdinaryCallbackDispatch(action, query) : undefined;
      if (dispatchRequired && !dispatch) throw new Error("Telegram ordinary callback dispatch is unavailable.");
      if (dispatchRequired && (!dispatchExecution || typeof dispatchExecution.assertCurrent !== "function" || !(dispatchExecution.signal instanceof AbortSignal))) throw new Error("Callback dispatch execution is unavailable.");
      const invocation = dispatch?.takeInvocation?.();
      if (dispatchRequired && !invocation) throw new Error("Generative App callback invocation is unavailable.");
      // Only buttons emitted by a Generative App carry a binding. An unbound button is ordinary model text
      // (`std::map`, `a::b(c)`): malformed or uninstalled-app prompts fall through to the normal prompt plane.
      if (!getBinding()) {
        try {
          boundAction = GenerativeApps.parseGenerativeAppBoundAction(
            action.prompt,
          );
        } catch {
          return false;
        }
        if (
          boundAction &&
          !(await GenerativeApps.isGenerativeAppInstalled(
            deps.agentDir,
            boundAction.app,
          ))
        ) {
          boundAction = undefined;
        }
      } else {
        boundAction = GenerativeApps.parseGenerativeAppBoundAction(
          action.prompt,
        );
      }
      if (!boundAction) return false;
      if (successorEnabled && originalBinding.app !== boundAction.app) throw new Error("Generative App callback origin is unavailable.");
      deps.assertExecutionCurrent(query);
      const chatId = query.message?.chat?.id;
      const messageId = query.message?.message_id, threadId = query.message?.message_thread_id;
      if (typeof chatId !== "number" || typeof messageId !== "number") {
        throw new Error("Generative App callback target is unavailable.");
      }
      const target = Object.freeze({ chatId, ...(threadId !== undefined ? { threadId } : {}) });
      const liveSurfaces = deps.getLiveSurfaceRuntime?.();
      handedOff = liveSurfaces?.take(
        GenerativeApps.getTelegramBindLiveSurfaceKey(
          boundAction.app,
          deps.getActiveProfileName?.() ?? "default",
          {
            chatId,
            ...(threadId !== undefined ? { threadId } : {}),
          },
        ),
      );
      const execution = dispatchRequired ? dispatchExecution : captureExecution ? Reflect.apply(captureExecution, deps, [query]) : undefined;
      const originalExecutionCheck = execution?.assertCurrent;
      const assertResultExecutionCurrent = () => {
        deps.assertExecutionCurrent(query);
        if (originalExecutionCheck) Reflect.apply(originalExecutionCheck, execution, []);
      };
      const result = await GenerativeApps.invokeGenerativeApp({
        ...(invocation ? { callbackInvocation: invocation } : {}),
        ...(callbackWorkerDrain ? { callbackWorkerDrain: true } : {}),
        ...(successorEnabled ? { callbackBinding: originalBinding } : {}),
        agentDir: deps.agentDir,
        onOwnerObserved: deps.onOwnerObserved, recordRuntimeEvent: deps.recordRuntimeEvent,
        ...(callbackWorkerDrain ? (execution ? { execution } : {}) : deps.getExecutionFence(query)
          ? { execution: deps.getExecutionFence(query) }
          : {}),
        ...(boundAction.argument !== undefined
          ? { argument: boundAction.argument }
          : {}),
        ...(getBinding()?.app === boundAction.app
          ? {
              expectedGeneration: getBinding()!.generation,
              expectedRevision: getBinding()!.revision,
              assertCallbackOwner: getBinding()!.assertCurrent,
            }
          : {}),
        method: boundAction.method,
        app: boundAction.app,
      });
      assertResultExecutionCurrent();
      const successor = GenerativeApps.getGenerativeAppCallbackBinding(result);
      if (dispatch) {
        if (GenerativeApps.getGenerativeAppCallbackInvocationKind(successor, invocation) === "state-written") {
          if (!GenerativeApps.captureGenerativeAppCallbackOwner(successor)) throw new Error("Generative App callback result is unavailable.");
        } else if (!dispatch.captureReadOnlySuccessor?.(successor, invocation)) throw new Error("Generative App callback invocation successor is unavailable.");
      }
      const reply = deps.planOutput(result.output, {
        binding: successor,
      });
      if (handedOff && liveSurfaces) {
        try {
          await liveSurfaces.resume(handedOff, result);
          deps.assertExecutionCurrent(query);
          return "edit";
        } catch (error) {
          deps.recordRuntimeEvent("generative-app", error, {
            phase: "bound-action-live-edit-fallback",
            app: boundAction.app,
            method: boundAction.method,
          });
        }
      }
      if (result.viewMode === "edit" && (editMarkdownMessage || deps.editInteractiveMessage)) {
        let editFailed = false;
        try {
          const markup = reply.replyMarkup ?? { inline_keyboard: [] };
          if (editMarkdownMessage) await Reflect.apply(editMarkdownMessage, deps, [chatId, messageId, reply.markdown, markup, {
            assertLocalAuthority: assertResultExecutionCurrent,
          }]);
          else await deps.editInteractiveMessage!(chatId, messageId, reply.markdown, "markdown", markup);
        } catch (error) {
          editFailed = true;
          deps.recordRuntimeEvent("generative-app", error, {
            phase: "bound-action-edit-fallback",
            app: boundAction.app,
            method: boundAction.method,
          });
        }
        assertResultExecutionCurrent();
        if (!editFailed) return "edit";
      }
      assertResultExecutionCurrent();
      await deps.sendMarkdownReply(chatId, messageId, reply.markdown, {
        replyMarkup: reply.replyMarkup, target,
      });
      assertResultExecutionCurrent();
      return "new";
    } catch (error) {
      if (handedOff) deps.getLiveSurfaceRuntime?.()?.open(handedOff);
      deps.recordRuntimeEvent("generative-app", error, {
        phase: "bound-action",
        ...(boundAction
          ? { app: boundAction.app, method: boundAction.method }
          : {}),
      });
      throw error;
    }
  };
}

export interface TelegramAgentMessageToolRoutingRuntime {
  resolveAgentTarget: TelegramAgentTargetResolver;
  routeAgentMessage: TelegramAgentMessageRouter;
  canSendDirect: () => boolean;
}

export function createTelegramAgentMessageToolRoutingRuntime(deps: {
  ownsLeader: () => boolean;
  ownsDirectDelivery: () => boolean;
  isFollowerRegistered: () => boolean;
  getSourceTarget: () => TelegramTarget | undefined;
  getSourceThreadName: () => string | undefined;
  local: {
    resolveTarget: (
      selector: Parameters<TelegramAgentTargetResolver>[0],
      sourceTarget?: TelegramTarget,
    ) => Awaited<ReturnType<TelegramAgentTargetResolver>> | undefined;
    route: (input: {
      sourceTarget?: TelegramTarget;
      sourceThreadName?: string;
      message: Parameters<TelegramAgentMessageRouter>[0];
    }) => Promise<void>;
  };
  follower: {
    resolveTarget: TelegramAgentTargetResolver;
    routeMessage: TelegramAgentMessageRouter;
  };
}): TelegramAgentMessageToolRoutingRuntime {
  return {
    async resolveAgentTarget(selector) {
      if (!deps.ownsLeader()) return deps.follower.resolveTarget(selector);
      const target = deps.local.resolveTarget(selector, deps.getSourceTarget());
      if (!target) {
        throw new Error(
          "Telegram agent target is unavailable, ambiguous, or not live.",
        );
      }
      return target;
    },
    async routeAgentMessage(message) {
      if (!deps.ownsLeader()) return deps.follower.routeMessage(message);
      await deps.local.route({
        sourceTarget: deps.getSourceTarget(),
        sourceThreadName: deps.getSourceThreadName(),
        message,
      });
    },
    canSendDirect() {
      return deps.ownsDirectDelivery() || deps.isFollowerRegistered();
    },
  };
}

export interface TelegramAssistantOutputBindingRuntime<TTransportStamp> {
  runtime: Activity.TelegramAssistantOutputRuntime;
  observeEvent: (event: Activity.TelegramActivityEvent) => void;
  authority: Routing.TelegramAssistantOutputAuthorityRuntime<TTransportStamp>;
}

export function createTelegramAssistantOutputBindingRuntime<
  TTransportStamp,
>(deps: {
  authority: {
    getPreferredTarget: () =>
      | OutboundAttachments.TelegramQueuedOutboundAttachmentTurnView["target"]
      | undefined;
    getFallbackChatId: () => number | undefined;
    getTransportStamp: () => TTransportStamp;
    isTransportStampActive: (stamp: TTransportStamp) => boolean;
    ownsDirect: () => boolean;
    getDirectEpoch: () => number | string | undefined;
    isFollowerRegistered: () => boolean;
    getFollowerGeneration: () => string | undefined;
  };
  sender: Parameters<
    typeof OutboundHandlers.createTelegramAssistantOutputSender<TTransportStamp>
  >[0];
  waitForActivityIdle?: () => Promise<void>;
  prepareTelegramPreview?: () =>
    Activity.TelegramAssistantOutputPreparation | undefined;
  getActiveGuestQueryId?: () => string | undefined;
  getActiveTurn?: () => Queue.PendingTelegramTurn | undefined;
  enqueue?: Activity.TelegramActivityPublicationRuntime["enqueue"];
  recordRuntimeEvent: TelegramRuntimeEventRecorder;
}): TelegramAssistantOutputBindingRuntime<TTransportStamp> {
  const authority = Routing.createTelegramAssistantOutputAuthorityRuntime(
    deps.authority,
  );
  const sendOutput =
    OutboundHandlers.createTelegramAssistantOutputSender<TTransportStamp>(
      deps.sender,
    );
  const runtime = Activity.createTelegramAssistantOutputRuntime({
    ...authority,
    captureAuthority() {
      const captured = authority.captureAuthority();
      const turn = deps.getActiveTurn?.();
      return turn?.surface === "group" ? {
        ...captured,
        access: { requesterUserId: turn.requesterUserId, trustRole: turn.trustRole },
      } : captured;
    },
    enqueue: deps.enqueue,
    prepareSend: (event) =>
      event.source === "telegram" ? deps.prepareTelegramPreview?.() : undefined,
    async send(event, authority, isAuthorityActive) {
      await deps.waitForActivityIdle?.();
      if (!isAuthorityActive()) return;
      await sendOutput(event, authority, isAuthorityActive);
    },
    recordFailure(event, error) {
      deps.recordRuntimeEvent("proactive-push", error, {
        activityId: event.activityId,
        sequence: event.sequence,
        placement: event.placement,
      });
    },
  });
  return {
    runtime,
    authority,
    observeEvent(event) {
      // Guest queries have no ordinary chat target. Their own final sender handles the answer;
      // the missing target is not permission to project it to the connected companion.
      if (event.type === "assistant-segment" && !deps.getActiveGuestQueryId?.()) runtime.accept(event);
    },
  };
}

type TelegramAssistantOutputAuthority<TTransportStamp> = ReturnType<
  Routing.TelegramAssistantOutputAuthorityRuntime<TTransportStamp>["captureAuthority"]
>;

export interface TelegramBridgePublicationRuntime {
  enqueue: Activity.TelegramActivityPublicationRuntime["enqueue"];
  reserve: Activity.TelegramActivityPublicationRuntime["reserve"];
  hasPending: Activity.TelegramActivityPublicationRuntime["hasPending"];
  beginWork: Activity.TelegramActivityPublicationRuntime["beginWork"];
  hasUnconfirmed: Activity.TelegramActivityPublicationRuntime["hasUnconfirmed"];
  capture: () => {
    target?: Queue.TelegramQueueTarget;
    isCurrent: () => boolean;
  };
}

export interface TelegramActivityBindingRuntime {
  publicationRuntime: TelegramBridgePublicationRuntime;
  activityRuntime: Activity.TelegramActivityRuntime;
  activityVerbosityRuntime: ActivityVerbosity.TelegramActivityVerbosityRuntime;
  assistantOutputRuntime: Activity.TelegramAssistantOutputRuntime;
}

/** Compose public activity fanout, verbosity, and assistant output ordering. */
export function createTelegramActivityBindingRuntime<TTransportStamp>(deps: {
  generation: string;
  captureDrain?: () => (() => void) | undefined;
  assistantOutput: Omit<
    Parameters<
      typeof createTelegramAssistantOutputBindingRuntime<TTransportStamp>
    >[0],
    "waitForActivityIdle" | "enqueue"
  >;
  activityVerbosity: Omit<
    Parameters<
      typeof ActivityVerbosity.createTelegramActivityVerbosityRuntime<
        TelegramAssistantOutputAuthority<TTransportStamp>
      >
    >[0],
    "captureAuthority" | "isAuthorityActive" | "recordFailure" | "enqueue"
  >;
}): TelegramActivityBindingRuntime {
  const publication = Activity.createTelegramActivityPublicationRuntime({ captureDrain: deps.captureDrain });
  const assistantOutputBinding = createTelegramAssistantOutputBindingRuntime({
    ...deps.assistantOutput,
    enqueue: publication.enqueue,
  });
  const activityVerbosityRuntime =
    ActivityVerbosity.createTelegramActivityVerbosityRuntime({
      ...deps.activityVerbosity,
      enqueue: publication.enqueue,
      captureAuthority: assistantOutputBinding.authority.captureAuthority,
      isAuthorityActive: assistantOutputBinding.authority.isAuthorityActive,
      recordFailure(operation, event, error) {
        deps.assistantOutput.recordRuntimeEvent("activity", error, {
          operation,
          eventType: event.type,
          activityId: event.activityId,
        });
      },
    });
  const activityRuntime = Activity.createTelegramActivityBridgeRuntime({
    generation: deps.generation,
    captureDrain: deps.captureDrain,
    observeEvent(event) {
      assistantOutputBinding.observeEvent(event);
      // Technical disclosures belong to the operator, never to a shared chat.
      if ((event.target?.chatId ?? 0) >= 0) activityVerbosityRuntime.accept(event);
    },
    recordFailure(handlerId, event, error) {
      deps.assistantOutput.recordRuntimeEvent("activity", error, {
        handlerId,
        eventType: event.type,
        activityId: event.activityId,
      });
    },
  });
  return {
    activityRuntime: {
      ...activityRuntime,
      onSessionStart() {
        publication.reset();
        activityRuntime.onSessionStart?.();
      },
      onSessionShutdown() {
        publication.reset();
        activityRuntime.onSessionShutdown();
      },
    },
    activityVerbosityRuntime,
    assistantOutputRuntime: assistantOutputBinding.runtime,
    publicationRuntime: {
      enqueue: publication.enqueue,
      reserve: publication.reserve,
      hasPending: publication.hasPending,
      beginWork: publication.beginWork,
      hasUnconfirmed: publication.hasUnconfirmed,
      capture() {
        const authority = assistantOutputBinding.authority.captureAuthority();
        return {
          target: authority.target ? { ...authority.target } : undefined,
          isCurrent: () =>
            assistantOutputBinding.authority.isAuthorityActive(authority),
        };
      },
    },
  };
}

/** Fresh current work projection; a snapshot is not a cleanup grant or target-application ACK. */
export function createTelegramLiveTargetWorkObserver<TContext>(deps: {
  queue: Pick<Queue.TelegramQueueStateStore<TContext>, "getQueuedItems">;
  activeTurn: Pick<Queue.TelegramActiveTurnStore, "get">;
  lifecycle: Pick<
    Runtime.TelegramBridgeRuntime["lifecycle"],
    "hasDispatchPending" | "isCompactionInProgress" | "getActiveToolExecutions"
  >;
  isIdle(ctx: TContext): boolean;
  hasPendingMessages(ctx: TContext): boolean;
  hasPendingControl(): boolean;
  publication: Pick<
    TelegramBridgePublicationRuntime,
    "hasPending" | "hasUnconfirmed"
  >;
  activity: Pick<Activity.TelegramActivityRuntime, "hasPending">;
  delivery: Pick<
    ReturnType<typeof Delivery.createTelegramDeliveryLifecycleHooks>,
    "hasPendingTarget"
  >;
  api: Pick<TelegramApi.TelegramApiTargetActivityRuntime, "hasPendingTarget">;
}): (
  target: TelegramTarget & { threadId: number },
  ctx: TContext,
) => TelegramBusLiveRebindWorkState {
  return (target, ctx) => {
    const work = Queue.observeTelegramTargetQueueWork(
      target,
      deps.activeTurn.get(),
      deps.queue.getQueuedItems(),
    );
    const flags = [
      deps.isIdle(ctx),
      deps.hasPendingMessages(ctx),
      deps.lifecycle.hasDispatchPending(),
      deps.lifecycle.isCompactionInProgress(),
      deps.hasPendingControl(),
    ];
    const tools = deps.lifecycle.getActiveToolExecutions();
    const publication = deps.publication.hasPending(),
      unconfirmed = deps.publication.hasUnconfirmed?.(),
      activity = deps.activity.hasPending?.(),
      delivery = deps.delivery.hasPendingTarget(target),
      api = deps.api.hasPendingTarget(target);
    const unknown =
      work.unknown ||
      flags.some((flag) => typeof flag !== "boolean") ||
      !Number.isSafeInteger(tools) ||
      tools < 0 ||
      unconfirmed !== false ||
      [publication, activity, delivery, api].some(
        (flag) => typeof flag !== "boolean",
      );
    return {
      sessionBusy:
        flags[0] !== true || flags.slice(1).some(Boolean) || tools > 0,
      targetWork: work.protected,
      deliveryPending:
        publication === true ||
        activity === true ||
        delivery === true ||
        api === true,
      unknown,
    };
  };
}

interface TelegramCommandsAndToolsBindingDeps {
  pi: Pi.ExtensionAPI;
  handleInternalAction:
    Commands.TelegramSessionActionRuntime["handleInternalAction"];
  agentDir: string;
  configStore: Config.TelegramConfigStore;
  persistConfig: (config?: Config.TelegramConfig) => Promise<void>;
  setup: Setup.TelegramSetupGuard;
  activeTurnRuntime: Queue.TelegramActiveTurnStore<Queue.PendingTelegramTurn>;
  lockedPollingRuntime: Locks.TelegramLockedPollingRuntime<Pi.ExtensionContext>;
  stopPolling?: () => Promise<void | string>;
  getDisconnectThreadName?: () => string | undefined;
  onTransportChanged?: () => Promise<void> | void;
  /** Read the selected profile's canonical projection only after this connect published an approved envelope reset. */
  refreshProfileStateAfterReset?: () => Promise<void>;
  getStatusLines: (
    options?: Status.TelegramBridgeStatusLineOptions,
  ) => string[];
  buttonActionStore: OutboundHandlers.TelegramButtonActionStore;
  sendMarkdownReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    markdown: string,
    options?: {
      replyMarkup?: unknown;
      target?: { chatId: number; threadId?: number };
    },
  ) => Promise<number | undefined>;
  sendChannelMarkdownMessage: NonNullable<
    OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["sendChannelMarkdownMessage"]
  >;
  sendChannelMediaMessage: NonNullable<
    OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["sendChannelMediaMessage"]
  >;
  listChannelPosts: ChannelPosts.TelegramChannelPostJournalStore["list"];
  mutateChannelPost(input: {
    action: "edit" | "delete";
    operationId: string;
    mutationId: string;
    markdown?: string;
  }): Promise<ChannelPosts.TelegramChannelPostRecord>;
  callMultipart: OutboundHandlers.TelegramVoiceReplySenderDeps["sendMultipart"];
  getDefaultChatId: () => number | undefined;
  getDefaultTarget?: () => OutboundAttachments.TelegramQueuedOutboundAttachmentTurnView["target"];
  resolveAgentTarget?: OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["resolveAgentTarget"];
  routeAgentMessage?: OutboundAttachments.TelegramOutboundMessageToolRegistrationDeps["routeAgentMessage"];
  canSendDirect: () => boolean;
  authorizeOutboundTarget?: (
    chatId: number,
    threadId?: number,
  ) => OutboundAttachments.TelegramOutboundTargetVerdict;
  authorizeOutboundChannel?: (
    channel: number | string,
  ) => OutboundAttachments.TelegramOutboundTargetVerdict;
  setGenerativeAppLiveSurfaceRuntime?: (
    runtime:
      | GenerativeApps.GenerativeAppLiveSurfaceRuntime<GenerativeApps.TelegramBindLiveHandle>
      | undefined,
  ) => void;
  updateStatus: TelegramBridgeStatusUpdater;
  isStorageReady?: () => boolean;
  isContextCurrent: (ctx: Pi.ExtensionContext) => boolean;
  getSessionGeneration: () => number;
  connectionIntent: NonNullable<
    Commands.TelegramBridgeCommandRegistrationDeps["connectionIntent"]
  >;
  leadership?: Pick<Commands.TelegramBridgeCommandRegistrationDeps, "isConnected" | "requestLeadership">;
  connectThreadName?: Commands.TelegramBridgeCommandRegistrationDeps["connectThreadName"];
  groupHistory?: {
    buffer: GroupHistory.TelegramGroupHistoryToolDeps["buffer"];
    getActiveProfileName: () => string | undefined;
    getProfileAccess?: () => Config.TelegramProfileAccessConfig | undefined;
  };
  recordRuntimeEvent: TelegramRuntimeEventRecorder;
}

export function registerTelegramCommandsAndTools({
  pi,
  handleInternalAction,
  agentDir,
  configStore,
  persistConfig,
  setup,
  activeTurnRuntime,
  lockedPollingRuntime,
  stopPolling,
  getDisconnectThreadName,
  onTransportChanged,
  refreshProfileStateAfterReset,
  getStatusLines,
  buttonActionStore,
  sendMarkdownReply,
  sendChannelMarkdownMessage,
  sendChannelMediaMessage,
  listChannelPosts,
  mutateChannelPost,
  callMultipart,
  getDefaultChatId,
  getDefaultTarget,
  resolveAgentTarget,
  routeAgentMessage,
  canSendDirect,
  authorizeOutboundTarget,
  authorizeOutboundChannel,
  setGenerativeAppLiveSurfaceRuntime,
  recordRuntimeEvent,
  updateStatus,
  isStorageReady,
  isContextCurrent,
  getSessionGeneration,
  connectionIntent,
  connectThreadName,
  leadership,
  groupHistory,
}: TelegramCommandsAndToolsBindingDeps): void {
  GenerativeApps.registerTelegramBindTool(pi, {
    agentDir,
    onOwnerObserved: buttonActionStore.observeAppOwner,
    capturePublicationSource: buttonActionStore.capturePublicationSource,
    getActiveProfileName: configStore.getActiveProfileName,
    getActiveTurn: activeTurnRuntime.get,
    ...(setGenerativeAppLiveSurfaceRuntime
      ? { setLiveSurfaceRuntime: setGenerativeAppLiveSurfaceRuntime }
      : {}),
    isDeliveryHandleCurrent: Delivery.isTelegramDeliveryHandleCurrent,
    editView: (handle, view) =>
      Delivery.editTelegramView(
        handle as Delivery.TelegramDeliveryHandle,
        view as Delivery.TelegramDeliveryView,
      ),
    planOutput: OutboundHandlers.createTelegramOutboundReplyPlanner(
      buttonActionStore,
      Config.createTelegramConfigControls(configStore)
        .getAssistantRenderingMode,
      true,
      true,
    ),
    sendMarkdownReply,
    sendView: (view, options) =>
      Delivery.sendTelegramView(view as Delivery.TelegramDeliveryView, options),
    recordRuntimeEvent,
  });
  ChannelPosts.registerTelegramChannelPostMutationTool(pi, {
    mutate: mutateChannelPost,
  });
  ChannelPosts.registerTelegramChannelPostListTool(pi, {
    list: listChannelPosts,
  });
  OutboundAttachments.registerTelegramOutboundAttachmentTool(pi, {
    getActiveTurn: activeTurnRuntime.get,
    getDefaultChatId,
    getDefaultTarget,
    canSendDirect,
    sendMultipart: callMultipart,
    authorizeTarget: authorizeOutboundTarget,
    recordRuntimeEvent,
  });
  OutboundAttachments.registerTelegramOutboundMessageTool(pi, {
    getDefaultChatId,
    getDefaultTarget,
    getActiveTurn: activeTurnRuntime.get,
    resolveAgentTarget,
    routeAgentMessage,
    canSendDirect,
    authorizeTarget: authorizeOutboundTarget,
    authorizeChannel: authorizeOutboundChannel,
    planMessage: OutboundHandlers.createTelegramOutboundReplyPlanner(
      buttonActionStore,
      Config.createTelegramConfigControls(configStore)
        .getAssistantRenderingMode,
      true,
      true,
    ),
    sendMarkdownMessage: (chatId, markdown, options) =>
      sendMarkdownReply(chatId, undefined, markdown, options),
    sendChannelMarkdownMessage,
    sendChannelMediaMessage,
    recordRuntimeEvent,
  });
  if (groupHistory) {
    GroupHistory.registerTelegramGroupHistoryTool(pi, {
      buffer: groupHistory.buffer,
      getActiveTurn: activeTurnRuntime.get,
      getActiveProfileName: groupHistory.getActiveProfileName,
      getProfileAccess: groupHistory.getProfileAccess,
    });
  }
  const queueAgentConnectionContext = (connected: boolean): void => {
    pi.sendMessage(
      {
        customType: "telegram-connection-state",
        content: connected
          ? Prompts.TELEGRAM_CONNECTED_CONTEXT_MESSAGE
          : Prompts.TELEGRAM_DISCONNECTED_CONTEXT_MESSAGE,
        display: false,
      },
      { deliverAs: "nextTurn" },
    );
  };
  Commands.registerTelegramBridgeCommands(pi, {
    isStorageReady,
    handleInternalAction,
    promptForConfig: async (ctx, profileName) => {
      const nextProfileName = profileName ?? undefined;
      if (profileName && !Config.isValidTelegramProfileName(profileName)) {
        ctx.ui.notify(`Invalid Telegram profile name: ${profileName}`, "error");
        return;
      }
      const previousProfileName = configStore.getActiveProfileName();
      let setupConfigStore = configStore;
      let persistSetupConfig = persistConfig;
      if (!profileName) {
        if (previousProfileName !== nextProfileName) {
          await (stopPolling ?? lockedPollingRuntime.stop)();
        }
        configStore.activateProfile(undefined);
        await onTransportChanged?.();
      } else {
        const storedConfig = configStore.getStoredConfig();
        setupConfigStore = Config.createTelegramConfigStore({
          initialConfig: {
            ...storedConfig,
            profiles: {
              ...(storedConfig.profiles ?? {}),
              [profileName]: storedConfig.profiles?.[profileName] ?? {
                botToken: "",
              },
            },
          },
        });
        setupConfigStore.activateProfile(profileName);
        persistSetupConfig = async () => {
          try {
            if (previousProfileName !== profileName) {
              await (stopPolling ?? lockedPollingRuntime.stop)();
            }
            const profile = Config.getTelegramProfileFields(
              setupConfigStore.get(),
            );
            if (!profile) {
              throw new Error(
                `Telegram profile "${profileName}" has no token.`,
              );
            }
            await configStore.load();
            configStore.setProfile(profileName, profile);
            configStore.activateProfile(profileName);
            await onTransportChanged?.();
            await persistConfig(configStore.get());
          } catch (error) {
            await configStore.load().catch(() => undefined);
            configStore.activateProfile(previousProfileName);
            await onTransportChanged?.();
            throw error;
          }
        };
      }
      const runSetup = Setup.createTelegramSetupPromptRuntime({
        getConfig: setupConfigStore.get,
        setConfig: setupConfigStore.set,
        setupGuard: setup,
        getMe: TelegramApi.fetchTelegramBotIdentity,
        resolveBotToken: (value) =>
          Config.resolveTelegramBotToken(value, process.env),
        describeBotToken: (value) =>
          Config.getTelegramBotTokenDiagnostic(value, process.env),
        persistConfig: persistSetupConfig,
        startPolling: lockedPollingRuntime.start,
        updateStatus,
        recordRuntimeEvent,
      });
      const completion = await runSetup(ctx);
      if (completion.status === "success") {
        queueAgentConnectionContext(true);
        if (profileName) {
          ctx.ui.notify(
            `Profile "${profileName}" saved and connected.`,
            "info",
          );
        }
      }
    },
    getStatusLines,
    reloadConfig: configStore.load,
    hasBotToken: configStore.hasBotToken,
    getBotTokenDiagnostic: configStore.getBotTokenDiagnostic,
    startPolling: lockedPollingRuntime.start,
    recordConnectionEvent: (error, phase) =>
      recordRuntimeEvent("connection", error, { phase }),
    stopPolling: stopPolling ?? lockedPollingRuntime.stop,
    getDisconnectThreadName,
    queueAgentConnectionContext,
    updateStatus,
    isContextCurrent,
    getSessionGeneration,
    connectionIntent,
    ...leadership,
    ...(connectThreadName ? { connectThreadName } : {}),
    getProfileNames: () =>
      Config.getTelegramProfileNames(configStore.getStoredConfig()),
    getActiveProfileName: configStore.getActiveProfileName,
    activateDefaultProfileConfig: async (ctx, isCurrent) => {
      const previousProfileName = configStore.getActiveProfileName();
      await configStore.load();
      if (!isCurrent()) return;
      const selectedConfig = configStore.getStoredConfig();
      const selectedToken = configStore.getBotToken(Config.TELEGRAM_DEFAULT_PROFILE_NAME);
      if (!selectedToken) {
        const profileNames = Config.getTelegramProfileNames(selectedConfig);
        if (profileNames.length > 0) {
          return { profileNames, diagnostic: configStore.getBotTokenDiagnostic(Config.TELEGRAM_DEFAULT_PROFILE_NAME) };
        }
      }
      const isSelectionCurrent = (expectedProfile = previousProfileName) => {
        if (!isCurrent()) return false;
        if (configStore.getStoredConfig() !== selectedConfig ||
          configStore.getActiveProfileName() !== (expectedProfile === Config.TELEGRAM_DEFAULT_PROFILE_NAME ? undefined : expectedProfile) ||
          configStore.getBotToken(Config.TELEGRAM_DEFAULT_PROFILE_NAME) !== selectedToken)
          throw new Error("Telegram connection profile selection changed.");
        return true;
      };
      const selected = Config.TELEGRAM_DEFAULT_PROFILE_NAME;
      const reset = selectedToken || previousProfileName ? await lockedPollingRuntime.prepareConnection(ctx, isSelectionCurrent, {
        selected,
        outgoing: previousProfileName,
        ...(!selectedToken ? { inspectOnly: true } : {}),
      }) : false;
      if (!isSelectionCurrent()) return;
      if (previousProfileName) {
        await (stopPolling ?? lockedPollingRuntime.stop)();
        if (!isSelectionCurrent()) return;
      }
      configStore.activateProfile(undefined);
      if (!isSelectionCurrent(Config.TELEGRAM_DEFAULT_PROFILE_NAME)) return;
      if (reset) {
        if (!refreshProfileStateAfterReset) throw new Error("Telegram profile refresh after state reset is unavailable.");
        await refreshProfileStateAfterReset();
        if (!isSelectionCurrent(Config.TELEGRAM_DEFAULT_PROFILE_NAME)) return;
      }
      await onTransportChanged?.();
      isSelectionCurrent(Config.TELEGRAM_DEFAULT_PROFILE_NAME);
    },
    activateProfileConfig: async (ctx, profileName, isCurrent) => {
      const previousProfileName = configStore.getActiveProfileName();
      await configStore.load();
      if (!isCurrent()) return false;
      if (!Config.isValidTelegramProfileName(profileName)) return false;
      const storedConfig = configStore.getStoredConfig();
      if (!storedConfig.profiles?.[profileName]) return false;
      const selectedToken = configStore.getBotToken(profileName);
      const isSelectionCurrent = (expectedProfile = previousProfileName) => {
        if (!isCurrent()) return false;
        if (configStore.getStoredConfig() !== storedConfig ||
          configStore.getActiveProfileName() !== (expectedProfile === Config.TELEGRAM_DEFAULT_PROFILE_NAME ? undefined : expectedProfile) ||
          configStore.getBotToken(profileName) !== selectedToken)
          throw new Error("Telegram connection profile selection changed.");
        return true;
      };
      const outgoing = previousProfileName ?? Config.TELEGRAM_DEFAULT_PROFILE_NAME;
      const switching = outgoing !== profileName;
      const reset = selectedToken || switching ? await lockedPollingRuntime.prepareConnection(ctx, isSelectionCurrent, {
        selected: profileName,
        outgoing: switching ? outgoing : undefined,
        ...(!selectedToken ? { inspectOnly: true } : {}),
      }) : false;
      if (!isSelectionCurrent()) return false;
      if (switching) {
        await (stopPolling ?? lockedPollingRuntime.stop)();
        if (!isSelectionCurrent()) return false;
      }
      if (!configStore.activateProfile(profileName)) return false;
      if (!isSelectionCurrent(profileName)) return false;
      if (reset) {
        if (!refreshProfileStateAfterReset) throw new Error("Telegram profile refresh after state reset is unavailable.");
        await refreshProfileStateAfterReset();
        if (!isSelectionCurrent(profileName)) return false;
      }
      await onTransportChanged?.();
      return isSelectionCurrent(profileName);
    },
  });
}

interface TelegramLifecycleBindingDeps {
  pi: Pi.ExtensionAPI;
  publicationRuntime: TelegramBridgePublicationRuntime;
  activityRuntime: Activity.TelegramActivityRuntime;
  activityVerbosityRuntime?: ActivityVerbosity.TelegramActivityVerbosityRuntime;
  diagnostics?: { onSessionStart(): void; onSessionShutdown(): Promise<void> };
  assistantOutputRuntime: Pick<
    Activity.TelegramAssistantOutputRuntime,
    | "start"
    | "beginTurn"
    | "hasAdmittedTelegramIntermediate"
    | "waitForIdle"
    | "stop"
  >;
  sessionLifecycleRuntime: Lifecycle.TelegramSessionLifecycleHooks &
    Pick<Lifecycle.TelegramLifecycleRegistrationDeps, "onModelSelect">;
  configStore: Pick<
    Config.TelegramConfigStore,
    "get" | "getOutboundHandlers" | "hasBotToken" | "load"
  >;
  abort: Runtime.TelegramRuntimeAbortPort;
  typing: Runtime.TelegramRuntimeTypingPort;
  lifecycle: Runtime.TelegramRuntimeLifecyclePort;
  activeTurnRuntime: Queue.TelegramActiveTurnStore<Queue.PendingTelegramTurn>;
  telegramQueueStore: Queue.TelegramQueueStore<Pi.ExtensionContext>;
  modelSwitchController: Model.TelegramModelSwitchController<
    Pi.ExtensionContext,
    Model.ScopedTelegramModel<ActivePiModel>
  >;
  previewRuntime: Preview.TelegramAssistantPreviewRuntime<
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >;
  promptDispatchRuntime: Runtime.TelegramPromptDispatchRuntime<Pi.ExtensionContext>;
  deferredQueueDispatchRuntime: Queue.TelegramDeferredQueueDispatchRuntime<Pi.ExtensionContext>;
  modelContextAvailabilityRuntime: Prompts.TelegramModelContextAvailabilityRuntime;
  disconnectOnQuit?: () => Promise<unknown>;
  shutdownGenerativeAppLiveSurfaces?: () => void;
  resolveAutomaticThreadCleanupEnabled?: () => boolean | Promise<boolean>;
  buttonActionStore: OutboundHandlers.TelegramButtonActionStore;
  callMultipart: (...args: Parameters<TelegramApi.TelegramBridgeApiRuntime["callMultipart"]>) => Promise<unknown>;
  sendChatAction: NonNullable<
    OutboundHandlers.TelegramVoiceReplySenderDeps["sendChatAction"]
  >;
  sendRecordVoiceAction: NonNullable<
    OutboundHandlers.TelegramVoiceReplySenderDeps["sendRecordVoiceAction"]
  >;
  sendMarkdownReply: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["sendMarkdownReply"];
  sendAgentNotice: Replies.TelegramRenderedMessageRuntime<Keyboard.TelegramInlineKeyboardMarkup>["sendTextReply"];
  sendTextReply: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["sendTextReply"] &
    NonNullable<OutboundHandlers.TelegramVoiceReplySenderDeps["sendTextReply"]>;
  dispatchNextQueuedTelegramTurn: (ctx: Pi.ExtensionContext) => void;
  onSteerTurnEnd?: TelegramQueueBindingRuntime<Pi.ExtensionContext>["onTurnEnd"];
  releaseNativeSteerProtection?: TelegramQueueBindingRuntime<Pi.ExtensionContext>["releaseNativeSteerProtection"];
  onPromptHandedOff?: (
    turn: Queue.PendingTelegramTurn,
    ctx: Pi.ExtensionContext,
  ) => void;
  answerGuestQuery: TelegramApi.TelegramBridgeApiRuntime["answerGuestQuery"];
  editGuestInlineMessage?: TelegramApi.TelegramBridgeApiRuntime["editGuestInlineMessage"];
  deleteMessage: TelegramApi.TelegramBridgeApiRuntime["deleteMessage"];
  sendGuestReply: NonNullable<
    Queue.TelegramAgentEndHookRuntimeDeps<
      Queue.PendingTelegramTurn,
      Pi.ExtensionContext,
      Pi.AgentEndEvent["messages"][number],
      Keyboard.TelegramInlineKeyboardMarkup
    >["sendGuestReply"]
  >;
  editGuestReply?: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["editGuestReply"];
  stopGuestPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["stopGuestPlaceholder"];
  stopGroupPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["stopGroupPlaceholder"];
  deleteGroupPlaceholder?: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["deleteGroupPlaceholder"];
  activeToolFence?: TelegramActiveToolFence;
  preparePreviewDelivery?: Queue.TelegramAgentEndRuntimeDeps<Queue.PendingTelegramTurn>["preparePreviewDelivery"];
  finalizeMarkdownPreview: Queue.TelegramAgentEndHookRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    Pi.AgentEndEvent["messages"][number],
    Keyboard.TelegramInlineKeyboardMarkup
  >["finalizeMarkdownPreview"];
  proactivePushTargetGetter: () => Queue.TelegramQueueTarget | undefined;
  getAssistantRenderingMode: () => "rich" | "html";
  recordMessageOwnership?: (input: {
    chatId: number;
    messageId: number;
    target?: Queue.TelegramQueueTarget;
  }) => void;
  isStorageReady?: () => boolean;
  canSendAgentActivity: (ctx: Pi.ExtensionContext) => boolean;
  isSessionContextActive: (ctx: Pi.ExtensionContext) => boolean;
  getSessionGeneration?: () => number;
  isTurnTransportActive?: (turn: Queue.PendingTelegramTurn) => boolean;
  updateStatus: TelegramBridgeStatusUpdater;
  recordRuntimeEvent: TelegramRuntimeEventRecorder;
  /** Settled-session hint for owners that wait on agent idleness, such as old-tab cleanup after a live rebind. */
  onSessionSettled?: (ctx: Pi.ExtensionContext) => void;
}

export function registerTelegramLifecycleRuntimeHooks({
  pi,
  publicationRuntime,
  activityRuntime,
  activityVerbosityRuntime,
  diagnostics,
  assistantOutputRuntime,
  sessionLifecycleRuntime,
  configStore,
  abort,
  typing,
  lifecycle,
  activeTurnRuntime,
  telegramQueueStore,
  modelSwitchController,
  previewRuntime,
  promptDispatchRuntime,
  deferredQueueDispatchRuntime,
  modelContextAvailabilityRuntime,
  disconnectOnQuit,
  shutdownGenerativeAppLiveSurfaces,
  resolveAutomaticThreadCleanupEnabled,
  buttonActionStore,
  callMultipart,
  sendChatAction,
  sendRecordVoiceAction,
  sendMarkdownReply,
  sendTextReply,
  sendAgentNotice,
  dispatchNextQueuedTelegramTurn,
  onSteerTurnEnd,
  releaseNativeSteerProtection,
  onPromptHandedOff,
  answerGuestQuery,
  editGuestInlineMessage,
  deleteMessage,
  sendGuestReply,
  editGuestReply,
  stopGuestPlaceholder,
  stopGroupPlaceholder,
  deleteGroupPlaceholder,
  activeToolFence,
  preparePreviewDelivery,
  finalizeMarkdownPreview,
  proactivePushTargetGetter,
  getAssistantRenderingMode,
  recordMessageOwnership,
  canSendAgentActivity,
  isStorageReady,
  isSessionContextActive = () => true,
  getSessionGeneration,
  isTurnTransportActive,
  updateStatus,
  recordRuntimeEvent,
  onSessionSettled,
}: TelegramLifecycleBindingDeps): void {
  const baseAgentEndResetter = Runtime.createTelegramAgentEndResetter({
    abort,
    typing,
    clearActiveTurn: activeTurnRuntime.clear,
    resetToolExecutions: lifecycle.resetActiveToolExecutions,
    clearPendingModelSwitch: modelSwitchController.clearPendingSwitch,
    clearDispatchPending: lifecycle.clearDispatchPending,
  });
  const agentEndResetter = (): void => {
    try {
      baseAgentEndResetter();
    } finally {
      activeToolFence?.restore();
    }
  };
  const queuedAttachmentSender =
    OutboundAttachments.createTelegramQueuedOutboundAttachmentSender({
      sendMultipart: callMultipart,
      sendTextReply,
      recordRuntimeEvent,
    });
  const richAttachmentSender =
    OutboundAttachments.createTelegramRichOutboundAttachmentSender({
      sendMultipart: callMultipart,
      getRenderingMode: getAssistantRenderingMode,
      recordOwnership: recordMessageOwnership,
      recordRuntimeEvent,
    });
  const sendGuestAttachment = async (
    turn: Queue.PendingTelegramTurn,
    attachment: Queue.QueuedAttachment,
    caption?: string,
    options?: { isDeliveryActive?: () => boolean },
  ): Promise<void> => {
    const stagingTarget = proactivePushTargetGetter();
    const stagingChatId = stagingTarget?.chatId;
    if (stagingChatId === undefined) {
      throw new Error(
        "Guest attachment staging requires a paired Telegram chat",
      );
    }
    await OutboundAttachments.deliverTelegramGuestCachedAttachment({
      guestQueryId: turn.guestQueryId!,
      guestInlineMessageId: turn.guestInlineMessageId,
      editGuestInlineMessage,
      isDeliveryActive: options?.isDeliveryActive,
      stagingChatId,
      stagingTarget,
      attachment,
      caption,
      sendMultipart: (method, fields, fileField, path, name) =>
        callMultipart(method, fields, fileField, path, name, {
          assertAuthority() {
            if (options?.isDeliveryActive?.() === false) throw new Error("Guest attachment upload lost authority.");
          },
        }),
      answerGuestQuery: (guestQueryId, result) =>
        answerGuestQuery(guestQueryId, undefined, { result }),
      answerGuestText: (guestQueryId, text) =>
        answerGuestQuery(guestQueryId, text),
      fallbackText:
        caption ||
        "Telegram bridge could not deliver the requested attachment.",
      deleteMessage,
      recordRuntimeEvent,
    });
  };
  const outboundReplyPlanner =
    OutboundHandlers.createTelegramOutboundReplyPlanner(
      buttonActionStore,
      getAssistantRenderingMode,
      true,
      true,
    );
  const voiceReplySenderDeps = {
    execCommand: CommandTemplates.execCommandTemplate,
    sendMultipart: callMultipart,
    sendTextReply,
    sendChatAction,
    sendRecordVoiceAction,
    getHandlers: configStore.getOutboundHandlers,
    recordRuntimeEvent,
  };
  const outboundReplyArtifactSender =
    OutboundHandlers.createTelegramOutboundReplyArtifactSender(
      voiceReplySenderDeps,
    );
  const sendGuestVoiceReply = async (
    turn: Queue.PendingTelegramTurn,
    plan: OutboundHandlers.TelegramOutboundReplyPlan,
    caption?: string,
  ): Promise<void> => {
    const stagingTarget = proactivePushTargetGetter();
    const stagingChatId = stagingTarget?.chatId;
    if (stagingChatId === undefined) {
      throw new Error("Guest voice staging requires a paired Telegram chat");
    }
    const guestVoiceSender =
      OutboundHandlers.createTelegramOutboundReplyArtifactSender({
        ...voiceReplySenderDeps,
        sendChatAction: undefined,
        sendRecordVoiceAction: undefined,
        sendMultipart: async (
          _method,
          _fields,
          _fileField,
          filePath,
          fileName,
        ) => {
          try {
            await OutboundAttachments.deliverTelegramGuestCachedAttachment({
              guestQueryId: turn.guestQueryId!,
              stagingChatId,
              stagingTarget,
              attachment: { path: filePath, fileName },
              caption,
              sendMultipart: callMultipart,
              answerGuestQuery: (guestQueryId, result) =>
                answerGuestQuery(guestQueryId, undefined, { result }),
              answerGuestText: (guestQueryId, text) =>
                answerGuestQuery(guestQueryId, text),
              fallbackText:
                caption || "Telegram bridge could not deliver the voice reply.",
              deleteMessage,
              recordRuntimeEvent,
            });
          } catch (error) {
            recordRuntimeEvent("delivery", error, {
              phase: "guest-voice-answer",
              guestQueryId: turn.guestQueryId,
            });
          }
          return {};
        },
      });
    await guestVoiceSender(
      turn,
      {
        ...plan,
        ...(plan.voiceReplies?.length
          ? { voiceReplies: [plan.voiceReplies[0]!] }
          : {}),
      },
      { replyToPrompt: false },
    );
  };
  let pendingFinalPublication:
    | {
        turn: Queue.PendingTelegramTurn;
        completedAnswer?: Queue.TelegramAgentEndAssistantResult;
        reservation?: Activity.TelegramActivityPublicationReservation;
      }
    | undefined;
  const cancelPendingFinalPublication = (): void => {
    pendingFinalPublication?.reservation?.cancel();
    pendingFinalPublication = undefined;
  };
  const recordPublicationFailure = (error: unknown): void => {
    recordRuntimeEvent("delivery", error, {
      phase: "agent-end-background-delivery",
    });
  };
  const scheduleActiveTurnDelivery = (task: () => Promise<void>): Promise<void> =>
    publicationRuntime.enqueue(task).catch(recordPublicationFailure);
  const agentHookDeps: Queue.TelegramAgentLifecycleHooksRuntimeDeps<
    Queue.PendingTelegramTurn,
    Pi.ExtensionContext,
    unknown,
    Keyboard.TelegramInlineKeyboardMarkup
  > = {
    setAbortHandler: Runtime.createTelegramContextAbortHandlerSetter(abort),
    getQueuedItems: telegramQueueStore.getQueuedItems,
    hasPendingDispatch: lifecycle.hasDispatchPending,
    hasActiveTurn: activeTurnRuntime.has,
    resetToolExecutions: lifecycle.resetActiveToolExecutions,
    resetPendingModelSwitch: modelSwitchController.clearPendingSwitch,
    setQueuedItems: telegramQueueStore.setQueuedItems,
    clearDispatchPending: lifecycle.clearDispatchPending,
    setFoldQueuedPromptsIntoHistory: lifecycle.setFoldQueuedPromptsIntoHistory,
    setActiveTurn: activeTurnRuntime.set,
    onPromptHandedOff: (turn, ctx) => {
      activeToolFence?.narrowForTurn(turn);
      assistantOutputRuntime.beginTurn();
      onPromptHandedOff?.(turn, ctx);
    },
    createPreviewState: previewRuntime.resetState,
    startTypingLoop: (ctx) => {
      const turn = activeTurnRuntime.get();
      promptDispatchRuntime.startTypingLoop(ctx, turn?.chatId, {
        target: turn?.target,
      });
    },
    updateStatus,
    getActiveTurn: activeTurnRuntime.get,
    loadConfig: configStore.load,
    extractAssistant: Replies.extractRunAssistantMessage,
    isAssistantAlreadyPublished: (assistant) =>
      !!assistant.text &&
      assistantOutputRuntime.hasAdmittedTelegramIntermediate(assistant.text),
    getFoldQueuedPromptsIntoHistory:
      lifecycle.shouldFoldQueuedPromptsIntoHistory,
    resetRuntimeState: agentEndResetter,
    isSessionActive: isSessionContextActive,
    isTurnTransportActive,
    waitForTypingIdle: typing.waitForIdle,
    dispatchNextQueuedTelegramTurn,
    requestDeferredDispatchNextQueuedTelegramTurn:
      deferredQueueDispatchRuntime.request,
    scheduleActiveTurnDelivery,
    reserveActiveTurnDelivery() {
      const pending = pendingFinalPublication;
      pendingFinalPublication = undefined;
      const matches = pending?.turn === activeTurnRuntime.get();
      if (!matches) pending?.reservation?.cancel();
      const reservation = (matches ? pending?.reservation : undefined) ?? publicationRuntime.reserve();
      return {
        schedule: (task) => reservation.publish(task).catch(recordPublicationFailure),
        cancel: reservation.cancel,
      };
    },
    preparePreviewDelivery,
    preparePreviewClear: previewRuntime.prepareClear,
    clearPreview: previewRuntime.clear,
    setPreviewPendingText: previewRuntime.setPendingText,
    finalizeMarkdownPreview,
    sendMarkdownReply,
    sendTextReply,
    sendQueuedAttachments: queuedAttachmentSender,
    sendRichAttachmentReply: richAttachmentSender,
    answerGuestQuery,
    sendGuestReply,
    editGuestReply,
    stopGuestPlaceholder,
    stopGroupPlaceholder,
    deleteGroupPlaceholder,
    sendGuestAttachment,
    sendGuestVoiceReply,
    planOutboundReply: outboundReplyPlanner,
    sendOutboundReplyArtifacts: outboundReplyArtifactSender,
    recordRuntimeEvent,
    getActiveToolExecutions: lifecycle.getActiveToolExecutions,
    setActiveToolExecutions: lifecycle.setActiveToolExecutions,
    triggerPendingModelSwitchAbort: modelSwitchController.triggerPendingAbort,
  };
  const agentLifecycleHooks = Queue.createTelegramAgentLifecycleHooks(agentHookDeps);
  // Finish the Telegram reply, not the enclosing agent run. Its abort, tools, typing and queue stay live.
  const deliverBeforeNativeFollowUp = Queue.createTelegramAgentEndHook({
    ...agentHookDeps,
    resetRuntimeState() {
      activeTurnRuntime.clear();
      activityRuntime.onNativeFollowUp();
    },
    waitForTypingIdle: undefined,
    requestDeferredDispatchNextQueuedTelegramTurn() {},
  });
  const agentStartWithDedupReset = Lifecycle.createAgentStartDedupHook(
    agentLifecycleHooks.onAgentStart,
    Replies.resetTransportReplyDedup,
    scheduleActiveTurnDelivery,
  );
  let uiPromptActive = false;
  const startAgentActivityTypingLoop = (ctx: Pi.ExtensionContext): boolean => {
    if (uiPromptActive || !canSendAgentActivity(ctx)) return false;
    const turn = activeTurnRuntime.get();
    const target = turn?.target ?? proactivePushTargetGetter();
    return (
      promptDispatchRuntime.startTypingLoop(
        ctx,
        turn?.chatId ?? target?.chatId,
        { target, ensure: true },
      ) !== false
    );
  };
  const startActiveTurnTypingLoop = (ctx: Pi.ExtensionContext): void => {
    if (uiPromptActive) return;
    const turn = activeTurnRuntime.get();
    promptDispatchRuntime.startTypingLoop(ctx, turn?.chatId, {
      target: turn?.target,
      ensure: true,
    });
  };
  let observedAutomaticCompaction = false;
  let agentWorkActive = false;
  let localRun: { authority: ReturnType<TelegramBridgePublicationRuntime["capture"]>; failure?: string } | undefined;
  const prepareCompactionNotice = (
    text: string,
    ctx: Pi.ExtensionContext,
  ): (() => Promise<void>) => {
    const authority = publicationRuntime.capture();
    const turn = activeTurnRuntime.get();
    const selectedTarget = turn?.target ?? authority.target;
    const target = selectedTarget ? { ...selectedTarget } : undefined;
    const replyToMessageId = turn?.replyToMessageId;
    return async () => {
      if (!target || !isSessionContextActive(ctx) || !authority.isCurrent())
        return;
      if (turn && isTurnTransportActive?.(turn) === false) return;
      try {
        await sendMarkdownReply(target.chatId, replyToMessageId, text, {
          target,
        });
      } catch (error) {
        recordRuntimeEvent("delivery", error, { phase: "compaction-notice" });
      }
    };
  };
  const sendCompactionNotice = (
    text: string,
    ctx: Pi.ExtensionContext,
  ): void => {
    void scheduleActiveTurnDelivery(prepareCompactionNotice(text, ctx));
  };
  const compactionObserver = Lifecycle.createTelegramCompactionObserverRuntime({
    isContextActive: isSessionContextActive,
    setCompactionInProgress: lifecycle.setCompactionInProgress,
    updateStatus,
    startTypingLoop: startAgentActivityTypingLoop,
    stopTypingLoop: typing.stop,
    requestDeferredDispatchNextQueuedTelegramTurn:
      deferredQueueDispatchRuntime.request,
    dispatchNextQueuedTelegramTurn,
    recordRuntimeEvent,
    onCompactionAbandoned: () => {
      observedAutomaticCompaction = false;
      activityRuntime.onCompactionAbandoned();
    },
  });
  const messageActivityTypingHooks =
    Lifecycle.createTelegramMessageActivityTypingHooks({
      hasActiveTurn: activeTurnRuntime.has,
      isContextActive: isSessionContextActive,
      getSessionGeneration,
      startTypingLoop: startActiveTurnTypingLoop,
      onMessageStart: previewRuntime.onMessageStart,
      onMessageUpdate: previewRuntime.onMessageUpdate,
      recordRuntimeEvent,
    });
  const messageActivityHooks = messageActivityTypingHooks;
  const bindSurface = (services: Lifecycle.TelegramSessionLifecycleHooks): Lifecycle.TelegramSessionLifecycleHooks => ({
    async onSessionStart(event, ctx) {
      activeToolFence?.restore();
      buttonActionStore.clear?.();
      diagnostics?.onSessionStart();
      localRun = undefined;
      agentWorkActive = false;
      agentLifecycleHooks.clearRetainedAgentEnd();
      cancelPendingFinalPublication();
      previewRuntime.invalidate();
      assistantOutputRuntime.start();
      activityRuntime.onSessionStart?.();
      activityVerbosityRuntime?.reset();
      modelContextAvailabilityRuntime.reconcile();
      await services.onSessionStart(event, ctx);
    },
    async onSessionShutdown(event, ctx) {
      const generation = getSessionGeneration?.();
      const isCurrent = () => (!getSessionGeneration || Object.is(getSessionGeneration(), generation)) && isSessionContextActive(ctx);
      if (!isCurrent()) return;
      releaseNativeSteerProtection?.(deferredQueueDispatchRuntime.getGeneration());
      activeToolFence?.restore();
      buttonActionStore.clear?.();
      const buttonsStopped = buttonActionStore.waitForPublicationIdle?.();
      const diagnosticsStopped = diagnostics?.onSessionShutdown();
      shutdownGenerativeAppLiveSurfaces?.();
      localRun = undefined;
      agentLifecycleHooks.clearRetainedAgentEnd();
      activityRuntime.onSessionShutdown();
      activityVerbosityRuntime?.reset();
      assistantOutputRuntime.stop();
      observedAutomaticCompaction = false;
      agentWorkActive = false;
      cancelPendingFinalPublication();
      uiPromptActive = false;
      compactionObserver.onSessionShutdown();
      const stopped = await Promise.allSettled([diagnosticsStopped, buttonsStopped]);
      for (const outcome of stopped) if (outcome.status === "rejected") throw outcome.reason;
      if (!isCurrent()) return;
      if (event.reason === "quit" && disconnectOnQuit) {
        try {
          const automaticCleanupEnabled =
            (await resolveAutomaticThreadCleanupEnabled?.()) ?? true;
          if (!isCurrent()) return;
          if (automaticCleanupEnabled) await disconnectOnQuit();
        } catch (error) {
          recordRuntimeEvent("session", error, {
            phase: "automatic-disconnect-on-quit",
          });
        }
      }
      if (!isCurrent()) return;
      await services.onSessionShutdown(event, ctx);
    },
  });
  Lifecycle.registerTelegramLifecycleHooks(pi, {
    isSessionActive: ctx => isSessionContextActive(ctx) && isStorageReady?.() !== false,
    onModelSelect: sessionLifecycleRuntime.onModelSelect,
    ...agentLifecycleHooks,
    ...(onSteerTurnEnd ? {
      onTurnEnd(event: Pi.TurnEndEvent, ctx: Pi.ExtensionContext) {
        const result = onSteerTurnEnd(event, ctx);
        return result ? { ...result, entries: [...event.entries, ...(result.entries ?? [])] } : undefined;
      },
    } : {}),
    onInput(event) {
      activityRuntime.recordInputSource(event.source ?? "unknown");
    },
    ...(sessionLifecycleRuntime.bindSessionSurface?.(bindSurface) ?? bindSurface(sessionLifecycleRuntime)),
    async onSessionBeforeCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const shouldNotify = !(lifecycle.isCompactionInProgress?.() ?? false);
      if (shouldNotify) observedAutomaticCompaction = true;
      activityRuntime.onCompactionStart(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionBeforeCompact(event, ctx);
      if (shouldNotify)
        sendCompactionNotice(
          Commands.TELEGRAM_COMPACTION_STARTED_MARKDOWN,
          ctx,
        );
    },
    async onSessionCompact(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      activityRuntime.onCompactionEnd(Pi.getSessionCompactionReason(event));
      compactionObserver.onSessionCompact(event, ctx);
      if (observedAutomaticCompaction) {
        observedAutomaticCompaction = false;
        sendCompactionNotice(
          Commands.TELEGRAM_COMPACTION_COMPLETED_MARKDOWN,
          ctx,
        );
      }
    },
    async onSessionCompactFailed(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const shouldNotify = observedAutomaticCompaction;
      compactionObserver.onSessionCompactFailed(event, ctx);
      if (!shouldNotify) return;
      const notice = event.aborted
        ? "**⚠️ Compaction cancelled.**"
        : "**⚠️ Compaction failed.**";
      sendCompactionNotice(notice, ctx);
    },
    async onAgentStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const generation = getSessionGeneration?.();
      // Pin the original operator destination across automatic retries, never a later connection.
      if (!agentWorkActive) localRun = { authority: publicationRuntime.capture() };
      agentWorkActive = true;
      cancelPendingFinalPublication();
      await agentStartWithDedupReset(event, ctx);
      if (!isSessionContextActive(ctx) || (getSessionGeneration && !Object.is(getSessionGeneration(), generation))) return;
      const turn = activeTurnRuntime.get();
      if (turn) localRun = undefined;
      activityRuntime.onAgentStart(turn?.target, turn?.replyToMessageId);
      startAgentActivityTypingLoop(ctx);
    },
    async onToolExecutionStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      agentLifecycleHooks.onToolExecutionStart();
      activityRuntime.onToolStart({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
    },
    onToolExecutionUpdate(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      activityRuntime.onToolUpdate({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        update: event.partialResult,
      });
    },
    async onToolExecutionEnd(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      activityRuntime.onToolEnd({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        result: event.result,
        isError: event.isError,
      });
      agentLifecycleHooks.onToolExecutionEnd(event, ctx);
    },
    async onMessageStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      const pending = pendingFinalPublication;
      if (event.message.role === "user" && pending?.completedAnswer && pending.turn === activeTurnRuntime.get()) {
        try {
          await deliverBeforeNativeFollowUp({ messages: [] }, ctx, pending.completedAnswer);
        } finally {
          // Equal-text suppression may need no publication task; don't leave its FIFO slot blocking the next answer.
          if (pendingFinalPublication === pending) cancelPendingFinalPublication();
        }
        if (!isSessionContextActive(ctx)) return;
        if (!activeTurnRuntime.has() && pending.turn.surface !== "group" && !pending.turn.guestQueryId)
          localRun = { authority: publicationRuntime.capture() };
      }
      await messageActivityHooks.onMessageStart(event, ctx);
    },
    async onMessageUpdate(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      if (event.assistantMessageEvent) {
        activityRuntime.onAssistantEvent(
          event.assistantMessageEvent as Activity.TelegramAssistantStreamEvent,
        );
      }
      await messageActivityHooks.onMessageUpdate(event, ctx);
    },
    onMessageEnd(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      if (event.message.role === "assistant") {
        previewRuntime.seal();
        activityRuntime.onAssistantMessageEnd(event.message.stopReason);
      }
      if (event.message.role !== "assistant") return;
      const turn = activeTurnRuntime.get();
      if (!turn) return;
      if (pendingFinalPublication?.turn !== turn) cancelPendingFinalPublication();
      const reason = event.message.stopReason;
      if (reason === "aborted" || reason === "toolUse") {
        if (pendingFinalPublication) pendingFinalPublication.completedAnswer = undefined;
        return;
      }
      const assistant = Replies.extractLatestAssistantMessageText([event.message]);
      const reserve = !turn.guestQueryId && (!!assistant.text || reason === "error" || turn.queuedAttachments.length > 0);
      // A guest answer and an empty stop still close the original input. Neither needs to reserve
      // a spot in the ordinary reply FIFO merely to keep the next user's answer out of that turn.
      if (!reserve && reason !== "stop" && !pendingFinalPublication) return;
      const pending = pendingFinalPublication ??= { turn };
      if (reserve) pending.reservation ??= publicationRuntime.reserve();
      pending.completedAnswer = reason === "stop" ? (assistant.text ? assistant : pending.completedAnswer ?? assistant) : undefined;
    },
    onUiPromptStart(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      uiPromptActive = true;
      typing.stop();
      activityRuntime.onUiPromptStart(event.kind, event.title);
      updateStatus(ctx);
    },
    onUiPromptEnd(_event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      uiPromptActive = false;
      activityRuntime.onUiPromptEnd();
      if (agentWorkActive || lifecycle.isCompactionInProgress()) {
        startAgentActivityTypingLoop(ctx);
      }
      updateStatus(ctx);
    },
    async onAgentEnd(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      if (
        pendingFinalPublication &&
        pendingFinalPublication.turn !== activeTurnRuntime.get()
      ) {
        cancelPendingFinalPublication();
        return;
      }
      if (!pendingFinalPublication?.reservation) pendingFinalPublication = undefined;
      if (localRun && !activeTurnRuntime.has()) {
        const last = event.messages.findLast(message => message.role === "assistant");
        localRun.failure = last?.role === "assistant" && last.stopReason === "error"
          ? Queue.formatTelegramAgentFailure(last.errorMessage) : undefined;
      }
      activityRuntime.onAgentEnd();
      await agentLifecycleHooks.onAgentEnd(event, ctx);
    },
    async onAgentSettled(event, ctx) {
      if (!isSessionContextActive(ctx)) return;
      releaseNativeSteerProtection?.(deferredQueueDispatchRuntime.getGeneration());
      const run = localRun;
      localRun = undefined;
      const target = run?.authority.target, failure = run?.failure;
      if (failure && target && target.chatId > 0 && !activeTurnRuntime.has() && !Queue.isAbortedSettlement(event)) {
        const current = () => isSessionContextActive(ctx) && run.authority.isCurrent();
        void scheduleActiveTurnDelivery(async () => {
          if (!current()) return;
          await sendAgentNotice(target.chatId, undefined, failure, {
            target, parseMode: "HTML",
            assertLocalAuthority() {
              if (!current()) throw new Error("Agent failure notice lost its original destination.");
            },
          });
        });
      }
      const pending = pendingFinalPublication;
      try {
        await agentLifecycleHooks.onAgentSettled(event, ctx);
      } finally {
        if (pendingFinalPublication === pending)
          cancelPendingFinalPublication();
      }
      if (!isSessionContextActive(ctx)) return;
      agentWorkActive = false;
      activityRuntime.onAgentSettled();
      modelContextAvailabilityRuntime.reconcile();
      onSessionSettled?.(ctx);
    },
    onBeforeAgentStart: Prompts.createTelegramProactiveBeforeAgentStartHook({
      reconcileAvailability: modelContextAvailabilityRuntime.reconcile,
      isAvailable: canSendAgentActivity,
      getHandlerContext(ctx) {
        if (!isSessionContextActive(ctx)) return undefined;
        // A dispatched prompt remains in the queue until agent_start consumes it.
        const pending = lifecycle.hasDispatchPending() ? telegramQueueStore.getQueuedItems()[0] : undefined;
        const active = activeTurnRuntime.get();
        if (active?.guestQueryId !== undefined || pending?.guestQueryId !== undefined) return undefined;
        const { inboundHandlers, attachmentHandlers, outboundHandlers, handlerSetup } = configStore.get();
        return { inboundHandlers, attachmentHandlers, outboundHandlers, handlerSetup };
      },
    }),
  });
}
