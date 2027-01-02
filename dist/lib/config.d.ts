/**
 * Telegram bridge config and pairing helpers
 * Zones: telegram config, pairing, filesystem
 * Owns persisted bot/session pairing state, local config storage, live config controls, authorization policy, and first-user pairing side effects
 */
import type { CommandTemplateObjectConfig } from "./command-templates.ts";
import type { TelegramInboundHandlerConfig } from "./inbound.ts";
import { type TelegramTarget } from "./target.ts";
export { TELEGRAM_DEFAULT_PROFILE_NAME } from "./paths.ts";
/** Parsed stored bot-token form: a literal secret or one environment-variable reference. */
export type TelegramBotTokenReference = {
    kind: "literal";
    token: string;
} | {
    kind: "environment";
    variable: string;
} | {
    kind: "malformed";
};
/** Resolve a persisted token at a validation/activation boundary. */
export declare function resolveTelegramBotToken(value: string | undefined, env?: NodeJS.ProcessEnv): string | undefined;
/** Redacted diagnostic for an unresolved or malformed token reference. */
export declare function getTelegramBotTokenDiagnostic(value: string | undefined, env?: NodeJS.ProcessEnv): string | undefined;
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
export type TelegramThreadDisplayMode = "letters" | "names" | "directories" | "directory-snake" | "directory-title";
export declare function resolveTelegramThreadDisplayMode(config: Pick<TelegramConfig, "threads">): TelegramThreadDisplayMode;
export declare function setTelegramThreadDisplayMode(store: TelegramConfigStore, mode: TelegramThreadDisplayMode, isCurrent: () => boolean): Promise<void>;
export type TelegramAssistantRenderingMode = "rich" | "html";
export type TelegramActivityVerbosity = "quiet" | "thinking" | "tools" | "verbose";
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
export declare function telegramAccessRevision(entry: TelegramAccessAllowUser | TelegramAccessDenyUser | TelegramAccessGroupConfig): number;
export type TelegramAccessGroupMembersPolicy = "allowlist" | "all-except-denied";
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
export type TelegramOutboundTargetAuthorizationReason = "owner-dm" | "registered-thread" | "opt-in-group" | "configured-chat" | "channel-allowed";
export type TelegramOutboundTargetAuthorization = {
    allowed: true;
    reason: TelegramOutboundTargetAuthorizationReason;
} | {
    allowed: false;
    reason: "not-authorized";
};
/** Tool-facing verdict: a refusal always carries the actionable message to surface. */
export type TelegramOutboundTargetAuthorizationVerdict = {
    allowed: true;
} | {
    allowed: false;
    message: string;
};
export type TelegramAccessSurface = "private" | "guest" | "group";
export type TelegramSenderRole = "owner" | "allowed";
export type TelegramAccessDecision = {
    kind: "allow";
    role: TelegramSenderRole;
} | {
    kind: "pair";
} | {
    kind: "deny";
    silent: boolean;
    reason: "unpaired" | "denied-user" | "guest-disabled" | "group-not-enabled" | "not-allowlisted" | "private-owner-only";
};
export type TelegramAccessMutationResult<TValue = undefined> = {
    ok: true;
    changed: boolean;
    access: TelegramProfileAccessConfig;
    value?: TValue;
    groupAutoEnabled?: boolean;
    autoDisabledGroupIds?: number[];
} | {
    ok: false;
    reason: "unpaired" | "is-owner" | "invalid-id" | "switch-required" | "user-blocked" | "stale" | "not-found";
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
export declare function isValidTelegramProfileName(name: string): boolean;
/** Only an exact profile/chat/topic allowlist entry can opt in; a chat-only entry is not a topic wildcard. */
export declare function isTelegramGroupDeliveryAllowed(config: TelegramConfig, policy: "group-message" | "group-reply", profile: string, target: {
    chatId: number;
    threadId?: number;
}): boolean;
export declare const TELEGRAM_GROUP_HISTORY_TOOL_NAME = "telegram_group_history";
/** Invalid IDs, grant scopes and flags never create access. */
export declare function normalizeTelegramProfileAccessConfig(raw: unknown): TelegramProfileAccessConfig | undefined;
export declare function telegramAccessContext(access: TelegramProfileAccessConfig, surface: "guest" | "group"): string | undefined;
export declare function telegramGroupPolicyStamp(access: TelegramProfileAccessConfig, chatId: number): string;
/**
 * Reconciles all opt-in group chat IDs known to one profile across `profiles.<name>.access.groups`
 * and companion delivery destinations (`groupReplies` / `groupMessages`) without conflating their grants.
 */
export declare function listTelegramOptInGroupIds(config: TelegramConfig, profileName?: string): number[];
/**
 * Normalizes `profiles.<name>.delivery`. Invalid entries are dropped fail-closed;
 * an empty result means "no extra authorization".
 */
export declare function normalizeTelegramProfileDeliveryConfig(value: unknown): TelegramProfileDeliveryConfig | undefined;
/** Accepts an exact `@username` or a negative numeric channel ID; everything else is invalid. */
export declare function normalizeTelegramChannelTarget(value: unknown): number | string | undefined;
/**
 * Authorizes model-supplied outbound delivery targets against durable local authority
 * instead of trusting a bare chat ID. Fail-closed: anything not provably owned by this
 * profile is refused, so a prompt injection cannot pick an arbitrary destination.
 */
export declare function createTelegramOutboundTargetAuthorizer(deps: {
    getConfig: () => TelegramConfig;
    getProfileName: () => string | undefined;
    getAssignedTarget?: () => TelegramTarget | undefined;
    /** Active registered Thread targets for this profile; a passive list, not a new authority. */
    listRegisteredTargets?: () => readonly TelegramTarget[];
}): {
    authorizeChat: (chatId: number, threadId?: number) => TelegramOutboundTargetAuthorization;
    authorizeChannel: (channel: number | string) => TelegramOutboundTargetAuthorization;
    /** Tool-port form: same decision plus the exact operator-facing refusal text. */
    authorizeChatTarget: (chatId: number, threadId?: number) => TelegramOutboundTargetAuthorizationVerdict;
    authorizeChannelTarget: (channel: number | string) => TelegramOutboundTargetAuthorizationVerdict;
    describeAuthorizedTargets: () => string;
};
/**
 * Evaluates sender access across private DM, Guest Mode, and group chats.
 * Fail-closed: `denyUsers` always overrides allow rules; allowlisted users never gain private DM access;
 * group denials are silent to avoid spamming unauthorized chatter.
 */
export declare function evaluateTelegramSenderAccess(input: {
    surface: TelegramAccessSurface;
    userId: number;
    chatId?: number;
    allowedUserId?: number;
    access?: TelegramProfileAccessConfig;
}): TelegramAccessDecision;
/** List defined profile names. */
export declare function getTelegramProfileNames(config: TelegramConfig): string[];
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
    persistAllowedUserId: (userId: number, assertExecutionCurrent?: () => void, commitIfOwned?: (commit: () => void) => boolean) => Promise<boolean>;
    /** Worker publication under the exact election. The synchronous source scope encloses the grant. */
    publishPairing: (profileName: string, tokenSha256: string, userId: number, withSource: (publish: () => void) => void, assertPublication: () => void) => boolean;
    /** Trusted synchronous publication only; caller acquires Workspace admission before this config transaction. */
    withPairingAdmission: <T>(profileName: string, tokenSha256: string, publish: (preApprovalExcluded: boolean, owner: number | undefined, access?: TelegramProfileAccessConfig) => T, mode?: "try") => T;
    /** Adopt the elected Worker's persisted grant after rechecking the captured host attempt. */
    observePairedOwner: (profileName: string, tokenSha256: string, assertCurrent: () => void) => number | undefined;
    /** Observe an existing exact owner and refresh an unpaired cache; never create an owner. Callback must be synchronous. */
    withPairedUserAdmission: <T>(profileName: string, tokenSha256: string, userId: number, publish: () => T, assertExecutionCurrent?: () => void) => {
        admitted: false;
    } | {
        admitted: true;
        value: T;
    };
    /** Strict read-only current channel grant under the shared config transaction; never loads or repairs. */
    authorizeCurrentGroupDelivery(profileName: string, tokenSha256: string, operator: number, kind: "group-reply" | "group-message", target: {
        chatId: number;
        threadId?: number;
    }): boolean;
    authorizeCurrentChannelDelivery: (input: {
        profileName: string;
        tokenSha256: string;
        operatorUserId: number;
        requestedChannel: number | string;
        /** Journal-confirmed numeric destination, accepted only for already-published mutations. */
        confirmedChannelId?: number;
    }) => boolean;
    /** Atomically mutate `profiles.<active>.access` inside the shared config file transaction. */
    mutateProfileAccess: <T>(mutate: (current: TelegramProfileAccessConfig, profile: TelegramBotProfile) => {
        next: TelegramProfileAccessConfig | undefined;
        result: T;
    }, options?: {
        assertCurrent?: () => void;
    }) => Promise<T>;
    load: () => Promise<void>;
    didLastLoadRecoverInvalidConfig: () => boolean;
    persist: (config?: TelegramConfig, options?: {
        isCurrent?: () => boolean;
    }) => Promise<void>;
}
export declare function createTelegramConfigBotIdGetter(store: Pick<TelegramConfigStore, "get">): () => number | undefined;
export declare function createTelegramActiveProfileKeyGetter(store: Pick<TelegramConfigStore, "getActiveProfileName">): () => string;
export interface TelegramConfigStoreOptions {
    onAccessChanged?: (profile: string | undefined, access?: TelegramProfileAccessConfig) => void;
    initialConfig?: TelegramConfig;
    agentDir?: string;
    configPath?: string;
    /** Environment used to resolve `$NAME` token references; defaults to process.env. */
    env?: NodeJS.ProcessEnv;
    recordRuntimeEvent?: (category: string, error: unknown, details?: Record<string, unknown>) => void;
}
export interface TelegramInvalidConfigRecovery {
    configPath: string;
    recoveryPath: string;
    error: unknown;
}
type TelegramMutableConfigStore = Pick<TelegramConfigStore, "get" | "set" | "persist"> & {
    load?: () => Promise<void>;
    didLastLoadRecoverInvalidConfig?: () => boolean;
    withPairingAdmission?: TelegramConfigStore["withPairingAdmission"];
    getActiveProfileName?: TelegramConfigStore["getActiveProfileName"];
    getBotToken?: TelegramConfigStore["getBotToken"];
    mutateProfileAccess?: TelegramConfigStore["mutateProfileAccess"];
};
export declare function readTelegramConfig(configPath: string, options?: {
    onInvalidConfig?: (recovery: TelegramInvalidConfigRecovery) => void;
}): Promise<TelegramConfig>;
export declare function getTelegramProfileFields(config: TelegramConfig): TelegramBotProfile | undefined;
export declare function normalizeTelegramDefaultProfileConfig(config: TelegramConfig): {
    config: TelegramConfig;
    changed: boolean;
};
export declare function createTelegramConfigStore(options?: TelegramConfigStoreOptions): TelegramConfigStore;
export declare function createTelegramVoiceReplyModeGetter(configStore: Pick<TelegramConfigStore, "get">): () => "manual" | "mirror" | "always";
export declare function createTelegramVoiceReplyModeConfiguredChecker(configStore: Pick<TelegramConfigStore, "get">): () => boolean;
export declare function createTelegramVoiceReplyModeSetter(configStore: TelegramMutableConfigStore): (replyMode: "manual" | "hidden" | "mirror" | "always" | undefined) => Promise<void>;
export declare function resolveTelegramTimeConfig(raw: TelegramTimeConfig | undefined, timeInjection?: TelegramTimeMode | undefined): ResolvedTelegramTimeConfig;
export declare function createTelegramTimeConfigGetter(configStore: Pick<TelegramConfigStore, "get">): () => ResolvedTelegramTimeConfig;
export declare function createTelegramTimeInjectionModeGetter(configStore: Pick<TelegramConfigStore, "get">): () => TelegramTimeMode;
export declare function createTelegramTimeInjectionModeSetter(configStore: TelegramMutableConfigStore): (injectionMode: TelegramTimeMode) => Promise<void>;
export interface TelegramProactivePushTarget {
    chatId: number;
    threadId?: number;
}
export declare function createTelegramProactivePushChatIdGetter(getTarget: () => TelegramProactivePushTarget | undefined): () => number | undefined;
export declare function createTelegramProactivePushTargetGetter(deps: {
    getActiveTurnTarget: () => TelegramProactivePushTarget | undefined;
    getAssignedTarget: () => TelegramProactivePushTarget | undefined;
    getAllowedUserId: () => number | undefined;
}): () => TelegramProactivePushTarget | undefined;
declare function createTelegramProfileAccessControls(configStore: TelegramMutableConfigStore): {
    getProfileAccess: (fresh?: boolean) => TelegramProfileAccessConfig;
    allowAccessUser: (input: {
        userId: number;
        label?: string;
        scope?: TelegramAccessUserScope;
        expectedRevision?: number | {
            absentAt: number;
        };
        autoEnableGroup?: {
            chatId: number;
            label?: string;
        };
    }, assertCurrent?: () => void, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>>;
    revokeAccessUser: (userId: number, assertCurrent?: () => void, expectedRevision?: number, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>>;
    blockAccessUser: (input: {
        userId: number;
        label?: string;
        expectedRevision?: number | {
            absentAt: number;
        };
    }, assertCurrent?: () => void, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>>;
    unblockAccessUser: (userId: number, assertCurrent?: () => void, expectedRevision?: number, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>>;
    setAccessGuestEnabled: (input: {
        enabled: boolean;
        expectedRevision: number;
    }, assertCurrent?: () => void) => Promise<TelegramAccessMutationResult>;
    setAccessGroupEnabled: (input: {
        chatId: number;
        enabled: boolean;
        label?: string;
        members?: TelegramAccessGroupMembersPolicy;
        expectedRevision?: number | null;
        expectedPolicy?: string;
        confirmSwitch?: boolean;
    }, assertCurrent?: () => void) => Promise<TelegramAccessMutationResult<TelegramAccessGroupConfig>>;
};
export type TelegramProfileAccessControls = ReturnType<typeof createTelegramProfileAccessControls>;
export declare function createTelegramConfigControls(configStore: TelegramMutableConfigStore): {
    getProfileAccess: (fresh?: boolean) => TelegramProfileAccessConfig;
    allowAccessUser: (input: {
        userId: number;
        label?: string;
        scope?: TelegramAccessUserScope;
        expectedRevision?: number | {
            absentAt: number;
        };
        autoEnableGroup?: {
            chatId: number;
            label?: string;
        };
    }, assertCurrent?: () => void, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>>;
    revokeAccessUser: (userId: number, assertCurrent?: () => void, expectedRevision?: number, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessAllowUser>>;
    blockAccessUser: (input: {
        userId: number;
        label?: string;
        expectedRevision?: number | {
            absentAt: number;
        };
    }, assertCurrent?: () => void, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>>;
    unblockAccessUser: (userId: number, assertCurrent?: () => void, expectedRevision?: number, context?: string) => Promise<TelegramAccessMutationResult<TelegramAccessDenyUser>>;
    setAccessGuestEnabled: (input: {
        enabled: boolean;
        expectedRevision: number;
    }, assertCurrent?: () => void) => Promise<TelegramAccessMutationResult>;
    setAccessGroupEnabled: (input: {
        chatId: number;
        enabled: boolean;
        label?: string;
        members?: TelegramAccessGroupMembersPolicy;
        expectedRevision?: number | null;
        expectedPolicy?: string;
        confirmSwitch?: boolean;
    }, assertCurrent?: () => void) => Promise<TelegramAccessMutationResult<TelegramAccessGroupConfig>>;
    areDraftPreviewsEnabled: () => boolean;
    setDraftPreviewsEnabled: (enabled: boolean) => Promise<void>;
    getAssistantRenderingMode: () => TelegramAssistantRenderingMode;
    setAssistantRenderingMode: (mode: TelegramAssistantRenderingMode) => Promise<void>;
    getActivityVerbosity: () => TelegramActivityVerbosity;
    refreshActivityVerbosity: () => Promise<void>;
    setActivityVerbosity: (verbosity: TelegramActivityVerbosity) => Promise<void>;
    getVoiceReplyMode: () => "manual" | "mirror" | "always";
    isVoiceReplyModeConfigured: () => boolean;
    setVoiceReplyMode: (replyMode: "manual" | "hidden" | "mirror" | "always" | undefined) => Promise<void>;
    getTimeInjectionMode: () => TelegramTimeMode;
    setTimeInjectionMode: (injectionMode: TelegramTimeMode) => Promise<void>;
    isAutomaticThreadCleanupEnabled: () => boolean;
    resolveAutomaticThreadCleanupEnabled: () => Promise<boolean>;
    setAutomaticThreadCleanupEnabled: (enabled: boolean) => Promise<void>;
};
export type TelegramAuthorizationState = {
    kind: "pair";
    userId: number;
} | {
    kind: "allow";
} | {
    kind: "deny";
};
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
    pairIfNeeded: (userId: number, ctx: TContext, assertExecutionCurrent?: () => void) => Promise<boolean>;
}
export declare function getTelegramAuthorizationState(userId: number, allowedUserId?: number): TelegramAuthorizationState;
export declare function pairTelegramUserIfNeeded<TContext>(userId: number, deps: TelegramUserPairingDeps<TContext>): Promise<boolean>;
export declare function createTelegramUserPairingRuntime<TContext>(deps: TelegramUserPairingRuntimeDeps<TContext>): TelegramUserPairingRuntime<TContext>;
