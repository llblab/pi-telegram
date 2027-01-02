/**
 * Telegram command routing helpers
 * Zones: telegram controls, pi agent commands, queue controls
 * Owns Telegram slash-command normalization, bot command metadata, pi-side command registration, and command-initiated session replacement orchestration behind runtime ports
 */

import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual, types } from "node:util";

import type { TelegramActivityPublicationWork } from "./activity.ts";
import {
  TELEGRAM_DEFAULT_PROFILE_NAME,
  type TelegramAccessGroupMembersPolicy,
  type TelegramAccessUserScope,
  type TelegramProfileAccessControls,
} from "./config.ts";
import type * as Delivery from "./delivery.ts";
import type { TelegramInlineKeyboardMarkup } from "./keyboard.ts";
import {
  extractFirstTelegramMessageText,
  formatTelegramUserLabel,
  type TelegramMessageUser,
  isTelegramForwardedMessage,
  isTelegramReroutedMedia,
  stripCrossTabTelegramReplyContext,
  type TelegramMediaMessage,
} from "./media.ts";
import { buildAccessSettingsPage } from "./menu-settings.ts";
import type * as Pi from "./pi.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "./pi.ts";
import { getExtensionContextSessionId, isPiStaleContextError } from "./pi.ts";
import type { TelegramPromptTemplateCommand } from "./prompt-templates.ts";
import {
  createTelegramControlItemBuilder,
  createTelegramControlQueueController,
  createTelegramQueueAdmissionReceipt,
  type PendingTelegramControlItem,
  type TelegramControlQueueController,
  type TelegramControlQueueControllerDeps,
  type TelegramQueueAdmissionReceipt,
} from "./queue.ts";
import { escapeHtml } from "./rendering.ts";
import {
  formatTelegramConnectionFailure,
  type TelegramBridgeStatusLineOptions,
} from "./status.ts";
import {
  TelegramApiAuthorityError,
  type TelegramApiCallOptions,
  type TelegramApiUiAuthorityOptions,
} from "./telegram-api.ts";
import type { TelegramTarget } from "./target.ts";
import type { TelegramSessionReplacementIntent } from "./threads.ts";
import { normalizeTelegramWorkspacePath, type TelegramWorkspacePath } from "./workspace-identity.ts";
import {
  acquireTelegramUpdateRouting,
  carryTelegramUpdateExecutionFence,
  getTelegramUpdateExecutionFence,
  getTelegramUpdateSourceJournalBinding,
  inspectTelegramDeferredSource,
  prepareTelegramDeferredQueueAdmission,
  reportTelegramQueueAdmission,
  type TelegramDeferredQueueAdmissionPreparation,
  type TelegramDeferredSourceCompletionPreparation,
  type TelegramDeferredSourceEvidence,
  type TelegramLiveSourceCompletionReadiness,
  type TelegramQueueAdmissionReceiptLike,
  type TelegramUpdateWorkerRuntimeDeps,
} from "./updates.ts";

export type TelegramHeldCommandName =
  "start" | "help" | "abort" | "stop" | "next" | "continue";

/** Commands-owned no-fold admission over the ordinary recipient queue; source reporting stays separate from removal. */
export interface TelegramHeldTurnAdmission {
  assertCurrent(): void;
  report(receipts: readonly TelegramQueueAdmissionReceiptLike[]): void;
}

export interface TelegramPreparedHeldCommand {
  readonly source: TelegramDeferredSourceEvidence;
  readonly command: ParsedTelegramCommand;
  bindCarrier(value: unknown): boolean;
  execute(): Promise<boolean>;
  /** Source disposal only, independent of detached delivery and ended source-execution/chooser callbacks. */
  inspectCompletion(): TelegramDeferredSourceEvidence | undefined;
}

/** Saved-original admission for a held follower plan: fixed target plus independent source and recipient lifetimes. */
export interface TelegramHeldCommandAdmission {
  target: { chatId: number; threadId: number };
  assertSourceCurrent(): void;
  assertRecipientCurrent(mode?: "semantic"): void;
  /** Same exact recipient proof, waiting only before State entry and before any command effect. */
  assertBeforeExecution?(): void | Promise<void>;
}

/** Recipient-scoped reply sender; the plan never falls back to ordinary follower API delivery. */
export interface TelegramHeldCommandReply {
  sendTextReply(
    chatId: number,
    replyToMessageId: number,
    text: string,
    options: {
      parseMode?: "HTML";
      target: { chatId: number; threadId: number };
      assertAuthority: () => void;
    },
  ): Promise<unknown>;
}

/** Captured recipient effects; a supplied but unavailable effect never falls back to ordinary dispatch. */
export type TelegramHeldCommandEffects<TContext> = Partial<
  TelegramHeldCommandReply &
    Pick<
      TelegramCommandHandlerTargetRuntimeDeps<
        TelegramCommandRuntimeMessage,
        TContext
      >,
      "showStatus"
    > & {
      /** Observe the recipient before detached rendering and after publication; never send or admit input. */
      observeStatusRecipient(isCurrent: () => boolean, observe?: () => void): void | Promise<void>;
    }
>;

export interface ParsedTelegramCommand {
  name: string;
  args: string;
}

/** Exact singleton operator-private text command original eligible for a held follower plan. */
export function isTelegramSelectedHeldOriginal(
  update: unknown,
  target: { chatId: number; threadId: number },
  operator: number | undefined,
  name: string,
): boolean {
  if (
    !update ||
    typeof update !== "object" ||
    Array.isArray(update) ||
    Object.keys(update).some((key) => !["update_id", "message"].includes(key))
  )
    return false;
  const value = Reflect.get(update, "message");
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const text = Reflect.get(value, "text"),
    chat = Reflect.get(value, "chat"),
    from = Reflect.get(value, "from");
  return (
    typeof text === "string" &&
    parseTelegramCommand(text)?.name === name &&
    value.caption === undefined &&
    value.media_group_id === undefined &&
    chat?.type === "private" &&
    from?.is_bot === false &&
    from.id === operator &&
    chat.id === operator &&
    Number.isSafeInteger(value.message_id) &&
    value.message_id > 0 &&
    typeof operator === "number" &&
    Number.isSafeInteger(operator) &&
    operator > 0 &&
    target.chatId === operator &&
    Number.isSafeInteger(target.threadId) &&
    target.threadId > 0
  );
}

export interface TelegramBotCommandDefinition {
  command: string;
  description: string;
}

export interface TelegramPromptTemplateMenuCommand {
  command: string;
  emoji?: string;
  description?: string;
}

const TELEGRAM_EXTENSION_COMMAND_REGISTRY_KEY = "__piTelegramCommandRegistry__";
const TELEGRAM_BOT_COMMAND_NAME_PATTERN = /^[a-z0-9_]{1,32}$/;

export interface TelegramExtensionCommandContext {
  name: string;
  args: string;
  reply: (text: string) => Promise<void>;
  enqueuePrompt: (prompt: string) => Promise<void>;
}

export interface SelectedPreparationInput {
  readonly name: string;
  readonly args: string;
}

export interface SelectedCommandExecution {
  /** Recheck before producer mutations and after awaits; this is a trusted contract, not a sandbox. */
  assertCurrent(): void;
  /** Acceptance of semantic completion only, never a source-removal ACK or delivery/cleanup proof. */
  reportCompleted(): boolean;
  /** Queue detached recipient text without waiting for delivery as semantic completion. */
  reply(text: string): void;
}

export type PreparedSelectedCommand =
  | {
      kind: "command-only";
      execute(ctx: SelectedCommandExecution): void | Promise<void>;
    }
  | { kind: "generated-prompt"; prompt: string };

export interface TelegramExtensionCommandRegistration {
  name: string;
  description?: string;
  order?: number;
  showInMenu?: boolean;
  emoji?: string;
  handler: (ctx: TelegramExtensionCommandContext) => Promise<void> | void;
  /** Trusted side-effect-free plan preparation for single-message leader selection; ordinary dispatch still uses handler. */
  selected?: {
    prepare(
      input: SelectedPreparationInput,
    ):
      | PreparedSelectedCommand
      | undefined
      | Promise<PreparedSelectedCommand | undefined>;
  };
}

interface RegisteredTelegramExtensionCommand {
  name: string;
  description?: string;
  order: number;
  showInMenu: boolean;
  emoji?: string;
  handler: TelegramExtensionCommandRegistration["handler"];
  selected?: Readonly<TelegramExtensionCommandRegistration["selected"]>;
}

interface TelegramExtensionCommandRegistry {
  commands: Map<string, RegisteredTelegramExtensionCommand>;
}

