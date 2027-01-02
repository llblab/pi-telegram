/**
 * Telegram thread binding tests
 * Zones: multi-instance bus, Telegram UI threads, extension state
 * Covers current owner-key thread target reuse and Bot API topic provisioning seams
 */

import { normalizeTelegramWorkspacePath } from "../lib/workspace-identity.ts";
import fsPromises, { chmod, link, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { createTestSourceAbandonmentInspector } from "./fixtures/shared.ts";
import { runNodeEval } from "./fixtures/node-eval.ts";
import { withTelegramFileTransaction, readTelegramRuntimeState, mutateTelegramRuntimeStateSection,
  createTelegramLockRuntime as createSessionGrantLock, createTelegramOwnedStateAuthorityCapture } from "../lib/locks.ts";
import { createTelegramSessionContextStore } from "../lib/lifecycle.ts";
import { createTelegramRuntimeDiagnosticsSnapshotScheduler } from "../lib/status.ts";

import {
  commitTelegramWorkspaceProvisionBinding,
  createTelegramCleanupTargetProtection,
  createTelegramCurrentInstanceThreadRuntime,
  createTelegramCurrentThreadAssembly,
  createTelegramLeaderThreadStateRuntime,
  createTelegramThreadStatusProjectionRuntime,
  createTelegramTopicTargetProvisioner,
  resetTelegramConnectionProvisioning,
  createTelegramTopicTargetRenamer,
  createTelegramWorkspaceBindingIdentity,
  createTelegramWorkspaceRestoreResolver,
  createTelegramWorkspaceThreadRenameRecipient,
  createTelegramWorkspaceThreadResetRecipient,
  type TelegramWorkspaceThreadRenameAuthority,
  createTelegramTopicTargetStore,
  createTelegramConsolidatedWorkspaceStorage,
  parseTelegramWorkspaceStateSection,
  resolveTelegramWorkspaceProvisionRecoveryPath,
  isTelegramTemporaryThreadFullyResolved,
  getTelegramTemporaryThreadInputs,
  findCurrentTelegramInstanceThreadRecord,
  getTelegramThreadOwnerFromProfileKey,
  getTelegramThreadOwnerKey,
  getTelegramLeaderSessionHandoff,
  setTelegramLeaderSessionHandoff,
  provisionOwnBusTopic,
  resolveTelegramInstanceThreadIdentity,
  listTelegramThreadStatusFollowers,
  listTelegramThreadStatusTargets,
  listTelegramThreadStatusReservations,
  listTelegramThreadStatusObservations,
  getTelegramTargetFromApiBody,
  isTelegramTopicModeUnavailableError,
  isTelegramTopicTargetStaleError,
  type TelegramWorkspaceRestoreRequest,
  type TelegramWorkspaceLiveRebindIntent,
  TelegramWorkspaceRestoreEvidenceError,
} from "../lib/threads.ts";
import { createTelegramLockRuntime, TelegramFileTransactionBusyError, withTelegramRuntimeStateTransaction } from "../lib/locks.ts";
import { createTelegramWorkspaceAdmissionLedger, createTelegramWorkspaceAdmissionProfileKey } from "../lib/workspace-admission.ts";
import {
  isTelegramApiCommitUnknownError,
  TelegramApiCommitUnknownError,
  TelegramApiAuthorityError,
  createTelegramApiClient,
  createTelegramBridgeApiRuntime,
  type TelegramApiCallOptions,
} from "../lib/telegram-api.ts";

import { withWorkspaceRelocationFixture, withWorkspaceRestoreFixture as fixture, restoreFixtureRecipient as recipient } from "./fixtures/workspace.ts";
import { TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE } from "../lib/thread-live-rebind.ts";
import { resolveTelegramSessionJournalPath, resolveTelegramSessionPollingJournalPath } from "../lib/paths.ts";
import { createTelegramUpdateJournalStore, createTelegramUpdateJournalBotIdentity, createTelegramUpdateJournalBindingKey, createTelegramUpdateJournalBindingRuntime, createTelegramJournalSourceSerialization, createTelegramUpdateJournalReferenceRegistry, isTelegramThreadCleanupJournalNamespaceClear } from "../lib/journal.ts";

for (const fault of ["none", "path", "profile", "loaded-path-aba", "provider", "caught-loss", "data-only", "selected-profile"] as const)
test(`Workspace observation scope binds logical storage without changing retained evidence (${fault})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-read-scope-"));
  let path = join(dir, "original.json"), profile: string | undefined;
  const options = { path: () => path, telegramProfile: () => profile };
  const store = createTelegramTopicTargetStore(options);
  try {
    await store.load();
    if (fault === "selected-profile") profile = "work";
    const current = store.captureReadScope();
    assert.equal(current(), true);
    if (fault === "path") path = join(dir, "replacement.json");
    if (fault === "profile") profile = "work";
    if (fault === "provider") options.path = () => path;
    if (fault === "loaded-path-aba") { path = join(dir, "replacement.json"); await store.load(); path = join(dir, "original.json"); await store.load(); }
    if (fault === "caught-loss") { profile = "work"; assert.equal(current(), false); profile = undefined; }
    if (fault === "data-only") store.setBotState({ threadMode: "enabled" });
    if (fault === "selected-profile") await store.refresh!();
    assert.equal(current(), fault === "none" || fault === "data-only" || fault === "selected-profile");
    assert.equal(existsSync(path), false, "Read-scope capture cannot write or repair a namespace");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function withConsolidatedWorkspaceFixture(run: (f: {
  rootPath: string;
  dir: string;
  scope: { path: string; profile: string; generation: number };
  owner: ReturnType<typeof createTelegramLockRuntime>;
  workspace: Record<string, unknown>;
  storage: ReturnType<typeof createTelegramConsolidatedWorkspaceStorage>;
  consolidated: NonNullable<Parameters<typeof createTelegramTopicTargetStore>[0]["consolidated"]>;
}) => Promise<void>, role: "leader" | "follower" = "leader",
stateTransaction?: typeof withTelegramRuntimeStateTransaction): Promise<void> {
  await fixture(async f => {
    const rebound = await f.store.commitLiveRebind(f.request, recipient(role), f.auth);
    assert.ok(rebound);
    const released = f.store.advanceLiveRebind(rebound, "release", f.auth);
    assert.ok(released && f.store.advanceLiveRebind(released, "not-issued", f.auth));
    const workspace = JSON.parse(await readFile(f.path, "utf8")) as Record<string, unknown>;
    const rootPath = join(dirname(f.path), "consolidated.json");
    const scope = { path: rootPath, profile: "default", generation: 1 };
    const owner = createTelegramLockRuntime({ statePath: rootPath, stateTransaction, key: () => scope.profile, pid: 10,
      instanceId: "owner", runtimeGeneration: 1, isProcessAlive: () => true });
    const consolidated = {
      stateTransaction,
      captureAuthority() {
        const epoch = owner.getOwnedLeaderEpoch(), generation = scope.generation;
        return epoch === undefined ? undefined : () => scope.generation === generation && owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
      },
      publishIfOwned: owner.publishStateSectionIfOwned!,
    };
    const storage = createTelegramConsolidatedWorkspaceStorage({ getPath: () => scope.path, getProfile: () => scope.profile, ...consolidated });
    await run({ rootPath, dir: dirname(rootPath), scope, owner, workspace, storage, consolidated });
  }, role);
}


for (const artifact of ["source", "compiled"] as const)
for (const observation of ["load", "retained"] as const)
for (const boundary of ["canonical", "unguarded", "wrong-guard"] as const)
test(`Consolidated ${observation} serializes one original read against a native publisher (${artifact}/${boundary})`, async () => {
  const kernelUrl = new URL(artifact === "source" ? "../lib/locks.ts" : "../dist/lib/locks.js", import.meta.url).href;
  const threadsUrl = new URL(artifact === "source" ? "../lib/threads.ts" : "../dist/lib/threads.js", import.meta.url).href;
  async function publisher(url: string, dir: string) {
    const { default: fs } = await import("node:fs");
    const { join } = await import("node:path");
    const exists = fs.existsSync;
    const Kernel = await import(url);
    fs.writeFileSync(join(dir, "ready.prepared"), String(process.pid), { flag: "wx" });
    fs.renameSync(join(dir, "ready.prepared"), join(dir, "ready"));
    const started = Date.now();
    while (!exists(join(dir, "start"))) {
      if (Date.now() - started > 8000) throw new Error("Publisher start boundary expired");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const path = join(dir, "state.json");
    let signalled = false, calls = 0;
    const transact: import("../lib/locks.ts").TelegramRuntimeStateTransaction = (file, operation) => {
      let entered = false;
      try {
        return Kernel.withTelegramRuntimeStateTransaction(file, () => { entered = true; return operation(); });
      } catch (error) {
        if (!entered && error instanceof Kernel.TelegramFileTransactionBusyError && !signalled) {
          signalled = true;
          fs.writeFileSync(join(dir, "contended.tmp"), String(process.pid), { flag: "wx" });
          fs.renameSync(join(dir, "contended.tmp"), join(dir, "contended"));
        }
        throw error;
      }
    };
    await Kernel.runTelegramRuntimeStatePhase(transact, path, (loan: typeof transact) =>
      Kernel.mutateTelegramRuntimeStateSection(path, "work", "runtime",
        () => { calls++; return { value: { publisherPid: process.pid }, result: true }; }, { isCurrent: () => true, stateTransaction: loan,
          onPublicationBoundary: (phase: string) => { if (phase === "before-write") fs.writeFileSync(join(dir, "admitted"), "", { flag: "wx" }); } }),
      () => true);
    if (calls !== 1) throw new Error("Publisher reducer must run once");
    fs.writeFileSync(join(dir, "committed"), String(process.pid), { flag: "wx" });
  }
  async function reader(url: string, storeUrl: string, publisherSource: string, mode: string, observation: string) {
    const { default: fs } = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const { mock } = await import("node:test");
    const { spawn } = await import("node:child_process");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
    const original = { ...fs }, Kernel = await import(url);
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pt-load-read-"))), path = join(dir, "state.json");
    const mutexDir = join(dir, "runtime"), guard = join(mutexDir, "state.json.mutex.sqlite");
    const workspace = { version: 1, source: "snapshot", writtenAtMs: 1, bot: { threadMode: "enabled" }, threads: [] };
    Kernel.mutateTelegramRuntimeStateSection(path, "work", "workspace", () => ({ value: workspace, result: true }), { isCurrent: () => true });
    let armed = false, calls = 0, guardCalls = 0, descriptorReads = 0, fd: number | undefined, reading = false;
    let links: number | undefined, blocked: boolean | undefined, observing = false, primaryFailed = false;
    const observations: Array<import("node:fs").Stats> = [];
    let openedStat: import("node:fs").Stats | undefined;
    mock.module(url, { namedExports: { ...Kernel,
      readTelegramRuntimeState(candidate: string) {
        if (!armed || candidate !== path) return Kernel.readTelegramRuntimeState(candidate);
        calls++; observing = true;
        try { return Kernel.readTelegramRuntimeState(candidate); } finally { observing = false; }
      },
      withTelegramRuntimeStateTransaction(candidate: string, operation: () => unknown, options: { recoverAbandoned?: boolean }) {
        if (armed && candidate === path) {
          guardCalls++;
          assert.equal(options.recoverAbandoned, false, "Load observation cannot acquire abandoned-owner recovery authority");
          if (mode === "unguarded") return operation();
          if (mode === "wrong-guard") {
            const other = Kernel.tryTelegramSqliteTransaction(join(mutexDir, "wrong.mutex.sqlite"), operation);
            assert.ok(other.acquired);
            return other.result;
          }
        }
        return Kernel.withTelegramRuntimeStateTransaction(candidate, operation, options);
      },
    } });
    const Threads = await import(storeUrl);
    const store = Threads.createTelegramTopicTargetStore({ path: () => path, telegramProfile: () => "work",
      consolidated: { captureAuthority: () => undefined, publishIfOwned: () => { throw new Error("No read-side publication"); } } });
    await store.load();
    const retained = store.workspaceRestore({ profileName: "work", tokenSha256: "a".repeat(64) });
    retained.listLiveRebindings();
    const sample = async () => observation === "load" ? store.refresh() :
      store.observeWorkspaceSnapshot(() => retained.listLiveRebindings());
    const scope = store.captureReadScope();
    console.log("consolidated-load-reader ready");
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", "(" + publisherSource + ")(" + JSON.stringify(url) + "," + JSON.stringify(dir) + ")"],
      { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; }); child.stdout.resume();
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const wait = (predicate: () => boolean) => {
      const begin = Date.now();
      while (!predicate()) {
        if (Date.now() - begin > 8000) throw new Error("Native load fixture boundary expired");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    };
    try {
      wait(() => fs.existsSync(join(dir, "ready")));
      assert.equal(Number(fs.readFileSync(join(dir, "ready"), "utf8")), child.pid);
      assert.notEqual(child.pid, process.pid);
      fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        const opened = original.openSync(...args);
        if (armed && args[0] === path) { fd = opened; reading = true; }
        return opened;
      }) as typeof fs.openSync;
      fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
        if (observing && args[0] === path) {
          if (observations.length === 1 && mode !== "canonical") {
            assert.equal(reading, false, "Commit gating begins only after the original descriptor closes");
            wait(() => fs.existsSync(join(dir, "committed")));
          }
          const actual = original.lstatSync(...args);
          observations.push(actual as import("node:fs").Stats);
          return actual;
        }
        return original.lstatSync(...args);
      }) as typeof fs.lstatSync;
      fs.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) => {
        if (armed && args[0] === fd && reading) {
          armed = false;
          fs.writeFileSync(join(dir, "start"), "", { flag: "wx" });
          wait(() => fs.existsSync(join(dir, mode === "canonical" ? "contended" : "admitted")) || fs.existsSync(join(dir, "admitted")));
          blocked = fs.existsSync(join(dir, "contended"));
          if (blocked) assert.equal(Number(original.readFileSync(join(dir, "contended"), "utf8")), child.pid);
          if (mode === "canonical") assert.equal(fs.existsSync(join(dir, "admitted")), false, "A protected original read excludes publisher admission");
          const actual = original.fstatSync(...args);
          openedStat = actual as import("node:fs").Stats;
          links = Number(actual.nlink);
          return actual;
        }
        return original.fstatSync(...args);
      }) as typeof fs.fstatSync;
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (reading && args[0] === fd) descriptorReads++;
        return original.readFileSync(...args);
      }) as typeof fs.readFileSync;
      fs.closeSync = (...args) => { original.closeSync(...args); if (args[0] === fd) reading = false; };
      syncBuiltinESMExports();
      armed = true;
      let failure: any;
      try { await sample(); } catch (error) { failure = error; }
      if (mode === "canonical") {
        assert.equal(failure, undefined); assert.equal(links, 1); assert.equal(descriptorReads, 1); assert.equal(blocked, true);
        assert.equal(observations.length, 2);
      } else {
        if (!(failure instanceof Kernel.TelegramRuntimeStateError)) {
          if (failure !== undefined) throw failure;
          assert.fail("A genuinely changed original observation must refuse");
        }
        const before = observations[0]!;
        assert.ok(before && openedStat, "The original pathname and descriptor observations must exist");
        const preRead = openedStat.dev !== before.dev ? "device-mismatch" :
          openedStat.ino !== before.ino ? "inode-mismatch" : openedStat.nlink !== 1 ? "opened-links" :
          !openedStat.isFile() ? "opened-type" : process.platform !== "win32" && (openedStat.mode & 0o077) !== 0 ? "opened-mode" : undefined;
        let expected = preRead;
        if (!preRead) {
          assert.equal(observations.length, 2);
          const fields = { dev: "device", ino: "inode", size: "size", mtimeMs: "mtime", ctimeMs: "ctime" } as const;
          const after = observations[1]!;
          const first = (Object.keys(fields) as Array<keyof typeof fields>).find(key => before[key] !== after[key]);
          assert.ok(first, "Publication must change a field in the actual original final observation");
          expected = `post-read-${fields[first]}-mismatch`;
        } else assert.equal(observations.length, 1);
        assert.equal(failure.readCondition, expected);
        assert.equal(failure.code, "invalid"); assert.equal(descriptorReads, preRead ? 0 : 1); assert.equal(blocked, false);
      }
      assert.equal(guardCalls, 1); assert.equal(calls, 1);
      assert.throws(() => original.fstatSync(fd!), { code: "EBADF" });
      assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
      assert.equal(original.existsSync(join(dir, "admitted")), true);
      assert.equal(original.existsSync(join(dir, "committed")), true);
      assert.equal(scope(), true); assert.equal(store.getBotState().threadMode, "enabled");
      const state = Kernel.readTelegramRuntimeState(path);
      assert.deepEqual(state.profiles.work.workspace, workspace);
      assert.deepEqual(state.profiles.work.runtime, { publisherPid: child.pid });
      if (mode === "canonical") {
        const before = original.readFileSync(path, "utf8"), priorCalls = calls;
        const inode = original.lstatSync(guard).ino, aliasMutex = join(dir, "linked-mutex");
        original.linkSync(guard, aliasMutex);
        armed = true;
        try { await assert.rejects(sample(), /single owner-controlled file/); }
        finally { armed = false; original.unlinkSync(aliasMutex); }
        assert.equal(calls, priorCalls, "Unsafe mutex refuses before the original snapshot callback");
        assert.equal(original.readFileSync(path, "utf8"), before);
        assert.equal(original.lstatSync(guard).ino, inode);
        const alias = join(dir, "linked-state");
        original.linkSync(path, alias);
        await assert.rejects(sample(), /private regular file/);
        original.unlinkSync(alias);
        const pending = sample();
        await Promise.resolve();
        store.setBotState({ threadMode: "disabled" });
        await pending;
        assert.equal(store.getBotState().threadMode, "disabled", "Neither a late load nor an observation replaces local mutation");
        if (observation === "retained") {
          assert.throws(() => store.observeWorkspaceSnapshot(() => Promise.resolve()), /finish synchronously/);
          assert.deepEqual(store.observeWorkspaceSnapshot(() => retained.listLiveRebindings()), []);
          assert.deepEqual(Kernel.tryTelegramSqliteTransaction(guard, () => true), { acquired: true, result: true });
          assert.equal(original.lstatSync(guard).ino, inode);
        }
      }
      console.log(JSON.stringify({ mode, oneOriginalRead: true, strictRefusal: mode !== "canonical", publisherExited: true }));
    } catch (error) {
      primaryFailed = true;
      console.error("native-load-fixture:" + JSON.stringify({ mode, calls, guardCalls, descriptorReads, observations, openedStat, links, blocked, stderr,
        error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error) }));
      throw error;
    } finally {
      for (const key of ["openSync", "lstatSync", "fstatSync", "readFileSync", "closeSync"] as const) fs[key] = original[key] as never;
      syncBuiltinESMExports();
      try {
        // An earlier failure still releases the isolated publisher through its existing bounded start protocol.
        if (!original.existsSync(join(dir, "start"))) original.writeFileSync(join(dir, "start"), "", { flag: "wx" });
        await exited;
        original.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        if (!primaryFailed) throw error;
        console.error("native-load-cleanup-refused", error);
      }
    }
  }
  const result = await runNodeEval("(" + reader.toString() + ")(" + [kernelUrl, threadsUrl, publisher.toString(), boundary, observation].map(value => JSON.stringify(value)).join(",") + ")",
    { nodeArgs: ["--experimental-test-module-mocks"], timeoutMs: 12000,
      readiness: { stdoutPrefix: "consolidated-load-reader ready", startupTimeoutMs: 8000 } });
  assert.equal(result.signal, null); assert.equal(result.code, 0, result.stdout + result.stderr);
});

test("Provision recovery owner selector keeps exact legacy/consolidated layout and raw profile hashes", () => {
  const path = join("/agent", "state.json");
  assert.equal(resolveTelegramWorkspaceProvisionRecoveryPath(path, "work"), `${path}.provision-recovery.json`);
  const hash = createHash("sha256").update("work").digest("hex").slice(0, 16);
  assert.equal(resolveTelegramWorkspaceProvisionRecoveryPath(path, "work", "consolidated"), join("/agent", "runtime", `state.json.provision-recovery.${hash}.json`));
  assert.notEqual(resolveTelegramWorkspaceProvisionRecoveryPath(path, "work", "consolidated"), resolveTelegramWorkspaceProvisionRecoveryPath(path, "Work", "consolidated"));
  assert.throws(() => resolveTelegramWorkspaceProvisionRecoveryPath(path, "work", "legacy" as any), /Invalid Workspace provisioning recovery layout/u);
});

test("Consolidated Workspace decoder preserves Live Rebind history and its binding without creating state", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    const parsed = parseTelegramWorkspaceStateSection(f.workspace, "default")!;
    assert.deepEqual(parsed.workspaceRestore?.operations, []);
    assert.equal(parsed.workspaceRestore?.liveRebindings?.[0]?.phase, "finished");
    assert.equal(parsed.workspaceBindings?.[0]?.target.threadId, 42);
    assert.equal(f.storage.read(), undefined);
    assert.equal(f.storage.capturePublication(), undefined);
    assert.equal(existsSync(f.rootPath), false);
    f.owner.acquire({ cwd: "/repo" });
    const publish = f.storage.capturePublication()!;
    assert.deepEqual(publish(() => ({ value: f.workspace, result: "written" })), { committed: true, result: "written" });
    assert.deepEqual(f.storage.read(), parsed);
    const bytes = await readFile(f.rootPath, "utf8"), inode = (await stat(f.rootPath)).ino;
    assert.deepEqual(publish(current => ({ value: current, result: "noop" })), { committed: true, result: "noop" });
    assert.equal(await readFile(f.rootPath, "utf8"), bytes);
    assert.equal((await stat(f.rootPath)).ino, inode);
  });
});

for (const damage of ["primitive", "version", "clock", "unknown-top", "unknown-thread", "invalid-binding", "foreign-restore", "missing-owner", "section-removal"] as const) {
  test(`Consolidated Workspace rejects lossy or foreign publication (${damage})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const publish = f.storage.capturePublication()!;
      publish(() => ({ value: f.workspace, result: true }));
      const before = await readFile(f.rootPath, "utf8");
      const proposed = structuredClone(f.workspace) as Record<string, any>;
      if (damage === "version") proposed.version = 999;
      if (damage === "clock") proposed.writtenAtMs = -1;
      if (damage === "unknown-top") proposed.unknownIssuedEffect = true;
      if (damage === "unknown-thread") proposed.threads[0].unknownIssuedEffect = true;
      if (damage === "invalid-binding") proposed.workspaceBindings[0].slot = "invalid";
      if (damage === "foreign-restore") proposed.workspaceRestore.profileName = "other";
      if (damage === "missing-owner") delete proposed.threads[0].owner;
      assert.throws(() => publish(() => ({ value: damage === "primitive" ? null : damage === "section-removal" ? undefined : proposed, result: true })));
      assert.equal(await readFile(f.rootPath, "utf8"), before);
    });
  });
}

for (const drift of ["generation", "profile", "path", "owner"] as const) {
  test(`Consolidated Workspace refuses a pre-await grant after source drift (${drift})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const publish = f.storage.capturePublication()!;
      if (drift === "generation") f.scope.generation++;
      if (drift === "profile") f.scope.profile = "other";
      if (drift === "path") f.scope.path = join(f.dir, "wrong.json");
      if (drift === "owner") f.owner.release();
      const before = await readFile(f.rootPath, "utf8");
      let called = false;
      assert.deepEqual(publish(() => { called = true; return { value: f.workspace, result: true }; }), { committed: false });
      assert.equal(called, false);
      assert.equal(await readFile(f.rootPath, "utf8"), before);
      assert.equal(existsSync(join(f.dir, "wrong.json")), false);
    });
  });
}

test("Consolidated Workspace updates compare the current section and preserve transport, admission, runtime and other profiles", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const publish = f.storage.capturePublication()!;
    publish(() => ({ value: f.workspace, result: true }));
    for (const [profile, section, value] of [["default", "admission", { leases: ["busy"], deletionIssued: true }],
      ["default", "runtime", { snapshot: true }], ["other", "workspace", f.workspace]] as const)
      mutateTelegramRuntimeStateSection(f.rootPath, profile, section, () => ({ value, result: true }), { isCurrent: () => true });
    const before = readTelegramRuntimeState(f.rootPath);
    const changed = structuredClone(f.workspace) as Record<string, any>;
    changed.bot.threadMode = "future-mode";
    assert.throws(() => publish(() => ({ value: changed, result: true })), "Unknown normalized enum cannot clear existing facts");
    changed.bot.threadMode = "enabled";
    publish(current => {
      assert.deepEqual(current, f.workspace);
      return { value: changed, result: true };
    });
    const after = readTelegramRuntimeState(f.rootPath);
    for (const section of ["transport", "admission", "runtime"] as const) assert.deepEqual(after.profiles.default?.[section], before.profiles.default?.[section]);
    assert.deepEqual(after.profiles.other, before.profiles.other);
    assert.equal(f.storage.read()?.bot.threadMode, "enabled");
  });
});

test("Consolidated Workspace inspection rejects corrupt canonical state without repair or a renewed grant", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    mutateTelegramRuntimeStateSection(f.rootPath, "default", "workspace", current => {
      const corrupted = current as Record<string, unknown>;
      corrupted.futureIssuedEffect = true;
      return { value: corrupted, result: true };
    }, { isCurrent: () => true });
    const before = await readFile(f.rootPath, "utf8");
    assert.throws(() => f.storage.read());
    const publish = f.storage.capturePublication()!;
    let called = false;
    assert.throws(() => publish(() => { called = true; return { value: f.workspace, result: true }; }));
    assert.equal(called, false, "Malformed current evidence cannot be replaced with an old valid body");
    assert.equal(await readFile(f.rootPath, "utf8"), before);
  });
});

test("Consolidated Workspace refuses a publisher bound to another profile and authority lost inside the reducer", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const wrong = createTelegramConsolidatedWorkspaceStorage({ getPath: () => f.rootPath, getProfile: () => "other",
      captureAuthority: () => () => true, publishIfOwned: f.owner.publishStateSectionIfOwned! });
    const before = await readFile(f.rootPath, "utf8");
    let called = false;
    assert.deepEqual(wrong.capturePublication()!(() => { called = true; return { value: f.workspace, result: true }; }), { committed: false });
    assert.equal(called, false);
    const publish = f.storage.capturePublication()!;
    assert.throws(() => publish(() => { f.scope.generation++; return { value: f.workspace, result: true }; }), /authority changed/);
    assert.equal(await readFile(f.rootPath, "utf8"), before);
    assert.equal(readTelegramRuntimeState(f.rootPath).profiles.other, undefined);
  });
});

for (const artifact of ["source", "compiled"] as const)
test(`Consolidated load keeps the original nonempty Live Rebind view and in-transaction observations (${artifact})`, async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const publish = f.storage.capturePublication()!;
    publish(() => ({ value: f.workspace, result: true }));
    const Threads = artifact === "source" ? await import("../lib/threads.ts") : await import("../dist/lib/threads.js");
    const store = Threads.createTelegramTopicTargetStore({ path: () => f.rootPath, consolidated: f.consolidated });
    await store.load();
    const view = store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
    const before = view.listLiveRebindings();
    assert.equal(before.length, 1); assert.equal(before[0]?.phase, "finished");
    mutateTelegramRuntimeStateSection(f.rootPath, "default", "runtime", () => ({ value: { marker: "sibling" }, result: true }), { isCurrent: () => true });
    await store.refresh!();
    assert.deepEqual(view.listLiveRebindings(), before, "Refresh keeps this original view, not a newly constructed reader");
    const guard = join(f.dir, "runtime", "consolidated.json.transaction");
    withTelegramFileTransaction(guard, () => assert.deepEqual(view.listLiveRebindings(), before));
    publish(current => {
      assert.deepEqual(view.listLiveRebindings(), before, "Existing protected observations never acquire a nested guard");
      return { value: current, result: true };
    });
    assert.deepEqual(readTelegramRuntimeState(f.rootPath).profiles.default?.runtime, { marker: "sibling" });
  });
});

for (const artifact of ["source", "compiled"] as const)
for (const reason of ["missing-snapshot", "revision-regressed", "same-revision-conflict"] as const)
test(`Guarded follower observation retains original private reader refusal (${artifact}/${reason})`, async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    const Threads = artifact === "source" ? await import("../lib/threads.ts") : await import("../dist/lib/threads.js");
    const store = Threads.createTelegramTopicTargetStore({ path: () => f.rootPath, consolidated: {
      ...f.consolidated, captureAuthority: () => undefined,
    } });
    const original = store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
    const before = store.observeWorkspaceSnapshot(() => original.listLiveRebindings());
    assert.equal(before.length, 1);
    const file = structuredClone(f.workspace) as any, retainedRevision = file.workspaceRestore.revision;
    if (reason === "missing-snapshot") delete file.workspaceRestore;
    if (reason === "revision-regressed") file.workspaceRestore.revision--;
    if (reason === "same-revision-conflict") delete file.workspaceRestore.liveRebindings;
    assert.ok(parseTelegramWorkspaceStateSection(file, "default"), "This is valid current-format evidence with conflicting history");
    mutateTelegramRuntimeStateSection(f.rootPath, "default", "workspace", () => ({ value: file, result: true }), { isCurrent: () => true });
    const bytes = await readFile(f.rootPath, "utf8");
    assert.throws(() => store.observeWorkspaceSnapshot(() => original.listLiveRebindings()), error => {
      assert.ok(error instanceof Threads.TelegramWorkspaceRestoreEvidenceError);
      assert.equal(error.reason, reason); assert.equal(error.retainedRevision, retainedRevision);
      return true;
    });
    assert.equal(await readFile(f.rootPath, "utf8"), bytes, "Guarding the original read grants no reset, rebase or publication");
    assert.equal(existsSync(join(f.dir, "runtime", "consolidated.json.transaction")), false);
  });
});

for (const boundary of ["after-write-before-rename", "after-rename"] as const) {
  test(`Consolidated Workspace retains exact facts across publication faults (${boundary})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const publish = f.storage.capturePublication()!;
      const before = await readFile(f.rootPath, "utf8");
      assert.throws(() => publish(() => ({ value: f.workspace, result: true }), { onPublicationBoundary(at) {
        if (at === boundary) throw new Error("lost publication reply");
      } }));
      if (boundary === "after-rename") {
        assert.deepEqual(f.storage.read()?.workspaceRestore, parseTelegramWorkspaceStateSection(f.workspace, "default")?.workspaceRestore);
        assert.deepEqual(publish(current => ({ value: current, result: "observed" })), { committed: true, result: "observed" });
      } else assert.equal(await readFile(f.rootPath, "utf8"), before);
    });
  });
}

for (const role of ["leader", "follower"] as const) {
  test(`Live Rebind ${role} owners without a display name round-trip without synthetic undefined fields`, async () => {
    await fixture(async f => {
      f.threads.upsert({ ...f.threads.list()[0]!, threadName: undefined });
      await f.threads.persist();
      await f.threads.load();
      f.request.owner = f.threads.list()[0]!;
      assert.equal(Object.hasOwn(f.request.owner, "threadName"), false);
      const rebound = await f.store.commitLiveRebind(f.request, recipient(role), f.auth);
      assert.ok(rebound);
      const bytes = await readFile(f.path, "utf8"), wire = JSON.parse(bytes);
      assert.equal(Object.hasOwn(wire.workspaceRestore.liveRebindings[0].request.owner, "threadName"), false);
      assert.deepEqual(f.open().listLiveRebindings(), [rebound]);
      assert.deepEqual(parseTelegramWorkspaceStateSection(wire, "default")?.workspaceRestore?.liveRebindings, [rebound]);
      assert.deepEqual(await f.open().commitLiveRebind(f.request, recipient(role), f.auth), rebound);
      assert.equal(await readFile(f.path, "utf8"), bytes);
    }, role);
  });
}

type WorkspaceRestoreFixture = Parameters<Parameters<typeof fixture>[0]>[0];
async function withLiveRebindSnapshot(role: "leader" | "follower", run: (f: WorkspaceRestoreFixture,
  live: TelegramWorkspaceLiveRebindIntent, wire: Record<string, unknown>) => Promise<void>) {
  await fixture(async f => {
    const live = await f.store.commitLiveRebind(f.request, recipient(role), f.auth);
    assert.ok(live);
    const wire: Record<string, unknown> = JSON.parse(await readFile(f.path, "utf8"));
    await run(f, live, wire);
  }, role);
}

for (const role of ["leader", "follower"] as const) {
  for (const progress of [
    { phase: "rebound" }, { phase: "released" }, { phase: "released", cleanup: "issued" },
    ...(["confirmed", "failed", "unknown", "not-issued"] as const).map(cleanup => ({ phase: "finished", cleanup })),
  ]) {
    test(`Live rebinding snapshot round-trips separate metadata (${role}, ${progress.phase}, ${progress.cleanup ?? "none"})`, async () => {
      await withLiveRebindSnapshot(role, async (f, live, wire) => {
        const value = { ...live, ...progress };
        (wire.workspaceRestore as Record<string, unknown>).liveRebindings = [value];
        const bytes = JSON.stringify(wire); await writeFile(f.path, bytes);
        const decoded = parseTelegramWorkspaceStateSection(wire, "default")!;
        assert.deepEqual(decoded.workspaceRestore?.liveRebindings, [value]);
        assert.deepEqual(decoded.workspaceRestore?.operations, []);
        const cold = createTelegramTopicTargetStore({ path: f.path });
        await cold.load();
        const store = cold.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
        assert.deepEqual(store.listLiveRebindings(), [value]);
        cold.renameByTarget(f.request.target, "Still same session"); await cold.persist();
        const after = JSON.parse(await readFile(f.path, "utf8"));
        assert.deepEqual(after.workspaceRestore.liveRebindings, [value], "Ordinary publication preserves the new metadata");
        assert.equal(after.workspaceBindings[0].sessionId, f.request.binding.sessionId);
        assert.equal(after.workspaceBindings[0].slot, f.request.binding.slot);
      });
    });
  }
}

const invalidLiveRebinding: Record<string, (value: Record<string, any>) => void> = {
  "legacy-record": value => { delete value.kind; value.phase = "relocated"; value.committedAtMs = 1000; },
  "legacy-proof": value => { value.routing = { settlements: [] }; },
  "future-key": value => { value.future = true; },
  "foreign-operator": value => { value.operatorUserId = 8; },
  "foreign-session": value => { value.recipient.sessionId = "other"; },
  "foreign-instance": value => { value.recipient.instanceId = "other"; },
  "foreign-role": value => { value.recipient.kind = "follower"; },
  "empty-generation": value => { value.recipient.generation = ""; },
  "wrong-clock": value => { value.updatedAtMs = 999; },
  "invalid-revision": value => { value.revision = -1; },
  "early-cleanup": value => { value.cleanup = "issued"; },
  "early-terminal": value => { value.phase = "released"; value.cleanup = "confirmed"; },
  "unfinished-terminal": value => { value.phase = "finished"; },
  "unknown-phase": value => { value.phase = "ready"; },
  "unknown-outcome": value => { value.phase = "finished"; value.cleanup = "deleted-probably"; },
  "duplicate-source": value => { value.request.source.updateIds = [100, 100]; },
};
for (const [damage, mutate] of Object.entries(invalidLiveRebinding)) {
  test(`Live rebinding snapshot refuses malformed or borrowed authority (${damage})`, async () => {
    await withLiveRebindSnapshot("leader", async (f, live, wire) => {
      const value = structuredClone(live); mutate(value);
      (wire.workspaceRestore as Record<string, unknown>).liveRebindings = [value];
      const bytes = JSON.stringify(wire); await writeFile(f.path, bytes);
      assert.throws(() => parseTelegramWorkspaceStateSection(wire, "default"), /Invalid Workspace Restore evidence/);
      await assert.rejects(() => createTelegramTopicTargetStore({ path: f.path }).load(), /Invalid Workspace Restore evidence/);
      assert.equal(await readFile(f.path, "utf8"), bytes, "Invalid metadata is not repaired or erased");
    });
  });
}

for (const conflict of ["empty", "capacity", "clock", "live-id", "live-binding", "retired-operations"] as const) {
  test(`Live rebinding snapshot enforces bounded and disjoint operation namespaces (${conflict})`, async () => {
    await withLiveRebindSnapshot("leader", async (f, live, wire) => {
      const section = wire.workspaceRestore as Record<string, unknown>;
      const other = structuredClone(live); other.request.operationId = "other";
      if (conflict === "empty") section.liveRebindings = [];
      if (conflict === "capacity") section.liveRebindings = Array(27).fill(live);
      if (conflict === "clock") section.revision = 0;
      if (conflict === "live-id") section.liveRebindings = [live, live];
      if (conflict === "live-binding") section.liveRebindings = [live, other];
      if (conflict === "retired-operations") { section.operations = [live]; delete section.liveRebindings; }
      const bytes = JSON.stringify(wire); await writeFile(f.path, bytes);
      assert.throws(() => parseTelegramWorkspaceStateSection(wire, "default"), /Workspace (?:Restore|live rebinding) evidence/u);
      assert.equal(await readFile(f.path, "utf8"), bytes);
    });
  });
}

test("Live rebinding terminal metadata does not conflict with another live attempt", async () => {
  await withLiveRebindSnapshot("leader", async (_f, live, wire) => {
    const finished = { ...structuredClone(live), phase: "finished", cleanup: "unknown" };
    finished.request.operationId = "finished";
    const section = wire.workspaceRestore as Record<string, unknown>;
    section.liveRebindings = [live, finished];
    assert.doesNotThrow(() => parseTelegramWorkspaceStateSection(wire, "default"));
  });
});

async function withLiveRebindStoreFixture(role: "leader" | "follower", layout: "standalone" | "consolidated",
  run: (f: WorkspaceRestoreFixture) => Promise<void>) {
  await fixture(async f => {
    if (layout === "standalone") return run(f);
    const path = join(dirname(f.path), "live-consolidated.json");
    const owner = createTelegramLockRuntime({ statePath: path, key: () => "default", pid: 10,
      instanceId: "leader", runtimeGeneration: 1, isProcessAlive: () => true });
    owner.acquire({ cwd: "/repo" });
    const consolidated = { captureAuthority() {
      const epoch = owner.getOwnedLeaderEpoch();
      return epoch === undefined ? undefined : () => owner.owns() && owner.getOwnedLeaderEpoch() === epoch;
    }, publishIfOwned: owner.publishStateSectionIfOwned! };
    const storage = createTelegramConsolidatedWorkspaceStorage({ getPath: () => path, getProfile: () => "default", ...consolidated });
    const initial = JSON.parse(await readFile(f.path, "utf8"));
    storage.capturePublication()!(() => ({ value: initial, result: true }));
    const threads = createTelegramTopicTargetStore({ path, telegramProfile: "default", consolidated, getNowMs: () => 1000 });
    await threads.load();
    const open: WorkspaceRestoreFixture["open"] = (overrides = {}) => {
      const { threadStore = threads, ...options } = overrides;
      return threadStore.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000, ...options });
    };
    const auth = { ...f.auth, executor: { instanceId: "leader", leaderEpoch: String(owner.getOwnedLeaderEpoch()!) }, isCurrent: () => owner.owns() };
    try { await run({ ...f, path, threads, open, store: open(), auth,
      request: { ...f.request, binding: threads.listWorkspaceBindings()[0]!, owner: threads.list()[0]! } }); }
    finally { owner.release(); }
  }, role);
}

test("Nested Restore readers cannot mutate a shared validated observation", async () => {
  await withLiveRebindStoreFixture("follower", "consolidated", async ({ store, threads, request, auth }) => {
    const intent = (await store.commitLiveRebind(request, recipient("follower"), auth))!;
    threads.observeWorkspaceSnapshot(() => {
      store.listLiveRebindings()[0]!.request.operationId = "changed";
      assert.deepEqual(store.listLiveRebindings(), [intent]);
      assert.throws(() => threads.withWorkspaceLiveRebindSnapshot(intent, snapshot => {
        snapshot.workspaceBindings![0]!.target.threadId++;
      }), /observation changed/);
      threads.withWorkspaceLiveRebindSnapshot(intent, snapshot => {
        assert.deepEqual(snapshot.workspaceBindings![0]!.target, request.target);
      });
    });
    const released = store.advanceLiveRebind(intent, "release", auth)!;
    assert.deepEqual(threads.observeWorkspaceSnapshot(store.listLiveRebindings), [released]);
  });
});

test("Classic polling checks retained bindings even when the loaded map is empty", async () => {
  await withLiveRebindStoreFixture("leader", "consolidated", async f => {
    const binding = f.request.binding;
    const publish = (workspaceBindings: (typeof binding)[]) =>
      mutateTelegramRuntimeStateSection(f.path, "default", "workspace", () => ({ value: {
        version: 1, source: "snapshot", writtenAtMs: 1000, bot: { threadMode: "disabled" },
        threads: [], workspaceBindings,
      }, result: true }), { isCurrent: () => true });
    publish([]);
    await f.threads.load();
    assert.deepEqual(f.threads.listWorkspaceBindings(), []);
    assert.equal(f.threads.isClassicPollingWorkspaceClear(f.store), true);
    publish([binding]);
    assert.deepEqual(f.threads.listWorkspaceBindings(), []);
    assert.equal(f.threads.isClassicPollingWorkspaceClear(f.store), false);
  });
});

test("Workspace read-only projections reuse identity-checked snapshots without stale or aliased answers", async () => {
  await withLiveRebindStoreFixture("leader", "consolidated", async f => {
    let live = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth, { holdInput: true }))!;
    live = f.store.advanceLiveRebind(live, "release", f.auth)!;
    live = f.store.advanceLiveRebind(live, "issue-cleanup", f.auth)!;
    assert.ok(f.store.registerImplicitTemporaryThread({ journalBindingKey: "temp-source", updateIds: [800] },
      { chatId: 7, threadId: 55 }, "b".repeat(32), f.auth));
    const expected = {
      temporary: [{ chatId: 7, threadId: 55 }],
      protectedOld: [f.request.binding.target],
      requirements: { preDispatchRebind: true, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false },
    };
    const readAll = () => ({
      temporary: f.threads.listTemporaryThreadTargets(),
      protectedOld: f.threads.listProtectedLiveRebindTargets(),
      requirements: f.threads.getWorkspaceReaderRequirements(),
    });
    assert.deepEqual(readAll(), expected);
    const originalBytes = await readFile(f.path, "utf8");
    const warmed = readAll();
    assert.deepEqual(warmed, expected, "Repeated warm reads reuse the validated projection");
    warmed.temporary[0]!.threadId = 99; warmed.temporary.push({ chatId: 7, threadId: 56 });
    warmed.protectedOld[0]!.threadId = 99; warmed.protectedOld.push({ chatId: 7, threadId: 57 });
    warmed.requirements.preDispatchRebind = false;
    assert.deepEqual(readAll(), expected, "Caller mutation never aliases the warm projection");
    assert.equal(await readFile(f.path, "utf8"), originalBytes);

    const current = readTelegramRuntimeState(f.path).profiles.default?.workspace;
    assert.ok(current && typeof current === "object");
    const replacement = structuredClone(current) as Record<string, any>;
    delete replacement.workspaceRestore.liveRebindings;
    replacement.workspaceRestore.revision += 1;
    const temporary = replacement.workspaceRestore.temporaryThreads[0];
    temporary.target.threadId = 66;
    temporary.revision += 1;
    mutateTelegramRuntimeStateSection(f.path, "default", "workspace",
      () => ({ value: replacement, result: true }), { isCurrent: () => true });
    const replacedBytes = await readFile(f.path, "utf8");
    const replacedExpected = {
      temporary: [{ chatId: 7, threadId: 66 }],
      protectedOld: [],
      requirements: { preDispatchRebind: false, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false },
    };
    assert.deepEqual(readAll(), replacedExpected, "Warm reads observe an atomic source replacement");
    assert.deepEqual(f.threads.observeWorkspaceSnapshot(readAll), replacedExpected,
      "Fresh snapshots observe the original read instead of the warm reuse slot");
    assert.equal(await readFile(f.path, "utf8"), replacedBytes);

    const result = await runNodeEval(`
      import * as fs from "node:fs";
      import { mock } from "node:test";
      const path = ${JSON.stringify(f.path)};
      const originalOpen = fs.openSync;
      let opens = 0, counting = false;
      const { default: defaultFs, ...namedFs } = fs;
      mock.module("node:fs", { defaultExport: { ...defaultFs }, namedExports: { ...namedFs,
        openSync(...args) {
          if (counting && String(args[0]) === path && args[1] === "r") opens++;
          return originalOpen(...args);
        },
      } });
      const { createTelegramTopicTargetStore } = await import(${JSON.stringify(new URL("../lib/threads.ts", import.meta.url).href)});
      const store = createTelegramTopicTargetStore({ path, telegramProfile: "default",
        consolidated: { captureAuthority: () => undefined, publishIfOwned: () => ({ committed: false }) } });
      counting = true;
      store.listTemporaryThreadTargets();
      store.listProtectedLiveRebindTargets();
      store.getWorkspaceReaderRequirements();
      const warmOpens = opens;
      opens = 0;
      for (let index = 0; index < 8; index++) {
        store.listTemporaryThreadTargets();
        store.listProtectedLiveRebindTargets();
        store.getWorkspaceReaderRequirements();
      }
      const repeatedOpens = opens;
      opens = 0;
      const observed = store.observeWorkspaceSnapshot(() => store.listTemporaryThreadTargets());
      const freshOpens = opens;
      opens = 0;
      store.listTemporaryThreadTargets();
      const warmAfterFreshOpens = opens;
      console.log(JSON.stringify({ warmOpens, repeatedOpens, freshOpens, warmAfterFreshOpens, observed }));
    `, { nodeArgs: ["--experimental-test-module-mocks"], timeoutMs: 12000 });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.equal(result.signal, null);
    const measured = JSON.parse(result.stdout.trim()) as {
      warmOpens: number; repeatedOpens: number; freshOpens: number; warmAfterFreshOpens: number; observed: unknown;
    };
    assert.equal(measured.warmOpens, 1, "The first warm read validates one source snapshot");
    assert.equal(measured.repeatedOpens, 0, "Repeated mixed warm reads require no additional opens");
    assert.ok(measured.freshOpens >= 1, "observeWorkspaceSnapshot performs a fresh original read");
    assert.equal(measured.warmAfterFreshOpens, 0, "Fresh observation leaves warm reuse intact");
    assert.deepEqual(measured.observed, [{ chatId: 7, threadId: 66 }]);

    await rm(f.path);
    const empty = {
      temporary: [], protectedOld: [],
      requirements: { preDispatchRebind: false, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false },
    };
    assert.deepEqual(readAll(), empty, "Deleted state is not served from the warm snapshot");
    assert.equal(existsSync(f.path), false, "Warm reads never recreate a deleted state file");
    await writeFile(f.path, replacedBytes, { mode: 0o600 });
    assert.deepEqual(readAll(), replacedExpected, "A restored source repopulates the warm projection");
    await writeFile(f.path, "{", { mode: 0o600 });
    for (const read of [() => f.threads.listTemporaryThreadTargets(),
      () => f.threads.listProtectedLiveRebindTargets(), () => f.threads.getWorkspaceReaderRequirements()])
      assert.throws(read, /Telegram runtime state is unreadable/u,
        "Corrupted state is never served from the warm snapshot");
    assert.equal(await readFile(f.path, "utf8"), "{", "Read-only projections never repair canonical evidence");
    await writeFile(f.path, replacedBytes, { mode: 0o600 });
  });
});

for (const targetKind of ["old", "new", "unrelated"] as const) for (const boundary of ["before", "after-grant"] as const) {
  test(`Live Restore rechecks late provisioning recovery (${targetKind}, ${boundary})`, async () => {
    await fixture(async f => {
      const pending = { id: "late-target", owner: "manual-follower" as const, instanceId: "other", slot: "X", startedAtMs: 1 };
      f.threads.upsertPendingProvision(pending); await f.threads.persist();
      const committed = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth, { holdInput: true }))!;
      const released = f.store.advanceLiveRebind(committed, "release", f.auth)!;
      const expected = boundary === "after-grant" ? f.store.advanceLiveRebind(released, "issue-cleanup", f.auth)! : released;
      const target = targetKind === "old" ? f.request.binding.target : targetKind === "new" ? f.request.target : { chatId: 7, threadId: 99 };
      await writeFile(`${f.path}.provision-recovery.json`, JSON.stringify({ [pending.id]: { instanceId: pending.instanceId, target } }), { mode: 0o600 });
      const bytes = await readFile(f.path, "utf8");
      if (targetKind === "unrelated") {
        f.threads.withWorkspaceLiveRebindSnapshot(expected, () => {});
        if (boundary === "before") assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), false);
      } else {
        assert.throws(() => f.threads.withWorkspaceLiveRebindSnapshot(expected, () => {}), /provisioning recovery conflict/);
        if (boundary === "before") {
          assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), true);
          assert.throws(() => f.store.advanceLiveRebind(expected, "issue-cleanup", f.auth), /provisioning recovery conflict/);
        }
      }
      assert.equal(await readFile(f.path, "utf8"), bytes, "Late target evidence never gets erased to obtain a cleanup grant");
    });
  });
}

test("Restore count pressure cannot turn a queued polling receipt into proof of a pruned Thread", async () => {
  await withLiveRebindStoreFixture("follower", "consolidated", async ({ threads, request, open, auth, path }) => {
    const client = recipient("follower");
    let now = 1000;
    const store = open({ getNowMs: () => now });
    const journal = { path: resolveTelegramSessionPollingJournalPath("leader", dirname(path)),
      botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" }) };
    const journalBindingKey = createTelegramUpdateJournalBindingKey(journal);
    const owner = { instanceId: client.instanceId, processId: process.pid, processBirthId: "fixture", sessionGeneration: 1 };
    const inbox = createTelegramUpdateJournalStore({ ...journal, queueRuntimeIdentity: owner, getNowMs: () => now });
    const original = request.binding.target;
    let target = original;
    const queueHere = (id: number) => {
      const old = target;
      inbox.appendBatch([{ update_id: id, message: { message_id: id, chat: { id: old.chatId, type: "private" },
        message_thread_id: old.threadId, text: "Waiting" } }]);
      inbox.markQueued({ queueKind: "prompt", receiptId: `waiting-${id}`, sourceUpdateIds: [id], owner });
      const queued = { journalBindingKey, acquiredAtMs: inbox.read().entries.find(row => row.updateId === id)!.queueOwner!.acquiredAtMs };
      return () => threads.hasPublishedFollowerBinding({
        instanceId: client.instanceId, profileKey: request.owner.profileKey, sessionId: client.sessionId,
        cwd: request.binding.cwd, slot: "A", target, previousTurn: { target: old, registrationGeneration: client.generation, queued },
      });
    };
    const oldest = queueHere(1);
    let newer: ReturnType<typeof queueHere> | undefined;
    let receipts = inbox.read().entries;
    // Model busy-session expiry at the store boundary; do not prefill the snapshot or shorten its limits.
    for (let move = 1; move <= 27; move++) {
      const binding = threads.getWorkspaceBindingByTarget(target, client.sessionId)!;
      target = { chatId: original.chatId, threadId: 100 + move };
      const intent = await store.commitLiveRebind({ operationId: `pressure-${move}`, binding, target,
        owner: threads.list().find(row => row.instanceId === client.instanceId)!,
        source: { journalBindingKey, updateIds: [move * 2] } }, client, auth, { holdInput: true });
      assert.ok(intent);
      const released = store.advanceLiveRebind(intent, "release", auth)!;
      const issued = store.advanceLiveRebind(released, "issue-input", auth)!;
      const accepted = store.advanceLiveRebind(issued, "accept-input", auth)!;
      now += TELEGRAM_LIVE_REBIND_CLEANUP_SCHEDULE.windowMs;
      assert.ok(store.advanceLiveRebind(accepted, "not-issued", auth));
      if (move === 1) {
        newer = queueHere(3);
        receipts = inbox.read().entries;
        assert.deepEqual(receipts.map(row => row.state), ["queued", "queued"]);
      }
      const pressure = (protectsQueuedHistory: NonNullable<Parameters<typeof open>[0]>["protectsQueuedHistory"]) =>
        open({ protectsQueuedHistory }).liveRebindPressure({ binding: threads.getWorkspaceBindingByTarget(target)!,
          owner: threads.list()[0]!, source: { journalBindingKey, updateIds: [move * 2 + 2] },
          target: { ...target, threadId: target.threadId + 1 } }, client, auth.executor);
      if (move < 26) {
        assert.equal(pressure(() => assert.fail("No queue read below capacity")), undefined);
      } else if (move === 26) {
        assert.equal(oldest(), true);
        assert.equal(pressure(rows => {
          assert.deepEqual(rows.map(row => row.request.binding.target), [original]);
          const prior = rows[0]!;
          return prior.request.source.journalBindingKey === journalBindingKey && inbox.read().entries.some(row =>
            row.queueOwner?.instanceId === prior.recipient.instanceId && row.queueOwner.acquiredAtMs <= prior.createdAtMs);
        }), "queued");
        assert.equal(pressure(() => false), undefined);
        // Bypass the chooser veto once to witness why a surviving receipt cannot substitute for this link.
      }
    }
    const retained = store.listLiveRebindings();
    assert.equal(retained.length, 26);
    assert.ok(retained.every(row => row.request.binding.target.threadId !== original.threadId));
    assert.equal(oldest(), false);
    assert.equal(newer?.(), true);
    assert.deepEqual(inbox.read().entries, receipts);

    // All mandatory rows must refuse a new selection even with an empty queue.
    const wire = JSON.parse(await readFile(path, "utf8")).profiles.default.workspace;
    wire.workspaceRestore.liveRebindings = retained.map(row => ({ ...row, oldTargetProtected: true }));
    const fullPath = join(dirname(path), "mandatory.json");
    await writeFile(fullPath, JSON.stringify(wire), { mode: 0o600 });
    const full = open({ threadStore: createTelegramTopicTargetStore({ path: fullPath }),
      protectsQueuedHistory: () => assert.fail("Mandatory protections cannot be evicted") });
    assert.equal(full.liveRebindPressure(request, client, auth.executor), "capacity");
  });
});

test("Restore byte pressure preserves the previous binding and queued history before relocation", async () => {
  await withLiveRebindStoreFixture("follower", "consolidated", async ({ threads, request, auth, open }) => {
    const client = recipient("follower");
    // Valid historical journal keys make two individually valid moves exceed the real 1 MiB cap.
    const journalBindingKeys = Array.from({ length: 1050 }, (_, i) => String(i).padStart(512, "x"));
    threads.upsertWorkspaceBinding({ ...request.binding, journalBindingKeys });
    await threads.persist();
    const binding = threads.getWorkspaceBindingByTarget(request.binding.target)!;
    assert.ok(Buffer.byteLength(JSON.stringify(binding)) > 512 * 1024);
    let queued = true;
    const checks: string[] = [];
    const store = open({ protectsQueuedHistory: (rows, phase) => {
      checks.push(phase);
      return queued && rows.some(row => row.request.operationId === request.operationId);
    } });
    const first = (await store.commitLiveRebind({ ...request, binding }, client, auth, { holdInput: true }))!;
    const released = store.advanceLiveRebind(first, "release", auth)!;
    const issued = store.advanceLiveRebind(released, "issue-input", auth)!;
    const accepted = store.advanceLiveRebind(issued, "accept-input", auth)!;
    const finished = store.advanceLiveRebind(accepted, "not-issued", auth)!;
    const next = { ...request, operationId: "next", target: { chatId: 7, threadId: 55 },
      binding: threads.getWorkspaceBindingByTarget(request.target)!, owner: threads.list()[0]!,
      source: { ...request.source, updateIds: [9] } };
    const move = () => store.commitLiveRebind(next, client, auth, { holdInput: true });
    assert.equal(store.liveRebindPressure(next, client, auth.executor), "queued");
    await assert.rejects(move(), /queued history/);
    assert.deepEqual(store.listLiveRebindings(), [finished]);
    assert.deepEqual(threads.getWorkspaceBindingByTarget(request.target), next.binding);
    queued = false;
    assert.equal(store.liveRebindPressure(next, client, auth.executor), undefined);
    assert.ok(await move());
    assert.deepEqual(checks, ["try", "relocate", "try", "relocate"]);
    assert.deepEqual(store.listLiveRebindings().map(row => row.request.operationId), ["next"]);
  });
});

test("Queued predecessor continuity requires each accepted move under the original registration and journal", async () => {
  for (const change of ["none", "generation", "journal", "issued", "capacity"] as const) {
    await withLiveRebindStoreFixture("follower", change === "capacity" ? "standalone" : "consolidated", async ({ threads, request, store, auth, open, path }) => {
      const client = recipient("follower");
      const finish = (intent: TelegramWorkspaceLiveRebindIntent, writer = store) => {
        const released = writer.advanceLiveRebind(intent, "release", auth)!;
        const issued = writer.advanceLiveRebind(released, "issue-input", auth)!;
        return writer.advanceLiveRebind(issued, "accept-input", auth)!;
      };
      const first = (await store.commitLiveRebind(request, client, auth, { holdInput: true }))!;
      assert.ok(store.advanceLiveRebind(finish(first), "not-issued", auth));
      const target = { ...request.target, threadId: 55 };
      const generation = change === "generation" ? "replacement" : client.generation;
      const second = await store.commitLiveRebind({ operationId: "next", target,
        owner: threads.list().find(row => row.instanceId === client.instanceId)!,
        binding: threads.getWorkspaceBindingByTarget(request.target, client.sessionId)!,
        source: { journalBindingKey: change === "journal" ? "other" : request.source.journalBindingKey, updateIds: [9] },
      }, { ...client, generation }, auth, { holdInput: true });
      assert.ok(second);
      const current = (acquiredAtMs: number) => threads.hasPublishedFollowerBinding({
        instanceId: client.instanceId, profileKey: request.owner.profileKey, sessionId: client.sessionId,
        cwd: request.binding.cwd, slot: "A", target, previousTurn: { target: request.binding.target,
          registrationGeneration: generation, queued: { journalBindingKey: request.source.journalBindingKey, acquiredAtMs } },
      });
      assert.equal(current(first.createdAtMs), false);
      if (change === "capacity") {
        const snapshot = JSON.parse(await readFile(path, "utf8")).workspaceRestore;
        assert.equal(snapshot.liveRebindings.length, 2);
        const maxBytes = Buffer.byteLength(JSON.stringify(snapshot));
        const guarded = open({ maxBytes, protectsQueuedHistory: (rows, phase) => {
          assert.equal(phase, "try");
          return rows.some(row => row.request.operationId === first.request.operationId);
        } });
        assert.throws(() => guarded.advanceLiveRebind(second, "release", auth), /queued history/);
        assert.deepEqual(guarded.listLiveRebindings(), snapshot.liveRebindings);
        const bounded = open({ maxBytes });
        const accepted = finish(second, bounded);
        const finished = bounded.advanceLiveRebind(accepted, "not-issued", auth)!;
        assert.deepEqual(bounded.listLiveRebindings(), [finished]);
        assert.equal(current(first.createdAtMs), false);
        return;
      }
      const accepted = finish(second);
      assert.equal(current(first.createdAtMs), change === "none" || change === "issued");
      assert.ok(store.advanceLiveRebind(accepted, change === "issued" ? "issue-cleanup" : "not-issued", auth));
      assert.equal(current(first.createdAtMs), change === "none");
      assert.equal(current(first.createdAtMs + 1), false);
    });
  }
});

test("Consecutive Live Rebinds can separate a waiting receipt from its original Thread without transferring custody", async () => {
  for (const reverse of [false, true]) await withLiveRebindStoreFixture("follower", "consolidated", async ({ threads, request, store, auth, path, open }) => {
    const donor = recipient("follower"), peer = { ...donor, instanceId: "peer", sessionId: "other" };
    const origin = { sessionId: donor.sessionId, recipientBindingKey: request.owner.profileKey };
    const owner = { kind: "manual-follower" as const, instanceId: peer.instanceId, telegramProfile: "default" };
    const destination = { sessionId: peer.sessionId, recipientBindingKey: getTelegramThreadOwnerKey(owner) };
    const old = request.binding.target, other = { chatId: old.chatId, threadId: 20 };
    threads.upsertWorkspaceBinding({ ...request.binding, journalSources: [origin] });
    threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, peer.sessionId)!,
      target: other, slot: "B", updatedAtMs: 1, journalSources: [destination] });
    threads.upsert({ owner, instanceId: peer.instanceId,
      profileKey: destination.recipientBindingKey, target: other, slot: "B", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    await threads.persist();
    const checkSources = () => {
      assert.deepEqual(threads.resolvePublishedHandoffSource(donor.instanceId), origin);
      assert.deepEqual(threads.resolvePublishedHandoffSource(peer.instanceId), destination);
    };
    checkSources();
    const queueOwner = { instanceId: donor.instanceId, processId: process.pid, processBirthId: `${process.pid}:donor`, sessionGeneration: 1 };
    const inbox = createTelegramUpdateJournalStore({ queueRuntimeIdentity: queueOwner,
      path: resolveTelegramSessionJournalPath(origin.sessionId, origin.recipientBindingKey, dirname(path)),
      botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "123:fixture" }) });
    inbox.appendBatch([{ update_id: 1, message: { message_id: 1, chat: { id: old.chatId, type: "private" }, message_thread_id: old.threadId, text: "Waiting" } }]);
    inbox.markQueued({ queueKind: "prompt", receiptId: "waiting", sourceUpdateIds: [1], owner: queueOwner });
    const before = inbox.read();
    assert.equal(before.entries[0]?.queueOwner?.instanceId, donor.instanceId);
    const move = (client: typeof donor, from: typeof old, target: typeof old, id: number) => store.commitLiveRebind({
      operationId: `move-${id}`, owner: threads.list().find(row => row.instanceId === client.instanceId)!,
      binding: threads.getWorkspaceBindingByTarget(from, client.sessionId)!, target,
      source: { journalBindingKey: request.source.journalBindingKey, updateIds: [id] },
    }, client, auth, { holdInput: true });
    const first = await move(donor, old, request.target, 2);
    assert.ok(first);
    const released = store.advanceLiveRebind(first, "release", auth)!;
    const previous = (generation = donor.generation, target = old, queued?: { journalBindingKey: string; acquiredAtMs: number }) => threads.hasPublishedFollowerBinding({
      instanceId: donor.instanceId, profileKey: request.owner.profileKey, sessionId: donor.sessionId,
      cwd: request.binding.cwd, slot: "A", target: request.target, previousTurn: { target, registrationGeneration: generation, queued },
    });
    assert.equal(previous(), false, "Held input has not authorized the moved recipient");
    const issued = store.advanceLiveRebind(released, "issue-input", auth)!;
    assert.equal(previous(), true);
    const accepted = store.advanceLiveRebind(issued, "accept-input", auth)!;
    assert.equal(previous(), true);
    assert.equal(previous("replaced"), false);
    assert.equal(previous(donor.generation, other), false);
    assert.equal(await move(peer, other, old, 3), undefined, "An active cleanup still reserves the old Thread");
    const unrelated = { chatId: old.chatId, threadId: 54 };
    const finishPeer = (separate: TelegramWorkspaceLiveRebindIntent) => {
      const peerReleased = store.advanceLiveRebind(separate, "release", auth)!;
      const peerIssued = store.advanceLiveRebind(peerReleased, "issue-input", auth)!;
      const peerAccepted = store.advanceLiveRebind(peerIssued, "accept-input", auth)!;
      assert.ok(store.advanceLiveRebind(peerAccepted, "not-issued", auth));
    };
    if (reverse) {
      finishPeer((await move(peer, other, unrelated, 4))!);
      const workspace = readTelegramRuntimeState(path).profiles.default!.workspace;
      const snapshot = parseTelegramWorkspaceStateSection(workspace, "default")!.workspaceRestore!;
      assert.equal(snapshot.liveRebindings?.length, 2);
      const bounded = open({ maxBytes: Buffer.byteLength(JSON.stringify(snapshot)) });
      const finished = bounded.advanceLiveRebind(accepted, "not-issued", auth);
      assert.ok(finished);
      assert.deepEqual(bounded.listLiveRebindings(), [finished]);
      checkSources();
      assert.deepEqual(inbox.read(), before);
      return;
    }
    // The ordinary cleanup window ended without a delete, not with an uncertain or protected target.
    assert.ok(store.advanceLiveRebind(accepted, "not-issued", auth));
    assert.equal(previous(), false, "Historical membership alone cannot protect a new active turn");
    const custody = { journalBindingKey: request.source.journalBindingKey, acquiredAtMs: first.createdAtMs - 1 };
    assert.equal(previous(donor.generation, old, custody), true);
    assert.equal(previous("replaced", old, custody), false);
    assert.equal(previous(donor.generation, old, { ...custody, journalBindingKey: "foreign" }), false);
    assert.equal(previous(donor.generation, old, { ...custody, acquiredAtMs: first.createdAtMs + 1 }), false);
    // Ending cleanup frees the store reservation, not the proof needed for an in-place chooser.
    const inspect = (unboundThreadId: number) => store.inspectTemporaryThreadTarget({ unboundThreadId }, auth)?.kind;
    assert.equal(inspect(53), "unbound");
    assert.equal(inspect(old.threadId), "unknown", "Retained Live Rebind history still identifies the old Thread");
    const separate = (await move(peer, other, unrelated, 4))!;
    assert.ok(separate);
    assert.equal(previous(donor.generation, old, custody), true);
    assert.equal(previous(), false);
    finishPeer(separate);
    assert.equal(previous(donor.generation, old, custody), true);
    assert.equal(previous("replaced", old, custody), false);
    // The following store-level counterfactual is not an operator-reachable chooser action.
    assert.ok(await move(peer, unrelated, old, 5));
    assert.equal(previous(donor.generation, old, custody), false, "Queued custody cannot override reassignment");
    assert.equal(threads.getWorkspaceBindingByTarget(old)?.sessionId, peer.sessionId);
    assert.equal(threads.getWorkspaceBindingByTarget(request.target)?.sessionId, donor.sessionId);
    checkSources();
    assert.deepEqual(inbox.read(), before);
  });
});

for (const cleanup of ["issued", "unknown"] as const) {
  test(`Protected Restore old target allows only unrelated provisioning (${cleanup})`, async () => {
    await withLiveRebindStoreFixture("leader", "consolidated", async f => {
      const committed = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth, { holdInput: true }))!;
      const released = f.store.advanceLiveRebind(committed, "release", f.auth)!;
      const issued = f.store.advanceLiveRebind(released, "issue-cleanup", f.auth)!;
      const retained = cleanup === "unknown" ? f.store.advanceLiveRebind(issued, "unknown", f.auth)! : issued;
      const unrelated = { id: "unrelated", owner: "leader" as const, instanceId: "other", workspaceBindingKey: "other-binding", slot: "X", startedAtMs: 1 };
      f.threads.upsertPendingProvision(unrelated);
      await f.threads.persist();
      assert.deepEqual(f.store.listLiveRebindings(), [retained], "Unrelated provisioning cannot erase the delete grant or uncertainty");
      assert.deepEqual(f.threads.listPendingProvisions(), [unrelated]);
      for (const collision of [
        { target: f.request.binding.target }, { target: f.request.target },
        { slot: f.request.binding.slot }, { workspaceBindingKey: f.request.binding.bindingKey },
      ]) assert.throws(() => f.threads.upsertPendingProvision({ ...unrelated, id: "collision", ...collision }), /Protected Workspace Restore provisioning conflict/);
      assert.deepEqual(f.threads.listProtectedLiveRebindTargets(), [f.request.binding.target]);
    });
  });
}

for (const role of ["leader", "follower"] as const) {
for (const layout of ["standalone", "consolidated"] as const) {
for (const fault of ["clear", "unreleased", "issued", "wrong-target", "dirty-binding", "binding", "live-record", "stale-record", "reservation", "provision", "untargeted-provision", "unrelated-provision", "provision-slot", "provision-binding", "provision-owner", "cleanup", "recipient-claim", "foreign-claim", "orphan-claim", "unrelated-claim", "canonical-only"] as const) {
  test(`Live cleanup protection observes canonical and warm ownership without legacy exemptions (${role}, ${layout}, ${fault})`, async () => {
    await withLiveRebindStoreFixture(role, layout, async f => {
      const committed = (await f.store.commitLiveRebind(f.request, recipient(role), f.auth))!;
      const released = f.store.advanceLiveRebind(committed, "release", f.auth)!;
      let expected = structuredClone(released);
      if (fault === "unreleased") expected = committed;
      if (fault === "issued") expected = f.store.advanceLiveRebind(released, "issue-cleanup", f.auth)!;
      if (fault === "wrong-target") expected.request.binding.target.threadId = 99;
      const old = f.request.binding.target;
      // Native corruption injection represents refused/unknown ownership, not a new publication permission.
      const injectCanonical = (mutate: (file: { workspaceBindings: unknown[]; threads: unknown[]; reservations?: unknown[]; pendingProvisions?: unknown[] }) => void) => {
        withTelegramFileTransaction(`${f.path}.transaction`, () => {
          const root = JSON.parse(readFileSync(f.path, "utf8"));
          mutate(layout === "consolidated" ? root.profiles.default.workspace : root);
          writeFileSync(f.path, JSON.stringify(root), { mode: 0o600 });
        });
      };
      if (fault === "dirty-binding") f.threads.upsertWorkspaceBinding({ ...f.threads.listWorkspaceBindings()[0]!, target: old });
      if (fault === "binding" || fault === "canonical-only") {
        const identity = createTelegramWorkspaceBindingIdentity("/other", 0, "other-session")!;
        injectCanonical(file => file.workspaceBindings.push({ ...f.request.binding, ...identity, slot: "B", target: old }));
        if (fault === "canonical-only") {
          const cold = createTelegramTopicTargetStore({ path: f.path, telegramProfile: "default", getNowMs: () => 1000 });
          assert.equal(cold.isWorkspaceLiveRebindCleanupTargetProtected(expected), true, "An uninitialized local claim projection cannot certify absence");
        }
      }
      if (fault === "live-record" || fault === "stale-record") {
        const record = { profileKey: "other", target: old, instanceId: "other", slot: "B", status: fault === "live-record" ? "active" as const : "stale" as const,
          createdAtMs: 1000, updatedAtMs: 1000 };
        if (fault === "live-record") injectCanonical(file => file.threads.push(record));
        else f.threads.upsert(record);
      }
      if (fault === "reservation") injectCanonical(file => (file.reservations ??= []).push({ target: old, slot: "B", reason: "pending ownership", createdAtMs: 800, updatedAtMs: 800, expiresAtMs: 900 }));
      if (fault === "provision") injectCanonical(file => (file.pendingProvisions ??= []).push({ id: "other-provision", owner: "leader", instanceId: "other", slot: "B", target: old, startedAtMs: 900, expiresAtMs: 950 }));
      if (fault === "untargeted-provision" || fault === "unrelated-provision") {
        f.threads.upsertPendingProvision({ id: "other-provision", owner: "leader", instanceId: "other", slot: "B", startedAtMs: 900,
          ...(fault === "unrelated-provision" ? { target: { chatId: old.chatId, threadId: 77 } } : {}) }); await f.threads.persist();
      }
      if (fault === "provision-slot" || fault === "provision-binding" || fault === "provision-owner") {
        injectCanonical(file => (file.pendingProvisions ??= []).push({ id: "conflicting", owner: "leader", instanceId: "other", startedAtMs: 900,
          ...(fault === "provision-slot" ? { slot: f.request.binding.slot } : fault === "provision-binding"
            ? { workspaceBindingKey: f.request.binding.bindingKey } : { instanceId: f.request.owner.instanceId }) }));
      }
      if (fault === "cleanup") { f.threads.upsertPendingCleanup({ id: "other-cleanup", owner: "leader", instanceId: "other", runtimeGeneration: "other", target: old, requestedAtMs: 1000 }); await f.threads.persist(); }
      if (fault === "recipient-claim" || fault === "foreign-claim") {
        const claim = f.threads.claimWorkspaceIdentity(f.request.binding.cwd, fault === "recipient-claim" ? f.request.owner.instanceId! : "contender",
          fault === "foreign-claim" ? f.request.owner.instanceId : undefined, { existingBindingOnly: true, sessionId: f.request.binding.sessionId });
        assert.ok(claim);
      }
      if (fault === "orphan-claim" || fault === "unrelated-claim") {
        const claim = f.threads.claimWorkspaceIdentity("/other", "other", undefined, { sessionId: "other-session" }); assert.ok(claim);
        if (fault === "unrelated-claim") { f.threads.upsertWorkspaceBinding({ ...f.request.binding, ...claim, target: { chatId: old.chatId, threadId: 77 } }, "other"); await f.threads.persist(); }
      }
      const corrupted = ["binding", "canonical-only", "live-record", "reservation", "provision", "provision-slot", "provision-binding", "provision-owner"].includes(fault);
      const bytes = await readFile(f.path, "utf8"), bindings = f.threads.listWorkspaceBindings(), records = f.threads.list();
      const operations = corrupted ? undefined : f.store.listLiveRebindings();
      const protectedNow = !["clear", "stale-record", "recipient-claim", "unrelated-claim", "unrelated-provision", "untargeted-provision"].includes(fault);
      assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), protectedNow);
      assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), protectedNow, "A read grants no issued or retained cleanup action");
      assert.equal(await readFile(f.path, "utf8"), bytes); assert.deepEqual(f.threads.listWorkspaceBindings(), bindings); assert.deepEqual(f.threads.list(), records);
      if (!corrupted) assert.deepEqual(f.store.listLiveRebindings(), operations);
      if (fault === "clear") {
        assert.ok(f.threads.claimWorkspaceIdentity(f.request.binding.cwd, "late-contender", f.request.owner.instanceId,
          { existingBindingOnly: true, sessionId: f.request.binding.sessionId }));
        assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), true, "An earlier clear sample does not hide a new current claim");
        f.threads.releaseWorkspaceClaim("late-contender");
        assert.equal(f.threads.isWorkspaceLiveRebindCleanupTargetProtected(expected), false);
        assert.equal(await readFile(f.path, "utf8"), bytes);
      }
    });
  });
}
}
}

for (const operation of ["rename", "reset"] as const) {
for (const fault of ["current", "wrong-intent", "observer-refusal", "observer-change"] as const) {
  test(`Live name ${operation} publication observes its exact owned Workspace frame (${fault})`, async () => {
    await withLiveRebindStoreFixture("leader", "consolidated", async f => {
      const committed = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth))!;
      const intent = f.store.advanceLiveRebind(committed, "release", f.auth)!;
      if (operation === "reset") { f.threads.renameByTarget(f.request.target, "Azure"); await f.threads.persist(); }
      const before = await readFile(f.path, "utf8"), observations: unknown[] = [];
      const expected = structuredClone(intent);
      if (fault === "wrong-intent") expected.request.operationId = "other-operation";
      if (fault === "observer-change") {
        assert.throws(() => f.threads.withWorkspaceLiveRebindSnapshot(expected, () => {
          f.store.advanceLiveRebind(intent, "not-issued", f.auth);
        }), /observation changed/, "An observation callback cannot change canonical evidence behind the final grant");
        assert.equal(f.store.listLiveRebindings()[0]?.phase, "finished", "A current observation change is not rolled back");
        return;
      }
      const guard = () => {
        f.threads.withWorkspaceLiveRebindSnapshot(expected, snapshot => {
          observations.push(structuredClone(snapshot));
          assert.deepEqual(snapshot.workspaceBindings?.[0]?.target, f.request.target);
          if (fault === "observer-refusal") throw new Error("Observer refused current authority");
        });
        return true;
      };
      const result = operation === "rename" ? f.threads.renameByTargetAndPersist(f.request.target, "Azure", { updateDisplayTitle: true }, guard)
        : f.threads.clearManualNameByTargetAndPersist(f.request.target, "A", guard);
      if (fault === "current") {
        await result;
        assert.ok(observations.length > 2, "Same exact guard must observe inside native publication as well as entry/result");
        assert.equal(f.threads.getWorkspaceBindingByTarget(f.request.target, f.request.binding.sessionId)?.manualThreadName,
          operation === "rename" ? "Azure" : undefined);
        assert.deepEqual(f.store.listLiveRebindings(), [intent], "Name observation/publication cannot transition the live operation");
      } else { await assert.rejects(result, /observation changed|Observer refused/); assert.equal(await readFile(f.path, "utf8"), before); }
      assert.deepEqual(f.threads.listPendingCleanups(), []);
    });
  });
}
}

for (const role of ["leader", "follower"] as const) {
  for (const layout of ["standalone", "consolidated"] as const) {
    test(`Live rebinding store commits one binding and operation, then finishes without proof or rollback (${role}, ${layout})`, async () => {
      await withLiveRebindStoreFixture(role, layout, async f => {
        const beforeRoot = layout === "consolidated" ? readTelegramRuntimeState(f.path) : undefined;
        const intent = (await f.store.commitLiveRebind(f.request, recipient(role), f.auth))!;
        assert.ok(intent); assert.equal(intent.phase, "rebound");
        assert.deepEqual(f.open().listLiveRebindings(), [intent]);
        assert.equal(f.threads.listWorkspaceBindings()[0]?.sessionId, f.request.binding.sessionId);
        assert.equal(f.threads.listWorkspaceBindings()[0]?.slot, f.request.binding.slot);
        assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.target);
        assert.deepEqual(f.threads.list()[0]?.target, f.request.target);
        const bytes = await readFile(f.path, "utf8");
        assert.deepEqual(await f.store.commitLiveRebind(f.request, recipient(role), f.auth), intent);
        assert.equal(await readFile(f.path, "utf8"), bytes, "A duplicate commit is a read, not another relocation");
        assert.equal(f.store.advanceLiveRebind(intent, "issue-cleanup", f.auth), undefined);
        assert.equal(f.store.advanceLiveRebind(intent, "confirmed", f.auth), undefined);
        const released = f.store.advanceLiveRebind(intent, "release", f.auth)!;
        assert.ok(released);
        assert.equal(f.store.advanceLiveRebind(intent, "release", f.auth), undefined, "Stale revision cannot release again");
        const issued = f.store.advanceLiveRebind(released, "issue-cleanup", f.auth)!;
        assert.ok(issued);
        assert.equal(f.store.advanceLiveRebind(issued, "issue-cleanup", f.auth), undefined, "Issued deletion never grants another attempt");
        assert.equal(f.store.advanceLiveRebind(issued, "not-issued", f.auth), undefined);
        const finished = f.store.advanceLiveRebind(issued, "unknown", f.auth)!;
        assert.equal(finished.phase, "finished"); assert.equal(finished.cleanup, "unknown");
        assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.target, "Unknown cleanup cannot roll back the binding");
        assert.equal(f.store.advanceLiveRebind(finished, "release", f.auth), undefined);
        const nextRequest = { ...f.request, operationId: "next-live", source: { journalBindingKey: "next-source", updateIds: [102] },
          binding: f.threads.listWorkspaceBindings()[0]!, owner: f.threads.list()[0]!, target: { chatId: 7, threadId: 43 } };
        const next = (await f.store.commitLiveRebind(nextRequest, recipient(role), f.auth))!;
        assert.ok(next, "Terminal failure is not a permanent rebinding blocker");
        assert.deepEqual(f.store.listLiveRebindings(), [next], "Only terminal live metadata is pruned on the next attempt");
        if (beforeRoot) {
          const afterRoot = readTelegramRuntimeState(f.path);
          assert.deepEqual(afterRoot.profiles.default?.transport, beforeRoot.profiles.default?.transport);
        }
      });
    });
    for (const boundary of ["after-write-before-rename", "after-rename"] as const) {
      test(`Live rebinding store publication is atomic and reads its lost reply (${role}, ${layout}, ${boundary})`, async () => {
        await withLiveRebindStoreFixture(role, layout, async f => {
          const before = await readFile(f.path, "utf8");
          const store = f.open({ onPublicationBoundary(at) { if (at === boundary) throw new Error("lost live publication reply"); } });
          if (boundary === "after-write-before-rename") {
            await assert.rejects(() => store.commitLiveRebind(f.request, recipient(role), f.auth), /lost live publication reply/);
            assert.equal(await readFile(f.path, "utf8"), before);
            assert.deepEqual(f.open().listLiveRebindings(), []);
            assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.binding.target);
          } else {
            const intent = await store.commitLiveRebind(f.request, recipient(role), f.auth);
            assert.ok(intent, "An exact retained operation reconciles publication, not target equality");
            assert.deepEqual(f.open().listLiveRebindings(), [intent]);
            let target;
            f.threads.withWorkspaceRestoreSnapshot(intent, snapshot => {
              target = snapshot.workspaceBindings?.[0]?.target;
              return undefined;
            });
            assert.deepEqual(target, f.request.target, "Read the canonical transaction, not a potentially stale warm projection");
          }
        });
      });
    }
    test(`Live rebinding store rechecks authority at the actual rename boundary (${role}, ${layout})`, async () => {
      await withLiveRebindStoreFixture(role, layout, async f => {
        let current = true;
        const auth = { ...f.auth, isCurrent: () => current && f.auth.isCurrent() };
        const before = await readFile(f.path, "utf8");
        const store = f.open({ onPublicationBoundary(at) { if (at === "after-write-before-rename") current = false; } });
        assert.equal(await store.commitLiveRebind(f.request, recipient(role), auth), undefined);
        assert.equal(await readFile(f.path, "utf8"), before, "A staged candidate cannot spend a revoked grant");
        assert.deepEqual(f.open().listLiveRebindings(), []);
      });
    });
    test(`Live rebinding store current-grant loss refuses commit and state transitions (${role}, ${layout})`, async () => {
      await withLiveRebindStoreFixture(role, layout, async f => {
        const before = await readFile(f.path, "utf8");
        const stale = { ...f.auth, isCurrent: () => false };
        assert.equal(await f.store.commitLiveRebind(f.request, recipient(role), stale), undefined);
        assert.equal(await readFile(f.path, "utf8"), before);
        const intent = (await f.store.commitLiveRebind(f.request, recipient(role), f.auth))!;
        const rebound = await readFile(f.path, "utf8");
        assert.equal(f.store.advanceLiveRebind(intent, "release", stale), undefined);
        assert.equal(await readFile(f.path, "utf8"), rebound);
        const replacement = { ...f.auth, executor: { ...f.auth.executor, leaderEpoch: "replacement-epoch" } };
        assert.equal(f.store.advanceLiveRebind(intent, "release", replacement), undefined);
        const ended = f.store.advanceLiveRebind(intent, "not-issued", replacement)!;
        assert.ok(ended, "Current authority may end metadata without borrowing the old dispatch/delete grant");
        assert.deepEqual(ended.executor, intent.executor);
      });
    });
    for (const outcome of ["confirmed", "failed", "unknown", "not-issued"] as const) {
      test(`Live rebinding store records terminal cleanup without journal proof (${role}, ${layout}, ${outcome})`, async () => {
        await withLiveRebindStoreFixture(role, layout, async f => {
          let value = (await f.store.commitLiveRebind(f.request, recipient(role), f.auth))!;
          if (outcome !== "not-issued") value = f.store.advanceLiveRebind(value, "release", f.auth)!;
          if (outcome === "confirmed" || outcome === "unknown") value = f.store.advanceLiveRebind(value, "issue-cleanup", f.auth)!;
          const finished = f.store.advanceLiveRebind(value, outcome, f.auth)!;
          assert.equal(finished.phase, "finished"); assert.equal(finished.cleanup, outcome);
          assert.deepEqual(f.open().listLiveRebindings(), [finished]);
          assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.target);
        });
      });
    }
  }
}

for (const layout of ["standalone", "consolidated"] as const) {
  for (const cleanup of ["confirmed", "failed", "unknown", "deferred"] as const) {
    test(`Pre-dispatch input and cleanup have independent durable grants (${layout}, ${cleanup})`, async () => {
      await withLiveRebindStoreFixture("leader", layout, async f => {
        assert.equal(await f.store.commitLiveRebind(f.request, recipient("follower"), f.auth, { holdInput: true }), undefined);
        let row = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth, { holdInput: true }))!;
        assert.equal(row.inputRelease, "held");
        assert.equal(f.store.advanceLiveRebind(row, "issue-input", f.auth), undefined);
        row = f.store.advanceLiveRebind(row, "release", f.auth)!;
        if (cleanup !== "deferred") {
          row = f.store.advanceLiveRebind(row, "issue-cleanup", f.auth)!;
          assert.deepEqual(f.threads.listProtectedLiveRebindTargets(), [f.request.binding.target], "In-flight issuance protects against unrelated cleanup even before a result can be recorded");
          assert.equal(f.store.advanceLiveRebind(row, "issue-input", f.auth), undefined, "Issued delete has no terminal decision");
          row = f.store.advanceLiveRebind(row, cleanup, f.auth)!;
          assert.equal(row.phase, "finished"); assert.equal(row.inputRelease, "held");
          assert.deepEqual(f.open().listLiveRebindings(), [row], "Terminal cleanup is not input completion");
        }
        const issued = f.store.advanceLiveRebind(row, "issue-input", f.auth)!;
        assert.equal(issued.inputRelease, "issued");
        assert.equal(f.store.advanceLiveRebind(issued, "issue-input", f.auth), undefined, "Input issuance is one-shot too");
        row = f.store.advanceLiveRebind(issued, "accept-input", f.auth)!;
        assert.equal(row.inputRelease, "accepted");
        assert.deepEqual(f.open().listLiveRebindings(), [row]);
        const cold = createTelegramTopicTargetStore({ path: f.path, telegramProfile: "default",
          ...(layout === "consolidated" ? { consolidated: { captureAuthority: () => undefined, publishIfOwned: () => ({ committed: false as const }) } } : {}) });
        const protectedTargets = cleanup === "unknown" ? [f.request.binding.target] : [];
        assert.deepEqual(cold.listProtectedLiveRebindTargets(), protectedTargets, "Protection reads canonical state without warm loading");
        assert.deepEqual(cold.getWorkspaceReaderRequirements(), { preDispatchRebind: true, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false });
        const protect = createTelegramCleanupTargetProtection(cold);
        const action = { kind: "close-delete-unbound-topic", target: f.request.binding.target } as Parameters<typeof protect>[1];
        assert.equal(protect(f.request.binding.target, action), cleanup === "unknown");
        assert.equal(protect(f.request.target, action), false, "Old-target uncertainty does not block the confirmed new target");
        if (cleanup === "unknown") {
          const before = await readFile(f.path, "utf8");
          assert.equal(f.threads.upsertWorkspaceBinding({ ...f.request.binding, target: f.request.binding.target }), undefined);
          assert.equal(await readFile(f.path, "utf8"), before);
          assert.equal(f.store.advanceLiveRebind(row, "issue-cleanup", f.auth), undefined);
        }
      });
    });
  }
  test(`Finished live cleanup leaves the strict temporary-tab cleanup gate unchanged (${layout})`, async () => {
    await withLiveRebindStoreFixture("leader", layout, async f => {
      let live = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth))!;
      live = f.store.advanceLiveRebind(live, "release", f.auth)!;
      live = f.store.advanceLiveRebind(live, "issue-cleanup", f.auth)!;
      assert.equal(f.store.advanceLiveRebind(live, "confirmed", f.auth)?.cleanup, "confirmed");
      const input = { journalBindingKey: "temp-source", updateIds: [800] };
      let entry = f.store.registerImplicitTemporaryThread(input, { chatId: 7, threadId: 55 }, "b".repeat(32), f.auth)!;
      assert.ok(entry);
      assert.equal(f.store.issueTemporaryThreadCleanup(entry, f.auth), undefined,
        "A confirmed live cleanup cannot stand in for the temporary tab's own exact cancellation evidence");
      assert.equal(f.store.recordTemporaryThreadInputCancellation(entry, input, f.auth, id => ({ journalBindingKey: input.journalBindingKey,
        updateId: id, operatorAuthorityId: "telegram-owner:8" })), undefined, "Foreign operator evidence still refuses");
      entry = f.store.recordTemporaryThreadInputCancellation(entry, input, f.auth, id => ({ journalBindingKey: input.journalBindingKey,
        updateId: id, operatorAuthorityId: "telegram-owner:7" }))!;
      const issued = f.store.issueTemporaryThreadCleanup(entry, f.auth)!;
      assert.equal(issued.issued, true);
      assert.equal(f.store.issueTemporaryThreadCleanup(issued.entry, f.auth), undefined, "The strict grant stays one-shot");
      assert.deepEqual(f.store.listLiveRebindings().map(value => value.cleanup), ["confirmed"]);
      assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.target);
    });
  });
}

test("Live rebinding store consumes only target chooser metadata and preserves every saved input", async () => {
  await fixture(async f => {
    const path = join(dirname(f.path), "saved-input.json");
    const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "live-store-fixture" });
    const journal = createTelegramUpdateJournalStore({ path, profileName: "default", botIdentity });
    journal.appendBatch([{ update_id: 100 }, { update_id: 101 }, { update_id: 102 }]);
    const journalBindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: "default", botIdentity });
    const request = { ...f.request, source: { journalBindingKey, updateIds: [100] } };
    let entry = f.store.registerImplicitTemporaryThread(request.source, request.target, "a".repeat(32), f.auth)!;
    assert.ok(entry);
    entry = f.store.recordTemporaryThreadInput(entry, { journalBindingKey, updateIds: [101, 102] }, f.auth)!;
    assert.ok(entry);
    const before = await readFile(path, "utf8");
    const live = await f.store.commitLiveRebind(request, recipient("leader"), f.auth);
    assert.ok(live);
    assert.deepEqual(f.store.listTemporaryThreads(), [], "The new bound target is no longer a temporary chooser");
    assert.equal(await readFile(path, "utf8"), before, "Chooser retirement cannot dispose of selected or sibling inputs");
    assert.deepEqual(journal.read().entries.map(value => value.updateId), [100, 101, 102]);
  });
});

for (const kind of ["reservation", "provision", "binding", "owner", "second-rebind", "forget"] as const) {
  test(`Live rebinding store fences shared Workspace mutation and previous-runtime metadata (${kind})`, async () => {
    await fixture(async f => {
      const intent = (await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth))!;
      assert.ok(intent);
      const before = await readFile(f.path, "utf8");
      if (kind === "reservation") assert.throws(() => f.threads.reserveThread({ target: f.request.binding.target,
        slot: "B", reason: "new-instance", createdAtMs: 1, updatedAtMs: 1 }), /Protected Workspace Restore/);
      if (kind === "provision") assert.throws(() => f.threads.upsertPendingProvision({ id: "other", instanceId: "other",
        owner: "manual-follower", target: f.request.target, startedAtMs: 1, expiresAtMs: 2 }), /Protected Workspace Restore/);
      if (kind === "second-rebind") {
        const next = { ...f.request, operationId: "second", binding: f.threads.listWorkspaceBindings()[0]!,
          owner: f.threads.list()[0]!, target: { chatId: 7, threadId: 43 } };
        assert.equal(await f.store.commitLiveRebind(next, recipient("leader"), f.auth), undefined);
      }
      if (kind === "binding") {
        f.threads.upsertWorkspaceBinding({ ...f.threads.listWorkspaceBindings()[0]!, target: { chatId: 7, threadId: 99 } });
        await assert.rejects(() => f.threads.persist(), /Protected Workspace Restore binding/);
      }
      if (kind === "owner") {
        f.threads.upsert({ ...f.threads.list()[0]!, instanceId: "changed" });
        await assert.rejects(() => f.threads.persist(), /Protected Workspace Restore owner/);
      }
      if (kind === "forget") {
        const auth = { ...f.auth, executor: { ...f.auth.executor, instanceId: "new-runtime" } };
        const forgotten = f.store.forgetPreviousWorld(auth)!;
        assert.deepEqual(forgotten.liveRebindings, [intent]);
        assert.deepEqual(f.store.listLiveRebindings(), []);
        assert.deepEqual(f.threads.listWorkspaceBindings()[0]?.target, f.request.target);
        return;
      }
      assert.equal(await readFile(f.path, "utf8"), before);
    });
  });
}

for (const layout of ["standalone", "consolidated"] as const) {
  for (const boundary of ["current", "queued", "before-publication", "after-publication"] as const) {
    test(`Guarded Workspace persistence fences caller authority (${layout}, ${boundary})`, async () => {
      await withConsolidatedWorkspaceFixture(async f => {
        f.owner.acquire({ cwd: "/repo" });
        let current = true;
        let armed = false;
        const path = layout === "consolidated" ? f.rootPath : join(f.dir, "guarded-state.json");
        const store = createTelegramTopicTargetStore({ path, telegramProfile: "default",
          ...(layout === "consolidated" ? { consolidated: {
            captureAuthority: f.consolidated.captureAuthority,
            publishIfOwned: <T>(...args: Parameters<typeof f.consolidated.publishIfOwned<T>>) => {
              if (armed && boundary === "before-publication") current = false;
              const result = f.consolidated.publishIfOwned(...args);
              if (armed && boundary === "after-publication") current = false;
              return result;
            },
          } } : { commitPersist(commit) {
            if (armed && boundary === "before-publication") current = false;
            commit();
            if (armed && boundary === "after-publication") current = false;
            return true;
          } }),
        });
        await store.load();
        store.setBotState({ threadMode: "enabled" });
        await store.persist();
        const before = await readFile(path, "utf8");
        store.setBotState({ threadMode: "disabled" });
        armed = true;
        const pending = store.persist(() => current);
        if (boundary === "queued") current = false;
        if (boundary === "current") await pending;
        else await assert.rejects(pending, /authority|frame/);
        const after = await readFile(path, "utf8");
        if (boundary === "queued" || boundary === "before-publication") assert.equal(after, before);
        else assert.notEqual(after, before);
        // A lost post-publication result is not permission to roll back or reissue.
        const reopened = createTelegramTopicTargetStore({ path, telegramProfile: "default",
          ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}),
        });
        await reopened.load();
        assert.equal(reopened.getBotState()?.threadMode,
          boundary === "queued" || boundary === "before-publication" ? "enabled" : "disabled");
      });
    });
  }
}

for (const action of ["rename", "reset"] as const) for (const layout of ["standalone", "consolidated"] as const) {
  for (const boundary of ["current", "no-display", "queued", "before-publication", "after-publication", "lost-before", "lost-after", "newer-local", "canonical-name", "newer-after-publication", "newer-title-after-publication"] as const) {
    if ((action === "reset" && boundary === "no-display") || (action === "rename" && boundary === "newer-title-after-publication")) continue;
    test(`Staged ${action === "reset" ? "reset " : ""}manual-name publication never leaves a refused dirty candidate (${layout}, ${boundary})`, async () => {
      await withConsolidatedWorkspaceFixture(async f => {
        f.owner.acquire({ cwd: "/repo" });
        let current = true, armed = false, publications = 0;
        const path = layout === "consolidated" ? f.rootPath : join(f.dir, "manual-name.json");
        const beforePublication = () => {
          if (!armed) return;
          if (boundary === "before-publication") current = false;
          if (boundary === "lost-before") throw new Error("Manual-name publication reply lost before issuance");
          if (boundary === "canonical-name") {
            const change = (value: Record<string, unknown>) => {
              const record = (value.threads as Array<Record<string, unknown>>)[0]!;
              record.manualThreadName = "Canonical";
              const binding = (value.workspaceBindings as Array<Record<string, unknown>>)[0]!;
              binding.manualThreadName = "Canonical"; binding.displayTitle = "Canonical";
              return value;
            };
            if (layout === "consolidated") f.storage.capturePublication()!(value =>
              ({ value: change(structuredClone(value) as Record<string, unknown>), result: true }));
            else writeFileSync(path, `${JSON.stringify(change(JSON.parse(readFileSync(path, "utf8"))))}\n`);
          }
        };
        const afterPublication = () => {
          if (!armed) return;
          publications++;
          if (boundary === "after-publication") current = false;
          if (boundary === "lost-after") throw new Error("Manual-name publication reply lost after issuance");
          if (boundary === "newer-after-publication" || boundary === "newer-title-after-publication") {
            if (boundary === "newer-after-publication") store.renameByTarget({ chatId: 7, threadId: 41 }, "Newer");
            else store.setWorkspaceDisplayTitle(store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 41 }, "first")!, "New title");
            store.setBotState({ threadMode: "enabled" });
          }
        };
        const store = createTelegramTopicTargetStore({ path, telegramProfile: "default", getNowMs: () => 3,
          ...(layout === "consolidated" ? { consolidated: {
            captureAuthority: f.consolidated.captureAuthority,
            publishIfOwned: <T>(...args: Parameters<typeof f.consolidated.publishIfOwned<T>>) => {
              if (boundary !== "canonical-name") beforePublication();
              const result = f.consolidated.publishIfOwned(...args);
              if (result.committed && result.result) afterPublication();
              return result;
            },
          } } : { commitPersist(commit) {
            beforePublication();
            const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
            commit();
            if (readFileSync(path, "utf8") !== before) afterPublication();
            return true;
          } }),
        });
        await store.load();
        const target = { chatId: 7, threadId: 41 };
        for (const [sessionId, threadId, slot, name] of [["first", 41, "A", "Anchor"], ["second", 42, "B", "Beacon"]] as const) {
          if (sessionId === "first") store.upsert({ owner: { kind: "leader", cwd: "/repo", instanceId: sessionId }, profileKey: sessionId,
            instanceId: sessionId, target: { chatId: 7, threadId }, slot, threadName: name,
            status: "active", createdAtMs: 1, updatedAtMs: 1 });
          store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", slot === "A" ? 0 : 1, sessionId)!,
            target: { chatId: 7, threadId }, slot, threadName: name, displayTitle: name, updatedAtMs: 1 });
        }
        if (action === "reset") store.renameByTarget(target, "Retained");
        await store.persist();
        const before = await readFile(path, "utf8");
        const neighbor = store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "second");
        const options = { updateDisplayTitle: boundary !== "no-display" };
        armed = true;
        const pending = action === "rename" ? store.renameByTargetAndPersist(target, "Navigator", options, () => current)
          : store.clearManualNameByTargetAndPersist(target, "A", () => current);
        target.threadId = 99; options.updateDisplayTitle = !options.updateDisplayTitle;
        // A competing publisher must commit before the queued writer takes State, never inside its guard.
        if (layout === "consolidated" && boundary === "canonical-name") beforePublication();
        if (boundary === "queued") current = false;
        if (boundary === "newer-local") {
          store.renameByTarget({ chatId: 7, threadId: 41 }, "Newer");
          store.setBotState({ threadMode: "enabled" });
        }
        if (boundary === "current" || boundary === "no-display") assert.equal((await pending)?.manualThreadName, action === "rename" ? "Navigator" : undefined);
        else await assert.rejects(pending, /authority|frame|reply lost|changed|canonical/);
        armed = false;
        const committed = ["current", "no-display", "after-publication", "lost-after", "newer-after-publication", "newer-title-after-publication"].includes(boundary);
        const committedName = action === "rename" ? "Navigator" : undefined;
        const canonicalName = committed ? committedName : boundary === "canonical-name" ? "Canonical"
          : action === "reset" ? "Retained" : undefined;
        if (!committed && boundary !== "canonical-name") assert.equal(await readFile(path, "utf8"), before);
        const reopen = () => createTelegramTopicTargetStore({ path, telegramProfile: "default",
          ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}) });
        const canonical = reopen(); await canonical.load();
        assert.equal(canonical.getWorkspaceBindingByTarget({ chatId: 7, threadId: 41 }, "first")?.manualThreadName,
          canonicalName);
        assert.deepEqual(canonical.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "second"), neighbor);
        assert.equal(publications, committed ? 1 : 0, "Unknown publication never issues another candidate");
        if ((boundary === "newer-after-publication" || boundary === "newer-title-after-publication") && layout === "consolidated") {
          await assert.rejects(store.persist(), /canonical snapshot changed/);
          const newer = store.getWorkspaceBindingByTarget({ chatId: 7, threadId: 41 }, "first");
          assert.equal(boundary === "newer-after-publication" ? newer?.manualThreadName : newer?.displayTitle,
            boundary === "newer-after-publication" ? "Newer" : "New title",
            "A stale base refuses publication without erasing newer local work or refreshing it away");
          assert.equal(store.getBotState()?.threadMode, "enabled");
          return;
        }
        // A clean ordinary read may observe an issued unknown fact; no selected effect is reconstructed.
        await store.persist();
        store.setBotState({ threadMode: "disabled" });
        await store.persist();
        const later = reopen(); await later.load();
        const selected = later.getWorkspaceBindingByTarget({ chatId: 7, threadId: 41 }, "first");
        assert.equal(selected?.manualThreadName, boundary === "newer-local" || boundary === "newer-after-publication" ? "Newer"
          : canonicalName);
        assert.equal(later.getActiveByInstanceId("first")?.manualThreadName, selected?.manualThreadName);
        assert.equal(selected?.displayTitle, boundary === "newer-title-after-publication" ? "New title"
          : boundary === "no-display" ? "Anchor" : selected?.manualThreadName ?? (action === "reset" && committed ? "A" : "Anchor"));
        assert.deepEqual(later.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, "second"), neighbor);
        assert.equal(later.getBotState()?.threadMode, "disabled", "Refused metadata does not freeze unrelated work");
      });
    });
  }
}


for (const layout of ["standalone", "consolidated"] as const) {
  test(`Staged reset refuses invalid or unavailable entry evidence without effects (${layout})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const path = layout === "consolidated" ? f.rootPath : join(f.dir, "reset-entry.json");
      const store = createTelegramTopicTargetStore({ path, telegramProfile: "default",
        ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}) });
      await store.load();
      const target = { chatId: 7, threadId: 41 };
      store.upsert({ owner: { kind: "leader", cwd: "/repo", instanceId: "first" }, profileKey: "first",
        instanceId: "first", target, slot: "A", threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "first")!,
        target, slot: "A", threadName: "Anchor", updatedAtMs: 1 });
      store.renameByTarget(target, "Retained");
      await store.persist();
      const before = await readFile(path, "utf8"), inode = (await stat(path)).ino;
      for (const [address, title, current] of [[target, "", true], [target, "A", false],
        [{ chatId: 7, threadId: 99 }, "A", true]] as const) {
        assert.equal(await store.clearManualNameByTargetAndPersist(address, title, () => current), undefined);
      }
      const binding = store.listWorkspaceBindings()[0]!;
      store.upsertWorkspaceBinding({ ...binding, target: { chatId: 7, threadId: 99 } });
      assert.equal(await store.clearManualNameByTargetAndPersist(target, "A", () => true), undefined);
      assert.equal(store.getActiveByInstanceId("first")?.manualThreadName, "Retained");
      assert.equal(await readFile(path, "utf8"), before);
      assert.equal((await stat(path)).ino, inode, "Entry refusal publishes no read or candidate");
      await store.refresh!();
      assert.equal(store.getWorkspaceBindingByTarget(target, "first")?.manualThreadName, "Retained");
    });
  });
}

for (const action of ["rename", "reset"] as const) {
for (const layout of ["standalone", "consolidated"] as const) {
  for (const boundary of ["current", "scope", "local", "canonical", "unavailable", "retirement", "publication-frame", ...(action === "reset" ? ["result"] as const : [])] as const) {
    test(`Read-only ${action} observation captures exact local/canonical identity (${layout}, ${boundary})`, async () => {
      await withConsolidatedWorkspaceFixture(async f => {
        f.owner.acquire({ cwd: "/repo" });
        const scope = { path: layout === "consolidated" ? f.rootPath : join(f.dir, `${action}-observation.json`), profile: "default" };
        const store = createTelegramTopicTargetStore({ path: () => scope.path, telegramProfile: () => scope.profile,
          ...(layout === "consolidated" ? { consolidated: f.consolidated } : {}), getNowMs: () => 3 });
        await store.load();
        const target = { chatId: 7, threadId: 41 };
        store.upsert({ owner: { kind: "leader", cwd: "/repo", instanceId: "first", telegramProfile: "default" }, profileKey: "first", instanceId: "first",
          target, slot: "A", threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
        store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-first")!,
          target, slot: "A", threadName: "Anchor", updatedAtMs: 1 });
        store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 1, "session-other")!,
          target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Beacon", updatedAtMs: 1 });
        if (action === "reset") store.renameByTarget(target, "Retained");
        await store.persist();
        const binding = store.listWorkspaceBindings()[0]!, owner = store.list()[0]!;
        const capture = (binding: Parameters<typeof store.captureWorkspaceThreadRenameObservation>[0],
          owner: Parameters<typeof store.captureWorkspaceThreadRenameObservation>[1]) => {
          if (action === "rename") return store.captureWorkspaceThreadRenameObservation(binding, owner);
          const observed = store.captureWorkspaceThreadResetObservation(binding, owner);
          return (title?: string) => title === undefined ? observed.isCurrent() : observed.isResultCurrent(title);
        };
        const current = capture(binding, owner);
        const bytes = await readFile(scope.path, "utf8"), inode = (await stat(scope.path)).ino;
        const local = { records: store.list(), bindings: store.listWorkspaceBindings() };
        assert.equal(current(), true);
        assert.equal(await readFile(scope.path, "utf8"), bytes);
        assert.equal((await stat(scope.path)).ino, inode, "Observation never publishes a read");
        assert.deepEqual({ records: store.list(), bindings: store.listWorkspaceBindings() }, local);
        const neighbor = store.listWorkspaceBindings()[1]!;
        const writeCanonical = async (mutate: (file: Record<string, any>) => void) => {
          const raw = JSON.parse(bytes);
          mutate(layout === "consolidated" ? raw.profiles.default.workspace : raw);
          await writeFile(scope.path, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
        };
        if (boundary === "current") {
          assert.equal(capture({ ...binding, sessionId: undefined }, owner)(), false);
          assert.equal(capture(binding, { ...owner, profileKey: "foreign" })(), false);
          assert.equal(capture(binding, { ...owner, status: "offline" })(), false);
          binding.target.threadId = 99; binding.sessionId = "mutated"; owner.owner = { kind: "legacy", key: "mutated" };
          assert.equal(current(), true, "Caller objects cannot redirect captured identity");
          if (action === "reset") {
            assert.equal(current("Retained"), false, "Present manual names are not reset-result authority");
            store.clearManualNameByTarget(target, "A"); store.setBotState({ threadMode: "enabled" });
            assert.equal(current(), true, "Intended metadata is not binding replacement");
            assert.equal(current("A"), false, "Local reset cannot certify unpublished canonical absence/title");
            await store.persist();
            assert.equal(current("A"), true);
            assert.equal(current("Older"), false);
            const observed = store.captureWorkspaceThreadResetObservation(local.bindings[0]!, local.records[0]!);
            for (const title of [undefined, "", " A ", "A\n", 1] as const)
              assert.equal(observed.isResultCurrent(title as string), false, "Missing/invalid title is not identity-only authority");
            store.setBotState({ threadMode: "disabled" });
            assert.equal(current("A"), true, "Unrelated dirty work does not freeze observation");
            store.upsert({ ...store.list()[0]!, threadName: "Generated" });
            assert.equal(current("A"), true, "Generated identity is independent of the acknowledged automatic title");
            assert.deepEqual(store.listWorkspaceBindings()[1], neighbor);
            await writeCanonical(file => { file.workspaceBindings[0].manualThreadName = "Canonical";
              file.threads[0].manualThreadName = "Canonical"; });
            const changed = await readFile(scope.path, "utf8");
            assert.equal(current(), true, "Name-only drift retains identity, not reset-result authority");
            assert.equal(current("A"), false);
            assert.equal(await readFile(scope.path, "utf8"), changed, "No canonical repair or publication");
            assert.equal(store.getActiveByInstanceId("first")?.manualThreadName, undefined, "No local refresh");
            return;
          }
          store.renameByTarget(target, "Newer"); store.setBotState({ threadMode: "enabled" });
          assert.equal(current(), true, "Intended name metadata is not binding replacement");
          assert.equal(current("Newer"), false, "Local name cannot certify unpublished canonical metadata");
          await store.persist();
          assert.equal(current(), true);
          assert.equal(current("Newer"), true, "Optional result fence requires exact local and canonical names");
          assert.equal(current("Older"), false);
          assert.equal(store.getActiveByInstanceId("first")?.manualThreadName, "Newer");
          assert.deepEqual(store.listWorkspaceBindings()[1], neighbor);
          await writeCanonical(file => { file.workspaceBindings[0].manualThreadName = "Canonical";
            file.threads[0].manualThreadName = "Canonical"; });
          const changed = await readFile(scope.path, "utf8");
          assert.equal(current(), true, "Name-only canonical drift retains identity, not result authority");
          assert.equal(current("Newer"), false);
          assert.equal(await readFile(scope.path, "utf8"), changed, "Result observation never repairs or publishes");
          assert.equal(store.getActiveByInstanceId("first")?.manualThreadName, "Newer", "No projection refresh");
        } else if (boundary === "scope") {
          scope.profile = "other"; assert.equal(current(), false);
          scope.profile = "default"; scope.path = join(f.dir, "absent.json"); assert.equal(current(), false);
          assert.equal(existsSync(scope.path), false, "Missing scope is never created");
        } else if (boundary === "local" || boundary === "canonical") {
          for (const field of ["session", "slot", "target", "inactive", "owner", "status", "duplicate"] as const) {
            if (boundary === "local") {
              const originalBinding = local.bindings[0]!, originalOwner = local.records[0]!;
              store.upsertWorkspaceBinding({ ...originalBinding,
                ...(field === "session" ? createTelegramWorkspaceBindingIdentity("/repo", 0, "replacement")! : {}),
                ...(field === "slot" ? { slot: "C" } : {}),
                ...(field === "target" ? { target: { chatId: 7, threadId: 99 } } : {}),
                ...(field === "inactive" ? { inactiveSinceMs: 2 } : {}) });
              store.upsert({ ...originalOwner, ...(field === "owner" ? { instanceId: "replacement" } : {}),
                ...(field === "status" ? { status: "offline" as const } : {}) });
              if (field === "duplicate") store.upsertWorkspaceBinding({ ...neighbor, target });
            } else await writeCanonical(file => {
              const b = file.workspaceBindings[0], r = file.threads[0];
              if (field === "session") Object.assign(b, createTelegramWorkspaceBindingIdentity("/repo", 0, "replacement")!);
              if (field === "slot") b.slot = "C";
              if (field === "target") b.target.threadId = 99;
              if (field === "inactive") b.inactiveSinceMs = 2;
              if (field === "owner") r.instanceId = "replacement";
              if (field === "status") r.status = "offline";
              if (field === "duplicate") file.workspaceBindings.push({ ...file.workspaceBindings[1], target });
            });
            assert.equal(current(), false, `${boundary} ${field} drift cannot borrow the address`);
            if (boundary === "local") { await store.refresh!(); }
          }
        } else if (boundary === "unavailable") {
          for (const field of ["missing-owner", "dropped-owner", "missing-binding", "dropped-retirement", "unsupported"] as const) {
            await writeCanonical(file => {
              if (field === "missing-owner") file.threads = [];
              if (field === "dropped-owner") file.threads.push({ target });
              if (field === "missing-binding") file.workspaceBindings = [];
              if (field === "dropped-retirement") file.workspaceRetirements = [{}];
              if (field === "unsupported") file.version = 9;
            });
            const damaged = await readFile(scope.path, "utf8");
            assert.equal(current(), false, `Unavailable ${field} evidence refuses`);
            assert.equal(await readFile(scope.path, "utf8"), damaged, "No reset or repair");
            assert.deepEqual({ records: store.list(), bindings: store.listWorkspaceBindings() }, local, "No projection refresh");
          }
          await writeFile(scope.path, "broken", { mode: 0o600 }); assert.equal(current(), false);
        } else if (boundary === "retirement") {
          await writeCanonical(file => { file.workspaceRetirements = [{ id: "retire:rename", reason: "pressure",
            profileKey: "default", binding: { ...file.workspaceBindings[0], inactiveSinceMs: 2 },
            leaderEpoch: "leader:1", requestedAtMs: 3 }]; });
          assert.equal(current(), false);
        } else if (boundary === "result") {
          assert.ok(await store.clearManualNameByTargetAndPersist(target, "A", () => current()));
          const resetBytes = await readFile(scope.path, "utf8");
          const resetInode = (await stat(scope.path)).ino;
          const resetBinding = store.listWorkspaceBindings()[0]!, resetOwner = store.list()[0]!;
          assert.equal(current("A"), true);
          for (const side of ["local", "canonical"] as const) {
            for (const field of ["owner-name", "binding-name", "title",
              ...(side === "canonical" ? ["missing-title", "empty-owner-name", "null-binding-name", "space-title"] as const : [])] as const) {
              if (side === "local") {
                store.upsert({ ...resetOwner, ...(field === "owner-name" ? { manualThreadName: "Newer" } : {}) });
                store.upsertWorkspaceBinding({ ...resetBinding,
                  ...(field === "binding-name" ? { manualThreadName: "Newer" } : {}) });
                if (field === "title") assert.equal(store.setWorkspaceDisplayTitle(resetBinding, "Newer title"), true);
              } else {
                const raw = JSON.parse(resetBytes), file = layout === "consolidated" ? raw.profiles.default.workspace : raw;
                if (field === "owner-name") file.threads[0].manualThreadName = "Newer";
                if (field === "binding-name") file.workspaceBindings[0].manualThreadName = "Newer";
                if (field === "title") file.workspaceBindings[0].displayTitle = "Newer title";
                if (field === "missing-title") delete file.workspaceBindings[0].displayTitle;
                if (field === "empty-owner-name") file.threads[0].manualThreadName = "";
                if (field === "null-binding-name") file.workspaceBindings[0].manualThreadName = null;
                if (field === "space-title") file.workspaceBindings[0].displayTitle = " A ";
                await writeFile(scope.path, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
              }
              const retained = { records: store.list(), bindings: store.listWorkspaceBindings() };
              const changedBytes = await readFile(scope.path, "utf8"), changedInode = (await stat(scope.path)).ino;
              const lossless = field !== "empty-owner-name" && field !== "null-binding-name";
              assert.equal(current(), lossless, `${side} ${field}: valid metadata retains identity; normalization cannot invent absence/title evidence`);
              assert.equal(current("A"), false, `${side} ${field} drift refuses exact reset result`);
              assert.equal(await readFile(scope.path, "utf8"), changedBytes);
              assert.equal((await stat(scope.path)).ino, changedInode, "Observation writes no frame");
              assert.deepEqual({ records: store.list(), bindings: store.listWorkspaceBindings() }, retained, "No refresh/dirty loss");
              assert.deepEqual(store.listWorkspaceBindings()[1], neighbor);
              if (side === "canonical") await writeFile(scope.path, resetBytes, { mode: 0o600 });
              await store.refresh!();
              assert.equal(current("A"), true, "Result observation is current, not a sticky failure or success");
            }
          }
          assert.equal(await readFile(scope.path, "utf8"), resetBytes);
          assert.equal((await stat(scope.path)).ino, resetInode);
        } else {
          let checks = 0;
          const guard = () => { checks++; return current(); };
          const renamed = action === "rename" ? await store.renameByTargetAndPersist(target, "Navigator", { updateDisplayTitle: true }, guard)
            : await store.clearManualNameByTargetAndPersist(target, "A", guard);
          assert.ok(renamed);
          assert.equal(renamed.manualThreadName, action === "rename" ? "Navigator" : undefined);
          assert.equal(current(action === "rename" ? "Navigator" : "A"), true);
          assert.ok(checks > 1, "Observation remains callable inside native staged publication without another transaction");
          assert.equal(current(), true);
          assert.deepEqual(store.listWorkspaceBindings()[1], neighbor);
        }
      });
    });
  }
}

}

for (const operation of ["rename", "reset"] as const) {
  test(`Thread name recipient compares canonical Workspace directory (${operation})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (store) => {
      const target = { chatId: 7, threadId: 10 }, context = {};
      let cwd = "/repo/./";
      const deps = { store, instanceId: "old", target, assertAuthority() {},
        getAuthority: (): TelegramWorkspaceThreadRenameAuthority => ({
          context, sessionId: "session", sessionGeneration: 1, cwd, profileName: "default",
          botToken: "123:fixture", operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true,
          followerRegistered: false, localTarget: target, localSlot: "A",
        }),
      };
      const prepare = operation === "rename" ? createTelegramWorkspaceThreadRenameRecipient : createTelegramWorkspaceThreadResetRecipient;
      const recipient = prepare(deps);
      cwd = "/repo";
      assert.doesNotThrow(recipient.assertAuthority, "Equivalent spelling must retain exact Workspace authority");
      cwd = "/different-repo";
      assert.throws(recipient.assertAuthority, /lost recipient authority/u);
      assert.throws(() => prepare(deps), /recipient authority is unavailable/u);
    });
  });

  for (const boundary of ["capture-observation", "authority-observation", "result-observation", "authority-getter"] as const) {
    for (const loss of ["caller", "session", ...(boundary === "result-observation" ? ["local", "canonical"] as const : [])] as const) {
      test(`Thread name recipient refuses post-observation loss (${operation}, ${boundary}, ${loss})`, async () => {
        await withWorkspaceRelocationFixture("leader", async (store, path) => {
          const target = { chatId: 7, threadId: 10 }, context = {};
          const authority: TelegramWorkspaceThreadRenameAuthority = {
            context, sessionId: "session", sessionGeneration: 1, cwd: "/repo", profileName: "default",
            botToken: "123:fixture", operatorUserId: 7, leaderEpoch: "epoch", ownsDirectDelivery: true,
            followerRegistered: false, localTarget: target, localSlot: "A",
          };
          let armed = false, current = true, observations = 0;
          let retained: { bytes: string; records: ReturnType<typeof store.list>; bindings: ReturnType<typeof store.listWorkspaceBindings> } | undefined;
          const drift = () => {
            if (!armed) return;
            armed = false;
            if (loss === "caller") current = false;
            if (loss === "session") authority.sessionGeneration++;
            if (loss === "local") store.upsert({ ...store.list()[0]!, status: "offline" });
            if (loss === "canonical") {
              const file = JSON.parse(readFileSync(path, "utf8"));
              file.workspaceBindings[0].target.threadId = 99;
              writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
            }
            retained = { bytes: readFileSync(path, "utf8"), records: store.list(), bindings: store.listWorkspaceBindings() };
          };
          const observe = (read: () => boolean, result: boolean) => {
            const value = read();
            observations++;
            if ((boundary === "result-observation") === result && boundary !== "authority-getter") drift();
            return value;
          };
          const renameObservation = store.captureWorkspaceThreadRenameObservation;
          store.captureWorkspaceThreadRenameObservation = (...args) => {
            const read = renameObservation(...args);
            return name => observe(() => read(name), name !== undefined);
          };
          const resetObservation = store.captureWorkspaceThreadResetObservation;
          store.captureWorkspaceThreadResetObservation = (...args) => {
            const read = resetObservation(...args);
            return { isCurrent: () => observe(read.isCurrent, false),
              isResultCurrent: title => observe(() => read.isResultCurrent(title), true) };
          };
          const deps = { store, instanceId: "old", target,
            assertAuthority() { if (!current) throw new Error("Caller recipient revoked"); },
            getAuthority() {
              const value = { ...authority };
              if (boundary === "authority-getter") drift();
              return value;
            } };
          const prepare = () => operation === "rename"
            ? createTelegramWorkspaceThreadRenameRecipient(deps) : createTelegramWorkspaceThreadResetRecipient(deps);
          const originalBytes = await readFile(path, "utf8");
          if (boundary === "capture-observation") {
            armed = true;
            assert.throws(prepare, /recipient|authority/u);
          } else {
            const recipient = prepare();
            const result = operation === "rename"
              ? await store.renameByTargetAndPersist(target, "Navigator", { updateDisplayTitle: true }, () => true)
              : await store.clearManualNameByTargetAndPersist(target, "A", () => true);
            assert.ok(result);
            armed = true;
            assert.throws(() => boundary === "result-observation"
              ? (recipient.assertResult as (value: unknown) => void)(operation === "rename" ? result : "A")
              : recipient.assertAuthority(), /recipient|authority/u);
            assert.ok(retained, "Loss was observed at the intended boundary");
            assert.equal(await readFile(path, "utf8"), retained.bytes, "Refusal never writes or rolls back published name metadata");
            assert.deepEqual({ records: store.list(), bindings: store.listWorkspaceBindings() },
              { records: retained.records, bindings: retained.bindings }, "Observation preserves newer dirty projections");
          }
          if (boundary === "capture-observation") assert.equal(await readFile(path, "utf8"), originalBytes);
          assert.ok(observations > 0);
          assert.equal(armed, false, "The intended synchronous boundary actually ran");
        });
      });
    }
  }
}

function openConsolidatedTopicStore(f: Parameters<Parameters<typeof withConsolidatedWorkspaceFixture>[0]>[0]) {
  return createTelegramTopicTargetStore({ path: () => f.scope.path, telegramProfile: () => f.scope.profile,
    consolidated: f.consolidated, getNowMs: () => 1000, canPersist: () => f.owner.owns() });
}

test("Session sweep protects both newly published and unflushed Workspace bindings under the owner transaction", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const store = openConsolidatedTopicStore(f);
    await store.load();
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    assert.deepEqual(store.listWorkspaceBindings(), [], "the loaded projection predates the durable binding");
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/local", 0, "dirty")!,
      target: { chatId: 7, threadId: 63 }, slot: "B", threadName: "Birch", updatedAtMs: 1000 });
    const before = await readFile(f.rootPath, "utf8");
    assert.deepEqual(f.owner.withOwnedTransport(store.listWorkspaceSessionIdsForSweep, "try")?.sort(), ["dirty", "session"]);
    assert.equal(await readFile(f.rootPath, "utf8"), before);
  });
});

for (const drift of ["none", "suspend", "session", "after-entry"] as const)
test(`Scheduled diagnostics retain their original State grant (${drift})`, async () => {
  let armed = false, attempts = 0, entries = 0;
  const busy = Promise.withResolvers<void>();
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const store = openConsolidatedTopicStore(f);
    const snapshot = { runtime: { pollingActive: true }, liveRoster: { busFollowers: [] }, diagnostics: {} };
    const errors: unknown[] = [];
    let fire!: () => void;
    const finished = Promise.withResolvers<void>();
    const schedule = createTelegramRuntimeDiagnosticsSnapshotScheduler({
      setTimer(action) { fire = action; return 1; }, clearTimer() {},
      async persistSnapshot(current) {
        store.setStatusSnapshot(snapshot);
        try { await store.persistStatus(current); } finally { finished.resolve(); }
      },
      recordError(error) { errors.push(error); },
    });
    armed = true;
    schedule(); fire();
    await busy.promise;
    snapshot.runtime.pollingActive = false;
    if (drift === "session") f.scope.generation++;
    if (drift === "suspend") { const drain = schedule.suspend(); schedule.resume(); await drain; }
    await finished.promise;
    await schedule.suspend();
    armed = false;
    const stale = drift === "suspend" || drift === "session";
    assert.equal(entries, stale ? 0 : 1);
    assert.equal(attempts, entries + 1);
    assert.equal(errors.length, drift === "after-entry" ? 1 : 0);
    const read = () => readTelegramRuntimeState(f.rootPath).profiles.default?.runtime as typeof snapshot | undefined;
    assert.equal(read()?.runtime.pollingActive, stale ? undefined : true);
    store.setStatusSnapshot(snapshot);
    await store.persistStatus();
    assert.equal(read()?.runtime.pollingActive, false);
  }, "leader", (path, run, options) => {
    if (!armed) return withTelegramRuntimeStateTransaction(path, run, options);
    if (++attempts === 1) { busy.resolve(); throw new TelegramFileTransactionBusyError("held diagnostics"); }
    assert.equal(options?.attempts, 1);
    const value = withTelegramRuntimeStateTransaction(path, () => { entries++; return run(); }, options);
    if (drift === "after-entry") throw new TelegramFileTransactionBusyError("after diagnostics publication");
    return value;
  });
});

test("Consolidated Thread store loads and publishes real Workspace data without replacing sibling sections", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    const store = openConsolidatedTopicStore(f);
    await store.load();
    assert.equal(store.listWorkspaceBindings()[0]?.target.threadId, 42);
    assert.equal(store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) }).listLiveRebindings()[0]?.phase, "finished");
    const before = readTelegramRuntimeState(f.rootPath);
    store.setBotState({ threadMode: "enabled" });
    await store.persist();
    assert.deepEqual(readTelegramRuntimeState(f.rootPath).profiles.default?.transport, before.profiles.default?.transport);
    assert.equal(f.storage.read()?.bot.threadMode, "enabled");
    const bytes = await readFile(f.rootPath, "utf8"), inode = (await stat(f.rootPath)).ino;
    await store.persist();
    assert.equal(await readFile(f.rootPath, "utf8"), bytes);
    assert.equal((await stat(f.rootPath)).ino, inode);
    store.setStatusSnapshot({ runtime: { pollingActive: true }, liveRoster: { busFollowers: [] }, diagnostics: { recentRuntimeEvents: [{ event: "logged" }] } });
    await store.persistStatus();
    assert.equal(existsSync(join(f.dir, "consolidated.json.status")), false);
    assert.equal((readTelegramRuntimeState(f.rootPath).profiles.default?.runtime as any).diagnostics.recentRuntimeEvents, undefined);
  });
});

for (const replacement of ["new-session", "same-context-restart"] as const) {
  test(`Production session-bound Workspace grant cannot publish after ${replacement}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pt-session-grant-")), path = join(dir, "state.json");
    try {
      const lock = createSessionGrantLock<{ cwd: string }>({ statePath: path, instanceId: "session-grant", isProcessAlive: () => true });
      const sessions = createTelegramSessionContextStore<{ cwd: string }>(), ctx = { cwd: "/repo" };
      sessions.set(ctx);
      assert.equal(lock.acquire(ctx).ok, true);
      const epoch = lock.getOwnedLeaderEpoch();
      const store = createTelegramTopicTargetStore({ path, canPersist: lock.owns, consolidated: {
        captureAuthority: createTelegramOwnedStateAuthorityCapture(lock, sessions), publishIfOwned: lock.publishStateSectionIfOwned! } });
      await store.load();
      store.setBotState({ threadMode: "enabled" });
      await store.persist();
      const before = await readFile(path, "utf8");
      store.setBotState({ threadMode: "disabled" });
      const stale = store.persist();
      // The grant is captured synchronously; the successor appears before the queued publication runs.
      if (replacement === "new-session") sessions.set({ cwd: "/repo" }); else { sessions.clear(ctx); sessions.set(ctx); }
      assert.equal(lock.getOwnedLeaderEpoch(), epoch, "Ownership and epoch alone would still look current");
      await assert.rejects(stale, /lost captured publication authority/u);
      assert.equal(await readFile(path, "utf8"), before, "The predecessor capture publishes nothing");
      await store.refresh!();
      assert.equal(store.getBotState().threadMode, "enabled");
      store.setBotState({ threadMode: "disabled" });
      await store.persist();
      assert.equal(readTelegramRuntimeState(path).profiles.default?.workspace !== undefined, true);
      await store.refresh!();
      assert.equal(store.getBotState().threadMode, "disabled", "The successor session publishes with its own fresh grant");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("Consolidated Thread store rejects stale whole-Workspace overwrite and refreshes before a new mutation", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    const store = openConsolidatedTopicStore(f);
    await store.load();
    store.setBotState({ threadMode: "enabled" });
    f.storage.capturePublication()!(current => {
      const changed = current as Record<string, any>;
      changed.bot.lastReconcileAction = "concurrent-change";
      return { value: changed, result: true };
    });
    const bytes = await readFile(f.rootPath, "utf8");
    await assert.rejects(store.persist(), /canonical snapshot changed/);
    assert.equal(await readFile(f.rootPath, "utf8"), bytes);
    await store.refresh!();
    store.setBotState({ threadMode: "enabled" });
    await store.persist();
    assert.equal(f.storage.read()?.bot.lastReconcileAction, "concurrent-change");
  });
});

for (const drift of ["generation", "profile", "path", "owner"] as const) {
  test(`Consolidated Thread store fences a queued publisher (${drift})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
      const store = openConsolidatedTopicStore(f);
      await store.load();
      store.setBotState({ threadMode: "enabled" });
      const pending = assert.rejects(store.persist(), /captured publication authority/);
      if (drift === "generation") f.scope.generation++;
      if (drift === "profile") f.scope.profile = "other";
      if (drift === "path") f.scope.path = join(f.dir, "other-state.json");
      if (drift === "owner") f.owner.release();
      const before = await readFile(f.rootPath, "utf8");
      await pending;
      assert.equal(await readFile(f.rootPath, "utf8"), before);
      assert.equal(existsSync(join(f.dir, "other-state.json")), false);
    });
  });
}

for (const drift of ["none", "session", "local", "peer", "after-entry", "late-session"] as const)
test(`Queued Workspace publication preserves original evidence across State waits (${drift})`, async () => {
  let armed = false, attempts = 0, entries = 0, change = () => {}, afterCommit = () => {};
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const store = openConsolidatedTopicStore(f);
    await store.load();
    store.setBotState({ threadMode: "enabled" });
    afterCommit = () => { if (drift === "late-session") f.scope.generation++; };
    change = () => {
      if (drift === "session") f.scope.generation++;
      if (drift === "local") store.setBotState({ threadMode: "disabled" });
      if (drift === "peer") {
        armed = false;
        assert.ok(f.storage.capturePublication()!(() => ({ value: f.workspace, result: true })).committed);
        armed = true;
      }
    };
    armed = true;
    if (drift === "none") await store.persist();
    else await assert.rejects(store.persist(), drift === "peer" ? /canonical snapshot changed/ :
      drift === "after-entry" ? /after publication/ : /captured publication authority/);
    armed = false;
    const cancelled = drift === "local" || drift === "session";
    assert.equal(attempts, cancelled ? 1 : 2);
    assert.equal(entries, cancelled ? 0 : 1);
    if (drift === "peer") assert.deepEqual(f.storage.readRaw(), f.workspace);
    else if (drift === "session" || drift === "local") assert.equal(f.storage.readRaw(), undefined);
    else assert.equal(f.storage.read()?.bot.threadMode, "enabled");
    if (drift === "local") {
      await store.persist();
      assert.equal(f.storage.read()?.bot.threadMode, "disabled");
    }
  }, "leader", (path, run, options) => {
    if (!armed) return withTelegramRuntimeStateTransaction(path, run, options);
    assert.equal(options?.attempts, 1);
    if (++attempts === 1) {
      queueMicrotask(change);
      throw new TelegramFileTransactionBusyError("held publication");
    }
    const value = withTelegramRuntimeStateTransaction(path, () => { entries++; return run(); }, options);
    if (drift === "after-entry") throw new TelegramFileTransactionBusyError("after publication");
    queueMicrotask(afterCommit);
    return value;
  });
});

test("Consolidated Thread store isolates in-memory projections across profiles sharing one physical path", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    const store = openConsolidatedTopicStore(f);
    await store.load();
    f.owner.release(); f.scope.profile = "other";
    f.owner.acquire({ cwd: "/other" });
    await store.refresh!();
    assert.deepEqual(store.listWorkspaceBindings(), []);
    assert.deepEqual(store.list(), []);
    store.setBotState({ threadMode: "disabled" });
    await store.persist();
    assert.equal(f.storage.read()?.bot.threadMode, "disabled");
    f.owner.release(); f.scope.profile = "default";
    f.owner.acquire({ cwd: "/repo" });
    await store.refresh!();
    assert.equal(store.listWorkspaceBindings()[0]?.target.threadId, 42);
  });
});

for (const prefix of ["after-write-before-rename", "after-rename"] as const) {
  test(`Consolidated Live Rebind cleanup issuance retains unknown outcome (${prefix})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const initial = structuredClone(f.workspace) as Record<string, any>;
      delete initial.workspaceRestore;
      initial.threads[0].target.threadId = 10;
      initial.workspaceBindings[0].target.threadId = 10;
      f.storage.capturePublication()!(() => ({ value: initial, result: true }));
      const store = openConsolidatedTopicStore(f);
      await store.load();
      let fail = false;
      const view = store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000,
        onPublicationBoundary(at) { if (fail && at === prefix) throw new Error("lost issued reply"); } });
      const auth = { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, isCurrent: () => true };
      const rebound = await view.commitLiveRebind({ operationId: "rebind-new", binding: store.listWorkspaceBindings()[0]!, owner: store.list()[0]!,
        target: { chatId: 7, threadId: 99 }, source: { journalBindingKey: "source", updateIds: [500] } }, recipient("leader"), auth);
      assert.ok(rebound);
      const released = view.advanceLiveRebind(rebound, "release", auth);
      assert.ok(released);
      fail = true;
      assert.throws(() => view.advanceLiveRebind(released, "issue-cleanup", auth),
        prefix === "after-rename" ? /publication outcome is unknown/u : /lost issued reply/u);
      const reopened = openConsolidatedTopicStore(f);
      await reopened.load();
      const fresh = reopened.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) }), retained = fresh.listLiveRebindings()[0]!;
      assert.equal(retained.cleanup, prefix === "after-rename" ? "issued" : undefined);
      if (prefix === "after-rename") assert.equal(fresh.advanceLiveRebind(retained, "issue-cleanup", auth), undefined);
    });
  });
}

for (const outcome of ["confirmed", "lost-ack"] as const)
test(`Consolidated temporary cleanup preserves exact cancellation and one-shot issuance across reconstruction (${outcome})`, async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
    const threads = openConsolidatedTopicStore(f);
    await threads.load();
    let issuing = false, publications = 0;
    const view = threads.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000,
      onPublicationBoundary(at) {
        if (issuing && at === "after-rename") {
          publications++;
          if (outcome === "lost-ack") throw new Error("Lost cleanup publication ACK");
        }
      } });
    const auth = { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, isCurrent: () => true };
    const input = { journalBindingKey: "temp-source", updateIds: [800] };
    let entry = view.registerImplicitTemporaryThread(input, { chatId: 7, threadId: 55 }, "b".repeat(32), auth)!;
    assert.ok(entry);
    assert.deepEqual(threads.listTemporaryThreadTargets(), [{ chatId: 7, threadId: 55 }]);
    entry = view.recordTemporaryThreadInputCancellation(entry, input, auth, id => ({ journalBindingKey: input.journalBindingKey,
      updateId: id, operatorAuthorityId: "telegram-owner:7" }))!;
    issuing = true;
    const lag = await import("../lib/loop-lag.ts");
    const waits = () => lag.readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0;
    const baseline = waits(), unissued = await readFile(f.rootPath, "utf8");
    const intent = view.listLiveRebindings()[0]!;
    assert.ok(intent);
    const issue = () => view.issueTemporaryThreadCleanup(entry, auth);
    if (outcome === "confirmed") {
      withTelegramRuntimeStateTransaction(f.rootPath, () => {
        assert.throws(() => threads.withWorkspaceRestoreSnapshot(intent, () => assert.fail("Busy snapshot")), TelegramFileTransactionBusyError);
        assert.throws(() => view.inspectTemporaryThreadTarget(entry, auth), TelegramFileTransactionBusyError);
        assert.throws(issue, TelegramFileTransactionBusyError);
      });
      assert.deepEqual([waits() - baseline, publications], [0, 0]);
      assert.equal(await readFile(f.rootPath, "utf8"), unissued);
      let observed = false;
      threads.withWorkspaceRestoreSnapshot(intent, () => { observed = true; });
      assert.ok(observed);
      assert.equal(issue()?.issued, true);
    } else assert.throws(issue, /publication outcome is unknown/);
    assert.equal(publications, 1);
    const freshThreads = openConsolidatedTopicStore(f);
    await freshThreads.load();
    const fresh = freshThreads.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
    const retained = fresh.listTemporaryThreads()[0]!;
    const before = await readFile(f.rootPath, "utf8");
    assert.equal(retained.cleanupIssued, true);
    withTelegramRuntimeStateTransaction(f.rootPath, () => {
      assert.throws(() => fresh.isTemporaryThreadCleanupCurrent(retained, auth), TelegramFileTransactionBusyError);
    });
    assert.equal(waits(), baseline);
    assert.equal(fresh.isTemporaryThreadCleanupCurrent(retained, auth), true);
    assert.equal(fresh.inspectTemporaryThreadTarget(retained, auth)?.kind, "unknown");
    assert.equal(fresh.issueTemporaryThreadCleanup(retained, auth), undefined);
    assert.equal(await readFile(f.rootPath, "utf8"), before);
  });
});

test("Consolidated Thread store refuses mixed publication backends", () => {
  assert.throws(() => createTelegramTopicTargetStore({ path: "/unused/state.json", commitPersist: () => true,
    consolidated: { captureAuthority: () => () => true, publishIfOwned: () => ({ committed: false }) } }), /one publication backend/);
});

for (const fault of ["lookup", "preflight", "confirmation", "lookup+preflight", "lookup+confirmation", "preflight+confirmation", "unrelated", "withdrawn"] as const) {
  test(`Live Rebind observation budget: ${fault}`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      f.storage.capturePublication()!(() => ({ value: f.workspace, result: true }));
      // Keep publisher fencing, but isolate snapshot reads from optional owner probes.
      const store = createTelegramTopicTargetStore({ path: () => f.scope.path, telegramProfile: () => f.scope.profile,
        consolidated: f.consolidated, getNowMs: () => 1000 });
      await store.load();
      let publications = 0, reads = 0, current = true, confirming = false;
      const view = store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000,
        onPublicationBoundary(at) {
          if (at !== "after-rename") return;
          publications++;
          // Let synchronous publication refresh finish before interrupting the caller’s retained read.
          queueMicrotask(() => { confirming = true; });
        } });
      const request = { operationId: "next", binding: store.listWorkspaceBindings()[0]!, owner: store.list()[0]!,
        target: { chatId: 7, threadId: 99 }, source: { journalBindingKey: "source", updateIds: [500] } };
      const fs = (await import("node:fs")).default, open = fs.openSync;
      let injected = 0;
      const sites = fault.split("+");
      fs.openSync = (path, flags, mode) => {
        if (path === f.rootPath && flags === "r") {
          const site = confirming ? "confirmation" : reads === 0 ? "lookup" : "preflight";
          if (sites[injected] === site || (!injected && (fault === "unrelated" || fault === "withdrawn"))) {
            injected++;
            if (fault === "unrelated") throw Object.assign(new Error("unrelated read failure"), { observedReplacement: true });
            if (fault === "withdrawn") current = false;
            fs.copyFileSync(path, path + ".replacement");
            fs.renameSync(path + ".replacement", path);
          } else reads++;
        }
        return open(path, flags, mode);
      };
      syncBuiltinESMExports();
      try {
        const result = view.commitLiveRebind(request, recipient("leader"), {
          executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7,
          isCurrent: () => current });
        if (sites.length > 1 || fault === "withdrawn") await assert.rejects(result, { observedReplacement: true });
        else if (fault === "unrelated") await assert.rejects(result, /unrelated read failure/);
        else assert.equal((await result)?.phase, "rebound");
      } finally {
        fs.openSync = open;
        syncBuiltinESMExports();
      }
      assert.equal(injected, sites.length);
      assert.equal(publications, Number(!["lookup+preflight", "unrelated", "withdrawn"].includes(fault)));
      if (!current || fault === "unrelated") assert.equal(reads, 0);
    });
  });
}

test("Consolidated Workspace records an exact Live Rebind without any legacy transfer row", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    f.owner.acquire({ cwd: "/repo" });
    const initial = structuredClone(f.workspace) as Record<string, any>;
    delete initial.workspaceRestore;
    initial.threads[0].target.threadId = 10;
    initial.workspaceBindings[0].target.threadId = 10;
    f.storage.capturePublication()!(() => ({ value: initial, result: true }));
    const store = openConsolidatedTopicStore(f);
    await store.load();
    const view = store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000 });
    const auth = { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, isCurrent: () => true };
    const request = { operationId: "new-restore", binding: store.listWorkspaceBindings()[0]!, owner: store.list()[0]!,
      target: { chatId: 7, threadId: 99 }, source: { journalBindingKey: "source", updateIds: [500] } };
    assert.equal(store.listWorkspaceBindings()[0]?.target.threadId, 10);
    const rebound = await view.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(rebound);
    assert.equal(store.listWorkspaceBindings()[0]?.target.threadId, 99);
    const reopened = openConsolidatedTopicStore(f);
    await reopened.load();
    const reopenedView = reopened.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
    assert.deepEqual(f.storage.read()?.workspaceRestore?.operations, []);
    reopened.withWorkspaceLiveRebindSnapshot(rebound, snapshot => {
      assert.deepEqual(snapshot.workspaceBindings?.[0]?.target, request.target);
      assert.equal(snapshot.workspaceBindings?.[0]?.sessionId, request.binding.sessionId);
      assert.equal(snapshot.workspaceBindings?.[0]?.slot, request.binding.slot);
    });
    await reopened.persist();
    assert.deepEqual(reopenedView.listLiveRebindings(), [rebound]);
  });
});

const restoreStorage = (store: ReturnType<typeof createTelegramTopicTargetStore>) =>
  store.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000 });
const liveRebindings = (store: ReturnType<typeof createTelegramTopicTargetStore>) => restoreStorage(store).listLiveRebindings();
function rebind(store: ReturnType<typeof createTelegramTopicTargetStore>, operationId: string,
  binding: TelegramWorkspaceRestoreRequest["binding"], owner: TelegramWorkspaceRestoreRequest["owner"],
  target: TelegramWorkspaceRestoreRequest["target"], isCurrent: () => boolean) {
  return restoreStorage(store).commitLiveRebind({ operationId, binding, owner, target,
    source: { journalBindingKey: "fixture-journal", updateIds: [100] } }, {
    kind: owner.owner?.kind === "leader" ? "leader" : "follower",
    instanceId: owner.instanceId ?? "", sessionId: binding.sessionId ?? "", generation: "registration",
  }, { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 7, isCurrent }).then(Boolean);
}

for (const role of ["leader", "follower"] as const) {
  test(`Workspace relocation preserves the exact session and slot at full capacity (${role})`, async () => {
    await withWorkspaceRelocationFixture(role, async (store, path) => {
      for (const [index, slot] of Array.from("BCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
        store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(`/other/${index}`, 0, "other")!,
          target: { chatId: 7, threadId: 100 + index }, slot, updatedAtMs: 1 });
      }
      await store.persist();
      const binding = store.getWorkspaceBinding("/repo", "a", "session")!;
      const owner = store.list()[0]!;
      const otherBindings = store.listWorkspaceBindings().filter(value => value.bindingKey !== binding.bindingKey);
      assert.equal(await rebind(store, "restore", binding, owner, { chatId: 7, threadId: 42 }, () => false), false);
      const target = { chatId: 7, threadId: 42 };
      const moving = rebind(store, "restore", binding, owner, target, () => true);
      target.threadId = 999;
      binding.journalBindingKeys!.push("caller-mutation");
      owner.target.threadId = 999;
      assert.equal(await moving, true);
      const cold = createTelegramTopicTargetStore({ path });
      await cold.load();
      const relocated = cold.getWorkspaceBinding("/repo", "a", "session")!;
      const { displayTitle: _oldTitle, ...expectedBinding } = binding;
      assert.deepEqual(relocated, { ...expectedBinding, journalBindingKeys: ["manual:old"],
        target: { chatId: 7, threadId: 42 }, updatedAtMs: 1000 });
      assert.deepEqual(store.listWorkspaceBindings(), cold.listWorkspaceBindings());
      assert.deepEqual(store.list(), cold.list());
      const [operation] = liveRebindings(cold);
      assert.equal(operation?.request.operationId, "restore");
      assert.equal(operation?.request.binding.target.threadId, 10);
      assert.equal(operation?.request.owner.target.threadId, 10);
      assert.equal(operation?.request.target.threadId, 42);
      assert.equal(operation?.createdAtMs, 1000);
      assert.deepEqual(operation?.request.source, { journalBindingKey: "fixture-journal", updateIds: [100] });
      assert.deepEqual(operation?.request.binding.journalBindingKeys, ["manual:old"]);
      assert.deepEqual(cold.listWorkspaceBindings().filter(value => value.bindingKey !== binding.bindingKey), otherBindings);
      assert.equal(cold.list()[0]?.slot, "A");
      assert.equal(cold.list()[0]?.instanceId, "old");
      assert.equal(cold.list()[0]?.lastSyncError, undefined);
      assert.equal(cold.list()[0]?.lastSyncObservedAtMs, undefined);
      assert.equal(cold.list()[0]?.syncStatus, "unknown");
      assert.deepEqual(cold.listSyncObservations(), [], "moving is not proof that Telegram deleted either target");
      assert.equal(await rebind(cold, "restore", binding, owner, { chatId: 7, threadId: 42 }, () => true), false);
    });
  });
}

for (const race of ["none", "authority", "owner", "binding", "ownership", "publication", "ack", "guard-mutation", "external-fence", "claim"] as const) {
  test(`Workspace relocation publishes both records at the fenced commit (${race})`, async () => {
    let current = true;
    let owns = true;
    let slots: string[] = [];
    let atCommit: (() => void) | undefined;
    let inCommit = false;
    await withWorkspaceRelocationFixture("leader", async (store, path) => {
      const binding = store.listWorkspaceBindings()[0]!;
      const owner = store.list()[0]!;
      const originalDisk = await readFile(path, "utf8");
      atCommit = () => {
        assert.deepEqual(store.listWorkspaceBindings(), [binding]);
        assert.deepEqual(store.list(), [owner]);
        assert.deepEqual(liveRebindings(store), [], "neither intent nor binding may precede the atomic commit");
        if (race === "authority") current = false;
        if (race === "owner") store.upsert({ ...owner, instanceId: "replacement",
          owner: { kind: "leader", cwd: "/repo", instanceId: "replacement" } });
        if (race === "binding") store.upsertWorkspaceBinding({ ...binding, manualThreadName: "Changed" });
        if (race === "ownership") owns = false;
        if (race === "external-fence") slots = ["A"];
        if (race === "claim") assert.ok(store.claimWorkspaceIdentity("/repo", "old", undefined, { sessionId: "session" }));
        if (race === "publication") throw new Error("publication failed");
      };
      const move = () => rebind(store, "restore", binding, owner, { chatId: 7, threadId: 42 }, () => {
        if (inCommit && race === "guard-mutation") store.upsertWorkspaceBinding({ ...binding, manualThreadName: "Changed" });
        return current;
      });
      if (race === "publication") await assert.rejects(move(), /publication/);
      else assert.equal(await move(), race === "none" || race === "ack");
      const committed = race === "none" || race === "ack";
      const disk = JSON.parse(await readFile(path, "utf8"));
      assert.equal(disk.threads[0].target.threadId, committed ? 42 : 10);
      assert.equal(disk.workspaceBindings[0].target.threadId, committed ? 42 : 10);
      assert.equal(store.list()[0]?.target.threadId, committed ? 42 : 10);
      assert.equal(store.listWorkspaceBindings()[0]?.target.threadId, committed ? 42 : 10);
      assert.equal(disk.workspaceRestore?.liveRebindings?.length ?? 0, committed ? 1 : 0);
      assert.equal(liveRebindings(store).length, committed ? 1 : 0);
      if (!committed) assert.equal(await readFile(path, "utf8"), originalDisk);
      atCommit = undefined;
      inCommit = false;
      if (race === "publication") assert.equal(await move(), true);
      if (committed) {
        const retained = await readFile(path, "utf8");
        assert.equal(await move(), true, "an exact retry acknowledges the retained commit");
        assert.equal(await readFile(path, "utf8"), retained, "the retry cannot move or publish again");
      }
    }, { getExternalReservedSlots: () => slots, canPersist: () => owns,
      commitPersist(commit) {
        atCommit?.();
        if (!owns) return false;
        inCommit = !!atCommit;
        commit();
        if (atCommit && race === "ack") throw new Error("publication acknowledgement lost");
        return true;
      } });
  });
}

for (const conflict of ["legacy", "inactive", "binding-drift", "owner-drift", "destination-binding", "destination-owner", "slot-conflict", "claim", "reservation", "provision", "untargeted-provision", "cleanup", "session-replacement", "closed", "same-target", "foreign-chat", "fractional-target", "missing-snapshot", "corrupt-snapshot"] as const) {
  test(`Workspace relocation refuses conflicting or unverifiable state (${conflict})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (store, path) => {
      let binding = store.listWorkspaceBindings()[0]!;
      const owner = store.list()[0]!;
      const target = { chatId: 7, threadId: 42 };
      if (conflict === "legacy") {
        store.upsertWorkspaceBinding({ ...binding, ...createTelegramWorkspaceBindingIdentity("/repo")!,
          sessionId: undefined, sessionKey: undefined });
        binding = store.listWorkspaceBindings()[0]!;
      }
      if (conflict === "inactive") {
        store.upsertWorkspaceBinding({ ...binding, inactiveSinceMs: 10 });
        binding = store.listWorkspaceBindings()[0]!;
      }
      if (conflict === "binding-drift") store.upsertWorkspaceBinding({ ...binding, manualThreadName: "Changed" });
      if (conflict === "owner-drift") store.upsert({ ...owner, updatedAtMs: 2 });
      if (conflict === "destination-binding") store.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!, target, slot: "B", updatedAtMs: 1 });
      if (conflict === "destination-owner" || conflict === "slot-conflict") store.upsert({
        ...owner, profileKey: "manual:other", owner: { kind: "manual-follower", instanceId: "other" },
        instanceId: "other", target: conflict === "slot-conflict" ? { chatId: 7, threadId: 77 } : target,
        slot: conflict === "slot-conflict" ? "A" : "B" });
      if (conflict === "claim") assert.ok(store.claimWorkspaceIdentity("/repo", "old", undefined, { sessionId: "session" }));
      if (conflict === "reservation") store.reserveThread({ target, slot: "B", reason: "reserved", createdAtMs: 1, updatedAtMs: 1 });
      if (conflict === "provision") store.upsertPendingProvision({ id: "pending", target, slot: "B", owner: "leader", instanceId: "other", startedAtMs: 1 });
      if (conflict === "untargeted-provision") store.upsertPendingProvision({ id: "unknown", status: "ambiguous", owner: "leader", instanceId: "old", startedAtMs: 1 });
      if (conflict === "cleanup") store.upsertPendingCleanup({ id: "cleanup", owner: "leader", instanceId: "old", runtimeGeneration: "generation", target, requestedAtMs: 1 });
      if (conflict === "session-replacement") assert.equal(await store.commitSessionReplacementIntent({
        continuity: "classic-chat", cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default", sourceSessionId: "session",
        sourceUpdateId: 1, target: { chatId: 7 }, messageId: 11, createdAtMs: 1, expiresAtMs: 2000,
      }, () => true), true);
      if (conflict === "closed") {
        store.upsert({ ...owner, profileKey: "manual:temporary", owner: { kind: "manual-follower", instanceId: "temporary" },
          instanceId: "temporary", target, slot: "B" });
        store.markStaleByTarget(target, "closed");
      }
      if (conflict === "same-target") target.threadId = 10;
      if (conflict === "foreign-chat") target.chatId = 8;
      if (conflict === "fractional-target") target.threadId = 42.5;
      await store.persist();
      if (conflict === "missing-snapshot") await rm(path);
      if (conflict === "corrupt-snapshot") await writeFile(path, "invalid-json");
      const before = await readFile(path, "utf8").catch(() => undefined);
      if (conflict === "corrupt-snapshot") {
        await assert.rejects(rebind(store, "restore", binding, owner, target, () => true), SyntaxError);
      } else {
        assert.equal(await rebind(store, "restore", binding, owner, target, () => true), false);
      }
      assert.equal(await readFile(path, "utf8").catch(() => undefined), before);
    });
  });
}

for (const fault of ["malformed", "duplicate", "slot-mismatch", "unknown-field", "unknown-version", "invalid-revision", "missing-revision", "invalid-json", "missing", "removed"] as const) {
  test(`Workspace relocation evidence cannot be silently overwritten (${fault})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (store, path) => {
      assert.equal(await rebind(store, "restore", store.listWorkspaceBindings()[0]!,
        store.list()[0]!, { chatId: 7, threadId: 42 }, () => true), true);
      const file = JSON.parse(await readFile(path, "utf8"));
      if (fault === "malformed") file.workspaceRestore.liveRebindings = {};
      if (fault === "duplicate") file.workspaceRestore.liveRebindings.push(file.workspaceRestore.liveRebindings[0]);
      if (fault === "slot-mismatch") file.workspaceRestore.liveRebindings[0].request.owner.slot = "B";
      if (fault === "unknown-field") file.workspaceRestore.liveRebindings[0].futureAuthority = true;
      if (fault === "unknown-version") file.version = 2;
      if (fault === "invalid-revision") file.workspaceRestore.revision = -1;
      if (fault === "missing-revision") delete file.workspaceRestore.revision;
      if (fault === "removed") delete file.workspaceRestore;
      if (fault === "missing") await rm(path);
      else await writeFile(path, fault === "invalid-json" ? "invalid-json" : JSON.stringify(file));
      const bytes = await readFile(path, "utf8").catch(() => undefined);
      store.upsert({ ...store.list()[0]!, updatedAtMs: 2000 });
      await assert.rejects(store.persist());
      assert.equal(await readFile(path, "utf8").catch(() => undefined), bytes);
      if (fault !== "missing" && fault !== "removed") {
        const cold = createTelegramTopicTargetStore({ path });
        await assert.rejects(cold.load());
      }
    });
  });
}

for (const observed of [false, true]) {
  test(`Stale snapshot writers cannot erase atomic Live Rebind even after reading its view (${observed})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (publisher, path) => {
      const stale = createTelegramTopicTargetStore({ path });
      await stale.load();
      stale.upsert({ ...stale.list()[0]!, updatedAtMs: 2000 });
      assert.equal(await rebind(publisher, "restore", publisher.listWorkspaceBindings()[0]!, publisher.list()[0]!, { chatId: 7, threadId: 42 }, () => true), true);
      if (observed) assert.equal(liveRebindings(stale).length, 1, "observation cannot bless the stale canonical projection");
      const before = await readFile(path, "utf8");
      await assert.rejects(stale.persist(), /Restore evidence changed/);
      assert.equal(await readFile(path, "utf8"), before);
    });
  });
}

test("Forgetting the final Live Rebind record cannot reopen the empty-operation ABA window", async () => {
  await fixture(async ({ store, path, request, auth }) => {
    const stale = createTelegramTopicTargetStore({ path });
    await stale.load();
    stale.upsert({ ...stale.list()[0]!, updatedAtMs: 2000 });
    const live = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(live);
    const successor = { ...auth, executor: { instanceId: "successor", leaderEpoch: "new" } };
    const revision = JSON.parse(await readFile(path, "utf8")).workspaceRestore.revision;
    assert.deepEqual(store.forgetPreviousWorld(successor)?.liveRebindings, [live]);
    assert.deepEqual(store.listLiveRebindings(), []);
    const before = await readFile(path, "utf8");
    assert.equal(JSON.parse(before).workspaceRestore.revision, revision + 1);
    await assert.rejects(stale.persist(), /Restore evidence changed/);
    assert.equal(await readFile(path, "utf8"), before);
  });
});

for (const fault of ["missing", "rollback", "same-revision"] as const) {
  test(`Warm relocation evidence cannot be forgotten by reload or ordinary publication (${fault})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (store, path) => {
      const original = await readFile(path, "utf8");
      assert.equal(await rebind(store, "restore", store.listWorkspaceBindings()[0]!,
        store.list()[0]!, { chatId: 7, threadId: 42 }, () => true), true);
      if (fault === "missing") await rm(path);
      if (fault === "rollback") await writeFile(path, original);
      if (fault === "same-revision") {
        const file = JSON.parse(await readFile(path, "utf8"));
        delete file.workspaceRestore.liveRebindings;
        await writeFile(path, JSON.stringify(file));
      }
      const before = await readFile(path, "utf8").catch(() => undefined);
      await assert.rejects(store.load(), /Restore evidence/);
      await assert.rejects(store.refresh!(), /Restore evidence/);
      await assert.rejects(store.persist(), /Restore evidence/);
      assert.throws(() => liveRebindings(store), /Restore evidence/);
      assert.equal(await readFile(path, "utf8").catch(() => undefined), before);
    });
  });
}

for (const forgotten of [false, true])
for (const reason of ["missing-snapshot", "profile-changed", "token-changed", "revision-regressed", "same-revision-conflict"] as const)
test(`Warm Live Rebind refusal diagnostics retain original scope without bodies (${reason}, forgotten=${forgotten})`, async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const original = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(original);
    if (forgotten) {
      const successor = { ...auth, executor: { instanceId: "successor", leaderEpoch: "new" } };
      assert.deepEqual(store.forgetPreviousWorld(successor)?.liveRebindings, [original]);
    }
    if (!forgotten && reason === "revision-regressed") {
      // Keep the older incoming snapshot valid so the refusal is the monotonicity check.
      const later = JSON.parse(await readFile(path, "utf8"));
      later.workspaceRestore.revision++;
      await writeFile(path, JSON.stringify(later));
      await threads.refresh!();
    }
    const file = JSON.parse(await readFile(path, "utf8"));
    const retainedRevision = file.workspaceRestore.revision;
    if (reason === "missing-snapshot") delete file.workspaceRestore;
    if (reason === "profile-changed") file.workspaceRestore.profileName = "work";
    if (reason === "token-changed") file.workspaceRestore.tokenSha256 = "b".repeat(64);
    if (reason === "revision-regressed") file.workspaceRestore.revision--;
    if (reason === "same-revision-conflict") {
      if (forgotten) file.workspaceRestore.liveRebindings = [original];
      else delete file.workspaceRestore.liveRebindings;
    }
    await writeFile(path, JSON.stringify(file));
    const before = await readFile(path, "utf8");
    await assert.rejects(threads.refresh!(), error => {
      assert.ok(error instanceof TelegramWorkspaceRestoreEvidenceError);
      assert.equal(error.code, "workspace-restore-evidence-conflict");
      assert.equal(error.reason, reason);
      assert.equal(error.retainedRevision, retainedRevision);
      assert.equal(error.observedRevision, file.workspaceRestore?.revision);
      assert.doesNotMatch(JSON.stringify(error), /source-journal|tokenSha256|operationId|request|source/u);
      assert.equal(JSON.stringify(error).includes("a".repeat(64)) || JSON.stringify(error).includes("b".repeat(64)), false);
      return true;
    });
    await assert.rejects(threads.persist(), /Restore evidence/u, "Diagnostic classification grants no overwrite or replay");
    assert.equal(await readFile(path, "utf8"), before);
  });
});

for (const reason of ["missing-snapshot", "revision-regressed", "same-revision-conflict"] as const)
test(`Private Live Rebind reader retains its original history without a loaded parent projection (${reason})`, async () => {
  await fixture(async f => {
    const rebound = await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth);
    assert.ok(rebound);
    const older = JSON.parse(await readFile(f.path, "utf8"));
    // This reader cannot borrow a parent projection's history guard.
    const parent = createTelegramTopicTargetStore({ path: f.path });
    const original = parent.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64) });
    assert.deepEqual(original.listLiveRebindings(), [rebound]);
    const released = f.store.advanceLiveRebind(rebound, "release", f.auth);
    assert.ok(released);
    const current = original.listLiveRebindings();
    assert.deepEqual(current, [released]);
    current[0]!.request.operationId = "detached";
    assert.deepEqual(original.listLiveRebindings(), [released]);
    const file = JSON.parse(await readFile(f.path, "utf8"));
    const retainedRevision = file.workspaceRestore.revision;
    if (reason === "missing-snapshot") delete file.workspaceRestore;
    if (reason === "revision-regressed") file.workspaceRestore = older.workspaceRestore;
    if (reason === "same-revision-conflict") delete file.workspaceRestore.liveRebindings;
    await writeFile(f.path, JSON.stringify(file));
    const before = await readFile(f.path, "utf8");
    assert.throws(() => original.advanceLiveRebind(released, "issue-cleanup", f.auth), error => {
      assert.ok(error instanceof TelegramWorkspaceRestoreEvidenceError);
      assert.equal(error.reason, reason);
      assert.equal(error.retainedRevision, retainedRevision);
      assert.equal(error.observedRevision, file.workspaceRestore?.revision);
      return true;
    });
    assert.equal(await readFile(f.path, "utf8"), before, "A late private continuation neither forgets history nor republishes it");
  });
});

test("Live Rebind snapshot revision exhaustion retains the exact operation without wrapping", async () => {
  await fixture(async ({ store, path, request, auth, open }) => {
    const live = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(live);
    const file = JSON.parse(await readFile(path, "utf8"));
    file.workspaceRestore.revision = Number.MAX_SAFE_INTEGER;
    await writeFile(path, JSON.stringify(file));
    const cold = createTelegramTopicTargetStore({ path });
    await cold.load();
    const view = open({ threadStore: cold });
    const before = await readFile(path, "utf8");
    assert.throws(() => view.advanceLiveRebind(live, "release", auth), /revision exhausted/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(view.listLiveRebindings(), [live]);
  });
});

for (const collision of ["id", "destination", "source"] as const) {
  test(`Pending Live Rebind rejects conflicting relocation requests (${collision})`, async () => {
    await withWorkspaceRelocationFixture("leader", async (store, path) => {
      assert.equal(await rebind(store, "restore", store.listWorkspaceBindings()[0]!,
        store.list()[0]!, { chatId: 7, threadId: 42 }, () => true), true);
      const before = await readFile(path, "utf8");
      const source = { chatId: 7, threadId: collision === "source" ? 10 : 99 };
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!,
        target: source, slot: "B", updatedAtMs: 1 });
      store.upsert({ profileKey: "manual:other", owner: { kind: "manual-follower", instanceId: "other" },
        instanceId: "other", target: source, slot: "B", status: "active", createdAtMs: 1, updatedAtMs: 1 });
      if (collision === "source") {
        await assert.rejects(() => store.persist(), /Protected Workspace Restore/);
        assert.equal(await readFile(path, "utf8"), before);
        return;
      }
      await store.persist();
      assert.equal(await rebind(store, collision === "id" ? "restore" : "other-operation",
        store.getWorkspaceBinding("/other", "a", "other")!, store.getByProfileKey("manual:other")!,
        { chatId: 7, threadId: collision === "destination" ? 10 : 43 }, () => true), false);
      assert.equal(liveRebindings(store).length, 1);
    });
  });
}

for (const mutation of ["binding-target", "owner-target", "slot-reuse", "old-target-reuse", "new-target-reuse"] as const) {
  test(`Snapshot publication protects retained Live Rebind identity (${mutation})`, async () => {
    await fixture(async ({ store, threads, request, auth, path }) => {
      await store.commitLiveRebind(request, recipient("leader"), auth);
      const before = await readFile(path, "utf8");
      const binding = threads.listWorkspaceBindings()[0]!;
      const owner = threads.list()[0]!;
      if (mutation === "binding-target") threads.upsertWorkspaceBinding({ ...binding, target: request.binding.target });
      else if (mutation === "owner-target") threads.upsert({ ...owner, target: request.binding.target });
      else if (mutation === "slot-reuse") threads.upsert({ ...owner, profileKey: "manual:other",
        owner: { kind: "manual-follower", instanceId: "other" }, instanceId: "other", target: { chatId: 7, threadId: 99 } });
      else threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!,
        target: mutation === "old-target-reuse" ? request.binding.target : request.target, slot: "B", updatedAtMs: 1000 });
      await assert.rejects(() => threads.persist(), /Protected Workspace Restore/);
      assert.equal(await readFile(path, "utf8"), before, "refused publication leaves the canonical bytes intact");
      const cold = createTelegramTopicTargetStore({ path }); await cold.load();
      assert.deepEqual(cold.listWorkspaceBindings()[0], binding);
      assert.deepEqual(store.listLiveRebindings()[0]?.request, request);
    });
  });
}

test("Exact session-address metadata CAS preserves retained Live Rebind snapshot references", async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const oldSource = { sessionId: "session-a", recipientBindingKey: "manual:same" };
    const newSource = { sessionId: "session-b", recipientBindingKey: "manual:same" };
    request.binding = threads.upsertWorkspaceBinding({ ...request.binding, journalSources: [oldSource, newSource] })!;
    const intent = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
    const current = threads.listWorkspaceBindings()[0]!;
    assert.ok(threads.commitWorkspaceJournalEvidence(current, [], true, [newSource]));
    await threads.persist();
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(cold.listWorkspaceBindings()[0]!.journalSources, [newSource]);
    assert.deepEqual(liveRebindings(cold)[0]!.request.binding.journalSources, [oldSource, newSource]);
    assert.deepEqual(store.listLiveRebindings()[0], intent, "Metadata CAS cannot erase a separate consumer's retained snapshot");
    assert.equal(threads.commitWorkspaceJournalEvidence(current, [], true, []), undefined, "Stale snapshots refuse removal");
    const observed = threads.listWorkspaceBindings()[0]!;
    const keys = ["manual:same"];
    const foreign = { sessionId: "session-c", recipientBindingKey: "manual:same" };
    for (const sources of [[foreign], [{ ...newSource, unknown: true }], [{ ...newSource, sessionId: "" }], Array(257).fill(newSource)])
      assert.equal(threads.commitWorkspaceJournalEvidence(observed, keys, false, sources), undefined);
    assert.deepEqual(threads.listWorkspaceBindings()[0], observed, "Refused metadata does not apply legacy keys/completeness either");
    const retained = [{ ...newSource }];
    const unchanged = threads.commitWorkspaceJournalEvidence(observed, [], true, retained)!;
    retained[0]!.sessionId = "caller-forgery";
    unchanged.journalSources![0]!.sessionId = "returned-forgery";
    assert.deepEqual(threads.listWorkspaceBindings()[0], observed);
  });
});

test("Finished Live Rebind permits metadata, same-session successor and non-destructive detachment", async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const rebound = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(rebound);
    const finished = store.advanceLiveRebind(rebound, "not-issued", auth);
    assert.equal(finished?.phase, "finished");
    threads.renameByTarget(request.target, "Delta", { updateDisplayTitle: true });
    threads.commitWorkspaceJournalEvidence(threads.listWorkspaceBindings()[0]!, ["manual:old", "manual:successor"], true);
    threads.upsert({ ...threads.list()[0]!, instanceId: "successor", owner: { kind: "leader", cwd: "/repo", instanceId: "successor" } });
    await threads.persist();
    assert.equal(await threads.detachTargetOwner(threads.list()[0]!, () => true), true);
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(cold.listWorkspaceBindings()[0]?.target, request.target);
    assert.equal(cold.listWorkspaceBindings()[0]?.slot, "A");
    assert.equal(cold.listWorkspaceBindings()[0]?.threadName, "Atlas");
    assert.equal(cold.listWorkspaceBindings()[0]?.manualThreadName, "Delta");
    assert.deepEqual(cold.listWorkspaceBindings()[0]?.journalBindingKeys, ["manual:old", "manual:successor"]);
    assert.ok(cold.listWorkspaceBindings()[0]?.inactiveSinceMs);
    assert.deepEqual(cold.list(), []);
    assert.deepEqual(store.listLiveRebindings(), [finished], "successor metadata does not rewrite the completed operation");
  });
});

test("Live Rebind cannot advance over regressed canonical state", async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const expected = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
    const file = JSON.parse(await readFile(path, "utf8"));
    file.workspaceBindings[0].target = request.binding.target;
    const corrupted = JSON.stringify(file);
    await writeFile(path, corrupted);
    assert.throws(() => store.advanceLiveRebind(expected, "release", auth), /Protected Workspace Restore binding/);
    assert.equal(await readFile(path, "utf8"), corrupted);
    threads.renameByTarget(request.target, "Updated name", { updateDisplayTitle: true });
    await assert.rejects(() => threads.persist(), /Protected Workspace Restore binding/);
    assert.equal(await readFile(path, "utf8"), corrupted, "a valid warm projection cannot silently repair corrupt canonical state");
    assert.deepEqual(store.listLiveRebindings(), [expected], "evidence remains readable for source protection; no repair or retirement");
  });
});

for (const mutation of ["missing", "target"] as const) test(`Registration publication rechecks ordinary Workspace bindings (${mutation})`, async () => {
  await fixture(async ({ threads, request, path }) => {
    const candidate = { target: request.binding.target, bindingKey: request.binding.bindingKey, slot: request.binding.slot };
    let publications = 0;
    threads.commitWorkspaceRestoreRegistration(candidate, () => { publications += 1; });
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    if (mutation === "missing") snapshot.workspaceBindings = [];
    else snapshot.workspaceBindings[0].target = request.target;
    const changed = JSON.stringify(snapshot);
    await writeFile(path, changed);
    assert.throws(() => threads.commitWorkspaceRestoreRegistration(candidate, () => { publications += 1; }), /Workspace registration binding changed/);
    assert.equal(publications, 1);
    assert.equal(await readFile(path, "utf8"), changed);
  });
});

test("Live registration publication holds the canonical transaction through the synchronous effect", async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    let publications = 0;
    const publish = () => {
      assert.throws(() => withTelegramFileTransaction(`${path}.transaction`, () => assert.fail("competing publication entered"),
        { attempts: 1, retryDelayMs: 0 }), /Timed out acquiring Telegram lock transaction/);
      publications += 1;
    };
    threads.commitWorkspaceRestoreRegistration({ target: request.binding.target }, publish);
    assert.ok(await store.commitLiveRebind(request, recipient("leader"), auth));
    const candidate = { target: request.target, bindingKey: request.binding.bindingKey, slot: request.binding.slot };
    threads.commitWorkspaceRestoreRegistration(candidate, publish);
    assert.equal(publications, 2);
    assert.throws(() => threads.commitWorkspaceRestoreRegistration({ ...candidate, target: request.binding.target }, publish), /Workspace registration binding changed/);
    assert.equal(publications, 2);
    assert.throws(() => threads.commitWorkspaceRestoreRegistration(candidate, () => { throw new Error("publication stopped"); }), /publication stopped/);
    withTelegramFileTransaction(`${path}.transaction`, () => {}, { attempts: 1, retryDelayMs: 0 });
  });
});

for (const conflict of ["binding", "slot", "old-target", "new-target", "legacy-profile", "legacy-instance", "none"] as const) {
  test(`Live Rebind blocks conflicting provisioning before staging (${conflict})`, async () => {
    await fixture(async ({ store, threads, request, auth, path }) => {
      assert.ok(await store.commitLiveRebind(request, recipient("leader"), auth));
      const before = await readFile(path, "utf8");
      const provision = { id: "other-provision", owner: "manual-follower" as const,
        instanceId: conflict === "legacy-instance" || conflict === "none" ? request.owner.instanceId! : "other",
        profileKey: conflict === "legacy-profile" || conflict === "none" ? request.owner.profileKey : "manual:other", startedAtMs: 1000,
        workspaceBindingKey: conflict.startsWith("legacy-") ? undefined : conflict === "binding" ? request.binding.bindingKey : "other-binding",
        slot: conflict === "slot" ? "A" : "B",
        target: conflict === "old-target" ? request.binding.target : conflict === "new-target" ? request.target : { chatId: 7, threadId: 99 } };
      if (conflict === "none") {
        threads.upsertPendingProvision(provision); await threads.persist();
        assert.equal(threads.listPendingProvisions().length, 1);
        assert.deepEqual(store.listLiveRebindings()[0]?.request, request);
      } else {
        assert.throws(() => threads.upsertPendingProvision(provision), /Protected Workspace Restore provisioning/);
        assert.deepEqual(threads.listPendingProvisions(), [], "refusal leaves no phantom in-flight creation");
        if (conflict === "slot" || conflict === "old-target" || conflict === "new-target") {
          assert.throws(() => threads.reserveThread({ target: provision.target, slot: provision.slot,
            reason: "new-instance", createdAtMs: 1000, updatedAtMs: 1000 }), /Protected Workspace Restore provisioning/);
          assert.deepEqual(threads.listReservations(), []);
        }
        assert.equal(await readFile(path, "utf8"), before);
      }
    });
  });
}

for (const kind of ["provision", "reservation"] as const) test(`Late conflicting ${kind} blocks Live Rebind release and warm publication`, async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const committed = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    if (kind === "provision") snapshot.pendingProvisions = [{ id: "late-creation", owner: "manual-follower", instanceId: "other",
      profileKey: "manual:other", slot: "B", startedAtMs: 1000, status: "ambiguous", target: request.target }];
    else snapshot.reservations = [{ slot: "B", target: request.target, reason: "new-instance", createdAtMs: 1000, updatedAtMs: 1000 }];
    const conflicting = JSON.stringify(snapshot);
    await writeFile(path, conflicting);
    assert.throws(() => store.advanceLiveRebind(committed, "release", auth), /Protected Workspace Restore provisioning/);
    assert.equal(await readFile(path, "utf8"), conflicting);
    assert.deepEqual(store.listLiveRebindings(), [committed]);
    threads.renameByTarget(request.target, "Delta");
    await assert.rejects(threads.persist(), /Protected Workspace Restore provisioning/);
    assert.equal(await readFile(path, "utf8"), conflicting, "warm cache cannot erase conflicting evidence");
  });
});

for (const targetKind of ["old", "new", "other"] as const) for (const cold of [false, true]) {
  test(`Late recovery file fences Live Rebind release and publication (${targetKind}, reload: ${cold})`, async () => {
    await fixture(async ({ store, threads, request, auth, path }) => {
      const committed = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
      const pending = { id: "late", owner: "manual-follower" as const, instanceId: "creator", profileKey: "manual:creator",
        workspaceBindingKey: "other-binding", slot: "B", startedAtMs: 1000, leaderEpoch: "original" };
      threads.upsertPendingProvision(pending); await threads.persist();
      const before = await readFile(path, "utf8");
      const target = targetKind === "old" ? request.binding.target : targetKind === "new" ? request.target : { chatId: 7, threadId: 99 };
      await threads.capturePendingProvisionRecovery(pending)(target);
      const recoveryPath = `${path}.provision-recovery.json`;
      const recovery = await readFile(recoveryPath, "utf8");
      const observer = cold ? createTelegramTopicTargetStore({ path }) : threads;
      if (cold) await observer.load();
      if (targetKind === "other") {
        observer.withWorkspaceLiveRebindSnapshot(committed, () => {});
        assert.ok(store.advanceLiveRebind(committed, "release", auth));
        threads.renameByTarget(request.target, "Delta"); await threads.persist();
        assert.equal(store.listLiveRebindings()[0]?.phase, "released");
      } else {
        assert.throws(() => observer.withWorkspaceLiveRebindSnapshot(committed, () => assert.fail("Conflicting target cannot be observed")),
          /Protected Workspace Restore provisioning/);
        assert.throws(() => store.advanceLiveRebind(committed, "release", auth), /Protected Workspace Restore provisioning/);
        threads.renameByTarget(request.target, "Delta");
        await assert.rejects(threads.persist(), /Protected Workspace Restore provisioning/);
        assert.equal(await readFile(path, "utf8"), before);
        assert.deepEqual(store.listLiveRebindings(), [committed]);
      }
      assert.equal(await readFile(recoveryPath, "utf8"), recovery);
    });
  });
}

test("Recovery evidence arriving at publication cannot be missed (grant)", async () => {
  let publish: (() => void) | undefined;
  await fixture(async ({ store, threads, request, auth, path }) => {
    const committed = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(committed);
    const pending = { id: "late", owner: "manual-follower" as const, instanceId: "creator", profileKey: "manual:creator",
      workspaceBindingKey: "other-binding", slot: "B", startedAtMs: 1000 };
    threads.upsertPendingProvision(pending); await threads.persist();
    const before = await readFile(path, "utf8");
    publish = () => writeFileSync(`${path}.provision-recovery.json`, JSON.stringify({ late: {
      instanceId: pending.instanceId, profileKey: pending.profileKey, target: request.target } }), { mode: 0o600 });
    assert.throws(() => store.advanceLiveRebind(committed, "release", auth), /provisioning recovery conflict/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(store.listLiveRebindings(), [committed]);
  }, "leader", { onPublicationBoundary(at) { if (at === "after-write-before-rename") publish?.(); } });
});

for (const corrupt of ["{broken", "[]"] as const) test(`Unreadable recovery evidence is not empty or repairable (${corrupt})`, async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const committed = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
    const pending = { id: "late", owner: "manual-follower" as const, instanceId: "creator", profileKey: "manual:creator",
      workspaceBindingKey: "other-binding", slot: "B", startedAtMs: 1000 };
    threads.upsertPendingProvision(pending); await threads.persist();
    const before = await readFile(path, "utf8");
    const recoveryPath = `${path}.provision-recovery.json`;
    await writeFile(recoveryPath, corrupt, { mode: 0o600 });
    assert.throws(() => store.advanceLiveRebind(committed, "release", auth));
    await assert.rejects(threads.capturePendingProvisionRecovery(pending)(request.target));
    assert.throws(() => threads.withWorkspaceLiveRebindSnapshot(committed, () => assert.fail("Invalid recovery cannot be observed")));
    assert.equal(await readFile(recoveryPath, "utf8"), corrupt);
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(store.listLiveRebindings(), [committed]);
  });
});

test("Known recovery receipts are immutable and exact duplicates are read-only", async () => {
  await fixture(async ({ threads, request, path }) => {
    const pending = { id: "late", owner: "manual-follower" as const, instanceId: "creator", slot: "B", startedAtMs: 1000 };
    await threads.capturePendingProvisionRecovery(pending)(request.target);
    const recoveryPath = `${path}.provision-recovery.json`;
    const before = await readFile(recoveryPath, "utf8");
    const identity = await stat(recoveryPath);
    await threads.capturePendingProvisionRecovery(pending)(request.target);
    assert.equal((await stat(recoveryPath)).ino, identity.ino);
    await assert.rejects(threads.capturePendingProvisionRecovery(pending)({ chatId: 7, threadId: 99 }), /Conflicting Workspace provisioning recovery/);
    assert.equal(await readFile(recoveryPath, "utf8"), before);
  });
});

test("Matching Workspace targets alone cannot acknowledge an unknown relocation", async () => {
  await withWorkspaceRelocationFixture("leader", async (store) => {
    const binding = store.listWorkspaceBindings()[0]!;
    const owner = store.list()[0]!;
    const target = { chatId: 7, threadId: 42 };
    store.upsertWorkspaceBinding({ ...binding, target, updatedAtMs: 1000 });
    store.upsert({ ...owner, target, updatedAtMs: 1000 });
    await store.persist();
    assert.deepEqual(liveRebindings(store), []);
    assert.equal(await rebind(store, "unknown", binding, owner, target, () => true), false);
    assert.deepEqual(liveRebindings(store), [], "matching targets never manufacture source authority");
  });
});

test("Stale-target invalidation fences the durable commit and preserves a replacement binding", async () => {
  for (const race of ["none", "generation", "binding", "ownership"] as const) {
    const root = await mkdtemp(join(tmpdir(), "telegram-invalidation-"));
    const path = join(root, "state.json");
    let generation = 1;
    let atCommit: (() => void) | undefined;
    let owns = true;
    const target = { chatId: 100, threadId: 42 };
    const record = { profileKey: "cwd:/repo", owner: { kind: "leader" as const, cwd: "/repo", instanceId: "a" }, instanceId: "a", target, status: "active" as const, createdAtMs: 1, updatedAtMs: 1 };
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 1000,
      commitPersist: (commit) => {
        atCommit?.();
        if (!owns) return false;
        commit();
        return true;
      },
    });
    try {
      store.upsert(record);
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!,
        target, slot: "A", updatedAtMs: 1 });
      await store.persist();
      atCommit = () => {
        assert.equal(store.list()[0]?.instanceId, "a", "invalidation must not publish before commit");
        assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
        if (race === "generation") generation++;
        if (race === "binding") store.upsert({ ...record, instanceId: "b", owner: { ...record.owner, instanceId: "b" }, updatedAtMs: 2 });
        if (race === "ownership") owns = false;
      };
      const applied = await store.invalidateTarget(target, () => generation === 1 && store.list()[0]?.instanceId === "a", "confirmed stale target");
      assert.equal(applied, race === "none");
      const disk = JSON.parse(await readFile(path, "utf8"));
      assert.equal(disk.threads.length, race === "none" ? 0 : 1);
      assert.equal(disk.workspaceBindings[0]?.inactiveSinceMs, race === "none" ? 1000 : undefined);
      assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, race === "none" ? 1000 : undefined);
      assert.equal(store.list().length, race === "none" ? 0 : 1);
      assert.equal(store.listSyncObservations().some((entry) => entry.syncStatus === "deleted"), race === "none");
      if (race === "binding") {
        assert.equal(store.list()[0]?.instanceId, "b");
        atCommit = undefined;
        await store.persist();
        assert.equal(JSON.parse(await readFile(path, "utf8")).threads[0]?.instanceId, "b");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("Owner detachment publishes inactivity only with an exact fenced durable commit", async () => {
  for (const race of ["none", "generation", "replacement", "ownership", "publication", "ack"] as const) {
    const root = await mkdtemp(join(tmpdir(), "telegram-owner-detachment-"));
    const path = join(root, "state.json");
    let current = true;
    let atCommit: (() => void) | undefined;
    let owns = true;
    let nowMs = 1000;
    const target = { chatId: 7, threadId: 42 };
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs,
      commitPersist(commit) {
        atCommit?.();
        if (!owns) return false;
        commit();
        if (atCommit && race === "ack") throw new Error("snapshot publication acknowledgement lost");
        return true;
      } });
    try {
      store.upsert({ profileKey: "manual:old", instanceId: "old", target,
        status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
        target, slot: "A", displayTitle: "Retained", journalBindingKeys: ["manual:old"],
        journalBindingsComplete: true, updatedAtMs: 1 });
      await store.persist();
      await store.load();
      const expected = store.list()[0]!;
      const binding = store.listWorkspaceBindings()[0]!;
      atCommit = () => {
        assert.deepEqual(store.list(), [expected]);
        assert.deepEqual(store.listWorkspaceBindings(), [binding]);
        if (race === "generation") current = false;
        if (race === "replacement") store.upsert({ ...expected, instanceId: "new", updatedAtMs: 2 });
        if (race === "ownership") owns = false;
        if (race === "publication") throw new Error("snapshot publication failed");
      };
      if (race === "publication" || race === "ack") {
        await assert.rejects(store.detachTargetOwner(expected, () => current), /snapshot publication/);
      } else {
        assert.equal(await store.detachTargetOwner(expected, () => current, { lastActivityMs: 750 }), race === "none");
      }
      const committed = race === "none" || race === "ack";
      assert.deepEqual(store.listWorkspaceBindings(), [{ ...binding,
        ...(committed ? { inactiveSinceMs: 1000 } : {}),
        ...(race === "none" ? { lastMeaningfulUseAtMs: 750, updatedAtMs: 1000 } : {}) }]);
      assert.deepEqual(store.listSyncObservations(), [], "detachment is not Thread absence");
      const disk = JSON.parse(await readFile(path, "utf8"));
      assert.equal(disk.threads.length, committed ? 0 : 1);
      assert.equal(disk.workspaceBindings[0].inactiveSinceMs, committed ? 1000 : undefined);
      if (race === "none") assert.equal(disk.workspaceBindings[0].lastMeaningfulUseAtMs, 750);
      atCommit = undefined;
      if (committed) {
        nowMs = 2000;
        assert.equal(await store.detachTargetOwner(expected, () => true), false);
        assert.equal(store.listWorkspaceBindings()[0]?.inactiveSinceMs, 1000);
      }
      if (race === "replacement") {
        assert.equal(await store.detachTargetOwner(expected, () => true), false);
        assert.equal(store.list()[0]?.instanceId, "new");
        assert.equal(store.listWorkspaceBindings()[0]?.inactiveSinceMs, undefined);
      }
      if (race === "publication") {
        assert.equal(await store.detachTargetOwner(expected, () => true), true);
        assert.equal(store.listWorkspaceBindings()[0]?.inactiveSinceMs, 1000);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("Owner detachment never frees a slot without an unambiguous retained Workspace binding", async () => {
  for (const bindingState of ["missing", "slot-conflict", "duplicate", "duplicate-owner"] as const) {
    const root = await mkdtemp(join(tmpdir(), "telegram-detachment-binding-"));
    const path = join(root, "state.json");
    const target = { chatId: 7, threadId: 42 };
    const store = createTelegramTopicTargetStore({ path });
    try {
      store.upsert({ profileKey: "manual:old", instanceId: "old", target,
        status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
      if (bindingState !== "missing") store.upsertWorkspaceBinding({
        ...createTelegramWorkspaceBindingIdentity("/one")!, target,
        slot: bindingState === "slot-conflict" ? "B" : "A", updatedAtMs: 1,
      });
      await store.persist();
      if (bindingState === "duplicate" || bindingState === "duplicate-owner") {
        const file = JSON.parse(await readFile(path, "utf8"));
        if (bindingState === "duplicate") {
          file.workspaceBindings.push({ ...createTelegramWorkspaceBindingIdentity("/two")!,
            target, slot: "A", updatedAtMs: 1 });
        } else {
          file.threads.push({ ...file.threads[0], instanceId: "another-runtime",
            owner: { kind: "manual-follower", instanceId: "another-owner" } });
        }
        await writeFile(path, JSON.stringify(file));
        await store.refresh!();
        assert.equal(bindingState === "duplicate" ? store.listWorkspaceBindings().length : store.list().length, 2);
      }
      const before = await readFile(path, "utf8");
      assert.equal(await store.detachTargetOwner(store.list()[0]!, () => true), false, bindingState);
      assert.equal(store.list()[0]?.instanceId, "old");
      assert.ok(store.listWorkspaceBindings().every((binding) => binding.inactiveSinceMs === undefined));
      assert.equal(await readFile(path, "utf8"), before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("Owner detachment reconciles memory even when the desired snapshot is already on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-detachment-equality-"));
  const path = join(root, "state.json");
  const target = { chatId: 7, threadId: 42 };
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
  try {
    store.upsert({ profileKey: "manual:old", instanceId: "old", target,
      status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!,
      target, slot: "A", updatedAtMs: 1 });
    await store.persist();
    await store.load();
    const expected = store.list()[0]!;
    const publisher = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    await publisher.load();
    assert.equal(await publisher.detachTargetOwner(expected, () => true), true);
    store.upsert(expected);
    assert.equal(await store.detachTargetOwner(expected, () => true), true);
    assert.deepEqual(store.list(), []);
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, 1000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Eviction retains only exact session-scoped revoked writer evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-eviction-writer-"));
  const path = join(root, "state.json");
  const open = () => createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
  const target = { chatId: 7, threadId: 42 };
  const identity = createTelegramWorkspaceBindingIdentity("/repo", 0, "current")!;
  const profileKey = "profile:default:manual:stable-owner";
  const revokedWriter = {
    instanceId: "runtime", registrationGeneration: "generation",
    registrationIncarnation: "a".repeat(48), profileKey,
    sessionId: "current", bindingKey: identity.bindingKey, target,
  };
  const eviction = { operationId: "evict", revokedWriter };
  try {
    const store = open();
    const binding = { ...identity, target, slot: "A", updatedAtMs: 1,
      journalBindingKeys: [profileKey],
      journalSources: [{ sessionId: "previous", recipientBindingKey: profileKey }],
    };
    store.upsertWorkspaceBinding(binding);
    store.upsert({ profileKey, instanceId: "runtime", target,
      owner: { kind: "manual-follower", instanceId: "stable-owner", telegramProfile: "default" },
      status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    const owner = store.list()[0]!;
    assert.equal(await store.detachTargetOwner(owner, () => true, { eviction }), false);
    store.upsertWorkspaceBinding({ ...binding, journalSources: [...binding.journalSources,
      { sessionId: "current", recipientBindingKey: profileKey }] });
    await store.persist();
    for (const mismatch of [
      { instanceId: "stale-runtime" }, { profileKey: "manual:other" },
      { sessionId: "previous" }, { bindingKey: "other-binding" },
      { target: { ...target, threadId: 43 } },
      { registrationGeneration: "" }, { registrationIncarnation: "invalid" },
    ]) {
      assert.equal(await store.detachTargetOwner(owner, () => true,
        { eviction: { ...eviction, revokedWriter: { ...revokedWriter, ...mismatch } } }), false);
    }
    assert.equal(await store.detachTargetOwner(owner, () => false, { eviction }), false);
    assert.equal(await store.detachTargetOwner(owner, () => true, { eviction }), true);

    const cold = open();
    await cold.load();
    const retained = cold.getWorkspaceBinding("/repo", "a", "current")!;
    assert.deepEqual(retained.eviction, { ...eviction, requestedAtMs: 1000 });
    assert.equal(cold.upsertWorkspaceBinding({ ...retained, eviction: { ...retained.eviction!,
      revokedWriter: { ...revokedWriter, registrationGeneration: "forged" } } }), undefined);

    const wire = JSON.parse(await readFile(path, "utf8"));
    for (const mismatch of [{ registrationIncarnation: "invalid" }, { sessionId: "previous" },
      { profileKey: "manual:unknown-writer" }]) {
      wire.workspaceBindings[0].eviction.revokedWriter = { ...revokedWriter, ...mismatch };
      assert.throws(() => parseTelegramWorkspaceStateSection(wire, "default"), /Invalid Workspace .* evidence/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Eviction detachment requires exact active binding authority and preserves an operation marker idempotently", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-binding-eviction-detach-"));
  const path = join(root, "state.json");
  const target = { chatId: 7, threadId: 42 };
  let nowMs = 1000;
  const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
  try {
    const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
      target, slot: "A", inactiveSinceMs: 500, updatedAtMs: 1 };
    store.upsert({ profileKey: "manual:old", instanceId: "old", target,
      owner: { kind: "manual-follower", instanceId: "old" },
      status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding(binding);
    await store.persist();
    const expected = store.list()[0]!;
    const before = await readFile(path, "utf8");
    for (const operationId of ["", " evict", "evict ".repeat(100), 1 as unknown as string]) {
      assert.equal(await store.detachTargetOwner(expected, () => true,
        { eviction: { operationId } }), false);
    }
    assert.deepEqual(store.list(), [expected]);
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session"), binding);
    assert.equal(store.getWorkspaceReaderRequirements().bindingEviction, false);
    assert.equal(await readFile(path, "utf8"), before);

    assert.equal(await store.detachTargetOwner(expected, () => true,
      { eviction: { operationId: "evict-1" } }), true);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session"), {
      ...binding, inactiveSinceMs: 500, updatedAtMs: 1000,
      eviction: { operationId: "evict-1", requestedAtMs: 1000 },
    });
    assert.equal(store.getWorkspaceReaderRequirements().bindingEviction, true);

    store.upsert({ profileKey: "manual:new", instanceId: "new", target,
      owner: { kind: "manual-follower", instanceId: "new" },
      status: "active", slot: "A", createdAtMs: 2, updatedAtMs: 2 });
    nowMs = 2000;
    const nextOwner = store.list()[0]!;
    const marked = store.getWorkspaceBinding("/repo", "a", "session")!;
    assert.equal(await store.detachTargetOwner(nextOwner, () => true,
      { eviction: { operationId: "evict-2" } }), false);
    assert.deepEqual(store.list(), [nextOwner]);
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session"), marked);
    assert.equal(await store.detachTargetOwner(nextOwner, () => true,
      { eviction: { operationId: "evict-1" } }), true);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.getWorkspaceBinding("/repo", "a", "session")?.eviction,
      { operationId: "evict-1", requestedAtMs: 1000 },
      "Repeated detach with the same operation id retains its original request time");

    const inactivePath = join(root, "inactive.json");
    const inactiveStore = createTelegramTopicTargetStore({ path: inactivePath });
    inactiveStore.upsert({ profileKey: "manual:stale", instanceId: "stale", target,
      owner: { kind: "manual-follower", instanceId: "stale" },
      status: "pending", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    inactiveStore.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
      target, slot: "A", updatedAtMs: 1 });
    await inactiveStore.persist();
    const inactiveOwner = inactiveStore.list()[0]!;
    assert.equal(await inactiveStore.detachTargetOwner(inactiveOwner, () => true,
      { eviction: { operationId: "evict-stale" } }), false);
    assert.equal(inactiveStore.list()[0]?.instanceId, "stale");
    assert.equal(inactiveStore.getWorkspaceBinding("/repo")?.eviction, undefined);
    assert.equal(await inactiveStore.detachTargetOwner(inactiveOwner, () => true), true);
    assert.equal(inactiveStore.getWorkspaceBinding("/repo")?.eviction, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Ordinary detachment restarts non-destructively while eviction persists until explicit reconnect", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-binding-eviction-restart-"));
  const target = { chatId: 7, threadId: 42 };
  const identity = createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!;
  const seed = (store: ReturnType<typeof createTelegramTopicTargetStore>, slot = "A") => {
    store.upsert({ profileKey: "manual:old", instanceId: "old", target,
      owner: { kind: "manual-follower", instanceId: "old" },
      status: "active", slot, createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...identity, target, slot, updatedAtMs: 1 });
  };
  try {
    const ordinaryPath = join(root, "ordinary.json");
    const ordinary = createTelegramTopicTargetStore({ path: ordinaryPath, getNowMs: () => 1000 });
    seed(ordinary);
    await ordinary.persist();
    assert.equal(await ordinary.detachTargetOwner(ordinary.list()[0]!, () => true), true);
    const ordinaryBinding = ordinary.getWorkspaceBinding("/repo", "a", "session")!;
    assert.equal(ordinaryBinding.inactiveSinceMs, 1000);
    assert.equal(ordinaryBinding.eviction, undefined);
    assert.equal(ordinary.getWorkspaceReaderRequirements().bindingEviction, false);
    const ordinaryCold = createTelegramTopicTargetStore({ path: ordinaryPath });
    assert.equal(ordinaryCold.getWorkspaceReaderRequirements().bindingEviction, false);
    await ordinaryCold.load();
    assert.equal(ordinaryCold.getWorkspaceBinding("/repo", "a", "session")?.inactiveSinceMs, 1000);
    assert.equal(ordinaryCold.getWorkspaceBinding("/repo", "a", "session")?.eviction, undefined);
    const ordinaryReclaim = ordinaryCold.claimWorkspaceIdentity("/repo", "returner", undefined,
      { sessionId: "session" });
    assert.equal(ordinaryReclaim?.slot, "A");
    assert.equal(ordinaryCold.releaseWorkspaceClaim("returner"), true);
    assert.equal(ordinaryCold.markWorkspaceBindingActiveByTarget(target), true);
    assert.equal(ordinaryCold.getWorkspaceBinding("/repo", "a", "session")?.inactiveSinceMs, undefined);

    const evictionPath = join(root, "eviction.json");
    const eviction = createTelegramTopicTargetStore({ path: evictionPath, getNowMs: () => 1000 });
    seed(eviction);
    await eviction.persist();
    assert.equal(await eviction.detachTargetOwner(eviction.list()[0]!, () => true,
      { eviction: { operationId: "evict-1" } }), true);
    assert.equal(eviction.getWorkspaceReaderRequirements().bindingEviction, true);
    const cold = createTelegramTopicTargetStore({ path: evictionPath });
    assert.deepEqual(cold.getWorkspaceReaderRequirements(), {
      preDispatchRebind: false, cancelledOrphanIntent: false,
      cancelledOrphanCleanup: false, bindingEviction: true,
    });
    await cold.load();
    const retained = cold.getWorkspaceBinding("/repo", "a", "session")!;
    assert.deepEqual(retained.eviction, { operationId: "evict-1", requestedAtMs: 1000 });
    assert.equal(retained.inactiveSinceMs, 1000);
    assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, true);

    const updated = { ...retained, updatedAtMs: 2 };
    delete updated.eviction;
    const preserved = cold.upsertWorkspaceBinding(updated)!;
    assert.deepEqual(preserved.eviction, retained.eviction);
    assert.equal(preserved.inactiveSinceMs, 1000, "Generic binding updates cannot clear eviction");
    assert.equal(cold.upsertWorkspaceBinding({ ...retained,
      eviction: { operationId: "forged", requestedAtMs: 5 } }), undefined);
    assert.deepEqual(cold.getWorkspaceBinding("/repo", "a", "session")?.eviction,
      retained.eviction);

    assert.equal(cold.markWorkspaceBindingActiveByTarget(target), false);
    assert.deepEqual(cold.getWorkspaceBinding("/repo", "a", "session")?.eviction,
      retained.eviction);
    assert.equal(cold.claimWorkspaceIdentity("/repo", "automatic", undefined,
      { sessionId: "session" }), undefined);
    assert.equal(cold.claimWorkspaceIdentity("/repo", "restore", undefined,
      { sessionId: "session", existingBindingOnly: true, explicitReconnect: true }), undefined);
    const explicit = cold.claimWorkspaceIdentity("/repo", "explicit", undefined,
      { sessionId: "session", explicitReconnect: true });
    assert.equal(explicit?.slot, "A");
    assert.equal(cold.releaseWorkspaceClaim("explicit"), true);
    assert.equal(cold.markWorkspaceBindingActiveByTarget(target, { explicitReconnect: true }), true);
    assert.equal(cold.getWorkspaceBinding("/repo", "a", "session")?.eviction, undefined);
    assert.equal(cold.getWorkspaceBinding("/repo", "a", "session")?.inactiveSinceMs, undefined);
    await cold.persist();
    assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, false);
    const reclaimed = createTelegramTopicTargetStore({ path: evictionPath });
    assert.equal(reclaimed.getWorkspaceReaderRequirements().bindingEviction, false);
    await reclaimed.load();
    assert.equal(reclaimed.getWorkspaceBinding("/repo", "a", "session")?.eviction, undefined);
    assert.equal(reclaimed.claimWorkspaceIdentity("/repo", "normal", undefined,
      { sessionId: "session" })?.slot, "A");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Follower admission proves the exact published binding without cache, repair, or publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-follower-proof-"));
  const path = join(dir, "state.json"), profile = "work";
  const expected = { instanceId: "runtime", profileKey: "profile:work:manual:stable-owner",
    cwd: "/repo", sessionId: "session", target: { chatId: 7, threadId: 42 }, slot: "A" };
  const identity = createTelegramWorkspaceBindingIdentity(expected.cwd, 0, expected.sessionId)!;
  const binding = { ...identity, target: expected.target, slot: expected.slot, updatedAtMs: 1 };
  const owner = { owner: { kind: "manual-follower", instanceId: "stable-owner", telegramProfile: profile },
    instanceId: expected.instanceId, target: expected.target, slot: expected.slot,
    status: "active", createdAtMs: 1, updatedAtMs: 1 };
  const workspace = { version: 1, source: "snapshot", writtenAtMs: 1,
    bot: { threadMode: "enabled" }, threads: [owner], workspaceBindings: [binding] };
  const root = (value: unknown) => JSON.stringify({ version: 2, profiles: { [profile]: { workspace: value } } });
  const store = createTelegramTopicTargetStore({ path, telegramProfile: profile, consolidated: {
    captureAuthority: () => { assert.fail("No read-side authority capture"); },
    publishIfOwned: () => { assert.fail("No read-side publication"); },
    stateTransaction: () => { assert.fail("No nested state transaction"); },
  } });
  try {
    assert.equal(store.hasPublishedFollowerBinding(expected), false);
    assert.equal(existsSync(path), false);
    await writeFile(path, root(workspace), { mode: 0o600 });
    assert.equal(store.hasPublishedFollowerBinding(expected), true);
    assert.equal(store.hasPublishedFollowerBinding(expected, true), false);
    // Swap only the synthetic file after descriptor close, before the final path check.
    const { default: fs } = await import("node:fs");
    const close = fs.closeSync, open = fs.openSync;
    let descriptor: number | undefined, reads = 0, swaps = 0, replacement = root(workspace);
    try {
      fs.openSync = (file, flags, mode) => {
        const fd = open(file, flags, mode);
        if (file === path && flags === "r") descriptor = fd;
        return fd;
      };
      fs.closeSync = fd => {
        close(fd);
        if (fd !== descriptor) return;
        descriptor = undefined;
        if (++reads > swaps) return;
        if (!replacement) return fs.appendFileSync(path, " "); // Same inode, still valid JSON, not a rename.
        writeFileSync(path + ".next", replacement, { mode: 0o600 });
        fs.renameSync(path + ".next", path);
      };
      syncBuiltinESMExports();
      for (const [interruptions, accepted] of [[1, true], [2, true], [3, false]] as const) {
        reads = 0; swaps = interruptions;
        const observation = {};
        assert.equal(store.hasPublishedFollowerBinding(expected, false, observation), accepted);
        assert.equal(reads, Math.min(3, interruptions + 1));
        assert.deepEqual(observation, accepted ? {} : { refusal: "state-interrupted" });
        reads = 0;
        assert.equal(store.hasPublishedFollowerBinding(expected, false, "publication"), accepted);
        assert.equal(reads, Math.min(3, interruptions + 1));
      }
      reads = 0; swaps = 1;
      replacement = root({ ...workspace, workspaceBindings: [] });
      const observation = {};
      assert.equal(store.hasPublishedFollowerBinding(expected, false, observation), false);
      assert.deepEqual([reads, observation], [2, { refusal: "binding-mismatch" }]);
      writeFileSync(path, root(workspace), { mode: 0o600 });
      reads = 0;
      assert.equal(store.hasPublishedFollowerBinding(expected, false, "publication"), false, "Never resample a decoded mismatch");
      assert.equal(reads, 2);
      replacement = root(workspace);
      writeFileSync(path, replacement, { mode: 0o600 });
      reads = 0; swaps = 1;
      assert.equal(store.hasPublishedFollowerBinding(expected), false, "Ordinary proofs remain single observation");
      assert.equal(reads, 1);
      reads = 0; replacement = "";
      const inPlace = {};
      assert.equal(store.hasPublishedFollowerBinding(expected, false, inPlace), false);
      assert.deepEqual([reads, inPlace], [1, { refusal: "state-invalid" }]);
      reads = 0;
      assert.equal(store.hasPublishedFollowerBinding(expected, false, "publication"), false);
      assert.equal(reads, 1);
      const origin = { sessionId: expected.sessionId, recipientBindingKey: expected.profileKey };
      const published = root({ ...workspace, workspaceBindings: [{ ...binding, journalSources: [origin] }] });
      for (const prove of [() => store.hasPublishedFollowerBinding(expected, true),
        () => store.resolvePublishedHandoffSource(expected.instanceId)]) {
        for (const [next, interruptions, accepted, count] of [
          [published, 2, true, 3], [published, 3, false, 3], [root(workspace), 1, false, 2], ["", 1, false, 1],
        ] as const) {
          writeFileSync(path, published, { mode: 0o600 });
          reads = 0; swaps = interruptions; replacement = next;
          assert.equal(!!prove(), accepted);
          assert.equal(reads, count);
        }
      }
      writeFileSync(path, root(workspace), { mode: 0o600 });
    } finally { fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports(); }
    const resolveSource = () => store.resolvePublishedHandoffSource(expected.instanceId);
    assert.equal(resolveSource(), undefined);
    assert.equal(store.resolvePublishedHandoffSource("leader"), undefined);
    const source = { sessionId: expected.sessionId, recipientBindingKey: expected.profileKey };
    for (const journalSources of [[{ ...source, sessionId: "previous" }, { ...source, recipientBindingKey: "manual:other" }], [source]]) {
      await writeFile(path, root({ ...workspace, workspaceBindings: [{ ...binding, journalSources }] }));
      assert.equal(store.hasPublishedFollowerBinding(expected, true), journalSources.includes(source));
      assert.deepEqual(resolveSource(), journalSources.includes(source) ? source : undefined);
    }
    Object.assign(binding, { journalSources: [source] });
    const other = { ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!, target: { chatId: 7, threadId: 43 },
      slot: "B", updatedAtMs: 1, journalSources: [source] };
    await writeFile(path, root({ ...workspace, workspaceBindings: [binding, other] }));
    assert.equal(resolveSource(), undefined, "An exact source retained by two bindings is ambiguous");
    await writeFile(path, root(workspace));
    for (const mismatch of [{ instanceId: "stable-owner" }, { profileKey: "manual:stable-owner" },
      { cwd: "/other" }, { sessionId: "old" }, { slot: "B" }, { target: { chatId: 7 } },
      { target: { chatId: 8, threadId: 42 } }, { target: { chatId: 7, threadId: 43 } }])
      assert.equal(store.hasPublishedFollowerBinding({ ...expected, ...mismatch }), false);
    for (const [label, bytes] of Object.entries({
      missingProfile: '{"version":2,"profiles":{}}',
      missingBinding: root({ ...workspace, workspaceBindings: [] }),
      missingOwner: root({ ...workspace, threads: [] }),
      stale: root({ ...workspace, threads: [{ ...owner, status: "stale" }] }),
      replacedRuntime: root({ ...workspace, threads: [{ ...owner, instanceId: "another" }] }),
      replacedStableOwner: root({ ...workspace, threads: [{ ...owner,
        owner: { ...owner.owner, instanceId: "another" } }] }),
      detached: root({ ...workspace, workspaceBindings: [{ ...binding, inactiveSinceMs: 1 }] }),
      evicted: root({ ...workspace, workspaceBindings: [{ ...binding, inactiveSinceMs: 1,
        eviction: { operationId: "evict", requestedAtMs: 1 } }] }),
      retired: root({ ...workspace, retiredWorkspaceEvictions: [{ cwd: binding.cwd,
        sessionId: binding.sessionId, workspaceKey: binding.workspaceKey, instanceSlot: binding.instanceSlot,
        bindingKey: binding.bindingKey, retirementId: "retired" }] }),
      ambiguousBinding: root({ ...workspace, workspaceBindings: [binding, binding] }),
      ambiguousOwner: root({ ...workspace, threads: [owner, { ...owner, target: { chatId: 7, threadId: 43 } }] }),
      unreadable: "{",
    })) {
      await writeFile(path, bytes);
      assert.equal(store.hasPublishedFollowerBinding(expected), false, label);
      assert.equal(store.hasPublishedFollowerBinding(expected, false, {}), false, label);
      assert.equal(resolveSource(), undefined, label);
      assert.equal(await readFile(path, "utf8"), bytes, label);
      await writeFile(path, root(workspace));
      assert.equal(store.hasPublishedFollowerBinding(expected), true, `${label}: fresh proof restored`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const layout of ["standalone", "consolidated"] as const) {
  test(`Committed retirement keeps only the evicted identity suppressed (${layout})`, async () => {
    await withConsolidatedWorkspaceFixture(async f => {
      f.owner.acquire({ cwd: "/repo" });
      const target = { chatId: 7, threadId: 42 };
      const identity = createTelegramWorkspaceBindingIdentity("/repo", 0, "evicted")!;
      const ordinary = createTelegramWorkspaceBindingIdentity("/repo", 0, "ordinary")!;
      const neighbor = createTelegramWorkspaceBindingIdentity("/repo", 0, "neighbor")!;
      let loseAck = false;
      const open = () => createTelegramTopicTargetStore({
        path: layout === "consolidated" ? f.rootPath : join(f.dir, "retired-evictions.json"),
        getNowMs: () => 1000,
        ...(layout === "consolidated" ? { telegramProfile: "default", consolidated: f.consolidated } : {
          commitPersist(commit) {
            commit();
            if (loseAck) throw new Error("Lost publication acknowledgement");
            return true;
          },
        }),
      });
      const store = open();
      await store.load();
      assert.ok(store.upsertWorkspaceBinding({ ...identity, target, slot: "A", updatedAtMs: 1 }));
      store.upsert({ owner: { kind: "manual-follower", instanceId: "old" }, profileKey: "manual:old",
        instanceId: "old", status: "active", target, slot: "A", createdAtMs: 1, updatedAtMs: 1 });
      assert.ok(store.upsertWorkspaceBinding({ ...ordinary, target: { ...target, threadId: 43 },
        slot: "B", inactiveSinceMs: 10, updatedAtMs: 1 }));
      assert.ok(store.upsertWorkspaceBinding({ ...neighbor, target: { ...target, threadId: 44 },
        slot: "C", inactiveSinceMs: 10, updatedAtMs: 1 }));
      await store.persist();
      await store.load();
      assert.equal(await store.detachTargetOwner(store.list()[0]!, () => true,
        { eviction: { operationId: "evict" } }), true);
      for (const [id, sessionId] of [["ordinary", "ordinary"], ["eviction", "evicted"]]) {
        const binding = store.getWorkspaceBinding("/repo", "a", sessionId)!;
        assert.ok(store.upsertWorkspaceRetirementIntent({ id, reason: "pressure", profileKey: "profile",
          binding, leaderEpoch: 1, requestedAtMs: 1000 }));
        await store.persist();
        const intent = store.listWorkspaceRetirementIntents()[0]!;
        loseAck = id === "eviction";
        assert.equal(await store.commitWorkspaceRetirement(intent, () => true), true);
        loseAck = false;
      }
      assert.equal(store.claimWorkspaceIdentity("/repo", "auto", undefined, { sessionId: "evicted" }), undefined);

      const cold = open();
      assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, true);
      await cold.load();
      assert.deepEqual(cold.listWorkspaceBindings().map(value => value.sessionId), ["neighbor"]);
      assert.deepEqual(cold.listWorkspaceRetirementIntents(), []);
      const claim = (instanceId: string, sessionId: string, options = {}) =>
        cold.claimWorkspaceIdentity("/repo", instanceId, undefined, { sessionId, ...options });
      assert.equal(claim("auto", "evicted"), undefined);
      assert.equal(claim("restore", "evicted", { existingBindingOnly: true, explicitReconnect: true }), undefined);
      assert.equal(claim("ordinary", "ordinary")?.slot, "A", "Ordinary retirement did not suppress this identity");
      cold.releaseWorkspaceClaim("ordinary");
      assert.equal(claim("neighbor", "neighbor", { existingBindingOnly: true })?.slot, "C");
      cold.releaseWorkspaceClaim("neighbor");
      let creates = 0;
      const provision = createTelegramTopicTargetProvisioner({ topicChatId: 7, store: cold,
        async callApi<T>() { creates += 1; return { message_thread_id: 45 } as T; },
      });
      const request = { workspaceBindingKey: identity.bindingKey, instanceId: "explicit", profileKey: "manual:explicit" };
      await assert.rejects(provision(request), /requires explicit reconnect/);
      assert.ok(claim("explicit", "evicted", { explicitReconnect: true }));
      cold.releaseWorkspaceClaim("explicit");
      await assert.rejects(provision(request), /requires explicit reconnect/);
      const fresh = claim("explicit", "evicted", { explicitReconnect: true })!;
      await assert.rejects(provision({ ...request, instanceId: "auto" }), /requires explicit reconnect/);
      const result = await provision(request);
      assert.equal(creates, 1);
      assert.ok(cold.upsertWorkspaceBinding({ ...fresh, target: result.target, updatedAtMs: 1000 }, "explicit"));
      assert.equal(cold.markWorkspaceBindingActiveByTarget(result.target), false);
      assert.equal(cold.markWorkspaceBindingActiveByTarget(result.target, { explicitReconnect: true }), true);
      assert.equal(claim("auto", "evicted"), undefined, "An uncommitted reconnect does not lift suppression");
      assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, true);
      await assert.rejects(cold.persist(() => false), /publication authority/);
      await cold.persist();
      assert.equal(cold.getWorkspaceReaderRequirements().bindingEviction, true,
        "An unrelated write cannot complete the refused reconnect publication");
      assert.equal(cold.markWorkspaceBindingActiveByTarget(result.target, { explicitReconnect: true }), true);
      await cold.persist();
      const reopened = open();
      assert.equal(reopened.getWorkspaceReaderRequirements().bindingEviction, false);
      await reopened.load();
      assert.deepEqual(reopened.getWorkspaceBinding("/repo", "a", "evicted")?.target, result.target);
    });
  });
}

test("Malformed Workspace eviction evidence is refused without rewriting state", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-binding-eviction-invalid-"));
  const path = join(root, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const identity = createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!;
    const target = { chatId: 7, threadId: 42 };
    const base = { ...identity, target, slot: "A", inactiveSinceMs: 100, updatedAtMs: 1 };
    const invalid = [null, { operationId: "", requestedAtMs: 5 },
      { operationId: " evict", requestedAtMs: 5 },
      { operationId: "x".repeat(513), requestedAtMs: 5 },
      { operationId: "evict", requestedAtMs: -1 },
      { operationId: "evict", requestedAtMs: 5, extra: true }];
    for (const eviction of invalid) {
      assert.equal(store.upsertWorkspaceBinding({ ...base, eviction: eviction as never }), undefined);
      assert.equal(store.upsertWorkspaceBinding({ ...identity, target, slot: "A", updatedAtMs: 1,
        eviction: { operationId: "evict", requestedAtMs: 5 } }), undefined,
        "Eviction requires persisted inactivity evidence");
    }
    assert.deepEqual(store.listWorkspaceBindings(), []);
    assert.ok(store.upsertWorkspaceBinding(base));
    await store.persist();
    const original = JSON.parse(await readFile(path, "utf8"));
    const cases = [...invalid, { operationId: "evict", requestedAtMs: 5 }];
    for (const [index, eviction] of cases.entries()) {
      const corruptPath = join(root, `corrupt-${index}.json`);
      const snapshot = structuredClone(original);
      snapshot.workspaceBindings[0].eviction = eviction;
      if (index === cases.length - 1) delete snapshot.workspaceBindings[0].inactiveSinceMs;
      const bytes = `${JSON.stringify(snapshot)}\n`;
      await writeFile(corruptPath, bytes);
      const cold = createTelegramTopicTargetStore({ path: corruptPath });
      assert.throws(() => cold.getWorkspaceReaderRequirements(),
        /Invalid Workspace eviction evidence/);
      await assert.rejects(cold.load(), /Invalid Workspace eviction evidence/);
      assert.equal(await readFile(corruptPath, "utf8"), bytes);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("An in-flight snapshot load cannot erase a newly admitted cleanup intent", async () => {
  const root = await mkdtemp(join(tmpdir(), "telegram-load-race-"));
  const store = createTelegramTopicTargetStore({ path: join(root, "state.json") });
  try {
    await store.persist();
    const loading = store.load();
    const intent = { id: "cleanup", owner: "leader" as const, instanceId: "owner", runtimeGeneration: "generation", target: { chatId: 77, threadId: 42 }, requestedAtMs: 1 };
    store.upsertPendingCleanup(intent);
    await loading;
    assert.deepEqual(store.listPendingCleanups(), [intent]);
    await store.persist();
    await store.refresh?.();
    assert.deepEqual(store.listPendingCleanups(), [intent]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Thread owner keys isolate named Telegram profiles without changing default keys", () => {
  assert.equal(
    getTelegramThreadOwnerKey({
      kind: "leader",
      cwd: "/repo",
      instanceId: "a",
    }),
    "cwd:/repo",
  );
  assert.equal(
    getTelegramThreadOwnerKey({
      kind: "leader",
      cwd: "/repo",
      instanceId: "a",
      telegramProfile: "omp",
    }),
    "profile:omp:cwd:/repo",
  );
  assert.deepEqual(
    getTelegramThreadOwnerFromProfileKey("profile:omp:manual:worker-a"),
    { kind: "manual-follower", instanceId: "worker-a", telegramProfile: "omp" },
  );
});

test("Thread store restores named-profile owner scope across persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-profile-owner-"));
  const path = join(dir, "state.omp.json");
  try {
    const legacyStore = createTelegramTopicTargetStore({ path });
    legacyStore.upsert({
      profileKey: "cwd:/repo",
      owner: {
        kind: "leader",
        cwd: "/repo",
        instanceId: "leader-a",
      },
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "leader-a",
      threadName: "Atlas",
      slot: "A",
    });
    await legacyStore.persist();

    const restored = createTelegramTopicTargetStore({
      path,
      telegramProfile: "omp",
    });
    await restored.load();
    assert.deepEqual(
      restored.getByProfileKey("profile:omp:cwd:/repo")?.owner,
      {
        kind: "leader",
        cwd: "/repo",
        instanceId: "leader-a",
        telegramProfile: "omp",
      },
    );
    assert.equal(restored.getByProfileKey("cwd:/repo"), undefined);
    assert.deepEqual(
      restored.getIdentityByProfileKey("profile:omp:cwd:/repo"),
      {
        profileKey: "profile:omp:cwd:/repo",
        threadName: "Atlas",
        slot: "A",
        updatedAtMs: 1,
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store persists dormant workspace bindings with exact cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspaces-"));
  const path = join(dir, "state.json");
  const identity = createTelegramWorkspaceBindingIdentity(
    "/home/llb/.pi/agent/extensions",
    1,
  );
  assert.ok(identity);
  try {
    const store = createTelegramTopicTargetStore({ path });
    assert.deepEqual(
      store.upsertWorkspaceBinding({
        ...identity,
        target: { chatId: 7, threadId: 42 },
        threadName: "Ember",
        slot: "B",
        updatedAtMs: 1000,
      }),
      {
        ...identity,
        target: { chatId: 7, threadId: 42 },
        threadName: "Ember",
        slot: "B",
        updatedAtMs: 1000,
      },
    );
    await store.persist();
    const persisted = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(persisted.workspaceBindings, [
      {
        ...identity,
        target: { chatId: 7, threadId: 42 },
        threadName: "Ember",
        slot: "B",
        updatedAtMs: 1000,
      },
    ]);

    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.deepEqual(
      restored.getWorkspaceBinding("/home/llb/.pi/agent/extensions/", "b"),
      persisted.workspaceBindings[0],
    );
    const listed = restored.listWorkspaceBindings();
    listed[0]!.target.threadId = 99;
    assert.equal(
      restored.getWorkspaceBinding(identity.cwd, "b")?.target.threadId,
      42,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store persists distinct same-cwd session bindings without legacy aliasing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-workspaces-"));
  const path = join(dir, "state.json");
  const first = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!;
  const second = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-b")!;
  try {
    const store = createTelegramTopicTargetStore({ path });
    assert.ok(store.upsertWorkspaceBinding({ ...first,
      target: { chatId: 7, threadId: 41 }, slot: "A", updatedAtMs: 1 }));
    assert.equal(store.hasWorkspaceBinding("/repo"), false);
    assert.ok(store.upsertWorkspaceBinding({ ...second,
      target: { chatId: 7, threadId: 42 }, slot: "B", updatedAtMs: 2 }));
    assert.equal(store.hasWorkspaceBinding("/repo", "session-a"), true);
    assert.equal(store.hasWorkspaceBinding("/repo", "session-b"), true);
    assert.equal(store.hasWorkspaceBinding("/repo", "session-c"), false);
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.equal(restored.getWorkspaceBinding("/repo", "a"), undefined);
    assert.equal(
      restored.getWorkspaceBinding("/repo", "a", "session-a")?.target.threadId,
      41,
    );
    assert.equal(
      restored.getWorkspaceBinding("/repo", "a", "session-b")?.target.threadId,
      42,
    );
    const malformed = JSON.parse(await readFile(path, "utf8"));
    malformed.workspaceBindings[0].sessionKey = "f".repeat(64);
    await writeFile(path, JSON.stringify(malformed));
    const rejected = createTelegramTopicTargetStore({ path });
    await rejected.load();
    assert.equal(
      rejected.getWorkspaceBinding("/repo", "a", "session-a"),
      undefined,
    );
    assert.equal(
      rejected.getWorkspaceBinding("/repo", "a", "session-b")?.target.threadId,
      42,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const race of ["sibling", "after-stage", "target", "manual", "generation", "late-manual", "late-target", "late-generation"] as const)
test(`Acknowledged automatic title preserves a competing Workspace publication (${race})`, async () => {
  const { createTelegramThreadDisplayReconciler } = await import("../lib/thread-display.ts");
  let current = true, revokeAtEntry = false;
  await withConsolidatedWorkspaceFixture(async f => {
    assert.ok(f.owner.acquire({ cwd: "/repo" }).ok);
    const store = openConsolidatedTopicStore(f), writer = openConsolidatedTopicStore(f);
    await store.load();
    const identity = createTelegramWorkspaceBindingIdentity("/repo/display-room", 0, "first")!;
    const binding = { ...identity, target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor", updatedAtMs: 1 };
    assert.ok(store.upsertWorkspaceBinding(binding));
    await store.persist();
    await writer.load();
    const sibling = { ...createTelegramWorkspaceBindingIdentity(identity.cwd, 0, "second")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", updatedAtMs: 2 };
    const late = race === "after-stage" || race.startsWith("late-");
    const compete = async () => {
      assert.ok(writer.upsertWorkspaceBinding(sibling));
      if (race.endsWith("target")) assert.ok(writer.upsertWorkspaceBinding({ ...binding, target: { chatId: 7, threadId: 43 } }));
      if (race.endsWith("manual")) assert.ok(writer.upsertWorkspaceBinding({ ...binding, manualThreadName: "Custom" }));
      await writer.persist();
    };
    let calls = 0;
    const display = createTelegramThreadDisplayReconciler({
      store: { ...store, async commitWorkspaceDisplayTitle(expected, title, authority) {
        if (race === "late-generation") revokeAtEntry = true;
        else if (late) await compete();
        return store.commitWorkspaceDisplayTitle(expected, title, authority);
      } },
      getMode: () => "directory-title", getProfileKey: () => "default", getLeaderEpoch: () => 1,
      captureLiveBindingKeys: () => new Set([binding.bindingKey]), captureBindingAuthority: () => () => current,
      async callApi<T>(_method: string, body: Record<string, unknown>) {
        assert.equal(++calls, 1);
        assert.equal(body.name, "Display Room");
        // Telegram accepted the edit. A second publisher commits before the ACK is consumed.
        if (!late) await compete();
        if (race === "generation") current = false;
        return true as T;
      },
    });
    const safe = race === "sibling" || race === "after-stage";
    if (safe) {
      assert.deepEqual(await display.reconcileLive(), { changed: 1 });
      assert.deepEqual(await display.reconcileLive(), { changed: 0 });
    } else await assert.rejects(display.reconcileLive(), /binding changed|authority/);
    assert.equal(calls, 1);
    if (race === "late-generation") {
      assert.equal(current, false, "The original candidate reached State entry");
      assert.ok(store.upsertWorkspaceBinding(sibling));
      await store.persist(); // An unrelated flush cannot publish a refused ACK.
    }
    const canonical = f.storage.read()!.workspaceBindings!;
    assert.deepEqual(canonical.find(row => row.bindingKey === sibling.bindingKey), sibling);
    const first = canonical.find(row => row.bindingKey === binding.bindingKey)!;
    assert.equal(first.target.threadId, race.endsWith("target") ? 43 : 41);
    assert.equal(first.manualThreadName, race.endsWith("manual") ? "Custom" : undefined);
    assert.equal(first.displayTitle, safe ? "Display Room" : undefined);
  }, "leader", (path, run, options) => withTelegramRuntimeStateTransaction(path, () => {
    if (revokeAtEntry) { revokeAtEntry = false; current = false; }
    return run();
  }, options));
});

test("Acknowledged display titles persist separately and cannot cross target replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-title-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const identity = createTelegramWorkspaceBindingIdentity("/repo")!;
    const binding = { ...identity, target: { chatId: 7, threadId: 41 },
      slot: "A", threadName: "Anchor", updatedAtMs: 1 };
    store.upsertWorkspaceBinding(binding);
    assert.equal(store.setWorkspaceDisplayTitle(binding, "repo_a"), true);
    store.upsertWorkspaceBinding(binding);
    await store.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    const retained = reopened.getWorkspaceBinding("/repo")!;
    assert.equal(retained.displayTitle, "repo_a");
    assert.equal(retained.threadName, "Anchor");
    reopened.upsertWorkspaceBinding({ ...retained, target: { chatId: 7, threadId: 42 } });
    assert.equal(reopened.getWorkspaceBinding("/repo")?.displayTitle, undefined);
    assert.equal(reopened.setWorkspaceDisplayTitle(retained, "stale"), false);
    assert.equal(reopened.getWorkspaceBinding("/repo")?.threadName, "Anchor");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace inactivity persists its first proof, survives stale upserts, and clears only on active ownership or replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-inactivity-"));
  const path = join(dir, "state.json");
  let nowMs = 1000;
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
    const identity = createTelegramWorkspaceBindingIdentity("/repo")!;
    const binding = { ...identity, target: { chatId: 7, threadId: 41 },
      slot: "A", threadName: "Anchor", updatedAtMs: 1 };
    store.upsertWorkspaceBinding(binding);
    assert.equal(store.markWorkspaceBindingInactiveByTarget(binding.target), true);
    nowMs = 2000;
    assert.equal(store.markWorkspaceBindingInactiveByTarget(binding.target), false);
    store.upsertWorkspaceBinding(binding);
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, 1000);
    await store.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(reopened.getWorkspaceBinding("/repo")?.inactiveSinceMs, 1000);
    const malformedSnapshot = JSON.parse(await readFile(path, "utf8"));
    malformedSnapshot.workspaceBindings[0].inactiveSinceMs = "legacy-unknown";
    await writeFile(path, JSON.stringify(malformedSnapshot));
    const conservative = createTelegramTopicTargetStore({ path });
    await conservative.load();
    assert.equal(conservative.getWorkspaceBinding("/repo")?.threadName, "Anchor");
    assert.equal(conservative.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
    assert.equal(reopened.markWorkspaceBindingInactiveByTarget(binding.target, -1), false);
    assert.equal(reopened.markWorkspaceBindingActiveByTarget(binding.target), true);
    assert.equal(reopened.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
    assert.equal(reopened.markWorkspaceBindingActiveByTarget(binding.target), false);
    assert.equal(reopened.markWorkspaceBindingInactiveByTarget(binding.target, 3000), true);
    reopened.upsertWorkspaceBinding({ ...reopened.getWorkspaceBinding("/repo")!,
      target: { chatId: 7, threadId: 42 }, updatedAtMs: 4 });
    assert.equal(reopened.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace publication seeds meaningful use only on a fresh explicit assignment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-assignment-use-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const publish = (cwd: string, threadId: number, updatedAtMs: number, assignment?: "fresh-explicit", sessionId = cwd) => {
      const identity = store.claimWorkspaceIdentity(cwd, "instance", undefined, { sessionId });
      assert.ok(identity);
      return commitTelegramWorkspaceProvisionBinding({
        store, instanceId: "instance", profileKey: "manual:instance", assignment,
        binding: { ...identity, target: { chatId: 7, threadId }, updatedAtMs },
      });
    };
    assert.equal(publish("/fresh", 41, 1000, "fresh-explicit").lastMeaningfulUseAtMs, 1000);
    assert.equal(publish("/restore", 42, 1100).lastMeaningfulUseAtMs, undefined);
    assert.equal(publish("/restore", 42, 1200, "fresh-explicit").lastMeaningfulUseAtMs, undefined);
    assert.equal(publish("/restore", 42, 1300, "fresh-explicit", "successor").lastMeaningfulUseAtMs, undefined);
    const duplicate = publish("/fresh", 41, 1400, "fresh-explicit");
    assert.equal(duplicate.lastMeaningfulUseAtMs, 1000);
    assert.ok(store.upsertWorkspaceBinding({ ...duplicate, threadName: "Renamed", updatedAtMs: 1500 }));
    await store.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(reopened.getWorkspaceBinding("/fresh", "a", "/fresh")?.lastMeaningfulUseAtMs, 1000);
    assert.equal(reopened.getWorkspaceBinding("/restore", "a", "successor")?.lastMeaningfulUseAtMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Meaningful binding use stays explicit, fenced, distinct from metadata, and survives detach", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-meaningful-use-"));
  const path = join(dir, "state.json");
  let nowMs = 1000;
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
    const target = { chatId: 7, threadId: 41 };
    const identity = createTelegramWorkspaceBindingIdentity("/repo")!;
    store.upsertWorkspaceBinding({ ...identity, target, slot: "A", threadName: "Anchor", updatedAtMs: 1 });
    assert.equal(store.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, undefined, "legacy binding has no fabricated use history");
    nowMs = 2000;
    assert.equal(store.setWorkspaceDisplayTitle(store.getWorkspaceBinding("/repo")!, "repo_a"), true);
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!, target, slot: "A", updatedAtMs: 2000 });
    assert.equal(store.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, undefined, "metadata refresh writes no meaningful use");

    const fresh = store.getWorkspaceBinding("/repo")!;
    nowMs = 3000;
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(fresh, () => false), false);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse({ ...fresh, target: { chatId: 7, threadId: 99 } }, () => true), false);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse({ ...fresh, lastMeaningfulUseAtMs: -1 }, () => true), false);
    assert.equal(store.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, undefined);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(fresh, () => true), true);
    const used = store.getWorkspaceBinding("/repo")!;
    assert.equal(used.lastMeaningfulUseAtMs, 3000);
    assert.equal(used.updatedAtMs, 3000);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(fresh, () => true), false, "old snapshot cannot update after meaningful use");

    nowMs = 4000;
    assert.equal(store.setWorkspaceDisplayTitle(used, "Title after use"), true);
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!, target, slot: "A", threadName: "Refreshed", updatedAtMs: 4000 });
    const refreshed = store.getWorkspaceBinding("/repo")!;
    assert.equal(refreshed.lastMeaningfulUseAtMs, 3000);
    assert.equal(refreshed.updatedAtMs, 4000);
    assert.equal(refreshed.displayTitle, "Title after use");
    nowMs = 4100;
    store.upsertWorkspaceBinding({ ...refreshed, target: { chatId: 7, threadId: 42 }, updatedAtMs: 4100 });
    const moved = store.getWorkspaceBinding("/repo")!;
    assert.equal(moved.lastMeaningfulUseAtMs, 3000);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(refreshed, () => true), false, "stale target snapshot cannot update the replacement target");
    assert.equal(store.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, 3000);
    store.upsert({ profileKey: "manual:old", instanceId: "old", target: moved.target,
      status: "active", slot: "A", createdAtMs: 1, updatedAtMs: 1 });
    await store.persist();
    const owner = store.list()[0]!;
    nowMs = 5000;
    assert.equal(await store.detachTargetOwner(owner, () => true), true);
    const detached = store.getWorkspaceBinding("/repo")!;
    assert.equal(detached.lastMeaningfulUseAtMs, 3000);
    assert.equal(detached.inactiveSinceMs, 5000);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(detached, () => true), false, "detached binding has no live exact owner update path");

    await store.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(reopened.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, 3000);
    const malformed = JSON.parse(await readFile(path, "utf8"));
    malformed.workspaceBindings[0].lastMeaningfulUseAtMs = "unknown";
    await writeFile(path, JSON.stringify(malformed));
    const conservative = createTelegramTopicTargetStore({ path });
    await conservative.load();
    assert.equal(conservative.getWorkspaceBinding("/repo")?.lastMeaningfulUseAtMs, undefined);
    assert.equal(conservative.getWorkspaceBinding("/repo")?.threadName, "Refreshed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace ACK replay after cold reopen does not rewrite newer meaningful use", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-use-replay-"));
  const path = join(dir, "state.json");
  let nowMs = 3000;
  const open = () => createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
  try {
    const store = open();
    const binding = () => store.getWorkspaceBinding("/repo")!;
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity("/repo")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", updatedAtMs: 1,
    });
    await store.persist();
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(binding(), () => true, 1000), true);
    assert.equal(binding().lastMeaningfulUseAtMs, 1000);
    assert.equal(await store.recordWorkspaceBindingMeaningfulUse(binding(), () => true, 2000), true);

    nowMs = 4000;
    const reopened = open();
    await reopened.load();
    const current = reopened.getWorkspaceBinding("/repo")!;
    assert.equal(current.lastMeaningfulUseAtMs, 2000);
    const { ino, mtimeMs } = await stat(path);
    for (const admittedAtMs of [1000, 2000])
      assert.equal(await reopened.recordWorkspaceBindingMeaningfulUse(current, () => true, admittedAtMs), true);
    for (const admittedAtMs of [4001, -1, 2000.5, NaN, Number.MAX_SAFE_INTEGER + 1])
      assert.equal(await reopened.recordWorkspaceBindingMeaningfulUse(current, () => true, admittedAtMs), false);
    assert.deepEqual(reopened.getWorkspaceBinding("/repo"), current);
    const after = await stat(path);
    assert.deepEqual({ ino: after.ino, mtimeMs: after.mtimeMs }, { ino, mtimeMs });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Only exact confirmed absence starts Workspace inactivity, including binding-only recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-absence-"));
  const path = join(dir, "state.json");
  let nowMs = 1000;
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
    const target = { chatId: 7, threadId: 41 };
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo")!,
      target, slot: "A", updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other")!,
      target: { chatId: 8, threadId: 41 }, slot: "B", updatedAtMs: 1 });
    store.upsert({ profileKey: "cwd:/repo", instanceId: "leader", target,
      status: "active", createdAtMs: 1, updatedAtMs: 1 });
    assert.equal(store.markStaleByTarget(target, "unknown"), true);
    assert.equal(store.markStaleByTarget(target, "closed"), false);
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, undefined);
    assert.equal(store.markStaleByTarget(target, "deleted"), true);
    assert.equal(store.getWorkspaceBinding("/repo")?.inactiveSinceMs, 1000);
    assert.equal(store.getWorkspaceBinding("/other")?.inactiveSinceMs, undefined);
    nowMs = 2000;
    assert.equal(store.markStaleByTarget(target, "deleted"), false);
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.equal(restored.getWorkspaceBinding("/repo")?.inactiveSinceMs, 1000);
    assert.equal(restored.getWorkspaceBinding("/other")?.inactiveSinceMs, undefined);
    assert.equal(restored.listWorkspaceBindings().length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Inactive Workspace cleanup commit removes only one exact unprotected binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-cleanup-commit-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const binding = { ...createTelegramWorkspaceBindingIdentity("/cleanup")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor",
      inactiveSinceMs: 10, updatedAtMs: 20 };
    store.upsertWorkspaceBinding(binding);
    await store.persist();
    const cleanupSnapshot = { cwd: binding.cwd, workspaceKey: binding.workspaceKey,
      instanceSlot: binding.instanceSlot, slot: binding.slot, bindingKey: binding.bindingKey,
      target: binding.target, inactiveSinceMs: binding.inactiveSinceMs,
      bindingUpdatedAtMs: binding.updatedAtMs };
    assert.equal(await store.commitInactiveWorkspaceCleanup({ ...cleanupSnapshot,
      bindingUpdatedAtMs: 21 }, () => true), false);
    assert.equal(await store.commitInactiveWorkspaceCleanup(cleanupSnapshot, () => true), true);
    assert.equal(await store.commitInactiveWorkspaceCleanup(cleanupSnapshot, () => true), true);
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(reopened.getWorkspaceBinding("/cleanup"), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Slotless cleanup commits require explicit absence, exact identity and current authority", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-slotless-commit-"));
  try {
    const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
    const binding = { ...createTelegramWorkspaceBindingIdentity("/cleanup")!,
      target: { chatId: 7, threadId: 41 }, threadName: "Anchor", inactiveSinceMs: 10, updatedAtMs: 20 };
    store.upsertWorkspaceBinding(binding);
    await store.persist();
    const snapshot = { ...binding, slot: null, bindingUpdatedAtMs: binding.updatedAtMs };
    assert.equal(await store.commitInactiveWorkspaceCleanup({ ...snapshot, slot: undefined } as never, () => true), false);
    assert.equal(await store.commitInactiveWorkspaceCleanup(snapshot, () => false), false);
    assert.equal(await store.commitInactiveWorkspaceCleanup({ ...snapshot, target: { chatId: 7, threadId: 42 } }, () => true), false);
    store.upsertWorkspaceBinding({ ...binding, slot: "B" });
    assert.equal(await store.commitInactiveWorkspaceCleanup(snapshot, () => true), false, "a reacquired letter invalidates the slotless review");
    store.upsertWorkspaceBinding(binding);
    assert.equal(await store.commitInactiveWorkspaceCleanup(snapshot, () => true), true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Inactive Workspace cleanup cannot cross same-cwd session identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-cleanup-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const first = { ...createTelegramWorkspaceBindingIdentity("/cleanup", 0, "session-a")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", inactiveSinceMs: 10, updatedAtMs: 20 };
    const second = { ...createTelegramWorkspaceBindingIdentity("/cleanup", 0, "session-b")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", inactiveSinceMs: 11, updatedAtMs: 21 };
    store.upsertWorkspaceBinding(first);
    store.upsertWorkspaceBinding(second);
    await store.persist();
    const snapshot = { cwd: first.cwd, workspaceKey: first.workspaceKey,
      sessionId: first.sessionId, sessionKey: first.sessionKey,
      instanceSlot: first.instanceSlot, slot: first.slot, bindingKey: first.bindingKey,
      target: first.target, inactiveSinceMs: first.inactiveSinceMs,
      bindingUpdatedAtMs: first.updatedAtMs };
    assert.equal(await store.commitInactiveWorkspaceCleanup({ ...snapshot,
      sessionId: "session-b" }, () => true), false);
    assert.equal(await store.commitInactiveWorkspaceCleanup(snapshot, () => true), true);
    assert.equal(store.getWorkspaceBinding("/cleanup", "a", "session-a"), undefined);
    assert.equal(store.getWorkspaceBinding("/cleanup", "a", "session-b")?.target.threadId, 42);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Inactive Workspace cleanup recovers binding publication before and after rename", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-cleanup-prefix-"));
  try {
    const makeBinding = () => ({ ...createTelegramWorkspaceBindingIdentity("/cleanup-prefix")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor",
      inactiveSinceMs: 10, updatedAtMs: 20 });
    const snapshot = (binding: ReturnType<typeof makeBinding>) => ({ cwd: binding.cwd,
      workspaceKey: binding.workspaceKey, instanceSlot: binding.instanceSlot, slot: binding.slot,
      bindingKey: binding.bindingKey, target: binding.target, inactiveSinceMs: binding.inactiveSinceMs,
      bindingUpdatedAtMs: binding.updatedAtMs });

    let boundary: "normal" | "before" | "after" = "normal";
    const path = join(dir, "before.json");
    const store = createTelegramTopicTargetStore({ path, commitPersist(commit) {
      if (boundary === "before") return false;
      commit();
      if (boundary === "after") throw new Error("lost binding commit acknowledgement");
      return true;
    } });
    const binding = makeBinding();
    store.upsertWorkspaceBinding(binding);
    await store.persist();
    boundary = "before";
    await assert.rejects(store.commitInactiveWorkspaceCleanup(snapshot(binding), () => true));
    assert.ok(store.getWorkspaceBinding("/cleanup-prefix"));
    boundary = "normal";
    assert.equal(await store.commitInactiveWorkspaceCleanup(snapshot(binding), () => true), true);

    const afterPath = join(dir, "after.json");
    boundary = "normal";
    const after = createTelegramTopicTargetStore({ path: afterPath, commitPersist(commit) {
      commit();
      if (boundary === "after") throw new Error("lost binding commit acknowledgement");
      return true;
    } });
    const afterBinding = makeBinding();
    after.upsertWorkspaceBinding(afterBinding);
    await after.persist();
    boundary = "after";
    assert.equal(await after.commitInactiveWorkspaceCleanup(snapshot(afterBinding), () => true), true);
    assert.equal(after.getWorkspaceBinding("/cleanup-prefix"), undefined);
    const reopened = createTelegramTopicTargetStore({ path: afterPath });
    await reopened.load();
    assert.equal(reopened.getWorkspaceBinding("/cleanup-prefix"), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Workspace journal keys accumulate while legacy completeness cannot be invented by registration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-journal-keys-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const current = { ...createTelegramWorkspaceBindingIdentity("/current")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor",
      journalBindingKeys: [] as string[], journalBindingsComplete: true as const, updatedAtMs: 1 };
    store.upsertWorkspaceBinding(current);
    store.upsertWorkspaceBinding({ ...current, journalBindingKeys: ["manual:first"], updatedAtMs: 2 });
    store.upsertWorkspaceBinding({ ...current, journalBindingKeys: ["manual:second", "manual:first"],
      journalBindingsComplete: undefined, updatedAtMs: 3 });
    const legacy = { ...createTelegramWorkspaceBindingIdentity("/legacy")!,
      target: { chatId: 7, threadId: 42 }, slot: "B", threadName: "Briar", updatedAtMs: 1 };
    store.upsertWorkspaceBinding(legacy);
    store.upsertWorkspaceBinding({ ...legacy, journalBindingKeys: ["manual:current"],
      journalBindingsComplete: true, updatedAtMs: 2 });
    for (const complete of [undefined, true] as const) {
      const cwd = complete ? "/known-rekey" : "/unknown-rekey";
      const target = { chatId: 7, threadId: complete ? 43 : 44 }, slot = complete ? "C" : "D";
      store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd, 0, "before")!, target, slot,
        journalBindingKeys: ["manual:retained"], journalBindingsComplete: complete, updatedAtMs: 1,
        journalSources: [{ sessionId: "before", recipientBindingKey: "manual:retained" }] });
      assert.ok(store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd, 0, "after")!, target, slot,
        journalBindingKeys: ["manual:retained", "manual:new"], journalBindingsComplete: true, updatedAtMs: 2,
        journalSources: [{ sessionId: "after", recipientBindingKey: "manual:new" }] }));
    }
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.deepEqual(restored.getWorkspaceBinding("/current")?.journalBindingKeys,
      ["manual:first", "manual:second"]);
    assert.equal(restored.getWorkspaceBinding("/current")?.journalBindingsComplete, true);
    assert.deepEqual(restored.getWorkspaceBinding("/legacy")?.journalBindingKeys,
      ["manual:current"]);
    assert.equal(restored.getWorkspaceBinding("/legacy")?.journalBindingsComplete, undefined);
    for (const complete of [undefined, true] as const) {
      const cwd = complete ? "/known-rekey" : "/unknown-rekey";
      const binding = restored.getWorkspaceBinding(cwd, "a", "after")!; assert.ok(binding);
      assert.equal(restored.getWorkspaceBinding(cwd, "a", "before"), undefined);
      assert.deepEqual(binding.journalBindingKeys, ["manual:retained", "manual:new"]);
      assert.deepEqual(binding.journalSources, [{ sessionId: "before", recipientBindingKey: "manual:retained" },
        { sessionId: "after", recipientBindingKey: "manual:new" }]);
      assert.equal(binding.journalBindingsComplete, complete, "Rekey cannot turn unknown retained coverage into a completeness proof");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace session journal evidence accumulates exact tuples and survives detached reads and cold load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-journal-sources-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-b")!,
      target: { chatId: 7, threadId: 42 }, slot: "A", updatedAtMs: 1 };
    const oldSource = { sessionId: "session-a", recipientBindingKey: "manual:same-process" };
    const newSource = { sessionId: "session-b", recipientBindingKey: "manual:same-process" };
    store.upsertWorkspaceBinding({ ...binding, journalSources: [oldSource] });
    store.upsertWorkspaceBinding({ ...binding, journalSources: [newSource, oldSource] });
    const detached = store.listWorkspaceBindings()[0]!;
    assert.deepEqual(detached.journalSources, [oldSource, newSource]);
    detached.journalSources![0]!.sessionId = "caller-forgery";
    const current = store.listWorkspaceBindings()[0]!;
    assert.deepEqual(current.journalSources, [oldSource, newSource]);
    assert.ok(store.commitWorkspaceJournalEvidence(current, [], false));
    await store.persist();
    const cold = createTelegramTopicTargetStore({ path });
    await cold.load();
    assert.deepEqual(cold.listWorkspaceBindings()[0]?.journalSources, [oldSource, newSource],
      "Legacy-key pruning cannot erase exact session addresses");
    const successor = cold.upsertWorkspaceBinding({ ...binding,
      ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session-c")!,
      journalSources: [{ sessionId: "session-c", recipientBindingKey: "manual:same-process" }] });
    assert.deepEqual(successor?.journalSources, [oldSource, newSource,
      { sessionId: "session-c", recipientBindingKey: "manual:same-process" }],
      "Replacing the same target's binding also retains every predecessor address");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Malformed or over-capacity session journal evidence cannot erase a retained Workspace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-journal-invalid-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const binding = { ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!,
      target: { chatId: 7, threadId: 42 }, slot: "A", updatedAtMs: 1 };
    const sources = Array.from({ length: 256 }, (_, index) => ({ sessionId: `session-${index}`, recipientBindingKey: "manual:recipient" }));
    const retained = store.upsertWorkspaceBinding({ ...binding, journalSources: sources })!;
    assert.ok(retained);
    assert.equal(store.upsertWorkspaceBinding({ ...binding, journalSources: [{ sessionId: "extra", recipientBindingKey: "manual:recipient" }] }), undefined);
    assert.deepEqual(store.listWorkspaceBindings()[0], retained);
    await store.persist();
    const original = await readFile(path, "utf8");
    for (const evidence of [null, [{ sessionId: "", recipientBindingKey: "manual:recipient" }],
      [{ sessionId: " session", recipientBindingKey: "manual:recipient" }],
      [{ sessionId: "session", recipientBindingKey: "" }],
      [{ sessionId: "session", recipientBindingKey: "manual:recipient", path: "forged" }], [...sources, sources[0]]]) {
      assert.equal(store.upsertWorkspaceBinding({ ...binding, journalSources: evidence as never }), undefined);
      assert.deepEqual(store.listWorkspaceBindings()[0], retained);
      const corrupt = JSON.parse(original);
      corrupt.workspaceBindings[0].journalSources = evidence;
      await writeFile(path, JSON.stringify(corrupt));
      const cold = createTelegramTopicTargetStore({ path });
      await assert.rejects(cold.load(), /Invalid Workspace session journal evidence/);
      assert.equal(JSON.parse(await readFile(path, "utf8")).workspaceBindings.length, 1,
        "Cold refusal does not rewrite malformed evidence into an empty Workspace");
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Workspace occupancy snapshot fails closed across local operations and external work authority", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json", getNowMs: () => 1000 });
  for (const [cwd, slot, threadId, inactiveSinceMs] of [
    ["/eligible", "A", 41, 100], ["/live", "B", 42, 100],
    ["/claimed", "C", 43, 100], ["/provisioning", "D", 44, 100],
    ["/cleanup", "E", 45, 100], ["/unproven", "F", 46, undefined],
    ["/unknown-work", "G", 47, 100], ["/accepted-work", "H", 48, 100],
    ["/reserved", "I", 49, 100], ["/future-proof", "J", 50, 1100],
    ["/external-live", "K", 51, 100],
  ] as const) {
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(cwd)!,
      target: { chatId: 7, threadId }, slot, threadName: "Anchor",
      ...(inactiveSinceMs !== undefined ? { inactiveSinceMs } : {}), updatedAtMs: 1 });
  }
  store.upsert({ profileKey: "manual:live", instanceId: "live",
    owner: { kind: "manual-follower", instanceId: "live" },
    target: { chatId: 7, threadId: 42 }, slot: "B", status: "active",
    createdAtMs: 1, updatedAtMs: 1 });
  assert.equal(store.claimWorkspaceIdentity("/claimed", "claim")?.slot, "C");
  store.upsertPendingProvision({ id: "provision", owner: "manual-follower",
    instanceId: "provision", slot: "D", target: { chatId: 7, threadId: 44 },
    startedAtMs: 1, expiresAtMs: 2000 });
  store.upsertPendingCleanup({ id: "cleanup", owner: "manual-follower",
    instanceId: "cleanup", runtimeGeneration: "cleanup:1",
    target: { chatId: 7, threadId: 45 }, requestedAtMs: 1 });
  store.reserveThread({ target: { chatId: 7, threadId: 49 }, slot: "I",
    reason: "leader-reload", createdAtMs: 1, updatedAtMs: 1, expiresAtMs: 2000 });
  const snapshot = store.captureWorkspaceSlotOccupancy((binding) => ({
    liveOwner: binding.cwd === "/external-live" ? "protected" : "clear",
    acceptedWork: binding.cwd === "/accepted-work" ? "protected" : "clear",
    deliveryAuthority: binding.cwd === "/unknown-work" ? "unknown" : "clear",
  }));
  assert.deepEqual(Object.fromEntries(snapshot.bindings.map((entry) => [entry.slot, entry.protection])), {
    a: "eligible", b: "protected", c: "protected", d: "protected", e: "protected",
    f: "unknown", g: "unknown", h: "protected", i: "protected", j: "unknown",
    k: "protected",
  });
  assert.equal(snapshot.bindings.find((entry) => entry.slot === "a")?.inactiveSinceMs, 100);
  assert.deepEqual(new Set(snapshot.reservedSlots), new Set(["b", "c", "d", "i"]));
});

test("Workspace claims report only proven global slot exhaustion as capacity failure", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  for (const [index, slot] of Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
    store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity(`/repo/${index}`)!,
      target: { chatId: 7, threadId: 100 + index }, slot,
      inactiveSinceMs: index + 1, updatedAtMs: index + 1,
    });
  }
  let capacityFailures = 0;
  assert.equal(store.claimWorkspaceIdentity("/fresh", "fresh", undefined, {
    onCapacityUnavailable() { capacityFailures++; },
  }), undefined);
  assert.equal(capacityFailures, 1);
  assert.equal(store.claimWorkspaceIdentity("/repo/0", "existing", undefined, {
    onCapacityUnavailable() { capacityFailures++; },
  })?.slot, "A");
  assert.equal(capacityFailures, 1);
  assert.equal(store.claimWorkspaceIdentity("/other", "existing", undefined, {
    onCapacityUnavailable() { capacityFailures++; },
  }), undefined);
  assert.equal(capacityFailures, 1);
});

test("Workspace retirement intents persist an exact binding and protect it until exact removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-retirement-intent-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const binding = { ...createTelegramWorkspaceBindingIdentity(
      "/repo", 0, "session-a",
    )!, target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor",
      inactiveSinceMs: 100, updatedAtMs: 200 };
    store.upsertWorkspaceBinding(binding);
    const intent = { id: "retire:repo:a:100", reason: "pressure" as const,
      profileKey: "default", binding, leaderEpoch: "leader:1", requestedAtMs: 300 };
    assert.equal(store.upsertWorkspaceRetirementIntent(intent), true);
    assert.equal(store.upsertWorkspaceRetirementIntent(structuredClone(intent)), true);
    assert.equal(store.upsertWorkspaceRetirementIntent({ ...intent, id: "retire:other" }), false);
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.deepEqual(restored.listWorkspaceRetirementIntents(), [intent]);
    assert.equal(restored.claimWorkspaceIdentity("/repo", "returning", undefined,
      { sessionId: "session-a" }), undefined);
    assert.equal(restored.setWorkspaceDisplayTitle(binding, "Changed"), false);
    assert.equal(restored.markWorkspaceBindingActiveByTarget(binding.target), false);
    assert.equal(restored.getWorkspaceBinding("/repo", "a", "session-a")?.inactiveSinceMs, 100);
    const clearExternal = () => ({ liveOwner: "clear" as const,
      acceptedWork: "clear" as const, deliveryAuthority: "clear" as const });
    assert.equal(restored.captureWorkspaceSlotOccupancy(clearExternal).bindings[0]?.protection, "protected");
    assert.equal(restored.captureWorkspaceSlotOccupancy(clearExternal,
      { expectedRetirement: intent }).bindings[0]?.protection, "eligible");
    assert.equal(restored.captureWorkspaceSlotOccupancy(clearExternal,
      { expectedRetirement: { ...intent, leaderEpoch: "stale" } }).bindings[0]?.protection, "protected");
    const listed = restored.listWorkspaceRetirementIntents()[0]!;
    listed.binding.target.threadId = 99;
    assert.equal(restored.listWorkspaceRetirementIntents()[0]?.binding.target.threadId, 41);
    const current = restored.getWorkspaceBinding("/repo", "a", "session-a")!;
    const changed = { ...current, threadName: "Navigator", updatedAtMs: 400 };
    assert.equal(restored.upsertWorkspaceBinding(changed), undefined);
    assert.equal(restored.getWorkspaceBinding("/repo", "a", "session-a")?.threadName, "Anchor");
    const replacement = { ...intent, binding: changed, requestedAtMs: 500 };
    assert.equal(restored.upsertWorkspaceRetirementIntent(replacement), false);
    assert.equal(restored.removeWorkspaceRetirementIntent(replacement), false);
    assert.equal(restored.removeWorkspaceRetirementIntent(intent), true);
    const committed = restored.upsertWorkspaceBinding(changed)!;
    assert.equal(committed.threadName, "Navigator");
    assert.equal(restored.upsertWorkspaceRetirementIntent({
      ...replacement, binding: committed,
    }), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace suffix evidence is retained on its binding but no longer generated or spread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-display-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const first = createTelegramWorkspaceBindingIdentity("/repo");
    const second = createTelegramWorkspaceBindingIdentity("/repo", 1);
    assert.ok(first);
    assert.ok(second);
    const firstBinding = { ...first, target: { chatId: 7, threadId: 41 },
      slot: "A", threadName: "Anchor", updatedAtMs: 1 };
    const secondBinding = { ...second, target: { chatId: 7, threadId: 42 },
      slot: "C", threadName: "Cedar", updatedAtMs: 2 };
    assert.ok(store.upsertWorkspaceBinding(firstBinding));
    assert.ok(store.upsertWorkspaceBinding(secondBinding));
    await store.persist();
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    assert.ok(snapshot.workspaceBindings.every((binding: object) => !("showSlotSuffix" in binding)));
    const historical = snapshot.workspaceBindings.find((binding: { bindingKey: string }) => binding.bindingKey === first.bindingKey);
    Object.assign(historical, { showSlotSuffix: true, manualThreadName: "Navigator", displayTitle: "Navigator" });
    const retainedBytes = JSON.stringify(snapshot);
    await writeFile(path, retainedBytes);

    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(await readFile(path, "utf8"), retainedBytes);
    assert.equal(reopened.getWorkspaceBinding("/repo", second.instanceSlot)?.showSlotSuffix, undefined);
    assert.ok(reopened.upsertWorkspaceBinding(firstBinding));
    assert.ok(reopened.upsertWorkspaceBinding(secondBinding));
    await reopened.persist();
    const cold = createTelegramTopicTargetStore({ path });
    await cold.load();
    assert.deepEqual(cold.getWorkspaceBinding("/repo", first.instanceSlot), {
      ...firstBinding, showSlotSuffix: true, manualThreadName: "Navigator", displayTitle: "Navigator",
    });
    assert.deepEqual(cold.getWorkspaceBinding("/repo", second.instanceSlot), secondBinding);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store rejects readable-key collisions across exact cwd values", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const first = createTelegramWorkspaceBindingIdentity("/repo/a-b");
  const colliding = createTelegramWorkspaceBindingIdentity("/repo/a/b");
  assert.ok(first);
  assert.ok(colliding);
  assert.equal(first.workspaceKey, colliding.workspaceKey);
  assert.ok(
    store.upsertWorkspaceBinding({
      ...first,
      target: { chatId: 7, threadId: 42 },
      updatedAtMs: 1,
    }),
  );
  assert.equal(
    store.upsertWorkspaceBinding({
      ...colliding,
      target: { chatId: 7, threadId: 43 },
      updatedAtMs: 2,
    }),
    undefined,
  );
});

test("Workspace claims allocate deterministic concurrent slots and release them", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const cwd = "/home/llb/.pi/agent/extensions";
  assert.equal(store.claimWorkspaceIdentity(cwd, "instance-a")?.bindingKey,
    "--home-llb-.pi-agent-extensions--");
  assert.equal(store.claimWorkspaceIdentity(cwd, "instance-a")?.instanceSlot,
    "a");
  assert.equal(store.claimWorkspaceIdentity(cwd, "instance-b")?.bindingKey,
    "--home-llb-.pi-agent-extensions--b");
  assert.equal(store.releaseWorkspaceClaim("instance-a"), true);
  assert.equal(store.releaseWorkspaceClaim("instance-a"), false);
  assert.equal(store.claimWorkspaceIdentity(cwd, "instance-c")?.instanceSlot,
    "a");
  assert.equal(
    store.claimWorkspaceIdentity("/another/workspace", "instance-c"),
    undefined,
  );
});

test("Workspace claims transfer an exact previous runtime claim during reload", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const previous = store.claimWorkspaceIdentity("/repo", "instance-old");
  assert.ok(previous);
  assert.deepEqual(
    store.claimWorkspaceIdentity("/repo", "instance-new", "instance-old"),
    previous,
  );
  assert.equal(
    store.upsertWorkspaceBinding({
      ...previous,
      target: { chatId: 7, threadId: 41 },
      updatedAtMs: 1,
    }, "instance-old"),
    undefined,
  );
  assert.ok(store.upsertWorkspaceBinding({
    ...previous,
    target: { chatId: 7, threadId: 41 },
    updatedAtMs: 1,
  }, "instance-new"));
});

test("Workspace claims keep same-cwd sessions stable and independently slotted", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const first = store.claimWorkspaceIdentity("/repo", "instance-a", undefined,
    { sessionId: "session-a" });
  const repeated = store.claimWorkspaceIdentity("/repo", "instance-a", undefined,
    { sessionId: " session-a " });
  const second = store.claimWorkspaceIdentity("/repo", "instance-b", undefined,
    { sessionId: "session-b" });
  assert.ok(first);
  assert.deepEqual(repeated, first);
  assert.ok(second);
  assert.equal(first.instanceSlot, "a");
  assert.equal(second.instanceSlot, "a");
  assert.equal(first.slot, "A");
  assert.equal(second.slot, "B");
  assert.notEqual(first.bindingKey, second.bindingKey);
  assert.equal(store.claimWorkspaceIdentity("/repo", "instance-a", undefined,
    { sessionId: "session-b" }), undefined);
  assert.equal(store.claimWorkspaceIdentity("/repo", "invalid", undefined,
    { sessionId: "" }), undefined);
  assert.ok(store.upsertWorkspaceBinding({ ...first,
    target: { chatId: 7, threadId: 41 }, updatedAtMs: 1 }, "instance-a"));
  assert.ok(store.upsertWorkspaceBinding({ ...second,
    target: { chatId: 7, threadId: 42 }, updatedAtMs: 2 }, "instance-b"));
  assert.equal(store.getWorkspaceBinding("/repo", "a", "session-a")?.slot, "A");
  assert.equal(store.getWorkspaceBinding("/repo", "a", "session-b")?.slot, "B");
  assert.equal(store.getWorkspaceBinding("/repo"), undefined);
});

test("Session replacement intent persists exactly once and clears only by exact CAS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-replacement-"));
  const path = join(dir, "state.json");
  const intent = {
    continuity: "workspace-thread" as const,
    cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default", sourceSessionId: "session-old",
    sourceUpdateId: 41, target: { chatId: 7, threadId: 42 }, messageId: 99,
    slot: "A", threadName: "Anchor", createdAtMs: 1000, expiresAtMs: 31_000,
  };
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    assert.equal(await store.commitSessionReplacementIntent(intent, () => true), true);
    assert.equal(await store.commitSessionReplacementIntent(
      { ...intent, sourceUpdateId: 42 }, () => true,
    ), false);
    const reopened = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
    await reopened.load();
    assert.deepEqual(reopened.getSessionReplacementIntent(), intent);
    assert.equal(await reopened.removeSessionReplacementIntent(
      { ...intent, messageId: 100 }, () => true,
    ), false);
    assert.equal(await reopened.removeSessionReplacementIntent(intent, () => true), true);
    const cleared = createTelegramTopicTargetStore({ path });
    await cleared.load();
    assert.equal(cleared.getSessionReplacementIntent(), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Classic session replacement intent persists without mutating Workspace bindings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-classic-session-replacement-"));
  const path = join(dir, "state.json");
  const intent = { continuity: "classic-chat" as const, cwd: normalizeTelegramWorkspacePath("/repo")!,
    profileName: "default", sourceSessionId: "session-old", sourceUpdateId: 41,
    target: { chatId: 7 }, messageId: 99, createdAtMs: 1000, expiresAtMs: 31_000 };
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    assert.equal(await store.commitSessionReplacementIntent(intent, () => true), true);
    const reopened = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
    await reopened.load();
    assert.deepEqual(reopened.getSessionReplacementIntent(), intent);
    assert.equal(reopened.claimWorkspaceIdentity("/repo", "new", undefined,
      { sessionId: "session-new", existingBindingOnly: true }), undefined);
    assert.deepEqual(reopened.listWorkspaceBindings(), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Session replacement intent re-keys the exact Workspace binding for a successor process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-rekey-"));
  const path = join(dir, "state.json");
  try {
    const seed = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    const oldIdentity = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-old")!;
    const target = { chatId: 7, threadId: 42 };
    seed.upsertWorkspaceBinding({ ...oldIdentity, target, slot: "C", threadName: "Cedar",
      journalSources: [{ sessionId: "session-old", recipientBindingKey: "manual:same-process" }], updatedAtMs: 1 });
    seed.upsert({ profileKey: "profile:default:cwd:/repo", owner: { kind: "leader", cwd: "/repo", instanceId: "old", telegramProfile: "default" }, instanceId: "old", target, status: "active", createdAtMs: 1, updatedAtMs: 1, slot: "C", threadName: "Cedar" });
    await seed.persist();
    const intent = { continuity: "workspace-thread" as const, cwd: normalizeTelegramWorkspacePath("/repo")!, profileName: "default", sourceSessionId: "session-old", sourceUpdateId: 41, target, messageId: 99, slot: "C", threadName: "Cedar", createdAtMs: 1000, expiresAtMs: 31_000 };
    assert.equal(await seed.commitSessionReplacementIntent(intent, () => true), true);

    const successor = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
    await successor.load();
    const claimed = successor.claimWorkspaceIdentity("/repo", "new", undefined, { sessionId: "session-new", existingBindingOnly: true });
    assert.equal(claimed?.slot, "C");
    assert.equal(successor.getWorkspaceBinding("/repo", "a", "session-old"), undefined);
    assert.deepEqual(successor.getWorkspaceBinding("/repo", "a", "session-new")?.target, target);
    await successor.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.deepEqual(reopened.getWorkspaceBinding("/repo", "a", "session-new")?.target, target);
    assert.deepEqual(reopened.getWorkspaceBinding("/repo", "a", "session-new")?.journalSources,
      [{ sessionId: "session-old", recipientBindingKey: "manual:same-process" }],
      "Re-key retains the old folder's exact custody address, not the new binding's session ID");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Follower-published replacement intent re-keys only for its exact source instance lineage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-follower-session-rekey-"));
  const path = join(dir, "state.json");
  try {
    const seed = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    const oldIdentity = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-old")!;
    const target = { chatId: 7, threadId: 42 };
    seed.upsertWorkspaceBinding({ ...oldIdentity, target, slot: "C", threadName: "Cedar", updatedAtMs: 1 });
    await seed.persist();
    const intent = { continuity: "workspace-thread" as const, cwd: normalizeTelegramWorkspacePath("/repo")!,
      profileName: "default", sourceSessionId: "session-old", sourceUpdateId: 41,
      target, messageId: 99, slot: "C", threadName: "Cedar", createdAtMs: 1000,
      expiresAtMs: 31_000, sourceInstanceId: "follower-old" };
    assert.equal(await seed.commitSessionReplacementIntent(
      { ...intent, sourceInstanceId: "" }, () => true), false);
    assert.equal(await seed.commitSessionReplacementIntent(intent, () => true), true);

    const successor = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
    await successor.load();
    assert.deepEqual(successor.getSessionReplacementIntent(), intent);
    assert.equal(successor.claimWorkspaceIdentity("/repo", "intruder", undefined,
      { sessionId: "session-intruder", existingBindingOnly: true }), undefined);
    assert.equal(successor.claimWorkspaceIdentity("/repo", "intruder", "other-old",
      { sessionId: "session-intruder", existingBindingOnly: true }), undefined);
    assert.deepEqual(successor.getWorkspaceBinding("/repo", "a", "session-old")?.target, target);
    const claimed = successor.claimWorkspaceIdentity("/repo", "follower-new", "follower-old",
      { sessionId: "session-new", existingBindingOnly: true });
    assert.equal(claimed?.slot, "C");
    assert.equal(successor.getWorkspaceBinding("/repo", "a", "session-old"), undefined);
    assert.deepEqual(successor.getWorkspaceBinding("/repo", "a", "session-new")?.target, target);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Workspace binding moves an existing Thread and slot to a replacement session", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const previous = store.claimWorkspaceIdentity("/repo", "instance-old", undefined, {
    sessionId: "session-old",
  });
  assert.ok(previous);
  const target = { chatId: 7, threadId: 41 };
  assert.ok(store.upsertWorkspaceBinding({
    ...previous,
    target,
    threadName: "Pulse",
    updatedAtMs: 1,
  }, "instance-old"));
  store.releaseWorkspaceClaim("instance-old");

  const replacement = store.claimWorkspaceIdentity(
    "/repo",
    "instance-new",
    undefined,
    { sessionId: "session-new" },
  );
  assert.ok(replacement);
  assert.ok(store.upsertWorkspaceBinding({
    ...replacement,
    target,
    slot: previous.slot,
    updatedAtMs: 2,
  }, "instance-new"));
  assert.equal(store.getWorkspaceBinding("/repo", previous.instanceSlot, "session-old"), undefined);
  const rebound = store.getWorkspaceBinding(
    "/repo",
    replacement.instanceSlot,
    "session-new",
  );
  assert.equal(rebound?.slot, previous.slot);
  assert.equal(rebound?.threadName, "Pulse");
});

test("Workspace claims reserve global letters across directories and fence slot commits", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const first = store.claimWorkspaceIdentity("/one", "first");
  const second = store.claimWorkspaceIdentity("/two", "second");
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.instanceSlot, "a");
  assert.equal(second.instanceSlot, "a");
  assert.deepEqual([first.slot, second.slot], ["A", "B"]);
  assert.equal(store.upsertWorkspaceBinding({
    ...second, slot: "A", target: { chatId: 7, threadId: 42 }, updatedAtMs: 1,
  }, "second"), undefined);
  assert.ok(store.upsertWorkspaceBinding({
    ...second, target: { chatId: 7, threadId: 42 }, updatedAtMs: 1,
  }, "second"));
  assert.equal(store.releaseWorkspaceClaim("first"), true);
  assert.equal(store.claimWorkspaceIdentity("/three", "third")?.slot, "A");
  assert.equal(store.claimWorkspaceIdentity("/four", "fourth")?.slot, "C");
  assert.equal(store.claimWorkspaceIdentity("/two", "reopened")?.slot, "B");
});

test("Global Workspace slots survive reload without rekeying legacy directory identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-global-workspace-slots-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    for (const [cwd, slot, threadId] of [["/one", "A", 41], ["/two", "C", 42]] as const) {
      const identity = createTelegramWorkspaceBindingIdentity(cwd);
      assert.ok(identity);
      store.upsertWorkspaceBinding({
        ...identity, slot, target: { chatId: 7, threadId }, updatedAtMs: 1,
      });
    }
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    const before = restored.listWorkspaceBindings();
    assert.equal(restored.claimWorkspaceIdentity("/fresh", "fresh")?.slot, "B");
    assert.equal(restored.claimWorkspaceIdentity("/two", "returning")?.slot, "C");
    assert.deepEqual(restored.listWorkspaceBindings(), before);
    assert.equal(restored.getWorkspaceBinding("/two")?.bindingKey,
      createTelegramWorkspaceBindingIdentity("/two")?.bindingKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Legacy missing global slots migrate only through an exact claim commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-legacy-missing-slot-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    const occupied = createTelegramWorkspaceBindingIdentity("/occupied")!;
    const missing = createTelegramWorkspaceBindingIdentity("/missing")!;
    store.upsertWorkspaceBinding({ ...occupied, target: { chatId: 7, threadId: 41 },
      slot: "A", threadName: "Anchor", updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...missing, target: { chatId: 7, threadId: 42 },
      threadName: "Briar", updatedAtMs: 1 });
    await store.persist();
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    const firstClaim = restored.claimWorkspaceIdentity("/missing/", "first", undefined,
      { existingBindingOnly: true });
    assert.equal(firstClaim?.slot, "B");
    assert.equal(firstClaim?.bindingKey, missing.bindingKey);
    assert.equal(restored.getWorkspaceBinding("/missing")?.slot, undefined);
    assert.equal(restored.releaseWorkspaceClaim("first"), true);
    const retry = restored.claimWorkspaceIdentity("/missing", "retry", undefined,
      { existingBindingOnly: true });
    assert.equal(retry?.slot, "B");
    assert.ok(retry && restored.upsertWorkspaceBinding({ ...retry,
      target: { chatId: 7, threadId: 42 }, threadName: "Briar", updatedAtMs: 2,
    }, "retry"));
    await restored.persist();
    const committed = createTelegramTopicTargetStore({ path });
    await committed.load();
    assert.equal(committed.getWorkspaceBinding("/missing")?.slot, "B");
    assert.equal(committed.getWorkspaceBinding("/missing")?.instanceSlot, "a");
    assert.equal(committed.getWorkspaceBinding("/missing")?.bindingKey, missing.bindingKey);
    assert.equal(committed.getWorkspaceBinding("/missing")?.inactiveSinceMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Legacy duplicate global slots migrate only the exact claimed binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-legacy-duplicate-slot-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/one")!,
      target: { chatId: 7, threadId: 41 }, slot: "A", threadName: "Anchor", updatedAtMs: 1 });
    assert.equal(store.upsertWorkspaceBinding({
      ...createTelegramWorkspaceBindingIdentity("/two")!,
      target: { chatId: 7, threadId: 42 }, slot: "A", threadName: "Briar", updatedAtMs: 1,
    }), undefined);
    await store.persist();
    const legacySnapshot = JSON.parse(await readFile(path, "utf8"));
    legacySnapshot.workspaceBindings.push({
      ...createTelegramWorkspaceBindingIdentity("/two")!,
      target: { chatId: 7, threadId: 42 }, slot: "A", threadName: "Briar", updatedAtMs: 1,
    });
    await writeFile(path, JSON.stringify(legacySnapshot));
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    const before = restored.listWorkspaceBindings();
    assert.equal(restored.claimWorkspaceIdentity("/fresh", "fresh"), undefined);
    const first = restored.claimWorkspaceIdentity("/one", "one", undefined,
      { existingBindingOnly: true });
    assert.equal(first?.slot, "B");
    assert.deepEqual(restored.listWorkspaceBindings(), before);
    assert.equal(restored.releaseWorkspaceClaim("one"), true);
    const retry = restored.claimWorkspaceIdentity("/one", "retry", undefined,
      { existingBindingOnly: true });
    assert.equal(retry?.slot, "B");
    assert.ok(retry && restored.upsertWorkspaceBinding({ ...retry,
      target: { chatId: 7, threadId: 41 }, threadName: "Anchor", updatedAtMs: 2,
    }, "retry"));
    assert.equal(restored.getWorkspaceBinding("/one")?.slot, "B");
    assert.equal(restored.getWorkspaceBinding("/two")?.slot, "A");
    assert.equal(restored.claimWorkspaceIdentity("/fresh", "fresh")?.slot, "C");
    assert.equal(restored.getWorkspaceBinding("/one")?.inactiveSinceMs, undefined);
    assert.equal(restored.getWorkspaceBinding("/two")?.inactiveSinceMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace capacity protects all 26 live claims instead of extending or evicting", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  for (let index = 0; index < 26; index++) {
    assert.equal(store.claimWorkspaceIdentity(`/repo/${index}`, `instance-${index}`)?.slot,
      String.fromCharCode(65 + index));
  }
  assert.equal(store.claimWorkspaceIdentity("/overflow", "overflow"), undefined);
  assert.equal(store.listWorkspaceBindings().length, 0);
  assert.equal(store.releaseWorkspaceClaim("instance-12"), true);
  assert.equal(store.claimWorkspaceIdentity("/overflow", "overflow")?.slot, "M");
});

test("A returning session reuses its binding before taking a vacant earlier ordinal", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const saved = createTelegramWorkspaceBindingIdentity("/repo", 1, "returning")!;
  store.upsertWorkspaceBinding({ ...saved, target: { chatId: 7, threadId: 42 }, slot: "S", updatedAtMs: 1 });
  for (const existingBindingOnly of [false, true]) {
    assert.equal(store.claimWorkspaceIdentity("/repo", "new-instance", undefined, {
      sessionId: "returning", existingBindingOnly,
    })?.bindingKey, saved.bindingKey);
    store.releaseWorkspaceClaim("new-instance");
  }
});

test("Workspace restore-only claims reuse bindings without allocating new identities", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });

  assert.equal(
    store.claimWorkspaceIdentity("/fresh", "fresh", undefined, {
      existingBindingOnly: true,
    }),
    undefined,
  );
  assert.equal(store.hasWorkspaceBinding("/fresh"), false);

  const identity = store.claimWorkspaceIdentity("/repo/", "seed");
  assert.ok(identity);
  assert.ok(store.upsertWorkspaceBinding({
    ...identity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Atlas",
    updatedAtMs: 1,
  }, "seed"));
  assert.equal(store.releaseWorkspaceClaim("seed"), false);
  assert.equal(store.hasWorkspaceBinding("/repo"), true);

  assert.equal(
    store.claimWorkspaceIdentity("/repo", "restore", undefined, {
      existingBindingOnly: true,
    })?.bindingKey,
    identity.bindingKey,
  );
  assert.equal(
    store.claimWorkspaceIdentity("/repo", "other", undefined, {
      existingBindingOnly: true,
    }),
    undefined,
  );
  assert.equal(store.listWorkspaceBindings().length, 1);

  const legacyStore = createTelegramTopicTargetStore({
    path: "/unused/legacy-state.json",
  });
  legacyStore.upsert({
    profileKey: "cwd:/legacy",
    owner: {
      kind: "leader",
      instanceId: "legacy",
      cwd: "/legacy",
    },
    target: { chatId: 7, threadId: 43 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    instanceId: "legacy",
    threadName: "Beacon",
  });
  assert.ok(
    legacyStore.claimWorkspaceIdentity("/legacy", "restore", undefined, {
      existingBindingOnly: true,
    }),
  );
  assert.deepEqual(
    legacyStore.getWorkspaceBinding("/legacy")?.target,
    { chatId: 7, threadId: 43 },
  );
});

test("Session claim treats the legacy cwd-only binding as a distinct identity", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const legacy = { ...createTelegramWorkspaceBindingIdentity("/repo")!,
    target: { chatId: 7, threadId: 41 }, slot: "C", threadName: "Cedar",
    updatedAtMs: 1 };
  store.upsertWorkspaceBinding(legacy);
  assert.equal(store.hasWorkspaceBinding("/repo"), true);
  assert.equal(store.hasWorkspaceBinding("/repo", "session-a"), false);
  assert.equal(store.hasWorkspaceBinding("/repo", " bad-session "), false);
  assert.equal(store.claimWorkspaceIdentity("/repo", "resume", undefined, {
    existingBindingOnly: true, sessionId: "session-a",
  }), undefined);
  const session = store.claimWorkspaceIdentity("/repo", "resume", undefined, {
    sessionId: "session-a",
  });
  assert.ok(session);
  assert.notEqual(session.slot, "C");
  assert.notEqual(session.bindingKey, legacy.bindingKey);
  assert.equal(store.getWorkspaceBinding("/repo")?.target.threadId, 41);
});

test("Legacy and session bindings coexist across reload and stale snapshot persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-adoption-reload-"));
  const path = join(dir, "state.json");
  try {
    const seed = createTelegramTopicTargetStore({ path });
    const legacy = { ...createTelegramWorkspaceBindingIdentity("/repo")!,
      target: { chatId: 7, threadId: 41 }, slot: "C", threadName: "Cedar",
      updatedAtMs: 1 };
    seed.upsertWorkspaceBinding(legacy);
    await seed.persist();

    const stale = createTelegramTopicTargetStore({ path });
    const adopter = createTelegramTopicTargetStore({ path });
    await stale.load();
    await adopter.load();
    const identity = adopter.claimWorkspaceIdentity("/repo", "resume", undefined,
      { sessionId: "session-a" })!;
    assert.ok(adopter.upsertWorkspaceBinding({ ...identity,
      target: { chatId: 7, threadId: 42 }, updatedAtMs: 2 }, "resume"));
    await adopter.persist();

    stale.setStatusSnapshot({ runtime: { busRole: "follower" } });
    await stale.persist();
    const reopened = createTelegramTopicTargetStore({ path });
    await reopened.load();
    assert.equal(reopened.listWorkspaceBindings().length, 2);
    assert.equal(reopened.getWorkspaceBinding("/repo")?.slot, "C");
    assert.equal(reopened.getWorkspaceBinding(
      "/repo", identity.instanceSlot, "session-a")?.target.threadId, 42);
    assert.equal(reopened.claimWorkspaceIdentity("/repo", "same", undefined, {
      existingBindingOnly: true, sessionId: "session-a",
    })?.slot, identity.slot);
    assert.equal(reopened.claimWorkspaceIdentity("/repo", "other", undefined, {
      existingBindingOnly: true, sessionId: "session-b",
    }), undefined);
    const fresh = reopened.claimWorkspaceIdentity("/repo", "other", undefined,
      { sessionId: "session-b" });
    assert.ok(fresh);
    assert.notEqual(fresh.slot, "C");
    assert.notEqual(fresh.bindingKey, identity.bindingKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Explicit same-cwd claims skip a live leader binding without migrating its target", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const leaderIdentity = store.claimWorkspaceIdentity("/repo", "leader");
  assert.ok(leaderIdentity);
  store.upsertWorkspaceBinding({
    ...leaderIdentity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Atlas",
    slot: "A",
    updatedAtMs: 1,
  }, "leader");
  store.upsert({
    profileKey: "cwd:/repo",
    owner: { kind: "leader", cwd: "/repo", instanceId: "leader" },
    instanceId: "leader",
    target: { chatId: 7, threadId: 41 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadName: "Atlas",
    slot: "A",
  });
  assert.equal(store.claimWorkspaceIdentity("/repo", "startup", undefined, {
    existingBindingOnly: true,
  }), undefined);
  const follower = store.claimWorkspaceIdentity("/repo/", "follower");
  assert.equal(follower?.instanceSlot, "b");
  assert.equal(store.getWorkspaceBinding("/repo", "b"), undefined);
  assert.equal(store.claimWorkspaceIdentity("/repo", "another")?.instanceSlot, "c");
  assert.equal(store.listWorkspaceBindings().length, 1);
  assert.equal(store.getByProfileKey("cwd:/repo")?.instanceId, "leader");
  assert.equal(store.getWorkspaceBinding("/repo")?.target.threadId, 41);
});

test("Retained Workspace admission fences reserve slots across allocation paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-fence-slots-"));
  try {
    const path = join(dir, "state.json");
    const admission = createTelegramWorkspaceAdmissionLedger({
      path, stateProfile: "default",
      profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "default", botToken: "slot-test" }),
      owner: {
        processId: process.pid,
        processBirthId: `${process.pid}:slot-fence-test`,
      },
      getProcessLiveness: () => "alive",
    });
    const fence = admission.acquireRetirementFence({
      operationId: "slot-fence",
      retirementIntentId: "slot-intent",
      bindingKey: "slot-binding",
      slot: "A",
      target: { chatId: 7, threadId: 42 },
      leaderEpoch: 1,
      retirementRequestedAtMs: 1,
    });
    assert.equal(fence.kind, "acquired");
    const store = createTelegramTopicTargetStore({
      path: join(dir, "workspace.json"),
      getExternalReservedSlots: admission.listReservedSlots,
      assertAllocationCurrent() {
        events.push("check");
        if (revoked) throw new Error("allocation revoked");
      },
    });
    const events: string[] = [];
    let revoked = false, replacements = 0;
    const { openSync } = fs;
    try {
      // Replace the inspected inode just before open, retaining the exact fence bytes.
      fs.openSync = (file, flags, mode) => {
        if (file === path) {
          events.push("open");
          if (replacements > 0) {
            fs.copyFileSync(path, path + ".next");
            fs.renameSync(path + ".next", path);
            replacements--;
          }
        }
        return openSync(file, flags, mode);
      };
      syncBuiltinESMExports();
      for (const scenario of ["once", "twice", "revoked", "claim"]) {
        events.length = 0;
        revoked = scenario === "revoked";
        replacements = scenario === "twice" ? 2 : 1;
        const result = scenario === "claim" ? store.claimWorkspaceIdentity("/repo", "claim") : store.allocateSlot("manual:new");
        assert.equal(result, scenario === "once" ? "B" : undefined, scenario);
        assert.equal(replacements, 0, scenario);
        assert.deepEqual(events, scenario === "claim" ? ["open"] : revoked ? ["open", "check"] : ["open", "check", "open"], scenario);
      }
    } finally {
      fs.openSync = openSync;
      syncBuiltinESMExports();
    }
    assert.equal(store.allocateSlot("manual:new"), "B");
    assert.equal(store.claimWorkspaceIdentity("/repo", "claim")?.slot, "B");
    const occupancy = store.captureWorkspaceSlotOccupancy(() => ({
      liveOwner: "clear",
      acceptedWork: "clear",
      deliveryAuthority: "clear",
    }));
    assert.equal(occupancy.reservedSlots.includes("a"), true);
    store.releaseWorkspaceClaim("claim");
    if (fence.kind === "acquired") {
      assert.equal(admission.releaseUnissuedRetirementFence(fence.fence), true);
    }
    assert.equal(store.allocateSlot("manual:new"), "A");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const reservation of ["A", "B", "invalid", "unavailable"] as const)
test(`Workspace release rechecks external reservations before retiring the exact owner (${reservation})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-release-slot-"));
  try {
    const path = join(dir, "state.json");
    let selected = false;
    const store = createTelegramTopicTargetStore({ path, getExternalReservedSlots() {
      if (!selected) return [];
      if (reservation === "unavailable") throw new Error("ledger unavailable");
      return [reservation];
    } });
    const target = { chatId: 7, threadId: 42 };
    const source = { sessionId: "old", recipientBindingKey: "recipient" };
    store.upsert({ instanceId: "peer", profileKey: "recipient", slot: "A", target,
      status: "active", createdAtMs: 1, updatedAtMs: 1 });
    assert.ok(store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/old", 0, "old")!,
      slot: "A", target, updatedAtMs: 1, journalSources: [source], journalBindingsComplete: true }));
    await store.persist();
    const binding = store.getWorkspaceBinding("/old", "a", "old")!;
    const owner = store.getActiveByInstanceId("peer")!;
    selected = true;
    const released = reservation === "B";
    assert.equal(await store.releaseWorkspaceSlot(binding, owner, "release", "profile", () => true), released);
    const cold = createTelegramTopicTargetStore({ path });
    await cold.load();
    for (const view of [store, cold]) {
      assert.deepEqual(view.getActiveByInstanceId("peer"), released ? undefined : owner);
      assert.deepEqual(view.getWorkspaceBinding("/old", "a", "old"), released ? undefined : binding);
      assert.equal(view.isRetiredWorkspaceTarget(target), released);
      assert.equal(view.canReplayWorkspaceJournalSource(source), !released);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Unverifiable external slot reservations fail allocation closed", () => {
  for (const getExternalReservedSlots of [
    () => ["a"],
    () => {
      throw new Error("admission ledger unavailable");
    },
  ]) {
    let capacityUnavailable = false;
    const store = createTelegramTopicTargetStore({
      path: "/unused/state.json",
      getExternalReservedSlots,
    });
    assert.equal(store.allocateSlot("manual:new"), undefined);
    assert.equal(store.claimWorkspaceIdentity("/repo", "claim", undefined, {
      onCapacityUnavailable() {
        capacityUnavailable = true;
      },
    }), undefined);
    assert.equal(capacityUnavailable, true);
    assert.equal(
      store.captureWorkspaceSlotOccupancy(() => ({
        liveOwner: "clear",
        acceptedWork: "clear",
        deliveryAuthority: "clear",
      })).reservedSlots.includes("invalid"),
      true,
    );
  }
});

test("Generic allocation cannot reuse a transient Workspace claim slot", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  assert.equal(store.claimWorkspaceIdentity("/claimed", "claim-owner")?.slot, "A");
  assert.equal(store.allocateSlot("manual:other"), "B");
  store.releaseWorkspaceClaim("claim-owner");
  assert.equal(store.allocateSlot("manual:other"), "A");
});

test("Workspace claims preserve live bindings and disambiguate readable-key collisions", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const first = store.claimWorkspaceIdentity("/repo/a-b", "instance-a");
  const colliding = store.claimWorkspaceIdentity("/repo/a/b", "instance-b");
  assert.ok(first);
  assert.ok(colliding);
  assert.notEqual(colliding.workspaceKey, first.workspaceKey);
  assert.match(colliding.workspaceKey, /-[a-f0-9]{12}--$/u);
  assert.ok(
    store.upsertWorkspaceBinding({
      ...first,
      target: { chatId: 7, threadId: 42 },
      threadName: "Ember",
      updatedAtMs: 1,
    }, "instance-a"),
  );
  store.upsert({
    profileKey: "manual:instance-a",
    owner: { kind: "manual-follower", instanceId: "instance-a" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    instanceId: "instance-a",
  });
  assert.equal(
    store.claimWorkspaceIdentity("/repo/a-b", "instance-c")?.instanceSlot,
    "b",
  );
});

test("Workspace claims migrate legacy cwd and concurrent manual bindings", () => {
  const store = createTelegramTopicTargetStore({
    path: "/unused/state.json",
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    owner: { kind: "leader", cwd: "/repo", instanceId: "leader-old" },
    target: { chatId: 7, threadId: 41 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1000,
    instanceId: "leader-old",
    threadName: "Atlas",
    slot: "A",
  });
  const leaderIdentity = store.claimWorkspaceIdentity(
    "/repo/",
    "leader-new",
    "leader-old",
  );
  assert.equal(leaderIdentity?.instanceSlot, "a");
  assert.deepEqual(store.getWorkspaceBinding("/repo"), {
    ...leaderIdentity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Atlas",
    slot: "A",
    updatedAtMs: 2000,
  });
  assert.ok(
    leaderIdentity &&
      store.upsertWorkspaceBinding(
        {
          ...leaderIdentity,
          target: { chatId: 7, threadId: 41 },
          threadName: "Atlas",
          slot: "A",
          updatedAtMs: 2001,
        },
        "leader-new",
      ),
  );

  store.upsert({
    profileKey: "manual:worker-old",
    owner: { kind: "manual-follower", instanceId: "worker-profile" },
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1001,
    instanceId: "worker-old",
    threadName: "Cedar",
    slot: "C",
  });
  const followerIdentity = store.claimWorkspaceIdentity(
    "/repo",
    "worker-new",
    "worker-old",
  );
  assert.equal(followerIdentity?.instanceSlot, "b");
  assert.deepEqual(store.getWorkspaceBinding("/repo", "b"), {
    ...followerIdentity,
    target: { chatId: 7, threadId: 42 },
    threadName: "Cedar",
    slot: "C",
    updatedAtMs: 2000,
  });
});

test("Workspace binding commit is fenced by its exact transient claim", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const identity = store.claimWorkspaceIdentity("/repo", "instance-a");
  assert.ok(identity);
  const binding = {
    ...identity,
    target: { chatId: 7, threadId: 42 },
    updatedAtMs: 1,
  };
  assert.equal(
    store.upsertWorkspaceBinding(binding, "instance-b"),
    undefined,
  );
  assert.equal(store.releaseWorkspaceClaim("instance-a"), true);
  assert.equal(
    store.upsertWorkspaceBinding(binding, "instance-a"),
    undefined,
  );
  assert.deepEqual(
    store.claimWorkspaceIdentity("/repo", "instance-a"),
    identity,
  );
  assert.ok(store.upsertWorkspaceBinding(binding, "instance-a"));
  assert.equal(store.releaseWorkspaceClaim("instance-a"), false);
});

test("Thread store persists explicit owner target mappings privately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-threads-"));
  const path = join(dir, "telegram-targets.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: -1001, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      threadName: "repo",
      instanceId: "inst-a",
      rerouteConfirmedAtMs: 1500,
    });
    await store.persist();

    if (process.platform !== "win32") {
      const mode = (await stat(path)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    const file = JSON.parse(await readFile(path, "utf8")) as {
      source?: string;
      writtenAtMs?: number;
      bot: Record<string, unknown>;
      threads: Array<Record<string, unknown>>;
      records?: Array<Record<string, unknown>>;
    };
    assert.equal(file.source, "snapshot");
    assert.equal(typeof file.writtenAtMs, "number");
    assert.deepEqual(file.bot, { threadMode: "unknown" });
    assert.equal(file.records, undefined);
    assert.equal(file.threads[0]?.profileKey, undefined);
    assert.deepEqual(file.threads[0]?.owner, { kind: "leader", cwd: "/repo" });
    assert.deepEqual(reloaded.getByProfileKey("cwd:/repo"), {
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: undefined },
      target: { chatId: -1001, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      threadName: "repo",
      instanceId: "inst-a",
      slot: undefined,
      rerouteConfirmedAtMs: 1500,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store persists status snapshot sections separately from threads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.setStatusSnapshot({
      runtime: { busRole: "leader", instanceSlot: "B" },
      liveRoster: { busFollowers: [], reservations: [{ slot: "A" }] },
      diagnostics: {
        pendingDispatch: false,
        threadReconciliation: {
          phase: "provisioning",
          event: "pending-provision",
          atMs: 1000,
          pendingProvisionCount: 1,
          syncActionCount: 0,
          cleanupActionCount: 0,
        },
      },
    });
    await store.persist();
    await store.persistStatus();

    const canonical = JSON.parse(await readFile(path, "utf8"));
    assert.equal("runtime" in canonical || "liveRoster" in canonical || "diagnostics" in canonical, false,
      "projections never enter canonical state");
    const file = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
    assert.deepEqual(file.runtime, {
      busRole: "leader",
      instanceSlot: "B",
    });
    assert.deepEqual(file.liveRoster, {
      busFollowers: [],
      reservations: [{ slot: "A" }],
    });
    assert.deepEqual(file.diagnostics, {
      pendingDispatch: false,
      threadReconciliation: {
        phase: "provisioning",
        event: "pending-provision",
        atMs: 1000,
        pendingProvisionCount: 1,
        syncActionCount: 0,
        cleanupActionCount: 0,
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store status snapshot persist preserves unloaded thread records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const seeded = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 1000,
    });
    seeded.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    seeded.reserveThread({
      target: { chatId: 7, threadId: 41 },
      slot: "B",
      reason: "previous-process-still-probes-alive",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      expiresAtMs: 10_000,
    });
    await seeded.persist();

    const statusOnly = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    statusOnly.setStatusSnapshot({
      runtime: { busRole: "leader", instanceSlot: "C" },
    });
    const canonicalBytes = await readFile(path, "utf8");
    await statusOnly.persistStatus();
    assert.equal(await readFile(path, "utf8"), canonicalBytes, "a status write never rewrites canonical state");

    const reloaded = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    await reloaded.load();
    assert.equal(reloaded.getByProfileKey("cwd:/repo")?.target.threadId, 42);
    assert.deepEqual(
      reloaded.listReservations().map((reservation) => reservation.slot),
      ["B"],
    );
    const file = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
    assert.deepEqual(file.runtime, { busRole: "leader", instanceSlot: "C" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store stale status writer refreshes current bindings before persist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const leader = createTelegramTopicTargetStore({ path });
    leader.upsert({
      profileKey: "cwd:/leader",
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await leader.persist();

    const staleStatusWriter = createTelegramTopicTargetStore({ path });
    await staleStatusWriter.load();
    leader.upsert({
      profileKey: "manual:follower-b",
      owner: { kind: "manual-follower", instanceId: "follower-b" },
      target: { chatId: 7, threadId: 43 },
      status: "active",
      createdAtMs: 1100,
      updatedAtMs: 1100,
      instanceId: "follower-b",
      slot: "B",
    });
    await leader.persist();

    staleStatusWriter.setStatusSnapshot({
      runtime: { busRole: "follower", instanceSlot: "A" },
    });
    await staleStatusWriter.persistStatus();

    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.equal(
      reloaded.getByProfileKey("manual:follower-b")?.target.threadId,
      43,
    );
    const file = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
    assert.deepEqual(file.runtime, {
      busRole: "follower",
      instanceSlot: "A",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store denies follower writes until transport ownership promotes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const leader = createTelegramTopicTargetStore({ path });
    leader.upsert({
      profileKey: "cwd:/leader",
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await leader.persist();

    let ownsTransport = false;
    const follower = createTelegramTopicTargetStore({
      path,
      canPersist: () => ownsTransport,
    });
    await follower.load();
    follower.upsert({
      profileKey: "manual:follower-e",
      owner: { kind: "manual-follower", instanceId: "follower-e" },
      target: { chatId: 7, threadId: 45 },
      status: "active",
      createdAtMs: 1100,
      updatedAtMs: 1100,
      instanceId: "follower-e",
      slot: "E",
    });
    await follower.persist();

    let reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.equal(reloaded.getByProfileKey("manual:follower-e"), undefined);
    assert.equal(follower.getByProfileKey("manual:follower-e"), undefined);

    ownsTransport = true;
    follower.upsert({
      profileKey: "manual:follower-c",
      owner: { kind: "manual-follower", instanceId: "follower-c" },
      target: { chatId: 7, threadId: 44 },
      status: "active",
      createdAtMs: 1200,
      updatedAtMs: 1200,
      instanceId: "follower-c",
      slot: "C",
    });
    await follower.persist();

    reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.equal(
      reloaded.getByProfileKey("manual:follower-c")?.target.threadId,
      44,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store snapshot commit is fenced by exact transport ownership", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-fence-"));
  const path = join(dir, "state.json");
  const ownersPath = join(dir, "owners.json");
  try {
    const owner = createTelegramLockRuntime({
      locksPath: ownersPath,
      instanceId: "leader:first",
    });
    const acquired = owner.acquire({ cwd: "/repo" });
    assert.equal(acquired.ok, true);
    const store = createTelegramTopicTargetStore({
      path,
      canPersist: () => true,
      commitPersist: (commit) => owner.commitIfOwned(commit),
    });
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader:first",
      slot: "A",
    });
    await store.persist();

    store.upsert({
      profileKey: "manual:follower-b",
      target: { chatId: 7, threadId: 43 },
      status: "active",
      createdAtMs: 1100,
      updatedAtMs: 1100,
      instanceId: "follower-b",
      slot: "B",
    });
    const replacement = createTelegramLockRuntime({
      locksPath: ownersPath,
      instanceId: "leader:replacement",
    });
    const replaced = replacement.acquire(
      { cwd: "/repo" },
      {
        force: true,
        expectedOwner: acquired.ok ? acquired.lock : undefined,
      },
    );
    assert.equal(replaced.ok, true);
    await assert.rejects(
      store.persist(),
      /lost exact transport ownership before commit/,
    );

    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.equal(reloaded.getByProfileKey("cwd:/repo")?.target.threadId, 42);
    assert.equal(reloaded.getByProfileKey("manual:follower-b"), undefined);
    assert.equal(store.getByProfileKey("manual:follower-b"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store skips semantically unchanged state snapshots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-semantic-"));
  const path = join(dir, "state.json");
  const mkdirSpy = t.mock.method(fsPromises, "mkdir");
  syncBuiltinESMExports();
  try {
    let nowMs = 1000;
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => nowMs,
    });
    store.setBotState({ threadMode: "enabled" });
    await store.persist();
    const initial = await readFile(path, "utf8");
    assert.equal(mkdirSpy.mock.callCount(), 1);
    nowMs = 2000;
    await store.persist();
    assert.equal(mkdirSpy.mock.callCount(), 1);
    assert.equal(await readFile(path, "utf8"), initial);
    store.setStatusSnapshot({ diagnostics: { recentEvents: 1 } });
    await store.persist();
    assert.equal(await readFile(path, "utf8"), initial, "diagnostics never rewrite canonical state");
    await store.persistStatus();
    const diagnostic = await readFile(join(dir, "status.json"), "utf8");
    assert.equal(JSON.parse(diagnostic).writtenAtMs, 2000);
    assert.equal(await readFile(path, "utf8"), initial);
    nowMs = 3000;
    store.setStatusSnapshot({ diagnostics: { recentEvents: 1 } });
    await store.persistStatus();
    assert.equal(await readFile(join(dir, "status.json"), "utf8"), diagnostic);
    assert.equal(mkdirSpy.mock.callCount(), 2);
  } finally {
    mkdirSpy.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Status projection writes follow transport ownership and a corrupt projection never blocks loading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-status-owner-"));
  const path = join(dir, "state.json");
  try {
    let owns = false;
    const store = createTelegramTopicTargetStore({ path, canPersist: () => owns });
    store.setStatusSnapshot({ runtime: { busRole: "follower" } });
    await store.persistStatus();
    await assert.rejects(readFile(join(dir, "status.json"), "utf8"), /ENOENT/, "a store without transport ownership writes no projection");
    owns = true;
    await store.persistStatus();
    if (process.platform !== "win32") assert.equal((await stat(join(dir, "status.json"))).mode & 0o777, 0o600);
    await writeFile(join(dir, "status.json"), "{ not json");
    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.deepEqual(reloaded.list(), [], "recovery hints are optional and never canonical");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Snapshot equality ignores object key order but preserves array order and JSON values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-order-"));
  const path = join(dir, "state.json");
  try {
    let nowMs = 1000;
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => nowMs });
    const identity = store.claimWorkspaceIdentity("/repo", "instance-a")!;
    const target = { chatId: 7, threadId: 42 };
    store.upsertWorkspaceBinding({ ...identity, target, updatedAtMs: 1000 }, "instance-a");
    store.upsert({ profileKey: "manual:instance-a", instanceId: "instance-a", slot: "A",
      target, status: "active", createdAtMs: 1000, updatedAtMs: 1000 });
    await store.persist();
    const initial = await readFile(path, "utf8");
    nowMs++;
    await store.persist();
    assert.equal(await readFile(path, "utf8"), initial, "Reload-only key ordering must not rewrite the file");
    const statusPath = join(dir, "status.json");
    store.setStatusSnapshot({ diagnostics: { payload: { first: 1, last: 2 }, list: ["a", "b"] } });
    await store.persistStatus();
    const baseline = await readFile(statusPath, "utf8");
    nowMs++;
    store.setStatusSnapshot({ diagnostics: { list: ["a", "b"], payload: { last: 2, first: 1, omitted: undefined } } });
    await store.persistStatus();
    assert.equal(await readFile(statusPath, "utf8"), baseline, "Nested JSON object order and omitted undefined are equivalent");
    for (const diagnostics of [
      { list: ["b", "a"], payload: { first: 1, last: 2 } },
      { list: ["b", "a"], payload: { first: "1", last: 2 } },
      { list: ["b", "a"], payload: { first: "1", last: 2, added: null } },
    ]) {
      const before = await readFile(statusPath, "utf8");
      nowMs++;
      store.setStatusSnapshot({ diagnostics });
      await store.persistStatus();
      const after = await readFile(statusPath, "utf8");
      assert.notEqual(after, before, "Array order, value type, and explicit null remain meaningful");
      assert.deepEqual(JSON.parse(after).diagnostics, diagnostics);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Workspace registration refuses busy State before validation or live publication", async () => {
  const lag = await import("../lib/loop-lag.ts");
  const waits = () => lag.readTelegramSyncBlockTotals()["transaction-lock-wait"]?.count ?? 0;
  await withConsolidatedWorkspaceFixture(async ({ rootPath, owner, consolidated }) => {
    assert.ok(owner.acquire({ cwd: "/repo" }).ok);
    const store = createTelegramTopicTargetStore({ path: rootPath, consolidated });
    await store.load();
    const candidate = { target: { chatId: 7, threadId: 42 } };
    const before = await readFile(rootPath, "utf8"), baseline = waits();
    let calls = 0;
    const commit = () => store.commitWorkspaceRestoreRegistration(candidate, () => { calls++; });
    withTelegramRuntimeStateTransaction(rootPath, () => {
      assert.throws(() => store.assertWorkspaceRestoreRegistration(candidate), TelegramFileTransactionBusyError);
      assert.throws(commit, TelegramFileTransactionBusyError);
    });
    assert.deepEqual([waits() - baseline, calls], [0, 0]);
    let pending = true;
    const interrupted = withTelegramRuntimeStateTransaction(rootPath, () =>
      store.commitWorkspaceRestoreRegistration(candidate, () => { calls++; }, () => {
        if (!pending) throw new Error("superseded registration");
      }));
    pending = false;
    await assert.rejects(Promise.resolve(interrupted), /superseded registration/);
    assert.equal(calls, 0);
    let entered = 0;
    await assert.rejects(async () => store.commitWorkspaceRestoreRegistration(candidate, () => {
      entered++;
      throw new TelegramFileTransactionBusyError("inside publication");
    }, () => {}), /inside publication/);
    assert.equal(entered, 1);
    store.assertWorkspaceRestoreRegistration(candidate);
    commit();
    assert.equal(calls, 1);
    assert.equal(await readFile(rootPath, "utf8"), before);
  });
});

test("Synchronous Workspace observation refuses busy State without entering or recovering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-observe-busy-")), path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path, consolidated: {
      captureAuthority: () => undefined, publishIfOwned: () => assert.fail("read-only"),
      stateTransaction(candidate, run, options) {
        assert.equal(options?.attempts, 1);
        assert.equal(options?.recoverAbandoned, false);
        return withTelegramRuntimeStateTransaction(candidate, run, options);
      },
    } });
    withTelegramRuntimeStateTransaction(path, () => {
      assert.throws(() => store.observeWorkspaceSnapshot(() => assert.fail("busy observation")), TelegramFileTransactionBusyError);
    });
    assert.equal(store.observeWorkspaceSnapshot(() => store.observeWorkspaceSnapshot(() => 42)), 42);
    assert.equal(existsSync(path), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Queued Workspace refresh refuses a changed profile and the next load yields to the real State owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-refresh-wait-"));
  try {
    const path = join(dir, "state.json");
    let profile = "work", entries = 0;
    const store = createTelegramTopicTargetStore({ path, telegramProfile: () => profile, consolidated: {
      captureAuthority: () => undefined, publishIfOwned: () => assert.fail("read-only"),
      stateTransaction(candidate, read, options) {
        entries++;
        return withTelegramRuntimeStateTransaction(candidate, read, options);
      },
    } });
    const queued = store.refresh!();
    profile = "other";
    await assert.rejects(queued, /scope changed/);
    assert.equal(entries, 0);
    const load = withTelegramRuntimeStateTransaction(path, () => store.load());
    assert.equal(entries, 1);
    await load;
    assert.equal(entries, 2);
    assert.equal(existsSync(path), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const drift of ["none", "session", "profile", "local", "after-read", "entered-busy"] as const)
test(`Original Workspace load fences delayed State observation (${drift})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-load-wait-"));
  try {
    const path = join(dir, "state.json");
    const workspace = { version: 1, source: "snapshot", writtenAtMs: 1, bot: { threadMode: "enabled" }, threads: [] };
    mutateTelegramRuntimeStateSection(path, "work", "workspace", () => ({ value: workspace, result: true }), { isCurrent: () => true });
    let generation = 1, profile = "work", attempts = 0, entries = 0;
    const store = createTelegramTopicTargetStore({ path, telegramProfile: () => profile, consolidated: {
      getSessionGeneration: () => generation, captureAuthority: () => undefined, publishIfOwned: () => assert.fail("read-only"),
      stateTransaction(candidate, read, options) {
        assert.equal(options?.recoverAbandoned, false);
        assert.equal(options?.attempts, 1);
        if (++attempts === 1) {
          queueMicrotask(() => {
            if (drift === "session") generation++;
            if (drift === "local") store.setBotState({ threadMode: "disabled" });
            if (drift === "profile") { profile = "other"; store.captureReadScope(); profile = "work"; }
          });
          throw new TelegramFileTransactionBusyError("held original State");
        }
        return withTelegramRuntimeStateTransaction(candidate, () => {
          entries++;
          const value = read();
          if (drift === "entered-busy") throw new TelegramFileTransactionBusyError("after entry");
          if (drift === "after-read") queueMicrotask(() => generation++);
          return value;
        }, options);
      },
    } });
    if (drift === "none" || drift === "local") await store.load();
    else await assert.rejects(store.load(), drift === "entered-busy" ? /after entry/ : /scope changed/);
    assert.equal(entries, ["none", "entered-busy", "after-read"].includes(drift) ? 1 : 0);
    assert.equal(attempts, entries + 1);
    assert.equal(store.getBotState().threadMode, drift === "none" ? "enabled" : drift === "local" ? "disabled" : "unknown");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Thread store load does not clobber unpersisted thread mutations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const seeded = createTelegramTopicTargetStore({ path });
    seeded.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "leader-a",
      slot: "A",
    });
    await seeded.persist();
    const store = createTelegramTopicTargetStore({ path });
    await store.load();
    store.upsert({
      profileKey: "manual:follower-b",
      owner: { kind: "manual-follower", instanceId: "follower-b" },
      target: { chatId: 7, threadId: 43 },
      status: "active",
      createdAtMs: 1100,
      updatedAtMs: 1100,
      instanceId: "follower-b",
      slot: "B",
    });
    await store.load();
    await store.persist();
    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.equal(reloaded.getByProfileKey("cwd:/repo")?.target.threadId, 42);
    assert.equal(
      reloaded.getByProfileKey("manual:follower-b")?.target.threadId,
      43,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store refresh discards stale local projections for owner-published capability", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const owner = createTelegramTopicTargetStore({ path });
    owner.setBotState({ threadMode: "disabled", updatedAtMs: 1000 });
    await owner.persist();
    const observer = createTelegramTopicTargetStore({ path });
    await observer.load();
    observer.setStatusSnapshot({ diagnostics: { local: "stale" } });
    owner.setBotState({ threadMode: "enabled", updatedAtMs: 2000 });
    await owner.persist();

    assert.equal(observer.getBotState().threadMode, "disabled");
    assert.ok(observer.refresh);
    await observer.refresh();
    assert.equal(observer.getBotState().threadMode, "enabled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store concurrent persists use unique temp files", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-state-concurrent-persist-"),
  );
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: -1001, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "A",
    });
    await Promise.all([store.persist(), store.persist(), store.persist()]);
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.equal(file.threads.length, 1);
    assert.equal(file.threads[0].target.threadId, 42);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store retains mutations that arrive during snapshot commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-revision-"));
  const path = join(dir, "state.json");
  try {
    let injectMutation = true;
    let store: ReturnType<typeof createTelegramTopicTargetStore>;
    store = createTelegramTopicTargetStore({
      path,
      commitPersist(commit) {
        if (injectMutation) {
          injectMutation = false;
          store.upsert({
            profileKey: "manual:follower-b",
            target: { chatId: -1001, threadId: 43 },
            status: "active",
            createdAtMs: 1100,
            updatedAtMs: 1100,
            slot: "B",
          });
        }
        commit();
        return true;
      },
    });
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: -1001, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "A",
    });
    await store.persist();
    let file = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(
      file.threads.map(
        (record: { target: { threadId: number } }) => record.target.threadId,
      ),
      [42],
    );
    assert.equal(
      store.getByProfileKey("manual:follower-b")?.target.threadId,
      43,
    );

    await store.persist();
    file = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(
      file.threads
        .map(
          (record: { target: { threadId: number } }) => record.target.threadId,
        )
        .sort(),
      [42, 43],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store persists bot-wide capability state separately from threads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.setBotState({
      threadMode: "disabled",
      updatedAtMs: 1234,
      lastReconcileAction: "thread-mode-unavailable",
    });
    await store.persist();
    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.deepEqual(reloaded.getBotState(), {
      threadMode: "disabled",
      updatedAtMs: 1234,
      lastReconcileAction: "thread-mode-unavailable",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store migrates legacy displayName fields to threadName on load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-state-"));
  const path = join(dir, "state.json");
  try {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        writtenAtMs: 1000,
        bot: { threadMode: "enabled" },
        threads: [
          {
            profileKey: "cwd:/repo",
            owner: { kind: "leader", cwd: "/repo", instanceId: "inst-a" },
            target: { chatId: 7, threadId: 11 },
            status: "active",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            displayName: "Cedar",
            slot: "C",
            instanceId: "inst-a",
          },
        ],
        identities: [
          {
            profileKey: "cwd:/repo",
            displayName: "Cedar",
            slot: "C",
            updatedAtMs: 1000,
          },
        ],
      }),
    );

    const store = createTelegramTopicTargetStore({ path });
    await store.load();
    assert.equal(store.getByProfileKey("cwd:/repo")?.threadName, "Cedar");
    assert.equal(
      store.getIdentityByProfileKey("cwd:/repo")?.threadName,
      "Cedar",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread store returns defensive copies and prunes offline/stale observations", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 2000,
  });
  const record = store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "inst-a",
  });
  record.target.threadId = 99;
  assert.deepEqual(store.getByProfileKey("cwd:/repo")?.target, {
    chatId: -1001,
    threadId: 42,
  });
  assert.equal(
    store.renameByTarget({ chatId: -1001, threadId: 42 }, "  Blue   Unit  ")
      ?.manualThreadName,
    "Blue Unit",
  );
  assert.equal(store.getByProfileKey("cwd:/repo")?.manualThreadName, "Blue Unit");
  assert.equal(store.markOfflineByInstanceId("inst-a"), 1);
  assert.equal(store.getByProfileKey("cwd:/repo"), undefined);
  store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "inst-a",
  });
  assert.equal(
    store.markStaleByTarget({ chatId: -1001, threadId: 42 }, "closed"),
    true,
  );
  assert.equal(store.getByProfileKey("cwd:/repo"), undefined);
  assert.deepEqual(store.listSyncObservations(), [
    {
      target: { chatId: -1001, threadId: 42 },
      syncStatus: "closed",
      observedAtMs: 2000,
      instanceId: "inst-a",
      lastReconcileAction: "mark-stale",
    },
  ]);
  assert.equal(
    store.markActiveByTarget({ chatId: -1001, threadId: 42 }),
    false,
  );
});

test("Thread slot allocator preserves existing slots on reuse", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  store.upsert({
    profileKey: "cwd:/a",
    target: { chatId: -1001, threadId: 1 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadName: "a",
    slot: "C",
  });
  assert.equal(store.allocateSlot("cwd:/a"), "C");
  assert.equal(store.allocateSlot("cwd:/new"), "D");
  store.upsert({
    profileKey: "cwd:/b",
    target: { chatId: -1001, threadId: 2 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadName: "b",
    slot: "A",
  });
  assert.equal(store.allocateSlot("cwd:/new"), "B");
  store.markStaleByTarget({ chatId: -1001, threadId: 1 });
  assert.equal(store.allocateSlot("cwd:/existing-stale"), "B");
});

test("Thread slot allocator follows the latest fresh slot around the ring", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  store.upsert({
    profileKey: "cwd:/old",
    target: { chatId: -1001, threadId: 1 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    slot: "W",
  });
  store.markStaleByTarget({ chatId: -1001, threadId: 1 });
  store.upsert({
    profileKey: "cwd:/other",
    target: { chatId: -1001, threadId: 2 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    slot: "U",
  });
  assert.equal(store.allocateSlot("cwd:/new"), "V");
});

test("Thread slot allocator starts from the cursor instead of higher live slots", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  store.setBotState({ lastSlot: "D" });
  store.upsert({
    profileKey: "manual:historical-i",
    target: { chatId: -1001, threadId: 9 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    slot: "I",
  });
  store.setBotState({ lastSlot: "D" });
  assert.equal(store.allocateSlot("manual:new"), "E");
});

test("Thread slot allocator treats unexpired reservations as occupied", () => {
  const store = createTelegramTopicTargetStore({
    path: join(tmpdir(), "unused-state.json"),
    getNowMs: () => 1000,
  });
  store.reserveThread({
    target: { chatId: 1, threadId: 2 },
    slot: "A",
    reason: "test",
    createdAtMs: 900,
    updatedAtMs: 900,
    expiresAtMs: 2000,
  });
  assert.equal(store.allocateSlot("cwd:/repo"), "B");
});

test("Thread slot allocator treats live pending provisions as occupied", () => {
  const store = createTelegramTopicTargetStore({
    path: join(tmpdir(), "unused-state.json"),
    getNowMs: () => 1000,
  });
  store.upsertPendingProvision({
    id: "pending-a",
    owner: "manual-follower",
    instanceId: "inst-a",
    slot: "A",
    startedAtMs: 900,
    expiresAtMs: 2000,
  });
  assert.equal(store.allocateSlot("cwd:/repo"), "B");
});

test("Thread store persists and prunes pending provisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-pending-provisions-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 1000,
    });
    store.upsertPendingProvision({
      id: "pending-a",
      owner: "leader",
      instanceId: "leader-a",
      slot: "A",
      target: { chatId: 7, threadId: 42 },
      startedAtMs: 900,
      expiresAtMs: 2000,
      leaderEpoch: 1000,
    });
    await store.persist();

    const reloaded = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 1500,
    });
    await reloaded.load();
    assert.deepEqual(reloaded.listPendingProvisions(), [
      {
        id: "pending-a",
        owner: "leader",
        instanceId: "leader-a",
        slot: "A",
        target: { chatId: 7, threadId: 42 },
        startedAtMs: 900,
        expiresAtMs: 2000,
        leaderEpoch: 1000,
      },
    ]);
    assert.equal(reloaded.removePendingProvision("pending-a"), true);
    assert.deepEqual(reloaded.listPendingProvisions(), []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread store persists exact graceful cleanup intents until confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-pending-cleanups-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    store.upsertPendingCleanup({
      id: "cleanup:leader-a:runtime-1:7:42",
      owner: "leader",
      instanceId: "leader-a",
      runtimeGeneration: "runtime-1",
      profileKey: "leader:leader-a",
      target: { chatId: 7, threadId: 42 },
      requestedAtMs: 900,
    });
    await store.persist();

    const reloaded = createTelegramTopicTargetStore({ path });
    await reloaded.load();
    assert.deepEqual(reloaded.listPendingCleanups(), [
      {
        id: "cleanup:leader-a:runtime-1:7:42",
        owner: "leader",
        instanceId: "leader-a",
        runtimeGeneration: "runtime-1",
        profileKey: "leader:leader-a",
        target: { chatId: 7, threadId: 42 },
        requestedAtMs: 900,
      },
    ]);
    assert.equal(
      reloaded.removePendingCleanup("cleanup:leader-a:runtime-1:7:42"),
      true,
    );
    await reloaded.persist();

    const confirmed = createTelegramTopicTargetStore({ path });
    await confirmed.load();
    assert.deepEqual(confirmed.listPendingCleanups(), []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread store retains expired targeted pending provisions for reconciler cleanup", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-expired-pending-provisions-"),
  );
  const path = join(dir, "state.json");
  try {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        source: "snapshot",
        writtenAtMs: 1000,
        bot: { threadMode: "enabled" },
        threads: [],
        pendingProvisions: [
          {
            id: "expired-targeted",
            owner: "leader",
            instanceId: "leader-a",
            slot: "A",
            target: { chatId: 7, threadId: 42 },
            startedAtMs: 1000,
            expiresAtMs: 1500,
          },
          {
            id: "expired-untargeted",
            owner: "leader",
            instanceId: "leader-a",
            slot: "B",
            startedAtMs: 1000,
            expiresAtMs: 1500,
          },
        ],
      }),
    );
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    await store.load();
    assert.deepEqual(store.listPendingProvisions(), [
      {
        id: "expired-targeted",
        owner: "leader",
        instanceId: "leader-a",
        slot: "A",
        target: { chatId: 7, threadId: 42 },
        startedAtMs: 1000,
        expiresAtMs: 1500,
      },
    ]);
    assert.equal(store.allocateSlot("manual:new"), "A");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread slot allocator continues after persisted last slot when no threads remain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-thread-slot-cursor-"));
  const path = join(dir, "telegram-targets.json");
  try {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        source: "snapshot",
        writtenAtMs: 1000,
        bot: { threadMode: "enabled", lastSlot: "H" },
        threads: [],
      }),
    );
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    await store.load();
    assert.equal(store.allocateSlot("manual:new"), "I");
    store.upsert({
      profileKey: "manual:new",
      target: { chatId: 7, threadId: 9 },
      status: "active",
      createdAtMs: 2000,
      updatedAtMs: 2000,
      slot: "I",
    });
    store.markStaleByTarget({ chatId: 7, threadId: 9 });
    store.upsert({
      profileKey: "manual:wrap-z",
      target: { chatId: 7, threadId: 26 },
      status: "active",
      createdAtMs: 2100,
      updatedAtMs: 2100,
      slot: "Z",
    });
    store.markStaleByTarget({ chatId: 7, threadId: 26 });
    assert.equal(store.allocateSlot("manual:wrap-a"), "A");
    store.upsert({
      profileKey: "manual:wrap-a",
      target: { chatId: 7, threadId: 27 },
      status: "active",
      createdAtMs: 2200,
      updatedAtMs: 2200,
      slot: "A",
    });
    store.markStaleByTarget({ chatId: 7, threadId: 27 });
    assert.equal(store.allocateSlot("manual:wrap-b"), "B");
    await store.persist();
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.equal(file.bot.lastSlot, "A");
    assert.deepEqual(file.threads, []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread slot allocator ignores expired reservations", () => {
  const store = createTelegramTopicTargetStore({
    path: join(tmpdir(), "unused-state.json"),
    getNowMs: () => 3000,
  });
  store.reserveThread({
    target: { chatId: 1, threadId: 2 },
    slot: "A",
    reason: "test",
    createdAtMs: 900,
    updatedAtMs: 900,
    expiresAtMs: 2000,
  });

  assert.equal(store.allocateSlot("cwd:/repo"), "A");
  assert.deepEqual(store.listReservations(), []);
});

test("Thread store prunes expired reservations on load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-reservations-"));
  const path = join(dir, "state.json");
  try {
    await writeFile(
      path,
      `${JSON.stringify({
        version: 1,
        source: "snapshot",
        writtenAtMs: 1000,
        bot: { threadMode: "enabled" },
        threads: [],
        reservations: [
          {
            target: { chatId: 1, threadId: 2 },
            slot: "A",
            reason: "expired",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            expiresAtMs: 2000,
          },
          {
            target: { chatId: 1, threadId: 3 },
            slot: "B",
            reason: "live",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            expiresAtMs: 4000,
          },
        ],
      })}\n`,
    );
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 3000,
    });
    await store.load();
    assert.deepEqual(
      store.listReservations().map((reservation) => reservation.slot),
      ["B"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread slot allocator returns undefined when all slots are occupied", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    const slot = String.fromCharCode(code);
    store.upsert({
      profileKey: `cwd:${slot}`,
      target: { chatId: -1001, threadId: code },
      status: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
      threadName: slot,
      slot,
    });
  }
  assert.equal(store.allocateSlot("cwd:/new"), undefined);
});

test("Thread store enforces one active target per live instance", () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 3000,
  });
  store.upsert({
    profileKey: "topic:1:10",
    target: { chatId: 1, threadId: 10 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "inst-a",
    slot: "A",
  });
  store.upsert({
    profileKey: "topic:1:11",
    target: { chatId: 1, threadId: 11 },
    status: "active",
    createdAtMs: 2000,
    updatedAtMs: 2000,
    instanceId: "inst-a",
    slot: "B",
  });

  assert.equal(store.getByProfileKey("topic:1:10"), undefined);
  assert.equal(store.getByProfileKey("topic:1:11")?.status, "active");
  assert.equal(store.getByProfileKey("topic:1:11")?.instanceId, "inst-a");
});

function createGuardedThreadRenameFixture() {
  const store = createTelegramTopicTargetStore({ path: "/unused/rename-state.json", getNowMs: () => 3 });
  const target = { chatId: 7, threadId: 41 };
  for (const [sessionId, threadId, slot, threadName] of [["first", 41, "A", "Anchor"], ["second", 42, "B", "Beacon"]] as const) {
    store.upsert({ profileKey: sessionId, target: { chatId: 7, threadId }, instanceId: sessionId, slot,
      threadName, status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/repo", 0, sessionId)!,
      target: { chatId: 7, threadId }, slot, threadName, displayTitle: threadName, updatedAtMs: 1 });
  }
  return { store, target, request: { target, threadName: "Navigator", slot: "A" },
    snapshot: () => ({ records: store.list(), bindings: store.listWorkspaceBindings(), provisions: store.listPendingProvisions() }) };
}

for (const boundary of ["entry", "response", "local-publication", "no-display"] as const) {
  test(`Guarded Thread rename refuses lost authority at ${boundary}`, async () => {
    const f = createGuardedThreadRenameFixture(), before = f.snapshot();
    let current = boundary !== "entry", edits = 0, publications = 0;
    const renameByTarget = f.store.renameByTarget;
    f.store.renameByTarget = (...args) => {
      publications++; const result = renameByTarget(...args);
      if (boundary === "local-publication") current = false;
      return result;
    };
    const rename = createTelegramTopicTargetRenamer({ store: f.store,
      assertAuthority() { if (!current) throw new Error("Rename recipient revoked"); },
      shouldRenameDisplayedTitle() { if (boundary === "no-display") current = false; return boundary !== "no-display"; },
      async callApi<TResponse>() { edits++; if (boundary === "response") current = false; return true as TResponse; },
    });
    await assert.rejects(rename(f.request), /Rename recipient revoked/);
    assert.equal(edits, boundary === "entry" || boundary === "no-display" ? 0 : 1);
    assert.equal(publications, boundary === "local-publication" ? 1 : 0);
    if (boundary !== "local-publication") assert.deepEqual(f.snapshot(), before);
    else assert.equal(f.store.getByProfileKey("first")?.manualThreadName, "Navigator", "Issued local publication is not rolled back after result loss");
    assert.deepEqual(f.store.getByProfileKey("second"), before.records.find(record => record.instanceId === "second"));
  });
}

test("Guarded Thread rename captures target, adapters and title policy across held API", async () => {
  const f = createGuardedThreadRenameFixture(), held = Promise.withResolvers<void>();
  const second = f.store.getWorkspaceBinding("/repo", "b", "second"), calls: unknown[] = [];
  let checks = 0;
  const guard = () => { checks++; };
  const deps = { store: f.store, assertAuthority: guard, topicNameTemplate: "Pi {threadName}",
    shouldRenameDisplayedTitle: () => true,
    async callApi<TResponse>(method: string, body: Record<string, unknown>, options?: TelegramApiCallOptions) {
      calls.push({ method, body }); assert.equal(options?.assertAuthority, guard); await held.promise; return true as TResponse;
    },
  };
  const rename = createTelegramTopicTargetRenamer(deps), run = rename(f.request);
  f.request.target.threadId = 42; f.request.threadName = "Wrong"; f.request.slot = "B";
  deps.store = createTelegramTopicTargetStore({ path: "/unused/replacement.json" });
  deps.callApi = async () => assert.fail("Cannot replace captured API");
  deps.assertAuthority = () => assert.fail("Cannot replace captured authority");
  deps.shouldRenameDisplayedTitle = () => false; deps.topicNameTemplate = "Wrong";
  f.store.renameByTarget = () => assert.fail("Cannot replace captured local publication port");
  held.resolve();
  assert.equal((await run)?.manualThreadName, "Navigator");
  assert.deepEqual(calls, [{ method: "editForumTopic", body: { chat_id: 7, message_thread_id: 41, name: "Pi Navigator" } }]);
  assert.equal(f.store.getByProfileKey("first")?.manualThreadName, "Navigator");
  assert.deepEqual(f.store.getWorkspaceBinding("/repo", "b", "second"), second);
  assert.ok(checks >= 3);
});

for (const boundary of ["current", "entry", "response", "parsing", "retry-wait"] as const) {
  test(`Guarded Thread rename composes store/direct/client at ${boundary}`, async () => {
    const f = createGuardedThreadRenameFixture(), before = f.snapshot();
    const originalFetch = globalThis.fetch, family = process.env.PI_TELEGRAM_NETWORK_FAMILY;
    delete process.env.PI_TELEGRAM_NETWORK_FAMILY;
    const requests: unknown[] = [], diagnostics: unknown[] = [];
    let current = boundary !== "entry", sleeps = 0;
    const guard = () => { if (!current) throw new Error("Rename recipient revoked"); };
    globalThis.fetch = async (input, init) => {
      assert.ok(String(input).endsWith("/editForumTopic")); requests.push(JSON.parse(String(init?.body)));
      if (boundary === "response") current = false;
      if (boundary === "retry-wait") return new Response(JSON.stringify({ ok: false, description: "Too Many Requests" }), { status: 429 });
      const response = new Response(JSON.stringify({ ok: true, result: true }));
      if (boundary === "parsing") response.text = async () => { current = false; return JSON.stringify({ ok: true, result: true }); };
      return response;
    };
    const client = createTelegramApiClient(() => "123:fixture");
    const direct = createTelegramBridgeApiRuntime({ client: { ...client,
      call(method, body, options) {
        assert.equal(options?.assertAuthority, guard);
        return client.call(method, body, { ...options, sleep: async () => { sleeps++; current = false; } });
      } }, tempDir: "/unused", maxFileSizeBytes: 1, tempFileMaxAgeMs: 1,
      recordRuntimeEvent(_category, error) { diagnostics.push(error); },
    });
    try {
      const run = createTelegramTopicTargetRenamer({ store: f.store, assertAuthority: guard, callApi: direct.call })(f.request);
      if (boundary === "current") assert.equal((await run)?.manualThreadName, "Navigator");
      else if (boundary === "entry") await assert.rejects(run, /Rename recipient revoked/);
      else await assert.rejects(run, { name: "TelegramApiAuthorityError", requestIssued: true });
      assert.deepEqual(requests, boundary === "entry" ? [] : [{ chat_id: 7, message_thread_id: 41, name: "Navigator" }]);
      if (boundary !== "current") assert.deepEqual(f.snapshot(), before);
      assert.equal(sleeps, boundary === "retry-wait" ? 1 : 0);
      assert.equal(diagnostics.length, boundary === "current" || boundary === "entry" ? 0 : 1);
      assert.deepEqual(f.store.getByProfileKey("second"), before.records.find(record => record.instanceId === "second"));
    } finally {
      globalThis.fetch = originalFetch;
      if (family === undefined) delete process.env.PI_TELEGRAM_NETWORK_FAMILY; else process.env.PI_TELEGRAM_NETWORK_FAMILY = family;
    }
  });
}

test("Thread renamer edits the Telegram topic and persists a manual override", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 3000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    threadName: "OldName",
  });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity("/repo");
  assert.ok(workspaceIdentity);
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: -1001, threadId: 42 },
    threadName: "OldName",
    updatedAtMs: 1000,
  });
  const rename = createTelegramTopicTargetRenamer({
    store,
    topicNameTemplate: "Pi {threadName}",
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
  });

  const record = await rename({
    target: { chatId: -1001, threadId: 42 },
    threadName: "  BlueUnit  ",
  });

  assert.equal(record?.threadName, "OldName");
  assert.equal(record?.manualThreadName, "BlueUnit");
  assert.equal(record?.updatedAtMs, 3000);
  assert.equal(store.getWorkspaceBinding("/repo")?.threadName, "OldName");
  assert.equal(store.getWorkspaceBinding("/repo")?.manualThreadName, "BlueUnit");
  assert.deepEqual(calls, [
    {
      method: "editForumTopic",
      body: {
        chat_id: -1001,
        message_thread_id: 42,
        name: "Pi BlueUnit",
      },
    },
  ]);
  const reset = store.clearManualNameByTarget(
    { chatId: -1001, threadId: 42 },
    "A",
  );
  assert.equal(reset?.manualThreadName, undefined);
  assert.equal(reset?.threadName, "OldName");
  assert.equal(store.getWorkspaceBinding("/repo")?.manualThreadName, undefined);
  assert.equal(store.getWorkspaceBinding("/repo")?.displayTitle, "A");
});

test("Workspace rename preserves non-named display titles and fences a concurrent mode switch", async () => {
  for (const mode of ["letters", "directories", "names", "switching"]) {
    const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
    const identity = createTelegramWorkspaceBindingIdentity("/repo")!;
    const target = { chatId: 7, threadId: 42 };
    store.upsert({ profileKey: "cwd:/repo", target, instanceId: "leader", slot: "A",
      threadName: "Anchor", status: "active", createdAtMs: 1, updatedAtMs: 1 });
    store.upsertWorkspaceBinding({ ...identity, target, slot: "A", threadName: "Anchor",
      displayTitle: mode === "letters" ? "A" : mode === "directories" ? "repo_a" : "Anchor", updatedAtMs: 1 });
    const previousTitle = store.getWorkspaceBinding("/repo")?.displayTitle;
    let displayName = mode === "names" || mode === "switching";
    let edits = 0;
    const rename = createTelegramTopicTargetRenamer({
      store, shouldRenameDisplayedTitle: () => displayName,
      async callApi<TResponse>() { edits++; if (mode === "switching") displayName = false; return true as TResponse; },
    });
    const run = rename({ target, threadName: "Navigator", slot: "A" });
    if (mode === "switching") {
      await assert.rejects(run, /display mode changed/);
      assert.equal(store.getWorkspaceBinding("/repo")?.threadName, "Anchor");
    } else {
      assert.equal((await run)?.manualThreadName, "Navigator");
      assert.equal(store.getWorkspaceBinding("/repo")?.displayTitle,
        mode === "names" ? "Navigator" : previousTitle);
      assert.equal(edits, mode === "names" ? 1 : 0);
    }
  }
});

test("Workspace rename cannot cross same-cwd session identity", async () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const first = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-a")!;
  const second = createTelegramWorkspaceBindingIdentity("/repo", 0, "session-b")!;
  const firstTarget = { chatId: 7, threadId: 41 };
  store.upsert({ profileKey: "session-a", target: firstTarget,
    instanceId: "leader", slot: "A", threadName: "Atlas", status: "active",
    createdAtMs: 1, updatedAtMs: 1 });
  store.upsertWorkspaceBinding({ ...first, target: firstTarget, slot: "A",
    threadName: "Atlas", updatedAtMs: 1 });
  store.upsertWorkspaceBinding({ ...second, target: { chatId: 7, threadId: 42 },
    slot: "B", threadName: "Beacon", updatedAtMs: 1 });
  const rename = createTelegramTopicTargetRenamer({
    store,
    shouldRenameDisplayedTitle: () => true,
    async callApi<TResponse>() { return true as TResponse; },
  });
  assert.equal((await rename({ target: firstTarget,
    threadName: "Arrow", slot: "A" }))?.manualThreadName, "Arrow");
  assert.equal(store.getWorkspaceBinding(
    "/repo", "a", "session-a")?.manualThreadName, "Arrow");
  assert.equal(store.getWorkspaceBinding(
    "/repo", "a", "session-b")?.manualThreadName, undefined);
  assert.equal(store.getWorkspaceBinding(
    "/repo", "a", "session-b")?.threadName, "Beacon");
});

test("Workspace target replacement preserves its manual Thread display name", () => {
  const store = createTelegramTopicTargetStore({ path: "/unused/state.json" });
  const identity = createTelegramWorkspaceBindingIdentity("/repo")!;
  store.upsertWorkspaceBinding({
    ...identity,
    target: { chatId: 7, threadId: 41 },
    slot: "A",
    threadName: "Anchor",
    manualThreadName: "wasd_123!?+$@",
    displayTitle: "wasd_123!?+$@",
    updatedAtMs: 1,
  });
  store.upsertWorkspaceBinding({
    ...identity,
    target: { chatId: 7, threadId: 42 },
    slot: "A",
    threadName: "Anchor",
    updatedAtMs: 2,
  });
  const replaced = store.getWorkspaceBinding("/repo");
  assert.deepEqual(replaced?.target, { chatId: 7, threadId: 42 });
  assert.equal(replaced?.manualThreadName, "wasd_123!?+$@");
  assert.equal(replaced?.displayTitle, undefined);
});

test("Thread renamer rejects a name reserved by another Workspace", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  store.upsert({
    profileKey: "cwd:/repo-a",
    target: { chatId: 7, threadId: 42 },
    status: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
    threadName: "Atlas",
  });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity("/repo-b");
  assert.ok(workspaceIdentity);
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 43 },
    threadName: "Cedar",
    updatedAtMs: 1,
  });
  const rename = createTelegramTopicTargetRenamer({
    store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
  });

  assert.equal(
    await rename({
      target: { chatId: 7, threadId: 42 },
      threadName: "Cedar",
    }),
    undefined,
  );
  assert.deepEqual(calls, []);
  assert.equal(store.getByProfileKey("cwd:/repo-a")?.threadName, "Atlas");
});

test("A single-letter display name leaves the Thread slot and generated name unchanged", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 3000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    threadName: "OldName",
    slot: "D",
  });
  const rename = createTelegramTopicTargetRenamer({
    store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return {} as TResponse;
    },
  });

  const renamed = await rename({
    target: { chatId: -1001, threadId: 42 },
    threadName: "T",
    slot: "D",
  });
  assert.equal(renamed?.manualThreadName, "T");
  assert.equal(renamed?.slot, "D");
  assert.equal(renamed?.threadName, "OldName");
  assert.deepEqual(calls, [{
    method: "editForumTopic", body: { chat_id: -1001, message_thread_id: 42, name: "T" },
  }]);
});

test("Thread store preserves thread identity after stale target pruning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-identity-"));
  const path = join(dir, "state.json");
  const calls: unknown[] = [];
  try {
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 3000,
    });
    store.upsert({
      profileKey: "cwd:/repo",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-a" },
      target: { chatId: -1001, threadId: 42 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      threadName: "Axial",
      instanceId: "leader-a",
      slot: "A",
    });
    store.markStaleByTarget(
      { chatId: -1001, threadId: 42 },
      "deleted",
      "manual close",
    );
    await store.persist();

    const reloaded = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 4000,
    });
    await reloaded.load();
    assert.equal(reloaded.getByProfileKey("cwd:/repo"), undefined);
    assert.deepEqual(reloaded.getIdentityByProfileKey("cwd:/repo"), {
      profileKey: "cwd:/repo",
      threadName: "Axial",
      slot: "A",
      updatedAtMs: 1000,
    });
    const provision = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store: reloaded,
      getNowMs: () => 4000,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 77 } as TResponse;
      },
    });

    const result = await provision({
      instanceId: "leader-b",
      owner: { kind: "leader", cwd: "/repo", instanceId: "leader-b" },
      profileKey: "cwd:/repo",
    });
    assert.equal(result.record.threadName, "Axial");
    assert.equal(result.record.slot, "A");
    assert.deepEqual(calls, [
      {
        method: "createForumTopic",
        body: { chat_id: -1001, name: "Axial" },
      },
    ]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread provisioner does not reuse offline target history by profile key", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "offline",
    createdAtMs: 500,
    updatedAtMs: 500,
    threadName: "old",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-b",
    profileKey: "cwd:/repo",
    threadName: "repo",
  });

  assert.equal(result.reused, false);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 99 });
  assert.deepEqual(calls, [
    {
      method: "createForumTopic",
      body: { chat_id: -1001, name: "Atlas" },
    },
  ]);
  assert.equal(store.getByProfileKey("cwd:/repo")?.status, "active");
  assert.equal(store.getByProfileKey("cwd:/repo")?.instanceId, "inst-b");
  assert.equal(store.getByProfileKey("cwd:/repo")?.threadName, "Atlas");
});

test("Thread provisioner restores an active manual follower profile across runtime replacement", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:1234",
    owner: { kind: "manual-follower", instanceId: "1234" },
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "1234:old",
    slot: "C",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "1234:new",
    owner: { kind: "manual-follower", instanceId: "1234" },
    profileKey: "manual:1234",
  });

  assert.equal(result.reused, true);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 42 });
  assert.equal(result.record.instanceId, "1234:new");
  assert.equal(result.record.slot, "C");
  assert.deepEqual(calls, []);
});

test("Thread provisioner allocates a fresh follower slot after stale identity is forgotten", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:1234",
    owner: { kind: "manual-follower", instanceId: "1234" },
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "1234:old",
    slot: "T",
    threadName: "Talon",
  });
  store.markStaleByTarget({ chatId: -1001, threadId: 42 });
  store.forgetIdentityByProfileKey("manual:1234");

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "1234:new",
    owner: { kind: "manual-follower", instanceId: "1234" },
    profileKey: "manual:1234",
  });

  assert.equal(result.reused, false);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 99 });
  assert.equal(result.record.slot, "U");
  assert.notEqual(result.record.threadName, "Talon");
  assert.deepEqual(calls, [
    { method: "createForumTopic", body: { chat_id: -1001, name: "Umber" } },
  ]);
});

test("Thread provisioner restores a named manual follower across runtime replacement", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:1234",
    owner: { kind: "manual-follower", instanceId: "1234" },
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "1234:old",
    slot: "T",
    threadName: "Talon",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "1234:new",
    owner: { kind: "manual-follower", instanceId: "1234" },
    profileKey: "manual:1234",
  });

  assert.equal(result.reused, true);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 42 });
  assert.equal(result.record.slot, "T");
  assert.equal(result.record.threadName, "Talon");
  assert.equal(store.getByProfileKey("manual:1234")?.target.threadId, 42);
  assert.deepEqual(calls, []);
});

test("Thread provisioner reuses the same-runtime active manual follower target", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "manual:1234",
    owner: { kind: "manual-follower", instanceId: "1234" },
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "1234:same",
    slot: "T",
    threadName: "Talon",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "1234:same",
    owner: { kind: "manual-follower", instanceId: "1234" },
    profileKey: "manual:1234",
  });

  assert.equal(result.reused, true);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 42 });
  assert.equal(result.record.slot, "T");
  assert.equal(result.record.threadName, "Talon");
  assert.deepEqual(calls, []);
});

test("Thread provisioner persists pending provision while creating a fresh topic", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-provision-pending-"));
  const path = join(dir, "state.json");
  try {
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    const provision = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store,
      getNowMs: () => 2000,
      getCurrentLeaderEpoch: () => 2000,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        assert.equal(method, "createForumTopic");
        assert.deepEqual(body, { chat_id: -1001, name: "Atlas" });
        assert.deepEqual(store.listPendingProvisions(), [
          {
            id: store.listPendingProvisions()[0]!.id,
            owner: "manual-follower",
            instanceId: "inst-a",
            profileKey: "manual:inst-a",
            threadName: "Atlas",
            slot: "A",
            startedAtMs: 2000,
            leaderEpoch: 2000,
          },
        ]);
        const file = JSON.parse(await readFile(path, "utf8"));
        assert.equal(file.pendingProvisions?.[0]?.slot, "A");
        return { message_thread_id: 77 } as TResponse;
      },
    });

    const result = await provision({
      instanceId: "inst-a",
      profileKey: "manual:inst-a",
    });
    assert.equal(result.reused, false);
    assert.equal(result.record.status, "active");
    assert.deepEqual(store.listPendingProvisions(), []);
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(file.pendingProvisions, []);
    assert.equal(file.threads?.[0]?.target.threadId, 77);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

for (const loss of ["response", "authority"] as const)
test(`Thread provisioner preserves ambiguous creation intent and blocks successor duplication (${loss})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-provision-ambiguous-"));
  const path = join(dir, "state.json");
  let nowMs = 2000;
  try {
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => nowMs,
    });
    let apiCalls = 0;
    const provision = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store,
      getNowMs: () => nowMs,
      async callApi() {
        apiCalls += 1;
        if (loss === "authority") throw new TelegramApiAuthorityError(true);
        throw new TelegramApiCommitUnknownError(
          "createForumTopic",
          new Error("response lost"),
        );
      },
    });

    await assert.rejects(
      () => provision({ instanceId: "inst-a", profileKey: "manual:inst-a" }),
      loss === "authority" ? { name: "TelegramApiAuthorityError", requestIssued: true } : isTelegramApiCommitUnknownError,
    );
    assert.deepEqual(store.listPendingProvisions(), [
      {
        id: store.listPendingProvisions()[0]!.id,
        owner: "manual-follower",
        instanceId: "inst-a",
        profileKey: "manual:inst-a",
        status: "ambiguous",
        threadName: "Atlas",
        slot: "A",
        startedAtMs: 2000,
      },
    ]);

    nowMs = 902001;
    const successor = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store,
      getNowMs: () => nowMs,
      async callApi<TResponse>() {
        apiCalls += 1;
        return { message_thread_id: 99 } as TResponse;
      },
    });
    await assert.rejects(
      () =>
        successor({
          instanceId: "replacement-inst",
          profileKey: "manual:inst-a",
        }),
      /remains ambiguous/,
    );
    assert.equal(apiCalls, 1);
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.equal(file.pendingProvisions?.[0]?.status, "ambiguous");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Explicit connection reset drops only matching unknown creation and preserves targeted recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-connect-reset-"));
  const path = join(dir, "state.json");
  const store = createTelegramTopicTargetStore({ path });
  const pending = { id: "unknown", owner: "manual-follower" as const, instanceId: "old",
    profileKey: "manual:stable", workspaceBindingKey: "old-session-key", status: "ambiguous" as const,
    slot: "A", startedAtMs: 1 };
  try {
    store.upsertPendingProvision(pending);
    store.upsertPendingProvision({ ...pending, id: "other", profileKey: "manual:other", instanceId: "other", slot: "B" });
    store.upsertPendingProvision({ ...pending, id: "targeted", target: { chatId: 7, threadId: 42 }, slot: "C" });
    store.upsertPendingProvision({ ...pending, id: "sidecar", slot: "D" });
    await store.persist();
    await store.capturePendingProvisionRecovery({ ...pending, id: "sidecar", slot: "D" })({ chatId: 7, threadId: 43 });
    const beforeBindings = store.listWorkspaceBindings(), beforeRecords = store.list();
    const events: unknown[] = [];
    const input = { store, owner: "manual-follower" as const, instanceId: "new", profileKey: "manual:stable",
      isCurrent: () => true, recordEvent: (_category: string, message: unknown) => { events.push(message); } };
    await assert.rejects(resetTelegramConnectionProvisioning({ ...input, isCurrent: () => false }), /authority changed/);
    assert.equal(store.listPendingProvisions().length, 4);
    await resetTelegramConnectionProvisioning(input);
    assert.deepEqual(store.listPendingProvisions().map(p => p.id).sort(), ["other", "sidecar", "targeted"]);
    assert.deepEqual(store.listWorkspaceBindings(), beforeBindings);
    assert.deepEqual(store.list(), beforeRecords);
    assert.equal(events.length, 1);
    const reopened = createTelegramTopicTargetStore({ path }); await reopened.load();
    assert.deepEqual(reopened.listPendingProvisions().map(p => p.id).sort(), ["other", "sidecar", "targeted"]);
    await resetTelegramConnectionProvisioning(input);
    assert.equal(events.length, 1, "No additional reset when only known targets remain");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Fresh connect creation IDs cannot alias a late old response under a fixed clock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-connect-attempt-id-"));
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path, getNowMs: () => 1 });
  const provision = createTelegramTopicTargetProvisioner({ topicChatId: 7, store, getNowMs: () => 1,
    async callApi() { throw new TelegramApiCommitUnknownError("createForumTopic", new Error("lost")); } });
  try {
    const request = { instanceId: "owner", profileKey: "manual:stable" };
    await assert.rejects(provision(request), isTelegramApiCommitUnknownError);
    const old = store.listPendingProvisions()[0]!;
    await resetTelegramConnectionProvisioning({ store, owner: "manual-follower", ...request,
      isCurrent: () => true, recordEvent() {} });
    await assert.rejects(provision(request), isTelegramApiCommitUnknownError);
    const fresh = store.listPendingProvisions()[0]!;
    assert.notEqual(fresh.id, old.id);
    assert.equal(await store.capturePendingProvisionRecovery(old)({ chatId: 7, threadId: 44 }), false);
    assert.equal(store.listPendingProvisions()[0]?.target, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Late connection reset completion cannot restore abandoned metadata into a successor", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-connect-reset-generation-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const pending = { id: "old", owner: "leader" as const, instanceId: "old", profileKey: "cwd:/repo",
    status: "ambiguous" as const, startedAtMs: 1 };
  const replacement = { ...pending, id: "new", instanceId: "new" };
  let current = true;
  try {
    store.upsertPendingProvision(pending); await store.persist();
    await assert.rejects(resetTelegramConnectionProvisioning({
      store: { ...store, async resetPendingProvisionForConnect(expected, isCurrent) {
        const result = await store.resetPendingProvisionForConnect(expected, isCurrent);
        current = false;
        store.upsertPendingProvision(replacement);
        return result;
      } },
      owner: "leader", instanceId: "old", profileKey: "cwd:/repo", isCurrent: () => current,
      recordEvent() { assert.fail("No obsolete success notice"); },
    }), /authority changed/);
    assert.deepEqual(store.listPendingProvisions(), [replacement]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Connection reset superseded before publication keeps the original in-memory and durable hold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-connect-reset-before-publication-"));
  const path = join(dir, "state.json"), store = createTelegramTopicTargetStore({ path });
  const pending = { id: "old", owner: "leader" as const, instanceId: "old", profileKey: "cwd:/repo",
    status: "ambiguous" as const, startedAtMs: 1 };
  let current = true;
  try {
    store.upsertPendingProvision(pending); await store.persist();
    await assert.rejects(resetTelegramConnectionProvisioning({
      store: { ...store, async resetPendingProvisionForConnect(expected, isCurrent) {
        const publication = store.resetPendingProvisionForConnect(expected, isCurrent);
        current = false;
        return publication;
      } },
      owner: "leader", instanceId: "old", profileKey: "cwd:/repo", isCurrent: () => current,
      recordEvent() { assert.fail("No obsolete success notice"); },
    }), /authority/);
    assert.deepEqual(store.listPendingProvisions(), [pending]);
    const reopened = createTelegramTopicTargetStore({ path }); await reopened.load();
    assert.deepEqual(reopened.listPendingProvisions(), [pending]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Connection reset publication refusal retains the creation hold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-connect-reset-refused-"));
  let mayPersist = true;
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), canPersist: () => mayPersist });
  const pending = { id: "unknown", owner: "leader" as const, instanceId: "old", profileKey: "cwd:/repo",
    status: "ambiguous" as const, startedAtMs: 1 };
  try {
    store.upsertPendingProvision(pending); await store.persist();
    mayPersist = false;
    await assert.rejects(resetTelegramConnectionProvisioning({ store, owner: "leader", instanceId: "new",
      profileKey: "cwd:/repo", isCurrent: () => true, recordEvent() { assert.fail("No success notice"); } }),
      /publication authority/);
    assert.deepEqual(store.listPendingProvisions(), [pending]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Thread provisioner treats a malformed successful create as commit-unknown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-provision-malformed-"));
  try {
    const store = createTelegramTopicTargetStore({
      path: join(dir, "state.json"),
      getNowMs: () => 2000,
    });
    const provision = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store,
      getNowMs: () => 2000,
      async callApi<TResponse>() {
        return {} as TResponse;
      },
    });

    await assert.rejects(
      () => provision({ instanceId: "inst-a", profileKey: "manual:inst-a" }),
      isTelegramApiCommitUnknownError,
    );
    assert.equal(store.listPendingProvisions()[0]?.status, "ambiguous");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread provisioner fails closed before mutation without leader ownership", async () => {
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets-no-owner.json",
    getNowMs: () => 2000,
  });
  let apiCalls = 0;
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getCurrentLeaderEpoch: () => undefined,
    async callApi<TResponse>() {
      apiCalls += 1;
      return { message_thread_id: 77 } as TResponse;
    },
  });

  await assert.rejects(
    provision({ instanceId: "inst-a", profileKey: "manual:inst-a" }),
    /lost leader ownership \(start\)/,
  );
  assert.equal(apiCalls, 0);
  assert.deepEqual(store.listPendingProvisions(), []);
});

for (const fault of ["released", "profile", "mkdir", "reset", "busy", "lost-ack", "loaded", "conflict"] as const)
test(`Consolidated late creation preserves only original recovery evidence (${fault})`, async () => {
  let armed = false, attempts = 0, creations = 0;
  await withConsolidatedWorkspaceFixture(async f => {
    const ctx = { cwd: "/repo" };
    assert.ok(f.owner.acquire(ctx).ok);
    const store = openConsolidatedTopicStore(f);
    await store.load();
    let before = "";
    const successor = openConsolidatedTopicStore(f);
    const loaded = fault === "loaded" || fault === "conflict";
    const provision = createTelegramTopicTargetProvisioner({ store: { ...store,
      capturePendingProvisionRecovery(pending) {
        const record = store.capturePendingProvisionRecovery(pending);
        return target => {
          const writing = record(target);
          if (fault === "mkdir") { f.scope.profile = "other"; target.threadId = 99; }
          return writing;
        };
      },
    }, topicChatId: 7, getNowMs: () => 1000,
      getCurrentLeaderEpoch: f.owner.getOwnedLeaderEpoch,
      async callApi<T>(method: string) {
        assert.equal(method, "createForumTopic"); creations++;
        if (fault === "reset") assert.ok(await store.resetPendingProvisionForConnect(store.listPendingProvisions()[0]!, () => true));
        f.owner.release();
        if (loaded) {
          assert.ok(f.owner.acquire(ctx).ok);
          await successor.load();
          assert.equal(successor.listPendingProvisions()[0]?.target, undefined);
        }
        before = await readFile(f.rootPath, "utf8");
        if (fault === "profile") f.scope.profile = "other";
        armed = true;
        return { message_thread_id: 77 } as T;
      } });
    const request = { instanceId: "inst-a", profileKey: "manual:inst-a" };
    await assert.rejects(provision(request), fault === "lost-ack" ? /lost recovery ACK/ : /lost leader ownership/);
    armed = false;
    assert.equal(attempts, fault === "busy" ? 2 : 1);
    assert.equal(await readFile(f.rootPath, "utf8"), before);
    assert.equal(existsSync(resolveTelegramWorkspaceProvisionRecoveryPath(f.rootPath, "other", "consolidated")), false);
    if (fault === "reset") {
      assert.equal(existsSync(resolveTelegramWorkspaceProvisionRecoveryPath(f.rootPath, "default", "consolidated")), false);
      assert.equal(creations, 1);
      return;
    }
    f.scope.profile = "default";
    const connect = createTelegramTopicTargetProvisioner({ store: successor, topicChatId: 7, getNowMs: () => 2000,
      getCurrentLeaderEpoch: f.owner.getOwnedLeaderEpoch, async callApi() { assert.fail("No second create"); } });
    if (loaded) {
      const recoveryPath = resolveTelegramWorkspaceProvisionRecoveryPath(f.rootPath, "default", "consolidated");
      const evidence = await readFile(recoveryPath, "utf8");
      await assert.rejects(connect(request), /remains in-flight/);
      await assert.rejects(resetTelegramConnectionProvisioning({ store: successor, owner: "manual-follower", ...request,
        isCurrent: () => true, recordEvent() { assert.fail("Cannot reset a known target"); } }), /provisioning evidence changed/);
      assert.equal(await readFile(f.rootPath, "utf8"), before);
      if (fault === "conflict") {
        const pending = successor.listPendingProvisions()[0]!;
        successor.upsertPendingProvision({ ...pending, target: { chatId: 7, threadId: 88 } });
        await assert.rejects(successor.persist(), /Conflicting Workspace provisioning/);
        assert.ok(successor.removePendingProvision(pending.id));
        await assert.rejects(successor.persist(), /provisioning evidence changed before removal/);
        assert.equal(await readFile(f.rootPath, "utf8"), before);
        assert.equal(await readFile(recoveryPath, "utf8"), evidence);
      }
      await successor.refresh!();
    } else {
      assert.ok(f.owner.acquire(ctx).ok);
      await successor.load();
    }
    assert.deepEqual(successor.listPendingProvisions()[0]?.target, { chatId: 7, threadId: 77 });
    if (fault === "conflict") {
      const known = successor.listPendingProvisions()[0]!;
      successor.upsertPendingProvision(known);
      await successor.persist();
      const recoveryPath = resolveTelegramWorkspaceProvisionRecoveryPath(f.rootPath, "default", "consolidated");
      const conflicting = JSON.parse(await readFile(recoveryPath, "utf8"));
      conflicting[known.id].target.threadId = 88;
      await writeFile(recoveryPath, JSON.stringify(conflicting));
      const canonical = await readFile(f.rootPath, "utf8");
      await assert.rejects(successor.refresh!(), /Conflicting Workspace provisioning/);
      assert.deepEqual(successor.listPendingProvisions()[0]?.target, known.target);
      assert.equal(await readFile(f.rootPath, "utf8"), canonical);
      assert.deepEqual(JSON.parse(await readFile(recoveryPath, "utf8")), conflicting);
      assert.equal(creations, 1);
      return;
    }
    const reused = await connect(request);
    assert.ok(reused.reused);
    assert.deepEqual(reused.target, { chatId: 7, threadId: 77 });
    assert.equal(creations, 1);
  }, "leader", (path, run, options) => {
    if (!armed) return withTelegramRuntimeStateTransaction(path, run, options);
    attempts++;
    assert.equal(options?.attempts, 1);
    if (fault === "busy" && attempts === 1) return withTelegramRuntimeStateTransaction(path, () => withTelegramRuntimeStateTransaction(path, run, options));
    const value = withTelegramRuntimeStateTransaction(path, run, options);
    if (fault === "lost-ack") throw new TelegramFileTransactionBusyError("lost recovery ACK");
    return value;
  });
});

for (const role of ["leader", "manual-follower"] as const)
for (const dirty of [false, true])
test(`Explicit connect reconciles a late target without losing local changes (${role}, dirty=${dirty})`, async () => {
  const { ensureTelegramLeaderThreadBinding } = await import("../lib/sync.ts");
  const { createTelegramBusFollowerTargetProvisioner } = await import("../lib/bus-leader.ts");
  await withConsolidatedWorkspaceFixture(async f => {
    const ctx = { cwd: "/repo" }, sessionId = "session", instanceId = "successor";
    assert.ok(f.owner.acquire(ctx).ok);
    const prior = openConsolidatedTopicStore(f);
    await prior.load();
    const profileKey = role === "leader" ? "cwd:/repo" : "manual:stable";
    const pending = { id: "late", owner: role, instanceId: "previous", profileKey,
      workspaceBindingKey: createTelegramWorkspaceBindingIdentity(ctx.cwd, 0, sessionId)!.bindingKey,
      slot: "B", threadName: "Boreal", startedAtMs: 1, leaderEpoch: f.owner.getOwnedLeaderEpoch()! };
    prior.upsertPendingProvision(pending);
    await prior.persist();
    const record = prior.capturePendingProvisionRecovery(pending);
    f.owner.release();
    assert.ok(f.owner.acquire(ctx).ok);
    const store = openConsolidatedTopicStore(f);
    await store.load();
    assert.equal(store.listPendingProvisions()[0]?.target, undefined);
    if (dirty) store.setBotState({ threadMode: "enabled" });
    await record({ chatId: 7, threadId: 42 });
    const calls: string[] = [];
    const deps = { getAllowedUserId: () => 7, getCurrentLeaderEpoch: f.owner.getOwnedLeaderEpoch, topicTargetStore: store,
      async callApi<T>(method: string) { calls.push(method); return true as T; } };
    if (dirty) {
      const baseline = await readFile(f.rootPath, "utf8");
      await withTelegramRuntimeStateTransaction(f.rootPath, () => assert.rejects(store.load(), TelegramFileTransactionBusyError));
      assert.equal(store.listPendingProvisions()[0]?.target, undefined);
      assert.equal(store.getBotState().threadMode, "enabled");
      assert.equal(await readFile(f.rootPath, "utf8"), baseline);
    }
    if (role === "leader") {
      const result = await ensureTelegramLeaderThreadBinding({ ...deps, ...ctx, instanceId, sessionId,
        forceFreshUnnamed: true, explicitReconnect: true, recordEvent() {} });
      assert.equal(result?.target.threadId, 42);
    } else {
      const provision = createTelegramBusFollowerTargetProvisioner({ ...deps, getSyncState: () => ({}), setSyncState() {}, recordRuntimeEvent() {} });
      const result = await provision({ ...ctx, sessionId, instanceId, profileKey, connectedAtMs: 1000 }, { recoverConnection: true });
      assert.equal(result?.threadId, 42);
    }
    assert.ok(!calls.includes("createForumTopic") && !calls.includes("deleteForumTopic"));
    const disk = openConsolidatedTopicStore(f);
    await disk.load();
    assert.equal(disk.getWorkspaceBindingByTarget({ chatId: 7, threadId: 42 }, sessionId)?.slot, "B");
    assert.deepEqual(disk.listPendingProvisions(), []);
    if (dirty) assert.equal(disk.getBotState().threadMode, "enabled");
  });
});

for (const edit of ["slot", "binding", "replacement"] as const)
test(`Late target cannot follow a local pending identity edit (${edit})`, async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    assert.ok(f.owner.acquire({ cwd: "/repo" }).ok);
    const store = openConsolidatedTopicStore(f);
    await store.load();
    const pending = { id: "original", owner: "leader" as const, instanceId: "previous", slot: "A", startedAtMs: 1,
      workspaceBindingKey: createTelegramWorkspaceBindingIdentity("/repo", 0, "session")!.bindingKey };
    store.upsertPendingProvision(pending);
    await store.persist();
    const before = await readFile(f.rootPath, "utf8");
    const late = store.capturePendingProvisionRecovery(pending);
    const edited = { ...pending, ...(edit === "slot" ? { slot: "B" } : edit === "binding"
      ? { workspaceBindingKey: createTelegramWorkspaceBindingIdentity("/other", 0, "other")!.bindingKey } : { id: "replacement" }) };
    if (edit === "replacement") store.removePendingProvision(pending.id);
    store.upsertPendingProvision(edited);
    const target = { chatId: 7, threadId: 42 };
    assert.equal(await late(target), false, "Do not project a late receipt into the edited operation");
    if (edit === "replacement") await store.load();
    else await assert.rejects(store.load(), /Conflicting Workspace provisioning identity/);
    assert.equal(store.listPendingProvisions()[0]?.target, undefined);
    if (edit !== "replacement") {
      store.upsertPendingProvision({ ...edited, target, status: "ambiguous" });
      await assert.rejects(store.load(), /Conflicting Workspace provisioning identity/);
    }
    await assert.rejects(store.persist(), /provisioning identity|evidence changed before removal/);
    assert.equal(await readFile(f.rootPath, "utf8"), before);
    const fresh = openConsolidatedTopicStore(f);
    await fresh.load();
    const [recovered] = fresh.listPendingProvisions();
    assert.deepEqual(recovered?.target, target);
    assert.equal(recovered?.id, pending.id);
    assert.equal(recovered?.slot, pending.slot);
    assert.equal(recovered?.workspaceBindingKey, pending.workspaceBindingKey);
  });
});

test("Dirty Workspace load cannot import a late target after a concurrent canonical change", async () => {
  await withConsolidatedWorkspaceFixture(async f => {
    assert.ok(f.owner.acquire({ cwd: "/repo" }).ok);
    const writer = openConsolidatedTopicStore(f), stale = openConsolidatedTopicStore(f);
    await writer.load();
    const pending = { id: "late", owner: "leader" as const, instanceId: "previous", slot: "A", startedAtMs: 1 };
    writer.upsertPendingProvision(pending);
    await writer.persist();
    await stale.load();
    stale.setBotState({ threadMode: "enabled" });
    writer.setBotState({ threadMode: "disabled" });
    await writer.persist();
    await writer.capturePendingProvisionRecovery(pending)({ chatId: 7, threadId: 42 });
    await assert.rejects(stale.load(), /canonical snapshot changed/);
    assert.equal(stale.listPendingProvisions()[0]?.target, undefined);
    assert.equal(stale.getBotState().threadMode, "enabled");
    await assert.rejects(stale.persist(), /canonical snapshot changed/);
  });
});

test("Thread provisioner preserves its intent and stops binding after create loses ownership", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-provision-epoch-loss-"),
  );
  const path = join(dir, "state.json");
  let currentEpoch: number | undefined = 1;
  try {
    const store = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 2000,
    });
    const provision = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store,
      getNowMs: () => 2000,
      getCurrentLeaderEpoch: () => currentEpoch,
      async callApi<TResponse>() {
        currentEpoch = undefined;
        return { message_thread_id: 77 } as TResponse;
      },
    });

    await assert.rejects(
      provision({ instanceId: "inst-a", profileKey: "manual:inst-a" }),
      /lost leader ownership/,
    );
    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.listPendingProvisions(), [
      {
        id: store.listPendingProvisions()[0]!.id,
        owner: "manual-follower",
        instanceId: "inst-a",
        profileKey: "manual:inst-a",
        status: "ambiguous",
        threadName: "Atlas",
        slot: "A",
        target: { chatId: -1001, threadId: 77 },
        startedAtMs: 2000,
        leaderEpoch: 1,
      },
    ]);
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.equal(file.pendingProvisions?.[0]?.leaderEpoch, 1);
    assert.deepEqual(file.threads, []);

    currentEpoch = 2;
    const successorStore = createTelegramTopicTargetStore({
      path,
      getNowMs: () => 3000,
    });
    await successorStore.load();
    let successorApiCalls = 0;
    const successor = createTelegramTopicTargetProvisioner({
      topicChatId: -1001,
      store: successorStore,
      getNowMs: () => 3000,
      getCurrentLeaderEpoch: () => currentEpoch,
      async callApi<TResponse>() {
        successorApiCalls += 1;
        return { message_thread_id: 99 } as TResponse;
      },
    });
    const recovered = await successor({
      instanceId: "replacement-inst",
      profileKey: "manual:inst-a",
    });
    assert.equal(recovered.reused, true);
    assert.deepEqual(recovered.target, { chatId: -1001, threadId: 77 });
    assert.equal(successorApiCalls, 0);
    assert.deepEqual(successorStore.listPendingProvisions(), []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Post-create recovery preserves the acknowledged title with or without a starting record", async () => {
  for (const failStatus of ["starting", "active"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-provision-post-create-fail-"));
    const path = join(dir, "state.json");
    try {
      const store = createTelegramTopicTargetStore({ path, getNowMs: () => 2000 });
      const identity = store.claimWorkspaceIdentity("/repo/extensions", "inst-a")!;
      const request = { instanceId: "inst-a", profileKey: "manual:inst-a",
        workspaceBindingKey: identity.bindingKey, workspaceCwd: identity.cwd };
      let creations = 0;
      const provision = createTelegramTopicTargetProvisioner({
        topicChatId: -1001, getNowMs: () => 2000,
        store: { ...store, upsert(record) {
          if (record.status === failStatus) throw new Error("binding persist failed");
          return store.upsert(record);
        } },
        resolveInitialWorkspaceDisplayTitle: () => "extensions",
        async callApi<TResponse>(method: string, body: Record<string, unknown>) {
          assert.equal(method, "createForumTopic");
          assert.equal(body.name, "extensions");
          creations++;
          return { message_thread_id: 88 } as TResponse;
        },
      });
      await assert.rejects(provision(request), /binding persist failed/);
      const restored = createTelegramTopicTargetStore({ path, getNowMs: () => 3000 });
      await restored.load();
      assert.deepEqual(restored.listPendingProvisions(), [{
        id: store.listPendingProvisions()[0]!.id, owner: "manual-follower", instanceId: "inst-a",
        profileKey: "manual:inst-a", workspaceBindingKey: identity.bindingKey,
        threadName: "Atlas", displayTitle: "extensions",
        slot: "A", target: { chatId: -1001, threadId: 88 }, startedAtMs: 2000,
      }]);
      const recover = createTelegramTopicTargetProvisioner({
        topicChatId: -1001, store: restored, getNowMs: () => 3000,
        resolveInitialWorkspaceDisplayTitle() { throw new Error("must not reproject an acknowledged title"); },
        async callApi() { throw new Error("must not recreate the acknowledged target"); },
      });
      await assert.rejects(recover({ ...request, instanceId: "successor",
        workspaceBindingKey: createTelegramWorkspaceBindingIdentity(identity.cwd, 0, "other-session")!.bindingKey,
      }), /unfinished Thread creation does not match this session/);
      assert.equal(restored.listPendingProvisions().length, 1, "Foreign resume never consumes creation evidence");
      const recovered = await recover(request);
      assert.equal(recovered.reused, true);
      assert.equal(recovered.displayTitle, "extensions", failStatus);
      assert.equal(recovered.record.threadName, "Atlas");
      assert.deepEqual(recovered.target, { chatId: -1001, threadId: 88 });
      assert.equal(restored.listPendingProvisions().length, 1,
        "Creation evidence remains until the exact Workspace commit");
      await store.load();
      const committed = commitTelegramWorkspaceProvisionBinding({
        store, instanceId: request.instanceId, profileKey: request.profileKey,
        binding: { ...identity, target: recovered.target, slot: recovered.record.slot,
          threadName: recovered.record.threadName, updatedAtMs: 3000 },
      });
      assert.equal(committed.displayTitle, "extensions");
      assert.deepEqual(store.listPendingProvisions(), []);
      assert.equal(JSON.parse(await readFile(path, "utf8")).pendingProvisions.length, 1,
        "The caller still owns durable settlement");
      await store.persist();
      const settled = createTelegramTopicTargetStore({ path });
      await settled.load();
      assert.equal(settled.getWorkspaceBinding(identity.cwd)?.displayTitle, "extensions");
      assert.deepEqual(settled.listPendingProvisions(), []);
      assert.equal(creations, 1);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
});

test("Deleted creation evidence cannot resurrect a pending target, while closed and cleanup targets stay protected", async () => {
  for (const scenario of ["active-deleted", "pending-deleted", "legacy-deleted", "closed", "cleanup"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-pending-invalidation-"));
    try {
      const store = createTelegramTopicTargetStore({ path: join(dir, "state.json"), getNowMs: () => 2000 });
      const identity = store.claimWorkspaceIdentity("/repo/extensions", "inst-a")!;
      const request = { instanceId: "inst-a", profileKey: "manual:inst-a",
        workspaceBindingKey: identity.bindingKey, workspaceCwd: identity.cwd };
      let creations = 0;
      const provision = createTelegramTopicTargetProvisioner({
        topicChatId: 7, store: { ...store, upsert(record) {
          if (scenario === "pending-deleted" && creations === 1) throw new Error("post-create failure");
          return store.upsert(record);
        } },
        getNowMs: () => 2000, resolveInitialWorkspaceDisplayTitle: () => "extensions",
        async callApi<TResponse>() { return { message_thread_id: 41 + ++creations } as TResponse; },
      });
      if (scenario === "pending-deleted") await assert.rejects(provision(request), /post-create failure/);
      else await provision(request);
      const retained = store.listPendingProvisions()[0]!;
      assert.equal(store.markStaleByTarget({ chatId: 8, threadId: 42 }, "deleted"), false);
      assert.equal(store.listPendingProvisions().length, 1);
      if (scenario === "cleanup") {
        store.upsertPendingCleanup({ id: "cleanup", owner: "manual-follower", instanceId: "inst-a",
          profileKey: request.profileKey, target: { chatId: 7, threadId: 42 },
          runtimeGeneration: "inst-a:1", requestedAtMs: 2000 });
      } else {
        assert.equal(store.markStaleByTarget({ chatId: 7, threadId: 42 },
          scenario === "closed" ? "closed" : "deleted"), true);
        if (scenario === "legacy-deleted") store.upsertPendingProvision(retained);
      }
      await store.persist();
      if (scenario === "closed" || scenario === "cleanup") {
        assert.throws(() => commitTelegramWorkspaceProvisionBinding({
          store, instanceId: request.instanceId, profileKey: request.profileKey,
          binding: { ...identity, target: { chatId: 7, threadId: 42 }, updatedAtMs: 2000 },
          displayTitle: "extensions",
        }), /requires reconciliation/);
        assert.equal(store.getWorkspaceBinding(identity.cwd), undefined);
        assert.deepEqual(store.listPendingProvisions(), [retained]);
        await assert.rejects(provision(request), /requires reconciliation/);
        assert.deepEqual(store.listPendingProvisions(), [retained]);
        assert.equal(creations, 1);
      } else {
        const replacement = await provision(request);
        assert.equal(replacement.reused, false);
        assert.deepEqual(replacement.target, { chatId: 7, threadId: 43 });
        assert.equal(replacement.displayTitle, "extensions");
        assert.equal(creations, 2);
        assert.equal(store.listPendingProvisions().some((entry) => entry.target?.threadId === 42), false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Thread provisioner creates forum topics without retrying non-idempotent requests", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(
      method: string,
      body: Record<string, unknown>,
      options?: unknown,
    ) {
      calls.push({ method, body, options });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  await provision({
    instanceId: "instance-a",
    profileKey: "manual:instance-a",
  });

  assert.deepEqual(calls, [
    {
      method: "createForumTopic",
      body: { chat_id: -1001, name: "Atlas" },
      options: { maxAttempts: 1 },
    },
  ]);
});

test("Thread provisioner rejects slotless fresh targets at global capacity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-provision-capacity-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  for (const [index, slot] of Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ").entries()) {
    const identity = createTelegramWorkspaceBindingIdentity(`/retained/${index}`);
    assert.ok(identity);
    store.upsertWorkspaceBinding({
      ...identity,
      target: { chatId: 7, threadId: 100 + index },
      slot,
      updatedAtMs: index + 1,
    });
  }
  let apiCalls = 0;
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 7,
    store,
    async callApi<TResponse>() {
      apiCalls += 1;
      return { message_thread_id: 900 } as TResponse;
    },
  });
  try {
    await assert.rejects(provision({
      instanceId: "legacy-follower",
      owner: { kind: "manual-follower", instanceId: "legacy-follower" },
      profileKey: "manual:legacy-follower",
    }), /Telegram Workspace slot reservation is unavailable/u);
    assert.equal(apiCalls, 0);
    assert.equal(store.list().length, 0);
    assert.equal(store.listPendingProvisions().length, 0);
    assert.equal(store.listWorkspaceBindings().length, 26);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread provisioner skips names reserved by dormant Workspaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-workspace-name-"));
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const workspaceIdentity = createTelegramWorkspaceBindingIdentity("/repo/old");
  assert.ok(workspaceIdentity);
  store.upsertWorkspaceBinding({
    ...workspaceIdentity,
    target: { chatId: 7, threadId: 41 },
    threadName: "Cedar",
    slot: "C",
    updatedAtMs: 1,
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 7,
    store,
    getNowMs: () => 2000,
    getRandom: () => 0,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 42 } as TResponse;
    },
  });
  try {
    const result = await provision({
      instanceId: "new",
      owner: { kind: "manual-follower", instanceId: "new" },
      profileKey: "manual:new",
      preferredSlot: "C",
    });
    assert.equal(result.record.slot, "A");
    assert.equal(result.record.threadName, "Atlas");
    assert.deepEqual(calls, [
      {
        method: "createForumTopic",
        body: { chat_id: 7, name: "Atlas" },
      },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thread provisioner creates a new topic for new or stale profiles", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
  });
  store.upsert({
    profileKey: "cwd:/repo",
    target: { chatId: -1001, threadId: 42 },
    status: "stale",
    createdAtMs: 500,
    updatedAtMs: 1000,
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    topicNameTemplate: "Pi {threadName} {instanceId}",
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-c",
    profileKey: "cwd:/repo",
    threadName: "repo",
  });

  assert.equal(result.reused, false);
  assert.deepEqual(result.target, { chatId: -1001, threadId: 77 });
  assert.deepEqual(calls, [
    {
      method: "createForumTopic",
      body: { chat_id: -1001, name: "Pi Atlas inst-c" },
    },
  ]);
  assert.deepEqual(store.getByProfileKey("cwd:/repo"), {
    profileKey: "cwd:/repo",
    owner: { kind: "leader", cwd: "/repo" },
    target: { chatId: -1001, threadId: 77 },
    status: "active",
    createdAtMs: 2000,
    updatedAtMs: 2000,
    threadName: "Atlas",
    instanceId: "inst-c",
    slot: "A",
  });
});

test("Thread provisioner reuses current instance target before claiming another topic", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "topic:1:41",
    target: { chatId: 1, threadId: 41 },
    status: "active",
    createdAtMs: 900,
    updatedAtMs: 900,
    instanceId: "inst-c",
    slot: "B",
  });
  store.upsert({
    profileKey: "topic:1:42",
    target: { chatId: 1, threadId: 42 },
    status: "pending",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    slot: "C",
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 1,
    store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-c",
    profileKey: "manual:inst-c",
  });

  assert.equal(result.reused, true);
  assert.deepEqual(result.target, { chatId: 1, threadId: 41 });
  assert.deepEqual(calls, []);
  assert.equal(store.getByProfileKey("topic:1:42")?.status, "pending");
});

test("Thread provisioner claims pending topic before creating a new one", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "topic:1:42",
    target: { chatId: 1, threadId: 42 },
    status: "pending",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    slot: "C",
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 1,
    store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-c",
    profileKey: "manual:inst-c",
  });

  assert.equal(result.reused, true);
  assert.deepEqual(result.target, { chatId: 1, threadId: 42 });
  assert.deepEqual(calls, []);
  assert.equal(store.getByProfileKey("topic:1:42")?.status, "active");
  assert.equal(store.getByProfileKey("topic:1:42")?.instanceId, "inst-c");
});

test("Thread provisioner ignores inactive history before creating a new one", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "cwd:/leader",
    target: { chatId: 1, threadId: 1 },
    status: "offline",
    createdAtMs: 500,
    updatedAtMs: 500,
    slot: "A",
  });
  store.upsert({
    profileKey: "topic:1:42",
    target: { chatId: 1, threadId: 42 },
    status: "offline",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    slot: "B",
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 1,
    store,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-b",
    profileKey: "manual:inst-b",
    threadName: "Blue Beacon",
  });

  assert.equal(result.reused, false);
  assert.deepEqual(result.target, { chatId: 1, threadId: 77 });
  assert.deepEqual(calls, [
    { method: "createForumTopic", body: { chat_id: 1, name: "Atlas" } },
  ]);
  assert.equal(store.getByProfileKey("manual:inst-b")?.status, "active");
  assert.equal(store.getByProfileKey("manual:inst-b")?.instanceId, "inst-b");
  assert.equal(store.getByProfileKey("manual:inst-b")?.threadName, "Atlas");
  assert.equal(store.getByProfileKey("cwd:/leader"), undefined);
});

test("Thread provisioner does not claim inactive slot with a live owner", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 2000,
  });
  store.upsert({
    profileKey: "topic:1:42",
    target: { chatId: 1, threadId: 42 },
    status: "offline",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    slot: "B",
  });
  store.upsert({
    profileKey: "manual:live-b",
    target: { chatId: 1, threadId: 43 },
    status: "active",
    createdAtMs: 1100,
    updatedAtMs: 1100,
    instanceId: "live-b",
    slot: "B",
  });
  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: 1,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 77 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-c",
    profileKey: "manual:inst-c",
  });

  assert.equal(result.reused, false);
  assert.deepEqual(result.target, { chatId: 1, threadId: 77 });
  assert.equal(store.getByProfileKey("topic:1:42"), undefined);
});

test("Thread provisioner assigns follower slot after active leader slot", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "cwd:/leader",
    owner: { kind: "leader", cwd: "/leader" },
    target: { chatId: -1001, threadId: 1 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    instanceId: "leader-a",
    slot: "A",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "follower-b",
    owner: { kind: "manual-follower", instanceId: "follower-b" },
    profileKey: "manual:follower-b",
    threadName: "Follower",
  });

  assert.equal(result.record.slot, "B");
  assert.deepEqual(calls, [
    { method: "createForumTopic", body: { chat_id: -1001, name: "Beacon" } },
  ]);
});

test("Thread provisioner assigns monotonic slots to new topics", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "cwd:/a",
    target: { chatId: -1001, threadId: 1 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    threadName: "first",
    slot: "A",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    topicNameTemplate: "{slot} {threadName}",
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "inst-b",
    profileKey: "cwd:/b",
    threadName: "second",
  });

  assert.equal(result.record.slot, "B");
  assert.deepEqual(calls, [
    {
      method: "createForumTopic",
      body: { chat_id: -1001, name: "B Beacon" },
    },
  ]);
  assert.equal(store.getByProfileKey("cwd:/b")?.slot, "B");
});

test("Thread provisioner assigns fresh baked names from visible thread-name sequence", async () => {
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: "/tmp/unused-telegram-targets.json",
    getNowMs: () => 1000,
  });
  store.upsert({
    profileKey: "cwd:/leader",
    target: { chatId: -1001, threadId: 42 },
    status: "active",
    createdAtMs: 500,
    updatedAtMs: 500,
    threadName: "Dune",
    slot: "E",
  });

  const provision = createTelegramTopicTargetProvisioner({
    topicChatId: -1001,
    store,
    getNowMs: () => 2000,
    getRandom: () => 0,
    async callApi<TResponse>(method: string, body: Record<string, unknown>) {
      calls.push({ method, body });
      return { message_thread_id: 99 } as TResponse;
    },
  });

  const result = await provision({
    instanceId: "follower",
    owner: { kind: "manual-follower", instanceId: "follower" },
    profileKey: "manual:follower",
  });

  assert.equal(store.getByProfileKey("cwd:/leader")?.slot, "E");
  assert.equal(result.record.slot, "F");
  assert.equal(result.record.threadName, "Falcon");
  assert.deepEqual(calls, [
    { method: "createForumTopic", body: { chat_id: -1001, name: "Falcon" } },
  ]);
});

test("Thread helpers resolve the current instance record from preferred target or active instance", () => {
  const records = [
    {
      profileKey: "leader:old",
      target: { chatId: 7, threadId: 10 },
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "old",
    },
    {
      profileKey: "manual:follower",
      target: { chatId: 7, threadId: 11 },
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "current",
    },
  ];

  assert.equal(
    findCurrentTelegramInstanceThreadRecord({
      records,
      instanceId: "current",
      preferredTarget: { chatId: 7, threadId: 10 },
    })?.profileKey,
    "leader:old",
  );
  assert.equal(
    findCurrentTelegramInstanceThreadRecord({
      records,
      instanceId: "current",
      preferredTarget: { chatId: 7, threadId: 99 },
    })?.profileKey,
    "manual:follower",
  );
  assert.equal(
    findCurrentTelegramInstanceThreadRecord({ records, instanceId: "current" })
      ?.profileKey,
    "manual:follower",
  );
});

test("Thread identity resolver keeps status and prompt on registered local metadata", () => {
  const staleRecord = {
    profileKey: "cwd:/repo",
    target: { chatId: 100, threadId: 42 },
    status: "active" as const,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    instanceId: "old-leader",
    slot: "D",
    threadName: "Dune",
  };
  const follower = {
    target: { chatId: 100, threadId: 42 },
    slot: "J",
    threadName: "Juno",
  };

  assert.deepEqual(
    resolveTelegramInstanceThreadIdentity({ follower, record: staleRecord }),
    {
      target: { chatId: 100, threadId: 42 },
      slot: "J",
      threadName: "Juno",
    },
  );
  assert.deepEqual(
    resolveTelegramInstanceThreadIdentity({
      target: { chatId: 100, threadId: 42 },
      follower,
      record: staleRecord,
    }),
    {
      target: { chatId: 100, threadId: 42 },
      slot: "J",
      threadName: "Juno",
    },
  );
});

test("Leader thread state runtime owns target identity transitions", () => {
  const state = createTelegramLeaderThreadStateRuntime();
  assert.equal(state.getTarget(), undefined);
  state.set({
    target: { chatId: 7, threadId: 11 },
    slot: "C",
    threadName: "Cedar",
  });
  assert.deepEqual(state.getIdentity(), {
    target: { chatId: 7, threadId: 11 },
    slot: "C",
    threadName: "Cedar",
  });
  state.clear();
  assert.equal(state.getIdentity(), undefined);
});

test("Leader target notifications observe committed moves without renewing unchanged display metadata", () => {
  const observed: Array<{ chatId: number; threadId?: number } | undefined> = [];
  const state = createTelegramLeaderThreadStateRuntime({ onTargetChanged() { const target = state.getTarget(); observed.push(target && { ...target }); } });
  state.clear(); state.set({ target: { chatId: 7, threadId: 11 }, slot: "C", threadName: "Cedar" });
  state.set({ target: { chatId: 7, threadId: 11 }, slot: "D", threadName: "Delta" });
  state.set({ target: { chatId: 7, threadId: 12 } }); state.set({ target: { chatId: 7, threadId: 11 } });
  state.clear(); state.clear();
  assert.deepEqual(observed, [{ chatId: 7, threadId: 11 }, { chatId: 7, threadId: 12 }, { chatId: 7, threadId: 11 }, undefined]);
});

test("Current-thread assembly owns preferred-target order and status identity", () => {
  let followerDisplayTitle: string | undefined;
  let activeTarget: { chatId: number; threadId: number } | undefined = {
    chatId: 7,
    threadId: 12,
  };
  const records = [
    {
      profileKey: "active",
      target: activeTarget,
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "current",
      slot: "A",
      threadName: "Aspen",
    },
  ];
  const assembly = createTelegramCurrentThreadAssembly({
    instanceId: "current",
    listRecords: () => records,
    getActiveTurnTarget: () => activeTarget,
    getFollowerTarget: () => ({ chatId: 7, threadId: 11 }),
    isFollowerRegistered: () => true,
    getFollowerSlot: () => "C",
    getFollowerThreadName: () => "Cedar",
    getFollowerDisplayTitle: () => followerDisplayTitle,
    listWorkspaceBindings: () => [
      { ...createTelegramWorkspaceBindingIdentity("/repo")!, target: { chatId: 7, threadId: 11 },
        threadName: "Cedar", slot: "C", displayTitle: "stale-disk-title", updatedAtMs: 1 },
      { ...createTelegramWorkspaceBindingIdentity("/other")!, target: { chatId: 7, threadId: 55 },
        threadName: "Oak", slot: "O", displayTitle: "other", updatedAtMs: 1 },
      { ...createTelegramWorkspaceBindingIdentity("/moved")!, target: { chatId: 7, threadId: 66 },
        threadName: "Pine", slot: "P", updatedAtMs: 1 },
    ],
    resolveAutomaticDisplayTitle: (binding) => `auto:${binding.threadName}`,
    getLeaderIdentity: () => ({
      target: { chatId: 7, threadId: 10 },
      slot: "L",
      threadName: "Lumen",
    }),
    getLeaderTarget: () => ({ chatId: 7, threadId: 10 }),
    status: {
      getThreadMode: () => "enabled",
      isBusPollingStarted: () => false,
      listFollowers: () => [],
      listReservations: () => [],
      listSyncObservations: () => [],
      getLeaderSocketPath: () => "/tmp/leader.sock",
      getFollowerSocketPath: () => "/tmp/follower.sock",
      getTransportKind: () => "socket",
    },
  });

  assert.equal(assembly.current.findRecord()?.threadName, "Aspen");
  activeTarget = undefined;
  assert.deepEqual(assembly.current.getIdentity(), {
    target: { chatId: 7, threadId: 11 },
    slot: "C",
    threadName: "Cedar",
  });
  assert.equal(assembly.status.getBusRole(), "follower");
  assert.equal(assembly.status.getInstanceThreadName(), "Cedar");
  assert.equal(assembly.getDisplayTitle({ chatId: 7, threadId: 11 }), undefined);
  assert.equal(assembly.getDisplayTitle({ chatId: 7, threadId: 55 }), "other", "An acknowledged title wins");
  assert.equal(assembly.getDisplayTitle({ chatId: 7, threadId: 66 }), "auto:Pine",
    "A binding whose tab has no acknowledged title shows its display-mode title, not its generated name");
  assert.equal(assembly.getDisplayTitle({ chatId: 8, threadId: 55 }), undefined);
  followerDisplayTitle = "repo_c";
  assert.equal(assembly.getDisplayTitle({ chatId: 7, threadId: 11 }), "repo_c");
  assert.equal(assembly.current.getIdentity().threadName, "repo_c");
  assert.equal(assembly.status.getInstanceThreadName(), "repo_c");
  assert.equal(assembly.status.getLocalBus().followerThreadName, "repo_c");
  assert.equal(assembly.current.getRestorationIdentity().threadName, "Cedar");
});

test("Current-instance thread runtime owns record and live identity selection", () => {
  const records = [
    {
      profileKey: "manual:follower",
      owner: { kind: "manual-follower" as const, instanceId: "current" },
      target: { chatId: 7, threadId: 11 },
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "current",
      slot: "B",
      threadName: "Beacon",
    },
  ];
  let registered = false;
  const runtime = createTelegramCurrentInstanceThreadRuntime({
    instanceId: "current",
    listRecords: () => records,
    getPreferredTarget: () => ({ chatId: 7, threadId: 11 }),
    getFollower: () => ({
      registered,
      target: { chatId: 7, threadId: 11 },
      slot: "C",
      threadName: "Cedar",
    }),
    getLeader: () => undefined,
  });

  assert.equal(runtime.findRecord()?.threadName, "Beacon");
  assert.equal(runtime.getRecord(), undefined);
  assert.deepEqual(runtime.getRestorationIdentity(), {
    target: { chatId: 7, threadId: 11 },
    slot: "B",
    threadName: "Beacon",
  });
  registered = true;
  assert.equal(runtime.getRecord()?.threadName, "Beacon");
  assert.deepEqual(runtime.getIdentity(), {
    target: { chatId: 7, threadId: 11 },
    slot: "C",
    threadName: "Cedar",
  });
});

test("Thread status runtime owns bus and identity projections", () => {
  const runtime = createTelegramThreadStatusProjectionRuntime({
    getThreadMode: () => "enabled",
    isBusPollingStarted: () => false,
    isFollowerRegistered: () => true,
    listFollowers: () => [],
    listRecords: () => [],
    listReservations: () => [],
    listSyncObservations: () => [],
    getLeaderSocketPath: () => "/tmp/leader.sock",
    getFollowerSocketPath: () => "/tmp/follower.sock",
    getTransportKind: () => "socket",
    getFollowerTarget: () => ({ chatId: 7, threadId: 11 }),
    getFollowerSlot: () => "C",
    getFollowerThreadName: () => "Cedar",
    getCurrentIdentity: () => ({ slot: "C", threadName: "Cedar" }),
  });

  assert.equal(runtime.getBusRole(), "follower");
  assert.equal(runtime.getInstanceSlot(), "C");
  assert.equal(runtime.getInstanceThreadName(), "Cedar");
  assert.deepEqual(runtime.getLocalBus(), {
    leaderSocketPath: "/tmp/leader.sock",
    leaderTransport: "socket",
    followerSocketPath: "/tmp/follower.sock",
    followerTransport: "socket",
    followerRegistered: true,
    followerTarget: { chatId: 7, threadId: 11 },
    followerSlot: "C",
    followerThreadName: "Cedar",
  });
});

test("Thread helpers project thread state for status without entrypoint mapping", () => {
  const records = [
    {
      profileKey: "manual:follower",
      target: { chatId: 7, threadId: 11 },
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "current",
      slot: "B",
      threadName: "Beacon",
      syncStatus: "open" as const,
      lastReconcileAction: "probe",
    },
    {
      profileKey: "manual:legacy",
      target: { chatId: 7, threadId: 13 },
      status: "active" as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      instanceId: "legacy",
      slot: "O",
      threadName: "Follower",
    },
  ];

  assert.deepEqual(
    listTelegramThreadStatusFollowers({
      followers: [
        {
          instanceId: "current",
          cwd: "/repo",
          lastHeartbeatMs: 5,
          target: { chatId: 7, threadId: 11 },
        },
        {
          instanceId: "legacy",
          lastHeartbeatMs: 6,
          target: { chatId: 7, threadId: 13 },
        },
      ],
      records,
    }),
    [
      {
        instanceId: "current",
        cwd: "/repo",
        lastHeartbeatMs: 5,
        target: { chatId: 7, threadId: 11 },
        slot: "B",
        threadName: "Beacon",
        status: "active",
      },
      {
        instanceId: "legacy",
        cwd: undefined,
        lastHeartbeatMs: 6,
        target: { chatId: 7, threadId: 13 },
        slot: "O",
        threadName: "Orbit",
        status: "active",
      },
    ],
  );
  assert.deepEqual(listTelegramThreadStatusTargets(records), [
    {
      instanceId: "current",
      status: "active",
      target: { chatId: 7, threadId: 11 },
      slot: "B",
      threadName: "Beacon",
      syncStatus: "open",
      lastSyncObservedAtMs: undefined,
      lastSyncProbeAtMs: undefined,
      lastSyncError: undefined,
      lastReconcileAction: "probe",
    },
    {
      instanceId: "legacy",
      status: "active",
      target: { chatId: 7, threadId: 13 },
      slot: "O",
      threadName: "Orbit",
      syncStatus: undefined,
      lastSyncObservedAtMs: undefined,
      lastSyncProbeAtMs: undefined,
      lastSyncError: undefined,
      lastReconcileAction: undefined,
    },
  ]);
  assert.deepEqual(
    listTelegramThreadStatusReservations([
      {
        target: { chatId: 7, threadId: 12 },
        slot: "C",
        reason: "startup",
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ]),
    [
      {
        target: { chatId: 7, threadId: 12 },
        slot: "C",
        reason: "startup",
        instanceId: undefined,
        expiresAtMs: undefined,
        lastReconcileAction: undefined,
      },
    ],
  );
  assert.deepEqual(
    listTelegramThreadStatusObservations([
      {
        target: { chatId: 7, threadId: 13 },
        syncStatus: "closed",
        observedAtMs: 9,
      },
    ]),
    [
      {
        target: { chatId: 7, threadId: 13 },
        syncStatus: "closed",
        observedAtMs: 9,
        instanceId: undefined,
        slot: undefined,
        lastSyncError: undefined,
        lastReconcileAction: undefined,
      },
    ],
  );
});

test("Thread helpers extract thread targets from Bot API bodies", () => {
  assert.deepEqual(
    getTelegramTargetFromApiBody({ chat_id: "-1001", message_thread_id: "42" }),
    { chatId: -1001, threadId: 42 },
  );
  assert.equal(getTelegramTargetFromApiBody({ chat_id: -1001 }), undefined);
  assert.equal(
    getTelegramTargetFromApiBody({ chat_id: -1001, message_thread_id: "x" }),
    undefined,
  );
});

test("Bot API Threaded Mode unavailable helper detects disabled thread support", () => {
  assert.equal(
    isTelegramTopicModeUnavailableError(
      new Error(
        "Telegram API createForumTopic failed: HTTP 400: Bad Request: not a forum",
      ),
    ),
    true,
  );
  assert.equal(
    isTelegramTopicModeUnavailableError(
      new Error(
        "Telegram API createForumTopic failed: HTTP 400: Bad Request: topics are disabled",
      ),
    ),
    true,
  );
  assert.equal(
    isTelegramTopicModeUnavailableError(new Error("network failed")),
    false,
  );
});

test("Thread stale error helper detects deleted or missing topics", () => {
  assert.equal(
    isTelegramTopicTargetStaleError(
      new Error(
        "Telegram API sendMessage failed: HTTP 400: Bad Request: message thread not found",
      ),
    ),
    true,
  );
  assert.equal(
    isTelegramTopicTargetStaleError(
      new Error(
        "Telegram API editForumTopic failed: HTTP 400: Bad Request: TOPIC_ID_INVALID",
      ),
    ),
    true,
  );
  assert.equal(
    isTelegramTopicTargetStaleError(new Error("network failed")),
    false,
  );
});

test("Own bus topic provisioner assigns a leader topic through the common provisioner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-own-topic-"));
  const calls: unknown[] = [];
  const events: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent(category, message, details) {
        events.push({ category, message, details });
      },
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 11 },
      slot: "A",
      threadName: "Atlas",
      reused: false,
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
    ]);
    assert.equal(store.getByProfileKey("cwd:/repo")?.status, "active");
    assert.equal(
      events.some(
        (event) =>
          (event as { details?: { phase?: string } }).details?.phase ===
          "leader-topic",
      ),
      true,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Previous-leader cleanup cannot invalidate or reserve a target rebound during close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-rebound-leader-"));
  const store = createTelegramTopicTargetStore({ path: join(dir, "state.json") });
  const old = { profileKey: "leader:old", owner: { kind: "leader" as const, instanceId: "old" }, target: { chatId: 7, threadId: 10 }, instanceId: "old", status: "active" as const, createdAtMs: 1, updatedAtMs: 1, slot: "A" };
  const calls: string[] = [];
  try {
    store.upsert(old);
    store.upsert({ profileKey: "manual:new", owner: { kind: "manual-follower", instanceId: "new" }, target: { chatId: 7, threadId: 12 }, instanceId: "new", status: "active", createdAtMs: 1, updatedAtMs: 1, slot: "C" });
    await store.persist();
    await provisionOwnBusTopic({
      getAllowedUserId: () => 7, instanceId: "new", cwd: "/repo", store,
      callApi: async <T>(method: string) => {
        calls.push(method);
        if (method === "closeForumTopic") store.upsert({ ...old, instanceId: "replacement", updatedAtMs: 2 });
        return { message_thread_id: 99 } as T;
      },
      recordEvent: () => {},
    });
    assert.deepEqual(calls, ["closeForumTopic"]);
    assert.equal(store.list().find((record) => record.target.threadId === 10)?.instanceId, "replacement");
    assert.equal(store.listReservations().some((record) => record.target.threadId === 10), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Own bus topic provisioner cleans previous leader before reusing promoted follower topic", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-own-topic-promoted-cleanup-"),
  );
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "leader:old",
      owner: { kind: "leader", instanceId: "old" },
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 900,
      updatedAtMs: 900,
      instanceId: "old",
      slot: "A",
    });
    store.upsert({
      profileKey: "manual:follower-c",
      owner: { kind: "manual-follower", instanceId: "follower-c" },
      target: { chatId: 7, threadId: 12 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "follower-c",
      slot: "C",
      threadName: "Compas",
    });
    await store.persist();
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "follower-c",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 99 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 12 },
      slot: "C",
      threadName: "Compas",
      reused: true,
    });
    assert.deepEqual(
      calls.map((call) => call.method),
      ["closeForumTopic", "deleteForumTopic"],
    );
    assert.equal(store.getByProfileKey("leader:old"), undefined);
    assert.equal(store.listReservations()[0]?.slot, "A");
    assert.equal(
      store.listReservations()[0]?.reason,
      "previous-process-cleaned-without-visible-probe",
    );
    assert.equal(
      store.getActiveByInstanceId("follower-c")?.threadName,
      "Compas",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Own bus topic provisioner reuses promoted follower topic", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-own-topic-promoted-follower-"),
  );
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "manual:follower-c",
      owner: { kind: "manual-follower", instanceId: "follower-c" },
      target: { chatId: 7, threadId: 12 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: "follower-c",
      slot: "C",
      threadName: "Compas",
    });
    await store.persist();
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "follower-c",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 99 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 12 },
      slot: "C",
      threadName: "Compas",
      reused: true,
    });
    assert.deepEqual(calls, []);
    assert.equal(
      store.getActiveByInstanceId("follower-c")?.threadName,
      "Compas",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Own bus topic provisioner restores a promoted leader session handoff", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "pi-telegram-own-topic-promoted-reload-"),
  );
  const path = join(dir, "telegram-targets.json");
  const store = createTelegramTopicTargetStore({ path });
  const calls: unknown[] = [];
  try {
    store.upsert({
      profileKey: "manual:stable-follower",
      owner: { kind: "manual-follower", instanceId: "stable-follower" },
      target: { chatId: 7, threadId: 12 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      instanceId: `${process.pid}:old-session`,
      slot: "C",
      threadName: "Cinder",
    });
    await store.persist();
    setTelegramLeaderSessionHandoff({
      pid: process.pid,
      instanceId: `${process.pid}:old-session`,
      createdAtMs: Date.now(),
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 12 },
      slot: "C",
      threadName: "Cinder",
    });

    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: `${process.pid}:replacement-session`,
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 99 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 12 },
      slot: "C",
      threadName: "Cinder",
      reused: true,
    });
    assert.deepEqual(calls, []);
    assert.equal(getTelegramLeaderSessionHandoff(), undefined);
    const restored = createTelegramTopicTargetStore({ path });
    await restored.load();
    assert.equal(restored.list().length, 1);
    assert.deepEqual(restored.list()[0]?.owner, {
      kind: "leader",
      cwd: "/repo",
      instanceId: `${process.pid}:replacement-session`,
    });
    assert.equal(restored.list()[0]?.threadName, "Cinder");
  } finally {
    setTelegramLeaderSessionHandoff(undefined);
    await rm(dir, { force: true, recursive: true });
  }
});

test("Own bus topic provisioner does not claim pending follower topics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-own-topic-pending-"));
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "topic:7:10",
      target: { chatId: 7, threadId: 10 },
      status: "pending",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "B",
    });
    await store.persist();
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 11 },
      slot: "C",
      threadName: "Cedar",
      reused: false,
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Cedar" } },
    ]);
    assert.equal(store.getByProfileKey("topic:7:10")?.status, "pending");
    assert.deepEqual(store.getByProfileKey("cwd:/repo")?.target, {
      chatId: 7,
      threadId: 11,
    });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Own bus topic provisioner ignores non-current offline history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-own-topic-stale-"));
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "offline",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "A",
    });
    await store.persist();
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 11 },
      slot: "A",
      threadName: "Atlas",
      reused: false,
    });
    assert.deepEqual(calls, [
      { method: "createForumTopic", body: { chat_id: 7, name: "Atlas" } },
    ]);
    assert.deepEqual(store.getByProfileKey("cwd:/repo")?.target, {
      chatId: 7,
      threadId: 11,
    });
    assert.equal(store.getByProfileKey("cwd:/repo")?.status, "active");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Own bus topic provisioner reuses a current topic without visible startup probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-own-topic-no-probe-"));
  const calls: unknown[] = [];
  const store = createTelegramTopicTargetStore({
    path: join(dir, "telegram-targets.json"),
    getNowMs: () => 2000,
  });
  try {
    store.upsert({
      profileKey: "cwd:/repo",
      target: { chatId: 7, threadId: 10 },
      status: "active",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "A",
      threadName: "Atlas",
    });
    await store.persist();
    const result = await provisionOwnBusTopic({
      getAllowedUserId: () => 7,
      instanceId: "leader-a",
      cwd: "/repo",
      store,
      async callApi<TResponse>(method: string, body: Record<string, unknown>) {
        calls.push({ method, body });
        return { message_thread_id: 11 } as TResponse;
      },
      recordEvent() {},
    });
    assert.deepEqual(result, {
      target: { chatId: 7, threadId: 10 },
      slot: "A",
      threadName: "Atlas",
      reused: true,
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(store.getByProfileKey("cwd:/repo")?.target, {
      chatId: 7,
      threadId: 10,
    });
    assert.equal(store.getByProfileKey("cwd:/repo")?.syncStatus, "open");
    assert.equal(
      store.getByProfileKey("cwd:/repo")?.lastReconcileAction,
      "leader-startup-skip-probe",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("Thread store persists only current state statuses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-threads-"));
  const path = join(dir, "telegram-targets.json");
  try {
    const store = createTelegramTopicTargetStore({ path });
    store.upsert({
      profileKey: "topic:1:42",
      target: { chatId: 1, threadId: 42 },
      status: "pending",
      createdAtMs: 1000,
      updatedAtMs: 1000,
      slot: "C",
      syncStatus: "unknown",
      lastSyncObservedAtMs: 1300,
      lastSyncProbeAtMs: 1400,
      lastSyncError: "probe skipped",
      lastReconcileAction: "startup-skip",
    });
    store.upsert({
      profileKey: "topic:1:43",
      target: { chatId: 1, threadId: 43 },
      status: "starting",
      createdAtMs: 1000,
      updatedAtMs: 1100,
      slot: "D",
    });
    store.upsert({
      profileKey: "topic:1:44",
      target: { chatId: 1, threadId: 44 },
      status: "failed",
      createdAtMs: 1000,
      updatedAtMs: 1200,
      slot: "E",
      lastError: "spawn failed",
    });
    await store.persist();

    const loaded = createTelegramTopicTargetStore({ path });
    await loaded.load();
    const record = loaded.getByProfileKey("topic:1:42");
    assert.ok(record);
    assert.equal(record.status, "pending");
    assert.equal(record.slot, "C");
    assert.equal(record.target.chatId, 1);
    assert.equal(record.target.threadId, 42);
    assert.equal(record.syncStatus, "unknown");
    assert.equal(record.lastSyncObservedAtMs, 1300);
    assert.equal(record.lastSyncProbeAtMs, 1400);
    assert.equal(record.lastSyncError, "probe skipped");
    assert.equal(record.lastReconcileAction, "startup-skip");
    assert.equal(loaded.getByProfileKey("topic:1:43")?.status, "starting");
    assert.equal(loaded.getByProfileKey("topic:1:44"), undefined);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});


test("Production Restore storage resolver separates profiles and refuses foreign token evidence", async () => {
  await fixture(async ({ request, auth, path }) => {
    let profile: string | undefined;
    let token: string | undefined = "fixture:token";
    let beforePublish = () => {};
    const threadStore = createTelegramTopicTargetStore({ path: () => profile ? `${path}.${profile}` : path,
      commitPersist(commit) { beforePublish(); commit(); return true; } });
    const resolve = createTelegramWorkspaceRestoreResolver({ getProfileName: () => profile, getBotToken: () => token,
      agentDir: dirname(path), threadStore });
    const first = resolve()!;
    assert.equal(resolve(), first);
    assert.deepEqual(first.listLiveRebindings(), []);
    assert.ok(await first.commitLiveRebind(request, recipient("leader"), auth));
    profile = "other";
    const other = resolve()!;
    assert.notEqual(other, first);
    assert.deepEqual(other.listLiveRebindings(), []);
    assert.equal(first.listLiveRebindings()[0]?.request.operationId, request.operationId);
    const original = first.listLiveRebindings()[0]!;
    assert.equal(first.advanceLiveRebind(original, "release", auth), undefined, "a retained handle cannot publish under another active profile");
    profile = undefined;
    assert.deepEqual(resolve()!.listLiveRebindings(), first.listLiveRebindings());
    beforePublish = () => { token = "fixture:switched"; };
    assert.equal(first.advanceLiveRebind(original, "release", auth), undefined, "token scope is checked inside owner-fenced publication");
    assert.deepEqual(first.listLiveRebindings(), [original]);
    token = "fixture:replacement";
    assert.throws(() => resolve()!.listLiveRebindings(), /foreign Workspace Restore evidence/);
    token = undefined;
    assert.equal(resolve(), undefined);
  });
});

for (const role of ["leader", "follower"] as const) {
  test(`Live Rebind with all 26 slots occupied preserves the slot and every other binding (${role})`, async () => {
    await fixture(async ({ store, open, threads, request, auth }) => {
      for (let index = 1; index < 26; index++) {
        threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity(`/repo/${index}`, index, `session-${index}`)!,
          target: { chatId: 7, threadId: 100 + index }, slot: String.fromCharCode(65 + index), threadName: `Thread ${index}`,
          journalBindingKeys: [`manual:${index}`], journalBindingsComplete: true, updatedAtMs: 1 });
      }
      const others = threads.listWorkspaceBindings().filter(value => value.slot !== "A");
      assert.equal(threads.listWorkspaceBindings().length, 26);
      const relocated = (await store.commitLiveRebind(request, recipient(role), auth))!;
      assert.equal(relocated.phase, "rebound");
      const after = open().listLiveRebindings();
      assert.deepEqual(after, [relocated]);
      const bindings = threads.listWorkspaceBindings();
      assert.equal(bindings.length, 26, "relocation neither allocates nor evicts a slot");
      assert.deepEqual(bindings.find(value => value.slot === "A")?.target, { chatId: 7, threadId: 42 });
      assert.deepEqual(bindings.filter(value => value.slot !== "A"), others, "unrelated bindings are untouched");
      assert.deepEqual(await open().commitLiveRebind(request, recipient(role), auth), relocated, "a duplicate commit reconciles read-only");
      assert.equal(threads.listWorkspaceBindings().length, 26);
    }, role);
  });
}

for (const role of ["leader", "follower"] as const) {
  for (const boundary of ["after-write-before-rename", "after-rename"] as const) {
    test(`Atomic Live Rebind has no half-commit across restart (${role}, ${boundary})`, async () => {
      let armed = true, publications = 0;
      await fixture(async ({ store, open, threads, request, auth, path }) => {
        const before = await readFile(path, "utf8");
        if (boundary === "after-write-before-rename") await assert.rejects(store.commitLiveRebind(request, recipient(role), auth), /publication/);
        else assert.equal((await store.commitLiveRebind(request, recipient(role), auth))?.phase, "rebound");
        const committed = boundary === "after-rename";
        const cold = createTelegramTopicTargetStore({ path });
        await cold.load();
        assert.equal(cold.listWorkspaceBindings()[0]?.target.threadId, committed ? 42 : 10);
        assert.equal(open().listLiveRebindings().length, committed ? 1 : 0);
        if (!committed) assert.equal(await readFile(path, "utf8"), before);
        armed = false;
        assert.equal((await open({ threadStore: cold }).commitLiveRebind(request, recipient(role), auth))?.phase, "rebound");
        assert.equal(publications, 1, "only one complete publication, even after a lost reply");
        await threads.load();
        assert.equal(threads.listWorkspaceBindings()[0]?.target.threadId, 42);
      }, role, { onPublicationBoundary(at) {
        if (at === "after-rename") publications += 1;
        if (armed && at === boundary) throw new Error("publication failed or ACK lost");
      } });
    });
  }
}

test("Live Rebind fences reused authority across deferred publication", async () => {
  await fixture(async ({ store, threads, request, auth, path }) => {
    const before = await readFile(path, "utf8");
    auth.isCurrent = () => false;
    assert.equal(await store.commitLiveRebind(request, recipient("leader"), auth), undefined);
    auth.isCurrent = () => true;
    const committing = store.commitLiveRebind(request, recipient("leader"), auth);
    auth.executor.leaderEpoch = "changed";
    assert.equal(await committing, undefined);
    assert.deepEqual(store.listLiveRebindings(), []);
    assert.equal(threads.listWorkspaceBindings()[0]?.target.threadId, 10);
    assert.equal(await readFile(path, "utf8"), before);
  });
});

test("Live Rebind does not return authority after committed publication loses ownership", async () => {
  await fixture(async ({ store, open, threads, request, auth }) => {
    let current = true;
    auth.isCurrent = () => current;
    const changing = open({ onPublicationBoundary(at) { if (at === "after-rename") current = false; } });
    assert.equal(await changing.commitLiveRebind(request, recipient("leader"), auth), undefined);
    assert.equal(store.listLiveRebindings()[0]?.phase, "rebound");
    assert.equal(threads.listWorkspaceBindings()[0]?.target.threadId, 42);
  });
});

test("Workspace exposes neither raw mutation nor legacy Restore execution and settlement grants", async () => {
  await fixture(async ({ store }) => {
    for (const removed of ["read", "update", "relocate", "issueRouting", "recordSourceAcceptance",
      "recordSourceSettlement", "issueCleanup", "recordCleanup", "retire", "retireAbandoned",
      "commit", "adopt", "issueRecipient", "confirmReady", "confirmInspectedReady"]) {
      assert.equal(removed in store, false, removed);
    }
  });
});

test("Live Rebind never fabricates a missing operation from matching canonical targets", async () => {
  await fixture(async ({ store, threads, request, auth }) => {
    threads.upsertWorkspaceBinding({ ...request.binding, target: request.target });
    threads.upsert({ ...request.owner, target: request.target });
    await threads.persist();
    assert.equal(await store.commitLiveRebind(request, recipient("leader"), auth), undefined);
    assert.deepEqual(store.listLiveRebindings(), []);
  });
});

test("Live Rebind snapshots are detached from caller inputs and results", async () => {
  await fixture(async ({ store, request, auth }) => {
    const original = structuredClone(request);
    const prepared = (await store.commitLiveRebind(request, recipient("leader"), auth))!;
    request.source.updateIds.push(102);
    request.binding.journalBindingKeys!.push("mutated");
    prepared.request.owner.target.threadId = 99;
    assert.deepEqual(store.listLiveRebindings()[0]?.request, original);
    assert.equal(await store.commitLiveRebind(request, recipient("leader"), auth), undefined);
  });
});

const temporarySource = { journalBindingKey: "all-journal", updateId: 300 };
const temporaryToken = "a".repeat(32);

test("Temporary Thread reservation is durable, single-attempt and slot-free", async () => {
  await fixture(async ({ store, threads, auth, path }) => {
    const slots = structuredClone(threads.listWorkspaceBindings().map(value => value.slot));
    const reserved = store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!;
    assert.equal(reserved.reserved, true);
    assert.equal(reserved.entry.phase, "creating");
    assert.equal(reserved.entry.target, undefined);
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(cold.listWorkspaceBindings().map(value => value.slot), slots, "a temporary tab consumes no slot");
    const before = await readFile(path, "utf8");
    const again = store.reserveTemporaryThread(temporarySource, "b".repeat(32), { ...auth, executor: { instanceId: "next", leaderEpoch: "next" } })!;
    assert.deepEqual(again, { reserved: false, entry: reserved.entry }, "an existing source entry never licenses another creation");
    assert.equal(store.reserveTemporaryThread(temporarySource, temporaryToken, { ...auth, operatorUserId: 8 }), undefined);
    assert.equal(store.reserveTemporaryThread({ ...temporarySource, updateId: 301 }, temporaryToken, auth), undefined, "tokens stay unique");
    assert.equal(store.reserveTemporaryThread(temporarySource, "not-a-token", auth)?.reserved, false);
    assert.equal(await readFile(path, "utf8"), before, "refusals and duplicates never write");
    assert.equal(store.acknowledgeTemporaryThread(reserved.entry, { chatId: 8, threadId: 55 }, auth), undefined, "a tab belongs to the operator chat");
    assert.throws(() => store.acknowledgeTemporaryThread(reserved.entry, { chatId: 7, threadId: 10 }, auth),
      /Protected temporary Thread target conflict/, "a bound Workspace target cannot become a temporary tab");
    assert.equal(await readFile(path, "utf8"), before);
    const created = store.acknowledgeTemporaryThread(reserved.entry, { chatId: 7, threadId: 55 }, auth)!;
    assert.equal(created.phase, "created");
    assert.deepEqual(created.target, { chatId: 7, threadId: 55 });
    assert.equal(store.acknowledgeTemporaryThread(created, { chatId: 7, threadId: 56 }, auth), undefined, "a created entry never reopens");
    assert.equal(store.acknowledgeTemporaryThread(reserved.entry, { chatId: 7, threadId: 56 }, auth), undefined, "stale evidence cannot acknowledge");
    const restarted = createTelegramTopicTargetStore({ path }); await restarted.load();
    const reopened = restarted.workspaceRestore({ profileName: "default", tokenSha256: "a".repeat(64), getNowMs: () => 1000 });
    assert.deepEqual(reopened.listTemporaryThreads(), [created]);
    assert.deepEqual(reopened.reserveTemporaryThread(temporarySource, temporaryToken, auth), { reserved: false, entry: created });
  });
});

for (const protection of ["none", "binding", "record", "reservation", "provision", "authority-before-rename"] as const) {
  test(`Implicit temporary registration checks canonical ownership before publication (${protection})`, async () => {
    await fixture(async ({ store, open, threads, auth, path }) => {
      const target = { chatId: 7, threadId: 55 }, input = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [300] };
      if (protection === "binding") threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!,
        target, slot: "B", updatedAtMs: 1000 });
      if (protection === "record") threads.upsert({ profileKey: "manual:other", instanceId: "other", target, slot: "B",
        status: "active", createdAtMs: 1, updatedAtMs: 1 });
      if (protection === "reservation") threads.reserveThread({ target, slot: "B", reason: "replacement", createdAtMs: 1, updatedAtMs: 1 });
      if (protection === "provision") threads.upsertPendingProvision({ id: "p", instanceId: "other", owner: "manual-follower", target,
        startedAtMs: 1, expiresAtMs: 2 });
      await threads.persist();
      const before = await readFile(path, "utf8"), bindings = threads.listWorkspaceBindings();
      let current = true;
      const registration = protection === "authority-before-rename" ? open({ onPublicationBoundary(boundary) {
        if (boundary === "after-write-before-rename") current = false;
      } }) : store;
      const entry = registration.registerImplicitTemporaryThread(input, target, temporaryToken, { ...auth, isCurrent: () => current });
      if (protection === "none") {
        assert.equal(entry?.phase, "created"); assert.deepEqual(entry?.target, target); assert.deepEqual(entry?.inputs, [input]);
        assert.equal(entry?.cleanupIssued, undefined, "Observation does not issue deletion");
        assert.deepEqual(open().listTemporaryThreads(), [entry]);
        const recorded = await readFile(path, "utf8");
        assert.equal(store.registerImplicitTemporaryThread(input, target, "b".repeat(32), auth), undefined, "Target/source reuse is not another grant");
        assert.equal(await readFile(path, "utf8"), recorded);
      } else {
        assert.equal(entry, undefined); assert.equal(await readFile(path, "utf8"), before);
      }
      assert.deepEqual(threads.listWorkspaceBindings(), bindings, "Registration never changes Workspace ownership or slots");
    });
  });
}

for (const scenario of ["clear", "duplicate", "missing", "partial", "wrong-owner", "wrong-key", "wrong-id", "wrong-target", "no-origin", "changed-digest", "relative-path", "authority-after-read", "executor-drift", "generation-drift", "proof-before-rename", "proof-after-rename", "claim-before-rename", "authority-before-rename", "lost-reply", "binding", "record", "reservation", "provision", "unlocated-provision", "claim", "warm-binding", "warm-record", "caller-data"] as const)
test(`Cancelled orphan registration is an original-scope unissued intent (${scenario})`, async () => {
  await fixture(async ({ store, open, threads, auth, path }) => {
    const input = { journalBindingKey: "orphan-source", updateIds: [300, 301] }, target = { chatId: 7, threadId: 55 };
    if (scenario === "binding") threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!, target, slot: "B", updatedAtMs: 1 });
    if (scenario === "record") threads.upsert({ profileKey: "manual:other", instanceId: "other", target, status: "active", slot: "B", createdAtMs: 1, updatedAtMs: 1 });
    if (scenario === "reservation") threads.reserveThread({ target, slot: "B", reason: "replacement", createdAtMs: 1, updatedAtMs: 1 });
    if (scenario === "provision" || scenario === "unlocated-provision") threads.upsertPendingProvision({ id: "other", instanceId: "other", owner: "manual-follower", ...(scenario === "provision" ? { target } : {}), startedAtMs: 1, expiresAtMs: 2000 });
    if (scenario === "claim") assert.ok(threads.claimWorkspaceIdentity("/new", "new"));
    await threads.persist();
    const before = await readFile(path, "utf8");
    if (scenario === "warm-binding") threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/warm", 0, "warm")!, target, slot: "B", updatedAtMs: 1 });
    if (scenario === "warm-record") threads.upsert({ profileKey: "manual:warm", instanceId: "warm", target, status: "active", createdAtMs: 1, updatedAtMs: 1 });
    let current = true, proofAvailable = true, calls = 0;
    const authority = { ...auth, executor: { ...auth.executor }, sessionGeneration: 4, isCurrent: () => current };
    const registration = open({ onPublicationBoundary(boundary) {
      if (scenario === "proof-before-rename" && boundary === "after-write-before-rename" || scenario === "proof-after-rename" && boundary === "after-rename") proofAvailable = false;
      if (scenario === "claim-before-rename" && boundary === "after-write-before-rename") assert.ok(threads.claimWorkspaceIdentity("/new-at-publication", "new-at-publication"));
      if (scenario === "authority-before-rename" && boundary === "after-write-before-rename") current = false;
      if (scenario === "lost-reply" && boundary === "after-rename") throw new Error("Fixture lost publication reply");
    } });
    const inspect = (id: number) => {
      calls++;
      if (!proofAvailable || scenario === "missing" || scenario === "partial" && id === 301) return undefined;
      if (scenario === "authority-after-read") current = false;
      if (scenario === "executor-drift") authority.executor.instanceId = "changed";
      if (scenario === "generation-drift") authority.sessionGeneration++;
      if (scenario === "caller-data") { input.updateIds.push(999); target.threadId = 66; }
      return { journalBindingKey: scenario === "wrong-key" ? "foreign" : "orphan-source", updateId: scenario === "wrong-id" ? id + 1 : id,
        operatorAuthorityId: scenario === "wrong-owner" ? "telegram-owner:8" : "telegram-owner:7",
        retainedPath: scenario === "relative-path" ? "relative-original.json" : join(dirname(path), `original-${id}.json`),
        ...(scenario === "no-origin" ? {} : { originalTarget: { chatId: 7, threadId: scenario === "wrong-target" ? 56 : 55,
          messageId: id, sourceSha256: (scenario === "changed-digest" && calls > 2 ? "b" : "a").repeat(64) } }) };
    };
    let result: ReturnType<typeof store.registerCancelledOrphanThread>;
    if (scenario === "lost-reply") assert.throws(() => registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect), /lost publication reply/u);
    else result = registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect);
    const committed = ["clear", "duplicate", "caller-data", "proof-after-rename", "lost-reply"].includes(scenario);
    const retained = open().listTemporaryThreads()[0];
    if (!committed) { assert.equal(result, undefined); assert.equal(retained, undefined); assert.equal(await readFile(path, "utf8"), before); return; }
    assert.ok(retained); assert.equal(retained.phase, "orphan-cancelled");
    assert.deepEqual(retained.inputs, [{ journalBindingKey: "orphan-source", updateIds: [300, 301] }]);
    assert.deepEqual(retained.cancelledInputs, retained.inputs); assert.deepEqual(retained.target, { chatId: 7, threadId: 55 });
    assert.equal(retained.orphanCancellation?.sessionGeneration, 4); assert.deepEqual(retained.orphanCancellation?.executor, auth.executor);
    assert.equal(retained.orphanCancellation?.originals.length, 2);
    assert.equal(retained.forwardProtocol, undefined); assert.equal(retained.cleanupIssued, undefined);
    if (scenario === "proof-after-rename" || scenario === "lost-reply") assert.equal(result, undefined); else assert.deepEqual(result, retained);
    const bytes = await readFile(path, "utf8");
    assert.equal(store.adoptTemporaryThread(retained, { ...auth, executor: { instanceId: "new", leaderEpoch: "new" } }), undefined);
    assert.equal(store.acknowledgeTemporaryThread(retained, { chatId: 7, threadId: 55 }, auth), undefined);
    assert.equal(store.issueTemporaryThreadCleanup(retained, auth), undefined);
    assert.equal(store.recordTemporaryThreadForwardIssued(retained, retained.inputs![0]!, auth), undefined);
    assert.equal(store.retireTemporaryThread(retained, auth), undefined);
    assert.equal(store.isTemporaryThreadCleanupCurrent(retained, auth), false);
    if (scenario === "duplicate") {
      assert.deepEqual(registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect), retained);
      assert.equal(registration.registerCancelledOrphanThread(input, target, "b".repeat(32), authority, inspect), undefined);
      assert.equal(registration.registerCancelledOrphanThread(input, target, temporaryToken, { ...authority, sessionGeneration: 5 }, inspect), undefined);
    }
    assert.equal(await readFile(path, "utf8"), bytes, "Duplicates and every legacy grant path are read-only refusals");
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads(), [retained]);
    assert.deepEqual(cold.getWorkspaceReaderRequirements(), { preDispatchRebind: false, cancelledOrphanIntent: true, cancelledOrphanCleanup: false, bindingEviction: false });
    assert.equal(await readFile(path, "utf8"), bytes, "Cold codec requirement observation never repairs or upgrades the snapshot");
  });
});

for (const layout of ["standalone", "consolidated"] as const)
test(`Workspace reader requirements share one strict canonical snapshot (${layout})`, async () => {
  await withLiveRebindStoreFixture("leader", layout, async f => {
    assert.deepEqual(f.threads.getWorkspaceReaderRequirements(), { preDispatchRebind: false, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false });
    assert.ok(await f.store.commitLiveRebind(f.request, recipient("leader"), f.auth, { holdInput: true }));
    const input = { journalBindingKey: "orphan-source", updateIds: [300] }, target = { chatId: 7, threadId: 55 };
    assert.ok(f.store.registerCancelledOrphanThread(input, target, temporaryToken, { ...f.auth, sessionGeneration: 1 }, id => ({
      journalBindingKey: input.journalBindingKey, updateId: id, operatorAuthorityId: "telegram-owner:7", retainedPath: join(dirname(f.path), "original.json"),
      originalTarget: { ...target, messageId: 11, sourceSha256: "a".repeat(64) },
    })));
    const before = await readFile(f.path, "utf8");
    const cold = createTelegramTopicTargetStore({ path: f.path, telegramProfile: "default",
      ...(layout === "consolidated" ? { consolidated: { captureAuthority: () => undefined, publishIfOwned: () => ({ committed: false as const }) } } : {}) });
    assert.deepEqual(cold.getWorkspaceReaderRequirements(), { preDispatchRebind: true, cancelledOrphanIntent: true, cancelledOrphanCleanup: false, bindingEviction: false });
    assert.equal(await readFile(f.path, "utf8"), before, "Cold mixed-reader observation changes no canonical bytes or ownership");
  });
});

test("Cancelled orphan intent cannot reserve a target against a legal replacement binding", async () => {
  await fixture(async ({ store, open, threads, auth, path }) => {
    const input = { journalBindingKey: "orphan-source", updateIds: [300] }, target = { chatId: 7, threadId: 55 };
    const entry = store.registerCancelledOrphanThread(input, target, temporaryToken, { ...auth, sessionGeneration: 1 }, id => ({
      journalBindingKey: input.journalBindingKey, updateId: id, operatorAuthorityId: "telegram-owner:7", retainedPath: join(dirname(path), "original.json"),
      originalTarget: { ...target, messageId: 11, sourceSha256: "a".repeat(64) },
    }))!;
    assert.ok(entry); assert.deepEqual(open().inspectTemporaryThreadTarget(entry, auth), { kind: "unbound" });
    threads.upsertPendingProvision({ id: "later-provision", instanceId: "later", owner: "manual-follower", target, startedAtMs: 1 });
    await threads.persist();
    assert.deepEqual(open().inspectTemporaryThreadTarget(entry, auth), { kind: "unknown" }, "A legal provisioning claim vetoes cleanup without being refused by the intent");
    threads.removePendingProvision("later-provision"); await threads.persist();
    const binding = { ...createTelegramWorkspaceBindingIdentity("/later", 0, "later")!, target, slot: "B", updatedAtMs: 1 };
    assert.ok(threads.upsertWorkspaceBinding(binding)); await threads.persist();
    assert.deepEqual(open().inspectTemporaryThreadTarget(entry, auth), { kind: "bound", binding });
    assert.deepEqual(open().listTemporaryThreads(), [entry], "A replacement does not spend, delete or convert the retained intent");
    assert.equal(threads.getWorkspaceReaderRequirements().cancelledOrphanIntent, true, "A bound target does not make an older codec understand the retained phase");
    assert.equal(open().issueTemporaryThreadCleanup(entry, auth), undefined);
  });
});

for (const artifact of ["source", "compiled"] as const) for (const mode of ["clear", "new-epoch", "wrong-session", "new-instance", "missing-proof", "changed-digest", "changed-path", "bound", "claim", "before-rename", "after-rename", "lost-reply", "stale", "ended", "retire-confirmed", "retire-wrong-target", "retire-stale", "retire-session", "retire-executor", "retire-ended", "retire-unissued", "retire-unknown"] as const)
test(`Cancelled orphan issuance is exact fresh-scope and once-only (${artifact}/${mode})`, async () => {
  const createStore = (artifact === "source" ? createTelegramTopicTargetStore : (await import("../dist/lib/threads.js")).createTelegramTopicTargetStore) as typeof createTelegramTopicTargetStore;
  await fixture(async ({ store, open, threads, auth, path }) => {
    const input = { journalBindingKey: "orphan-source", updateIds: [300, 301] }, target = { chatId: 7, threadId: 55 };
    let proofLive = true, current = true;
    const facts = (id: number) => ({ journalBindingKey: input.journalBindingKey, updateId: id, operatorAuthorityId: "telegram-owner:7",
      retainedPath: join(dirname(path), `original-${id}.json`), originalTarget: { ...target, messageId: id, sourceSha256: "a".repeat(64) } });
    const cancelled = new AbortController();
    const retained = store.registerCancelledOrphanThread(input, target, temporaryToken,
      { ...auth, sessionGeneration: 4, isCurrent: () => !cancelled.signal.aborted }, facts)!;
    assert.ok(retained); cancelled.abort();
    if (mode === "bound") { threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/later", 0, "later")!, target, slot: "B", updatedAtMs: 1 }); await threads.persist(); }
    if (mode === "claim") assert.ok(threads.claimWorkspaceIdentity("/pending", "pending"));
    const before = await readFile(path, "utf8");
    const owner = artifact === "source" ? threads : createStore({ path });
    if (artifact === "compiled") { await owner.load(); if (mode === "claim") assert.ok(owner.claimWorkspaceIdentity("/pending", "pending")); }
    const issuer = open({ threadStore: owner, onPublicationBoundary(boundary) {
      if (mode === "before-rename" && boundary === "after-write-before-rename" || mode === "after-rename" && boundary === "after-rename") proofLive = false;
      if (mode === "lost-reply" && boundary === "after-rename") throw new Error("Lost issued-state reply");
    } });
    assert.equal(typeof issuer.issueCancelledOrphanThreadCleanup, "function");
    const authority = { ...auth, executor: { ...auth.executor, ...(mode === "new-instance" ? { instanceId: "other" } : {}),
      ...(mode === "new-epoch" ? { leaderEpoch: "replacement-epoch" } : {}) }, sessionGeneration: mode === "wrong-session" ? 5 : 4, isCurrent: () => current };
    const inspect = (id: number) => {
      if (!proofLive || mode === "missing-proof") return undefined;
      const result = facts(id);
      if (mode === "changed-digest") result.originalTarget.sourceSha256 = "b".repeat(64);
      if (mode === "changed-path") result.retainedPath = join(dirname(path), "other.json");
      return result;
    };
    if (mode === "ended") current = false;
    const expected = mode === "stale" ? { ...retained, revision: retained.revision + 1 } : retained;
    let grant: ReturnType<typeof issuer.issueCancelledOrphanThreadCleanup>;
    if (mode === "lost-reply") assert.throws(() => issuer.issueCancelledOrphanThreadCleanup(expected, authority, inspect), /Lost issued-state reply/u);
    else grant = issuer.issueCancelledOrphanThreadCleanup(expected, authority, inspect);
    const committed = ["clear", "new-epoch", "after-rename", "lost-reply"].includes(mode) || mode.startsWith("retire-");
    if (!committed) { assert.equal(grant, undefined); assert.equal(await readFile(path, "utf8"), before); return; }
    const issued = issuer.listTemporaryThreads()[0]!;
    assert.equal(issued.cleanupIssued, true); assert.equal(issued.revision, retained.revision + 1);
    assert.deepEqual(issued.orphanCancellation, retained.orphanCancellation, "Fresh authority never rewrites original scope history");
    assert.deepEqual(issued.executor, authority.executor);
    if (mode === "after-rename" || mode === "lost-reply") assert.equal(grant, undefined); else assert.deepEqual(grant, { issued: true, entry: issued });
    const bytes = await readFile(path, "utf8");
    assert.equal(issuer.issueCancelledOrphanThreadCleanup(retained, authority, facts), undefined);
    assert.equal(issuer.issueCancelledOrphanThreadCleanup(issued, authority, facts), undefined, "Issued uncertainty is never another attempt");
    assert.equal(issuer.issueTemporaryThreadCleanup(issued, authority), undefined);
    assert.equal(issuer.isTemporaryThreadCleanupCurrent(issued, { ...authority, sessionGeneration: 5 }), false);
    assert.equal(issuer.isTemporaryThreadCleanupCurrent(issued, authority), current);
    assert.throws(() => owner.upsertPendingProvision({ id: "collision", instanceId: "other", owner: "manual-follower", target, startedAtMs: 1 }), /Protected Workspace Restore provisioning conflict/u);
    const cold = createStore({ path }); await cold.load();
    assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads(), [issued]);
    assert.deepEqual(cold.getWorkspaceReaderRequirements(), { preDispatchRebind: false, cancelledOrphanIntent: true, cancelledOrphanCleanup: true, bindingEviction: false });
    const restarted = open({ threadStore: cold });
    assert.deepEqual(restarted.forgetPreviousWorld({ ...auth, executor: { instanceId: "new-runtime", leaderEpoch: "new-epoch" } })?.temporaryThreads, [],
      "A new world cannot forget an irreversible orphan hazard and reopen the target");
    assert.deepEqual(restarted.listTemporaryThreads(), [issued]);
    assert.equal(await readFile(path, "utf8"), bytes);
    if (mode.startsWith("retire-")) {
      if (mode === "retire-ended") current = false;
      const retirementAuthority = { ...authority,
        sessionGeneration: mode === "retire-session" ? 5 : 4,
        executor: mode === "retire-executor" ? { ...authority.executor, leaderEpoch: "replacement" } : authority.executor };
      const retired = issuer.retireCancelledOrphanThread(
        mode === "retire-unissued" ? retained : mode === "retire-stale" ? { ...issued, revision: issued.revision + 1 } : issued,
        { kind: mode === "retire-unknown" ? "unknown" as never : "confirmed", target: mode === "retire-wrong-target" ? { ...target, threadId: 56 } : target }, retirementAuthority);
      if (mode === "retire-confirmed") {
        assert.deepEqual(retired, issued); assert.deepEqual(issuer.listTemporaryThreads(), []);
        assert.equal(issuer.isTemporaryThreadCleanupCurrent(issued, authority), false);
        assert.equal(issuer.retireCancelledOrphanThread(issued, { kind: "confirmed", target }, authority), undefined);
        assert.deepEqual(cold.getWorkspaceReaderRequirements(), { preDispatchRebind: false, cancelledOrphanIntent: false, cancelledOrphanCleanup: false, bindingEviction: false });
      } else { assert.equal(retired, undefined); assert.equal(await readFile(path, "utf8"), bytes); }
    }
  });
});

for (const artifact of ["source", "compiled"] as const) for (const mode of [
  "fresh", "other-source", "same-message", "other-source-same-message", "same-generation", "earlier-generation", "other-instance", "issued", "created",
  "stale", "wrong-target", "same-token", "same-input", "missing-old", "changed-old", "changed-new",
  "binding", "claim", "ended", "before-rename", "after-rename", "lost-reply", "caller-data",
] as const)
test(`Fresh Cancel replaces only an exact ended-generation unissued orphan (${artifact}/${mode})`, async () => {
  const createStore = (artifact === "source" ? createTelegramTopicTargetStore : (await import("../dist/lib/threads.js")).createTelegramTopicTargetStore) as typeof createTelegramTopicTargetStore;
  await fixture(async ({ store, open, threads, auth, path }) => {
    const target = { chatId: 7, threadId: 55 }, directory = dirname(path);
    const oldPath = resolveTelegramSessionPollingJournalPath("old", directory);
    const nextPath = mode.startsWith("other-source") ? resolveTelegramSessionPollingJournalPath("next", directory) : oldPath;
    const options = { path: oldPath, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture:orphan-successor" }) };
    const oldJournal = createTelegramUpdateJournalStore(options), oldKey = createTelegramUpdateJournalBindingKey(options);
    const nextOptions = mode.startsWith("other-source") ? { ...options, path: nextPath } : options;
    const nextJournal = mode.startsWith("other-source") ? createTelegramUpdateJournalStore(nextOptions) : oldJournal;
    const nextKey = createTelegramUpdateJournalBindingKey(nextOptions);
    const inspectAbandonment = createTestSourceAbandonmentInspector({
      createTelegramUpdateJournalBotIdentity,
      createTelegramUpdateJournalBindingKey,
      createTelegramUpdateJournalBindingRuntime,
    }, { path: oldPath, botToken: "fixture:orphan-successor" });
    for (const [journal, id] of [[oldJournal, 300], [nextJournal, 301]] as const) {
      const key = id === 300 ? oldKey : nextKey;
      journal.appendBatch([{ update_id: id, message: { message_id: id === 301 && mode.includes("same-message") ? 300 : id, message_thread_id: 55,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "private successor fixture" } }]);
      assert.ok(journal.abandonPending({ entry: journal.read().entries.find(value => value.updateId === id)!,
        journalBindingKey: key, operatorAuthorityId: "telegram-owner:7", isCurrent: () => true }));
    }
    const facts = (id: number, key = nextKey) => inspectAbandonment(id, key);
    let generation = 1, live = true;
    const oldAuthority = { ...auth, sessionGeneration: 1, isCurrent: () => generation === 1 };
    let previous = mode === "created"
      ? store.registerImplicitTemporaryThread({ journalBindingKey: oldKey, updateIds: [300] }, target, temporaryToken, oldAuthority)!
      : store.registerCancelledOrphanThread({ journalBindingKey: oldKey, updateIds: [300] }, target, temporaryToken, oldAuthority, id => facts(id, oldKey))!;
    assert.ok(previous);
    if (mode === "issued") previous = store.issueCancelledOrphanThreadCleanup(previous, oldAuthority, id => facts(id, oldKey))!.entry;
    generation = mode === "same-generation" ? 1 : mode === "earlier-generation" ? 0 : 2;
    if (mode === "binding") { threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/later", 0, "later")!, target, slot: "B", updatedAtMs: 1 }); await threads.persist(); }
    if (mode === "claim") assert.ok(threads.claimWorkspaceIdentity("/pending", "pending"));
    const owner = artifact === "source" ? threads : createStore({ path });
    if (artifact === "compiled") { await owner.load(); if (mode === "claim") assert.ok(owner.claimWorkspaceIdentity("/pending", "pending")); }
    const registration = open({ threadStore: owner, onPublicationBoundary(boundary) {
      if (mode === "before-rename" && boundary === "after-write-before-rename" || mode === "after-rename" && boundary === "after-rename") live = false;
      if (mode === "lost-reply" && boundary === "after-rename") throw new Error("Lost successor reply");
    } });
    const authority = { ...auth, executor: mode === "other-instance" ? { ...auth.executor, instanceId: "other" } : auth.executor,
      sessionGeneration: generation, isCurrent: () => live };
    if (mode === "ended") live = false;
    const before = await readFile(path, "utf8");
    const originals = [facts(300, oldKey)!, facts(301, nextKey)!];
    const archived = await Promise.all(originals.map(value => readFile(value.retainedPath)));
    const input = { journalBindingKey: mode === "same-input" ? oldKey : nextKey, updateIds: [mode === "same-input" ? 300 : 301] };
    const expected = structuredClone(previous);
    if (mode === "stale") expected.revision++;
    if (mode === "wrong-target") expected.target = { ...target, threadId: 56 };
    let changedCaller = false, nextReads = 0;
    const inspect = (id: number, key = nextKey) => {
      const result = facts(id, key);
      if (mode === "caller-data" && !changedCaller) { changedCaller = true; expected.target!.threadId = 88; input.updateIds[0] = 999; }
      if (id === 300 && mode === "missing-old") return undefined;
      if (result && (id === 300 && mode === "changed-old" || id === 301 && mode === "changed-new" && nextReads++ > 0))
        return { ...result, originalTarget: { ...result.originalTarget!, sourceSha256: "b".repeat(64) } };
      return result;
    };
    let result: ReturnType<typeof store.registerCancelledOrphanThread>;
    const act = () => registration.registerCancelledOrphanThread(input, target, mode === "same-token" ? temporaryToken : "b".repeat(32), authority, inspect, expected);
    if (mode === "lost-reply") assert.throws(act, /Lost successor reply/u); else result = act();
    const committed = ["fresh", "other-source", "after-rename", "lost-reply", "caller-data"].includes(mode);
    if (!committed) { assert.equal(result, undefined); assert.equal(await readFile(path, "utf8"), before); }
    else {
      const next = registration.listTemporaryThreads()[0]!;
      assert.equal(registration.listTemporaryThreads().length, 1); assert.equal(next.source.updateId, 301);
      assert.equal(next.orphanCancellation?.sessionGeneration, 2); assert.equal(next.revision, 0); assert.equal(next.cleanupIssued, undefined);
      assert.equal(next.orphanCancellation?.originals[0]?.sourceSha256, originals[1]!.originalTarget!.sourceSha256);
      if (mode === "after-rename" || mode === "lost-reply") assert.equal(result, undefined); else assert.deepEqual(result, next);
      assert.equal(registration.issueCancelledOrphanThreadCleanup(previous, { ...auth, sessionGeneration: 2 }, id => facts(id, oldKey)), undefined);
      const cold = createStore({ path }); await cold.load();
      assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads(), [next]);
    }
    assert.deepEqual(await Promise.all(originals.map(value => readFile(value.retainedPath))), archived, "Replacement never modifies either private original");
  });
});

for (const fault of ["no-proof", "creation-downgrade", "issued", "generation", "executor", "digest"] as const)
test(`Cancelled orphan cold evidence cannot become a legacy creation or grant (${fault})`, async () => {
  await fixture(async ({ store, open, auth, path }) => {
    const target = { chatId: 7, threadId: 55 }, input = { journalBindingKey: "orphan-source", updateIds: [300] };
    assert.ok(store.registerCancelledOrphanThread(input, target, temporaryToken, { ...auth, sessionGeneration: 1 }, id => ({
      journalBindingKey: input.journalBindingKey, updateId: id, operatorAuthorityId: "telegram-owner:7", retainedPath: join(dirname(path), "original.json"),
      originalTarget: { ...target, messageId: 11, sourceSha256: "a".repeat(64) },
    })));
    const raw = JSON.parse(await readFile(path, "utf8")), entry = raw.workspaceRestore.temporaryThreads[0];
    if (fault === "no-proof") delete entry.orphanCancellation;
    if (fault === "creation-downgrade") entry.phase = "created";
    if (fault === "issued") { entry.cleanupIssued = true; delete entry.cancelledInputs; }
    if (fault === "generation") entry.orphanCancellation.sessionGeneration = -1;
    if (fault === "executor") entry.orphanCancellation.executor.instanceId = "other";
    if (fault === "digest") entry.orphanCancellation.originals[0].sourceSha256 = "not-a-digest";
    const bytes = JSON.stringify(raw); await writeFile(path, bytes);
    assert.throws(() => open().listTemporaryThreads(), /Invalid Workspace Restore evidence/u);
    assert.throws(() => createTelegramTopicTargetStore({ path }).getWorkspaceReaderRequirements(), /Invalid Workspace Restore evidence/u);
    assert.equal(await readFile(path, "utf8"), bytes, "Invalid metadata stays protective; no repair, grant or migration");
  });
});

for (const artifact of ["source", "compiled"] as const) for (const sourceState of ["clear", "missing-original", "ended-cancel"] as const)
test(`Cancelled orphan intent consumes actual native historical originals (${artifact}/${sourceState})`, async () => {
  const M = artifact === "source" ? { createTelegramTopicTargetStore } : await import("../dist/lib/threads.js");
  await fixture(async ({ threads, open, path, auth }) => {
    const token = "123:journal-secret", digest = createHash("sha256").update(token).digest("hex"), directory = dirname(path);
    const serialize = createTelegramJournalSourceSerialization(() => join(directory, "runtime", "journals.mutex.sqlite"));
    const runtime = createTelegramUpdateJournalBindingRuntime({ base: { getProfileName: () => "default", getBotToken: () => token,
      getBotId: () => 42, withSourceSerialization: serialize, onRecovery() { assert.fail("Original observations cannot repair journals"); } },
      getRuntimeDir: () => directory, getLeaderJournalPath: () => join(directory, "inbox.json"), getFollowerJournalPath: () => join(directory, "unused.json"),
      getActiveFollowerBindingKey: () => "unused", isFollowerRegistered: () => false });
    const binding = runtime.resolveLeader()!, input = { journalBindingKey: binding.recoveryKey, updateIds: [300, 301] }, target = { chatId: 7, threadId: 55 };
    binding.journal.appendBatch(input.updateIds.map(id => ({ update_id: id, message: { message_id: id, message_thread_id: 55,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "Private original" } })));
    for (const entry of binding.journal.read().entries) binding.journal.abandonPending({ journalBindingKey: binding.recoveryKey,
      entry, operatorAuthorityId: "telegram-owner:7", isCurrent: () => true });
    const references = createTelegramUpdateJournalReferenceRegistry();
    const inspect = (id: number) => references.withReference({ referenceClass: "operator-disposition", recoveryKey: binding.recoveryKey },
      () => runtime.inspectSourceAbandonment(binding.recoveryKey, id));
    const originals = input.updateIds.map(id => inspect(id)!);
    const originalBytes = await Promise.all(originals.map(value => readFile(value.retainedPath, "utf8")));
    const queueOwner = { instanceId: "independent", processId: process.pid, processBirthId: `${process.pid}:orphan-fixture`, sessionGeneration: 1 };
    const acceptedPath = join(directory, "follower-inbox-bbbbbbbbbbbbbbbb.json");
    const accepted = createTelegramUpdateJournalStore({ path: acceptedPath, profileName: "default", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: token, botId: 42 }),
      queueRuntimeIdentity: queueOwner, getQueueProcessLiveness: () => "alive" });
    accepted.appendBatch([{ update_id: 900, message: { message_id: 900, message_thread_id: 77, chat: { id: 7, type: "private" }, text: "Independent accepted work" } }]);
    accepted.markQueued({ receiptId: "independent-receipt", queueKind: "prompt", sourceUpdateIds: [900], owner: queueOwner });
    const acceptedBefore = await readFile(acceptedPath, "utf8");
    if (sourceState === "missing-original") await rm(originals[1]!.retainedPath);
    const cold = M.createTelegramTopicTargetStore({ path }) as typeof threads; await cold.load();
    const registration = open({ threadStore: cold, tokenSha256: digest });
    assert.equal(typeof registration.registerCancelledOrphanThread, "function", "Compiled owner must expose the same guarded primitive");
    const cancel = new AbortController(); if (sourceState === "ended-cancel") cancel.abort();
    const authority = { ...auth, sessionGeneration: 1, isCurrent: () => !cancel.signal.aborted };
    let result: ReturnType<typeof registration.registerCancelledOrphanThread>;
    if (sourceState === "missing-original") assert.throws(() => registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect), /committed abandonment lost its private original/u);
    else result = registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect);
    assert.equal(binding.journal.read().entries.length, 0, "Registration cannot replay any abandoned input");
    assert.deepEqual(references.list(), []);
    assert.equal(accepted.read().entries[0]?.state, "queued");
    assert.equal(await readFile(acceptedPath, "utf8"), acceptedBefore, "An intent may be retained while independent accepted work protects deletion; it never settles that work");
    if (sourceState === "clear") {
      assert.ok(result); assert.equal(result.phase, "orphan-cancelled");
      assert.deepEqual(result.orphanCancellation?.originals, originals.map(value => ({ updateId: value.updateId,
        messageId: value.originalTarget!.messageId, sourceSha256: value.originalTarget!.sourceSha256, retainedPath: value.retainedPath })));
      assert.deepEqual(await Promise.all(originals.map(value => readFile(value.retainedPath, "utf8"))), originalBytes);
      assert.equal(registration.issueTemporaryThreadCleanup(result, auth), undefined);
      cancel.abort();
      assert.equal(registration.registerCancelledOrphanThread(input, target, temporaryToken, authority, inspect), undefined, "Ending Cancel cannot reuse a durable intent as a new grant");
      const reopened = M.createTelegramTopicTargetStore({ path }) as typeof threads; await reopened.load();
      assert.deepEqual(open({ threadStore: reopened, tokenSha256: digest }).listTemporaryThreads(), [result]);
      const ledger = createTelegramWorkspaceAdmissionLedger({ path: `${path}.admission`, profileKey: "profile:orphan-native",
        owner: { processId: process.pid, processBirthId: `${process.pid}:orphan-native` }, getProcessLiveness: () => "alive" });
      const admission = ledger.acquireAdmission({ operationId: "orphan-native-cleanup", operationKind: "workspace.temporary-thread", scope: { kind: "profile" } });
      assert.equal(admission.kind, "acquired"); if (admission.kind !== "acquired") assert.fail("Expected native profile admission");
      const fresh = new AbortController();
      const clear = () => serialize(() => isTelegramThreadCleanupJournalNamespaceClear({ directory, profile: "default", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: token, botId: 42 }),
        pollingPath: join(directory, "inbox.json"), requiredJournalBindingKeys: [binding.recoveryKey], cleanup: { target, ownInputs: [input] },
        limits: { maxDirectoryEntries: 200, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10000 },
        withSourceReference(sourcePath, operation) { return references.withReference({ referenceClass: "operator-disposition", recoveryKey: createTelegramUpdateJournalBindingKey({
          path: sourcePath, profileName: "default", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: token, botId: 42 }) }) }, operation); },
      }));
      const freshAuthority = { ...auth, sessionGeneration: 1, isCurrent: () => !fresh.signal.aborted &&
        ledger.read().leases.some(value => value.operationId === admission.lease.operationId && value.profileKey === admission.lease.profileKey && value.scope.kind === "profile") && clear() };
      try {
        assert.equal(clear(), false, "Independent queued custody still vetoes issuance");
        assert.equal(registration.issueCancelledOrphanThreadCleanup(result, freshAuthority, inspect), undefined);
        const queued = accepted.read().entries[0]!;
        assert.deepEqual(accepted.completeQueued([{ queueKind: "prompt", receiptId: "independent-receipt", sourceUpdateIds: [900], queueOwner: queued.queueOwner! }]).removedUpdateIds, [900]);
        assert.equal(clear(), true, "Exact owner disposition is followed by a fresh complete namespace observation");
        const grant = registration.issueCancelledOrphanThreadCleanup(result, freshAuthority, inspect);
        assert.ok(grant); assert.equal(grant.entry.cleanupIssued, true);
        assert.equal(cancel.signal.aborted, true, "The ended original Cancel is not the fresh issuance fence");
        assert.equal(registration.issueCancelledOrphanThreadCleanup(grant.entry, freshAuthority, inspect), undefined);
        assert.deepEqual(await Promise.all(originals.map(value => readFile(value.retainedPath, "utf8"))), originalBytes);
        assert.deepEqual(references.list(), []);
      } finally { fresh.abort(); assert.equal(ledger.releaseAdmission(admission.lease), true); }
    } else { assert.equal(result, undefined); assert.deepEqual(registration.listTemporaryThreads(), []); }
  });
});

test("Temporary Thread input membership is grouped, exact, append-only and cold-readable", async () => {
  await fixture(async ({ store, open, auth, request, path }) => {
    const created = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      request.target, auth)!;
    const input = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] };
    const recorded = store.recordTemporaryThreadInput(created, input, auth)!;
    assert.deepEqual(recorded.inputs, [
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [300] }, input,
    ]);
    assert.equal(recorded.revision, created.revision + 1);
    const before = await readFile(path, "utf8");
    assert.deepEqual(store.recordTemporaryThreadInput(recorded, input, auth), recorded);
    assert.equal(store.recordTemporaryThreadInput(created, input, auth), undefined, "stale CAS cannot lend current authority");
    for (const invalid of [
      { journalBindingKey: "foreign-journal", updateIds: [303] },
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [] },
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [303, 303] },
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [304, 303] },
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [302, 303] },
    ]) assert.equal(store.recordTemporaryThreadInput(recorded, invalid, auth), undefined);
    assert.equal(store.recordTemporaryThreadInput(recorded, { ...input, updateIds: [303] }, { ...auth, operatorUserId: 8 }), undefined);
    assert.equal(store.recordTemporaryThreadInput(recorded, { ...input, updateIds: [303] }, { ...auth, isCurrent: () => false }), undefined);
    assert.equal(store.retireTemporaryThread(recorded, auth), undefined, "membership is not terminal sibling disposition proof");
    assert.equal(await readFile(path, "utf8"), before, "duplicates and refusals do not write");
    input.updateIds.push(999);
    const detached = getTelegramTemporaryThreadInputs(recorded); detached[1]!.updateIds.push(998);
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    const reopened = open({ threadStore: cold });
    assert.deepEqual(reopened.listTemporaryThreads(), [recorded]);
    assert.deepEqual(reopened.listTemporaryThreads()[0]?.inputs?.[1]?.updateIds, [301, 302], "caller mutations cannot alter membership");
    for (const updateIds of [[301], [301, 303]]) {
      assert.equal(await reopened.commitLiveRebind({ ...request, source: { journalBindingKey: temporarySource.journalBindingKey, updateIds } }, recipient("leader"), auth).catch(() => undefined), undefined,
        "partial or changed group membership cannot authorize Restore");
      assert.equal(await readFile(path, "utf8"), before);
    }
    const memberRestore = await reopened.commitLiveRebind({ ...request, source: { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] } }, recipient("leader"), auth);
    assert.ok(memberRestore, "an exact recorded sibling group may rebind this tab");
    assert.equal(reopened.recordTemporaryThreadInput(recorded, { ...input, updateIds: [303] }, auth), undefined,
      "an already-restored tab cannot acquire more temporary membership");
    assert.equal(cold.listWorkspaceBindings()[0]?.slot, "A");
    assert.deepEqual(reopened.listTemporaryThreads(), [], "Rebinding consumes the chooser frame");
  });
});

for (const scenario of ["exact", "missing", "partial", "foreign-binding", "foreign-owner", "foreign-id", "throws",
  "authority-after-read", "operator-after-read", "executor-after-read", "proof-before-rename", "proof-after-rename", "lost-publication-reply"] as const) {
  test(`Temporary input cancellation requires fresh whole-group journal proof (${scenario})`, async () => {
    await fixture(async ({ store, open, auth, path }) => {
      let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
        { chatId: 7, threadId: 55 }, auth)!;
      const input = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] };
      entry = store.recordTemporaryThreadInput(entry, input, auth)!;
      const before = await readFile(path, "utf8");
      let proofAvailable = true, reads = 0;
      const inspect = (updateId: number) => {
        reads++;
        if (!proofAvailable || scenario === "missing" || (scenario === "partial" && updateId === 302)) return undefined;
        if (scenario === "throws") throw new Error("Fixture retained evidence unreadable");
        const evidence = { journalBindingKey: input.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" };
        if (scenario === "foreign-binding") evidence.journalBindingKey = "foreign";
        if (scenario === "foreign-owner") evidence.operatorAuthorityId = "telegram-owner:8";
        if (scenario === "foreign-id") evidence.updateId = 999;
        if (scenario === "authority-after-read") auth.isCurrent = () => false;
        if (scenario === "operator-after-read") auth.operatorUserId = 8;
        if (scenario === "executor-after-read") auth.executor = { instanceId: "foreign", leaderEpoch: "foreign" };
        return evidence;
      };
      const observedStore = open({ onPublicationBoundary(point) {
        if (scenario === "proof-before-rename" && point === "after-write-before-rename") proofAvailable = false;
        if (scenario === "proof-after-rename" && point === "after-rename") proofAvailable = false;
        if (scenario === "lost-publication-reply" && point === "after-rename") throw new Error("Fixture cancellation publication reply lost");
      } });
      let recorded;
      if (scenario === "throws" || scenario === "lost-publication-reply") {
        assert.throws(() => observedStore.recordTemporaryThreadInputCancellation(entry, input, auth, inspect), /Fixture/);
      } else recorded = observedStore.recordTemporaryThreadInputCancellation(entry, input, auth, inspect);
      const published = scenario === "exact" || scenario === "proof-after-rename" || scenario === "lost-publication-reply";
      assert.equal(store.listTemporaryThreads()[0]?.cancelledInputs?.length ?? 0, published ? 1 : 0);
      assert.equal(!!recorded, scenario === "exact", "publication cannot acknowledge ended ownership or missing readback proof");
      if (!published) assert.equal(await readFile(path, "utf8"), before);
      assert.ok(reads > 0);
      if (scenario === "exact" || scenario === "lost-publication-reply") {
        const current = store.listTemporaryThreads()[0]!;
        const bytes = await readFile(path, "utf8");
        assert.deepEqual(store.recordTemporaryThreadInputCancellation(current, input, auth, inspect), current);
        assert.equal(await readFile(path, "utf8"), bytes, "exact duplicate reconciliation is read-only");
        assert.equal(store.retireTemporaryThread(current, auth), undefined, "cancelled membership alone is not deletion authority");
        const cold = createTelegramTopicTargetStore({ path }); await cold.load();
        assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads(), [current]);
      }
    });
  });
}

test("Forward-completed groups resolve a multi-input tab alongside cancelled groups", async () => {
  await fixture(async ({ store, open, request, auth, path }) => {
    let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, request.target, auth)!;
    const first = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
    const second = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] };
    entry = store.recordTemporaryThreadInput(entry, second, auth)!;
    const proof = (updateId: number) => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" });
    assert.equal(store.recordTemporaryThreadInputCompletion(entry, { ...first, updateIds: [999] }, auth), undefined, "the group must be known");
    entry = store.recordTemporaryThreadInputCompletion(entry, first, auth)!;
    assert.deepEqual(entry.completedInputs, [first]);
    const bytes = await readFile(path, "utf8");
    assert.deepEqual(store.recordTemporaryThreadInputCompletion(entry, first, auth), entry);
    assert.equal(await readFile(path, "utf8"), bytes, "an exact duplicate is read-only");
    assert.equal(isTelegramTemporaryThreadFullyResolved(entry), false);
    assert.equal(store.retireTemporaryThread(entry, auth), undefined, "an unresolved group keeps the tab");
    assert.equal(store.recordTemporaryThreadInputCancellation(entry, first, auth, proof), undefined, "a completed group cannot be cancelled");
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads()[0]?.completedInputs, [first]);
    entry = store.recordTemporaryThreadInputCancellation(entry, second, auth, proof)!;
    assert.equal(isTelegramTemporaryThreadFullyResolved(entry), true);
    assert.equal(store.recordTemporaryThreadInputCompletion(entry, second, auth), undefined, "a cancelled group cannot be completed");
    assert.deepEqual(store.retireTemporaryThread(entry, auth), entry, "completed plus cancelled groups release the tab");
    assert.deepEqual(store.listTemporaryThreads(), []);
  });
});

test("A durable Forward issuance fact is one-time and blocks cancellation and Restore of its group", async () => {
  await fixture(async ({ store, open, request, auth, path }) => {
    let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, request.target, auth)!;
    const first = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
    const second = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] };
    entry = store.recordTemporaryThreadInput(entry, second, auth)!;
    const proof = (updateId: number) => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" });
    assert.equal(store.recordTemporaryThreadForwardIssued(entry, { ...first, updateIds: [999] }, auth), undefined, "the group must be known");
    const issued = store.recordTemporaryThreadForwardIssued(entry, first, auth)!;
    assert.deepEqual(issued.forwardedInputs, [first]);
    const bytes = await readFile(path, "utf8");
    assert.equal(store.recordTemporaryThreadForwardIssued(issued, first, auth), undefined, "a second issuance is refused, never replayed");
    assert.equal(await readFile(path, "utf8"), bytes);
    const cold = createTelegramTopicTargetStore({ path }); await cold.load();
    assert.deepEqual(open({ threadStore: cold }).listTemporaryThreads()[0]?.forwardedInputs, [first], "issuance survives restart");
    assert.equal(open({ threadStore: cold }).recordTemporaryThreadForwardIssued(open({ threadStore: cold }).listTemporaryThreads()[0]!, first, auth), undefined);
    assert.equal(store.recordTemporaryThreadInputCancellation(issued, first, auth, proof), undefined, "issued unknown work cannot be cancelled");
    assert.equal(isTelegramTemporaryThreadFullyResolved(issued), false, "issuance is not resolution");
    assert.equal(store.retireTemporaryThread(issued, auth), undefined);
    const sibling = store.recordTemporaryThreadInputCancellation(issued, second, auth, proof)!;
    assert.equal(isTelegramTemporaryThreadFullyResolved(sibling), false, "an independently cancelled sibling does not resolve issued Forward");
    const done = store.recordTemporaryThreadInputCompletion(sibling, first, auth)!;
    assert.equal(isTelegramTemporaryThreadFullyResolved(done), true, "positive completion resolves the issued group");
    assert.deepEqual(done.forwardedInputs, [first]);
    assert.equal(store.retireTemporaryThread(done, auth)?.token, temporaryToken);
  });
});

for (const fault of ["restore-overlap", "cancelled", "legacy-fields", "invalid-subset", "creating"] as const) {
  test(`Forward issuance refuses unsafe groups and validates cold evidence (${fault})`, async () => {
    await fixture(async ({ store, open, request, auth, path }) => {
      let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, request.target, auth)!;
      const first = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
      const proof = (updateId: number) => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" });
      if (fault === "restore-overlap") {
        request.source = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
        request.target = entry.target!;
        assert.ok(await store.commitLiveRebind(request, recipient("leader"), auth));
        assert.deepEqual(store.listTemporaryThreads(), []);
        assert.equal(store.recordTemporaryThreadForwardIssued(entry, first, auth), undefined, "the consumed frame cannot grant Forward");
      } else if (fault === "cancelled") {
        entry = store.recordTemporaryThreadInputCancellation(entry, first, auth, proof)!;
        assert.equal(store.recordTemporaryThreadForwardIssued(entry, first, auth), undefined);
      } else if (fault === "creating") {
        const reserved = store.reserveTemporaryThread({ ...temporarySource, updateId: 777 }, "d".repeat(32), auth)!.entry;
        assert.equal(store.recordTemporaryThreadForwardIssued(reserved, { ...first, updateIds: [777] }, auth), undefined, "unknown creation cannot Forward");
        const disk = JSON.parse(await readFile(path, "utf8"));
        disk.workspaceRestore.temporaryThreads.find((value: { token: string }) => value.token === "d".repeat(32)).forwardedInputs = [{ ...first, updateIds: [777] }];
        await writeFile(path, JSON.stringify(disk));
        assert.throws(() => open().listTemporaryThreads(), /Invalid Workspace Restore evidence/);
      } else {
        assert.ok(store.recordTemporaryThreadForwardIssued(entry, first, auth));
        const disk = JSON.parse(await readFile(path, "utf8"));
        const stored = disk.workspaceRestore.temporaryThreads[0];
        if (fault === "invalid-subset") stored.forwardedInputs = [{ ...first, updateIds: [999] }];
        else stored.forwardedInputs = [...stored.forwardedInputs, ...stored.forwardedInputs];
        await writeFile(path, JSON.stringify(disk));
        assert.throws(() => open().listTemporaryThreads(), /Invalid Workspace Restore evidence/);
      }
    });
  });
}

test("A multi-input temporary tab is released only by one completed group with every other group cancelled", async () => {
  await fixture(async ({ store, request, auth }) => {
    let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, request.target, auth)!;
    const first = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
    const second = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] };
    const third = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [302] };
    for (const input of [second, third]) entry = store.recordTemporaryThreadInput(entry, input, auth)!;
    const proof = (updateId: number) => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" });
    assert.equal(store.retireTemporaryThread(entry, auth), undefined, "ordinary retirement still needs one known group");
    assert.equal(store.retireTemporaryThread(entry, auth, first), undefined, "uncancelled siblings protect the tab");
    entry = store.recordTemporaryThreadInputCancellation(entry, second, auth, proof)!;
    assert.equal(store.retireTemporaryThread(entry, auth, first), undefined, "every other group must be cancelled");
    entry = store.recordTemporaryThreadInputCancellation(entry, third, auth, proof)!;
    assert.equal(store.retireTemporaryThread(entry, auth, { ...first, updateIds: [999] }), undefined, "the completed group must be known");
    assert.equal(store.retireTemporaryThread(entry, auth, second), undefined, "a cancelled group is not a completion");
    assert.deepEqual(store.listTemporaryThreads(), [entry]);
    assert.deepEqual(store.retireTemporaryThread(entry, auth, first), entry);
    assert.deepEqual(store.listTemporaryThreads(), []);
  });
});

test("Cancelled temporary inputs cannot Restore but do not cancel an independent source", async () => {
  await fixture(async ({ store, request, auth, path }) => {
    let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, request.target, auth)!;
    const input = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] };
    entry = store.recordTemporaryThreadInput(entry, input, auth)!;
    entry = store.recordTemporaryThreadInputCancellation(entry, input, auth,
      updateId => ({ journalBindingKey: input.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" }))!;
    const before = await readFile(path, "utf8");
    for (const updateIds of [[301, 302], [301], [300, 301]]) {
      assert.equal(await store.commitLiveRebind({ ...request, source: { journalBindingKey: input.journalBindingKey, updateIds } }, recipient("leader"), auth).catch(() => undefined), undefined);
      assert.equal(await readFile(path, "utf8"), before);
    }
    assert.ok(await store.commitLiveRebind({ ...request, source: { journalBindingKey: input.journalBindingKey, updateIds: [300] } }, recipient("leader"), auth));
    assert.equal(store.recordTemporaryThreadInputCancellation(entry,
      { journalBindingKey: input.journalBindingKey, updateIds: [300] }, auth,
      updateId => ({ journalBindingKey: input.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" })), undefined,
      "the consumed frame cannot settle another source");
    assert.deepEqual(store.listTemporaryThreads(), []);
  });
});

test("Temporary Thread membership rejects overlapping ownership and malformed cold evidence", async () => {
  await fixture(async ({ store, auth, path }) => {
    let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      { chatId: 7, threadId: 55 }, auth)!;
    entry = store.recordTemporaryThreadInput(entry, { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301, 302] }, auth)!;
    const other = store.acknowledgeTemporaryThread(store.reserveTemporaryThread({ ...temporarySource, updateId: 400 }, "b".repeat(32), auth)!.entry,
      { chatId: 7, threadId: 56 }, auth)!;
    const valid = await readFile(path, "utf8");
    assert.equal(store.recordTemporaryThreadInput(other, { journalBindingKey: temporarySource.journalBindingKey, updateIds: [302, 401] }, auth), undefined);
    assert.equal(store.reserveTemporaryThread({ ...temporarySource, updateId: 301 }, "c".repeat(32), auth), undefined);
    for (const mutation of ["empty", "missing-origin", "duplicate", "foreign", "extra", "too-many", "overlap",
      "cancelled-empty", "cancelled-unknown", "cancelled-partial", "cancelled-duplicate"] as const) {
      const file = JSON.parse(valid), entries = file.workspaceRestore.temporaryThreads;
      if (mutation === "empty") entries[0].inputs = [];
      if (mutation === "missing-origin") entries[0].inputs.shift();
      if (mutation === "duplicate") entries[0].inputs[1].updateIds = [301, 301];
      if (mutation === "foreign") entries[0].inputs[1].journalBindingKey = "foreign";
      if (mutation === "extra") entries[0].inputs[1].ready = true;
      if (mutation === "too-many") entries[0].inputs[1].updateIds = Array.from({ length: 101 }, (_, i) => 500 + i);
      if (mutation === "overlap") entries[1].inputs.push(entries[0].inputs[1]);
      if (mutation === "cancelled-empty") entries[0].cancelledInputs = [];
      if (mutation === "cancelled-unknown") entries[0].cancelledInputs = [{ journalBindingKey: "all-journal", updateIds: [999] }];
      if (mutation === "cancelled-partial") entries[0].cancelledInputs = [{ journalBindingKey: "all-journal", updateIds: [301] }];
      if (mutation === "cancelled-duplicate") entries[0].cancelledInputs = [entries[0].inputs[1], entries[0].inputs[1]];
      const bytes = JSON.stringify(file); await writeFile(path, bytes);
      assert.throws(() => store.listTemporaryThreads(), /Invalid|Conflicting Workspace Restore evidence/);
      assert.equal(await readFile(path, "utf8"), bytes, "invalid membership is never repaired into empty authority");
    }
    await writeFile(path, valid);
  });
});

for (const conflict of ["provision", "reservation", "binding", "record"] as const) {
  test(`Temporary Thread targets stay protected from Workspace claims (${conflict})`, async () => {
    await fixture(async ({ store, threads, auth, path }) => {
      const target = { chatId: 7, threadId: 55 };
      store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, target, auth);
      await threads.load();
      const before = await readFile(path, "utf8");
      if (conflict === "provision") {
        assert.throws(() => threads.upsertPendingProvision({ id: "p", instanceId: "other", owner: "manual-follower", target,
          startedAtMs: 1, expiresAtMs: 2 }), /Protected Workspace Restore provisioning conflict/);
        return;
      }
      if (conflict === "reservation") {
        assert.throws(() => threads.reserveThread({ target, slot: "B", reason: "replacement", createdAtMs: 1, updatedAtMs: 1 }),
          /Protected Workspace Restore provisioning conflict/);
        return;
      }
      if (conflict === "binding") threads.upsertWorkspaceBinding({ ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!,
        target, slot: "B", updatedAtMs: 1000 });
      else threads.upsert({ profileKey: "manual:other", owner: { kind: "manual-follower", instanceId: "other" }, instanceId: "other",
        target, slot: "B", status: "active", createdAtMs: 1, updatedAtMs: 1 });
      await assert.rejects(() => threads.persist(), /Protected temporary Thread target conflict/);
      assert.equal(await readFile(path, "utf8"), before, "a refused claim leaves canonical bytes intact");
    });
  });
}

for (const source of ["same", "foreign"] as const) {
  test(`Only the same source may Live Rebind into its temporary Thread (${source})`, async () => {
    await fixture(async ({ store, threads, request, auth }) => {
      assert.ok(store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
        request.target, auth));
      const restore = { ...request, source: source === "same"
        ? { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] } : request.source };
      const committed = await store.commitLiveRebind(restore, recipient("leader"), auth).catch(() => undefined);
      if (source === "foreign") {
        assert.equal(committed, undefined);
        assert.deepEqual(store.listLiveRebindings(), []);
        assert.notDeepEqual(threads.listWorkspaceBindings()[0]?.target, request.target);
        return;
      }
      assert.equal(committed?.phase, "rebound");
      await threads.load();
      assert.deepEqual(threads.listWorkspaceBindings()[0]?.target, request.target, "Restore rebinds the existing slot to the tab");
      assert.equal(threads.listWorkspaceBindings()[0]?.slot, "A");
      assert.deepEqual(store.listTemporaryThreads(), [], "the chooser is consumed, not the source custody");
    });
  });
}

for (const fault of ["none", "unissued", "ended-authority", "foreign-executor", "foreign-operator", "bound", "unknown-provision", "targeted-provision", "malformed"] as const) {
  test(`Issued temporary cleanup inspection is an exact read-only veto, never a new grant (${fault})`, async () => {
    await fixture(async ({ store, auth, path }) => {
      let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
        { chatId: 7, threadId: 55 }, auth)!;
      const group = getTelegramTemporaryThreadInputs(entry)[0];
      entry = store.recordTemporaryThreadInputCancellation(entry, group, auth, id => ({ journalBindingKey: group.journalBindingKey,
        updateId: id, operatorAuthorityId: "telegram-owner:7" }))!;
      const unissued = entry;
      entry = store.issueTemporaryThreadCleanup(entry, auth)!.entry;
      if (["bound", "unknown-provision", "targeted-provision", "malformed"].includes(fault)) {
        const file = JSON.parse(await readFile(path, "utf8"));
        if (fault === "bound") file.workspaceBindings[0].target = entry.target;
        if (fault === "unknown-provision" || fault === "targeted-provision") file.pendingProvisions = [{ id: "unknown", owner: "leader", instanceId: "other", startedAtMs: 1,
          ...(fault === "targeted-provision" ? { target: entry.target } : {}) }];
        if (fault === "malformed") file.threads.push({ owner: "unknown" });
        await writeFile(path, JSON.stringify(file));
      }
      const bytes = await readFile(path, "utf8");
      const authority = fault === "ended-authority" ? { ...auth, isCurrent: () => false } : fault === "foreign-executor"
        ? { ...auth, executor: { instanceId: "other", leaderEpoch: "other" } } : fault === "foreign-operator" ? { ...auth, operatorUserId: 8 } : auth;
      if (fault === "bound" || fault === "targeted-provision" || fault === "malformed") assert.throws(() => store.isTemporaryThreadCleanupCurrent(entry, authority),
        /Protected temporary Thread target conflict|Invalid temporary Thread target evidence/);
      else assert.equal(store.isTemporaryThreadCleanupCurrent(fault === "unissued" ? unissued : entry, authority), fault === "none" || fault === "unknown-provision");
      assert.equal(await readFile(path, "utf8"), bytes, "inspection never repairs, adopts, mutates or consumes the issuance marker");
      if (fault === "none") {
        assert.equal(store.inspectTemporaryThreadTarget(entry, auth)?.kind, "unknown", "an issued target never becomes optimistically disposable");
        assert.equal(store.issueTemporaryThreadCleanup(entry, auth), undefined, "a positive guard observation licenses no second attempt");
      }
    });
  });
}

for (const fault of ["none", "unresolved", "stale-frame", "ended-authority", "unknown-provision", "before-rename", "after-rename", "canonical-drift"] as const) {
  test(`Temporary cleanup issuance is durable, exact and non-replayable (${fault})`, async () => {
    await fixture(async ({ store, open, threads, auth, path }) => {
      let entry = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
        { chatId: 7, threadId: 55 }, auth)!;
      const first = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [300] };
      const second = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] };
      const proof = (updateId: number) => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" });
      entry = store.recordTemporaryThreadInput(entry, second, auth)!;
      entry = store.recordTemporaryThreadInputCancellation(entry, first, auth, proof)!;
      const incomplete = entry;
      if (fault !== "unresolved") entry = store.recordTemporaryThreadInputCancellation(entry, second, auth, proof)!;
      const ownerImages = threads.listWorkspaceBindings();
      const before = await readFile(path, "utf8");
      if (fault === "unknown-provision") {
        const disk = JSON.parse(before);
        disk.pendingProvisions = [{ id: "unknown", owner: "leader", instanceId: "other", startedAtMs: 1 }];
        await writeFile(path, JSON.stringify(disk));
      }
      const retained = await readFile(path, "utf8");
      const contender = open();
      const active = fault === "ended-authority" ? { ...auth, isCurrent: () => false } : auth;
      const candidate = fault === "stale-frame" ? incomplete : entry;
      const publication = open({ onPublicationBoundary: boundary => {
        if (fault === "before-rename" && boundary === "after-write-before-rename") throw new Error("issuance fault before rename");
        if (fault === "after-rename" && boundary === "after-rename") throw new Error("issuance fault after rename");
        if (fault === "canonical-drift" && boundary === "after-write-before-rename") {
          const disk = JSON.parse(retained);
          disk.pendingProvisions = [{ id: "late-unknown", owner: "leader", instanceId: "other", startedAtMs: 1 }];
          writeFileSync(path, JSON.stringify(disk));
        }
      } });
      if (["before-rename", "after-rename", "canonical-drift"].includes(fault)) {
        assert.throws(() => publication.issueTemporaryThreadCleanup(candidate, active), /issuance fault|evidence changed before publication/);
      } else {
        const result = publication.issueTemporaryThreadCleanup(candidate, active);
        assert.equal(result?.issued, fault === "none" || fault === "unknown-provision" ? true : undefined);
      }
      const cold = createTelegramTopicTargetStore({ path }); await cold.load();
      const successor = open({ threadStore: cold });
      const observed = successor.listTemporaryThreads()[0]!;
      assert.equal(observed.cleanupIssued, fault === "none" || fault === "unknown-provision" || fault === "after-rename" ? true : undefined);
      assert.deepEqual(cold.listWorkspaceBindings(), ownerImages, "issuance never changes any Workspace or slot");
      assert.deepEqual(observed.inputs, entry.inputs);
      assert.deepEqual(observed.cancelledInputs, entry.cancelledInputs, "no source settlement is fabricated by issuance");
      if (observed.cleanupIssued) {
        const bytes = await readFile(path, "utf8");
        assert.equal(contender.issueTemporaryThreadCleanup(entry, auth), undefined, "a separately captured contender cannot acquire another attempt");
        assert.equal(successor.issueTemporaryThreadCleanup(observed, auth), undefined, "cold issued state is never a retry grant");
        assert.equal(successor.inspectTemporaryThreadTarget(observed, auth)?.kind, "unknown", "unknown deletion cannot be classified as disposable");
        assert.equal(successor.recordTemporaryThreadInput(observed, { ...first, updateIds: [302] }, auth), undefined);
        assert.equal(await readFile(path, "utf8"), bytes, "duplicate issuance, inspection and refused membership never rewrite the marker");
        const next = { ...auth, executor: { instanceId: "next", leaderEpoch: "next" } };
        const adopted = successor.adoptTemporaryThread(observed, next)!;
        assert.equal(adopted.cleanupIssued, true, "adoption never resets issuance");
        assert.equal(successor.issueTemporaryThreadCleanup(adopted, next), undefined);
        assert.equal(successor.reserveTemporaryThread(temporarySource, temporaryToken, next)?.reserved, false, "retained custody cannot create a replacement tab");
      } else if (fault !== "canonical-drift") {
        assert.equal(await readFile(path, "utf8"), retained, "refusal/pre-publication loss changes no canonical bytes");
        if (fault === "before-rename") assert.equal(successor.issueTemporaryThreadCleanup(observed, auth)?.issued, true,
          "a positively unpublished attempt may receive its first grant; no transport was issued");
      }
    });
  });
}

for (const scenario of ["current", "ended-authority", "adopted-revision"] as const) {
  test(`Forward cleanup withdraws only the live issuer's exact unsent grant (${scenario})`, async () => {
    await fixture(async ({ store, open, auth }) => {
      const target = { chatId: 7, threadId: 55 };
      const created = store.acknowledgeTemporaryThread(
        store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, target, auth,
      )!;
      const group = getTelegramTemporaryThreadInputs(created)[0]!;
      const forwarded = store.recordTemporaryThreadForwardIssued(created, group, auth)!;
      const resolved = store.recordTemporaryThreadInputCompletion(forwarded, group, auth)!;
      let live = true;
      const authority = { ...auth, isCurrent: () => live };
      const issued = store.issueTemporaryThreadCleanup(resolved, authority)!;
      assert.ok(issued.withdrawUnsent);
      const cold = open(), retained = cold.listTemporaryThreads()[0]!;
      assert.equal(cold.issueTemporaryThreadCleanup(retained, authority), undefined, "Disk evidence alone cannot withdraw or reissue a grant");
      if (scenario === "ended-authority") live = false;
      if (scenario === "adopted-revision") {
        const adopted = cold.adoptTemporaryThread(retained, { ...auth, executor: { instanceId: "successor", leaderEpoch: "next" } });
        assert.ok(adopted?.cleanupIssued);
      }
      const before = cold.listTemporaryThreads()[0]!;
      issued.withdrawUnsent();
      const after = cold.listTemporaryThreads()[0]!;
      if (scenario !== "current") {
        assert.deepEqual(after, before, "Obsolete execution cannot change a retained grant");
        return;
      }
      assert.equal(after.cleanupIssued, undefined);
      assert.equal(after.revision, retained.revision + 1);
      assert.deepEqual(after.completedInputs, [group]);
      assert.deepEqual(after.forwardedInputs, [group]);
      const next = cold.issueTemporaryThreadCleanup(after, authority)!;
      issued.withdrawUnsent();
      assert.deepEqual(cold.listTemporaryThreads(), [next.entry], "The old closure cannot clear a newer grant");
    });
  });
}

test("Temporary cleanup marker rejects malformed and nonterminal cold evidence", async () => {
  await fixture(async ({ store, auth, path }) => {
    store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      { chatId: 7, threadId: 55 }, auth);
    const valid = await readFile(path, "utf8");
    for (const marker of [false, "issued", true]) {
      const disk = JSON.parse(valid); disk.workspaceRestore.temporaryThreads[0].cleanupIssued = marker;
      const bytes = JSON.stringify(disk); await writeFile(path, bytes);
      assert.throws(() => store.listTemporaryThreads(), /Invalid Workspace Restore evidence/);
      assert.equal(await readFile(path, "utf8"), bytes, "invalid issuance is never repaired away");
    }
  });
});

for (const kind of ["legacy", "unknown-protocol", "missing-membership"] as const) {
  test(`Temporary Forward coverage is creation-only and strict (${kind})`, async () => {
    await fixture(async ({ store, open, auth, path }) => {
      const reserved = store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry;
      assert.equal(reserved.forwardProtocol, "one-shot-v1");
      store.acknowledgeTemporaryThread(reserved, { chatId: 7, threadId: 55 }, auth);
      const disk = JSON.parse(await readFile(path, "utf8")), entry = disk.workspaceRestore.temporaryThreads[0];
      if (kind === "legacy") delete entry.forwardProtocol;
      if (kind === "unknown-protocol") entry.forwardProtocol = "one-shot-v2";
      if (kind === "missing-membership") delete entry.inputs;
      await writeFile(path, JSON.stringify(disk));
      const cold = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
      const retained = open({ threadStore: cold });
      if (kind !== "legacy") {
        assert.throws(() => retained.listTemporaryThreads(), /Invalid Workspace Restore evidence/);
        return;
      }
      const legacy = retained.listTemporaryThreads()[0]!;
      assert.equal(legacy.forwardProtocol, undefined, "an absent legacy field cannot establish unissued coverage");
      const next = { ...auth, executor: { instanceId: "next", leaderEpoch: "next" } };
      let adopted = retained.adoptTemporaryThread(legacy, next)!;
      assert.equal(adopted.forwardProtocol, undefined, "adoption is never a protocol upgrade");
      assert.equal(retained.reserveTemporaryThread(temporarySource, temporaryToken, next)?.entry.forwardProtocol, undefined,
        "reuse is never another creation or coverage publication");
      const group = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] };
      adopted = retained.recordTemporaryThreadInput(adopted, group, next)!;
      const issued = retained.recordTemporaryThreadForwardIssued(adopted, group, next)!;
      assert.equal(issued.forwardProtocol, undefined, "one new group grant cannot certify that legacy groups never ran");
      assert.deepEqual(issued.forwardedInputs, [group]);
    });
  });
}

test("Temporary Thread retirement is exact, executor-fenced and monotonic", async () => {
  await fixture(async ({ store, auth, path }) => {
    const created = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      { chatId: 7, threadId: 55 }, auth)!;
    const revision = JSON.parse(await readFile(path, "utf8")).workspaceRestore.revision;
    const next = { ...auth, executor: { instanceId: "next", leaderEpoch: "next" } };
    assert.equal(store.retireTemporaryThread(created, next), undefined, "an unadopted executor cannot retire");
    const adopted = store.adoptTemporaryThread(created, next)!;
    assert.deepEqual(adopted.executor, next.executor);
    assert.equal(store.retireTemporaryThread(created, next), undefined, "stale evidence cannot retire");
    assert.equal(store.retireTemporaryThread(adopted, auth), undefined, "the predecessor is fenced after adoption");
    assert.deepEqual(store.retireTemporaryThread(adopted, next), adopted);
    const file = JSON.parse(await readFile(path, "utf8")).workspaceRestore;
    assert.equal(file.temporaryThreads, undefined);
    assert.ok(file.revision > revision, "retirement keeps the revision monotonic");
    assert.equal(store.retireTemporaryThread(adopted, next), undefined);
    const reused = store.reserveTemporaryThread(temporarySource, temporaryToken, next)!;
    assert.equal(reused.reserved, true, "only explicit retirement frees the source for a later attempt");
  });
});

test("Temporary Thread evidence is strict and bounded", async () => {
  await fixture(async ({ store, auth, path }) => {
    for (let index = 0; index < 26; index += 1) {
      store.reserveTemporaryThread({ ...temporarySource, updateId: 400 + index }, index.toString(16).padStart(32, "0"), auth);
    }
    assert.throws(() => store.reserveTemporaryThread(temporarySource, temporaryToken, auth), /Temporary Thread capacity reached/);
    const valid = await readFile(path, "utf8");
    for (const tamper of ["token", "duplicate-source", "empty", "target-chat"] as const) {
      const file = JSON.parse(valid);
      const entries = file.workspaceRestore.temporaryThreads;
      if (tamper === "token") entries[0].token = "short";
      if (tamper === "duplicate-source") entries[1].source = entries[0].source;
      if (tamper === "empty") file.workspaceRestore.temporaryThreads = [];
      if (tamper === "target-chat") Object.assign(entries[0], { phase: "created", target: { chatId: 8, threadId: 5 } });
      await writeFile(path, JSON.stringify(file), { mode: 0o600 });
      const cold = createTelegramTopicTargetStore({ path });
      await assert.rejects(() => cold.load(), /Workspace Restore evidence/, tamper);
    }
  });
});

test("Generic cleanup protection covers temporary tabs and fails closed on unreadable evidence", async () => {
  await fixture(async ({ store, threads, auth, path }) => {
    const target = { chatId: 7, threadId: 55 };
    const protection = createTelegramCleanupTargetProtection(threads);
    const action = { kind: "close-delete-unbound-topic", target } as Parameters<typeof protection>[1];
    assert.equal(protection(target, action), false);
    store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry, target, auth);
    assert.equal(protection(target, action), true, "a fresh disk read sees the tab without reloading the warm store");
    assert.equal(protection({ chatId: 7, threadId: 56 }, action), false);
    await writeFile(path, "{broken", { mode: 0o600 });
    assert.equal(protection({ chatId: 7, threadId: 56 }, action), true, "unreadable evidence protects");
  });
});

for (const scenario of ["temporary", "bound", "creating", "stale-frame", "owner-loss", "scope-loss",
  "malformed-row", "malformed-array", "target-owner", "unknown-provision", "corrupt"] as const) {
  test(`Cold temporary target inspection is exact, strict and read-only (${scenario})`, async () => {
    await fixture(async ({ store, open, threads, auth, path, request }) => {
      const target = { chatId: 7, threadId: 55 };
      const input = { journalBindingKey: temporarySource.journalBindingKey, updateIds: [temporarySource.updateId] };
      const expected = scenario === "bound"
        ? store.registerCancelledOrphanThread(input, target, temporaryToken, { ...auth, sessionGeneration: 1 }, updateId => ({
            journalBindingKey: input.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7",
            retainedPath: join(dirname(path), "orphan-source.json"),
            originalTarget: { ...target, messageId: updateId, sourceSha256: "a".repeat(64) },
          }))
        : (() => {
            const reserved = store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry;
            return scenario === "creating" ? reserved : store.acknowledgeTemporaryThread(reserved, target, auth);
          })();
      assert.ok(expected);
      const next = { ...auth, executor: { instanceId: "successor", leaderEpoch: "successor-epoch" } };
      const cold = createTelegramTopicTargetStore({ path }); await cold.load();
      const reopened = open({ threadStore: cold });
      if (scenario === "bound") {
        threads.upsertWorkspaceBinding({ ...request.binding, target });
        threads.upsert({ ...request.owner, target });
        await threads.persist();
      }
      if (scenario === "stale-frame") store.recordTemporaryThreadInput(expected,
        { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] }, auth);
      if (scenario === "target-owner") {
        const file = JSON.parse(await readFile(path, "utf8"));
        file.threads.push({ ...file.threads[0], target, instanceId: "foreign", slot: "B" });
        await writeFile(path, JSON.stringify(file), { mode: 0o600 });
      }
      if (scenario === "unknown-provision") {
        threads.upsertPendingProvision({ id: "unknown", owner: "manual-follower", instanceId: "foreign", startedAtMs: 1000 });
        await threads.persist();
      }
      if (scenario === "malformed-row" || scenario === "malformed-array") {
        const file = JSON.parse(await readFile(path, "utf8"));
        file.workspaceBindings = scenario === "malformed-row" ? [null] : {};
        await writeFile(path, JSON.stringify(file), { mode: 0o600 });
      }
      if (scenario === "corrupt") await writeFile(path, "{broken", { mode: 0o600 });
      if (scenario === "owner-loss") {
        let checks = 0;
        next.isCurrent = () => ++checks < 3;
      }
      const before = await readFile(path, "utf8");
      const inspect = () => (scenario === "scope-loss" ? open({ threadStore: cold, isCurrentScope: () => false }) : reopened)
        .inspectTemporaryThreadTarget(expected, next);
      if (scenario === "malformed-row" || scenario === "malformed-array") assert.throws(inspect, /Invalid temporary Thread target evidence/);
      else if (scenario === "corrupt") assert.throws(inspect);
      else if (scenario === "target-owner") assert.throws(inspect, /Protected temporary Thread target conflict/);
      else {
        const observed = inspect();
        if (scenario === "stale-frame" || scenario === "owner-loss" || scenario === "scope-loss") assert.equal(observed, undefined);
        else if (scenario === "bound") {
          assert.equal(observed?.kind, "bound");
          if (observed?.kind !== "bound") assert.fail("Exact canonical binding required");
          assert.deepEqual(observed.binding.target, target);
          assert.equal(observed.binding.sessionId, "session");
          assert.equal(cold.listWorkspaceBindings()[0]?.target.threadId, 10, "fresh inspection never trusts the cached predecessor projection");
          observed.binding.target.threadId = 999;
          assert.equal(reopened.inspectTemporaryThreadTarget(expected, next)?.kind, "bound");
        } else assert.deepEqual(observed, { kind: scenario === "temporary" || scenario === "unknown-provision" ? "temporary" : "unknown" });
      }
      assert.equal(await readFile(path, "utf8"), before, "no observation adopts, consumes, resets or publishes facts");
      if (!["malformed-row", "malformed-array", "corrupt"].includes(scenario)) {
        assert.deepEqual(reopened.listTemporaryThreads()[0]?.executor, auth.executor, "the successor never adopts the predecessor executor");
      }
    });
  });
}

test("New-world forgetting retains created issued Forward cleanup and still forgets unissued tabs", async () => {
  await fixture(async ({ store, open, auth, path }) => {
    const target = { chatId: 7, threadId: 55 };
    let entry = store.acknowledgeTemporaryThread(
      store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      target,
      auth,
    )!;
    const group = getTelegramTemporaryThreadInputs(entry)[0]!;
    entry = store.recordTemporaryThreadForwardIssued(entry, group, auth)!;
    entry = store.recordTemporaryThreadInputCompletion(entry, group, auth)!;
    assert.equal(isTelegramTemporaryThreadFullyResolved(entry), true);
    const issued = store.issueTemporaryThreadCleanup(entry, auth)!;
    assert.equal(issued.issued, true);
    assert.equal(issued.entry.cleanupIssued, true);
    const unissued = store.acknowledgeTemporaryThread(
      store.reserveTemporaryThread({ journalBindingKey: "cold", updateId: 301 }, "b".repeat(32), auth)!.entry,
      { chatId: 7, threadId: 56 },
      auth,
    )!;
    const cold = createTelegramTopicTargetStore({ path, getNowMs: () => 1000 });
    await cold.load();
    const restarted = open({ threadStore: cold });
    assert.deepEqual(restarted.listTemporaryThreads(), [issued.entry, unissued]);
    const successor = { executor: { instanceId: "successor", leaderEpoch: "new" }, operatorUserId: 7, isCurrent: () => true };
    const forgotten = restarted.forgetPreviousWorld(successor)!;
    assert.deepEqual(forgotten.temporaryThreads, [unissued], "Normal unissued previous-world forgetting is unchanged");
    assert.deepEqual(restarted.listTemporaryThreads(), [issued.entry], "Issued Forward cleanup survives restart instead of reopening deletion");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).workspaceRestore.temporaryThreads, [issued.entry],
      "Retained issuance stays canonical");
    assert.deepEqual(restarted.inspectTemporaryThreadTarget(issued.entry, successor), { kind: "unknown" });
    assert.equal(restarted.issueTemporaryThreadCleanup(issued.entry, successor), undefined);
    const adopted = restarted.adoptTemporaryThread(issued.entry, successor)!;
    assert.equal(adopted.cleanupIssued, true);
    assert.equal(restarted.issueTemporaryThreadCleanup(adopted, successor), undefined, "Adoption never renews delete authority");
  });
});

test("New-world forgetting removes only this operator's previous-instance state atomically", async () => {
  await fixture(async ({ store, request, auth }) => {
    const successor = { executor: { instanceId: "successor", leaderEpoch: "new" }, operatorUserId: 7, isCurrent: () => true };
    const foreign = { executor: { instanceId: "leader", leaderEpoch: "epoch" }, operatorUserId: 8, isCurrent: () => true };
    const intent = await store.commitLiveRebind(request, recipient("leader"), auth);
    assert.ok(intent);
    const previous = store.reserveTemporaryThread({ journalBindingKey: "cold", updateId: 1 }, "a".repeat(32), auth)!.entry;
    const own = store.reserveTemporaryThread({ journalBindingKey: "cold", updateId: 2 }, "b".repeat(32), successor)!.entry;
    const other = store.reserveTemporaryThread({ journalBindingKey: "cold", updateId: 3 }, "c".repeat(32), foreign)!.entry;
    const before = store.listTemporaryThreads();
    assert.equal(store.forgetPreviousWorld({ ...successor, isCurrent: () => false }), undefined);
    assert.deepEqual(store.listTemporaryThreads(), before);
    assert.deepEqual(store.listLiveRebindings(), [intent]);
    assert.deepEqual(store.forgetPreviousWorld(successor), { liveRebindings: [intent], temporaryThreads: [previous] });
    assert.deepEqual(store.listLiveRebindings(), []);
    assert.deepEqual(store.listTemporaryThreads(), [own, other], "current-instance and other-operator state stay");
    assert.deepEqual(store.forgetPreviousWorld(successor), { temporaryThreads: [] });
  });
});

test("A follower cannot publish temporary Thread evidence", async () => {
  await fixture(async ({ store, auth, path, open }) => {
    const follower = createTelegramTopicTargetStore({ path, canPersist: () => false }); await follower.load();
    const before = await readFile(path, "utf8");
    assert.equal(open({ threadStore: follower }).reserveTemporaryThread(temporarySource, temporaryToken, auth), undefined);
    assert.equal(await readFile(path, "utf8"), before);
    const created = store.acknowledgeTemporaryThread(store.reserveTemporaryThread(temporarySource, temporaryToken, auth)!.entry,
      { chatId: 7, threadId: 55 }, auth)!;
    const published = await readFile(path, "utf8");
    assert.equal(open({ threadStore: follower }).recordTemporaryThreadInput(created,
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [301] }, auth), undefined);
    assert.equal(await readFile(path, "utf8"), published, "membership publication never borrows leader persistence");
    assert.equal(open({ threadStore: follower }).recordTemporaryThreadInputCancellation(created,
      { journalBindingKey: temporarySource.journalBindingKey, updateIds: [300] }, auth,
      updateId => ({ journalBindingKey: temporarySource.journalBindingKey, updateId, operatorAuthorityId: "telegram-owner:7" })), undefined);
    assert.equal(await readFile(path, "utf8"), published, "cancellation facts cannot borrow leader persistence either");
  });
});

for (const fault of ["authority", "operator", "epoch", "owner", "no-commit"] as const) {
  test(`Live Rebind rechecks authority at publication (${fault})`, async () => {
    let owns = true;
    let change: (() => void) | undefined;
    await fixture(async ({ store, request, auth, path }) => {
      change = () => {
        if (fault === "authority") auth.isCurrent = () => false;
        if (fault === "operator") auth.operatorUserId = 8;
        if (fault === "epoch") auth.executor.leaderEpoch = "changed";
        if (fault === "owner") owns = false;
      };
      const before = await readFile(path, "utf8");
      assert.equal(await store.commitLiveRebind(request, recipient("leader"), auth), undefined);
      assert.equal(await readFile(path, "utf8"), before);
    }, "leader", { onPublicationBoundary(at) { if (at === "after-write-before-rename") change?.(); } },
      { commitPersist(commit) { if (!owns) return false; if (!change || fault !== "no-commit") commit(); return true; } });
  });
}

for (const fault of ["profile", "token", "schema", "duplicate", "revision", "missing", "permissions", "bytes", "json", "hardlink"] as const) {
  test(`Live Rebind refuses unverifiable evidence without repair (${fault})`, async () => {
    if (fault === "permissions" && process.platform === "win32") return;
    await fixture(async ({ store, open, threads, request, auth, path }) => {
      assert.ok(await store.commitLiveRebind(request, recipient("leader"), auth));
      const snapshot = JSON.parse(await readFile(path, "utf8"));
      const file = snapshot.workspaceRestore;
      if (fault === "profile") file.profileName = "other";
      if (fault === "token") file.tokenSha256 = "b".repeat(64);
      if (fault === "schema") file.futureAuthority = true;
      if (fault === "duplicate") file.liveRebindings.push(file.liveRebindings[0]);
      if (fault === "revision") file.revision = 0;
      if (fault === "missing") await rm(path);
      else await writeFile(path, fault === "json" ? "invalid-json" : JSON.stringify(snapshot));
      if (fault === "hardlink") await link(path, `${path}.alias`);
      if (fault === "permissions") await chmod(path, 0o644);
      const before = await readFile(path, "utf8").catch(() => undefined);
      const reader = fault === "bytes" ? open({ maxBytes: 1 }) : store;
      assert.throws(() => reader.listLiveRebindings());
      assert.throws(() => reader.reserveTemporaryThread(temporarySource, temporaryToken, auth));
      if (fault !== "bytes") {
        await assert.rejects(threads.load());
        await assert.rejects(threads.persist());
      }
      assert.equal(await readFile(path, "utf8").catch(() => undefined), before);
    });
  });
}

for (const collision of ["none", "slot", "binding", "source-target", "destination", "source-input"] as const) {
  test(`Live Rebind commit refuses overlapping source or target authority (${collision})`, async () => {
    await fixture(async ({ store, threads, request, auth, path }) => {
      assert.ok(await store.commitLiveRebind(request, recipient("leader"), auth));
      const before = await readFile(path, "utf8");
      const other = structuredClone(request);
      other.operationId = "other";
      other.binding = { ...request.binding, ...createTelegramWorkspaceBindingIdentity("/other", 0, "other")!,
        target: { chatId: 7, threadId: 99 }, slot: "B" };
      other.owner = { ...request.owner, profileKey: "cwd:/other", instanceId: "other",
        owner: { kind: "leader", cwd: "/other", instanceId: "other" }, target: { chatId: 7, threadId: 99 }, slot: "B" };
      other.target = { chatId: 7, threadId: 100 };
      other.source.updateIds = [200];
      if (collision === "slot") other.binding.slot = other.owner.slot = "A";
      if (collision === "binding") {
        other.binding = { ...other.binding, ...createTelegramWorkspaceBindingIdentity("/repo", 0, "session")! };
        other.owner.owner = { kind: "leader", cwd: "/repo", instanceId: "other" };
        other.owner.profileKey = "cwd:/repo";
      }
      if (collision === "source-target") other.binding.target.threadId = other.owner.target.threadId = 10;
      if (collision === "destination") other.target.threadId = 42;
      if (collision === "source-input") other.source.updateIds = [101];
      threads.upsertWorkspaceBinding(other.binding);
      threads.upsert(other.owner);
      if (["slot", "binding", "source-target"].includes(collision)) {
        await assert.rejects(() => threads.persist(), /Protected Workspace Restore/);
        assert.equal(await readFile(path, "utf8"), before);
        return;
      }
      await threads.persist();
      other.binding = threads.listWorkspaceBindings().find(binding => binding.bindingKey === other.binding.bindingKey)!;
      other.owner = threads.getByProfileKey(other.owner.profileKey)!;
      assert.equal(!!await store.commitLiveRebind(other, { kind: "leader", instanceId: "other", sessionId: "other", generation: "registration" }, auth), collision === "none");
      assert.equal(store.listLiveRebindings().length, collision === "none" ? 2 : 1);
    });
  });
}

for (const fault of ["identity", "commit-port"] as const) {
  test(`Live Rebind captures its storage identity and prepared ports (${fault})`, async () => {
    await fixture(async ({ request, auth, path }) => {
      const nativeOptions = { path, commitPersist(commit: () => void) { if (fault === "commit-port") return false; commit(); return true; } };
      const options = { profileName: "default", tokenSha256: "a".repeat(64) };
      const store = createTelegramTopicTargetStore(nativeOptions).workspaceRestore(options);
      options.profileName = "other";
      options.tokenSha256 = "b".repeat(64);
      nativeOptions.commitPersist = commit => { commit(); return true; };
      assert.equal(!!await store.commitLiveRebind(request, recipient("leader"), auth), fault === "identity");
      const file = JSON.parse(await readFile(path, "utf8"));
      if (fault === "identity") assert.equal(file.workspaceRestore.profileName, "default");
      else assert.equal(file.workspaceRestore, undefined);
    });
  });
}

for (const fault of ["permissions", "hardlink", "symlink", "snapshot-bytes", "legacy-file", "legacy-receipt", "legacy-revision"] as const) {
  test(`First atomic Live Rebind refuses unsafe storage without migration or repair (${fault})`, async () => {
    if (process.platform === "win32" && ["permissions", "symlink"].includes(fault)) return;
    await fixture(async ({ open, threads, request, auth, path }) => {
      const legacyPath = join(dirname(path), "workspace-restore.json");
      if (fault === "permissions") await chmod(path, 0o644);
      if (fault === "hardlink") await link(path, `${path}.alias`);
      if (fault === "symlink") { await rename(path, `${path}.original`); await symlink(`${path}.original`, path); }
      if (fault === "snapshot-bytes") await writeFile(path, " ".repeat(8 * 1024 * 1024 + 1));
      if (fault === "legacy-file") await writeFile(legacyPath, '{"version":1,"operations":[{"phase":"prepared"}]}');
      if (fault === "legacy-receipt" || fault === "legacy-revision") {
        const file = JSON.parse(await readFile(path, "utf8"));
        file.workspaceRelocations = fault === "legacy-receipt" ? [{ operationId: "unmigrated" }] : [];
        file.workspaceRelocationRevision = 2;
        await writeFile(path, JSON.stringify(file));
      }
      const before = await readFile(path, "utf8");
      await assert.rejects(open({ legacyPath }).commitLiveRebind(request, recipient("leader"), auth), /private regular file|Unmigrated Workspace/);
      if (["hardlink", "symlink", "snapshot-bytes", "legacy-receipt", "legacy-revision"].includes(fault)) await assert.rejects(threads.load());
      assert.equal(await readFile(path, "utf8"), before);
      if (fault === "legacy-file") assert.equal(await readFile(legacyPath, "utf8"), '{"version":1,"operations":[{"phase":"prepared"}]}');
    });
  });
}

test("Live Rebind capacity failure publishes neither an operation nor relocation", async () => {
  await fixture(async ({ store, open, request, auth, path }) => {
    const before = await readFile(path, "utf8");
    await assert.rejects(open({ maxBytes: 1 }).commitLiveRebind(request, recipient("leader"), auth), /byte capacity/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(store.listLiveRebindings(), []);
    assert.equal((await store.commitLiveRebind(request, recipient("leader"), auth))?.phase, "rebound");
  });
});
