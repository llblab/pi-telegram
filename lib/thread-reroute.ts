/**
 * Telegram unbound-Thread rerouting
 * Zones: telegram routing, thread ownership, temporary tabs
 * Owns the pending reroute chooser, temporary-tab lifecycle and cleanup, cancellation and historical-input review and reroute callbacks
 * Excludes command, prompt, guest and topic-lifecycle routing, which stay in the inbound route
 */

import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as Bus from "./bus.ts";
import * as Commands from "./commands.ts";
import type {
  TelegramForwardedTabJournalScope,
  TelegramUpdateJournalRoutingChooser,
  TelegramUpdateJournalRoutingInput,
  TelegramUpdateJournalAbandonedPendingEvidence,
} from "./journal.ts";
import * as Media from "./media.ts";
import * as Menu from "./menu.ts";
import * as PromptTemplates from "./prompt-templates.ts";
import * as Queue from "./queue.ts";
import { escapeHtml } from "./rendering.ts";
import * as Replies from "./replies.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import * as TelegramApi from "./telegram-api.ts";
import * as ThreadLiveRebind from "./thread-live-rebind.ts";
import type { TelegramRoutedMessage } from "./thread-live-rebind.ts";
import * as ThreadNaming from "./thread-naming.ts";
import * as ThreadReconciler from "./thread-reconciler.ts";
import * as Turns from "./turns.ts";
import * as Threads from "./threads.ts";
import * as Updates from "./updates.ts";

function getContextCwd(ctx: unknown): string | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const cwd = (ctx as { cwd?: unknown }).cwd;
  return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
}

export function getLeaderTopicProfileKey(
  ctx: unknown,
  instanceId: string | undefined,
): string | undefined {
  const cwd = getContextCwd(ctx);
  if (cwd) return `cwd:${cwd}`;
  return instanceId ? `leader:${instanceId}` : undefined;
}

export function isCurrentLeaderTopicRecord(
  record: Threads.TelegramTopicTargetRecord,
  profileKey: string | undefined,
  instanceId: string | undefined,
): boolean {
  if (instanceId && record.instanceId === instanceId) return true;
  return !!profileKey && record.profileKey === profileKey;
}

export const TELEGRAM_UNBOUND_REROUTE_CALLBACK_PREFIX = "reroute:";

const TELEGRAM_UNBOUND_REROUTE_RESTORE_MENU_CALLBACK_PREFIX = "rerouterestore:";

const TELEGRAM_UNBOUND_REROUTE_MENU_CALLBACK_PREFIX = "reroutemenu:";

const TELEGRAM_UNBOUND_REROUTE_ROOT_CALLBACK_PREFIX = "rerouteroot:";

const TELEGRAM_UNBOUND_REROUTE_NEW_SLOT_CALLBACK_PREFIX = "reroutenew:";

export const TELEGRAM_UNBOUND_REROUTE_CANCEL_CALLBACK_PREFIX = "reroutecancel:";

const TELEGRAM_PENDING_CANCELLATION_REVIEW_PREFIX = "reroutecancel:review:";

const TELEGRAM_RETIRED_HISTORICAL_REVIEW_PREFIX = "reroutecancel:history:";

function formatTelegramUnboundRerouteCallbackData(
  rerouteId: string,
  threadId: number,
): string {
  return `${TELEGRAM_UNBOUND_REROUTE_CALLBACK_PREFIX}${rerouteId}:${threadId}`;
}

function formatTelegramUnboundRerouteRestoreMenuCallbackData(
  rerouteId: string,
): string {
  return `${TELEGRAM_UNBOUND_REROUTE_RESTORE_MENU_CALLBACK_PREFIX}${rerouteId}`;
}

function formatTelegramUnboundRerouteNewSlotCallbackData(
  rerouteId: string,
  threadId: number,
): string {
  return `${TELEGRAM_UNBOUND_REROUTE_NEW_SLOT_CALLBACK_PREFIX}${rerouteId}:${threadId}`;
}

export function parseTelegramUnboundRerouteRestoreMenuCallbackData(
  data: string | undefined,
): { rerouteId: string; restore: boolean; root: boolean } | undefined {
  const match = data?.match(
    /^(rerouterestore|reroutemenu|rerouteroot):([a-z0-9]+)$/,
  );
  const rerouteId = match?.[2];
  return rerouteId
    ? {
        rerouteId,
        restore: match?.[1] === "rerouterestore",
        root: match?.[1] === "rerouteroot",
      }
    : undefined;
}

function parseTelegramUnboundRerouteCallbackData(
  data: string | undefined,
): { rerouteId: string; threadId: number; useNewSlot: boolean } | undefined {
  const match = data?.match(/^(reroute|reroutenew):([a-z0-9]+):(\d+)$/);
  const prefix = match?.[1];
  const rerouteId = match?.[2];
  const threadId = Number(match?.[3]);
  if (!prefix || !rerouteId || !Number.isSafeInteger(threadId))
    return undefined;
  return { rerouteId, threadId, useNewSlot: prefix === "reroutenew" };
}

export function getTelegramThreadRecordLabel(
  record: Threads.TelegramTopicTargetRecord,
  getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"],
): string {
  return (
    getDisplayTitle?.(record.target) ??
    ThreadNaming.getTelegramRestoredThreadName(record, record.slot ?? "")
  );
}

function isTelegramLiveThreadTarget(
  record: Threads.TelegramTopicTargetRecord,
  liveTargets: readonly Queue.TelegramQueueTarget[] | undefined,
): boolean {
  if (!liveTargets) return record.status === "active";
  return liveTargets.some(
    (target) =>
      target.chatId === record.target.chatId &&
      target.threadId === record.target.threadId,
  );
}

export function getTelegramRoutableThreadRecords(
  records: readonly Threads.TelegramTopicTargetRecord[],
  liveTargets: readonly Queue.TelegramQueueTarget[] | undefined,
): Threads.TelegramTopicTargetRecord[] {
  return records.filter(
    (record) =>
      record.status === "active" &&
      isTelegramLiveThreadTarget(record, liveTargets),
  );
}

/**
 * Owner inputs that stayed in All while their chooser moved to a routing tab: a menu-picked command arrives
 * threadless, whereas a typed All input already opens its own tab and leaves with it.
 */
function getTelegramAllTabSourceMessageIds(
  messages: readonly Partial<TelegramRoutedMessage>[],
  chatId: number,
): number[] {
  return messages.flatMap((message) =>
    message.chat?.type === "private" &&
    message.chat.id === chatId &&
    message.message_thread_id === undefined &&
    message.from?.is_bot === false &&
    Number.isSafeInteger(message.message_id) &&
    message.message_id! > 0
      ? [message.message_id!]
      : [],
  );
}

/** Failure retains the source for recovery; Threaded Mode never emits a fallback answer into All. */
export const TELEGRAM_THREADED_ROUTING_UNAVAILABLE_ERROR =
  "All is input-only in Threaded Mode; a routing Thread could not be prepared.";

/** What a route chooser moves: `<code>/name</code>` for a command, otherwise "this message". */
function formatTelegramRouteSubject(command?: string): string {
  return command ? `<code>/${escapeHtml(command)}</code>` : "this message";
}

/** Root chooser heading; the buttons themselves name each available action. */
function formatTelegramTemporaryThreadChooserText(command?: string): string {
  return [
    `<b>🚦 Route ${formatTelegramRouteSubject(command)}:</b>`,
    "",
    "<i>The choice expires in 60 minutes.</i>",
  ].join("\n");
}

/** The message field holding a Telegram file (`file_id`, directly or in a size array), named by Telegram itself. */
function findTelegramMessageFileField(
  fields: Record<string, unknown>,
): string | undefined {
  const hasFileId = (value: unknown): boolean =>
    !!value &&
    typeof value === "object" &&
    typeof (value as { file_id?: unknown }).file_id === "string";
  return Object.keys(fields).find((key) => {
    const value = fields[key];
    return Array.isArray(value) ? value.some(hasFileId) : hasFileId(value);
  });
}

/** One-line review label for any message: its text, or `📎` plus the caption, file name or file field. */
function formatTelegramRoutingInputPreview(message: object): string {
  const fields = message as Record<string, unknown>;
  const clean = (value: unknown): string =>
    typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  let label = clean(fields.text);
  if (!label) {
    const field = findTelegramMessageFileField(fields);
    const file = field ? fields[field] : undefined;
    const fileName = clean(
      !Array.isArray(file) && file
        ? (file as { file_name?: unknown }).file_name
        : undefined,
    );
    const kind = field?.replace(/_/gu, " ") ?? "message";
    const caption = clean(fields.caption);
    label = caption ? `📎 ${kind}: ${caption}` : `📎 ${fileName || kind}`;
  }
  const chars = Array.from(label);
  return (
    escapeHtml(chars.slice(0, 80).join("")) + (chars.length > 80 ? "…" : "")
  );
}

function buildTelegramUnboundRerouteChooserMarkup(
  rerouteId: string,
  records: readonly Threads.TelegramTopicTargetRecord[],
  options: {
    canRestore: boolean;
    canCancel?: boolean;
    cancelId?: string;
    getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"];
  },
): Menu.TelegramReplyMarkup {
  const activeRecords = records.filter((record) => record.status === "active");
  const canRestoreAnyLiveThread =
    options.canRestore && activeRecords.length > 0;
  const rows = activeRecords.length
    ? [
        [
          {
            text: "🔀 Reroute: send it to a Pi thread",
            callback_data: `${TELEGRAM_UNBOUND_REROUTE_MENU_CALLBACK_PREFIX}${rerouteId}`,
          },
        ],
      ]
    : [];
  if (canRestoreAnyLiveThread)
    rows.push([
      {
        text: "🔁 Restore: move a Pi into this tab",
        callback_data:
          formatTelegramUnboundRerouteRestoreMenuCallbackData(rerouteId),
      },
    ]);
  if (options.canCancel)
    rows.push([
      {
        text: "⛔️ Cancel routing",
        callback_data: `${TELEGRAM_UNBOUND_REROUTE_CANCEL_CALLBACK_PREFIX}${options.cancelId ?? rerouteId}`,
      },
    ]);
  return { inline_keyboard: rows };
}

function buildTelegramUnboundRerouteRestoreChooserMarkup(
  rerouteId: string,
  records: readonly Threads.TelegramTopicTargetRecord[],
  getDisplayTitle?: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"],
): Menu.TelegramReplyMarkup {
  return {
    inline_keyboard: records
      .filter((record) => record.status === "active")
      .map((record) => [
        {
          text: `🧵 ${getTelegramThreadRecordLabel(record, getDisplayTitle)}`,
          callback_data: formatTelegramUnboundRerouteNewSlotCallbackData(
            rerouteId,
            record.target.threadId,
          ),
        },
      ]),
  };
}

function formatTelegramUnboundRerouteChooserText(command?: string): string {
  return `<b>🔀 Reroute ${formatTelegramRouteSubject(command)} to:</b>`;
}

function formatTelegramUnboundRerouteRestoreChooserText(
  command?: string,
): string {
  const subject = command ? ` for ${formatTelegramRouteSubject(command)}` : "";
  return `<b>🔁 Restore a Pi into this tab${subject}:</b>`;
}

function getTelegramRerouteMenuView(
  parsed: NonNullable<ReturnType<typeof parseTelegramUnboundRerouteRestoreMenuCallbackData>>,
  activeRecords: readonly Threads.TelegramTopicTargetRecord[],
  options: Parameters<typeof buildTelegramUnboundRerouteChooserMarkup>[2] & { command?: string; rootText?: string; choiceId?: string },
) {
  const replyMarkup = parsed.root
    ? buildTelegramUnboundRerouteChooserMarkup(parsed.rerouteId, activeRecords, options)
    : parsed.restore
      ? buildTelegramUnboundRerouteRestoreChooserMarkup(
          options.choiceId ?? parsed.rerouteId,
          activeRecords,
          options.getDisplayTitle,
        )
      : {
          inline_keyboard: activeRecords.map((record) => [
            {
              text: `🧵 ${getTelegramThreadRecordLabel(record, options.getDisplayTitle)}`,
              callback_data: formatTelegramUnboundRerouteCallbackData(
                options.choiceId ?? parsed.rerouteId,
                record.target.threadId,
              ),
            },
          ]),
        };
  const chooserText = parsed.root
    ? options.rootText ?? formatTelegramTemporaryThreadChooserText(options.command)
    : parsed.restore
      ? formatTelegramUnboundRerouteRestoreChooserText(
          options.command,
        )
      : formatTelegramUnboundRerouteChooserText(
          options.command,
        );
  if (!parsed.root)
    replyMarkup.inline_keyboard.unshift([
      {
        text: "⬆️ Back",
        callback_data: `${TELEGRAM_UNBOUND_REROUTE_ROOT_CALLBACK_PREFIX}${parsed.rerouteId}`,
      },
    ]);
  return { chooserText, replyMarkup };
}

/** Navigation belongs to the chooser; destination and cancellation belong to one acknowledged view. */
function createAllInputChoices(token: string, command: string | undefined, canCancel = false, canRestore = false) {
  // Keep the chooser prefix for stale-tap disposal, but never restart a view counter at one.
  const prefix = token.slice(0, 16);
  const viewId = () => prefix + randomBytes(11).toString("hex");
  let cancelId = canCancel ? viewId() : undefined;
  let pending: string | undefined;
  let displayed: { id: string; restore: boolean; recipients: Map<number, string> } | undefined;
  return {
    initialRoot: { canRestore, canCancel, cancelId },
    matchesCommandRestore(data: string, name: string, threadId: number, incarnation: string) {
      return canRestore && command === name && displayed?.restore === true &&
        displayed.recipients.get(threadId) === incarnation &&
        data === formatTelegramUnboundRerouteNewSlotCallbackData(displayed.id, threadId);
    },
    parse(data: string) {
      const cancel = data.match(/^reroutecancel:([a-f0-9]{38})$/)?.[1];
      if (cancel?.startsWith(prefix)) return { cancel: cancel === cancelId };
      const menu = parseTelegramUnboundRerouteRestoreMenuCallbackData(data);
      if (menu && (!menu.restore || canRestore) && menu.rerouteId === token) return { menu };
      const choice = parseTelegramUnboundRerouteCallbackData(data);
      if (!choice || !choice.rerouteId.startsWith(prefix) || !/^[a-f0-9]{38}$/.test(choice.rerouteId)) return;
      return { choice, incarnation: displayed?.id === choice.rerouteId && displayed.restore === choice.useNewSlot
        ? displayed.recipients.get(choice.threadId) : undefined };
    },
    prepare(menu: NonNullable<ReturnType<typeof parseTelegramUnboundRerouteRestoreMenuCallbackData>>,
      records: readonly Threads.TelegramTopicTargetRecord[], registry: Pick<Bus.TelegramBusFollowerRegistry, "getByTarget">,
      getDisplayTitle: Threads.TelegramCurrentThreadAssembly["getDisplayTitle"]) {
      // Invalidate before the edit: an unknown Telegram outcome cannot preserve an old dispatch grant.
      displayed = undefined;
      cancelId = undefined;
      const choiceId = viewId();
      pending = choiceId;
      const recipients = new Map<number, string>();
      if (!menu.root) for (const { target, instanceId } of records) {
        const live = registry.getByTarget(target);
        if (!live?.registrationIncarnation || live.instanceId !== instanceId) throw new Error("Routing recipient changed.");
        recipients.set(target.threadId, live.registrationIncarnation);
      }
      return {
        ...getTelegramRerouteMenuView(menu, records, { canRestore, canCancel, cancelId: choiceId, command, choiceId, getDisplayTitle }),
        acknowledge() {
          if (pending !== choiceId) return;
          if (!menu.root) displayed = { id: choiceId, restore: menu.restore, recipients };
          else if (canCancel) cancelId = choiceId;
        },
      };
    },
  };
}

function formatTelegramUnboundTopicGuidance(): string {
  return [
    "<b>⚠️ New thread is not a Pi instance.</b>",
    "",
    "To create a bound Telegram tab:",
    "<code>1.</code> Start another Pi instance in your terminal.",
    "<code>2.</code> Run <code>/telegram-connect</code> in that instance.",
    "<code>3.</code> The bridge will create and bind a fresh Telegram tab for it.",
  ].join("\n");
}

export function formatTelegramTargetKey(target: Queue.TelegramQueueTarget): string {
  return `${target.chatId}:${target.threadId ?? "all"}`;
}

export const TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS = 60 * 60_000;
export const TELEGRAM_ROUTING_CHOOSER_LIMIT = 100;

/** The toast for expired or previous-process routing controls; the chooser notice is written separately. */
export const TELEGRAM_ROUTING_CHOICE_EXPIRED = "Routing choice expired";

/** Every temporary routing tab carries this name, whether the bot created it or adopted Telegram's native tab. */
const TELEGRAM_TEMPORARY_THREAD_NAME = "🚦 Routing";

/** A mobile client's native tab creation precedes the All input it is named after by about a second. */
export const TELEGRAM_IMPLICIT_ALL_INPUT_WINDOW_SEC = 10;

function isPendingRerouteUntouched<TMessage extends TelegramRoutedMessage>(
  pending: PendingUnboundReroute<TMessage>,
): boolean {
  return pending.phase.kind === "waiting" && !pending.dispatching;
}

function isPendingRerouteCancelled<TMessage extends TelegramRoutedMessage>(
  pending: PendingUnboundReroute<TMessage>,
): boolean {
  const results = pending.abandonment?.sourceResults;
  return (
    !!results &&
    pending.messages.length > 0 &&
    pending.messages.every((source) => {
      const [updateId] = Updates.collectTelegramAdmissionSourceUpdateIds([
        source,
      ]);
      return updateId !== undefined && results.has(updateId);
    })
  );
}

interface TelegramTemporaryThreadSourceScope {
  target: Queue.TelegramQueueTarget & { threadId: number };
  required: readonly string[];
  ownInputs: readonly Threads.TelegramTemporaryThreadInput[];
  forwardedTab?: TelegramForwardedTabJournalScope;
}

/** Fenced temporary-Thread authority; see `captureTemporaryThreadAuthority`. */
interface TemporaryThreadAuthority {
  assertAdmission: () => void;
  store: Threads.TelegramWorkspaceRestore;
  operatorUserId: number;
  journalBindingKey: string;
  epoch: number | string;
  generation: number | undefined;
  authority: Threads.TelegramWorkspaceRestoreAuthority;
  isCurrent: () => boolean;
  adopt: (
    entry: Threads.TelegramTemporaryThreadEntry,
  ) => Threads.TelegramTemporaryThreadEntry | undefined;
}

// State entry must not resolve journal bindings or inspect custody under the borrowed guard.
// Each operation rechecks its full source and target evidence after local gate entry.
function assertRoutingAdmission(current: boolean): void {
  if (!current) throw new Error("Telegram routing admission authority changed.");
}

function captureRoutingAdmission<M extends TelegramRoutedMessage, Q extends TelegramRoutedCallbackQuery, C>(
  deps: TelegramThreadRerouteRuntimeDeps<M, Q, C>, ctx: C,
): (() => void) | undefined {
  const epoch = deps.getCurrentLeaderEpoch?.();
  if (epoch === undefined) return undefined;
  const generation = deps.getSessionGeneration?.(), scope = deps.getAdmissionScope?.();
  const instance = deps.getCurrentInstanceId?.(), operator = deps.configStore.getAllowedUserId();
  return () => assertRoutingAdmission(
    deps.getCurrentLeaderEpoch?.() === epoch && deps.getSessionGeneration?.() === generation &&
    deps.getAdmissionScope?.() === scope && deps.getCurrentInstanceId?.() === instance &&
    deps.configStore.getAllowedUserId() === operator && deps.isContextActive?.(ctx) !== false,
  );
}

export type TelegramRoutedCallbackQuery = Updates.TelegramCallbackQuery &
  Menu.MenuCallbackQuery;

export interface TelegramThreadRerouteRuntimeDeps<
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
  TContext,
> extends ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<TContext> {
  getTargetOwnership?: Updates.TelegramTargetOwnershipLookup;
  getLiveThreadTargets?: () => Queue.TelegramQueueTarget[];
  getThreadReconciliationMachineState?: () =>
    ThreadReconciler.ThreadReconciliationMachineState | undefined;
  recordThreadReconciliationPlan?: (
    plan: ThreadReconciler.ThreadReconciliationPlan,
  ) => void;
  foreignOwnedUpdateForwarder?: Updates.TelegramForeignOwnedUpdateForwarder<
    TContext,
    Updates.TelegramMessageReactionUpdated,
    TCallbackQuery,
    TMessage
  >;
  /** Original native whole-roster codec compatibility only; caller still needs live leader/Cancel/profile admission. */
  captureOrphanIntentReaderCompatibility?: () => (() => boolean) | undefined;
  /** V2 codec compatibility, freshly captured per admitted orphan cleanup attempt. */
  captureOrphanCleanupReaderCompatibility?: () => (() => boolean) | undefined;
  /** Strict committed abandonment plus retained original for temporary-input cancellation. */
  inspectRestoreSourceAbandonment?: (
    updateId: number,
    journalBindingKey: string,
  ) => (Threads.TelegramTemporaryThreadCancellationEvidence & Partial<Pick<TelegramUpdateJournalAbandonedPendingEvidence, "retainedPath" | "originalTarget">>) | undefined;
  inspectRoutingInputGroupExpiry?: (
    input: Threads.TelegramTemporaryThreadInput,
  ) =>
    readonly Threads.TelegramTemporaryThreadCancellationEvidence[] | undefined;
  hasWorkspaceRestoreAuthority?: () => boolean;
  /** Strict complete namespace plus exact current/historical references; only an empty result clears journal protection. */
  inspectTemporaryThreadSources?: (
    target: Queue.TelegramQueueTarget,
    requiredJournalBindingKeys: readonly string[],
    ownInputs?: readonly Threads.TelegramTemporaryThreadInput[],
    forwardedTab?: TelegramForwardedTabJournalScope,
  ) => readonly number[] | undefined;
  /** Consumes a fresh census under source serialization. `blocked` proves this census did not enter issuance. */
  withTemporaryThreadSourceClearance?: (
    scope: TelegramTemporaryThreadSourceScope,
    issue: () => Promise<Response>,
  ) => Promise<Response> | "blocked";
  /** Explicit cleanup-only recovery; never called by a read-only protection observer. */
  recoverTemporaryThreadDeadQueueOwners?: (
    target: Queue.TelegramQueueTarget,
    requiredJournalBindingKeys: readonly string[],
    ownInputs: readonly Threads.TelegramTemporaryThreadInput[],
    isCurrent: () => boolean,
  ) => number;
  /** Quiet period after the last cancelled input before one cleanup attempt; defaults to 0 ms. */
  temporaryThreadCleanupDelayMs?: number;
  /** Live-rebind cleanup attempt pacing; the bounded window ends in `not-issued`, never a time-based deletion. */
  /** Bounded ACK observation inside the original chooser admission, independent from menu/reply delivery. */
  liveRebindCommandCompletionTimeoutMs?: number;
  activeTurnRuntime: Queue.TelegramActiveTurnStore;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
    options?: TelegramApi.TelegramApiUiAuthorityOptions,
  ) => Promise<void>;
  editInteractiveMessage?: (
    chatId: number,
    messageId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: Menu.TelegramReplyMarkup,
    options?: Replies.TelegramUiReplyTargetOptions,
  ) => Promise<void>;
  deleteMessage?: (chatId: number, messageId: number, options?: Pick<TelegramApiCallOptions, "assertAuthority">) => Promise<void>;
  sendTextReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    text: string,
    options?: Replies.TelegramTextReplyOptions,
  ) => Promise<number | undefined>;
}

export interface TelegramThreadRerouteRuntimePorts<
  TMessage extends TelegramRoutedMessage,
  TContext,
> {
  readonly commandHandler: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["commandHandler"];
  continueLiveRebindInput: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["continueLiveRebindInput"];
  expandPromptTemplateCommand: ThreadLiveRebind.TelegramLiveRebindRuntimePorts<TMessage, TContext>["expandPromptTemplateCommand"];
  promptEnqueue(messages: TMessage[], ctx: TContext): Promise<Queue.PendingTelegramTurn>;
  getPromptTemplateCommands(): ReturnType<typeof PromptTemplates.getTelegramPromptTemplateCommands>;
  reservedCommandNames(): Set<string>;
  dispatchCommandOrPrompt(messages: TMessage[], ctx: TContext): Promise<void>;
  /** Local operator surface for unroutable input; Threaded Mode never writes this into All. */
  reportHeldRoutingInput?: (
    ctx: TContext,
    input: {
      reason: "temporary-thread-unconfirmed";
      updateIds: readonly number[];
      forwarded: boolean;
    },
  ) => void;
}

type RecoverySource =
  Updates.TelegramDeferredAbandonmentRecoveryPage["sources"][number];
export function matchesTelegramRoutingSource(
  entry: RecoverySource["original"],
  message: Partial<TelegramRoutedMessage> | undefined,
  operator: number,
) {
  const lifetime = entry.routingInput;
  return lifetime?.operatorUserId === operator && message?.chat?.type === "private" &&
    message.chat.id === lifetime.chooser?.chatId && message.from?.id === operator && message.from.is_bot === false &&
    Object.keys(entry.update).every(key => key === "update_id" || key === "message");
}

function formatTelegramRoutingExpiryNotice(unissued: boolean) {
  return unissued
    ? "<b>⏰ Routing expired; input was not delivered.</b>"
    : "<b>⏰ Routing expired; delivery is unconfirmed.</b>\nPreviously accepted work may continue.";
}

type CancellationReview = {
  id: string;
  target: Queue.TelegramQueueTarget;
  messageId: number;
  ownerUserId: number;
  journalBindingKey: string;
  isCurrent: () => boolean;
  running?: boolean;
  nextAfterUpdateId?: number;
  unsupported: boolean;
  sources: Array<
    RecoverySource & {
      preview: string;
      result?: NonNullable<ReturnType<RecoverySource["retry"]>>;
    }
  >;
};

type PendingRerouteCleanup = {
  target: { chatId: number; threadId: number };
  messageId?: number;
  temporaryThread?: Threads.TelegramTemporaryThreadEntry;
};
type PendingUnboundReroute<TMessage extends TelegramRoutedMessage> = {
  sourceTarget: Queue.TelegramQueueTarget;
  chooserMessageId?: number;
  rootChooserText?: string;
  messages: TMessage[];
  dispatchKind: "prompt" | "command";
  routingOperatorUserId?: number;
  expiresAtMs?: number;
  phase: PendingReroutePhase;
  liveRebind?: ThreadLiveRebind.TelegramLiveRebindSelection<TMessage>;
  /** The acknowledged tab presenting an All source; `sourceTarget` is this tab, not the original's location. */
  temporaryThread?: Threads.TelegramTemporaryThreadEntry;
  /** Source copies left in All (a menu-picked command); deleted once, when the input is consumed. */
  allTabCopies?: number[];
  /** This live opening attempt did not remove its All originals; replay/revival cannot reconstruct that fact. */
  allTabSourceRetained?: true;
  /** Complete warm copy identity; journal originals stay unchanged even after their All messages leave. */
  allTabCopiesForwarded?: {
    target: { chatId: number; threadId: number };
    sourceMessageIds: readonly number[];
    messageIds: readonly number[];
  };
  /** Acknowledged same-tab membership stays protective when its reader disappears; never a dispatch/cleanup grant. */
  temporaryMembership?: true;
  /** Confirmed display copies only; the durable Forward fact remains the native one-shot authority. */
  rerouteCopies?: {
    target: { chatId: number; threadId: number };
    bySourceUpdateId: ReadonlyMap<number, number>;
  };
  /** Re-entrancy lock for one command route in flight; orthogonal to `phase`. */
  dispatching?: boolean;
  abandonment?: {
    ownerUserId: number;
    journalBindingKey: string;
    leaderEpoch: number | string;
    running?: boolean;
    attempted?: boolean;
    /** Per-source retention receipts; the chooser is cancelled once every source has one. */
    sourceResults?: Map<
      number,
      NonNullable<ReturnType<typeof Updates.abandonTelegramDeferredUpdate>>
    >;
  };
  pauseExpiry?: () => void;
  stopExpiry?: () => void;
};
/**
 * One chooser's routing progress. Every phase after `waiting` means a selection ran, so Cancel and sibling
 * retention no longer apply; `released` re-arms All-command expiry after a selection that routed nothing.
 */
