/**
 * Telegram settings menu UI helpers
 * Zones: telegram ui, settings controls, menu composition
 * Owns hidden settings-menu rendering, settings callbacks, and persisted toggle wiring
 */

import type {
  TelegramActivityVerbosity,
  TelegramAssistantRenderingMode,
  TelegramProfileAccessConfig,
  TelegramProfileAccessControls,
  TelegramThreadDisplayMode,
  TelegramTimeMode,
} from "./config.ts";
import { telegramAccessContext, telegramAccessRevision, telegramGroupPolicyStamp } from "./config.ts";
import { escapeHtml } from "./rendering.ts";
import type { TelegramInlineKeyboardMarkup } from "./keyboard.ts";
import {
  createTelegramMenuDelivery,
  type TelegramMenuMessageRuntimeDeps,
  type TelegramModelMenuState,
} from "./menu-model.ts";
import type { MenuModel } from "./model.ts";
import {
  getTelegramExtensionSettingsRows,
  type TelegramSectionRegistry,
} from "./sections.ts";
import type { TelegramApiCallOptions } from "./telegram-api.ts";
import type { TelegramInactiveThreadCleanupReview } from "./thread-cleanup-manager.ts";
import type { TelegramVoiceReplyMode } from "./voice.ts";

export type TelegramSettingsMenuReplyMarkup = TelegramInlineKeyboardMarkup;

export interface TelegramSettingsStateDeps {
  getThreadDisplayMode?: () => TelegramThreadDisplayMode | undefined;
  isThreadDisplayCustom?: () => boolean;
  areDraftPreviewsEnabled: () => boolean;
  getAssistantRenderingMode: () => TelegramAssistantRenderingMode;
  getActivityVerbosity: () => TelegramActivityVerbosity;
  getTimeInjectionMode: () => TelegramTimeMode;
  getVoiceReplyMode: () => TelegramVoiceReplyMode;
  isVoiceReplyModeConfigured: () => boolean;
  isAutomaticThreadCleanupEnabled: () => boolean;
  getProfileAccess?: () => TelegramProfileAccessConfig;
}

export interface TelegramSettingsMutationDeps extends TelegramSettingsStateDeps {
  setThreadDisplayMode?: (mode: TelegramThreadDisplayMode) => Promise<void>;
  setDraftPreviewsEnabled: (enabled: boolean) => Promise<void>;
  setAssistantRenderingMode: (
    mode: TelegramAssistantRenderingMode,
  ) => Promise<void>;
  setActivityVerbosity: (verbosity: TelegramActivityVerbosity) => Promise<void>;
  setVoiceReplyMode: (
    mode: TelegramVoiceReplyMode | undefined,
  ) => Promise<void>;
  setTimeInjectionMode: (mode: TelegramTimeMode) => Promise<void>;
  setAutomaticThreadCleanupEnabled: (enabled: boolean) => Promise<void>;
  allowAccessUser?: TelegramProfileAccessControls["allowAccessUser"];
  blockAccessUser?: TelegramProfileAccessControls["blockAccessUser"];
  revokeAccessUser?: TelegramProfileAccessControls["revokeAccessUser"];
  unblockAccessUser?: TelegramProfileAccessControls["unblockAccessUser"];
  setAccessGuestEnabled?: TelegramProfileAccessControls["setAccessGuestEnabled"];
  setAccessGroupEnabled?: TelegramProfileAccessControls["setAccessGroupEnabled"];
  assertCurrent?: () => void;
  reviewInactiveThreads?: () => Promise<TelegramInactiveThreadCleanupReview>;
  cleanInactiveThreads?: (operationId: string) => Promise<{
    deleted: number;
    outcomeUnknown: number;
    blocked?: number;
    recovery?:
      "commit-ready" | "deletion-outcome-unknown" | "authority-blocked";
  }>;
}

export interface TelegramSettingsMenuOpenDeps<
  TModel extends MenuModel = MenuModel,
> extends TelegramSettingsStateDeps {
  getModelMenuState: () => Promise<TelegramModelMenuState<TModel>>;
  sendSettingsMenu: (
    state: TelegramModelMenuState<TModel>,
    text: string,
    replyMarkup: TelegramSettingsMenuReplyMarkup,
  ) => Promise<number | undefined>;
  storeModelMenuState: (state: TelegramModelMenuState<TModel>) => void;
}

export interface TelegramSettingsMenuCallbackDeps extends TelegramSettingsMutationDeps {
  updateSettingsMessage: (
    text: string,
    replyMarkup: TelegramSettingsMenuReplyMarkup,
  ) => Promise<void>;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
  ) => Promise<void>;
  sectionRegistry?: TelegramSectionRegistry;
}

export interface TelegramSettingsMenuRuntime<TContext> {
  openSettingsMenu: (
    chatId: number,
    replyToMessageId: number | undefined,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  handleCallbackQuery: (
    query: {
      id: string;
      data?: string;
      message?: {
        message_id?: number;
        message_thread_id?: number;
        chat?: { id?: number };
      };
    },
    ctx: TContext,
    assertCurrent?: () => void,
  ) => Promise<boolean>;
  updateSettingsMenuMessage: (
    state: TelegramModelMenuState,
    ctx: TContext,
  ) => Promise<void>;
}

export interface TelegramSettingsMenuMessageUpdateDeps extends TelegramSettingsStateDeps {
  updateSettingsMessage: (
    text: string,
    replyMarkup: TelegramSettingsMenuReplyMarkup,
  ) => Promise<void>;
}

export interface TelegramSettingsMenuRuntimeDeps<
  TContext,
  TModel extends MenuModel = MenuModel,
> extends TelegramSettingsMutationDeps {
  reloadConfig?: () => Promise<void>;
  getModelMenuState: (
    chatId: number,
    ctx: TContext,
    threadId?: number,
  ) => Promise<TelegramModelMenuState<TModel>>;
  getStoredModelMenuState: (
    messageId: number | undefined,
    chatId?: number,
  ) => TelegramModelMenuState<TModel> | undefined;
  storeModelMenuState: (state: TelegramModelMenuState<TModel>) => void;
  editInteractiveMessage: (
    chatId: number,
    messageId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: TelegramSettingsMenuReplyMarkup,
  ) => Promise<void>;
  sendInteractiveMessage: TelegramMenuMessageRuntimeDeps["sendInteractiveMessage"];
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
  ) => Promise<void>;
}

