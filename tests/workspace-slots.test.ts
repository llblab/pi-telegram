/**
 * Workspace slot policy regressions
 * Covers bounded global allocation and deterministic victim ordering.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  TELEGRAM_WORKSPACE_SLOTS,
  compareTelegramWorkspaceEligibleVictims,
  planTelegramWorkspaceSlotAllocation,
  type TelegramWorkspaceSlotOccupancy,
} from "../lib/workspace-slots.ts";

function fullProfile(): TelegramWorkspaceSlotOccupancy[] {
  return Array.from(TELEGRAM_WORKSPACE_SLOTS, (slot, index) => ({
    bindingKey: `/repo/${index}`,
    slot,
    inactiveSinceMs: 100 + index,
    protection: "eligible",
  }));
}

test("Global allocation uses the first free letter across directories and claims", () => {
  const bindings = fullProfile().slice(0, 2);
  assert.deepEqual(planTelegramWorkspaceSlotAllocation({
    bindings, reservedSlots: ["c", "e"], nowMs: 1000,
  }), { kind: "free", slot: "d" });
  assert.deepEqual(planTelegramWorkspaceSlotAllocation({
    bindings: [], reservedSlots: [], nowMs: 1000,
  }), { kind: "free", slot: "a" });
});

test("Elapsed time cannot retire a binding while free capacity remains", () => {
  assert.deepEqual(planTelegramWorkspaceSlotAllocation({
    bindings: fullProfile().slice(0, 25),
    reservedSlots: [],
    nowMs: Number.MAX_SAFE_INTEGER,
  }), { kind: "free", slot: "z" });
});

test("A full profile cannot allocate beyond the alphabet", () => {
  for (const input of [
    { bindings: fullProfile(), reservedSlots: [] },
    { bindings: [], reservedSlots: Array.from(TELEGRAM_WORKSPACE_SLOTS) },
  ]) {
    assert.deepEqual(planTelegramWorkspaceSlotAllocation({ ...input, nowMs: 1000 }), {
      kind: "blocked", reason: "full",
    });
  }
});

test("Equal inactivity uses a stable nonalphabetical identity tie-break independent of input order", () => {
  const bindings = fullProfile().map((binding) => ({ ...binding, inactiveSinceMs: 0 }));
  for (const ordered of [bindings, bindings.toReversed()]) {
    assert.equal(ordered.toSorted(compareTelegramWorkspaceEligibleVictims)[0].bindingKey, "/repo/25");
  }
  const a = { bindingKey: "/repo/a", slot: "a", inactiveSinceMs: 0, protection: "eligible" as const };
  const b = { bindingKey: "/repo/b", slot: "z", inactiveSinceMs: 0, protection: "eligible" as const };
  assert.ok(compareTelegramWorkspaceEligibleVictims(b, a) < 0, "tie-break does not follow binding-key or slot order");
});

test("Longest confirmed inactivity outranks slots and input order with no class preference", () => {
  const older = { bindingKey: "/repo/older", slot: "z", inactiveSinceMs: 10, protection: "eligible" as const };
  const newer = { bindingKey: "/repo/newer", slot: "a", inactiveSinceMs: 20, protection: "eligible" as const };
  for (const pair of [[older, newer], [newer, older]])
    assert.equal(pair.sort(compareTelegramWorkspaceEligibleVictims)[0], older);
});

test("Duplicate legacy slots, duplicate binding keys, and invalid inputs block planning", () => {
  const first = fullProfile()[0];
  for (const input of [
    { bindings: [first, { ...first, bindingKey: "/other" }], reservedSlots: [], nowMs: 1000 },
    { bindings: [first, { ...first, slot: "b" }], reservedSlots: [], nowMs: 1000 },
    { bindings: [{ ...first, slot: "aa" }], reservedSlots: [], nowMs: 1000 },
    { bindings: [{ ...first, slot: "A" }], reservedSlots: [], nowMs: 1000 },
    { bindings: [{ ...first, bindingKey: "" }], reservedSlots: [], nowMs: 1000 },
    { bindings: [], reservedSlots: ["aa"], nowMs: 1000 },
    { bindings: [], reservedSlots: [], nowMs: NaN },
    { bindings: [], reservedSlots: [], nowMs: -1 },
  ]) {
    assert.deepEqual(planTelegramWorkspaceSlotAllocation(input), {
      kind: "blocked", reason: "invalid-state",
    });
  }
});