type PendingReroutePhase =
  | { kind: "waiting" }
  | { kind: "selected" }
  | { kind: "released" }
  /** Some Forward outcome is unknown; process-local, so restart-safe issuance remains a release gate. */
  | { kind: "forward-unknown" }
  | { kind: "cleanup"; cleanup: PendingRerouteCleanup }
  /** `retainRecord`: a live rebind's chooser-scoped command reference outlives its deleted menu. */
  | { kind: "finalizing"; message: string; retainRecord?: true };

function isSameTelegramTarget(
  left: { chatId: number; threadId?: number } | undefined,
  right: { chatId: number; threadId?: number } | undefined,
): boolean {
  return !!left && !!right && left.chatId === right.chatId &&
    left.threadId === right.threadId;
}

/** Spent chooser facts shared by automatic tab cleanup and its Forward failure toast. */
function isSpentTemporaryRerouteChooser<TMessage extends TelegramRoutedMessage>(
  pending: PendingUnboundReroute<TMessage>,
  entry: Threads.TelegramTemporaryThreadEntry,
  target: Queue.TelegramQueueTarget,
): boolean {
  const temporary = pending.temporaryThread;
  return (
    pending.phase.kind === "finalizing" &&
    pending.phase.retainRecord !== true &&
    pending.messages.length === 0 &&
    (pending.allTabCopies?.length ?? 0) === 0 &&
    !!temporary &&
    temporary.token === entry.token &&
    isDeepStrictEqual(temporary.source, entry.source) &&
    isSameTelegramTarget(temporary.target, entry.target) &&
    isSameTelegramTarget(entry.target, target) &&
    isSameTelegramTarget(pending.sourceTarget, target)
  );
}

/** A spent chooser stops protecting its exact tab once every source is Forward-resolved and nothing remains. */
function isSpentFinalizingTemporaryReroute<TMessage extends TelegramRoutedMessage>(
  pending: PendingUnboundReroute<TMessage>,
  entry: Threads.TelegramTemporaryThreadEntry,
  target: Queue.TelegramQueueTarget,
): boolean {
  return (
    isSpentTemporaryRerouteChooser(pending, entry, target) &&
    Threads.isTelegramTemporaryThreadForwardResolved(entry)
  );
}

/** Accepted one-shot Forward on this exact temporary tab will auto-remove its spent chooser when completion arrives. */
function isAutoCleanupEligibleTemporaryForward<TMessage extends TelegramRoutedMessage>(
  pending: PendingUnboundReroute<TMessage>,
  entry: Threads.TelegramTemporaryThreadEntry | undefined,
): boolean {
  if (
    !entry ||
    entry.phase !== "created" ||
    entry.cleanupIssued ||
    entry.forwardProtocol !== "one-shot-v1" ||
    !isSpentTemporaryRerouteChooser(pending, entry, pending.sourceTarget)
  )
    return false;
  const copies = pending.rerouteCopies;
  if (!copies) return false;
  const sourceUpdateIds = [...copies.bySourceUpdateId.keys()];
  return (
    sourceUpdateIds.length > 0 &&
    !!entry.forwardedInputs?.some(
      (issued) =>
        issued.journalBindingKey === entry.source.journalBindingKey &&
        issued.updateIds.length === sourceUpdateIds.length &&
        sourceUpdateIds.every((id) => issued.updateIds.includes(id)),
    )
  );
}

interface TelegramTemporaryThreadCleanupContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
> {
  readonly captureTemporaryThreadAuthority: (
    ctx: TContext,
    extra?: () => boolean,
  ) => TemporaryThreadAuthority | undefined;
  readonly deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>;
  readonly hasPendingRerouteForTemporaryCleanup: (
    target: Queue.TelegramQueueTarget,
    entry: Threads.TelegramTemporaryThreadEntry,
  ) => boolean;
  readonly retireSpentTemporaryReroutes: (
    entry: Threads.TelegramTemporaryThreadEntry,
    target: Queue.TelegramQueueTarget,
  ) => void;
  readonly isRerouteTargetProtected: (
    target: Queue.TelegramQueueTarget,
    ownTemporary?: Threads.TelegramTemporaryThreadEntry,
    restoreFrom?: PendingUnboundReroute<TMessage>,
    noteSourceVeto?: () => void,
  ) => boolean;
  readonly closeReroutedUnboundTopic: (
    target: { chatId: number; threadId: number; } | undefined,
    messageId: number | undefined,
    assertExecutionCurrent?: () => void,
    ownTemporary?: Threads.TelegramTemporaryThreadEntry,
    noteUnsentSourceVeto?: () => void,
  ) => Promise<boolean>;
  readonly cancelTemporaryThreadCleanup: (token: string) => void;
  readonly temporaryCleanupTimers: Map<string, { timer: ReturnType<typeof setTimeout>; settle: () => void; }>;
  readonly restoreSettlementTasks: Set<Promise<void>>;
}

/** Reconcile only the known group. Neither expiry nor executor adoption grants deletion. */
export function reconcileTelegramTemporaryExpiry(
  initial: Threads.TelegramTemporaryThreadEntry,
  cap: Pick<TemporaryThreadAuthority, "store" | "authority" | "operatorUserId" | "journalBindingKey" | "isCurrent" | "adopt">,
  inspectGroup: (input: Threads.TelegramTemporaryThreadInput) =>
    readonly Threads.TelegramTemporaryThreadCancellationEvidence[] | undefined,
) {
  const { store } = cap, { token } = initial;
  const owner = `telegram-owner:${cap.operatorUserId}`;
  if (!cap.isCurrent() || initial.phase !== "created" || !initial.target || initial.cleanupIssued ||
      initial.operatorUserId !== cap.operatorUserId || initial.source.journalBindingKey !== cap.journalBindingKey) return;
  let entry: Threads.TelegramTemporaryThreadEntry | undefined = initial;
  for (const group of Threads.getTelegramTemporaryThreadInputs(entry)) {
    if (
      [
        ...(entry.cancelledInputs ?? []),
        ...(entry.completedInputs ?? []),
      ].some((value) => isDeepStrictEqual(value, group))
    )
      continue;
    if (group.journalBindingKey !== cap.journalBindingKey) continue;
    const inspect = (id: number) => inspectGroup(group)?.find(value =>
      value.updateId === id && value.journalBindingKey === group.journalBindingKey && value.operatorAuthorityId === owner);
    if (!group.updateIds.every(id => inspect(id))) continue;
    entry = cap.adopt(entry);
    if (!entry || !cap.isCurrent()) return;
    let recorded: Threads.TelegramTemporaryThreadEntry | undefined,
      failure: unknown;
    try {
      recorded = store.recordTemporaryThreadInputExpiry(
        entry,
        group,
        cap.authority,
        inspect,
      );
    } catch (error) {
      failure = error;
    }
    if (!cap.isCurrent()) return;
    const retained = store
      .listTemporaryThreads()
      .find((value) => value.token === token);
    // A lost publication ACK may already have recorded the group or retired a bound tab's temporary frame.
    if (!retained) return;
    if (
      !recorded &&
      !retained.cancelledInputs?.some((value) =>
        isDeepStrictEqual(value, group),
      )
    )
      throw (
        failure ??
        new Error("Chooser expiry metadata was not confirmed.")
      );
    entry = retained;
  }
  return entry;
}

function createTelegramTemporaryThreadCleanup<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  context: TelegramTemporaryThreadCleanupContext<TContext, TMessage, TCallbackQuery>,
) {
  const {
    captureTemporaryThreadAuthority,
    deps,
    hasPendingRerouteForTemporaryCleanup,
    retireSpentTemporaryReroutes,
    isRerouteTargetProtected,
    closeReroutedUnboundTopic,
    cancelTemporaryThreadCleanup,
    temporaryCleanupTimers,
    restoreSettlementTasks,
  } = context;
  const wakeTemporaryThreadCleanup = (ctx: TContext): void => {
    const cap = captureTemporaryThreadAuthority(ctx);
    if (!cap?.isCurrent()) return;
    try {
      for (const entry of cap.store.listTemporaryThreads()) {
        if (!cap.isCurrent()) return;
        if ((entry.phase === "created" || entry.phase === "orphan-cancelled") && entry.target && !entry.cleanupIssued &&
          Threads.isTelegramTemporaryThreadFullyResolved(entry))
          scheduleTemporaryThreadCleanup(entry.target, ctx);
      }
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, { phase: "temporary-thread-cleanup-drain" });
    }
  };
  /**
   * One cleanup attempt after the quiet period. Cancellation facts are only a precondition: fresh authority, proof,
   * absence of chooser and journal custody, and the ordinary protection checks must all hold again. The attempt is
   * durably issued once; a skipped or unknown removal keeps the entry protecting the tab across restart.
   */
  const runCancelledOrphanCleanup = async (
    initial: Threads.TelegramTemporaryThreadEntry,
    cap: TemporaryThreadAuthority,
    captureReaders: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>["captureOrphanCleanupReaderCompatibility"],
    readers: (() => boolean) | undefined,
  ): Promise<void> => {
    const store = cap.store, target = initial.target, origin = initial.orphanCancellation, generation = cap.generation,
      inspect = deps.inspectRestoreSourceAbandonment, leader = deps.hasWorkspaceRestoreAuthority,
      getStore = deps.getWorkspaceRestoreStore, sources = deps.inspectTemporaryThreadSources, callApi = deps.callApi,
      issue = store.issueCancelledOrphanThreadCleanup, retire = store.retireCancelledOrphanThread, cleanupCurrent = store.isTemporaryThreadCleanupCurrent;
    if (initial.phase !== "orphan-cancelled" || !target || !origin || generation === undefined || initial.cleanupIssued || !inspect || !leader || !getStore || !sources || !callApi || !readers ||
      generation !== origin.sessionGeneration || cap.authority.executor.instanceId !== origin.executor.instanceId) return;
    let entry = initial, lost = false;
    const base = () => cap.isCurrent() && deps.captureOrphanCleanupReaderCompatibility === captureReaders && readers() &&
      deps.hasWorkspaceRestoreAuthority === leader && leader() && deps.getWorkspaceRestoreStore === getStore && getStore() === store &&
      deps.inspectRestoreSourceAbandonment === inspect && deps.inspectTemporaryThreadSources === sources && deps.callApi === callApi &&
      store.issueCancelledOrphanThreadCleanup === issue && store.retireCancelledOrphanThread === retire &&
      store.isTemporaryThreadCleanupCurrent === cleanupCurrent && cap.isCurrent() && readers();
    const originalsCurrent = () => origin.originals.every(original => {
      const evidence = inspect(original.updateId, initial.source.journalBindingKey), native = evidence?.originalTarget;
      return evidence?.journalBindingKey === initial.source.journalBindingKey && evidence.updateId === original.updateId &&
        evidence.operatorAuthorityId === `telegram-owner:${cap.operatorUserId}` && evidence.retainedPath === original.retainedPath &&
        native?.chatId === target.chatId && native.threadId === target.threadId && native.messageId === original.messageId && native.sourceSha256 === original.sourceSha256;
    });
    const current = () => {
      if (!lost) lost = !(base() && originalsCurrent() && !hasPendingRerouteForTemporaryCleanup(target, entry) &&
        !isRerouteTargetProtected(target, entry) && base());
      return !lost;
    };
    const authority = { ...cap.authority, sessionGeneration: generation, isCurrent: current };
    if (!current()) return;
    const issued = issue.call(store, initial, authority, id => {
      const evidence = inspect(id, initial.source.journalBindingKey);
      return evidence?.retainedPath && evidence.originalTarget ? { ...evidence, retainedPath: evidence.retainedPath } : undefined;
    });
    if (!issued) return;
    entry = issued.entry;
    const assertCurrent = () => {
      if (!current() || !cleanupCurrent.call(store, entry, authority))
        throw new Error("Cancelled orphan cleanup authority or exact issued grant changed.");
    };
    assertCurrent();
    if (await closeReroutedUnboundTopic(target, undefined, assertCurrent, entry)) {
      assertCurrent();
      retire.call(store, entry, { kind: "confirmed", target }, authority);
    }
  };
  const runTemporaryThreadCleanup = async (
    token: string,
    cap: TemporaryThreadAuthority,
    reconcileExpiry: boolean,
  ): Promise<void> => {
    const store = cap.store, captureReaders = deps.captureOrphanCleanupReaderCompatibility;
    let readers: (() => boolean) | undefined;
    try { readers = captureReaders?.(); }
    catch (error) { deps.recordRuntimeEvent?.("routing", error, { phase: "orphan-cleanup-reader-capture" }); }
    if (
      (!deps.inspectRestoreSourceAbandonment &&
        !deps.inspectRoutingInputGroupExpiry) ||
      !deps.runWorkspaceOperation ||
      !deps.callApi ||
      !cap.isCurrent()
    )
      return;
    await deps.runWorkspaceOperation(
      {
        operationId: `temporary-thread-cleanup-${randomBytes(16).toString("hex")}`,
        assertCurrent: cap.assertAdmission,
        operationKind: "workspace.temporary-thread",
        scopes: [{ kind: "profile" }],
      },
      async () => {
        if (!cap.isCurrent()) return;
        let entry = store
          .listTemporaryThreads()
          .find(
            (value) =>
              value.token === token &&
              (value.phase === "created" || value.phase === "orphan-cancelled") &&
              !!value.target,
          );
        const target = entry?.target;
        if (
          !entry ||
          !target ||
          entry.cleanupIssued ||
          entry.operatorUserId !== cap.operatorUserId ||
          entry.source.journalBindingKey !== cap.journalBindingKey
        )
          return;
        if (entry.phase === "orphan-cancelled") { await runCancelledOrphanCleanup(entry, cap, captureReaders, readers); return; }
        const owner = `telegram-owner:${cap.operatorUserId}`;
        if (reconcileExpiry && deps.inspectRoutingInputGroupExpiry) {
          entry = reconcileTelegramTemporaryExpiry(entry, cap, deps.inspectRoutingInputGroupExpiry);
          if (!entry) return;
        }
        if (
          !Threads.isTelegramTemporaryThreadFullyResolved(entry) ||
          hasPendingRerouteForTemporaryCleanup(target, entry)
        )
          return;
        const cancelled = entry.cancelledInputs ?? [];
        const cancelledCurrent = () =>
          cancelled.every((input) => {
            const expiry = deps.inspectRoutingInputGroupExpiry?.(input);
            return input.updateIds.every((updateId) => {
              const evidence =
                deps.inspectRestoreSourceAbandonment?.(
                  updateId,
                  input.journalBindingKey,
                ) ?? expiry?.find((value) => value.updateId === updateId);
              return (
                evidence?.journalBindingKey === input.journalBindingKey &&
                evidence.updateId === updateId &&
                evidence.operatorAuthorityId === owner
              );
            });
          });
        if (!cancelledCurrent()) return;
        entry = cap.adopt(entry);
        if (!entry || !cap.isCurrent()) return;
        if (isRerouteTargetProtected(target, entry) && deps.recoverTemporaryThreadDeadQueueOwners &&
            store.inspectTemporaryThreadTarget(entry, cap.authority)?.kind === "temporary") {
          const inputs = Threads.getTelegramTemporaryThreadInputs(entry);
          const removed = deps.recoverTemporaryThreadDeadQueueOwners(
            target, [cap.journalBindingKey, ...inputs.map(input => input.journalBindingKey)],
            inputs, cap.isCurrent,
          );
          if (removed > 0) deps.recordRuntimeEvent?.("routing",
            "Discarded historical queue receipts from confirmed-dead owners before temporary Thread cleanup.",
            { phase: "temporary-thread-dead-owner-recovery", removedUpdateCount: removed });
        }
        // Recovery is not deletion authority: recapture every ordinary protection after the journal CAS.
        if (!cap.isCurrent() || isRerouteTargetProtected(target, entry)) return;
        const issued = store.issueTemporaryThreadCleanup(entry, cap.authority);
        if (!issued || !cap.isCurrent()) return;
        const issuedEntry = issued.entry;
        const assertCurrent = (): void => {
          if (
            !cap.isCurrent() ||
            !cancelledCurrent() ||
            !store.isTemporaryThreadCleanupCurrent(issuedEntry, cap.authority)
          )
            throw new Error(
              "Temporary Thread cleanup authority or exact grant evidence changed.",
            );
        };
        let unsentSourceVeto = false;
        const deleted = await closeReroutedUnboundTopic(target, undefined, assertCurrent, issuedEntry,
          issued.withdrawUnsent ? () => { unsentSourceVeto = true; } : undefined);
        if (!cap.isCurrent()) return;
        if (deleted) {
          const retired = store.retireTemporaryThread(issuedEntry, cap.authority);
          if (retired?.phase === "created" && retired.target)
            retireSpentTemporaryReroutes(retired, retired.target);
        } else if (unsentSourceVeto) issued.withdrawUnsent?.();
      },
    );
  };
  const isRetainedCreatedTemporaryCleanupEligible = (
    retained: Threads.TelegramTemporaryThreadEntry | undefined,
    cap: TemporaryThreadAuthority,
  ): boolean =>
    retained?.phase === "created" &&
    !!retained.target &&
    !retained.cleanupIssued &&
    retained.operatorUserId === cap.operatorUserId &&
    retained.source.journalBindingKey === cap.journalBindingKey &&
    Threads.isTelegramTemporaryThreadFullyResolved(retained) &&
    cap.isCurrent() &&
    cap.store.inspectTemporaryThreadTarget(retained, cap.authority)?.kind === "temporary";
  const queueTemporaryThreadCleanup = (
    token: string,
    cap: TemporaryThreadAuthority,
    delay: number,
    reconcileExpiry: boolean,
    retry = false,
    reportCancellationOutcome = false,
  ): void => {
    cancelTemporaryThreadCleanup(token);
    const reportRetained = (retained: Threads.TelegramTemporaryThreadEntry | undefined) => {
      if (!reportCancellationOutcome || retained?.phase !== "orphan-cancelled" || !cap.isCurrent()) return;
      reportCancellationOutcome = false;
      try {
        deps.recordRuntimeEvent?.("routing", retained.cleanupIssued
          ? Threads.TELEGRAM_ORPHAN_REMOVAL_UNCONFIRMED
          : "Routing cancelled; Thread cleanup is blocked by work protection or unavailable proof.", {
          phase: "orphan-cancel-cleanup-outcome",
          outcome: retained.cleanupIssued ? "unconfirmed" : "retained",
          chatId: retained.target?.chatId, threadId: retained.target?.threadId,
        });
      } catch { /* Outcome reporting cannot influence cleanup or retry authority. */ }
    };
    let settle = (): void => undefined;
    const task = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      if (temporaryCleanupTimers.get(token)?.timer !== timer) return;
      temporaryCleanupTimers.delete(token);
      if (retry) restoreSettlementTasks.add(task);
      runTemporaryThreadCleanup(token, cap, reconcileExpiry)
        .then(() => {
          if (!cap.isCurrent()) return;
          const retained = cap.store.listTemporaryThreads().find(value => value.token === token);
          reportRetained(retained);
          // A follower ACK can precede recipient receipt disposal. Reobserve a protected, unissued tab;
          // elapsed time never grants deletion, and an issued/unknown delete can never enter this path.
          if (isRetainedCreatedTemporaryCleanupEligible(retained, cap))
            queueTemporaryThreadCleanup(token, cap, 1000, reconcileExpiry, true);
          else if (retained?.phase === "orphan-cancelled" && !retained.cleanupIssued && retained.orphanCancellation &&
            retained.orphanCancellation.sessionGeneration === cap.generation &&
            retained.orphanCancellation.executor.instanceId === cap.authority.executor.instanceId &&
            deps.hasWorkspaceRestoreAuthority?.() === true && deps.captureOrphanCleanupReaderCompatibility?.()?.() === true &&
            cap.store.inspectTemporaryThreadTarget(retained, cap.authority)?.kind === "unbound" && cap.isCurrent())
            queueTemporaryThreadCleanup(token, cap, 1000, false, true);
        })
        .catch((error) => {
          deps.recordRuntimeEvent?.("routing", error, {
            phase: "temporary-thread-cleanup",
          });
          if (!cap.isCurrent()) return;
          try {
            const retained = cap.store
              .listTemporaryThreads()
              .find((value) => value.token === token);
            reportRetained(retained);
            if (retained && !retained.cleanupIssued &&
              (reconcileExpiry || retained.phase === "orphan-cancelled" ||
                isRetainedCreatedTemporaryCleanupEligible(retained, cap)) && cap.isCurrent())
              queueTemporaryThreadCleanup(token, cap, 60_000, reconcileExpiry, true);
          } catch {
            /* Unknown grant state never licenses a retry. */
          }
        })
        .finally(settle);
    }, delay);
    timer.unref?.();
    temporaryCleanupTimers.set(token, { timer, settle });
    if (!retry) restoreSettlementTasks.add(task);
    void task.finally(() => restoreSettlementTasks.delete(task));
  };
  /** Starts the quiet period for resolved groups or body-free expiry reconciliation; fresh input/authority revokes it. */
  const scheduleTemporaryThreadCleanup = (
    target: Queue.TelegramQueueTarget,
    ctx: TContext,
    reconcileExpiry = false,
    reportCancellationOutcome = false,
  ): void => {
    const cap = captureTemporaryThreadAuthority(ctx);
    if (
      !cap ||
      !deps.runWorkspaceOperation ||
      target.threadId === undefined
    )
      return;
    let entry: Threads.TelegramTemporaryThreadEntry | undefined;
    try {
      entry = cap.store
        .listTemporaryThreads()
        .find(
          (value) =>
            (value.phase === "created" || value.phase === "orphan-cancelled") &&
            isDeepStrictEqual(value.target, target),
        );
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "temporary-thread-cleanup-schedule",
      });
      return;
    }
    if (
      !entry ||
      entry.cleanupIssued ||
      entry.operatorUserId !== cap.operatorUserId ||
      entry.source.journalBindingKey !== cap.journalBindingKey
    )
      return;
    if (entry.phase === "orphan-cancelled" && (!entry.orphanCancellation || entry.orphanCancellation.sessionGeneration !== cap.generation ||
      entry.orphanCancellation.executor.instanceId !== cap.authority.executor.instanceId)) return;
    if (hasPendingRerouteForTemporaryCleanup(target, entry)) return;
    if (
      !reconcileExpiry &&
      !Threads.isTelegramTemporaryThreadFullyResolved(entry)
    ) {
      try {
        reconcileExpiry = Threads.getTelegramTemporaryThreadInputs(entry).some(
          (group) => !!deps.inspectRoutingInputGroupExpiry?.(group),
        );
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "temporary-thread-cleanup-schedule",
        });
        return;
      }
    }
    if (
      !reconcileExpiry &&
      !Threads.isTelegramTemporaryThreadFullyResolved(entry)
    )
      return;
    // No grace by default: the attempt still queues behind the Cancel's own Workspace operation, so the notice lands first.
    const requested = deps.temporaryThreadCleanupDelayMs;
    const delay =
      typeof requested === "number" && Number.isFinite(requested)
        ? Math.max(0, requested)
        : 0;
    queueTemporaryThreadCleanup(entry.token, cap, delay, reconcileExpiry, false, reportCancellationOutcome);
  };

  return {
    scheduleTemporaryThreadCleanup,
    wakeTemporaryThreadCleanup,
    runTemporaryThreadCleanup,
  };
}

interface TelegramHistoricalRoutingInputContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
> {
  readonly deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>;
  readonly retireRerouteChooserMessage: (
    chatId: number,
    messageId: number,
    fallbackText: string,
    assertCurrent?: () => void,
  ) => Promise<void>;
  readonly pendingUnboundReroutes: Map<string, PendingUnboundReroute<TMessage>>;
  readonly removePendingReroute: (id: string) => void;
  readonly captureTemporaryThreadAuthority: (
    ctx: TContext,
    extra?: () => boolean,
  ) => TemporaryThreadAuthority | undefined;
  readonly scheduleTemporaryThreadCleanup: (
    target: Queue.TelegramQueueTarget,
    ctx: TContext,
    reconcileExpiry?: boolean,
    reportCancellationOutcome?: boolean,
  ) => void;
  readonly expiredRoutingViews: Set<string>;
  readonly deleteAllTabMessages: (
    chatId: number,
    messageIds: readonly number[],
    isCurrent?: () => boolean,
  ) => Promise<void>;
  readonly captureOrphanCancellationReaders: () => (() => boolean) | undefined;
  readonly isTemporaryTabTarget: (
    target: Queue.TelegramQueueTarget | undefined,
  ) => boolean;
  readonly hasPendingRerouteForTarget: (
    target: Queue.TelegramQueueTarget,
    own?: (pending: PendingUnboundReroute<TMessage>) => boolean,
  ) => boolean;
}

