/**
 * Workspace slot allocation policy
 * Zones: telegram, workspace identity
 * Owns bounded profile-wide letter selection and inactivity ordering.
 * Excludes liveness discovery, persistence, routing, and Telegram deletion;
 * a selection is a proposal, never authority to retire a binding.
 */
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
function isValidTarget(value) {
    if (!value || typeof value !== "object")
        return false;
    const target = value;
    return (typeof target.chatId === "number" &&
        Number.isFinite(target.chatId) &&
        (target.threadId === undefined ||
            (typeof target.threadId === "number" &&
                Number.isFinite(target.threadId))));
}
function sameTarget(left, right) {
    return left.chatId === right.chatId && left.threadId === right.threadId;
}
function isValidLeaderIdentity(value) {
    if (!value || typeof value !== "object")
        return false;
    const leader = value;
    const bindingKeyValid = leader.bindingKey === undefined ||
        (typeof leader.bindingKey === "string" && leader.bindingKey.length > 0);
    const targetValid = leader.target === undefined || isValidTarget(leader.target);
    return (bindingKeyValid &&
        targetValid &&
        (leader.bindingKey !== undefined || leader.target !== undefined));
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
function isValidMixedSnapshot(candidates, reservedSlots, leader, nowMs) {
    if (!Number.isFinite(nowMs) || nowMs < 0)
        return false;
    if (!isValidLeaderIdentity(leader))
        return false;
    const slots = new Set();
    const keys = new Set();
    for (const candidate of candidates) {
        if ((candidate.kind !== "detached" &&
            candidate.kind !== "live-follower") ||
            !isSlot(candidate.slot) ||
            !candidate.bindingKey ||
            !isValidTarget(candidate.target) ||
            slots.has(candidate.slot) ||
            keys.has(candidate.bindingKey))
            return false;
        slots.add(candidate.slot);
        keys.add(candidate.bindingKey);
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
function eligibleByInactivity(bindings, reservedSlots, nowMs) {
    const reserved = new Set(reservedSlots);
    return bindings
        .filter((binding) => {
        const inactiveSinceMs = confirmedInactiveSinceMs(binding.inactiveSinceMs);
        return (binding.protection === "eligible" &&
            !reserved.has(binding.slot) &&
            inactiveSinceMs !== undefined &&
            inactiveSinceMs <= nowMs);
    })
        .sort(compareTelegramWorkspaceEligibleVictims);
}
/** Caller must recheck exact ownership and protected work before retirement. */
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
    const candidate = eligibleByInactivity(bindings, reservedSlots, nowMs)[0];
    return candidate
        ? { kind: "reclaim", candidate: { ...candidate } }
        : { kind: "blocked", reason: "protected-capacity" };
}
function eligibleMixedInactiveSinceMs(candidate, leader, nowMs) {
    if (candidate.protection !== "eligible")
        return undefined;
    if ((leader.bindingKey !== undefined &&
        candidate.bindingKey === leader.bindingKey) ||
        (leader.target !== undefined &&
            sameTarget(candidate.target, leader.target)))
        return undefined;
    const inactiveSinceMs = confirmedInactiveSinceMs(candidate.inactiveSinceMs);
    return inactiveSinceMs !== undefined && inactiveSinceMs <= nowMs
        ? inactiveSinceMs
        : undefined;
}
/**
 * Pure mixed-class victim selection. Preserves normal first-free-letter allocation,
 * and at full capacity ranks detached and connected candidates by the same
 * leader-observed epoch timestamp using the shared comparator. Leader identity,
 * reserved slots, protected/unknown custody, and missing, malformed or future
 * timestamps are excluded without any live query or status dependency.
 * Candidates must name every bound letter, including leader/protected/unknown entries,
 * because their occupancy still determines whether a free letter exists.
 */
export function selectTelegramWorkspaceMixedSlot(input) {
    const { candidates, reservedSlots, leader, nowMs } = input;
    if (!isValidMixedSnapshot(candidates, reservedSlots, leader, nowMs))
        return { kind: "blocked", reason: "invalid-state" };
    const occupied = new Set([
        ...candidates.map((candidate) => candidate.slot),
        ...reservedSlots,
    ]);
    for (const slot of TELEGRAM_WORKSPACE_SLOTS) {
        if (!occupied.has(slot))
            return { kind: "free", slot };
    }
    const reserved = new Set(reservedSlots);
    const ranked = candidates
        .filter((candidate) => !reserved.has(candidate.slot))
        .flatMap((candidate) => {
        const inactiveSinceMs = eligibleMixedInactiveSinceMs(candidate, leader, nowMs);
        return inactiveSinceMs === undefined
            ? []
            : [{ candidate, inactiveSinceMs }];
    })
        .sort((left, right) => compareTelegramWorkspaceEligibleVictims({
        bindingKey: left.candidate.bindingKey,
        inactiveSinceMs: left.inactiveSinceMs,
    }, {
        bindingKey: right.candidate.bindingKey,
        inactiveSinceMs: right.inactiveSinceMs,
    }));
    const selected = ranked[0];
    if (!selected)
        return { kind: "blocked", reason: "protected-capacity" };
    const target = { ...selected.candidate.target };
    if (selected.candidate.kind === "detached")
        return {
            kind: "detached",
            bindingKey: selected.candidate.bindingKey,
            slot: selected.candidate.slot,
            target,
            inactiveSinceMs: selected.inactiveSinceMs,
        };
    return {
        kind: "live-follower",
        bindingKey: selected.candidate.bindingKey,
        slot: selected.candidate.slot,
        target,
        inactiveSinceMs: selected.inactiveSinceMs,
    };
}