const SETTINGS_MENU_TITLE = "<b>⚙️ Settings:</b>";
const AUTOMATIC_THREAD_CLEANUP_SETTINGS_TITLE = "<b>🧹 Thread cleanup:</b>";
const INACTIVE_THREAD_REVIEW_TITLE = "<b>🔎 Inactive tabs review:</b>";
const DRAFT_PREVIEWS_SETTINGS_TITLE = "<b>📝 Draft previews:</b>";
const ASSISTANT_RENDERING_SETTINGS_TITLE = "<b>🧾 Assistant rendering:</b>";
const ACCESS_SETTINGS_TITLE = "<b>🔐 Access:</b>";
const ACTIVITY_VERBOSITY_SETTINGS_TITLE = "<b>🔬 Activity:</b>";
const TIME_INJECTION_MODE_SETTINGS_TITLE = "<b>🕒 Time injection mode:</b>";
const VOICE_REPLY_MODE_SETTINGS_TITLE = "<b>👄 Voice reply mode:</b>";
const THREAD_DISPLAY_SETTINGS_TITLE = "<b>🧵 Thread display:</b>";

function getVoiceReplyModeLabel(mode: TelegramVoiceReplyMode): string {
  return mode;
}

function getTelegramSettingsStateValueLabel(value: string): string {
  return value.toLowerCase();
}

function getVoiceReplyModeSetting(
  mode: TelegramVoiceReplyMode,
  configured: boolean,
): TelegramVoiceReplyMode {
  return configured ? mode : "manual";
}

export function buildTelegramSettingsMenuText(): string {
  return SETTINGS_MENU_TITLE;
}

export function buildThreadDisplaySettingsText(
  mode: TelegramThreadDisplayMode,
  custom = false,
): string {
  return [
    `${THREAD_DISPLAY_SETTINGS_TITLE} <code>${custom ? "custom" : threadDisplayModeLabel(mode)}</code>`,
    "",
    "Choose how this bot profile labels Telegram tabs and Pi terminal status. Each slot is unique across this bot profile.",
    "",
    "Set a manual name for the current Thread with /name <code>Name</code>.",
    "",
    "<code>-</code> <code>letters</code> (default): show the unique slot, such as <b><i>A</i></b> or <b><i>B</i></b>.",
    "<code>-</code> <code>names</code>: show the generated dictionary name for the slot, such as <b><i>Anchor</i></b> or <b><i>Briar</i></b>.",
    "<code>-</code> <code>directory-title</code>: humanize the distinguishing directory path, such as <b><i>Api Tools</i></b> or <b><i>Frontend / Extensions A</i></b>.",
    "<code>-</code> <code>directory-snake</code>: normalize the distinguishing directory path to lowercase, such as <b><i>api_tools</i></b> or <b><i>frontend_extensions_a</i></b>.",
  ].join("\n");
}

export function buildAutomaticThreadCleanupSettingsText(
  enabled: boolean,
): string {
  return [
    `${AUTOMATIC_THREAD_CLEANUP_SETTINGS_TITLE} <code>${enabled ? "on" : "off"}</code>`,
    "",
    "Delete this Pi instance's Telegram tab when Pi quits normally.",
    "",
    "<code>-</code> <code>on</code> (default): delete the bound thread and release Telegram authority on graceful quit.",
    "<code>-</code> <code>off</code>: preserve the tab as a restart hint; manual <code>/telegram-disconnect</code> still confirms and deletes it.",
    "",
    "On the leader instance, Review inactive tabs checks current owner and work evidence, including tabs without a letter. Review never deletes tabs.",
  ].join("\n");
}

function buildInactiveThreadReviewText(review: TelegramInactiveThreadCleanupReview): string {
  const { count, blockedLetters } = review;
  const labels = {
    "live-owner": "Live owner",
    "accepted-work": "Accepted work",
    "delivery-in-progress": "Delivery in progress",
    "pending-thread-operation": "Pending Thread operation",
    "inactivity-unproven": "Inactivity not proven",
    "evidence-uncertain": "Protection or binding evidence uncertain",
  } satisfies Record<(typeof blockedLetters)[number]["reason"], string>;
  const blockedLines = Object.entries(labels).flatMap(([reason, label]) => {
    const slots = blockedLetters.filter((entry) => entry.reason === reason);
    if (!slots.length) return [];
    return [`<code>${slots.map(({ slot }) => escapeHtml(slot)).join(", ")}</code> — ${label}`];
  });
  return [
    INACTIVE_THREAD_REVIEW_TITLE,
    "",
    count === 0 ? "No proven inactive tabs." : `${count} proven inactive tab${count === 1 ? "" : "s"}.`,
    "No tabs were deleted.",
    ...(blockedLines.length ? ["", "<b>Blocked letters:</b>", ...blockedLines] : []),
    ...(count > 0 ? [
      "",
      "Clean inactive tabs deletes these Telegram tabs and all their messages. Pi session history and project files are not removed.",
      "Clean rechecks owner and work protection; a changed or protected tab is skipped. Choose Back to leave without deleting anything.",
    ] : []),
  ].join("\n");
}

export function buildInactiveThreadReviewReplyMarkup(
  operationId?: string,
  canCleanInactiveThreads = false,
): TelegramSettingsMenuReplyMarkup {
  const validOperationId =
    typeof operationId === "string" &&
    /^thread-cleanup:[a-f0-9]{32}$/u.test(operationId);
  return {
    inline_keyboard: [
      [
        {
          text: "⬆️ Back to Thread cleanup",
          callback_data: "settings:open:automatic-thread-cleanup",
        },
      ],
      ...(canCleanInactiveThreads && validOperationId
        ? [
            [
              {
                text: "🧹 Clean inactive tabs",
                callback_data: `settings:clean:${operationId}`,
              },
            ],
          ]
        : []),
    ],
  };
}

export function buildDraftPreviewsSettingsText(enabled: boolean): string {
  return [
    `${DRAFT_PREVIEWS_SETTINGS_TITLE} <code>${enabled ? "on" : "off"}</code>`,
    "",
    "Show live answer drafts while the model is answering.",
    "",
    "<code>-</code> <code>on</code> (default): stream safe Telegram Rich Draft frames before the final answer.",
    "<code>-</code> <code>off</code>: show native active status, then send one final answer.",
  ].join("\n");
}

export function buildAssistantRenderingSettingsText(
  mode: TelegramAssistantRenderingMode,
): string {
  return [
    `${ASSISTANT_RENDERING_SETTINGS_TITLE} <code>${mode}</code>`,
    "",
    "Choose how final assistant Markdown answers are delivered.",
    "",
    "<code>-</code> <code>rich</code> (default): use Telegram Native Rich Markdown.",
    "<code>-</code> <code>html</code>: use the legacy Markdown-to-HTML renderer.",
  ].join("\n");
}

export function buildActivityVerbositySettingsText(
  verbosity: TelegramActivityVerbosity,
): string {
  return [
    `${ACTIVITY_VERBOSITY_SETTINGS_TITLE} <code>${verbosity}</code>`,
    "",
    "Choose how much technical model activity Telegram shows.",
    "",
    "<code>-</code> <code>quiet</code>: show no thinking or tool traffic.",
    "<code>-</code> <code>thinking</code>: show persistent collapsed thinking.",
    "<code>-</code> <code>tools</code>: show persistent Rich tool details.",
    "<code>-</code> <code>verbose</code> (default): show both thinking and tools.",
  ].join("\n");
}

