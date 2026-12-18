/**
 * Workspace slot policy regressions
 * Covers bounded global allocation and pressure reclamation.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  TELEGRAM_WORKSPACE_SLOTS,
  compareTelegramWorkspaceEligibleVictims,
  planTelegramWorkspaceSlotAllocation,
  selectTelegramWorkspaceMixedSlot,
  type TelegramWorkspaceDetachedSlotCandidate,
  type TelegramWorkspaceMixedSlotCandidate,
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

test("Pressure proposes the oldest eligible binding instead of alphabetic wrap", () => {
  const bindings = fullProfile();
  bindings[12].inactiveSinceMs = 1;
  const result = planTelegramWorkspaceSlotAllocation({
    bindings, reservedSlots: [], nowMs: 1000,
  });
  assert.equal(result.kind, "reclaim");
  if (result.kind !== "reclaim") return;
  assert.equal(result.candidate.slot, "m");
  assert.equal(result.candidate.bindingKey, "/repo/12");
  result.candidate.bindingKey = "changed";
  assert.equal(bindings[12].bindingKey, "/repo/12");
  assert.equal(bindings.length, 26);
});

test("Elapsed time cannot retire a binding while free capacity remains", () => {
  assert.deepEqual(planTelegramWorkspaceSlotAllocation({
    bindings: fullProfile().slice(0, 25),
    reservedSlots: [],
    nowMs: Number.MAX_SAFE_INTEGER,
  }), { kind: "free", slot: "z" });
});

test("Protected, unknown, reserved, and unproven inactivity cannot be victims", () => {
  const bindings = fullProfile();
  bindings[0].protection = "protected";
  bindings[1].protection = "unknown";
  bindings[2].inactiveSinceMs = undefined;
  bindings[3].inactiveSinceMs = NaN;
  bindings[4].inactiveSinceMs = Infinity;
  bindings[5].inactiveSinceMs = -1;
  bindings[6].inactiveSinceMs = 1001;
  const result = planTelegramWorkspaceSlotAllocation({
    bindings, reservedSlots: ["h"], nowMs: 1000,
  });
  assert.equal(result.kind, "reclaim");
  if (result.kind === "reclaim") assert.equal(result.candidate.slot, "i");
});

test("All-protected capacity fails closed without extending the alphabet", () => {
  const bindings = fullProfile().map((binding) => ({
    ...binding, protection: "protected" as const,
  }));
  for (const input of [
    { bindings, reservedSlots: [] },
    { bindings: [], reservedSlots: Array.from(TELEGRAM_WORKSPACE_SLOTS) },
  ]) {
    assert.deepEqual(planTelegramWorkspaceSlotAllocation({ ...input, nowMs: 1000 }), {
      kind: "blocked", reason: "protected-capacity",
    });
  }
});

test("Equal inactivity uses a stable nonalphabetical identity tie-break independent of input order", () => {
  const bindings = fullProfile().map((binding) => ({ ...binding, inactiveSinceMs: 0 }));
  for (const ordered of [bindings, bindings.toReversed()]) {
    assert.deepEqual(planTelegramWorkspaceSlotAllocation({
      bindings: ordered, reservedSlots: [], nowMs: 1000,
    }), { kind: "reclaim", candidate: { ...bindings[25], slot: "z" } });
  }
  const a = { bindingKey: "/repo/a", slot: "a", inactiveSinceMs: 0, protection: "eligible" as const };
  const b = { bindingKey: "/repo/b", slot: "z", inactiveSinceMs: 0, protection: "eligible" as const };
  assert.ok(compareTelegramWorkspaceEligibleVictims(b, a) < 0, "tie-break does not follow binding-key or slot order");
});

test("Longest confirmed inactivity outranks slots and input order with no class preference", () => {
  const older = { bindingKey: "/repo/older", slot: "z", inactiveSinceMs: 10, protection: "eligible" as const };
  const newer = { bindingKey: "/repo/newer", slot: "a", inactiveSinceMs: 20, protection: "eligible" as const };
  assert.deepEqual([...([newer, older])].sort(compareTelegramWorkspaceEligibleVictims)[0], older);
  for (const [olderSlot, newerSlot] of [["z", "a"], ["a", "z"]] as const) {
    const profile = fullProfile().map((binding) =>
      binding.slot === "a"
        ? { ...binding, ...newer, slot: newerSlot }
        : binding.slot === "z"
          ? { ...binding, ...older, slot: olderSlot }
          : binding);
    for (const ordered of [profile, profile.toReversed()]) {
      const result = planTelegramWorkspaceSlotAllocation({
        bindings: ordered, reservedSlots: [], nowMs: 1000,
      });
      assert.equal(result.kind, "reclaim");
      if (result.kind === "reclaim") assert.equal(result.candidate.bindingKey, "/repo/older");
    }
  }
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

function mixedProfile(): TelegramWorkspaceDetachedSlotCandidate[] {
  return Array.from(TELEGRAM_WORKSPACE_SLOTS, (slot, index): TelegramWorkspaceDetachedSlotCandidate => ({
    kind: "detached",
    bindingKey: `/repo/${slot}`,
    slot,
    target: { chatId: 100, threadId: index + 1 },
    inactiveSinceMs: 9_000 + index,
    protection: "eligible",
  }));
}

function mixedLeader() {
  return { bindingKey: "/repo/leader" };
}

function prunedCandidate(
  candidate: TelegramWorkspaceDetachedSlotCandidate,
  patch: Partial<Extract<TelegramWorkspaceMixedSlotCandidate, { kind: "pruned-follower" }>> = {},
): TelegramWorkspaceMixedSlotCandidate {
  return {
    kind: "pruned-follower",
    bindingKey: candidate.bindingKey,
    slot: candidate.slot,
    target: candidate.target,
    protection: "eligible",
    inactiveSinceMs: candidate.inactiveSinceMs,
    ...patch,
  };
}

test("Nonresponding oldest pruned follower wins on leader-recorded use while protected custody does not", () => {
  const nowMs = 10_000;
  const candidates = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate => {
    switch (candidate.slot) {
      case "a":
        return prunedCandidate(candidate, { inactiveSinceMs: 100 });
      case "b":
        return prunedCandidate(candidate, { inactiveSinceMs: 50, protection: "protected" });
      case "c":
        return prunedCandidate(candidate, { inactiveSinceMs: 60, protection: "unknown" });
      default:
        return candidate;
    }
  });
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({
    candidates, reservedSlots: [], leader: mixedLeader(), nowMs,
  }), {
    kind: "pruned-follower",
    bindingKey: "/repo/a",
    slot: "a",
    target: { chatId: 100, threadId: 1 },
    inactiveSinceMs: 100,
  });
});

test("Pressure deferral affects only otherwise eligible detached victims at saturation", () => {
  const candidates = mixedProfile().map((candidate) => ({ ...candidate, pressureDeferred: true }));
  const input = { reservedSlots: [], leader: mixedLeader(), nowMs: 10_000 };
  const deferred = { kind: "blocked", reason: "recent-activity" };
  assert.deepEqual(planTelegramWorkspaceSlotAllocation({ ...input, bindings: candidates }), deferred);
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({ ...input, candidates }), deferred);
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({ ...input, candidates: candidates.slice(0, -1) }),
    { kind: "free", slot: "z" });
  const live = prunedCandidate(candidates[1]);
  assert.equal(selectTelegramWorkspaceMixedSlot({ ...input, candidates: [candidates[0], live, ...candidates.slice(2)] }).kind,
    "pruned-follower");
  const protectedCandidates = candidates.map((candidate) => ({ ...candidate, protection: "unknown" as const }));
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({ ...input, candidates: protectedCandidates }),
    { kind: "blocked", reason: "protected-capacity" });
});

test("Older connected follower beats newer detached and older detached wins the reverse", () => {
  const nowMs = 10_000;
  const connectedOlder = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate => {
    if (candidate.slot === "c")
      return prunedCandidate(candidate, { inactiveSinceMs: 1_000 });
    if (candidate.slot === "b" || candidate.slot === "d")
      return { ...candidate, inactiveSinceMs: candidate.slot === "b" ? 2_000 : 2_100 };
    return candidate;
  });
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({
    candidates: connectedOlder, reservedSlots: [], leader: mixedLeader(), nowMs,
  }), {
    kind: "pruned-follower",
    bindingKey: "/repo/c",
    slot: "c",
    target: { chatId: 100, threadId: 3 },
    inactiveSinceMs: 1_000,
  });

  const detachedOlder = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate => {
    if (candidate.slot === "c")
      return prunedCandidate(candidate, { inactiveSinceMs: 2_000 });
    if (candidate.slot === "b" || candidate.slot === "d")
      return { ...candidate, inactiveSinceMs: candidate.slot === "b" ? 1_000 : 1_100 };
    return candidate;
  });
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({
    candidates: detachedOlder, reservedSlots: [], leader: mixedLeader(), nowMs,
  }), {
    kind: "detached",
    bindingKey: "/repo/b",
    slot: "b",
    target: { chatId: 100, threadId: 2 },
    inactiveSinceMs: 1_000,
  });
});

test("Equal leader-observed inactivity follows the shared comparator with no class preference", () => {
  const nowMs = 10_000;
  const keys = ["/repo/first", "/repo/second"] as const;
  const winner =
    compareTelegramWorkspaceEligibleVictims(
      { bindingKey: keys[0], inactiveSinceMs: 5_000 },
      { bindingKey: keys[1], inactiveSinceMs: 5_000 },
    ) <= 0
      ? keys[0]
      : keys[1];
  for (const winnerKind of ["pruned-follower", "detached"] as const) {
    const candidates = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate => {
      if (candidate.slot !== "b" && candidate.slot !== "c")
        return { ...candidate, protection: "protected" };
      const isWinner = candidate.slot === (winnerKind === "pruned-follower" ? "c" : "b");
      const bindingKey = isWinner ? winner : winner === keys[0] ? keys[1] : keys[0];
      return winnerKind === "pruned-follower"
        ? prunedCandidate(candidate, { bindingKey, inactiveSinceMs: 5_000 })
        : { ...candidate, bindingKey, inactiveSinceMs: 5_000 };
    });
    const result = selectTelegramWorkspaceMixedSlot({
      candidates, reservedSlots: [], leader: mixedLeader(), nowMs,
    });
    assert.equal(result.kind, winnerKind);
    if (result.kind === "detached" || result.kind === "pruned-follower")
      assert.equal(result.bindingKey, winner);
  }
});

test("Leader binding or target is categorically excluded even when oldest", () => {
  const nowMs = 10_000;
  const cases: Array<{
    leader: { bindingKey?: string; target?: { chatId: number; threadId?: number } };
    leaderPatch: Partial<Pick<TelegramWorkspaceDetachedSlotCandidate, "bindingKey" | "target">>;
  }> = [
    {
      leader: { bindingKey: "/repo/leader" },
      leaderPatch: { bindingKey: "/repo/leader", target: { chatId: 900, threadId: 900 } },
    },
    {
      leader: { target: { chatId: 900, threadId: 900 } },
      leaderPatch: { bindingKey: "/repo/other", target: { chatId: 900, threadId: 900 } },
    },
  ];
  for (const { leader, leaderPatch } of cases) {
    for (const liveLeader of [false, true]) {
      const candidates = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate =>
        candidate.slot === "a"
          ? liveLeader
            ? prunedCandidate(candidate, { ...leaderPatch, inactiveSinceMs: 0 })
            : { ...candidate, ...leaderPatch, inactiveSinceMs: 0 }
          : candidate.slot === "z"
            ? { ...candidate, inactiveSinceMs: 500 }
            : candidate);
      const result = selectTelegramWorkspaceMixedSlot({
        candidates, reservedSlots: [], leader, nowMs,
      });
      assert.equal(result.kind, "detached");
      if (result.kind === "detached") assert.equal(result.slot, "z");
    }
  }
});

test("Mixed selector preserves free slots and excludes reserved, protected/unknown custody, malformed and future evidence", () => {
  const nowMs = 10_000;
  const withFree = mixedProfile().slice(0, 25).map((candidate): TelegramWorkspaceMixedSlotCandidate =>
    candidate.slot === "a" ? { ...candidate, inactiveSinceMs: 0 } : candidate);
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({
    candidates: withFree, reservedSlots: [], leader: mixedLeader(), nowMs,
  }), { kind: "free", slot: "z" });

  const candidates = mixedProfile().map((candidate): TelegramWorkspaceMixedSlotCandidate => {
    if (candidate.kind !== "detached") return candidate;
    switch (candidate.slot) {
      case "a": return { ...candidate, protection: "protected", inactiveSinceMs: 0 };
      case "b": return { ...candidate, protection: "unknown", inactiveSinceMs: 0 };
      case "c": return { ...candidate, inactiveSinceMs: 0 };
      case "d": return { ...candidate, inactiveSinceMs: nowMs + 1 };
      case "e": return prunedCandidate(candidate, { protection: "protected", inactiveSinceMs: 0 });
      case "f": return prunedCandidate(candidate, { protection: "unknown", inactiveSinceMs: 0 });
      case "g": return prunedCandidate(candidate, { inactiveSinceMs: undefined });
      case "h": return prunedCandidate(candidate, { inactiveSinceMs: Number.NaN });
      case "i": return prunedCandidate(candidate, { inactiveSinceMs: nowMs + 1 });
      case "j": return prunedCandidate(candidate, { inactiveSinceMs: -1 });
      case "l": return { ...candidate, inactiveSinceMs: 600 };
      default: return candidate;
    }
  });
  const result = selectTelegramWorkspaceMixedSlot({
    candidates, reservedSlots: ["c"], leader: mixedLeader(), nowMs,
  });
  assert.equal(result.kind, "detached");
  if (result.kind === "detached") assert.equal(result.slot, "l");

  const allProtected = mixedProfile().map((candidate) => ({
    ...candidate, protection: "protected" as const,
  }));
  assert.deepEqual(selectTelegramWorkspaceMixedSlot({
    candidates: allProtected, reservedSlots: [], leader: mixedLeader(), nowMs,
  }), { kind: "blocked", reason: "protected-capacity" });
});

test("Mixed selector blocks malformed snapshots and missing or invalid leader identity", () => {
  const base: TelegramWorkspaceDetachedSlotCandidate = {
    kind: "detached",
    bindingKey: "/repo/a",
    slot: "a",
    target: { chatId: 100, threadId: 1 },
    inactiveSinceMs: 100,
    protection: "eligible",
  };
  const cases = [
    { candidates: [base, { ...base, bindingKey: "/other" }], reservedSlots: [], leader: mixedLeader(), nowMs: 1000 },
    { candidates: [base, { ...base, slot: "b" }], reservedSlots: [], leader: mixedLeader(), nowMs: 1000 },
    { candidates: [{ ...base, slot: "A" }], reservedSlots: [], leader: mixedLeader(), nowMs: 1000 },
    { candidates: [base], reservedSlots: ["aa"], leader: mixedLeader(), nowMs: 1000 },
    { candidates: [{ ...base, target: { chatId: Number.NaN } }], reservedSlots: [], leader: mixedLeader(), nowMs: 1000 },
    { candidates: [base], reservedSlots: [], leader: {}, nowMs: 1000 },
    { candidates: [base], reservedSlots: [], leader: { target: { chatId: Number.NaN } }, nowMs: 1000 },
    { candidates: [base], reservedSlots: [], leader: mixedLeader(), nowMs: Number.NaN },
  ];
  for (const input of cases) {
    assert.deepEqual(selectTelegramWorkspaceMixedSlot(input), {
      kind: "blocked", reason: "invalid-state",
    });
  }
});