function createTelegramHistoricalRoutingInput<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  context: TelegramHistoricalRoutingInputContext<TContext, TMessage, TCallbackQuery>,
) {
  const {
    deps,
    retireRerouteChooserMessage,
    pendingUnboundReroutes,
    removePendingReroute,
    captureTemporaryThreadAuthority,
    scheduleTemporaryThreadCleanup,
    expiredRoutingViews,
    deleteAllTabMessages,
    captureOrphanCancellationReaders,
    isTemporaryTabTarget,
    hasPendingRerouteForTarget,
  } = context;
  let cancellationReview: CancellationReview | undefined;
  /** Review recovery retains one source; its chooser completes only after every source is retained. */
  const recordRecoveredRerouteSource = (
    pending: PendingUnboundReroute<TMessage>,
    updateId: number,
    result: NonNullable<
      ReturnType<typeof Updates.abandonTelegramDeferredUpdate>
    >,
  ): boolean => {
    const cancellation = pending.abandonment!;
    (cancellation.sourceResults ??= new Map()).set(updateId, result);
    cancellation.attempted = true;
    return isPendingRerouteCancelled(pending);
  };
  const retireCancellationChooser = async (
    id: string,
    pending: PendingUnboundReroute<TMessage>,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    if (
      !isPendingRerouteCancelled(pending) ||
      !isCurrent() ||
      (!deps.deleteMessage && !deps.editInteractiveMessage) ||
      pending.chooserMessageId === undefined
    )
      return false;
    await retireRerouteChooserMessage(
      pending.sourceTarget.chatId,
      pending.chooserMessageId,
      "<b>⛔️ Routing cancelled.</b>",
    );
    if (!isCurrent() || pendingUnboundReroutes.get(id) !== pending)
      return false;
    removePendingReroute(id);
    return true;
  };
  /** Historical holds stay text-only; cancellation review accepts any owner input outside the business namespace. */
  const isReviewText = (
    message: Partial<TMessage> | undefined,
    anyKind = false,
  ): boolean => {
    if (
      !message ||
      message.chat?.type !== "private" ||
      !Number.isSafeInteger(message.chat.id) ||
      !Number.isSafeInteger(message.from?.id) ||
      message.from?.is_bot !== false ||
      !Number.isSafeInteger(message.message_id) ||
      message.message_id! <= 0 ||
      !Number.isSafeInteger(message.message_thread_id) ||
      message.message_thread_id! <= 0
    )
      return false;
    if (anyKind)
      return (
        (message as Record<string, unknown>).business_connection_id ===
        undefined
      );
    if (
      typeof message.text !== "string" ||
      !message.text.trim() ||
      message.text.trim().startsWith("/")
    )
      return false;
    const fields = message as Record<string, unknown>;
    return [
      "media_group_id",
      "business_connection_id",
      "photo",
      "video",
      "audio",
      "voice",
      "document",
      "animation",
      "sticker",
      "contact",
      "location",
      "venue",
      "poll",
      "dice",
      "story",
    ].every((key) => fields[key] === undefined);
  };
  const reviewMessage = (
    entry: RecoverySource["original"],
    anyKind = false,
  ): Partial<TMessage> | undefined => {
    const message = entry.update.message as Partial<TMessage> | undefined;
    if (
      entry.state !== "pending" ||
      entry.preApprovalExcluded ||
      entry.inputClaim ||
      entry.inputProvenance ||
      entry.queueOwner ||
      entry.queueReceiptId ||
      entry.queueHandoff ||
      entry.failure ||
      Object.keys(entry.update).some(
        (key) => key !== "update_id" && key !== "message",
      ) ||
      !isReviewText(message, anyKind) ||
      Reflect.has(message!, "pi_telegram_source_update_id")
    )
      return undefined;
    return message;
  };
  const needsHistoricalReview = (message: Partial<TMessage>): boolean => {
    if (!deps.threadStore)
      throw new Error("Historical routing requires a current Thread snapshot.");
    if (deps.threadStore.getBotState().threadMode === "disabled") return true;
    return !getTelegramRoutableThreadRecords(
      deps.threadStore.list(),
      deps.getLiveThreadTargets?.(),
    ).some(
      (record) =>
        record.target.chatId === message.chat!.id &&
        record.target.threadId === message.message_thread_id,
    );
  };
  /** New-world restart: forget previous-instance Live Rebind and temporary metadata, then try each positively disposable tab once. */
  const forgetPreviousWorld = async (
    input: Updates.TelegramHeldSourcePreparation<TContext>,
    captureTransport?: (ctx: TContext) => (() => boolean) | undefined,
  ): Promise<{ forgotten: number; deleted: number }> => {
    const result = { forgotten: 0, deleted: 0 };
    const {
      ctx,
      signal,
      journalBindingKey,
      isCurrent: preparedCurrent,
    } = input;
    const routingSources = new Set(input.routingSourceIds);
    const transport = captureTransport ? captureTransport(ctx) : () => true;
    const cap =
      transport &&
      captureTemporaryThreadAuthority(
        ctx,
        () =>
          !signal.aborted &&
          preparedCurrent() &&
          transport() &&
          deps.hasWorkspaceRestoreAuthority?.() === true,
      );
    const threads = deps.threadStore;
    if (
      !cap?.isCurrent() ||
      cap.journalBindingKey !== journalBindingKey ||
      !threads ||
      !deps.runWorkspaceOperation
    )
      return result;
    try {
      await deps.runWorkspaceOperation(
        {
          operationId: `new-world-${randomBytes(16).toString("hex")}`,
          operationKind: "workspace.forget-previous-world",
          assertCurrent() {
            cap.assertAdmission();
            assertRoutingAdmission(!signal.aborted);
          },
          scopes: [{ kind: "profile" }],
        },
        async () => {
          if (!cap.isCurrent()) return;
          await threads.load();
          if (!cap.isCurrent()) return;
          const self = cap.authority.executor.instanceId;
          const entries = cap.store.listTemporaryThreads();
          const preserved: string[] = [];
          const previousInstanceCleanup = new Set<string>();
          for (const entry of entries) {
            const heldByRoutingSource =
              entry.operatorUserId === cap.operatorUserId &&
              entry.phase === "created" &&
              cap.store.inspectTemporaryThreadTarget(entry, cap.authority)
                ?.kind === "temporary" &&
              Threads.getTelegramTemporaryThreadInputs(entry).some(
                (source) =>
                  source.journalBindingKey === journalBindingKey &&
                  source.updateIds.some((id) =>
                    routingSources.has(id),
                  ),
              );
            const previousInstanceForwardResolved =
              entry.operatorUserId === cap.operatorUserId &&
              entry.executor.instanceId !== self &&
              entry.source.journalBindingKey === journalBindingKey &&
              entry.phase === "created" &&
              !entry.cleanupIssued &&
              Threads.isTelegramTemporaryThreadForwardResolved(entry) &&
              cap.store.inspectTemporaryThreadTarget(entry, cap.authority)
                ?.kind === "temporary";
            if (heldByRoutingSource || previousInstanceForwardResolved)
              preserved.push(entry.token);
            if (previousInstanceForwardResolved)
              previousInstanceCleanup.add(entry.token);
          }
          const disposable = entries.flatMap((entry) =>
            entry.operatorUserId === cap.operatorUserId &&
            !preserved.includes(entry.token) &&
            entry.executor.instanceId !== self &&
            entry.phase === "created" &&
            entry.target &&
            cap.store.inspectTemporaryThreadTarget(entry, cap.authority)
              ?.kind === "temporary"
              ? [entry]
              : [],
          );
          const forgotten = cap.store.forgetPreviousWorld(
            cap.authority,
            preserved,
          );
          if (!forgotten) return;
          result.forgotten = forgotten.temporaryThreads.length;
          for (const entry of disposable) {
            const target = entry.target!;
            if (!cap.isCurrent() || !deps.callApi) break;
            await threads.load();
            const same = (
              value: { chatId: number; threadId?: number } | undefined,
            ) =>
              value?.chatId === target.chatId &&
              value.threadId === target.threadId;
            if (
              !cap.isCurrent() ||
              threads
                .listWorkspaceBindings()
                .some((value) => same(value.target)) ||
              threads
                .list()
                .some(
                  (record) => record.status === "active" && same(record.target),
                ) ||
              cap.store.listTemporaryThreads().some((entry) => same(entry.target))
            )
              continue;
            try {
              const required = [
                ...new Set([
                  cap.journalBindingKey,
                  entry.source.journalBindingKey,
                  ...Threads.getTelegramTemporaryThreadInputs(entry).map(
                    (input) => input.journalBindingKey,
                  ),
                ]),
              ];
              if (
                deps.inspectTemporaryThreadSources?.(
                  target,
                  required,
                  Threads.getTelegramTemporaryThreadInputs(entry),
                )?.length !== 0 ||
                !cap.isCurrent()
              )
                continue;
              // Exactly one attempt; the entry is already forgotten, so failure or silence leaves the tab without retry.
              if (
                (await deps.callApi<boolean>(
                  "deleteForumTopic",
                  {
                    chat_id: target.chatId,
                    message_thread_id: target.threadId,
                  },
                  { maxAttempts: 1, retrySafety: "non-idempotent", assertAuthority: () => assertRoutingAdmission(cap.isCurrent()) },
                )) === true
              )
                result.deleted++;
            } catch (error) {
              deps.recordRuntimeEvent?.("routing", error, {
                phase: "new-world-tab-delete",
              });
            }
          }
          // Same-instance session replacement may have lost a metadata-only timer after the source was already spent.
          // Reconstruct from retained tab/source proof under fresh authority, never from a prompt body or an issued delete.
          for (const entry of cap.store.listTemporaryThreads()) {
            if (!cap.isCurrent()) break;
            if (
              entry.phase !== "created" ||
              !entry.target ||
              entry.cleanupIssued ||
              entry.operatorUserId !== cap.operatorUserId ||
              entry.source.journalBindingKey !== journalBindingKey
            )
              continue;
            if (
              Threads.getTelegramTemporaryThreadInputs(entry).some(
                (group) => !!deps.inspectRoutingInputGroupExpiry?.(group),
              )
            ) {
              scheduleTemporaryThreadCleanup(entry.target, ctx, true);
              continue;
            }
            if (
              Threads.isTelegramTemporaryThreadForwardResolved(entry) &&
              (entry.executor.instanceId === self ||
                previousInstanceCleanup.has(entry.token))
            )
              scheduleTemporaryThreadCleanup(entry.target, ctx);
          }
        },
      );
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "new-world-forget",
      });
    }
    return result;
  };
  /** Historical temporary sources await the cold policy; warm bound/unknown sources never fall into ordinary dispatch. */
  const isRecordedTemporaryThreadInputHeld = (
    entry: RecoverySource["original"],
    ctx: TContext,
    signal: AbortSignal,
    historical = false,
  ): boolean => {
    const store = deps.getWorkspaceRestoreStore?.(),
      binding = deps.getAdmissionJournalBinding?.();
    if (!store || !binding) return false;
    const members = store
      .listTemporaryThreads()
      .filter((temporary) =>
        Threads.getTelegramTemporaryThreadInputs(temporary).some(
          (input) =>
            input.journalBindingKey === binding &&
            input.updateIds.includes(entry.updateId),
        ),
      );
    const cap = captureTemporaryThreadAuthority(ctx, () => !signal.aborted);
    return members.some((temporary) => {
      if (!cap?.isCurrent()) return true;
      const observation = store.inspectTemporaryThreadTarget(
        temporary,
        cap.authority,
      );
      return historical || !observation || observation.kind !== "temporary";
    });
  };
  const shouldHoldPendingInput = async (
    entry: RecoverySource["original"],
    ctx: TContext,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const binding = deps.getAdmissionJournalBinding?.();
    const current = () =>
      !signal.aborted &&
      deps.isContextActive?.(ctx) === true &&
      deps.getAdmissionJournalBinding?.() === binding;
    if (!current())
      throw new Error("Temporary Thread source generation ended.");
    const held = isRecordedTemporaryThreadInputHeld(entry, ctx, signal);
    if (!current())
      throw new Error("Temporary Thread source authority changed.");
    return held;
  };
  /** Captures leader epoch and admission journal binding now; the guard fails once either, the context or the signal changes. */
  const captureHistoricalRoutingGuard = (
    ctx: TContext,
    signal: AbortSignal,
  ): (() => boolean) => {
    const epoch = deps.getCurrentLeaderEpoch?.();
    const binding = deps.getAdmissionJournalBinding?.();
    return () =>
      !signal.aborted &&
      deps.isContextActive?.(ctx) === true &&
      epoch !== undefined &&
      deps.getCurrentLeaderEpoch?.() === epoch &&
      !!binding &&
      deps.getAdmissionJournalBinding?.() === binding;
  };
  /**
   * A restarted owner revives a chooser only when its saved clock proves nothing was selected, its tab is still
   * unbound and live threads exist to choose from; anything else keeps the protective startup hold.
   */
  const canReviveRoutingChooser = async (
    entry: RecoverySource["original"],
    message: Partial<TMessage> | undefined,
    ctx: TContext,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const lifetime = entry.routingInput,
      chooser = lifetime?.chooser,
      operator = deps.configStore.getAllowedUserId();
    if (
      !chooser || !deps.threadStore || operator === undefined ||
      !Updates.isRevivableTelegramRoutingInput(entry, Date.now()) || !matchesTelegramRoutingSource(entry, message, operator)
    )
      return false;
    const current = captureHistoricalRoutingGuard(ctx, signal);
    if (!current()) return false;
    await deps.threadStore.load();
    if (!current()) return false;
    const routable = getTelegramRoutableThreadRecords(
      deps.threadStore.list(),
      deps.getLiveThreadTargets?.(),
    );
    const at = (target: { chatId: number; threadId?: number } | undefined) =>
      target?.chatId === chooser.chatId && target.threadId === chooser.threadId;
    return (
      routable.length > 0 &&
      (chooser.threadId === undefined ||
        (!routable.some((record) => at(record.target)) &&
          !deps.threadStore
            .listWorkspaceBindings()
            .some((binding) => at(binding.target))))
    );
  };
  const shouldReviewHistoricalInput = async (
    entry: RecoverySource["original"],
    ctx: TContext,
    signal: AbortSignal,
  ): Promise<Updates.TelegramHistoricalReviewVerdict> => {
    if (signal.aborted) throw new Error("Historical routing generation ended.");
    const message = entry.update.message as Partial<TMessage> | undefined;
    if (await canReviveRoutingChooser(entry, message, ctx, signal))
      return "revive";
    const unsupported = !reviewMessage(entry);
    const retainable =
      unsupported &&
      entry.state === "pending" &&
      !entry.preApprovalExcluded &&
      !entry.inputClaim &&
      !entry.inputProvenance &&
      !entry.queueOwner &&
      !entry.queueReceiptId &&
      !entry.queueHandoff &&
      !entry.failure &&
      Object.keys(entry.update).every(
        (key) => key === "update_id" || key === "message",
      ) &&
      message?.chat?.type === "private" &&
      Number.isSafeInteger(message.chat.id) &&
      Number.isSafeInteger(message.from?.id) &&
      message.from?.is_bot === false &&
      Number.isSafeInteger(message.message_id) &&
      message.message_id! > 0 &&
      Number.isSafeInteger(message.message_thread_id) &&
      message.message_thread_id! > 0 &&
      !Reflect.has(message, "pi_telegram_source_update_id") &&
      !Reflect.has(message, "business_connection_id");
    const temporary = isRecordedTemporaryThreadInputHeld(
      entry,
      ctx,
      signal,
      true,
    );
    if (!retainable && temporary) return true;
    if (!retainable && unsupported) return false;
    if (signal.aborted) throw new Error("Historical routing generation ended.");
    const current = captureHistoricalRoutingGuard(ctx, signal);
    if (!current() || !deps.threadStore)
      throw new Error("Historical routing authority is unavailable.");
    await deps.threadStore.load();
    if (!current()) throw new Error("Historical routing authority changed.");
    // Raw unsupported startup originals stay protected even when a bound target outlives forgotten Restore membership.
    // Holding protects evidence, not sender authorization; owner-bearing sources keep their existing paths.
    return retainable ? "retain" : needsHistoricalReview(message!);
  };
  const recoveryPreview = (
    source: RecoverySource,
    owner: number,
    chatId: number,
    binding: string,
  ): string | undefined => {
    const entry = source.original;
    const message = reviewMessage(entry, true);
    if (!message || message.chat!.id !== chatId || message.from!.id !== owner)
      return undefined;
    for (const pending of pendingUnboundReroutes.values()) {
      if (
        pending.abandonment?.journalBindingKey === binding &&
        Updates.collectTelegramAdmissionSourceUpdateIds(
          pending.messages,
        ).includes(entry.updateId) &&
        // Revoked carriers describe a past attempt, not a live selection veto.
        // Current claim/entry authority still comes from the worker and journal CAS.
        pending.messages.some(
          (value) =>
            Updates.getTelegramUpdateExecutionFence(value)?.signal.aborted !==
            true,
        ) &&
        (!isPendingRerouteUntouched(pending) || pending.abandonment.running)
      )
        return undefined;
    }
    return formatTelegramRoutingInputPreview(message);
  };
  const expireRoutingInput = async (
    source: Updates.TelegramRoutingInputExpirySource,
    ctx: TContext,
    signal: AbortSignal,
  ): Promise<void> => {
    const operator = deps.configStore.getAllowedUserId(),
      epoch = deps.getCurrentLeaderEpoch?.(),
      generation = deps.getSessionGeneration?.(),
      instanceId = deps.getCurrentInstanceId?.(),
      scope = deps.getAdmissionScope?.();
    const sendTextReply = deps.sendTextReply, editInteractiveMessage = deps.editInteractiveMessage;
    const message = source.original.update.message as
      Partial<TMessage> | undefined;
    const admissionCurrent = () =>
      !signal.aborted &&
      operator !== undefined &&
      epoch !== undefined &&
      deps.isContextActive?.(ctx) === true &&
      deps.configStore.getAllowedUserId() === operator &&
      deps.getCurrentLeaderEpoch?.() === epoch &&
      deps.getSessionGeneration?.() === generation &&
      deps.getCurrentInstanceId?.() === instanceId &&
      deps.getAdmissionScope?.() === scope;
    const runtimeCurrent = () => admissionCurrent() && operator !== undefined &&
      deps.getAdmissionJournalBinding?.() === source.journalBindingKey &&
      source.original.routingInput?.operatorUserId === operator &&
      message?.from?.id === operator &&
      message.from.is_bot !== true &&
      message.chat?.type === "private";
    const current = () => runtimeCurrent() && source.isCurrent();
    if (!current() || !deps.runWorkspaceOperation) return;
    await deps.runWorkspaceOperation(
      {
        operationId: `routing-expiry-${randomBytes(16).toString("hex")}`,
        operationKind: "workspace.expire-unbound-routing",
        assertCurrent: () => assertRoutingAdmission(admissionCurrent()),
        scopes: [{ kind: "profile" }],
      },
      async () => {
        if (!current()) return;
        const restores = deps.getWorkspaceRestoreStore?.();
        if (deps.getWorkspaceRestoreStore && !restores) return;
        const temporary = restores
          ?.listTemporaryThreads()
          .find((entry) =>
            Threads.getTelegramTemporaryThreadInputs(entry).some(
              (input) =>
                input.journalBindingKey === source.journalBindingKey &&
                input.updateIds.includes(source.original.updateId),
            ),
          );
        const result = source.expire();
        if (!result) return;
        // Expiry revokes the donor carrier; old controls and late ACKs cannot issue another delivery. No body is archived.
        let movedIntoTab = false;
        let unissued = source.original.routingInput?.phase === "waiting" &&
          (!temporary || temporary.forwardProtocol === "one-shot-v1") &&
          ![...(temporary?.forwardedInputs ?? []), ...(temporary?.completedInputs ?? [])].some(input =>
            input.journalBindingKey === source.journalBindingKey && input.updateIds.includes(source.original.updateId));
        const views = new Map<string, { chatId: number; threadId?: number; messageId: number }>();
        const chooser = source.original.routingInput?.chooser;
        if (chooser) views.set(`${chooser.chatId}:${chooser.messageId}`, { ...chooser });
        for (const [id, pending] of pendingUnboundReroutes) {
          if (
            !Updates.collectTelegramAdmissionSourceUpdateIds(
              pending.messages,
            ).includes(source.original.updateId)
          )
            continue;
          movedIntoTab ||= pending.allTabCopiesForwarded !== undefined;
          unissued &&= isPendingRerouteUntouched(pending) || pending.phase.kind === "released";
          if (pending.chooserMessageId !== undefined)
            views.set(`${pending.sourceTarget.chatId}:${pending.chooserMessageId}`, {
              ...pending.sourceTarget, messageId: pending.chooserMessageId,
            });
          removePendingReroute(id);
        }
        const notice = formatTelegramRoutingExpiryNotice(unissued);
        const noticeKey = `${source.journalBindingKey}:${source.original.routingInput?.expiresAtMs}:${chooser ? `${chooser.chatId}:${chooser.messageId}` : source.original.updateId}`;
        if (runtimeCurrent() && !expiredRoutingViews.has(noticeKey)) {
          if (expiredRoutingViews.size >= 100) expiredRoutingViews.delete(expiredRoutingViews.values().next().value!);
          expiredRoutingViews.add(noticeKey);
          let visible = false;
          const assertNoticeAuthority = () => {
            if (!runtimeCurrent()) throw new Error("Routing expiry notice authority changed.");
          };
          for (const view of views.values()) {
            if (!runtimeCurrent() || !editInteractiveMessage || deps.editInteractiveMessage !== editInteractiveMessage) break;
            if (view.chatId !== message!.chat!.id || !Number.isSafeInteger(view.threadId) || view.threadId! <= 0) continue;
            try {
              await editInteractiveMessage(view.chatId, view.messageId, notice, "html", { inline_keyboard: [] }, {
                target: { chatId: view.chatId, threadId: view.threadId }, assertAuthority: assertNoticeAuthority,
              });
              visible = true;
            } catch (error) {
              deps.recordRuntimeEvent?.("routing", error, { phase: "routing-input-expiry-view" });
            }
          }
          // A temporary tab is about to disappear; a cold/missing chooser also needs an independent owned destination.
          const leader = instanceId ? deps.threadStore?.getActiveByInstanceId(instanceId) : undefined;
          if ((!visible || temporary?.target) && runtimeCurrent() && leader &&
              leader.target.chatId === message!.chat!.id && Number.isSafeInteger(leader.target.threadId) && leader.target.threadId! > 0) {
            const target = { chatId: leader.target.chatId, threadId: leader.target.threadId };
            try {
              const assertFallback = () => {
                assertNoticeAuthority();
                const active = deps.threadStore?.getActiveByInstanceId(instanceId!);
                if (deps.sendTextReply !== sendTextReply || active?.target.chatId !== target.chatId || active.target.threadId !== target.threadId)
                  throw new Error("Routing expiry notice destination changed.");
              };
              assertFallback();
              await sendTextReply(target.chatId, 0, notice, { parseMode: "HTML", target, assertAuthority: assertFallback });
            } catch (error) {
              deps.recordRuntimeEvent?.("routing", error, { phase: "routing-input-expiry-notice" });
            }
          } else if (!visible && runtimeCurrent()) {
            deps.recordRuntimeEvent?.("routing", "Routing expiry notice has no current owned Thread.", { phase: "routing-input-expiry-notice-unavailable" });
          }
        }
        // The scheduled stage captures only context/epoch and a tab token. It reconstructs disposition from body-free proof,
        // never closes over this source or asks the worker to retain a terminal prompt while metadata publication fails.
        if (temporary?.target && runtimeCurrent()) {
          scheduleTemporaryThreadCleanup(temporary.target, ctx, true);
          // A moved original already left All with its forward; only an unmoved one is deleted here.
          if (!movedIntoTab)
            await deleteAllTabMessages(
              temporary.target.chatId,
              getTelegramAllTabSourceMessageIds(
                [message!],
                temporary.target.chatId,
              ),
            );
        }
      },
    );
  };
  const renderCancellationReview = async (
    view: CancellationReview,
    isCurrent: () => boolean,
  ): Promise<void> => {
    if (!isCurrent()) return;
    const data = (action: string) =>
      `${TELEGRAM_PENDING_CANCELLATION_REVIEW_PREFIX}${view.id}:${action}`;
    const rows: Menu.TelegramReplyMarkup["inline_keyboard"] = [
      [{ text: "⬆️ Main menu", callback_data: "menu:back" }],
    ];
    const lines = [
      "<b>☑️ Review pending cancellations:</b>",
      "",
      "Finish stopping routing retries to retain the original privately. No new delivery is started; previously accepted work may continue. No Telegram message or Thread is deleted.",
    ];
    if (!view.sources.length)
      lines.push("", "No supported pending cancellations on this page.");
    for (const [index, source] of view.sources.entries()) {
      lines.push(
        "",
        `<b>${index + 1}. ${source.result ? "⛔️ Routing cancelled." : "Protected input"}</b>`,
        source.preview,
      );
      if (!source.result)
        rows.push([
          {
            text: `❌ Finish cancellation ${index + 1}`,
            callback_data: data(`retry:${index}`),
          },
        ]);
    }
    if (view.unsupported)
      lines.push(
        "",
        "Other protected inputs are not available in this view and remain untouched.",
      );
    if (view.nextAfterUpdateId !== undefined)
      rows.push([{ text: "🟣 More", callback_data: data("more") }]);
    rows.push([{ text: "🔄 Refresh", callback_data: data("refresh") }]);
    await deps.editInteractiveMessage!(
      view.target.chatId,
      view.messageId,
      lines.join("\n"),
      "html",
      { inline_keyboard: rows },
    );
  };
  const handleCancellationReview = async (
    query: TCallbackQuery,
    ctx: TContext,
  ): Promise<boolean> => {
    const matches = (view: CancellationReview) =>
      query.message?.message_id === view.messageId &&
      query.message.chat.id === view.target.chatId &&
      (query.message.message_thread_id === undefined ||
        query.message.message_thread_id === view.target.threadId);
    if (query.data?.startsWith(TELEGRAM_RETIRED_HISTORICAL_REVIEW_PREFIX)) {
      await deps.answerCallbackQuery(
        query.id,
        "This control is no longer available",
      );
      return true;
    }
    const ownsReview =
      query.data?.startsWith(TELEGRAM_PENDING_CANCELLATION_REVIEW_PREFIX) ===
      true;
    const prefix = TELEGRAM_PENDING_CANCELLATION_REVIEW_PREFIX;
    if (!ownsReview && cancellationReview && matches(cancellationReview)) {
      if (cancellationReview.running && cancellationReview.isCurrent()) {
        await deps.answerCallbackQuery(query.id, "Cancellation is in progress");
        return true;
      }
      cancellationReview = undefined;
      return false;
    }
    if (!ownsReview) return false;
    const unavailable = async () => {
      await deps.answerCallbackQuery(
        query.id,
        "Cancellation review expired or unavailable. Open Status again",
      );
      return true;
    };
    const execution = Updates.getTelegramUpdateExecutionFence(query);
    const chatId = query.message?.chat.id;
    const messageId = query.message?.message_id;
    if (
      execution?.isCurrent() !== true ||
      deps.isContextActive?.(ctx) !== true ||
      !deps.editInteractiveMessage ||
      !deps.runWorkspaceOperation ||
      query.message?.chat.type !== "private" ||
      typeof chatId !== "number" ||
      !Number.isSafeInteger(chatId) ||
      typeof messageId !== "number" ||
      !Number.isSafeInteger(messageId) ||
      messageId <= 0
    )
      return unavailable();
    const owner = deps.configStore.getAllowedUserId();
    const journalBindingKey = deps.getAdmissionJournalBinding?.();
    const epoch = deps.getCurrentLeaderEpoch?.();
    if (
      owner === undefined ||
      query.from.id !== owner ||
      query.from.is_bot ||
      !journalBindingKey ||
      epoch === undefined
    )
      return unavailable();
    const generation = deps.getSessionGeneration?.();
    const admissionCurrent = () =>
      execution.isCurrent() &&
      deps.isContextActive?.(ctx) === true &&
      deps.getSessionGeneration?.() === generation &&
      deps.configStore.getAllowedUserId() === owner &&
      deps.getCurrentLeaderEpoch?.() === epoch;
    const current = () => admissionCurrent() && deps.getAdmissionJournalBinding?.() === journalBindingKey;
    const parsed = query
      .data!.slice(prefix.length)
      .match(/^([a-z0-9]+):(retry:(\d+)|refresh|more)$/);
    const prior = cancellationReview;
    const open = query.data === `${prefix}open`;
    if (
      !open &&
      (!parsed ||
        !prior ||
        parsed[1] !== prior.id ||
        !matches(prior) ||
        !prior.isCurrent())
    )
      return unavailable();
    if (prior?.running && prior.isCurrent()) {
      await deps.answerCallbackQuery(query.id, "Cancellation is in progress");
      return true;
    }
    let view = prior;
    let selected: CancellationReview["sources"][number] | undefined;
    try {
      if (open || parsed?.[2] === "refresh" || parsed?.[2] === "more") {
        if (parsed?.[2] === "more" && prior?.nextAfterUpdateId === undefined)
          return unavailable();
        const next: CancellationReview = {
          id: randomBytes(16).toString("hex"),
          target: {
            chatId,
            ...(query.message.message_thread_id !== undefined
              ? { threadId: query.message.message_thread_id }
              : {}),
          },
          messageId,
          ownerUserId: owner,
          journalBindingKey,
          sources: [],
          unsupported: false,
          isCurrent: () => cancellationReview === next && current(),
        };
        cancellationReview = view = next;
        const page = Updates.inspectTelegramAbandoningUpdates(query, {
          journalBindingKey,
          isCurrent: next.isCurrent,
          ...(parsed?.[2] === "more"
            ? { afterUpdateId: prior!.nextAfterUpdateId }
            : {}),
        });
        if (!page) {
          if (cancellationReview === next) cancellationReview = undefined;
          return unavailable();
        }
        for (const source of page.sources) {
          const preview = recoveryPreview(
            source,
            owner,
            next.target.chatId,
            journalBindingKey,
          );
          if (preview === undefined) {
            next.unsupported = true;
            continue;
          }
          if (next.sources.length === 5) {
            next.nextAfterUpdateId = next.sources.at(-1)!.original.updateId;
            break;
          }
          next.sources.push({ ...source, preview });
        }
        next.nextAfterUpdateId ??= page.nextAfterUpdateId;
        next.running = true;
        await renderCancellationReview(next, next.isCurrent);
        if (next.isCurrent()) await deps.answerCallbackQuery(query.id);
      } else {
        if (!view || !parsed?.[3] || !parsed[2].startsWith("retry:"))
          return unavailable();
        selected = view.sources[Number(parsed[3])];
        if (!selected) return unavailable();
        const activeView = view;
        const source = selected;
        const isCurrent = () =>
          current() &&
          activeView.isCurrent() &&
          recoveryPreview(
            source,
            owner,
            activeView.target.chatId,
            journalBindingKey,
          ) !== undefined;
        view.running = true;
        const readers = captureOrphanCancellationReaders();
        await deps.runWorkspaceOperation(
          {
            operationId: `workspace-cancellation-recovery:${query.id}`,
            operationKind: "workspace.recover-unbound-cancellation",
            assertCurrent: () => assertRoutingAdmission(admissionCurrent()),
            scopes: [{ kind: "profile" }],
          },
          async () => {
            if (!isCurrent()) return;
            source.result ??= source.retry({
              operatorAuthorityId: `telegram-owner:${owner}`,
              isCurrent,
            });
            if (!source.result) {
              await unavailable();
              return;
            }
            for (const [id, pending] of pendingUnboundReroutes) {
              if (
                pending.abandonment?.ownerUserId !== owner ||
                pending.abandonment.journalBindingKey !== journalBindingKey ||
                !Updates.collectTelegramAdmissionSourceUpdateIds(
                  pending.messages,
                ).includes(source.original.updateId)
              )
                continue;
              if (
                !recordRecoveredRerouteSource(
                  pending,
                  source.original.updateId,
                  source.result,
                )
              )
                continue;
              try {
                if (await retireCancellationChooser(id, pending, isCurrent)) {
                  retainCancelledOrphanIntent(pending, ctx, isCurrent, readers);
                  scheduleTemporaryThreadCleanup(pending.sourceTarget, ctx);
                }
              } catch (error) {
                deps.recordRuntimeEvent?.("routing", error, {
                  phase: "recovered-chooser-cleanup",
                });
              }
            }
            await renderCancellationReview(activeView, isCurrent);
            if (isCurrent())
              await deps.answerCallbackQuery(query.id, "Routing cancelled");
          },
        );
      }
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "unbound-cancellation-recovery",
      });
      if (current())
        await deps.answerCallbackQuery(
          query.id,
          selected?.result
            ? "Routing cancelled; view update failed. Retry the same button"
            : "Recovery incomplete; inputs stay protected. Check /telegram-status --debug",
        );
    } finally {
      if (view) view.running = false;
    }
    return true;
  };
  /**
   * A cancelled input in an unbound (non-temporary) tab leaves nothing to route: once no chooser, queue, live owner,
   * Workspace/Restore record or retained journal arrival still names the tab, it is deleted like a routing tab. Any
   * missing proof or failure keeps the tab; this never retries and never blocks the Cancel outcome.
   */
  const retainCancelledOrphanIntent = (
    pending: PendingUnboundReroute<TMessage>,
    ctx: TContext,
    isCancelCurrent: () => boolean,
    readers: (() => boolean) | undefined,
  ): "not-needed" | "admitted" | "unavailable" | "unconfirmed" => {
    const { chatId, threadId } = pending.sourceTarget;
    if (threadId === undefined || pending.temporaryThread || isTemporaryTabTarget(pending.sourceTarget) ||
      hasPendingRerouteForTarget(pending.sourceTarget) || !pending.abandonment || !isPendingRerouteCancelled(pending)) return "not-needed";
    if (!readers) return "unavailable";
    try {
      const leader = deps.hasWorkspaceRestoreAuthority, inspect = deps.inspectRestoreSourceAbandonment,
        sources = deps.inspectTemporaryThreadSources, getStore = deps.getWorkspaceRestoreStore;
      if (!leader || !inspect || !sources || !getStore) return "unavailable";
      const extra = () => isCancelCurrent() && readers() && deps.hasWorkspaceRestoreAuthority === leader && leader() &&
        deps.inspectRestoreSourceAbandonment === inspect && deps.inspectTemporaryThreadSources === sources && deps.getWorkspaceRestoreStore === getStore &&
        isCancelCurrent() && readers();
      if (!extra()) return "unavailable";
      const cap = captureTemporaryThreadAuthority(ctx, extra);
      if (!cap || cap.generation === undefined || !Number.isSafeInteger(cap.generation) || cap.generation < 0 || !cap.isCurrent() ||
        cap.journalBindingKey !== pending.abandonment.journalBindingKey) return "unavailable";
      const input = { journalBindingKey: cap.journalBindingKey, updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(pending.messages) };
      const list = cap.store.listTemporaryThreads;
      const retained = list.call(cap.store).filter(value => value.target?.chatId === chatId && value.target.threadId === threadId);
      const prior = retained.length === 1 ? retained[0] : undefined;
      if (!cap.isCurrent()) return "unavailable";
      if (prior?.phase === "orphan-cancelled" && prior.cleanupIssued) return "unconfirmed";
      const superseded = prior?.phase === "orphan-cancelled" && !prior.cleanupIssued &&
        prior.operatorUserId === cap.operatorUserId && prior.executor.instanceId === cap.authority.executor.instanceId &&
        prior.orphanCancellation && prior.orphanCancellation.sessionGeneration < cap.generation ? prior : undefined;
      // Even an immediately clear tab needs durable issuance: a lost delete ACK must survive a later fresh Cancel.
      const register = cap.store.registerCancelledOrphanThread;
      if (typeof register !== "function") return "unavailable";
      const registered = register.call(cap.store, input, { chatId, threadId }, randomBytes(16).toString("hex"), {
        ...cap.authority, sessionGeneration: cap.generation,
        isCurrent: () => cap.isCurrent() && getStore() === cap.store && cap.store.registerCancelledOrphanThread === register &&
          cap.store.listTemporaryThreads === list && cap.isCurrent(),
      }, (id, key = input.journalBindingKey) => {
        const evidence = inspect(id, key);
        return evidence?.retainedPath && evidence.originalTarget ? { ...evidence, retainedPath: evidence.retainedPath } : undefined;
      }, superseded);
      if (registered || (prior?.phase === "orphan-cancelled" && prior.operatorUserId === cap.operatorUserId &&
        prior.source.journalBindingKey === cap.journalBindingKey && prior.orphanCancellation?.sessionGeneration === cap.generation &&
        prior.orphanCancellation.executor.instanceId === cap.authority.executor.instanceId)) return "admitted";
      return "unavailable";
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, { phase: "orphan-cancel-intent-registration", chatId, threadId });
      return "unconfirmed";
    }
  };

  return {
    retireCancellationChooser,
    retainCancelledOrphanIntent,
    handleCancellationReview,
    reviewMessage,
    isReviewText,
    needsHistoricalReview,
    expireRoutingInput,
    shouldReviewHistoricalInput,
    shouldHoldPendingInput,
    forgetPreviousWorld,
  };
}