const commandMapGet = Map.prototype.get, commandMapForEach = Map.prototype.forEach;
const commandMapPrototype = Map.prototype, commandIsProxy = types.isProxy;
const commandData = (value: object, key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
const commandExclusionUnavailable = () => new Error("Command exclusion registration is unavailable.");

/** Passive enrollment history only; never grants handler execution or physical-source disposition. */
export interface TelegramExtensionCommandExclusion {
  readonly name: string;
  assertCurrent(): void;
}

function readCommandExclusionRegistry(): Readonly<{ registry: object; map: Map<string, unknown> }> | undefined {
  const registry = commandData(globalThis, TELEGRAM_EXTENSION_COMMAND_REGISTRY_KEY);
  if (!registry || typeof registry !== "object" || commandIsProxy(registry)) return undefined;
  const map = commandData(registry, "commands");
  if (!map || typeof map !== "object" || commandIsProxy(map) || Object.getPrototypeOf(map) !== commandMapPrototype) return undefined;
  const ownGet = Object.getOwnPropertyDescriptor(map, "get");
  if ((ownGet && ownGet.value !== commandMapGet) || commandData(commandMapPrototype, "get") !== commandMapGet) return undefined;
  try { commandMapGet.call(map, ""); } catch { return undefined; }
  return { registry, map: map as Map<string, unknown> };
}

class NativeTelegramCommandRegistration implements RegisteredTelegramExtensionCommand {
  declare name: string;
  declare description?: string;
  declare order: number;
  declare showInMenu: boolean;
  declare emoji?: string;
  declare handler: TelegramExtensionCommandRegistration["handler"];
  declare selected?: Readonly<TelegramExtensionCommandRegistration["selected"]>;
  #origin: { registry: object; map: unknown; name: string; handler: RegisteredTelegramExtensionCommand["handler"]; lost: boolean };
  constructor(registry: TelegramExtensionCommandRegistry, value: RegisteredTelegramExtensionCommand) {
    this.#origin = { registry, map: commandIsProxy(registry) ? undefined : commandData(registry, "commands"), name: value.name, handler: value.handler, lost: false };
    Object.assign(this, value);
    // Keep the pre-existing plain-record prototype, property order, descriptors and handler receiver.
    Object.setPrototypeOf(this, Object.prototype);
  }
  static revoke(value: unknown): void {
    if (value && typeof value === "object" && #origin in value) value.#origin.lost = true;
  }
  static capture(value: unknown, registry: object, map: Map<string, unknown>, name: string): Readonly<TelegramExtensionCommandExclusion> | undefined {
    if (!value || typeof value !== "object" || !(#origin in value)) return undefined;
    const origin = value.#origin;
    if (origin.registry !== registry || origin.map !== map || origin.name !== name) return undefined;
    const assertCurrent = () => {
      try {
        const current = readCommandExclusionRegistry();
        if (origin.lost || !current || current.registry !== registry || current.map !== map ||
          commandMapGet.call(map, origin.name) !== value || commandData(value, "name") !== origin.name ||
          typeof origin.handler !== "function" || commandData(value, "handler") !== origin.handler) throw commandExclusionUnavailable();
      } catch { origin.lost = true; throw commandExclusionUnavailable(); }
    };
    assertCurrent();
    return Object.freeze({ name: origin.name, assertCurrent });
  }
}
const captureNativeCommandExclusion = NativeTelegramCommandRegistration.capture;
const revokeNativeCommandEnrollment = NativeTelegramCommandRegistration.revoke;

/** Canonical parsed name only; foreign/absent entries are non-matches without getter/handler/prepare probes. */
export function captureTelegramExtensionCommandExclusion(name: string): Readonly<TelegramExtensionCommandExclusion> | undefined {
  if (typeof name !== "string" || !isTelegramExtensionCommandName(name)) return undefined;
  const current = readCommandExclusionRegistry();
  if (!current) return undefined;
  return captureNativeCommandExclusion(commandMapGet.call(current.map, name), current.registry, current.map, name);
}

function getOrCreateTelegramCommandRegistry(): TelegramExtensionCommandRegistry {
  const existing = (globalThis as Record<string, unknown>)[
    TELEGRAM_EXTENSION_COMMAND_REGISTRY_KEY
  ];
  if (
    existing &&
    typeof existing === "object" &&
    existing !== null &&
    "commands" in existing &&
    existing.commands instanceof Map
  ) {
    return existing as TelegramExtensionCommandRegistry;
  }
  const registry: TelegramExtensionCommandRegistry = { commands: new Map() };
  (globalThis as Record<string, unknown>)[
    TELEGRAM_EXTENSION_COMMAND_REGISTRY_KEY
  ] = registry;
  return registry;
}

function normalizeTelegramExtensionCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

function isTelegramExtensionCommandName(name: string): boolean {
  return TELEGRAM_BOT_COMMAND_NAME_PATTERN.test(name);
}

function normalizeTelegramExtensionCommandEmoji(
  emoji: string | undefined,
): string | undefined {
  const normalized = emoji?.trim();
  return normalized ? normalized : undefined;
}

export function registerTelegramCommand(
  registration: TelegramExtensionCommandRegistration,
): () => void {
  const name = normalizeTelegramExtensionCommandName(registration.name);
  const showInMenu = registration.showInMenu ?? false;
  const emoji = normalizeTelegramExtensionCommandEmoji(registration.emoji);
  if (!isTelegramExtensionCommandName(name)) {
    throw new Error(`Invalid Telegram command name: ${registration.name}`);
  }
  if (showInMenu && !emoji) {
    throw new Error(`Visible Telegram command requires emoji: ${name}`);
  }
  if (emoji && emoji.length > 8) {
    throw new Error(`Telegram command emoji is too long: ${name}`);
  }
  if (isTelegramReservedCommandName(name)) {
    throw new Error(
      `Telegram command conflicts with built-in command: ${name}`,
    );
  }
  const registry = getOrCreateTelegramCommandRegistry();
  if (registry.commands.has(name)) {
    throw new Error(`Telegram command is already registered: ${name}`);
  }
  const command: RegisteredTelegramExtensionCommand = new NativeTelegramCommandRegistration(registry, {
    name,
    description: registration.description,
    order: registration.order ?? 0,
    showInMenu,
    emoji,
    handler: registration.handler,
    selected: registration.selected
      ? Object.freeze({ prepare: registration.selected.prepare })
      : undefined,
  });
  registry.commands.set(name, command);
  return () => {
    revokeNativeCommandEnrollment(command);
    if (registry.commands.get(name) === command) registry.commands.delete(name);
  };
}

function getTelegramExtensionCommands(): RegisteredTelegramExtensionCommand[] {
  return Array.from(
    getOrCreateTelegramCommandRegistry().commands.values(),
  ).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export function findTelegramExtensionCommand(
  name: string | undefined,
): RegisteredTelegramExtensionCommand | undefined {
  if (!name) return undefined;
  return getOrCreateTelegramCommandRegistry().commands.get(
    normalizeTelegramExtensionCommandName(name),
  );
}

/** Preparation only: no execution, admission, source freeze or binding effects. Routing owns those later. */
export async function prepareTelegramSelectedExtensionCommand(
  command: ParsedTelegramCommand,
  authority: { assertSourceCurrent(): void; assertRecipientCurrent(): void },
): Promise<
  | {
      plan: Readonly<PreparedSelectedCommand>;
      assertRegistrationCurrent(): void;
    }
  | undefined
> {
  const registration = findTelegramExtensionCommand(command.name),
    selected = registration?.selected;
  const prepare = selected?.prepare;
  if (!registration || !selected || typeof prepare !== "function")
    return undefined;
  const input = Object.freeze({ name: registration.name, args: command.args });
  const { assertSourceCurrent, assertRecipientCurrent } = authority;
  const assertRegistrationCurrent = () => {
    if (
      findTelegramExtensionCommand(input.name) !== registration ||
      registration.selected !== selected ||
      selected.prepare !== prepare
    )
      throw new Error("Selected extension command registration changed.");
  };
  const assertCurrent = () => {
    assertSourceCurrent();
    assertRecipientCurrent();
    assertRegistrationCurrent();
  };
  try {
    assertCurrent();
    const prepared = await prepare(input);
    assertCurrent();
    if (!prepared || typeof prepared !== "object" || Array.isArray(prepared))
      return undefined;
    const keys = Reflect.ownKeys(prepared),
      kind = prepared.kind;
    let plan: PreparedSelectedCommand;
    if (
      kind === "command-only" &&
      keys.length === 2 &&
      keys.includes("kind") &&
      keys.includes("execute")
    ) {
      const execute = prepared.execute;
      if (typeof execute !== "function") return undefined;
      plan = { kind, execute };
    } else if (
      kind === "generated-prompt" &&
      keys.length === 2 &&
      keys.includes("kind") &&
      keys.includes("prompt")
    ) {
      const prompt = prepared.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) return undefined;
      plan = { kind, prompt };
    } else return undefined;
    // Producer accessors can invalidate authority while the plan is being copied.
    assertCurrent();
    return Object.freeze({
      plan: Object.freeze(plan),
      assertRegistrationCurrent,
    });
  } catch {
    return undefined;
  }
}

export function clearTelegramExtensionCommands(): void {
  const commands = getOrCreateTelegramCommandRegistry().commands;
  // Native iteration adds no structural-map method/getter probes before the legacy clear operation.
  try { commandMapForEach.call(commands, revokeNativeCommandEnrollment); } catch {}
  commands.clear();
}

export const TELEGRAM_COMMAND_EMOJI = {
  start: "🟢",
  model: "🤖",
  thinking: "🧠",
  compact: "🗜",
  queue: "🔢",
  thread: "🧵",
  next: "⏩",
  continue: "▶️",
  abort: "⏹️",
  stop: "🟥",
  name: "🏷️",
  new: "🆕",
  reload: "🔃",
  leader: "👑",
  quit: "🚪",
  allow: "✅",
  revoke: "➖",
  block: "🚫",
  unblock: "☑️",
  group: "👥",
  access: "🔐",
} as const;

export type TelegramCommandEmojiName = keyof typeof TELEGRAM_COMMAND_EMOJI;

function getTelegramCommandEmoji(command: TelegramCommandEmojiName): string {
  return TELEGRAM_COMMAND_EMOJI[command];
}

export function formatTelegramCommandEmojiPrefix(
  command: TelegramCommandEmojiName,
): string {
  return `${getTelegramCommandEmoji(command)} `;
}

export function formatTelegramPiCommandHtml(command: string): string {
  return `<code>${escapeHtml(command)}</code>`;
}

export function formatTelegramInformationHeading(
  emoji: string,
  text: string,
): string {
  return `<b>${escapeHtml(emoji)} ${escapeHtml(text)}</b>`;
}

export function formatTelegramInvalidInstanceName(
  validationError: string,
): string {
  const details = validationError.replace(
    /^Invalid Telegram (?:instance name|Thread display name):\s*/,
    "",
  );
  const items = details
    .split(/;\s+|(?<=\.)\s+(?=[A-Z])/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (/[.!?]$/.test(item) ? item : `${item}.`))
    .map((item) => item[0]!.toUpperCase() + item.slice(1));
  return [
    "<b>⚠️ Invalid Thread Display Name:</b>\n",
    ...items.map((item) => `<code>-</code> ${escapeHtml(item)}`),
  ].join("\n");
}

export function formatTelegramThreadDisplayNameSavedHeading(
  name: string,
): string {
  return `<b>✅ Thread display name saved as <i>${escapeHtml(name)}</i>.</b>`;
}

export function formatTelegramAutomaticThreadDisplayNameRestoredHeading(
  name: string,
): string {
  return `<b>✅ Automatic Thread display name restored as <i>${escapeHtml(name)}</i>.</b>`;
}

const TELEGRAM_COMPACTION_STARTED_TEXT = formatTelegramInformationHeading(
  getTelegramCommandEmoji("compact"),
  "Compaction started.",
);
const TELEGRAM_COMPACTION_COMPLETED_TEXT = formatTelegramInformationHeading(
  "✅",
  "Compaction completed.",
);
export const TELEGRAM_COMPACTION_STARTED_MARKDOWN = `**${formatTelegramCommandEmojiPrefix("compact")}Compaction started.**`;
export const TELEGRAM_COMPACTION_COMPLETED_MARKDOWN =
  "**✅ Compaction completed.**";

// Keep reserved-name order independent of the curated native menu order. A command without
// a description is reserved but unlisted (the help alias).
function builtin<const N extends string>(name: N, description = "", menuOrder = 0) {
  return { name, description, menuOrder };
}
const BUILTIN_COMMANDS = [
  builtin("stop", "Abort Pi & Clear queue", 7),
  builtin("name", "Name this Thread"),
  builtin("new", "Start a new session", 3),
  builtin("leader", "Make this Pi the Telegram leader"),
  builtin("reload", "Reload Pi extensions and resources"),
  builtin("quit", "Quit this Pi instance"),
  builtin("abort", "Abort Pi", 6),
  builtin("next", "Force next turn", 5),
  builtin("continue", "Queue continue prompt", 4),
  builtin("queue", "Show queue"),
  builtin("compact", "Compact current session", 2),
  builtin("model", "Choose model"),
  builtin("thinking", "Set thinking level"),
  builtin("settings", "Open settings"),
  builtin("group", "Manage group access"),
  builtin("access", "Manage user access"),
  // Existing scripts and numeric-ID workflows remain valid but aren't menu actions.
  builtin("allow"), builtin("revoke"), builtin("block"), builtin("unblock"),
  builtin("help"),
  builtin("start", "Open menu / Pair bridge", 1),
];

// Retired names still block companions and templates but never create executable actions.
export const RETIRED_STATUS_COMMAND = "status";
type BuiltinCommandName = (typeof BUILTIN_COMMANDS)[number]["name"];
export type TelegramReservedCommandName = BuiltinCommandName | typeof RETIRED_STATUS_COMMAND;
export const TELEGRAM_RESERVED_COMMAND_NAMES: readonly TelegramReservedCommandName[] = [
  ...BUILTIN_COMMANDS.map(({ name }) => name), RETIRED_STATUS_COMMAND,
];
const listedBuiltins = BUILTIN_COMMANDS.flatMap(({ name, description, menuOrder }) => {
  if (!description || name === "help") return [];
  const emoji = name === "settings" ? "⚙️" : TELEGRAM_COMMAND_EMOJI[name];
  return [{ name, emoji, description, menuOrder }];
});
export const TELEGRAM_BOT_COMMANDS: readonly TelegramBotCommandDefinition[] = listedBuiltins
  .filter(row => row.menuOrder > 0)
  .sort((a, b) => a.menuOrder - b.menuOrder)
  .map(({ name, emoji, description }) => ({ command: name, description: `${emoji} ${description}` }));

function getVisibleTelegramExtensionBotCommands(): TelegramBotCommandDefinition[] {
  return getTelegramExtensionCommands()
    .filter((command) => command.showInMenu && command.description)
    .map((command) => ({
      command: command.name,
      description: `${command.emoji} ${command.description ?? command.name}`,
    }));
}

/** Shared menu membership/order for native registration and slash discovery. */
function getTelegramBotMenuCommands(): readonly TelegramBotCommandDefinition[] {
  const extensionCommands = getVisibleTelegramExtensionBotCommands();
  return extensionCommands.length === 0
    ? TELEGRAM_BOT_COMMANDS
    : [...TELEGRAM_BOT_COMMANDS, ...extensionCommands];
}

export function getTelegramReservedCommandNames(): string[] {
  return [
    ...TELEGRAM_RESERVED_COMMAND_NAMES,
    ...getTelegramExtensionCommands().map((command) => command.name),
  ];
}

export interface TelegramBotCommandRegistrationDeps {
  setMyCommands: (
    commands: readonly TelegramBotCommandDefinition[],
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<unknown>;
}

export async function registerTelegramBotCommands(
  deps: TelegramBotCommandRegistrationDeps,
  options?: Pick<TelegramApiCallOptions, "assertAuthority">,
): Promise<void> {
  const assertAuthority = options?.assertAuthority,
    send = deps.setMyCommands;
  const capturedOptions = assertAuthority ? { assertAuthority } : undefined;
  const setMyCommands = async (
    commands: readonly TelegramBotCommandDefinition[],
  ) => {
    assertAuthority?.();
    await send(commands, capturedOptions);
    assertAuthority?.();
  };
  assertAuthority?.();
  await setMyCommands(getTelegramBotMenuCommands());
}

export function createTelegramBotCommandRegistrar(
  deps: TelegramBotCommandRegistrationDeps,
): (
  options?: Pick<TelegramApiCallOptions, "assertAuthority">,
) => Promise<void> {
  // Only an identical local lifetime may share an in-flight sync; unguarded calls remain separate.
  const pending = new Map<
    TelegramApiCallOptions["assertAuthority"],
    Promise<void>
  >();
  return (options) => {
    const assertAuthority = options?.assertAuthority;
    try {
      assertAuthority?.();
    } catch (error) {
      return Promise.reject(error);
    }
    const joined = pending.get(assertAuthority);
    if (joined) return joined;
    let request: Promise<void>;
    request = registerTelegramBotCommands(
      deps,
      assertAuthority ? { assertAuthority } : undefined,
    ).finally(() => {
      if (pending.get(assertAuthority) === request)
        pending.delete(assertAuthority);
    });
    pending.set(assertAuthority, request);
    return request;
  };
}

export interface TelegramBridgeCommandStartPollingOptions {
  force?: boolean;
  forceFreshLeaderThread?: boolean;
  /** Original command admission, not connected membership authority. */
  assertAuthority?: () => void;
}

export interface TelegramBridgeCommandStartPollingResult {
  ok: boolean;
  message?: string;
  canTakeover?: boolean;
  owner?: string;
}

export interface TelegramBridgeCommandRegistrationDeps {
  isStorageReady?: () => boolean;
  /** Current session on the requested profile (undefined means default). */
  isConnected?: (ctx: ExtensionCommandContext, profileName?: string) => boolean;
  requestLeadership?: (ctx: ExtensionCommandContext, isCurrent: () => boolean) => Promise<string>;
  handleInternalAction?: TelegramSessionActionRuntime["handleInternalAction"];
  promptForConfig: (
    ctx: ExtensionCommandContext,
    profileName?: string,
  ) => Promise<void>;
  getStatusLines: (options?: TelegramBridgeStatusLineOptions) => string[];
  reloadConfig: () => Promise<void>;
  hasBotToken: () => boolean;
  getBotTokenDiagnostic?: () => string | undefined;
  startPolling: (
    ctx: ExtensionCommandContext,
    options?: TelegramBridgeCommandStartPollingOptions,
  ) =>
    | void
    | Promise<void | TelegramBridgeCommandStartPollingResult>
    | TelegramBridgeCommandStartPollingResult;
  stopPolling: () => Promise<void | string>;
  recordConnectionEvent?: (error: unknown, phase: string) => void;
  getDisconnectThreadName?: () => string | undefined;
  queueAgentConnectionContext?: (connected: boolean) => void;
  updateStatus: (ctx: ExtensionCommandContext) => void;
  isContextCurrent?: (ctx: ExtensionCommandContext) => boolean;
  getSessionGeneration?: () => number;
  connectionIntent?: {
    begin(cwd: string, profileName?: string): string;
    finish(id: string): void;
    isActive(id: string): boolean;
    cancel(): void;
  };
  getProfileNames?: () => string[];
  getActiveProfileName?: () => string | undefined;
  activateDefaultProfileConfig?: (
    ctx: ExtensionCommandContext,
    isCurrent: () => boolean,
  ) => Promise<void | { profileNames: string[]; diagnostic?: string }>;

  activateProfileConfig?: (
    ctx: ExtensionCommandContext,
    profileName: string,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  /** Optional `--name` support: applies a manual Thread display name once this instance owns a Thread. */
  connectThreadName?: Pick<
    TelegramConnectThreadNameRuntime<ExtensionCommandContext>,
    "validate" | "request" | "cancel"
  >;
}

const TELEGRAM_CONNECT_NAME_FLAG = "--name";
export const TELEGRAM_CONNECT_NAME_USAGE =
  "Usage: /telegram-connect [profile] --name <Thread name>";

export interface TelegramConnectArguments {
  /** Arguments preceding `--name`; the optional profile word lives here. */
  profileArgs: string;
  leader?: true;
  /** Present only when `--name` was supplied; may be empty when its value is missing. */
  threadName?: string;
}

/**
 * `--name` consumes the remainder of the line so multi-word names need no quoting;
 * one matching pair of surrounding quotes is stripped. The profile word must precede it.
 */
export function parseTelegramConnectArguments(
  args: string,
): TelegramConnectArguments {
  const match = /(?:^|\s)--name(?=\s|=|$)/i.exec(args);
  const prefix = match ? args.slice(0, match.index) : args;
  const leader = /^(?:(?!-)\S+\s+)?--leader$/i.test(prefix.trim());
  const parsed: TelegramConnectArguments = leader
    ? { profileArgs: prefix.trim().replace(/--leader$/i, "").trim(), leader: true }
    : { profileArgs: prefix };
  if (!match) return parsed;
  let rest = args.slice(match.index + match[0].length);
  if (rest.startsWith("=")) rest = rest.slice(1);
  let threadName = rest.trim();
  const quoted = /^(["'])([\s\S]*)\1$/.exec(threadName);
  if (quoted) threadName = (quoted[2] ?? "").trim();
  return { ...parsed, threadName };
}

const TELEGRAM_CONNECT_THREAD_NAME_TIMEOUT_MS = 30_000;

export interface TelegramConnectThreadNameRuntimeDeps<TContext> {
  /** Current local Workspace Thread target: registered follower target, otherwise leader target. */
  getLocalTarget: () => { chatId: number; threadId?: number } | undefined;
  /** True when the bot is known to run without private-chat Threaded Mode. */
  isThreadModeDisabled?: () => boolean;
  rename: TelegramThreadDisplayNameRenamePort;
  validate: (threadName: string) => string | undefined;
  /** Captures the connected session and profile; replacement must revoke the attempt. */
  captureConnection: (ctx: TContext) => () => boolean;
  notify: (
    ctx: TContext,
    message: string,
    level: "info" | "warning" | "error",
  ) => void;
  recordRuntimeEvent?: (category: string, error: unknown) => void;
  timeoutMs?: number;
}

export interface TelegramConnectThreadNameRuntime<TContext> {
  validate(threadName: string): string | undefined;
  /** Replaces any earlier pending name; applied once a local Thread target exists. */
  request(ctx: TContext, threadName: string): void;
  cancel(): void;
  /** Wire to leader-target and follower-registration change signals. */
  onTargetChanged(): void;
}

/**
 * Pending `/telegram-connect --name` intent. It reuses the ordinary manual-rename port
 * (the same path as Telegram `/name`), so leader/follower authority, admission and
 * persistence stay with their existing owners. It is session-fenced and bounded.
 */
export function createTelegramConnectThreadNameRuntime<TContext>(
  deps: TelegramConnectThreadNameRuntimeDeps<TContext>,
): TelegramConnectThreadNameRuntime<TContext> {
  interface Attempt {
    ctx: TContext;
    threadName: string;
    isConnectionCurrent: () => boolean;
    timer?: ReturnType<typeof setTimeout>;
    target?: { chatId: number; threadId: number };
    lost?: true;
  }
  let active: Attempt | undefined;
  const clear = (): void => {
    if (active?.timer) clearTimeout(active.timer);
    active = undefined;
  };
  const isCurrent = (entry: Attempt): boolean => {
    if (active !== entry || entry.lost) return false;
    try {
      const target = entry.target && deps.getLocalTarget();
      if (
        entry.isConnectionCurrent() &&
        active === entry &&
        (!entry.target || (target?.chatId === entry.target.chatId && target.threadId === entry.target.threadId))
      ) return true;
    } catch {
      // A replaced Pi session can make its old context unreadable.
    }
    entry.lost = true;
    return false;
  };
  const report = (
    entry: Attempt,
    message: string,
    level: "info" | "warning" | "error",
  ): void => {
    if (!isCurrent(entry)) return;
    try {
      deps.notify(entry.ctx, message, level);
    } catch {
      // A replaced Pi context may throw from UI getters; the rename outcome stays in diagnostics.
    }
  };
  const finish = (entry: Attempt): void => { if (active === entry) clear(); };
  const tryApply = async (): Promise<void> => {
    const entry = active;
    if (!entry || entry.target) return;
    if (!isCurrent(entry)) { finish(entry); return; }
    let target: ReturnType<typeof deps.getLocalTarget>;
    try {
      target = deps.getLocalTarget();
    } catch (error) {
      if (isCurrent(entry)) deps.recordRuntimeEvent?.("connect-thread-name", error);
      finish(entry);
      return;
    }
    if (typeof target?.threadId !== "number") return;
    entry.target = { chatId: target.chatId, threadId: target.threadId };
    clearTimeout(entry.timer);
    entry.timer = undefined;
    const assertAuthority = () => {
      if (!isCurrent(entry)) throw new Error("Telegram Thread name attempt was cancelled or superseded.");
    };
    try {
      assertAuthority();
      const result = await deps.rename(entry.target, entry.threadName, { source: "connect", assertAuthority });
      if (result.ok)
        report(entry, `Telegram Thread named "${result.threadName ?? entry.threadName}".`, "info");
      else
        report(entry, `Telegram Thread name was not applied: ${result.message ?? "rename failed."}`, "warning");
    } catch (error) {
      if (!isCurrent(entry)) return;
      deps.recordRuntimeEvent?.("connect-thread-name", error);
      report(entry, `Telegram Thread name was not applied: ${error instanceof Error ? error.message : String(error)}`, "warning");
    } finally {
      finish(entry);
    }
  };
  const schedule = (): void => {
    // Target signals fire inside leader/follower state mutation; defer starting the effect.
    const entry = active;
    if (entry?.target) { isCurrent(entry); return; }
    if (entry) void Promise.resolve().then(tryApply);
  };
  return {
    validate: deps.validate,
    request(ctx, threadName) {
      clear();
      const entry: Attempt = { ctx, threadName, isConnectionCurrent: deps.captureConnection(ctx) };
      active = entry;
      entry.timer = setTimeout(() => {
        report(entry, "Telegram Thread name was not applied: no Workspace Thread became available. Use /name in the Telegram Thread instead.", "warning");
        finish(entry);
      }, deps.timeoutMs ?? TELEGRAM_CONNECT_THREAD_NAME_TIMEOUT_MS);
      entry.timer.unref?.();
      if (
        deps.isThreadModeDisabled?.() &&
        typeof deps.getLocalTarget()?.threadId !== "number"
      ) {
        report(entry, "Telegram Thread name was not applied: Threaded Mode is off, so this connection has no Thread to name.", "warning");
        finish(entry);
        return;
      }
      schedule();
    },
    cancel: clear,
    onTargetChanged: schedule,
  };
}

/** Bound adapters must carry the optional recipient guard through their own effect/publication awaits. */
export type TelegramThreadDisplayNameRenamePort = (
  target: { chatId: number; threadId?: number },
  threadName: string,
  options?: Pick<TelegramApiCallOptions, "assertAuthority"> & { source?: "connect" },
) => Promise<{ ok: boolean; threadName?: string; message?: string }>;

/** Reset adapters must preserve the same optional recipient lifetime as manual rename adapters. */
export type TelegramThreadDisplayNameResetPort = (
  target: { chatId: number; threadId?: number },
  options?: Pick<TelegramApiCallOptions, "assertAuthority">,
) => Promise<{
  ok: boolean;
  threadName?: string;
  message?: string;
}>;

export function createTelegramThreadDisplayNameResetBinding(): {
  bind: (reset: TelegramThreadDisplayNameResetPort) => void;
  reset: TelegramThreadDisplayNameResetPort;
} {
  let current: TelegramThreadDisplayNameResetPort | undefined,
    generation = 0;
  return {
    bind(reset) {
      current = reset;
      generation++;
    },
    async reset(target, options) {
      const reset = current,
        assertAuthority = options?.assertAuthority,
        capturedGeneration = generation;
      const capturedTarget = {
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
      };
      if (!reset)
        return {
          ok: false,
          message: "Thread display name reset is unavailable.",
        };
      const assertCurrent = () => {
        assertAuthority?.();
        if (assertAuthority && generation !== capturedGeneration)
          throw new Error("Thread display name reset binding changed.");
      };
      assertCurrent();
      const result = assertAuthority
        ? await reset(capturedTarget, { assertAuthority: assertCurrent })
        : await reset(capturedTarget);
      assertCurrent();
      return result;
    },
  };
}

export function createTelegramThreadDisplayNameRenameBinding(): {
  bind: (rename: TelegramThreadDisplayNameRenamePort) => void;
  rename: TelegramThreadDisplayNameRenamePort;
} {
  let current: TelegramThreadDisplayNameRenamePort | undefined,
    generation = 0;
  return {
    bind(rename) {
      current = rename;
      generation++;
    },
    async rename(target, threadName, options) {
      const rename = current,
        assertAuthority = options?.assertAuthority,
        source = options?.source,
        capturedGeneration = generation;
      const capturedTarget = {
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
      };
      if (!rename) {
        return {
          ok: false,
          message: "Thread display naming is unavailable.",
        };
      }
      const assertCurrent = () => {
        assertAuthority?.();
        if (assertAuthority && generation !== capturedGeneration)
          throw new Error("Thread display naming binding changed.");
      };
      assertCurrent();
      const result = assertAuthority
        ? await rename(capturedTarget, threadName, {
            assertAuthority: assertCurrent,
            ...(source ? { source } : {}),
          })
        : await rename(capturedTarget, threadName);
      assertCurrent();
      return result;
    },
  };
}

function parseTelegramProfileArg(args: string): string | undefined {
  const word = args.trim().split(/\s+/)[0];
  if (!word || word.length === 0) return undefined;
  if (word.startsWith("-") || /^as=/i.test(word)) return undefined;
  return word === TELEGRAM_DEFAULT_PROFILE_NAME ? undefined : word;
}

export interface TelegramProfileCompletionItem {
  value: string;
  label: string;
  description?: string;
}

export function getTelegramProfileCompletions(
  deps: Pick<
    TelegramBridgeCommandRegistrationDeps,
    "getProfileNames" | "getActiveProfileName"
  >,
  argumentPrefix: string,
): TelegramProfileCompletionItem[] | null {
  // The profile argument is a single word: never complete after it is finished.
  if (/\s/.test(argumentPrefix)) return null;
  const names = deps.getProfileNames?.() ?? [];
  if (names.length === 0) return null;
  const prefix = argumentPrefix.toLowerCase();
  const activeProfileName = deps.getActiveProfileName
    ? (deps.getActiveProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME)
    : undefined;
  const items = names
    .filter((name) => name.toLowerCase().startsWith(prefix))
    .map(
      (name): TelegramProfileCompletionItem =>
        name === activeProfileName
          ? { value: name, label: name, description: "active profile" }
          : { value: name, label: name },
    );
  return items.length > 0 ? items : null;
}

function notifyUnavailableDefaultProfile(ctx: ExtensionCommandContext, profileNames: string[]): void {
  ctx.ui.notify(
    `No usable default Telegram profile. Configured profiles: ${profileNames.join(", ")}. Use /telegram-connect <profileName> or /telegram-setup to configure the default profile.`,
    "info",
  );
}

function formatTelegramTakeoverTitle(ctx: ExtensionCommandContext): string {
  return ctx.ui.theme.fg("accent", "pi-telegram");
}

function formatTelegramTakeoverPrompt(
  ctx: ExtensionCommandContext,
  owner?: string,
): string {
  const theme = ctx.ui.theme;
  const action = theme.fg("warning", "move singleton lock here?");
  const from = theme.fg("muted", "from:");
  const to = theme.fg("muted", "to:");
  const source = owner ?? "another Pi instance";
  return `${action}\n\n${from} ${source}\n${to} ${ctx.cwd}`;
}

export function registerTelegramBridgeCommands(
  pi: ExtensionAPI,
  deps: TelegramBridgeCommandRegistrationDeps,
): void {
  const handleInternalAction = deps.handleInternalAction;
  const storageReady = (ctx: ExtensionCommandContext) => {
    if (deps.isStorageReady?.() !== false) return true;
    ctx.ui.notify("Telegram storage is not ready. Check session startup diagnostics.", "error");
    return false;
  };
  let connectAttempt = 0;
  pi.registerCommand("telegram-setup", {
    description: "<profile> — Configure Telegram bot token",
    getArgumentCompletions: (argumentPrefix) =>
      getTelegramProfileCompletions(deps, argumentPrefix),
    handler: async (args, ctx) => {
      if (!storageReady(ctx)) return;
      await deps.promptForConfig(ctx, parseTelegramProfileArg(args));
    },
  });
  pi.registerCommand("telegram-status", {
    description: "Show Telegram bridge status [full]",
    getArgumentCompletions: prefix => "full".startsWith(prefix.trimStart()) ? [{ value: "full", label: "full" }] : null,
    handler: async (args, ctx) => {
      if (!storageReady(ctx)) return;
      const detail = args.trim();
      if (detail && !/^(?:full|(?:--)?(?:debug|verbose))$/i.test(detail))
        throw new Error("Usage: /telegram-status [full]");
      const text = deps.getStatusLines({ verbose: !!detail }).join("\n");
      ctx.ui.notify(ctx.mode === "tui" && ctx.hasUI ? ctx.ui.theme.fg("dim", text) : text, "info");
    },
  });
  pi.registerCommand(TELEGRAM_CONNECT_COMMAND_NAME, {
    description: "[profile] [--leader] [--name <Thread name>] — Start Telegram bridge",
    getArgumentCompletions: (argumentPrefix) =>
      getTelegramProfileCompletions(deps, argumentPrefix),
    handler: async (args, ctx) => {
      if (!storageReady(ctx)) return;
      const words = args.trim().split(/\s+/);
      // Service dispatch never inherits profile activation or explicit-connect recovery authority.
      if (words.some(word =>
        word.toLowerCase().startsWith(TELEGRAM_INTERNAL_COMMAND_FLAG),
      )) {
        if (words[0] !== TELEGRAM_INTERNAL_COMMAND_FLAG || !handleInternalAction) {
          ctx.ui.notify(TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE, "warning");
          return;
        }
        await handleInternalAction(words.slice(1).join(" "), ctx);
        return;
      }
      const sessionGeneration = deps.getSessionGeneration?.();
      let sessionId: string | undefined;
      try {
        if (deps.isContextCurrent?.(ctx) === false) return;
        sessionId = getExtensionContextSessionId(ctx);
      } catch { return; }
      let intentId: string | undefined;
      let attempt = connectAttempt;
      // Pi context getters throw after replacement; check plain intent/generation first.
      const isCurrent = () =>
        attempt === connectAttempt &&
        (!intentId || deps.connectionIntent?.isActive(intentId) !== false) &&
        (sessionGeneration === undefined ||
          deps.getSessionGeneration?.() === sessionGeneration) &&
        deps.isContextCurrent?.(ctx) !== false &&
        getExtensionContextSessionId(ctx) === sessionId;
      if (!isCurrent()) return;
      const connectArgs = parseTelegramConnectArguments(args);
      if (
        connectArgs.profileArgs
          .trim()
          .split(/\s+/)
          .some((word) => /^as=/i.test(word))
      ) {
        ctx.ui.notify(
          `Use ${TELEGRAM_CONNECT_NAME_FLAG} <Thread name> to name the Telegram Thread.`,
          "warning",
        );
        deps.updateStatus(ctx);
        return;
      }
      if (connectArgs.profileArgs.trim().split(/\s+/).some(word => /^--leader(?:=|$)/i.test(word))) {
        ctx.ui.notify("Usage: /telegram-connect [profile] --leader [--name <Thread name>]", "warning");
        return;
      }
      const leadership = connectArgs.leader ? deps.requestLeadership : undefined;
      if (connectArgs.leader && (!leadership || !deps.isConnected)) {
        ctx.ui.notify("Telegram leadership transfer is unavailable.", "warning");
        return;
      }
      const connectThreadName = connectArgs.threadName;
      if (connectThreadName !== undefined) {
        if (!deps.connectThreadName) {
          ctx.ui.notify(
            "Thread naming from /telegram-connect is unavailable. Use /name in the Telegram Thread.",
            "warning",
          );
          deps.updateStatus(ctx);
          return;
        }
        const validationError = connectThreadName
          ? deps.connectThreadName.validate(connectThreadName)
          : TELEGRAM_CONNECT_NAME_USAGE;
        if (validationError) {
          ctx.ui.notify(validationError, "error");
          deps.updateStatus(ctx);
          return;
        }
      }
      attempt = ++connectAttempt;
      deps.connectThreadName?.cancel();
      let profileName = parseTelegramProfileArg(connectArgs.profileArgs);
      const requestLeadership = async () => {
        if (!leadership || !isCurrent()) return;
        try {
          const status = await leadership(ctx, isCurrent);
          if (isCurrent()) ctx.ui.notify(status, "info");
        } catch (error) {
          if (!isCurrent()) return;
          deps.recordConnectionEvent?.(error, "leadership");
          ctx.ui.notify("Telegram leadership transfer could not be confirmed. Check /telegram-status.", "warning");
        }
      };
      try {
        if (leadership && deps.isConnected?.(ctx, profileName)) {
          if (connectThreadName) deps.connectThreadName?.request(ctx, connectThreadName);
          await requestLeadership();
          if (isCurrent()) deps.updateStatus(ctx);
          return;
        }
        intentId = deps.connectionIntent?.begin(ctx.cwd, profileName);
        if (!profileName) {
          const selection = deps.activateDefaultProfileConfig
            ? await deps.activateDefaultProfileConfig(ctx, isCurrent)
            : await deps.reloadConfig();
          if (!isCurrent()) return;
          if (selection) {
            if (selection.diagnostic) ctx.ui.notify(selection.diagnostic, "error");
            const alternatives = selection.profileNames.filter(name => name !== TELEGRAM_DEFAULT_PROFILE_NAME);
            if (
              alternatives.length === 0 || !deps.activateProfileConfig ||
              !ctx.hasUI || typeof ctx.ui.select !== "function"
            ) {
              notifyUnavailableDefaultProfile(ctx, selection.profileNames);
              deps.updateStatus(ctx);
              return;
            }
            // An unresolved choice must not carry a pending default connection into /resume.
            if (intentId) deps.connectionIntent?.finish(intentId);
            intentId = undefined;
            if (selection.profileNames.length === 1) {
              profileName = alternatives[0];
            } else {
              const active = deps.getActiveProfileName?.();
              const options = alternatives.map(name => ({
                name, label: name === active ? `${name} (active)` : name,
              }));
              const selected = await ctx.ui.select("Select Telegram profile", options.map(option => option.label));
              if (!isCurrent()) return;
              profileName = options.find(option => option.label === selected)?.name;
            }
            if (!profileName) {
              deps.updateStatus(ctx);
              return;
            }
            intentId = deps.connectionIntent?.begin(ctx.cwd, profileName);
          }
        }
        if (profileName && deps.activateProfileConfig) {
          const ok = await deps.activateProfileConfig(
            ctx,
            profileName,
            isCurrent,
          );
          if (!isCurrent()) return;
          if (!ok) {
            ctx.ui.notify(`Profile "${profileName}" not found.`, "error");
            deps.updateStatus(ctx);
            return;
          }
          ctx.ui.notify(`Activated profile "${profileName}".`, "info");
        }
        if (!deps.hasBotToken()) {
          const botTokenDiagnostic = deps.getBotTokenDiagnostic?.();
          if (botTokenDiagnostic) ctx.ui.notify(botTokenDiagnostic, "error");
          const profileNames = deps.getProfileNames?.() ?? [];
          if (!profileName && profileNames.length > 0) {
            notifyUnavailableDefaultProfile(ctx, profileNames);
            deps.updateStatus(ctx);
            return;
          }
          await deps.promptForConfig(ctx, profileName);
          return;
        }
        const startPolling = async (
          options: TelegramBridgeCommandStartPollingOptions,
        ): Promise<void | TelegramBridgeCommandStartPollingResult> => {
          let lost = false, checking = false;
          const assertAuthority = () => {
            if (lost || checking) { lost = true; throw new Error("Telegram connection attempt was cancelled or superseded."); }
            checking = true;
            try { if (!isCurrent()) lost = true; } catch { lost = true; }
            finally { checking = false; }
            if (lost) throw new Error("Telegram connection attempt was cancelled or superseded.");
          };
          try {
            assertAuthority();
            const result = await deps.startPolling(ctx, { ...options, assertAuthority });
            assertAuthority();
            return result;
          } catch (error) {
            if (!isCurrent()) return;
            throw error;
          }
        };
        let result = await startPolling({ forceFreshLeaderThread: true });
        if (!isCurrent()) return;
        if (result && !result.ok && result.canTakeover && !leadership) {
          const confirmed = await ctx.ui.confirm(
            formatTelegramTakeoverTitle(ctx),
            formatTelegramTakeoverPrompt(ctx, result.owner),
          );
          if (!isCurrent()) return;
          if (!confirmed) {
            ctx.ui.notify("Telegram bridge takeover cancelled.", "info");
            deps.updateStatus(ctx);
            return;
          }
          result = await startPolling({
            force: true,
            forceFreshLeaderThread: true,
          });
          if (!isCurrent()) return;
        }
        if (result && !result.ok) {
          if (result.message)
            deps.recordConnectionEvent?.(result.message, "connect-refused");
          ctx.ui.notify(
            formatTelegramConnectionFailure(result.message),
            "warning",
          );
        } else if (result?.message) {
          ctx.ui.notify(result.message, "info");
        }
        if (!result || result.ok) {
          deps.queueAgentConnectionContext?.(true);
          if (connectThreadName)
            deps.connectThreadName?.request(ctx, connectThreadName);
          if (leadership) {
            await requestLeadership();
            if (!isCurrent()) return;
          }
        }
        deps.updateStatus(ctx);
      } catch (error) {
        if (!isCurrent()) return;
        deps.recordConnectionEvent?.(error, "connect");
        ctx.ui.notify(formatTelegramConnectionFailure(error), "warning");
        deps.updateStatus(ctx);
      } finally {
        if (intentId) deps.connectionIntent?.finish(intentId);
      }
    },
  });
  pi.registerCommand("telegram-disconnect", {
    description: "Stop Telegram and delete current thread in Threaded Mode",
    handler: async (_args, ctx) => {
      if (!storageReady(ctx)) return;
      const generation = deps.getSessionGeneration?.();
      const isCurrent = () =>
        (generation === undefined ||
          deps.getSessionGeneration?.() === generation) &&
        deps.isContextCurrent?.(ctx) !== false;
      if (!isCurrent()) return;
      ++connectAttempt;
      deps.connectionIntent?.cancel();
      deps.connectThreadName?.cancel();
      try {
        const threadName = deps.getDisconnectThreadName?.();
        if (threadName) {
          const confirmed = await ctx.ui.confirm(
            ctx.ui.theme.fg("accent", "pi-telegram"),
            `Delete Telegram thread ${ctx.ui.theme.fg("warning", threadName)} and disconnect this Pi session?`,
          );
          if (!isCurrent()) return;
          if (!confirmed) {
            ctx.ui.notify("Telegram disconnect cancelled.", "info");
            return;
          }
        }
        const message = await deps.stopPolling();
        if (!isCurrent()) return;
        if (message) ctx.ui.notify(message, "info");
        deps.queueAgentConnectionContext?.(false);
      } catch (error) {
        deps.recordConnectionEvent?.(error, "disconnect");
        if (!isCurrent()) return;
        ctx.ui.notify(
          "Telegram disconnect incomplete; keep Pi open. Check /telegram-status --debug.",
          "warning",
        );
      } finally {
        if (isCurrent()) deps.updateStatus(ctx);
      }
    },
  });
}


export function isTelegramReservedCommandName(
  commandName: string | undefined,
): commandName is TelegramReservedCommandName {
  return (
    commandName === RETIRED_STATUS_COMMAND ||
    (commandName !== undefined && builtinActions.has(commandName))
  );
}

type DirectCommandName = Exclude<BuiltinCommandName, "start" | "help">;
export type TelegramCommandAction =
  | { kind: "ignore"; executionMode: "ignored" }
  | { [K in DirectCommandName]: { kind: K; executionMode: "immediate" } }[DirectCommandName]
  | { kind: "help"; commandName: "help" | "start"; executionMode: "immediate" };

export function getTelegramSelectedMenuName(action: TelegramCommandAction) {
  switch (action.kind) {
    case "model": case "thinking": case "queue": case "settings": return action.kind;
  }
}

export interface TelegramCommandActionDeps<TMessage, TContext> {
  handleStop: (message: TMessage, ctx: TContext) => Promise<void>;
  handleName: (message: TMessage, ctx: TContext, name: string) => Promise<void>;
  handleNew: (message: TMessage, ctx: TContext) => Promise<void>;
  handleLeader?: (message: TMessage, ctx: TContext) => Promise<void>;
  handleReload?: (message: TMessage, ctx: TContext) => Promise<void>;
  handleQuit?: (message: TMessage, ctx: TContext) => Promise<void>;
  handleAbort: (message: TMessage, ctx: TContext) => Promise<void>;
  handleNext: (message: TMessage, ctx: TContext) => Promise<void>;
  handleContinue: (message: TMessage, ctx: TContext) => Promise<void>;
  handleQueue: (message: TMessage, ctx: TContext) => Promise<void>;
  handleCompact: (message: TMessage, ctx: TContext) => Promise<void>;
  handleModel: (message: TMessage, ctx: TContext) => Promise<void>;
  handleThinking: (message: TMessage, ctx: TContext) => Promise<void>;
  handleSettings?: (message: TMessage, ctx: TContext) => Promise<void>;
  handleAccessCommand?: (
    command: TelegramAccessCommandName,
    message: TMessage,
    ctx: TContext,
    args: string,
  ) => Promise<void>;
  handleHelp: (
    message: TMessage,
    commandName: "help" | "start",
    ctx: TContext,
  ) => Promise<void>;
}

export interface TelegramStopCommandDeps {
  hasAbortHandler: () => boolean;
  clearPendingModelSwitch: () => void;
  cancelNextTransitionAnnouncements?: () => void;
  clearQueuedTelegramItems: () => number;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  abortCurrentTurn: () => void;
  updateStatus: () => void;
  sendTextReply: (
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
}

export interface TelegramRuntimeEventRecorderPort {
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export type TelegramCompactConfirmationReplyMarkup = TelegramInlineKeyboardMarkup;

/** Pi or Telegram work that must drain before a session-level command may replace or compact the session. */
export interface TelegramSessionBusyPorts {
  isIdle: () => boolean;
  hasPendingMessages: () => boolean;
  hasActiveTelegramTurn: () => boolean;
  hasDispatchPending: () => boolean;
  hasQueuedTelegramItems: () => boolean;
  isCompactionInProgress: () => boolean;
}

function isTelegramSessionBusy(ports: TelegramSessionBusyPorts): boolean {
  return (
    !ports.isIdle() ||
    ports.hasPendingMessages() ||
    ports.hasActiveTelegramTurn() ||
    ports.hasDispatchPending() ||
    ports.hasQueuedTelegramItems() ||
    ports.isCompactionInProgress()
  );
}

export interface TelegramCompactCommandDeps
  extends TelegramRuntimeEventRecorderPort, TelegramSessionBusyPorts {
  setCompactionInProgress: (inProgress: boolean) => void;
  updateStatus: () => void;
  dispatchNextQueuedTelegramTurn: () => void;
  requestDeferredDispatchNextQueuedTelegramTurn?: (
    dispatch: () => void,
  ) => void;
  startTypingLoop?: () => void;
  stopTypingLoop?: () => void;
  compact: (callbacks: {
    onComplete: () => void;
    onError: (error: unknown) => void;
  }) => void;
  sendTextReply: (
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
  suppressStartNotice?: boolean;
}

export interface TelegramCompactConfirmationDeps {
  confirmations?: Delivery.TelegramDeliveryConfirmationPort;
  sendInteractiveMessage: (
    chatId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: TelegramCompactConfirmationReplyMarkup,
    options?: TelegramApiUiAuthorityOptions & {
      target?: { chatId: number; threadId?: number };
    },
  ) => Promise<number | undefined>;
}

export interface TelegramCompactConfirmationCallbackQuery {
  id: string;
  data?: string;
  message?: {
    chat?: { id?: number };
    message_id?: number;
    message_thread_id?: number;
  };
}

export interface TelegramNewConfirmationCallbackDeps<TContext> {
  ctx: TContext;
  assertCurrent?: () => void;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
  ) => Promise<void>;
  editInteractiveMessage: (
    chatId: number,
    messageId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: TelegramCompactConfirmationReplyMarkup,
  ) => Promise<void>;
  deleteMessage: (chatId: number, messageId: number) => Promise<void>;
  runNew: (ctx: TContext) => Promise<void>;
}

export interface TelegramCompactConfirmationCallbackDeps<TContext> {
  ctx: TContext;
  assertCurrent?: () => void;
  answerCallbackQuery: (
    callbackQueryId: string,
    text?: string,
  ) => Promise<void>;
  editInteractiveMessage: (
    chatId: number,
    messageId: number,
    text: string,
    mode: "markdown" | "html" | "plain",
    replyMarkup: TelegramCompactConfirmationReplyMarkup,
  ) => Promise<void>;
  runCompact: (
    ctx: TContext,
    chatId: number,
    replyToMessageId: number,
    target?: { chatId: number; threadId?: number },
  ) => Promise<void>;
}

export type TelegramControlCommandType =
  PendingTelegramControlItem<unknown>["controlType"];

export interface TelegramCommandRuntimeMessage {
  chat: { id: number; type?: string; title?: string };
  message_id: number;
  message_thread_id?: number;
  from?: { id?: number; is_bot?: boolean };
  pi_telegram_source_update_id?: number;
}

export interface TelegramCommandMessageTarget {
  chatId: number;
  threadId?: number;
  replyToMessageId: number;
}

function isPrivateTelegramCommandMessage(
  message: TelegramCommandRuntimeMessage,
): boolean {
  return message.chat.type === undefined || message.chat.type === "private";
}

export interface TelegramCommandTargetRuntimeDeps<TContext> {
  enqueueControlItem: (
    target: TelegramCommandMessageTarget,
    ctx: TContext,
    controlType: TelegramControlCommandType,
    statusSummary: string,
    execute: (ctx: TContext) => Promise<void>,
    admissionReceipts?: TelegramQueueAdmissionReceipt[],
    onQueued?: (item: PendingTelegramControlItem<TContext>) => void,
  ) => void;
  getAdmissionScope?: () => string | undefined;
  getAdmissionJournalBinding?: () => string | undefined;
  /** Ordinary reply destination selected before publication, not resend authority. */
  getReplyTarget?: (
    message: TelegramCommandRuntimeMessage,
  ) => TelegramTarget | undefined;
  onControlQueued?: (
    message: TelegramCommandRuntimeMessage,
    receipt: TelegramQueueAdmissionReceipt,
  ) => void;
  showStatus: (
    chatId: number,
    replyToMessageId: number | undefined,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openModelMenu: (
    chatId: number,
    replyToMessageId: number | undefined,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openSettingsMenu?: (
    chatId: number,
    replyToMessageId: number | undefined,
    ctx: TContext,
    threadId?: number,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  sendTextReply: (
    chatId: number,
    replyToMessageId: number | undefined,
    text: string,
    options?: TelegramApiUiAuthorityOptions & {
      parseMode?: "HTML";
      target?: { chatId: number; threadId?: number };
    },
  ) => Promise<unknown>;
}

export interface TelegramCommandTargetRuntime<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
> {
  enqueueControlItem: (
    message: TMessage,
    ctx: TContext,
    controlType: TelegramControlCommandType,
    statusSummary: string,
    execute: (ctx: TContext) => Promise<void>,
  ) => void;
  showStatus: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openModelMenu: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openSettingsMenu: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  sendTextReply: (
    message: TMessage,
    text: string,
    options?: TelegramApiUiAuthorityOptions & {
      parseMode?: "HTML";
    },
  ) => Promise<void>;
}

export function getTelegramCommandMessageTarget(
  message: TelegramCommandRuntimeMessage,
): TelegramCommandMessageTarget {
  return {
    chatId: message.chat.id,
    threadId:
      typeof message.message_thread_id === "number"
        ? message.message_thread_id
        : undefined,
    replyToMessageId: message.message_id,
  };
}

export function createTelegramCommandControlEnqueueAdapter<TContext>(deps: {
  createControlItem: ReturnType<
    typeof createTelegramControlItemBuilder<TContext>
  >;
  enqueueControlItem: TelegramControlQueueController<TContext>["enqueue"];
}): TelegramCommandTargetRuntimeDeps<TContext>["enqueueControlItem"] {
  return (
    target,
    ctx,
    controlType,
    statusSummary,
    execute,
    admissionReceipts,
    onQueued,
  ) => {
    deps.enqueueControlItem(
      deps.createControlItem({
        ...target,
        controlType,
        statusSummary,
        ...(admissionReceipts?.length ? { admissionReceipts } : {}),
        execute,
      }),
      ctx,
      onQueued,
    );
  };
}

export type TelegramCommandTargetQueueRuntimeDeps<TContext> =
  TelegramControlQueueControllerDeps<TContext> & {
    createControlItem: ReturnType<
      typeof createTelegramControlItemBuilder<TContext>
    >;
  } & Omit<TelegramCommandTargetRuntimeDeps<TContext>, "enqueueControlItem">;

export function createTelegramCommandTargetQueueRuntime<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  deps: TelegramCommandTargetQueueRuntimeDeps<TContext>,
): TelegramCommandTargetRuntime<TMessage, TContext> {
  const {
    createControlItem,
    appendControlItem,
    dispatchNextQueuedTelegramTurn,
  } = deps;
  const controlQueueController = createTelegramControlQueueController({
    appendControlItem,
    dispatchNextQueuedTelegramTurn,
  });
  return createTelegramCommandTargetRuntime({
    enqueueControlItem: createTelegramCommandControlEnqueueAdapter({
      createControlItem,
      enqueueControlItem: controlQueueController.enqueue,
    }),
    getReplyTarget: deps.getReplyTarget,
    getAdmissionScope: deps.getAdmissionScope,
    getAdmissionJournalBinding: deps.getAdmissionJournalBinding,
    onControlQueued: deps.onControlQueued,
    showStatus: deps.showStatus,
    openModelMenu: deps.openModelMenu,
    openSettingsMenu: deps.openSettingsMenu,
    sendTextReply: deps.sendTextReply,
  });
}

export function createTelegramCommandTargetRuntime<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  deps: TelegramCommandTargetRuntimeDeps<TContext>,
): TelegramCommandTargetRuntime<TMessage, TContext> {
  const getReplyTarget = (
    message: TMessage,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => {
    const source = getTelegramCommandMessageTarget(message);
    const recipient = options?.assertAuthority
      ? undefined
      : deps.getReplyTarget?.(message);
    if (!recipient) return source;
    if (recipient.chatId !== source.chatId)
      throw new Error("Telegram command reply cannot change its recipient chat.");
    if (source.threadId !== undefined && recipient.threadId === undefined)
      throw new Error("Telegram command cannot move a Thread reply to All.");
    return {
      ...recipient,
      replyToMessageId:
        recipient.threadId === source.threadId ? source.replyToMessageId : undefined,
    };
  };
  return {
    enqueueControlItem: (message, ctx, controlType, statusSummary, execute) => {
      const sourceUpdateId = message.pi_telegram_source_update_id;
      const baseReceipt =
        typeof sourceUpdateId === "number"
          ? createTelegramQueueAdmissionReceipt({
              queueKind: "control",
              scope: deps.getAdmissionScope?.() ?? "",
              sourceUpdateIds: [sourceUpdateId],
            })
          : undefined;
      const journalBindingKey = deps.getAdmissionJournalBinding?.();
      const receipt = baseReceipt
        ? {
            ...baseReceipt,
            ...(journalBindingKey ? { journalBindingKey } : {}),
          }
        : undefined;
      deps.enqueueControlItem(
        getTelegramCommandMessageTarget(message),
        ctx,
        controlType,
        statusSummary,
        execute,
        receipt ? [receipt] : undefined,
        receipt ? () => deps.onControlQueued?.(message, receipt) : undefined,
      );
    },
    showStatus: (message, ctx, options) => {
      const target = getReplyTarget(message, options);
      return deps.showStatus(
        target.chatId,
        target.replyToMessageId,
        ctx,
        target.threadId,
        options,
      );
    },
    openModelMenu: (message, ctx, options) => {
      const target = getReplyTarget(message, options);
      return deps.openModelMenu(
        target.chatId,
        target.replyToMessageId,
        ctx,
        target.threadId,
        options,
      );
    },
    openSettingsMenu: async (message, ctx, options) => {
      const target = getReplyTarget(message, options);
      if (!deps.openSettingsMenu) {
        await deps.sendTextReply(
          target.chatId,
          target.replyToMessageId,
          formatTelegramInformationHeading(
            "🚫",
            "Settings menu is unavailable.",
          ),
          { target, parseMode: "HTML" },
        );
        return;
      }
      await deps.openSettingsMenu(
        target.chatId,
        target.replyToMessageId,
        ctx,
        target.threadId,
        options,
      );
    },
    sendTextReply: async (message, text, options) => {
      const assertAuthority = options?.assertLocalAuthority ?? options?.assertAuthority,
        send = deps.sendTextReply;
      const target = getReplyTarget(message, { assertAuthority });
      const capturedOptions = { ...options, target };
      assertAuthority?.();
      await send(target.chatId, target.replyToMessageId, text, capturedOptions);
      assertAuthority?.();
    },
  };
}

export interface TelegramCommandOrPromptDispatcherDeps<TMessage, TContext> {
  extractRawText: (messages: TMessage[]) => string;
  shouldIgnoreMessages?: (messages: TMessage[]) => boolean;
  consumeThreadNameInput?: (
    messages: TMessage[],
    ctx: TContext,
  ) => Promise<boolean>;
  handleCommand: (
    commandName: string | undefined,
    message: TMessage,
    ctx: TContext,
    commandArgs?: string,
  ) => Promise<boolean>;
  executeExtensionCommand?: (
    command: ParsedTelegramCommand,
    message: TMessage,
    ctx: TContext,
  ) => Promise<boolean>;
  expandPromptTemplateCommand?: (
    commandName: string,
    args: string,
  ) => string | undefined;
  /** Every executable name (built-ins, companion commands, templates, Pi commands); omitted disables slash discovery. */
  isKnownCommandName?: (name: string) => boolean;
  /** Answers a discovery request; false keeps the message on the ordinary prompt path. */
  discoverSlash?: (
    discovery: TelegramSlashDiscovery,
    message: TMessage,
    ctx: TContext,
  ) => Promise<boolean>;
  replaceMessageText: (message: TMessage, text: string) => TMessage;
  enqueueTurn: (messages: TMessage[], ctx: TContext) => Promise<void>;
  assertExecutionCurrent?: (message: TMessage) => void;
}

interface TelegramCommandEffectWorkPort {
  beginCommandEffectWork?: () => TelegramActivityPublicationWork;
}

export interface TelegramCommandRuntimeDeps<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>
  extends TelegramRuntimeEventRecorderPort, TelegramCommandEffectWorkPort {
  hasAbortHandler: () => boolean;
  clearPendingModelSwitch: () => void;
  hasQueuedTelegramItems: () => boolean;
  clearQueuedTelegramItems: (ctx: TContext) => number;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  abortCurrentTurn: () => void;
  isIdle: (ctx: TContext) => boolean;
  hasPendingMessages: (ctx: TContext) => boolean;
  hasActiveTelegramTurn: () => boolean;
  hasDispatchPending: () => boolean;
  isCompactionInProgress: () => boolean;
  setCompactionInProgress: (inProgress: boolean) => void;
  updateStatus: (ctx: TContext) => void;
  isContextActive?: (ctx: TContext) => boolean;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  requestNextDispatchAnnouncement?: () => void;
  markActiveTurnNextAbortAnnouncement?: () => boolean;
  cancelNextTransitionAnnouncements?: () => void;
  requestDeferredDispatchNextQueuedTelegramTurn?: (
    dispatch: (ctx: TContext) => void,
  ) => void;
  startTypingLoop?: (
    ctx: TContext,
    chatId?: number,
    options?: { target?: { chatId: number; threadId?: number } },
  ) => void;
  stopTypingLoop?: () => void;
  enqueueContinueTurn: (message: TMessage, ctx: TContext) => Promise<void>;
  heldTurn?: {
    enqueue(
      message: TMessage,
      ctx: TContext,
      kind: "continue" | "prompt",
      admission: TelegramHeldTurnAdmission,
    ): Promise<void>;
    templates?: {
      getCommands(): readonly TelegramPromptTemplateCommand[];
      expand(name: string, args: string): string | undefined;
    };
  };
  /** Validate exact bound source and schedule only after durable removal; never transfer inline. */
  requestLeadership?: (message: TMessage, ctx: TContext) => boolean;
  requestNewSession?: (message: TMessage) => void;
  compact: (
    ctx: TContext,
    callbacks: { onComplete: () => void; onError: (error: unknown) => void },
  ) => void;
  enqueueControlItem: (
    message: TMessage,
    ctx: TContext,
    controlType: TelegramControlCommandType,
    statusSummary: string,
    execute: (ctx: TContext) => Promise<void>,
  ) => void;
  showStatus: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  /** Supplied adapters must forward recipient authority into issuance and recheck it after awaits. */
  handleForumBootstrap?: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<string | undefined>;
  openModelMenu: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openThinkingMenu: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openQueueMenu: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  openSettingsMenu?: (
    message: TMessage,
    ctx: TContext,
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  accessControls?: Pick<
    TelegramProfileAccessControls,
    | "getProfileAccess"
    | "allowAccessUser"
    | "revokeAccessUser"
    | "blockAccessUser"
    | "unblockAccessUser"
    | "setAccessGroupEnabled"
  >;
  getBotUsername?: () => string | undefined;
  validateThreadName?: (threadName: string) => string | undefined;
  renameCurrentThread?: TelegramThreadDisplayNameRenamePort;
  openThreadNameDialog?: (
    message: TMessage,
    ctx: TContext,
    admission?: {
      assertSemanticCurrent(): void;
      assertRecipientCurrent(): void;
    },
  ) => Promise<void | { assertPublished(): void }>;
  getAllowedUserId: () => number | undefined;
  registerBotCommands: (
    options?: Pick<TelegramApiCallOptions, "assertAuthority">,
  ) => Promise<void>;
  getPromptTemplateCommands?: () => readonly TelegramPromptTemplateMenuCommand[];
  sendTextReply: (
    message: TMessage,
    text: string,
    options?: TelegramApiUiAuthorityOptions & {
      parseMode?: "HTML";
    },
  ) => Promise<void>;
  getActiveTurnReply?: () =>
    | ((text: string, options?: { parseMode?: "HTML" }) => Promise<void>)
    | undefined;
  sendInteractiveMessage?: TelegramCompactConfirmationDeps["sendInteractiveMessage"];
  confirmations?: Delivery.TelegramDeliveryConfirmationPort;
  assertExecutionCurrent?: (message: TMessage) => void;
}

/** Pure intro: built-in controls only; extension commands render in their own block below. */
function formatTelegramAppMenuIntroHtml(): string {
  const line = (name: TelegramCommandEmojiName, label: string) =>
    `${formatTelegramCommandEmojiPrefix(name)}/${name} — ${label}`;
  return [
    "<b>Pi Telegram</b>",
    "",
    line("start", "Open menu / Pair bridge"),
    line("compact", "Compact current session"),
    line("new", "Start a new session"),
    line("continue", "Queue continue prompt"),
    line("next", "Force next turn"),
    line("abort", "Abort Pi"),
    line("stop", "Abort Pi & Clear queue"),
  ].join("\n");
}

export const TELEGRAM_APP_MENU_INTRO_HTML = formatTelegramAppMenuIntroHtml();

function promptTemplateLines(templates: readonly TelegramPromptTemplateMenuCommand[] = []): string[] {
  const rank = (item: TelegramPromptTemplateMenuCommand) =>
    (item.description ? 2 : 0) + (item.emoji ? 1 : 0);
  return [...templates]
    .sort((a, b) => rank(b) - rank(a) || a.command.localeCompare(b.command, "en"))
    .map(({ command, emoji, description }) => {
      const row = `${escapeHtml(emoji || "🧩")} /${escapeHtml(command)}`;
      const text = description?.replace(/\s+/gu, " ").trim();
      return text ? row + " — " + escapeHtml(truncateTelegramSlashDescription(text)) : row;
    });
}

function buildTelegramExtensionCommandMenuLines(): string[] {
  return getTelegramExtensionCommands()
    .filter((command) => command.showInMenu)
    .map((command) => {
      const prefix = `${escapeHtml(command.emoji ?? "")} /${escapeHtml(command.name)}`;
      if (!command.description) return prefix;
      return `${prefix} — ${escapeHtml(command.description)}`;
    });
}

function buildTelegramExtensionCommandMenuHtml(): string {
  return buildTelegramExtensionCommandMenuLines().join("\n");
}

export function buildTelegramAppMenuHtml(
  statusHtml: string,
  promptTemplates: readonly TelegramPromptTemplateMenuCommand[] = [],
): string {
  const extensionHtml = buildTelegramExtensionCommandMenuHtml();
  const rows = promptTemplateLines(promptTemplates);
  const render = () => [TELEGRAM_APP_MENU_INTRO_HTML, extensionHtml, rows.join("\n"), statusHtml]
    .filter(Boolean).join("\n\n");
  let size = render().length;
  if (size > TELEGRAM_SLASH_CATALOGUE_HTML_LIMIT && rows.length) {
    while (rows.length && size + 32 > TELEGRAM_SLASH_CATALOGUE_HTML_LIMIT)
      size -= rows.pop()!.length + 1;
    rows.push("<i>… /</i>");
  }
  return render();
}

export function createTelegramAppMenuHtmlBuilder<TContext>(deps: {
  buildStatusHtml: (ctx: TContext) => string;
  getPromptTemplateCommands?: () => readonly TelegramPromptTemplateMenuCommand[];
}): (ctx: TContext) => string {
  return (ctx) => {
    return buildTelegramAppMenuHtml(
      deps.buildStatusHtml(ctx),
      deps.getPromptTemplateCommands?.(),
    );
  };
}

function getTelegramCommandErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTelegramCompactionFailure(error: unknown): string {
  let message = getTelegramCommandErrorMessage(error).trim();
  const redundantPrefixes = [
    "Compaction failed: ",
    "Turn prefix summarization failed: ",
  ];
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of redundantPrefixes) {
      if (!message.startsWith(prefix)) continue;
      message = message.slice(prefix.length).trim();
      stripped = true;
    }
  }
  const sentence = /[.!?]$/u.test(message) ? message : `${message}.`;
  return `Compaction failed! ${sentence}`;
}

// Forwarded text and captions selected through a file chooser belong to the prompt.
export function getTelegramOperatorCommandText(
  messages: readonly TelegramMediaMessage[],
): string {
  return messages.some(message => isTelegramForwardedMessage(message) || isTelegramReroutedMedia(message))
    ? "" : extractFirstTelegramMessageText(messages);
}

export function parseTelegramOperatorCommand(
  messages: readonly TelegramMediaMessage[],
) {
  return parseTelegramCommand(getTelegramOperatorCommandText(messages));
}

export type TelegramAccessCommandName =
  | "access"
  | "allow"
  | "revoke"
  | "block"
  | "unblock"
  | "group";

const TELEGRAM_ACCESS_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "group",
  "access",
  "allow",
  "revoke",
  "block",
  "unblock",
]);

export interface ParsedTelegramAccessCommand {
  name: TelegramAccessCommandName;
  args: string;
}

/**
 * Parses an owner access command from either a direct slash command (`/allow`, `/allow@my_bot`)
 * or a Guest Mode mention prefix (`@my_bot /allow`). Rejects commands explicitly addressed to a
 * different bot username when `botUsername` is known.
 */
export function parseTelegramAccessCommand(
  text: string,
  botUsername?: string,
  options?: { allowLeadingMention?: boolean },
): ParsedTelegramAccessCommand | undefined {
  let trimmed = text.trim();
  if (!trimmed) return undefined;
  const expectedBot = botUsername?.trim().replace(/^@/u, "").toLowerCase();
  if (options?.allowLeadingMention && trimmed.startsWith("@")) {
    const match = /^@([A-Za-z0-9_]+)\s+([\s\S]+)$/u.exec(trimmed);
    if (!match) return undefined;
    if (expectedBot && match[1]!.toLowerCase() !== expectedBot) return undefined;
    trimmed = match[2]!.trim();
  }
  if (!trimmed.startsWith("/")) return undefined;
  const [head, ...tail] = trimmed.split(/\s+/u);
  if (!head) return undefined;
  const slashMatch = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?$/u.exec(head);
  if (!slashMatch) return undefined;
  const name = slashMatch[1]!.toLowerCase();
  const addressedBot = slashMatch[2]?.toLowerCase();
  if (!TELEGRAM_ACCESS_COMMAND_NAMES.has(name)) return undefined;
  if (addressedBot && expectedBot && addressedBot !== expectedBot) {
    return undefined;
  }
  return {
    name: name as TelegramAccessCommandName,
    args: tail.join(" ").trim(),
  };
}

interface TelegramAccessCommandMessageLike {
  chat?: TelegramMessageUser & { type?: string; title?: string };
  reply_to_message?: {
    from?: TelegramMessageUser;
  };
  guest_bot_caller_user?: TelegramMessageUser;
  guest_bot_caller_chat?: TelegramMessageUser;
}

function formatTelegramAccessUserDisplay(
  userId: number,
  label?: string,
): string {
  return label ? `${label} (${userId})` : String(userId);
}

export function resolveAccessUser(
  message: TelegramAccessCommandMessageLike,
  owner: number | undefined,
  args: string,
  guest = false,
) {
  const peer = message.reply_to_message?.from ?? (guest ? resolvePrivateGuestAccessTargetPeer(message, owner) : undefined);
  const id = args ? parseOptionalPositiveUserIdToken(args) : peer?.id;
  if (!id || !Number.isSafeInteger(id) || id <= 0 || id === owner || (!args && peer?.is_bot)) return;
  return { id, label: !args && peer ? formatTelegramUserLabel(peer) : undefined };
}

function resolvePrivateGuestAccessTargetPeer(
  message: TelegramAccessCommandMessageLike,
  ownerUserId: number | undefined,
): TelegramMessageUser | undefined {
  if (message.chat?.type !== "private") return undefined;
  for (const candidate of [
    message.chat,
    message.guest_bot_caller_user,
    message.guest_bot_caller_chat,
  ]) {
    if (
      !candidate ||
      candidate.is_bot ||
      typeof candidate.id !== "number" ||
      !Number.isSafeInteger(candidate.id) ||
      candidate.id <= 0 ||
      (ownerUserId !== undefined && candidate.id === ownerUserId)
    ) {
      continue;
    }
    return candidate;
  }
  return undefined;
}

function formatAutoDisabledGroupsNotice(
  autoDisabledGroupIds: readonly number[] | undefined,
): string {
  if (!autoDisabledGroupIds || autoDisabledGroupIds.length === 0) return "";
  return autoDisabledGroupIds.length === 1
    ? "\nGroup disabled (no allowed users left)."
    : "\nAllowlist groups disabled (no allowed users left).";
}

function parseOptionalPositiveUserIdToken(token: string | undefined): number | undefined {
  if (!token || !/^\d+$/u.test(token)) return undefined;
  const parsed = Number(token);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalNegativeChatIdToken(token: string | undefined): number | undefined {
  if (!token || !/^-\d+$/u.test(token)) return undefined;
  const parsed = Number(token);
  return Number.isSafeInteger(parsed) && parsed < 0 ? parsed : undefined;
}

/**
 * Executes an owner-only access-control command (`/allow`, `/revoke`, `/block`, `/unblock`, `/group`)
 * and returns a single HTML reply suitable for both group/DM replies and Guest Mode answers.
 */
export async function executeTelegramAccessCommand(input: {
  command: TelegramAccessCommandName;
  args: string;
  message: TelegramAccessCommandMessageLike;
  accessControls: Pick<
    TelegramProfileAccessControls,
    | "getProfileAccess"
    | "allowAccessUser"
    | "revokeAccessUser"
    | "blockAccessUser"
    | "unblockAccessUser"
    | "setAccessGroupEnabled"
  >;
  isGuestMessage?: boolean;
  ownerUserId?: number;
  assertCurrent?: () => void;
}): Promise<string> {
  const { command, args, message, accessControls, assertCurrent } = input;
  const tokens = args.trim() ? args.trim().split(/\s+/u) : [];

  if (command === "access") return formatTelegramInformationHeading("🔐", "Reply to a person with /access or open Access in private settings.");
  if (command === "group") {
    const chatIdFromMessage =
      typeof message.chat?.id === "number" &&
      Number.isSafeInteger(message.chat.id) &&
      message.chat.id < 0
        ? message.chat.id
        : undefined;
    const explicitChatId = tokens
      .map((token) => parseOptionalNegativeChatIdToken(token))
      .find((value) => value !== undefined);
    const targetChatId = explicitChatId ?? chatIdFromMessage;
    const nonIdTokens = tokens
      .filter((token) => parseOptionalNegativeChatIdToken(token) === undefined)
      .map((token) => token.toLowerCase());
    if (targetChatId === undefined) {
      return formatTelegramInformationHeading(
        "⚠️",
        "Run /group on or /group off inside a group chat (or pass a negative group chat ID).",
      );
    }
    const action = nonIdTokens[0];
    if (!action || action === "status") {
      const current = accessControls.getProfileAccess();
      const group = current.groups?.find((entry) => entry.chatId === targetChatId);
      if (!group?.enabled) {
        return formatTelegramInformationHeading(
          "🔐",
          `Group ${targetChatId} is disabled. Run /group on to enable it.`,
        );
      }
      const policy = group.members === "all-except-denied" ? "all except blocked" : "allowlist";
      return formatTelegramInformationHeading(
        "🔐",
        `Group ${group.label ? `${group.label} (${targetChatId})` : targetChatId} is enabled (${policy}).`,
      );
    }
    if (action !== "on" && action !== "off") {
      return formatTelegramInformationHeading(
        "⚠️",
        "Use /group on [allowlist|all] or /group off.",
      );
    }
    let members: TelegramAccessGroupMembersPolicy | undefined;
    if (action === "on" && nonIdTokens[1]) {
      if (nonIdTokens[1] === "all" || nonIdTokens[1] === "all-except-denied") {
        members = "all-except-denied";
      } else if (nonIdTokens[1] === "allowlist") {
        members = "allowlist";
      } else {
        return formatTelegramInformationHeading(
          "⚠️",
          "Unknown group members policy. Use allowlist or all.",
        );
      }
    }
    const label =
      explicitChatId === undefined && typeof message.chat?.title === "string"
        ? message.chat.title
        : undefined;
    const outcome = await accessControls.setAccessGroupEnabled(
      {
        chatId: targetChatId,
        enabled: action === "on",
        ...(label ? { label } : {}),
        ...(members ? { members } : {}),
      },
      assertCurrent,
    );
    if (!outcome.ok) {
      return formatTelegramInformationHeading(
        "🚫",
        outcome.reason === "unpaired"
          ? "Pair this bot first before managing group access."
          : outcome.reason === "switch-required" ? "Use /group to confirm switching the active group."
          : "Group access could not be updated.",
      );
    }
    const display = outcome.value?.label
      ? `${outcome.value.label} (${targetChatId})`
      : String(targetChatId);
    if (action === "on") {
      const policy =
        outcome.value?.members === "all-except-denied"
          ? "all except blocked"
          : "allowlist";
      return formatTelegramInformationHeading(
        "✅",
        `Group ${display} enabled (${policy}).`,
      );
    }
    return formatTelegramInformationHeading(
      "🚫",
      `Group ${display} disabled.`,
    );
  }

  // User-targeted commands: /allow, /revoke, /block, /unblock
  const replyFrom = message.reply_to_message?.from;
  const privateGuestPeer =
    input.isGuestMessage && !replyFrom
      ? resolvePrivateGuestAccessTargetPeer(message, input.ownerUserId)
      : undefined;
  const resolvedPeer = replyFrom ?? privateGuestPeer;
  const explicitUserId = parseOptionalPositiveUserIdToken(tokens[0]);
  if (explicitUserId === undefined && resolvedPeer?.is_bot) {
    return formatTelegramInformationHeading(
      "🚫",
      "Bots cannot be added to access lists.",
    );
  }
  const targetUserId =
    explicitUserId ??
    (typeof resolvedPeer?.id === "number" &&
    Number.isSafeInteger(resolvedPeer.id) &&
    resolvedPeer.id > 0
      ? resolvedPeer.id
      : undefined);
  if (targetUserId === undefined) {
    return formatTelegramInformationHeading(
      "⚠️",
      `Reply to a user's message with /${command} (or pass a numeric user ID).`,
    );
  }
  const replyLabel =
    explicitUserId === undefined && resolvedPeer
      ? formatTelegramUserLabel(resolvedPeer)
      : undefined;

  if (command === "allow") {
    const scopeToken = (
      explicitUserId !== undefined ? tokens[1] : tokens[0]
    )?.toLowerCase();
    let scope: TelegramAccessUserScope | undefined;
    if (scopeToken !== undefined) {
      if (scopeToken !== "all" && scopeToken !== "guest" && scopeToken !== "groups") {
        return formatTelegramInformationHeading(
          "⚠️",
          "Scope must be all, guest, or groups.",
        );
      }
      scope = scopeToken;
    }
    const inGroupChatId =
      !input.isGuestMessage &&
      typeof message.chat?.id === "number" &&
      message.chat.id < 0
        ? message.chat.id
        : undefined;
    const outcome = await accessControls.allowAccessUser(
      {
        userId: targetUserId,
        label: replyLabel,
        scope,
        ...(inGroupChatId !== undefined && scope !== "guest"
          ? {
              autoEnableGroup: {
                chatId: inGroupChatId,
                label: message.chat?.title,
              },
            }
          : {}),
      },
      assertCurrent,
    );
    if (!outcome.ok) {
      const reasonText =
        outcome.reason === "is-owner"
          ? "The paired owner already has full access."
          : outcome.reason === "user-blocked"
            ? "User is blocked. Run /unblock first."
            : outcome.reason === "unpaired"
              ? "Pair this bot first before managing access."
              : "Invalid Telegram user ID.";
      return formatTelegramInformationHeading("🚫", reasonText);
    }
    const display = formatTelegramAccessUserDisplay(
      targetUserId,
      outcome.value?.label ?? replyLabel,
    );
    const scopeSuffix = ` (${outcome.value?.scope ?? "all"})`;
    if (outcome.groupAutoEnabled) {
      return formatTelegramInformationHeading(
        "✅",
        `Allowed ${display}${scopeSuffix} and enabled this group (allowlist).`,
      );
    }
    return formatTelegramInformationHeading(
      "✅",
      outcome.changed
        ? `Allowed ${display}${scopeSuffix}.`
        : `${display} is already allowed${scopeSuffix}.`,
    );
  }

  if (command === "revoke") {
    const outcome = await accessControls.revokeAccessUser(
      targetUserId,
      assertCurrent,
    );
    if (!outcome.ok) {
      if (outcome.reason === "is-owner") {
        return formatTelegramInformationHeading(
          "🚫",
          "Cannot revoke the paired owner.",
        );
      }
      if (outcome.reason === "not-found") {
        return formatTelegramInformationHeading(
          "⚠️",
          `${formatTelegramAccessUserDisplay(targetUserId, replyLabel)} is not in the allowlist.`,
        );
      }
      return formatTelegramInformationHeading(
        "🚫",
        "Pair this bot first before managing access.",
      );
    }
    return `${formatTelegramInformationHeading(
      TELEGRAM_COMMAND_EMOJI.revoke,
      `Revoked access for ${formatTelegramAccessUserDisplay(targetUserId, outcome.value?.label ?? replyLabel)}.`,
    )}${formatAutoDisabledGroupsNotice(outcome.autoDisabledGroupIds)}`;
  }

  if (command === "block") {
    const outcome = await accessControls.blockAccessUser(
      { userId: targetUserId, label: replyLabel },
      assertCurrent,
    );
    if (!outcome.ok) {
      return formatTelegramInformationHeading(
        "🚫",
        outcome.reason === "is-owner"
          ? "Cannot block the paired owner."
          : "Pair this bot first before managing access.",
      );
    }
    return `${formatTelegramInformationHeading(
      "🚫",
      outcome.changed
        ? `Blocked ${formatTelegramAccessUserDisplay(targetUserId, outcome.value?.label ?? replyLabel)}.`
        : `${formatTelegramAccessUserDisplay(targetUserId, outcome.value?.label ?? replyLabel)} is already blocked.`,
    )}${formatAutoDisabledGroupsNotice(outcome.autoDisabledGroupIds)}`;
  }

  // command === "unblock"
  const outcome = await accessControls.unblockAccessUser(
    targetUserId,
    assertCurrent,
  );
  if (!outcome.ok) {
    if (outcome.reason === "not-found") {
      return formatTelegramInformationHeading(
        "⚠️",
        `${formatTelegramAccessUserDisplay(targetUserId, replyLabel)} is not blocked.`,
      );
    }
    return formatTelegramInformationHeading(
      "🚫",
      "Pair this bot first before managing access.",
    );
  }
  return formatTelegramInformationHeading(
    "☑️",
    `Unblocked ${formatTelegramAccessUserDisplay(targetUserId, outcome.value?.label ?? replyLabel)}.`,
  );
}

export function parseTelegramCommand(
  text: string,
): ParsedTelegramCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const [head, ...tail] = trimmed.split(/\s+/);
  const name = head.slice(1).split("@")[0]?.toLowerCase();
  if (!name) return undefined;
  return { name, args: tail.join(" ").trim() };
}

/** Telegram bot-command token shape; paths, `/skill:x`, hyphenated names and prose starting with `/` stay ordinary text. */
const TELEGRAM_SLASH_COMMAND_TOKEN = /^\/[A-Za-z0-9_]{1,64}(?:@[A-Za-z0-9_]+)?$/u;

/** A lone `/` asks for the command catalogue; a bot-command-shaped token nothing recognizes gets it with a refusal. */
export type TelegramSlashDiscovery =
  | { kind: "bare" }
  | { kind: "unknown"; name: string };

/**
 * Classifies slash text for discovery only after every executable owner (built-ins, companion commands, prompt
 * templates, Pi commands) declined it; `isKnownName` must cover all of them so recognized names keep their path.
 */
export function classifyTelegramSlashDiscovery(
  text: string,
  isKnownName: (name: string) => boolean,
): TelegramSlashDiscovery | undefined {
  const trimmed = text.trim();
  if (trimmed === "/") return { kind: "bare" };
  const token = trimmed.split(/\s+/, 1)[0] ?? "";
  if (!TELEGRAM_SLASH_COMMAND_TOKEN.test(token)) return undefined;
  const name = parseTelegramCommand(trimmed)?.name;
  if (!name || isKnownName(name)) return undefined;
  return { kind: "unknown", name };
}

const TELEGRAM_SLASH_CATALOGUE_DESCRIPTION_LIMIT = 100;
const TELEGRAM_SLASH_CATALOGUE_HTML_LIMIT = 3800;

function truncateTelegramSlashDescription(text: string): string {
  const chars = Array.from(text);
  return chars.length <= TELEGRAM_SLASH_CATALOGUE_DESCRIPTION_LIMIT
    ? text
    : chars.slice(0, TELEGRAM_SLASH_CATALOGUE_DESCRIPTION_LIMIT - 1).join("") + "…";
}

/** Full public catalogue: built-ins, registered companion commands and prompt templates, bounded to one message. */
export function buildTelegramSlashCatalogueHtml(input: {
  unknownName?: string;
  promptTemplates?: readonly TelegramPromptTemplateMenuCommand[];
}): string {
  const heading = input.unknownName
    ? formatTelegramInformationHeading("❓", `Unknown command /${input.unknownName}.`)
    : formatTelegramInformationHeading("📚", "Commands:");
  const builtIns = listedBuiltins.map(({ name, emoji, description }) =>
    [name, `${escapeHtml(emoji)} /${name} — ${escapeHtml(description)}`] as const);
  const companions = getTelegramExtensionCommands().map((command) => {
    const prefix = `${escapeHtml(command.emoji ?? "")} /${escapeHtml(command.name)}`.trim();
    return [command.name, command.description
      ? `${prefix} — ${escapeHtml(truncateTelegramSlashDescription(command.description))}`
      : prefix] as const;
  });
  const commands = new Map<string, string>([...builtIns, ...companions]);
  const take = (names: Iterable<string>) => {
    const lines: string[] = [];
    for (const name of names) {
      const line = commands.get(name);
      if (!line) continue;
      lines.push(line);
      commands.delete(name);
    }
    return lines;
  };
  const listed = take(getTelegramBotMenuCommands().map(row => row.command));
  const shortcuts = take(["model", "thinking", "queue", "settings"]);
  const access = take(TELEGRAM_ACCESS_COMMAND_NAMES);
  const unlisted = [...commands].sort(([a], [b]) =>
    Number(a === "quit") - Number(b === "quit") || a.localeCompare(b, "en")).map(([, line]) => line);
  const templates = promptTemplateLines(input.promptTemplates);
  const sections = [listed, shortcuts, unlisted, access, templates].filter(
    (lines) => lines.length > 0,
  );
  const render = (lines: string[][]) =>
    [heading, ...lines.map((section) => section.join("\n"))].join("\n\n");
  let rendered = render(sections);
  // Trim the tail of the largest section until the catalogue fits one Telegram message.
  let omitted = 0;
  while (rendered.length > TELEGRAM_SLASH_CATALOGUE_HTML_LIMIT) {
    const largest = sections.reduce((a, b) => (b.length >= a.length ? b : a));
    if (largest.length <= 1) break;
    // Keep /quit at the end of the command block even when companion commands overflow.
    largest.splice(largest === unlisted ? -2 : -1, 1);
    omitted += 1;
    rendered = `${render(sections)}\n\n<i>…and ${omitted} more.</i>`;
  }
  return rendered;
}

const builtinActions = new Map<string, TelegramCommandAction>(BUILTIN_COMMANDS.map(({ name }) => [
  name, name === "start" || name === "help"
    ? { kind: "help", commandName: name, executionMode: "immediate" }
    : { kind: name, executionMode: "immediate" },
]));

export function buildTelegramCommandAction(
  commandName: string | undefined,
): TelegramCommandAction {
  return (commandName === undefined ? undefined : builtinActions.get(commandName)) ?? { kind: "ignore", executionMode: "ignored" };
}

function formatTelegramQueuedTurnCount(count: number): string {
  return count === 1 ? "1 queued turn" : `${count} queued turns`;
}

export async function handleTelegramStopCommand(
  deps: TelegramStopCommandDeps,
): Promise<void> {
  deps.clearPendingModelSwitch();
  deps.cancelNextTransitionAnnouncements?.();
  const clearedCount = deps.clearQueuedTelegramItems();
  deps.setFoldQueuedPromptsIntoHistory(false);
  if (!deps.hasAbortHandler()) {
    const clearedSuffix =
      clearedCount > 0
        ? ` Cleared ${formatTelegramQueuedTurnCount(clearedCount)}.`
        : "";
    if (clearedCount > 0) deps.updateStatus();
    await deps.sendTextReply(
      formatTelegramInformationHeading("💤", `No active turn.${clearedSuffix}`),
      { parseMode: "HTML" },
    );
    return;
  }
  deps.abortCurrentTurn();
  deps.updateStatus();
  const clearedSuffix =
    clearedCount > 0
      ? ` Cleared ${formatTelegramQueuedTurnCount(clearedCount)}.`
      : "";
  await deps.sendTextReply(
    formatTelegramInformationHeading(
      "⏹️",
      `Aborted current turn.${clearedSuffix}`,
    ),
    { parseMode: "HTML" },
  );
}

export async function handleTelegramAbortCommand(deps: {
  hasAbortHandler: () => boolean;
  hasActiveTelegramTurn: () => boolean;
  clearPendingModelSwitch: () => void;
  cancelNextTransitionAnnouncements?: () => void;
  abortCurrentTurn: () => void;
  setFoldQueuedPromptsIntoHistory: (fold: boolean) => void;
  updateStatus: () => void;
  sendTextReply: (
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
}): Promise<void> {
  deps.clearPendingModelSwitch();
  deps.cancelNextTransitionAnnouncements?.();
  if (!deps.hasAbortHandler()) {
    await deps.sendTextReply(
      formatTelegramInformationHeading("💤", "No active turn."),
      { parseMode: "HTML" },
    );
    return;
  }
  deps.setFoldQueuedPromptsIntoHistory(deps.hasActiveTelegramTurn());
  deps.abortCurrentTurn();
  deps.updateStatus();
  await deps.sendTextReply(
    formatTelegramInformationHeading("⏹️", "Aborted current turn."),
    { parseMode: "HTML" },
  );
}

export async function handleTelegramNextCommand(deps: {
  hasAbortHandler: () => boolean;
  isIdle: () => boolean;
  hasQueuedItems: () => boolean;
  clearPendingModelSwitch: () => void;
  abortCurrentTurn: () => void;
  dispatchNextQueuedTurn: () => void;
  requestNextDispatchAnnouncement?: () => void;
  markActiveTurnNextAbortAnnouncement?: () => boolean;
  clearFoldForDispatch: () => void;
  updateStatus: () => void;
  sendTextReply: (
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
  getActiveTurnReply?: () =>
    | ((text: string, options?: { parseMode?: "HTML" }) => Promise<void>)
    | undefined;
}): Promise<void> {
  deps.clearPendingModelSwitch();
  if (!deps.hasQueuedItems()) {
    await deps.sendTextReply(
      formatTelegramInformationHeading("⌛", "Queue is empty"),
      { parseMode: "HTML" },
    );
    return;
  }
  if (!deps.isIdle() && deps.hasAbortHandler()) {
    deps.clearFoldForDispatch();
    deps.requestNextDispatchAnnouncement?.();
    deps.markActiveTurnNextAbortAnnouncement?.();
    deps.abortCurrentTurn();
    deps.updateStatus();
    return;
  }
  if (!deps.isIdle()) {
    await deps.sendTextReply(
      formatTelegramInformationHeading(
        "⏳",
        "Pi is busy. Send /abort or /stop first.",
      ),
      { parseMode: "HTML" },
    );
    return;
  }
  deps.requestNextDispatchAnnouncement?.();
  deps.dispatchNextQueuedTurn();
  deps.updateStatus();
}

async function handleTelegramContinueCommand<TMessage, TContext>(
  message: TMessage,
  ctx: TContext,
  deps: {
    enqueueContinueTurn: (message: TMessage, ctx: TContext) => Promise<void>;
  },
): Promise<void> {
  await deps.enqueueContinueTurn(message, ctx);
}

function dispatchNextQueuedTelegramTurnAfterCompact(
  deps: Pick<
    TelegramCompactCommandDeps,
    | "dispatchNextQueuedTelegramTurn"
    | "requestDeferredDispatchNextQueuedTelegramTurn"
  >,
): void {
  if (deps.requestDeferredDispatchNextQueuedTelegramTurn) {
    deps.requestDeferredDispatchNextQueuedTelegramTurn(
      deps.dispatchNextQueuedTelegramTurn,
    );
    return;
  }
  deps.dispatchNextQueuedTelegramTurn();
}

type TelegramConfirmationKind = "new" | "compact" | "quit" | "reload";

/** Publication uses the producer's captured recipient grant; only Delivery owns the pending answer. */
async function sendTelegramConfirmation(
  target: TelegramCommandMessageTarget,
  deps: TelegramCompactConfirmationDeps,
  kind: TelegramConfirmationKind,
  assertRecipientCurrent?: TelegramApiCallOptions["assertAuthority"],
): Promise<void> {
  if (!deps.confirmations) throw new Error("Confirmation delivery is unavailable.");
  const recipient = { chatId: target.chatId, ...(target.threadId !== undefined ? { threadId: target.threadId } : {}) };
  let publicationError: unknown;
  const opened = await deps.confirmations.openConfirmation({
    owner: "@llblab/pi-telegram",
    scope: kind === "quit" || kind === "reload" ? { kind: "instance" } : { kind: "target", target: recipient },
    question: kind === "reload" ? "Reload Pi resources and run discovered extensions?" : kind === "quit" ? "Quit this Pi instance?" : kind === "new" ? "Start a new session?" : "Compact session?",
    confirmLabel: kind === "reload" ? `${formatTelegramCommandEmojiPrefix("reload")}Yes, reload` : kind === "quit" ? "🚪 Yes, quit" : kind === "new" ? "🆕 Yes, start new" : "🗜 Yes, compact",
    cancelLabel: "❌ No",
    timeoutMs: 5 * 60_000,
    signal: new AbortController().signal,
  }, {
    confirmedData: `${kind}:confirm`, cancelledData: `${kind}:cancel`,
    async publish(destination, html, markup, assertDialogCurrent) {
      const assertAuthority = () => { assertDialogCurrent(); assertRecipientCurrent?.(); };
      try {
        assertAuthority();
        if ((kind === "quit" || kind === "reload") && (destination.chatId !== recipient.chatId || destination.threadId !== recipient.threadId))
          throw new Error("Confirmation requires the current instance target.");
        const messageId = await deps.sendInteractiveMessage(destination.chatId, html, "html", markup,
          { target: { ...destination }, assertLocalAuthority: assertAuthority });
        assertAuthority();
        if (typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId <= 0)
          throw new Error("Confirmation publication returned no message identity.");
        return messageId;
      } catch (error) {
        publicationError = error;
        throw error;
      }
    },
  });
  if (!opened.ok) throw publicationError ?? new Error(`Confirmation delivery failed: ${opened.reason}.`);
}

export async function openTelegramNewConfirmation(
  target: TelegramCommandMessageTarget,
  deps: TelegramCompactConfirmationDeps,
  assertAuthority?: TelegramApiCallOptions["assertAuthority"],
): Promise<void> {
  await sendTelegramConfirmation(target, deps, "new", assertAuthority);
}

type TelegramConfirmationAcceptance = Extract<Delivery.TelegramDeliveryConfirmationAcceptance, { accepted: true }>;

/** One resolved native confirmation tap: validated action and view, with every effect fenced by source and dialog authority. */
interface TelegramConfirmationResolution {
  action: "confirm" | "cancel";
  chatId: number;
  messageId: number;
  query: TelegramCompactConfirmationCallbackQuery;
  perform: (effect: () => Promise<void>) => Promise<void>;
}

/**
 * Shared preamble for the new/compact/quit confirmations: unaccepted or wrongly-bound taps answer "expired" and
 * unrelated callbacks return false; only an accepted exact-kind answer with a concrete message reaches `resolve`.
 */
async function runTelegramConfirmationCallback(
  kind: TelegramConfirmationKind,
  query: TelegramCompactConfirmationCallbackQuery,
  deps: {
    assertCurrent?: () => void;
    answerCallbackQuery: (callbackQueryId: string, text?: string) => Promise<void>;
  },
  confirmation: TelegramConfirmationAcceptance | undefined,
  resolve: (resolution: TelegramConfirmationResolution) => Promise<void>,
): Promise<boolean> {
  const assertSource = deps.assertCurrent, assertView = confirmation?.assertCurrent;
  const perform = async (effect: () => Promise<void>): Promise<void> => {
    assertSource?.(); assertView?.();
    await effect();
    assertSource?.(); assertView?.();
  };
  const confirmData = `${kind}:confirm`, cancelData = `${kind}:cancel`;
  const data = confirmation?.callbackData;
  if (data !== confirmData && data !== cancelData) {
    if (query.data !== confirmData && query.data !== cancelData) return false;
    await perform(() => deps.answerCallbackQuery(query.id, "Interactive message expired"));
    return true;
  }
  const chatId = query.message?.chat?.id, messageId = query.message?.message_id;
  if (typeof chatId !== "number" || typeof messageId !== "number") {
    await perform(() => deps.answerCallbackQuery(query.id, "Interactive message expired"));
    return true;
  }
  await resolve({ action: data === confirmData ? "confirm" : "cancel", chatId, messageId, query, perform });
  return true;
}

export function handleTelegramNewConfirmationCallback<TContext>(
  query: TelegramCompactConfirmationCallbackQuery,
  deps: TelegramNewConfirmationCallbackDeps<TContext>,
  confirmation?: TelegramConfirmationAcceptance,
): Promise<boolean> {
  return runTelegramConfirmationCallback("new", query, deps, confirmation, async ({ action, chatId, messageId, perform }) => {
    if (action === "cancel") {
      await perform(() => deps.editInteractiveMessage(chatId, messageId,
        "<b>🚫 New session cancelled.</b>", "html", { inline_keyboard: [] }));
      await perform(() => deps.answerCallbackQuery(query.id));
      return;
    }
    await perform(() => deps.answerCallbackQuery(query.id));
    await perform(() => deps.deleteMessage(chatId, messageId));
    await perform(() => deps.runNew(deps.ctx));
  });
}

const RELOAD_BUSY = "<b>🚫 Reload requires an idle Pi and an empty queue.</b>";

/** Instance actions publish intent feedback but never run inside the inbound handler. */
export function handleTelegramInstanceConfirmationCallback<TContext>(
  query: TelegramCompactConfirmationCallbackQuery,
  deps: Pick<TelegramNewConfirmationCallbackDeps<TContext>, "assertCurrent" | "answerCallbackQuery" | "editInteractiveMessage"> & {
    requestQuit?: () => void;
    captureReload?: () => (() => void) | undefined;
    busy: TelegramSessionBusyPorts;
  },
  confirmation?: TelegramConfirmationAcceptance,
): Promise<boolean> {
  const reload = confirmation?.callbackData?.startsWith("reload:") === true;
  return runTelegramConfirmationCallback(reload ? "reload" : "quit", query, deps, confirmation, async ({ action, chatId, messageId, perform }) => {
    const confirmed = action === "confirm";
    const busy = confirmed && reload && isTelegramSessionBusy(deps.busy);
    // Capture the registration before feedback: a new owner cannot inherit this tap.
    const request = confirmed && !busy ? (reload ? deps.captureReload?.() : deps.requestQuit) : undefined;
    if (confirmed && !request && !busy) {
      await perform(() => deps.answerCallbackQuery(query.id, reload ? "Reload is unavailable" : "Quit is unavailable"));
      return;
    }
    const text = busy ? RELOAD_BUSY :
      reload ? (confirmed ? formatTelegramInformationHeading(TELEGRAM_COMMAND_EMOJI.reload, "Reload requested.") : "<b>🚫 Reload cancelled.</b>") :
      (confirmed ? "<b>🚪 Pi is shutting down.</b>" : "<b>🚫 Quit cancelled.</b>");
    await perform(() => deps.editInteractiveMessage(chatId, messageId, text, "html", { inline_keyboard: [] }));
    await perform(() => deps.answerCallbackQuery(query.id));
    if (request) await perform(async () => { request(); });
  });
}

async function openTelegramCompactConfirmation(
  target: TelegramCommandMessageTarget,
  deps: TelegramCompactConfirmationDeps,
  assertAuthority?: TelegramApiCallOptions["assertAuthority"],
): Promise<void> {
  await sendTelegramConfirmation(target, deps, "compact", assertAuthority);
}

export function handleTelegramCompactConfirmationCallback<TContext>(
  query: TelegramCompactConfirmationCallbackQuery,
  deps: TelegramCompactConfirmationCallbackDeps<TContext>,
  confirmation?: TelegramConfirmationAcceptance,
): Promise<boolean> {
  return runTelegramConfirmationCallback("compact", query, deps, confirmation, async ({ action, chatId, messageId, perform }) => {
    if (action === "cancel") {
      await perform(() => deps.editInteractiveMessage(chatId, messageId,
        "<b>🚫 Compaction cancelled.</b>", "html", { inline_keyboard: [] }));
      await perform(() => deps.answerCallbackQuery(query.id));
      return;
    }
    await perform(() => deps.editInteractiveMessage(chatId, messageId,
      TELEGRAM_COMPACTION_STARTED_TEXT, "html", { inline_keyboard: [] }));
    await perform(() => deps.answerCallbackQuery(query.id));
    const threadId = query.message?.message_thread_id;
    await perform(() => deps.runCompact(deps.ctx, chatId, messageId,
      typeof threadId === "number" ? { chatId, threadId } : { chatId }));
  });
}

export interface TelegramNewCommandDeps
  extends TelegramRuntimeEventRecorderPort, TelegramSessionBusyPorts {
  requestNewSession?: () => void;
  sendTextReply: (
    text: string,
    options?: { parseMode?: "HTML" },
  ) => Promise<void>;
}

export async function handleTelegramNewCommand(
  deps: TelegramNewCommandDeps,
): Promise<void> {
  if (isTelegramSessionBusy(deps)) {
    await deps.sendTextReply(
      formatTelegramInformationHeading(
        "⏳",
        "Cannot start a new session while Pi or the Telegram queue is busy. Wait for queued turns to finish or send /abort first.",
      ),
      { parseMode: "HTML" },
    );
    return;
  }
  if (!deps.requestNewSession) {
    await deps.sendTextReply(
      formatTelegramInformationHeading(
        "🚫",
        "Session replacement is unavailable in this Pi runtime.",
      ),
      { parseMode: "HTML" },
    );
    return;
  }
  deps.requestNewSession();
}

export async function handleTelegramCompactCommand(
  deps: TelegramCompactCommandDeps,
): Promise<void> {
  if (isTelegramSessionBusy(deps)) {
    await deps.sendTextReply(
      formatTelegramInformationHeading(
        "⏳",
        "Cannot compact while Pi or the Telegram queue is busy. Wait for queued turns to finish or send /abort first.",
      ),
      { parseMode: "HTML" },
    );
    return;
  }
  deps.setCompactionInProgress(true);
  deps.updateStatus();
  deps.startTypingLoop?.();
  // Pi does not await completion callbacks. A lost notice ACK cannot undo compaction or justify a resend.
  const notify = async (text: string) => {
    try {
      await deps.sendTextReply(text, { parseMode: "HTML" });
    } catch (error) {
      deps.recordRuntimeEvent?.("compact-notice", error);
    }
  };
  try {
    deps.compact({
      onComplete: () => {
        deps.stopTypingLoop?.();
        deps.setCompactionInProgress(false);
        deps.updateStatus();
        dispatchNextQueuedTelegramTurnAfterCompact(deps);
        void notify(TELEGRAM_COMPACTION_COMPLETED_TEXT);
      },
      onError: (error) => {
        deps.stopTypingLoop?.();
        deps.setCompactionInProgress(false);
        deps.updateStatus();
        dispatchNextQueuedTelegramTurnAfterCompact(deps);
        deps.recordRuntimeEvent?.("compact", error);
        void notify(formatTelegramInformationHeading("⚠️", formatTelegramCompactionFailure(error)));
      },
    });
  } catch (error) {
    deps.stopTypingLoop?.();
    deps.setCompactionInProgress(false);
    deps.updateStatus();
    deps.recordRuntimeEvent?.("compact", error);
    await deps.sendTextReply(
      formatTelegramInformationHeading(
        "⚠️",
        formatTelegramCompactionFailure(error),
      ),
      { parseMode: "HTML" },
    );
    return;
  }
  if (!deps.suppressStartNotice) {
    await deps.sendTextReply(TELEGRAM_COMPACTION_STARTED_TEXT, {
      parseMode: "HTML",
    });
  }
}

export async function handleTelegramModelCommand<TContext>(deps: {
  ctx: TContext;
  openModelMenu: (ctx: TContext) => Promise<void>;
}): Promise<void> {
  try {
    await deps.openModelMenu(deps.ctx);
  } catch (error) {
    if (!isPiStaleContextError(error)) throw error;
  }
}

export async function executeTelegramCommandAction<TMessage, TContext>(
  action: TelegramCommandAction,
  message: TMessage,
  ctx: TContext,
  deps: TelegramCommandActionDeps<TMessage, TContext>,
  commandArgs = "",
): Promise<boolean> {
  switch (action.kind) {
    case "ignore":
      return false;
    case "stop":
      await deps.handleStop(message, ctx);
      return true;
    case "name":
      await deps.handleName(message, ctx, commandArgs);
      return true;
    case "new":
      await deps.handleNew(message, ctx);
      return true;
    case "leader":
      if (!commandArgs) await deps.handleLeader?.(message, ctx);
      return true;
    case "reload":
      if (!deps.handleReload || commandArgs) return false;
      await deps.handleReload(message, ctx);
      return true;
    case "quit":
      if (!deps.handleQuit) return false;
      await deps.handleQuit(message, ctx);
      return true;
    case "abort":
      await deps.handleAbort(message, ctx);
      return true;
    case "next":
      await deps.handleNext(message, ctx);
      return true;
    case "continue":
      await deps.handleContinue(message, ctx);
      return true;
    case "queue":
      await deps.handleQueue(message, ctx);
      return true;
    case "compact":
      await deps.handleCompact(message, ctx);
      return true;
    case "model":
      await deps.handleModel(message, ctx);
      return true;
    case "thinking":
      await deps.handleThinking(message, ctx);
      return true;
    case "settings":
      if (!deps.handleSettings) return false;
      await deps.handleSettings(message, ctx);
      return true;
    case "access":
    case "allow":
    case "revoke":
    case "block":
    case "unblock":
    case "group":
      if (!deps.handleAccessCommand) return false;
      await deps.handleAccessCommand(action.kind, message, ctx, commandArgs);
      return true;
    case "help":
      await deps.handleHelp(message, action.commandName, ctx);
      return true;
  }
}

export interface TelegramCommandHandlerTargetRuntimeDeps<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>
  extends
    Omit<
      TelegramCommandRuntimeDeps<TMessage, TContext>,
      | "enqueueControlItem"
      | "showStatus"
      | "openModelMenu"
      | "openSettingsMenu"
      | "sendTextReply"
      | "registerBotCommands"
    >,
    Omit<TelegramCommandTargetQueueRuntimeDeps<TContext>, "createControlItem">,
    TelegramBotCommandRegistrationDeps {
  allocateItemOrder: () => number;
  allocateControlOrder: () => number;
}

export function createTelegramCommandHandlerTargetRuntime<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  deps: TelegramCommandHandlerTargetRuntimeDeps<TMessage, TContext>,
): ReturnType<typeof createTelegramCommandHandler<TMessage, TContext>> {
  const commandTargetRuntime = createTelegramCommandTargetQueueRuntime<
    TMessage,
    TContext
  >({
    createControlItem: createTelegramControlItemBuilder<TContext>({
      allocateItemOrder: deps.allocateItemOrder,
      allocateControlOrder: deps.allocateControlOrder,
    }),
    appendControlItem: deps.appendControlItem,
    dispatchNextQueuedTelegramTurn: deps.dispatchNextQueuedTelegramTurn,
    getReplyTarget: deps.getReplyTarget,
    getAdmissionScope: deps.getAdmissionScope,
    getAdmissionJournalBinding: deps.getAdmissionJournalBinding,
    onControlQueued: deps.onControlQueued,
    showStatus: deps.showStatus,
    openModelMenu: deps.openModelMenu,
    openSettingsMenu: deps.openSettingsMenu,
    sendTextReply: deps.sendTextReply,
  });
  return createTelegramCommandHandler({
    assertExecutionCurrent: deps.assertExecutionCurrent,
    hasAbortHandler: deps.hasAbortHandler,
    clearPendingModelSwitch: deps.clearPendingModelSwitch,
    hasQueuedTelegramItems: deps.hasQueuedTelegramItems,
    clearQueuedTelegramItems: deps.clearQueuedTelegramItems,
    setFoldQueuedPromptsIntoHistory: deps.setFoldQueuedPromptsIntoHistory,
    abortCurrentTurn: deps.abortCurrentTurn,
    isIdle: deps.isIdle,
    hasPendingMessages: deps.hasPendingMessages,
    hasActiveTelegramTurn: deps.hasActiveTelegramTurn,
    hasDispatchPending: deps.hasDispatchPending,
    isCompactionInProgress: deps.isCompactionInProgress,
    setCompactionInProgress: deps.setCompactionInProgress,
    updateStatus: deps.updateStatus,
    isContextActive: deps.isContextActive,
    beginCommandEffectWork: deps.beginCommandEffectWork,
    dispatchNextQueuedTelegramTurn: deps.dispatchNextQueuedTelegramTurn,
    requestNextDispatchAnnouncement: deps.requestNextDispatchAnnouncement,
    markActiveTurnNextAbortAnnouncement:
      deps.markActiveTurnNextAbortAnnouncement,
    cancelNextTransitionAnnouncements: deps.cancelNextTransitionAnnouncements,
    startTypingLoop: deps.startTypingLoop,
    stopTypingLoop: deps.stopTypingLoop,
    enqueueContinueTurn: deps.enqueueContinueTurn,
    heldTurn: deps.heldTurn,
    compact: deps.compact,
    requestLeadership: deps.requestLeadership,
    requestNewSession: deps.requestNewSession,
    sendInteractiveMessage: deps.sendInteractiveMessage,
    confirmations: deps.confirmations,
    enqueueControlItem: commandTargetRuntime.enqueueControlItem,
    showStatus: commandTargetRuntime.showStatus,
    openModelMenu: commandTargetRuntime.openModelMenu,
    openThinkingMenu: deps.openThinkingMenu,
    openQueueMenu: deps.openQueueMenu,
    openSettingsMenu: commandTargetRuntime.openSettingsMenu,
    accessControls: deps.accessControls,
    getBotUsername: deps.getBotUsername,
    handleForumBootstrap: deps.handleForumBootstrap,
    getAllowedUserId: deps.getAllowedUserId,
    registerBotCommands: createTelegramBotCommandRegistrar({
      setMyCommands: deps.setMyCommands,
    }),
    validateThreadName: deps.validateThreadName,
    renameCurrentThread: deps.renameCurrentThread,
    openThreadNameDialog: deps.openThreadNameDialog,
    sendTextReply: commandTargetRuntime.sendTextReply,
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
}

/** Released exact-source admission for one selected command: source/recipient lifetimes and one completion report. */
export interface TelegramSelectedCommandAdmission {
  assertSourceCurrent(): void;
  /** Independent exact recipient/target lifetime, including inside captured menu transport adapters. */
  assertRecipientCurrent(): void;
  reportCompleted(): boolean;
  /** Optional recipient release barrier after acceptance; rejection suppresses effects without replay. */
  beforeEffects?(): Promise<void>;
}

/**
 * Captures admission ports now and checks source → execution → recipient; `strict` rechecks the source after the
 * recipient, for owners whose effects outlive one synchronous step.
 */
function createSelectedSemanticGuard(
  admission: TelegramSelectedCommandAdmission,
  assertExecution: () => void,
  strict: boolean,
): () => void {
  const assertSourceCurrent = admission.assertSourceCurrent,
    assertRecipientCurrent = admission.assertRecipientCurrent;
  return () => {
    assertSourceCurrent();
    assertExecution();
    assertRecipientCurrent();
    if (!strict) return;
    assertSourceCurrent();
    assertExecution();
  };
}

/** Wrap one synchronous command effect between semantic checks. */
function guardSelectedEffect(assertCurrent: () => void) {
  return <TArgs extends unknown[], TResult>(
      effect: (...args: TArgs) => TResult,
    ) =>
    (...args: TArgs): TResult => {
      assertCurrent();
      const result = effect(...args);
      assertCurrent();
      return result;
    };
}

/** One issuance only: later calls return false without assertions or effects, never replay. */
function issueSelectedOnce(
  assertCurrent: () => void,
  run: () => Promise<boolean>,
): () => Promise<boolean> {
  let issued = false;
  return async () => {
    if (issued) return false;
    assertCurrent();
    issued = true;
    return run();
  };
}

/** Body-free reply anchor: chat, message and Thread only, never the original's admission symbols. */
function copySelectedReplyAnchor<
  TMessage extends TelegramCommandRuntimeMessage,
>(original: TMessage): TMessage {
  return {
    chat: { ...original.chat },
    message_id: original.message_id,
    message_thread_id: original.message_thread_id,
  } as TMessage;
}

function copySelectedMenuCarrier<
  TMessage extends TelegramCommandRuntimeMessage,
>(original: TMessage): TMessage {
  const message = Object.fromEntries(
    Object.entries(original).filter(
      ([key]) => key !== "pi_telegram_source_update_id",
    ),
  ) as TMessage;
  message.chat = { ...original.chat };
  return message;
}

export function createTelegramCommandHandler<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(deps: TelegramCommandRuntimeDeps<TMessage, TContext>) {
  const handle = async (
    commandName: string | undefined,
    message: TMessage,
    ctx: TContext,
    commandArgs?: string,
  ): Promise<boolean> => {
    return handleTelegramCommandRuntime(
      commandName,
      message,
      ctx,
      deps,
      commandArgs,
    );
  };
  // Shared held-plan core: binds the exact saved carrier once and fences source, completion and owner ports.
  type HeldExecution = {
    message: TMessage;
    carrier?: TMessage;
    source?: TelegramDeferredSourceEvidence;
    queue?: TelegramDeferredQueueAdmissionPreparation;
    command: ParsedTelegramCommand;
    reportCompleted(): boolean;
    assertSemantic(): void;
    assertRecipient: () => void;
  };
  type HeldQueueRecord = {
    ctx: TContext;
    signal: AbortSignal;
    receipt: TelegramQueueAdmissionReceiptLike;
    queue: TelegramDeferredQueueAdmissionPreparation;
    completionSha256: string;
    current(): boolean;
  };
  const heldQueueReceipts = new Map<string, HeldQueueRecord | null>();
  const heldQueueOwners = new WeakSet<AbortSignal>();
  const watchHeldQueueOwner = (signal: AbortSignal) => {
    if (heldQueueOwners.has(signal)) return;
    addAbortListener(signal, () => {
      // Native owner end is irreversible; keep refusal identity, not its context/carrier closures or a fallback grant.
      for (const [id, record] of heldQueueReceipts)
        if (record?.signal === signal) heldQueueReceipts.set(id, null);
    });
    heldQueueOwners.add(signal);
  };
  type HeldPlan = {
    completion: "before-effect" | "after-semantics" | "queue-receipt";
    effect?: keyof TelegramHeldCommandEffects<TContext>;
    template?: true;
    available?(): boolean;
    prepare(
      ctx: TContext,
      effects?: TelegramHeldCommandEffects<TContext>,
      command?: ParsedTelegramCommand,
      replyDelivery?: "inline" | "detached",
    ):
      | {
          captured: typeof deps;
          portsCurrent(): boolean;
          run(input: HeldExecution): Promise<boolean>;
          inspectQueuedCompletion?():
            TelegramDeferredSourceEvidence | undefined;
        }
      | undefined;
  };
  const prepareHeldSelectedCommand = (
    name: string,
    readiness: TelegramLiveSourceCompletionReadiness,
    admission: TelegramHeldCommandAdmission,
    captured: typeof deps,
    portsCurrent: () => boolean,
    completion: HeldPlan["completion"],
    run: (input: HeldExecution) => Promise<boolean>,
    inspectQueuedCompletion?: () => TelegramDeferredSourceEvidence | undefined,
  ): TelegramPreparedHeldCommand | undefined => {
    const snapshot = readiness.snapshot,
      raw = snapshot.update.message,
      target = { ...admission.target };
    const bind = readiness.bindCarrier,
      isCurrent = readiness.isCurrent,
      assertSource = admission.assertSourceCurrent,
      assertBeforeExecution = admission.assertBeforeExecution,
      assertRecipient = admission.assertRecipientCurrent;
    if (
      typeof bind !== "function" ||
      typeof isCurrent !== "function" ||
      typeof assertSource !== "function" ||
      typeof assertRecipient !== "function" ||
      !isCurrent.call(readiness) ||
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(snapshot.update).some(
        (key) => !["update_id", "message"].includes(key),
      )
    )
      return undefined;
    const value = raw as Record<string, unknown>,
      chat = value.chat as TMessage["chat"] | undefined,
      from = value.from as TMessage["from"] | undefined;
    if (typeof captured.getAllowedUserId !== "function") return undefined;
    const command =
        typeof value.text === "string"
          ? parseTelegramCommand(value.text)
          : undefined,
      operator = captured.getAllowedUserId();
    if (
      !command ||
      !chat ||
      !from ||
      !isTelegramSelectedHeldOriginal(snapshot.update, target, operator, name)
    )
      return undefined;
    const source = { ...snapshot.source },
      preparedCommand = { ...command };
    const message = {
      ...structuredClone(value),
      chat: { ...chat },
      message_thread_id: target.threadId,
    } as TMessage;
    delete message.pi_telegram_source_update_id;
    let bound:
        | {
            carrier: unknown;
            completion: TelegramDeferredSourceCompletionPreparation;
            ports: Pick<
              TelegramDeferredSourceCompletionPreparation,
              "isCurrent" | "reportCompleted" | "inspectCompletion"
            >;
          }
        | undefined,
      issued = false;
    const ownerCurrent = () =>
      portsCurrent() &&
      readiness.bindCarrier === bind &&
      readiness.isCurrent === isCurrent &&
      isCurrent.call(readiness) &&
      captured.getAllowedUserId() === operator;
    const completionCurrent = () =>
      !!bound &&
      Object.entries(bound.ports).every(
        ([key, port]) => Reflect.get(bound!.completion, key) === port,
      ) &&
      bound.ports.isCurrent.call(bound.completion);
    const assertSourceCurrent = () => {
      assertSource.call(admission);
      if (!ownerCurrent() || !completionCurrent() || !bound)
        throw new Error(`Held ${name} source owner is unavailable.`);
      captured.assertExecutionCurrent?.(bound.carrier as TMessage);
      const current = inspectTelegramDeferredSource(bound.carrier);
      if (
        !current ||
        current.updateId !== source.updateId ||
        current.journalBindingKey !== source.journalBindingKey ||
        current.sourceSha256 !== source.sourceSha256 ||
        !ownerCurrent() ||
        !completionCurrent()
      )
        throw new Error(`Held ${name} original changed.`);
    };
    return {
      get source() {
        return { ...source };
      },
      get command() {
        return { ...preparedCommand };
      },
      bindCarrier(value) {
        if (!ownerCurrent()) return false;
        if (bound) return value === bound.carrier && completionCurrent();
        const completion = bind.call(readiness, value);
        if (
          !completion ||
          completion.source.updateId !== source.updateId ||
          completion.source.journalBindingKey !== source.journalBindingKey ||
          completion.source.sourceSha256 !== source.sourceSha256 ||
          !ownerCurrent()
        )
          return false;
        const ports = {
          isCurrent: completion.isCurrent,
          reportCompleted: completion.reportCompleted,
          inspectCompletion: completion.inspectCompletion,
        };
        if (Object.values(ports).some((port) => typeof port !== "function"))
          return false;
        bound = { carrier: value, completion, ports };
        return completionCurrent();
      },
      async execute() {
        if (issued) return false;
        assertSourceCurrent();
        if (assertBeforeExecution) {
          const proof = assertBeforeExecution.call(admission);
          if (proof) await proof;
          if (issued) return false;
        } else assertRecipient.call(admission);
        assertSourceCurrent();
        issued = true;
        if (
          completion === "before-effect" &&
          !bound!.ports.reportCompleted.call(bound!.completion)
        )
          return false;
        return run({
          message,
          carrier: bound!.carrier as TMessage,
          source: { ...source },
          command: { ...preparedCommand },
          assertRecipient,
          reportCompleted: () =>
            bound!.ports.reportCompleted.call(bound!.completion),
          assertSemantic() {
            assertSourceCurrent();
            if (completion === "after-semantics") {
              assertRecipient.call(admission, "semantic");
              assertSourceCurrent();
            } else assertRecipient.call(admission);
          },
        });
      },
      inspectCompletion() {
        return ownerCurrent() && completionCurrent()
          ? completion === "queue-receipt"
            ? inspectQueuedCompletion?.()
            : bound!.ports.inspectCompletion.call(bound!.completion)
          : undefined;
      },
    };
  };
  const prepareHeldReplyPlan = (
    ctx: TContext,
    effects: TelegramHeldCommandEffects<TContext>,
    run: (
      captured: typeof deps,
      semantic: ReturnType<typeof guardSelectedEffect>,
      complete: () => void,
      reply: (text: string, options?: { parseMode?: "HTML" }) => Promise<void>,
    ) => Promise<void>,
    replyDelivery: "inline" | "detached" = "detached",
  ) => {
    const send = effects.sendTextReply!,
      captured = { ...deps };
    return {
      captured,
      portsCurrent: () => effects.sendTextReply === send,
      async run(input: HeldExecution) {
        const semantic = guardSelectedEffect(input.assertSemantic);
        const complete = () => {
          input.assertSemantic();
          if (!input.reportCompleted())
            throw new Error(
              `Held ${input.command.name} source completion refused.`,
            );
          input.assertRecipient();
        };
        await run(captured, semantic, complete, async (text, options) => {
          complete();
          const deliver = async () => {
            input.assertRecipient();
            await send.call(
              effects,
              input.message.chat.id,
              input.message.message_id,
              text,
              {
                ...options,
                target: {
                  chatId: input.message.chat.id,
                  threadId: input.message.message_thread_id!,
                },
                assertAuthority: input.assertRecipient,
              },
            );
            input.assertRecipient();
          };
          // Transport waiting never changes the already reported semantic completion or licenses another effect.
          if (replyDelivery === "inline") await deliver();
          else
            scheduleTelegramCommandEffect(
              ctx,
              input.command.name,
              "selected-reply",
              captured,
              deliver,
              input.assertRecipient,
            );
        });
        return true;
      },
    };
  };
  const prepareHeldQueuePlan = (
    ctx: TContext,
    template?: {
      command: ParsedTelegramCommand;
      expanded: string;
      isCurrent(): boolean;
    },
  ) => {
    const captured = { ...deps },
      owner = captured.heldTurn!,
      enqueue = owner.enqueue;
    let retained: HeldQueueRecord | undefined;
    const portsCurrent = () =>
      deps.heldTurn === owner &&
      owner.enqueue === enqueue &&
      (!template || template.isCurrent()) &&
      deps.heldTurn === owner &&
      owner.enqueue === enqueue;
    return {
      captured,
      portsCurrent,
      async run(input: HeldExecution) {
        input.assertSemantic();
        if (template && !isDeepStrictEqual(input.command, template.command))
          return false;
        const { carrier, source } = input;
        if (!carrier || !source) return false;
        const signal = getTelegramUpdateExecutionFence(carrier)?.signal;
        if (!signal || signal.aborted) return false;
        const queue =
          input.queue ?? prepareTelegramDeferredQueueAdmission(carrier);
        if (!queue || !queue.isCurrent()) return false;
        const ports = {
          isCurrent: queue.isCurrent,
          prepareCompletionScope: queue.prepareCompletionScope,
          inspectCompletion: queue.inspectCompletion,
        };
        if (Object.values(ports).some((port) => typeof port !== "function"))
          return false;
        const current = () => {
          if (
            !portsCurrent() ||
            !Object.entries(ports).every(
              ([key, value]) => Reflect.get(queue, key) === value,
            ) ||
            !ports.isCurrent.call(queue)
          )
            return false;
          try {
            input.assertRecipient();
            return portsCurrent() && ports.isCurrent.call(queue);
          } catch {
            return false;
          }
        };
        const sameTarget =
          carrier.message_thread_id === input.message.message_thread_id;
        const projected = {
          ...carrier,
          ...input.message,
          pi_telegram_source_update_id: source.updateId,
          ...(template ? { text: template.expanded, caption: undefined } : {}),
          ...(sameTarget ? {} : { message_id: 0 }),
        };
        const message = carryTelegramUpdateExecutionFence(
          carrier,
          (sameTarget
            ? projected
            : stripCrossTabTelegramReplyContext(projected)) as TMessage,
        );
        const completionSha256 = createHash("sha256")
          .update(
            JSON.stringify([
              "held-command-v1",
              randomUUID(),
              source,
              input.command,
              getTelegramCommandMessageTarget(message),
            ]),
          )
          .digest("hex");
        const admission: TelegramHeldTurnAdmission = {
          assertCurrent: input.assertSemantic,
          report(receipts) {
            input.assertSemantic();
            const receipt = receipts[0];
            if (
              retained ||
              receipts.length !== 1 ||
              !receipt ||
              receipt.queueKind !== "prompt" ||
              receipt.journalBindingKey !== source.journalBindingKey ||
              receipt.sourceUpdateIds.length !== 1 ||
              receipt.sourceUpdateIds[0] !== source.updateId ||
              heldQueueReceipts.has(receipt.receiptId) ||
              !current()
            )
              throw new Error(
                "Held command needs one exact original queue receipt.",
              );
            const expected = structuredClone(receipt);
            retained = {
              ctx,
              signal,
              receipt,
              queue,
              completionSha256,
              current: () => current() && isDeepStrictEqual(receipt, expected),
            };
            watchHeldQueueOwner(signal);
            heldQueueReceipts.set(
              receipt.receiptId,
              signal.aborted ? null : retained,
            );
            if (!reportTelegramQueueAdmission([carrier], [receipt]))
              throw new Error("Held command queue admission refused.");
          },
        };
        if (template)
          await enqueue.call(owner, message, ctx, "prompt", admission);
        else
          await handleTelegramContinueCommand(message, ctx, {
            enqueueContinueTurn: (value, context) =>
              enqueue.call(owner, value, context, "continue", admission),
          });
        return !!retained && current();
      },
      inspectQueuedCompletion() {
        if (!retained || !retained.current()) return undefined;
        const proof = retained.queue.inspectCompletion(retained.receipt);
        if (proof && retained.current()) {
          heldQueueReceipts.delete(retained.receipt.receiptId);
          return { ...proof };
        }
        return undefined;
      },
    };
  };
  // Held followers are already paired and bound. Start/help only render the menu;
  // they cannot pair an operator, bootstrap another Thread or invoke unrestricted Bot API effects.
  const heldMenuPlan: HeldPlan = {
    completion: "before-effect",
    effect: "showStatus",
    prepare(ctx, effects) {
      const scopedStatus = effects?.showStatus,
        observeRecipient = effects?.observeStatusRecipient;
      const portsCurrent = () => !effects || (
        effects.showStatus === scopedStatus && effects.observeStatusRecipient === observeRecipient
      );
      const captured = {
        ...deps,
        showStatus: scopedStatus
          ? (
              message: TMessage,
              context: TContext,
              options?: Pick<TelegramApiCallOptions, "assertAuthority">,
            ) => {
              const address = getTelegramCommandMessageTarget(message);
              return scopedStatus.call(
                effects,
                address.chatId,
                address.replyToMessageId,
                context,
                address.threadId,
                options,
              );
            }
          : deps.showStatus,
      };
      return {
        captured,
        portsCurrent,
        async run({ message, command, assertRecipient }) {
          scheduleTelegramCommandEffect(ctx, command.name, "menu-render", captured,
            () => captured.showStatus(message, ctx, { assertAuthority: assertRecipient }), assertRecipient,
            observeRecipient && { current: portsCurrent, observe: check => observeRecipient.call(effects, portsCurrent, check) });
          return true;
        },
      };
    },
  };
  const heldPlans: Record<TelegramHeldCommandName, HeldPlan> = {
    start: heldMenuPlan,
    help: heldMenuPlan,
    abort: {
      completion: "after-semantics",
      effect: "sendTextReply",
      prepare(ctx, effects, _command, delivery) {
        return prepareHeldReplyPlan(
          ctx,
          effects!,
          async (captured, semantic, _complete, reply) => {
            await handleTelegramAbortCommand({
              hasAbortHandler: semantic(captured.hasAbortHandler),
              hasActiveTelegramTurn: semantic(captured.hasActiveTelegramTurn),
              clearPendingModelSwitch: semantic(
                captured.clearPendingModelSwitch,
              ),
              cancelNextTransitionAnnouncements:
                captured.cancelNextTransitionAnnouncements &&
                semantic(captured.cancelNextTransitionAnnouncements),
              abortCurrentTurn: semantic(captured.abortCurrentTurn),
              setFoldQueuedPromptsIntoHistory: semantic(
                captured.setFoldQueuedPromptsIntoHistory,
              ),
              updateStatus: semantic(() => captured.updateStatus(ctx)),
              sendTextReply: reply,
            });
          },
          delivery,
        );
      },
    },
    stop: {
      completion: "after-semantics",
      effect: "sendTextReply",
      available: () =>
        typeof deps.cancelNextTransitionAnnouncements === "function" &&
        typeof deps.clearQueuedTelegramItems === "function",
      prepare(ctx, effects, _command, delivery) {
        return prepareHeldReplyPlan(
          ctx,
          effects!,
          async (captured, semantic, _complete, reply) => {
            await handleTelegramStopCommand({
              hasAbortHandler: semantic(captured.hasAbortHandler),
              clearPendingModelSwitch: semantic(
                captured.clearPendingModelSwitch,
              ),
              cancelNextTransitionAnnouncements: semantic(
                captured.cancelNextTransitionAnnouncements!,
              ),
              clearQueuedTelegramItems: semantic(() =>
                captured.clearQueuedTelegramItems(ctx),
              ),
              setFoldQueuedPromptsIntoHistory: semantic(
                captured.setFoldQueuedPromptsIntoHistory,
              ),
              abortCurrentTurn: semantic(captured.abortCurrentTurn),
              updateStatus: semantic(() => captured.updateStatus(ctx)),
              sendTextReply: reply,
            });
          },
          delivery,
        );
      },
    },
    next: {
      completion: "after-semantics",
      effect: "sendTextReply",
      available: () =>
        typeof deps.requestNextDispatchAnnouncement === "function" &&
        typeof deps.markActiveTurnNextAbortAnnouncement === "function",
      prepare(ctx, effects, _command, delivery) {
        return prepareHeldReplyPlan(
          ctx,
          effects!,
          async (captured, semantic, complete, reply) => {
            await handleTelegramNextCommand({
              hasAbortHandler: semantic(captured.hasAbortHandler),
              isIdle: semantic(() => captured.isIdle(ctx)),
              hasQueuedItems: semantic(captured.hasQueuedTelegramItems),
              clearPendingModelSwitch: semantic(
                captured.clearPendingModelSwitch,
              ),
              abortCurrentTurn: semantic(captured.abortCurrentTurn),
              dispatchNextQueuedTurn: semantic(() =>
                captured.dispatchNextQueuedTelegramTurn(ctx),
              ),
              requestNextDispatchAnnouncement: semantic(
                captured.requestNextDispatchAnnouncement!,
              ),
              markActiveTurnNextAbortAnnouncement: semantic(
                captured.markActiveTurnNextAbortAnnouncement!,
              ),
              clearFoldForDispatch: semantic(() =>
                captured.setFoldQueuedPromptsIntoHistory(false),
              ),
              updateStatus() {
                semantic(() => captured.updateStatus(ctx))();
                complete();
              },
              sendTextReply: reply,
            });
          },
          delivery,
        );
      },
    },
    continue: {
      completion: "queue-receipt",
      available: () => typeof deps.heldTurn?.enqueue === "function",
      prepare(ctx) {
        return prepareHeldQueuePlan(ctx);
      },
    },
  };
  const getHeldTemplatePlan = (name: string): HeldPlan | undefined => {
    const owner = deps.heldTurn,
      templates = owner?.templates,
      get = templates?.getCommands,
      expand = templates?.expand;
    if (
      !owner ||
      !templates ||
      typeof owner.enqueue !== "function" ||
      typeof get !== "function" ||
      typeof expand !== "function" ||
      getTelegramReservedCommandNames().includes(name) ||
      findTelegramExtensionCommand(name)
    )
      return undefined;
    const getIdentity = () => {
      const matching = get
        .call(templates)
        .filter((value) => value.command === name);
      const selected = matching[0];
      return matching.length === 1 &&
        selected &&
        typeof selected.path === "string" &&
        selected.path.trim()
        ? { command: selected.command, path: selected.path }
        : undefined;
    };
    let identity: ReturnType<typeof getIdentity>;
    try {
      identity = getIdentity();
    } catch {
      return undefined;
    }
    if (!identity) return undefined;
    const current = () => {
      if (
        deps.heldTurn !== owner ||
        owner.templates !== templates ||
        templates.getCommands !== get ||
        templates.expand !== expand ||
        findTelegramExtensionCommand(name)
      )
        return false;
      try {
        return (
          isDeepStrictEqual(getIdentity(), identity) &&
          deps.heldTurn === owner &&
          owner.templates === templates &&
          templates.getCommands === get &&
          templates.expand === expand &&
          !findTelegramExtensionCommand(name)
        );
      } catch {
        return false;
      }
    };
    if (!current()) return undefined;
    return {
      completion: "queue-receipt",
      template: true,
      prepare(ctx, _effects, command) {
        if (!command || command.name !== name || !current()) return undefined;
        const captured = { ...command };
        let expanded: string | undefined;
        try {
          expanded = expand.call(templates, captured.name, captured.args);
        } catch {
          return undefined;
        }
        if (typeof expanded !== "string" || !current()) return undefined;
        return prepareHeldQueuePlan(ctx, {
          command: captured,
          expanded,
          isCurrent() {
            if (!current()) return false;
            try {
              return (
                expand.call(templates, captured.name, captured.args) ===
                  expanded && current()
              );
            } catch {
              return false;
            }
          },
        });
      },
    };
  };
  const getHeldPlan = (
    name: string,
    effects?: TelegramHeldCommandEffects<TContext>,
  ): HeldPlan | undefined => {
    if (!Object.hasOwn(heldPlans, name)) return getHeldTemplatePlan(name);
    const plan = heldPlans[name as TelegramHeldCommandName];
    if (plan.available?.() === false) return undefined;
    if (
      (plan.effect &&
        effects !== undefined &&
        (!effects || typeof effects[plan.effect] !== "function")) ||
      (plan.effect === "sendTextReply" && !effects) ||
      (plan.effect === "showStatus" &&
        effects === undefined &&
        typeof deps.showStatus !== "function")
    )
      return undefined;
    return plan;
  };
  const prepareSelectedPlan = (
    command: ParsedTelegramCommand,
    messages: readonly TMessage[],
    ctx: TContext,
    admission: TelegramSelectedCommandAdmission,
  ): (() => Promise<boolean>) | undefined => {
    const original = messages[0];
    if (
      !["abort", "stop", "next"].includes(command.name) ||
      messages.length !== 1 ||
      !original ||
      typeof admission.assertSourceCurrent !== "function" ||
      typeof admission.assertRecipientCurrent !== "function" ||
      typeof admission.reportCompleted !== "function"
    )
      return undefined;
    const captured = { ...deps },
      parsed = { ...command },
      message = copySelectedReplyAnchor(original);
    const assertRecipientCurrent = admission.assertRecipientCurrent,
      report = admission.reportCompleted,
      beforeEffects = admission.beforeEffects;
    const effects: TelegramHeldCommandEffects<TContext> = {
      async sendTextReply(_chat, _anchor, text, options) {
        await captured.sendTextReply(message, text, {
          parseMode: options.parseMode,
          assertAuthority: options.assertAuthority,
        });
      },
    };
    const plan = getHeldPlan(parsed.name, effects);
    if (
      !plan ||
      plan.completion === "queue-receipt" ||
      typeof captured.sendTextReply !== "function"
    )
      return undefined;
    const prepared = plan.prepare(ctx, effects, parsed, "inline");
    if (!prepared) return undefined;
    const semantic = createSelectedSemanticGuard(
      admission,
      () => captured.assertExecutionCurrent?.(original),
      plan.completion === "before-effect",
    );
    const assertCurrent = () => {
      semantic();
      if (!prepared.portsCurrent())
        throw new Error(`Selected ${parsed.name} plan owner is unavailable.`);
    };
    return issueSelectedOnce(assertCurrent, async () => {
      if (plan.completion === "before-effect") {
        if (!report.call(admission)) return false;
        if (beforeEffects) await beforeEffects();
        assertRecipientCurrent();
      }
      return prepared.run({
        message,
        command: parsed,
        assertSemantic: assertCurrent,
        assertRecipient: assertRecipientCurrent,
        reportCompleted: () => report.call(admission),
      });
    });
  };
  const prepareSelectedHelp =
    (name: "start" | "help") =>
    (
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<boolean>) | undefined => {
      const original = messages[0];
      if (
        command.name !== name ||
        messages.length !== 1 ||
        !original ||
        !isPrivateTelegramCommandMessage(original) ||
        original.from?.id === undefined ||
        original.from.is_bot
      )
        return undefined;
      const captured = { ...deps },
        userId = original.from.id;
      if (captured.getAllowedUserId() !== userId) return undefined;
      const message = {
        ...copySelectedReplyAnchor(original),
        from: { ...original.from },
      };
      const assertRecipientCurrent = admission.assertRecipientCurrent,
        reportCompleted = admission.reportCompleted,
        beforeEffects = admission.beforeEffects;
      const assertAdmissionCurrent = createSelectedSemanticGuard(
        admission,
        () => captured.assertExecutionCurrent?.(original),
        false,
      );
      const assertSemanticCurrent = () => {
        assertAdmissionCurrent();
        if (captured.getAllowedUserId() !== userId)
          throw new Error(
            `Selected ${name} operator authority is unavailable.`,
          );
      };
      return issueSelectedOnce(assertSemanticCurrent, () =>
        handleTelegramHelpCommand(
          name,
          message,
          ctx,
          captured,
          { assertSemanticCurrent, assertRecipientCurrent, reportCompleted, beforeEffects },
        ),
      );
    };
  const prepareSelectedConfirmation =
    (name: "new" | "compact") =>
    (
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<boolean>) | undefined => {
      const original = messages[0],
        captured = { ...deps };
      if (
        command.name !== name ||
        messages.length !== 1 ||
        !original ||
        !captured.sendInteractiveMessage ||
        !captured.confirmations
      )
        return undefined;
      const target = getTelegramCommandMessageTarget(original);
      const assertRecipientCurrent = admission.assertRecipientCurrent,
        reportCompleted = admission.reportCompleted;
      const openConfirmation =
        name === "new"
          ? openTelegramNewConfirmation
          : openTelegramCompactConfirmation;
      const assertSemanticCurrent = createSelectedSemanticGuard(
        admission,
        () => captured.assertExecutionCurrent?.(original),
        true,
      );
      return issueSelectedOnce(assertSemanticCurrent, async () => {
        if (!reportCompleted()) return false;
        assertRecipientCurrent();
        scheduleTelegramCommandEffect(
          ctx,
          name,
          "confirmation-render",
          captured,
          () =>
            openConfirmation(
              target,
              { sendInteractiveMessage: captured.sendInteractiveMessage!, confirmations: captured.confirmations },
              assertRecipientCurrent,
            ),
          assertRecipientCurrent,
        );
        return true;
      });
    };
  return Object.assign(handle, {
    /** Command-only producer execution; Routing must supply the captured plan and released exact-source authority. */
    prepareSelectedExtensionCommand(
      prepared: NonNullable<
        Awaited<ReturnType<typeof prepareTelegramSelectedExtensionCommand>>
      >,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<void>) | undefined {
      const original = messages[0],
        captured = { ...deps },
        plan = prepared.plan;
      if (
        messages.length !== 1 ||
        !original ||
        plan.kind !== "command-only" ||
        typeof captured.sendTextReply !== "function" ||
        typeof admission.reportCompleted !== "function"
      )
        return undefined;
      const execute = plan.execute,
        assertRegistrationCurrent = prepared.assertRegistrationCurrent;
      const assertSourceCurrent = admission.assertSourceCurrent,
        recipientCurrent = admission.assertRecipientCurrent;
      const reportCompleted = admission.reportCompleted;
      // Only a body-free fixed recipient/anchor enters detached delivery, never the original's admission symbols.
      const message = copySelectedReplyAnchor(original);
      const assertRecipientCurrent = () => {
        if (captured.isContextActive?.(ctx) === false)
          throw new Error("Selected extension context changed.");
        assertRegistrationCurrent();
        recipientCurrent();
        assertRegistrationCurrent();
        if (captured.isContextActive?.(ctx) === false)
          throw new Error("Selected extension context changed.");
      };
      const assertCurrent = () => {
        assertSourceCurrent();
        captured.assertExecutionCurrent?.(original);
        assertRecipientCurrent();
        assertSourceCurrent();
        captured.assertExecutionCurrent?.(original);
      };
      try {
        assertCurrent();
      } catch {
        return undefined;
      }
      let issued = false,
        reportAttempted = false;
      const execution: SelectedCommandExecution = Object.freeze({
        assertCurrent,
        reportCompleted() {
          if (!issued || reportAttempted) return false;
          // Lost/refused reports never authorize another completion attempt or producer execution.
          reportAttempted = true;
          assertCurrent();
          return reportCompleted();
        },
        reply(text: string) {
          assertRecipientCurrent();
          if (typeof text !== "string")
            throw new Error("Selected extension reply requires text.");
          scheduleTelegramCommandEffect(
            ctx,
            "extension",
            "selected-reply",
            captured,
            () =>
              captured.sendTextReply(message, text, {
                assertAuthority: assertRecipientCurrent,
              }),
            assertRecipientCurrent,
          );
        },
      });
      return async () => {
        if (issued) return;
        issued = true;
        assertCurrent();
        await execute(execution);
        // Return, rejection and reply delivery are deliberately not semantic completion reports.
      };
    },
    /** Selected help/start require the existing authenticated owner; cold pairing remains ordinary first contact. */
    prepareSelectedStartCommand: prepareSelectedHelp("start"),
    prepareSelectedHelpCommand: prepareSelectedHelp("help"),
    /** Selected new handles only confirmation; the later authenticated callback owns replacement admission. */
    prepareSelectedNewCommand: prepareSelectedConfirmation("new"),
    /** Selected compaction handles only confirmation; the later authenticated callback owns actual compaction. */
    prepareSelectedCompactCommand: prepareSelectedConfirmation("compact"),
    /** Bare naming completes only after the exact dialog owner confirms current publication, not delivery alone. */
    prepareSelectedNameDialogCommand(
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<boolean>) | undefined {
      const original = messages[0],
        captured = { ...deps };
      if (
        command.name !== "name" ||
        command.args.trim() ||
        messages.length !== 1 ||
        !original ||
        !captured.openThreadNameDialog
      )
        return undefined;
      const message = copySelectedReplyAnchor(original);
      const assertSourceCurrent = admission.assertSourceCurrent,
        assertRecipientCurrent = admission.assertRecipientCurrent;
      const reportCompleted = admission.reportCompleted;
      const assertSemanticCurrent = createSelectedSemanticGuard(
        admission,
        () => captured.assertExecutionCurrent?.(original),
        true,
      );
      return issueSelectedOnce(assertSemanticCurrent, async () => {
        const publication = await captured.openThreadNameDialog!(message, ctx, {
          assertSemanticCurrent,
          assertRecipientCurrent,
        });
        assertSemanticCurrent();
        const assertPublished = publication?.assertPublished;
        if (typeof assertPublished !== "function")
          throw new Error("Selected name dialog publication is unconfirmed.");
        assertPublished();
        assertSemanticCurrent();
        assertPublished();
        assertSourceCurrent();
        captured.assertExecutionCurrent?.(original);
        if (!reportCompleted())
          throw new Error("Selected name source completion refused.");
        return true;
      });
    },
    /** Explicit naming retains source authority until its owner result; bare dialogs use their own publication leaf. */
    prepareSelectedNameCommand(
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<boolean>) | undefined {
      const original = messages[0],
        threadName = command.args.trim(),
        captured = { ...deps };
      if (
        command.name !== "name" ||
        messages.length !== 1 ||
        !original ||
        !threadName ||
        !captured.renameCurrentThread
      )
        return undefined;
      const message = copySelectedReplyAnchor(original);
      const assertRecipientCurrent = admission.assertRecipientCurrent,
        reportCompleted = admission.reportCompleted;
      const assertSemanticCurrent = createSelectedSemanticGuard(
        admission,
        () => captured.assertExecutionCurrent?.(original),
        true,
      );
      return issueSelectedOnce(assertSemanticCurrent, async () => {
        await handleTelegramNameCommand(message, ctx, threadName, captured, {
          assertSemanticCurrent,
          assertRecipientCurrent,
          reportCompleted,
        });
        return true;
      });
    },
    /** Genuine leader originals capture their warm queue owner before release; no hold copy or semantic-completion report. */
    prepareSelectedQueueCommand(
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramHeldCommandAdmission,
    ): Omit<TelegramPreparedHeldCommand, "bindCarrier"> | undefined {
      const original = messages[0],
        parsed = { ...command };
      if (
        messages.length !== 1 ||
        !original ||
        typeof admission.assertSourceCurrent !== "function" ||
        typeof admission.assertRecipientCurrent !== "function"
      )
        return undefined;
      const raw =
          Reflect.get(original, "text") ?? Reflect.get(original, "caption"),
        operator = deps.getAllowedUserId();
      const actual =
        typeof raw === "string" ? parseTelegramCommand(raw) : undefined;
      if (
        !isDeepStrictEqual(actual, parsed) ||
        typeof operator !== "number" ||
        original.chat.type !== "private" ||
        original.chat.id !== operator ||
        original.from?.id !== operator ||
        original.from.is_bot ||
        admission.target.chatId !== operator ||
        !Number.isSafeInteger(admission.target.threadId) ||
        admission.target.threadId < 1
      )
        return undefined;
      const plan = getHeldPlan(parsed.name);
      if (!plan || plan.completion !== "queue-receipt") return undefined;
      const source = inspectTelegramDeferredSource(original),
        queue = prepareTelegramDeferredQueueAdmission(original);
      if (!source || source.completionSha256 || !queue?.isCurrent())
        return undefined;
      const prepared = plan.prepare(ctx, undefined, parsed);
      if (!prepared) return undefined;
      const target = { ...admission.target },
        originalProjection = structuredClone(copySelectedMenuCarrier(original));
      const message = structuredClone(originalProjection);
      message.message_thread_id = target.threadId;
      const assertSource = admission.assertSourceCurrent,
        assertRecipient = admission.assertRecipientCurrent;
      const assertCurrent = () => {
        assertSource.call(admission);
        prepared.captured.assertExecutionCurrent?.(original);
        assertRecipient.call(admission);
        if (
          deps.getAllowedUserId() !== operator ||
          !queue.isCurrent() ||
          !prepared.portsCurrent() ||
          !isDeepStrictEqual(
            copySelectedMenuCarrier(original),
            originalProjection,
          ) ||
          !isDeepStrictEqual(inspectTelegramDeferredSource(original), source)
        )
          throw new Error("Selected queue command source/owner changed.");
        assertSource.call(admission);
        prepared.captured.assertExecutionCurrent?.(original);
      };
      const execute = issueSelectedOnce(assertCurrent, async () => {
        const release = acquireTelegramUpdateRouting(original);
        try {
          assertCurrent();
          return await prepared.run({
            message,
            carrier: original,
            source: { ...source },
            queue,
            command: { ...parsed },
            assertSemantic: assertCurrent,
            assertRecipient,
            reportCompleted() {
              throw new Error(
                "Queue admission cannot report semantic source removal.",
              );
            },
          });
        } finally {
          release();
        }
      });
      return {
        get source() {
          return { ...source };
        },
        get command() {
          return { ...parsed };
        },
        execute,
        inspectCompletion() {
          try {
            assertRecipient.call(admission);
            if (
              deps.getAllowedUserId() !== operator ||
              !queue.isCurrent() ||
              !prepared.portsCurrent()
            )
              return undefined;
            const proof = prepared.inspectQueuedCompletion?.();
            assertRecipient.call(admission);
            return deps.getAllowedUserId() === operator &&
              queue.isCurrent() &&
              prepared.portsCurrent()
              ? proof
              : undefined;
          } catch {
            return undefined;
          }
        },
      };
    },
    /** Selected leaders reuse registry semantics; native source/recipient admission and inline transport remain role-owned. */
    prepareSelectedCommand: prepareSelectedPlan,
    /** Existing native publication boundary; unrelated/legacy receipts keep their ordinary owner. */
    prepareHeldQueueReceipt: ((
      receipt,
      queueOwner,
      context,
      isWorkerCurrent,
    ) => {
      const record = heldQueueReceipts.get(receipt.receiptId);
      if (record === null)
        throw new Error("Held queue receipt publication authority changed.");
      if (!record) return undefined;
      if (
        context !== record.ctx ||
        !isWorkerCurrent() ||
        !record.current() ||
        !isDeepStrictEqual(record.receipt, receipt)
      )
        throw new Error("Held queue receipt publication authority changed.");
      const scope = record.queue.prepareCompletionScope(
        record.receipt,
        queueOwner,
        record.completionSha256,
      );
      if (!scope || !isWorkerCurrent() || !record.current())
        throw new Error("Held queue receipt original scope is unavailable.");
      return [scope];
    }) satisfies NonNullable<
      TelegramUpdateWorkerRuntimeDeps<TContext>["beforeQueueReceiptPublished"]
    >,
    /** Pure registry/effect availability; never reads a source or activates future recipient authority. */
    canPrepareHeldCommand(
      name: string,
      effects?: TelegramHeldCommandEffects<TContext>,
    ): boolean {
      return getHeldPlan(name, effects) !== undefined;
    },
    /** Compile one registry plan from a saved original; no admission, recipient activation or update-handler replay. */
    prepareHeldCommand(
      name: string,
      readiness: TelegramLiveSourceCompletionReadiness,
      ctx: TContext,
      admission: TelegramHeldCommandAdmission,
      effects?: TelegramHeldCommandEffects<TContext>,
    ): TelegramPreparedHeldCommand | undefined {
      const plan = getHeldPlan(name, effects);
      if (!plan) return undefined;
      const value = plan.template
        ? readiness.snapshot.update.message
        : undefined;
      const command =
        value &&
        typeof value === "object" &&
        typeof Reflect.get(value, "text") === "string"
          ? parseTelegramCommand(Reflect.get(value, "text"))
          : undefined;
      const prepared = plan.prepare(ctx, effects, command);
      if (!prepared) return undefined;
      return prepareHeldSelectedCommand(
        name,
        readiness,
        admission,
        prepared.captured,
        prepared.portsCurrent,
        plan.completion,
        prepared.run,
        prepared.inspectQueuedCompletion,
      );
    },
    /** Warm menu-only issuance; completion reporting is not a receipt or a durable removal ACK. */
    prepareSelectedMenuCommand(
      command: ParsedTelegramCommand,
      messages: readonly TMessage[],
      ctx: TContext,
      admission: TelegramSelectedCommandAdmission,
    ): (() => Promise<boolean>) | undefined {
      const action = buildTelegramCommandAction(command.name);
      if (
        messages.length !== 1 ||
        !messages[0] ||
        !getTelegramSelectedMenuName(action) ||
        (action.kind === "settings" && !deps.openSettingsMenu)
      )
        return undefined;
      const original = messages[0],
        name = command.name,
        args = command.args;
      if (
        typeof admission.assertSourceCurrent !== "function" ||
        typeof admission.assertRecipientCurrent !== "function" ||
        typeof admission.reportCompleted !== "function"
      )
        return undefined;
      const assertSourceCurrent = admission.assertSourceCurrent,
        assertRecipientCurrent = admission.assertRecipientCurrent;
      const reportCompleted = admission.reportCompleted,
        beforeEffects = admission.beforeEffects,
        assertExecutionCurrent = deps.assertExecutionCurrent;
      const assertIssuanceCurrent = () => {
        assertSourceCurrent.call(admission);
        assertExecutionCurrent?.call(deps, original);
        assertRecipientCurrent();
        // Recipient observations can revoke the source too; never complete from an earlier source sample.
        assertSourceCurrent.call(admission);
        assertExecutionCurrent?.call(deps, original);
      };
      // Preparation proves branch availability, not the future released recipient's active authority.
      // Detached rendering must not inherit the original admission/fence or a mutable target carrier.
      const message = copySelectedMenuCarrier(original);
      const menuDeps = { ...deps };
      const recipientOptions = { assertAuthority: assertRecipientCurrent };
      const recipientDeps = {
        ...deps,
        assertExecutionCurrent: assertRecipientCurrent,
        showStatus: (value: TMessage, context: TContext) =>
          menuDeps.showStatus(value, context, recipientOptions),
        openModelMenu: (value: TMessage, context: TContext) =>
          menuDeps.openModelMenu(value, context, recipientOptions),
        openThinkingMenu: (value: TMessage, context: TContext) =>
          menuDeps.openThinkingMenu(value, context, recipientOptions),
        openQueueMenu: (value: TMessage, context: TContext) =>
          menuDeps.openQueueMenu(value, context, recipientOptions),
        openSettingsMenu:
          menuDeps.openSettingsMenu &&
          ((value: TMessage, context: TContext) =>
            menuDeps.openSettingsMenu!(value, context, recipientOptions)),
      };
      return issueSelectedOnce(
        assertIssuanceCurrent,
        async () => {
          if (!reportCompleted.call(admission)) return false;
          if (beforeEffects) await beforeEffects();
          assertRecipientCurrent();
          return handleTelegramCommandRuntime(name, message, ctx, recipientDeps, args);
        },
      );
    },
  });
}

export function createTelegramCommandOrPromptDispatcher<TMessage, TContext>(
  deps: TelegramCommandOrPromptDispatcherDeps<TMessage, TContext>,
) {
  const dispatchPromptTemplate = async (
    command: ParsedTelegramCommand | undefined,
    messages: TMessage[],
    ctx: TContext,
  ): Promise<boolean> => {
    const first = messages[0];
    if (!first) return false;
    deps.assertExecutionCurrent?.(first);
    const expanded =
      command && deps.expandPromptTemplateCommand?.(command.name, command.args);
    if (expanded === undefined) return false;
    deps.assertExecutionCurrent?.(first);
    const replaced = deps.replaceMessageText(first, expanded);
    deps.assertExecutionCurrent?.(first);
    await deps.enqueueTurn([replaced, ...messages.slice(1)], ctx);
    return true;
  };
  return async (messages: TMessage[], ctx: TContext): Promise<void> => {
    const firstMessage = messages[0];
    if (!firstMessage) return;
    if (deps.shouldIgnoreMessages?.(messages)) return;
    deps.assertExecutionCurrent?.(firstMessage);
    if (await deps.consumeThreadNameInput?.(messages, ctx)) {
      deps.assertExecutionCurrent?.(firstMessage);
      return;
    }
    const command = parseTelegramCommand(deps.extractRawText(messages));
    if (command?.name === RETIRED_STATUS_COMMAND) {
      await deps.discoverSlash?.({ kind: "unknown", name: command.name }, firstMessage, ctx);
      deps.assertExecutionCurrent?.(firstMessage);
      return;
    }
    const handled = await deps.handleCommand(
      command?.name,
      firstMessage,
      ctx,
      command?.args,
    );
    deps.assertExecutionCurrent?.(firstMessage);
    if (handled) return;
    if (command && deps.executeExtensionCommand) {
      const handledByExtension = await deps.executeExtensionCommand(
        command,
        messages[0]!,
        ctx,
      );
      deps.assertExecutionCurrent?.(firstMessage);
      if (handledByExtension) return;
    }
    if (await dispatchPromptTemplate(command, messages, ctx)) return;
    deps.assertExecutionCurrent?.(firstMessage);
    if (deps.discoverSlash && deps.isKnownCommandName && messages.length === 1) {
      const discovery = classifyTelegramSlashDiscovery(
        deps.extractRawText(messages),
        deps.isKnownCommandName,
      );
      if (discovery && (await deps.discoverSlash(discovery, firstMessage, ctx))) {
        deps.assertExecutionCurrent?.(firstMessage);
        return;
      }
    }
    await deps.enqueueTurn(messages, ctx);
  };
}

function scheduleTelegramCommandEffect<TContext>(
  ctx: TContext,
  command: string,
  phase: string,
  deps: TelegramRuntimeEventRecorderPort &
    TelegramCommandEffectWorkPort & {
      isContextActive?: (ctx: TContext) => boolean;
    },
  effect: () => Promise<void>,
  assertExecutionCurrent?: () => void,
  recipient?: { current(): boolean; observe(check?: () => void): void | Promise<void> },
): void {
  const work = deps.beginCommandEffectWork?.();
  let started = false,
    outcome: "settled" | "unconfirmed" = "settled";
  void Promise.resolve()
    .then(async () => {
      if (deps.isContextActive?.(ctx) === false) return;
      if (recipient) {
        // Only the check runs inside the State observation, never the menu effect.
        let observed = false;
        const waiting = recipient.observe(() => {
          assertExecutionCurrent?.();
          observed = true;
        });
        if (waiting) await waiting;
        if (!observed || !recipient.current()) throw new TelegramApiAuthorityError(false);
        if (deps.isContextActive?.(ctx) === false) return;
      } else assertExecutionCurrent?.();
      started = true;
      await effect();
      if (recipient) {
        // Waiting for a final observation cannot turn an already returned effect into non-issuance.
        outcome = "unconfirmed";
        const waiting = recipient.observe();
        if (waiting) await waiting;
        outcome = "settled";
      } else {
        assertExecutionCurrent?.();
      }
    })
    .catch((error) => {
      // A failed started effect cannot prove non-issuance; never turn its uncertainty into known idle.
      if (
        started &&
        !(error instanceof TelegramApiAuthorityError && !error.requestIssued)
      )
        outcome = "unconfirmed";
      try {
        deps.recordRuntimeEvent?.("telegram-command", error, {
          command,
          phase,
        });
      } catch {
        // Effect diagnostics cannot create an unhandled detached Promise.
      }
    })
    .finally(() => work?.settle(outcome));
}

async function handleTelegramHelpCommand<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  commandName: string,
  message: TMessage,
  ctx: TContext,
  deps: Pick<
    TelegramCommandRuntimeDeps<TMessage, TContext>,
    | "assertExecutionCurrent"
    | "getAllowedUserId"
    | "isContextActive"
    | "handleForumBootstrap"
    | "sendTextReply"
    | "showStatus"
    | "registerBotCommands"
    | "recordRuntimeEvent"
    | "beginCommandEffectWork"
  >,
  admission?: {
    assertSemanticCurrent(): void;
    assertRecipientCurrent(): void;
    reportCompleted(): boolean;
    beforeEffects?(): Promise<void>;
  },
): Promise<boolean> {
  const assertSemanticCurrent =
    admission?.assertSemanticCurrent ??
    (() => deps.assertExecutionCurrent?.(message));
  assertSemanticCurrent();
  // Sender admission owns pairing; a menu command can only use an existing grant.
  if (isPrivateTelegramCommandMessage(message) &&
      (message.from?.id === undefined || message.from.is_bot || deps.getAllowedUserId() !== message.from.id))
    return false;
  if (admission) {
    if (!admission.reportCompleted()) return false;
    if (admission.beforeEffects) await admission.beforeEffects();
    admission.assertRecipientCurrent();
  }
  const assertEffectCurrent =
    admission?.assertRecipientCurrent ??
    (() => deps.assertExecutionCurrent?.(message));
  const options = admission && {
    assertAuthority: admission.assertRecipientCurrent,
  };
  const isContextActive = () => deps.isContextActive?.(ctx) !== false;
  scheduleTelegramCommandEffect(
    ctx,
    commandName,
    "menu-render",
    deps,
    async () => {
      let forumBootstrapMessage: string | undefined;
      if (commandName === "start" && deps.handleForumBootstrap) {
        forumBootstrapMessage = await deps.handleForumBootstrap(
          message,
          ctx,
          options,
        );
      }
      if (!isContextActive()) return;
      assertEffectCurrent();
      if (forumBootstrapMessage) {
        await deps.sendTextReply(message, forumBootstrapMessage, options);
        assertEffectCurrent();
      }
      if (!isContextActive()) return;
      assertEffectCurrent();
      await deps.showStatus(message, ctx, options);
    },
    assertEffectCurrent,
  );
  scheduleTelegramCommandEffect(
    ctx,
    commandName,
    "bot-command-sync",
    deps,
    () => deps.registerBotCommands(options),
    assertEffectCurrent,
  );
  return true;
}

async function handleTelegramNameCommand<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  message: TMessage,
  ctx: TContext,
  requestedName: string,
  deps: TelegramCommandRuntimeDeps<TMessage, TContext>,
  admission?: {
    assertSemanticCurrent(): void;
    assertRecipientCurrent(): void;
    reportCompleted(): boolean;
  },
): Promise<void> {
  const threadName = requestedName.trim();
  const reply = async (text: string) => {
    if (admission) {
      admission.assertSemanticCurrent();
      if (!admission.reportCompleted())
        throw new Error("Selected name source completion refused.");
      admission.assertRecipientCurrent();
      await deps.sendTextReply(message, text, {
        parseMode: "HTML",
        assertLocalAuthority: admission.assertRecipientCurrent,
      });
      admission.assertRecipientCurrent();
    } else {
      deps.assertExecutionCurrent?.(message);
      await deps.sendTextReply(message, text, { parseMode: "HTML" });
      deps.assertExecutionCurrent?.(message);
    }
  };
  if (!threadName) {
    if (deps.openThreadNameDialog)
      await deps.openThreadNameDialog(message, ctx);
    else
      await reply(
        formatTelegramInformationHeading("🏷️", "Usage: /name Navigator"),
      );
    return;
  }
  admission?.assertSemanticCurrent();
  const validationError = deps.validateThreadName?.(threadName);
  admission?.assertSemanticCurrent();
  if (validationError) {
    await reply(formatTelegramInvalidInstanceName(validationError));
    return;
  }
  if (!deps.renameCurrentThread) {
    await reply(
      formatTelegramInformationHeading(
        "🚫",
        "Thread display naming is unavailable.",
      ),
    );
    return;
  }
  if (admission) admission.assertSemanticCurrent();
  else deps.assertExecutionCurrent?.(message);
  const target = getTelegramCommandMessageTarget(message);
  const result = admission
    ? await deps.renameCurrentThread(target, threadName, {
        assertAuthority: admission.assertSemanticCurrent,
      })
    : await deps.renameCurrentThread(target, threadName);
  if (admission) admission.assertSemanticCurrent();
  else deps.assertExecutionCurrent?.(message);
  await reply(
    result.ok && !result.message
      ? formatTelegramThreadDisplayNameSavedHeading(
          result.threadName ?? threadName,
        )
      : formatTelegramInformationHeading(
          result.ok ? "✅" : "⚠️",
          result.message ?? "Thread display name update failed.",
        ),
  );
}

async function handleTelegramCommandRuntime<
  TMessage extends TelegramCommandRuntimeMessage,
  TContext,
>(
  commandName: string | undefined,
  message: TMessage,
  ctx: TContext,
  deps: TelegramCommandRuntimeDeps<TMessage, TContext>,
  commandArgs = "",
): Promise<boolean> {
  deps.assertExecutionCurrent?.(message);
  const assertExecutionCurrentFor = (nextMessage: TMessage) => (): void =>
    deps.assertExecutionCurrent?.(nextMessage);
  const sendReplyFor =
    (nextMessage: TMessage) =>
    async (text: string, options?: { parseMode?: "HTML" }) => {
      deps.assertExecutionCurrent?.(nextMessage);
      await deps.sendTextReply(nextMessage, text, options);
      deps.assertExecutionCurrent?.(nextMessage);
    };
  const updateStatusFor = (commandCtx: TContext) => () =>
    deps.updateStatus(commandCtx);
  const confirmFor = (kind: TelegramConfirmationKind) => async (nextMessage: TMessage, commandCtx: TContext): Promise<void> => {
    if (kind === "reload" && (nextMessage.chat.type !== "private" ||
      !("text" in nextMessage) || nextMessage.text !== "/reload")) return;
    if (!deps.sendInteractiveMessage || !deps.confirmations) {
      await sendReplyFor(nextMessage)(formatTelegramInformationHeading("🚫", "Confirmation delivery is unavailable."), { parseMode: "HTML" });
      return;
    }
    const target = getTelegramCommandMessageTarget(nextMessage);
    const captured = { sendInteractiveMessage: deps.sendInteractiveMessage, confirmations: deps.confirmations };
    const assertCurrent = assertExecutionCurrentFor(nextMessage);
    scheduleTelegramCommandEffect(commandCtx, kind, "confirmation-render", deps,
      () => sendTelegramConfirmation(target, captured, kind, assertCurrent), assertCurrent);
  };
  return executeTelegramCommandAction(
    buildTelegramCommandAction(commandName),
    message,
    ctx,
    {
      handleStop: async (nextMessage, commandCtx) => {
        await handleTelegramStopCommand({
          hasAbortHandler: deps.hasAbortHandler,
          clearPendingModelSwitch: deps.clearPendingModelSwitch,
          cancelNextTransitionAnnouncements:
            deps.cancelNextTransitionAnnouncements,
          clearQueuedTelegramItems: () =>
            deps.clearQueuedTelegramItems(commandCtx),
          setFoldQueuedPromptsIntoHistory: deps.setFoldQueuedPromptsIntoHistory,
          abortCurrentTurn: deps.abortCurrentTurn,
          updateStatus: updateStatusFor(commandCtx),
          sendTextReply: sendReplyFor(nextMessage),
        });
      },
      handleName: (nextMessage, commandCtx, requestedName) =>
        handleTelegramNameCommand(nextMessage, commandCtx, requestedName, deps),
      handleAbort: async (nextMessage, commandCtx) => {
        await handleTelegramAbortCommand({
          hasAbortHandler: deps.hasAbortHandler,
          hasActiveTelegramTurn: deps.hasActiveTelegramTurn,
          clearPendingModelSwitch: deps.clearPendingModelSwitch,
          cancelNextTransitionAnnouncements:
            deps.cancelNextTransitionAnnouncements,
          abortCurrentTurn: deps.abortCurrentTurn,
          setFoldQueuedPromptsIntoHistory: deps.setFoldQueuedPromptsIntoHistory,
          updateStatus: updateStatusFor(commandCtx),
          sendTextReply: sendReplyFor(nextMessage),
        });
      },
      handleNext: async (nextMessage, commandCtx) => {
        await handleTelegramNextCommand({
          hasAbortHandler: deps.hasAbortHandler,
          isIdle: () => deps.isIdle(commandCtx),
          hasQueuedItems: deps.hasQueuedTelegramItems,
          clearPendingModelSwitch: deps.clearPendingModelSwitch,
          abortCurrentTurn: deps.abortCurrentTurn,
          dispatchNextQueuedTurn: () =>
            deps.dispatchNextQueuedTelegramTurn(commandCtx),
          requestNextDispatchAnnouncement: deps.requestNextDispatchAnnouncement,
          markActiveTurnNextAbortAnnouncement:
            deps.markActiveTurnNextAbortAnnouncement,
          clearFoldForDispatch: () =>
            deps.setFoldQueuedPromptsIntoHistory(false),
          updateStatus: updateStatusFor(commandCtx),
          sendTextReply: sendReplyFor(nextMessage),
          getActiveTurnReply: deps.getActiveTurnReply,
        });
      },
      handleContinue: async (nextMessage, commandCtx) => {
        await handleTelegramContinueCommand(nextMessage, commandCtx, {
          enqueueContinueTurn: deps.enqueueContinueTurn,
        });
      },
      handleQueue: async (nextMessage, commandCtx) => {
        scheduleTelegramCommandEffect(
          commandCtx,
          "queue",
          "menu-render",
          deps,
          () => deps.openQueueMenu(nextMessage, commandCtx),
          assertExecutionCurrentFor(nextMessage),
        );
      },
      handleNew: confirmFor("new"),
      async handleLeader(source, commandCtx) {
        const operator = deps.getAllowedUserId();
        if (!operator || source.chat.type !== "private" || source.chat.id !== operator ||
            source.from?.id !== operator || source.from.is_bot !== false ||
            !Number.isSafeInteger(source.message_thread_id) || !(source.message_thread_id! > 0) ||
            !("text" in source) || source.text !== "/leader" ||
            "guest_bot_caller_user" in source || "guest_bot_caller_chat" in source || "guest_query_id" in source ||
            "edit_date" in source || "caption" in source || "media_group_id" in source ||
            "business_connection_id" in source || "sender_chat" in source) return;
        deps.assertExecutionCurrent?.(source);
        if (!deps.requestLeadership?.(source, commandCtx))
          await sendReplyFor(source)("<b>🚫 Telegram leadership transfer is unavailable.</b>", { parseMode: "HTML" });
      },
      handleReload: confirmFor("reload"),
      handleQuit: confirmFor("quit"),
      handleCompact: confirmFor("compact"),
      handleModel: async (nextMessage, commandCtx) => {
        scheduleTelegramCommandEffect(
          commandCtx,
          "model",
          "menu-render",
          deps,
          () =>
            handleTelegramModelCommand<TContext>({
              ctx: commandCtx,
              openModelMenu: (controlCtx) =>
                deps.openModelMenu(nextMessage, controlCtx),
            }),
          assertExecutionCurrentFor(nextMessage),
        );
      },
      handleThinking: async (nextMessage, commandCtx) => {
        scheduleTelegramCommandEffect(
          commandCtx,
          "thinking",
          "menu-render",
          deps,
          () => deps.openThinkingMenu(nextMessage, commandCtx),
          assertExecutionCurrentFor(nextMessage),
        );
      },
      handleSettings: deps.openSettingsMenu
        ? async (nextMessage, commandCtx) => {
            scheduleTelegramCommandEffect(
              commandCtx,
              "settings",
              "menu-render",
              deps,
              () => deps.openSettingsMenu!(nextMessage, commandCtx),
              assertExecutionCurrentFor(nextMessage),
            );
          }
        : undefined,
      handleAccessCommand: deps.accessControls
        ? async (accessCommand, nextMessage, _commandCtx, args) => {
            if (accessCommand === "access" || (accessCommand === "group" && !args)) {
              const target = getTelegramCommandMessageTarget(nextMessage);
              const owner = deps.getAllowedUserId();
              if (!owner || target.chatId !== owner || !isPrivateTelegramCommandMessage(nextMessage)) return;
              const user = args ? resolveAccessUser(nextMessage, owner, args) : undefined;
              if (!deps.sendInteractiveMessage || (accessCommand === "access" && args && !user)) {
                await sendReplyFor(nextMessage)("<b>⚠️ Access card unavailable.</b>", { parseMode: "HTML" });
                return;
              }
              const access = deps.accessControls!.getProfileAccess(true);
              const view = buildAccessSettingsPage(access,
                accessCommand === "group" ? access.groups?.find(group => group.enabled)?.chatId ?? "groups" : user?.id, 0, user?.label);
              await deps.sendInteractiveMessage(owner, view.text, "html", view.markup,
                { target, assertLocalAuthority: assertExecutionCurrentFor(nextMessage) });
              return;
            }
            const replyHtml = await executeTelegramAccessCommand({
              command: accessCommand,
              args,
              message: nextMessage as unknown as TelegramAccessCommandMessageLike,
              accessControls: deps.accessControls!,
              assertCurrent: assertExecutionCurrentFor(nextMessage),
            });
            await sendReplyFor(nextMessage)(replyHtml, { parseMode: "HTML" });
          }
        : undefined,
      handleHelp: async (nextMessage, nextCommandName, commandCtx) => {
        await handleTelegramHelpCommand(
          nextCommandName,
          nextMessage,
          commandCtx,
          deps,
        );
      },
    },
    commandArgs,
  );
}

export const TELEGRAM_CONNECT_COMMAND_NAME = "telegram-connect";
export const TELEGRAM_INTERNAL_COMMAND_FLAG = "--internal";
export const TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE =
  "This internal Telegram action cannot be run manually.";

function delayTelegramSessionAction(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

// Pi recreates extension modules on /new. Its public setup callback names the actual
// successor before session_start; a retained publication alone cannot identify it.
const successorKey = Symbol.for("pi-telegram.new-successor.0.75.0");
function replacementSuccessors() {
  const host = globalThis as typeof globalThis & { [successorKey]?: Map<string, TelegramSessionReplacementIntent> };
  return host[successorKey] ??= new Map();
}

export interface TelegramSessionActionRuntimeDeps {
  leader?: (target: TelegramPendingInternalAction["target"]) => Promise<void>;
  reload?: (ctx: Pi.ExtensionCommandContext, target: TelegramPendingInternalAction["target"]) => Promise<void>;
  getQuitContext?: () => Pick<Pi.ExtensionContext, "abort" | "shutdown"> | undefined;
  sendUserMessage: Pi.ExtensionAPI["sendUserMessage"];
  notifyResult: (
    target: { chatId: number; threadId?: number; messageId: number },
    result: "success" | "cancelled" | "failure",
  ) => Promise<void>;
  prepareReplacement?: (
    ctx: Pi.ExtensionCommandContext,
    updateId: number,
    target: { chatId: number; threadId?: number; messageId: number },
    isCurrent?: () => boolean,
  ) => Promise<void | { cancel: () => Promise<boolean>; setup?: (manager: { getSessionId(): string }) => Promise<void> }>;
  recordRuntimeEvent?: (category: string, error: unknown) => void;
}

export interface TelegramSessionReplacementSettlementDeps {
  getIntent: () => Promise<TelegramSessionReplacementIntent | undefined>;
  hasSuccessorContinuity: (intent: TelegramSessionReplacementIntent) => boolean;
  editSuccess: (
    intent: TelegramSessionReplacementIntent,
  ) => Promise<{ ok: boolean; retryable?: boolean; message?: string }>;
  clearIntent: (intent: TelegramSessionReplacementIntent) => Promise<boolean>;
  profileName: string | undefined;
  cwd: string;
  sessionId: string;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  isCurrent?: () => boolean;
}

export async function settleTelegramSessionReplacement(
  deps: TelegramSessionReplacementSettlementDeps,
): Promise<"none" | "settled" | "expired" | "failed" | "stale"> {
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((delayMs) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  while (deps.isCurrent?.() !== false) {
    const intent = await deps.getIntent();
    if (deps.isCurrent?.() === false) return "stale";
    if (!intent || intent.sourceSessionId === deps.sessionId) return "none";
    if (intent.profileName !== deps.profileName || intent.cwd !== normalizeTelegramWorkspacePath(deps.cwd))
      return "stale";
    if (now() >= intent.expiresAtMs) return "expired";
    if (!deps.hasSuccessorContinuity(intent)) {
      await sleep(100);
      continue;
    }
    if (!(await deps.clearIntent(intent))) return "failed";
    if (deps.isCurrent?.() === false) return "stale";
    do {
      const delivered = await deps.editSuccess(intent);
      if (delivered.ok) return "settled";
      if (!delivered.retryable) return "failed";
      await sleep(100);
    } while (deps.isCurrent?.() !== false && now() < intent.expiresAtMs);
    return "failed";
  }
  return "stale";
}

function createTelegramSessionReplacementSettlementRuntime<TContext>(deps: {
  resolve: (
    ctx: TContext,
  ) => TelegramSessionReplacementSettlementDeps | undefined;
  onResult?: (
    result: "none" | "settled" | "expired" | "failed" | "stale",
  ) => void;
  onError?: (error: unknown) => void;
}): { onSessionStart: (ctx: TContext) => void } {
  let generation = 0;
  return {
    onSessionStart(ctx) {
      const currentGeneration = ++generation;
      const resolved = deps.resolve(ctx);
      if (!resolved) return;
      void settleTelegramSessionReplacement({
        ...resolved,
        isCurrent: () =>
          currentGeneration === generation && resolved.isCurrent?.() !== false,
      }).then(deps.onResult, deps.onError);
    },
  };
}

export interface TelegramSessionActionAssemblyDeps {
  requestLeadership?: () => Promise<string>;
  getSessionGeneration?: () => number;
  reloadGuard?: Pick<TelegramSessionBusyPorts, "hasActiveTelegramTurn" | "hasDispatchPending" | "hasQueuedTelegramItems" | "isCompactionInProgress"> & {
    getActiveToolExecutions: () => number;
    getOperatorId: () => number | undefined;
    getSessionId: () => string | undefined;
  };
  getQuitContext?: TelegramSessionActionRuntimeDeps["getQuitContext"];
  sendUserMessage: Pi.ExtensionAPI["sendUserMessage"];
  store: {
    load: () => Promise<void>;
    refresh?: () => Promise<void>;
    getWorkspaceBindingByTarget: (
      target: { chatId: number; threadId?: number },
      sessionId?: string,
    ) =>
      | {
          cwd: TelegramWorkspacePath;
          sessionId?: string;
          slot?: string;
          threadName?: string;
          manualThreadName?: string;
          target: { chatId: number; threadId: number };
        }
      | undefined;
    getSessionReplacementIntent: () =>
      TelegramSessionReplacementIntent | undefined;
    commitSessionReplacementIntent: (
      intent: TelegramSessionReplacementIntent,
      isCurrent: () => boolean,
    ) => Promise<boolean>;
    removeSessionReplacementIntent: (
      intent: TelegramSessionReplacementIntent,
      isCurrent: () => boolean,
    ) => Promise<boolean>;
  };
  getProfileName: () => string | undefined;
  ownsPersistence: () => boolean;
  /**
   * Registered-follower port. A follower cannot persist leader-owned state, so
   * its Workspace Thread intent is published and claimed by the leader over
   * authenticated generation-fenced bus RPC.
   */
  follower?: {
    instanceId: string;
    isRegisteredFor: (target: { chatId: number; threadId?: number }) => boolean;
    requestSessionReplacement: (
      operation: "publish" | "cancel" | "settle",
      intent: TelegramSessionReplacementIntent,
    ) => Promise<boolean>;
  };
  sendResult: (
    target: { chatId: number; threadId?: number },
    html: string,
  ) => Promise<{ ok: boolean; retryable?: boolean }>;
  handoffTtlMs: number;
  now?: () => number;
  recordRuntimeEvent?: (category: string, error: unknown) => void;
}

// A reload keeps the session but replaces all extension modules. Only a new
// reload-start hook during this SDK call can supply its completion reporter.
const reloadKey = Symbol.for("pi-telegram.reload.0.75.0");
interface TelegramReloadWitness {
  sessionId: string;
  cwd: string;
  profile: string;
  instanceId: string;
  target: TelegramPendingInternalAction["target"];
  report?: () => Promise<void>;
}
const reloadScope = globalThis as typeof globalThis & { [reloadKey]?: TelegramReloadWitness };

export function createTelegramSessionActionAssembly(
  deps: TelegramSessionActionAssemblyDeps,
): {
  action: TelegramSessionActionRuntime;
  onReload: (ctx: Pi.ExtensionContext) => void;
  settlement: { onSessionStart: (ctx: Pi.ExtensionContext) => void };
  getReplacement: (ctx: Pi.ExtensionContext) => TelegramSessionReplacementIntent | undefined;
} {
  const now = deps.now ?? Date.now;
  const report = (error: unknown): void =>
    deps.recordRuntimeEvent?.("new-session", error);
  const sendTerminalResult = async (
    target: { chatId: number; threadId?: number },
    result: "success" | "cancelled" | "failure",
  ): Promise<void> => {
    const text =
      result === "success"
        ? "<b>🆕 New session started.</b>"
        : result === "cancelled"
          ? "<b>🚫 New session cancelled.</b>"
          : "<b>⚠️ New session failed.</b>";
    const generation = deps.getSessionGeneration?.();
    const deadline = now() + 10_000;
    do {
      // A failed notification is not a failed SDK operation. Never issue a second outcome.
      let delivery;
      try { delivery = await deps.sendResult(target, text); }
      catch (error) { report(error); return; }
      if (delivery.ok) return;
      if (!delivery.retryable || deps.getSessionGeneration?.() !== generation) break;
      await delayTelegramSessionAction(100);
    } while (deps.getSessionGeneration?.() === generation && now() < deadline);
    report(new Error("Telegram new-session result delivery failed."));
  };
  const action = createTelegramSessionActionRuntime({
    async leader(target) {
      const generation = deps.getSessionGeneration?.(), profile = deps.getProfileName();
      if (!target.threadId || !deps.follower?.isRegisteredFor(target) || !deps.requestLeadership) return;
      let html: string;
      try { html = formatTelegramInformationHeading(TELEGRAM_COMMAND_EMOJI.leader, escapeHtml(await deps.requestLeadership())); }
      catch (error) {
        deps.recordRuntimeEvent?.("leadership", error);
        html = "<b>⚠️ Telegram leadership transfer could not be confirmed.</b>";
      }
      if (generation !== deps.getSessionGeneration?.() || profile !== deps.getProfileName() ||
          !deps.follower.isRegisteredFor(target)) return;
      if (!(await deps.sendResult(target, html)).ok) throw new Error("Telegram leadership result delivery failed.");
    },
    async reload(ctx, target) {
      const guard = deps.reloadGuard, sessionId = ctx.sessionManager.getSessionId();
      if (!guard || !sessionId || guard.getSessionId() !== sessionId || !deps.follower?.isRegisteredFor(target) ||
        guard.getOperatorId() !== target.chatId) return;
      if (reloadScope[reloadKey] || guard.getActiveToolExecutions() || isTelegramSessionBusy({
        ...guard, isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(),
      })) {
        await deps.sendResult(target, RELOAD_BUSY);
        return;
      }
      const witness: TelegramReloadWitness = { sessionId, cwd: ctx.cwd, profile: deps.getProfileName() ?? "default",
        instanceId: deps.follower.instanceId, target };
      reloadScope[reloadKey] = witness;
      try {
        await ctx.reload();
      } finally {
        if (reloadScope[reloadKey] === witness) delete reloadScope[reloadKey];
      }
      // Never use the invalidated Pi context or old delivery ports after reload.
      await witness.report?.();
    },
    getQuitContext: deps.getQuitContext,
    sendUserMessage: deps.sendUserMessage,
    notifyResult(target, result) {
      return sendTerminalResult(target, result);
    },
    async prepareReplacement(ctx, updateId, target, isCurrent = () => true) {
      const assertCurrent = () => { if (!isCurrent()) throw new Error("Session replacement authority is unavailable."); };
      assertCurrent();
      // Hosting the elected Worker does not make Pi the replacement writer.
      const follower = deps.follower;
      if (follower && !follower.isRegisteredFor(target)) throw new Error("Telegram session replacement registration is unavailable.");
      // Follower memory is not authority; reread the leader-published snapshot.
      if (follower && deps.store.refresh) await deps.store.refresh();
      else await deps.store.load();
      assertCurrent();
      const sessionId = ctx.sessionManager.getSessionId();
      const cwd = normalizeTelegramWorkspacePath(ctx.cwd);
      const binding =
        typeof target.threadId === "number"
          ? deps.store.getWorkspaceBindingByTarget(target)
          : undefined;
      if (
        !cwd || (typeof target.threadId === "number" &&
        (!binding || binding.cwd !== cwd || binding.sessionId !== sessionId))
      ) {
        throw new Error("Telegram session replacement binding is unavailable.");
      }
      const createdAtMs = now();
      const intent: TelegramSessionReplacementIntent = {
        continuity: binding ? "workspace-thread" : "classic-chat",
        cwd,
        profileName: deps.getProfileName() ?? "default",
        sourceSessionId: sessionId,
        sourceUpdateId: updateId,
        target: binding ? { ...binding.target } : { chatId: target.chatId },
        messageId: target.messageId,
        ...(binding?.slot ? { slot: binding.slot } : {}),
        ...((binding?.manualThreadName ?? binding?.threadName)
          ? { threadName: binding.manualThreadName ?? binding.threadName }
          : {}),
        createdAtMs,
        expiresAtMs: createdAtMs + deps.handoffTtlMs,
        ...(follower ? { sourceInstanceId: follower.instanceId } : {}),
      };
      if (
        !(await (follower
          ? follower.requestSessionReplacement("publish", intent)
          : deps.store.commitSessionReplacementIntent(
              intent,
              () => isCurrent() && deps.ownsPersistence(),
            )))
      ) {
        throw new Error(
          "Telegram session replacement intent was not persisted.",
        );
      }
      return {
        cancel: () => follower
          ? follower.requestSessionReplacement("cancel", intent)
          : deps.store.removeSessionReplacementIntent(intent, () => isCurrent() && deps.ownsPersistence()),
        setup: follower ? async manager => {
          const successors = replacementSuccessors();
          for (const [id, prior] of successors) if (prior.expiresAtMs <= now()) successors.delete(id);
          const id = manager.getSessionId();
          if (id && id !== sessionId && intent.expiresAtMs > now()) successors.set(id, intent);
        } : undefined,
      };
    },
    recordRuntimeEvent: deps.recordRuntimeEvent,
  });
  const settlement =
    createTelegramSessionReplacementSettlementRuntime<Pi.ExtensionContext>({
      resolve(ctx) {
        const sessionId = ctx.sessionManager?.getSessionId?.();
        if (!sessionId) return undefined;
        const generation = deps.getSessionGeneration?.();
        const successors = replacementSuccessors();
        const expected = successors.get(sessionId);
        successors.delete(sessionId);
        return {
          now,
          isCurrent: () => deps.getSessionGeneration?.() === generation,
          async getIntent() {
            await deps.store.refresh?.();
            const intent = deps.store.getSessionReplacementIntent();
            if ((expected || intent?.sourceInstanceId) && !isDeepStrictEqual(expected, intent)) return undefined;
            return intent;
          },
          hasSuccessorContinuity(intent) {
            if (
              intent.continuity === "workspace-thread" &&
              deps.store.getWorkspaceBindingByTarget(intent.target, sessionId)
                ?.cwd !== intent.cwd
            )
              return false;
            // A follower successor claims only after its own re-registration is live.
            return (
              intent.sourceInstanceId === undefined ||
              deps.follower?.isRegisteredFor(intent.target) === true
            );
          },
          editSuccess(intent) {
            return deps.sendResult(
              intent.target,
              "<b>🆕 New session started.</b>",
            );
          },
          async clearIntent(intent) {
            if (intent.sourceInstanceId === undefined) {
              return deps.store.removeSessionReplacementIntent(
                intent,
                deps.ownsPersistence,
              );
            }
            return (
              (await deps.follower?.requestSessionReplacement(
                "settle",
                intent,
              )) ?? false
            );
          },
          profileName: deps.getProfileName() ?? "default",
          cwd: ctx.cwd,
          sessionId,
        };
      },
      onResult(result) {
        if (result === "expired" || result === "failed") {
          report(
            new Error(
              `Telegram session replacement successor settlement ${result}.`,
            ),
          );
        }
      },
      onError: report,
    });
  return {
    action, settlement,
    onReload(ctx) {
      const witness = reloadScope[reloadKey], guard = deps.reloadGuard;
      if (!witness || witness.report || !guard || !deps.follower || deps.follower.instanceId === witness.instanceId ||
        witness.sessionId !== ctx.sessionManager.getSessionId() || witness.cwd !== ctx.cwd) return;
      const generation = deps.getSessionGeneration?.();
      witness.report = async () => {
        const deadline = now() + 10_000;
        while (generation === deps.getSessionGeneration?.() && guard.getSessionId() === witness.sessionId &&
          (deps.getProfileName() ?? "default") === witness.profile && guard.getOperatorId() === witness.target.chatId) {
          if (deps.follower!.isRegisteredFor(witness.target)) {
            const result = await deps.sendResult(witness.target, "<b>✅ Pi resources reloaded.</b>");
            if (result.ok || !result.retryable) return;
          }
          if (now() >= deadline) return;
          await delayTelegramSessionAction(100);
        }
      };
    },
    getReplacement(ctx) {
      const id = ctx.sessionManager?.getSessionId?.();
      const intent = id && replacementSuccessors().get(id);
      return intent && intent.cwd === normalizeTelegramWorkspacePath(ctx.cwd) && intent.expiresAtMs > now() ? intent : undefined;
    },
  };
}

interface TelegramSessionActionAuthority {
  isCurrent?: () => boolean;
  journalBindingKey?: string;
}

type TelegramPendingInternalAction = {
  kind: "new" | "reload" | "quit" | "leader";
  token: string;
  updateId: number;
  authority?: Readonly<TelegramSessionActionAuthority>;
  target: { chatId: number; threadId?: number; messageId: number };
};

export interface TelegramSessionActionRuntime {
  handleInternalAction: (
    args: string,
    ctx: Pi.ExtensionCommandContext,
  ) => Promise<void>;
  scheduleAfterUpdate: (
    updateId: number,
    target: { chatId: number; threadId?: number; messageId: number },
    authority?: TelegramSessionActionAuthority,
    operation?: TelegramPendingInternalAction["kind"],
  ) => boolean;
  onUpdateCompleted: (updateId: number, journalBindingKey?: string) => void;
  hasPending: () => boolean;
  isQuitting: () => boolean;
}

/** Bind native lifecycle requests to their original source and semantic session, never a cached Pi context. */
export function createTelegramSessionActionRequests(deps: {
  getSessionGeneration: () => number;
  getProfileName: () => string | undefined;
  getOperatorId: () => number | undefined;
  scheduleAfterUpdate: TelegramSessionActionRuntime["scheduleAfterUpdate"];
  getRegistrationGeneration?: () => string | undefined;
  getRegisteredTarget?: () => { chatId: number; threadId?: number } | undefined;
}): { requestLeadership(source: unknown): boolean; requestNewSession(source: unknown): void; captureReload(source: unknown): (() => void) | undefined; requestQuit(source: unknown): void } {
  const capture = (operation: TelegramPendingInternalAction["kind"], source: unknown) => {
    const updateId =
      getTelegramUpdateExecutionFence(source)?.updateId;
    if (updateId === undefined) {
      throw new Error(
        "Telegram session action requires durable update authority.",
      );
    }
    const callbackMessage =
      source && typeof source === "object" && "message" in source
        ? (source as { message?: unknown }).message
        : source;
    const messageTarget = callbackMessage as
      | {
          chat?: { id?: unknown };
          message_id?: unknown;
          message_thread_id?: unknown;
        }
      | undefined;
    const target =
      typeof messageTarget?.chat?.id === "number" &&
      typeof messageTarget.message_id === "number"
        ? {
            chatId: messageTarget.chat.id,
            messageId: messageTarget.message_id,
            ...(typeof messageTarget.message_thread_id === "number"
              ? { threadId: messageTarget.message_thread_id }
              : {}),
          }
        : undefined;
    if (!target) {
      throw new Error("Telegram session action target is unavailable.");
    }
    getTelegramUpdateExecutionFence(source)!.assertCurrent();
    const journalBindingKey = getTelegramUpdateSourceJournalBinding(source);
    if (!journalBindingKey) throw new Error("Session action requires an exact source journal binding.");
    const generation = deps.getSessionGeneration();
    const profile = deps.getProfileName(), operatorId = deps.getOperatorId();
    const registered = operation === "reload" || operation === "leader";
    const registration = registered ? deps.getRegistrationGeneration?.() : undefined;
    const isCurrent = () => generation === deps.getSessionGeneration() &&
      (operation !== "leader" || (!!target.threadId && deps.getRegisteredTarget?.()?.threadId === target.threadId &&
        deps.getRegisteredTarget?.()?.chatId === target.chatId)) &&
      (!registered || (!!registration && registration === deps.getRegistrationGeneration?.() && target.chatId === operatorId)) &&
      profile === deps.getProfileName() && operatorId === deps.getOperatorId();
    if (!isCurrent()) return undefined;
    return () => {
      if (!isCurrent()) return false;
      getTelegramUpdateExecutionFence(source)!.assertCurrent();
      if (!deps.scheduleAfterUpdate(updateId, target, { isCurrent, journalBindingKey }, operation)) {
        if (operation === "leader") return false;
        throw new Error("A Telegram session action is already pending.");
      }
      return true;
    };
  };
  return {
    requestLeadership(source) {
      const schedule = capture("leader", source);
      if (!schedule) return false;
      return schedule();
    },
    requestNewSession(source) { capture("new", source)?.(); },
    captureReload(source) { return capture("reload", source); },
    requestQuit(source) { capture("quit", source)?.(); },
  };
}

export function createTelegramSessionActionRuntime(
  deps: TelegramSessionActionRuntimeDeps,
): TelegramSessionActionRuntime {
  let pendingUpdateId: number | undefined;
  let pendingTarget:
    | {
        chatId: number;
        threadId?: number;
        messageId: number;
      }
    | undefined;
  let pendingAction: TelegramPendingInternalAction | undefined;
  let quittingAction: TelegramPendingInternalAction | undefined;
  let pendingOperation: TelegramPendingInternalAction["kind"] = "new";
  let pendingAuthority: Readonly<TelegramSessionActionAuthority> | undefined;
  const isCurrent = (assertion?: () => boolean): boolean => {
    try { return assertion?.() !== false; } catch { return false; }
  };

  const isQuitting = () =>
    (pendingUpdateId !== undefined && pendingOperation === "quit" && isCurrent(pendingAuthority?.isCurrent)) ||
    (pendingAction?.kind === "quit" && isCurrent(pendingAction.authority?.isCurrent)) ||
    (quittingAction !== undefined && isCurrent(quittingAction.authority?.isCurrent));
  const forgetStale = (): void => {
    if (pendingUpdateId !== undefined && !isCurrent(pendingAuthority?.isCurrent)) {
      pendingUpdateId = undefined; pendingTarget = undefined; pendingAuthority = undefined;
    }
    if (pendingAction && !isCurrent(pendingAction.authority?.isCurrent)) pendingAction = undefined;
  };
  const reportFailure = (error: unknown, category = "new-session"): void => {
    try {
      deps.recordRuntimeEvent?.(category, error);
    } catch {
      // Diagnostics cannot make a completed durable update retryable.
    }
  };

  return {
    async handleInternalAction(args, ctx) {
      const action = pendingAction;
      const [operation, token, ...extra] = args.trim().split(/\s+/);
      if (
        !action || action.kind === "quit" || action.kind === "leader" || operation !== action.kind ||
        token !== action.token || extra.length !== 0
      ) {
        ctx.ui.notify(TELEGRAM_INTERNAL_MANUAL_USE_MESSAGE, "warning");
        return;
      }
      pendingAction = undefined;
      if (!isCurrent(action.authority?.isCurrent)) return;
      switch (action.kind) {
        case "reload":
          try { await deps.reload?.(ctx, action.target); }
          catch (error) { reportFailure(error, "reload"); }
          return;
        case "new":
          try {
            const prepared = await deps.prepareReplacement?.(
              ctx,
              action.updateId,
              action.target,
              () => isCurrent(action.authority?.isCurrent),
            );
            if (!isCurrent(action.authority?.isCurrent)) return;
            const result = await ctx.newSession(prepared?.setup ? { setup: prepared.setup } : undefined);
            if (result.cancelled && isCurrent(action.authority?.isCurrent)) {
              // Only explicit SDK cancellation proves the source session survived.
              if (prepared && !(await prepared.cancel())) throw new Error("Telegram session replacement cancellation was not confirmed.");
              if (isCurrent(action.authority?.isCurrent)) await deps.notifyResult(action.target, "cancelled");
            }
          } catch (error) {
            reportFailure(error);
            if (isCurrent(action.authority?.isCurrent)) await deps.notifyResult(action.target, "failure");
          }
          return;
      }
    },
    scheduleAfterUpdate(updateId, target, authority, operation = "new") {
      forgetStale();
      const captured = authority && Object.freeze({ ...authority });
      if (pendingUpdateId !== undefined || pendingAction !== undefined || isQuitting() || !isCurrent(captured?.isCurrent))
        return false;
      pendingUpdateId = updateId;
      pendingTarget = Object.freeze({ ...target });
      pendingAuthority = captured;
      pendingOperation = operation;
      return true;
    },
    onUpdateCompleted(updateId, journalBindingKey) {
      if (pendingUpdateId !== updateId || (pendingAuthority?.journalBindingKey !== undefined &&
        pendingAuthority.journalBindingKey !== journalBindingKey)) return;
      pendingUpdateId = undefined;
      const target = pendingTarget, authority = pendingAuthority;
      pendingTarget = undefined;
      pendingAuthority = undefined;
      if (!target || !isCurrent(authority?.isCurrent)) return;
      const token = randomUUID();
      const action: TelegramPendingInternalAction = { kind: pendingOperation, token, updateId, target, authority };
      pendingAction = action;
      void Promise.resolve()
        .then(() => {
          if (pendingAction !== action) return;
          if (!isCurrent(action.authority?.isCurrent)) { pendingAction = undefined; return; }
          if (action.kind === "leader") {
            pendingAction = undefined;
            return deps.leader?.(action.target);
          }
          if (action.kind === "quit") {
            quittingAction = action;
            pendingAction = undefined;
            const ctx = deps.getQuitContext?.();
            if (!ctx) throw new Error("Pi shutdown context is unavailable.");
            try { ctx.abort(); } catch (error) { reportFailure(error, "quit"); }
            if (!isCurrent(action.authority?.isCurrent)) return;
            ctx.shutdown();
            return;
          }
          return deps.sendUserMessage(
            `/${TELEGRAM_CONNECT_COMMAND_NAME} ${TELEGRAM_INTERNAL_COMMAND_FLAG} ${action.kind} ${token}`,
            { expandPromptTemplates: true },
          );
        })
        .catch((error) => {
          if (pendingAction === action) pendingAction = undefined;
          if (quittingAction === action) quittingAction = undefined;
          reportFailure(error, action.kind === "new" ? "new-session" : action.kind);
        });
    },
    hasPending() {
      forgetStale();
      return pendingUpdateId !== undefined || pendingAction !== undefined || isQuitting();
    },
    isQuitting,
  };
}