export function buildVoiceReplyModeSettingsText(
  mode: TelegramVoiceReplyMode,
  configured = true,
): string {
  return [
    `${VOICE_REPLY_MODE_SETTINGS_TITLE} <code>${getVoiceReplyModeLabel(
      getVoiceReplyModeSetting(mode, configured),
    )}</code>`,
    "",
    "Controls when pi-telegram converts assistant text replies into Telegram voice messages.",
    "",
    "<code>-</code> <code>manual</code> (default): add no automatic voice context; explicit 'telegram_voice' actions still work.",
    "<code>-</code> <code>mirror</code>: voice input activates automatic voice delivery; text input follows 'manual' behavior.",
    "<code>-</code> <code>always</code>: activate automatic voice delivery for every reply.",
  ].join("\n");
}

export function buildTimeInjectionModeSettingsText(
  mode: TelegramTimeMode,
): string {
  return [
    `${TIME_INJECTION_MODE_SETTINGS_TITLE} <code>${mode}</code>`,
    "",
    "Controls whether Telegram-originated prompts include a compact wall-clock [time] line.",
    "",
    "<code>-</code> <code>hidden</code>: no time line is added to prompt context.",
    "<code>-</code> <code>always</code>: add time to every Telegram turn.",
    "<code>-</code> <code>interval</code> (default): add time at most once per chat interval (1 hour unless configured).",
  ].join("\n");
}

function formatAccessSettingsSummary(
  access: TelegramProfileAccessConfig,
): string {
  const allowCount = access.allowUsers?.length ?? 0;
  const denyCount = access.denyUsers?.length ?? 0;
  const enabledGroups = (access.groups ?? []).filter((entry) => entry.enabled).length;
  const parts: string[] = [];
  if (allowCount > 0) parts.push(`${allowCount} allowed`);
  if (enabledGroups > 0) {
    parts.push(`${enabledGroups} ${enabledGroups === 1 ? "group" : "groups"}`);
  }
  if (denyCount > 0) parts.push(`${denyCount} blocked`);
  return parts.length > 0 ? parts.join(", ") : "owner only";
}

const ACCESS_PAGE_SIZE = 10;

type AccessList = "groups" | "allowed" | "blocked";
const accessLists = { groups: "👥 Group", allowed: "🔑 Allowed users", blocked: "🚫 Blocked users" };

function accessStamp(access: TelegramProfileAccessConfig, id: number, entry?: Parameters<typeof telegramAccessRevision>[0]) {
  if (id < 0) return telegramGroupPolicyStamp(access, id);
  if (entry) return telegramAccessRevision(entry).toString(36);
  return "-" + (access.userRevision ?? 0).toString(36);
}

const shortcutCodes = { groups: "g", guest: "v", all: "a", revoke: "r", block: "b", unblock: "u" } as const;

export function buildAccessSettingsPage(
  access: TelegramProfileAccessConfig,
  panel: AccessList | "root" | number = "root",
  page = 0,
  label?: string,
  publicGroup = false,
  surface?: "group" | "guest",
) {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  const add = (text: string, data: string) => rows.push([{ text, callback_data: "settings:access:" + data }]);
  const lines = [ACCESS_SETTINGS_TITLE];
  if (panel === "root") {
    rows.push([{ text: "⬆️ Back", callback_data: "settings:list" }]);
    lines.push("", "Use /group in a group or reply to a person with /access.");
    const active = access.groups?.find(g => g.enabled);
    add(active ? "👥 Group: " + (active.label ?? active.chatId) : "👥 Group: Disabled", active ? `view:${active.chatId}:0` : "groups");
    add("👤 Guest Mode: " + (access.guestEnabled === false ? "Disabled" : "Allowlist only"), "mode");
    add(accessLists.allowed, "allowed");
    add(accessLists.blocked, "blocked");
  } else if (typeof panel === "string") {
    const entries = (panel === "groups" ? access.groups : panel === "allowed" ? access.allowUsers : access.denyUsers) ?? [];
    const pages = Math.max(1, Math.ceil(entries.length / ACCESS_PAGE_SIZE));
    const index = Math.min(page, pages - 1);
    add("⬆️ Back", "root");
    lines[0] = `<b>${accessLists[panel]} (${entries.length}):</b>`;
    if (panel === "groups") lines.push("", "Use /group in a new chat to switch the active group.");
    if (!entries.length && panel !== "groups") lines.push("", "Reply to a person with /access.");
    if (pages > 1) {
      lines.push("", `Page ${index + 1} of ${pages}`);
      const nav = [];
      if (index) nav.push({ text: "⬅️ Previous", callback_data: `settings:access:${panel}:${index - 1}` });
      if (index + 1 < pages) nav.push({ text: "➡️ Next", callback_data: `settings:access:${panel}:${index + 1}` });
      rows.push(nav);
    }
    for (const entry of entries.slice(index * ACCESS_PAGE_SIZE, (index + 1) * ACCESS_PAGE_SIZE)) {
      const id = "chatId" in entry ? entry.chatId : entry.userId;
      add(entry.label ? `${Array.from(entry.label).slice(0, 32).join("")} (${id})` : String(id), `view:${id}:${index}`);
    }
  } else {
    const group = access.groups?.find(g => g.chatId === panel);
    const denied = access.denyUsers?.find(u => u.userId === panel);
    const allowed = access.allowUsers?.find(u => u.userId === panel);
    const entry = group ?? denied ?? allowed;
    const name = publicGroup ? label : entry?.label ?? label;
    const suffix = `:${panel}:${accessStamp(access, panel, entry)}:${page}`;
    if (!publicGroup && !surface) add("⬆️ Back", `${panel < 0 ? "groups" : denied ? "blocked" : allowed ? "allowed" : "root"}:${page}`);
    lines[0] = panel < 0 ? "<b>👥 Group access:</b>" : "<b>🔐 User access:</b>";
    lines.push("", `${name ? escapeHtml(name) + " " : ""}<code>${panel}</code>`);
    if (panel < 0) {
      const current = !group?.enabled ? "off" : group.members === "all-except-denied" ? "open" : "list";
      for (const [action, title] of [["off", "Disabled"], ["list", "Allowlist only"], ["open", "Everyone except blocked"]])
        add((current === action ? "🟢 " : "⚫️ ") + title, action + suffix);
    } else if (surface) {
      const context = telegramAccessContext(access, surface);
      const guest = surface === "guest";
      const open = !guest && access.groups?.some(row => row.enabled && row.members === "all-except-denied");
      const hasGrant = allowed && allowed.scope !== (guest ? "groups" : "guest");
      const other = allowed && allowed.scope !== (guest ? "guest" : "groups");
      const action = denied ? "unblock" : open ? "block" : hasGrant
        ? other ? guest ? "groups" : "guest" : "revoke"
        : other ? "all" : guest ? "guest" : "groups";
      lines.push(guest ? "Guest Mode · Allowlist only" : open ? "Group · Everyone except blocked" : "Group · Allowlist only");
      if (denied || open) lines.push("Blocking applies to both Group and Guest Mode and removes both grants.");
      if (context) {
        const title = denied ? "☑️ Unblock user" : open ? "🚫 Block user" : hasGrant ? "➖ Revoke access" : "☑️ Allow access";
        add(title, `q${shortcutCodes[action]}:${panel.toString(36)}:${accessStamp(access, panel, entry)}:${context}`);
      }
      add("⚙️ Manage all permissions", `view:${panel}:0`);
    } else if (denied) {
      lines.push("Blocked in the group and Guest Mode.");
      add("☑️ Unblock user", "unblock" + suffix);
    } else {
      lines.push("Profile-wide grants. An open group also admits users without a grant.");
      const groups = !!allowed && allowed.scope !== "guest";
      const guest = !!allowed && allowed.scope !== "groups";
      add((groups ? "🟢" : "⚫️") + " Group", (groups ? guest ? "guest" : "revoke" : guest ? "all" : "groups") + suffix);
      add((guest ? "🟢" : "⚫️") + " Guest Mode", (guest ? groups ? "groups" : "revoke" : groups ? "all" : "guest") + suffix);
      if (allowed) add("➖ Revoke access", "revoke" + suffix);
      add("🚫 Block user", "block" + suffix);
    }
  }
  return { text: lines.join("\n"), markup: { inline_keyboard: rows } };
}