type RoutingStatePhase = <T>(operation: (authority: Threads.TelegramWorkspaceRestoreAuthority) => T) => Promise<T>;

export interface TelegramImplicitCreation {
  updateId: number;
  name: string;
  createdAtSec: number;
  target: { chatId: number; threadId: number };
}

/** Mobile may name the tab after the input; generic names need an immediately following update. */
export function findTelegramImplicitCreation<K, V extends TelegramImplicitCreation>(
  observations: Map<K, V>, message: { text?: string; caption?: string; date?: number; message_thread_id?: number }, updateId: number,
  current: (value: V) => boolean,
  onAdopt?: (value: V, token: string) => void,
) {
  const text = (message.text ?? message.caption ?? "").trim();
  let match: { key: K; implicit: V } | undefined;
  for (const [key, implicit] of observations) {
    const matches = message.message_thread_id !== undefined
      ? implicit.target.threadId === message.message_thread_id
      : ((implicit.name && text.startsWith(implicit.name)) || implicit.updateId === updateId - 1) &&
        implicit.createdAtSec > 0 && message.date !== undefined && message.date >= implicit.createdAtSec &&
        message.date - implicit.createdAtSec <= TELEGRAM_IMPLICIT_ALL_INPUT_WINDOW_SEC;
    if (matches && implicit.updateId < updateId && (!match || implicit.updateId > match.implicit.updateId) && current(implicit))
      match = { key, implicit };
  }
  if (!match) return;
  const { key, implicit } = match;
  return {
    target: implicit.target,
    addressed: message.message_thread_id !== undefined,
    current: () => observations.get(key) === implicit,
    consume(token: string) {
      if (observations.get(key) !== implicit) return;
      if (onAdopt) onAdopt(implicit, token);
      else observations.delete(key);
    },
  };
}

type NativeTab = ReturnType<typeof findTelegramImplicitCreation>;

type FreshRoutingGuard = (entry: Threads.TelegramTemporaryThreadEntry) =>
  Required<Pick<TelegramApi.TelegramApiCallOptions, "signal" | "assertAuthority" | "issueTemporaryRouting">>;

/** Under profile admission, only a new durable reservation may issue the single creation request. */
async function openTelegramRoutingTab(
  store: Threads.TelegramWorkspaceRestore,
  group: Threads.TelegramTemporaryThreadInput,
  authority: Threads.TelegramWorkspaceRestoreAuthority,
  callApi: NonNullable<ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["callApi"]>,
  record?: ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["recordRuntimeEvent"],
  phase?: RoutingStatePhase,
  native?: NativeTab,
  freshGuard?: FreshRoutingGuard,
) {
  const { operatorUserId, isCurrent } = authority;
  if (native) {
    const adopt = (grant: Threads.TelegramWorkspaceRestoreAuthority) =>
      store.registerImplicitTemporaryThread(group, native.target, randomBytes(16).toString("hex"),
        { ...grant, isCurrent: () => grant.isCurrent() && native.current() });
    const entry = phase ? await phase(adopt) : adopt(authority);
    if (entry) {
      if (!isCurrent() || !native.current()) return { entry, openedNow: false };
      native.consume(entry.token);
      try {
        await callApi("editForumTopic", { chat_id: operatorUserId, message_thread_id: native.target.threadId,
          name: TELEGRAM_TEMPORARY_THREAD_NAME }, { maxAttempts: 1, assertAuthority: () => assertRoutingAdmission(isCurrent()) });
      } catch (error) { record?.("routing", error, { phase: "temporary-thread-name" }); }
      return { entry, openedNow: true };
    }
  }
  if (native?.addressed) return { entry: undefined, openedNow: false };
  const source = { journalBindingKey: group.journalBindingKey, updateId: group.updateIds[0]! };
  const reserve = (scope: Threads.TelegramWorkspaceRestoreAuthority) =>
    store.reserveTemporaryThread(source, randomBytes(16).toString("hex"), scope, group);
  const reservation = phase ? await phase(reserve) : reserve(authority);
  const held = { entry: reservation?.entry, openedNow: false };
  if (!reservation?.reserved || !isCurrent()) return held;
  let created: { message_thread_id?: unknown } | undefined;
  try {
    created = await callApi("createForumTopic", { chat_id: operatorUserId, name: TELEGRAM_TEMPORARY_THREAD_NAME },
      { maxAttempts: 1, retrySafety: "non-idempotent", assertAuthority: () => assertRoutingAdmission(isCurrent()),
        ...freshGuard?.(reservation.entry) });
  } catch (error) {
    record?.("routing", error, { phase: "temporary-thread-create" });
    return held;
  }
  const threadId = created?.message_thread_id;
  if (!isCurrent() || typeof threadId !== "number" || !Number.isSafeInteger(threadId) || threadId <= 0) return held;
  const acknowledge = (scope: Threads.TelegramWorkspaceRestoreAuthority) =>
    store.acknowledgeTemporaryThread(reservation.entry, { chatId: operatorUserId, threadId }, scope);
  const entry = phase ? await phase(acknowledge) : acknowledge(authority);
  return entry ? { entry, openedNow: true, copyGuard: freshGuard?.(entry) } : held;
}

async function copyTelegramAllInput(
  target: { chatId: number; threadId: number },
  messageIds: number[],
  isCurrent: () => boolean,
  callApi: NonNullable<ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["callApi"]>,
  record?: ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["recordRuntimeEvent"],
  guard?: ReturnType<FreshRoutingGuard>,
) {
  const copyTarget = { ...target };
  const route = {
    chat_id: copyTarget.chatId,
    message_thread_id: copyTarget.threadId,
    from_chat_id: target.chatId,
    disable_notification: true,
  };
  const options = {
    maxAttempts: 1,
    retrySafety: "non-idempotent" as const,
    assertAuthority() {
      if (!isCurrent())
        throw new Error("Temporary Thread source forwarding authority changed.");
    },
    ...guard,
  };
  try {
    // An album moves as one album; forwardMessages skips what it cannot forward, so a short reply is not a move.
    const copies =
      messageIds.length === 1
        ? [
            await callApi<{ message_id?: unknown }>(
              "forwardMessage",
              { ...route, message_id: messageIds[0] },
              options,
            ),
          ]
        : await callApi<Array<{ message_id?: unknown }>>(
            "forwardMessages",
            { ...route, message_ids: messageIds },
            options,
          );
    if (!isCurrent()) return;
    const copyIds = Array.isArray(copies)
      ? copies.map((copy) => copy?.message_id)
      : [];
    if (
      copyIds.length !== messageIds.length ||
      !copyIds.every(
        (id): id is number =>
          typeof id === "number" && Number.isSafeInteger(id) && id > 0,
      ) ||
      new Set(copyIds).size !== copyIds.length
    )
      return;
    return copyIds;
  } catch (error) {
    if (isCurrent()) record?.("routing", error, { phase: "temporary-thread-source-forward" });
    // An ordinary copy failure can leave a route-only chooser. A rejected grant cannot authorize publication.
    if (guard && error instanceof TelegramApi.TelegramApiAuthorityError) throw error;
    return;
  }
}

/** A donor tombstone permits no UI in a bound or unidentifiable former routing tab. */
export async function getTelegramAllInputExpiryView(
  store: Threads.TelegramWorkspaceRestore | undefined, phase: RoutingStatePhase,
  journalBindingKey: string, entry: RecoverySource["original"],
) {
  const clock = entry.routingInput, chooser = clock?.chooser;
  if (!store || !chooser?.threadId || chooser.chatId !== clock?.operatorUserId) return;
  const tab = store.listTemporaryThreads().find(value => value.source.journalBindingKey === journalBindingKey &&
    value.source.updateId === entry.updateId && value.operatorUserId === chooser.chatId &&
    value.target?.chatId === chooser.chatId && value.target.threadId === chooser.threadId);
  if (!tab || await phase(grant => store.inspectTemporaryThreadTarget(tab, grant)?.kind) !== "temporary") return;
  const unissued = clock.phase === "waiting" && tab.forwardProtocol === "one-shot-v1" &&
    !tab.forwardedInputs?.length && !tab.completedInputs?.length;
  return { chat_id: chooser.chatId, message_id: chooser.messageId, parse_mode: "HTML",
    text: formatTelegramRoutingExpiryNotice(unissued), reply_markup: { inline_keyboard: [] } };
}

/** Redraw needs an untouched single-source tab. A verified discard only needs its own untouched group. */
function adoptWaitingRoutingGroup(store: Threads.TelegramWorkspaceRestore,
  grant: Threads.TelegramWorkspaceRestoreAuthority, threadId: number, group: Threads.TelegramTemporaryThreadInput,
  purpose: "cancel" | "redraw", matchesToken?: (token: string) => boolean) {
  const chatId = grant.operatorUserId;
  const matches = store.listTemporaryThreads().filter(tab => tab.target?.chatId === chatId && tab.target.threadId === threadId);
  const tab = matches[0];
  if (matches.length !== 1 || !tab || (matchesToken && !matchesToken(tab.token)) ||
      tab.phase !== "created" || tab.operatorUserId !== chatId || tab.cleanupIssued ||
      tab.forwardProtocol !== "one-shot-v1" || tab.source.journalBindingKey !== group.journalBindingKey ||
      (purpose === "redraw" && (tab.source.updateId !== group.updateIds[0] || !isDeepStrictEqual(tab.inputs, [group]))) ||
      !tab.inputs?.some(value => isDeepStrictEqual(value, group)) ||
      [tab.forwardedInputs, tab.completedInputs, tab.cancelledInputs].some(list => list?.some(value => isDeepStrictEqual(value, group))) ||
      store.inspectTemporaryThreadTarget(tab, grant)?.kind !== "temporary") return;
  return isDeepStrictEqual(tab.executor, grant.executor) ? tab : store.adoptTemporaryThread(tab, grant);
}

/** Consume a verified journal disposition while its source is still locked. Warm callers cannot adopt a replacement. */
export function recordTelegramRoutingCancellation(store: Threads.TelegramWorkspaceRestore,
  grant: Threads.TelegramWorkspaceRestoreAuthority,
  proof: Threads.TelegramTemporaryThreadCancellationEvidence & { chatId: number; threadId: number },
  expected?: Threads.TelegramTemporaryThreadEntry) {
  if (proof.chatId !== grant.operatorUserId) return;
  const group = { journalBindingKey: proof.journalBindingKey, updateIds: [proof.updateId] };
  const tab = expected ?? adoptWaitingRoutingGroup(store, grant, proof.threadId, group, "cancel");
  if (!tab || tab.target?.chatId !== proof.chatId || tab.target.threadId !== proof.threadId) return;
  const recorded = store.recordTemporaryThreadInputCancellation(tab, group, grant, id => id === proof.updateId ? proof : undefined);
  if (!recorded || !recorded.cancelledInputs?.some(value => isDeepStrictEqual(value, group)) ||
      !store.listTemporaryThreads().some(row => isDeepStrictEqual(row, recorded)))
    throw new Error("All cancellation metadata was not confirmed.");
  return recorded;
}

/** A successful edit of a non-inline chooser returns its Message. Never infer a new grant from the request. */
export async function editTelegramAllInputChooser(
  callApi: NonNullable<ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["callApi"]>,
  chooser: TelegramUpdateJournalRoutingChooser,
  view: { chooserText: string; replyMarkup: Menu.TelegramReplyMarkup },
  options: Pick<TelegramApiCallOptions, "signal"> & { assertAuthority(): void },
) {
  const edited = await callApi<TelegramApi.TelegramMessage & { reply_markup?: unknown }>("editMessageText", {
    chat_id: chooser.chatId, message_id: chooser.messageId, parse_mode: "HTML",
    text: view.chooserText, reply_markup: view.replyMarkup,
  }, { ...options, maxAttempts: 1, retrySafety: "non-idempotent" });
  options.assertAuthority();
  if (edited?.message_id !== chooser.messageId || edited.chat?.id !== chooser.chatId || edited.chat.type !== "private" ||
      (edited.message_thread_id !== undefined && edited.message_thread_id !== chooser.threadId) ||
      !isDeepStrictEqual(edited.reply_markup, view.replyMarkup))
    throw new Error("All chooser redraw was not acknowledged.");
}

/** Publish an All chooser without transferring its polling custody to a Pi client. */
export async function publishTelegramAllInputChooser(input: {
  kind: "start" | "help" | "name" | "new" | "compact" | "continue" | "abort" | "next" | "stop" | "text" | "attachment" | NonNullable<ReturnType<typeof Commands.getTelegramSelectedMenuName>>;
  phase: RoutingStatePhase;
  freshGuard?: FreshRoutingGuard;
  store: Threads.TelegramWorkspaceRestore;
  authority: Threads.TelegramWorkspaceRestoreAuthority;
  group: Threads.TelegramTemporaryThreadInput;
  records: readonly Threads.TelegramTopicTargetRecord[];
  messageId: number;
  albumIds?: number[];
  native?: NativeTab;
  sibling?: Threads.TelegramTemporaryThreadEntry;
  unboundThreadId?: number;
  sourceSha256: string;
  recorded?: TelegramUpdateJournalRoutingInput;
  canCancel?: boolean;
  canRestore?: boolean;
  /** Separate from copied prompt eligibility. Only a negotiated exact command may offer Restore. */
  restoreCommand?: Exclude<Commands.TelegramHeldCommandName, "help">;
  callApi: NonNullable<ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["callApi"]>;
  record: NonNullable<ThreadLiveRebind.TelegramLiveRebindRuntimeDeps<unknown>["recordRuntimeEvent"]>;
}) {
  const { store, authority, group, records, messageId, callApi, record } = input;
  const { isCurrent, operatorUserId: chatId } = authority;
  if (!records.length || !isCurrent()) return;
  const options = { maxAttempts: 1, retrySafety: "non-idempotent" as const, assertAuthority: () => assertRoutingAdmission(isCurrent()) };
  const attachment = input.kind === "attachment";
  const command = input.kind === "text" || attachment ? undefined : input.kind;
  const addressed = input.unboundThreadId !== undefined || !!input.sibling || input.native?.addressed;
  const start = input.kind === "start", canCancel = input.canCancel && (addressed ? input.kind === "text" : start);
  // Bind the copy and the chooser to the same original, clock and physical tab. Executor adoption changes none of them.
  const textProof = (token: string, chooser: TelegramUpdateJournalRoutingChooser, copyId: number, publishedAtMs: number) =>
    createHash("sha256").update(JSON.stringify([group.journalBindingKey, input.sourceSha256, token,
      chooser.chatId, chooser.threadId, chooser.messageId, copyId, publishedAtMs])).digest("hex");
  if (input.recorded) {
    const { chooser: recorded, publishedAtMs } = input.recorded;
    if (recorded?.chatId !== chatId || !recorded.threadId) return;
    const text = recorded.allText === true ? undefined : recorded.allText;
    if (start ? recorded.allStartCopyId === undefined : !text || text.copyId === messageId) return;
    const entry = await input.phase(grant => adoptWaitingRoutingGroup(store, grant, recorded.threadId!, group, "redraw",
      text && (token => text.proofSha256 === textProof(token, recorded, text.copyId, publishedAtMs))));
    if (!entry || !isCurrent()) return;
    // A new route nonce forces an observable edit even if the route-only chooser already showed its root.
    const route = start ? entry.token : entry.token.slice(0, 16) + randomBytes(8).toString("hex");
    const choices = createAllInputChoices(route, command, canCancel);
    try {
      await editTelegramAllInputChooser(callApi, recorded, {
        chooserText: formatTelegramTemporaryThreadChooserText(command),
        replyMarkup: buildTelegramUnboundRerouteChooserMarkup(route, records, choices.initialRoot),
      }, options);
      return { entry, choices, publishedAtMs, chooser: recorded, copyId: text?.copyId ?? recorded.allStartCopyId ?? undefined };
    } catch (error) {
      // An unchanged root can still navigate, but cannot acknowledge a fresh Cancel nonce.
      if (!start || !TelegramApi.isTelegramApiRequestRejected(error, "editMessageText") || !TelegramApi.isTelegramMessageNotModifiedError(error)) throw error;
      options.assertAuthority();
      return { entry, choices: createAllInputChoices(entry.token, command), publishedAtMs, chooser: recorded, copyId: recorded.allStartCopyId ?? undefined };
    }
  }
  const sibling = input.sibling;
  let entry: Threads.TelegramTemporaryThreadEntry | undefined;
  const unboundThreadId = input.unboundThreadId;
  let copyGuard: ReturnType<FreshRoutingGuard> | undefined;
  const ids = input.albumIds ?? [messageId];
  if (unboundThreadId !== undefined) {
    // Bind one in-place chooser to the whole polling group without creating a temporary owner.
    if (input.native || sibling || ids.length !== group.updateIds.length || ids[0] !== messageId ||
        (input.albumIds && (!attachment || ids.length < 2 || ids.length > 10)) ||
        await input.phase(grant => store.inspectTemporaryThreadTarget({ unboundThreadId }, grant)?.kind) !== "unbound") return;
  } else if (sibling) {
    const native = input.native;
    if (native && (!native.addressed || !isDeepStrictEqual(sibling.target, native.target))) return;
    entry = await input.phase(grant => {
      if ((native && !native.current()) || store.inspectTemporaryThreadTarget(sibling, grant)?.kind !== "temporary") return;
      const current = isDeepStrictEqual(sibling.executor, grant.executor) ? sibling : store.adoptTemporaryThread(sibling, grant);
      return current && store.recordTemporaryThreadInput(current, group, grant);
    });
  } else {
    const opened = await openTelegramRoutingTab(store, group, authority, callApi, record, input.phase, input.native, input.freshGuard);
    if (!opened.openedNow) return;
    if ("copyGuard" in opened) copyGuard = opened.copyGuard;
    entry = opened.entry;
  }
  const target = unboundThreadId !== undefined ? { chatId, threadId: unboundThreadId } : entry?.target;
  if (!target || !isCurrent()) return;
  const copies = addressed ? undefined : await copyTelegramAllInput(target, ids, isCurrent, callApi, record, copyGuard);
  options.assertAuthority();
  const route = entry && !sibling ? entry.token : randomBytes(16).toString("hex");
  const choices = createAllInputChoices(route, command, canCancel, !!copies &&
    ((input.kind === "text" || attachment) ? input.canRestore : input.restoreCommand === input.kind));
  const markup = buildTelegramUnboundRerouteChooserMarkup(route, records, choices.initialRoot);
  const body = {
    chat_id: chatId, message_thread_id: target.threadId, parse_mode: "HTML",
    text: formatTelegramTemporaryThreadChooserText(command), reply_markup: markup,
    ...(copies || addressed ? { reply_parameters: { message_id: copies?.[0] ?? messageId, allow_sending_without_reply: true } } : {}),
  };
  // Only a confirmed copy in this newly created tab can anchor a guarded first publication.
  let publication: TelegramApi.TelegramApiCallOptions = options;
  if (copyGuard && entry?.target && copies?.every(id => !ids.includes(id))) {
    const { issueTemporaryRouting, signal, assertAuthority } = copyGuard;
    const expected = JSON.stringify(body);
    let used = false;
    publication = { ...options, signal, assertAuthority, initialRoutingChooser(encoded) {
      if (used || encoded !== expected) return;
      used = true;
      return issueTemporaryRouting;
    } };
  }
  const result = await callApi<TelegramApi.TelegramMessage & { reply_markup?: unknown }>("sendMessage", body, publication);
  options.assertAuthority();
  // Outside a temporary tab only the bot's own chooser may be edited or removed.
  if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0 ||
      (!entry && (ids.includes(result.message_id) || result.chat?.id !== chatId || result.chat.type !== "private" ||
        result.message_thread_id !== target.threadId || !isDeepStrictEqual(result.reply_markup, markup))))
    throw new Error("Routing chooser publication was not acknowledged.");
  const copyId = copies?.[0], publishedAtMs = Date.now();
  const chooser: TelegramUpdateJournalRoutingChooser = { chatId, threadId: target.threadId, messageId: result.message_id };
  if (start && !addressed) chooser.allStartCopyId = copyId ?? null;
  // Direct originals and album mappings have no single-copy redraw proof.
  else chooser.allText = entry && !input.albumIds && copyId && copyId !== messageId && copyId !== chooser.messageId
    ? { copyId, proofSha256: textProof(entry.token, chooser, copyId, publishedAtMs) } : true;
  return { entry, choices, copyId, albumCopies: input.albumIds && copies, chooser, publishedAtMs,
    async afterArm() {
      if (!copies || (!start && !attachment) || copies.some(id => ids.includes(id) || id === chooser.messageId)) return;
      for (const id of ids) {
        if (!isCurrent()) return;
        try { await callApi("deleteMessage", { chat_id: chatId, message_id: id }, options); }
        catch (error) { record("routing", error, { phase: "all-tab-source-delete", chatId, messageId: id }); }
      }
    } };
}

/** A selected destination receives a copy, never the temporary tab's message or reply context. */
export async function publishTelegramReroutedAllInput(
  originals: TelegramApi.TelegramMessage[],
  copyIds: number[] | undefined,
  target: { chatId: number; threadId: number },
  current: () => boolean,
  callApi: Parameters<typeof copyTelegramAllInput>[3],
  record: Parameters<typeof copyTelegramAllInput>[4],
) {
  const copies = await copyTelegramAllInput(target, copyIds ?? originals.map(message => message.message_id), current, callApi, record);
  if (!copies || copies.length !== originals.length || !current()) throw new Error("Reroute destination copy was not confirmed.");
  return originals.map((original, index) => Turns.withTelegramTurnReplyAnchor(Media.stripCrossTabTelegramReplyContext({
    ...original, message_id: copies[index]!, message_thread_id: target.threadId,
    // Album admission already records membership. A single file needs the same prompt-only
    // restriction across IPC and recipient restart, without changing its native caption.
    ...(originals.length === 1 && original.text === undefined && { [Media.TELEGRAM_REROUTED_FILE_FIELD]: true }),
  })));
}

interface TelegramRerouteChooserPublicationContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
> {
  readonly deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>;
  readonly reportHeldRoutingInput?: TelegramThreadRerouteRuntimePorts<TMessage, TContext>["reportHeldRoutingInput"];
  readonly captureTemporaryThreadAuthority: (
    ctx: TContext,
    extra?: () => boolean,
  ) => TemporaryThreadAuthority | undefined;
  readonly cancelTemporaryThreadCleanup: (token: string) => void;
  readonly guidedUnboundTopicKeys: Set<string>;
  readonly storePendingUnboundReroute: (
    messages: TMessage[],
    dispatchKind?: "prompt" | "command",
    presentationTarget?: { chatId: number; threadId: number; },
  ) => string;
  readonly pendingUnboundReroutes: Map<string, PendingUnboundReroute<TMessage>>;
  readonly rememberRerouteChooser: (
    id: string,
    messageId: number | undefined,
  ) => void;
  readonly pendingUnboundRerouteMediaGroups: Map<string, { messages: TMessage[]; timer: ReturnType<typeof setTimeout>; guards: Array<(() => void) | undefined> }>;
  readonly reservedCommandNames: () => Set<string>;
  readonly getPromptTemplateCommands: () => ReturnType<typeof PromptTemplates.getTelegramPromptTemplateCommands>;
  readonly moveAllTabSourceIntoTab: (
    pending: PendingUnboundReroute<TMessage>,
    target: { chatId: number; threadId: number; },
    isCurrent: () => boolean,
  ) => Promise<number | undefined>;
  readonly removePendingReroute: (id: string) => void;
}

