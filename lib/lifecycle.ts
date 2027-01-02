/**
 * Telegram session lifecycle coordination and hook registration
 * Zones: pi agent lifecycle, telegram session
 * Owns context generations, bounded connect intent across same-process session replacement, and session sequencing.
 * Transport authority, durable bindings, and queue custody remain with their owners.
 */

import { randomUUID } from "node:crypto";

import * as BusFollower from "./bus-follower.ts";
import type { TelegramLockEntry } from "./locks.ts";
import { getExtensionContextSessionId } from "./pi.ts";
import type {
  AgentEndEvent,
  AgentSettledEvent,
  AgentStartEvent,
  AssistantMessageEvent,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  MessageEndEvent,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  ToolExecutionUpdateEvent,
  TurnEndEvent,
  TurnEndEventResult,
  UIPromptEndEvent,
  UIPromptStartEvent,
} from "./pi.ts";
import * as Machine from "./machine.ts";
import * as Queue from "./queue.ts";
import { formatTelegramConnectionFailure } from "./status.ts";
import * as TextGroups from "./text-groups.ts";

export function createAgentStartDedupHook(
  inner: (event: AgentStartEvent, ctx: ExtensionContext) => Promise<void>,
  resetReplyDedup: () => void,
  schedulePublication?: (task: () => Promise<void>) => void,
): (event: AgentStartEvent, ctx: ExtensionContext) => Promise<void> {
  return async (event, ctx) => {
    // A new turn must not erase the anchor of a final still ahead in the FIFO.
    if (schedulePublication)
      schedulePublication(async () => {
        resetReplyDedup();
      });
    else resetReplyDedup();
    return inner(event, ctx);
  };
}

type TelegramBeforeAgentStartEvent = Omit<
  BeforeAgentStartEvent,
  "systemPrompt"
> & {
  systemPrompt: string | string[];
};

export interface TelegramBeforeAgentStartResult {
  systemPrompt?: string | string[];
  message?: BeforeAgentStartEventResult["message"];
}

type TelegramBeforeAgentStartReturn =
  | Promise<TelegramBeforeAgentStartResult | undefined>
  | TelegramBeforeAgentStartResult
  | undefined;

type TelegramLifecycleModel = ExtensionContext["model"];
type TelegramLifecycleMessage = AgentEndEvent["messages"][number];

