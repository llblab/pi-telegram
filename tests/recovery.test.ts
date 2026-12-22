/**
 * Regression tests for Telegram runtime storage housekeeping
 * Zones: filesystem diagnostics, session journal ownership
 * Covers legacy recovery-folder removal and orphaned session journal sweeps
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { sweepFromPeer } from "./fixtures/workspace.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createTelegramLockRuntime, tryTelegramSqliteTransaction, withTelegramRuntimeStateTransaction } from "../lib/locks.ts";
import { readTelegramSyncBlockTotals } from "../lib/loop-lag.ts";

import {
  removeTelegramLegacyRecoveryStorage,
  createTelegramSessionFolderSweeper,
} from "../lib/recovery.ts";
import {
  createTelegramJournalSourceSerialization, getTelegramJournalFamilyMutexPath,
  createTelegramUpdateJournalStore,
  createTelegramUpdateJournalBindingKey,
  createTelegramUpdateJournalBotIdentity,
  createTelegramUpdateJournalEntryDigest,
  decodeTelegramTextInputSourceJournalCandidate,
  discoverTelegramSessionJournalPaths,
} from "../lib/journal.ts";

const getBotIdentity = () => createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" });

function unboundFamily(path: string, profileName = "work") {
  return createTelegramUpdateJournalStore({ path, profileName, botIdentity: getBotIdentity() });
}

function sweepPorts(dir: string) {
  return {
    getBotIdentity,
    withOwnedTransport: <T>(operation: () => T) => operation(),
    serialize: createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite")),
  };
}

function createRuntimePaths(): { dir: string } {
  return { dir: mkdtempSync(join(tmpdir(), "pi-telegram-recovery-")) };
}

test("Legacy recovery folders are removed from the runtime root and session folders only", () => {
  const paths = createRuntimePaths();
  try {
    const sessionRecovery = join(paths.dir, "sessions", "session-a", "recovery");
    mkdirSync(join(paths.dir, "recovery", "1-2-x"), { recursive: true });
    writeFileSync(join(paths.dir, "recovery", "1-2-x", "owners.json"), "{truncated");
    mkdirSync(sessionRecovery, { recursive: true });
    writeFileSync(join(paths.dir, "sessions", "session-a", "journal.0123456789abcdef.json"), "{}");
    writeFileSync(join(paths.dir, "recovery-note"), "kept");
    assert.deepEqual(removeTelegramLegacyRecoveryStorage(paths.dir).sort(), [join(paths.dir, "recovery"), sessionRecovery].sort());
    assert.equal(existsSync(join(paths.dir, "recovery")), false);
    assert.equal(existsSync(sessionRecovery), false);
    assert.equal(readFileSync(join(paths.dir, "sessions", "session-a", "journal.0123456789abcdef.json"), "utf8"), "{}");
    assert.equal(readFileSync(join(paths.dir, "recovery-note"), "utf8"), "kept");
    assert.deepEqual(removeTelegramLegacyRecoveryStorage(paths.dir), [], "Idempotent");
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

function protectedCandidate(path: string): string {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "123:recovery-fixture", botId: 123 });
  const entry = { updateId: 1, update: { update_id: 1, message: { message_id: 11,
    from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, message_thread_id: 9, text: "Original A" } },
    preApprovalExcluded: false, admittedAtMs: 1, state: "pending" as const };
  const serialized = JSON.stringify({ version: 5, revision: 1, acceptedThroughUpdateId: 1, profile: "work", botIdentity,
    entries: [{ ...entry, privateTextInput: {
      source: { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity }),
        tokenSha256: botIdentity.tokenSha256, updateId: 1 },
      expectedSource: createTelegramUpdateJournalEntryDigest(entry), requestNonce: "a".repeat(32), operatorUserId: 7,
      target: { chatId: 7, threadId: 9 }, receiver: { instanceId: "original-a", processId: process.pid,
        processBirthId: `${process.pid}:fixture-birth`, sessionGeneration: 1, sessionId: "original-a",
        bindingKey: "workspace:original-a", deliveryGeneration: "original-generation" },
    } }] });
  assert.equal(decodeTelegramTextInputSourceJournalCandidate(serialized, path).entries[0]!.privateTextInput!.requestNonce, "a".repeat(32));
  return serialized;
}

function retainedTree(directory: string): unknown[] {
  return readdirSync(directory).sort().map(name => {
    const path = join(directory, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, mode: stat.mode,
      value: stat.isDirectory() ? retainedTree(path) : readFileSync(path).toString("hex") };
  });
}

for (const shape of ["protected-v5", "malformed-v5", "torn", "unmarked", "segments-only", "retained-only", "empty"] as const)
test(`Private session sweep hold preserves all family history (${shape})`, () => {
  const paths = createRuntimePaths();
  try {
    const sessions = join(paths.dir, "sessions"), folder = join(sessions, "original-a");
    const path = join(folder, "journal.0123456789abcdef.work.json");
    mkdirSync(folder, { recursive: true });
    if (shape === "protected-v5") writeFileSync(path, protectedCandidate(path));
    if (shape === "malformed-v5") writeFileSync(path, '{"version":5,"unknown":true}');
    if (shape === "torn") writeFileSync(path, '{"ver');
    if (shape === "unmarked") writeFileSync(path, '{}');
    if (shape !== "empty") {
      const residue = `${path}${shape === "retained-only" ? ".retained" : ".segments"}`;
      mkdirSync(residue);
      writeFileSync(join(residue, "unknown.json"), "unclassified original bytes");
    }
    const before = retainedTree(sessions);
    let now = 0, kept = ["original-a"];
    const deps: Parameters<typeof createTelegramSessionFolderSweeper>[0] = { ...sweepPorts(paths.dir), getSessionsDir: () => sessions,
      getProfileName: () => "work", getKeptSessionIds: () => kept, getNowMs: () => now, intervalMs: 1,
      preserveJournalFamilies: true };
    const sweeper = createTelegramSessionFolderSweeper(deps);
    assert.deepEqual(sweeper.sweep(), []);
    assert.deepEqual(retainedTree(sessions), before);
    kept = []; now = 10_000_000; delete deps.preserveJournalFamilies;
    assert.deepEqual(sweeper.sweep(), [], "Losing keep-set, time or the mutable option cannot release the hold");
    assert.deepEqual(retainedTree(sessions), before, "No snapshot, orphan residue, namespace or inode may be removed/recreated");
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("Private session sweep hold is captured once and does not invoke observation ports", () => {
  let reads = 0, observations = 0;
  const unexpected = (): never => { observations++; throw new Error("held sweep observed a port"); };
  const deps: Parameters<typeof createTelegramSessionFolderSweeper>[0] = {
    withOwnedTransport: unexpected, serialize: unexpected, getBotIdentity: unexpected,
    getSessionsDir: unexpected, getProfileName: unexpected, getKeptSessionIds: unexpected, getNowMs: unexpected,
    get preserveJournalFamilies(): true | undefined { reads++; return reads === 1 ? true : undefined; },
  };
  const sweeper = createTelegramSessionFolderSweeper(deps);
  assert.doesNotThrow(() => assert.deepEqual(sweeper.sweep(), []));
  assert.doesNotThrow(() => assert.deepEqual(sweeper.sweep(), []));
  assert.equal(reads, 1); assert.equal(observations, 0);
});

test("Private session sweep hold rejects nonliteral runtime options before cleanup", () => {
  let observations = 0;
  const unexpected = (): never => { observations++; throw new Error("invalid hold observed a port"); };
  for (const value of [false, null, 0, 1, "true", {}, () => true]) {
    assert.throws(() => createTelegramSessionFolderSweeper({ getSessionsDir: unexpected, getProfileName: unexpected,
      getKeptSessionIds: unexpected, preserveJournalFamilies: value } as unknown as Parameters<typeof createTelegramSessionFolderSweeper>[0]),
    /preservation must be true or omitted/u);
  }
  assert.equal(observations, 0);
});

test("Private session sweep hold is not a durable pin or authority over a separate default sweeper", () => {
  const paths = createRuntimePaths();
  try {
    const sessions = join(paths.dir, "sessions"), folder = join(sessions, "original-a");
    const path = join(folder, "journal.0123456789abcdef.work.json");
    unboundFamily(path).appendBatch([{ update_id: 1 }]);
    const unsupported = join(folder, "journal.ffffffffffffffff.work.json");
    const candidate = protectedCandidate(unsupported);
    writeFileSync(unsupported, candidate);
    const deps: Parameters<typeof createTelegramSessionFolderSweeper>[0] = {
      ...sweepPorts(paths.dir), getSessionsDir: () => sessions, getProfileName: () => "work", getKeptSessionIds: () => [], getNowMs: () => 1 };
    const held = createTelegramSessionFolderSweeper({ ...deps, preserveJournalFamilies: true });
    assert.deepEqual(held.sweep(), []); assert.ok(existsSync(path));
    const defaultSweeper = createTelegramSessionFolderSweeper(deps);
    deps.preserveJournalFamilies = true;
    assert.ok(defaultSweeper.sweep().includes(path), "A later option cannot retrofit an already-created default sweeper"); assert.equal(existsSync(path), false);
    assert.equal(readFileSync(unsupported, "utf8"), candidate, "Unsupported custody is not an empty family");
    assert.deepEqual(held.sweep(), [], "A held no-op cannot infer, repair or recreate historical source data");
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

for (const phase of ["offered", "accepted"] as const)
test(`Peer sweep preserves unbound ${phase} handoff custody until exact settlement`, () => {
  const { dir } = createRuntimePaths();
  try {
    const folder = join(dir, "sessions", "unbound");
    const path = join(folder, "journal.0123456789abcdef.work.json");
    const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" });
    const open = (file = path) => createTelegramUpdateJournalStore({ path: file, profileName: "work", botIdentity });
    const other = join(folder, "journal.aaaaaaaaaaaaaaaa.work.json");
    open(other).appendBatch([{ update_id: 3 }]);
    const journal = open();
    journal.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    const owner = { instanceId: "donor", processId: process.pid, processBirthId: "donor-birth", sessionGeneration: 1 };
    const group = { queueKind: "prompt" as const, receiptId: "group", sourceUpdateIds: [1, 2] };
    const expectedOwner = journal.markQueued({ ...group, owner }).queueOwner!;
    const input = { ...group, expectedOwner, handoffToken: "a".repeat(32),
      recipientOwner: { ...owner, instanceId: "recipient", processId: process.pid + 1, processBirthId: "recipient-birth" } };
    journal.offerQueuedHandoff(input);
    const accepted = phase === "accepted" ? journal.acceptQueuedHandoff(input) : undefined;
    const before = journal.read().entries;
    const removed = sweepFromPeer(dir);
    assert.ok(removed.includes(other));
    assert.ok(!removed.includes(path));
    assert.deepEqual(open().read().entries, before);
    if (accepted) {
      assert.throws(() => journal.cancelQueuedHandoff(input), /stale/);
      journal.completeQueued([{ ...group, queueOwner: accepted.queueOwner }]);
    } else journal.cancelQueuedHandoff(input);
    assert.ok(sweepFromPeer(dir).includes(path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const writer of ["serialized", "independent"] as const)
test(`Session sweep cannot remove a staged ${writer} publication`, () => {
  const { dir } = createRuntimePaths();
  try {
    const sessions = join(dir, "sessions"), family = join(sessions, "unbound", "journal.0123456789abcdef.work.json");
    const ports = sweepPorts(dir);
    // Pause publication until a separate, actually elected fixture owner has finished its sweep.
    const sweep = () => sweepFromPeer(dir);
    let stage: string | undefined;
    const store = createTelegramUpdateJournalStore({
      path: family, profileName: "work", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" }),
      ...(writer === "serialized" ? { withSourceSerialization: ports.serialize } : {}),
      onPublicationBoundary(phase, path) {
        if (phase !== "after-write-before-rename" || !path.includes(".segments")) return;
        const name = readdirSync(dirname(family)).find(name => name.endsWith(".tmp"));
        assert.ok(name, "Writer stages in the unbound session whose family will be swept");
        stage = join(dirname(family), name);
        assert.equal(tryTelegramSqliteTransaction(getTelegramJournalFamilyMutexPath(family), () => assert.fail("Family exclusion missing")).acquired, false);
        assert.equal(tryTelegramSqliteTransaction(join(dir, "runtime", "journals.mutex.sqlite"), () => assert.fail("Source exclusion missing")).acquired, false);
        assert.deepEqual(sweep(), []);
      },
    });
    store.appendBatch([{ update_id: 1 }], 1);
    assert.deepEqual(store.appendBatch([{ update_id: 2 }], 2).addedUpdateIds, [2]);
    assert.ok(stage);
    assert.deepEqual(store.read().entries.map(e => e.updateId), [1, 2]);
    assert.equal(existsSync(stage), false, "Successful rename consumed its exclusive temporary file");
    writeFileSync(stage, "independent uncommitted residue", { mode: 0o600 });
    assert.ok(sweep().includes(family), "The unbound family is still eligible after publication");
    assert.equal(readFileSync(stage, "utf8"), "independent uncommitted residue");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const change of ["offer", "rebind", "corrupt"] as const)
test(`Sweep rechecks unbound custody after unlocked preflight (${change})`, () => {
  const { dir } = createRuntimePaths();
  try {
    const sessions = join(dir, "sessions"), folder = join(sessions, "unbound");
    const path = join(folder, "journal.0123456789abcdef.work.json");
    const sibling = join(folder, "journal.ffffffffffffffff.work.json");
    const journal = unboundFamily(path);
    journal.appendBatch([{ update_id: 1 }]);
    unboundFamily(sibling).appendBatch([{ update_id: 2 }]);
    const owner = { instanceId: "donor", processId: process.pid, processBirthId: "donor-birth", sessionGeneration: 1 };
    const group = { queueKind: "prompt" as const, receiptId: "late", sourceUpdateIds: [1] };
    const expectedOwner = journal.markQueued({ ...group, owner }).queueOwner!;
    let attempts = 0, bound = false;
    const sweep = createTelegramSessionFolderSweeper({ ...sweepPorts(dir),
      getSessionsDir: () => sessions, getProfileName: () => "work", getKeptSessionIds: () => bound ? ["unbound"] : [],
      withOwnedTransport(operation) {
        if (++attempts === 2) {
          if (change === "rebind") bound = true;
          else if (change === "corrupt") writeFileSync(path, "{");
          else journal.offerQueuedHandoff({ ...group, expectedOwner, handoffToken: "a".repeat(32),
            recipientOwner: { ...owner, instanceId: "recipient", processId: process.pid + 1 } });
        }
        return operation();
      },
    });
    const removed = sweep.sweep();
    assert.equal(attempts, 2);
    assert.ok(existsSync(path));
    assert.equal(removed.includes(sibling), !bound);
    if (change === "offer") assert.ok(journal.read().entries[0]?.queueHandoff);
    if (change === "corrupt") assert.equal(readFileSync(path, "utf8"), "{");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Session sweep skips busy state and refuses a superseded leader without observing eligibility", () => {
  const { dir } = createRuntimePaths();
  try {
    const sessions = join(dir, "sessions"), folder = join(sessions, "orphan"), statePath = join(dir, "state.json");
    mkdirSync(folder, { recursive: true });
    const lock = createTelegramLockRuntime({ statePath, instanceId: "leader" });
    assert.ok(lock.acquire({ cwd: "/repo" }).ok);
    let observations = 0;
    const sweeper = createTelegramSessionFolderSweeper({
      withOwnedTransport: lock.withOwnedTransport, serialize: sweepPorts(dir).serialize, getBotIdentity,
      getSessionsDir: () => sessions, getProfileName: () => "default",
      getKeptSessionIds() { observations++; return []; }, intervalMs: 0,
    });
    const waits = () => readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0;
    const before = waits();
    withTelegramRuntimeStateTransaction(join(dir, "state.json"), () => assert.deepEqual(sweeper.sweep(), []));
    assert.equal(waits(), before);
    lock.release();
    assert.deepEqual(sweeper.sweep(), []);
    assert.equal(observations, 0);
    assert.ok(existsSync(folder));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Session sweep samples eligibility under the owned source guard and refuses changed scope", () => {
  const { dir } = createRuntimePaths();
  try {
    const sessions = join(dir, "sessions"), folder = join(sessions, "orphan");
    const file = join(folder, "journal.0123456789abcdef.work.json");
    mkdirSync(folder, { recursive: true });
    unboundFamily(file).appendBatch([{ update_id: 1 }]);
    let owned = false, inside = false, profile = "work", drift = false, kept = true, reads = 0;
    const { serialize } = sweepPorts(dir);
    const sweep = createTelegramSessionFolderSweeper({ serialize, intervalMs: 0, getBotIdentity,
      getSessionsDir: () => sessions, getProfileName: () => profile,
      withOwnedTransport(operation) {
        if (!owned) return undefined;
        inside = true;
        try { return operation(); } finally { inside = false; }
      },
      getKeptSessionIds() {
        reads++;
        assert.ok(inside);
        assert.equal(tryTelegramSqliteTransaction(join(dir, "runtime", "journals.mutex.sqlite"), () => assert.fail("Source exclusion missing")).acquired, false);
        if (drift) profile = "other";
        return kept ? ["orphan"] : [];
      },
    });
    assert.deepEqual(sweep.sweep(), []);
    assert.equal(reads, 0);
    owned = true;
    assert.deepEqual(sweep.sweep(), []);
    assert.equal(reads, 2);
    kept = false;
    serialize(() => assert.deepEqual(sweep.sweep(), [], "source contention alone must prevent entry"));
    assert.equal(reads, 2);
    drift = true;
    assert.deepEqual(sweep.sweep(), []);
    assert.equal(reads, 3);
    assert.ok(existsSync(file));
    profile = "work"; drift = false;
    assert.equal(tryTelegramSqliteTransaction(getTelegramJournalFamilyMutexPath(file), () =>
      assert.deepEqual(sweep.sweep(), [], "family contention alone protects the snapshot")).acquired, true);
    assert.ok(sweep.sweep().includes(file));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Session sweep retires the guard without letting a paused writer follow the same path", async () => {
  const { dir } = createRuntimePaths();
  const path = join(dir, "sessions", "reused", "journal.0123456789abcdef.work.json");
  unboundFamily(path).appendBatch([{ update_id: 1 }]);
  const previous = getTelegramJournalFamilyMutexPath(path);
  assert.equal(dirname(previous), dirname(path), "A recipient mutex is a sibling, not a directory");
  assert.match(previous.slice(path.length), /^\.[\da-f-]{36}\.mutex\.sqlite$/u);
  const fixture = `
    import { createTelegramUpdateJournalStore, createTelegramUpdateJournalBotIdentity } from ${JSON.stringify(new URL("../dist/lib/journal.js", import.meta.url).href)};
    const writer = createTelegramUpdateJournalStore({ path: ${JSON.stringify(path)}, profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" }) });
    process.on("message", updateId => {
      try { writer.appendBatch([{ update_id: updateId }]); process.send("unexpected-append"); }
      catch (error) { process.send(error.code); }
      if (updateId === 3) process.disconnect();
    });
    process.send(writer.read().entries.map(entry => entry.updateId));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", fixture], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const deadline = AbortSignal.timeout(10_000);
  const exit = once(child, "exit");
  try {
    assert.deepEqual((await once(child, "message", { signal: deadline }))[0], [1]);
    assert.ok(sweepFromPeer(dir).includes(dirname(path)));
    assert.ok(!existsSync(previous));
    let reply = once(child, "message", { signal: deadline });
    child.send(2);
    assert.equal((await reply)[0], "conflict");
    assert.ok(!existsSync(dirname(path)), "A retired writer may not recreate the session or its mutex");
    const successor = unboundFamily(path);
    successor.appendBatch([{ update_id: 4 }]);
    assert.notEqual(getTelegramJournalFamilyMutexPath(path), previous);
    reply = once(child, "message", { signal: deadline });
    child.send(3);
    assert.equal((await reply)[0], "conflict");
    assert.deepEqual(await Promise.race([exit, once(deadline, "abort").then(() => assert.fail("Writer did not exit"))]), [0, null]);
    assert.deepEqual(successor.read().entries.map(entry => entry.updateId), [4]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Session sweep reclaims guard-only residue without accumulating service locks", () => {
  const { dir } = createRuntimePaths();
  try {
    const sessions = join(dir, "sessions"), runtime = join(dir, "runtime");
    const sweep = createTelegramSessionFolderSweeper({ ...sweepPorts(dir), getSessionsDir: () => sessions,
      getProfileName: () => "work", getKeptSessionIds: () => [], intervalMs: 0 });
    for (let i = 0; i < 8; i++) {
      const folder = join(sessions, `disposable-${i}`), base = join(folder, "journal.0123456789abcdef.work.json");
      assert.throws(() => unboundFamily(base).appendBatch([{ update_id: 1 }], undefined, () => false), /authority is no longer current/);
      const guard = getTelegramJournalFamilyMutexPath(base);
      assert.ok(existsSync(guard));
      assert.ok(!existsSync(base));
      if (i === 0) {
        const competing = `${base}.00000000-0000-4000-8000-000000000001.mutex.sqlite`;
        assert.equal(tryTelegramSqliteTransaction(competing, () => {}).acquired, true);
        assert.equal(discoverTelegramSessionJournalPaths({ directory: dir, profileName: "work" }).complete, false);
        assert.deepEqual(sweep.sweep(), [], "Ambiguous guard generations cannot be retired");
        assert.ok(existsSync(guard) && existsSync(competing));
        rmSync(competing);
      }
      assert.ok(sweep.sweep().includes(folder));
    }
    assert.deepEqual(readdirSync(sessions), []);
    assert.deepEqual(readdirSync(runtime), ["journals.mutex.sqlite"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Session sweeper removes unbound current-profile journals and empty folders only", () => {
  const paths = createRuntimePaths();
  try {
    const sessions = join(paths.dir, "sessions");
    const family = (session: string, profileSuffix = "") => {
      mkdirSync(join(sessions, session, `journal.0123456789abcdef${profileSuffix}.json.segments`), { recursive: true });
      unboundFamily(join(sessions, session, `journal.0123456789abcdef${profileSuffix}.json`), profileSuffix.slice(1) || "default").appendBatch([{ update_id: 1 }]);
    };
    family("bound"); family("unbound"); family("shared"); family("shared", ".other"); family("live");
    const polling = join(sessions, "host", "inbox.json");
    unboundFamily(polling, "default").appendBatch([{ update_id: 1 }], 1);
    assert.equal(getTelegramJournalFamilyMutexPath(polling), `${polling}.mutex.sqlite`);
    const unexpected = join(sessions, "unknown", "journal.0123456789abcdef.json");
    mkdirSync(unexpected, { recursive: true });
    writeFileSync(join(unexpected, "unrelated"), "keep");
    mkdirSync(join(sessions, "%61"), { recursive: true });
    let now = 0, kept: (string | undefined)[] = ["bound", "live", undefined];
    const sweeper = createTelegramSessionFolderSweeper({ ...sweepPorts(paths.dir), getSessionsDir: () => sessions, getProfileName: () => "default",
      getKeptSessionIds: () => kept, getNowMs: () => now, intervalMs: 1000 });
    const removed = sweeper.sweep();
    assert.ok(existsSync(join(unexpected, "unrelated")));
    assert.deepEqual(readdirSync(sessions).sort(), ["%61", "bound", "host", "live", "shared", "unknown"].sort(),
      "Unbound recipient folder removed; polling and noncanonical folders untouched");
    assert.ok(existsSync(`${polling}.mutex.sqlite`));
    const shared = join(sessions, "shared"), other = "journal.0123456789abcdef.other.json";
    assert.deepEqual(readdirSync(shared).sort(), [other, getTelegramJournalFamilyMutexPath(join(shared, other)).slice(shared.length + 1), `${other}.segments`].sort(),
      "Another profile's family keeps the shared folder");
    assert.ok(removed.includes(join(sessions, "unbound")));
    kept = ["live"];
    now = 500;
    assert.deepEqual(sweeper.sweep(), [], "Throttled between sweeps");
    now = 1000;
    sweeper.sweep();
    assert.deepEqual(readdirSync(sessions).sort(), ["%61", "host", "live", "shared", "unknown"].sort(), "A session that lost its slot is swept later");
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});
