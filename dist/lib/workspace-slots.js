/**
 * Workspace slot allocation policy
 * Zones: telegram, workspace identity
 * Owns bounded profile-wide letter selection and inactivity ordering.
 * Excludes liveness discovery, persistence, routing, and Telegram deletion;
 * a selection is a proposal, never authority to retire a binding.
 */
/** A single inactivity window for registry expiry and pressure eligibility. */
export const TELEGRAM_WORKSPACE_INACTIVITY_MS = 24_000;
export const TELEGRAM_WORKSPACE_SLOTS = "abcdefghijklmnopqrstuvwxyz";
export class TelegramWorkspaceSlotUnavailableError extends Error {
    constructor() {
        super("Telegram Workspace slot reservation is unavailable.");
        this.name = "TelegramWorkspaceSlotUnavailableError";
    }
}
function isSlot(slot) {
    return /^[a-z]$/u.test(slot);
}
function isValidSnapshot(bindings, reservedSlots, nowMs) {
    if (!Number.isFinite(nowMs) || nowMs < 0)
        return false;
    const slots = new Set();
    const keys = new Set();
    for (const binding of bindings) {
        if (!isSlot(binding.slot) ||
            !binding.bindingKey ||
            slots.has(binding.slot) ||
            keys.has(binding.bindingKey))
            return false;
        slots.add(binding.slot);
        keys.add(binding.bindingKey);
    }
    return reservedSlots.every(isSlot);
}
function confirmedInactiveSinceMs(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : undefined;
}
/** Stable FNV-1a rank: deterministic and independent of slot letters. */
function stableBindingKeyRank(bindingKey) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < bindingKey.length; index += 1) {
        hash ^= bindingKey.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}
/**
 * Total order for eligible victim candidates: longest confirmed inactivity
 * first, then a deterministic nonalphabetical tie-break from the stable
 * binding key. Slot letters and input order never influence the ranking.
 * Callers must still exclude protected, unknown, reserved and unproven entries.
 */
export function compareTelegramWorkspaceEligibleVictims(left, right) {
    const leftInactive = confirmedInactiveSinceMs(left.inactiveSinceMs);
    const rightInactive = confirmedInactiveSinceMs(right.inactiveSinceMs);
    if (leftInactive !== rightInactive) {
        if (leftInactive === undefined)
            return 1;
        if (rightInactive === undefined)
            return -1;
        return leftInactive - rightInactive;
    }
    return (stableBindingKeyRank(left.bindingKey) -
        stableBindingKeyRank(right.bindingKey) ||
        (left.bindingKey < right.bindingKey
            ? -1
            : left.bindingKey > right.bindingKey
                ? 1
                : 0));
}
/** Only the leader may turn full occupancy into an assignment release. */
export function planTelegramWorkspaceSlotAllocation(input) {
    const { bindings, reservedSlots, nowMs } = input;
    if (!isValidSnapshot(bindings, reservedSlots, nowMs)) {
        return { kind: "blocked", reason: "invalid-state" };
    }
    const occupied = new Set([
        ...bindings.map((binding) => binding.slot),
        ...reservedSlots,
    ]);
    for (const slot of TELEGRAM_WORKSPACE_SLOTS) {
        if (!occupied.has(slot))
            return { kind: "free", slot };
    }
    return { kind: "blocked", reason: "full" };
}