export async function handleAccessPanel(
  data: string,
  deps: Pick<TelegramSettingsMutationDeps, "getProfileAccess" | "allowAccessUser" | "blockAccessUser" |
    "revokeAccessUser" | "unblockAccessUser" | "setAccessGroupEnabled" | "setAccessGuestEnabled" | "assertCurrent">,
  group?: { id: number; title?: string },
) {
  deps.assertCurrent?.();
  if (!deps.getProfileAccess) return;
  const access = deps.getProfileAccess();
  const list = /^settings:access:(root|allowed|blocked|groups)(?::(\d{1,8}))?$/u.exec(data);
  const view = /^settings:access:view:(-?\d+):(\d{1,8})$/u.exec(data);
  const mode = /^settings:access:mode(?::(on|off):([a-z0-9]+))?$/u.exec(data);
  if (!group && mode) {
    const outcome = mode[1] ? await deps.setAccessGuestEnabled?.({
      enabled: mode[1] === "on", expectedRevision: Number.parseInt(mode[2]!, 36),
    }, deps.assertCurrent) : undefined;
    deps.assertCurrent?.();
    const latest = deps.getProfileAccess();
    const enabled = latest.guestEnabled !== false;
    const choice = (on: boolean, text: string) => [{
      text: (on === enabled ? "🟢 " : "⚫️ ") + text,
      callback_data: `settings:access:mode:${on ? "on" : "off"}:${(latest.guestRevision ?? 0).toString(36)}`,
    }];
    return { text: "<b>👤 Guest Mode:</b>\n\nDisabling stops guest requests without removing grants.",
      markup: { inline_keyboard: [[{ text: "⬆️ Back", callback_data: "settings:open:access" }],
        choice(false, "Disabled"), choice(true, "Allowlist only")] },
      feedback: mode[1] && !outcome?.ok ? "Guest settings changed" : undefined };
  }
  const quick = /^settings:access:q([gvarbu]):([a-z0-9]+):(-?[a-z0-9]+):([gv][a-z0-9]+)$/u.exec(data);
  const context = quick?.[4];
  const surface = context ? context.startsWith("g") ? "group" : "guest" : undefined;
  const change = quick ? [data, Object.keys(shortcutCodes).find(key => shortcutCodes[key as keyof typeof shortcutCodes] === quick[1]),
    String(Number.parseInt(quick[2]!, 36)), quick[3], "0"] :
    /^settings:access:(off|list|open|yesl|yeso|back|revoke|unblock|block|groups|guest|all):(-?\d+):(-[a-z0-9]*|[a-z0-9]+):(\d{1,8})$/u.exec(data);
  const id = Number(change?.[2] ?? view?.[1]);
  const page = Number(change?.[4] ?? view?.[2] ?? 0);
  const confirmed = change?.[1] === "yesl" || change?.[1] === "yeso";
  const action = confirmed ? change![1] === "yesl" ? "list" : "open" : change?.[1];
  const groupAction = action === "off" || action === "list" || action === "open" || action === "back";
  if (group && (!groupAction || id !== group.id || id >= 0)) return;
  if (list || data === "settings:open:access")
    return { ...buildAccessSettingsPage(access, list?.[1] as AccessList | "root" | undefined, Number(list?.[2] ?? 0)), feedback: undefined };
  if (!id || !Number.isSafeInteger(id) || (change && groupAction !== (id < 0))) return;
  let feedback: string | undefined;
  if (surface && context !== telegramAccessContext(access, surface))
    return { ...buildAccessSettingsPage(access, id), feedback: "Policy changed. Review access" };
  if (change && action !== "back") {
    const entry = id < 0 ? access.groups?.find(g => g.chatId === id)
      : access.denyUsers?.find(u => u.userId === id) ?? access.allowUsers?.find(u => u.userId === id);
    const revision = entry ? telegramAccessRevision(entry) : null;
    const blocked = access.denyUsers?.some(u => u.userId === id) ?? false;
    const guard = deps.assertCurrent;
    let result;
    const expectedRevision = revision ?? { absentAt: access.userRevision ?? 0 };
    if (accessStamp(access, id, entry) === change[3] && blocked === (action === "unblock")) {
      if (groupAction && action !== "off" && !confirmed && access.groups?.some(g => g.enabled && g.chatId !== id)) {
        const suffix = `:${id}:${change[3]}:${page}`;
        const policy = action === "open" ? "Everyone except blocked" : "Allowlist only";
        return { text: `<b>👥 Switch the active group?</b>\n\nThe previous group will stop receiving replies. Enable <code>${id}</code> with <b>${policy}</b>?`,
          markup: { inline_keyboard: [
            [{ text: "☑️ Switch group", callback_data: "settings:access:" + (action === "open" ? "yeso" : "yesl") + suffix }],
            [{ text: "❌ Cancel", callback_data: "settings:access:back" + suffix }],
          ] }, feedback: undefined };
      }
      if (groupAction) result = await deps.setAccessGroupEnabled?.({
        expectedPolicy: change[3], confirmSwitch: confirmed,
        chatId: id, label: group?.title, enabled: action !== "off", expectedRevision: revision,
        members: action === "off" ? undefined : action === "open" ? "all-except-denied" : "allowlist",
      }, guard);
      else if (action === "block") result = await deps.blockAccessUser?.({ userId: id, expectedRevision }, guard, context);
      else if (action === "unblock" && revision !== null) result = await deps.unblockAccessUser?.(id, guard, revision, context);
      else if (action === "revoke" && revision !== null) result = await deps.revokeAccessUser?.(id, guard, revision, context);
      else if (action === "groups" || action === "guest" || action === "all")
        result = await deps.allowAccessUser?.({ userId: id, scope: action, expectedRevision }, guard, context);
    }
    guard?.();
    feedback = !result?.ok ? "Access changed. Review the refreshed card"
      : result.autoDisabledGroupIds?.length ? "Empty allowlist groups disabled"
      : action === "off" ? "Group disabled" : action === "revoke" ? "User access revoked"
      : action === "unblock" ? "User unblocked" : "Access updated";
  }
  return { ...buildAccessSettingsPage(deps.getProfileAccess(), id, page, group?.title, !!group, surface), feedback };
}

