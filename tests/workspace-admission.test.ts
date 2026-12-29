/**
 * Durable Telegram Workspace admission ledger regressions
 * Zones: telegram workspace identity, filesystem authority, process recovery
 * Covers cross-process exclusion, stale leases, exact recovery, and deletion permits
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createTelegramLockRuntime, readTelegramRuntimeState, mutateTelegramRuntimeStateSection, withTelegramRuntimeStateTransaction, TelegramFileTransactionBusyError } from "../lib/locks.ts";
import { getTelegramProcessBirthIdentity } from "../lib/process-identity.ts";
import {
  assertTelegramConnectionAdmission,
  createTelegramWorkspaceAdmissionLedger,
  createTelegramWorkspaceAdmissionProfileKey,
  createTelegramWorkspaceAdmissionRuntimeBinding,
  runWithTelegramWorkspaceAdmissionsAsync,
  settleTelegramWorkspaceFence,
  resolveTelegramWorkspaceDestructiveFenceKind,
  normalizeTelegramWorkspaceJournalWriterClosureFence,
  normalizeTelegramWorkspaceJournalWriterProtocolMode,
  TelegramWorkspaceAdmissionError,
  type TelegramWorkspaceAdmissionLedger,
  type TelegramWorkspaceAdmissionOwner,
  type TelegramWorkspaceAdmissionScope,
  type TelegramWorkspaceDeletionFenceKind,
  type TelegramWorkspaceRetirementFence,
} from "../lib/workspace-admission.ts";
import { resolveTelegramStatePath } from "../lib/paths.ts";
import { runNodeEval } from "./fixtures/node-eval.ts";

const profileKey = "profile:test";
const target = { chatId: 100, threadId: 10 };
const deletionFenceKind: TelegramWorkspaceDeletionFenceKind = "manual-thread-cleanup";
// @ts-expect-error Writer closure can never authorize a deletion permit.
const impossibleDeletionFenceKind: TelegramWorkspaceDeletionFenceKind = "journal-writer-closure";
void deletionFenceKind;
void impossibleDeletionFenceKind;

const owner: TelegramWorkspaceAdmissionOwner = {
  processId: 101,
  processBirthId: "101:start:owner",
};

function createTempPath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-workspace-admission-"));
  return { dir, path: join(dir, "workspace-admission.json") };
}

function createLedger(input: {
  path: string;
  stateProfile?: string;
  profileKey?: string;
  owner?: TelegramWorkspaceAdmissionOwner;
  getNowMs?: () => number;
  getProcessLiveness?: (owner: TelegramWorkspaceAdmissionOwner) => "alive" | "dead" | "unverifiable";
  publishRename?: typeof renameSync;
  authorizeJournalWriterProtocolClosure?: Parameters<
    typeof createTelegramWorkspaceAdmissionLedger>[0]["authorizeJournalWriterProtocolClosure"];
}): TelegramWorkspaceAdmissionLedger {
  return createTelegramWorkspaceAdmissionLedger({
    path: input.path,
    stateProfile: input.stateProfile,
    profileKey: input.profileKey ?? profileKey,
    owner: input.owner ?? owner,
    getNowMs: input.getNowMs,
    getProcessLiveness: input.getProcessLiveness ?? (() => "alive"),
    publishRename: input.publishRename,
    authorizeJournalWriterProtocolClosure: input.authorizeJournalWriterProtocolClosure,
  });
}

test("Released Thread deletion excludes competing target operations in both orders without blocking another Thread", () => {
  const { dir, path } = createTempPath();
  try {
    const ledger = createStateLedger({ path });
    const exact = { kind: "target", target } as const;
    const deletion = { operationId: "delete", operationKind: "workspace.delete-released-thread", scope: exact };
    for (const operationKind of ["turn.active", "journal.append", "workspace.restore", "api.sendMessage"]) {
      const writer = { operationId: "writer", operationKind, scope: exact };
      for (const [first, second] of [[deletion, writer], [writer, deletion]] as const) {
        const held = ledger.acquireAdmission(first);
        assert.equal(held.kind, "acquired");
        assert.equal(ledger.acquireAdmission(second).kind, "blocked");
        const other = ledger.acquireAdmission({ ...second, scope: { kind: "target", target: { ...target, threadId: target.threadId + 1 } } });
        assert.equal(other.kind, "acquired");
        assert.equal(ledger.releaseAdmission(other.lease), true);
        assert.equal(ledger.releaseAdmission(held.lease), true);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("live follower revocation excludes overlapping writers in either admission order", () => {
  const exact: TelegramWorkspaceAdmissionScope = { kind: "target", target };
  const otherThread: TelegramWorkspaceAdmissionScope = {
    kind: "target", target: { ...target, threadId: target.threadId + 1 },
  };
  const chat: TelegramWorkspaceAdmissionScope = { kind: "chat", chatId: target.chatId };
  const profile: TelegramWorkspaceAdmissionScope = { kind: "profile" };
  const revocation = "workspace.revoke-live-follower";
  const { dir, path } = createTempPath();
  try {
    const ledger = createStateLedger({ path });
    const cases = [
      { revokeScope: exact, writerScope: exact, blocked: true },
      { revokeScope: exact, writerScope: chat, blocked: true },
      { revokeScope: exact, writerScope: profile, blocked: true },
      { revokeScope: profile, writerScope: otherThread, blocked: true },
      { revokeScope: exact, writerScope: otherThread, blocked: false },
      { revokeScope: exact, writerScope: { kind: "chat", chatId: target.chatId + 1 } as const, blocked: false },
    ];
    for (const writer of ["journal.append", "queue.handoff"]) {
      for (const { revokeScope, writerScope, blocked } of cases) {
        const revokeInput = { operationId: "revoke", operationKind: revocation, scope: revokeScope };
        const writerInput = { operationId: "write", operationKind: writer, scope: writerScope };
        for (const [first, second] of [[revokeInput, writerInput], [writerInput, revokeInput]] as const) {
          const held = ledger.acquireAdmission(first);
          assert.equal(held.kind, "acquired");
          const concurrent = ledger.acquireAdmission(second);
          if (blocked) {
            assert.deepEqual(concurrent, { kind: "blocked", reason: "live-follower-revocation-conflict" });
          } else {
            assert.equal(concurrent.kind, "acquired");
            assert.equal(ledger.releaseAdmission(concurrent.lease), true);
          }
          assert.equal(ledger.releaseAdmission(held.lease), true);
          const afterRelease = ledger.acquireAdmission(second);
          assert.equal(afterRelease.kind, "acquired");
          assert.equal(ledger.releaseAdmission(afterRelease.lease), true);
        }
      }
    }

    const held = ledger.acquireAdmission({ operationId: "revoke", operationKind: revocation, scope: exact });
    assert.equal(held.kind, "acquired");
    const ordinary = ledger.acquireAdmission({ operationId: "ordinary", operationKind: "workspace.register", scope: profile });
    assert.equal(ordinary.kind, "acquired");
    assert.equal(ledger.releaseAdmission(ordinary.lease), true);
    assert.equal(ledger.releaseAdmission(held.lease), true);
    const append = ledger.acquireAdmission({ operationId: "append", operationKind: "journal.append", scope: exact });
    const handoff = ledger.acquireAdmission({ operationId: "handoff", operationKind: "queue.handoff", scope: exact });
    assert.equal(append.kind, "acquired");
    assert.equal(handoff.kind, "acquired");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const fault of ["before", "after", "missing"] as const)
test(`Deferred active turn release never retries uncertain entry or removes a sibling (${fault})`, async () => {
  const { dir, path } = createTempPath();
  try {
    let armed = false, entries = 0;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path, stateProfile: "default", profileKey: rootProfileKey,
      owner, getProcessLiveness: () => "alive",
      publishRename(from, to) {
        if (armed && fault === "before") throw new TelegramFileTransactionBusyError("inside release");
        renameSync(from, to);
      },
      stateTransaction(file, run, options) {
        return withTelegramRuntimeStateTransaction(file, () => {
          if (armed) entries++;
          const result = run();
          if (armed && fault === "after") throw new TelegramFileTransactionBusyError("lost release ACK");
          return result;
        }, options);
      },
    });
    const first = ledger.acquireActiveTurn(target);
    assert.equal(first.kind, "acquired");
    const original = ledger.read().leases[0]!;
    const sibling = createStateLedger({ path });
    armed = true;
    const pending = withTelegramRuntimeStateTransaction(path, () => first.release());
    assert.ok(pending);
    assert.equal(first.release(), pending);
    if (fault === "missing") assert.ok(sibling.releaseAdmission(original));
    assert.equal(sibling.acquireActiveTurn(target).kind, "acquired");
    const retained = sibling.read().leases.filter(lease => fault === "before" || lease.operationId !== original.operationId);
    await assert.rejects(pending, fault === "missing" ? /disappeared/ : fault === "before" ? /consolidated admission state operation failed/ : TelegramFileTransactionBusyError);
    assert.equal(first.release(), pending);
    assert.equal(entries, 1);
    assert.deepEqual(sibling.read().leases, retained);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("active turns and exact revocation exclude each other across ledger instances", () => {
  const { dir, path } = createTempPath();
  try {
    const follower = createStateLedger({ path });
    const leader = createStateLedger({ path, owner: { processId: 102, processBirthId: "102:leader" } });
    const otherThread = { ...target, threadId: target.threadId + 1 };
    const revoke = (candidate: typeof target) => leader.acquireAdmission({
      operationId: `revoke:${candidate.threadId}`,
      operationKind: "workspace.revoke-live-follower",
      scope: { kind: "target", target: candidate },
    });
    const blocked = { kind: "blocked", reason: "live-follower-revocation-conflict" };
    const first = follower.acquireActiveTurn(target);
    const second = follower.acquireActiveTurn(target);
    assert.equal(first.kind, "acquired");
    assert.equal(second.kind, "acquired");
    assert.equal(leader.hasActiveTurn(target), true);
    assert.equal(leader.hasActiveTurn(otherThread), false);
    const unrelated = revoke(otherThread);
    assert.equal(unrelated.kind, "acquired");
    assert.deepEqual(follower.acquireActiveTurn(otherThread), blocked);
    assert.deepEqual(revoke(target), blocked);
    first.release();
    first.release();
    assert.deepEqual(revoke(target), blocked);
    second.release();
    assert.equal(leader.hasActiveTurn(target), false);
    const revocation = revoke(target);
    assert.equal(revocation.kind, "acquired");
    assert.deepEqual(follower.acquireActiveTurn(target), blocked);
    assert.equal(leader.releaseAdmission(revocation.lease), true);
    const next = follower.acquireActiveTurn(target);
    assert.equal(next.kind, "acquired");
    first.release();
    assert.deepEqual(revoke(target), blocked);
    next.release();
    assert.equal(leader.releaseAdmission(unrelated.lease), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("active turn survives ledger reopen and is ignored only after owner death is proven", () => {
  const { dir, path } = createTempPath();
  try {
    const follower = createStateLedger({ path });
    assert.equal(follower.acquireActiveTurn(target).kind, "acquired");
    let liveness: "alive" | "unverifiable" | "dead" = "alive";
    const reopened = createStateLedger({
      path,
      owner: { processId: owner.processId, processBirthId: "101:replacement" },
      getProcessLiveness: (candidate) => candidate.processBirthId === owner.processBirthId ? liveness : "alive",
    });
    const revocation = {
      operationId: "revoke",
      operationKind: "workspace.revoke-live-follower",
      scope: { kind: "target", target } as const,
    };
    for (const status of ["alive", "unverifiable"] as const) {
      liveness = status;
      assert.equal(reopened.hasActiveTurn(target), true);
      assert.equal(reopened.acquireAdmission(revocation).kind, "blocked");
    }
    liveness = "dead";
    assert.equal(reopened.hasActiveTurn(target), false);
    assert.equal(reopened.read().leases.length, 1, "selector read must not mutate custody");
    assert.equal(reopened.acquireAdmission(revocation).kind, "acquired");
    assert.deepEqual(reopened.read().leases.map((lease) => lease.operationKind), [revocation.operationKind]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reopened admission retains revocation exclusion until owner death is proven", () => {
  const { dir, path } = createTempPath();
  try {
    const scope = { kind: "target", target } as const;
    const ledger = createStateLedger({ path });
    assert.equal(ledger.acquireAdmission({ operationId: "revoke", operationKind: "workspace.revoke-live-follower", scope }).kind, "acquired");
    let liveness: "unverifiable" | "dead" = "unverifiable";
    const reopened = createStateLedger({
      path,
      owner: { processId: 102, processBirthId: "102:start:successor" },
      getProcessLiveness: (candidate) => candidate.processId === owner.processId ? liveness : "alive",
    });
    const append = { operationId: "append", operationKind: "journal.append", scope };
    assert.deepEqual(reopened.acquireAdmission(append), { kind: "blocked", reason: "live-follower-revocation-conflict" });
    liveness = "dead";
    assert.equal(reopened.acquireAdmission(append).kind, "acquired");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function acquireFence(
  ledger: TelegramWorkspaceAdmissionLedger,
  operationId = "retirement-one",
): TelegramWorkspaceRetirementFence {
  const result = ledger.acquireRetirementFence({
    operationId,
    retirementIntentId: "intent-one",
    bindingKey: "binding-one",
    slot: "A",
    target,
    leaderEpoch: "epoch-one",
    retirementRequestedAtMs: 900,
  });
  assert.equal(result.kind, "acquired");
  return result.fence;
}

function isAdmissionError(
  error: unknown,
  code: TelegramWorkspaceAdmissionError["code"],
): boolean {
  return error instanceof TelegramWorkspaceAdmissionError && error.code === code;
}

const rootProfileKey = createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "root-test-token" });
function createStateLedger(input: Parameters<typeof createLedger>[0]): TelegramWorkspaceAdmissionLedger {
  return createLedger({ stateProfile: "default", profileKey: rootProfileKey, ...input });
}

test("A null letter is valid only for an explicit manual cleanup fence and never reserves another binding's slot", () => {
  const temp = createTempPath();
  try {
    const ledger = createLedger({ path: temp.path });
    const base = { operationId: "slotless-cleanup", bindingKey: "binding:old", target,
      leaderEpoch: 1, slot: null, retirementRequestedAtMs: 10 };
    assert.throws(() => ledger.acquireRetirementFence({ ...base, retirementIntentId: "pressure" } as never),
      error => isAdmissionError(error, "invalid-input"));
    assert.throws(() => ledger.acquireThreadCleanupFence({ ...base, slot: undefined, cleanupWorkSetId: "review", cleanupRequestedAtMs: 10 } as never),
      error => isAdmissionError(error, "invalid-input"));
    const acquired = ledger.acquireThreadCleanupFence({ operationId: base.operationId,
      bindingKey: base.bindingKey, target, leaderEpoch: 1, slot: null,
      cleanupWorkSetId: "review", cleanupRequestedAtMs: 10 });
    assert.equal(acquired.kind, "acquired");
    if (acquired.kind !== "acquired") throw new Error("Expected manual cleanup fence");
    const cold = createLedger({ path: temp.path });
    assert.equal(cold.read().fence?.destructiveKind, "manual-thread-cleanup");
    assert.deepEqual(cold.listReservedSlots(), []);
    assert.equal(cold.acquireAdmission({ operationId: "competing", operationKind: "test", scope: { kind: "profile" } }).kind, "blocked");
    const issued = cold.issueThreadCleanupDeletionPermit(acquired.fence);
    assert.equal(issued.kind, "issued");
    if (issued.kind === "issued") assert.equal(issued.permit.slot, null);
    assert.equal(cold.issueThreadCleanupDeletionPermit(issued.fence).kind, "already-issued");
    const raw = JSON.parse(readFileSync(temp.path, "utf8"));
    raw.fence.destructiveKind = "pressure-retirement";
    writeFileSync(temp.path, JSON.stringify(raw));
    assert.throws(() => cold.read(), error => isAdmissionError(error, "invalid-state"));
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Consolidated admission observes without creation and refuses malformed or foreign storage", () => {
  const temp = createTempPath();
  try {
    const ledger = createStateLedger({ path: temp.path });
    assert.deepEqual(ledger.read(), { profileKey: rootProfileKey, leases: [] });
    assert.deepEqual(readdirSync(temp.dir), []);
    assert.throws(() => createStateLedger({ path: temp.path, stateProfile: "other" }), error => isAdmissionError(error, "invalid-input"));
    for (const raw of ["{", JSON.stringify({ version: 1, profileKey: rootProfileKey, leases: [] }),
      JSON.stringify({ version: 2, profiles: { default: { admission: { version: 1, profileKey: rootProfileKey, leases: [], futureGrant: true } } } })]) {
      writeFileSync(temp.path, raw, { mode: 0o600 });
      assert.throws(() => ledger.read(), error => isAdmissionError(error, "invalid-state"));
      assert.throws(() => ledger.acquireAdmission({ operationId: "bad", operationKind: "send", scope: { kind: "profile" } }));
      assert.equal(readFileSync(temp.path, "utf8"), raw);
    }
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Scoped admission fences another isolate before business, including disjoint scopes", async () => {
  const result = await runNodeEval(`
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { mkdtempSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    import { tmpdir } from 'node:os';
    import { Worker } from 'node:worker_threads';
    import * as A from './lib/workspace-admission.ts';
    const dir = mkdtempSync(join(tmpdir(), 'telegram-scoped-admission-'));
    const options = { path: join(dir, 'state.json'), stateProfile: 'default',
      profileKey: A.createTelegramWorkspaceAdmissionProfileKey({ profileName: 'default', botToken: 'test' }),
      owner: { processId: process.pid, processBirthId: process.pid + ':fixture' } };
    const ledger = A.createTelegramWorkspaceAdmissionLedger({ ...options, getProcessLiveness: () => 'alive' });
    const scope = threadId => ({ kind: 'target', target: { chatId: 7, threadId } });
    const input = { ledger, operationKind: 'journal.append', operationId: 'original', scopes: [scope(2)], assertCurrent() {} };
    try {
      await A.runWithTelegramWorkspaceAdmissionsAsync({ ...input, async operation() {
        const [original] = ledger.read().leases;
        assert.ok(original);
        const worker = new Worker(\`
          const { workerData } = require('node:worker_threads');
          const assert = require('node:assert/strict');
          (async () => {
            const A = await import(workerData.url);
            const ledger = A.createTelegramWorkspaceAdmissionLedger({ ...workerData.options, getProcessLiveness: () => 'alive' });
            const { original, scopes } = workerData;
            assert.throws(() => ledger.releaseAdmission(original), /issuer is not current/);
            const input = { ledger, operationId: 'original', operationKind: 'journal.append', scopes, assertCurrent() {} };
            await assert.rejects(A.runWithTelegramWorkspaceAdmissionsAsync({ ...input, async operation() { assert.fail('foreign effect'); } }), /unresolved scoped invocation/);
            await A.runWithTelegramWorkspaceAdmissionsAsync({ ...input, operationId: 'sibling', async operation() {
              assert.equal(ledger.read().leases.length, 2);
            } });
            assert.deepEqual(ledger.read().leases, [original]);
          })().catch(error => { console.error(error); process.exitCode = 1; });
        \`, { eval: true, execArgv: ['--experimental-strip-types'],
          workerData: { url: new URL('./lib/workspace-admission.ts', import.meta.url).href, options, original, scopes: [scope(3)] } });
        try { assert.deepEqual(await once(worker, 'exit'), [0]); } finally { await worker.terminate(); }
        assert.deepEqual(ledger.read().leases, [original]);
      } });
      assert.deepEqual(ledger.read().leases, []);
      await A.runWithTelegramWorkspaceAdmissionsAsync({ ...input, async operation() { assert.equal(ledger.read().leases.length, 1); } });
      assert.deepEqual(ledger.read().leases, []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  `);
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

test("Retained legacy scoped authority blocks new grouped work without pruning or mutation", async () => {
  const temp = createTempPath();
  try {
    const live = createStateLedger({ path: temp.path });
    const acquired = live.acquireAdmission({ operationId: "fixture-direct", operationKind: "journal.append", scope: { kind: "target", target } });
    assert.equal(acquired.kind, "acquired");
    const raw = JSON.parse(readFileSync(temp.path, "utf8"));
    const old = raw.profiles.default.admission.leases[0];
    old.operationId = `admission:${"a".repeat(64)}`;
    const bytes = JSON.stringify(raw);
    writeFileSync(temp.path, bytes);
    const stopped = createStateLedger({ path: temp.path, getProcessLiveness: () => "dead" });
    const scope = { kind: "target", target: { ...target, threadId: target.threadId + 1 } } as const;
    await assert.rejects(runWithTelegramWorkspaceAdmissionsAsync({ ledger: stopped,
      operationId: "new-group", operationKind: "journal.append", scopes: [scope], assertCurrent() {},
      async operation() { assert.fail("unresolved legacy group"); },
    }), /unresolved scoped invocation/);
    assert.equal(readFileSync(temp.path, "utf8"), bytes);
    const sibling = stopped.acquireAdmission({ operationId: "independent-direct", operationKind: "api.sendMessage", scope });
    assert.equal(sibling.kind, "acquired");
    assert.deepEqual(stopped.read().leases, [old, ...(sibling.kind === "acquired" ? [sibling.lease] : [])]);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("A stopped process does not resolve a scoped publication outcome", async () => {
  const temp = createTempPath();
  try {
    const issued = createStateLedger({ path: temp.path, publishRename(from, to) {
      renameSync(from, to);
      throw new Error("fixture lost acquisition result");
    } });
    const run = (ledger: TelegramWorkspaceAdmissionLedger, operationId: string, operation: () => Promise<void>) =>
      runWithTelegramWorkspaceAdmissionsAsync({ ledger, operationId, operationKind: "journal.append",
        scopes: [{ kind: "target", target }], assertCurrent() {}, operation });
    await assert.rejects(run(issued, "original", async () => assert.fail("publication not confirmed")),
      error => isAdmissionError(error, "publication-unknown"));
    const fresh = createStateLedger({ path: temp.path, owner: { processId: 102, processBirthId: "102:start:successor" },
      getProcessLiveness: candidate => candidate.processId === owner.processId ? "dead" : "alive" });
    const [retained] = fresh.read().leases;
    assert.ok(retained);
    await assert.rejects(run(fresh, "original", async () => assert.fail("original invocation still unresolved")),
      /unresolved scoped invocation/);
    await run(fresh, "independent", async () => assert.equal(fresh.read().leases.length, 2));
    assert.deepEqual(fresh.read().leases, [retained]);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Consolidated admission supports nonleader leases and preserves all siblings and profiles", () => {
  const temp = createTempPath();
  try {
    const transport = createTelegramLockRuntime({ statePath: temp.path, pid: 10, instanceId: "leader", runtimeGeneration: 1, isProcessAlive: () => true });
    transport.acquire({ cwd: "/repo" });
    for (const [profile, section, value] of [["default", "workspace", { binding: 55, issued: true }],
      ["default", "runtime", { observation: true }], ["other", "workspace", { binding: 66 }]] as const)
      mutateTelegramRuntimeStateSection(temp.path, profile, section, () => ({ value, result: true }), { isCurrent: () => true });
    const before = readTelegramRuntimeState(temp.path), ledger = createStateLedger({ path: temp.path });
    const lease = ledger.acquireAdmission({ operationId: "follower-send", operationKind: "send", scope: { kind: "target", target } });
    assert.equal(lease.kind, "acquired");
    const other = createStateLedger({ path: temp.path, stateProfile: "other", profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "other", botToken: "other-token" }) });
    assert.equal(other.acquireAdmission({ operationId: "other-busy", operationKind: "send", scope: { kind: "profile" } }).kind, "acquired");
    assert.equal(ledger.acquireRetirementFence({ operationId: "blocked", retirementIntentId: "intent", bindingKey: "binding", slot: "A", target, leaderEpoch: 1, retirementRequestedAtMs: 1 }).kind, "blocked");
    if (lease.kind !== "acquired") return;
    const stable = readFileSync(temp.path, "utf8"), inode = statSync(temp.path).ino;
    const resumed = ledger.acquireAdmission({ operationId: "follower-send", operationKind: "send", scope: { kind: "target", target } });
    assert.equal(resumed.kind, "acquired");
    if (resumed.kind === "acquired") assert.deepEqual(resumed.lease, lease.lease);
    assert.equal(readFileSync(temp.path, "utf8"), stable);
    assert.equal(statSync(temp.path).ino, inode);
    assert.equal(ledger.releaseAdmission(lease.lease), true);
    assert.equal(acquireFence(ledger).phase, "fenced");
    const after = readTelegramRuntimeState(temp.path);
    for (const section of ["transport", "workspace", "runtime"] as const) assert.deepEqual(after.profiles.default?.[section], before.profiles.default?.[section]);
    assert.deepEqual(after.profiles.other?.workspace, before.profiles.other?.workspace);
    assert.equal(other.read().leases.length, 1);
    assert.deepEqual(readdirSync(temp.dir).sort(), ["runtime", "workspace-admission.json"]);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

for (const prefix of ["before-rename", "after-rename"] as const) {
  test(`Consolidated admission deletion issuance retains uncertainty (${prefix})`, () => {
    const temp = createTempPath();
    let fail = false;
    try {
      const ledger = createStateLedger({ path: temp.path, publishRename(source, destination) {
        if (fail) {
          if (prefix === "after-rename") renameSync(source, destination);
          throw new Error("lost permit publication ACK");
        }
        renameSync(source, destination);
      } });
      const fenced = acquireFence(ledger);
      fail = true;
      assert.throws(() => ledger.issueDeletionPermit(fenced), error => isAdmissionError(error, "publication-unknown"));
      const fresh = createStateLedger({ path: temp.path }), retained = fresh.read().fence;
      assert.ok(retained && retained.destructiveKind !== "journal-writer-closure");
      assert.equal(retained.phase, prefix === "after-rename" ? "deletion-issued" : "fenced");
      if (prefix === "after-rename") {
        assert.equal(fresh.issueDeletionPermit(retained).kind, "already-issued");
        assert.throws(() => fresh.releaseUnissuedRetirementFence(retained));
      } else assert.equal(fresh.issueDeletionPermit(retained).kind, "issued");
    } finally { rmSync(temp.dir, { recursive: true, force: true }); }
  });
}

test("Consolidated admission keeps unverifiable leases and prunes only positively dead owners", () => {
  const temp = createTempPath();
  try {
    const ledger = createStateLedger({ path: temp.path });
    ledger.acquireAdmission({ operationId: "old", operationKind: "send", scope: { kind: "target", target } });
    let liveness: "unverifiable" | "dead" = "unverifiable";
    const next = createStateLedger({ path: temp.path, owner: { processId: 102, processBirthId: "102:new" }, getProcessLiveness: () => liveness });
    const request = { operationId: "retire", retirementIntentId: "intent", bindingKey: "binding", slot: "A", target, leaderEpoch: 1, retirementRequestedAtMs: 1 };
    assert.equal(next.acquireRetirementFence(request).kind, "blocked");
    assert.equal(next.read().leases.length, 1);
    liveness = "dead";
    assert.equal(next.acquireRetirementFence(request).kind, "acquired");
    assert.equal(next.read().leases.length, 0);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

for (const backend of ["standalone", "consolidated"] as const) {
  test(`Admission pruning reuses exact-owner liveness per pass and refreshes each transaction (${backend})`, () => {
    const temp = createTempPath();
    try {
      const makeLedger = (input: Parameters<typeof createLedger>[0]) =>
        backend === "consolidated" ? createStateLedger(input) : createLedger(input);
      const liveOwner = { processId: 201, processBirthId: "201:start:live" };
      const formerBirthOwner = { processId: 201, processBirthId: "201:start:former" };
      const unknownOwner = { processId: 301, processBirthId: "301:start:unknown" };
      for (const { leaseOwner, operationIds } of [
        { leaseOwner: liveOwner, operationIds: ["live-a", "live-b"] },
        { leaseOwner: formerBirthOwner, operationIds: ["former-a"] },
        { leaseOwner: unknownOwner, operationIds: ["unknown-a"] },
      ]) {
        const writer = makeLedger({ path: temp.path, owner: leaseOwner });
        for (const operationId of operationIds)
          assert.equal(writer.acquireAdmission({ operationId, operationKind: "send", scope: { kind: "target", target } }).kind, "acquired");
      }
      const ownerKey = (candidate: TelegramWorkspaceAdmissionOwner) =>
        JSON.stringify([candidate.processId, candidate.processBirthId]);
      const outcomes = new Map<string, "alive" | "dead" | "unverifiable">([
        [ownerKey(liveOwner), "alive"],
        [ownerKey(formerBirthOwner), "dead"],
        [ownerKey(unknownOwner), "unverifiable"],
      ]);
      const probes: string[] = [];
      const observer = makeLedger({
        path: temp.path,
        owner: { processId: 404, processBirthId: "404:start:observer" },
        getProcessLiveness(candidate) {
          probes.push(ownerKey(candidate));
          return outcomes.get(ownerKey(candidate))!;
        },
      });
      const request = { operationId: "prune-check", retirementIntentId: "intent", bindingKey: "binding", slot: "A", target, leaderEpoch: 1, retirementRequestedAtMs: 1 };
      assert.equal(observer.acquireRetirementFence(request).kind, "blocked");
      assert.deepEqual(probes.sort(), [ownerKey(liveOwner), ownerKey(formerBirthOwner), ownerKey(unknownOwner)].sort());
      assert.deepEqual(observer.read().leases.map((lease) => lease.operationId).sort(), ["live-a", "live-b", "unknown-a"]);

      probes.length = 0;
      outcomes.set(ownerKey(unknownOwner), "dead");
      assert.equal(observer.acquireRetirementFence(request).kind, "blocked");
      assert.deepEqual(probes.sort(), [ownerKey(liveOwner), ownerKey(unknownOwner)].sort());
      assert.deepEqual(observer.read().leases.map((lease) => lease.operationId).sort(), ["live-a", "live-b"]);

      probes.length = 0;
      outcomes.set(ownerKey(liveOwner), "dead");
      assert.equal(observer.acquireRetirementFence(request).kind, "acquired");
      assert.deepEqual(probes, [ownerKey(liveOwner)]);
      assert.deepEqual(observer.read().leases, []);
    } finally { rmSync(temp.dir, { recursive: true, force: true }); }
  });
}

test("Production Darwin admission batches foreign peer probes once per pruning transaction", async () => {
  const temp = createTempPath();
  try {
    const moduleUrl = new URL("../lib/workspace-admission.ts", import.meta.url).href;
    const source = `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const child = createRequire(import.meta.url)("node:child_process");
      const os = createRequire(import.meta.url)("node:os");
      os.platform = () => "darwin";
      process.kill = () => true;
      const pidA = process.pid + 10001, pidB = process.pid + 10002;
      let startA = "Wed Jul 29 16:19:07 2026";
      const startB = "Thu Jul 30 10:00:00 2026";
      const calls = [];
      child.execFileSync = (command, args) => {
        assert.equal(command, "/bin/ps");
        assert.deepEqual(args.slice(0, 5), ["-o", "pid=", "-o", "lstart=", "-p"]);
        calls.push([...args]);
        return args[5].split(",").map(pid => {
          if (pid === String(pidA)) return "  " + pid + " " + startA;
          if (pid === String(pidB)) return "  " + pid + " " + startB;
          throw new Error("unexpected pid");
        }).join("\\n") + "\\n";
      };
      syncBuiltinESMExports();
      const Admission = await import(${JSON.stringify(moduleUrl)});
      const profileKey = "profile:test";
      const birth = (pid, start) => pid + ":start:" + createHash("sha256").update(start).digest("hex").slice(0, 16);
      const liveOwner = { processId: pidA, processBirthId: birth(pidA, startA) };
      const formerOwner = { processId: pidB, processBirthId: birth(pidB, "old other birth") };
      const makeWriter = (owner) => Admission.createTelegramWorkspaceAdmissionLedger({
        path: process.env.LEDGER_PATH, profileKey, owner, getProcessLiveness: () => "alive",
      });
      const liveWriter = makeWriter(liveOwner);
      const target = { chatId: 100, threadId: 10 };
      for (const operationId of ["live-a", "live-b"])
        assert.equal(liveWriter.acquireAdmission({ operationId, operationKind: "send", scope: { kind: "target", target } }).kind, "acquired");
      assert.equal(makeWriter(formerOwner).acquireAdmission({ operationId: "former-a", operationKind: "send", scope: { kind: "chat", chatId: 200 } }).kind, "acquired");
      const observer = Admission.createTelegramWorkspaceAdmissionLedger({
        path: process.env.LEDGER_PATH, profileKey,
        owner: { processId: 999, processBirthId: "999:start:observer" },
      });
      const request = { operationId: "prune-check", retirementIntentId: "intent", bindingKey: "binding", slot: "A", target, leaderEpoch: 1, retirementRequestedAtMs: 1 };
      assert.equal(observer.acquireRetirementFence(request).kind, "blocked");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], ["-o", "pid=", "-o", "lstart=", "-p", [pidA, pidB].join(",")]);
      assert.deepEqual(observer.read().leases.map(lease => lease.operationId).sort(), ["live-a", "live-b"]);
      startA = "Fri Jul 31 11:11:11 2026";
      assert.equal(observer.acquireRetirementFence(request).kind, "acquired");
      assert.equal(calls.length, 2, "next transaction must probe freshly");
      assert.deepEqual(calls[1], ["-o", "pid=", "-o", "lstart=", "-p", [pidA].join(",")]);
      assert.deepEqual(observer.read().leases, []);
    `;
    const child = await runNodeEval(source, { env: { LEDGER_PATH: temp.path } });
    assert.equal(child.code, 0, child.stdout + child.stderr);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Consolidated admission preserves closure and exact custody-v3 writer protocol fences", () => {
  const temp = createTempPath();
  try {
    const ledger = createStateLedger({ path: temp.path });
    const closure = ledger.acquireJournalWriterClosure({ operationId: "closure", recoveryKey: "journal:work", requestedAtMs: 900 });
    assert.equal(closure.kind, "acquired");
    if (closure.kind !== "acquired") return;
    const authority = { startupAuthorityId: "cutover:1", writerInventorySha256: "a".repeat(64), closureOperationId: "closure", recoveryKey: "journal:work" };
    const installed = ledger.installJournalWriterProtocolMode(closure.fence, authority);
    assert.deepEqual(createStateLedger({ path: temp.path }).read().writerProtocolMode, installed.mode);
    assert.throws(() => ledger.acquireAdmission({ operationId: "generic", operationKind: "journal.append", scope: { kind: "profile" } }), error => isAdmissionError(error, "authority-changed"));
    const admitted = ledger.acquireJournalWriterAdmission({ operationId: "v3", ...authority });
    assert.equal(admitted.kind, "acquired");
    assert.throws(() => ledger.acquireJournalWriterAdmission({ operationId: "wrong", ...authority, startupAuthorityId: "wrong" }), error => isAdmissionError(error, "authority-changed"));
    if (admitted.kind === "acquired") assert.equal(ledger.releaseAdmission(admitted.lease), true);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

for (const drift of ["path", "profileKey", "owner", "stateProfile"] as const) {
  test(`Consolidated admission cannot borrow changed construction identity (${drift})`, () => {
    const temp = createTempPath();
    try {
      const options = { path: temp.path, stateProfile: "default", profileKey: rootProfileKey, owner: { ...owner }, getProcessLiveness: () => "alive" as const };
      const ledger = createTelegramWorkspaceAdmissionLedger(options);
      const fenced = acquireFence(ledger), before = readFileSync(temp.path, "utf8");
      if (drift === "path") options.path = join(temp.dir, "other.json");
      if (drift === "profileKey") options.profileKey = createTelegramWorkspaceAdmissionProfileKey({ botToken: "new-token" });
      if (drift === "owner") options.owner.processBirthId = "replacement";
      if (drift === "stateProfile") options.stateProfile = "other";
      assert.throws(() => ledger.issueDeletionPermit(fenced), error => isAdmissionError(error, "authority-changed"));
      assert.throws(() => ledger.read(), error => isAdmissionError(error, "authority-changed"));
      assert.equal(readFileSync(temp.path, "utf8"), before);
      assert.equal(existsSync(join(temp.dir, "other.json")), false);
    } finally { rmSync(temp.dir, { recursive: true, force: true }); }
  });
}

for (const boundary of ["before-write", "after-write-before-rename", "after-rename"] as const) {
  test(`Consolidated admission recaptures construction identity at publication (${boundary})`, () => {
    const temp = createTempPath();
    let drift = false;
    try {
      const options = { path: temp.path, stateProfile: "default", profileKey: rootProfileKey, owner: { ...owner },
        getProcessLiveness: () => "alive" as const,
        onPublicationBoundary(at: "before-write" | "after-write-before-rename") {
          if (drift && at === boundary) options.owner.processBirthId = "replaced";
        },
        publishRename(source: Parameters<typeof renameSync>[0], destination: Parameters<typeof renameSync>[1]) {
          renameSync(source, destination);
          if (drift && boundary === "after-rename") options.owner.processBirthId = "replaced";
        },
      };
      const ledger = createTelegramWorkspaceAdmissionLedger(options), fenced = acquireFence(ledger);
      drift = true;
      assert.throws(() => ledger.issueDeletionPermit(fenced), error => isAdmissionError(error, boundary === "after-rename" ? "publication-unknown" : "authority-changed"));
      const fresh = createStateLedger({ path: temp.path }), retained = fresh.read().fence;
      assert.ok(retained && retained.destructiveKind !== "journal-writer-closure");
      assert.equal(retained.phase, boundary === "after-rename" ? "deletion-issued" : "fenced");
      if (boundary === "after-rename") assert.equal(fresh.issueDeletionPermit(retained).kind, "already-issued");
    } finally { rmSync(temp.dir, { recursive: true, force: true }); }
  });
}

test("Consolidated admission refuses nested unknown evidence without silently dropping it", () => {
  const temp = createTempPath();
  try {
    const ledger = createStateLedger({ path: temp.path });
    ledger.acquireAdmission({ operationId: "known", operationKind: "send", scope: { kind: "target", target } });
    mutateTelegramRuntimeStateSection(temp.path, "default", "admission", current => {
      const state = current as { leases: Array<Record<string, unknown>> };
      state.leases[0]!.unknownIssuedEffect = true;
      return { value: state, result: true };
    }, { isCurrent: () => true });
    const before = readFileSync(temp.path, "utf8");
    assert.throws(() => ledger.read(), error => isAdmissionError(error, "invalid-state"));
    assert.throws(() => ledger.acquireAdmission({ operationId: "new", operationKind: "send", scope: { kind: "profile" } }), error => isAdmissionError(error, "invalid-state"));
    assert.equal(readFileSync(temp.path, "utf8"), before);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Consolidated admission cross-process contenders share one guard without overlap", async () => {
  const temp = createTempPath(), readyAdmission = join(temp.dir, "ready-admission"), readyFence = join(temp.dir, "ready-fence"), startPath = join(temp.dir, "start");
  try {
    const admission = runRaceParticipant({ path: temp.path, readyPath: readyAdmission, startPath, action: "admission", operationId: "race-admission", stateProfile: "default" });
    const fence = runRaceParticipant({ path: temp.path, readyPath: readyFence, startPath, action: "fence", operationId: "race-fence", stateProfile: "default" });
    await waitForFiles([readyAdmission, readyFence]);
    writeFileSync(startPath, "start");
    const results = await Promise.all([admission, fence]);
    assert.equal(results.filter(result => result.kind === "acquired").length, 1);
    assert.equal(results.filter(result => result.kind === "blocked").length, 1);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Issued fence adoption is synchronous and an uncertain terminal CAS never replays", async () => {
  const temp = createTempPath();
  try {
    const ledger = createStateLedger({ path: temp.path });
    const issued = ledger.issueDeletionPermit(acquireFence(ledger)).fence;
    const replacement = { owner: { processId: 102, processBirthId: "102:successor" }, leaderEpoch: "epoch-two" };
    let fault = false, attempts = 0;
    const next = createTelegramWorkspaceAdmissionLedger({ path: temp.path, stateProfile: "default", profileKey: rootProfileKey,
      owner: replacement.owner, getProcessLiveness: () => "alive",
      stateTransaction(path, run, options) {
        assert.equal(options?.attempts, 1);
        attempts++;
        const value = withTelegramRuntimeStateTransaction(path, run, options);
        if (fault) throw new TelegramFileTransactionBusyError("lost terminal result");
        return value;
      } });
    withTelegramRuntimeStateTransaction(temp.path, () => {
      assert.throws(() => next.adoptRetirementFence(issued, replacement), TelegramFileTransactionBusyError);
    });
    assert.deepEqual(next.read().fence, issued);
    const adopted = next.adoptRetirementFence(issued, replacement);
    assert.equal(next.issueDeletionPermit(adopted).kind, "already-issued");
    fault = true;
    await assert.rejects(settleTelegramWorkspaceFence(next, "completeReleasedSlot", adopted, () => true), /lost terminal result/);
    assert.equal(attempts, 4);
    assert.equal(ledger.read().fence, undefined);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Rejected retirement remains fenced until exact cancellation completion and cannot grant another permit", () => {
  const temp = createTempPath();
  let nowMs = 1000;
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => nowMs });
    const fenced = acquireFence(ledger);
    assert.throws(() => ledger.confirmRetirementRejection(fenced));
    assert.throws(() => ledger.completeReleasedSlot(fenced));
    const issued = ledger.issueDeletionPermit(fenced);
    assert.equal(issued.kind, "issued");
    if (issued.kind !== "issued") return;
    assert.throws(() => ledger.completeRejectedRetirementFence(issued.fence));
    assert.throws(() => ledger.completeReleasedSlot({ ...issued.fence, target: { ...target, threadId: 11 } }));
    assert.throws(() => ledger.confirmRetirementRejection({ ...issued.fence, target: { ...target, threadId: 11 } }));
    nowMs = 2000;
    const rejected = ledger.confirmRetirementRejection(issued.fence);
    assert.equal(rejected.phase, "deletion-rejected");
    nowMs = 3000;
    assert.deepEqual(ledger.confirmRetirementRejection(issued.fence), rejected);
    assert.deepEqual(ledger.issueDeletionPermit(rejected), { kind: "already-issued", fence: rejected });
    assert.throws(() => ledger.confirmRetirementAbsence(rejected));
    assert.throws(() => ledger.releaseUnissuedRetirementFence(rejected));
    assert.throws(() => ledger.completeRetirementFence(rejected));
    assert.deepEqual(ledger.acquireAdmission({ operationId: "blocked", operationKind: "workspace.register-follower",
      scope: { kind: "profile" } }), { kind: "blocked", reason: "retirement-fenced" });
    const successorOwner = { processId: 102, processBirthId: "102:successor" };
    const successor = createLedger({ path: temp.path, owner: successorOwner });
    assert.deepEqual(successor.read().fence, rejected);
    assert.throws(() => successor.completeRejectedRetirementFence(rejected));
    const adopted = successor.adoptRetirementFence(rejected, { owner: successorOwner, leaderEpoch: "epoch-two" });
    assert.equal(adopted.phase, "deletion-rejected");
    assert.equal(successor.completeRejectedRetirementFence(adopted), true);
    assert.equal(successor.completeRejectedRetirementFence(adopted), false);
    assert.equal(successor.read().fence, undefined);
    const manual = successor.acquireThreadCleanupFence({ operationId: "manual", cleanupWorkSetId: "work-set",
      bindingKey: "binding-one", slot: "A", target, leaderEpoch: 2, cleanupRequestedAtMs: 1000 });
    assert.equal(manual.kind, "acquired");
    if (manual.kind !== "acquired") return;
    const manualIssued = successor.issueThreadCleanupDeletionPermit(manual.fence);
    assert.throws(() => successor.confirmRetirementRejection(manualIssued.fence));
    assert.throws(() => successor.completeReleasedSlot(manualIssued.fence));
    writeFileSync(temp.path, JSON.stringify({ version: 1, profileKey, leases: [],
      fence: { ...manualIssued.fence, phase: "deletion-rejected", rejectionConfirmedAtMs: 3000 } }));
    assert.throws(() => successor.read(), error => isAdmissionError(error, "invalid-state"));
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Rejection publication prefixes retain one-shot authority across reconstruction", () => {
  for (const prefix of ["before-rename", "after-rename"] as const) {
    const temp = createTempPath();
    let fail = false;
    try {
      const ledger = createLedger({ path: temp.path, publishRename(source, destination) {
        if (fail && JSON.parse(readFileSync(source, "utf8")).fence?.phase === "deletion-rejected") {
          if (prefix === "after-rename") renameSync(source, destination);
          throw new Error("interrupted rejection publication");
        }
        renameSync(source, destination);
      } });
      const issued = ledger.issueDeletionPermit(acquireFence(ledger));
      fail = true;
      assert.throws(() => ledger.confirmRetirementRejection(issued.fence));
      const restored = createLedger({ path: temp.path });
      const fence = restored.read().fence;
      assert.ok(fence && fence.destructiveKind !== "journal-writer-closure");
      assert.equal(fence.phase, prefix === "after-rename" ? "deletion-rejected" : "deletion-issued");
      assert.equal(restored.issueDeletionPermit(fence).kind, "already-issued");
      assert.deepEqual(restored.listReservedSlots(), ["A"]);
      if (prefix === "after-rename") assert.deepEqual(restored.confirmRetirementRejection(issued.fence), fence);
      else assert.throws(() => restored.completeRejectedRetirementFence(fence));
    } finally { rmSync(temp.dir, { recursive: true, force: true }); }
  }
});

test("Workspace writer-closure fence codec accepts only identity payload", () => {
  const value = { destructiveKind: "journal-writer-closure", phase: "fenced",
    operationId: "closure:1", profileKey, recoveryKey: "journal:work", owner,
    requestedAtMs: 900, acquiredAtMs: 1_000 };
  assert.deepEqual(normalizeTelegramWorkspaceJournalWriterClosureFence(value, profileKey), value);
  assert.equal(normalizeTelegramWorkspaceJournalWriterClosureFence({ ...value,
    profileKey: "profile:other" }, profileKey), undefined);
  assert.equal(normalizeTelegramWorkspaceJournalWriterClosureFence({ ...value,
    target }, profileKey), undefined);
  assert.equal(normalizeTelegramWorkspaceJournalWriterClosureFence({ ...value,
    destructiveKind: "manual-thread-cleanup" }, profileKey), undefined);
});

test("Workspace writer protocol mode binds startup and closure authority", () => {
  const mode = { version: 1 as const, protocol: "custody-v3" as const, profileKey,
    recoveryKey: "journal:work", startupAuthorityId: "operator-cutover:1",
    closureOperationId: "closure:1", writerInventorySha256: "a".repeat(64),
    installedBy: owner, installedAtMs: 1_000 };
  assert.deepEqual(normalizeTelegramWorkspaceJournalWriterProtocolMode(mode, profileKey), mode);
  assert.equal(normalizeTelegramWorkspaceJournalWriterProtocolMode({ ...mode,
    profileKey: "profile:other" }, profileKey), undefined);
  assert.equal(normalizeTelegramWorkspaceJournalWriterProtocolMode({ ...mode,
    protocol: "legacy" }, profileKey), undefined);
  assert.equal(normalizeTelegramWorkspaceJournalWriterProtocolMode({ ...mode,
    writerInventorySha256: "raw inventory" }, profileKey), undefined);
  assert.equal(normalizeTelegramWorkspaceJournalWriterProtocolMode({ ...mode,
    target }, profileKey), undefined);
});

test("Workspace protocol mode returns to closure only with zero leases and explicit authority", () => {
  const temp = createTempPath();
  const authorizations: string[] = [];
  try {
    const ledger = createLedger({ path: temp.path,
      authorizeJournalWriterProtocolClosure({ mode, closure }) {
        authorizations.push(`${mode.startupAuthorityId}:${closure.operationId}`);
        return closure.operationId === "closure:maintenance";
      } });
    const initial = ledger.acquireJournalWriterClosure({ operationId: "closure:install",
      recoveryKey: "journal:work", requestedAtMs: 900 });
    assert.equal(initial.kind, "acquired");
    if (initial.kind !== "acquired") return;
    const protocol = { recoveryKey: "journal:work", startupAuthorityId: "operator-cutover:1",
      closureOperationId: initial.fence.operationId, writerInventorySha256: "a".repeat(64) };
    ledger.installJournalWriterProtocolMode(initial.fence, protocol);
    const lease = ledger.acquireJournalWriterAdmission({ operationId: "writer:active", ...protocol });
    assert.equal(lease.kind, "acquired");
    assert.deepEqual(ledger.acquireJournalWriterClosure({ operationId: "closure:maintenance",
      recoveryKey: "journal:work", requestedAtMs: 1_000 }),
    { kind: "blocked", reason: "admission-active" });
    assert.deepEqual(authorizations, []);
    if (lease.kind === "acquired") ledger.releaseAdmission(lease.lease);
    assert.deepEqual(ledger.acquireJournalWriterClosure({ operationId: "closure:denied",
      recoveryKey: "journal:work", requestedAtMs: 1_000 }),
    { kind: "blocked", reason: "retirement-active" });
    const maintenance = ledger.acquireJournalWriterClosure({ operationId: "closure:maintenance",
      recoveryKey: "journal:work", requestedAtMs: 1_000 });
    assert.equal(maintenance.kind, "acquired");
    assert.equal(ledger.read().writerProtocolMode, undefined);
    assert.equal(ledger.read().fence?.destructiveKind, "journal-writer-closure");
    assert.deepEqual(authorizations,
      ["operator-cutover:1:closure:denied", "operator-cutover:1:closure:maintenance"]);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Workspace protocol reclosure recovers lost publication acknowledgement exactly", () => {
  const temp = createTempPath();
  let renames = 0;
  let authorizations = 0;
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => 1_000,
      publishRename(source, destination) {
        renames += 1;
        renameSync(source, destination);
        if (renames === 3) throw new Error("lost reclosure acknowledgement");
      },
      authorizeJournalWriterProtocolClosure() { authorizations += 1; return true; } });
    const initial = ledger.acquireJournalWriterClosure({ operationId: "closure:install",
      recoveryKey: "journal:work", requestedAtMs: 800 });
    assert.equal(initial.kind, "acquired");
    if (initial.kind !== "acquired") return;
    ledger.installJournalWriterProtocolMode(initial.fence, {
      startupAuthorityId: "operator-cutover:1", writerInventorySha256: "a".repeat(64) });
    const request = { operationId: "closure:maintenance", recoveryKey: "journal:work",
      requestedAtMs: 900 };
    assert.throws(() => ledger.acquireJournalWriterClosure(request),
      error => isAdmissionError(error, "publication-unknown"));
    assert.equal(authorizations, 1);
    const recovered = createLedger({ path: temp.path, getNowMs: () => 2_000 })
      .acquireJournalWriterClosure(request);
    assert.equal(recovered.kind, "acquired");
    if (recovered.kind === "acquired") assert.equal(recovered.resumed, true);
    assert.equal(authorizations, 1);
    assert.equal(createLedger({ path: temp.path }).read().writerProtocolMode, undefined);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Writer closure and installation never defer a synchronous State decision", () => {
  const temp = createTempPath();
  try {
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: temp.path, stateProfile: "default", profileKey: rootProfileKey,
      owner, getProcessLiveness: () => "alive", getNowMs: () => 1000,
      stateTransaction(path, run, options) {
        assert.equal(options?.attempts, 1);
        return withTelegramRuntimeStateTransaction(path, run, options);
      } });
    const busy = (operation: () => unknown) => withTelegramRuntimeStateTransaction(temp.path, () => {
      assert.throws(operation, TelegramFileTransactionBusyError);
    });
    const acquire = () => ledger.acquireJournalWriterClosure({ operationId: "closure:install", recoveryKey: "journal:work", requestedAtMs: 900 });
    busy(acquire);
    const acquired = acquire();
    assert.ok(acquired.kind === "acquired");
    const protocol = { startupAuthorityId: "operator-cutover:1", writerInventorySha256: "a".repeat(64) };
    busy(() => ledger.releaseJournalWriterClosure(acquired.fence));
    busy(() => ledger.installJournalWriterProtocolMode(acquired.fence, protocol));
    assert.deepEqual(ledger.read().fence, acquired.fence);
    const { mode } = ledger.installJournalWriterProtocolMode(acquired.fence, protocol);
    busy(() => ledger.acquireJournalWriterAdmission({ operationId: "writer:active", ...protocol,
      closureOperationId: acquired.fence.operationId, recoveryKey: acquired.fence.recoveryKey }));
    assert.deepEqual(ledger.read().writerProtocolMode, mode);
    assert.deepEqual(ledger.read().leases, []);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Workspace ledger round-trips writer closure and blocks profile admission", () => {
  const temp = createTempPath();
  try {
    const fence = { destructiveKind: "journal-writer-closure" as const, phase: "fenced" as const,
      operationId: "closure:1", profileKey, recoveryKey: "journal:work", owner,
      requestedAtMs: 900, acquiredAtMs: 1_000 };
    writeFileSync(temp.path, `${JSON.stringify({ version: 1, profileKey, leases: [], fence })}\n`);
    const ledger = createLedger({ path: temp.path });
    assert.deepEqual(ledger.read().fence, fence);
    assert.deepEqual(ledger.listReservedSlots(), []);
    assert.deepEqual(ledger.acquireAdmission({ operationId: "writer:1", operationKind: "journal-write",
      scope: { kind: "profile" } }), { kind: "blocked", reason: "retirement-fenced" });
    assert.deepEqual(ledger.acquireRetirementFence({ operationId: "retire:1", retirementIntentId: "intent:1",
      bindingKey: "binding:1", slot: "A", target, leaderEpoch: "epoch:1",
      retirementRequestedAtMs: 1_001 }), { kind: "blocked", reason: "retirement-active" });
    const deletionFence: TelegramWorkspaceRetirementFence = { phase: "fenced", operationId: "retire:1",
      retirementIntentId: "intent:1", profileKey, bindingKey: "binding:1", slot: "A", target,
      leaderEpoch: "epoch:1", retirementRequestedAtMs: 1_001, owner, acquiredAtMs: 1_002 };
    assert.throws(() => ledger.issueDeletionPermit(deletionFence),
      error => isAdmissionError(error, "authority-changed"));
    assert.throws(() => ledger.releaseUnissuedRetirementFence(deletionFence),
      error => isAdmissionError(error, "authority-changed"));
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Workspace writer closure acquisition and release require zero leases and exact authority", () => {
  const temp = createTempPath();
  let now = 1_000;
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => now });
    const lease = ledger.acquireAdmission({ operationId: "writer:active", operationKind: "journal-write",
      scope: { kind: "profile" } });
    assert.equal(lease.kind, "acquired");
    assert.deepEqual(ledger.acquireJournalWriterClosure({ operationId: "closure:1",
      recoveryKey: "journal:work", requestedAtMs: 900 }),
    { kind: "blocked", reason: "admission-active" });
    if (lease.kind === "acquired") assert.equal(ledger.releaseAdmission(lease.lease), true);
    const acquired = ledger.acquireJournalWriterClosure({ operationId: "closure:1",
      recoveryKey: "journal:work", requestedAtMs: 900 });
    assert.equal(acquired.kind, "acquired");
    if (acquired.kind !== "acquired") return;
    assert.equal(acquired.resumed, false);
    now = 2_000;
    assert.deepEqual(ledger.acquireJournalWriterClosure({ operationId: "closure:1",
      recoveryKey: "journal:work", requestedAtMs: 900 }),
    { kind: "acquired", fence: acquired.fence, resumed: true });
    assert.throws(() => ledger.acquireJournalWriterClosure({ operationId: "closure:1",
      recoveryKey: "journal:other", requestedAtMs: 900 }),
    error => isAdmissionError(error, "authority-changed"));
    assert.deepEqual(ledger.acquireJournalWriterClosure({ operationId: "closure:2",
      recoveryKey: "journal:work", requestedAtMs: 900 }),
    { kind: "blocked", reason: "retirement-active" });
    const foreign = createLedger({ path: temp.path, owner: { processId: 202,
      processBirthId: "202:start:foreign" } });
    assert.throws(() => foreign.releaseJournalWriterClosure(acquired.fence),
      error => isAdmissionError(error, "authority-changed"));
    assert.equal(ledger.releaseJournalWriterClosure(acquired.fence), true);
    assert.equal(ledger.releaseJournalWriterClosure(acquired.fence), false);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Workspace destructive fence distinguishes manual cleanup while legacy retirement stays pressure", () => {
  const retirementTemp = createTempPath();
  const cleanupTemp = createTempPath();
  try {
    const retirement = acquireFence(createLedger({ path: retirementTemp.path }));
    assert.equal(retirement.destructiveKind, undefined);
    assert.equal(resolveTelegramWorkspaceDestructiveFenceKind(retirement), "pressure-retirement");
    assert.throws(() => createLedger({ path: retirementTemp.path })
      .issueThreadCleanupDeletionPermit(retirement),
    error => isAdmissionError(error, "authority-changed"));
    const ledger = createLedger({ path: cleanupTemp.path, getNowMs: () => 1000 });
    const acquired = ledger.acquireThreadCleanupFence({ operationId: "cleanup-fence",
      cleanupWorkSetId: "thread-cleanup:abc", bindingKey: "binding-one", slot: "A", target,
      leaderEpoch: "epoch-one", cleanupRequestedAtMs: 900 });
    assert.equal(acquired.kind, "acquired");
    assert.equal(acquired.fence.destructiveKind, "manual-thread-cleanup");
    assert.throws(() => ledger.issueDeletionPermit(acquired.fence),
      error => isAdmissionError(error, "authority-changed"));
    const issued = ledger.issueThreadCleanupDeletionPermit(acquired.fence);
    assert.equal(issued.kind, "issued");
    assert.equal(issued.kind === "issued" ? issued.permit.destructiveKind : undefined,
      "manual-thread-cleanup");
    if (issued.kind !== "issued") throw new Error("Expected cleanup permit");
    assert.throws(() => ledger.confirmRetirementAbsence(issued.fence),
      error => isAdmissionError(error, "authority-changed"));
    const ready = ledger.confirmThreadCleanupAbsence(issued.fence);
    assert.equal(ready.phase, "commit-ready");
    assert.equal(ledger.completeThreadCleanupFence(ready), true);
  } finally {
    rmSync(retirementTemp.dir, { recursive: true, force: true });
    rmSync(cleanupTemp.dir, { recursive: true, force: true });
  }
});

test("Workspace admission binding retains only unchanged complete State authority", () => {
  const temp = createTempPath();
  try {
    let profile: string | undefined;
    let token = "synthetic-token";
    let path = temp.path;
    const input = {
      getProfileName: () => profile,
      getBotToken: () => token,
      getStatePath: () => path,
      owner: { ...owner },
      getNowMs: undefined as (() => number) | undefined,
      getProcessLiveness: undefined as ((owner: TelegramWorkspaceAdmissionOwner) => "alive") | undefined,
    };
    const runtime = createTelegramWorkspaceAdmissionRuntimeBinding(input);
    let previous = runtime.resolve()!;
    const unchanged = () => assert.equal(runtime.resolve(), previous);
    const changed = () => {
      const next = runtime.resolve()!;
      assert.notEqual(next, previous);
      previous = next;
      unchanged();
    };
    unchanged();
    input.owner = { ...input.owner };
    unchanged(); // Semantic owner equality, not object equality.
    profile = "default";
    unchanged();
    path = join(temp.dir, "other.json"); changed();
    path = temp.path; changed(); // Single entry, never resurrect the old capability.
    profile = "work"; changed();
    token = "rotated-token"; changed();
    input.owner.processBirthId = "101:new-birth"; changed();
    input.owner.processId = 102; input.owner.processBirthId = "102:new-birth"; changed();
    input.getNowMs = Date.now; unchanged(); // Explicit default is equivalent.
    input.getNowMs = () => 100; changed();
    input.getNowMs = () => 100; changed(); // Equal values do not mean equal callback policy.
    input.getProcessLiveness = () => "alive"; changed();
    input.getProcessLiveness = () => "alive"; changed();
    assert.deepEqual(readdirSync(temp.dir), [], "resolution performs no storage IO");
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Workspace admission binding forgets unsuccessful State observations", () => {
  const temp = createTempPath();
  try {
    let token: string | undefined = "synthetic-token";
    let path = temp.path;
    let profile = "work";
    let failure = false;
    const input = {
      getProfileName: () => { if (failure) throw new Error("provider failed"); return profile; },
      getBotToken: () => token,
      getStatePath: () => path,
      owner: { ...owner },
    };
    const runtime = createTelegramWorkspaceAdmissionRuntimeBinding(input);
    let previous = runtime.resolve()!;
    const restored = () => {
      const next = runtime.resolve()!;
      assert.notEqual(next, previous);
      assert.equal(runtime.resolve(), next);
      previous = next;
    };
    token = undefined; assert.equal(runtime.resolve(), undefined);
    token = "synthetic-token"; restored();
    failure = true; assert.throws(runtime.resolve, /provider failed/);
    failure = false; restored();
    path = ""; assert.throws(runtime.resolve, error => isAdmissionError(error, "invalid-input"));
    path = temp.path; restored();
    profile = " "; assert.throws(runtime.resolve, error => isAdmissionError(error, "invalid-input"));
    profile = "work"; restored();
    input.owner.processBirthId = "invalid";
    assert.throws(runtime.resolve, error => isAdmissionError(error, "invalid-input"));
    input.owner.processBirthId = owner.processBirthId; restored();
    profile = " work "; // Normalized key cannot bypass exact section validation on reuse.
    assert.throws(runtime.resolve, error => isAdmissionError(error, "invalid-input"));
    profile = "work"; restored();
    assert.deepEqual(readdirSync(temp.dir), []);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Workspace F1 provider preserves captured getters and the supplied mutable owner fence", () => {
  const temp = createTempPath();
  try {
    const originalOwner = { ...owner };
    const input = { getStatePath: () => temp.path, getProfileName: () => "work",
      getBotToken: () => "synthetic-token", owner: originalOwner };
    const runtime = createTelegramWorkspaceAdmissionRuntimeBinding(input);
    const first = runtime.resolve()!;
    input.getStatePath = () => { throw new Error("substituted path getter"); };
    input.getProfileName = () => "foreign";
    input.getBotToken = () => "foreign";
    assert.equal(runtime.resolve(), first);
    originalOwner.processBirthId = "101:mutated";
    assert.throws(() => first.read(), error => isAdmissionError(error, "authority-changed"));
    input.owner = { ...owner };
    const replacement = runtime.resolve()!;
    assert.notEqual(replacement, first, "equal replacement cannot reuse a ledger whose live owner fence changed");
    assert.equal(runtime.resolve(), replacement);
    assert.deepEqual(replacement.read().leases, []);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Workspace admission binding keeps State sections separate and rebinds only after the old bot's lease is released", () => {
  const temp = createTempPath(), path = resolveTelegramStatePath(temp.dir);
  try {
    let activeProfile: string | undefined;
    let botToken = "secret-default";
    const runtime = createTelegramWorkspaceAdmissionRuntimeBinding({
      getProfileName: () => activeProfile,
      getBotToken: () => botToken,
      getStatePath: () => path,
      owner,
      getProcessLiveness: () => "alive",
    });
    const acquire = (ledger: TelegramWorkspaceAdmissionLedger, operationId: string) =>
      ledger.acquireAdmission({ operationId, operationKind: "journal.append", scope: { kind: "profile" } });
    const initial = runtime.resolve()!;
    const lease = acquire(initial, "original");
    assert.equal(lease.kind, "acquired");

    activeProfile = "work";
    botToken = "secret-work";
    const work = runtime.resolve()!;
    assert.deepEqual(work.read().leases, []);
    assert.equal(acquire(work, "other").kind, "acquired");
    const before = readFileSync(path, "utf8");
    const { profiles } = readTelegramRuntimeState(path);
    assert.deepEqual(Object.keys(profiles).sort(), ["default", "work"]);
    assert.equal(before.includes("secret-"), false);

    activeProfile = undefined;
    botToken = "rotated-default";
    const conflicting = runtime.resolve()!;
    assert.notEqual(conflicting.getProfileKey(), initial.getProfileKey());
    assert.throws(() => conflicting.read(), error => isAdmissionError(error, "invalid-state"));
    assert.throws(() => acquire(conflicting, "foreign"), error => isAdmissionError(error, "invalid-state"));
    assert.equal(readFileSync(path, "utf8"), before);

    botToken = "secret-default";
    const original = runtime.resolve()!;
    assert.equal(original.getProfileKey(), initial.getProfileKey());
    assert.ok(lease.kind === "acquired" && original.releaseAdmission(lease.lease));
    botToken = "rotated-default";
    const rebound = runtime.resolve()!;
    assert.deepEqual(rebound.read().leases, []);
    assert.equal(acquire(rebound, "rotated").kind, "acquired");
    assert.deepEqual(readTelegramRuntimeState(path).profiles.work, profiles.work);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Exact, chat-wide, and profile-wide leases fence only their declared scope", () => {
  const exactTemp = createTempPath();
  const chatTemp = createTempPath();
  const profileTemp = createTempPath();
  try {
    const exactLedger = createLedger({ path: exactTemp.path });
    assert.equal(
      exactLedger.acquireAdmission({
        operationId: "exact-lease",
        operationKind: "api.sendMessage",
        scope: { kind: "target", target },
      }).kind,
      "acquired",
    );
    assert.equal(
      exactLedger.acquireRetirementFence({
        operationId: "same-target-fence",
        retirementIntentId: "intent-one",
        bindingKey: "binding-one",
        slot: "A",
        target,
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "blocked",
    );
    assert.equal(
      exactLedger.acquireRetirementFence({
        operationId: "other-target-fence",
        retirementIntentId: "intent-two",
        bindingKey: "binding-two",
        slot: "B",
        target: { chatId: 100, threadId: 11 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "acquired",
    );
    assert.equal(
      exactLedger.acquireAdmission({
        operationId: "disjoint-target-lease",
        operationKind: "journal.append",
        scope: { kind: "target", target: { chatId: 100, threadId: 12 } },
      }).kind,
      "acquired",
    );
    assert.deepEqual(
      exactLedger.acquireAdmission({
        operationId: "fenced-target-lease",
        operationKind: "api.sendMessage",
        scope: { kind: "target", target: { chatId: 100, threadId: 11 } },
      }),
      { kind: "blocked", reason: "retirement-fenced" },
    );
    assert.deepEqual(
      exactLedger.acquireAdmission({
        operationId: "fenced-chat-lease",
        operationKind: "api.editMessageText",
        scope: { kind: "chat", chatId: 100 },
      }),
      { kind: "blocked", reason: "retirement-fenced" },
    );
    assert.deepEqual(
      exactLedger.acquireRetirementFence({
        operationId: "second-active-fence",
        retirementIntentId: "intent-three",
        bindingKey: "binding-three",
        slot: "C",
        target: { chatId: 200, threadId: 20 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }),
      { kind: "blocked", reason: "retirement-active" },
    );

    const chatLedger = createLedger({ path: chatTemp.path });
    chatLedger.acquireAdmission({
      operationId: "chat-lease",
      operationKind: "api.deleteMessage",
      scope: { kind: "chat", chatId: 100 },
    });
    assert.equal(
      chatLedger.acquireRetirementFence({
        operationId: "chat-fence",
        retirementIntentId: "intent-chat",
        bindingKey: "binding-chat",
        slot: "C",
        target,
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "blocked",
    );

    const profileLedger = createLedger({ path: profileTemp.path });
    profileLedger.acquireAdmission({
      operationId: "profile-lease",
      operationKind: "journal.undecodable",
      scope: { kind: "profile" },
    });
    assert.equal(
      profileLedger.acquireRetirementFence({
        operationId: "profile-fence",
        retirementIntentId: "intent-profile",
        bindingKey: "binding-profile",
        slot: "D",
        target: { chatId: 999, threadId: 44 },
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "blocked",
    );
  } finally {
    rmSync(exactTemp.dir, { recursive: true, force: true });
    rmSync(chatTemp.dir, { recursive: true, force: true });
    rmSync(profileTemp.dir, { recursive: true, force: true });
  }
});

test("Admission release and acquisition retries are exact and idempotent", () => {
  const temp = createTempPath();
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => 123 });
    const first = ledger.acquireAdmission({
      operationId: "stable-operation",
      operationKind: "journal.append",
      scope: { kind: "target", target },
    });
    assert.equal(first.kind, "acquired");
    assert.equal(first.resumed, false);
    const retried = ledger.acquireAdmission({
      operationId: "stable-operation",
      operationKind: "journal.append",
      scope: { kind: "target", target },
    });
    assert.equal(retried.kind, "acquired");
    assert.equal(retried.resumed, true);
    assert.deepEqual(retried.lease, first.lease);
    assert.throws(
      () =>
        ledger.acquireAdmission({
          operationId: "stable-operation",
          operationKind: "api.sendMessage",
          scope: { kind: "target", target },
        }),
      (error) => isAdmissionError(error, "authority-changed"),
    );
    assert.equal(ledger.releaseAdmission(first.lease), true);
    assert.equal(ledger.releaseAdmission(first.lease), false);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("A failed third State publication unwinds only this attempt's earlier leases in reverse order", async () => {
  const temp = createTempPath(), path = join(temp.dir, "state.json");
  try {
    const observer = createStateLedger({ path });
    const sibling = observer.acquireAdmission({ operationId: "independent", operationKind: "other", scope: { kind: "profile" } });
    assert.equal(sibling.kind, "acquired");
    const history: number[][] = [];
    const ledger = createStateLedger({ path, publishRename(from, to) {
      const state = readTelegramRuntimeState(String(from));
      const leases = state.profiles.default!.admission as ReturnType<typeof observer.read>;
      history.push(leases.leases.flatMap(row => row.scope.kind === "target" ? [row.scope.target.threadId!] : []));
      if (history.length === 3) throw new TelegramFileTransactionBusyError("inside publication");
      renameSync(from, to);
    } });
    const errors: unknown[] = [];
    await assert.rejects(runWithTelegramWorkspaceAdmissionsAsync({ ledger, operationId: "multi", operationKind: "test",
      scopes: [12, 10, 11].map(threadId => ({ kind: "target", target: { ...target, threadId } })),
      assertCurrent() {}, onReleaseError(error) { errors.push(error); },
      async operation() { assert.fail("partial acquisition must not execute"); },
    }));
    assert.deepEqual(history, [[10], [10, 11], [10, 11, 12], [10], []]);
    assert.deepEqual(errors, []);
    assert.deepEqual(observer.read().leases, [sibling.lease]);
  } finally { rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Async State admission yields before acquisition and release without replaying business work", async () => {
  const temp = createTempPath();
  const path = join(temp.dir, "state.json");
  let calls = 0, releaseBusy = true, attempts = 0;
  const errors: unknown[] = [];
  const ledger = createTelegramWorkspaceAdmissionLedger({ path, stateProfile: "default", profileKey: rootProfileKey,
    owner, getProcessLiveness: () => "alive", stateTransaction(file, run, options) {
      if (calls && releaseBusy) {
        attempts++;
        throw new TelegramFileTransactionBusyError("release held");
      }
      return withTelegramRuntimeStateTransaction(file, run, options);
    } });
  const input = { ledger, operationId: "yield-test", operationKind: "api.sendMessage", assertCurrent() {},
    scopes: [{ kind: "target", target }] as const, onReleaseError(error: unknown) { errors.push(error); },
    async operation() {
      calls++;
      assert.equal(ledger.read().leases.length, 1);
      withTelegramRuntimeStateTransaction(path, () => undefined);
      return 42;
    } };
  try {
    const pending = withTelegramRuntimeStateTransaction(path, () => runWithTelegramWorkspaceAdmissionsAsync(input));
    void pending.catch(() => undefined);
    assert.equal(calls, 0);
    const until = performance.now() + 1000;
    while (!attempts && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(attempts);
    await assert.rejects(runWithTelegramWorkspaceAdmissionsAsync(input), /already active/);
    releaseBusy = false;
    assert.equal(await pending, 42);
    assert.equal(calls, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(ledger.read().leases, []);
    let current = true;
    const stale = withTelegramRuntimeStateTransaction(path, () => runWithTelegramWorkspaceAdmissionsAsync({
      ...input, assertCurrent() { if (!current) throw new Error("superseded"); },
    }));
    current = false;
    await assert.rejects(stale, /superseded/);
    let entries = 0;
    await assert.rejects(runWithTelegramWorkspaceAdmissionsAsync({
      ...input, assertCurrent() { entries++; throw new TelegramFileTransactionBusyError("after entry"); },
    }), /after entry/);
    assert.equal(entries, 1);
    assert.equal(calls, 1);
    assert.deepEqual(ledger.read().leases, []);
  } finally { releaseBusy = false; rmSync(temp.dir, { recursive: true, force: true }); }
});

test("Concurrent admitted operations cannot share one live operation identity", async () => {
  const temp = createTempPath();
  let releaseOperation: (() => void) | undefined;
  try {
    const ledger = createLedger({ path: temp.path });
    const held = new Promise<void>((resolve) => {
      releaseOperation = resolve;
    });
    let operationCalls = 0;
    const first = runWithTelegramWorkspaceAdmissionsAsync({
      ledger,
      operationId: "shared-live-operation",
      operationKind: "api.sendMessage",
      scopes: [{ kind: "target", target }],
      async operation() {
        operationCalls += 1;
        await held;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ledger.read().leases.length, 1);

    await assert.rejects(
      () => runWithTelegramWorkspaceAdmissionsAsync({
        ledger,
        operationId: "shared-live-operation",
        operationKind: "api.sendMessage",
        scopes: [{ kind: "target", target }],
        async operation() {
          operationCalls += 1;
        },
      }),
      (error) => isAdmissionError(error, "invalid-state"),
    );
    assert.equal(operationCalls, 1);
    assert.equal(ledger.read().leases.length, 1);
    assert.deepEqual(
      ledger.acquireRetirementFence({
        operationId: "duplicate-helper-fence",
        retirementIntentId: "duplicate-helper-intent",
        bindingKey: "duplicate-helper-binding",
        slot: "A",
        target,
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }),
      { kind: "blocked", reason: "admission-active" },
    );
    if (!releaseOperation) throw new Error("Operation release was not captured.");
    releaseOperation();
    await first;
    assert.deepEqual(ledger.read().leases, []);
    await runWithTelegramWorkspaceAdmissionsAsync({
      ledger,
      operationId: "shared-live-operation",
      operationKind: "api.sendMessage",
      scopes: [{ kind: "target", target }],
      async operation() {
        operationCalls += 1;
      },
    });
    assert.equal(operationCalls, 2);
    assert.deepEqual(ledger.read().leases, []);
  } finally {
    releaseOperation?.();
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Foreign processes cannot release leases or advance destructive phases", () => {
  const leaseTemp = createTempPath();
  const fenceTemp = createTempPath();
  try {
    const leaseLedger = createLedger({ path: leaseTemp.path });
    const leaseResult = leaseLedger.acquireAdmission({
      operationId: "owned-lease",
      operationKind: "api.sendMessage",
      scope: { kind: "target", target },
    });
    assert.equal(leaseResult.kind, "acquired");
    const foreignOwner = {
      processId: 404,
      processBirthId: "404:start:foreign",
    };
    const foreignLeaseLedger = createLedger({
      path: leaseTemp.path,
      owner: foreignOwner,
    });
    assert.throws(
      () => foreignLeaseLedger.releaseAdmission(leaseResult.lease),
      (error) => isAdmissionError(error, "authority-changed"),
    );
    assert.equal(leaseLedger.read().leases.length, 1);

    const fenceLedger = createLedger({ path: fenceTemp.path });
    const fenced = acquireFence(fenceLedger);
    const foreignFenceLedger = createLedger({
      path: fenceTemp.path,
      owner: foreignOwner,
    });
    assert.throws(
      () => foreignFenceLedger.issueDeletionPermit(fenced),
      (error) => isAdmissionError(error, "authority-changed"),
    );
    assert.equal(fenceLedger.read().fence?.phase, "fenced");
  } finally {
    rmSync(leaseTemp.dir, { recursive: true, force: true });
    rmSync(fenceTemp.dir, { recursive: true, force: true });
  }
});

test("Only proven-dead leases are pruned before retirement admission", () => {
  const unverifiableTemp = createTempPath();
  const deadTemp = createTempPath();
  try {
    const staleOwner = {
      processId: 202,
      processBirthId: "202:start:former",
    };
    const createStaleLease = (path: string) => {
      createLedger({ path, owner: staleOwner }).acquireAdmission({
        operationId: "stale-lease",
        operationKind: "journal.append",
        scope: { kind: "target", target },
      });
    };
    createStaleLease(unverifiableTemp.path);
    const unverifiable = createLedger({
      path: unverifiableTemp.path,
      getProcessLiveness: () => "unverifiable",
    });
    assert.equal(
      unverifiable.acquireRetirementFence({
        operationId: "blocked-fence",
        retirementIntentId: "intent-blocked",
        bindingKey: "binding-blocked",
        slot: "A",
        target,
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "blocked",
    );
    assert.equal(unverifiable.read().leases.length, 1);

    createStaleLease(deadTemp.path);
    const dead = createLedger({
      path: deadTemp.path,
      getProcessLiveness: () => "dead",
    });
    assert.equal(
      dead.acquireRetirementFence({
        operationId: "recovered-fence",
        retirementIntentId: "intent-recovered",
        bindingKey: "binding-recovered",
        slot: "A",
        target,
        leaderEpoch: 1,
        retirementRequestedAtMs: 1,
      }).kind,
      "acquired",
    );
    assert.equal(dead.read().leases.length, 0);
  } finally {
    rmSync(unverifiableTemp.dir, { recursive: true, force: true });
    rmSync(deadTemp.dir, { recursive: true, force: true });
  }
});

test("Malformed, foreign-profile, and unverifiable ledger state fails closed", () => {
  const malformed = createTempPath();
  const foreign = createTempPath();
  try {
    writeFileSync(malformed.path, "{not-json\n", { mode: 0o600 });
    assert.throws(
      () => createLedger({ path: malformed.path }).read(),
      (error) => isAdmissionError(error, "invalid-state"),
    );
    writeFileSync(
      foreign.path,
      `${JSON.stringify({
        version: 1,
        profileKey: "profile:other",
        leases: [{
          operationId: "foreign-lease",
          operationKind: "journal.append",
          profileKey: "profile:other",
          scope: { kind: "profile" },
          owner: { processId: 505, processBirthId: "505:start:foreign" },
          acquiredAtMs: 1,
        }],
      })}\n`,
      { mode: 0o600 },
    );
    assert.throws(
      () => createLedger({ path: foreign.path }).acquireAdmission({
        operationId: "must-not-overwrite",
        operationKind: "journal.append",
        scope: { kind: "profile" },
      }),
      (error) => isAdmissionError(error, "invalid-state"),
    );
  } finally {
    rmSync(malformed.dir, { recursive: true, force: true });
    rmSync(foreign.dir, { recursive: true, force: true });
  }
});

test("Deletion phase grants one permit and retains issued fences until commit", () => {
  const temp = createTempPath();
  let nowMs = 1_000;
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => nowMs++ });
    const fenced = acquireFence(ledger);
    assert.deepEqual(ledger.listReservedSlots(), ["A"]);
    const issued = ledger.issueDeletionPermit(fenced);
    assert.equal(issued.kind, "issued");
    assert.deepEqual(issued.permit.target, target);
    assert.equal(issued.permit.slot, "A");
    const retried = ledger.issueDeletionPermit(fenced);
    assert.equal(retried.kind, "already-issued");
    assert.equal(retried.fence.phase, "deletion-issued");
    assert.throws(
      () => ledger.releaseUnissuedRetirementFence(retried.fence),
      (error) => isAdmissionError(error, "authority-changed"),
    );
    const ready = ledger.confirmRetirementAbsence(retried.fence);
    assert.equal(ready.phase, "commit-ready");
    assert.deepEqual(ledger.listReservedSlots(), ["A"]);
    assert.equal(ledger.completeRetirementFence(ready), true);
    assert.deepEqual(ledger.listReservedSlots(), []);
    assert.equal(ledger.completeRetirementFence(ready), false);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Confirmed already-absence can commit without issuing a deletion permit", () => {
  const temp = createTempPath();
  try {
    const ledger = createLedger({ path: temp.path });
    const fenced = acquireFence(ledger);
    const ready = ledger.confirmRetirementAbsence(fenced);
    assert.equal(ready.phase, "commit-ready");
    assert.equal("deletionIssuedAtMs" in ready, false);
    assert.equal(ledger.completeRetirementFence(ready), true);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Successor adoption changes only owner and epoch while preserving phase", () => {
  const temp = createTempPath();
  try {
    const ledger = createLedger({ path: temp.path, getNowMs: () => 333 });
    const fenced = acquireFence(ledger);
    const issued = ledger.issueDeletionPermit(fenced);
    assert.equal(issued.kind, "issued");
    const successor = {
      processId: 303,
      processBirthId: "303:start:successor",
    };
    const successorLedger = createLedger({ path: temp.path, owner: successor });
    const adopted = successorLedger.adoptRetirementFence(issued.fence, {
      owner: successor,
      leaderEpoch: "epoch-two",
    });
    assert.equal(adopted.phase, "deletion-issued");
    assert.equal(adopted.acquiredAtMs, issued.fence.acquiredAtMs);
    assert.equal(adopted.retirementRequestedAtMs, 900);
    assert.deepEqual(adopted.owner, successor);
    assert.equal(adopted.leaderEpoch, "epoch-two");
    assert.deepEqual(
      successorLedger.adoptRetirementFence(issued.fence, {
        owner: successor,
        leaderEpoch: "epoch-two",
      }),
      adopted,
    );
    assert.throws(
      () => successorLedger.adoptRetirementFence({ ...issued.fence, retirementIntentId: "other" }, {
        owner: successor,
        leaderEpoch: "epoch-three",
      }),
      (error) => isAdmissionError(error, "authority-changed"),
    );
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("Ambiguous publication recovers admissions and closure but never reissues deletion", () => {
  const leaseTemp = createTempPath();
  const closureTemp = createTempPath();
  const fenceTemp = createTempPath();
  try {
    let leaseRenameCount = 0;
    const ambiguousLease = createLedger({
      path: leaseTemp.path,
      getNowMs: () => 55,
      publishRename(sourcePath, destinationPath) {
        leaseRenameCount += 1;
        renameSync(sourcePath, destinationPath);
        throw new Error("lost publication acknowledgement");
      },
    });
    assert.throws(
      () => ambiguousLease.acquireAdmission({
        operationId: "ambiguous-lease",
        operationKind: "journal.append",
        scope: { kind: "target", target },
      }),
      (error) => isAdmissionError(error, "publication-unknown"),
    );
    assert.equal(leaseRenameCount, 1);
    const recoveredLease = createLedger({
      path: leaseTemp.path,
      getNowMs: () => 99,
    }).acquireAdmission({
      operationId: "ambiguous-lease",
      operationKind: "journal.append",
      scope: { kind: "target", target },
    });
    assert.equal(recoveredLease.kind, "acquired");
    assert.equal(recoveredLease.resumed, true);
    assert.equal(recoveredLease.lease.acquiredAtMs, 55);

    const ambiguousClosure = createLedger({ path: closureTemp.path, getNowMs: () => 66,
      publishRename(sourcePath, destinationPath) {
        renameSync(sourcePath, destinationPath);
        throw new Error("lost closure acknowledgement");
      } });
    assert.throws(() => ambiguousClosure.acquireJournalWriterClosure({ operationId: "closure:lost-ack",
      recoveryKey: "journal:work", requestedAtMs: 60 }),
    error => isAdmissionError(error, "publication-unknown"));
    const recoveredClosure = createLedger({ path: closureTemp.path, getNowMs: () => 99 })
      .acquireJournalWriterClosure({ operationId: "closure:lost-ack", recoveryKey: "journal:work",
        requestedAtMs: 60 });
    assert.equal(recoveredClosure.kind, "acquired");
    if (recoveredClosure.kind === "acquired") {
      assert.equal(recoveredClosure.resumed, true);
      assert.equal(recoveredClosure.fence.acquiredAtMs, 66);
    }

    let fenceRenameCount = 0;
    const ambiguousFenceLedger = createLedger({
      path: fenceTemp.path,
      getNowMs: () => 77,
      publishRename(sourcePath, destinationPath) {
        fenceRenameCount += 1;
        renameSync(sourcePath, destinationPath);
        if (fenceRenameCount === 2) {
          throw new Error("lost deletion-phase acknowledgement");
        }
      },
    });
    const fenced = acquireFence(ambiguousFenceLedger);
    assert.throws(
      () => ambiguousFenceLedger.issueDeletionPermit(fenced),
      (error) => isAdmissionError(error, "publication-unknown"),
    );
    const recoveredFence = createLedger({ path: fenceTemp.path });
    const noSecondPermit = recoveredFence.issueDeletionPermit(fenced);
    assert.equal(noSecondPermit.kind, "already-issued");
    assert.equal(noSecondPermit.fence.phase, "deletion-issued");
  } finally {
    rmSync(leaseTemp.dir, { recursive: true, force: true });
    rmSync(closureTemp.dir, { recursive: true, force: true });
    rmSync(fenceTemp.dir, { recursive: true, force: true });
  }
});

interface RaceResult {
  action: "admission" | "fence";
  kind: "acquired" | "blocked";
  reason?: string;
}

function runRaceParticipant(input: {
  path: string;
  readyPath: string;
  startPath: string;
  action: "admission" | "fence";
  operationId: string;
  stateProfile?: string;
}): Promise<RaceResult> {
  const moduleUrl = new URL("../lib/workspace-admission.ts", import.meta.url).href;
  const processIdentityUrl = new URL("../lib/process-identity.ts", import.meta.url).href;
  const source = `
    import { existsSync, writeFileSync } from "node:fs";
    import { createTelegramWorkspaceAdmissionLedger, getTelegramWorkspaceAdmissionPhase } from ${JSON.stringify(moduleUrl)};
    import { getTelegramProcessBirthIdentity } from ${JSON.stringify(processIdentityUrl)};
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const owner = { processId: process.pid, processBirthId: getTelegramProcessBirthIdentity(process.pid, Date.now()) };
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: process.env.LEDGER_PATH,
      stateProfile: ${JSON.stringify(input.stateProfile) ?? "undefined"},
      profileKey: ${JSON.stringify(input.stateProfile === undefined ? profileKey : createTelegramWorkspaceAdmissionProfileKey({ profileName: input.stateProfile, botToken: "root-test-token" }))}, owner });
    writeFileSync(process.env.READY_PATH, "ready");
    while (!existsSync(process.env.START_PATH)) sleep(2);
    const action = process.env.ACTION;
    const request = { operationId: process.env.OPERATION_ID, operationKind: "journal.append", scope: { kind: "target", target: ${JSON.stringify(target)} } };
    const fence = { operationId: process.env.OPERATION_ID, retirementIntentId: "intent-race", bindingKey: "binding-race", slot: "A", target: ${JSON.stringify(target)}, leaderEpoch: "epoch-race", retirementRequestedAtMs: 1 };
    const phase = getTelegramWorkspaceAdmissionPhase(ledger);
    let result;
    if (!phase) result = action === "admission" ? ledger.acquireAdmission(request) : ledger.acquireRetirementFence(fence);
    else if (action !== "admission") result = await ledger.acquireFenceWhenCurrent(fence, () => true);
    else {
      let calls = 0;
      await phase(ports => { calls++; result = ports.acquireAdmission(request); }, () => true);
      if (calls !== 1) throw new Error("Admission must enter once");
    }
    process.stdout.write(JSON.stringify({ action, kind: result.kind, reason: result.reason }));
    if (result.kind === "acquired") sleep(250);
  `;
  return runNodeEval(source, {
    env: {
      LEDGER_PATH: input.path,
      READY_PATH: input.readyPath,
      START_PATH: input.startPath,
      ACTION: input.action,
      OPERATION_ID: input.operationId,
    },
  }).then(({ code, stdout, stderr }) => {
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as RaceResult;
  });
}

async function waitForFiles(paths: string[]): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (paths.every((path) => existsSync(path))) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for race participants");
}

test("Cross-process admission and retirement contenders serialize without overlap", async () => {
  const temp = createTempPath();
  const readyAdmission = join(temp.dir, "ready-admission");
  const readyFence = join(temp.dir, "ready-fence");
  const startPath = join(temp.dir, "start");
  try {
    const admission = runRaceParticipant({
      path: temp.path,
      readyPath: readyAdmission,
      startPath,
      action: "admission",
      operationId: "race-admission",
    });
    const fence = runRaceParticipant({
      path: temp.path,
      readyPath: readyFence,
      startPath,
      action: "fence",
      operationId: "race-fence",
    });
    await waitForFiles([readyAdmission, readyFence]);
    writeFileSync(startPath, "start");
    const results = await Promise.all([admission, fence]);
    assert.equal(results.filter((result) => result.kind === "acquired").length, 1);
    assert.equal(results.filter((result) => result.kind === "blocked").length, 1);
    assert.match(
      results.find((result) => result.kind === "blocked")?.reason ?? "",
      /^(admission-active|retirement-fenced)$/u,
    );
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});

test("A stopped process loses local turn protection but another writer cannot settle its Bot API request", async () => {
  const temp = createTempPath();
  try {
    const moduleUrl = new URL("../lib/workspace-admission.ts", import.meta.url).href;
    const processIdentityUrl = new URL("../lib/process-identity.ts", import.meta.url).href;
    const source = `
      import { createTelegramWorkspaceAdmissionLedger } from ${JSON.stringify(moduleUrl)};
      import { getTelegramProcessBirthIdentity } from ${JSON.stringify(processIdentityUrl)};
      const owner = { processId: process.pid, processBirthId: getTelegramProcessBirthIdentity(process.pid, Date.now()) };
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: process.env.LEDGER_PATH, stateProfile: "default", profileKey: ${JSON.stringify(rootProfileKey)}, owner });
      const target = ${JSON.stringify(target)};
      if (ledger.acquireActiveTurn(target).kind !== "acquired") throw new Error("turn refused");
      const result = ledger.acquireAdmission({ operationId: "crashed-admission", operationKind: "api.sendMessage", scope: { kind: "target", target } });
      process.stdout.write(JSON.stringify(result));
    `;
    const child = await runNodeEval(source, { env: { LEDGER_PATH: temp.path } });
    assert.equal(child.code, 0, child.stderr);
    assert.equal((JSON.parse(child.stdout) as { kind: string }).kind, "acquired");

    const currentOwner = {
      processId: process.pid,
      processBirthId: getTelegramProcessBirthIdentity(process.pid, Date.now()),
    };
    const recovered = createTelegramWorkspaceAdmissionLedger({
      path: temp.path, stateProfile: "default", profileKey: rootProfileKey, owner: currentOwner,
    });
    const [turn, send] = recovered.read().leases;
    assert.equal(turn?.operationKind, "turn.active");
    assert.equal(send?.operationKind, "api.sendMessage");
    const before = readFileSync(temp.path);
    const connect = () => assertTelegramConnectionAdmission(readTelegramRuntimeState(temp.path).profiles, { selected: "default" });
    assert.throws(connect, /unresolved admission/);
    assert.equal(recovered.hasActiveTurn(target), false);
    assert.deepEqual(readFileSync(temp.path), before);
    const other = recovered.acquireActiveTurn({ ...target, threadId: target.threadId + 1 });
    assert.equal(other.kind, "acquired");
    await other.release();
    assert.deepEqual(recovered.read().leases, [send]);
    assert.throws(connect, /unresolved admission/);
    assert.throws(() => recovered.releaseAdmission(send!), /lease owner authority/);
    const result = recovered.acquireRetirementFence({
      operationId: "post-crash-fence",
      retirementIntentId: "post-crash-intent",
      bindingKey: "post-crash-binding",
      slot: "A",
      target,
      leaderEpoch: 1,
      retirementRequestedAtMs: 1,
    });
    assert.equal(result.kind, "blocked");
    assert.deepEqual(recovered.read().leases, [send]);
  } finally {
    rmSync(temp.dir, { recursive: true, force: true });
  }
});
