/**
 * Telegram bridge config and pairing helpers
 * Zones: telegram config, pairing, filesystem
 * Owns persisted bot/session pairing state, local config storage, live config controls, authorization policy, and first-user pairing side effects
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";

import type { CommandTemplateObjectConfig } from "./command-templates.ts";
import type { TelegramInboundHandlerConfig } from "./inbound.ts";
import { TELEGRAM_TRY_FILE_TRANSACTION, withTelegramFileTransaction } from "./locks.ts";
import {
  resolveAgentDir,
  resolveTelegramConfigPath,
  TELEGRAM_DEFAULT_PROFILE_NAME,
} from "./paths.ts";
import { isPiStaleContextError } from "./pi.ts";
import {
  areTelegramTargetsEqual,
  parseTelegramGroupTarget,
  type TelegramTarget,
} from "./target.ts";
import { isWireRecord as isPlainConfigRecord } from "./wire.ts";

export { TELEGRAM_DEFAULT_PROFILE_NAME } from "./paths.ts";

const CONFIG_REPLACE_RETRY_ATTEMPTS = 5;
const CONFIG_REPLACE_RETRY_DELAY_MS = 25;

function isRetryableConfigReplaceError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function sleepConfigReplaceRetry(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function replaceTelegramConfigFile(tempPath: string, configPath: string, assertCurrent?: () => void): void {
  for (let attempt = 0; attempt < CONFIG_REPLACE_RETRY_ATTEMPTS; attempt += 1) {
    assertCurrent?.();
    try {
      renameSync(tempPath, configPath);
      return;
    } catch (error) {
      if (
        !isRetryableConfigReplaceError(error) ||
        attempt === CONFIG_REPLACE_RETRY_ATTEMPTS - 1
      ) {
        throw error;
      }
      sleepConfigReplaceRetry(CONFIG_REPLACE_RETRY_DELAY_MS * (attempt + 1));
    }
  }
}

function getConfigPath(): string {
  return resolveTelegramConfigPath();
}

const TELEGRAM_BOT_TOKEN_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parsed stored bot-token form: a literal secret or one environment-variable reference. */
export type TelegramBotTokenReference =
  | { kind: "literal"; token: string }
  | { kind: "environment"; variable: string }
  | { kind: "malformed" };

/**
 * Parse a persisted bot-token value. `$NAME` and `${NAME}` are exact
 * environment-variable references. Any other `$`-prefixed value is malformed
 * rather than a literal secret so a broken reference fails closed.
 */
function getTelegramBotTokenReference(
  value: string | undefined,
): TelegramBotTokenReference | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("$")) return { kind: "literal", token: trimmed };
  const body =
    trimmed.startsWith("${") && trimmed.endsWith("}")
      ? trimmed.slice(2, -1)
      : trimmed.slice(1);
  return TELEGRAM_BOT_TOKEN_ENV_NAME_PATTERN.test(body)
    ? { kind: "environment", variable: body }
    : { kind: "malformed" };
}

/** Resolve a persisted token at a validation/activation boundary. */
export function resolveTelegramBotToken(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const reference = getTelegramBotTokenReference(value);
  if (reference?.kind === "literal") return reference.token;
  if (reference?.kind !== "environment") return undefined;
  return env[reference.variable]?.trim() || undefined;
}

/** Redacted diagnostic for an unresolved or malformed token reference. */
export function getTelegramBotTokenDiagnostic(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const reference = getTelegramBotTokenReference(value);
  if (reference?.kind === "malformed") {
    return "Telegram bot token environment reference is malformed; use $NAME or ${NAME}.";
  }
  if (reference?.kind !== "environment") return undefined;
  if (resolveTelegramBotToken(value, env)) return undefined;
  return `Telegram bot token environment variable ${reference.variable} is not set.`;
}

export interface TelegramOutboundHandlerConfig extends CommandTemplateObjectConfig {
  type?: string;
  match?: string | string[];
  output?: string;
  timeout?: number | string;
}

export type TelegramTimeMode = "hidden" | "always" | "interval";

export interface TelegramTimeConfig {
  interval?: number;
}

export interface ResolvedTelegramTimeConfig {
  injectionMode: TelegramTimeMode;
  interval: number;
  timezone: string;
}

export type TelegramThreadDisplayMode =
  "letters" | "names" | "directories" | "directory-snake" | "directory-title";

const TELEGRAM_THREAD_DISPLAY_MODES: readonly TelegramThreadDisplayMode[] = [
  "letters",
  "names",
  "directory-snake",
  "directory-title",
];

export function resolveTelegramThreadDisplayMode(
  config: Pick<TelegramConfig, "threads">,
): TelegramThreadDisplayMode {
  const mode = config.threads?.displayMode;
  return TELEGRAM_THREAD_DISPLAY_MODES.includes(mode as TelegramThreadDisplayMode)
    ? (mode as TelegramThreadDisplayMode)
    : "letters";
}

export async function setTelegramThreadDisplayMode(
  store: TelegramConfigStore,
  mode: TelegramThreadDisplayMode,
  isCurrent: () => boolean,
): Promise<void> {
  if (!TELEGRAM_THREAD_DISPLAY_MODES.includes(mode)) {
    throw new Error("Invalid Telegram Thread display mode.");
  }
  const profile = store.getActiveProfileName();
  const current = () => isCurrent() && store.getActiveProfileName() === profile;
  if (!current())
    throw new Error("Telegram Thread display setting lost authority.");
  await store.load();
  if (!current() || !store.hasBotToken()) {
    throw new Error(
      "Telegram Thread display setting lost its configured profile.",
    );
  }
  const latest = store.get();
  await store.persist(
    { ...latest, threads: { ...latest.threads, displayMode: mode } },
    { isCurrent: current },
  );
  if (!current())
    throw new Error(
      "Telegram Thread display setting changed during persistence.",
    );
}

export type TelegramAssistantRenderingMode = "rich" | "html";
export type TelegramActivityVerbosity =
  "quiet" | "thinking" | "tools" | "verbose";

export interface TelegramConfig {
  /** @deprecated persisted identity belongs in profiles.default; retained for effective/legacy views */
  botToken?: string;
  /** @deprecated persisted identity belongs in profiles.default; retained for effective/legacy views */
  botUsername?: string;
  /** @deprecated persisted identity belongs in profiles.default; retained for effective/legacy views */
  botId?: number;
  /** @deprecated persisted identity belongs in profiles.default; retained for effective/legacy views */
  allowedUserId?: number;
  /** Effective per-profile access policy; persisted under `profiles.<name>.access`. */
  access?: TelegramProfileAccessConfig;
  /** Effective per-profile outbound delivery authorization; persisted under `profiles.<name>.delivery`. */
  delivery?: TelegramProfileDeliveryConfig;
  inboundHandlers?: TelegramInboundHandlerConfig[];
  attachmentHandlers?: TelegramInboundHandlerConfig[];
  outboundHandlers?: TelegramOutboundHandlerConfig[];
  /** Media setup observations shared by all profiles; absence leaves a capability unreviewed. */
  handlerSetup?: {
    videoParts?: null;
    transcription?: null;
  };
  /** Opt-in exact group destinations, separate from pairing and private Thread settings. */
  groupReplies?: TelegramGroupDestination[];
  /** Independent opt-in for new messages not tied to inbound updates. */
  groupMessages?: TelegramGroupDestination[];
  assistant?: {
    draftPreviews?: boolean;
    rendering?: TelegramAssistantRenderingMode;
    activity?: TelegramActivityVerbosity;
    timeInjection?: TelegramTimeMode;
    /** @deprecated use activity */
    activityVerbosity?: TelegramActivityVerbosity;
  };
  /** @deprecated use assistant.draftPreviews */
  draftPreviews?: boolean;
  /** @deprecated use assistant.draftPreviews */
  richDraftPreviews?: boolean;
  /** @deprecated use assistant.rendering */
  assistantRendering?: TelegramAssistantRenderingMode;
  voice?: {
    /** `hidden` is a read-only compatibility alias for the former manual mode. */
    replyMode?: "manual" | "hidden" | "mirror" | "always";
  };
  time?: TelegramTimeConfig;
  threads?: {
    /** Delete this instance's bound Thread on quit; new configs store false, legacy absence retains true. */
    automaticCleanup?: boolean;
    /** Automatic Thread title strategy shared by every profile; absent or invalid resolves to `letters`. */
    displayMode?: TelegramThreadDisplayMode;
  };
  /** Canonical bot/session profiles, including profiles.default. */
  profiles?: Record<string, TelegramBotProfile>;
}

interface TelegramGroupDestination {
  profile: string;
  chatId: number;
  threadId?: number;
}

export type TelegramAccessUserScope = "all" | "guest" | "groups";

export interface TelegramAccessAllowUser {
  userId: number;
  label?: string;
  scope?: TelegramAccessUserScope;
  addedAtMs?: number;
  updatedAtMs?: number;
}

export interface TelegramAccessDenyUser {
  userId: number;
  label?: string;
  addedAtMs?: number;
  updatedAtMs?: number;
}

// Old user records only carry creation time. Never rewrite it to identify an edit.
export function telegramAccessRevision(entry: TelegramAccessAllowUser | TelegramAccessDenyUser | TelegramAccessGroupConfig): number {
  return entry.updatedAtMs ?? ("userId" in entry ? entry.addedAtMs : undefined) ?? 0;
}

export type TelegramAccessGroupMembersPolicy =
  | "allowlist"
  | "all-except-denied";

export interface TelegramAccessGroupHistoryConfig {
  enabled?: boolean;
  maxMessages?: number;
  maxAgeMs?: number;
  maxBytes?: number;
}

export interface TelegramAccessGroupConfig {
  chatId: number;
  label?: string;
  enabled: boolean;
  members?: TelegramAccessGroupMembersPolicy;
  history?: TelegramAccessGroupHistoryConfig;
  updatedAtMs?: number;
}

/**
 * Per-profile multi-user access policy stored under `profiles.<name>.access`.
 * Numeric user/chat IDs are authoritative; `denyUsers` always overrides allow rules.
 */
export interface TelegramProfileAccessConfig {
  /** Retain one stamp, not per-user tombstones, to invalidate absent-user cards after removal. */
  userRevision?: number;
  guestEnabled?: boolean;
  guestRevision?: number;
  allowUsers?: TelegramAccessAllowUser[];
  denyUsers?: TelegramAccessDenyUser[];
  groups?: TelegramAccessGroupConfig[];
  allowedUserTools?: string[];
}

/**
 * Per-profile outbound delivery authorization stored under `profiles.<name>.delivery`.
 * Only identifiers listed here (or derived from durable local authority) may receive
 * model-supplied direct delivery targets.
 */
export interface TelegramProfileDeliveryConfig {
  /** Extra non-channel chat IDs explicitly authorized for direct outbound delivery. */
  chatIds?: number[];
  /** Channel targets (`@username` or negative numeric ID) authorized for channel posting. */
  channels?: Array<number | string>;
}

export type TelegramOutboundTargetAuthorizationReason =
  | "owner-dm"
  | "registered-thread"
  | "opt-in-group"
  | "configured-chat"
  | "channel-allowed";

export type TelegramOutboundTargetAuthorization =
  | { allowed: true; reason: TelegramOutboundTargetAuthorizationReason }
  | { allowed: false; reason: "not-authorized" };

/** Tool-facing verdict: a refusal always carries the actionable message to surface. */
export type TelegramOutboundTargetAuthorizationVerdict =
  | { allowed: true }
  | { allowed: false; message: string };

export type TelegramAccessSurface = "private" | "guest" | "group";
export type TelegramSenderRole = "owner" | "allowed";

export type TelegramAccessDecision =
  | { kind: "allow"; role: TelegramSenderRole }
  | { kind: "pair" }
  | {
      kind: "deny";
      silent: boolean;
      reason:
        | "unpaired"
        | "denied-user"
        | "guest-disabled"
        | "group-not-enabled"
        | "not-allowlisted"
        | "private-owner-only";
    };