export function buildTelegramSettingsMenuReplyMarkup(
  draftPreviewsEnabled: boolean,
  assistantRenderingModeOrVoiceReplyMode:
    TelegramAssistantRenderingMode | TelegramVoiceReplyMode,
  voiceReplyModeOrTimeInjectionMode: TelegramVoiceReplyMode | TelegramTimeMode,
  timeInjectionModeOrSectionRegistry?:
    TelegramTimeMode | TelegramSectionRegistry,
  sectionRegistryOrVoiceReplyModeConfigured?: TelegramSectionRegistry | boolean,
  voiceReplyModeConfigured = true,
  automaticThreadCleanupEnabled = true,
  activityVerbosity: TelegramActivityVerbosity = "quiet",
  threadDisplayMode?: TelegramThreadDisplayMode,
  threadDisplayCustom = false,
  profileAccess?: TelegramProfileAccessConfig,
): TelegramSettingsMenuReplyMarkup {
  const hasRenderingMode =
    assistantRenderingModeOrVoiceReplyMode === "rich" ||
    assistantRenderingModeOrVoiceReplyMode === "html";
  const assistantRenderingMode: TelegramAssistantRenderingMode =
    hasRenderingMode ? assistantRenderingModeOrVoiceReplyMode : "rich";
  const voiceReplyMode = hasRenderingMode
    ? (voiceReplyModeOrTimeInjectionMode as TelegramVoiceReplyMode)
    : (assistantRenderingModeOrVoiceReplyMode as TelegramVoiceReplyMode);
  const timeInjectionMode = hasRenderingMode
    ? (timeInjectionModeOrSectionRegistry as TelegramTimeMode)
    : (voiceReplyModeOrTimeInjectionMode as TelegramTimeMode);
  const sectionRegistry = hasRenderingMode
    ? (sectionRegistryOrVoiceReplyModeConfigured as
        TelegramSectionRegistry | undefined)
    : (timeInjectionModeOrSectionRegistry as
        TelegramSectionRegistry | undefined);
  const effectiveVoiceReplyModeConfigured = hasRenderingMode
    ? voiceReplyModeConfigured
    : typeof sectionRegistryOrVoiceReplyModeConfigured === "boolean"
      ? sectionRegistryOrVoiceReplyModeConfigured
      : true;
  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [{ text: "⬆️ Main menu", callback_data: "menu:back" }],
  ];
  const settingsButtons: Array<{ text: string; callback_data: string }> = [
    {
      text: `📝 Draft previews: ${draftPreviewsEnabled ? "on" : "off"}`,
      callback_data: "settings:open:draft-previews",
    },
    {
      text: `🧾 Rendering: ${assistantRenderingMode}`,
      callback_data: "settings:open:assistant-rendering",
    },
    {
      text: `👄 Voice reply: ${getTelegramSettingsStateValueLabel(
        getVoiceReplyModeLabel(
          getVoiceReplyModeSetting(
            voiceReplyMode,
            effectiveVoiceReplyModeConfigured,
          ),
        ),
      )}`,
      callback_data: "settings:open:voice-reply",
    },
    {
      text: `🔬 Activity: ${activityVerbosity}`,
      callback_data: "settings:open:activity-verbosity",
    },
    {
      text: `🕒 Time injection: ${getTelegramSettingsStateValueLabel(timeInjectionMode)}`,
      callback_data: "settings:open:time-injection",
    },
  ];
  if (threadDisplayMode)
    settingsButtons.push(
      {
        text: `🧹 Thread cleanup: ${automaticThreadCleanupEnabled ? "on" : "off"}`,
        callback_data: "settings:open:automatic-thread-cleanup",
      },
      {
        text: `🧵 Thread display: ${threadDisplayCustom ? "custom" : threadDisplayMode}`,
        callback_data: "settings:open:thread-display",
      },
    );
  if (profileAccess !== undefined) {
    settingsButtons.push({
      text: `🔐 Access: ${formatAccessSettingsSummary(profileAccess)}`,
      callback_data: "settings:open:access",
    });
  }
  if (sectionRegistry) {
    const extensionRows = getTelegramExtensionSettingsRows(sectionRegistry);
    settingsButtons.push(
      ...extensionRows.map((row) => ({
        text: row.label,
        callback_data: row.callback_data,
      })),
    );
  }
  rows.push(...settingsButtons.map((button) => [button]));
  return { inline_keyboard: rows };
}

async function openTelegramSettingsMenu<TModel extends MenuModel = MenuModel>(
  deps: TelegramSettingsMenuOpenDeps<TModel>,
  sectionRegistry?: TelegramSectionRegistry,
): Promise<void> {
  const state = await deps.getModelMenuState();
  const messageId = await deps.sendSettingsMenu(
    state,
    buildTelegramSettingsMenuText(),
    buildCurrentTelegramSettingsMenuReplyMarkup(deps, sectionRegistry),
  );
  if (messageId === undefined) return;
  state.messageId = messageId;
  state.mode = "settings";
  deps.storeModelMenuState(state);
}

function threadDisplayModeLabel(mode: TelegramThreadDisplayMode): string {
  switch (mode) {
    case "letters":
      return "letters";
    case "names":
      return "names";
    case "directory-title":
      return "directory-title";
    case "directory-snake":
      return "directory-snake";
    default:
      return "letters";
  }
}

export function buildThreadDisplaySettingsReplyMarkup(
  mode: TelegramThreadDisplayMode,
  custom = false,
): TelegramSettingsMenuReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      ...(
        ["letters", "names", "directory-title", "directory-snake"] as const
      ).map((value) => [
        {
          text: `${!custom && mode === value ? "🟢 " : ""}${threadDisplayModeLabel(value)}`,
          callback_data: `settings:set:thread-display:${value}`,
        },
      ]),
    ],
  };
}