function createTelegramRerouteChooserPublication<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  context: TelegramRerouteChooserPublicationContext<TContext, TMessage, TCallbackQuery>,
) {
  const {
    deps,
    captureTemporaryThreadAuthority,
    cancelTemporaryThreadCleanup,
    guidedUnboundTopicKeys,
    storePendingUnboundReroute,
    pendingUnboundReroutes,
    rememberRerouteChooser,
    pendingUnboundRerouteMediaGroups,
    reservedCommandNames,
    getPromptTemplateCommands,
    moveAllTabSourceIntoTab,
    removePendingReroute,
    reportHeldRoutingInput,
  } = context;
  const notifiedHolds = new Set<string>();
  const implicitThreadCreations = new Map<
    string,
    TelegramImplicitCreation & {
      ctx: TContext;
      operatorUserId: number;
      journalBindingKey: string;
      executor: Threads.TelegramWorkspaceRestoreExecutor;
      generation: number | undefined;
      scope: string | undefined;
    }
  >();
  const recordUnboundTemporaryThreadInput = async (
    messages: TMessage[],
    ctx: TContext,
  ): Promise<boolean> => {
    const message = messages[0],
      target = message && Updates.getTelegramMessageTarget(message);
    const store = deps.getWorkspaceRestoreStore?.();
    if (!target?.threadId || !store) return false;
    let found = store
      .listTemporaryThreads()
      .find(
        (entry) =>
          entry.phase === "created" &&
          entry.target &&
          entry.target.chatId === target.chatId &&
          entry.target.threadId === target.threadId,
      );
    const key = formatTelegramTargetKey(target),
      implicit = implicitThreadCreations.get(key);
    if (!found && !implicit) return false;
    const updateIds = Updates.collectTelegramAdmissionSourceUpdateIds(messages);
    const operatorUserId = deps.configStore.getAllowedUserId();
    const cap = captureTemporaryThreadAuthority(ctx, () =>
      messages.every(
        (source) =>
          Updates.getTelegramUpdateExecutionFence(source)?.isCurrent() ===
            true &&
          source.chat.type === "private" &&
          source.chat.id === target.chatId &&
          source.message_thread_id === target.threadId &&
          source.from?.id === operatorUserId &&
          source.from?.is_bot === false,
      ),
    );
    if (!found && implicit) {
      // The first live input group (one message or an album) adopts the native tab, whatever its kind.
      if (
        !deps.runWorkspaceOperation ||
        !cap ||
        implicit.ctx !== ctx ||
        implicit.operatorUserId !== cap.operatorUserId ||
        implicit.journalBindingKey !== cap.journalBindingKey ||
        !isDeepStrictEqual(implicit.executor, cap.authority.executor) ||
        implicit.generation !== deps.getSessionGeneration?.() ||
        implicit.scope !== deps.getAdmissionScope?.() ||
        !updateIds.length ||
        updateIds.some((id) => id <= implicit.updateId) ||
        !cap.isCurrent()
      ) {
        implicitThreadCreations.delete(key);
        return false;
      }
      found = store.registerImplicitTemporaryThread(
        { journalBindingKey: cap.journalBindingKey, updateIds },
        { chatId: target.chatId, threadId: target.threadId },
        randomBytes(16).toString("hex"),
        {
          ...cap.authority,
          isCurrent: () =>
            cap.isCurrent() && implicitThreadCreations.get(key) === implicit,
        },
      );
      if (!found || !cap.isCurrent())
        throw new Error(
          "Implicit Telegram Thread registration was not acknowledged; source remains protected.",
        );
      implicitThreadCreations.delete(key);
      // Adopted native tabs share the routing name; a failed rename never blocks routing.
      try {
        await deps.callApi?.("editForumTopic", {
          chat_id: target.chatId,
          message_thread_id: target.threadId,
          name: TELEGRAM_TEMPORARY_THREAD_NAME,
        });
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "temporary-thread-name",
        });
      }
    }
    if (!found) return false;
    cancelTemporaryThreadCleanup(found.token);
    if (
      !deps.runWorkspaceOperation ||
      !cap ||
      cap.operatorUserId !== found.operatorUserId ||
      cap.journalBindingKey !== found.source.journalBindingKey ||
      !updateIds.length ||
      !cap.isCurrent()
    ) {
      throw new Error(
        "Temporary Thread input membership requires exact current source authority.",
      );
    }
    // The caller already holds the profile Workspace admission (the non-reentrant gate): no nested operation here.
    let entry = store
      .listTemporaryThreads()
      .find(
        (value) =>
          value.token === found.token &&
          isDeepStrictEqual(value.source, found.source) &&
          isDeepStrictEqual(value.target, target),
      );
    if (!entry)
      throw new Error(
        "Temporary Thread input target changed before membership publication.",
      );
    entry = cap.adopt(entry);
    if (
      !entry ||
      !cap.isCurrent() ||
      !store.recordTemporaryThreadInput(
        entry,
        { journalBindingKey: cap.journalBindingKey, updateIds },
        cap.authority,
      ) ||
      !cap.isCurrent()
    ) {
      throw new Error(
        "Temporary Thread input membership was not acknowledged; the source remains protected.",
      );
    }
    return true;
  };
  /** Publishes a root chooser; a revived source edits its recorded chooser back to life instead of posting another. */
  const publishRerouteChooser = async (
    pending: PendingUnboundReroute<TMessage>,
    text: string,
    replyMarkup: Menu.TelegramReplyMarkup,
    sendOptions: {
      target?: Queue.TelegramQueueTarget;
      replyToMessageId?: number;
    },
  ): Promise<number | undefined> => {
    const target = pending.sourceTarget;
    const recorded = Updates.getTelegramUpdateRoutingInput(
      pending.messages[0],
    )?.chooser;
    if (
      recorded &&
      deps.editInteractiveMessage &&
      recorded.chatId === target.chatId &&
      recorded.threadId === target.threadId
    ) {
      try {
        await deps.editInteractiveMessage(
          recorded.chatId,
          recorded.messageId,
          text,
          "html",
          replyMarkup,
        );
        return recorded.messageId;
      } catch (error) {
        // The old chooser may be gone; a fresh one keeps the same saved deadline.
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "chooser-revival",
        });
      }
    }
    return deps.sendInteractiveMessage!(
      target.chatId,
      text,
      "html",
      replyMarkup,
      sendOptions,
    );
  };
  const sendUnboundRerouteChooserNow = async (
    messages: TMessage[],
    ctx: TContext,
    assertAlbumCurrent?: () => void,
  ): Promise<void> => {
    const message = messages[0];
    if (!message || !deps.threadStore) return;
    const records = deps.threadStore.list();
    const activeRecords = getTelegramRoutableThreadRecords(
      records,
      deps.getLiveThreadTargets?.(),
    );
    const sourceTarget =
      typeof message.message_thread_id === "number"
        ? { chatId: message.chat.id, threadId: message.message_thread_id }
        : undefined;
    const sourceKey = sourceTarget
      ? formatTelegramTargetKey(sourceTarget)
      : undefined;
    const includeGuidance = sourceKey
      ? !guidedUnboundTopicKeys.has(sourceKey)
      : true;
    if (sourceKey) guidedUnboundTopicKeys.add(sourceKey);
    if (activeRecords.length === 0) {
      await deps.sendTextReply(
        message.chat.id,
        message.message_id,
        [
          includeGuidance ? formatTelegramUnboundTopicGuidance() : undefined,
          `This thread is not bound to a Pi instance. Open an active Pi thread or run ${Commands.formatTelegramPiCommandHtml("/telegram-connect")} from a Pi session to bind one.`,
        ]
          .filter((line): line is string => typeof line === "string")
          .join("\n\n"),
        { parseMode: "HTML", target: sourceTarget },
      );
      return;
    }
    const command =
      messages.length === 1
        ? getKnownTelegramAllTabCommand(messages)
        : undefined;
    const rerouteId = storePendingUnboundReroute(
      messages,
      command ? "command" : "prompt",
    );
    if (!assertAlbumCurrent) {
      for (const source of messages) {
        Updates.reportTelegramUpdateDeferred(source);
      }
    }
    const inTemporaryThread = await recordUnboundTemporaryThreadInput(
      messages,
      ctx,
    );
    assertAlbumCurrent?.();
    const pending = pendingUnboundReroutes.get(rerouteId)!;
    if (inTemporaryThread) pending.temporaryMembership = true;
    // Any input kind, single or grouped, is cancellable once every source can be retained privately.
    if (
      sourceTarget &&
      deps.runWorkspaceOperation &&
      deps.editInteractiveMessage &&
      deps.getAdmissionJournalBinding &&
      deps.getCurrentLeaderEpoch &&
      deps.isContextActive?.(ctx) === true
    ) {
      const ownerUserId = deps.configStore.getAllowedUserId();
      const journalBindingKey = deps.getAdmissionJournalBinding();
      if (
        ownerUserId !== undefined &&
        journalBindingKey &&
        messages.every(
          (source) =>
            source.chat.type === "private" &&
            source.from?.id === ownerUserId &&
            Updates.getTelegramUpdateExecutionFence(source)?.isCurrent() ===
              true &&
            Updates.supportsTelegramDeferredAbandonment(
              source,
              journalBindingKey,
            ),
        )
      ) {
        const leaderEpoch = deps.getCurrentLeaderEpoch();
        if (leaderEpoch !== undefined)
          pending.abandonment = { ownerUserId, journalBindingKey, leaderEpoch };
      }
    }
    const text = formatTelegramTemporaryThreadChooserText(command?.name);
    pending.rootChooserText = text;
    const replyMarkup = buildTelegramUnboundRerouteChooserMarkup(
      rerouteId,
      activeRecords,
      {
        canRestore: sourceTarget !== undefined,
        canCancel: !!pending.abandonment,
        getDisplayTitle: deps.getDisplayTitle,
      },
    );
    if (deps.sendInteractiveMessage) {
      const chooserId = await publishRerouteChooser(
        pending,
        text,
        replyMarkup,
        sourceTarget
          ? { target: sourceTarget, replyToMessageId: message.message_id }
          : { replyToMessageId: message.message_id },
      );
      rememberRerouteChooser(rerouteId, chooserId);
      return;
    }
    const chooserId = await deps.sendTextReply(
      message.chat.id,
      message.message_id,
      text,
      {
        parseMode: "HTML",
        target: sourceTarget,
      },
    );
    rememberRerouteChooser(rerouteId, chooserId);
  };
  const sendUnboundRerouteChooser = async (
    message: TMessage,
    ctx: TContext,
  ): Promise<void> => {
    const groupKey = Media.getTelegramMediaGroupKey(message);
    if (!groupKey) {
      await sendUnboundRerouteChooserNow([message], ctx);
      return;
    }
    const existing = pendingUnboundRerouteMediaGroups.get(groupKey);
    if (existing) clearTimeout(existing.timer);
    const messages = [...(existing?.messages ?? []), message];
    const authority = deps.runWorkspaceOperation && captureRoutingAdmission(deps, ctx);
    const execution = Updates.createTelegramUpdateExecutionFenceGuard(message);
    const messageId = message.message_id;
    const guards = [...(existing?.guards ?? []), authority && (() => {
      authority();
      execution();
      assertRoutingAdmission(message.message_id === messageId && Media.getTelegramMediaGroupKey(message) === groupKey);
    })];
    const assertCurrent = () => { for (const guard of guards) guard?.(); };
    const timer = setTimeout(() => {
      pendingUnboundRerouteMediaGroups.delete(groupKey);
      // A media group's timer runs outside any request, so it takes the same profile admission as a single message.
      const send = async (): Promise<void> => {
        assertCurrent();
        await sendUnboundRerouteChooserNow(messages, ctx, assertCurrent);
      };
      const task = deps.runWorkspaceOperation
        ? deps.runWorkspaceOperation(
            {
              operationId: `workspace-unbound-group:${groupKey}:${randomBytes(8).toString("hex")}`,
              assertCurrent: guards.every(Boolean) ? assertCurrent : undefined,
              operationKind: "workspace.route-unbound-thread",
              scopes: [{ kind: "profile" }],
            },
            send,
          )
        : send();
      void task.catch((error) => {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "unbound-media-group-chooser",
        });
      });
    }, 1200);
    timer.unref?.();
    pendingUnboundRerouteMediaGroups.set(groupKey, { messages, timer, guards });
    Updates.reportTelegramUpdateDeferred(message);
  };
  const getKnownTelegramAllTabCommand = (messages: readonly TelegramRoutedMessage[]): Commands.ParsedTelegramCommand | undefined => {
    const command = Commands.parseTelegramOperatorCommand(messages);
    if (!command) return undefined;
    if (reservedCommandNames().has(command.name)) return command;
    if (Commands.findTelegramExtensionCommand(command.name)) return command;
    if (
      getPromptTemplateCommands().some(
        (template) => template.command === command.name,
      )
    ) {
      return command;
    }
    return undefined;
  };
  /**
   * An All input gets one source-bound tab. The original stays deferred in All until explicit routing,
   * and an existing entry is reused on replay, so restart never creates a second tab or retries an unknown one.
   */
  /**
   * Opens (or adopts) the routing tab for input sent from All. One text message may carry a command; anything else,
   * a voice note, a file or a coalesced album, is held untouched as one prompt.
   */
  const sendAllTabTemporaryInputChooser = async (
    command: Commands.ParsedTelegramCommand | undefined,
    commandText: string,
    messages: readonly TMessage[],
    ctx: TContext,
  ): Promise<boolean> => {
    const message = messages[0];
    if (!message) return false;
    if (messages.some(input => input.message_thread_id !== undefined))
      throw new Error("An addressed Telegram input cannot open an All routing tab.");
    const updateIds = Updates.collectTelegramAdmissionSourceUpdateIds(messages);
    const updateId = updateIds[0];
    const operator = deps.configStore.getAllowedUserId();
    const originals = messages.map(input => ({
      input, messageId: input.message_id, execution: Updates.getTelegramUpdateExecutionFence(input),
    }));
    const sourcesCurrent = () => messages.length === originals.length &&
      originals.every(({ input, messageId, execution }, index) =>
        messages[index] === input && input.message_id === messageId && input.message_thread_id === undefined &&
        input.chat.type === "private" && input.chat.id === operator && input.from?.id === operator &&
        execution !== undefined && Updates.getTelegramUpdateExecutionFence(input) === execution && execution.isCurrent());
    const cap = captureTemporaryThreadAuthority(ctx, sourcesCurrent);
    if (
      !cap ||
      !deps.runWorkspaceOperation ||
      !deps.callApi ||
      updateId === undefined ||
      updateIds.length !== messages.length ||
      operator !== cap.operatorUserId ||
      !cap.isCurrent()
    )
      return false;
    const { store, operatorUserId, journalBindingKey, epoch, authority } = cap,
      current = cap.isCurrent;
    const group = { journalBindingKey, updateIds };
    const find = () =>
      store
        .listTemporaryThreads()
        .find(
          (entry) =>
            entry.source.journalBindingKey === journalBindingKey &&
            entry.source.updateId === updateId,
        );
    let entry: Threads.TelegramTemporaryThreadEntry | undefined;
    // A tab opened by this call, by the bot or adopted from the client, gets the input's one forwarded copy; re-entry
    // after a restart finds its tab already prepared and never forwards again.
    let openedNow = false;
    await deps.runWorkspaceOperation(
      {
        operationId: `temporary-thread-${randomBytes(16).toString("hex")}`,
        operationKind: "workspace.temporary-thread",
        assertCurrent() {
          cap.assertAdmission();
          assertRoutingAdmission(sourcesCurrent());
        },
        scopes: [{ kind: "profile" }],
      },
      async () => {
        if (!current()) return;
        let found = find();
        found = found && cap.adopt(found);
        if (found) {
          entry = found;
          return;
        }
        const native = findTelegramImplicitCreation(implicitThreadCreations, message, updateId, implicit =>
          implicit.ctx === ctx && implicit.operatorUserId === cap.operatorUserId &&
          implicit.journalBindingKey === cap.journalBindingKey && isDeepStrictEqual(implicit.executor, cap.authority.executor) &&
          implicit.generation === deps.getSessionGeneration?.() && implicit.scope === deps.getAdmissionScope?.());
        ({ entry, openedNow } = await openTelegramRoutingTab(store, group, authority, deps.callApi!, deps.recordRuntimeEvent,
          undefined, native));
      },
    );
    if (!current() || !entry)
      throw new Error(
        "Temporary Thread authority changed; the input remains retryable.",
      );
    // Only a lone text message is rewritten for command detection; media keeps its caption and payload.
    const held: TMessage[] =
      messages.length === 1 && typeof message.text === "string"
        ? [
            Updates.carryTelegramUpdateExecutionFence(message, {
              ...message,
              text: commandText,
              caption: undefined,
            } as TMessage),
          ]
        : [...messages];
    if (entry.phase !== "created" || !entry.target) {
      for (const input of held) Updates.reportTelegramUpdateDeferred(input);
      deps.recordRuntimeEvent?.("routing", new Error(TELEGRAM_THREADED_ROUTING_UNAVAILABLE_ERROR), { phase: "temporary-thread-unconfirmed", updateIds: [...updateIds], forwarded: messages.some(Media.isTelegramForwardedMessage) });
      // The input stays durably retained, but All is input-only: surface the hold locally so it is never silent.
      try {
        if (notifiedHolds.has(entry.token)) return true;
        reportHeldRoutingInput?.(ctx, {
          reason: "temporary-thread-unconfirmed",
          updateIds: [...updateIds],
          forwarded: messages.some(Media.isTelegramForwardedMessage),
        });
        if (notifiedHolds.size >= 256) notifiedHolds.delete(notifiedHolds.values().next().value!);
        notifiedHolds.add(entry.token);
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "temporary-thread-unconfirmed-notice",
        });
      }
      return true;
    }
    const target = entry.target;
    if (openedNow) deps.recordRuntimeEvent?.("routing", "Routing tab prepared for input without a Thread address.", {
      phase: "temporary-thread-addressless-input", updateId, forwarded: messages.some(Media.isTelegramForwardedMessage),
      hasReply: !!(message.reply_to_message || message.external_reply), inputCount: messages.length,
    });
    const records = getTelegramRoutableThreadRecords(
      deps.threadStore?.list() ?? [],
      deps.getLiveThreadTargets?.(),
    );
    const rerouteId = storePendingUnboundReroute(
      held,
      command ? "command" : "prompt",
      target,
    );
    const pending = pendingUnboundReroutes.get(rerouteId)!;
    pending.temporaryThread = entry;
    pending.allTabCopies = getTelegramAllTabSourceMessageIds(
      messages,
      target.chatId,
    );
    for (const input of held) Updates.reportTelegramUpdateDeferred(input);
    // Cancel is offered only when the exact source can still be abandoned; the tab removal needs that retention first.
    if (
      deps.editInteractiveMessage &&
      held.every((input) =>
        Updates.supportsTelegramDeferredAbandonment(input, journalBindingKey),
      )
    ) {
      pending.abandonment = {
        ownerUserId: operatorUserId,
        journalBindingKey,
        leaderEpoch: epoch,
      };
    }
    pending.rootChooserText = formatTelegramTemporaryThreadChooserText(
      command?.name,
    );
    const tabCopyId = openedNow
      ? await moveAllTabSourceIntoTab(pending, target, current)
      : undefined;
    if (!current()) {
      removePendingReroute(rerouteId);
      throw new Error("Temporary Thread source presentation authority changed.");
    }
    if (
      openedNow &&
      !pending.allTabCopiesForwarded &&
      pending.allTabCopies.length === held.length
    )
      pending.allTabSourceRetained = true;
    try {
      if (!deps.sendInteractiveMessage)
        throw new Error("Temporary Thread chooser publication is unavailable.");
      const chooserId = await publishRerouteChooser(
        pending,
        pending.rootChooserText,
        buildTelegramUnboundRerouteChooserMarkup(rerouteId, records, {
          canRestore: true,
          canCancel: !!pending.abandonment,
          getDisplayTitle: deps.getDisplayTitle,
        }),
        tabCopyId === undefined
          ? { target }
          : { target, replyToMessageId: tabCopyId },
      );
      rememberRerouteChooser(rerouteId, chooserId);
    } catch (error) {
      removePendingReroute(rerouteId);
      throw error;
    }
    return true;
  };

  return {
    sendAllTabTemporaryInputChooser,
    implicitThreadCreations,
    getKnownTelegramAllTabCommand,
    sendUnboundRerouteChooser,
  };
}

interface TelegramRerouteForwardingContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
> {
  readonly dispatchCommandOrPrompt: (
    messages: TMessage[],
    ctx: TContext,
  ) => Promise<void>;
  readonly promptEnqueue: (
    messages: TMessage[],
    ctx: TContext,
  ) => Promise<Queue.PendingTelegramTurn>;
  readonly dismissRerouteChooserMessage: (
    query: TCallbackQuery,
    assertExecutionCurrent?: () => void,
  ) => Promise<boolean>;
  readonly removePendingReroute: (id: string) => void;
  readonly scheduleTemporaryThreadCleanup: (
    target: Queue.TelegramQueueTarget,
    ctx: TContext,
    reconcileExpiry?: boolean,
    reportCancellationOutcome?: boolean,
  ) => void;
  readonly deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>;
  readonly deleteAllTabCopies: (
    pending: PendingUnboundReroute<TMessage>,
    isCurrent?: () => boolean,
  ) => Promise<void>;
  readonly findCreatedTemporaryThread: (
    target: Queue.TelegramQueueTarget,
  ) => Threads.TelegramTemporaryThreadEntry | undefined;
  readonly captureTemporaryThreadAuthority: (
    ctx: TContext,
    extra?: () => boolean,
  ) => TemporaryThreadAuthority | undefined;
  readonly resolvePendingRerouteForwardSource: (
    pending: PendingUnboundReroute<TMessage>,
  ) => { chatId: number; sourceUpdateIds: number[]; sourceMessageIds: number[]; messageIds: number[]; } | undefined;
  readonly cloneTelegramMessagesForThread: (
    messages: TMessage[],
    threadId: number,
    copies?: ReadonlyMap<number, number>,
  ) => TMessage[];
  readonly isTemporaryReroute: (
    pending: PendingUnboundReroute<TMessage>,
  ) => boolean;
}

