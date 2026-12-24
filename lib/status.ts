/**
 * Telegram status rendering helpers
 * Zones: telegram ui, pi agent diagnostics, tui
 * Owns status summaries, redacted diagnostics, projection lifecycle and compact connection-failure copy
 * Excludes canonical state, transport admission and filesystem policy
 */

import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

interface JournalDirectoryPermissions {
  directories: readonly { path: string; mode: string }[];
  incomplete: boolean;
}

/** UI copy is allowlisted; raw exception text belongs only in redacted diagnostics. */
export function formatTelegramConnectionFailure(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const status =
    error && typeof error === "object" && "status" in error
      ? error.status
      : undefined;
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  if (status === 401) return "Telegram token rejected. Run /telegram-setup.";
  if (status === 403)
    return "Telegram access denied. Check /telegram-status --debug.";
  const recovery = getTelegramRecoveryErrorDetails(error);
  if (recovery.errorCode === "guard-unverifiable")
    return "Telegram state guard cannot be verified. Connection blocked. Check /telegram-status --debug.";
  if (recovery.requestIssued === true || recovery.outcome === "commit-unknown")
    return "Telegram request outcome is unconfirmed. Do not repeat it; check /telegram-status --debug.";
  const networkCode = typeof code === "string" &&
    ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "ECONNRESET"].includes(code);
  // Both local Errors and correlated leader replies carry this canonical diagnostic; it is UI classification, not repair authority.
  const restore = /Workspace Restore evidence (?:disappeared\b|moved backwards or changed without revision\b(?: \((missing-snapshot|profile-changed|token-changed|revision-regressed|same-revision-conflict)\))?)/u.exec(message);
  if (!networkCode && code !== "incompatible-protocol" && (code === "workspace-restore-evidence-conflict" || restore)) {
    const causes: Record<string, string> = {
      "missing-snapshot": "history is missing",
      "profile-changed": "profile changed",
      "token-changed": "bot identity changed",
      "revision-regressed": "revision moved backwards",
      "same-revision-conflict": "history changed without a revision",
    };
    const cause = causes[restore?.[1] ?? ""] ?? (restore?.[0] === "Workspace Restore evidence disappeared"
      ? "history is missing" : "history conflicts with current state");
    return `Telegram Workspace Restore ${cause}. Connection blocked to protect prior work. Check /telegram-status --debug.`;
  }
  if (message === "Timed out waiting for Telegram leader readiness.")
    return "Timed out waiting for Telegram leader readiness. Check /telegram-status --debug.";
  if (networkCode || /network unavailable|fetch failed/i.test(message)) {
    return "Telegram network unavailable. Retry /telegram-connect.";
  }
  // Follower registration can wrap the leader's refusal in a longer message.
  if (message.includes("Telegram Workspace slots A-Z are unavailable; rotation blocked (protection-changed).")) {
    return "Telegram slot retirement could not pass protection checks. Check /telegram-status full.";
  }
  if (message.includes("Telegram Workspace slots A-Z are unavailable; rotation blocked (protected-capacity).")) {
    return "No Telegram slot is eligible for rotation. Check /telegram-status --debug.";
  }
  if (
    /Workspace slots?.*(?:unavailable|exhausted)|no free.*slot/i.test(message)
  ) {
    return "No Telegram slot available. Check /telegram-status --debug.";
  }
  if (
    code === "incompatible-protocol" ||
    /protocol.*(?:incompatible|mismatch)|incompatible.*protocol/i.test(message)
  ) {
    return "Telegram instances are incompatible —  update them together.";
  }
  if (
    /unsupported.*(?:journal|version)|(?:journal|version).*unsupported/i.test(
      message,
    )
  ) {
    return "Telegram state version unsupported. Use a compatible runtime.";
  }
  if (
    /follower registration failed|active in another Pi instance/i.test(message)
  ) {
    return "Telegram leader is active but unavailable. Check /telegram-status --debug.";
  }
  if (/unfinished Thread creation does not match/i.test(message)) {
    return "Telegram Thread creation is unresolved. Check /telegram-status --debug.";
  }
  return "Telegram connection failed. Check /telegram-status --debug.";
}

const TELEGRAM_STATUS_DEFAULT_PROFILE_NAME = "default";

export type TelegramStatusQueueLane = "control" | "steer" | "priority" | "default";

export interface TelegramUsageStats {
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalCost: number;
  latestCacheHitRate?: number;
}

interface TelegramUsageMessage {
  role: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: { total: number };
  };
}

interface TelegramStatusSessionEntry {
  type: string;
  message?: TelegramUsageMessage;
}

interface TelegramContextUsage {
  contextWindow?: number;
  percent: number | null;
}

export interface TelegramStatusActiveModel {
  provider?: string;
  id?: string;
  contextWindow?: number;
}

export interface TelegramStatusLineProviderContext {
  activeModel: TelegramStatusActiveModel | undefined;
}

export interface TelegramStatusLineProviderResult {
  label: string;
  value: string;
}

export type TelegramStatusLineProvider = (
  ctx: TelegramStatusLineProviderContext,
) => TelegramStatusLineProviderResult | undefined;

export interface TelegramStatusContext {
  sessionManager: { getEntries(): TelegramStatusSessionEntry[] };
  getContextUsage(): TelegramContextUsage | undefined;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  isCompactionInProgress?: () => boolean;
  modelRegistry: {
    isUsingOAuth(model: TelegramStatusActiveModel): boolean;
  };
}

export type TelegramRuntimeEventDetailValue = string | number | boolean | null;

const TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY =
  "__piTelegramStatusLineProviders__";
const MAX_RECENT_TELEGRAM_RUNTIME_EVENTS = 10;
const MAX_TELEGRAM_RUNTIME_EVENT_MESSAGE_LENGTH = 1000;
const MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH = 1000;

export interface TelegramRuntimeEvent {
  at: number;
  category: string;
  message: string;
  details?: Record<string, TelegramRuntimeEventDetailValue>;
}

export interface TelegramRuntimeEventInput {
  category: string;
  error?: unknown;
  message?: string;
  details?: Record<string, unknown>;
}

export interface TelegramRuntimeEventRecorder {
  record: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
  getEvents: () => TelegramRuntimeEvent[];
  clear: () => void;
}

export interface TelegramRuntimeEventRecorderOptions {
  getBotToken: () => string | undefined;
  maxEvents?: number;
  now?: () => number;
}