export function buildAutomaticThreadCleanupSettingsReplyMarkup(
  enabled: boolean,
  canReviewInactiveThreads = false,
): TelegramSettingsMenuReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      [
        {
          text: enabled ? "🟢 On" : "⚫️ On",
          callback_data: "settings:set:automatic-thread-cleanup:on",
        },
        {
          text: enabled ? "⚫️ Off" : "🟡 Off",
          callback_data: "settings:set:automatic-thread-cleanup:off",
        },
      ],
      ...(canReviewInactiveThreads
        ? [
            [
              {
                text: "🔎 Review inactive tabs",
                callback_data: "settings:review:inactive-threads",
              },
            ],
          ]
        : []),
    ],
  };
}

export function buildDraftPreviewsSettingsReplyMarkup(
  enabled: boolean,
): TelegramSettingsMenuReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      [
        {
          text: enabled ? "🟢 On" : "⚫️ On",
          callback_data: "settings:set:draft-previews:on",
        },
        {
          text: enabled ? "⚫️ Off" : "🟡 Off",
          callback_data: "settings:set:draft-previews:off",
        },
      ],
    ],
  };
}

export function buildAssistantRenderingSettingsReplyMarkup(
  mode: TelegramAssistantRenderingMode,
): TelegramSettingsMenuReplyMarkup {
  const modes: TelegramAssistantRenderingMode[] = ["rich", "html"];
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      ...modes.map((value) => [
        {
          text: `${value === mode ? "🟢 " : ""}${value}`,
          callback_data: `settings:set:assistant-rendering:${value}`,
        },
      ]),
    ],
  };
}

export function buildActivityVerbositySettingsReplyMarkup(
  verbosity: TelegramActivityVerbosity,
): TelegramSettingsMenuReplyMarkup {
  const button = (value: TelegramActivityVerbosity) => ({
    text: `${value === verbosity ? "🟢 " : ""}${value}`,
    callback_data: `settings:set:activity-verbosity:${value}`,
  });
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      [button("quiet")],
      [button("thinking"), button("tools")],
      [button("verbose")],
    ],
  };
}

export function buildTimeInjectionModeSettingsReplyMarkup(
  mode: TelegramTimeMode,
): TelegramSettingsMenuReplyMarkup {
  const modes: TelegramTimeMode[] = ["hidden", "always", "interval"];
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      ...modes.map((value) => [
        {
          text: `${value === mode ? "🟢 " : ""}${value}`,
          callback_data: `settings:set:time-injection:${value}`,
        },
      ]),
    ],
  };
}

export function buildVoiceReplyModeSettingsReplyMarkup(
  mode: TelegramVoiceReplyMode,
  configured = true,
): TelegramSettingsMenuReplyMarkup {
  const activeMode = getVoiceReplyModeSetting(mode, configured);
  const modes: TelegramVoiceReplyMode[] = ["manual", "mirror", "always"];
  return {
    inline_keyboard: [
      [{ text: "⬆️ Back", callback_data: "settings:list" }],
      ...modes.map((value) => [
        {
          text: `${value === activeMode ? "🟢 " : ""}${getVoiceReplyModeLabel(value)}`,
          callback_data: `settings:set:voice-reply:${value}`,
        },
      ]),
    ],
  };
}

type TelegramSettingsMenuValuePorts = Pick<
  TelegramSettingsMenuMessageUpdateDeps,
  | "areDraftPreviewsEnabled"
  | "getAssistantRenderingMode"
  | "getVoiceReplyMode"
  | "getTimeInjectionMode"
  | "isVoiceReplyModeConfigured"
  | "isAutomaticThreadCleanupEnabled"
  | "getActivityVerbosity"
  | "getThreadDisplayMode"
  | "isThreadDisplayCustom"
  | "getProfileAccess"
>;

/** Settings markup from the current setting values; rendering only, no state mutation. */
function buildCurrentTelegramSettingsMenuReplyMarkup(
  deps: TelegramSettingsMenuValuePorts,
  sectionRegistry?: TelegramSectionRegistry,
) {
  return buildTelegramSettingsMenuReplyMarkup(
    deps.areDraftPreviewsEnabled(),
    deps.getAssistantRenderingMode(),
    deps.getVoiceReplyMode(),
    deps.getTimeInjectionMode(),
    sectionRegistry,
    deps.isVoiceReplyModeConfigured(),
    deps.isAutomaticThreadCleanupEnabled(),
    deps.getActivityVerbosity(),
    deps.getThreadDisplayMode?.(),
    deps.isThreadDisplayCustom?.() ?? false,
    deps.getProfileAccess?.(),
  );
}

async function updateTelegramSettingsMenuMessage(
  deps: TelegramSettingsMenuMessageUpdateDeps,
  sectionRegistry?: TelegramSectionRegistry,
): Promise<void> {
  await deps.updateSettingsMessage(
    buildTelegramSettingsMenuText(),
    buildCurrentTelegramSettingsMenuReplyMarkup(deps, sectionRegistry),
  );
}

async function updateAutomaticThreadCleanupSettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const enabled = deps.isAutomaticThreadCleanupEnabled();
  await deps.updateSettingsMessage(
    buildAutomaticThreadCleanupSettingsText(enabled),
    buildAutomaticThreadCleanupSettingsReplyMarkup(
      enabled,
      !!deps.reviewInactiveThreads,
    ),
  );
}

async function updateDraftPreviewsSettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const enabled = deps.areDraftPreviewsEnabled();
  await deps.updateSettingsMessage(
    buildDraftPreviewsSettingsText(enabled),
    buildDraftPreviewsSettingsReplyMarkup(enabled),
  );
}

async function updateAssistantRenderingSettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const mode = deps.getAssistantRenderingMode();
  await deps.updateSettingsMessage(
    buildAssistantRenderingSettingsText(mode),
    buildAssistantRenderingSettingsReplyMarkup(mode),
  );
}

async function updateActivityVerbositySettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const verbosity = deps.getActivityVerbosity();
  await deps.updateSettingsMessage(
    buildActivityVerbositySettingsText(verbosity),
    buildActivityVerbositySettingsReplyMarkup(verbosity),
  );
}

async function updateTimeInjectionModeSettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const mode = deps.getTimeInjectionMode();
  await deps.updateSettingsMessage(
    buildTimeInjectionModeSettingsText(mode),
    buildTimeInjectionModeSettingsReplyMarkup(mode),
  );
}