export interface TelegramLifecycleRegistrationDeps {
  isSessionActive?: (ctx: ExtensionContext) => boolean;
  onInput?: (event: InputEvent, ctx: ExtensionContext) => Promise<void> | void;
  onSessionStart: (
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
  onSessionShutdown: (
    event: SessionShutdownEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
  onSessionBeforeCompact?: (
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onSessionCompact?: (
    event: SessionCompactEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onSessionCompactFailed?: (
    event: SessionCompactFailedEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onBeforeAgentStart: (
    event: TelegramBeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => TelegramBeforeAgentStartReturn;
  onModelSelect: (
    event: { model: TelegramLifecycleModel },
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onTurnEnd?: (event: TurnEndEvent, ctx: ExtensionContext) => TurnEndEventResult | undefined;
  onAgentStart: (
    event: AgentStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
  onToolExecutionStart: (
    event: ToolExecutionStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onToolExecutionUpdate?: (
    event: ToolExecutionUpdateEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onToolExecutionEnd: (
    event: ToolExecutionEndEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onMessageStart: (
    event: { message: TelegramLifecycleMessage },
    ctx: ExtensionContext,
  ) => Promise<void>;
  onMessageUpdate: (
    event: {
      message: TelegramLifecycleMessage;
      assistantMessageEvent?: AssistantMessageEvent;
    },
    ctx: ExtensionContext,
  ) => Promise<void>;
  onMessageEnd?: (
    event: MessageEndEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onUiPromptStart?: (
    event: UIPromptStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onUiPromptEnd?: (
    event: UIPromptEndEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
  onAgentEnd: (event: AgentEndEvent, ctx: ExtensionContext) => Promise<void>;
  onAgentSettled?: (
    event: AgentSettledEvent,
    ctx: ExtensionContext,
  ) => Promise<void> | void;
}

export interface TelegramSessionLifecycleHooks {
  bindSessionSurface?: (wrap: (services: TelegramSessionLifecycleHooks) => TelegramSessionLifecycleHooks) => TelegramSessionLifecycleHooks;
  onSessionStart: (
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
  onSessionShutdown: (
    event: SessionShutdownEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
}

type LocalNewSource = BusFollower.TelegramThreadHandoffSource & { sourceInstanceId: string };

export interface TelegramConnectionIntent {
  id: string;
  localNewSource?: LocalNewSource;
  cwd: string;
  profileName?: string;
}
interface TelegramConnectionHandoff extends TelegramConnectionIntent {
  pid: number;
  targetSessionFile: string;
  expiresAtMs: number;
}
export interface TelegramConnectionHandoffStore {
  pending?: TelegramConnectionHandoff;
}
const HANDOFF_KEY = Symbol.for("pi-telegram.connection-resume.v1");
function processHandoffStore(): TelegramConnectionHandoffStore {
  const globals = globalThis as unknown as Record<
    symbol,
    TelegramConnectionHandoffStore
  >;
  return (globals[HANDOFF_KEY] ??= {});
}

/** Same-process successors that may claim the predecessor's selected connection. */
const TELEGRAM_SESSION_REPLACEMENT_REASONS: ReadonlySet<string> = new Set([
  "resume",
  "new",
  "fork",
  "reload",
]);
/** Named profiles also carry in-flight connection selection across replacement. */
const TELEGRAM_NAMED_SESSION_REPLACEMENT_REASONS: ReadonlySet<string> = new Set([
  "new",
  "fork",
  "reload",
]);

function carriesTelegramConnectionHandoff(reason: string): boolean {
  return TELEGRAM_SESSION_REPLACEMENT_REASONS.has(reason);
}

function carriesTelegramNamedConnectionHandoff(reason: string): boolean {
  return TELEGRAM_NAMED_SESSION_REPLACEMENT_REASONS.has(reason);
}

function getTelegramSessionFile(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionFile();
  } catch {
    // A stale or incomplete context cannot mint replacement authority.
    return undefined;
  }
}

type TelegramCarriedReconnect = (onConnected: () => void) => Promise<void>;

export interface TelegramConnectionLifecycle {
  /** Claim now; select from loaded local config before profile-dependent startup. */
  prepare(
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ): (() => TelegramCarriedReconnect | undefined) | undefined;
  onSessionShutdown(event: SessionShutdownEvent, ctx: ExtensionContext, source?: LocalNewSource): void;
}

export function createTelegramConnectionLifecycle(deps: {
  intent: ReturnType<typeof createTelegramConnectionIntentRuntime>;
  getGeneration(): number;
  isCurrent(ctx: ExtensionContext): boolean;
  getProfileName(): string | undefined;
  getReplacement?: BusFollower.TelegramBusFollowerSessionRefreshHookDeps<ExtensionContext>["getReplacement"];
  getLeaderState?: BusFollower.TelegramBusFollowerSessionRefreshHookDeps<ExtensionContext>["getLeaderState"];
  isConnected(): boolean;
  activateProfile(profileName: string | undefined): boolean;
  start(ctx: ExtensionContext, assertAuthority: () => void, handoffOwner?: TelegramLockEntry): Promise<{ ok: boolean; message?: string }>;
  recordError(error: unknown): void;
}): TelegramConnectionLifecycle {
  return {
    onSessionShutdown(event, ctx, source) {
      // Reload has no destination event field; its successor keeps the same session file.
      const targetSessionFile =
        event.reason === "reload"
          ? (event.targetSessionFile ?? getTelegramSessionFile(ctx))
          : event.targetSessionFile;
      deps.intent.suspend({
        reason: event.reason,
        cwd: ctx.cwd,
        targetSessionFile,
        connected: deps.isConnected(),
        source,
        profileName: deps.getProfileName(),
      });
    },
    prepare(event, ctx) {
      let refused: LocalNewSource | undefined;
      const intent = deps.intent.resume({
        onRefusedNew: source => { refused = source; },
        reason: event.reason,
        cwd: ctx.cwd,
        sessionFile: carriesTelegramConnectionHandoff(event.reason)
          ? getTelegramSessionFile(ctx)
          : undefined,
      });
      const prior = BusFollower.getTelegramFollowerSessionHandoff();
      const matchesPrior = (source: LocalNewSource) => !!prior && BusFollower.getTelegramFollowerSessionHandoff() === prior &&
        BusFollower.matchesTelegramFollowerSessionHandoff(prior, source);
      const discardPrior = (source: LocalNewSource) => {
        if (matchesPrior(source)) BusFollower.setTelegramFollowerSessionHandoff(undefined);
      };
      if (!intent) {
        if (!refused) return undefined;
        discardPrior(refused);
        return () => undefined; // A rejected destination cannot fall through to automatic registration.
      }
      const source = intent.localNewSource;
      const witness = source && deps.getReplacement?.(ctx);
      if (source && (source.profileName !== (intent.profileName ?? "default") ||
          !BusFollower.isTelegramFollowerSessionHandoffFresh(prior) || !matchesPrior(source) ||
          (witness && !BusFollower.matchesTelegramFollowerSessionHandoff(prior, witness)))) {
        discardPrior(source);
        deps.intent.finish(intent.id);
        return () => undefined;
      }
      // Only a default-profile Telegram successor uses scheduled restore. Named
      // profiles must be selected before any election or registration work.
      if (witness && !intent.profileName) {
        deps.intent.finish(intent.id);
        return undefined;
      }
      const generation = deps.getGeneration();
      const isCurrent = () =>
        deps.intent.isActive(intent.id) &&
        generation === deps.getGeneration() &&
        deps.isCurrent(ctx);
      const reportFailure = (error: unknown) => {
        deps.recordError(error);
        if (isCurrent())
          ctx.ui.notify(formatTelegramConnectionFailure(error), "warning");
      };
      return () => {
        try {
          if (isCurrent() && deps.activateProfile(intent.profileName) && isCurrent()) {
            const profile = deps.getProfileName();
            const isSelected = () => isCurrent() && deps.getProfileName() === profile;
            let handoffOwner: TelegramLockEntry | undefined;
            const successor = source && getExtensionContextSessionId(ctx);
            const matchesSource = () => source && successor && successor !== source.sourceSessionId &&
              source.profileName === (profile ?? "default") &&
              getExtensionContextSessionId(ctx) === successor && matchesPrior(source) &&
              BusFollower.isTelegramFollowerSessionHandoffFresh(prior);
            if (source) {
              const leader = matchesSource() ? deps.getLeaderState?.() : undefined;
              const owner = leader?.kind === "active-elsewhere" || (leader?.kind === "active-here" &&
                leader.lock.instanceId === source.sourceInstanceId && leader.lock.pid === prior?.pid);
              if (!owner) {
                discardPrior(source);
                deps.intent.finish(intent.id);
                return undefined;
              }
              handoffOwner = leader.lock;
            }
            return async onConnected => {
              try {
                if (!isSelected()) return;
                if (source && !matchesSource()) { discardPrior(source); return; }
                const result = await deps.start(ctx, () => {
                  if (!isSelected()) throw new Error("Telegram carried reconnect was superseded.");
                }, handoffOwner);
                if (!isSelected()) return;
                if (!result.ok)
                  reportFailure(new Error(result.message ?? "Telegram carried reconnect failed."));
                else onConnected();
              } catch (error) {
                reportFailure(error);
              } finally {
                deps.intent.finish(intent.id);
              }
            };
          }
          if (isCurrent())
            ctx.ui.notify("Telegram profile unavailable. Run /telegram-setup.", "warning");
        } catch (error) {
          reportFailure(error);
        }
        deps.intent.finish(intent.id);
        return undefined;
      };
    },
  };
}

export function createTelegramConnectionIntentRuntime(
  options: {
    store?: TelegramConnectionHandoffStore;
    now?: () => number;
    pid?: number;
  } = {},
) {
  const store = options.store ?? processHandoffStore();
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  let active: TelegramConnectionIntent | undefined;
  return {
    begin(cwd: string, profileName?: string): string {
      store.pending = undefined;
      active = { id: randomUUID(), cwd, profileName };
      return active.id;
    },
    isActive(id: string): boolean {
      return active?.id === id;
    },
    finish(id: string): void {
      if (active?.id === id) active = undefined;
    },
    cancel(): void {
      active = undefined;
      store.pending = undefined;
    },
    suspend(input: {
      reason: string;
      cwd: string;
      targetSessionFile?: string;
      connected: boolean;
      source?: LocalNewSource;
      profileName?: string;
    }): void {
      const intent =
        active ??
        (input.connected
          ? { id: randomUUID(), cwd: input.cwd, profileName: input.profileName }
          : undefined);
      active = undefined;
      const carriesNamedProfile =
        carriesTelegramNamedConnectionHandoff(input.reason) &&
        intent?.profileName !== undefined;
      const localNewSource = input.reason === "new" && input.connected ? input.source : undefined;
      store.pending =
        (input.reason === "resume" || carriesNamedProfile || localNewSource) &&
        input.targetSessionFile &&
        intent?.cwd === input.cwd
          ? {
              ...intent,
              ...(localNewSource ? { localNewSource } : {}),
              pid,
              targetSessionFile: input.targetSessionFile,
              expiresAtMs: now() + 30_000,
            }
          : undefined;
    },
    resume(input: {
      onRefusedNew?: (source: LocalNewSource) => void;
      reason: string;
      cwd: string;
      sessionFile?: string;
    }): TelegramConnectionIntent | undefined {
      const handoff = store.pending;
      store.pending = undefined;
      if (
        !handoff ||
        handoff.pid !== pid ||
        now() >= handoff.expiresAtMs ||
        !carriesTelegramConnectionHandoff(input.reason) ||
        (handoff.localNewSource && input.reason !== "new") ||
        input.cwd !== handoff.cwd ||
        input.sessionFile !== handoff.targetSessionFile
      ) {
        if (handoff?.localNewSource && input.reason === "new") input.onRefusedNew?.(handoff.localNewSource);
        return undefined;
      }
      active = {
        id: randomUUID(),
        cwd: handoff.cwd,
        profileName: handoff.profileName,
      };
      return { ...active, ...(handoff.localNewSource && { localNewSource: handoff.localNewSource }) };
    },
  };
}

export interface TelegramSessionContextStore<TContext> {
  get: () => TContext | undefined;
  getGeneration: () => number;
  isCurrent: (ctx: TContext, generation?: number) => boolean;
  set: (ctx: TContext) => number;
  clear: (ctx?: TContext) => boolean;
}

export function createTelegramSessionContextStore<TContext>(
  options: {
    getIdentity?: (ctx: TContext) => unknown;
  } = {},
): TelegramSessionContextStore<TContext> {
  let currentContext: TContext | undefined;
  let currentIdentity: unknown;
  let generation = 0;
  const objectIdentityGenerations = new WeakMap<object, number>();
  const primitiveIdentityGenerations = new Map<unknown, number>();
  const resolveIdentity = (ctx: TContext): unknown =>
    options.getIdentity?.(ctx) ?? ctx;
  const getIdentityGeneration = (identity: unknown): number | undefined =>
    (typeof identity === "object" && identity !== null) ||
    typeof identity === "function"
      ? objectIdentityGenerations.get(identity as object)
      : primitiveIdentityGenerations.get(identity);
  const setIdentityGeneration = (identity: unknown, value: number): void => {
    if (
      (typeof identity === "object" && identity !== null) ||
      typeof identity === "function"
    ) {
      objectIdentityGenerations.set(identity as object, value);
    } else {
      primitiveIdentityGenerations.set(identity, value);
    }
  };
  return {
    get: () => currentContext,
    getGeneration: () => generation,
    isCurrent: (ctx, expectedGeneration) => {
      if (currentContext === undefined) return false;
      const identity = resolveIdentity(ctx);
      return (
        identity === currentIdentity &&
        getIdentityGeneration(identity) === generation &&
        (expectedGeneration === undefined || generation === expectedGeneration)
      );
    },
    set: (ctx) => {
      currentContext = ctx;
      currentIdentity = resolveIdentity(ctx);
      generation += 1;
      setIdentityGeneration(currentIdentity, generation);
      return generation;
    },
    clear: (ctx) => {
      if (ctx !== undefined) {
        const identity = resolveIdentity(ctx);
        if (
          identity !== currentIdentity ||
          getIdentityGeneration(identity) !== generation
        ) {
          return false;
        }
      }
      if (currentContext === undefined) return false;
      currentContext = undefined;
      currentIdentity = undefined;
      generation += 1;
      return true;
    },
  };
}

/** Artifact disclosure stays bound to the captured session generation and ID, even with reused managers. */
export function createTelegramArtifactSessionCapture<TContext>(deps: {
  context: Pick<TelegramSessionContextStore<TContext>, "get" | "getGeneration" | "isCurrent">;
  getSessionId(ctx: TContext | undefined): string | undefined;
}): () => (() => boolean) | undefined {
  return () => {
    const ctx = deps.context.get(), generation = deps.context.getGeneration(), sessionId = deps.getSessionId(ctx);
    if (ctx === undefined || !sessionId) return undefined;
    let lost = false;
    return () => {
      try { lost ||= !deps.context.isCurrent(ctx, generation) || deps.getSessionId(deps.context.get()) !== sessionId; }
      catch { lost = true; }
      return !lost;
    };
  };
}

/** Capture drain hints at work admission; late completion never borrows a replacement session or transport. */
export function createTelegramSessionDrainObserver<TContext, TAuthority>(deps: {
  context: Pick<TelegramSessionContextStore<TContext>, "get" | "getGeneration" | "isCurrent">;
  captureAuthority: () => TAuthority | undefined;
  isAuthorityActive: (authority: TAuthority) => boolean;
  onDrained: (ctx: TContext) => void;
}): () => (() => void) | undefined {
  return () => {
    try {
      const ctx = deps.context.get(), generation = deps.context.getGeneration(), authority = deps.captureAuthority();
      if (ctx === undefined || authority === undefined) return undefined;
      return () => {
        queueMicrotask(() => {
          try {
            if (!deps.context.isCurrent(ctx, generation) || !deps.isAuthorityActive(authority)) return;
            const emitted: unknown = deps.onDrained(ctx);
            if (emitted) void Promise.resolve(emitted).catch(() => undefined);
          } catch { /* A drain hint is observational, not execution authority. */ }
        });
      };
    } catch { return undefined; }
  };
}

export function createTelegramSessionGenerationFence(
  store: TelegramSessionContextStore<ExtensionContext>,
  services: TelegramSessionLifecycleHooks,
  prepareStorage?: () => Promise<void>,
  handoff?: Pick<TelegramBridgeSessionServiceRuntime["inboundWorker"], "beginHandoffSession" | "sealHandoffSession">,
): TelegramSessionLifecycleHooks {
  let preparing: number | undefined;
  const fence = (hooks: TelegramSessionLifecycleHooks): TelegramSessionLifecycleHooks => ({
    async onSessionStart(event, ctx) {
      const generation = store.set(ctx);
      handoff?.beginHandoffSession?.(generation);
      if (!store.isCurrent(ctx, generation)) return;
      if (prepareStorage) {
        preparing = generation;
        try {
          await prepareStorage();
        } catch (error) {
          if (!store.isCurrent(ctx, generation)) return;
          store.clear(ctx);
          throw error;
        } finally {
          if (preparing === generation) preparing = undefined;
        }
        if (!store.isCurrent(ctx, generation)) return;
      }
      await hooks.onSessionStart(event, ctx);
    },
    async onSessionShutdown(event, ctx) {
      const generation = store.getGeneration();
      if (!store.isCurrent(ctx, generation)) return;
      // An interrupted preparation has not started any storage-backed services.
      if (preparing !== generation) {
        // The Pi surface can await diagnostics and button publication before service teardown.
        handoff?.sealHandoffSession?.(generation);
        if (!store.isCurrent(ctx, generation)) return;
        await hooks.onSessionShutdown(event, ctx);
      }
      if (store.isCurrent(ctx, generation)) store.clear(ctx);
    },
  });
  // Storage-backed bindings must start and stop inside the same generation as the services.
  return prepareStorage || handoff?.sealHandoffSession
    ? { ...fence(services), bindSessionSurface: wrap => fence(wrap(services)) }
    : fence(services);
}

export interface TelegramBridgeSessionServiceRuntime {
  prepareStorage?: () => Promise<void>;
  connection?: TelegramConnectionLifecycle;
  onReload?: (ctx: ExtensionContext) => void;
  settleSessionReplacement?: (ctx: ExtensionContext) => void;
  resumeGroupedInput(ctx: ExtensionContext): void;
  suspendGroupedInput(): void;
  delivery: {
    onSessionStart(): Promise<void>;
    onSessionShutdown(): Promise<void>;
  };
  polling: {
    onSessionStart(
      event: SessionStartEvent,
      ctx: ExtensionContext,
    ): Promise<void>;
  };
  inboundWorker: {
    beginHandoffSession?(generation: number): void;
    sealHandoffSession?(generation: number): void;
    onSessionShutdown(generation: number): Promise<void>;
  };
  capabilityMonitor: { start(ctx: ExtensionContext): void; stop(): void };
  queueWatchdog: { start(ctx: ExtensionContext): void; stop(): void };
  guestPlaceholder?: { stopAll(): void };
  prepareThreadPreservationOnQuit?: (
    isSessionCurrent: () => boolean,
  ) => (() => Promise<void>) | undefined;
}

export interface TelegramBridgeSessionLifecycleAssemblyDeps<
  TQueueItem,
  TModel = unknown,
> {
  contextStore: TelegramSessionContextStore<ExtensionContext>;
  queue: Omit<
    Queue.TelegramSessionLifecycleRuntimeDeps<
      ExtensionContext,
      TQueueItem,
      TModel
    >,
    "isSessionActive" | "stopPolling" | "clearPendingMediaGroups"
  >;
  follower: Omit<
    BusFollower.TelegramBusFollowerSessionRefreshHookDeps<ExtensionContext>,
    "isSessionActive"
  > &
    BusFollower.TelegramBusFollowerSessionReplacementSuspenderDeps;
  services: TelegramBridgeSessionServiceRuntime;
}

export interface TelegramBridgeSessionLifecyclePorts<
  TQueueItem,
  TModel = unknown,
> {
  contextStore: TelegramSessionContextStore<ExtensionContext>;
  queue: Omit<
    Queue.TelegramSessionLifecycleRuntimeDeps<
      ExtensionContext,
      TQueueItem,
      TModel
    >,
    "isSessionActive" | "stopPolling" | "clearPendingMediaGroups"
  >;
  follower: Omit<
    BusFollower.TelegramBusFollowerSessionRefreshHookDeps<ExtensionContext>,
    "isSessionActive"
  > &
    BusFollower.TelegramBusFollowerSessionReplacementSuspenderDeps;
  services: {
    prepareStorage?: TelegramBridgeSessionServiceRuntime["prepareStorage"];
    mediaGroup: {
      resume(ctx: ExtensionContext): void;
      suspend(): void;
    };
    textGroup: {
      resume(ctx: ExtensionContext): void;
      suspend(): void;
    };
    delivery: TelegramBridgeSessionServiceRuntime["delivery"];
    polling: TelegramBridgeSessionServiceRuntime["polling"];
    connection?: TelegramBridgeSessionServiceRuntime["connection"];
    onReload?: TelegramBridgeSessionServiceRuntime["onReload"];
    settleSessionReplacement?: TelegramBridgeSessionServiceRuntime["settleSessionReplacement"];
    inboundWorker: TelegramBridgeSessionServiceRuntime["inboundWorker"];
    capabilityMonitor: TelegramBridgeSessionServiceRuntime["capabilityMonitor"];
    queueWatchdog: TelegramBridgeSessionServiceRuntime["queueWatchdog"];
    guestPlaceholder?: TelegramBridgeSessionServiceRuntime["guestPlaceholder"];
    prepareThreadPreservationOnQuit?: TelegramBridgeSessionServiceRuntime["prepareThreadPreservationOnQuit"];
  };
}

export function createTelegramBridgeSessionLifecycleDeps<
  TQueueItem,
  TModel = unknown,
>(
  ports: TelegramBridgeSessionLifecyclePorts<TQueueItem, TModel>,
): TelegramBridgeSessionLifecycleAssemblyDeps<TQueueItem, TModel> {
  return {
    contextStore: ports.contextStore,
    queue: ports.queue,
    follower: ports.follower,
    services: {
      prepareStorage: ports.services.prepareStorage,
      resumeGroupedInput(ctx) {
        ports.services.mediaGroup.resume(ctx);
        ports.services.textGroup.resume(ctx);
      },
      suspendGroupedInput: TextGroups.createTelegramGroupedInputClearer({
        clearMediaGroups: ports.services.mediaGroup.suspend,
        clearTextGroups: ports.services.textGroup.suspend,
      }),
      delivery: ports.services.delivery,
      polling: ports.services.polling,
      connection: ports.services.connection,
      onReload: ports.services.onReload,
      settleSessionReplacement: ports.services.settleSessionReplacement,
      inboundWorker: ports.services.inboundWorker,
      capabilityMonitor: ports.services.capabilityMonitor,
      queueWatchdog: ports.services.queueWatchdog,
      guestPlaceholder: ports.services.guestPlaceholder,
      prepareThreadPreservationOnQuit:
        ports.services.prepareThreadPreservationOnQuit,
    },
  };
}

export function createTelegramBridgeSessionLifecycleAssembly<
  TQueueItem,
  TModel = unknown,
>(
  deps: TelegramBridgeSessionLifecycleAssemblyDeps<TQueueItem, TModel>,
): TelegramSessionLifecycleHooks {
  const suspendForReplacement =
    BusFollower.createTelegramBusFollowerSessionReplacementSuspender({
      registrationState: deps.follower.registrationState,
      captureRecipient: deps.follower.captureRecipient,
      instanceId: deps.follower.instanceId,
      getActiveProfileName: deps.follower.getActiveProfileName,
      suspendPolling: deps.follower.suspendPolling,
      recordRuntimeEvent: deps.follower.recordRuntimeEvent,
    });
  // A reused context can be current for a successor; inner awaits need this invocation's generation too.
  const queueLifecycle = (ctx: ExtensionContext, generation: number, options?: {
    preserveTarget?: boolean;
    loadConfig?: typeof deps.queue.loadConfig;
  }) => Queue.createTelegramSessionLifecycleRuntime({
    ...deps.queue,
    loadConfig: options?.loadConfig ?? deps.queue.loadConfig,
    isSessionActive: () => deps.contextStore.isCurrent(ctx, generation),
    stopPolling: () => suspendForReplacement(options?.preserveTarget),
    clearPendingMediaGroups: deps.services.suspendGroupedInput,
  });
  const servicesLifecycle: TelegramSessionLifecycleHooks = {
    async onSessionStart(event, ctx) {
      const generation = deps.contextStore.getGeneration();
      const isCurrent = () => deps.contextStore.isCurrent(ctx, generation);
      if (event.reason === "reload") deps.services.onReload?.(ctx);
      const selectCarriedProfile = deps.services.connection?.prepare(event, ctx);
      let reconnect: TelegramCarriedReconnect | undefined;
      await queueLifecycle(ctx, generation, selectCarriedProfile ? {
        async loadConfig() {
          await deps.queue.loadConfig();
          if (isCurrent()) reconnect = selectCarriedProfile();
        },
      } : undefined).onSessionStart(event, ctx);
      if (!isCurrent()) return;
      deps.services.resumeGroupedInput(ctx);
      await deps.services.delivery.onSessionStart();
      if (!isCurrent()) return;
      if (selectCarriedProfile) {
        // The locked reconnect owns registration. A parallel refresh can steal its handoff.
        deps.services.queueWatchdog.start(ctx);
        if (reconnect) void reconnect(() => {
          if (!isCurrent()) return;
          deps.services.capabilityMonitor.start(ctx);
          deps.services.settleSessionReplacement?.(ctx);
        });
        return;
      }
      await deps.services.polling.onSessionStart(event, ctx);
      if (!isCurrent()) return;
      deps.services.capabilityMonitor.start(ctx);
      deps.services.queueWatchdog.start(ctx);
      await BusFollower.createTelegramBusFollowerSessionRefreshHook({
        instanceId: deps.follower.instanceId,
        registrationState: deps.follower.registrationState,
        registrationRuntime: deps.follower.registrationRuntime,
        getLeaderState: deps.follower.getLeaderState,
        getReplacement: event.reason === "new" ? deps.follower.getReplacement : undefined,
        getActiveProfileName: deps.follower.getActiveProfileName,
        isSessionActive: isCurrent,
        updateStatus: deps.follower.updateStatus,
        recordRuntimeEvent: deps.follower.recordRuntimeEvent,
      })(ctx, event.reason === "reload" ? getExtensionContextSessionId(ctx) : undefined);
      if (isCurrent()) deps.services.settleSessionReplacement?.(ctx);
    },
    async onSessionShutdown(event, ctx) {
      const generation = deps.contextStore.getGeneration();
      const isCurrent = () => deps.contextStore.isCurrent(ctx, generation);
      if (!isCurrent()) return;
      const registration = deps.follower.registrationState;
      const target = event.reason === "new" && registration.isRegistered() ? registration.getTarget() : undefined;
      const sessionId = target?.threadId && getExtensionContextSessionId(ctx);
      deps.services.connection?.onSessionShutdown(event, ctx, sessionId && target ? {
        sourceSessionId: sessionId, sourceInstanceId: deps.follower.instanceId,
        profileName: deps.follower.getActiveProfileName?.() ?? "default", target: { ...target }, slot: registration.getSlot(),
      } : undefined);
      const preserveTarget = event.reason !== "resume";
      let preserveThread: (() => Promise<void>) | undefined;
      if (event.reason === "quit") {
        try {
          preserveThread =
            deps.services.prepareThreadPreservationOnQuit?.(isCurrent);
        } catch (error) {
          deps.follower.recordRuntimeEvent("session", error, {
            phase: "preserve-thread-on-quit",
          });
        }
      }
      deps.services.guestPlaceholder?.stopAll();
      await deps.services.delivery.onSessionShutdown();
      if (!isCurrent()) return;
      deps.services.queueWatchdog.stop();
      deps.services.capabilityMonitor.stop();
      await queueLifecycle(ctx, generation, { preserveTarget }).onSessionShutdown(event, ctx);
      if (!isCurrent()) return;
      await deps.services.inboundWorker.onSessionShutdown(generation);
      if (!isCurrent()) return;
      try {
        await preserveThread?.();
      } catch (error) {
        deps.follower.recordRuntimeEvent("session", error, {
          phase: "preserve-thread-on-quit",
        });
      }
    },
  };
  return createTelegramSessionGenerationFence(
    deps.contextStore,
    servicesLifecycle,
    deps.services.prepareStorage,
    deps.services.inboundWorker,
  );
}

type TelegramLifecycleTimer = number | ReturnType<typeof setTimeout>;

function unrefTelegramLifecycleTimer(timer: TelegramLifecycleTimer): void {
  if (!timer || typeof timer !== "object") return;
  if (typeof timer.unref === "function") timer.unref();
}

export interface TelegramCompactionObserverRuntimeDeps<TContext> {
  isContextActive?: (ctx: TContext) => boolean;
  setCompactionInProgress: (inProgress: boolean) => void;
  updateStatus: (ctx: TContext) => void;
  startTypingLoop?: (ctx: TContext) => boolean | void;
  stopTypingLoop?: () => void;
  requestDeferredDispatchNextQueuedTelegramTurn: (
    dispatch: (ctx: TContext) => void,
  ) => void;
  dispatchNextQueuedTelegramTurn: (ctx: TContext) => void;
  recordRuntimeEvent?: (category: string, error: unknown) => void;
  onCompactionAbandoned?: () => void;
  timeoutMs?: number;
  setTimer?: (callback: () => void, ms: number) => TelegramLifecycleTimer;
  clearTimer?: (timer: TelegramLifecycleTimer) => void;
}

export interface TelegramCompactionObserverRuntime<TContext> {
  onSessionBeforeCompact: (
    event: SessionBeforeCompactEvent,
    ctx: TContext,
  ) => void;
  onSessionCompact: (event: SessionCompactEvent, ctx: TContext) => void;
  onSessionCompactFailed: (
    event: SessionCompactFailedEvent,
    ctx: TContext,
  ) => void;
  onSessionShutdown: () => void;
}

/** The whole compaction-observer state; only `transitionTelegramCompactionObserver` produces a new one. */
export interface TelegramCompactionObserverState {
  /** The fallback timer's observation; a timer from any other one is inert. */
  readonly observation: number | null;
  /** The typing loop is the observer's to stop; a loop the agent already ran is never stopped by compaction. */
  readonly typingOwned: boolean;
  readonly nextObservation: number;
}

export type TelegramCompactionObserverEvent =
  | { type: "beforeCompact" }
  /** The outcome of the observer's own typing start, reported back by the shell. */
  | { type: "typingStarted"; started: boolean }
  | { type: "compacted" }
  | { type: "compactFailed" }
  | { type: "timerFired"; observation: number; contextActive: boolean }
  | { type: "shutdown" };

export type TelegramCompactionObserverEffect =
  | { type: "setInProgress"; inProgress: boolean }
  | { type: "startTyping" }
  | { type: "stopTyping" }
  | { type: "updateStatus" }
  | { type: "armTimer"; observation: number }
  | { type: "cancelTimer" }
  | { type: "recordTimeout" }
  | { type: "abandoned" }
  | { type: "requestDispatch" };

export function createTelegramCompactionObserverState(): TelegramCompactionObserverState {
  return { observation: null, typingOwned: false, nextObservation: 0 };
}

/**
 * Pure compaction-observer transition. A completion or failure always releases presence; the timeout releases only its
 * own observation. Typing ownership is sticky: a repeated start while the observer's own loop runs reports `false`
 * from the shared loop, and must not hand that loop to nobody.
 */
export function transitionTelegramCompactionObserver(
  state: TelegramCompactionObserverState,
  event: TelegramCompactionObserverEvent,
): Machine.TelegramMachineStep<
  TelegramCompactionObserverState,
  TelegramCompactionObserverEffect
> {
  const cancel: TelegramCompactionObserverEffect[] =
    state.observation === null ? [] : [{ type: "cancelTimer" }];
  const release = (
    ...tail: TelegramCompactionObserverEffect[]
  ): TelegramCompactionObserverEffect[] => [
    { type: "setInProgress", inProgress: false },
    ...(state.typingOwned ? [{ type: "stopTyping" } as const] : []),
    { type: "updateStatus" },
    ...tail,
  ];
  switch (event.type) {
    case "beforeCompact": {
      const observation = state.nextObservation + 1;
      return {
        state: { ...state, observation, nextObservation: observation },
        effects: [
          { type: "setInProgress", inProgress: true },
          { type: "startTyping" },
          { type: "updateStatus" },
          ...cancel,
          { type: "armTimer", observation },
        ],
      };
    }
    case "typingStarted":
      return {
        state: { ...state, typingOwned: state.typingOwned || event.started },
        effects: [],
      };
    case "compacted":
      return {
        state: { ...state, observation: null, typingOwned: false },
        effects: [...cancel, ...release({ type: "requestDispatch" })],
      };
    case "compactFailed":
      return {
        state: { ...state, observation: null, typingOwned: false },
        effects: [
          ...cancel,
          ...release({ type: "abandoned" }, { type: "requestDispatch" }),
        ],
      };
    case "timerFired":
      if (state.observation !== event.observation)
        return { state, effects: [] };
      // A replaced context consumes its observation without releasing the replacement's presence.
      if (!event.contextActive)
        return { state: { ...state, observation: null }, effects: [] };
      return {
        state: { ...state, observation: null, typingOwned: false },
        effects: release(
          { type: "recordTimeout" },
          { type: "requestDispatch" },
        ),
      };
    case "shutdown":
      return {
        state: { ...state, observation: null, typingOwned: false },
        effects: [
          ...cancel,
          ...(state.typingOwned ? [{ type: "stopTyping" } as const] : []),
        ],
      };
  }
}

/**
 * The shell around `transitionTelegramCompactionObserver`: it fences inactive contexts, runs effects with the calling
 * context, reports the typing start back and owns the fallback timer, which keeps the context it was armed under.
 */
export function createTelegramCompactionObserverRuntime<TContext>(
  deps: TelegramCompactionObserverRuntimeDeps<TContext>,
): TelegramCompactionObserverRuntime<TContext> {
  const timeoutMs = deps.timeoutMs ?? 300_000;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  let fallbackTimer: TelegramLifecycleTimer | undefined;
  // The context of the event being dispatched; effects run synchronously inside that dispatch.
  let call: TContext | undefined;
  const machine = Machine.createTelegramMachineRunner<
    TelegramCompactionObserverState,
    TelegramCompactionObserverEvent,
    TelegramCompactionObserverEffect
  >({
    initial: createTelegramCompactionObserverState(),
    transition: transitionTelegramCompactionObserver,
    run(effect) {
      const ctx = call as TContext;
      switch (effect.type) {
        case "setInProgress":
          deps.setCompactionInProgress(effect.inProgress);
          return;
        case "startTyping": {
          const result = deps.startTypingLoop?.(ctx);
          machine.dispatch({
            type: "typingStarted",
            started: !!deps.startTypingLoop && result !== false,
          });
          return;
        }
        case "stopTyping":
          deps.stopTypingLoop?.();
          return;
        case "updateStatus":
          deps.updateStatus(ctx);
          return;
        case "armTimer": {
          const armedCtx = ctx;
          fallbackTimer = setTimer(() => {
            fallbackTimer = undefined;
            dispatchFor(armedCtx, {
              type: "timerFired",
              observation: effect.observation,
              contextActive:
                !deps.isContextActive || deps.isContextActive(armedCtx),
            });
          }, timeoutMs);
          unrefTelegramLifecycleTimer(fallbackTimer);
          return;
        }
        case "cancelTimer":
          if (fallbackTimer !== undefined) clearTimer(fallbackTimer);
          fallbackTimer = undefined;
          return;
        case "recordTimeout":
          deps.recordRuntimeEvent?.(
            "compact",
            new Error("Compaction observer timed out"),
          );
          return;
        case "abandoned":
          deps.onCompactionAbandoned?.();
          return;
        case "requestDispatch":
          // Observer expiry releases local presence, not Pi's eventual terminal result.
          deps.requestDeferredDispatchNextQueuedTelegramTurn(
            deps.dispatchNextQueuedTelegramTurn,
          );
          return;
      }
    },
  });
  const dispatchFor = (
    ctx: TContext | undefined,
    event: TelegramCompactionObserverEvent,
  ): void => {
    const previous = call;
    call = ctx;
    try {
      machine.dispatch(event);
    } finally {
      call = previous;
    }
  };
  const isActive = (ctx: TContext): boolean =>
    !deps.isContextActive || deps.isContextActive(ctx);
  return {
    onSessionBeforeCompact: (_event, ctx) => {
      if (isActive(ctx)) dispatchFor(ctx, { type: "beforeCompact" });
    },
    onSessionCompact: (_event, ctx) => {
      if (isActive(ctx)) dispatchFor(ctx, { type: "compacted" });
    },
    onSessionCompactFailed: (_event, ctx) => {
      if (isActive(ctx)) dispatchFor(ctx, { type: "compactFailed" });
    },
    onSessionShutdown: () => {
      dispatchFor(undefined, { type: "shutdown" });
    },
  };
}

export interface TelegramMessageActivityTypingDeps<TContext> {
  hasActiveTurn: () => boolean;
  isContextActive?: (ctx: TContext) => boolean;
  getSessionGeneration?: () => number;
  startTypingLoop: (ctx: TContext) => void;
  onMessageStart: TelegramLifecycleRegistrationDeps["onMessageStart"];
  onMessageUpdate: TelegramLifecycleRegistrationDeps["onMessageUpdate"];
  recordRuntimeEvent?: (
    category: string,
    error: unknown,
    details?: Record<string, unknown>,
  ) => void;
}

export function createTelegramMessageActivityTypingHooks<
  TContext extends ExtensionContext,
>(
  deps: TelegramMessageActivityTypingDeps<TContext>,
): Pick<
  TelegramLifecycleRegistrationDeps,
  "onMessageStart" | "onMessageUpdate"
> {
  const ensureTyping = (ctx: TContext): void => {
    if (deps.hasActiveTurn()) deps.startTypingLoop(ctx);
  };
  const handleMessageActivity = async <TEvent>(
    phase: "start" | "update",
    event: TEvent,
    ctx: ExtensionContext,
    inner: (event: TEvent, ctx: ExtensionContext) => Promise<void>,
  ): Promise<void> => {
    const typedCtx = ctx as TContext;
    const generation = deps.getSessionGeneration?.();
    const isCurrent = () => deps.isContextActive?.(typedCtx) !== false &&
      (!deps.getSessionGeneration || Object.is(deps.getSessionGeneration(), generation));
    if (isCurrent()) ensureTyping(typedCtx);
    try {
      await inner(event, ctx);
    } catch (error) {
      deps.recordRuntimeEvent?.("message-activity", error, { phase });
    } finally {
      if (isCurrent()) ensureTyping(typedCtx);
    }
  };
  return {
    onMessageStart: (event, ctx) =>
      handleMessageActivity("start", event, ctx, deps.onMessageStart),
    onMessageUpdate: (event, ctx) =>
      handleMessageActivity("update", event, ctx, deps.onMessageUpdate),
  };
}

export interface TelegramExtraLifecycleHooks {
  onSessionStart?: (
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
  onSessionShutdown?: (
    event: SessionShutdownEvent,
    ctx: ExtensionContext,
  ) => Promise<void>;
}

export function appendTelegramLifecycleHooks(
  base: TelegramSessionLifecycleHooks,
  extra: TelegramExtraLifecycleHooks,
  isSessionActive?: (ctx: ExtensionContext) => boolean,
): TelegramSessionLifecycleHooks {
  return {
    onSessionStart: async (event, ctx) => {
      await base.onSessionStart(event, ctx);
      if (isSessionActive?.(ctx) === false) return;
      await extra.onSessionStart?.(event, ctx);
    },
    onSessionShutdown: async (event, ctx) => {
      await base.onSessionShutdown(event, ctx);
      if (isSessionActive?.(ctx) === false) return;
      await extra.onSessionShutdown?.(event, ctx);
    },
  };
}

export function registerTelegramLifecycleHooks(
  pi: ExtensionAPI,
  deps: TelegramLifecycleRegistrationDeps,
): void {
  const isActive = (ctx: ExtensionContext): boolean =>
    deps.isSessionActive?.(ctx) !== false;
  pi.on("input", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onInput?.(event, ctx);
  });
  pi.on("session_start", async (event, ctx) => {
    await deps.onSessionStart(event, ctx);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    await deps.onSessionShutdown(event, ctx);
  });
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onSessionBeforeCompact?.(event, ctx);
  });
  pi.on("session_compact", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onSessionCompact?.(event, ctx);
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onSessionCompactFailed?.(event, ctx);
  });
  // The Pi SDK still types this result as a string; compatible runtimes may
  // preserve ordered system prompt blocks through the same public hook.
  const registerBeforeAgentStart = pi.on.bind(pi) as unknown as (
    event: "before_agent_start",
    handler: (
      event: TelegramBeforeAgentStartEvent,
      ctx: ExtensionContext,
    ) => TelegramBeforeAgentStartReturn,
  ) => void;
  registerBeforeAgentStart("before_agent_start", async (event, ctx) => {
    if (!isActive(ctx)) return;
    return deps.onBeforeAgentStart(event, ctx);
  });
  pi.on("model_select", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onModelSelect(event, ctx);
  });
  pi.on("agent_start", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onAgentStart(event, ctx);
  });
  if (deps.onTurnEnd) {
    pi.on("turn_end", (event, ctx) => {
      if (!isActive(ctx)) return;
      return deps.onTurnEnd?.(event, ctx);
    });
  }
  pi.on("tool_execution_start", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onToolExecutionStart(event, ctx);
  });
  pi.on("tool_execution_update", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onToolExecutionUpdate?.(event, ctx);
  });
  pi.on("tool_execution_end", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onToolExecutionEnd(event, ctx);
  });
  pi.on("message_start", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onMessageStart(event, ctx);
  });
  pi.on("message_update", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onMessageUpdate(event, ctx);
  });
  pi.on("message_end", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onMessageEnd?.(event, ctx);
  });
  pi.on("ui_prompt_start", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onUiPromptStart?.(event, ctx);
  });
  pi.on("ui_prompt_end", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onUiPromptEnd?.(event, ctx);
  });
  pi.on("agent_end", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onAgentEnd(event, ctx);
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (!isActive(ctx)) return;
    await deps.onAgentSettled?.(event, ctx);
  });
}
