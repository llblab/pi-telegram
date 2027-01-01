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
    protection: "eligible" | "protected" | "unknown";
}
type TelegramWorkspaceSlotAllocation = {
    kind: "free";
    slot: string;
} | {
    kind: "blocked";
    reason: "invalid-state" | "full";
};
/**
 * Total order for eligible victim candidates: longest confirmed inactivity
 * first, then a deterministic nonalphabetical tie-break from the stable
 * binding key. Slot letters and input order never influence the ranking.
 * Callers must still exclude protected, unknown, reserved and unproven entries.
 */
export declare function compareTelegramWorkspaceEligibleVictims(left: Pick<TelegramWorkspaceSlotOccupancy, "bindingKey" | "inactiveSinceMs">, right: Pick<TelegramWorkspaceSlotOccupancy, "bindingKey" | "inactiveSinceMs">): number;
/** Only the leader may turn full occupancy into an assignment release. */
export declare function planTelegramWorkspaceSlotAllocation(input: {
    bindings: readonly TelegramWorkspaceSlotOccupancy[];
    reservedSlots: readonly string[];
    nowMs: number;
}): TelegramWorkspaceSlotAllocation;
export {};