function createTelegramRerouteForwarding<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  context: TelegramRerouteForwardingContext<TContext, TMessage, TCallbackQuery>,
) {
  const {
    dispatchCommandOrPrompt,
    promptEnqueue,
    dismissRerouteChooserMessage,
    removePendingReroute,
    scheduleTemporaryThreadCleanup,
    deps,
    deleteAllTabCopies,
    findCreatedTemporaryThread,
    captureTemporaryThreadAuthority,
    resolvePendingRerouteForwardSource,
    cloneTelegramMessagesForThread,
    isTemporaryReroute,
  } = context;
  const dispatchPendingRerouteMessages = async (
    pending: Pick<
      PendingUnboundReroute<TMessage>,
      "dispatchKind" | "sourceTarget" | "temporaryThread"
    >,
    messages: TMessage[],
    ctx: TContext,
  ): Promise<void> => {
    if (pending.dispatchKind === "command") {
      await dispatchCommandOrPrompt(messages, ctx);
      // Every command chooser deferred its exact original, whether the tab came from Telegram or the bridge.
      // A queued command retains its separately reported receipt; this cannot settle accepted queue custody.
      for (const message of messages)
        Updates.reportTelegramUpdateCompleted(message);
      return;
    }
    await promptEnqueue(messages, ctx);
  };
  const finalizePendingReroute = async (
    rerouteId: string,
    pending: PendingUnboundReroute<TMessage>,
    query: TCallbackQuery,
    successMessage: string,
    ctx: TContext,
    assertExecutionCurrent = Updates.createTelegramUpdateExecutionFenceGuard(
      query,
    ),
    retainRecord = false,
  ): Promise<void> => {
    assertExecutionCurrent();
    const dismissed = await dismissRerouteChooserMessage(
      query,
      assertExecutionCurrent,
    );
    assertExecutionCurrent();
    if (dismissed) {
      // A retained record no longer matches any chooser, so a late duplicate tap reads as expired.
      if (retainRecord) pending.chooserMessageId = undefined;
      else {
        removePendingReroute(rerouteId);
        // Exact chooser removal releases the pending-reroute veto; schedule before ancillary effects can fail.
        scheduleTemporaryThreadCleanup(pending.sourceTarget, ctx);
      }
      await deps.answerCallbackQuery(query.id, successMessage);
      await deleteAllTabCopies(pending);
      return;
    }
    pending.phase = {
      kind: "finalizing",
      message: successMessage,
      ...(retainRecord ? { retainRecord: true as const } : {}),
    };
    const autoCleanupToast =
      successMessage === "Sent" &&
      isAutoCleanupEligibleTemporaryForward(
        pending,
        findCreatedTemporaryThread(pending.sourceTarget),
      );
    if (!retainRecord) scheduleTemporaryThreadCleanup(pending.sourceTarget, ctx);
    await deps.answerCallbackQuery(
      query.id,
      autoCleanupToast
        ? successMessage
        : `${successMessage}; tap again to clear the menu`,
    );
  };
  const isTemporaryThreadForwardIssued = (
    pending: PendingUnboundReroute<TMessage>,
  ): boolean => {
    try {
      const entry =
        pending.temporaryThread ??
        findCreatedTemporaryThread(pending.sourceTarget);
      const store = deps.getWorkspaceRestoreStore?.();
      if ((entry || pending.temporaryMembership) && !store) return true;
      const stored =
        entry &&
        store
          ?.listTemporaryThreads()
          .find((value) => value.token === entry.token);
      const updateIds = Updates.collectTelegramAdmissionSourceUpdateIds(
        pending.messages,
      );
      return !!stored?.forwardedInputs?.some((input) =>
        input.updateIds.some((id) => updateIds.includes(id)),
      );
    } catch {
      return true;
    }
  };
  /** Publishes the durable one-time Forward fact for this chooser's exact group; false means nothing may be sent. */
  const issueTemporaryThreadForward = (
    pending: PendingUnboundReroute<TMessage>,
    ctx: TContext,
  ): boolean => {
    const entry =
      pending.temporaryThread ??
      findCreatedTemporaryThread(pending.sourceTarget);
    const cap = captureTemporaryThreadAuthority(ctx);
    if (!entry || !cap) return false;
    const group = {
      journalBindingKey: entry.source.journalBindingKey,
      updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(
        pending.messages,
      ),
    };
    try {
      const current = cap.store
        .listTemporaryThreads()
        .find((value) => value.token === entry.token);
      const adopted =
        current && cap.isCurrent() ? cap.adopt(current) : undefined;
      return (
        !!adopted &&
        cap.isCurrent() &&
        !!cap.store.recordTemporaryThreadForwardIssued(
          adopted,
          group,
          cap.authority,
        ) &&
        cap.isCurrent()
      );
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "temporary-thread-forward-issue",
      });
      return false;
    }
  };
  /** Publish display copies under the native one-shot grant; positive output is not input/source settlement. */
  const publishPendingRerouteCopies = async (
    pending: PendingUnboundReroute<TMessage>,
    record: Threads.TelegramTopicTargetRecord,
    ctx: TContext,
    assertExecutionCurrent: () => void,
    foreign: boolean,
  ): Promise<(() => void) | undefined> => {
    const source = resolvePendingRerouteForwardSource(pending);
    const target = { ...record.target };
    const recordIdentity = (value: Threads.TelegramTopicTargetRecord | undefined) => value && ({
      target: value.target, profileKey: value.profileKey, owner: value.owner,
      instanceId: value.instanceId, slot: value.slot, createdAtMs: value.createdAtMs,
    });
    const bindingIdentity = () => deps.threadStore!.listWorkspaceBindings()
      .filter((value) => isDeepStrictEqual(value.target, target))
      .map((value) => ({ bindingKey: value.bindingKey, sessionId: value.sessionId, sessionKey: value.sessionKey,
        cwd: value.cwd, workspaceKey: value.workspaceKey, instanceSlot: value.instanceSlot, slot: value.slot,
        target: value.target }));
    const expectedRecord = structuredClone(recordIdentity(record));
    const expectedBindings = structuredClone(bindingIdentity());
    const ownership = deps.getTargetOwnership?.(target);
    if (
      !source || !deps.callApi || expectedBindings.length > 1 ||
      (foreign && (!ownership || ownership.instanceId !== record.instanceId ||
        !ownership.ownerGeneration || !ownership.recipientBindingKey))
    )
      return;
    const expectedOwnership = ownership && structuredClone(ownership);
    const cap = captureTemporaryThreadAuthority(ctx, () => {
      try {
        assertExecutionCurrent();
        const current = getTelegramRoutableThreadRecords(deps.threadStore!.list(), deps.getLiveThreadTargets?.())
          .find((value) => isDeepStrictEqual(value.target, target));
        return isDeepStrictEqual(recordIdentity(current), expectedRecord) &&
          isDeepStrictEqual(bindingIdentity(), expectedBindings) &&
          (!foreign || Bus.isTelegramBusForwardOwnershipCurrent(expectedOwnership!, deps.getTargetOwnership?.(target)));
      } catch { return false; }
    });
    if (!cap?.isCurrent()) return;
    const temporary = pending.temporaryThread ?? findCreatedTemporaryThread(pending.sourceTarget);
    if (!temporary || !issueTemporaryThreadForward(pending, ctx)) return;
    pending.phase = { kind: "forward-unknown" };
    const assertRecipientCurrent = (): void => {
      assertExecutionCurrent();
      if (!cap.isCurrent()) throw new Error("Reroute publication recipient authority changed.");
    };
    const assertPublicationCurrent = (): void => {
      assertRecipientCurrent();
      const entry = cap.store.listTemporaryThreads().find((value) => value.token === temporary.token);
      const ids = [...source.sourceUpdateIds].sort((a, b) => a - b);
      if (
        !entry || entry.phase !== "created" || entry.cleanupIssued ||
        entry.operatorUserId !== cap.operatorUserId ||
        !isDeepStrictEqual(entry.executor, cap.authority.executor) ||
        !isDeepStrictEqual(entry.target, pending.sourceTarget) ||
        !entry.forwardedInputs?.some((input) => input.journalBindingKey === cap.journalBindingKey &&
          isDeepStrictEqual(input.updateIds, ids)) ||
        !isDeepStrictEqual(resolvePendingRerouteForwardSource(pending), source)
      )
        throw new Error("Reroute publication source authority changed.");
    };
    try {
      assertPublicationCurrent();
      // Bot API requires ascending source IDs. Preserve the source-UID association even if copy IDs reorder them.
      const order = source.messageIds.map((_, index) => index)
        .sort((a, b) => source.messageIds[a]! - source.messageIds[b]!);
      const messageIds = order.map((index) => source.messageIds[index]!);
      const body = { chat_id: target.chatId, message_thread_id: target.threadId,
        from_chat_id: source.chatId, disable_notification: true };
      const options = { maxAttempts: 1, retrySafety: "non-idempotent" as const, assertAuthority: assertPublicationCurrent };
      const copies = messageIds.length === 1
        ? [await deps.callApi<{ message_id?: unknown }>("forwardMessage", { ...body, message_id: messageIds[0] }, options)]
        : await deps.callApi<Array<{ message_id?: unknown }>>("forwardMessages", { ...body, message_ids: messageIds }, options);
      assertPublicationCurrent();
      const copyIds = Array.isArray(copies) ? copies.map((copy) => copy?.message_id) : [];
      if (
        copyIds.length !== messageIds.length ||
        !copyIds.every((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
        new Set(copyIds).size !== copyIds.length
      )
        return;
      pending.rerouteCopies = { target, bySourceUpdateId: new Map(order.map((index, position) =>
        [source.sourceUpdateIds[index]!, copyIds[position]!] as const)) };
      pending.phase = { kind: "selected" };
      return assertRecipientCurrent;
    } catch (error) {
      if (cap.isCurrent()) deps.recordRuntimeEvent?.("routing", error, { phase: "reroute-destination-forward" });
      return;
    }
  };
  const forwardPendingRerouteMessages = async (
    pending: PendingUnboundReroute<TMessage>,
    instanceId: string,
    threadId: number,
    ctx: TContext,
    assertExecutionCurrent?: () => void,
  ): Promise<boolean> => {
    assertExecutionCurrent?.();
    const forwardMessage = deps.foreignOwnedUpdateForwarder?.forwardMessage;
    if (!forwardMessage || pending.phase.kind === "forward-unknown")
      return false;
    const target = { ...pending.sourceTarget, threadId };
    const liveOwnership = deps.getTargetOwnership?.(target);
    if (
      !liveOwnership ||
      liveOwnership.instanceId !== instanceId ||
      !liveOwnership.ownerGeneration ||
      !liveOwnership.recipientBindingKey
    )
      return false;
    const ownership = structuredClone(liveOwnership);
    const copies = pending.rerouteCopies;
    const published = !!copies && isDeepStrictEqual(copies.target, target);
    const messages = cloneTelegramMessagesForThread(
      pending.messages,
      threadId,
      published ? copies.bySourceUpdateId : undefined,
    );
    // Issuance is durable before the RPC: an unacknowledged temporary-tab Forward never becomes another dispatch grant,
    // even after restart. Any refusal or publication failure sends nothing and keeps the input held.
    if (
      isTemporaryReroute(pending) &&
      !published &&
      !issueTemporaryThreadForward(pending, ctx)
    ) {
      if (isTemporaryThreadForwardIssued(pending))
        pending.phase = { kind: "forward-unknown" };
      return false;
    }
    if (isTemporaryReroute(pending))
      pending.phase = { kind: "forward-unknown" };
    const outcomes = await Promise.allSettled(
      messages.map((message) =>
        forwardMessage({
          message,
          ownership,
          ctx,
          assertAuthority() {
            assertExecutionCurrent?.();
            Updates.assertTelegramUpdateExecutionCurrent(message);
          },
        }),
      ),
    );
    assertExecutionCurrent?.();
    if (!isDeepStrictEqual(deps.getTargetOwnership?.(target), ownership))
      return false;
    pending.messages = pending.messages.filter((_, index) => {
      const outcome = outcomes[index];
      if (
        outcome?.status === "fulfilled" &&
        outcome.value.status === "accepted"
      ) {
        assertExecutionCurrent?.();
        Updates.reportTelegramUpdateCompleted(pending.messages[index]);
        return false;
      }
      if (outcome?.status === "rejected") {
        deps.recordRuntimeEvent?.("bus", outcome.reason, {
          phase: "reroute-foreign-forward",
          instanceId,
          threadId,
          messageIndex: index,
        });
      }
      return true;
    });
    if (
      pending.messages.length === 0 &&
      pending.phase.kind === "forward-unknown"
    )
      pending.phase = { kind: "selected" };
    return pending.messages.length === 0;
  };

  return {
    finalizePendingReroute,
    isTemporaryThreadForwardIssued,
    publishPendingRerouteCopies,
    forwardPendingRerouteMessages,
    issueTemporaryThreadForward,
    dispatchPendingRerouteMessages,
  };
}

interface TelegramTemporaryThreadTabsContext<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
> {
  readonly deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>;
  readonly hasOtherTemporaryThreadReroute: (
    target: Queue.TelegramQueueTarget,
    own: Threads.TelegramTemporaryThreadEntry,
  ) => boolean;
  readonly getTemporaryThreadSourceScope: (
    frame: Threads.TelegramTemporaryThreadEntry,
  ) => TelegramTemporaryThreadSourceScope | undefined;
  readonly pendingUnboundReroutes: Map<string, PendingUnboundReroute<TMessage>>;
  readonly deleteAllTabCopies: (
    pending: PendingUnboundReroute<TMessage>,
    isCurrent?: () => boolean,
  ) => Promise<void>;
}

function createTelegramTemporaryThreadTabs<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  context: TelegramTemporaryThreadTabsContext<TContext, TMessage, TCallbackQuery>,
) {
  const {
    deps,
    hasOtherTemporaryThreadReroute,
    getTemporaryThreadSourceScope,
    pendingUnboundReroutes,
    deleteAllTabCopies,
  } = context;
  const applyThreadCleanupPlan = async (
    plan: ThreadReconciler.ThreadReconciliationPlan,
    assertExecutionCurrent?: () => void,
    temporaryCleanup?: Threads.TelegramTemporaryThreadEntry,
    noteUnsentSourceVeto?: () => void,
  ): Promise<boolean> => {
    assertExecutionCurrent?.();
    if (temporaryCleanup && !temporaryCleanup.cleanupIssued) return false;
    let protectedTarget = false,
      temporaryDeleteConfirmed = false,
      temporaryTransportUncertain = false,
      temporaryApiEntered = false;
    const consumeSourceClearance = deps.withTemporaryThreadSourceClearance;
    deps.recordThreadReconciliationPlan?.(plan);
    const result = await ThreadReconciler.applyThreadReconciliationPlan(plan, {
      skipCloseBeforeDelete: (temporaryCleanup?.target?.chatId ?? 0) > 0,
      isCleanupTargetProtected(target) {
        assertExecutionCurrent?.();
        // A tab's first source is not authority over sibling choosers, including unsettled cleanup-only work.
        const siblingProtected =
          !!temporaryCleanup &&
          hasOtherTemporaryThreadReroute(target, temporaryCleanup);
        const lostTemporaryGrant =
          !!temporaryCleanup &&
          !deps
            .getWorkspaceRestoreStore?.()
            ?.listTemporaryThreads()
            .some((entry) => isDeepStrictEqual(entry, temporaryCleanup));
        const protectedNow =
          temporaryTransportUncertain ||
          lostTemporaryGrant ||
          siblingProtected ||
          isRerouteTargetProtected(target, temporaryCleanup, undefined,
            !temporaryApiEntered ? noteUnsentSourceVeto : undefined);
        protectedTarget ||= protectedNow;
        return protectedNow;
      },
      callApi:
        temporaryCleanup && deps.callApi
          ? async <TResponse>(
              method: string,
              body: Record<string, unknown>,
            ): Promise<TResponse> => {
              temporaryApiEntered = true;
              let sourceVeto: Error | undefined;
              try {
                assertExecutionCurrent?.();
                const result = await deps.callApi!<TResponse>(method, body, {
                  maxAttempts: 1,
                  retrySafety: "non-idempotent",
                  assertAuthority: assertExecutionCurrent,
                  ...(method === "deleteForumTopic" && temporaryCleanup.phase === "created" ? {
                    withRequestIssuance(issue: () => Promise<Response>) {
                      const scope = getTemporaryThreadSourceScope(temporaryCleanup);
                      if (!scope || !consumeSourceClearance || deps.withTemporaryThreadSourceClearance !== consumeSourceClearance ||
                          body.chat_id !== scope.target.chatId || body.message_thread_id !== scope.target.threadId)
                        throw new TelegramApi.TelegramApiAuthorityError(false);
                      const outcome = consumeSourceClearance(scope, issue);
                      if (outcome !== "blocked") return outcome;
                      sourceVeto = new Error("Temporary Thread journal source clearance was refused.");
                      throw sourceVeto;
                    },
                  } : {}),
                });
                assertExecutionCurrent?.();
                if (result !== true)
                  throw new Error(
                    "Temporary Thread cleanup lacks a positive API acknowledgement.",
                  );
                if (method === "deleteForumTopic")
                  temporaryDeleteConfirmed = true;
                return result;
              } catch (error) {
                // Only our exact serialized veto, wrapped by the native client before issuance, can reopen this attempt.
                if (sourceVeto && error instanceof TelegramApi.TelegramApiAuthorityError &&
                    error.cause === sourceVeto && !error.requestIssued) noteUnsentSourceVeto?.();
                const missingTarget = TelegramApi.getTelegramApiErrorRequestTarget(error);
                if (method === "deleteForumTopic" && missingTarget && error instanceof Error &&
                    TelegramApi.isTelegramApiRequestRejected(error, method) &&
                    TelegramApi.isTelegramStaleTargetHttpError(error) &&
                    !!temporaryCleanup.target && ThreadReconciler.isTelegramTopicDeletionConfirmed(temporaryCleanup.target, error) &&
                    missingTarget?.chatId === temporaryCleanup.target?.chatId &&
                    missingTarget?.threadId === temporaryCleanup.target?.threadId &&
                    missingTarget?.chatId === body.chat_id && missingTarget?.threadId === body.message_thread_id) {
                  // Only the client's parsed exact-target HTTP 400 absence closes the one-shot grant.
                  // Closed/denied/foreign/forged responses remain uncertain and never license another request.
                  assertExecutionCurrent?.();
                  temporaryDeleteConfirmed = true;
                  return true as TResponse;
                }
                temporaryTransportUncertain = true;
                throw error;
              }
            }
          : deps.callApi,
      markStaleByTarget: (staleTarget, syncStatus, lastSyncError) =>
        deps.threadStore?.markStaleByTarget(
          staleTarget,
          syncStatus,
          lastSyncError,
        ) ?? false,
      persist: () => deps.threadStore?.persist() ?? Promise.resolve(),
      removePendingProvisionById: (id) =>
        deps.threadStore?.removePendingProvision(id) ?? false,
      getCurrentLeaderEpoch: deps.getCurrentLeaderEpoch,
      recordRuntimeEvent: deps.recordRuntimeEvent,
    });
    assertExecutionCurrent?.();
    return (
      !protectedTarget &&
      (!temporaryCleanup || temporaryDeleteConfirmed) &&
      (result.incompleteActions?.length ?? 0) === 0
    );
  };
  const findCreatedTemporaryThread = (
    target: Queue.TelegramQueueTarget,
  ): Threads.TelegramTemporaryThreadEntry | undefined => {
    try {
      return deps
        .getWorkspaceRestoreStore?.()
        ?.listTemporaryThreads()
        .find(
          (value) =>
            value.phase === "created" &&
            isDeepStrictEqual(value.target, target),
        );
    } catch {
      return undefined;
    }
  };
  /**
   * One fenced capture of leader epoch, operator, journal binding and context for a temporary-Thread effect. `isCurrent`
   * re-reads every captured fact (plus an optional extra fence) at each boundary, so a delayed effect keeps the identity it
   * was scheduled under; `adopt` re-keys an entry to this executor before a write.
   */
  const captureTemporaryThreadAuthority = (
    ctx: TContext,
    extra?: () => boolean,
  ): TemporaryThreadAuthority | undefined => {
    const store = deps.getWorkspaceRestoreStore?.();
    const instanceId = deps.getCurrentInstanceId?.(),
      epoch = deps.getCurrentLeaderEpoch?.();
    const operatorUserId = deps.configStore.getAllowedUserId(),
      journalBindingKey = deps.getAdmissionJournalBinding?.();
    const generation = deps.getSessionGeneration?.(),
      scope = deps.getAdmissionScope?.();
    if (
      !store ||
      !instanceId ||
      epoch === undefined ||
      operatorUserId === undefined ||
      !journalBindingKey
    )
      return undefined;
    const admissionCurrent = (): boolean =>
      deps.isContextActive?.(ctx) === true &&
      deps.getCurrentInstanceId?.() === instanceId &&
      deps.getSessionGeneration?.() === generation &&
      deps.getAdmissionScope?.() === scope &&
      deps.getCurrentLeaderEpoch?.() === epoch &&
      deps.configStore.getAllowedUserId() === operatorUserId;
    const isCurrent = (): boolean => admissionCurrent() &&
      deps.getAdmissionJournalBinding?.() === journalBindingKey &&
      (extra?.() ?? true);
    const authority = {
      executor: { instanceId, leaderEpoch: String(epoch) },
      operatorUserId,
      isCurrent,
    };
    return {
      store,
      operatorUserId,
      journalBindingKey,
      epoch,
      generation,
      authority,
      assertAdmission: () => assertRoutingAdmission(admissionCurrent()),
      isCurrent,
      adopt: (entry) =>
        isDeepStrictEqual(entry.executor, authority.executor)
          ? entry
          : store.adoptTemporaryThread(entry, authority),
    };
  };
  /** Restore may choose one input only when every other known group is cancelled or a live unassigned chooser that can be retained. */
  const areTemporaryThreadSiblingsAccountedForRestore = (
    entry: Threads.TelegramTemporaryThreadEntry,
    from: PendingUnboundReroute<TMessage>,
  ): boolean => {
    const target = entry.target;
    if (!target) return false;
    const group = {
      journalBindingKey: entry.source.journalBindingKey,
      updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(from.messages),
    };
    const inputs = Threads.getTelegramTemporaryThreadInputs(entry),
      resolved = [
        ...(entry.cancelledInputs ?? []),
        ...(entry.completedInputs ?? []),
      ];
    if (
      !inputs.some((input) => isDeepStrictEqual(input, group)) ||
      resolved.some((input) => isDeepStrictEqual(input, group))
    )
      return false;
    const others = [...pendingUnboundReroutes.values()].filter(
      (pending) =>
        pending !== from &&
        pending.sourceTarget.chatId === target.chatId &&
        pending.sourceTarget.threadId === target.threadId,
    );
    const groupOf = (pending: PendingUnboundReroute<TMessage>) => ({
      journalBindingKey: entry.source.journalBindingKey,
      updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(
        pending.messages,
      ),
    });
    if (
      !others.every(
        (pending) =>
          !!pending.abandonment &&
          !isPendingRerouteCancelled(pending) &&
          isPendingRerouteUntouched(pending) &&
          !entry.forwardedInputs?.some((input) =>
            isDeepStrictEqual(input, groupOf(pending)),
          ) &&
          inputs.some((input) => isDeepStrictEqual(input, groupOf(pending))),
      )
    )
      return false;
    return inputs.every(
      (input) =>
        isDeepStrictEqual(input, group) ||
        resolved.some((other) => isDeepStrictEqual(other, input)) ||
        others.some((pending) => isDeepStrictEqual(groupOf(pending), input)),
    );
  };
  const isRerouteTargetProtected = (
    target: Queue.TelegramQueueTarget,
    ownTemporary?: Threads.TelegramTemporaryThreadEntry,
    restoreFrom?: PendingUnboundReroute<TMessage>,
    noteSourceVeto?: () => void,
  ): boolean => {
    const matches = (candidate: Queue.TelegramQueueTarget): boolean =>
      candidate.chatId === target.chatId &&
      candidate.threadId === target.threadId;
    const activeTarget = deps.activeTurnRuntime.getTarget();
    if (
      (activeTarget && matches(activeTarget)) ||
      deps.telegramQueueStore
        .getQueuedItems()
        .some((item) => item.target && matches(item.target)) ||
      (deps.getLiveThreadTargets?.() ?? []).some(matches) ||
      (deps.threadStore?.list() ?? []).some((record) =>
        matches(record.target),
      ) ||
      (deps.threadStore?.listReservations() ?? []).some((record) =>
        matches(record.target),
      ) ||
      (deps.threadStore?.listPendingProvisions() ?? []).some(
        (record) => record.target && matches(record.target),
      )
    )
      return true;
    const store = deps.getWorkspaceRestoreStore?.();
    if (deps.getWorkspaceRestoreStore && !store) return true;
    let temporary: Threads.TelegramTemporaryThreadEntry[];
    try {
      temporary = store?.listTemporaryThreads() ?? [];
    } catch {
      return true;
    }
    // Only the source's own Forward/Cancel may remove its retained tab; adoption may have changed its executor.
    const ownTab = (entry: Threads.TelegramTemporaryThreadEntry): boolean =>
      !!ownTemporary &&
      entry.token === ownTemporary.token &&
      isDeepStrictEqual(entry.source, ownTemporary.source) &&
      isDeepStrictEqual(entry.target, ownTemporary.target);
    if (
      temporary.some(
        (entry) =>
          !!entry.target &&
          matches(entry.target) &&
          (!ownTab(entry) ||
            (Threads.getTelegramTemporaryThreadInputs(entry).length > 1 &&
              !Threads.isTelegramTemporaryThreadFullyResolved(entry) &&
              !(
                restoreFrom &&
                areTemporaryThreadSiblingsAccountedForRestore(
                  entry,
                  restoreFrom,
                )
              ))),
      )
    )
      return true;
    // Whole-tab cleanup after cancellation also needs a fresh census of retained arrivals no membership has seen.
    if (
      !restoreFrom &&
      temporary.some(
        (entry) =>
          ownTab(entry) &&
          !!(entry.cancelledInputs?.length || entry.completedInputs?.length),
      )
    ) {
      try {
        const scope = getTemporaryThreadSourceScope(ownTemporary!);
        if (!scope) return true;
        if (deps.inspectTemporaryThreadSources?.(scope.target, scope.required, scope.ownInputs, scope.forwardedTab)?.length !== 0) {
          noteSourceVeto?.();
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  };
  /** Best-effort, once consumed: All keeps no copy of an input whose routing tab carried it; failure is only recorded. */
  const deleteAllTabMessages = async (
    chatId: number,
    messageIds: readonly number[],
    isCurrent?: () => boolean,
  ): Promise<void> => {
    if (!deps.deleteMessage) return;
    for (const messageId of messageIds) {
      if (isCurrent?.() === false) return;
      try {
        await deps.deleteMessage(chatId, messageId);
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "all-tab-source-delete",
          chatId,
          messageId,
        });
      }
    }
  };
  /**
   * The Bot API files a threadless All input in All even when a mobile client first draws it in its new tab. One silent
   * best-effort forward moves it into the routing tab it opened, and only a confirmed copy lets the original leave All;
   * any failure keeps the original where the operator can still read it.
   */
  const moveAllTabSourceIntoTab = async (
    pending: PendingUnboundReroute<TMessage>,
    target: { chatId: number; threadId: number },
    isCurrent: () => boolean,
  ): Promise<number | undefined> => {
    const messageIds = [...(pending.allTabCopies ?? [])].sort((a, b) => a - b);
    if (messageIds.length === 0 || !deps.callApi || !isCurrent()) return;
    const copyIds = await copyTelegramAllInput(target, messageIds, isCurrent, deps.callApi, deps.recordRuntimeEvent);
    if (!copyIds || !isCurrent()) return;
    pending.allTabCopiesForwarded = { target: { ...target }, sourceMessageIds: messageIds, messageIds: copyIds };
    await deleteAllTabCopies(pending, isCurrent);
    return isCurrent() ? copyIds[0] : undefined;
  };
  /** Read original source addresses, not warm target rewrites; unknown copy provenance never grants a Reroute. */
  const resolvePendingRerouteForwardSource = (
    pending: PendingUnboundReroute<TMessage>,
  ): { chatId: number; sourceUpdateIds: number[]; sourceMessageIds: number[]; messageIds: number[] } | undefined => {
    try {
      const originals = pending.messages.map((message) => {
        const snapshot = Updates.inspectTelegramDeferredSourceSnapshot(message);
        const ids = Updates.collectTelegramAdmissionSourceUpdateIds([message]);
        const original = snapshot?.update.message as TMessage | undefined;
        if (
          !snapshot ||
          ids.length !== 1 ||
          snapshot.source.updateId !== ids[0] ||
          snapshot.update.update_id !== ids[0] ||
          Object.keys(snapshot.update).some((key) => key !== "update_id" && key !== "message") ||
          snapshot.source.journalBindingKey !== deps.getAdmissionJournalBinding?.() ||
          !original ||
          original.chat?.type !== "private" ||
          original.chat.id !== pending.sourceTarget.chatId ||
          original.from?.id !== deps.configStore.getAllowedUserId() ||
          original.from?.is_bot !== false ||
          !Number.isSafeInteger(original.message_id) ||
          original.message_id <= 0
        )
          return undefined;
        return { message: original, updateId: ids[0]! };
      });
      if (originals.length === 0 || originals.some((source) => !source)) return;
      originals.sort((a, b) => a!.message.message_id - b!.message.message_id);
      const sourceMessageIds = originals.map((source) => source!.message.message_id);
      const sourceUpdateIds = originals.map((source) => source!.updateId);
      if (
        new Set(sourceMessageIds).size !== sourceMessageIds.length ||
        new Set(sourceUpdateIds).size !== sourceUpdateIds.length
      )
        return;
      const copied = pending.allTabCopiesForwarded;
      if (copied) {
        if (
          !isDeepStrictEqual(copied.target, pending.sourceTarget) ||
          !isDeepStrictEqual(copied.sourceMessageIds, sourceMessageIds) ||
          copied.messageIds.length !== sourceMessageIds.length ||
          !copied.messageIds.every((id) => Number.isSafeInteger(id) && id > 0) ||
          new Set(copied.messageIds).size !== copied.messageIds.length
        )
          return;
        return { chatId: copied.target.chatId, sourceUpdateIds, sourceMessageIds, messageIds: [...copied.messageIds] };
      }
      const nativeOriginals = originals.every((source) =>
        typeof pending.sourceTarget.threadId === "number" &&
        source!.message.message_thread_id === pending.sourceTarget.threadId);
      const retainedAllOriginals = pending.allTabSourceRetained === true &&
        originals.every((source) => source!.message.message_thread_id === undefined) &&
        isDeepStrictEqual([...(pending.allTabCopies ?? [])].sort((a, b) => a - b), sourceMessageIds);
      if (nativeOriginals || retainedAllOriginals)
        return { chatId: pending.sourceTarget.chatId, sourceUpdateIds, sourceMessageIds, messageIds: [...sourceMessageIds] };
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, { phase: "reroute-source-proof" });
    }
    return undefined;
  };
  const closeReroutedUnboundTopic = async (
    target: { chatId: number; threadId: number } | undefined,
    messageId: number | undefined,
    assertExecutionCurrent?: () => void,
    ownTemporary?: Threads.TelegramTemporaryThreadEntry,
    noteUnsentSourceVeto?: () => void,
  ): Promise<boolean> => {
    if (!target || !deps.threadStore) return true;
    const nowMs = Date.now();
    const currentLeaderEpoch = deps.getCurrentLeaderEpoch?.();
    const plan = ThreadReconciler.planThreadReconciliation({
      nowMs,
      currentLeaderEpoch,
      previousState: deps.getThreadReconciliationMachineState?.(),
      records: deps.threadStore.list(),
      reservations: deps.threadStore.listReservations(),
      pendingProvisions: deps.threadStore.listPendingProvisions(),
      unboundMessages: [
        {
          target,
          observedAtMs: nowMs,
          ...(typeof messageId === "number" ? { messageId } : {}),
          ...(currentLeaderEpoch !== undefined
            ? { leaderEpoch: currentLeaderEpoch }
            : {}),
        },
      ],
    });
    // A temporary grant licenses this tab only, not unrelated cleanup emitted by the general planner.
    const scoped = ownTemporary
      ? {
          ...plan,
          actions: plan.actions.filter(
            (action) =>
              action.kind === "close-delete-unbound-topic" &&
              isDeepStrictEqual(action.target, target),
          ),
        }
      : plan;
    return applyThreadCleanupPlan(
      scoped,
      assertExecutionCurrent,
      ownTemporary,
      noteUnsentSourceVeto,
    );
  };

  return {
    findCreatedTemporaryThread,
    deleteAllTabMessages,
    captureTemporaryThreadAuthority,
    resolvePendingRerouteForwardSource,
    moveAllTabSourceIntoTab,
    isRerouteTargetProtected,
    closeReroutedUnboundTopic,
  };
}

export function createTelegramThreadRerouteRuntime<
  TContext,
  TMessage extends TelegramRoutedMessage,
  TCallbackQuery extends TelegramRoutedCallbackQuery,
