/**
 * Workspace slot allocation policy
 * Zones: telegram, workspace identity
 * Owns bounded profile-wide letter selection and inactivity ordering.
 * Excludes liveness discovery, persistence, routing, and Telegram deletion;
 * a selection is a proposal, never authority to retire a binding.
 */
export declare const TELEGRAM_WORKSPACE_SLOTS = "abcdefghijklmnopqrstuvwxyz";
export declare class TelegramWorkspaceSlotUnavailableError extends Error {
    constructor();
}
export interface TelegramWorkspaceSlotOccupancy {
    bindingKey: string;
    slot: string;
    inactiveSinceMs?: number;
    protection: "eligible" | "protected" | "unknown";
}
export type TelegramWorkspaceSlotAllocation = {
    kind: "free";
    slot: string;
} | {
    kind: "reclaim";
    candidate: TelegramWorkspaceSlotOccupancy;
} | {
    kind: "blocked";
    reason: "invalid-state" | "protected-capacity";
};
/** Exact target identity used only for categorical leader exclusion and victim handoff. */
export interface TelegramWorkspaceSlotTargetIdentity {
    chatId: number;
    threadId?: number;
}
/** Any exact match categorically excludes the current leader from victim selection. */
export interface TelegramWorkspaceSlotLeaderIdentity {
    bindingKey?: string;
    target?: TelegramWorkspaceSlotTargetIdentity;
}
export interface TelegramWorkspaceDetachedSlotCandidate extends TelegramWorkspaceSlotOccupancy {
    kind: "detached";
    target: TelegramWorkspaceSlotTargetIdentity;
}
/**
 * Connected follower candidate ranked on leader-observed slot-use evidence.
 * `inactiveSinceMs` is the leader-recorded epoch ms when that use last occurred;
 * caller protection independently represents busy, queued or unknown custody.
 */
export interface TelegramWorkspaceLiveFollowerSlotCandidate extends TelegramWorkspaceSlotOccupancy {
    kind: "live-follower";
    target: TelegramWorkspaceSlotTargetIdentity;
}
export type TelegramWorkspaceMixedSlotCandidate = TelegramWorkspaceDetachedSlotCandidate | TelegramWorkspaceLiveFollowerSlotCandidate;
export type TelegramWorkspaceMixedSlotSelection = {
    kind: "free";
    slot: string;
} | {
    kind: "detached";
    bindingKey: string;
    slot: string;
    target: TelegramWorkspaceSlotTargetIdentity;
    inactiveSinceMs: number;
} | {
    kind: "live-follower";
    bindingKey: string;
    slot: string;
    target: TelegramWorkspaceSlotTargetIdentity;
    inactiveSinceMs: number;
} | {
    kind: "blocked";
    reason: "invalid-state" | "protected-capacity";
};
/**
 * Total order for eligible victim candidates: longest confirmed inactivity
 * first, then a deterministic nonalphabetical tie-break from the stable
 * binding key. Slot letters and input order never influence the ranking.
 * Callers must still exclude protected, unknown, reserved and unproven entries.
 */
export declare function compareTelegramWorkspaceEligibleVictims(left: Pick<TelegramWorkspaceSlotOccupancy, "bindingKey" | "inactiveSinceMs">, right: Pick<TelegramWorkspaceSlotOccupancy, "bindingKey" | "inactiveSinceMs">): number;
/** Caller must recheck exact ownership and protected work before retirement. */
export declare function planTelegramWorkspaceSlotAllocation(input: {
    bindings: readonly TelegramWorkspaceSlotOccupancy[];
    reservedSlots: readonly string[];
    nowMs: number;
}): TelegramWorkspaceSlotAllocation;
/**
 * Pure mixed-class victim selection. Preserves normal first-free-letter allocation,
 * and at full capacity ranks detached and connected candidates by the same
 * leader-observed epoch timestamp using the shared comparator. Leader identity,
 * reserved slots, protected/unknown custody, and missing, malformed or future
 * timestamps are excluded without any live query or status dependency.
 * Candidates must name every bound letter, including leader/protected/unknown entries,
 * because their occupancy still determines whether a free letter exists.
 */
export declare function selectTelegramWorkspaceMixedSlot(input: {
    candidates: readonly TelegramWorkspaceMixedSlotCandidate[];
    reservedSlots: readonly string[];
    leader: TelegramWorkspaceSlotLeaderIdentity;
    nowMs: number;
}): TelegramWorkspaceMixedSlotSelection;