export interface TelegramBridgeStatusBusFollower {
  instanceId: string;
  cwd?: string;
  lastHeartbeatMs: number;
  target?: { chatId: number; threadId?: number };
  protocol?: {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
  slot?: string;
  threadName?: string;
  status?: string;
}

export interface TelegramBridgeStatusLocalBus {
  leaderSocketPath?: string;
  leaderTransport?: "pipe" | "socket";
  followerSocketPath?: string;
  followerTransport?: "pipe" | "socket";
  followerRegistered?: boolean;
  followerTarget?: { chatId: number; threadId?: number };
  followerSlot?: string;
  followerThreadName?: string;
  leaderProtocol?: {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
}

export interface TelegramBridgeStatusTopicTarget {
  instanceId?: string;
  status?: string;
  target?: { chatId: number; threadId?: number };
  slot?: string;
  threadName?: string;
  syncStatus?: string;
  lastSyncObservedAtMs?: number;
  lastSyncProbeAtMs?: number;
  lastSyncError?: string;
  lastReconcileAction?: string;
}

export interface TelegramBridgeStatusThreadReservation {
  target?: { chatId: number; threadId?: number };
  slot?: string;
  reason?: string;
  instanceId?: string;
  expiresAtMs?: number;
  lastReconcileAction?: string;
}

export interface TelegramBridgeStatusSyncObservation {
  target?: { chatId: number; threadId?: number };
  syncStatus: string;
  observedAtMs: number;
  instanceId?: string;
  slot?: string;
  lastSyncError?: string;
  lastReconcileAction?: string;
}

export interface TelegramBridgeStatusSyncSlice {
  status: string;
  updatedAtMs?: number;
  suspectAtMs?: number;
  reason?: string;
  lastReconcileAction?: string;
}

export interface TelegramBridgeThreadReconciliationState {
  phase: string;
  event: string;
  atMs: number;
  leaderEpoch?: number | string;
  pendingProvisionCount: number;
  syncActionCount: number;
  cleanupActionCount: number;
}

export type TelegramBridgeBusRole = "leader" | "follower";
export type TelegramBridgeBusLifecyclePhase = "electing";

export interface TelegramBridgePollingState {
  phase: string;
  phaseStartedAtMs?: number;
  currentUpdateId?: number;
  startedAtMs?: number;
  stoppedAtMs?: number;
  lastSuccessfulResponseAtMs?: number;
  lastSuccessfulResponseUpdateCount?: number;
  stopReason?: string;
}

export interface TelegramBridgeInboundWorkerState {
  phase: string;
  generation: number;
  phaseStartedAtMs?: number;
  currentUpdateId?: number;
  blockedReason?: string;
  journalEntryCount: number;
  journalSerializedBytes: number;
  oldestAdmittedAtMs?: number;
  deferredClaimCount: number;
  queuedClaimCount: number;
  foreignQueuedCount: number;
  foreignQueuedOwnerLiveness?: "alive" | "dead" | "unverifiable";
  foreignQueuedOwner?: {
    instanceId: string;
    processId: number;
    processBirthId: string;
    sessionGeneration: number;
    acquisitionId: string;
    acquiredAtMs: number;
  };
  retryWaitCount: number;
  failedCount: number;
  nextRetryUpdateId?: number;
  nextRetryAtMs?: number;
  nextRetryAttemptCount?: number;
  nextRetryFailureClass?: string;
  failedUpdateId?: number;
  failedFailureId?: string;
  failedAttemptCount?: number;
  failedClass?: string;
  failedSummary?: string;
  terminalFailureAtMs?: number;
  unsettledExecutionCount: number;
  lastCompletedUpdateId?: number;
  lastCompletedAtMs?: number;
  lastFailureAtMs?: number;
  lastFailurePhase?: string;
}

export interface TelegramBridgeStatusLineState {
  hasBotToken?: boolean;
  botUsername?: string;
  /** Redacted named-variable diagnostic when the stored token reference cannot resolve. */
  botTokenDiagnostic?: string;
  activeProfileName?: string;
  diagnosticPaths?: { state: string; logs: string };
  allowedUserId?: number;
  botThreadMode?: "unknown" | "enabled" | "disabled";
  botThreadModeUpdatedAtMs?: number;
  botThreadModeAction?: string;
  busRole?: TelegramBridgeBusRole;
  busProtocol?: {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
  busLifecyclePhase?: TelegramBridgeBusLifecyclePhase;
  instanceSlot?: string;
  instanceThreadName?: string;
  lockState?: string;
  pollingActive: boolean;
  polling?: TelegramBridgePollingState;
  inboundWorker?: TelegramBridgeInboundWorkerState;
  lastUpdateId?: number;
  activeSourceMessageIds?: number[];
  hasActiveTurn?: boolean;
  pendingDispatch: boolean;
  compactionInProgress: boolean;
  activeToolExecutions: number;
  pendingModelSwitch: boolean;
  queuedItems: Array<{ queueLane: TelegramStatusQueueLane }>;
  busFollowers?: TelegramBridgeStatusBusFollower[];
  localBus?: TelegramBridgeStatusLocalBus;
  topicTargets?: TelegramBridgeStatusTopicTarget[];
  threadReservations?: TelegramBridgeStatusThreadReservation[];
  topicSyncObservations?: TelegramBridgeStatusSyncObservation[];
  syncState?: Record<string, TelegramBridgeStatusSyncSlice | undefined>;
  threadReconciliation?: TelegramBridgeThreadReconciliationState;
  busNowMs?: number;
  recentRuntimeEvents: TelegramRuntimeEvent[];
}

export interface TelegramStatusBarTheme {
  fg: (
    token: "accent" | "dim" | "error" | "muted" | "warning" | "success",
    text: string,
  ) => string;
}

export interface TelegramStatusBarState {
  hasBotToken: boolean;
  pollingActive: boolean;
  pollingStopReason?: string;
  paired: boolean;
  busRole?: TelegramBridgeBusRole;
  followerRegistered?: boolean;
  busLifecyclePhase?: TelegramBridgeBusLifecyclePhase;
  instanceSlot?: string;
  instanceThreadName?: string;
  compactionInProgress: boolean;
  processing: boolean;
  processingStatus?: string;
  queuedStatus: string;
  error?: string;
}

export interface TelegramStatusRuntimeContext {
  ui: {
    theme: TelegramStatusBarTheme;
    setStatus: (key: string, text: string) => void;
  };
}

export interface TelegramStatusRuntimeDeps<
  TContext extends TelegramStatusRuntimeContext,
> {
  statusKey?: string;
  getStatusBarState: (ctx: TContext, error?: string) => TelegramStatusBarState;
  getBridgeStatusLineState: () => TelegramBridgeStatusLineState;
  getAcceptedThroughUpdateId?: () => number | undefined;
  inspectJournalDirectoryPermissions?: () => JournalDirectoryPermissions | undefined;
}

export interface TelegramBridgeStatusConfig {
  botToken?: string;
  /** Caller-resolved token availability; falls back to raw presence. */
  botHasToken?: boolean;
  /** Caller-supplied redacted diagnostic for an unresolved token reference. */
  botTokenDiagnostic?: string;
  botUsername?: string;
  allowedUserId?: number;
}

/** Narrow config-store view used to project resolved bot-token availability. */
export interface TelegramBridgeStatusConfigSource {
  get: () => TelegramBridgeStatusConfig;
  hasBotToken?: () => boolean;
  getBotTokenDiagnostic?: () => string | undefined;
}

/**
 * Project a config store into the status view without moving token-reference
 * resolution into this structural leaf domain.
 */
export function createTelegramBridgeStatusConfigGetter(
  source: TelegramBridgeStatusConfigSource,
): () => TelegramBridgeStatusConfig {
  return () => {
    const config = source.get();
    return {
      ...config,
      ...(source.hasBotToken ? { botHasToken: source.hasBotToken() } : {}),
      ...(source.getBotTokenDiagnostic
        ? { botTokenDiagnostic: source.getBotTokenDiagnostic() }
        : {}),
    };
  };
}

export interface TelegramBridgeStatusRuntimeDeps<
  TQueueItem extends { queueLane: TelegramStatusQueueLane },
> {
  statusKey?: string;
  getConfig: () => TelegramBridgeStatusConfig;
  getActiveProfileName?: () => string | undefined;
  getDiagnosticPaths?: (profileName?: string) => {
    state: string;
    logs: string;
  };
  isPollingActive: () => boolean;
  getPollingState?: () => TelegramBridgePollingState;
  getInboundWorkerState?: () => TelegramBridgeInboundWorkerState | undefined;
  getAcceptedThroughUpdateId?: () => number | undefined;
  inspectJournalDirectoryPermissions?: () => JournalDirectoryPermissions | undefined;
  getActiveSourceMessageIds: () => number[] | undefined;
  hasActiveTurn: () => boolean;
  hasDispatchPending: () => boolean;
  isCompactionInProgress: () => boolean;
  getActiveToolExecutions: () => number;
  hasPendingModelSwitch: () => boolean;
  getQueuedItems: () => TQueueItem[];
  getQueuedItemCount?: (items: TQueueItem[]) => number;
  getRecentRuntimeEvents: () => TelegramRuntimeEvent[];
  getRuntimeLockState?: () => string;
  getBusRole?: () => TelegramBridgeBusRole | undefined;
  getBusProtocol?: () => {
    protocolVersion: number;
    runtimeBuild: string;
    capabilities: string[];
  };
  getBusLifecyclePhase?: () => TelegramBridgeBusLifecyclePhase | undefined;
  getBotThreadMode?: () =>
    | {
        threadMode: "unknown" | "enabled" | "disabled";
        updatedAtMs?: number;
        lastReconcileAction?: string;
      }
    | undefined;
  getBusFollowers?: () => TelegramBridgeStatusBusFollower[];
  getLocalBus?: () => TelegramBridgeStatusLocalBus | undefined;
  getTopicTargets?: () => TelegramBridgeStatusTopicTarget[];
  getThreadReservations?: () => TelegramBridgeStatusThreadReservation[];
  getTopicSyncObservations?: () => TelegramBridgeStatusSyncObservation[];
  getSyncState?: () => Record<
    string,
    TelegramBridgeStatusSyncSlice | undefined
  >;
  getThreadReconciliationState?: () =>
    TelegramBridgeThreadReconciliationState | undefined;
  getInstanceSlot?: () => string | undefined;
  getInstanceThreadName?: () => string | undefined;
  getNowMs?: () => number;
}

export interface TelegramBridgeStatusLineOptions {
  verbose?: boolean;
  localTui?: boolean;
}

export interface TelegramStatusRuntime<
  TContext extends TelegramStatusRuntimeContext,
> {
  updateStatus: (ctx: TContext, error?: string) => void;
  getStatusLines: (options?: TelegramBridgeStatusLineOptions) => string[];
  getStatusState: () => TelegramBridgeStatusLineState;
}

function truncateTelegramRuntimeEventText(
  text: string,
  maxLength: number,
): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).trimEnd()}… [truncated ${text.length - maxLength} chars]`;
}

function redactTelegramRuntimeText(
  text: string,
  botToken: string | undefined,
  maxLength: number,
): string {
  const redacted = botToken
    ? text.split(botToken).join("<redacted-token>")
    : text;
  return truncateTelegramRuntimeEventText(redacted, maxLength);
}

function normalizeTelegramRuntimeEventDetails(
  details: Record<string, unknown> | undefined,
  botToken: string | undefined,
): Record<string, TelegramRuntimeEventDetailValue> | undefined {
  if (!details) return undefined;
  const normalized: Record<string, TelegramRuntimeEventDetailValue> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      normalized[key] = redactTelegramRuntimeText(
        value,
        botToken,
        MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH,
      );
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      normalized[key] = value;
      continue;
    }
    if (value === null) {
      normalized[key] = null;
      continue;
    }
    normalized[key] = redactTelegramRuntimeText(
      String(value),
      botToken,
      MAX_TELEGRAM_RUNTIME_EVENT_DETAIL_LENGTH,
    );
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function getTelegramRuntimeEventMessage(
  input: TelegramRuntimeEventInput,
): string {
  if (input.message !== undefined) return input.message;
  if (input.error instanceof Error) return input.error.message;
  return String(input.error);
}

/** Preserve finite producer diagnostics, not causes, payloads or any recovery authority. */
function getTelegramRecoveryErrorDetails(error: unknown): Record<string, TelegramRuntimeEventDetailValue> {
  if (!error || typeof error !== "object") return {};
  const details: Record<string, TelegramRuntimeEventDetailValue> = {};
  if ("code" in error && error.code === "guard-unverifiable") {
    details.errorCode = "guard-unverifiable";
    if ("reason" in error && (error.reason === "invalid-layout" || error.reason === "invalid-owner" || error.reason === "unavailable-owner"))
      details.guardReason = error.reason;
    if ("phase" in error && (error.phase === "acquire" || error.phase === "release")) details.guardPhase = error.phase;
  }
  if (error instanceof Error && error.name === "TelegramRuntimeStateError" && "code" in error && error.code === "invalid" &&
    "readCondition" in error && typeof error.readCondition === "string" &&
    ["device-mismatch", "inode-mismatch", "opened-links", "opened-type", "opened-mode",
      "post-read-device-mismatch", "post-read-inode-mismatch", "post-read-size-mismatch", "post-read-mtime-mismatch", "post-read-ctime-mismatch"].includes(error.readCondition)) {
    details.errorCode = "invalid";
    details.stateReadCondition = error.readCondition;
  }
  if ("kind" in error && error.kind === "commit-unknown") details.outcome = "commit-unknown";
  if (error instanceof Error && (error.name === "TelegramApiAuthorityError" || error.name === "TelegramBusLocalAuthorityError") &&
    "requestIssued" in error && typeof error.requestIssued === "boolean") details.requestIssued = error.requestIssued;
  return details;
}

export function recordStructuredTelegramRuntimeEvent(
  events: TelegramRuntimeEvent[],
  input: TelegramRuntimeEventInput,
  options: { botToken?: string; maxEvents: number; now?: number },
): void {
  const details = normalizeTelegramRuntimeEventDetails(
    { ...input.details, ...getTelegramRecoveryErrorDetails(input.error) },
    options.botToken,
  );
  events.push({
    at: options.now ?? Date.now(),
    category: input.category,
    message: redactTelegramRuntimeText(
      getTelegramRuntimeEventMessage(input),
      options.botToken,
      MAX_TELEGRAM_RUNTIME_EVENT_MESSAGE_LENGTH,
    ),
    ...(details ? { details } : {}),
  });
  while (events.length > options.maxEvents) {
    events.shift();
  }
}

function getOrCreateTelegramStatusLineProviderRegistry(): Map<
  string,
  TelegramStatusLineProvider
> {
  const existing = (globalThis as Record<string, unknown>)[
    TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY
  ];
  if (existing instanceof Map)
    return existing as Map<string, TelegramStatusLineProvider>;
  const registry = new Map<string, TelegramStatusLineProvider>();
  (globalThis as Record<string, unknown>)[
    TELEGRAM_STATUS_LINE_PROVIDER_REGISTRY_KEY
  ] = registry;
  return registry;
}

/**
 * Register a compact extension-provided line for the Telegram status menu.
 *
 * Providers are synchronous and should return undefined when their line is not
 * relevant for the active model. Errors are isolated so optional extension
 * status cannot break the core Telegram menu.
 */
export function registerTelegramStatusLineProvider(
  provider: TelegramStatusLineProvider,
  options: { id: string },
): () => void {
  const registry = getOrCreateTelegramStatusLineProviderRegistry();
  registry.set(options.id, provider);
  return () => {
    if (registry.get(options.id) === provider) registry.delete(options.id);
  };
}

function getTelegramStatusLineProviderResults(
  ctx: TelegramStatusLineProviderContext,
): TelegramStatusLineProviderResult[] {
  const results: TelegramStatusLineProviderResult[] = [];
  const registry = getOrCreateTelegramStatusLineProviderRegistry();
  for (const provider of registry.values()) {
    try {
      const result = provider(ctx);
      if (!result?.label || !result.value) continue;
      results.push(result);
    } catch {
      continue;
    }
  }
  return results;
}

export function clearTelegramStatusLineProviders(): void {
  getOrCreateTelegramStatusLineProviderRegistry().clear();
}

export function createTelegramRuntimeEventRecorder(
  options: TelegramRuntimeEventRecorderOptions,
): TelegramRuntimeEventRecorder {
  const events: TelegramRuntimeEvent[] = [];
  return {
    record: (category, error, details) => {
      recordStructuredTelegramRuntimeEvent(
        events,
        { category, error, details },
        {
          botToken: options.getBotToken(),
          maxEvents: options.maxEvents ?? MAX_RECENT_TELEGRAM_RUNTIME_EVENTS,
          now: options.now?.(),
        },
      );
    },
    getEvents: () => events,
    clear: () => {
      events.length = 0;
    },
  };
}

function formatTelegramRuntimeEventCategory(
  event: TelegramRuntimeEvent,
): string {
  const method = event.details?.method;
  return typeof method === "string"
    ? `${event.category}:${method}`
    : event.category;
}

// AX: this document contains only runtime metadata, not an authored body.
// Load the YAML encoder on inspection, not on the bridge's cold startup path.
function statusYaml(document: object): string[] {
  const { stringify } = createRequire(import.meta.url)("yaml") as typeof import("yaml");
  return stringify(document, {
    compat: "yaml-1.1", aliasDuplicateObjects: false, blockQuote: false, lineWidth: 0,
  }).trimEnd().split("\n");
}

function eventReport(events: TelegramRuntimeEvent[]) {
  const counts = new Map<string, number>();
  for (const event of events) {
    const category = formatTelegramRuntimeEventCategory(event);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return {
    summary: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
    recent: events.slice().reverse().map(({ at, category, message, details }) => ({
      at: new Date(at).toISOString(), category, message, details,
    })),
  };
}

export function buildTelegramRuntimeEventLines(events: TelegramRuntimeEvent[]): string[] {
  return statusYaml(eventReport(events));
}

export function createTelegramStatusHtmlBuilder<TContext>(deps: {
  getActiveModel: (ctx: TContext) => TelegramStatusActiveModel | undefined;
  isCompactionInProgress?: () => boolean;
  getBridgeStatusLineState?: () => TelegramBridgeStatusLineState;
}): (ctx: TContext & TelegramStatusContext) => string {
  return (ctx) =>
    buildStatusHtml(
      { ...ctx, isCompactionInProgress: deps.isCompactionInProgress },
      deps.getActiveModel(ctx),
      deps.getBridgeStatusLineState?.(),
    );
}

function resolveStatusBarTheme(
  ctx: TelegramStatusRuntimeContext,
): TelegramStatusBarTheme | undefined {
  try {
    const theme = ctx.ui?.theme;
    return typeof theme?.fg === "function" ? theme : undefined;
  } catch {
    return undefined;
  }
}

export function createTelegramStatusRuntime<
  TContext extends TelegramStatusRuntimeContext,
>(deps: TelegramStatusRuntimeDeps<TContext>): TelegramStatusRuntime<TContext> {
  const statusKey = deps.statusKey ?? "telegram";
  return {
    updateStatus: (ctx, error) => {
      const theme = resolveStatusBarTheme(ctx);
      if (!theme) return;
      ctx.ui.setStatus(
        statusKey,
        buildTelegramStatusBarText(theme, deps.getStatusBarState(ctx, error)),
      );
    },
    getStatusLines(options) {
      const state = deps.getBridgeStatusLineState();
      if (!options?.verbose) return buildTelegramBridgeStatusLines(state, options);
      const detailed = deps.getAcceptedThroughUpdateId
        ? { ...state, lastUpdateId: deps.getAcceptedThroughUpdateId() }
        : state;
      if (!options.localTui) return buildTelegramBridgeStatusLines(detailed, options);
      const permissions = deps.inspectJournalDirectoryPermissions?.();
      return buildTelegramBridgeStatusLines(detailed, options, permissions);
    },
    getStatusState: deps.getBridgeStatusLineState,
  };
}

export function createTelegramBridgeStatusRuntime<
  TContext extends TelegramStatusRuntimeContext,
  TQueueItem extends { queueLane: TelegramStatusQueueLane },
>(
  deps: TelegramBridgeStatusRuntimeDeps<TQueueItem>,
): TelegramStatusRuntime<TContext> {
  return createTelegramStatusRuntime({
    statusKey: deps.statusKey,
    getAcceptedThroughUpdateId: deps.getAcceptedThroughUpdateId,
    inspectJournalDirectoryPermissions: deps.inspectJournalDirectoryPermissions,
    getStatusBarState: (_ctx, error) => {
      const config = deps.getConfig();
      const queuedItems = deps.getQueuedItems();
      const hasPendingDispatch = deps.hasDispatchPending();
      const waitingItems = hasPendingDispatch
        ? queuedItems.slice(1)
        : queuedItems;
      const queuedItemCount =
        deps.getQueuedItemCount?.(waitingItems) ?? waitingItems.length;
      const hasActiveTurn = deps.hasActiveTurn();
      const hasPendingModelSwitch = deps.hasPendingModelSwitch();
      const activeToolExecutions = deps.getActiveToolExecutions();
      const compactionInProgress = deps.isCompactionInProgress();
      const localBus = deps.getLocalBus?.();
      return {
        hasBotToken: config.botHasToken ?? Boolean(config.botToken),
        pollingActive: deps.isPollingActive(),
        paired: !!config.allowedUserId,
        busRole: deps.getBusRole?.(),
        followerRegistered: localBus?.followerRegistered,
        busLifecyclePhase: deps.getBusLifecyclePhase?.(),
        instanceSlot: deps.getInstanceSlot?.(),
        instanceThreadName: deps.getInstanceThreadName?.(),
        compactionInProgress,
        processing:
          hasActiveTurn ||
          hasPendingDispatch ||
          hasPendingModelSwitch ||
          activeToolExecutions > 0 ||
          queuedItemCount > 0,
        processingStatus: getTelegramStatusBarProcessingStatus({
          hasActiveTurn,
          hasPendingDispatch,
          hasPendingModelSwitch,
          activeToolExecutions,
          queuedItems: queuedItemCount,
        }),
        queuedStatus: queuedItemCount > 0 ? ` +${queuedItemCount}` : "",
        pollingStopReason: deps.getPollingState?.().stopReason,
        error,
      };
    },
    getBridgeStatusLineState: () => {
      const config = deps.getConfig();
      const botThreadMode = deps.getBotThreadMode?.();
      const activeProfileName = deps.getActiveProfileName
        ? (deps.getActiveProfileName() ?? TELEGRAM_STATUS_DEFAULT_PROFILE_NAME)
        : undefined;
      return {
        hasBotToken: config.botHasToken ?? Boolean(config.botToken),
        botUsername: config.botUsername,
        botTokenDiagnostic: config.botTokenDiagnostic,
        activeProfileName,
        diagnosticPaths: deps.getDiagnosticPaths?.(activeProfileName),
        allowedUserId: config.allowedUserId,
        botThreadMode: botThreadMode?.threadMode,
        botThreadModeUpdatedAtMs: botThreadMode?.updatedAtMs,
        botThreadModeAction: botThreadMode?.lastReconcileAction,
        busRole: deps.getBusRole?.(),
        busProtocol: deps.getBusProtocol?.(),
        busLifecyclePhase: deps.getBusLifecyclePhase?.(),
        instanceSlot: deps.getInstanceSlot?.(),
        instanceThreadName: deps.getInstanceThreadName?.(),
        lockState: deps.getRuntimeLockState?.(),
        pollingActive: deps.isPollingActive(),
        ...(deps.getPollingState ? { polling: deps.getPollingState() } : {}),
        ...(deps.getInboundWorkerState
          ? { inboundWorker: deps.getInboundWorkerState() }
          : {}),
        activeSourceMessageIds: deps.getActiveSourceMessageIds(),
        hasActiveTurn: deps.hasActiveTurn(),
        pendingDispatch: deps.hasDispatchPending(),
        compactionInProgress: deps.isCompactionInProgress(),
        activeToolExecutions: deps.getActiveToolExecutions(),
        pendingModelSwitch: deps.hasPendingModelSwitch(),
        queuedItems: deps.getQueuedItems(),
        busFollowers: deps.getBusFollowers?.(),
        localBus: deps.getLocalBus?.(),
        topicTargets: deps.getTopicTargets?.(),
        threadReservations: deps.getThreadReservations?.(),
        topicSyncObservations: deps.getTopicSyncObservations?.(),
        syncState: deps.getSyncState?.(),
        threadReconciliation: deps.getThreadReconciliationState?.(),
        busNowMs: deps.getNowMs?.(),
        recentRuntimeEvents: deps.getRecentRuntimeEvents(),
      };
    },
  });
}

export interface TelegramRuntimeLogScope extends Record<string, unknown> {
  instanceId: string;
  role: string;
  slot?: string;
  threadName?: string;
  lockState?: string;
}

export function createTelegramRuntimeLogScope(input: {
  state: TelegramBridgeStatusLineState;
  instanceId: string;
}): TelegramRuntimeLogScope {
  return {
    instanceId: input.instanceId,
    role: input.state.busRole ?? "classic-or-disconnected",
    slot: input.state.instanceSlot,
    threadName: input.state.instanceThreadName,
    lockState: input.state.lockState,
  };
}

export interface TelegramStatusSnapshot {
  runtime: Record<string, unknown>;
  liveRoster: Record<string, unknown>;
  diagnostics: Record<string, unknown>;
}
export interface TelegramStoredRuntimeProjection extends TelegramStatusSnapshot {
  version: 1;
  source: "snapshot";
  writtenAtMs: number;
}
export function createTelegramStatusSnapshot(
  state: TelegramBridgeStatusLineState,
): TelegramStatusSnapshot {
  return {
    runtime: {
      busRole: state.busRole,
      ...(state.busLifecyclePhase
        ? { busLifecyclePhase: state.busLifecyclePhase }
        : {}),
      botThreadMode: state.botThreadMode,
      botThreadModeUpdatedAtMs: state.botThreadModeUpdatedAtMs,
      botThreadModeAction: state.botThreadModeAction,
      instanceSlot: state.instanceSlot,
      instanceThreadName: state.instanceThreadName,
      pollingActive: state.pollingActive,
      ...(state.polling ? { polling: state.polling } : {}),
      lockState: state.lockState,
    },
    liveRoster: {
      busFollowers: state.busFollowers ?? [],
      ...(state.localBus ? { localBus: state.localBus } : {}),
      topicTargets: state.topicTargets ?? [],
      reservations: state.threadReservations ?? [],
    },
    diagnostics: {
      pendingDispatch: state.pendingDispatch,
      compactionInProgress: state.compactionInProgress,
      activeToolExecutions: state.activeToolExecutions,
      pendingModelSwitch: state.pendingModelSwitch,
      syncState: state.syncState,
      threadReconciliation: state.threadReconciliation,
      recentRuntimeEvents: state.recentRuntimeEvents,
    },
  };
}

function isRuntimeProjection(
  value: unknown,
): value is TelegramStoredRuntimeProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    record.source === "snapshot" &&
    Number.isSafeInteger(record.writtenAtMs) &&
    (record.writtenAtMs as number) >= 0 &&
    Object.keys(record).every((key) =>
      [
        "version",
        "source",
        "writtenAtMs",
        "runtime",
        "liveRoster",
        "diagnostics",
      ].includes(key),
    ) &&
    ["runtime", "liveRoster", "diagnostics"].every(
      (key) =>
        record[key] !== null &&
        typeof record[key] === "object" &&
        !Array.isArray(record[key]),
    )
  );
}
export interface TelegramRuntimeProjectionScope {
  path: string;
  profile: string;
}
export interface TelegramRuntimeProjectionStorage {
  read: (scope: TelegramRuntimeProjectionScope) => unknown;
  /** The adapter must enforce exact owner plus the supplied physical/logical scope in one transaction. */
  publish: (
    scope: TelegramRuntimeProjectionScope,
    mutate: (current: unknown) => { value: unknown; changed: boolean },
    isCurrent: () => boolean,
  ) => boolean | Promise<boolean>;
}
export interface TelegramRuntimeProjectionStoreOptions {
  getPath: () => string;
  getProfile: () => string | undefined;
  /** Capture exact owner/context/session authority at submission, never renew it after the queued await. */
  captureAuthority: () => (() => boolean) | undefined;
  storage: TelegramRuntimeProjectionStorage;
  getNowMs?: () => number;
}
/** Observational runtime storage only; Workspace, admission, transport, logs and recovery remain with their owners. */
export function createTelegramRuntimeProjectionStore(
  options: TelegramRuntimeProjectionStoreOptions,
): {
  read: () => TelegramStoredRuntimeProjection | undefined;
  persist: (snapshot: TelegramStatusSnapshot, isScheduled?: () => boolean) => Promise<boolean>;
} {
  let publicationQueue = Promise.resolve();
  const { getPath, getProfile: readProfile, captureAuthority } = options;
  const { read, publish } = options.storage;
  const getNowMs = options.getNowMs ?? Date.now;
  const getProfile = (): string =>
    readProfile() || TELEGRAM_STATUS_DEFAULT_PROFILE_NAME;
  return {
    read() {
      try {
        const path = getPath(),
          profile = getProfile(),
          value = read({ path, profile });
        return getPath() === path &&
          getProfile() === profile &&
          isRuntimeProjection(value)
          ? value
          : undefined;
      } catch {
        return undefined;
      }
    },
    async persist(snapshot, isScheduled) {
      if (isScheduled?.() === false) return false;
      const path = getPath(),
        profile = getProfile(),
        authority = captureAuthority();
      if (!authority) return false;
      // Freeze wire content at submission, but do not duplicate the event log in persistent runtime state.
      const semantic = JSON.parse(
        JSON.stringify({
          version: 1,
          source: "snapshot",
          runtime: snapshot.runtime,
          liveRoster: snapshot.liveRoster,
          diagnostics: snapshot.diagnostics,
        }),
      ) as Omit<TelegramStoredRuntimeProjection, "writtenAtMs">;
      if (!isRuntimeProjection({ ...semantic, writtenAtMs: 0 }))
        throw new Error("Telegram runtime projection is malformed.");
      delete semantic.diagnostics.recentRuntimeEvents;
      // Poll-cycle timestamps change on every response; live status renders them from memory,
      // so persisting them would rewrite state.json each poll for no reader.
      const polling = semantic.runtime.polling;
      if (polling && typeof polling === "object" && !Array.isArray(polling)) {
        const volatile = polling as Record<string, unknown>;
        delete volatile.phaseStartedAtMs;
        delete volatile.lastSuccessfulResponseAtMs;
        delete volatile.lastSuccessfulResponseUpdateCount;
      }
      const isCurrent = (): boolean =>
        isScheduled?.() !== false && getPath() === path && getProfile() === profile && authority() === true;
      const isUnchanged = (
        current: unknown,
      ): current is TelegramStoredRuntimeProjection => {
        if (!isRuntimeProjection(current)) return false;
        const { writtenAtMs: _writtenAtMs, ...existing } = current;
        return isDeepStrictEqual(existing, semantic);
      };
      const publication = publicationQueue.then(async () => {
        if (!isCurrent()) return false;
        // Observational state needs no transaction when the published projection already matches.
        try {
          if (isUnchanged(read({ path, profile }))) return false;
        } catch {
          // An unreadable envelope stays with the transactional publisher's fail-closed path.
        }
        return (
          await publish(
            { path, profile },
            (current) => {
              if (isUnchanged(current))
                return { value: current, changed: false };
              const writtenAtMs = getNowMs();
              if (!Number.isSafeInteger(writtenAtMs) || writtenAtMs < 0)
                throw new Error(
                  "Telegram runtime projection timestamp is invalid.",
                );
              return { value: { ...semantic, writtenAtMs }, changed: true };
            },
            isCurrent,
          ) === true
        );
      });
      publicationQueue = publication.then(
        () => undefined,
        () => undefined,
      );
      return publication;
    },
  };
}

const TELEGRAM_DIAGNOSTICS_SNAPSHOT_COALESCE_MS = 100;

export function createTelegramRuntimeDiagnosticsSnapshotScheduler(deps: {
  persistSnapshot: (isCurrent: () => boolean) => Promise<void>;
  recordError: (error: unknown) => void;
  captureScope?: () => (() => boolean) | undefined;
  setTimer?: (
    callback: () => void,
    ms: number,
  ) => { unref?: () => void } | number;
  clearTimer?: (timer: { unref?: () => void } | number) => void;
}): (() => void) & { resume(): void; suspend(): Promise<void> } {
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer =
    deps.clearTimer ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let generation = 0;
  let enabled = true;
  let timer:
    { token: object; handle: { unref?: () => void } | number } | undefined;
  let persistPromise: Promise<void> | undefined;
  let pending: (() => boolean) | undefined;
  const recordError = (error: unknown): void => {
    try {
      deps.recordError(error);
    } catch {
      // Snapshot diagnostics cannot create an unhandled scheduler rejection.
    }
  };
  const cancelTimer = (): void => {
    const previous = timer;
    timer = undefined;
    if (previous) {
      try {
        clearTimer(previous.handle);
      } catch (error) {
        recordError(error);
      }
    }
  };
  const capture = (): (() => boolean) | undefined => {
    if (!enabled) return undefined;
    const expectedGeneration = generation;
    let scope: (() => boolean) | undefined;
    try {
      scope = deps.captureScope ? deps.captureScope() : () => true;
    } catch (error) {
      recordError(error);
      return undefined;
    }
    if (!scope) return undefined;
    return () => {
      if (!enabled || generation !== expectedGeneration) return false;
      try {
        return scope!();
      } catch (error) {
        recordError(error);
        return false;
      }
    };
  };
  const arm = (): void => {
    if (timer || persistPromise || !pending) return;
    const authority = pending;
    if (!authority()) {
      pending = undefined;
      return;
    }
    const token = {};
    const handle = setTimer(() => {
      if (timer?.token !== token) return;
      timer = undefined;
      const publicationAuthority = pending;
      pending = undefined;
      if (!authority() || !publicationAuthority?.()) return;
      let tracked: Promise<void>;
      tracked = Promise.resolve()
        .then(() =>
          publicationAuthority()
            ? deps.persistSnapshot(publicationAuthority)
            : undefined,
        )
        .catch(recordError)
        .finally(() => {
          if (persistPromise !== tracked) return;
          persistPromise = undefined;
          // Only an explicitly captured new request can arm a successor publication.
          arm();
        });
      persistPromise = tracked;
    }, TELEGRAM_DIAGNOSTICS_SNAPSHOT_COALESCE_MS);
    timer = { token, handle };
    if (typeof handle !== "number") handle.unref?.();
  };
  const request = (): void => {
    const authority = capture();
    if (!authority) return;
    pending = authority;
    arm();
  };
  return Object.assign(request, {
    resume() {
      generation += 1;
      cancelTimer();
      pending = undefined;
      enabled = true;
    },
    suspend() {
      enabled = false;
      generation += 1;
      cancelTimer();
      pending = undefined;
      return persistPromise ?? Promise.resolve();
    },
  });
}

export function getTelegramStatusBarProcessingStatus(state: {
  hasActiveTurn: boolean;
  hasPendingDispatch: boolean;
  hasPendingModelSwitch: boolean;
  activeToolExecutions: number;
  queuedItems: number;
}): string | undefined {
  if (state.hasPendingModelSwitch) return "model";
  if (state.hasActiveTurn || state.activeToolExecutions > 0) return "active";
  if (state.hasPendingDispatch) return "dispatching";
  if (state.queuedItems > 0) return "queued";
  return undefined;
}

function getTelegramStatusBarLabel(state: TelegramStatusBarState): string {
  return state.instanceThreadName?.trim() || "telegram";
}

export function buildTelegramStatusBarText(
  theme: TelegramStatusBarTheme,
  state: TelegramStatusBarState,
): string {
  const label = theme.fg("accent", getTelegramStatusBarLabel(state));
  const queued = state.queuedStatus ? theme.fg("warning", state.queuedStatus) : "";
  if (!state.hasBotToken)
    return `${label} ${theme.fg("muted", "not configured")}${queued}`;
  if (
    state.pollingStopReason === "persistent-conflict" &&
    state.busRole !== "follower"
  )
    return `${label} ${theme.fg("error", "error")}`;
  if (!state.paired)
    return `${label} ${theme.fg("warning", "awaiting pairing")}${queued}`;
  if (state.busLifecyclePhase === "electing")
    return `${label} ${theme.fg("warning", "electing")}${queued}`;
  if (!state.pollingActive && state.busRole !== "follower")
    return `${label} ${theme.fg("dim", "disconnected")}${queued}`;
  if (state.error) {
    return `${label} ${theme.fg("error", "error")}${queued}`;
  }
  if (state.busRole === "follower" && state.followerRegistered === false) {
    return `${label} ${theme.fg("warning", "reconnecting")}${queued}`;
  }
  if (state.busRole === "follower")
    return `${label} ${theme.fg("success", "follower")}${queued}`;
  if (state.busRole === "leader")
    return `${label} ${theme.fg("success", "leader")}${queued}`;
  return `${label} ${theme.fg("success", "connected")}${queued}`;
}

function formatTelegramBridgeBotStatus(
  state: Pick<
    TelegramBridgeStatusLineState,
    "hasBotToken" | "botUsername" | "botTokenDiagnostic"
  >,
): string {
  if (state.botUsername) return `@${state.botUsername}`;
  if (state.hasBotToken) return "unknown";
  return state.botTokenDiagnostic ?? "not configured";
}

function statusTime(ms?: number) {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

function statusTarget(target?: TelegramBridgeStatusTopicTarget["target"]) {
  return target && { chat_id: target.chatId, thread_id: target.threadId };
}

function statusProtocol(protocol?: TelegramBridgeStatusLineState["busProtocol"]) {
  return protocol && {
    version: protocol.protocolVersion, build: protocol.runtimeBuild, capabilities: [...protocol.capabilities],
  };
}

function workerReport(worker: TelegramBridgeInboundWorkerState, full: boolean) {
  const owner = worker.foreignQueuedOwner;
  return {
    phase: worker.phase, blocked_reason: worker.blockedReason,
    journal_entries: worker.journalEntryCount,
    queued: worker.queuedClaimCount, foreign_queued: worker.foreignQueuedCount,
    deferred: worker.deferredClaimCount, retry_wait: worker.retryWaitCount, failed: worker.failedCount,
    ...(full && {
      generation: worker.generation, phase_started: statusTime(worker.phaseStartedAtMs),
      current_update_id: worker.currentUpdateId, journal_bytes: worker.journalSerializedBytes,
      oldest_admitted: statusTime(worker.oldestAdmittedAtMs), unsettled: worker.unsettledExecutionCount,
      foreign_owner: owner && {
        instance: owner.instanceId, pid: owner.processId, birth: owner.processBirthId,
        session: owner.sessionGeneration, acquisition: owner.acquisitionId,
        liveness: worker.foreignQueuedOwnerLiveness ?? "unknown",
      },
      next_retry: worker.nextRetryUpdateId === undefined ? undefined : {
        update_id: worker.nextRetryUpdateId, attempt: worker.nextRetryAttemptCount ?? "unknown",
        class: worker.nextRetryFailureClass ?? "unknown", at: statusTime(worker.nextRetryAtMs),
      },
      terminal: worker.failedUpdateId === undefined ? undefined : {
        update_id: worker.failedUpdateId, failure: worker.failedFailureId ?? "unknown",
        attempts: worker.failedAttemptCount ?? "unknown", class: worker.failedClass ?? "unknown",
        at: statusTime(worker.terminalFailureAtMs), summary: worker.failedSummary,
      },
      last_completed_update_id: worker.lastCompletedUpdateId, last_completed: statusTime(worker.lastCompletedAtMs),
      last_failure_phase: worker.lastFailurePhase, last_failure: statusTime(worker.lastFailureAtMs),
    }),
  };
}

function threadReport(state: TelegramBridgeStatusLineState, full: boolean) {
  const active = (state.topicTargets ?? []).filter(record =>
    record.instanceId && (record.status === "active" || record.status === "starting"));
  const reservations = state.threadReservations ?? [];
  const observations = state.topicSyncObservations ?? [];
  if (!active.length && !reservations.length && !observations.length && !state.busFollowers?.length) return;
  const counts = new Map<string, number>();
  for (const { instanceId } of active) if (instanceId) counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
  const duplicates = [...counts].filter(([, count]) => count > 1);
  return {
    instances: counts.size, targets: active.length, reserved: reservations.length,
    sync_issues: observations.filter(o => o.syncStatus !== "open").length,
    duplicates: duplicates.length ? duplicates.map(([instance, count]) => ({ instance, count })) : undefined,
    active: active.map(record => ({
      name: record.threadName || record.slot || "unknown",
      ...(full && {
        instance: record.instanceId, status: record.status, target: statusTarget(record.target),
        sync: record.syncStatus, observed: statusTime(record.lastSyncObservedAtMs),
        probed: statusTime(record.lastSyncProbeAtMs), error: record.lastSyncError, reconcile: record.lastReconcileAction,
      }),
    })),
    ...(full && {
      reservations: reservations.map(r => ({
        slot: r.slot, target: statusTarget(r.target), reason: r.reason, instance: r.instanceId, reconcile: r.lastReconcileAction,
      })),
      observations: observations.map(o => ({
        slot: o.slot, target: statusTarget(o.target), sync: o.syncStatus, observed: statusTime(o.observedAtMs),
        instance: o.instanceId, error: o.lastSyncError, reconcile: o.lastReconcileAction,
      })),
    }),
  };
}

function journalDirectoryPermissionsReport(
  options: TelegramBridgeStatusLineOptions,
  permissions?: JournalDirectoryPermissions,
) {
  if (!options.verbose) return undefined;
  if (!options.localTui) return undefined;
  if (!permissions) return undefined;

  const action = permissions.directories.length > 0
    ? "Check directory ownership and access; remove group or other write access before reconnecting."
    : "Directory scan incomplete; no permission diagnosis was made.";
  return {
    unsafe_directories: permissions.directories,
    incomplete: permissions.incomplete,
    action,
  };
}

export function buildTelegramBridgeStatusLines(
  state: TelegramBridgeStatusLineState,
  options: TelegramBridgeStatusLineOptions = {},
  journalDirectoryPermissions?: JournalDirectoryPermissions,
): string[] {
  const full = !!options.verbose;
  const { polling, inboundWorker, localBus, threadReconciliation: reconciliation } = state;
  const now = state.busNowMs ?? Date.now();
  const lanes: Record<TelegramStatusQueueLane, number> = { control: 0, steer: 0, priority: 0, default: 0 };
  for (const item of state.queuedItems) lanes[item.queueLane]++;
  const active = state.hasActiveTurn ?? !!state.activeSourceMessageIds?.length;
  // Project only display fields: live queue items and bus records may carry private data.
  return statusYaml({
    connection: {
      bot: formatTelegramBridgeBotStatus(state), profile: state.activeProfileName,
      user: state.allowedUserId ?? "not paired", thread_mode: state.botThreadMode,
      role: state.busRole, lifecycle: state.busLifecyclePhase,
      instance: state.instanceThreadName || state.instanceSlot, owner: state.lockState,
      ...(full && { reconcile: state.botThreadModeAction, protocol: statusProtocol(state.busProtocol) }),
    },
    polling: {
      state: state.pollingActive ? "running" : "stopped", phase: polling?.phase, stop_reason: polling?.stopReason,
      ...(full && {
        phase_started: statusTime(polling?.phaseStartedAtMs), current_update_id: polling?.currentUpdateId,
        last_update_id: state.lastUpdateId ?? null,
        last_response: statusTime(polling?.lastSuccessfulResponseAtMs), response_updates: polling?.lastSuccessfulResponseUpdateCount,
        started: statusTime(polling?.startedAtMs), stopped: statusTime(polling?.stoppedAtMs),
      }),
    },
    inbound_worker: inboundWorker && workerReport(inboundWorker, full),
    execution: {
      state: state.pendingDispatch ? "pending dispatch" : active ? "active" : "idle",
      ...(full && { active_turn: active, source_message_ids: state.activeSourceMessageIds, pending_dispatch: state.pendingDispatch }),
      compaction: full || state.compactionInProgress ? state.compactionInProgress : undefined,
      active_tools: full || state.activeToolExecutions ? state.activeToolExecutions : undefined,
      pending_model_switch: full || state.pendingModelSwitch ? state.pendingModelSwitch : undefined,
    },
    queue: { total: state.queuedItems.length, lanes: full || state.queuedItems.length ? lanes : undefined },
    threads: threadReport(state, full),
    followers: state.busFollowers?.length ? state.busFollowers.map(f => ({
      instance: f.instanceId, name: f.threadName || f.slot, status: f.status,
      heartbeat_age_s: Math.max(0, Math.round((now - f.lastHeartbeatMs) / 1000)),
      target: statusTarget(f.target), cwd: f.cwd, protocol: statusProtocol(f.protocol),
    })) : undefined,
    local_bus: localBus && {
      registered: localBus.followerRegistered, name: localBus.followerThreadName || localBus.followerSlot,
      target: statusTarget(localBus.followerTarget), leader_protocol: statusProtocol(localBus.leaderProtocol),
      ...(full && {
        leader_endpoint: localBus.leaderSocketPath, leader_transport: localBus.leaderTransport,
        follower_endpoint: localBus.followerSocketPath, follower_transport: localBus.followerTransport,
      }),
    },
    reconciliation: reconciliation && {
      phase: reconciliation.phase, event: reconciliation.event, epoch: reconciliation.leaderEpoch,
      pending: reconciliation.pendingProvisionCount, sync: reconciliation.syncActionCount, cleanup: reconciliation.cleanupActionCount,
    },
    sync: full && state.syncState ? Object.fromEntries(Object.entries(state.syncState).map(([name, slice]) =>
      [name, { status: slice?.status ?? "unknown", reconcile: slice?.lastReconcileAction, reason: slice?.reason }])) : undefined,
    diagnostics: {
      state: state.diagnosticPaths?.state ?? "~/.pi/agent/tmp/pi-telegram/runtime/state.json",
      logs: state.diagnosticPaths?.logs ?? "~/.pi/agent/tmp/pi-telegram/runtime/logs.jsonl",
      full: full ? undefined : "/telegram-status full",
      journal_directory_permissions: journalDirectoryPermissionsReport(options, journalDirectoryPermissions),
    },
    events: full ? eventReport(state.recentRuntimeEvents) : undefined,
  });
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function collectUsageStats(ctx: TelegramStatusContext): TelegramUsageStats {
  const stats: TelegramUsageStats = {
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalCost: 0,
  };
  for (const entry of ctx.sessionManager.getEntries()) {
    const usage = entry.message?.usage;
    if (
      entry.type !== "message" ||
      entry.message?.role !== "assistant" ||
      !usage
    ) {
      continue;
    }
    stats.totalInput += usage.input;
    stats.totalOutput += usage.output;
    stats.totalCacheRead += usage.cacheRead;
    stats.totalCacheWrite += usage.cacheWrite;
    stats.totalCost += usage.cost.total;
    const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
    stats.latestCacheHitRate =
      promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : undefined;
  }
  return stats;
}

function formatStatusRowLabel(label: string): string {
  if (!label) return label;
  return `${label[0]?.toUpperCase() ?? ""}${label.slice(1)}`;
}

function buildStatusRow(label: string, value: string): string {
  return `<b>${escapeHtml(formatStatusRowLabel(label))}:</b> <code>${escapeHtml(value)}</code>`;
}

function buildUsageSummary(stats: TelegramUsageStats): string | undefined {
  const tokenParts: string[] = [];
  if (stats.totalInput) tokenParts.push(`↑${formatTokens(stats.totalInput)}`);
  if (stats.totalOutput) tokenParts.push(`↓${formatTokens(stats.totalOutput)}`);
  return tokenParts.length > 0 ? tokenParts.join(" ") : undefined;
}

function buildCacheSummary(stats: TelegramUsageStats): string | undefined {
  const cacheParts: string[] = [];
  if (stats.totalCacheRead)
    cacheParts.push(`R${formatTokens(stats.totalCacheRead)}`);
  if (stats.totalCacheWrite)
    cacheParts.push(`W${formatTokens(stats.totalCacheWrite)}`);
  if (
    (stats.totalCacheRead > 0 || stats.totalCacheWrite > 0) &&
    stats.latestCacheHitRate !== undefined
  ) {
    cacheParts.push(`CH${stats.latestCacheHitRate.toFixed(1)}%`);
  }
  return cacheParts.length > 0 ? cacheParts.join(" ") : undefined;
}

function buildCostSummary(
  stats: TelegramUsageStats,
  usesSubscription: boolean,
): string | undefined {
  if (!stats.totalCost && !usesSubscription) return undefined;
  return `$${stats.totalCost.toFixed(3)}${usesSubscription ? " (sub)" : ""}`;
}

function buildContextSummary(
  ctx: TelegramStatusContext,
  activeModel: TelegramStatusActiveModel | undefined,
): string {
  const usage = ctx.getContextUsage();
  if (!usage) return "unknown";
  const contextWindow = usage.contextWindow ?? activeModel?.contextWindow ?? 0;
  const percent = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "?";
  return `${percent}/${formatTokens(contextWindow)}`;
}

function buildStatusSummary(ctx: TelegramStatusContext): string {
  if (ctx.isCompactionInProgress?.()) return "compacting";
  if (ctx.hasPendingMessages?.()) return "pending";
  if (ctx.isIdle?.() === false) return "active";
  if (ctx.isIdle?.() === true) return "idle";
  return "unknown";
}

function buildTelegramStatusRoleSuffix(
  state: TelegramBridgeStatusLineState | undefined,
): string {
  if (state?.botThreadMode !== "enabled" || !state.busRole) return "";
  return ` @${state.busRole}`;
}

function buildStatusHtml(
  ctx: TelegramStatusContext,
  activeModel: TelegramStatusActiveModel | undefined,
  bridgeStatus?: TelegramBridgeStatusLineState,
): string {
  const stats = collectUsageStats(ctx);
  const usesSubscription = activeModel
    ? ctx.modelRegistry.isUsingOAuth(activeModel)
    : false;
  const lines: string[] = [
    buildStatusRow(
      "Status",
      `${buildStatusSummary(ctx)}${buildTelegramStatusRoleSuffix(bridgeStatus)}`,
    ),
  ];
  const usageSummary = buildUsageSummary(stats);
  const cacheSummary = buildCacheSummary(stats);
  const costSummary = buildCostSummary(stats, usesSubscription);
  if (usageSummary) {
    lines.push(buildStatusRow("Tokens", usageSummary));
  }
  if (cacheSummary) {
    lines.push(buildStatusRow("Cache", cacheSummary));
  }
  if (costSummary) {
    lines.push(buildStatusRow("Cost", costSummary));
  }
  lines.push(buildStatusRow("Context", buildContextSummary(ctx, activeModel)));
  for (const row of getTelegramStatusLineProviderResults({ activeModel })) {
    lines.push(buildStatusRow(row.label, row.value));
  }
  return lines.join("\n");
}

// Deliberately local: status is a structural leaf with no local imports.
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