export type TelegramAccessMutationResult<TValue = undefined> =
  | {
      ok: true;
      changed: boolean;
      access: TelegramProfileAccessConfig;
      value?: TValue;
      groupAutoEnabled?: boolean;
      autoDisabledGroupIds?: number[];
    }
  | {
      ok: false;
      reason:
        | "unpaired"
        | "is-owner"
        | "invalid-id"
        | "switch-required"
        | "user-blocked"
        | "stale"
        | "not-found";
    };

/**
 * Per-profile bot identity, paired owner, and optional access lists.
 * Stored under `profiles.<name>` in telegram.json.
 * Shared bridge settings (handlers, assistant, voice, time, threads) stay at
 * the top level and never leak into profiles.
 */
export interface TelegramBotProfile {
  botToken: string;
  botUsername?: string;
  botId?: number;
  allowedUserId?: number;
  access?: TelegramProfileAccessConfig;
  delivery?: TelegramProfileDeliveryConfig;
}

interface TelegramLegacyCursorCarrier {
  lastUpdateId?: number;
}

/** Profile names must contain only lowercase ASCII letters and digits; max 32 chars. */
const TELEGRAM_PROFILE_NAME_PATTERN = /^[a-z0-9]{1,32}$/;
const TELEGRAM_RESERVED_PROFILE_NAMES: ReadonlySet<string> = new Set([
  "main",
  "active",
]);

export function isValidTelegramProfileName(name: string): boolean {
  return (
    TELEGRAM_PROFILE_NAME_PATTERN.test(name) &&
    !TELEGRAM_RESERVED_PROFILE_NAMES.has(name)
  );
}

/** Only an exact profile/chat/topic allowlist entry can opt in; a chat-only entry is not a topic wildcard. */
export function isTelegramGroupDeliveryAllowed(
  config: TelegramConfig,
  policy: "group-message" | "group-reply",
  profile: string,
  target: { chatId: number; threadId?: number },
): boolean {
  const entries = policy === "group-message" ? config.groupMessages : config.groupReplies;
  return Array.isArray(entries) && entries.some(entry => {
    if (!isPlainConfigRecord(entry) || entry.profile !== profile) return false;
    const allowed = parseTelegramGroupTarget(entry);
    return allowed !== undefined && areTelegramTargetsEqual(allowed, target);
  });
}

function normalizeTelegramAccessLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\r\n\t]+/gu, " ").trim().slice(0, 128);
  return trimmed || undefined;
}

function normalizeTelegramAccessPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function normalizeTelegramAccessNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value < 0
    ? value
    : undefined;
}

