/**
 * Workspace slot allocation policy
 * Zones: telegram, workspace identity
 * Owns bounded profile-wide letter selection and inactivity ordering.
 * Excludes liveness discovery, persistence, routing, and Telegram deletion;
 * a selection is a proposal, never authority to retire a binding.
 */
/** A single inactivity window for registry expiry and pressure eligibility. */
export declare const TELEGRAM_WORKSPACE_INACTIVITY_MS = 24000;
export declare const TELEGRAM_WORKSPACE_SLOTS = "abcdefghijklmnopqrstuvwxyz";
export declare class TelegramWorkspaceSlotUnavailableError extends Error {
    constructor();
}
export interface TelegramWorkspaceSlotOccupancy {
    bindingKey: string;
    slot: string;
    inactiveSinceMs?: number;
    /** Recent activity temporarily excludes a slot from pressure rotation. */
    pressureDeferred?: boolean;
    protection: "eligible" | "protected" | "unknown";
}
type TelegramWorkspaceSlotBlockReason = "invalid-state" | "protected-capacity" | "recent-activity";
export type TelegramWorkspaceSlotAllocation = {
    kind: "free";
    slot: string;
} | {
    kind: "reclaim";
    candidate: TelegramWorkspaceSlotOccupancy;
} | {
    kind: "blocked";
    reason: TelegramWorkspaceSlotBlockReason;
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
/** A pruned registration still needs its exact writer revoked before retirement. */
export type TelegramWorkspaceMixedSlotCandidate = TelegramWorkspaceDetachedSlotCandidate | (Omit<TelegramWorkspaceDetachedSlotCandidate, "kind"> & {
    kind: "pruned-follower";
});
export type TelegramWorkspaceMixedSlotSelection = Exclude<TelegramWorkspaceSlotAllocation, {
    kind: "reclaim";
}> | (Pick<TelegramWorkspaceMixedSlotCandidate, "kind" | "bindingKey" | "slot" | "target"> & {
    inactiveSinceMs: number;
});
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
/** Keep the leader in occupancy, but never let it win the shared allocation policy. */
export declare function selectTelegramWorkspaceMixedSlot(input: {
    candidates: readonly TelegramWorkspaceMixedSlotCandidate[];
    reservedSlots: readonly string[];
    leader: TelegramWorkspaceSlotLeaderIdentity;
    nowMs: number;
}): TelegramWorkspaceMixedSlotSelection;
export {};
