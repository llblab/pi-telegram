/**
 * Regression tests for Telegram runtime JSONL diagnostics log
 * Covers session-local reset, scope changes, append-only event evidence, and collapsed failure runs
 * Zones: telegram diagnostics, test infrastructure
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { runNodeEval } from "./fixtures/node-eval.ts";
import { createTelegramRuntimeStorageGate, createTelegramLockRuntime, withTelegramRuntimeStateTransaction, TelegramFileTransactionBusyError } from "../lib/locks.ts";
import { resolveTelegramRuntimeLogPath, resolveTelegramPreviousSharedRuntimeLogPath, resolveTelegramRuntimeDir } from "../lib/paths.ts";
import {
  createTelegramFailureRunLog,
  createTelegramRuntimeJsonlLog,
  createTelegramRuntimeDiagnosticsRuntime,
  getTelegramFailureSignature,
} from "../lib/logging.ts";

function logFiles(dir: string) {
  return { path: join(dir, "logs.jsonl"), previousPath: join(dir, "logs._prev.jsonl") };
}

async function readJsonl(path: string): Promise<unknown[]> {
  const text = await readFile(path, "utf8");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

function createScopedDiagnosticsFixture(isStorageReady?: () => boolean, onUpdate?: () => void,
  onPublish?: (isCurrent: () => boolean) => Promise<void>) {
  const callbacks: Array<() => void> = [], cleared: unknown[] = [];
  const scope: { ctx: { id: string } | undefined; generation: number } = { ctx: { id: "old" }, generation: 1 };
  const counts = { projections: 0, publications: 0, statusUpdates: 0 };
  const diagnostics = createTelegramRuntimeDiagnosticsRuntime<{ id: string }>({
    isStorageReady,
    snapshotTimer: {
      setTimer(callback) { callbacks.push(callback); return { unref() {} }; },
      clearTimer(handle) { cleared.push(handle); },
    },
  });
  diagnostics.bindStatus({
    instanceId: "fixture",
    session: {
      get: () => scope.ctx, getGeneration: () => scope.generation,
      isCurrent: (ctx, generation = scope.generation) => ctx === scope.ctx && generation === scope.generation,
    },
    updateStatus() { counts.statusUpdates += 1; onUpdate?.(); },
    getStatusState() {
      counts.projections += 1;
      return { pollingActive: false, pendingDispatch: false, compactionInProgress: false,
        activeToolExecutions: 0, pendingModelSwitch: false, queuedItems: [], recentRuntimeEvents: [] };
    },
    getStatusLines: options => [options?.verbose ? "fixture full status" : "fixture compact status"],
    async persistSnapshot(_snapshot, isCurrent) { counts.publications += 1; await onPublish?.(isCurrent); },
  });
  return { callbacks, cleared, scope, counts, diagnostics };
}

test("Storage admission rechecks readiness after a reentrant status update", () => {
  let ready = true;
  const f = createScopedDiagnosticsFixture(() => ready, () => { ready = false; });
  f.diagnostics.onSessionStart();
  f.diagnostics.updateStatus(f.scope.ctx!);
  assert.deepEqual(f.counts, { statusUpdates: 1, projections: 0, publications: 0 });
});

test("Storage admission keeps early and refused diagnostics in memory without publishing status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-admit-")), previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const root = join(dir, "tmp", "pi-telegram"), gate = createTelegramRuntimeStorageGate(() => root);
    const f = createScopedDiagnosticsFixture(gate.isReady);
    const denied = async () => {
      f.diagnostics.recordRuntimeEvent("telegram", "memory-only");
      f.diagnostics.updateStatus(f.scope.ctx!);
      assert.deepEqual(f.diagnostics.getStatusLines(), []);
      f.diagnostics.scheduleSnapshotPersist();
      await nextTurn();
      assert.equal(f.callbacks.length, 0);
      assert.deepEqual(f.counts, { projections: 0, publications: 0, statusUpdates: 0 });
      assert.throws(gate.assertReady, /not ready/);
      assert.equal(existsSync(resolveTelegramRuntimeLogPath(dir)), false);
    };
    await denied();
    assert.deepEqual(await readdir(dir), []);
    f.diagnostics.onSessionStart();
    await mkdir(join(root, "runtime"), { recursive: true, mode: 0o700 });
    const conflict = join(root, "runtime", "state.json");
    await writeFile(conflict, "other", { mode: 0o600 });
    await writeFile(join(root, "state.json"), "first", { mode: 0o600 });
    const attempt = gate.prepare();
    assert.equal(gate.prepare(), attempt);
    await assert.rejects(attempt, /Unresolved/);
    await denied();
    assert.equal(f.diagnostics.events.getEvents().length, 2);
    await rm(conflict);
    await gate.prepare();
    gate.assertReady();
    assert.equal(await readFile(conflict, "utf8"), "first");
    f.diagnostics.recordRuntimeEvent("telegram", "after-ready");
    await nextTurn();
    assert.equal(f.callbacks.length, 1);
    const rows = await readJsonl(resolveTelegramRuntimeLogPath(dir));
    assert.equal(rows.length, 1);
    assert.match(JSON.stringify(rows), /after-ready/);
    await f.diagnostics.onSessionShutdown();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

for (const succession of ["replace", "same-context-generation", "clear"] as const) {
  test(`Diagnostics captures exact session before reading a deferred projection (${succession})`, async () => {
    const f = createScopedDiagnosticsFixture();
    f.diagnostics.onSessionStart();
    f.diagnostics.scheduleSnapshotPersist();
    if (succession === "replace") f.scope.ctx = { id: "new" };
    else if (succession === "same-context-generation") f.scope.generation += 1;
    else f.scope.ctx = undefined;
    f.callbacks.shift()!();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.counts, { projections: 0, publications: 0, statusUpdates: 0 });
    if (succession !== "clear") {
      f.diagnostics.scheduleSnapshotPersist();
      f.callbacks.shift()!();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.counts.publications, 1, "A successor requires its own fresh request");
    }
    await f.diagnostics.onSessionShutdown();
  });
}

test("Diagnostics shutdown revokes an in-flight publication before draining it", async () => {
  const entered = Promise.withResolvers<() => boolean>(), finish = Promise.withResolvers<void>();
  const f = createScopedDiagnosticsFixture(undefined, undefined, current => {
    entered.resolve(current);
    return finish.promise;
  });
  f.diagnostics.onSessionStart();
  f.diagnostics.scheduleSnapshotPersist();
  f.callbacks.shift()!();
  const current = await entered.promise;
  assert.ok(current());
  let drained = false;
  const shutdown = f.diagnostics.onSessionShutdown().then(() => { drained = true; });
  f.diagnostics.onSessionStart();
  await nextTurn();
  assert.equal(current(), false);
  assert.equal(drained, false);
  finish.resolve();
  await shutdown;
  assert.equal(f.counts.publications, 1);
  await f.diagnostics.onSessionShutdown();
});

test("Explicit status cannot bypass diagnostics shutdown ownership", async () => {
  const f = createScopedDiagnosticsFixture();
  f.diagnostics.onSessionStart();
  assert.deepEqual(f.diagnostics.getStatusLines({ verbose: true }), ["fixture full status"]);
  assert.equal(f.counts.projections, 0, "Immediate rendering does not construct the background projection");
  const late = f.callbacks.shift()!;
  await f.diagnostics.onSessionShutdown();
  assert.equal(f.cleared.length, 1);
  late();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.counts.projections, 0, "No deferred read after shutdown");
  assert.equal(f.counts.publications, 0);
  const retired = f.scope.ctx!;
  f.scope.ctx = { id: "new" };
  f.diagnostics.updateStatus(retired);
  assert.equal(f.counts.statusUpdates, 0);
  await f.diagnostics.onSessionShutdown();
});

test("Shared log generations live together in runtime", () => {
  assert.equal(resolveTelegramRuntimeLogPath("/agent"), join("/agent", "tmp", "pi-telegram", "runtime", "logs.jsonl"));
  assert.equal(resolveTelegramPreviousSharedRuntimeLogPath("/agent"), join("/agent", "tmp", "pi-telegram", "runtime", "logs._prev.jsonl"));
  assert.equal(resolveTelegramRuntimeDir("/agent"), join("/agent", "tmp", "pi-telegram", "runtime"));
});

test("Reentrant session replacement cannot project an old diagnostic into the new session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-log-reentry-")), previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const replace = () => { void diagnostics.onSessionShutdown(); diagnostics.onSessionStart(); };
    const { diagnostics, scope } = createScopedDiagnosticsFixture(() => true, replace);
    diagnostics.bindStorage({ getBotToken() { replace(); return undefined; }, getProfileName: () => "replacement",
      canReset: () => true, captureAuthority: () => () => true, commitReset(commit) { commit(); return true; } });
    diagnostics.onSessionStart();
    diagnostics.updateStatus(scope.ctx!);
    diagnostics.recordRuntimeEvent("telegram", "old-session");
    await nextTurn();
    assert.equal(diagnostics.events.getEvents().length, 1);
    assert.equal(existsSync(resolveTelegramRuntimeLogPath(dir)), false);
    await diagnostics.onSessionShutdown();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

for (const transition of ["shutdown", "restart", "reentrant", "current"] as const)
test(`Shared diagnostics retain history without borrowing rotation authority (${transition})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-log-session-")), previous = process.env.PI_CODING_AGENT_DIR;
  const path = resolveTelegramRuntimeLogPath(dir), prior = resolveTelegramPreviousSharedRuntimeLogPath(dir);
  const mutex = join(resolveTelegramRuntimeDir(dir));
  await mkdir(mutex, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(mutex, "logs.jsonl.mutex.sqlite"));
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    await writeFile(path, "x".repeat(5 * 1024 * 1024));
    const { diagnostics, scope } = createScopedDiagnosticsFixture(() => true);
    let profile = "work", commits = 0;
    diagnostics.bindStorage({ getBotToken: () => undefined, getProfileName: () => profile,
      canReset: () => true, captureAuthority: () => () => true,
      commitReset(commit) {
        if (++commits === 1 && transition === "reentrant") void diagnostics.onSessionShutdown();
        commit(); return true;
      } });
    diagnostics.onSessionStart();
    holder.exec("BEGIN EXCLUSIVE");
    diagnostics.updateStatus(scope.ctx!);
    diagnostics.recordRuntimeEvent("telegram", "history");
    await nextTurn();
    // The session store and transport grant can remain current while other shutdown hooks drain.
    if (transition === "shutdown" || transition === "restart") {
      await diagnostics.onSessionShutdown();
      if (transition === "restart") diagnostics.onSessionStart();
    }
    holder.exec("ROLLBACK");
    const end = performance.now() + 1500;
    while (performance.now() < end && !(await readFile(path, "utf8")).includes('"history"'))
      await new Promise(resolve => setTimeout(resolve, 5));
    const contents = await readFile(path, "utf8");
    assert.ok(contents.includes('"history"') && contents.includes('"profile":"work"'));
    assert.equal(existsSync(prior), transition === "current");
    assert.equal(contents.includes("status-scope-change"), transition === "current");
    if (transition === "restart") {
      profile = "other";
      diagnostics.updateStatus(scope.ctx!);
      assert.equal(existsSync(prior), true);
      assert.ok((await readFile(prior, "utf8")).includes('"history"'));
    }
    await diagnostics.onSessionShutdown();
  } finally {
    holder.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Shared JSONL cannot recreate a storage root invalidated before batch entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-log-invalidated-")), previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    let root = join(dir, "tmp", "pi-telegram");
    const gate = createTelegramRuntimeStorageGate(() => root);
    await gate.prepare();
    const diagnostics = createTelegramRuntimeDiagnosticsRuntime({ isStorageReady: gate.isReady });
    diagnostics.recordRuntimeEvent("telegram", "before-drift");
    root = join(dir, "replacement");
    assert.equal(gate.isReady(), false);
    await nextTurn();
    assert.equal(existsSync(resolveTelegramRuntimeLogPath(dir)), false);
    assert.equal(existsSync(root), false);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Shared JSONL reclaims expired capacity before batching and bounds oversized data", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pt-logs-limit-")), path = join(dir, "logs.jsonl");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  try {
    const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), getProfileName: () => "work", captureAuthority: () => undefined });
    const emit = (message: string) => log.record({ at: 1, category: "test", message });
    for (let i = 0; i < 1024; i++) emit("old");
    now = 2000;
    emit("fresh");
    emit("🌍".repeat(1_400_000));
    emit("tail");
    await nextTurn();
    assert.deepEqual((await readJsonl(path) as {message: string}[]).map(row => row.message), ["fresh", "tail"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL retries State contention only before marker entry, never after append", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-logs-state-")), path = join(dir, "logs.jsonl"), statePath = join(dir, "state.json");
  const owner = createTelegramLockRuntime({ statePath, instanceId: "fixture" });
  try {
    assert.ok(owner.acquire({ cwd: dir }).ok);
    let calls = 0;
    const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), getProfileName: () => "work", captureAuthority: () => owner.owns,
      commitReset: commit => owner.withOwnedTransport(() => {
        calls++;
        commit();
        if (calls === 1) throw new TelegramFileTransactionBusyError("after append");
        return true;
      }, "try") === true });
    // Use an undeduplicated marker so replay after callback entry cannot pass as a no-op.
    withTelegramRuntimeStateTransaction(statePath, () => log.reset("first"));
    assert.equal(existsSync(path), false);
    log.record({ at: 1, category: "test", message: "tail" });
    const deadline = performance.now() + 1500;
    while (performance.now() < deadline && (!existsSync(path) || !(await readFile(path, "utf8")).includes('"tail"')))
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(calls, 1);
    const rows = await readJsonl(path) as {reason?: string; message?: string}[];
    assert.deepEqual(rows.map(row => row.reason ?? row.message), ["first", "tail"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL waits outside SQLite, preserves marker priority and revokes stale scope", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-logs-busy-")), path = join(dir, "logs.jsonl");
  const mutex = join(dir, "runtime");
  await mkdir(mutex, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(join(mutex, "logs.jsonl.mutex.sqlite"));
  let generation = 0;
  const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), getProfileName: () => "work",
    captureAuthority() { const captured = generation; return () => generation === captured; } });
  const emit = (message: string) => log.record({ at: 1, category: "test", message });
  try {
    holder.exec("BEGIN EXCLUSIVE");
    log.resetIfScopeChanged("A", "obsolete");
    generation++;
    emit("first");
    const scope = { value: 1 };
    log.resetIfScopeChanged("A", "A", scope);
    scope.value++;
    await nextTurn();
    log.resetIfScopeChanged("B", "B");
    log.resetIfScopeChanged("B", "duplicate");
    log.resetIfScopeChanged("A", "again");
    emit("last");
    await nextTurn();
    assert.equal(existsSync(path), false);
    holder.exec("ROLLBACK");
    const deadline = performance.now() + 1500;
    while (performance.now() < deadline && (!existsSync(path) || !(await readFile(path, "utf8")).includes('"last"')))
      await new Promise(resolve => setTimeout(resolve, 5));
    const rows = await readJsonl(path) as { reason?: string; message?: string; scope?: unknown }[];
    assert.deepEqual(rows.map(row => row.reason ?? row.message), ["A", "first", "B", "again", "last"]);
    assert.deepEqual(rows[0]!.scope, { value: 1 });
  } finally { holder.close(); await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL scope reset appends profile markers without erasing another profile or resetting its dedupe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-reset-")), path = join(dir, "logs.jsonl");
  let profile = "alpha";
  try {
    const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), getNowMs: () => 1000,
      getProfileName: () => profile, captureAuthority: () => () => true });
    log.resetIfScopeChanged("same-scope", "connect");
    profile = "beta";
    log.resetIfScopeChanged("same-scope", "connect");
    profile = "alpha";
    log.resetIfScopeChanged("same-scope", "connect");
    const rows = await readJsonl(path) as Array<{ profile: string; kind: string }>;
    assert.deepEqual(rows.map(row => [row.kind, row.profile]), [["reset", "alpha"], ["reset", "beta"]]);
    assert.equal(existsSync(logFiles(dir).previousPath), false);
    assert.deepEqual((await readdir(dir)).sort(), ["logs.jsonl", "runtime"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL captures profile at submission and preserves interleaved append order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-order-")), path = join(dir, "logs.jsonl");
  let profile = "alpha";
  try {
    const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), canReset: () => false,
      getProfileName: () => profile, captureAuthority: () => undefined });
    log.record({ at: 1, category: "test", message: "a-first" });
    profile = "beta";
    log.record({ at: 2, category: "test", message: "b" });
    profile = "alpha";
    log.record({ at: 3, category: "test", message: "a-last" });
    // Appends batch in a microtask and commit synchronously before the next turn.
    await nextTurn();
    const rows = await readJsonl(path) as Array<{ profile: string; message: string }>;
    assert.deepEqual(rows.map(row => [row.profile, row.message]), [["alpha", "a-first"], ["beta", "b"], ["alpha", "a-last"]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL rotates between records and preserves the whole mixed-profile segment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-rotate-"));
  const { path, previousPath } = logFiles(dir);
  let profile = "alpha";
  try {
    const stateText = JSON.stringify({ version: 2, profiles: { alpha: { runtime: { source: "snapshot" } } } });
    await writeFile(join(dir, "state.json"), stateText);
    const seeds = [{ kind: "event", profile: "alpha", message: "a-seed" }, { kind: "event", profile: "beta", message: "b-seed" }];
    const seedText = seeds.map(row => JSON.stringify(row) + "\n").join("");
    await writeFile(path, seedText);
    const first = { at: 1, category: "test", message: "a".repeat(600) };
    const firstLine = JSON.stringify({ kind: "event", ...first, profile: "alpha" }) + "\n";
    const log = createTelegramRuntimeJsonlLog({ path, previousPath, maxBytes: Buffer.byteLength(seedText) + Buffer.byteLength(firstLine),
      getProfileName: () => profile, captureAuthority: () => () => true });
    log.record(first);
    profile = "beta";
    log.record({ at: 2, category: "test", message: "b".repeat(100) });
    await nextTurn();
    const archived = await readJsonl(previousPath) as Array<{ profile: string; message: string }>;
    assert.deepEqual(archived.map(row => [row.profile, row.message]), [["alpha", "a-seed"], ["beta", "b-seed"], ["alpha", first.message]]);
    const current = await readJsonl(path) as Array<{ kind: string; profile: string; message?: string; reason?: string }>;
    assert.deepEqual(current.map(row => [row.kind, row.profile, row.reason ?? row.message]),
      [["reset", "beta", "max-bytes"], ["event", "beta", "b".repeat(100)]]);
    profile = "alpha";
    log.reset("restart");
    assert.deepEqual(await readJsonl(previousPath), archived);
    assert.equal((await readJsonl(path)).length, 3);
    assert.equal(await readFile(join(dir, "state.json"), "utf8"), stateText);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const drift of ["generation", "profile", "path", "previous-path", "missing-grant", "serialization"] as const) {
  test(`Shared JSONL queued rotation never borrows fresh authority (${drift})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-drift-"));
    const { path: originalPath, previousPath: originalPrevious } = logFiles(dir);
    let path = originalPath, previousPath = originalPrevious, profile = "alpha", generation = 1;
    try {
      const seed = JSON.stringify({ kind: "event", profile: "beta", message: "protected-old-evidence" }) + "\n";
      await writeFile(path, seed);
      const log = createTelegramRuntimeJsonlLog({ path: () => path, previousPath: () => previousPath, maxBytes: Buffer.byteLength(seed),
        getProfileName: () => profile, captureAuthority() {
          if (drift === "missing-grant") return undefined;
          const captured = generation;
          return () => captured === generation;
        } });
      log.record({ at: 1, category: "test", message: "captured-alpha",
        ...(drift === "serialization" ? { details: { toJSON() { generation++; return { observed: true }; } } } : {}) });
      if (drift === "generation") generation++;
      if (drift === "profile") profile = "beta";
      if (drift === "path") path = join(dir, "replacement.jsonl");
      if (drift === "previous-path") previousPath = join(dir, "replacement._prev.jsonl");
      await nextTurn();
      assert.equal(existsSync(originalPrevious), false);
      assert.equal(existsSync(join(dir, "replacement.jsonl")), false);
      assert.equal(existsSync(join(dir, "replacement._prev.jsonl")), false);
      const rows = await readJsonl(originalPath) as Array<{ profile: string; message: string }>;
      assert.deepEqual(rows.map(row => row.profile), ["beta", "alpha"]);
      assert.equal(rows[1]?.message, "captured-alpha");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("Shared JSONL captures callable capabilities instead of adopting caller replacements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-capabilities-")), path = join(dir, "logs.jsonl");
  try {
    const options = { ...logFiles(dir), path: () => path, canReset: () => false,
      getProfileName: () => "alpha", captureAuthority: () => () => false };
    const log = createTelegramRuntimeJsonlLog(options);
    options.path = () => join(dir, "replacement.jsonl");
    options.canReset = () => true;
    options.getProfileName = () => "replacement";
    options.captureAuthority = () => () => true;
    log.reset("refused");
    log.record({ at: 1, category: "test", message: "retained" });
    await nextTurn();
    assert.equal(existsSync(join(dir, "replacement.jsonl")), false);
    const rows = await readJsonl(path) as Array<{ profile: string; kind: string }>;
    assert.deepEqual(rows.map(row => [row.kind, row.profile]), [["event", "alpha"]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const boundary of ["commit", "serialization"] as const) {
  test(`Shared JSONL reset and rotation refuse authority lost at ${boundary}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-boundary-")), path = join(dir, "logs.jsonl");
    let generation = 1;
    try {
      const seed = JSON.stringify({ kind: "event", profile: "beta", message: "protected" }) + "\n";
      await writeFile(path, seed);
      const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), maxBytes: 1,
        getNowMs: () => { if (boundary === "serialization") generation++; return 1000; },
        commitReset: commit => { if (boundary === "commit") generation++; commit(); return true; },
        getProfileName: () => "alpha", captureAuthority: () => { const captured = generation; return () => captured === generation; } });
      log.reset("refused");
      assert.equal(await readFile(path, "utf8"), seed);
      log.record({ at: 1, category: "test", message: "observed" });
      await nextTurn();
      assert.equal(existsSync(logFiles(dir).previousPath), false);
      assert.equal((await readJsonl(path)).length, 2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("Shared JSONL reset-only streams use the same whole-segment bounded rotation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-reset-rotation-")), path = join(dir, "logs.jsonl");
  try {
    const log = createTelegramRuntimeJsonlLog({ ...logFiles(dir), maxBytes: 150, getNowMs: () => 1000,
      getProfileName: () => "alpha", captureAuthority: () => () => true });
    log.reset("first"); log.reset("second"); log.reset("third");
    assert.equal(existsSync(logFiles(dir).previousPath), true);
    const rows = await readJsonl(path) as Array<{ reason: string }>;
    assert.equal(rows[0]?.reason, "max-bytes");
    assert.equal(rows.at(-1)?.reason, "third");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL profile-tagged appends serialize across actual processes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-log-processes-")), start = join(dir, "start");
  const files = logFiles(dir);
  try {
    const moduleUrl = new URL("../lib/logging.ts", import.meta.url).href;
    const children = ["alpha", "beta"].map(profile => {
      const ready = join(dir, `ready-${profile}`);
      const source = `
        import { existsSync, writeFileSync } from "node:fs";
        import { createTelegramRuntimeJsonlLog } from ${JSON.stringify(moduleUrl)};
        const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        const log = createTelegramRuntimeJsonlLog({ ...${JSON.stringify(files)}, canReset: () => false,
          getProfileName: () => process.env.PROFILE, captureAuthority: () => undefined });
        writeFileSync(process.env.READY, "ready");
        while (!existsSync(process.env.START)) sleep(2);
        for (let index = 0; index < 25; index++) log.record({ at: index, category: "test", message: String(index) });
        await new Promise(resolve => setTimeout(resolve, 50));
      `;
      return { ready, done: runNodeEval(source, { env: { PROFILE: profile, READY: ready, START: start } }) };
    });
    const deadline = Date.now() + 3000;
    while (!children.every(child => existsSync(child.ready)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(children.every(child => existsSync(child.ready)), true);
    await writeFile(start, "start");
    for (const child of children) {
      const result = await child.done;
      assert.equal(result.signal, null);
      assert.equal(result.code, 0, result.stderr);
    }
    const rows = await readJsonl(files.path) as Array<{ profile: string; message: string }>;
    assert.equal(rows.length, 50);
    const expected = Array.from({ length: 25 }, (_, index) => String(index));
    for (const profile of ["alpha", "beta"])
      assert.deepEqual(rows.filter(row => row.profile === profile).map(row => row.message), expected);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Shared JSONL preserves history and does not spend a scope marker on commit refusal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-logs-refused-"));
  const files = logFiles(dir);
  const seed = '{"kind":"event","profile":"beta","message":"protected"}\n';
  let owned = false;
  try {
    await writeFile(files.path, seed);
    const log = createTelegramRuntimeJsonlLog({ ...files, getProfileName: () => "alpha",
      captureAuthority: () => () => true,
      commitReset(commit) {
        if (!owned) return false;
        commit();
        return true;
      } });
    log.resetIfScopeChanged("leader", "refused");
    assert.equal(await readFile(files.path, "utf8"), seed);
    owned = true;
    log.resetIfScopeChanged("leader", "now-owned");
    assert.ok((await readFile(files.path, "utf8")).startsWith(seed));
    assert.deepEqual((await readJsonl(files.path) as { reason?: string }[]).map(row => row.reason), [undefined, "now-owned"]);
    assert.equal(existsSync(files.previousPath), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const artifact of ["source", "compiled"] as const)
test(`Shared JSONL drains past blocked and unconfirmed writes without replay (${artifact})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-logs-failed-batch-"));
  const blocker = join(dir, "not-a-directory"), uncertain = join(dir, "uncertain.jsonl");
  const valid = logFiles(dir);
  const moduleUrl = new URL(artifact === "source" ? "../lib/logging.ts" : "../dist/lib/logging.js", import.meta.url).href;
  try {
    await writeFile(blocker, "block mkdir");
    const result = await runNodeEval(`
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
      import { createTelegramRuntimeJsonlLog } from ${JSON.stringify(moduleUrl)};
      const blocker = ${JSON.stringify(blocker)}, uncertain = ${JSON.stringify(uncertain)}, valid = ${JSON.stringify(valid)};
      let path = join(blocker, "logs.jsonl"), denied = 0, uncertainWrites = 0;
      const nativeMkdir = fs.mkdirSync, nativeAppend = fs.appendFileSync;
      fs.mkdirSync = (path, ...args) => {
        if (path === join(blocker, "runtime")) denied++;
        return nativeMkdir(path, ...args);
      };
      fs.appendFileSync = (path, ...args) => {
        nativeAppend(path, ...args);
        if (path === uncertain && ++uncertainWrites === 1) throw new Error("Append outcome not confirmed");
      };
      syncBuiltinESMExports();
      try {
        const log = createTelegramRuntimeJsonlLog({ path: () => path, previousPath: valid.previousPath,
          getProfileName: () => "work", captureAuthority: () => undefined });
        const emit = message => log.record({ at: 1, category: "test", message });
        const messages = path => fs.readFileSync(path, "utf8").trim().split("\\n").map(line => JSON.parse(line).message);
        emit("refused");
        path = uncertain; emit("issued-once");
        path = valid.path; emit("independent");
        const deadline = performance.now() + 1500;
        while (!fs.existsSync(valid.path) && performance.now() < deadline) await delay(5);
        assert.equal(denied, 1, "The invalid parent actually refused the independent queued group");
        assert.deepEqual(messages(uncertain), ["issued-once"]);
        assert.deepEqual(messages(valid.path), ["independent"]);
        path = uncertain; emit("later");
        await nextTurn();
        assert.deepEqual(messages(uncertain), ["issued-once", "later"]);
        assert.equal(uncertainWrites, 2);
      } finally {
        fs.mkdirSync = nativeMkdir; fs.appendFileSync = nativeAppend; syncBuiltinESMExports();
      }
    `, { nodeArgs: ["--unhandled-rejections=strict"] });
    assert.equal(result.signal, null);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(blocker, "utf8"), "block mkdir");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function createFailureRunFixture(options: { nowMs?: () => number } = {}) {
  const events: Array<{
    category: string;
    messageOrError: unknown;
    details: Record<string, unknown>;
  }> = [];
  const log = createTelegramFailureRunLog({
    category: "bus",
    failurePhase: "fixture-phase",
    outcomePhase: "fixture-phase-recovered",
    label: "fixture probe",
    context: () => ({ profile: "default" }),
    ...(options.nowMs ? { getNowMs: options.nowMs } : {}),
    record: (category, messageOrError, details) =>
      events.push({ category, messageOrError, details }),
  });
  return { log, events, phases: () => events.map((event) => event.details.phase) };
}

test("Repeated identical failures collapse into one record and one outcome", () => {
  let nowMs = 1000;
  const fixture = createFailureRunFixture({ nowMs: () => nowMs });
  const error = Object.assign(new Error("connect ENOENT /run/bus.sock"), {
    code: "ENOENT",
  });

  assert.equal(fixture.log.record(error, { chatId: 7 }), true);
  nowMs += 1000;
  assert.equal(fixture.log.record(error, { chatId: 7 }), false);
  nowMs += 1000;
  assert.equal(fixture.log.record(error, { chatId: 7 }), false);
  assert.deepEqual(fixture.phases(), ["fixture-phase"]);
  assert.deepEqual(fixture.events[0]?.details, {
    profile: "default",
    chatId: 7,
    phase: "fixture-phase",
    failureSignature: "ENOENT",
  });
  assert.equal(fixture.events[0]?.category, "bus");
  assert.equal(fixture.events[0]?.messageOrError, error);

  nowMs += 3000;
  assert.deepEqual(fixture.log.settled(), {
    signature: "ENOENT",
    failedAttempts: 3,
    suppressedFailures: 2,
    failedForMs: 5000,
  });
  assert.deepEqual(fixture.phases(), ["fixture-phase", "fixture-phase-recovered"]);
  assert.deepEqual(fixture.events[1]?.details, {
    profile: "default",
    chatId: 7,
    phase: "fixture-phase-recovered",
    failureSignature: "ENOENT",
    failedAttempts: 3,
    suppressedFailures: 2,
    failedForMs: 5000,
  });
  assert.match(String(fixture.events[1]?.messageOrError), /recovered after 3 failed attempts/u);
  // A closed run cannot report a second outcome.
  assert.equal(fixture.log.settled(), undefined);
  assert.equal(fixture.phases().length, 2);
});

test("A changed failure kind opens a new run that names the one it superseded", () => {
  let nowMs = 1000;
  const fixture = createFailureRunFixture({ nowMs: () => nowMs });
  const connectionError = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
  const timeoutError = new Error("Telegram bus transport timed out.");

  fixture.log.record(connectionError);
  nowMs += 500;
  fixture.log.record(connectionError);
  assert.equal(fixture.log.record(timeoutError), true);
  assert.deepEqual(fixture.phases(), ["fixture-phase", "fixture-phase"]);
  assert.equal(getTelegramFailureSignature(connectionError), "ENOENT");
  assert.equal(getTelegramFailureSignature(timeoutError), "Telegram bus transport timed out.");
  assert.deepEqual(fixture.events[1]?.details, {
    profile: "default",
    phase: "fixture-phase",
    failureSignature: "Telegram bus transport timed out.",
    previousFailureSignature: "ENOENT",
    previousFailedAttempts: 2,
    previousFailedForMs: 500,
  });
  // The superseded run still closes with its own outcome.
  assert.equal(fixture.log.settled()?.failedAttempts, 1);
});

test("Reset ends a run without an outcome record and a later failure logs again", () => {
  const fixture = createFailureRunFixture();
  const error = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });

  fixture.log.record(error);
  fixture.log.record(error);
  fixture.log.reset();
  assert.equal(fixture.log.settled(), undefined);
  fixture.log.record(error);
  assert.deepEqual(fixture.phases(), ["fixture-phase", "fixture-phase"]);
});

test("A failed diagnostic sink never converts a failure into another failure", () => {
  const log = createTelegramFailureRunLog({
    category: "bus",
    failurePhase: "fixture-phase",
    outcomePhase: "fixture-phase-recovered",
    label: "fixture probe",
    record: () => {
      throw new Error("diagnostic sink failed");
    },
  });
  const error = new Error("connect ENOENT");
  assert.equal(log.record(error), true);
  assert.equal(log.record(error), false);
  assert.equal(log.settled()?.failedAttempts, 2);
  assert.equal(log.settled(), undefined);
});