function normalizeTelegramAccessHistoryConfig(
  raw: unknown,
): TelegramAccessGroupHistoryConfig | undefined {
  if (!isPlainConfigRecord(raw)) return undefined;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  const maxMessages = normalizeTelegramAccessPositiveInt(raw.maxMessages);
  const maxAgeMs = normalizeTelegramAccessPositiveInt(raw.maxAgeMs);
  const maxBytes = normalizeTelegramAccessPositiveInt(raw.maxBytes);
  const out: TelegramAccessGroupHistoryConfig = {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxMessages !== undefined ? { maxMessages } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export const TELEGRAM_GROUP_HISTORY_TOOL_NAME = "telegram_group_history";

function normalizeAccessUsers(raw: unknown, kind: "allow" | "deny") {
  const users = new Map<number, TelegramAccessAllowUser>();
  if (!Array.isArray(raw)) return users;
  for (const item of raw) {
    if (!isPlainConfigRecord(item)) continue;
    const userId = normalizeTelegramAccessPositiveInt(item.userId);
    if (userId === undefined) continue;
    // Scope constrains grants only. A stray scope must never discard a denial.
    const scope = kind === "allow" ? item.scope : undefined;
    if (scope !== undefined && scope !== "all" && scope !== "guest" && scope !== "groups") continue;
    const label = normalizeTelegramAccessLabel(item.label);
    const addedAtMs = normalizeTelegramAccessPositiveInt(item.addedAtMs);
    const updatedAtMs = normalizeTelegramAccessPositiveInt(item.updatedAtMs);
    users.set(userId, {
      userId,
      ...(label ? { label } : {}),
      ...(scope && scope !== "all" ? { scope } : {}),
      ...(addedAtMs !== undefined ? { addedAtMs } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    });
  }
  return users;
}

/** Invalid IDs, grant scopes and flags never create access. */
export function normalizeTelegramProfileAccessConfig(
  raw: unknown,
): TelegramProfileAccessConfig | undefined {
  if (!isPlainConfigRecord(raw)) return undefined;
  const allowById = normalizeAccessUsers(raw.allowUsers, "allow");
  const denyById = normalizeAccessUsers(raw.denyUsers, "deny");
  const groupsById = new Map<number, TelegramAccessGroupConfig>();
  if (Array.isArray(raw.groups)) {
    for (const item of raw.groups) {
      if (!isPlainConfigRecord(item)) continue;
      const chatId = normalizeTelegramAccessNegativeInt(item.chatId);
      if (chatId === undefined || typeof item.enabled !== "boolean") continue;
      const members: TelegramAccessGroupMembersPolicy | undefined =
        item.members === "all-except-denied"
          ? "all-except-denied"
          : item.members === "allowlist"
            ? "allowlist"
            : undefined;
      const label = normalizeTelegramAccessLabel(item.label);
      const history = normalizeTelegramAccessHistoryConfig(item.history);
      const updatedAtMs = normalizeTelegramAccessPositiveInt(item.updatedAtMs);
      groupsById.set(chatId, {
        chatId,
        ...(label ? { label } : {}),
        enabled: item.enabled,
        ...(members && members !== "allowlist" ? { members } : {}),
        ...(history ? { history } : {}),
        ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      });
    }
  }
  const groups = [...groupsById.values()];
  // Ambiguous legacy bindings require an explicit choice, never array-order selection.
  if (groups.filter(group => group.enabled).length > 1) {
    for (const group of groups) group.enabled = false;
  }
  const guestRevision = normalizeTelegramAccessPositiveInt(raw.guestRevision);
  const tools = Array.isArray(raw.allowedUserTools)
    ? Array.from(
        new Set(
          raw.allowedUserTools
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
        ),
      )
    : undefined;
  const userRevision = normalizeTelegramAccessPositiveInt(raw.userRevision);
  const normalized: TelegramProfileAccessConfig = {
    ...(userRevision ? { userRevision } : {}),
    ...(allowById.size > 0 ? { allowUsers: [...allowById.values()] } : {}),
    ...(denyById.size > 0 ? { denyUsers: [...denyById.values()] } : {}),
    ...(groups.length ? { groups } : {}),
    ...(raw.guestEnabled !== undefined ? { guestEnabled: raw.guestEnabled === true } : {}),
    ...(guestRevision ? { guestRevision } : {}),
    ...(tools && tools.length > 0 ? { allowedUserTools: tools } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

// A shortcut from a shared conversation is valid only for the policy that gave it meaning.
export function telegramAccessContext(access: TelegramProfileAccessConfig, surface: "guest" | "group") {
  if (surface === "guest") return access.guestEnabled === false ? undefined : "v" + (access.guestRevision ?? 0).toString(36);
  const active = access.groups?.find(group => group.enabled);
  return active ? "g" + telegramGroupPolicyStamp(access, active.chatId) : undefined;
}

export function telegramGroupPolicyStamp(access: TelegramProfileAccessConfig, chatId: number): string {
  const groups = normalizeTelegramProfileAccessConfig(access)?.groups;
  return createHash("sha256").update(JSON.stringify([
    groups?.find(group => group.enabled) ?? null,
    groups?.find(group => group.chatId === chatId) ?? null,
  ])).digest("hex").slice(0, 16);
}

/**
 * Reconciles all opt-in group chat IDs known to one profile across `profiles.<name>.access.groups`
 * and companion delivery destinations (`groupReplies` / `groupMessages`) without conflating their grants.
 */
export function listTelegramOptInGroupIds(
  config: TelegramConfig,
  profileName: string = TELEGRAM_DEFAULT_PROFILE_NAME,
): number[] {
  const ids = new Set<number>();
  const disabledIds = new Set<number>();
  const profileAccess = normalizeTelegramProfileAccessConfig(
    config.profiles?.[profileName]?.access ?? config.access,
  );
  for (const group of profileAccess?.groups ?? []) {
    if (group.enabled) ids.add(group.chatId);
    else disabledIds.add(group.chatId);
  }
  for (const entries of [config.groupReplies, config.groupMessages]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainConfigRecord(entry) || entry.profile !== profileName) continue;
      const target = parseTelegramGroupTarget(entry);
      if (target && !disabledIds.has(target.chatId)) ids.add(target.chatId);
    }
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * Normalizes `profiles.<name>.delivery`. Invalid entries are dropped fail-closed;
 * an empty result means "no extra authorization".
 */
export function normalizeTelegramProfileDeliveryConfig(
  value: unknown,
): TelegramProfileDeliveryConfig | undefined {
  if (!isPlainConfigRecord(value)) return undefined;
  const chatIds: number[] = [];
  const seenChatIds = new Set<number>();
  if (Array.isArray(value.chatIds)) {
    for (const entry of value.chatIds) {
      if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry === 0) {
        continue;
      }
      if (seenChatIds.has(entry)) continue;
      seenChatIds.add(entry);
      chatIds.push(entry);
    }
  }
  const channels: Array<number | string> = [];
  const seenChannels = new Set<string>();
  if (Array.isArray(value.channels)) {
    for (const entry of value.channels) {
      const normalized = normalizeTelegramChannelTarget(entry);
      if (normalized === undefined) continue;
      const key = String(normalized).toLowerCase();
      if (seenChannels.has(key)) continue;
      seenChannels.add(key);
      channels.push(normalized);
    }
  }
  const normalized: TelegramProfileDeliveryConfig = {
    ...(chatIds.length > 0 ? { chatIds } : {}),
    ...(channels.length > 0 ? { channels } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Accepts an exact `@username` or a negative numeric channel ID; everything else is invalid. */
export function normalizeTelegramChannelTarget(
  value: unknown,
): number | string | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value < 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^@[A-Za-z0-9_]{5,32}$/u.test(trimmed)) return undefined;
  return `@${trimmed.slice(1)}`;
}

function areTelegramChannelTargetsEqual(
  a: number | string,
  b: number | string,
): boolean {
  return typeof a === "number" || typeof b === "number"
    ? a === b
    : a.toLowerCase() === b.toLowerCase();
}

/**
 * Authorizes model-supplied outbound delivery targets against durable local authority
 * instead of trusting a bare chat ID. Fail-closed: anything not provably owned by this
 * profile is refused, so a prompt injection cannot pick an arbitrary destination.
 */
export function createTelegramOutboundTargetAuthorizer(deps: {
  getConfig: () => TelegramConfig;
  getProfileName: () => string | undefined;
  getAssignedTarget?: () => TelegramTarget | undefined;
  /** Active registered Thread targets for this profile; a passive list, not a new authority. */
  listRegisteredTargets?: () => readonly TelegramTarget[];
}): {
  authorizeChat: (
    chatId: number,
    threadId?: number,
  ) => TelegramOutboundTargetAuthorization;
  authorizeChannel: (channel: number | string) => TelegramOutboundTargetAuthorization;
  /** Tool-port form: same decision plus the exact operator-facing refusal text. */
  authorizeChatTarget: (
    chatId: number,
    threadId?: number,
  ) => TelegramOutboundTargetAuthorizationVerdict;
  authorizeChannelTarget: (
    channel: number | string,
  ) => TelegramOutboundTargetAuthorizationVerdict;
  describeAuthorizedTargets: () => string;
} {
  const readProfile = () => {
    const config = deps.getConfig();
    const profileName = deps.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
    const profile = config.profiles?.[profileName];
    return {
      allowedUserId: profile?.allowedUserId ?? config.allowedUserId,
      access: normalizeTelegramProfileAccessConfig(
        profile?.access ?? config.access,
      ),
      delivery: normalizeTelegramProfileDeliveryConfig(
        profile?.delivery ?? config.delivery,
      ),
    };
  };

  const isRegisteredTarget = (chatId: number): boolean => {
    const assigned = deps.getAssignedTarget?.();
    if (assigned?.chatId === chatId) return true;
    const targets = deps.listRegisteredTargets?.() ?? [];
    return targets.some((target) => target.chatId === chatId);
  };

  /**
   * A Thread id narrows authority, never widens it: it must name an exact active
   * Thread of this profile. Enabled groups also cover their forum topics.
   */
  const isRegisteredThread = (chatId: number, threadId: number): boolean => {
    const assigned = deps.getAssignedTarget?.();
    if (assigned?.chatId === chatId && assigned.threadId === threadId) return true;
    const targets = deps.listRegisteredTargets?.() ?? [];
    return targets.some(
      (target) => target.chatId === chatId && target.threadId === threadId,
    );
  };

  const authorizeChatVerdict = (
    chatId: number,
    threadId?: number,
  ): TelegramOutboundTargetAuthorization => {
    if (!Number.isSafeInteger(chatId) || chatId === 0) {
      return { allowed: false, reason: "not-authorized" };
    }
    const { allowedUserId, access, delivery } = readProfile();
    if (threadId !== undefined) {
      if (!Number.isSafeInteger(threadId) || threadId <= 0) {
        return { allowed: false, reason: "not-authorized" };
      }
      if (isRegisteredThread(chatId, threadId)) {
        return { allowed: true, reason: "registered-thread" };
      }
      if (
        access?.groups?.some(
          (group) => group.chatId === chatId && group.enabled,
        )
      ) {
        return { allowed: true, reason: "opt-in-group" };
      }
      return { allowed: false, reason: "not-authorized" };
    }
    if (allowedUserId !== undefined && chatId === allowedUserId) {
      return { allowed: true, reason: "owner-dm" };
    }
    if (isRegisteredTarget(chatId)) {
      return { allowed: true, reason: "registered-thread" };
    }
    if (
      access?.groups?.some(
        (group) => group.chatId === chatId && group.enabled,
      )
    ) {
      return { allowed: true, reason: "opt-in-group" };
    }
    if (delivery?.chatIds?.includes(chatId)) {
      return { allowed: true, reason: "configured-chat" };
    }
    return { allowed: false, reason: "not-authorized" };
  };

  return {
    authorizeChat: authorizeChatVerdict,
    authorizeChannel(channel) {
      const normalized = normalizeTelegramChannelTarget(channel);
      if (normalized === undefined) {
        return { allowed: false, reason: "not-authorized" };
      }
      const { delivery } = readProfile();
      if (
        delivery?.channels?.some((entry) =>
          areTelegramChannelTargetsEqual(entry, normalized),
        )
      ) {
        return { allowed: true, reason: "channel-allowed" };
      }
      return { allowed: false, reason: "not-authorized" };
    },
    authorizeChatTarget(chatId, threadId) {
      if (threadId !== undefined) {
        if (authorizeChatVerdict(chatId, threadId).allowed) {
          return { allowed: true };
        }
        return {
          allowed: false,
          message: `Telegram delivery to thread ${threadId} of chat ${chatId} is not authorized. Thread delivery requires an active registered Thread of this profile; group topics require an enabled group (/group on or Settings → Access).`,
        };
      }
      if (authorizeChatVerdict(chatId).allowed) return { allowed: true };
      const profileName = deps.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
      return {
        allowed: false,
        message: `Telegram direct delivery to chat ${chatId} is not authorized. Authorize it by enabling the group (/group on or Settings → Access), using a registered Thread, or listing it in profiles.${profileName}.delivery.chatIds.`,
      };
    },
    authorizeChannelTarget(channel) {
      const normalized = normalizeTelegramChannelTarget(channel);
      const { delivery } = readProfile();
      if (
        normalized !== undefined &&
        delivery?.channels?.some((entry) =>
          areTelegramChannelTargetsEqual(entry, normalized),
        )
      ) {
        return { allowed: true };
      }
      const profileName = deps.getProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
      return {
        allowed: false,
        message: `Telegram channel delivery to ${String(channel)} is not authorized. Add it to profiles.${profileName}.delivery.channels to allow posting there.`,
      };
    },
    describeAuthorizedTargets() {
      const { access, delivery } = readProfile();
      const parts = ["the paired owner DM", "registered Threads"];
      const groups = (access?.groups ?? []).filter((group) => group.enabled);
      if (groups.length > 0) parts.push("enabled groups");
      if ((delivery?.chatIds?.length ?? 0) > 0) {
        parts.push("`profiles.<name>.delivery.chatIds`");
      }
      return parts.join(", ");
    },
  };
}

/**
 * Evaluates sender access across private DM, Guest Mode, and group chats.
 * Fail-closed: `denyUsers` always overrides allow rules; allowlisted users never gain private DM access;
 * group denials are silent to avoid spamming unauthorized chatter.
 */
export function evaluateTelegramSenderAccess(input: {
  surface: TelegramAccessSurface;
  userId: number;
  chatId?: number;
  allowedUserId?: number;
  access?: TelegramProfileAccessConfig;
}): TelegramAccessDecision {
  const { surface, userId, chatId, allowedUserId } = input;
  if (surface === "private") {
    if (allowedUserId === undefined) return { kind: "pair" };
    if (userId === allowedUserId) return { kind: "allow", role: "owner" };
    return { kind: "deny", silent: false, reason: "private-owner-only" };
  }
  const access = normalizeTelegramProfileAccessConfig(input.access);
  if (surface === "guest" && access?.guestEnabled === false) {
    return { kind: "deny", silent: true, reason: "guest-disabled" };
  }
  if (allowedUserId === undefined) {
    return {
      kind: "deny",
      silent: surface === "group",
      reason: "unpaired",
    };
  }
  if (userId === allowedUserId) {
    return { kind: "allow", role: "owner" };
  }
  const isDenied =
    access?.denyUsers?.some((entry) => entry.userId === userId) === true;
  if (isDenied) {
    return {
      kind: "deny",
      silent: surface === "group",
      reason: "denied-user",
    };
  }
  if (surface === "guest") {
    const allowed = access?.allowUsers?.find((entry) => entry.userId === userId);
    if (allowed && (allowed.scope ?? "all") !== "groups") {
      return { kind: "allow", role: "allowed" };
    }
    return { kind: "deny", silent: false, reason: "not-allowlisted" };
  }
  // surface === "group"
  if (
    typeof chatId !== "number" ||
    !Number.isSafeInteger(chatId) ||
    chatId >= 0
  ) {
    return { kind: "deny", silent: true, reason: "group-not-enabled" };
  }
  const group = access?.groups?.find((entry) => entry.chatId === chatId);
  if (!group?.enabled) {
    return { kind: "deny", silent: true, reason: "group-not-enabled" };
  }
  if (group.members === "all-except-denied") {
    return { kind: "allow", role: "allowed" };
  }
  const allowed = access?.allowUsers?.find((entry) => entry.userId === userId);
  if (allowed && (allowed.scope ?? "all") !== "guest") {
    return { kind: "allow", role: "allowed" };
  }
  return { kind: "deny", silent: true, reason: "not-allowlisted" };
}

/** List defined profile names. */
export function getTelegramProfileNames(config: TelegramConfig): string[] {
  return Object.keys(config.profiles ?? {}).sort();
}

export interface TelegramConfigStore {
  get: () => TelegramConfig;
  getStoredConfig: () => TelegramConfig;
  /** Read-only original config/profile/token lifetime; never pairing or transport authority. */
  captureConnectionScope: (expectedProfile?: string, options?: {
    allowCursorCutover?: true;
    allowPairedOwnerObservation?: true;
  }) => () => boolean;
  set: (config: TelegramConfig) => void;
  setProfile: (profileName: string, profile: TelegramBotProfile) => void;
  update: (mutate: (config: TelegramConfig) => void) => void;
  activateProfile: (profileName: string | undefined) => boolean;
  getActiveProfileName: () => string | undefined;
  /** Resolve one profile without changing the active identity; omission selects the active profile. */
  getBotToken: (profileName?: string) => string | undefined;
  getBotTokenDiagnostic: (profileName?: string) => string | undefined;
  hasBotToken: () => boolean;
  getAllowedUserId: () => number | undefined;
  getLegacyPollingCursor: () => number | undefined;
  captureLegacyPollingCursor: (expected: number) => {
    withCursor: (publish: () => void) => void;
    remove: (confirm: () => void, guard?: (remove: () => void) => void) => Promise<void>;
  };
  getInboundHandlers: () => TelegramInboundHandlerConfig[] | undefined;
  getAttachmentHandlers: () => TelegramInboundHandlerConfig[] | undefined;
  getOutboundHandlers: () => TelegramOutboundHandlerConfig[] | undefined;
  setAllowedUserId: (userId: number) => void;
  /** Publish an unpaired profile owner atomically; true only for the resulting exact owner. */
  persistAllowedUserId: (
    userId: number,
    assertExecutionCurrent?: () => void,
    commitIfOwned?: (commit: () => void) => boolean,
  ) => Promise<boolean>;
  /** Worker publication under the exact election. The synchronous source scope encloses the grant. */
  publishPairing: (
    profileName: string,
    tokenSha256: string,
    userId: number,
    withSource: (publish: () => void) => void,
    assertPublication: () => void,
  ) => boolean;
  /** Trusted synchronous publication only; caller acquires Workspace admission before this config transaction. */
  withPairingAdmission: <T>(
    profileName: string,
    tokenSha256: string,
    publish: (preApprovalExcluded: boolean, owner: number | undefined, access?: TelegramProfileAccessConfig) => T,
    mode?: "try",
  ) => T;
  /** Adopt the elected Worker's persisted grant after rechecking the captured host attempt. */
  observePairedOwner: (profileName: string, tokenSha256: string, assertCurrent: () => void) => number | undefined;
  /** Observe an existing exact owner and refresh an unpaired cache; never create an owner. Callback must be synchronous. */
  withPairedUserAdmission: <T>(
    profileName: string,
    tokenSha256: string,
    userId: number,
    publish: () => T,
    assertExecutionCurrent?: () => void,
  ) => { admitted: false } | { admitted: true; value: T };
  /** Strict read-only current channel grant under the shared config transaction; never loads or repairs. */
  authorizeCurrentGroupDelivery(profileName: string, tokenSha256: string, operator: number,
    kind: "group-reply" | "group-message", target: { chatId: number; threadId?: number }): boolean;
  authorizeCurrentChannelDelivery: (input: {
    profileName: string;
    tokenSha256: string;
    operatorUserId: number;
    requestedChannel: number | string;
    /** Journal-confirmed numeric destination, accepted only for already-published mutations. */
    confirmedChannelId?: number;
  }) => boolean;
  /** Atomically mutate `profiles.<active>.access` inside the shared config file transaction. */
  mutateProfileAccess: <T>(
    mutate: (
      current: TelegramProfileAccessConfig,
      profile: TelegramBotProfile,
    ) => { next: TelegramProfileAccessConfig | undefined; result: T },
    options?: { assertCurrent?: () => void },
  ) => Promise<T>;
  load: () => Promise<void>;
  didLastLoadRecoverInvalidConfig: () => boolean;
  persist: (
    config?: TelegramConfig,
    options?: { isCurrent?: () => boolean },
  ) => Promise<void>;
}

export function createTelegramConfigBotIdGetter(
  store: Pick<TelegramConfigStore, "get">,
): () => number | undefined {
  return () => store.get().botId;
}

export function createTelegramActiveProfileKeyGetter(
  store: Pick<TelegramConfigStore, "getActiveProfileName">,
): () => string {
  return () => store.getActiveProfileName() ?? TELEGRAM_DEFAULT_PROFILE_NAME;
}

export interface TelegramConfigStoreOptions {
  onAccessChanged?: (profile: string | undefined, access?: TelegramProfileAccessConfig) => void;
  initialConfig?: TelegramConfig;
  agentDir?: string;
  configPath?: string;
  /** Environment used to resolve `$NAME` token references; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export interface TelegramInvalidConfigRecovery {
  configPath: string;
  recoveryPath: string;
  error: unknown;
}

type TelegramMutableConfigStore = Pick<
  TelegramConfigStore,
  "get" | "set" | "persist"
> & {
  load?: () => Promise<void>;
  didLastLoadRecoverInvalidConfig?: () => boolean;
  withPairingAdmission?: TelegramConfigStore["withPairingAdmission"];
  getActiveProfileName?: TelegramConfigStore["getActiveProfileName"];
  getBotToken?: TelegramConfigStore["getBotToken"];
  mutateProfileAccess?: TelegramConfigStore["mutateProfileAccess"];
};

function isEmptyTelegramConfig(config: TelegramConfig): boolean {
  return Object.keys(config).length === 0;
}

async function loadLatestTelegramConfig(
  configStore: TelegramMutableConfigStore,
): Promise<void> {
  if (!configStore.load) return;
  const before = configStore.get();
  await configStore.load();
  if (
    !isEmptyTelegramConfig(before) &&
    isEmptyTelegramConfig(configStore.get())
  ) {
    configStore.set(before);
  }
}

function getInvalidTelegramConfigRecoveryPath(configPath: string): string {
  return `${configPath}.invalid-${process.pid}-${Date.now()}`;
}

export async function readTelegramConfig(
  configPath: string,
  options: {
    onInvalidConfig?: (recovery: TelegramInvalidConfigRecovery) => void;
  } = {},
): Promise<TelegramConfig> {
  if (!existsSync(configPath)) return {};
  const content = readFileSync(configPath, "utf8");
  try {
    return JSON.parse(content) as TelegramConfig;
  } catch {
    // Atomic config publication makes ordinary reads safe without serialization.
    // Acquire the transaction only before destructive invalid-file recovery.
    return withTelegramFileTransaction(`${configPath}.transaction`, () => {
      if (!existsSync(configPath)) return {};
      const identity = statSync(configPath);
      const currentContent = readFileSync(configPath, "utf8");
      try {
        return JSON.parse(currentContent) as TelegramConfig;
      } catch (error) {
        const currentIdentity = statSync(configPath);
        if (
          currentIdentity.dev !== identity.dev ||
          currentIdentity.ino !== identity.ino ||
          currentIdentity.size !== identity.size ||
          currentIdentity.mtimeMs !== identity.mtimeMs
        ) {
          throw new Error(
            `Telegram config changed while validating invalid content: ${configPath}`,
            { cause: error },
          );
        }
        const recoveryPath = getInvalidTelegramConfigRecoveryPath(configPath);
        renameSync(configPath, recoveryPath);
        options.onInvalidConfig?.({ configPath, recoveryPath, error });
        return {};
      }
    });
  }
}

function cloneTelegramConfig<T>(value: T): T {
  return structuredClone(value);
}

function configValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeTelegramConfigDelta(
  base: Record<string, unknown>,
  desired: Record<string, unknown>,
  latest: Record<string, unknown>,
): Record<string, unknown> {
  const merged = cloneTelegramConfig(latest);
  for (const key of new Set([...Object.keys(base), ...Object.keys(desired)])) {
    const baseHas = Object.hasOwn(base, key);
    const desiredHas = Object.hasOwn(desired, key);
    const baseValue = base[key];
    const desiredValue = desired[key];
    if (baseHas === desiredHas && configValuesEqual(baseValue, desiredValue)) {
      continue;
    }
    if (!desiredHas) {
      delete merged[key];
      continue;
    }
    if (
      isPlainConfigRecord(desiredValue) &&
      (!baseHas || isPlainConfigRecord(baseValue))
    ) {
      merged[key] = mergeTelegramConfigDelta(
        isPlainConfigRecord(baseValue) ? baseValue : {},
        desiredValue,
        isPlainConfigRecord(merged[key]) ? merged[key] : {},
      );
      continue;
    }
    merged[key] = cloneTelegramConfig(desiredValue);
  }
  return merged;
}

function readTelegramConfigForTransaction(configPath: string): TelegramConfig | undefined {
  if (!existsSync(configPath)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  if (!isPlainConfigRecord(parsed)) {
    throw new Error(`Invalid Telegram config object: ${configPath}`);
  }
  return parsed as TelegramConfig;
}

function writeTelegramConfigInTransaction(
  agentDir: string,
  configPath: string,
  config: TelegramConfig,
  assertPublication?: () => void,
): void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const tempConfigPath = `${configPath}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tempConfigPath, `${JSON.stringify(config, null, "\t")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(tempConfigPath, 0o600);
    replaceTelegramConfigFile(tempConfigPath, configPath, assertPublication);
    chmodSync(configPath, 0o600);
  } finally {
    try {
      unlinkSync(tempConfigPath);
    } catch {
      /* rename consumed the temp file or cleanup is best effort */
    }
  }
}

export function getTelegramProfileFields(
  config: TelegramConfig,
): TelegramBotProfile | undefined {
  const token = config.botToken?.trim();
  if (!token) return undefined;
  return { botToken: token, ...pickTelegramRootProfileFields(config) };
}

/** Root-level profile fields other than the token, including the retired legacy cursor. */
function pickTelegramRootProfileFields(
  config: TelegramConfig,
): Omit<TelegramBotProfile, "botToken"> & TelegramLegacyCursorCarrier {
  const legacyCursor = (config as TelegramConfig & TelegramLegacyCursorCarrier)
    .lastUpdateId;
  return {
    ...(config.botUsername !== undefined
      ? { botUsername: config.botUsername }
      : {}),
    ...(config.botId !== undefined ? { botId: config.botId } : {}),
    ...(config.allowedUserId !== undefined
      ? { allowedUserId: config.allowedUserId }
      : {}),
    ...(config.access !== undefined ? { access: config.access } : {}),
    ...(config.delivery !== undefined ? { delivery: config.delivery } : {}),
    ...(legacyCursor !== undefined ? { lastUpdateId: legacyCursor } : {}),
  };
}

function omitTelegramRootProfileFields(config: TelegramConfig): TelegramConfig {
  const {
    botToken: _botToken,
    botUsername: _botUsername,
    botId: _botId,
    allowedUserId: _allowedUserId,
    access: _access,
    delivery: _delivery,
    lastUpdateId: _lastUpdateId,
    ...sharedConfig
  } = config as TelegramConfig & TelegramLegacyCursorCarrier;
  return sharedConfig;
}

function omitRetiredProactivePush(config: TelegramConfig): {
  config: TelegramConfig;
  changed: boolean;
} {
  const assistant = config.assistant as
    | (NonNullable<TelegramConfig["assistant"]> & { proactivePush?: unknown })
    | undefined;
  if (!assistant || !Object.hasOwn(assistant, "proactivePush")) {
    return { config, changed: false };
  }
  const { proactivePush: _proactivePush, ...remainingAssistant } = assistant;
  const next = { ...config };
  if (Object.keys(remainingAssistant).length > 0) {
    next.assistant = remainingAssistant;
  } else {
    delete next.assistant;
  }
  return { config: next, changed: true };
}

export function normalizeTelegramDefaultProfileConfig(config: TelegramConfig): {
  config: TelegramConfig;
  changed: boolean;
} {
  const retiredProactivePush = omitRetiredProactivePush(config);
  config = retiredProactivePush.config;
  const hasLegacyRootProfile = [
    "botToken",
    "botUsername",
    "botId",
    "allowedUserId",
    "lastUpdateId",
  ].some((field) => Object.hasOwn(config, field));
  if (!hasLegacyRootProfile) {
    return { config, changed: retiredProactivePush.changed };
  }
  const canonicalProfile = config.profiles?.[TELEGRAM_DEFAULT_PROFILE_NAME];
  const legacyToken = config.botToken?.trim();
  if (Object.hasOwn(config, "botToken") && !legacyToken) {
    throw new Error("Legacy Telegram default profile has no bot token");
  }
  const legacyProfile: Partial<TelegramBotProfile> &
    TelegramLegacyCursorCarrier = {
    ...(legacyToken ? { botToken: legacyToken } : {}),
    ...pickTelegramRootProfileFields(config),
  };
  if (!canonicalProfile && !legacyToken) {
    throw new Error("Legacy Telegram default profile has no bot token");
  }
  const hasConflict = canonicalProfile
    ? Object.entries(legacyProfile).some(
        ([field, value]) =>
          Object.hasOwn(canonicalProfile, field) &&
          !configValuesEqual(
            canonicalProfile[field as keyof TelegramBotProfile],
            value,
          ),
      )
    : false;
  if (hasConflict) {
    throw new Error(
      "Conflicting Telegram default profile identity at root and profiles.default",
    );
  }
  const normalizedProfile: TelegramBotProfile = canonicalProfile
    ? { ...legacyProfile, ...canonicalProfile }
    : (legacyProfile as TelegramBotProfile);
  return {
    config: {
      ...omitTelegramRootProfileFields(config),
      profiles: {
        ...(config.profiles ?? {}),
        [TELEGRAM_DEFAULT_PROFILE_NAME]: normalizedProfile,
      },
    },
    changed: true,
  };
}

function applyTelegramProfile(
  config: TelegramConfig,
  profileName: string | undefined,
): TelegramConfig {
  const effectiveProfileName = profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  const profile = config.profiles?.[effectiveProfileName];
  if (!profile) return omitTelegramRootProfileFields(config);
  return {
    ...omitTelegramRootProfileFields(config),
    ...profile,
  };
}

function storeTelegramEffectiveConfig(
  baseConfig: TelegramConfig,
  nextConfig: TelegramConfig,
  profileName: string | undefined,
): TelegramConfig {
  const effectiveProfileName = profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
  const profile = getTelegramProfileFields(nextConfig);
  const profiles = { ...(baseConfig.profiles ?? {}) };
  if (profile) profiles[effectiveProfileName] = profile;
  else delete profiles[effectiveProfileName];
  return {
    ...omitTelegramRootProfileFields(nextConfig),
    profiles: Object.keys(profiles).length > 0 ? profiles : undefined,
  };
}

export function createTelegramConfigStore(
  options: TelegramConfigStoreOptions = {},
): TelegramConfigStore {
  let config: TelegramConfig = normalizeTelegramDefaultProfileConfig(
    cloneTelegramConfig(options.initialConfig ?? {}),
  ).config;
  let persistedConfig: TelegramConfig = {};
  const cursorCutovers = new WeakMap<TelegramConfig, TelegramConfig>();
  const pairedOwnerObservations = new WeakMap<TelegramConfig, TelegramConfig>();
  let mutationVersion = 0;
  let persistQueue: Promise<void> = Promise.resolve();
  let activeProfileName: string | undefined, profileGeneration = 0;
  let lastLoadRecoveredInvalidConfig = false;
  const agentDir = options.agentDir ?? resolveAgentDir();
  const configPath = options.configPath ?? getConfigPath();
  const env = options.env ?? process.env;
  const getEffectiveConfig = () =>
    applyTelegramProfile(config, activeProfileName);
  const observeAccess = (previous: TelegramConfig) => {
    if (!options.onAccessChanged) return;
    const before = applyTelegramProfile(previous, activeProfileName);
    const after = getEffectiveConfig();
    if (!configValuesEqual(before.access, after.access) || before.botToken !== after.botToken) {
      options.onAccessChanged(activeProfileName, before.botToken === after.botToken
        ? normalizeTelegramProfileAccessConfig(after.access) : undefined);
    }
  };
  const setEffectiveConfig = (nextConfig: TelegramConfig) => {
    const previous = config;
    config = storeTelegramEffectiveConfig(
      config,
      nextConfig,
      activeProfileName,
    );
    mutationVersion += 1;
    observeAccess(previous);
  };
  const adoptPersistedConfig = (
    merged: TelegramConfig,
    preserveLocalChanges: boolean,
  ) => {
    // Local edits are relative to the latest observation, not a queued write's older request baseline.
    const nextConfig = preserveLocalChanges
      ? (mergeTelegramConfigDelta(
          persistedConfig as Record<string, unknown>,
          config as Record<string, unknown>,
          merged as Record<string, unknown>,
        ) as TelegramConfig)
      : cloneTelegramConfig(merged);
    const previous = config;
    persistedConfig = cloneTelegramConfig(merged);
    config = nextConfig;
    observeAccess(previous);
  };
  const withPersistedProfile = <T>(
    profileName: string,
    tokenSha256: string,
    observe: (latest: TelegramConfig, profile: TelegramBotProfile) => T,
    mode?: "try",
  ): T => {
    if (
      (profileName !== TELEGRAM_DEFAULT_PROFILE_NAME &&
        !isValidTelegramProfileName(profileName)) ||
      !/^[a-f0-9]{64}$/u.test(tokenSha256)
    ) {
      throw new Error("Invalid Telegram pairing admission identity.");
    }
    return withTelegramFileTransaction(`${configPath}.transaction`, () => {
      const latest = readTelegramConfigForTransaction(configPath) ?? {};
      const profile = latest.profiles?.[profileName];
      const resolvedToken =
        typeof profile?.botToken === "string"
          ? resolveTelegramBotToken(profile.botToken, env)
          : undefined;
      if (
        !profile ||
        !resolvedToken ||
        createHash("sha256").update(resolvedToken).digest("hex") !==
          tokenSha256 ||
        (profile.allowedUserId !== undefined &&
          (!Number.isSafeInteger(profile.allowedUserId) ||
            profile.allowedUserId <= 0))
      ) {
        throw new Error(
          "Telegram pairing admission authority is unavailable or changed.",
        );
      }
      return observe(latest, profile);
    }, mode === "try" ? TELEGRAM_TRY_FILE_TRANSACTION : undefined);
  };
  const adoptPairedOwner = (latest: TelegramConfig, profileName: string, profile: TelegramBotProfile, userId: number) => {
    const current = getEffectiveConfig(), previousOwner = persistedConfig.profiles?.[profileName]?.allowedUserId;
    if ((activeProfileName ?? TELEGRAM_DEFAULT_PROFILE_NAME) !== profileName || current.botToken !== profile.botToken ||
        (current.allowedUserId !== undefined && current.allowedUserId !== userId) ||
        (current.allowedUserId === undefined && previousOwner !== undefined))
      throw new Error("Telegram paired admission lost local profile authority.");
    // Observation is not a local grant edit.
    const previous = config;
    adoptPersistedConfig(latest, true);
    if (previous !== config) pairedOwnerObservations.set(previous, config);
  };
  const publishPairing = (
    profileName: string, tokenSha256: string, userId: number,
    withSource: (publish: () => void) => void,
    assertPublication: (() => void) | undefined,
    expectedReference?: string,
  ): TelegramConfig => {
    if (!Number.isSafeInteger(userId) || userId <= 0)
      throw new Error("Invalid Telegram pairing user ID.");
    return withPersistedProfile(profileName, tokenSha256, (latest, profile) => {
      if (expectedReference !== undefined && profile.botToken !== expectedReference)
        throw new Error("Telegram pairing profile is unavailable or changed.");
      let observed = false, open = true;
      try {
        withSource(() => {
          if (!open) throw new Error("Telegram pairing publication is no longer available.");
          open = false;
          if (profile.allowedUserId === undefined) {
            profile.allowedUserId = userId;
            writeTelegramConfigInTransaction(agentDir, configPath, latest, assertPublication);
          }
          observed = true;
        });
      } finally { open = false; }
      if (!observed) throw new Error("Telegram pairing publication did not execute.");
      return latest;
    });
  };
  const authorizeCurrentChannelDelivery: TelegramConfigStore["authorizeCurrentChannelDelivery"] = (input) => {
    try {
      if (!Number.isSafeInteger(input.operatorUserId) || input.operatorUserId <= 0) return false;
      const requested = normalizeTelegramChannelTarget(input.requestedChannel);
      if (requested === undefined) return false;
      if (input.confirmedChannelId !== undefined &&
          normalizeTelegramChannelTarget(input.confirmedChannelId) === undefined) return false;
      const profilesLoaded = Object.keys(config.profiles ?? {}).length > 0;
      if (activeProfileName !== undefined
        ? activeProfileName !== input.profileName
        : profilesLoaded && input.profileName !== TELEGRAM_DEFAULT_PROFILE_NAME) return false;
      return withPersistedProfile(input.profileName, input.tokenSha256, (latest, profile) => {
        if (profile.allowedUserId !== input.operatorUserId) return false;
        const delivery = normalizeTelegramProfileDeliveryConfig(
          profile.delivery ?? (input.profileName === TELEGRAM_DEFAULT_PROFILE_NAME ? latest.delivery : undefined),
        );
        const channels = delivery?.channels ?? [];
        return channels.some(entry => areTelegramChannelTargetsEqual(entry, requested)) ||
          (input.confirmedChannelId !== undefined &&
            channels.some(entry => typeof entry === "number" && entry === input.confirmedChannelId));
      });
    } catch {
      return false;
    }
  };
  return {
    get: getEffectiveConfig,
    getStoredConfig: () => config,
    captureConnectionScope(expectedProfile, options) {
      let captured = config;
      const profile = activeProfileName, generation = profileGeneration, allowCursorCutover = options?.allowCursorCutover;
      const allowPairedOwnerObservation = options?.allowPairedOwnerObservation;
      const token = resolveTelegramBotToken(applyTelegramProfile(captured, profile).botToken, env);
      let lost = !token || expectedProfile !== undefined && (profile ?? TELEGRAM_DEFAULT_PROFILE_NAME) !== expectedProfile, checking = false;
      const current = () => {
        if (lost || checking) { lost = true; return false; }
        checking = true;
        try {
          const observed = resolveTelegramBotToken(applyTelegramProfile(config, activeProfileName).botToken, env);
          if (allowCursorCutover && cursorCutovers.get(captured) === config) captured = config;
          if (allowPairedOwnerObservation && pairedOwnerObservations.get(captured) === config) captured = config;
          if (config !== captured || activeProfileName !== profile || profileGeneration !== generation || observed !== token) lost = true;
        } catch { lost = true; }
        finally { checking = false; }
        return !lost;
      };
      current();
      return current;
    },
    set: setEffectiveConfig,
    setProfile: (profileName, profile) => {
      const previous = config;
      config = {
        ...omitTelegramRootProfileFields(config),
        profiles: {
          ...(config.profiles ?? {}),
          [profileName]: cloneTelegramConfig(profile),
        },
      };
      mutationVersion += 1;
      observeAccess(previous);
    },
    update: (mutate) => {
      const nextConfig = getEffectiveConfig();
      mutate(nextConfig);
      setEffectiveConfig(nextConfig);
    },
    activateProfile: (profileName) => {
      const normalizedProfileName =
        !profileName || profileName === TELEGRAM_DEFAULT_PROFILE_NAME
          ? undefined
          : profileName;
      if (normalizedProfileName && !config.profiles?.[normalizedProfileName]) {
        return false;
      }
      if (activeProfileName !== normalizedProfileName) {
        profileGeneration++;
        options.onAccessChanged?.(activeProfileName, undefined);
      }
      activeProfileName = normalizedProfileName;
      return true;
    },
    getActiveProfileName: () => activeProfileName,
    getBotToken: (profileName = activeProfileName) =>
      resolveTelegramBotToken(applyTelegramProfile(config, profileName).botToken, env),
    getBotTokenDiagnostic: (profileName = activeProfileName) =>
      getTelegramBotTokenDiagnostic(applyTelegramProfile(config, profileName).botToken, env),
    hasBotToken: () =>
      !!resolveTelegramBotToken(getEffectiveConfig().botToken, env),
    getAllowedUserId: () => getEffectiveConfig().allowedUserId,
    getLegacyPollingCursor: () =>
      (getEffectiveConfig() as TelegramConfig & TelegramLegacyCursorCarrier)
        .lastUpdateId,
    captureLegacyPollingCursor(expected) {
      const profile = activeProfileName ?? TELEGRAM_DEFAULT_PROFILE_NAME, generation = profileGeneration;
      const token = resolveTelegramBotToken(getEffectiveConfig().botToken, env);
      if (!token || !Number.isSafeInteger(expected) || expected < 0)
        throw new Error("Invalid Telegram legacy polling cursor authority.");
      const digest = createHash("sha256").update(token).digest("hex");
      const withCursor = <T>(run: (latest: TelegramConfig, selected: TelegramLegacyCursorCarrier) => T) =>
        withPersistedProfile(profile, digest, (latest, selected) => {
          const cursor = selected as TelegramLegacyCursorCarrier;
          if (profileGeneration !== generation || (activeProfileName ?? TELEGRAM_DEFAULT_PROFILE_NAME) !== profile ||
              resolveTelegramBotToken(getEffectiveConfig().botToken, env) !== token ||
              (getEffectiveConfig() as TelegramLegacyCursorCarrier).lastUpdateId !== expected ||
              cursor.lastUpdateId !== expected)
            throw new Error("Telegram legacy polling cursor changed before transfer.");
          return run(latest, cursor);
        });
      return {
        withCursor: publish => withCursor(() => publish()),
        remove(confirm, guard = remove => remove()) {
          const cleanup = persistQueue.then(() => {
            const merged = withCursor((latest, selected) => {
              guard(() => {
                confirm();
                delete selected.lastUpdateId;
                writeTelegramConfigInTransaction(agentDir, configPath, latest);
              });
              return latest;
            });
            const previous = config;
            const selected = { ...previous.profiles?.[profile] } as TelegramLegacyCursorCarrier;
            delete selected.lastUpdateId;
            const expectedConfig = { ...previous, profiles: { ...previous.profiles, [profile]: selected } };
            adoptPersistedConfig(merged, true);
            // A host startup may keep its scope only across this exact, cursor-only local transition.
            if (isDeepStrictEqual(config, expectedConfig)) cursorCutovers.set(previous, config);
          });
          persistQueue = cleanup.catch(() => undefined);
          return cleanup;
        },
      };
    },
    getInboundHandlers: () => [
      ...(config.inboundHandlers ?? []),
      ...(config.attachmentHandlers ?? []),
    ],
    getAttachmentHandlers: () => config.attachmentHandlers,
    getOutboundHandlers: () => config.outboundHandlers,
    setAllowedUserId: (userId) => {
      const nextConfig = getEffectiveConfig();
      nextConfig.allowedUserId = userId;
      setEffectiveConfig(nextConfig);
    },
    publishPairing: (profileName, tokenSha256, userId, withSource, assertPublication) =>
      publishPairing(profileName, tokenSha256, userId, withSource, assertPublication).profiles?.[profileName]?.allowedUserId === userId,
    withPairingAdmission: (profileName, tokenSha256, publish, mode) =>
      withPersistedProfile(
        profileName,
        tokenSha256,
        (_latest, profile) => publish(profile.allowedUserId === undefined, profile.allowedUserId, profile.access),
        mode,
      ),
    observePairedOwner(profileName, tokenSha256, assertCurrent) {
      assertCurrent();
      return withPersistedProfile(profileName, tokenSha256, (latest, profile) => {
        assertCurrent();
        if (profile.allowedUserId === undefined) {
          if (getEffectiveConfig().allowedUserId !== undefined)
            throw new Error("Telegram persisted pairing was revoked.");
          return undefined;
        }
        adoptPairedOwner(latest, profileName, profile, profile.allowedUserId);
        assertCurrent();
        return profile.allowedUserId;
      });
    },
    withPairedUserAdmission: (
      profileName,
      tokenSha256,
      userId,
      publish,
      assertExecutionCurrent,
    ) => {
      if (!Number.isSafeInteger(userId) || userId <= 0)
        return { admitted: false };
      assertExecutionCurrent?.();
      return withPersistedProfile(
        profileName,
        tokenSha256,
        (latest, profile) => {
          if (profile.allowedUserId !== userId) return { admitted: false };
          assertExecutionCurrent?.();
          adoptPairedOwner(latest, profileName, profile, userId);
          return { admitted: true, value: publish() };
        },
      );
    },
    authorizeCurrentGroupDelivery(name, digest, operator, kind, target) {
      try {
        return withPersistedProfile(name, digest, (latest, selected) =>
          selected.allowedUserId === operator && isTelegramGroupDeliveryAllowed(latest, kind, name, target));
      } catch { return false; }
    },
    authorizeCurrentChannelDelivery,
    persistAllowedUserId: (userId, assertExecutionCurrent, commitIfOwned) => {
      const profileName = activeProfileName;
      const profileKey = profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
      const generation = profileGeneration, botToken = getEffectiveConfig().botToken;
      const resolved = resolveTelegramBotToken(botToken, env);
      const previousOwner = getEffectiveConfig().allowedUserId;
      const assertCurrent = () => {
        assertExecutionCurrent?.();
        if (
          profileGeneration !== generation || activeProfileName !== profileName ||
          getEffectiveConfig().botToken !== botToken || resolveTelegramBotToken(botToken, env) !== resolved ||
          getEffectiveConfig().allowedUserId !== previousOwner
        ) {
          throw new Error(
            "Telegram pairing lost its originating profile authority.",
          );
        }
      };
      const pairing = persistQueue.then(() => {
        assertCurrent();
        if (!resolved) throw new Error("Telegram pairing profile is unavailable or changed.");
        let merged: TelegramConfig | undefined;
        const publish = () => {
          merged = publishPairing(profileKey, createHash("sha256").update(resolved).digest("hex"), userId,
            commit => { assertCurrent(); commit(); }, assertCurrent, botToken);
        };
        if (commitIfOwned) {
          if (!commitIfOwned(publish))
            throw new Error(
              "Telegram pairing lost transport ownership before publication.",
            );
        } else {
          publish();
        }
        if (!merged)
          throw new Error("Telegram pairing publication did not execute.");
        adoptPersistedConfig(merged, true);
        return merged.profiles?.[profileKey]?.allowedUserId === userId;
      });
      persistQueue = pairing.then(
        () => undefined,
        () => undefined,
      );
      return pairing;
    },
    mutateProfileAccess: (mutate, mutationOptions) => {
      const profileName = activeProfileName;
      const profileKey = profileName ?? TELEGRAM_DEFAULT_PROFILE_NAME;
      const botToken = getEffectiveConfig().botToken;
      const ownerUserId = getEffectiveConfig().allowedUserId;
      const assertCurrent = () => {
        mutationOptions?.assertCurrent?.();
        if (
          activeProfileName !== profileName ||
          getEffectiveConfig().botToken !== botToken ||
          getEffectiveConfig().allowedUserId !== ownerUserId
        ) {
          throw new Error(
            "Telegram access mutation lost its originating profile authority.",
          );
        }
      };
      const mutation = persistQueue.then(() => {
        assertCurrent();
        if (!botToken || ownerUserId === undefined) {
          throw new Error(
            "Telegram access mutation requires a paired profile owner.",
          );
        }
        let outcome: { merged: TelegramConfig; result: ReturnType<typeof mutate>["result"] } | undefined;
        withTelegramFileTransaction(`${configPath}.transaction`, () => {
          const latest = readTelegramConfigForTransaction(configPath) ?? {};
          const profile = latest.profiles?.[profileKey];
          if (
            !profile ||
            profile.botToken !== botToken ||
            profile.allowedUserId !== ownerUserId
          ) {
            throw new Error(
              "Telegram access profile is unavailable or changed.",
            );
          }
          assertCurrent();
          const currentAccess =
            normalizeTelegramProfileAccessConfig(profile.access) ?? {};
          const { next, result } = mutate(
            cloneTelegramConfig(currentAccess as TelegramConfig) as TelegramProfileAccessConfig,
            { ...profile },
          );
          const normalizedNext = normalizeTelegramProfileAccessConfig(next);
          const { access: _previousAccess, ...profileWithoutAccess } = profile;
          const nextProfile: TelegramBotProfile = normalizedNext
            ? { ...profileWithoutAccess, access: normalizedNext }
            : profileWithoutAccess;
          const merged: TelegramConfig = {
            ...latest,
            profiles: {
              ...latest.profiles,
              [profileKey]: nextProfile,
            },
          };
          if (!configValuesEqual(profile.access, nextProfile.access)) {
            writeTelegramConfigInTransaction(agentDir, configPath, merged);
          }
          outcome = { merged, result };
        });
        if (!outcome) {
          throw new Error("Telegram access publication did not execute.");
        }
        adoptPersistedConfig(outcome.merged, true);
        return outcome.result;
      });
      persistQueue = mutation.then(
        () => undefined,
        () => undefined,
      );
      return mutation;
    },
    load: async () => {
      lastLoadRecoveredInvalidConfig = false;
      const loadedConfig = await readTelegramConfig(configPath, {
        onInvalidConfig: (recovery) => {
          lastLoadRecoveredInvalidConfig = true;
          options.recordRuntimeEvent?.("config", recovery.error, {
            phase: "load",
            configPath: recovery.configPath,
            recoveryPath: recovery.recoveryPath,
          });
        },
      });
      let normalized: ReturnType<typeof normalizeTelegramDefaultProfileConfig>;
      try {
        normalized = normalizeTelegramDefaultProfileConfig(loadedConfig);
      } catch (error) {
        options.recordRuntimeEvent?.("config", error, {
          phase: "default-profile-normalize",
          configPath,
        });
        throw error;
      }
      const previous = config;
      config = normalized.changed
        ? withTelegramFileTransaction(`${configPath}.transaction`, () => {
            const latestConfig = readTelegramConfigForTransaction(configPath) ?? {};
            const latestNormalized =
              normalizeTelegramDefaultProfileConfig(latestConfig);
            if (latestNormalized.changed) {
              writeTelegramConfigInTransaction(
                agentDir,
                configPath,
                latestNormalized.config,
              );
            }
            return latestNormalized.config;
          })
        : normalized.config;
      persistedConfig = cloneTelegramConfig(config);
      mutationVersion += 1;
      observeAccess(previous);
    },
    didLastLoadRecoverInvalidConfig: () => lastLoadRecoveredInvalidConfig,
    persist: (nextConfig = getEffectiveConfig(), options) => {
      const profileName = activeProfileName;
      const desiredConfig = storeTelegramEffectiveConfig(
        config,
        cloneTelegramConfig(nextConfig),
        profileName,
      );
      const baseConfig = cloneTelegramConfig(persistedConfig);
      const capturedMutationVersion = mutationVersion;
      const persist = persistQueue.then(() => {
        const mergedConfig = withTelegramFileTransaction(
          `${configPath}.transaction`,
          () => {
            if (options?.isCurrent && !options.isCurrent()) {
              throw new Error(
                "Telegram config update lost its originating authority.",
              );
            }
            const observedConfig = readTelegramConfigForTransaction(configPath);
            const latestConfig = observedConfig ?? {};
            const merged = mergeTelegramConfigDelta(
              baseConfig as Record<string, unknown>,
              desiredConfig as Record<string, unknown>,
              latestConfig as Record<string, unknown>,
            ) as TelegramConfig;
            // Only the first publication opts out; legacy files keep their implicit enabled setting.
            if (observedConfig === undefined && merged.threads?.automaticCleanup === undefined) {
              merged.threads = { ...merged.threads, automaticCleanup: false };
            }
            if (!configValuesEqual(latestConfig, merged)) {
              writeTelegramConfigInTransaction(agentDir, configPath, merged);
            }
            return merged;
          },
        );
        adoptPersistedConfig(
          mergedConfig,
          mutationVersion !== capturedMutationVersion,
        );
      });
      persistQueue = persist.catch(() => undefined);
      return persist;
    },
  };
}

function createTelegramDraftPreviewsChecker(
  configStore: Pick<TelegramConfigStore, "get">,
): () => boolean {
  return () => {
    const config = configStore.get();
    return (
      config.assistant?.draftPreviews ??
      config.draftPreviews ??
      config.richDraftPreviews ??
      true
    );
  };
}

function createTelegramDraftPreviewsSetter(
  configStore: TelegramMutableConfigStore,
): (enabled: boolean) => Promise<void> {
  return async (enabled) => {
    await loadLatestTelegramConfig(configStore);
    const {
      draftPreviews: _legacyDraftPreviews,
      richDraftPreviews: _legacyRichDraftPreviews,
      ...current
    } = configStore.get();
    const config = {
      ...current,
      assistant: { ...current.assistant, draftPreviews: enabled },
    };
    configStore.set(config);
    await configStore.persist(config);
  };
}

function createTelegramAssistantRenderingModeGetter(
  configStore: Pick<TelegramConfigStore, "get">,
): () => TelegramAssistantRenderingMode {
  return () => {
    const config = configStore.get();
    const mode = config.assistant?.rendering ?? config.assistantRendering;
    return mode === "html" ? "html" : "rich";
  };
}

function createTelegramAssistantRenderingModeSetter(
  configStore: TelegramMutableConfigStore,
): (mode: TelegramAssistantRenderingMode) => Promise<void> {
  return async (mode) => {
    await loadLatestTelegramConfig(configStore);
    const { assistantRendering: _legacyAssistantRendering, ...current } =
      configStore.get();
    const config = {
      ...current,
      assistant: { ...current.assistant, rendering: mode },
    };
    configStore.set(config);
    await configStore.persist(config);
  };
}

function createTelegramActivityVerbosityGetter(
  configStore: Pick<TelegramConfigStore, "get">,
): () => TelegramActivityVerbosity {
  return () => {
    const assistant = configStore.get().assistant;
    if (assistant?.activity !== undefined) {
      if (
        assistant.activity === "thinking" ||
        assistant.activity === "tools" ||
        assistant.activity === "verbose"
      ) {
        return assistant.activity;
      }
      return "quiet";
    }
    if (assistant?.activityVerbosity !== undefined) {
      return assistant.activityVerbosity === "verbose" ? "verbose" : "quiet";
    }
    return "verbose";
  };
}

function createTelegramActivityVerbosityRefresher(
  configStore: TelegramMutableConfigStore,
): () => Promise<void> {
  return () => loadLatestTelegramConfig(configStore);
}

function createTelegramActivityVerbositySetter(
  configStore: TelegramMutableConfigStore,
): (verbosity: TelegramActivityVerbosity) => Promise<void> {
  return async (verbosity) => {
    await loadLatestTelegramConfig(configStore);
    const current = configStore.get();
    const { activityVerbosity: _legacyActivityVerbosity, ...assistant } =
      current.assistant ?? {};
    const config = {
      ...current,
      assistant: {
        ...assistant,
        activity: verbosity,
      },
    };
    configStore.set(config);
    await configStore.persist(config);
  };
}

export function createTelegramVoiceReplyModeGetter(
  configStore: Pick<TelegramConfigStore, "get">,
): () => "manual" | "mirror" | "always" {
  return () => {
    const mode = configStore.get().voice?.replyMode;
    return mode === "mirror" || mode === "always" ? mode : "manual";
  };
}

export function createTelegramVoiceReplyModeConfiguredChecker(
  configStore: Pick<TelegramConfigStore, "get">,
): () => boolean {
  return () => {
    const mode = configStore.get().voice?.replyMode;
    return mode === "mirror" || mode === "always";
  };
}

export function createTelegramVoiceReplyModeSetter(
  configStore: TelegramMutableConfigStore,
): (
  replyMode: "manual" | "hidden" | "mirror" | "always" | undefined,
) => Promise<void> {
  return async (replyMode) => {
    await loadLatestTelegramConfig(configStore);
    const current = configStore.get();
    if (
      replyMode === undefined ||
      replyMode === "manual" ||
      replyMode === "hidden"
    ) {
      const { replyMode: _replyMode, ...remainingVoice } = current.voice ?? {};
      const next = { ...current };
      if (Object.keys(remainingVoice).length > 0) next.voice = remainingVoice;
      else delete next.voice;
      configStore.set(next);
      await configStore.persist(next);
      return;
    }
    const next = { ...current, voice: { ...(current.voice ?? {}), replyMode } };
    configStore.set(next);
    await configStore.persist(next);
  };
}

function getSystemTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.length > 0 ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

export function resolveTelegramTimeConfig(
  raw: TelegramTimeConfig | undefined,
  timeInjection: TelegramTimeMode | undefined = undefined,
): ResolvedTelegramTimeConfig {
  const injectionMode: TelegramTimeMode =
    timeInjection === undefined
      ? "interval"
      : timeInjection === "always" || timeInjection === "interval"
        ? timeInjection
        : "hidden";
  const interval =
    typeof raw?.interval === "number" && raw.interval > 0
      ? raw.interval
      : 60 * 60 * 1000;
  const timezone = getSystemTimezone();
  return { injectionMode, interval, timezone };
}

export function createTelegramTimeConfigGetter(
  configStore: Pick<TelegramConfigStore, "get">,
): () => ResolvedTelegramTimeConfig {
  return () => {
    const config = configStore.get();
    return resolveTelegramTimeConfig(
      config.time,
      config.assistant?.timeInjection,
    );
  };
}

export function createTelegramTimeInjectionModeGetter(
  configStore: Pick<TelegramConfigStore, "get">,
): () => TelegramTimeMode {
  return () => {
    const config = configStore.get();
    return resolveTelegramTimeConfig(
      config.time,
      config.assistant?.timeInjection,
    ).injectionMode;
  };
}

export function createTelegramTimeInjectionModeSetter(
  configStore: TelegramMutableConfigStore,
): (injectionMode: TelegramTimeMode) => Promise<void> {
  return async (injectionMode) => {
    await loadLatestTelegramConfig(configStore);
    const current = configStore.get();
    const next = {
      ...current,
      assistant: {
        ...(current.assistant ?? {}),
        timeInjection: injectionMode,
      },
    };
    configStore.set(next);
    await configStore.persist(next);
  };
}

export interface TelegramProactivePushTarget {
  chatId: number;
  threadId?: number;
}

export function createTelegramProactivePushChatIdGetter(
  getTarget: () => TelegramProactivePushTarget | undefined,
): () => number | undefined {
  return () => getTarget()?.chatId;
}

export function createTelegramProactivePushTargetGetter(deps: {
  getActiveTurnTarget: () => TelegramProactivePushTarget | undefined;
  getAssignedTarget: () => TelegramProactivePushTarget | undefined;
  getAllowedUserId: () => number | undefined;
}): () => TelegramProactivePushTarget | undefined {
  return () => {
    const activeTarget = deps.getActiveTurnTarget();
    if (activeTarget) return activeTarget;
    const assignedTarget = deps.getAssignedTarget();
    if (assignedTarget) return assignedTarget;
    const chatId = deps.getAllowedUserId();
    return typeof chatId === "number" ? { chatId } : undefined;
  };
}

function createTelegramAutomaticThreadCleanupChecker(
  configStore: Pick<TelegramConfigStore, "get">,
): () => boolean {
  return () => configStore.get().threads?.automaticCleanup ?? true;
}

function createTelegramAutomaticThreadCleanupResolver(
  configStore: TelegramMutableConfigStore,
): () => Promise<boolean> {
  return async () => {
    await loadLatestTelegramConfig(configStore);
    if (configStore.didLastLoadRecoverInvalidConfig?.()) {
      throw new Error(
        "Thread cleanup setting is unavailable after invalid Telegram config recovery.",
      );
    }
    return createTelegramAutomaticThreadCleanupChecker(configStore)();
  };
}

function createTelegramAutomaticThreadCleanupSetter(
  configStore: TelegramMutableConfigStore,
): (enabled: boolean) => Promise<void> {
  return async (enabled) => {
    await loadLatestTelegramConfig(configStore);
    const current = configStore.get();
    const config = {
      ...current,
      threads: { ...current.threads, automaticCleanup: enabled },
    };
    configStore.set(config);
    await configStore.persist(config);
  };
}

function createTelegramProfileAccessControls(
  configStore: TelegramMutableConfigStore,
) {
  const getProfileAccess = (fresh = false): TelegramProfileAccessConfig => {
    const current = configStore.get();
    // Another registered Pi may have changed the profile through its own private Settings.
    if (!fresh || !configStore.withPairingAdmission || !current.allowedUserId)
      return normalizeTelegramProfileAccessConfig(current.access) ?? {};
    const token = configStore.getBotToken?.();
    if (!token) throw new Error("Telegram access profile unavailable.");
    return configStore.withPairingAdmission(configStore.getActiveProfileName?.() ?? TELEGRAM_DEFAULT_PROFILE_NAME,
      createHash("sha256").update(token).digest("hex"), (_, owner, access) => {
        if (owner !== current.allowedUserId) throw new Error("Telegram access owner changed.");
        return normalizeTelegramProfileAccessConfig(access) ?? {};
      });
  };

  const runAccessMutation = async <TValue = undefined>(
    apply: (
      current: TelegramProfileAccessConfig,
      ownerUserId: number,
    ) => {
      next: TelegramProfileAccessConfig | undefined;
      result: TelegramAccessMutationResult<TValue>;
    },
    assertCurrent?: () => void,
    context?: string,
  ): Promise<TelegramAccessMutationResult<TValue>> => {
    const transform: typeof apply = (current, owner) =>
      context !== undefined && context !== telegramAccessContext(current, context.startsWith("g") ? "group" : "guest")
        ? { next: current, result: { ok: false, reason: "stale" } }
        : apply(current, owner);
    const effective = configStore.get();
    const ownerUserId = effective.allowedUserId;
    if (ownerUserId === undefined) {
      return { ok: false, reason: "unpaired" };
    }
    if (configStore.mutateProfileAccess) {
      return configStore.mutateProfileAccess(
        (current, profile) => {
          if (profile.allowedUserId !== ownerUserId) {
            return {
              next: current,
              result: { ok: false, reason: "unpaired" },
            };
          }
          return transform(current, profile.allowedUserId);
        },
        { assertCurrent },
      );
    }
    await loadLatestTelegramConfig(configStore);
    assertCurrent?.();
    const latest = configStore.get();
    if (latest.allowedUserId !== ownerUserId) {
      return { ok: false, reason: "unpaired" };
    }
    const current = normalizeTelegramProfileAccessConfig(latest.access) ?? {};
    const { next, result } = transform(current, latest.allowedUserId);
    const normalizedNext = normalizeTelegramProfileAccessConfig(next);
    const { access: _old, ...rest } = latest;
    const updated: TelegramConfig = normalizedNext
      ? { ...rest, access: normalizedNext }
      : rest;
    configStore.set(updated);
    await configStore.persist(updated);
    return result;
  };

  const hasGroupEligibleAllowUsers = (
    allowUsers: readonly TelegramAccessAllowUser[],
  ): boolean =>
    allowUsers.some(
      (entry) =>
        entry.scope === undefined ||
        entry.scope === "all" ||
        entry.scope === "groups",
    );

  const nextAccessRevision = (entry?: TelegramAccessGroupConfig | TelegramAccessAllowUser | TelegramAccessDenyUser, floor = 0) => {
    const next = Math.max(Date.now(), floor + 1, entry ? telegramAccessRevision(entry) + 1 : 1);
    if (!Number.isSafeInteger(next)) throw new Error("Telegram access revision exhausted.");
    return next;
  };
  const staleUserCard = (
    expected: number | { absentAt: number } | undefined,
    current: TelegramProfileAccessConfig,
    entry: TelegramAccessAllowUser | undefined,
    denied = false,
  ) => expected !== undefined && (denied || (typeof expected === "number"
    ? !entry || telegramAccessRevision(entry) !== expected
    : !!entry || expected.absentAt !== (current.userRevision ?? 0)));
  const refreshUserRevision = (previous: TelegramAccessAllowUser | undefined, entry: TelegramAccessAllowUser) => {
    if (!previous) return;
    if (previous.label !== entry.label || previous.scope !== entry.scope)
      entry.updatedAtMs = nextAccessRevision(previous);
    else if (previous.updatedAtMs !== undefined) entry.updatedAtMs = previous.updatedAtMs;
  };
  const autoDisableEmptyAllowlistGroups = (
    groups: readonly TelegramAccessGroupConfig[] | undefined,
    allowUsers: readonly TelegramAccessAllowUser[],
  ): {
    groups: TelegramAccessGroupConfig[] | undefined;
    autoDisabledGroupIds: number[];
  } => {
    if (!groups || groups.length === 0 || hasGroupEligibleAllowUsers(allowUsers)) {
      return { groups: groups ? [...groups] : undefined, autoDisabledGroupIds: [] };
    }
    const autoDisabledGroupIds: number[] = [];
    const updatedGroups = groups.map((group) => {
      if (group.enabled && (group.members ?? "allowlist") === "allowlist") {
        autoDisabledGroupIds.push(group.chatId);
        return { ...group, enabled: false, updatedAtMs: nextAccessRevision(group) };
      }
      return group;
    });
    return { groups: updatedGroups, autoDisabledGroupIds };
  };

  return {
    getProfileAccess,
    allowAccessUser: (
      input: {
        userId: number;
        label?: string;
        scope?: TelegramAccessUserScope;
        expectedRevision?: number | { absentAt: number };
        autoEnableGroup?: { chatId: number; label?: string };
      },
      assertCurrent?: () => void,
      context?: string,
    ): Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>> =>
      runAccessMutation((current, ownerUserId) => {
        if (!Number.isSafeInteger(input.userId) || input.userId <= 0) {
          return { next: current, result: { ok: false, reason: "invalid-id" } };
        }
        if (input.userId === ownerUserId) {
          return { next: current, result: { ok: false, reason: "is-owner" } };
        }
        const denied = current.denyUsers?.some((entry) => entry.userId === input.userId);
        const existing = current.allowUsers?.find(
          (entry) => entry.userId === input.userId,
        );
        if (staleUserCard(input.expectedRevision, current, existing, denied)) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        if (denied) {
          return { next: current, result: { ok: false, reason: "user-blocked" } };
        }
        const label = normalizeTelegramAccessLabel(input.label);
        const scope = input.scope === "all" ? undefined : input.scope ?? existing?.scope;
        const entry: TelegramAccessAllowUser = {
          userId: input.userId,
          ...(label ?? existing?.label ? { label: label ?? existing?.label } : {}),
          ...(scope ? { scope } : {}),
          addedAtMs: existing?.addedAtMs ?? nextAccessRevision(undefined, current.userRevision),
        };
        refreshUserRevision(existing, entry);
        let changed = !configValuesEqual(existing, entry);
        const allowUsers = [
          ...(current.allowUsers ?? []).filter((item) => item.userId !== input.userId),
          entry,
        ];
        let groups = current.groups ? [...current.groups] : undefined;
        let groupAutoEnabled = false;
        const autoGroup = input.autoEnableGroup;
        if (
          autoGroup &&
          scope !== "guest" &&
          Number.isSafeInteger(autoGroup.chatId) &&
          autoGroup.chatId < 0 &&
          !groups?.some(group => group.enabled && group.chatId !== autoGroup.chatId)
        ) {
          const existingGroup = (groups ?? []).find(
            (group) => group.chatId === autoGroup.chatId,
          );
          if (!existingGroup?.enabled) {
            const groupLabel = normalizeTelegramAccessLabel(autoGroup.label);
            const nextGroup: TelegramAccessGroupConfig = {
              chatId: autoGroup.chatId,
              ...(groupLabel ?? existingGroup?.label
                ? { label: groupLabel ?? existingGroup?.label }
                : {}),
              enabled: true,
              updatedAtMs: nextAccessRevision(existingGroup),
              ...(existingGroup?.history ? { history: existingGroup.history } : {}),
            };
            groups = [
              ...(groups ?? []).filter((group) => group.chatId !== autoGroup.chatId),
              nextGroup,
            ];
            groupAutoEnabled = true;
            changed = true;
          }
        }
        const disabled = existing && existing.scope !== "guest" && scope === "guest"
          ? autoDisableEmptyAllowlistGroups(groups, allowUsers) : undefined;
        const next: TelegramProfileAccessConfig = {
          ...current,
          allowUsers,
          ...(groups ? { groups: disabled?.groups ?? groups } : {}),
        };
        const normalized = normalizeTelegramProfileAccessConfig(next) ?? {};
        return {
          next: normalized,
          result: {
            ok: true,
            changed,
            access: normalized,
            value: entry,
            ...(disabled?.autoDisabledGroupIds.length ? { autoDisabledGroupIds: disabled.autoDisabledGroupIds } : {}),
            ...(groupAutoEnabled ? { groupAutoEnabled: true } : {}),
          },
        };
      }, assertCurrent, context),
    revokeAccessUser: (
      userId: number,
      assertCurrent?: () => void,
      expectedRevision?: number,
      context?: string,
    ): Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>> =>
      runAccessMutation((current, ownerUserId) => {
        if (!Number.isSafeInteger(userId) || userId <= 0) {
          return { next: current, result: { ok: false, reason: "invalid-id" } };
        }
        if (userId === ownerUserId) {
          return { next: current, result: { ok: false, reason: "is-owner" } };
        }
        const existing = current.allowUsers?.find(
          (entry) => entry.userId === userId,
        );
        if (!existing) {
          return { next: current, result: { ok: false, reason: "not-found" } };
        }
        if (expectedRevision !== undefined && telegramAccessRevision(existing) !== expectedRevision) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        const allowUsers = (current.allowUsers ?? []).filter(
          (entry) => entry.userId !== userId,
        );
        const { groups, autoDisabledGroupIds } = autoDisableEmptyAllowlistGroups(
          current.groups,
          allowUsers,
        );
        const next: TelegramProfileAccessConfig = {
          ...current,
          userRevision: nextAccessRevision(existing, current.userRevision),
          allowUsers,
          ...(groups ? { groups } : {}),
        };
        const normalized = normalizeTelegramProfileAccessConfig(next) ?? {};
        return {
          next: normalized,
          result: {
            ok: true,
            changed: true,
            access: normalized,
            value: existing,
            ...(autoDisabledGroupIds.length > 0 ? { autoDisabledGroupIds } : {}),
          },
        };
      }, assertCurrent, context),
    blockAccessUser: (
      input: { userId: number; label?: string; expectedRevision?: number | { absentAt: number } },
      assertCurrent?: () => void,
      context?: string,
    ): Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>> =>
      runAccessMutation((current, ownerUserId) => {
        if (!Number.isSafeInteger(input.userId) || input.userId <= 0) {
          return { next: current, result: { ok: false, reason: "invalid-id" } };
        }
        if (input.userId === ownerUserId) {
          return { next: current, result: { ok: false, reason: "is-owner" } };
        }
        const label = normalizeTelegramAccessLabel(input.label);
        const existingDeny = current.denyUsers?.find(
          (entry) => entry.userId === input.userId,
        );
        const existingAllow = current.allowUsers?.find(
          (entry) => entry.userId === input.userId,
        );
        if (staleUserCard(input.expectedRevision, current, existingAllow, !!existingDeny)) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        const entry: TelegramAccessDenyUser = {
          userId: input.userId,
          ...(label ?? existingDeny?.label ?? existingAllow?.label
            ? { label: label ?? existingDeny?.label ?? existingAllow?.label }
            : {}),
          addedAtMs: existingDeny?.addedAtMs ?? nextAccessRevision(existingAllow, current.userRevision),
        };
        refreshUserRevision(existingDeny, entry);
        const allowUsers = (current.allowUsers ?? []).filter(
          (item) => item.userId !== input.userId,
        );
        const denyUsers = [
          ...(current.denyUsers ?? []).filter((item) => item.userId !== input.userId),
          entry,
        ];
        const { groups, autoDisabledGroupIds } = autoDisableEmptyAllowlistGroups(
          current.groups,
          allowUsers,
        );
        const changed =
          !configValuesEqual(existingDeny, entry) ||
          existingAllow !== undefined ||
          autoDisabledGroupIds.length > 0;
        const next: TelegramProfileAccessConfig = {
          ...current,
          allowUsers,
          denyUsers,
          ...(groups ? { groups } : {}),
        };
        const normalized = normalizeTelegramProfileAccessConfig(next) ?? {};
        return {
          next: normalized,
          result: {
            ok: true,
            changed,
            access: normalized,
            value: entry,
            ...(autoDisabledGroupIds.length > 0 ? { autoDisabledGroupIds } : {}),
          },
        };
      }, assertCurrent, context),
    unblockAccessUser: (
      userId: number,
      assertCurrent?: () => void,
      expectedRevision?: number,
      context?: string,
    ): Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>> =>
      runAccessMutation((current, ownerUserId) => {
        if (!Number.isSafeInteger(userId) || userId <= 0) {
          return { next: current, result: { ok: false, reason: "invalid-id" } };
        }
        if (userId === ownerUserId) {
          return { next: current, result: { ok: false, reason: "is-owner" } };
        }
        const existing = current.denyUsers?.find(
          (entry) => entry.userId === userId,
        );
        if (!existing) {
          return { next: current, result: { ok: false, reason: "not-found" } };
        }
        if (expectedRevision !== undefined && telegramAccessRevision(existing) !== expectedRevision) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        const denyUsers = (current.denyUsers ?? []).filter(
          (entry) => entry.userId !== userId,
        );
        const next: TelegramProfileAccessConfig = { ...current, denyUsers, userRevision: nextAccessRevision(existing, current.userRevision) };
        const normalized = normalizeTelegramProfileAccessConfig(next) ?? {};
        return {
          next: normalized,
          result: { ok: true, changed: true, access: normalized, value: existing },
        };
      }, assertCurrent, context),
    setAccessGuestEnabled: (
      input: { enabled: boolean; expectedRevision: number },
      assertCurrent?: () => void,
    ): Promise<TelegramAccessMutationResult> =>
      runAccessMutation((current) => {
        const revision = current.guestRevision ?? 0;
        if (input.expectedRevision !== revision) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        const changed = (current.guestEnabled ?? true) !== input.enabled;
        const next = changed
          ? { ...current, guestEnabled: input.enabled, guestRevision: nextAccessRevision(undefined, revision) }
          : current;
        return { next, result: { ok: true, changed, access: next } };
      }, assertCurrent),
    setAccessGroupEnabled: (
      input: {
        chatId: number;
        enabled: boolean;
        label?: string;
        members?: TelegramAccessGroupMembersPolicy;
        expectedRevision?: number | null;
        expectedPolicy?: string;
        confirmSwitch?: boolean;
      },
      assertCurrent?: () => void,
    ): Promise<TelegramAccessMutationResult<TelegramAccessGroupConfig>> =>
      runAccessMutation((current) => {
        if (!Number.isSafeInteger(input.chatId) || input.chatId >= 0) {
          return { next: current, result: { ok: false, reason: "invalid-id" } };
        }
        const existing = current.groups?.find(
          (entry) => entry.chatId === input.chatId,
        );
        if (input.expectedRevision !== undefined && input.expectedRevision !== (existing ? telegramAccessRevision(existing) : null)) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        if (input.expectedPolicy !== undefined && input.expectedPolicy !== telegramGroupPolicyStamp(current, input.chatId)) {
          return { next: current, result: { ok: false, reason: "stale" } };
        }
        const previous = input.enabled
          ? current.groups?.find(group => group.enabled && group.chatId !== input.chatId)
          : undefined;
        if (previous && (input.confirmSwitch !== true || input.expectedPolicy === undefined)) {
          return { next: current, result: { ok: false, reason: "switch-required" } };
        }
        const label = normalizeTelegramAccessLabel(input.label);
        const members = input.members ?? existing?.members;
        const entry: TelegramAccessGroupConfig = {
          chatId: input.chatId,
          ...(label ?? existing?.label ? { label: label ?? existing?.label } : {}),
          enabled: input.enabled,
          ...(members && members !== "allowlist" ? { members } : {}),
          ...(existing?.history ? { history: existing.history } : {}),
          updatedAtMs: nextAccessRevision(existing),
        };
        const changed =
          !existing ||
          existing.enabled !== entry.enabled ||
          (existing.members ?? "allowlist") !== (entry.members ?? "allowlist") ||
          existing.label !== entry.label;
        if (!changed) return { next: current, result: { ok: true, changed, access: current, value: existing } };
        const groups = [
          ...(current.groups ?? []).filter(item => item.chatId !== input.chatId).map(item =>
            item === previous ? { ...item, enabled: false, updatedAtMs: nextAccessRevision(item) } : item,
          ),
          entry,
        ];
        const next: TelegramProfileAccessConfig = { ...current, groups };
        const normalized = normalizeTelegramProfileAccessConfig(next) ?? {};
        return {
          next: normalized,
          result: { ok: true, changed, access: normalized, value: entry },
        };
      }, assertCurrent),
  };
}

export type TelegramProfileAccessControls = ReturnType<
  typeof createTelegramProfileAccessControls
>;

export function createTelegramConfigControls(
  configStore: TelegramMutableConfigStore,
) {
  return {
    areDraftPreviewsEnabled: createTelegramDraftPreviewsChecker(configStore),
    setDraftPreviewsEnabled: createTelegramDraftPreviewsSetter(configStore),
    getAssistantRenderingMode:
      createTelegramAssistantRenderingModeGetter(configStore),
    setAssistantRenderingMode:
      createTelegramAssistantRenderingModeSetter(configStore),
    getActivityVerbosity: createTelegramActivityVerbosityGetter(configStore),
    refreshActivityVerbosity:
      createTelegramActivityVerbosityRefresher(configStore),
    setActivityVerbosity: createTelegramActivityVerbositySetter(configStore),
    getVoiceReplyMode: createTelegramVoiceReplyModeGetter(configStore),
    isVoiceReplyModeConfigured:
      createTelegramVoiceReplyModeConfiguredChecker(configStore),
    setVoiceReplyMode: createTelegramVoiceReplyModeSetter(configStore),
    getTimeInjectionMode: createTelegramTimeInjectionModeGetter(configStore),
    setTimeInjectionMode: createTelegramTimeInjectionModeSetter(configStore),
    isAutomaticThreadCleanupEnabled:
      createTelegramAutomaticThreadCleanupChecker(configStore),
    resolveAutomaticThreadCleanupEnabled:
      createTelegramAutomaticThreadCleanupResolver(configStore),
    setAutomaticThreadCleanupEnabled:
      createTelegramAutomaticThreadCleanupSetter(configStore),
    ...createTelegramProfileAccessControls(configStore),
  };
}

export type TelegramAuthorizationState =
  { kind: "pair"; userId: number } | { kind: "allow" } | { kind: "deny" };

export interface TelegramUserPairingDeps<TContext> {
  allowedUserId?: number;
  ctx: TContext;
  persistAllowedUserId: TelegramConfigStore["persistAllowedUserId"];
  updateStatus: (ctx: TContext) => void;
  assertExecutionCurrent?: () => void;
}

export interface TelegramUserPairingRuntimeDeps<TContext> {
  getAllowedUserId: () => number | undefined;
  persistAllowedUserId: TelegramConfigStore["persistAllowedUserId"];
  updateStatus: (ctx: TContext) => void;
}

export interface TelegramUserPairingRuntime<TContext> {
  /** True means this user is authorized, whether newly paired or already configured. */
  pairIfNeeded: (
    userId: number,
    ctx: TContext,
    assertExecutionCurrent?: () => void,
  ) => Promise<boolean>;
}

export function getTelegramAuthorizationState(
  userId: number,
  allowedUserId?: number,
): TelegramAuthorizationState {
  if (allowedUserId === undefined) {
    return { kind: "pair", userId };
  }
  if (userId === allowedUserId) {
    return { kind: "allow" };
  }
  return { kind: "deny" };
}

export async function pairTelegramUserIfNeeded<TContext>(
  userId: number,
  deps: TelegramUserPairingDeps<TContext>,
): Promise<boolean> {
  const authorization = getTelegramAuthorizationState(
    userId,
    deps.allowedUserId,
  );
  if (authorization.kind !== "pair") return authorization.kind === "allow";
  deps.assertExecutionCurrent?.();
  const allowed = await deps.persistAllowedUserId(
    authorization.userId,
    deps.assertExecutionCurrent,
  );
  deps.assertExecutionCurrent?.();
  if (!allowed) return false;
  try {
    deps.updateStatus(deps.ctx);
  } catch (error) {
    if (!isPiStaleContextError(error)) throw error;
  }
  return true;
}

export function createTelegramUserPairingRuntime<TContext>(
  deps: TelegramUserPairingRuntimeDeps<TContext>,
): TelegramUserPairingRuntime<TContext> {
  return {
    pairIfNeeded: (userId, ctx, assertExecutionCurrent) =>
      pairTelegramUserIfNeeded(userId, {
        allowedUserId: deps.getAllowedUserId(),
        ctx,
        persistAllowedUserId: deps.persistAllowedUserId,
        updateStatus: deps.updateStatus,
        assertExecutionCurrent,
      }),
  };
}