async function updateVoiceReplyModeSettingsMessage(
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<void> {
  const mode = deps.getVoiceReplyMode();
  const configured = deps.isVoiceReplyModeConfigured();
  await deps.updateSettingsMessage(
    buildVoiceReplyModeSettingsText(mode, configured),
    buildVoiceReplyModeSettingsReplyMarkup(mode, configured),
  );
}

export async function handleTelegramSettingsMenuCallbackAction(
  callbackQueryId: string,
  data: string | undefined,
  deps: TelegramSettingsMenuCallbackDeps,
): Promise<boolean> {
  if (!data?.startsWith("settings:")) return false;
  if (
    data === "settings:open:thread-display" ||
    data.startsWith("settings:set:thread-display:")
  ) {
    if (!deps.getThreadDisplayMode?.() || !deps.setThreadDisplayMode) {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Thread display requires Threaded Mode and a connected instance",
      );
      return true;
    }
    if (data.startsWith("settings:set:thread-display:")) {
      const mode = data.slice("settings:set:thread-display:".length);
      if (
        mode !== "letters" &&
        mode !== "names" &&
        mode !== "directory-snake" &&
        mode !== "directory-title"
      ) {
        await deps.answerCallbackQuery(
          callbackQueryId,
          "Unknown Thread display mode",
        );
        return true;
      }
      try {
        await deps.setThreadDisplayMode(mode);
      } catch {
        await deps.answerCallbackQuery(
          callbackQueryId,
          "Thread display was not fully applied. The preference may be saved; retry after checking the leader",
        );
        return true;
      }
    }
    const mode = deps.getThreadDisplayMode();
    if (!mode) {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Threaded Mode is no longer available",
      );
      return true;
    }
    await deps.updateSettingsMessage(
      buildThreadDisplaySettingsText(
        mode,
        deps.isThreadDisplayCustom?.() ?? false,
      ),
      buildThreadDisplaySettingsReplyMarkup(
        mode,
        deps.isThreadDisplayCustom?.() ?? false,
      ),
    );
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data === "settings:list") {
    await updateTelegramSettingsMenuMessage(deps, deps.sectionRegistry);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data === "settings:open:automatic-thread-cleanup") {
    await updateAutomaticThreadCleanupSettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (
    data === "settings:open:proactive" ||
    data === "settings:set:proactive:on" ||
    data === "settings:set:proactive:off"
  ) {
    await updateTelegramSettingsMenuMessage(deps, deps.sectionRegistry);
    await deps.answerCallbackQuery(
      callbackQueryId,
      "Public assistant output is always delivered while Telegram is connected",
    );
    return true;
  }
  if (
    data === "settings:open:draft-previews" ||
    data === "settings:open:rich-drafts"
  ) {
    await updateDraftPreviewsSettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data === "settings:open:assistant-rendering") {
    await updateAssistantRenderingSettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data === "settings:open:activity-verbosity") {
    await updateActivityVerbositySettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data === "settings:open:voice-reply") {
    await updateVoiceReplyModeSettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (
    data === "settings:open:time-injection" ||
    data === "settings:open:time"
  ) {
    await updateTimeInjectionModeSettingsMessage(deps);
    await deps.answerCallbackQuery(callbackQueryId);
    return true;
  }
  if (data.startsWith("settings:set:voice-reply:")) {
    const mode = data.slice("settings:set:voice-reply:".length);
    if (
      mode === "manual" ||
      mode === "hidden" ||
      mode === "mirror" ||
      mode === "always"
    ) {
      const normalizedMode = mode === "hidden" ? "manual" : mode;
      await deps.setVoiceReplyMode(normalizedMode);
      await updateVoiceReplyModeSettingsMessage(deps);
      await deps.answerCallbackQuery(
        callbackQueryId,
        `Voice reply mode: ${normalizedMode}`,
      );
      return true;
    }
  }
  if (
    data.startsWith("settings:set:time-injection:") ||
    data.startsWith("settings:set:time:")
  ) {
    const mode = data.startsWith("settings:set:time-injection:")
      ? data.slice("settings:set:time-injection:".length)
      : data.slice("settings:set:time:".length);
    const normalizedMode = mode === "off" ? "hidden" : mode;
    if (
      normalizedMode === "hidden" ||
      normalizedMode === "always" ||
      normalizedMode === "interval"
    ) {
      await deps.setTimeInjectionMode(normalizedMode);
      await updateTimeInjectionModeSettingsMessage(deps);
      await deps.answerCallbackQuery(
        callbackQueryId,
        `Time injection: ${normalizedMode}`,
      );
      return true;
    }
  }
  if (
    data === "settings:set:draft-previews:on" ||
    data === "settings:set:draft-previews:off" ||
    data === "settings:set:rich-drafts:on" ||
    data === "settings:set:rich-drafts:off"
  ) {
    const enabled = data.endsWith(":on");
    await deps.setDraftPreviewsEnabled(enabled);
    await updateDraftPreviewsSettingsMessage(deps);
    await deps.answerCallbackQuery(
      callbackQueryId,
      `Draft previews ${enabled ? "enabled" : "disabled"}`,
    );
    return true;
  }
  if (data.startsWith("settings:set:assistant-rendering:")) {
    const mode = data.slice("settings:set:assistant-rendering:".length);
    if (mode === "rich" || mode === "html") {
      await deps.setAssistantRenderingMode(mode);
      await updateAssistantRenderingSettingsMessage(deps);
      await deps.answerCallbackQuery(callbackQueryId, `Rendering: ${mode}`);
      return true;
    }
  }
  if (data.startsWith("settings:set:activity-verbosity:")) {
    const verbosity = data.slice("settings:set:activity-verbosity:".length);
    if (
      verbosity === "quiet" ||
      verbosity === "thinking" ||
      verbosity === "tools" ||
      verbosity === "verbose"
    ) {
      await deps.setActivityVerbosity(verbosity);
      await updateActivityVerbositySettingsMessage(deps);
      await deps.answerCallbackQuery(callbackQueryId, `Activity: ${verbosity}`);
      return true;
    }
  }
  if (data === "settings:review:inactive-threads") {
    if (!deps.reviewInactiveThreads) {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Inactive tab review is unavailable",
      );
      return true;
    }
    try {
      const review = await deps.reviewInactiveThreads();
      await deps.updateSettingsMessage(
        buildInactiveThreadReviewText(review),
        buildInactiveThreadReviewReplyMarkup(
          review.operationId,
          review.count > 0 && !!deps.cleanInactiveThreads,
        ),
      );
      await deps.answerCallbackQuery(
        callbackQueryId,
        review.count === 0 ? "No proven inactive tabs" : "Review prepared. No tabs were deleted",
      );
    } catch {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Could not safely review inactive tabs",
      );
    }
    return true;
  }
  if (data.startsWith("settings:clean:")) {
    const operationId = data.slice("settings:clean:".length);
    if (
      !/^thread-cleanup:[a-f0-9]{32}$/u.test(operationId) ||
      !deps.cleanInactiveThreads
    ) {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Cleanup confirmation is unavailable or stale",
      );
      return true;
    }
    try {
      const result = await deps.cleanInactiveThreads(operationId);
      await deps.answerCallbackQuery(
        callbackQueryId,
        `Deleted: ${result.deleted}. Outcome unknown: ${result.outcomeUnknown}` +
          (result.blocked ? `. Blocked: ${result.blocked}` : "") +
          (result.recovery === "commit-ready"
            ? ". Recovery: safe local commit pending"
            : result.recovery === "deletion-outcome-unknown"
              ? ". Recovery: deletion outcome unknown; no retry"
              : result.recovery === "authority-blocked"
                ? ". Recovery: cleanup authority unavailable"
                : ""),
      );
    } catch {
      await deps.answerCallbackQuery(
        callbackQueryId,
        "Cleanup could not be safely completed",
      );
    }
    return true;
  }
  if (
    data === "settings:open:access" ||
    data.startsWith("settings:access:")
  ) {
    if (!deps.getProfileAccess) {
      await deps.answerCallbackQuery(callbackQueryId, "Access controls unavailable");
      return true;
    }
    const view = await handleAccessPanel(data, deps);
    if (view) await deps.updateSettingsMessage(view.text, view.markup);
    deps.assertCurrent?.();
    await deps.answerCallbackQuery(callbackQueryId, view ? view.feedback : "Access menu expired");
    return true;
  }
  if (
    data === "settings:set:automatic-thread-cleanup:on" ||
    data === "settings:set:automatic-thread-cleanup:off"
  ) {
    const enabled = data.endsWith(":on");
    await deps.setAutomaticThreadCleanupEnabled(enabled);
    await updateAutomaticThreadCleanupSettingsMessage(deps);
    await deps.answerCallbackQuery(
      callbackQueryId,
      `Thread cleanup ${enabled ? "enabled" : "disabled"}`,
    );
    return true;
  }
  await deps.answerCallbackQuery(callbackQueryId);
  return true;
}