>(
  deps: TelegramThreadRerouteRuntimeDeps<TMessage, TCallbackQuery, TContext>,
  links: TelegramThreadRerouteRuntimePorts<TMessage, TContext>,
) {
  const {
    continueLiveRebindInput,
    expandPromptTemplateCommand,
    promptEnqueue,
    getPromptTemplateCommands,
    reservedCommandNames,
    dispatchCommandOrPrompt,
    reportHeldRoutingInput,
  } = links;
  /** The command a chooser routes, read from its own source exactly as the root heading named it. */
  const getPendingRerouteCommandName = (
    pending: PendingUnboundReroute<TMessage>,
  ): string | undefined =>
    pending.dispatchKind === "command"
      ? Commands.parseTelegramOperatorCommand(pending.messages)?.name
      : undefined;
  /** Untouched by selection or dispatch, so the owner may still cancel and Restore may retain it. */
  /** A frozen destination pauses All-command expiry until routing finishes or releases it. */
  const isPendingRerouteDestinationHeld = (
    pending: PendingUnboundReroute<TMessage>,
  ): boolean =>
    pending.phase.kind !== "waiting" && pending.phase.kind !== "released";
  const pendingUnboundReroutes = new Map<string, PendingUnboundReroute<TMessage>>();
  // Body-free, bounded warm deduplication: album members can expire through the same chooser.
  const expiredRoutingViews = new Set<string>();
  const guidedUnboundTopicKeys = new Set<string>();
  let nextUnboundRerouteId = 0;
  const removePendingReroute = (id: string): void => {
    pendingUnboundReroutes.get(id)?.stopExpiry?.();
    pendingUnboundReroutes.delete(id);
  };
  const expirePendingCommand = (
    id: string,
    pending: PendingUnboundReroute<TMessage>,
  ): boolean => {
    if (
      isPendingRerouteDestinationHeld(pending) ||
      pending.expiresAtMs === undefined ||
      Date.now() < pending.expiresAtMs
    )
      return false;
    if (pendingUnboundReroutes.get(id) !== pending) return true;
    for (const message of pending.messages)
      Updates.reportTelegramUpdateCompleted(message);
    removePendingReroute(id);
    return true;
  };
  const armPendingCommandExpiry = (
    id: string,
    pending: PendingUnboundReroute<TMessage>,
  ): void => {
    if (
      pending.dispatchKind !== "command" ||
      pending.sourceTarget.threadId !== undefined
    )
      return;
    pending.stopExpiry?.();
    const execution = Updates.getTelegramUpdateExecutionFence(
      pending.messages[0],
    );
    const onAbort = () => removePendingReroute(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    pending.pauseExpiry = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    pending.stopExpiry = () => {
      stopped = true;
      pending.pauseExpiry?.();
      execution?.signal.removeEventListener("abort", onAbort);
    };
    execution?.signal.addEventListener("abort", onAbort, { once: true });
    if (execution?.signal.aborted) {
      onAbort();
      return;
    }
    if (pending.expiresAtMs === undefined) {
      const date = pending.messages[0]?.date;
      if (
        typeof date !== "number" ||
        !Number.isFinite(date) ||
        date <= 0 ||
        date * 1000 > Date.now()
      )
        return;
      pending.expiresAtMs = date * 1000 + TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS;
    }
    const schedule = (): void => {
      if (
        stopped ||
        isPendingRerouteDestinationHeld(pending) ||
        pendingUnboundReroutes.get(id) !== pending
      )
        return;
      if (expirePendingCommand(id, pending)) return;
      const delay = Math.min(
        TELEGRAM_ALL_TAB_COMMAND_MAX_AGE_MS,
        pending.expiresAtMs! - Date.now(),
      );
      timer = setTimeout(schedule, Math.max(1, delay));
      timer.unref?.();
    };
    schedule();
  };
  const prunePendingCommandReroutes = () => {
    // Deferred prompts and selected routes with cleanup work must retain their control.
    // Age is not settlement; the chooser capacity limit still bounds retained entries.
    for (const [id, entry] of pendingUnboundReroutes) {
      if (
        entry.dispatchKind === "command" &&
        entry.sourceTarget.threadId === undefined
      ) {
        expirePendingCommand(id, entry);
      }
    }
  };
  const storePendingUnboundReroute = (
    messages: TMessage[],
    dispatchKind: "prompt" | "command" = "prompt",
    presentationTarget?: { chatId: number; threadId: number },
  ): string => {
    prunePendingCommandReroutes();
    if (pendingUnboundReroutes.size >= TELEGRAM_ROUTING_CHOOSER_LIMIT) {
      throw new Error(
        "Telegram route chooser capacity reached; source remains retryable.",
      );
    }
    nextUnboundRerouteId += 1;
    const id = nextUnboundRerouteId.toString(36);
    pendingUnboundReroutes.set(id, {
      sourceTarget: presentationTarget
        ? { ...presentationTarget }
        : {
            chatId: messages[0]!.chat.id,
            ...(typeof messages[0]!.message_thread_id === "number"
              ? { threadId: messages[0]!.message_thread_id }
              : {}),
          },
      messages,
      dispatchKind,
      phase: { kind: "waiting" },
    });
    const pending = pendingUnboundReroutes.get(id)!;
    armPendingCommandExpiry(id, pending);
    return id;
  };
  const rememberRerouteChooser = (
    id: string,
    messageId: number | undefined,
  ): void => {
    const pending = pendingUnboundReroutes.get(id);
    if (!pending) return;
    pending.chooserMessageId = messageId;
    if (Number.isSafeInteger(messageId) && messageId! > 0) {
      const owner = deps.configStore.getAllowedUserId();
      if (
        owner !== undefined &&
        pending.messages.every(
          (source) =>
            source.from?.id === owner &&
            !source.from.is_bot &&
            source.chat.type === "private",
        )
      ) {
        try {
          const lifetime = Updates.armTelegramRoutingInputs(
            pending.messages,
            owner,
            {
              chatId: pending.sourceTarget.chatId,
              ...(pending.sourceTarget.threadId !== undefined
                ? { threadId: pending.sourceTarget.threadId }
                : {}),
              messageId: messageId!,
            },
          );
          if (lifetime) pending.routingOperatorUserId = lifetime.operatorUserId;
        } catch (error) {
          deps.recordRuntimeEvent?.("routing", error, {
            phase: "routing-input-clock",
          });
        }
      }
    }
    if (
      messageId === undefined ||
      pending.dispatchKind !== "command" ||
      pending.sourceTarget.threadId !== undefined ||
      pending.phase.kind !== "waiting"
    )
      return;
    const source = pending.messages[0];
    const text = source?.text?.trim();
    const execution = Updates.getTelegramUpdateExecutionFence(source);
    const sourceIds = Updates.collectTelegramAdmissionSourceUpdateIds(
      pending.messages,
    );
    if (
      !text ||
      Commands.parseTelegramCommand(text)?.name !== "start" ||
      source?.from?.id === undefined ||
      !execution?.isCurrent() ||
      sourceIds.length !== 1 ||
      expirePendingCommand(id, pending)
    )
      return;
    for (const [oldId, old] of pendingUnboundReroutes) {
      if (
        oldId === id ||
        old.dispatchKind !== "command" ||
        !isPendingRerouteUntouched(old) ||
        old.sourceTarget.threadId !== undefined ||
        old.sourceTarget.chatId !== pending.sourceTarget.chatId
      )
        continue;
      const oldSource = old.messages[0];
      const oldIds = Updates.collectTelegramAdmissionSourceUpdateIds(
        old.messages,
      );
      if (
        oldSource?.from?.id !== source.from.id ||
        oldSource?.text?.trim() !== text ||
        oldIds.length !== 1 ||
        oldIds[0]! >= sourceIds[0]! ||
        Updates.getTelegramUpdateExecutionFence(oldSource)?.signal !==
          execution.signal
      )
        continue;
      if (Updates.reportTelegramUpdateCompleted(oldSource))
        removePendingReroute(oldId);
    }
  };
  const matchesRerouteChooser = (
    pending: PendingUnboundReroute<TMessage>,
    query: TCallbackQuery,
  ): boolean => {
    const message = query.message;
    return (
      !!message &&
      pending.chooserMessageId !== undefined &&
      message.message_id === pending.chooserMessageId &&
      message.chat.id === pending.sourceTarget.chatId &&
      (message.message_thread_id === undefined ||
        message.message_thread_id === pending.sourceTarget.threadId)
    );
  };
  const pendingUnboundRerouteMediaGroups = new Map<
    string,
    {
      messages: TMessage[];
      guards: Array<(() => void) | undefined>;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const cloneTelegramMessagesForThread = (
    messages: TMessage[],
    threadId: number,
    copies?: ReadonlyMap<number, number>,
  ): TMessage[] => {
    return messages.map((message) => {
      const ids = Updates.collectTelegramAdmissionSourceUpdateIds([message]);
      const copyId = copies && ids.length === 1 ? copies.get(ids[0]!) : undefined;
      if (copies && (!Number.isSafeInteger(copyId) || copyId! <= 0))
        throw new Error("Reroute destination copy identity is unavailable.");
      const routed = Media.stripCrossTabTelegramReplyContext({
        ...message,
        message_id: copyId ?? 0,
        message_thread_id: threadId,
      }) as TMessage;
      return Updates.carryTelegramUpdateExecutionFence(message,
        copies ? Turns.withTelegramTurnReplyAnchor(routed) : routed);
    });
  };
  /** Whether a chooser is still pending in this Thread, ignoring the ones the caller itself owns. */
  const hasPendingRerouteForTarget = (
    target: Queue.TelegramQueueTarget,
    own?: (pending: PendingUnboundReroute<TMessage>) => boolean,
  ): boolean =>
    [...pendingUnboundReroutes.values()].some(
      (pending) =>
        pending.sourceTarget.chatId === target.chatId &&
        pending.sourceTarget.threadId === target.threadId &&
        !own?.(pending),
    );
  const isOwnTemporaryChooser =
    (entry: Threads.TelegramTemporaryThreadEntry) =>
    (pending: PendingUnboundReroute<TMessage>): boolean =>
      pending.temporaryThread?.token === entry.token &&
      isDeepStrictEqual(pending.temporaryThread.source, entry.source);
  const hasOtherTemporaryThreadReroute = (
    target: Queue.TelegramQueueTarget,
    own: Threads.TelegramTemporaryThreadEntry,
  ): boolean => hasPendingRerouteForTarget(target, isOwnTemporaryChooser(own));
  const hasPendingRerouteForTemporaryCleanup = (
    target: Queue.TelegramQueueTarget,
    entry: Threads.TelegramTemporaryThreadEntry,
  ): boolean =>
    [...pendingUnboundReroutes.values()].some(
      (pending) =>
        isSameTelegramTarget(pending.sourceTarget, target) &&
        !isSpentFinalizingTemporaryReroute(pending, entry, target),
    );
  const retireSpentTemporaryReroutes = (
    entry: Threads.TelegramTemporaryThreadEntry,
    target: Queue.TelegramQueueTarget,
  ): void => {
    for (const [id, pending] of pendingUnboundReroutes) {
      if (isSpentFinalizingTemporaryReroute(pending, entry, target))
        removePendingReroute(id);
    }
  };
  const getTemporaryThreadSourceScope = (frame: Threads.TelegramTemporaryThreadEntry): TelegramTemporaryThreadSourceScope | undefined => {
    if (!frame.target) return undefined;
    const ownInputs = Threads.getTelegramTemporaryThreadInputs(frame);
    const required = [...new Set([
      deps.getAdmissionJournalBinding?.(), frame.source.journalBindingKey, ...ownInputs.map(input => input.journalBindingKey),
    ].filter((key): key is string => !!key))];
    const forwardedTab = Threads.isTelegramTemporaryThreadForwardResolved(frame)
      ? { ...frame.source, createdAtMs: frame.createdAtMs } : undefined;
    return { target: frame.target, required, ownInputs, forwardedTab };
  };
  const isTemporaryTabTarget = (
    target: Queue.TelegramQueueTarget | undefined,
  ): boolean => !!target && findCreatedTemporaryThread(target) !== undefined;
  /** One-shot per chooser: the copies are taken before deletion, so a later consuming path finds none. */
  const deleteAllTabCopies = (
    pending: PendingUnboundReroute<TMessage>,
    isCurrent?: () => boolean,
  ): Promise<void> =>
    deleteAllTabMessages(
      pending.sourceTarget.chatId,
      pending.allTabCopies?.splice(0) ?? [],
      isCurrent,
    );
  /**
   * Restore keeps the tab as the Thread, so the input must stay visible there: the All original goes only when the tab
   * holds its forwarded copy. Without one it stays where the operator can still read it.
   */
  const releaseAllTabCopiesIntoSurvivingTab = (
    pending: PendingUnboundReroute<TMessage>,
  ): Promise<void> => {
    if (
      pending.allTabCopiesForwarded &&
      isDeepStrictEqual(pending.allTabCopiesForwarded.target, pending.sourceTarget)
    )
      return deleteAllTabCopies(pending);
    pending.allTabCopies?.splice(0);
    return Promise.resolve();
  };
  const dismissRerouteChooserMessage = async (
    query: TCallbackQuery,
    assertExecutionCurrent?: () => void,
  ): Promise<boolean> => {
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    if (
      typeof chatId !== "number" ||
      typeof messageId !== "number" ||
      !deps.deleteMessage
    ) {
      return false;
    }
    try {
      assertExecutionCurrent?.();
      await deps.deleteMessage(chatId, messageId);
      assertExecutionCurrent?.();
      return true;
    } catch (error) {
      assertExecutionCurrent?.();
      deps.recordRuntimeEvent?.("telegram", error, {
        phase: "reroute-chooser-delete",
        chatId,
        messageId,
        threadId: query.message?.message_thread_id,
      });
      return false;
    }
  };
  /** Choosers are one-shot: a final outcome deletes the menu; only a failed delete leaves an inert, button-free notice. */
  const retireRerouteChooserMessage = async (
    chatId: number,
    messageId: number,
    fallbackText: string,
    assertCurrent?: () => void,
  ): Promise<void> => {
    if (deps.deleteMessage) {
      try {
        await deps.deleteMessage(chatId, messageId);
        return;
      } catch (error) {
        deps.recordRuntimeEvent?.("telegram", error, {
          phase: "reroute-chooser-delete",
          chatId,
          messageId,
        });
      }
      assertCurrent?.();
    }
    await deps.editInteractiveMessage?.(
      chatId,
      messageId,
      fallbackText,
      "html",
      {
        inline_keyboard: [],
      },
    );
  };
  // Asynchronous cleanup outlives the source callback or receipt; destructive attempts retain their own admission.
  const restoreSettlementTasks = new Set<Promise<void>>();
  // Worker-confirmed source completion is the only evidence for a Forwarded input. It records a durable group fact and
  // starts the same delayed, fully rechecked cleanup as the last Cancel; deletion itself never happens here.
  const completedTemporaryInputIds = new Map<string, Set<number>>();
  const retireCompletedTemporaryThread = (
    updateId: number,
    ctx: TContext,
    journalBindingKey: string,
  ): void => {
    const cap = captureTemporaryThreadAuthority(ctx);
    if (
      !cap ||
      !deps.runWorkspaceOperation ||
      cap.journalBindingKey !== journalBindingKey
    )
      return;
    const store = cap.store;
    const inGroup = (entry: Threads.TelegramTemporaryThreadEntry) =>
      Threads.getTelegramTemporaryThreadInputs(entry).some(
        (input) =>
          input.journalBindingKey === journalBindingKey &&
          input.updateIds.includes(updateId),
      );
    try {
      if (!store.listTemporaryThreads().some(inGroup)) return;
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "temporary-thread-retire",
      });
      return;
    }
    const task = Promise.resolve()
      .then(() =>
        deps.runWorkspaceOperation!(
          {
            operationId: `temporary-thread-retire-${randomBytes(16).toString("hex")}`,
            assertCurrent: cap.assertAdmission,
            operationKind: "workspace.temporary-thread",
            scopes: [{ kind: "profile" }],
          },
          async () => {
            if (!cap.isCurrent()) return;
            let entry = store.listTemporaryThreads().find(inGroup);
            if (!entry) return;
            const group = Threads.getTelegramTemporaryThreadInputs(entry).find(
              (input) =>
                input.journalBindingKey === journalBindingKey &&
                input.updateIds.includes(updateId),
            );
            const target = entry.target;
            if (!group || entry.phase !== "created" || !target) return;
            if (
              entry.cancelledInputs?.some((input) =>
                isDeepStrictEqual(input, group),
              ) ||
              entry.completedInputs?.some((input) =>
                isDeepStrictEqual(input, group),
              )
            )
              return;
            // Process-local accumulation only: a restart forgets partial groups and the tab stays protected.
            const seen =
              completedTemporaryInputIds.get(entry.token) ?? new Set<number>();
            seen.add(updateId);
            completedTemporaryInputIds.set(entry.token, seen);
            if (!group.updateIds.every((id) => seen.has(id))) return;
            entry = cap.adopt(entry);
            if (
              !entry ||
              !cap.isCurrent() ||
              !store.recordTemporaryThreadInputCompletion(
                entry,
                group,
                cap.authority,
              ) ||
              !cap.isCurrent()
            )
              return;
            scheduleTemporaryThreadCleanup(target, ctx);
          },
        ),
      )
      .catch((error) => {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "temporary-thread-retire",
        });
      });
    restoreSettlementTasks.add(task);
    void task.finally(() => restoreSettlementTasks.delete(task));
  };
  const {
    classifyStagedMenu,
    chooseLiveRebind,
    prepareLiveSelection,
    observeLiveRebindLeaderWork,
    prepareLiveRebindLeaderCleanup,
    prepareLiveRebindFollowerCleanup,
    issueLiveRebindLeaderCleanup,
    issueLiveRebindFollowerCleanup,
    scheduleLiveRebindCleanup,
    wakeLiveRebindCleanup,
  } = ThreadLiveRebind.createTelegramLiveRebindRuntime<TContext, TMessage>(deps, {
    get commandHandler() { return links.commandHandler; },
    continueLiveRebindInput,
    expandPromptTemplateCommand,
    pendingUnboundReroutes,
    restoreSettlementTasks,
  });
  const onSessionSettled = (ctx: TContext): void => { wakeLiveRebindCleanup(ctx, "session-settled"); wakeTemporaryThreadCleanup(ctx); };
  const onDeliverySettled = (ctx: TContext): void => { wakeLiveRebindCleanup(ctx, "delivery-drained"); wakeTemporaryThreadCleanup(ctx); };
  /** Local menu acceptance owns a one-shot effect; source removal and cleanup precede its release, never its replay. */
  const stageTemporaryRerouteMenu = async (
    pending: PendingUnboundReroute<TMessage>,
    command: Commands.ParsedTelegramCommand,
    messages: TMessage[],
    ctx: TContext,
    assertRecipientCurrent: () => void,
    completion: NonNullable<ReturnType<typeof Updates.prepareTelegramDeferredSourceCompletion>>,
  ): Promise<(() => Promise<void>) | undefined> => {
    const original = pending.messages[0];
    const cap = captureTemporaryThreadAuthority(ctx);
    const temporary = pending.temporaryThread ?? findCreatedTemporaryThread(pending.sourceTarget);
    if (!cap?.isCurrent() || !temporary) return undefined;
    let accept!: (value: boolean) => void, resume!: (value: boolean) => void;
    const accepted = new Promise<boolean>(resolve => { accept = resolve; });
    const released = new Promise<boolean>(resolve => { resume = resolve; });
    const admission: Commands.TelegramSelectedCommandAdmission = {
      assertSourceCurrent() {
        if (!completion.isCurrent()) throw new Error("Rerouted menu source authority changed.");
      },
      assertRecipientCurrent,
      reportCompleted() {
        const result = completion.reportCompleted();
        accept(result);
        return result;
      },
      async beforeEffects() {
        if (!(await released)) throw new Error("Rerouted menu execution was not released.");
      },
    };
    const prepare = command.name === "start" ? links.commandHandler.prepareSelectedStartCommand
      : command.name === "help" ? links.commandHandler.prepareSelectedHelpCommand : links.commandHandler.prepareSelectedMenuCommand;
    const dispatch = prepare(command, messages, ctx, admission);
    if (!dispatch) return undefined;
    const execution = dispatch().catch(error => {
      deps.recordRuntimeEvent?.("routing", error, { phase: "reroute-menu-execution" });
      return false;
    });
    if (!(await Promise.race([accepted, execution.then(() => false)]))) {
      resume(false);
      await execution;
      return undefined;
    }
    return async () => {
      let allowEffects = false;
      try {
        const confirmed = await new Promise<boolean>(resolve => {
          let done = false, unsubscribe: (() => void) | undefined;
          const signal = Updates.getTelegramUpdateExecutionFence(original)?.signal;
          const finish = (result: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            unsubscribe?.();
            signal?.removeEventListener("abort", abort);
            resolve(result);
          };
          const abort = () => finish(false);
          const observe = () => {
            if (!cap.isCurrent() || !completion.isCurrent()) finish(false);
            else if (completion.inspectCompletion()) finish(true);
          };
          const timer = setTimeout(abort, deps.liveRebindCommandCompletionTimeoutMs ?? 8_000);
          timer.unref?.();
          unsubscribe = Updates.subscribeTelegramDeferredSourceCompletion(original, observe);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort(); else observe();
        });
        if (!confirmed) throw new Error("Rerouted menu source removal is unconfirmed; execution remains suppressed.");
        assertRecipientCurrent();
        cancelTemporaryThreadCleanup(temporary.token);
        try {
          await runTemporaryThreadCleanup(temporary.token, cap, false);
        } catch (error) {
          // Cleanup uncertainty retains its canonical grant, not command execution authority or a retry license.
          deps.recordRuntimeEvent?.("routing", error, { phase: "reroute-menu-cleanup" });
        }
        assertRecipientCurrent();
        allowEffects = true;
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, { phase: "reroute-menu-release" });
      } finally {
        resume(allowEffects);
        await execution;
      }
    };
  };
  const isTemporaryReroute = (pending: PendingUnboundReroute<TMessage>): boolean =>
    !!pending.temporaryThread ||
    pending.temporaryMembership === true ||
    isTemporaryTabTarget(pending.sourceTarget);
  const {
    findCreatedTemporaryThread,
    deleteAllTabMessages,
    captureTemporaryThreadAuthority,
    resolvePendingRerouteForwardSource,
    moveAllTabSourceIntoTab,
    isRerouteTargetProtected,
    closeReroutedUnboundTopic,
  } = createTelegramTemporaryThreadTabs<TContext, TMessage, TCallbackQuery>({
    deps,
    hasOtherTemporaryThreadReroute,
    getTemporaryThreadSourceScope,
    pendingUnboundReroutes,
    deleteAllTabCopies,
  });
  const temporaryCleanupTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; settle: () => void }
  >();
  const cancelTemporaryThreadCleanup = (token: string): void => {
    const scheduled = temporaryCleanupTimers.get(token);
    if (!scheduled) return;
    clearTimeout(scheduled.timer);
    temporaryCleanupTimers.delete(token);
    scheduled.settle();
  };
  const {
    scheduleTemporaryThreadCleanup,
    wakeTemporaryThreadCleanup,
    runTemporaryThreadCleanup,
  } = createTelegramTemporaryThreadCleanup<TContext, TMessage, TCallbackQuery>({
    captureTemporaryThreadAuthority,
    deps,
    hasPendingRerouteForTemporaryCleanup,
    retireSpentTemporaryReroutes,
    isRerouteTargetProtected,
    closeReroutedUnboundTopic,
    cancelTemporaryThreadCleanup,
    temporaryCleanupTimers,
    restoreSettlementTasks,
  });
  const {
    finalizePendingReroute,
    isTemporaryThreadForwardIssued,
    publishPendingRerouteCopies,
    forwardPendingRerouteMessages,
    issueTemporaryThreadForward,
    dispatchPendingRerouteMessages,
  } = createTelegramRerouteForwarding<TContext, TMessage, TCallbackQuery>({
    dispatchCommandOrPrompt,
    promptEnqueue,
    dismissRerouteChooserMessage,
    removePendingReroute,
    scheduleTemporaryThreadCleanup,
    deps,
    deleteAllTabCopies,
    findCreatedTemporaryThread,
    captureTemporaryThreadAuthority,
    resolvePendingRerouteForwardSource,
    cloneTelegramMessagesForThread,
    isTemporaryReroute,
  });
  const {
    sendAllTabTemporaryInputChooser,
    implicitThreadCreations,
    getKnownTelegramAllTabCommand,
    sendUnboundRerouteChooser,
  } = createTelegramRerouteChooserPublication<TContext, TMessage, TCallbackQuery>({
    deps,
    captureTemporaryThreadAuthority,
    cancelTemporaryThreadCleanup,
    guidedUnboundTopicKeys,
    storePendingUnboundReroute,
    pendingUnboundReroutes,
    rememberRerouteChooser,
    pendingUnboundRerouteMediaGroups,
    reservedCommandNames,
    getPromptTemplateCommands,
    moveAllTabSourceIntoTab,
    removePendingReroute,
    reportHeldRoutingInput,
  });
  // Reuse the one timer per tab for body-free metadata retries. Future retry timers do not join settlement waits;
  // only their running attempt does. A retained grant is never eligible for a recheck.
  const recordCancelledTemporaryThreadInput = (
    pending: PendingUnboundReroute<TMessage>,
    ctx: TContext,
    isCurrent: () => boolean,
  ): boolean => {
    const store = deps.getWorkspaceRestoreStore?.(),
      target = pending.sourceTarget;
    if (!store || target.threadId === undefined)
      return !pending.temporaryThread;
    let entry = store
      .listTemporaryThreads()
      .find(
        (value) =>
          value.phase === "created" && isDeepStrictEqual(value.target, target),
      );
    if (!entry) return !pending.temporaryThread;
    const cap = captureTemporaryThreadAuthority(ctx, isCurrent),
      inspect = deps.inspectRestoreSourceAbandonment;
    if (
      !cap ||
      !inspect ||
      cap.operatorUserId !== entry.operatorUserId ||
      cap.journalBindingKey !== entry.source.journalBindingKey
    )
      return false;
    const { operatorUserId, journalBindingKey } = cap,
      current = cap.isCurrent;
    const input = {
      journalBindingKey,
      updateIds: Updates.collectTelegramAdmissionSourceUpdateIds(
        pending.messages,
      ),
    };
    if (!current()) return false;
    entry = cap.adopt(entry);
    if (!entry || !current()) return false;
    const recorded = store.recordTemporaryThreadInputCancellation(
      entry,
      input,
      cap.authority,
      (updateId) => inspect(updateId, journalBindingKey),
    );
    if (
      !recorded ||
      !current() ||
      !recorded.cancelledInputs?.some((value) =>
        isDeepStrictEqual(value, input),
      )
    )
      return false;
    const observed = store
      .listTemporaryThreads()
      .find((value) => isDeepStrictEqual(value, recorded));
    return (
      !!observed &&
      input.updateIds.every((updateId) => {
        const evidence = inspect(updateId, journalBindingKey);
        return (
          evidence?.journalBindingKey === journalBindingKey &&
          evidence.updateId === updateId &&
          evidence.operatorAuthorityId === `telegram-owner:${operatorUserId}`
        );
      }) &&
      current()
    );
  };
  /** Every source of the chooser has a private retention receipt. */
  /**
   * Retains every source of one chooser privately, exactly once each. False means a source cannot be abandoned
   * now; sources already retained keep their receipts, so a retry finishes only the remainder.
   */
  const abandonPendingRerouteSources = (
    pending: PendingUnboundReroute<TMessage>,
    operatorUserId: number,
    isCurrent: () => boolean,
  ): boolean => {
    const results = (pending.abandonment!.sourceResults ??= new Map());
    for (const source of pending.messages) {
      const [updateId] = Updates.collectTelegramAdmissionSourceUpdateIds([
        source,
      ]);
      if (updateId === undefined) return false;
      if (results.has(updateId)) continue;
      const result = Updates.abandonTelegramDeferredUpdate(source, {
        operatorAuthorityId: `telegram-owner:${operatorUserId}`,
        isCurrent,
      });
      if (!result) return false;
      results.set(updateId, result);
    }
    return isPendingRerouteCancelled(pending);
  };
  const captureOrphanCancellationReaders = (): (() => boolean) | undefined => {
    const capture = deps.captureOrphanIntentReaderCompatibility;
    try {
      const scope = capture?.();
      return scope ? () => deps.captureOrphanIntentReaderCompatibility === capture && scope() : undefined;
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, { phase: "orphan-cancel-reader-capture" });
      return undefined;
    }
  };
  const {
    retireCancellationChooser,
    retainCancelledOrphanIntent,
    handleCancellationReview,
    reviewMessage,
    isReviewText,
    needsHistoricalReview,
    expireRoutingInput,
    shouldReviewHistoricalInput,
    shouldHoldPendingInput,
    forgetPreviousWorld,
  } = createTelegramHistoricalRoutingInput<TContext, TMessage, TCallbackQuery>({
    deps,
    retireRerouteChooserMessage,
    pendingUnboundReroutes,
    removePendingReroute,
    captureTemporaryThreadAuthority,
    scheduleTemporaryThreadCleanup,
    expiredRoutingViews,
    deleteAllTabMessages,
    captureOrphanCancellationReaders,
    isTemporaryTabTarget,
    hasPendingRerouteForTarget,
  });
  const handleUnboundRerouteCancelCallback = async (
    query: TCallbackQuery,
    ctx: TContext,
  ): Promise<boolean> => {
    if (
      !query.data?.startsWith(TELEGRAM_UNBOUND_REROUTE_CANCEL_CALLBACK_PREFIX)
    )
      return false;
    const rerouteId = query.data.match(/^reroutecancel:([a-z0-9]+)$/)?.[1];
    const pending = rerouteId
      ? pendingUnboundReroutes.get(rerouteId)
      : undefined;
    const cancellation = pending?.abandonment;
    const sources = pending?.messages ?? [];
    const execution = Updates.getTelegramUpdateExecutionFence(query);
    const readers = pending && cancellation && execution ? captureOrphanCancellationReaders() : undefined;
    const generation = deps.getSessionGeneration?.();
    const admissionCurrent = () =>
      deps.getSessionGeneration?.() === generation &&
      !!cancellation &&
      execution?.isCurrent() === true &&
      sources.length > 0 &&
      sources.every(
        (source) =>
          Updates.getTelegramUpdateExecutionFence(source)?.signal.aborted ===
          false,
      ) &&
      deps.isContextActive?.(ctx) === true &&
      query.from.id === cancellation.ownerUserId &&
      !query.from.is_bot &&
      deps.configStore.getAllowedUserId() === cancellation.ownerUserId &&
      deps.getCurrentLeaderEpoch?.() === cancellation.leaderEpoch;
    const isAuthorityCurrent = () => admissionCurrent() &&
      deps.getAdmissionJournalBinding?.() === cancellation!.journalBindingKey;
    const isCurrent = () =>
      isAuthorityCurrent() &&
      !!pending &&
      !!cancellation &&
      pendingUnboundReroutes.get(rerouteId!) === pending &&
      pending.abandonment === cancellation &&
      matchesRerouteChooser(pending, query) &&
      query.message?.chat.type === "private" &&
      pending.messages.every(
        (source) => source.from?.id === cancellation.ownerUserId,
      ) &&
      isPendingRerouteUntouched(pending);
    if (
      !isCurrent() ||
      !deps.runWorkspaceOperation ||
      !deps.editInteractiveMessage
    ) {
      // A chooser from a previous process (new world) or an expired one simply reads as expired.
      await deps.answerCallbackQuery(
        query.id,
        pending
          ? "This message can no longer be cancelled"
          : TELEGRAM_ROUTING_CHOICE_EXPIRED,
      );
      return true;
    }
    if (cancellation!.running) {
      await deps.answerCallbackQuery(query.id, "Already cancelling");
      return true;
    }
    cancellation!.running = true;
    let cancellationAnswer: string | undefined;
    try {
      await deps.runWorkspaceOperation(
        {
          operationId: `workspace-reroute-cancel:${query.id}`,
          operationKind: "workspace.cancel-unbound-routing",
          assertCurrent: () => assertRoutingAdmission(admissionCurrent()),
          scopes: [{ kind: "profile" }],
        },
        async () => {
          if (!isCurrent()) return;
          if (!isPendingRerouteCancelled(pending!)) {
            const wasAttempted = cancellation!.attempted;
            cancellation!.attempted = true;
            if (
              !abandonPendingRerouteSources(
                pending!,
                cancellation!.ownerUserId,
                isCurrent,
              )
            ) {
              if (!cancellation!.sourceResults?.size)
                cancellation!.attempted = wasAttempted;
              await deps.answerCallbackQuery(
                query.id,
                "Cannot cancel right now",
              );
              return;
            }
          }
          if (!isCurrent()) return;
          if (!recordCancelledTemporaryThreadInput(pending!, ctx, isCurrent)) {
            if (isAuthorityCurrent())
              await deps.answerCallbackQuery(
                query.id,
                "Cancelled; tap Cancel again to close the tab",
              );
            return;
          }
          if (
            (await retireCancellationChooser(
              rerouteId!,
              pending!,
              isCurrent,
            )) &&
            isAuthorityCurrent()
          ) {
            const cleanup = retainCancelledOrphanIntent(pending!, ctx, isAuthorityCurrent, readers);
            scheduleTemporaryThreadCleanup(pending!.sourceTarget, ctx, false, cleanup === "admitted");
            cancellationAnswer = cleanup === "unavailable" ? "Routing cancelled; tab cleanup unavailable" :
              cleanup === "unconfirmed" ? "Routing cancelled; tab removal unconfirmed" : "Routing cancelled";
          }
        },
      );
      // Cleanup reacquires profile admission through the existing one-shot runner; callback feedback owns no delete grant.
      if (cancellationAnswer && isAuthorityCurrent())
        await Promise.all([
          deps.answerCallbackQuery(query.id, cancellationAnswer),
          deleteAllTabCopies(pending!),
        ]);
    } catch (error) {
      deps.recordRuntimeEvent?.("routing", error, {
        phase: "unbound-cancellation",
        rerouteId,
      });
      if (isCurrent())
        await deps.answerCallbackQuery(
          query.id,
          isPendingRerouteCancelled(pending!)
            ? "Cancelled; tap Cancel again to update the menu"
            : "Not fully cancelled; tap Cancel again",
        );
    } finally {
      cancellation!.running = false;
    }
    return true;
  };
  const withPendingRerouteSelection = async (
    rerouteId: string,
    query: TCallbackQuery,
    operation: () => Promise<boolean>,
  ): Promise<boolean> => {
    Updates.assertTelegramUpdateExecutionCurrent(query);
    const pending = pendingUnboundReroutes.get(rerouteId);
    if (
      pending?.phase.kind === "forward-unknown" &&
      matchesRerouteChooser(pending, query)
    ) {
      await deps.answerCallbackQuery(
        query.id,
        "Delivery unconfirmed; not resending",
      );
      return true;
    }
    if (
      pending &&
      matchesRerouteChooser(pending, query) &&
      (pending.abandonment?.attempted ||
        pending.abandonment?.running ||
        pending.messages.some(
          (message) =>
            Updates.getTelegramUpdateExecutionFence(message)?.isCurrent() ===
            false,
        ))
    ) {
      await deps.answerCallbackQuery(query.id, TELEGRAM_ROUTING_CHOICE_EXPIRED);
      return true;
    }
    const releases: Array<() => void> = [];
    try {
      if (pending && matchesRerouteChooser(pending, query)) {
        try {
          for (const message of pending.messages)
            releases.push(Updates.acquireTelegramUpdateRouting(message));
        } catch (error) {
          deps.recordRuntimeEvent?.("routing", error, {
            phase: "routing-input-selection",
          });
          await deps.answerCallbackQuery(
            query.id,
            "This choice is no longer available",
          );
          return true;
        }
      }
      return await operation();
    } finally {
      for (const release of releases) release();
    }
  };
  const executeUnboundRerouteRestoreMenuCallback = async (
    query: TCallbackQuery,
    _ctx: TContext,
  ): Promise<boolean> => {
    const parsed = parseTelegramUnboundRerouteRestoreMenuCallbackData(
      query.data,
    );
    if (!parsed) return false;
    const assertExecutionCurrent =
      Updates.createTelegramUpdateExecutionFenceGuard(query);
    assertExecutionCurrent();
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const pending = pendingUnboundReroutes.get(parsed.rerouteId);
    if (
      typeof chatId !== "number" ||
      typeof messageId !== "number" ||
      !deps.threadStore ||
      !pending ||
      !matchesRerouteChooser(pending, query) ||
      (parsed.root && pending.rootChooserText === undefined) ||
      expirePendingCommand(parsed.rerouteId, pending)
    ) {
      await deps.answerCallbackQuery(query.id, TELEGRAM_ROUTING_CHOICE_EXPIRED);
      return true;
    }
    if (parsed.restore && pending.sourceTarget.threadId === undefined) {
      await deps.answerCallbackQuery(
        query.id,
        "Restore needs a new tab; send a message there first",
      );
      return true;
    }
    await deps.threadStore.load();
    assertExecutionCurrent();
    const activeRecords = getTelegramRoutableThreadRecords(
      deps.threadStore.list(),
      deps.getLiveThreadTargets?.(),
    );
    const { chooserText, replyMarkup } = getTelegramRerouteMenuView(parsed, activeRecords, {
      canRestore: pending.sourceTarget.threadId !== undefined,
      canCancel: !!pending.abandonment,
      getDisplayTitle: deps.getDisplayTitle,
      rootText: pending.rootChooserText,
      command: getPendingRerouteCommandName(pending),
    });
    if (deps.editInteractiveMessage) {
      await deps.editInteractiveMessage(
        chatId,
        messageId,
        chooserText,
        "html",
        replyMarkup,
      );
    } else if (deps.sendInteractiveMessage) {
      const chooserId = await deps.sendInteractiveMessage(
        chatId,
        chooserText,
        "html",
        replyMarkup,
        { target: pending.sourceTarget, replyToMessageId: messageId },
      );
      assertExecutionCurrent();
      rememberRerouteChooser(parsed.rerouteId, chooserId);
    }
    assertExecutionCurrent();
    // Navigation answers silently, like the main menu: the edited chooser is the feedback.
    await deps.answerCallbackQuery(query.id);
    return true;
  };
  const executeUnboundRerouteCallbackOperation = async (
    query: TCallbackQuery,
    ctx: TContext,
    afterAdmission: (release: () => Promise<void>) => void,
    assertExecutionCurrent: () => void,
  ): Promise<boolean> => {
    const parsed = parseTelegramUnboundRerouteCallbackData(query.data);
    if (!parsed) return false;
    assertExecutionCurrent();
    const chatId = query.message?.chat?.id;
    const pending = pendingUnboundReroutes.get(parsed.rerouteId);
    if (
      typeof chatId !== "number" ||
      !deps.threadStore ||
      !pending ||
      !matchesRerouteChooser(pending, query) ||
      expirePendingCommand(parsed.rerouteId, pending)
    ) {
      await deps.answerCallbackQuery(query.id, TELEGRAM_ROUTING_CHOICE_EXPIRED);
      return true;
    }
    await deps.threadStore.load();
    assertExecutionCurrent();
    if (
      pendingUnboundReroutes.get(parsed.rerouteId) !== pending ||
      expirePendingCommand(parsed.rerouteId, pending)
    ) {
      await deps.answerCallbackQuery(query.id, TELEGRAM_ROUTING_CHOICE_EXPIRED);
      return true;
    }
    if (pending.phase.kind === "finalizing") {
      await finalizePendingReroute(
        parsed.rerouteId,
        pending,
        query,
        pending.phase.message,
        ctx,
        assertExecutionCurrent,
        pending.phase.retainRecord === true,
      );
      return true;
    }
    if (
      pending.liveRebind &&
      (!parsed.useNewSlot ||
        pending.liveRebind.record.target.threadId !== parsed.threadId)
    ) {
      await deps.answerCallbackQuery(
        query.id,
        "Live rebind is already selected. Use the original choice",
      );
      return true;
    }
    if (pending.phase.kind === "cleanup") {
      const cleanup = pending.phase.cleanup;
      const cleanupComplete = await closeReroutedUnboundTopic(
        cleanup.target,
        cleanup.messageId,
        assertExecutionCurrent,
        cleanup.temporaryThread,
      );
      if (!cleanupComplete) {
        await deps.answerCallbackQuery(
          query.id,
          "Sent; tap again to close the tab",
        );
        return true;
      }
      pending.phase = { kind: "selected" };
      await finalizePendingReroute(
        parsed.rerouteId,
        pending,
        query,
        "Tab closed",
        ctx,
        assertExecutionCurrent,
      );
      return true;
    }
    if (isTemporaryReroute(pending) && isTemporaryThreadForwardIssued(pending)) {
      await deps.answerCallbackQuery(
        query.id,
        "Delivery unconfirmed; not resending",
      );
      return true;
    }
    const record =
      pending.liveRebind?.record ??
      getTelegramRoutableThreadRecords(
        deps.threadStore.list(),
        deps.getLiveThreadTargets?.(),
      ).find(
        (candidate) =>
          candidate.target.chatId === chatId &&
          candidate.target.threadId === parsed.threadId,
      );
    if (!record) {
      await deps.answerCallbackQuery(query.id, "Thread is not active yet");
      return true;
    }
    const reroutedMessages = cloneTelegramMessagesForThread(
      pending.messages,
      parsed.threadId,
    );
    const sourceTarget =
      typeof pending.sourceTarget.threadId === "number"
        ? { chatId, threadId: pending.sourceTarget.threadId }
        : undefined;
    const sourceMessageId = pending.chooserMessageId;
    const completeRoutedReroute = async (): Promise<boolean> => {
      // A temporary tab is removed only after every input in it resolves, never by one Forward.
      const cleanupComplete =
        isTemporaryTabTarget(sourceTarget) ||
        (await closeReroutedUnboundTopic(
          sourceTarget,
          sourceMessageId,
          assertExecutionCurrent,
          pending.temporaryThread,
        ));
      if (!cleanupComplete && sourceTarget) {
        pending.phase = {
          kind: "cleanup",
          cleanup: {
            target: sourceTarget,
            ...(typeof sourceMessageId === "number"
              ? { messageId: sourceMessageId }
              : {}),
            ...(pending.temporaryThread
              ? { temporaryThread: pending.temporaryThread }
              : {}),
          },
        };
        await deps.answerCallbackQuery(
          query.id,
          "Sent; tap again to close the tab",
        );
        return true;
      }
      await finalizePendingReroute(parsed.rerouteId, pending, query, "Sent", ctx);
      return true;
    };
    if (parsed.useNewSlot && !sourceTarget) {
      await deps.answerCallbackQuery(
        query.id,
        "Restore needs a new tab; send a message there first",
      );
      return true;
    }
    if (
      parsed.useNewSlot &&
      sourceTarget &&
      record.target.chatId === sourceTarget.chatId &&
      record.target.threadId === sourceTarget.threadId
    ) {
      await deps.answerCallbackQuery(query.id, "Already in this thread");
      return true;
    }
    // A source's own temporary tab is its Restore destination; only other protection refuses it.
    if (
      parsed.useNewSlot &&
      sourceTarget &&
      !pending.liveRebind &&
      isRerouteTargetProtected(
        sourceTarget,
        pending.temporaryThread ?? findCreatedTemporaryThread(sourceTarget),
        pending,
      )
    ) {
      await deps.answerCallbackQuery(query.id, "This tab already has a Pi");
      return true;
    }
    const currentInstanceId = deps.getCurrentInstanceId?.();
    const leaderProfileKey = getLeaderTopicProfileKey(ctx, currentInstanceId);
    const isCurrentLeaderRecord = isCurrentLeaderTopicRecord(
      record,
      leaderProfileKey,
      currentInstanceId,
    );
    if (
      !parsed.useNewSlot &&
      record.instanceId &&
      record.instanceId !== currentInstanceId &&
      !isCurrentLeaderRecord &&
      !deps.foreignOwnedUpdateForwarder?.forwardMessage
    ) {
      if (pending.routingOperatorUserId === undefined) {
        pending.phase = { kind: "selected" };
        pending.pauseExpiry?.();
      }
      await deps.answerCallbackQuery(
        query.id,
        "Open that thread and send it there",
      );
      return true;
    }
    if (
      pending.routingOperatorUserId !== undefined &&
      (pending.routingOperatorUserId !== query.from.id ||
        pending.routingOperatorUserId !== deps.configStore.getAllowedUserId())
    ) {
      await deps.answerCallbackQuery(
        query.id,
        "Routing changed; reopen the menu",
      );
      return true;
    }
    // Freeze only a validated actual destination, inside the same admission as its effect. Menu browsing,
    // unavailable recipients and refused Restore capability never turn a waiting source into a selected grant.
    const selectPendingDestination = async (): Promise<boolean> => {
      try {
        const release = Updates.acquireTelegramUpdateRouting(
          pending.messages[0],
          true,
          Updates.collectTelegramAdmissionSourceUpdateIds(pending.messages),
        );
        release();
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "routing-input-selection",
        });
        await deps.answerCallbackQuery(
          query.id,
          "This choice is no longer available",
        );
        return false;
      }
      pending.phase = { kind: "selected" };
      pending.pauseExpiry?.();
      return true;
    };
    if (parsed.useNewSlot) {
      const liveChoice = deps.hasWorkspaceLiveRebindAuthority?.() === true
        ? pending.liveRebind?.choice ?? chooseLiveRebind(pending, record)
        : undefined;
      if (
        !sourceTarget ||
        !liveChoice ||
        !deps.runWorkspaceOperation ||
        !deps.workspaceRestoreRecipient ||
        (record.owner?.kind === "leader"
          ? record.instanceId !== currentInstanceId ||
            !deps.setCurrentLeaderIdentity
          : record.owner?.kind !== "manual-follower" ||
            !deps.workspaceRestoreRecipient.liveFollower)
      ) {
        await deps.answerCallbackQuery(
          query.id,
          "Live rebind is unavailable for this input or recipient. The message stays pending",
        );
        return true;
      }
      const selection: NonNullable<PendingUnboundReroute<TMessage>["liveRebind"]> =
        pending.liveRebind ?? {
          record: structuredClone(record),
          messages: [...pending.messages],
          choice: liveChoice,
        };
      const current = () => {
        try {
          assertExecutionCurrent();
        } catch {
          return false;
        }
        return (
          deps.runWorkspaceOperation !== undefined &&
          deps.isContextActive?.(ctx) === true &&
          query.from.id === deps.configStore.getAllowedUserId() &&
          pendingUnboundReroutes.get(parsed.rerouteId) === pending &&
          (pending.liveRebind === undefined || pending.liveRebind === selection)
        );
      };
      let outcome: "protected" | "unknown" | "released" = "protected";
      // The enclosing selection owner holds these exact source references across admission and every await.
      selection.isCurrent = current;
      try {
        selection.coordinator ??= await prepareLiveSelection(
          selection,
          sourceTarget,
          ctx,
        );
        if (!selection.coordinator) {
          await deps.answerCallbackQuery(
            query.id,
            "Live rebind recipient authority is unavailable. The message stays pending",
          );
          return true;
        }
        // Keep the captured plan even if the source owner's issued selection result is lost.
        pending.liveRebind ??= selection;
        if (!(await selectPendingDestination())) return true;
        const operationId = selection.coordinator.operationId;
        if (current()) outcome = await selection.coordinator.advance();
        const completionTimeoutMs = deps.liveRebindCommandCompletionTimeoutMs ?? 0;
        if (outcome === "unknown" && !selection.commandCompletionWaited && selection.record.owner?.kind === "leader" &&
          ["help", "menu", "abort", "next", "stop"].includes(selection.choice.kind) &&
          Number.isFinite(completionTimeoutMs) && completionTimeoutMs > 0 &&
          selection.coordinator.observeCommandCompletion() !== undefined) {
          selection.commandCompletionWaited = true;
          const coordinator = selection.coordinator;
          const signal = Updates.getTelegramUpdateExecutionFence(query)?.signal;
          outcome = await new Promise<"unknown" | "released">((resolve) => {
            let settled = false;
            const subscriptions: (() => void)[] = [];
            const finish = (result: "unknown" | "released") => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              for (const unsubscribe of subscriptions) unsubscribe();
              signal?.removeEventListener("abort", abort);
              resolve(result);
            };
            const abort = () => finish("unknown");
            const observe = () => {
              if (settled) return;
              if (!current()) { finish("unknown"); return; }
              if (coordinator.observeCommandCompletion() === "released") finish("released");
            };
            const timer = setTimeout(abort, completionTimeoutMs);
            timer.unref?.();
            for (const message of selection.messages) {
              const unsubscribe = Updates.subscribeTelegramDeferredSourceCompletion(message, observe);
              if (unsubscribe) subscriptions.push(unsubscribe);
            }
            signal?.addEventListener("abort", abort, { once: true });
            if (signal?.aborted || !current()) abort();
            else if (coordinator.observeCommandCompletion() === "released") finish("released");
          });
        }
        // Cleanup readiness follows the canonical released row, not source disposal: a detached command ACK may
        // still be pending while every attempt samples current work afresh.
        const row =
          outcome === "protected"
            ? undefined
            : deps
                .getWorkspaceRestoreStore?.()
                ?.listLiveRebindings()
                .find((value) => value.request.operationId === operationId);
        if (row?.phase === "released" && row.cleanup === undefined &&
          (row.inputRelease === undefined || row.inputRelease === "accepted")) {
          scheduleLiveRebindCleanup(
            operationId,
            selection.record.owner?.kind === "leader" ? "leader" : "follower",
            ctx,
          );
        }
        if (outcome === "released")
          await releaseAllTabCopiesIntoSurvivingTab(pending);
      } catch (error) {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "live-rebind-chooser",
        });
      } finally {
        selection.isCurrent = undefined;
      }
      assertExecutionCurrent();
      if (outcome !== "released") {
        await deps.answerCallbackQuery(
          query.id,
          "Live rebind is unconfirmed; this choice never replays issued input",
        );
        return true;
      }
      const cleanupRow = deps.getWorkspaceRestoreStore?.()?.listLiveRebindings().find(value => value.request.operationId === selection.coordinator?.operationId);
      const cleanupResult = cleanupRow?.inputRelease && cleanupRow.cleanup !== undefined
        ? cleanupRow.cleanup === "confirmed" ? "old-Thread removal confirmed"
          : cleanupRow.cleanup === "unknown" || cleanupRow.cleanup === "issued" ? "old-Thread removal unconfirmed; deletion will not repeat"
            : cleanupRow.cleanup === "failed" ? "old-Thread removal failed" : "old-Thread removal was not issued"
        : undefined;
      const { choice } = selection;
      const commandDetail = (() => {
        switch (choice.kind) {
          case "extension": return selection.extensionKind === "generated-prompt"
            ? undefined : "reply delivery and old-Thread cleanup are not confirmed";
          case "name": return choice.command.args.trim()
            ? "title/reply delivery and old-Thread cleanup are not confirmed"
            : "name-dialog publication was handled, not title change or old-Thread cleanup";
          case "confirmation": return `confirmation delivery and actual ${choice.command.name === "new" ? "session replacement" : "compaction"} or old-Thread cleanup are not confirmed`;
          case "help": return "menu/sync delivery and old-Thread cleanup are not confirmed";
          case "stop": return "abort settlement, reply delivery and old-Thread cleanup are not confirmed";
          case "next": return "queue dispatch, transition notices and old-Thread cleanup are not confirmed";
          case "menu": case "abort": return `${choice.kind === "menu" ? "menu" : "reply"} delivery and old-Thread cleanup are not confirmed`;
          default: return selection.coordinator?.selectedCommandReference()
            ? "recipient command effects and old-Thread cleanup are not confirmed" : undefined;
        }
      })();
      // The tab now belongs to the rebound thread; only the one-shot chooser message goes.
      await finalizePendingReroute(
        parsed.rerouteId,
        pending,
        query,
        commandDetail
          ? `Command source disposal confirmed; ${cleanupResult ? `${cleanupResult}; delivery and follow-on effects remain independent` : commandDetail}`
          : `Input queued in the rebound Thread; ${cleanupResult ?? "old-Thread cleanup is scheduled, not confirmed"}`,
        ctx,
        assertExecutionCurrent,
        true,
      );
      return true;
    }
    if (isTemporaryReroute(pending) && !resolvePendingRerouteForwardSource(pending)) {
      await deps.answerCallbackQuery(query.id, "Source copy unavailable; not routing");
      return true;
    }
    if (!(await selectPendingDestination())) return true;
    let assertRerouteCurrent = assertExecutionCurrent;
    // An accepted temporary Forward leaves no copy in All; consume once without delaying or vetoing chooser cleanup.
    const consumeAllTabCopiesAfterAcceptedForward = (): void => {
      if (!isTemporaryReroute(pending) || !pending.rerouteCopies) return;
      const isCurrent = (): boolean => {
        try {
          assertRerouteCurrent();
          return true;
        } catch {
          return false;
        }
      };
      if (!isCurrent()) return;
      void deleteAllTabCopies(pending, isCurrent).catch((error) => {
        deps.recordRuntimeEvent?.("routing", error, {
          phase: "all-tab-source-delete",
        });
      });
    };
    if (isTemporaryReroute(pending)) {
      const confirmed = await publishPendingRerouteCopies(pending, record, ctx, assertExecutionCurrent,
        !!record.instanceId && record.instanceId !== currentInstanceId && !isCurrentLeaderRecord);
      if (!confirmed) {
        await deps.answerCallbackQuery(query.id, pending.phase.kind === "forward-unknown"
          ? "Publication unconfirmed; not resending"
          : "Publication unavailable; input kept");
        return true;
      }
      assertRerouteCurrent = confirmed;
    }
    assertRerouteCurrent();
    if (
      record.instanceId &&
      record.instanceId !== currentInstanceId &&
      !isCurrentLeaderRecord
    ) {
      const allForwarded = await forwardPendingRerouteMessages(
        pending,
        record.instanceId,
        parsed.threadId,
        ctx,
        assertRerouteCurrent,
      );
      if (!allForwarded) {
        await deps.answerCallbackQuery(
          query.id,
          pending.phase.kind === "forward-unknown"
            ? "Delivery unconfirmed; not resending"
            : "Thread unavailable; a retry sends only the rest",
        );
        return true;
      }
      consumeAllTabCopiesAfterAcceptedForward();
      return completeRoutedReroute();
    }
    // Local handlers and queue admission consume the same one-time group grant as follower forwarding.
    if (
      isTemporaryReroute(pending) &&
      !pending.rerouteCopies &&
      !issueTemporaryThreadForward(pending, ctx)
    ) {
      await deps.answerCallbackQuery(
        query.id,
        "Delivery unconfirmed; not resending",
      );
      return true;
    }
    const localMessages = pending.rerouteCopies
      ? cloneTelegramMessagesForThread(pending.messages, parsed.threadId, pending.rerouteCopies.bySourceUpdateId)
      : reroutedMessages;
    const candidate = pending.dispatchKind === "command" && localMessages.length === 1
      ? Commands.parseTelegramOperatorCommand(localMessages) : undefined;
    const command = candidate && classifyStagedMenu(Commands.buildTelegramCommandAction(candidate.name)) ? candidate : undefined;
    const completion = pending.rerouteCopies && command
      ? Updates.prepareTelegramDeferredSourceCompletion(pending.messages[0]) : undefined;
    if (command && completion) {
      const release = await stageTemporaryRerouteMenu(pending, command, localMessages, ctx, assertRerouteCurrent, completion);
      if (!release) {
        await deps.answerCallbackQuery(query.id, "Command acceptance unconfirmed; not resending");
        return true;
      }
      afterAdmission(release);
    } else {
      await dispatchPendingRerouteMessages(pending, localMessages, ctx);
    }
    assertRerouteCurrent();
    pending.messages = [];
    consumeAllTabCopiesAfterAcceptedForward();
    return completeRoutedReroute();
  };
  const executeUnboundRerouteCallback = async (
    query: TCallbackQuery,
    ctx: TContext,
  ): Promise<boolean> => {
    const parsed = parseTelegramUnboundRerouteCallbackData(query.data);
    if (!parsed) return false;
    return withPendingRerouteSelection(parsed.rerouteId, query, async () => {
      let release: (() => Promise<void>) | undefined;
      const authority = deps.runWorkspaceOperation && captureRoutingAdmission(deps, ctx);
      const execution = Updates.createTelegramUpdateExecutionFenceGuard(query);
      const pending = pendingUnboundReroutes.get(parsed.rerouteId);
      const { data, id } = query;
      const sender = query.from.id, chat = query.message?.chat.id, thread = query.message?.message_thread_id;
      const message = query.message?.message_id;
      const assertCurrent = () => {
        authority?.();
        execution();
        assertRoutingAdmission(query.id === id && query.data === data && query.from.id === sender &&
          query.message?.chat.id === chat && query.message?.message_thread_id === thread && query.message?.message_id === message);
      };
      const operation = () => {
        const selected = pendingUnboundReroutes.get(parsed.rerouteId);
        assertRoutingAdmission(!selected || selected === pending);
        return executeUnboundRerouteCallbackOperation(query, ctx, value => { release = value; }, assertCurrent);
      };
      try {
        if (!deps.runWorkspaceOperation) return await operation();
        return await deps.runWorkspaceOperation(
          {
            operationId: `workspace-reroute:${query.id}`,
            assertCurrent: authority ? assertCurrent : undefined,
            operationKind: "workspace.route-unbound-thread",
            scopes: [{ kind: "profile" }],
          },
          operation,
        );
      } finally {
        // Keep the exact source references, but release the non-reentrant Workspace gate before cleanup.
        await release?.();
      }
    });
  };
  const handleUnboundRerouteCallback = async (
    query: TCallbackQuery,
    ctx: TContext,
  ): Promise<boolean> => {
    const parsed = parseTelegramUnboundRerouteCallbackData(query.data);
    const pending = parsed && pendingUnboundReroutes.get(parsed.rerouteId);
    if (
      !parsed ||
      !pending ||
      pending.dispatchKind !== "command" ||
      (pending.sourceTarget.threadId !== undefined &&
        !pending.temporaryThread) ||
      !matchesRerouteChooser(pending, query)
    ) {
      return executeUnboundRerouteCallback(query, ctx);
    }
    if (pending.dispatching) {
      await deps.answerCallbackQuery(query.id, "Already routing this command");
      return true;
    }
    pending.dispatching = true;
    try {
      return await executeUnboundRerouteCallback(query, ctx);
    } finally {
      pending.dispatching = false;
      if (
        pendingUnboundReroutes.get(parsed.rerouteId) === pending &&
        pending.phase.kind === "selected" &&
        pending.messages.length > 0
      ) {
        pending.phase = { kind: "released" };
        armPendingCommandExpiry(parsed.rerouteId, pending);
      }
    }
  };
  /** A coalesced album from All requires one routing tab; failure cannot answer in All or discard its source. */
  const routeAllTabAlbum = async (
    messages: TMessage[],
    ctx: TContext,
  ): Promise<void> => {
    if (await sendAllTabTemporaryInputChooser(undefined, "", messages, ctx))
      return;
    throw new Error(TELEGRAM_THREADED_ROUTING_UNAVAILABLE_ERROR);
  };

  return {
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
  };
}