export function createTelegramSettingsMenuRuntime<
  TContext,
  TModel extends MenuModel = MenuModel,
>(
  deps: TelegramSettingsMenuRuntimeDeps<TContext, TModel>,
  sectionRegistry?: TelegramSectionRegistry,
): TelegramSettingsMenuRuntime<TContext> {
  // Read per call so later port replacement on deps stays visible.
  const readSettingsState = (): TelegramSettingsStateDeps => ({
    areDraftPreviewsEnabled: deps.areDraftPreviewsEnabled,
    getAssistantRenderingMode: deps.getAssistantRenderingMode,
    getActivityVerbosity: deps.getActivityVerbosity,
    getVoiceReplyMode: deps.getVoiceReplyMode,
    isVoiceReplyModeConfigured: deps.isVoiceReplyModeConfigured,
    getTimeInjectionMode: deps.getTimeInjectionMode,
    isAutomaticThreadCleanupEnabled: deps.isAutomaticThreadCleanupEnabled,
    getThreadDisplayMode: deps.getThreadDisplayMode,
    isThreadDisplayCustom: deps.isThreadDisplayCustom,
    getProfileAccess: deps.getProfileAccess,
  });
  return {
    openSettingsMenu: async (
      chatId,
      _replyToMessageId,
      ctx,
      threadId,
      options,
    ) => {
      const delivery = createTelegramMenuDelivery(
        { chatId, threadId },
        options,
        deps,
      );
      await deps.reloadConfig?.();
      delivery.assertCurrent();
      return openTelegramSettingsMenu(
        {
          getModelMenuState: () =>
            deps.getModelMenuState(chatId, ctx, threadId),
          ...readSettingsState(),
          sendSettingsMenu: (state, text, replyMarkup) =>
            delivery.sendInteractiveMessage(
              state.chatId,
              text,
              "html",
              replyMarkup,
            ),
          storeModelMenuState: delivery.storeModelMenuState,
        },
        sectionRegistry,
      );
    },
    updateSettingsMenuMessage: async (state) => {
      await deps.reloadConfig?.();
      return updateTelegramSettingsMenuMessage(
        {
          ...readSettingsState(),
          updateSettingsMessage: (text, replyMarkup) =>
            deps.editInteractiveMessage(
              state.chatId,
              state.messageId,
              text,
              "html",
              replyMarkup,
            ),
        },
        sectionRegistry,
      );
    },
    handleCallbackQuery: async (query, ctx, assertCurrent) => {
      if (!query.data?.startsWith("settings:")) return false;
      assertCurrent?.();
      await deps.reloadConfig?.();
      assertCurrent?.();
      const messageId = query.message?.message_id;
      const chatId = query.message?.chat?.id;
      let state = deps.getStoredModelMenuState(messageId, chatId);
      if (!state) {
        if (typeof messageId !== "number" || typeof chatId !== "number") {
          await deps.answerCallbackQuery(
            query.id,
            "Interactive message expired",
          );
          return true;
        }
        state = await deps.getModelMenuState(
          chatId,
          ctx,
          query.message?.message_thread_id,
        );
        assertCurrent?.();
        state.messageId = messageId;
        state.mode = "settings";
        deps.storeModelMenuState(state);
      }
      return handleTelegramSettingsMenuCallbackAction(query.id, query.data, {
        ...readSettingsState(),
        setThreadDisplayMode: deps.setThreadDisplayMode,
        setDraftPreviewsEnabled: deps.setDraftPreviewsEnabled,
        setAssistantRenderingMode: deps.setAssistantRenderingMode,
        setActivityVerbosity: deps.setActivityVerbosity,
        setVoiceReplyMode: deps.setVoiceReplyMode,
        setTimeInjectionMode: deps.setTimeInjectionMode,
        setAutomaticThreadCleanupEnabled: deps.setAutomaticThreadCleanupEnabled,
        setAccessGuestEnabled: deps.setAccessGuestEnabled,
        allowAccessUser: deps.allowAccessUser,
        blockAccessUser: deps.blockAccessUser,
        ...(deps.revokeAccessUser
          ? { revokeAccessUser: deps.revokeAccessUser }
          : {}),
        ...(deps.unblockAccessUser
          ? { unblockAccessUser: deps.unblockAccessUser }
          : {}),
        ...(deps.setAccessGroupEnabled
          ? { setAccessGroupEnabled: deps.setAccessGroupEnabled }
          : {}),
        assertCurrent,
        ...(deps.reviewInactiveThreads
          ? { reviewInactiveThreads: deps.reviewInactiveThreads }
          : {}),
        ...(deps.cleanInactiveThreads
          ? { cleanInactiveThreads: deps.cleanInactiveThreads }
          : {}),
        updateSettingsMessage: (text, replyMarkup) =>
          deps.editInteractiveMessage(
            state.chatId,
            state.messageId,
            text,
            "html",
            replyMarkup,
          ),
        answerCallbackQuery: deps.answerCallbackQuery,
        sectionRegistry,
      });
    },
  };
}
