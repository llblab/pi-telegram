/**
 * Durable Telegram inbound update journal regressions
 * Zones: telegram inbound, filesystem authority, crash recovery
 * Covers schema, identity, dedupe, capacity, atomic publication, and cross-process serialization
 */

import { spawn, spawnSync } from "node:child_process";
import { getTelegramMediaGroupKey } from "../lib/media.ts";
import type { TelegramUpdate } from "../lib/telegram-api.ts";
import { existsSync, readSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { createTestSourceAbandonmentInspector } from "./fixtures/shared.ts";
import { runNodeEval } from "./fixtures/node-eval.ts";
import { getTelegramProcessBirthIdentity } from "../lib/process-identity.ts";
import { createTelegramConfigStore } from "../lib/config.ts";
import { withTelegramFileTransaction, withTelegramRuntimeStateTransaction, TelegramFileTransactionBusyError, tryTelegramSqliteTransaction } from "../lib/locks.ts";
import { sweepFromPeer } from "./fixtures/workspace.ts";
import { resolveTelegramFollowerJournalPath, resolveTelegramSessionJournalPath, resolveTelegramSessionPollingJournalPath } from "../lib/paths.ts";
import { createTelegramJournalSourceSerialization, discardRetiredTelegramSessionJournal, TelegramJournalSourceBusyError, runTelegramJournalStatePhase,
  TELEGRAM_ROUTING_INPUT_TTL_MS,
  canRetainTelegramRoutingText,
  createTelegramUpdateJournalBindingKey,
  createTelegramUpdateJournalEntryDigest,
  createTelegramUpdateJournalInputSourceDigest,
  transitionTelegramUpdateJournalInputAcquisition,
  transitionTelegramUpdateJournalInputBegin,
  transitionTelegramUpdateJournalInputCompletion,
  transitionTelegramUpdateJournalInputQueueGroup,
  type TelegramUpdateJournalInputQueueGroupSource,
  createTelegramUpdateJournalBindingRuntime,
  createTelegramUpdateJournalBotIdentity,
  TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
  createTelegramUpdateQueueHandoffToken,
  discoverTelegramFollowerJournalPaths,
  discoverTelegramSessionJournalPaths,
  discoverTelegramRecipientJournalPaths,
  inspectTelegramUpdateJournalFamily,
  readTelegramUpdateJournalSource,
  inspectTelegramProfileJournalNamespace,
  inspectTelegramSessionJournalNamespace,
  isTelegramThreadCleanupJournalNamespaceClear,
  inspectTelegramUpdateJournalRetention,
  createTelegramUpdateJournalReceiptScope,
  createTelegramUpdateJournalReceiptScopeResolver,
  createTelegramUpdateJournalRuntimeBindingResolver,
  createTelegramUpdateJournalReferenceRegistry,
  getTelegramUpdateJournalBindingPath,
  getTelegramUpdateJournalLowCursorStopPath,
  publishTelegramUpdateJournalSegment,
  getTelegramJournalFamilyMutexPath,
  getTelegramJournalSourceMutexPath,
  withTelegramJournalFamilyTransaction,
  TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES,
  TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT,
  createTelegramUpdateJournalStore,
  createTelegramUnifiedInputJournalView,
  prepareTelegramUnifiedPollingSource,
  getTelegramUpdateJournalAdmissionScopes,
  TelegramUpdateJournalError,
  type TelegramJournaledUpdate,
  type TelegramUpdateJournalAbandonedPendingEvidence,
  type TelegramUpdateJournalEntry,
  type TelegramUpdateJournalFile,
  type TelegramUnifiedInputJournalCandidate,
  type TelegramUpdateJournalStoreOptions,
} from "../lib/journal.ts";
import {
  createTelegramWorkspaceAdmissionLedger,
  createTelegramWorkspaceAdmissionProfileKey,
  TelegramWorkspaceAdmissionError,
  type TelegramWorkspaceAdmissionLedger,
} from "../lib/workspace-admission.ts";

const workerPath = fileURLToPath(
  new URL("./fixtures/journal-worker.ts", import.meta.url),
);

test("Follower journal discovery is profile-exact, segment-aware, and fail-closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-journal-discovery-"));
  try {
    const defaultA = join(dir, "follower-inbox-aaaaaaaaaaaaaaaa.json");
    const defaultB = join(dir, "follower-inbox-bbbbbbbbbbbbbbbb.json");
    const namedC = join(dir, "follower-inbox-cccccccccccccccc.work.json");
    await writeFile(defaultA, "{}\n");
    await mkdir(`${defaultA}.segments`);
    await mkdir(`${defaultB}.segments`);
    await writeFile(namedC, "{}\n");
    await mkdir(join(dir, "follower-inbox-dddddddddddddddd.json"));
    await writeFile(join(dir, "follower-inbox-not-a-hash.json"), "{}\n");
    assert.deepEqual(discoverTelegramFollowerJournalPaths({ directory: dir }), {
      paths: [defaultA, defaultB], complete: false,
    });
    assert.deepEqual(discoverTelegramFollowerJournalPaths({ directory: dir, profileName: "work" }), {
      paths: [namedC], complete: true,
    });
    assert.deepEqual(discoverTelegramFollowerJournalPaths({
      directory: join(dir, "missing"), profileName: "work",
    }), { paths: [], complete: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function withJournalAdmissionFixture(
  run: (fixture: { path: string; options: TelegramUpdateJournalStoreOptions }) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-journal-admission-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "123:synthetic-admission" });
  const configPath = join(dir, "telegram.json");
  try {
    await writeFile(configPath, JSON.stringify({ profiles: { work: { botToken: "123:synthetic-admission", allowedUserId: 7 } } }));
    const config = createTelegramConfigStore({ agentDir: dir, configPath });
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    await config.load(); config.activateProfile("work");
    const runtime = { instanceId: "owner", processId: process.pid, processBirthId: `${process.pid}:fixture-birth` };
    let held = false;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "workspace-admission.json"),
      profileKey: "fixture:work", owner: { processId: runtime.processId, processBirthId: runtime.processBirthId },
      getProcessLiveness: () => "alive" });
    await run({ path, options: {
      path, profileName: "work", botIdentity, queueRuntimeIdentity: runtime, workspaceAdmission: ledger,
      sourceAccess: { directory: dir, limits: { maxFiles: 1000, maxBytes: 10_000_000, maxEntries: 100, maxWork: 100_000 } },
      withSourceSerialization(operation) {
        assert.equal(isJournalFamilyHeld(path), false);
        return journalSerialization(() => { held = true; try { return operation(); } finally { held = false; } });
      },
      withPairingAdmission(publish) {
        assert.ok(ledger.read().leases.length > 0);
        return config.withPairingAdmission("work", botIdentity.tokenSha256, excluded => {
          held = true; try { return publish(excluded); } finally { held = false; }
        });
      },
      onPublicationBoundary() {
        assert.equal(held, true);
        assert.ok(ledger.read().leases.length > 0);
      },
    } });
    assert.deepEqual(ledger.read().leases, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("Legacy journal mutations honor the optional outer writer admission fence", async () => {
  await withJournalAdmissionFixture(async ({ options, path }) => {
    const { onPublicationBoundary: _boundary, ...base } = options;
    let allowed = false;
    let admissions = 0;
    const order: string[] = [];
    const store = createTelegramUpdateJournalStore({ ...base,
      withWriterAdmission(operation) {
        admissions += 1;
        order.push("writer-admission");
        if (!allowed) throw new Error("writer fence closed");
        return operation();
      },
      withSourceSerialization(operation) {
        order.push("source-serialization");
        return base.withSourceSerialization!(operation);
      },
      withPairingAdmission(publish) {
        order.push("pairing-serialization");
        return base.withPairingAdmission!(publish);
      },
    });
    assert.throws(() => store.appendBatch([{ update_id: 1 }], 1), /writer fence closed/);
    assert.equal(existsSync(path), false);
    assert.deepEqual(order, ["writer-admission"]);
    order.length = 0;
    allowed = true;
    assert.deepEqual(store.appendBatch([{ update_id: 1 }], 1).addedUpdateIds, [1]);
    // Sender admission holds config authority outside the journal's own source serialization.
    assert.deepEqual(order, ["writer-admission", "pairing-serialization", "source-serialization"]);
    allowed = false;
    assert.throws(() => store.removeCompleted([1]), /writer fence closed/);
    assert.throws(() => store.abandonPending({
      journalBindingKey: createTelegramUpdateJournalBindingKey(options),
      entry: { updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: "pending" },
      operatorAuthorityId: "fixture-owner", isCurrent: () => true,
    }), /writer fence closed/);
    assert.throws(() => store.read(), /writer fence closed/);
    assert.throws(() => store.inspectPendingRetention({ updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: "pending" }), /writer fence closed/);
    allowed = true;
    assert.deepEqual(store.read().entries.map(entry => entry.updateId), [1]);
    assert.equal(admissions, 7);
  });
});

test("Journal reference registry bounds and exactly releases process-local leases", async () => {
  const registry = createTelegramUpdateJournalReferenceRegistry({ maxActive: 2 });
  const releaseLeader = registry.acquire({ referenceClass: "leader-lifecycle",
    recoveryKey: "journal:leader" });
  const releasePolling = registry.acquire({ referenceClass: "polling-cursor",
    recoveryKey: "journal:leader" });
  assert.deepEqual(registry.list(), [
    { referenceClass: "leader-lifecycle", recoveryKey: "journal:leader" },
    { referenceClass: "polling-cursor", recoveryKey: "journal:leader" },
  ]);
  assert.throws(() => registry.acquire({ referenceClass: "polling-bootstrap",
    recoveryKey: "journal:leader" }), /unavailable or full/);
  releasePolling();
  assert.throws(releasePolling, /lease is stale/);
  releaseLeader();
  assert.deepEqual(registry.list(), []);
  const releaseOperator = registry.acquire({ referenceClass: "operator-disposition",
    recoveryKey: "journal:leader" });
  assert.deepEqual(registry.list(), [
    { referenceClass: "operator-disposition", recoveryKey: "journal:leader" },
  ]);
  releaseOperator();
  assert.deepEqual(registry.list(), []);
  let rejectOperation!: (error: Error) => void;
  const pending = registry.withReference({ referenceClass: "polling-bootstrap",
    recoveryKey: "journal:leader" }, () => new Promise<void>((_resolve, reject) => {
      rejectOperation = reject;
    }));
  assert.deepEqual(registry.list(), [
    { referenceClass: "polling-bootstrap", recoveryKey: "journal:leader" },
  ]);
  rejectOperation(new Error("operation failed"));
  await assert.rejects(pending, /operation failed/);
  assert.deepEqual(registry.list(), []);
});

for (const version of [3, 4] as const)
test(`Custody v${version} decodes input claims without granting the ordinary store access`, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-custody-codec-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-custody-codec" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42",
    sessionGeneration: 1, acquisitionId: "claim-42", acquiredAtMs: 100 };
  const entry = { updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending",
    inputClaim: { phase: "ready", owner, recipientBindingKey: "workspace:receiver",
      executionUpdate: { update_id: 42, message: { text: "routed", message_thread_id: 9 } } } };
  const file = { version, profile: "work", botIdentity, acceptedThroughUpdateId: 42, entries: [entry] };
  const input = { directory: dir, path, profile: "work", botIdentity, version,
    limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
  const validHandoff = { handoffId: `input-handoff-${"a".repeat(32)}`, offeredAtMs: 100,
    recipientOwner: { instanceId: "recipient", processId: 43, processBirthId: "birth-43", sessionGeneration: 2 } };
  try {
    await mkdir(join(dir, "runtime"), { mode: 0o700 });
    for (const phase of ["ready", "running"] as const) {
      file.entries[0]!.inputClaim.phase = phase;
      await writeFile(path, JSON.stringify(file));
      const before = await readFile(path);
      const result = readTelegramUpdateJournalSource(input);
      assert.equal(result.kind, "present");
      if (result.kind !== "present") assert.fail("Expected owned input evidence");
      assert.deepEqual(result.file, file);
      assert.deepEqual(inspectTelegramUpdateJournalFamily(input), result);
      assert.throws(() => readTelegramUpdateJournalSource({ ...input,
        limits: { ...input.limits, maxBytes: before.length - 1 } }), (error) => isJournalError(error, "capacity"));
      assert.throws(() => readTelegramUpdateJournalSource({ ...input, version: 2 }),
        (error) => isJournalError(error, "unsupported-version"));
      assert.equal(createTelegramUpdateJournalReceiptScope({ profileName: result.file.profile,
        botIdentity: result.file.botIdentity }), createTelegramUpdateJournalReceiptScope({ profileName: "work", botIdentity }));
      for (const paired of [false, true]) {
        const store = createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity,
          ...(paired ? { withPairingAdmission: <T>(publish: (excluded: boolean) => T) => publish(false) } : {}) });
        assert.throws(() => store.read(), (error) => isJournalError(error, "unsupported-version"));
        assert.throws(() => store.appendBatch([{ update_id: 43 }], 43), (error) => isJournalError(error, "unsupported-version"));
        assert.throws(() => store.removeCompleted([42]), (error) => isJournalError(error, "unsupported-version"));
      }
      assert.deepEqual(await readFile(path), before);
      assert.deepEqual((await readdir(dir)).sort(), ["inbox.work.json", "runtime"]);
      assert.deepEqual((await readdir(join(dir, "runtime"))).sort(), ["inbox.work.json.mutex.sqlite", "journals.mutex.sqlite"]);
    }
    const offeredFile = structuredClone(file);
    offeredFile.entries[0]!.inputClaim.phase = "ready";
    Reflect.set(offeredFile.entries[0]!.inputClaim, "handoff", validHandoff);
    await writeFile(path, JSON.stringify(offeredFile));
    const offeredEvidence = readTelegramUpdateJournalSource(input);
    assert.equal(offeredEvidence.kind, "present");
    if (offeredEvidence.kind === "present") {
      assert.deepEqual(offeredEvidence.file.entries[0]!.inputClaim?.handoff, validHandoff);
    }
    const validProvenance = { owner, recipientBindingKey: "workspace:receiver",
      executionUpdate: { update_id: 42, message: { text: "routed", message_thread_id: 9 } } };
    const queuedFile = structuredClone(file);
    const queuedEntry = queuedFile.entries[0]!;
    Reflect.deleteProperty(queuedEntry, "inputClaim");
    Object.assign(queuedEntry, { state: "queued", queueKind: "prompt", queueReceiptId: "receipt-42",
      queueOwner: { ...owner, acquisitionId: "queue-42", acquiredAtMs: 101 },
      inputProvenance: validProvenance });
    await writeFile(path, JSON.stringify(queuedFile));
    const queuedEvidence = readTelegramUpdateJournalSource(input);
    assert.equal(queuedEvidence.kind, "present");
    if (queuedEvidence.kind === "present") {
      assert.deepEqual(queuedEvidence.file.entries[0]!.inputProvenance, validProvenance);
      assert.equal(queuedEvidence.file.entries[0]!.inputClaim, undefined);
    }
    const invalid: Array<[string, (value: Omit<typeof file, "version"> & { version: 1 | 2 | 3 | 4 }) => void]> = [
      ["missing cursor", value => Reflect.deleteProperty(value, "acceptedThroughUpdateId")],
      ["missing veto", value => Reflect.deleteProperty(value.entries[0]!, "preApprovalExcluded")],
      ["excluded claim", value => value.entries[0]!.preApprovalExcluded = true],
      ["missing owner", value => Reflect.deleteProperty(value.entries[0]!.inputClaim, "owner")],
      ["invalid birth", value => value.entries[0].inputClaim.owner.processBirthId = ""],
      ["unsafe generation", value => value.entries[0].inputClaim.owner.sessionGeneration = Number.MAX_SAFE_INTEGER + 1],
      ["unknown owner field", value => Reflect.set(value.entries[0]!.inputClaim.owner, "role", "leader")],
      ["invalid accepted handoff id", value => Reflect.set(
        value.entries[0]!.inputClaim.owner, "handoffId", "queue-handoff")],
      ["missing binding", value => Reflect.deleteProperty(value.entries[0]!.inputClaim, "recipientBindingKey")],
      ["empty binding", value => value.entries[0]!.inputClaim.recipientBindingKey = " "],
      ["oversized binding", value => value.entries[0]!.inputClaim.recipientBindingKey = "x".repeat(257)],
      ["unknown phase", value => value.entries[0]!.inputClaim.phase = "offered"],
      ["running handoff", value => Reflect.set(value.entries[0]!.inputClaim, "handoff", validHandoff)],
      ["same-owner handoff", value => {
        value.entries[0]!.inputClaim.phase = "ready";
        Reflect.set(value.entries[0]!.inputClaim, "handoff", { ...validHandoff,
          recipientOwner: { instanceId: owner.instanceId, processId: owner.processId,
            processBirthId: owner.processBirthId, sessionGeneration: owner.sessionGeneration } });
      }],
      ["invalid handoff recipient", value => {
        value.entries[0]!.inputClaim.phase = "ready";
        Reflect.set(value.entries[0]!.inputClaim, "handoff", { ...validHandoff,
          recipientOwner: { ...validHandoff.recipientOwner, sessionGeneration: 0 } });
      }],
      ["invalid offered handoff id", value => {
        value.entries[0]!.inputClaim.phase = "ready";
        Reflect.set(value.entries[0]!.inputClaim, "handoff", { ...validHandoff, handoffId: "queue-handoff" });
      }],
      ["unknown handoff field", value => {
        value.entries[0]!.inputClaim.phase = "ready";
        Reflect.set(value.entries[0]!.inputClaim, "handoff", { ...validHandoff, accepted: false });
      }],
      ["running while retrying", value => {
        value.entries[0]!.state = "retry-wait";
        Reflect.set(value.entries[0]!, "failure", { attemptCount: 1, failedAtMs: 101, failureClass: "test", summary: "test" });
        Reflect.set(value.entries[0]!, "nextRetryAtMs", 102);
      }],
      ["dual raw/queue authority", value => {
        value.entries[0]!.state = "queued";
        Object.assign(value.entries[0]!, { queueKind: "prompt", queueReceiptId: "receipt-42", queueOwner: owner });
      }],
      ["unknown claim field", value => Reflect.set(value.entries[0]!.inputClaim, "ready", true)],
      ["projection id mismatch", value => value.entries[0]!.inputClaim.executionUpdate.update_id = 43],
      ["provenance with raw authority", value => Reflect.set(
        value.entries[0]!, "inputProvenance", validProvenance)],
      ["provenance projection id mismatch", value => {
        Reflect.deleteProperty(value.entries[0]!, "inputClaim");
        Object.assign(value.entries[0]!, { state: "queued", queueKind: "prompt", queueReceiptId: "receipt-42",
          queueOwner: { ...owner, acquisitionId: "queue-42", acquiredAtMs: 101 },
          inputProvenance: { ...validProvenance, executionUpdate: { update_id: 43 } } });
      }],
      ["unknown provenance field", value => {
        Reflect.deleteProperty(value.entries[0]!, "inputClaim");
        Object.assign(value.entries[0]!, { state: "queued", queueKind: "prompt", queueReceiptId: "receipt-42",
          queueOwner: { ...owner, acquisitionId: "queue-42", acquiredAtMs: 101 },
          inputProvenance: { ...validProvenance, authority: true } });
      }],
      ["queue metadata", value => Reflect.set(value.entries[0]!, "queueOwner", owner)],
      ["v1 claim", value => { value.version = 1; Reflect.deleteProperty(value.entries[0]!, "preApprovalExcluded"); }],
      ["v2 claim", value => value.version = 2],
    ];
    for (const [label, mutate] of invalid) {
      const value = structuredClone(file);
      mutate(value);
      await writeFile(path, JSON.stringify(value));
      const before = await readFile(path);
      assert.throws(() => inspectTelegramUpdateJournalFamily(input), TelegramUpdateJournalError, label);
      assert.deepEqual(await readFile(path), before, label);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Unified 0.75.0 candidate codec reads combined snapshot/segments while active paths refuse unchanged", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-unified-codec-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-unified-codec" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const claimOwner = { ...owner, acquisitionId: "claim-42", acquiredAtMs: 100 };
  const queueOwner = { ...owner, acquisitionId: "queue-44", acquiredAtMs: 101 };
  const pending = {
    updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90,
    routingInput: { operatorUserId: 7, publishedAtMs: 95,
      expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "selected" as const,
      chooser: { chatId: 7, messageId: 500 } },
    state: "pending" as const,
  };
  const queued = {
    updateId: 44, update: { update_id: 44, message: { text: "queued" } },
    preApprovalExcluded: false, admittedAtMs: 91, state: "queued" as const,
    queueKind: "prompt" as const, queueReceiptId: "receipt-44", queueOwner,
    inputProvenance: { owner: claimOwner, recipientBindingKey: "workspace:receiver",
      executionUpdate: { update_id: 44, message: { text: "routed-queued" } } },
  };
  const snapshot = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, revision: 1,
    acceptedThroughUpdateId: 44, profile: "work", botIdentity, entries: [pending, queued] };
  const { entries: _entries, ...base } = snapshot;
  const input = { directory: dir, path, profile: "work", botIdentity,
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
  const read = () => readTelegramUpdateJournalSource(input);
  try {
    await writeFile(path, JSON.stringify(snapshot));
    await mkdir(`${path}.segments`);
    const initial = read();
    assert.equal(initial.kind, "present");
    if (initial.kind !== "present") assert.fail("Expected unified snapshot evidence");
    assert.deepEqual(initial.file.entries, [pending, queued]);
    const decodedPending = initial.file.entries[0]!;
    const decodedQueued = initial.file.entries[1]!;
    assert.deepEqual(decodedPending, pending);
    assert.deepEqual(decodedQueued, queued);
    const routed = { update_id: 42, message: { text: "routed", message_thread_id: 9 } };
    const acquired = transitionTelegramUpdateJournalInputAcquisition({
      authority: initial.file,
      expectedSource: createTelegramUpdateJournalEntryDigest(decodedPending),
      owner, recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100,
    });
    assert.equal(acquired.kind, "acquired");
    if (acquired.kind !== "acquired") assert.fail("Expected unified input acquisition");
    assert.equal(acquired.claim.phase, "ready");
    assert.deepEqual(acquired.entry.routingInput, decodedPending.routingInput);
    const journalSnapshot = { ...snapshot, entries: [acquired.entry, queued] };
    await writeFile(path, JSON.stringify(journalSnapshot));
    const reread = read();
    assert.equal(reread.kind, "present");
    if (reread.kind !== "present") assert.fail("Expected persisted acquisition evidence");
    assert.deepEqual(reread.file.entries, [acquired.entry, queued]);
    assert.deepEqual(createTelegramUpdateJournalEntryDigest(reread.file.entries[0]!),
      createTelegramUpdateJournalEntryDigest(acquired.entry));
    const duplicate = transitionTelegramUpdateJournalInputAcquisition({
      authority: reread.file,
      expectedSource: createTelegramUpdateJournalEntryDigest(decodedPending),
      owner, recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100,
    });
    assert.equal(duplicate.kind, "duplicate");
    if (duplicate.kind !== "duplicate") assert.fail("Expected exact acquisition duplicate");
    assert.deepEqual(duplicate.claim, acquired.claim);
    assert.deepEqual(duplicate.entry, acquired.entry);
    const completion = { ...createTelegramUpdateJournalEntryDigest(decodedQueued), completionSha256: "a".repeat(64) };
    const selected = structuredClone(acquired.entry);
    selected.inputClaim!.phase = "running";
    const segment = { ...base, previousRevision: 1, revision: 2, upsertedEntries: [selected],
      removedUpdateIds: [44], sourceCompletions: [completion] };
    const segmentPath = join(`${path}.segments`, "0000000000000002.json");
    await writeFile(segmentPath, JSON.stringify(segment));
    const before = [await readFile(path), await readFile(segmentPath)];
    const result = read();
    assert.equal(result.kind, "present");
    if (result.kind !== "present") assert.fail("Expected unified candidate evidence");
    assert.equal(result.file.version, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION);
    assert.deepEqual(result.file.entries, [selected]);
    const projected = result.file.entries[0]!;
    assert.deepEqual(projected.routingInput, pending.routingInput);
    assert.deepEqual(projected.inputClaim, { ...acquired.claim, phase: "running" });
    assert.deepEqual(result.file.sourceCompletions, [completion]);
    assert.throws(() => inspectTelegramUpdateJournalFamily(input), error => isJournalError(error, "unsupported-version"));
    for (const paired of [false, true]) {
      const store = createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity,
        ...(paired ? { withPairingAdmission: <T>(publish: (excluded: boolean) => T) => publish(false) } : {}) });
      assert.throws(() => store.read(), error => isJournalError(error, "unsupported-version"));
    }
    assert.deepEqual([await readFile(path), await readFile(segmentPath)], before);
    for (const version of [6, "0.75.1"] as const) {
      await writeFile(path, JSON.stringify({ ...snapshot, version }));
      assert.throws(read, error => isJournalError(error, "unsupported-version"),
        `snapshot version ${String(version)}`);
    }
    await writeFile(path, JSON.stringify(journalSnapshot));
    const invalid: Array<[string, (value: typeof journalSnapshot) => void]> = [
      ["missing cursor", value => Reflect.deleteProperty(value, "acceptedThroughUpdateId")],
      ["missing veto", value => Reflect.deleteProperty(value.entries[0]!, "preApprovalExcluded")],
      ["private text reply", value => Reflect.set(value.entries[0]!, "privateTextReply", {})],
      ["private text input", value => Reflect.set(value.entries[0]!, "privateTextInput", {})],
      ["provenance on pending", value => {
        Reflect.deleteProperty(value.entries[0]!, "inputClaim");
        Reflect.set(value.entries[0]!, "inputProvenance", { owner: claimOwner,
          recipientBindingKey: "workspace:receiver" });
      }],
      ["claim and provenance", value => Reflect.set(value.entries[0]!, "inputProvenance", {
        owner: claimOwner, recipientBindingKey: "workspace:receiver" })],
      ["claim on queued", value => Reflect.set(value.entries[1]!, "inputClaim", {
        phase: "ready", owner: claimOwner, recipientBindingKey: "workspace:receiver" })],
      ["claim on failed", value => {
        Object.assign(value.entries[0]!, { state: "failed",
          failure: { attemptCount: 1, failedAtMs: 100, failureClass: "test", summary: "test" },
          terminalAtMs: 100, terminalReason: "test" });
      }],
    ];
    for (const [label, mutate] of invalid) {
      const value = structuredClone(journalSnapshot);
      mutate(value);
      await writeFile(path, JSON.stringify(value));
      const content = await readFile(path);
      assert.throws(read, TelegramUpdateJournalError, label);
      assert.deepEqual(await readFile(path), content, label);
      await writeFile(path, JSON.stringify(journalSnapshot));
    }
    const segmentNegatives: Array<[string, TelegramUpdateJournalError["code"], (value: typeof segment) => void]> = [
      ["digest", "invalid", bad => { bad.sourceCompletions[0]!.sourceSha256 = "f".repeat(64); }],
      ["active-source", "invalid", bad => { bad.sourceCompletions[0]!.updateId = 42; }],
      ["expiry change", "invalid", bad => {
        bad.upsertedEntries[0]!.routingInput!.publishedAtMs += 1;
        bad.upsertedEntries[0]!.routingInput!.expiresAtMs += 1;
      }],
      ["exclusion regression", "pairing-evidence", bad => {
        bad.upsertedEntries[0]!.preApprovalExcluded = true;
        Reflect.deleteProperty(bad.upsertedEntries[0]!, "inputClaim");
      }],
      ["numeric version", "unsupported-version", bad => { Reflect.set(bad, "version", 6); }],
      ["unknown label", "unsupported-version", bad => { Reflect.set(bad, "version", "0.75.1"); }],
    ];
    for (const [label, code, mutate] of segmentNegatives) {
      await writeFile(path, JSON.stringify(journalSnapshot));
      await writeFile(segmentPath, JSON.stringify(segment));
      const bad = structuredClone(segment);
      mutate(bad);
      await writeFile(segmentPath, JSON.stringify(bad));
      const content = await readFile(segmentPath);
      assert.throws(read, error => isJournalError(error, code), label);
      assert.deepEqual(await readFile(segmentPath), content, label);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Elected v1 cutover discards obsolete input only at the final rename and preserves the polling window", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
    const store = createStore(path);
    const updates = Array.from({ length: 10 }, (_, i) => ({ update_id: i + 1 }));
    store.appendBatch(updates.slice(0, 8), 8);
    const window = [9, 10].map(updateId => ({ updateId, sourceSha256: "a".repeat(64) }));
    store.appendBatch(updates.slice(8), 10, undefined, window);
    for (const [updateId, disposition] of [[1, "failed"], [2, "retry-wait"]] as const)
      store.markExecutionFailure({ updateId, disposition, expectedAttemptCount: 0, failedAtMs: 1000,
        failureClass: "fixture", summary: "fixture",
        ...(disposition === "failed" ? { terminalReason: "fixture" } : { nextRetryAtMs: 2000 }) });
    const departed = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(departed.status, 0);
    const owner = { ...queueOwnerIdentity, processId: departed.pid, processBirthId: `${departed.pid}:departed` };
    createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity: identity, queueRuntimeIdentity: owner })
      .markQueued({ queueKind: "prompt", receiptId: "departed", sourceUpdateIds: [3, 4], owner });
    const before = store.read(), counts: number[] = [];
    let writes = 0, current = true;
    const prepare = () => prepareTelegramUnifiedPollingSource({
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path, profileName: "work", botIdentity: identity,
      sourceAccess: { directory: dir, limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 30, maxWork: 100 } },
      withSourceSerialization, withWriterAdmission: operation => operation(),
      onRecovery(event) { counts.push(event.discardedEntryCount!); },
      onPublicationBoundary(phase) { if (phase === "after-write-before-rename" && ++writes === 2) current = false; },
    }, () => current);
    assert.throws(prepare, { code: "conflict" });
    assert.deepEqual(store.read(), before);
    assert.deepEqual(counts, []);
    current = true;
    const next = prepare().readSnapshot();
    assert.deepEqual([next.entries, next.acceptedThroughUpdateId, next.pollingBatch], [[], 10, window]);
    assert.deepEqual(prepare().readSnapshot(), next);
    assert.deepEqual(counts, [10]);
  });
});

test("Unified polling startup preserves the predecessor window, refuses queue custody and fences bootstrap", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
    let current = true, interrupt = false;
    const prepare = () => prepareTelegramUnifiedPollingSource({
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path, profileName: "work", botIdentity: identity,
      sourceAccess: { directory: dir, limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } },
      withSourceSerialization, withWriterAdmission: operation => operation(),
      onPublicationBoundary(phase) { if (interrupt && phase === "after-write-before-rename") current = false; },
    }, () => current);
    const owner = { ...queueOwnerIdentity, processBirthId: getTelegramProcessBirthIdentity(process.pid, "live-cutover") };
    const store = createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity: identity, queueRuntimeIdentity: owner });
    store.appendBatch([{ update_id: 10 }], 10);
    const occupied = await readFile(path);
    const group = { queueKind: "prompt" as const, receiptId: "predecessor", sourceUpdateIds: [10] };
    const queueOwner = store.markQueued({ ...group, owner }).queueOwner!;
    const handoff = { ...group, handoffToken: createTelegramUpdateQueueHandoffToken(), expectedOwner: queueOwner,
      recipientOwner: { instanceId: "next", processId: 301, processBirthId: "next-birth", sessionGeneration: 2 } };
    store.offerQueuedHandoff(handoff);
    const protectedGroup = store.read();
    const segments = async () => Promise.all((await readdir(`${path}.segments`)).sort().map(async name =>
      [name, await readFile(join(`${path}.segments`, name))]));
    const protectedSegments = await segments();
    assert.throws(prepare, { code: "conflict" });
    assert.deepEqual(await readFile(path), occupied);
    assert.deepEqual(await segments(), protectedSegments);
    assert.deepEqual(store.read(), protectedGroup);
    store.cancelQueuedHandoff(handoff);
    assert.throws(prepare, { code: "conflict" });
    store.completeQueued([{ ...group, queueOwner }]);
    const window = [{ updateId: 11, sourceSha256: "a".repeat(64) }];
    store.appendBatch([], 11, undefined, window);
    interrupt = true;
    assert.throws(prepare, { code: "conflict" });
    assert.equal(store.readPollingCursor(), 11);
    current = true; interrupt = false;
    const converted = prepare().readSnapshot();
    assert.deepEqual([converted.acceptedThroughUpdateId, converted.pollingBatch, converted.entries], [11, window, []]);
    assert.deepEqual(prepare().readSnapshot(), converted);
    for (const variant of [{ version: "0.76.0" }, { profile: "foreign" }]) {
      const bytes = JSON.stringify({ ...converted, ...variant });
      await writeFile(path, bytes);
      assert.throws(prepare);
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    await rm(path);
    assert.deepEqual(await readdir(`${path}.segments`), []);
    await fs.promises.rmdir(`${path}.segments`);
    const torn = (overrides = {}, tail = '"updateId": 10') =>
      JSON.stringify({ version: 1, profile: "work", botIdentity: identity, ...overrides, entries: [] }, null, 2)
        .split('"entries": []')[0] + '"entries": [{ ' + tail;
    for (const bytes of [torn({ version: converted.version }), torn({ version: "0.76.0" }),
      torn({ profile: "other" }), torn({ botIdentity: { ...identity, botId: 99999 } }), torn({}, '"queueOwner": {')]) {
      await writeFile(path, bytes, { mode: 0o600 });
      assert.throws(prepare);
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    await writeFile(path, torn());
    await mkdir(`${path}.retained`);
    assert.throws(prepare);
    assert.equal(await readFile(path, "utf8"), torn());
    await fs.promises.rmdir(`${path}.retained`);
    const recovered = prepare().readSnapshot();
    assert.deepEqual([recovered.version, recovered.entries, recovered.acceptedThroughUpdateId], [converted.version, [], undefined]);
    await rm(path);
    const fresh = prepare();
    fresh.assertBootstrap(undefined);
    const pristine = await readFile(path, "utf8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(pristine), revision: 1 }));
    assert.throws(() => fresh.readSnapshot(), { code: "pairing-evidence" });
    await writeFile(path, pristine);
    fresh.bootstrap(undefined, () => true);
    assert.throws(() => fresh.bootstrap(55, () => false), { code: "conflict" });
    fresh.bootstrap(55, () => true);
    assert.throws(() => fresh.bootstrap(56, () => true), { code: "conflict" });
    prepare().assertBootstrap(55);
    const stop = { savedCursor: 55, first: 3, last: 4, count: 2 };
    fresh.recordLowCursorStop({ ...stop, isCurrent: () => true });
    assert.deepEqual(prepare().readLowCursorStop(), stop);
    const { DatabaseSync } = await import("node:sqlite");
    const guard = join(dir, "runtime", "journals.mutex.sqlite");
    const exec = DatabaseSync.prototype.exec;
    let collisions = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql !== "BEGIN EXCLUSIVE" || this.location() !== guard || collisions === 2) return exec.call(this, sql);
      const peer = new DatabaseSync(guard);
      try {
        exec.call(peer, "BEGIN EXCLUSIVE");
        collisions++;
        return exec.call(this, sql);
      } finally { peer.close(); }
    };
    try {
      assert.throws(() => fresh.readLowCursorStop(), TelegramJournalSourceBusyError);
      assert.equal(collisions, 1);
      assert.deepEqual(fresh.readLowCursorStop("standalone"), stop);
      assert.equal(collisions, 2);
    } finally { DatabaseSync.prototype.exec = exec; }
    assert.throws(() => fresh.assertBootstrap(55), { code: "conflict" });
    const revision = fresh.readSnapshot().revision!;
    assert.throws(() => fresh.completeEmptyProbe(stop, revision + 1, () => true), { code: "conflict" });
    assert.deepEqual(fresh.readLowCursorStop(), stop);
    fresh.completeEmptyProbe(stop, revision, () => true);
    const resumed = prepare();
    assert.equal(resumed.readLowCursorStop(), undefined);
    assert.equal(resumed.readSnapshot().acceptedThroughUpdateId, 0);
    assert.deepEqual(resumed.readSnapshot().emptyProbeStop, stop);
  });
});

test("Unified startup preserves independent custody before bootstrap, named cutover and reopen", async () => {
  await withJournalTempDir(async ({ dir: agent }) => {
    const root = join(agent, "tmp", "tg-0.75.0"), profile = "work";
    const path = resolveTelegramSessionPollingJournalPath("elected", agent, profile);
    const recipient = resolveTelegramSessionJournalPath("previous", "peer", agent, profile);
    const legacy = resolveTelegramFollowerJournalPath("previous", agent, profile);
    const flat = join(root, "inbox.work.json"), foreign = join(root, "inbox.other.json");
    const references = createTelegramUpdateJournalReferenceRegistry();
    const serialize = createTelegramJournalSourceSerialization(() => getTelegramJournalSourceMutexPath(join(root, "runtime")));
    let publications = 0;
    const prepare = () => prepareTelegramUnifiedPollingSource({ path, botIdentity: identity, profileName: profile,
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, withSourceSerialization: serialize,
      sourceAccess: { directory: dirname(path), limits: sourceLimits }, withWriterAdmission: fn => fn(),
      onPublicationBoundary() { publications++; } }, () => true, references);
    const base = { version: 1, profile, botIdentity: identity, revision: 1, entries: [] };
    const pending = { updateId: 7, update: { update_id: 7 }, admittedAtMs: 1, state: "pending" };
    const write = (file: string, value: unknown) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
    await mkdir(dirname(recipient), { recursive: true });
    await mkdir(join(root, "runtime"), { recursive: true });
    await writeFile(foreign, "foreign profile, never decoded");
    const refuse = async (files: string[]) => {
      const bytes = () => Promise.all(files.map(file => readFile(file)));
      const before = await bytes(), count = publications;
      assert.throws(prepare);
      assert.equal(publications, count);
      assert.deepEqual(await bytes(), before);
      assert.deepEqual(references.list(), []);
    };
    await write(legacy, { ...base, entries: [pending] });
    await refuse([legacy, foreign]);
    assert.equal(fs.existsSync(path), false);
    await write(legacy, base);
    const orphan = resolveTelegramSessionPollingJournalPath("orphan", agent, profile);
    await mkdir(dirname(orphan), { recursive: true });
    const unified = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, profile, botIdentity: identity, entries: [] };
    await write(orphan, { ...unified, acceptedThroughUpdateId: 0 });
    await refuse([orphan]);
    await write(orphan, { ...unified, acceptedThroughUpdateId: 7, entries: [{ ...pending, preApprovalExcluded: false }] });
    await refuse([orphan]);
    await write(orphan, { ...unified, revision: 1 });
    await refuse([orphan]);
    await write(orphan, unified);
    const orphanBytes = await readFile(orphan);
    const fresh = prepare().readSnapshot();
    assert.deepEqual(fresh.entries, []);
    assert.equal(fresh.acceptedThroughUpdateId, undefined);
    assert.deepEqual(await readFile(orphan), orphanBytes);
    await rm(path);
    await write(flat, { ...base, acceptedThroughUpdateId: 80 });
    await refuse([flat, legacy]);
    assert.equal(fs.existsSync(path), false, "Do not bootstrap beside an unresolved polling cursor");
    const window = [{ updateId: 19, sourceSha256: "b".repeat(64) }];
    await write(path, { ...base, acceptedThroughUpdateId: 19, pollingBatch: window });
    await write(flat, { ...base, acceptedThroughUpdateId: 80, entries: [{ ...pending, updateId: 20, update: { update_id: 20 } }] });
    await refuse([flat, path]);
    await write(flat, { ...base, acceptedThroughUpdateId: 80 });
    await write(recipient, base);
    const segment = join(`${recipient}.segments`, "0000000000000002.json");
    await mkdir(dirname(segment));
    await write(segment, { version: 1, profile, botIdentity: identity, revision: 2, previousRevision: 1,
      upsertedEntries: [pending], removedUpdateIds: [] });
    const original = await readFile(segment);
    const active = prepare().readSnapshot();
    assert.deepEqual(await readFile(orphan), orphanBytes);
    assert.deepEqual(active.entries, []);
    assert.deepEqual(prepare().readSnapshot(), active);
    assert.deepEqual(await readFile(segment), original);
    await rm(segment);
    assert.deepEqual([active.acceptedThroughUpdateId, active.pollingBatch], [19, window]);
    assert.equal(JSON.parse(await readFile(flat, "utf8")).acceptedThroughUpdateId, 80);
    for (const evidence of [{ ...base, entries: [{ ...pending, updateId: 20, update: { update_id: 20 } }] }, { ...base, version: "0.76.0" },
      { ...base, botIdentity: { ...identity, botId: 99 } }]) {
      await write(recipient, evidence);
      await refuse([path, recipient]);
    }
    await write(recipient, base);
    await mkdir(`${recipient}.retained`);
    await refuse([path, recipient]);
    await fs.promises.rmdir(`${recipient}.retained`);
    assert.deepEqual(prepare().readSnapshot(), active);
    assert.deepEqual(references.list(), []);
  });
});

test("Unified startup recovers only exact unbegun ownership and fences failed attempts", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const departed = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(departed.status, 0);
    const owner = { ...queueOwnerIdentity, processId: departed.pid, processBirthId: "departed" };
    const pending = { updateId: 42, update: { update_id: 42 }, preApprovalExcluded: false, admittedAtMs: 1, state: "pending" };
    await writeFile(path, JSON.stringify({ version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, profile: "work",
      botIdentity: identity, acceptedThroughUpdateId: 42, entries: [pending] }), { mode: 0o600 });
    const view = createTelegramUnifiedInputJournalView({
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path, profileName: "work", botIdentity: identity,
      sourceAccess: { directory: dir, limits: { maxFiles: 16, maxBytes: 100_000, maxEntries: 32, maxWork: 1000 } },
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite")),
      withWriterAdmission: operation => operation(),
    });
    const recipientBindingKey = "same-session", executionUpdate = { update_id: 42, message: { text: "projection" } };
    const acquired = view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(view.readSnapshot().entries[0]!),
      owner, recipientBindingKey, executionUpdate, nowMs: 2 });
    assert.ok(acquired.kind === "acquired");
    const resume = { owner: queueOwnerIdentity, recipientBindingKey, ready: [acquired.entry], isCurrent: () => true, recoverDeadOwner: true };
    assert.equal(view.beginForwarded({ ...resume, recipientBindingKey: "foreign" }).kind, "refused");
    const begun = view.beginForwarded(resume);
    assert.ok(begun.kind === "begun");
    assert.equal(view.beginForwarded(resume).kind, "refused");
    const proof = begun.sources[0]!;
    const failure = { updateId: 42, failureClass: "temporary", summary: "retry", disposition: "retry-wait" as const,
      expectedAttemptCount: 0, failedAtMs: 4, nextRetryAtMs: 5 };
    const result = view.failRunning({ ...resume, ...proof, failure });
    assert.ok(result.kind === "recorded");
    const row = view.readSnapshot().entries[0]!;
    assert.deepEqual([row.state, row.update, row.inputClaim?.executionUpdate], ["retry-wait", pending.update, executionUpdate]);
    assert.equal(view.completeInput({ ...resume, ...proof, executionUpdate }).kind, "refused");
    assert.equal(view.beginForwarded({ ...resume, ready: [row] }).kind, "refused");
    const terminal = view.failRunning({ ...resume, ...proof, expectedClaim: row.inputClaim!, failure: {
      ...failure, expectedAttemptCount: 1, disposition: "failed", nextRetryAtMs: undefined, terminalReason: "name-dialog:commit-unknown",
    } });
    assert.ok(terminal.kind === "recorded");
    const stopped = view.readSnapshot().entries[0]!;
    assert.deepEqual([stopped.state, stopped.failure?.attemptCount, stopped.inputClaim], ["failed", 2, undefined]);
  });
});

test("Unified 0.75.0 view durably acquires one claim under strict rooted guard and refuses competitors unchanged", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-unified-view-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-unified-view" });
  const limits = { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const pending = { updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const };
  const snapshot = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, revision: 1,
    acceptedThroughUpdateId: 42, profile: "work", botIdentity, entries: [pending] };
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const routed = { update_id: 42, message: { text: "routed", message_thread_id: 9 } };
  const expectedSource = createTelegramUpdateJournalEntryDigest(pending);
  const guard = join(dir, "runtime", "journals.mutex.sqlite");
  const withSourceSerialization = createTelegramJournalSourceSerialization(() => guard);
  let admissions = 0;
  const open = (target: string) => createTelegramUnifiedInputJournalView({
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path: target, profileName: "work",
    botIdentity, sourceAccess: { directory: dir, limits }, withSourceSerialization,
    withWriterAdmission(operation) { admissions += 1; return operation(); },
  });
  const fingerprint = async (target: string) => ({
    snapshot: existsSync(target) ? await readFile(target, "utf8") : undefined,
    segments: existsSync(`${target}.segments`)
      ? await Promise.all((await readdir(`${target}.segments`)).sort().map(async name =>
          [name, await readFile(join(`${target}.segments`, name), "utf8")] as const))
      : [],
  });
  try {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(path, JSON.stringify(snapshot));
    const view = open(path);
    const acquired = view.acquireInput({ expectedSource, owner,
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100 });
    assert.equal(acquired.kind, "acquired");
    if (acquired.kind !== "acquired") assert.fail("Expected durable unified acquisition");
    assert.equal(admissions, 1);
    const reopened = readTelegramUpdateJournalSource({ directory: dir, path, profile: "work",
      botIdentity, version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, limits });
    assert.equal(reopened.kind, "present");
    if (reopened.kind !== "present") assert.fail("Expected strict reopened unified family");
    assert.equal(reopened.file.version, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION);
    assert.equal(reopened.file.revision, 2);
    assert.deepEqual(reopened.file.entries[0]!.inputClaim, acquired.claim);
    const afterClaim = await fingerprint(path);
    const duplicate = view.acquireInput({ expectedSource, owner,
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100 });
    assert.equal(duplicate.kind, "duplicate");
    if (duplicate.kind !== "duplicate") assert.fail("Expected duplicate acquisition observation");
    assert.deepEqual(duplicate.claim, acquired.claim);
    assert.deepEqual(await fingerprint(path), afterClaim, "Duplicate acquisition is inert");
    const competing = view.acquireInput({ expectedSource,
      owner: { ...owner, processBirthId: "birth-other" },
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100 });
    assert.deepEqual(competing, { kind: "refused", reason: "conflict" });
    assert.deepEqual(await fingerprint(path), afterClaim, "Competing owner cannot change revision or contents");
    assert.throws(() => view.acquireInput({ expectedSource, owner,
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100,
      isCurrent: () => false }), error => isJournalError(error, "conflict"));
    assert.deepEqual(await fingerprint(path), afterClaim, "Guard refusal is inert");

    const legacyPath = join(dir, "legacy.work.json");
    await writeFile(legacyPath, JSON.stringify({ version: 1, revision: 1, profile: "work",
      botIdentity, entries: [pending] }));
    const legacyBefore = await fingerprint(legacyPath);
    assert.throws(() => open(legacyPath).acquireInput({ expectedSource, owner,
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100 }),
      error => isJournalError(error, "unsupported-version"));
    assert.deepEqual(await fingerprint(legacyPath), legacyBefore, "Legacy family is refused unchanged");

    const missingPath = join(dir, "missing.work.json");
    assert.deepEqual(open(missingPath).acquireInput({ expectedSource, owner,
      recipientBindingKey: "workspace:receiver", executionUpdate: routed, nowMs: 100 }),
      { kind: "refused", reason: "missing-source" });
    assert.equal(existsSync(missingPath), false);
    assert.equal(existsSync(`${missingPath}.segments`), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Unified 0.75.0 view chains acquire, begin and whole-group queue across strict disk reopen", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-unified-chain-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-unified-chain" });
  const limits = { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const binding = "workspace:receiver";
  const failure = { attemptCount: 1, failedAtMs: 95, failureClass: "test", summary: "test" };
  const routing = { operatorUserId: 7, publishedAtMs: 95,
    expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "selected" as const,
    chooser: { chatId: 7, messageId: 500 } };
  const first = { updateId: 42, update: { update_id: 42, message: { text: "first" } },
    preApprovalExcluded: false, admittedAtMs: 90, routingInput: routing, state: "pending" as const };
  const retry = { updateId: 43, update: { update_id: 43, message: { text: "retry" } },
    preApprovalExcluded: false, admittedAtMs: 91, state: "retry-wait" as const,
    failure, nextRetryAtMs: 100 };
  const unrelated = { updateId: 44, update: { update_id: 44, message: { text: "unrelated" } },
    preApprovalExcluded: false, admittedAtMs: 92, state: "pending" as const };
  const routed42 = { update_id: 42, message: { text: "first", message_thread_id: 9 } };
  const routed43 = { update_id: 43, message: { text: "retry", message_thread_id: 9 } };
  const snapshot = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, revision: 1,
    acceptedThroughUpdateId: 44, profile: "work", botIdentity,
    entries: [first, retry, unrelated] };
  const guard = join(dir, "runtime", "journals.mutex.sqlite");
  const withSourceSerialization = createTelegramJournalSourceSerialization(() => guard);
  let admissions = 0;
  const open = (target: string) => createTelegramUnifiedInputJournalView({
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path: target, profileName: "work",
    botIdentity, sourceAccess: { directory: dir, limits }, withSourceSerialization,
    withWriterAdmission(operation) { admissions += 1; return operation(); },
  });
  const readStrict = () => {
    const result = readTelegramUpdateJournalSource({ directory: dir, path, profile: "work",
      botIdentity, version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, limits });
    assert.equal(result.kind, "present");
    if (result.kind !== "present") assert.fail("Expected strict unified disk reopen");
    return result.file;
  };
  const fingerprint = async (target: string) => ({
    snapshot: existsSync(target) ? await readFile(target, "utf8") : undefined,
    segments: existsSync(`${target}.segments`)
      ? await Promise.all((await readdir(`${target}.segments`)).sort().map(async name =>
          [name, await readFile(join(`${target}.segments`, name), "utf8")] as const))
      : [],
  });
  try {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(path, JSON.stringify(snapshot));
    const view = open(path);
    const guarded = <T>(operation: () => T): T => {
      const before = admissions;
      const result = operation();
      assert.equal(admissions, before + 1);
      return result;
    };
    const canonicalFirst = createTelegramUpdateJournalInputSourceDigest(first);
    const canonicalRetry = createTelegramUpdateJournalInputSourceDigest(retry);
    assert.notEqual(canonicalRetry.sourceSha256, createTelegramUpdateJournalEntryDigest(retry).sourceSha256);
    const acquiredFirst = guarded(() => view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(first),
      owner, recipientBindingKey: binding, executionUpdate: routed42, nowMs: 100 }));
    assert.equal(acquiredFirst.kind, "acquired");
    if (acquiredFirst.kind !== "acquired") assert.fail("Expected first acquisition");
    let reopened = readStrict();
    assert.equal(reopened.revision, 2);
    assert.equal(reopened.entries.find(entry => entry.updateId === 42)!.inputClaim!.phase, "ready");
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 44), unrelated);
    const acquiredRetry = guarded(() => view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(retry),
      owner, recipientBindingKey: binding, executionUpdate: routed43, nowMs: 101 }));
    assert.equal(acquiredRetry.kind, "acquired");
    if (acquiredRetry.kind !== "acquired") assert.fail("Expected retry acquisition");
    assert.notEqual(acquiredRetry.claim.owner.acquisitionId, acquiredFirst.claim.owner.acquisitionId);
    reopened = readStrict();
    assert.equal(reopened.revision, 3);
    const persistedRetry = reopened.entries.find(entry => entry.updateId === 43)!;
    assert.equal(persistedRetry.state, "retry-wait");
    assert.deepEqual(persistedRetry.failure, failure);
    assert.equal(persistedRetry.nextRetryAtMs, 100);
    assert.equal(persistedRetry.inputClaim!.phase, "ready");
    assert.deepEqual(createTelegramUpdateJournalInputSourceDigest(persistedRetry), canonicalRetry);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 44), unrelated);
    const afterAcquire = await fingerprint(path);
    assert.deepEqual(guarded(() => view.beginInput({ expectedSource: createTelegramUpdateJournalEntryDigest(retry),
      expectedClaim: acquiredRetry.claim, owner, recipientBindingKey: binding, executionUpdate: routed43 })),
      { kind: "refused", reason: "stale-source" });
    assert.deepEqual(await fingerprint(path), afterAcquire);
    const begunFirst = guarded(() => view.beginInput({ expectedSource: canonicalFirst,
      expectedClaim: acquiredFirst.claim, owner, recipientBindingKey: binding, executionUpdate: routed42 }));
    assert.equal(begunFirst.kind, "begun");
    if (begunFirst.kind !== "begun") assert.fail("Expected first begin transition");
    assert.equal(begunFirst.claim.phase, "running");
    assert.deepEqual(begunFirst.source, canonicalFirst);
    reopened = readStrict();
    assert.equal(reopened.revision, 4);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 42)!.inputClaim, begunFirst.claim);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 42)!.routingInput, routing);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 43)!.inputClaim, acquiredRetry.claim);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 44), unrelated);
    const afterFirstBegin = await fingerprint(path);
    assert.deepEqual(guarded(() => view.beginInput({ expectedSource: canonicalFirst,
      expectedClaim: acquiredFirst.claim, owner, recipientBindingKey: binding, executionUpdate: routed42 })),
      { kind: "refused", reason: "already-running" });
    assert.deepEqual(guarded(() => view.beginInput({ expectedSource: canonicalFirst,
      expectedClaim: begunFirst.claim, owner, recipientBindingKey: binding, executionUpdate: routed42 })),
      { kind: "refused", reason: "already-running" });
    assert.deepEqual(guarded(() => view.beginInput({ expectedSource: canonicalFirst,
      expectedClaim: acquiredFirst.claim, owner: { ...owner, processBirthId: "birth-other" },
      recipientBindingKey: binding, executionUpdate: routed42 })), { kind: "refused", reason: "conflict" });
    assert.deepEqual(await fingerprint(path), afterFirstBegin);
    const begunRetry = guarded(() => view.beginInput({ expectedSource: canonicalRetry,
      expectedClaim: acquiredRetry.claim, owner, recipientBindingKey: binding, executionUpdate: routed43 }));
    assert.equal(begunRetry.kind, "begun");
    if (begunRetry.kind !== "begun") assert.fail("Expected retry begin transition");
    assert.deepEqual(begunRetry.source, canonicalRetry);
    assert.equal(begunRetry.claim.phase, "running");
    reopened = readStrict();
    assert.equal(reopened.revision, 5);
    const persistedRunningRetry = reopened.entries.find(entry => entry.updateId === 43)!;
    assert.equal(persistedRunningRetry.state, "pending");
    assert.equal("failure" in persistedRunningRetry, false);
    assert.equal("nextRetryAtMs" in persistedRunningRetry, false);
    assert.deepEqual(persistedRunningRetry.inputClaim, begunRetry.claim);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 42)!.inputClaim, begunFirst.claim);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 44), unrelated);
    const sources = [
      { expectedSource: canonicalFirst, expectedClaim: begunFirst.claim },
      { expectedSource: canonicalRetry, expectedClaim: begunRetry.claim },
    ];
    const groupBase = { queueKind: "prompt" as const, receiptId: "receipt-group-42-43",
      sourceUpdateIds: [42, 43], sources, owner, recipientBindingKey: binding, nowMs: 200 };
    const afterBegin = await fingerprint(path);
    assert.deepEqual(guarded(() => view.queueInputGroup({ ...groupBase, sources: [sources[0]!,
      { ...sources[1]!, expectedClaim: { ...sources[1]!.expectedClaim,
        owner: { ...sources[1]!.expectedClaim.owner, acquisitionId: "other-acquisition" } } }] })),
      { kind: "refused", reason: "stale-claim" });
    assert.deepEqual(guarded(() => view.queueInputGroup({ ...groupBase, sources: [sources[0]!] })),
      { kind: "refused", reason: "invalid-input" });
    assert.deepEqual(guarded(() => view.queueInputGroup({ ...groupBase,
      owner: { ...owner, processBirthId: "birth-other" } })), { kind: "refused", reason: "conflict" });
    assert.deepEqual(await fingerprint(path), afterBegin);
    const queued = guarded(() => view.queueInputGroup(groupBase));
    assert.equal(queued.kind, "queued");
    if (queued.kind !== "queued") assert.fail("Expected whole-group queue transition");
    assert.equal(queued.entries.length, 2);
    const queued42 = queued.entries.find(entry => entry.updateId === 42)!;
    const queued43 = queued.entries.find(entry => entry.updateId === 43)!;
    assert.equal(queued42.inputProvenance!.owner.acquisitionId, acquiredFirst.claim.owner.acquisitionId);
    assert.equal(queued43.inputProvenance!.owner.acquisitionId, acquiredRetry.claim.owner.acquisitionId);
    assert.notEqual(queued42.inputProvenance!.owner.acquisitionId, queued43.inputProvenance!.owner.acquisitionId);
    assert.deepEqual(queued42.routingInput, routing);
    reopened = readStrict();
    assert.equal(reopened.revision, 6);
    assert.deepEqual(reopened.entries.filter(entry => [42, 43].includes(entry.updateId)), queued.entries);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 44), unrelated);
    const afterQueue = await fingerprint(path);
    const duplicate = guarded(() => view.queueInputGroup(groupBase));
    assert.equal(duplicate.kind, "duplicate");
    if (duplicate.kind === "duplicate") {
      assert.deepEqual(duplicate.entries, queued.entries);
      assert.deepEqual(duplicate.queueOwner, queued.queueOwner);
    }
    assert.deepEqual(guarded(() => view.queueInputGroup({ ...groupBase,
      receiptId: "receipt-competing" })), { kind: "refused", reason: "conflict" });
    assert.deepEqual(await fingerprint(path), afterQueue);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const fault of ["before", "after", "compaction", "unreadable", "mismatch", "revoked"] as const)
test(`Ordinary polling reconciles only the exact published family after a rename error (${fault})`, async () => {
  const { pollingDigest } = await import("../lib/polling.ts");
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"));
    const version = TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
    await writeFile(path, JSON.stringify({ version, profile: "work", botIdentity: identity, revision: 1,
      acceptedThroughUpdateId: 1, entries: [] }), { mode: 0o600 });
    const view = prepareTelegramUnifiedPollingSource({ path, version, profileName: "work", botIdentity: identity,
      sourceAccess: { directory: dir, limits: sourceLimits }, withWriterAdmission: fn => fn(),
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite")),
    }, () => true);
    const update = { update_id: 2, text: fault === "compaction" ? "x".repeat(TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES) : "fresh" };
    let current = true, prevented = false, injected = 0, paired = 0;
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if ((to === path) !== (fault === "compaction")) return rename(from, to);
      injected++;
      if (fault !== "before") rename(from, to);
      if (fault === "unreadable") fs.writeFileSync(to, "{");
      if (fault === "mismatch") {
        const segment = JSON.parse(fs.readFileSync(to, "utf8"));
        segment.upsertedEntries[0].admittedAtMs--;
        fs.writeFileSync(to, JSON.stringify(segment));
      }
      if (fault === "revoked") current = false;
      throw Object.assign(new Error("synthetic rename error"), { code: "EIO" });
    };
    syncBuiltinESMExports();
    const append = () => view.appendPollingBatch({
      updates: [update], expectedCursor: 1, cursor: 2, evidence: [pollingDigest(update)],
      isCurrent: () => current, preventRetry: () => { prevented = true; },
      withPairingAdmission: publish => { paired++; return publish(false); },
    });
    try {
      if (fault === "after" || fault === "compaction") assert.deepEqual(append().addedUpdateIds, [2]);
      else assert.throws(append);
    } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
    assert.deepEqual([injected, paired], [1, 1]);
    assert.equal(prevented, ["unreadable", "mismatch", "revoked"].includes(fault));
    if (fault !== "unreadable") {
      const file = view.readSnapshot();
      assert.equal(file.acceptedThroughUpdateId, fault === "before" ? 1 : 2);
      assert.deepEqual(file.entries.map(entry => entry.updateId), fault === "before" ? [] : [2]);
    }
  });
});

test("Selected Restore publishes every running album member or none", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const version = TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
    const entries = [1, 2].map(updateId => ({ updateId, preApprovalExcluded: false, state: "pending" as const,
      admittedAtMs: Date.now(), update: { update_id: updateId, message: { message_id: updateId + 10, media_group_id: "pair",
        document: { file_id: String(updateId), file_unique_id: String(updateId) },
        from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } } }));
    await writeFile(path, JSON.stringify({ version, profile: "work", botIdentity: identity, revision: 1,
      acceptedThroughUpdateId: 2, entries }));
    const withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
    const view = prepareTelegramUnifiedPollingSource({ version, path, profileName: "work", botIdentity: identity,
      sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization, withWriterAdmission: fn => fn() }, () => true);
    const scope = { journalBindingKey: view.journalBindingKey, isCurrent: () => true, operatorUserId: 7 };
    const armed = view.routingInputs.arm({ ...scope, entries: view.readSnapshot().entries,
      publishedAtMs: Date.now(), chooser: { chatId: 7, threadId: 41, messageId: 90, allText: true } });
    const selected = view.routingInputs.select({ ...scope, entries: armed }).entries;
    const packet = selected.map((row, i) => ({ expectedSource: createTelegramUpdateJournalEntryDigest(row),
      executionUpdate: { ...row.update, message: { ...entries[i]!.update.message, message_thread_id: 41,
        pi_telegram_album_message_ids: [11, 12] } } }));
    const begin = (members: typeof packet) => view.beginSelected({ packet: members, isCurrent: scope.isCurrent,
      owner: { instanceId: "peer", processId: 42, processBirthId: "birth", sessionGeneration: 1 },
      recipientBindingKey: "peer", nowMs: Date.now() });
    const before = view.readSnapshot();
    const stale = structuredClone(packet);
    stale[1]!.expectedSource = { ...stale[1]!.expectedSource, sourceSha256: "a".repeat(64) };
    for (const invalid of [packet.slice(0, 1), stale, [...packet].reverse()]) {
      assert.equal(begin(invalid).kind, "refused");
      assert.deepEqual(view.readSnapshot(), before);
    }
    assert.equal(begin(packet).kind, "begun");
    assert.equal(begin(packet).kind, "refused");
    assert.deepEqual(view.readSnapshot().entries.map(row => row.inputClaim?.phase), ["running", "running"]);
  });
});

function routingPhoto(updateId: number, group = "album") {
  return { update_id: updateId, message: { message_id: updateId + 10, media_group_id: group,
    photo: [{ file_id: "photo" + updateId, file_unique_id: "unique" + updateId, width: 10, height: 10 }],
    from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } };
}

function routingAlbumKey(entry: TelegramUpdateJournalEntry) {
  const message = (entry.update as TelegramUpdate).message;
  return message && getTelegramMediaGroupKey(message);
}

async function prepareRoutingPair(dir: string, path: string, album = false) {
  await mkdir(join(dir, "runtime"), { recursive: true });
  const version = TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
  const entries = [1, 2].map(updateId => ({ updateId, preApprovalExcluded: false, state: "pending" as const,
    admittedAtMs: Date.now(), update: album ? routingPhoto(updateId) : { update_id: updateId, message: { message_id: updateId + 10, text: "/start",
      from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } } }));
  await writeFile(path, JSON.stringify({ version, profile: "work", botIdentity: identity, revision: 1,
    acceptedThroughUpdateId: 2, entries }));
  const withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
  const options: Parameters<typeof prepareTelegramUnifiedPollingSource>[0] = {
    version, path, profileName: "work", botIdentity: identity,
    sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization, withWriterAdmission: fn => fn() };
  const view = prepareTelegramUnifiedPollingSource(options, () => true);
  const scope = { journalBindingKey: view.journalBindingKey, isCurrent: () => true, operatorUserId: 7 };
  return { view, scope, withSourceSerialization, options };
}

test("Unified pending routing issues once under both mutexes for the exact pending group", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const { view, scope, options } = await prepareRoutingPair(dir, path, true);
    const entries = view.readSnapshot().entries;
    options.withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "other", "runtime", "journals.mutex.sqlite"));
    const mutexes = [getTelegramJournalSourceMutexPath(join(dir, "runtime")), getTelegramJournalFamilyMutexPath(path)];
    let calls = 0;
    const issue = () => { calls++; };
    for (const mutex of mutexes) {
      assert.equal(tryTelegramSqliteTransaction(mutex, () => {
        if (mutex === mutexes[0]) assert.equal(view.issuePendingRouting(entries, issue, routingAlbumKey), "source-busy");
        else assert.throws(() => view.issuePendingRouting(entries, issue, routingAlbumKey), error => error instanceof Error &&
          (error instanceof TelegramFileTransactionBusyError || error.cause instanceof TelegramFileTransactionBusyError));
      }).acquired, true);
    }
    assert.equal(calls, 0);
    const failure = new TelegramFileTransactionBusyError("after routing entry");
    assert.throws(() => view.issuePendingRouting(entries, () => {
      issue();
      for (const mutex of mutexes)
        assert.equal(tryTelegramSqliteTransaction(mutex, () => {}).acquired, false);
      throw failure;
    }, routingAlbumKey), error => error instanceof Error && error.cause === failure);
    assert.equal(calls, 1);
    view.issuePendingRouting(entries, issue, routingAlbumKey);
    assert.equal(calls, 2);
    view.routingInputs.arm({ ...scope, entries: [entries[1]!], publishedAtMs: Date.now(),
      chooser: { chatId: 7, threadId: 41, messageId: 92, allStartCopyId: 82 } });
    view.issuePendingRouting(entries, issue, routingAlbumKey);
    assert.equal(calls, 2);
  });
});

test("Unified pending routing rechecks album membership after later polling batches", async () => {
  const { pollingDigest } = await import("../lib/polling.ts");
  await withJournalTempDir(async ({ dir, path }) => {
    const { view } = await prepareRoutingPair(dir, path, true);
    const entries = view.readSnapshot().entries;
    let calls = 0;
    for (const update of [routingPhoto(3, "other"), routingPhoto(4)]) {
      const cursor = update.update_id;
      assert.deepEqual(view.appendPollingBatch({
        updates: [update], expectedCursor: cursor - 1, cursor, evidence: [pollingDigest(update)],
        isCurrent: () => true, preventRetry() {}, withPairingAdmission: publish => publish(false),
      }).addedUpdateIds, [cursor]);
      view.issuePendingRouting(entries, () => { calls++; }, routingAlbumKey);
      assert.equal(calls, 1, update.message.media_group_id);
    }
  });
});

test("Unified pending routing refuses a retained member even before disposition commits", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const { view, scope } = await prepareRoutingPair(dir, path, true);
    const entries = view.readSnapshot().entries;
    const snapshot = await readFile(path);
    view.abandonPending({ ...scope, entry: entries[1]!, operatorAuthorityId: "telegram-owner:7" });
    // Reconstruct the crash window with only the original retention published.
    await rm(`${path}.segments`, { recursive: true, force: true });
    await writeFile(path, snapshot);
    assert.deepEqual(view.readSnapshot().entries, entries);
    assert.ok(view.inspectPendingRetention(entries[1]!));
    view.issuePendingRouting(entries, () => assert.fail("retained input issued"), routingAlbumKey);
  });
});

test("Unified routing protects a selected recipient claim from local disposition and retains only cancelled input", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const { view, scope, withSourceSerialization } = await prepareRoutingPair(dir, path);
    const [first, second] = view.readSnapshot().entries.map(entry => view.routingInputs.arm({ ...scope, entries: [entry],
      publishedAtMs: Date.now(), chooser: { chatId: 7, threadId: 41, messageId: 90 + entry.updateId, allStartCopyId: 80 + entry.updateId } })[0]!);
    assert.equal(view.completeTransport(createTelegramUpdateJournalEntryDigest(first!), scope.isCurrent), false);
    const selected = view.routingInputs.select({ ...scope, entries: [first!] }).entries[0]!;
    const expectedSource = createTelegramUpdateJournalEntryDigest(selected);
    const acquired = view.acquireInput({ expectedSource, owner: { instanceId: "peer", processId: 42, processBirthId: "birth", sessionGeneration: 1 },
      recipientBindingKey: "peer", executionUpdate: selected.update, nowMs: Date.now() });
    assert.equal(acquired.kind, "acquired");
    assert.equal(view.completeTransport(expectedSource, scope.isCurrent), false);
    view.abandonPending({ ...scope, entry: second!, operatorAuthorityId: "telegram-owner:7" });
    const inspected = withSourceSerialization(() => inspectTelegramUpdateJournalRetention({ directory: dir, path, profile: "work",
      botIdentity: identity, limits: sourceLimits }));
    assert.deepEqual(inspected.retainedInputs.map(row => [row.updateId, row.state]), [[2, "committed"]]);
    assert.deepEqual(view.readSnapshot().entries, [acquired.entry]);
  });
});

test("Unified queue handoff changes only the owner of the original group under Workspace admission", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    await mkdir(join(dir, "runtime"), { recursive: true });
    const withSourceSerialization = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
    const departed = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(departed.status, 0);
    const owner = { instanceId: "donor", processId: departed.pid, processBirthId: `${departed.pid}:departed`, sessionGeneration: 1 };
    const processBirthId = getTelegramProcessBirthIdentity(process.pid, "recipient");
    const recipientOwner = { instanceId: "recipient", processId: process.pid, processBirthId, sessionGeneration: 2 };
    const workspaceAdmission = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"),
      profileKey: "fixture:work", owner: { processId: process.pid, processBirthId }, getProcessLiveness: () => "alive" });
    const version = TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION;
    const entries = [5, 6].map(updateId => ({ updateId, update: { update_id: updateId },
      preApprovalExcluded: false, admittedAtMs: 1, state: "pending" as const }));
    await writeFile(path, JSON.stringify({ version, profile: "work", botIdentity: identity, revision: 1,
      acceptedThroughUpdateId: 6, entries }));
    let interruptRecovery = false, current = true;
    const open = (queueRuntimeIdentity: typeof owner) => createTelegramUnifiedInputJournalView({
      version, path, profileName: "work", botIdentity: identity, queueRuntimeIdentity, workspaceAdmission,
      onPublicationBoundary(stage) {
        if (interruptRecovery && stage === "after-write-before-rename") current = false;
      },
      sourceAccess: { directory: dir, limits: { maxFiles: 20, maxBytes: 100_000, maxEntries: 10, maxWork: 200 } },
      withSourceSerialization, withWriterAdmission: operation => operation(),
    });
    const donor = open(owner), recipient = open(recipientOwner);
    const journalBindingKey = donor.journalBindingKey, recipientBindingKey = "donor-session", isCurrent = () => true;
    const acquired = donor.acquireForwarded({ owner, recipientBindingKey, isCurrent, nowMs: 10,
      sources: entries.map(row => ({ journalBindingKey, ...createTelegramUpdateJournalEntryDigest(row) })),
      updates: entries.map(row => ({ ...row.update, message: { message_id: row.updateId + 20,
        chat: { id: 77, type: "private" }, message_thread_id: 42, media_group_id: "pair", pi_telegram_album_message_ids: [25, 26] } })) });
    assert.equal(acquired.kind, "acquired");
    assert.equal(donor.beginForwarded({ ready: acquired.entries.slice(1), owner, recipientBindingKey, isCurrent }).kind, "refused");
    const running = donor.beginForwarded({ ready: acquired.entries, owner, recipientBindingKey, isCurrent });
    assert.equal(running.kind, "begun");
    const group = { queueKind: "prompt" as const, receiptId: "handoff-5-6", sourceUpdateIds: [5, 6] };
    for (const sourceUpdateIds of [[5], [6], [6, 5]]) {
      const sources: TelegramUpdateJournalInputQueueGroupSource[] = running.sources.filter(source => sourceUpdateIds.includes(source.expectedSource.updateId));
      assert.deepEqual(donor.queueInputGroup({ ...group, sourceUpdateIds, sources, owner, recipientBindingKey, isCurrent, nowMs: 20 }),
        { kind: "refused", reason: "conflict" });
    }
    const queued = donor.queueInputGroup({ ...group, sources: running.sources, owner, recipientBindingKey, isCurrent, nowMs: 20 });
    assert.equal(queued.kind, "queued");
    const request = { ...group, handoffToken: createTelegramUpdateQueueHandoffToken(), expectedOwner: queued.queueOwner,
      recipientOwner, isCurrent };
    const original = donor.readSnapshot().entries;
    const recover = (binding = recipientBindingKey) => recipient.recoverQueued({ ...group,
      deadOwner: queued.queueOwner, recoveryOwner: recipientOwner }, binding, () => current);
    assert.throws(() => recover("foreign-session"), { code: "conflict" });
    interruptRecovery = true;
    assert.throws(() => recover(), { code: "conflict" });
    assert.equal(current, false, "Recovery actually reached the publication boundary");
    current = true;
    interruptRecovery = false;
    assert.deepEqual(open(owner).readSnapshot().entries, original);
    await donor.handoff!.offerAdmitted!(request, () => {});
    const offered = donor.readSnapshot();
    assert.throws(() => recover(), { code: "conflict" });
    assert.deepEqual(open(recipientOwner).readSnapshot(), offered);
    const verify = () => donor.settleQueuedInput({ journalBindingKey, owner, operation: "verify", isCurrent,
      receipt: { ...group, queueOwner: queued.queueOwner } });
    assert.equal(verify().kind, "refused");
    const accepted = await recipient.handoff!.acceptHandoffForSettlement!(journalBindingKey, request, () => {});
    const committed = recipient.readSnapshot();
    const repeated = await open(recipientOwner).handoff!.acceptHandoffForSettlement!(journalBindingKey, request, () => {});
    assert.equal(repeated.accepted.duplicate, true);
    assert.equal(repeated.complete, undefined, "An ACK retry cannot create another settlement owner");
    assert.throws(() => recover(), { code: "conflict" });
    assert.throws(() => donor.handoff!.cancelQueuedHandoff!(request), { code: "conflict" });
    assert.deepEqual(open(owner).readSnapshot(), committed);
    assert.equal(verify().kind, "refused");
    assert.deepEqual(recipient.readSnapshot().entries, original.map(row => ({ ...row, queueOwner: accepted.accepted.queueOwner })));
    assert.deepEqual(accepted.complete!(isCurrent).removedUpdateIds, [5, 6]);
    assert.deepEqual(donor.readSnapshot().entries, []);
    assert.equal(workspaceAdmission.read().leases.length, 0);
  });
});

test("Unified 0.75.0 view fences begin, queue and exact whole-receipt settlement before rename", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-unified-guard-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-unified-guard" });
  const limits = { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const binding = "workspace:receiver";
  const pending = (updateId: number) => ({ updateId,
    update: { update_id: updateId, message: { text: `input-${updateId}` } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const });
  const first = pending(42), second = pending(43), unrelated = pending(44);
  const snapshot = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, revision: 1,
    acceptedThroughUpdateId: 44, profile: "work", botIdentity, entries: [first, second, unrelated] };
  const guard = join(dir, "runtime", "journals.mutex.sqlite");
  const withSourceSerialization = createTelegramJournalSourceSerialization(() => guard);
  let current = true, flipBoundary = false;
  const view = createTelegramUnifiedInputJournalView({
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path, profileName: "work", botIdentity,
    sourceAccess: { directory: dir, limits }, withSourceSerialization,
    withWriterAdmission: operation => operation(),
    onPublicationBoundary(phase) {
      if (flipBoundary && phase === "after-write-before-rename") {
        flipBoundary = false;
        current = false;
      }
    },
  });
  const strict = () => {
    const result = readTelegramUpdateJournalSource({ directory: dir, path, profile: "work",
      botIdentity, version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, limits });
    assert.equal(result.kind, "present");
    if (result.kind !== "present") assert.fail("Expected strict unified disk state");
    return result.file;
  };
  const fingerprint = async () => ({
    snapshot: await readFile(path, "utf8"),
    segments: existsSync(`${path}.segments`)
      ? await Promise.all((await readdir(`${path}.segments`)).sort().map(async name =>
          [name, await readFile(join(`${path}.segments`, name), "utf8")] as const))
      : [],
    staged: fs.readdirSync(dir).filter(name => name.endsWith(".tmp")),
  });
  try {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(path, JSON.stringify(snapshot));
    const firstSource = createTelegramUpdateJournalInputSourceDigest(first);
    const secondSource = createTelegramUpdateJournalInputSourceDigest(second);
    const acquiredFirst = view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(first),
      owner, recipientBindingKey: binding, nowMs: 100 });
    const acquiredSecond = view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(second),
      owner, recipientBindingKey: binding, nowMs: 101 });
    if (acquiredFirst.kind !== "acquired" || acquiredSecond.kind !== "acquired")
      assert.fail("Expected both input claims");
    const beforeBegin = await fingerprint();
    assert.equal(strict().revision, 3);
    const beginRequest = { expectedSource: firstSource, expectedClaim: acquiredFirst.claim,
      owner, recipientBindingKey: binding, isCurrent: () => current };
    flipBoundary = true;
    assert.throws(() => view.beginInput(beginRequest), error => isJournalError(error, "conflict"));
    assert.equal(flipBoundary, false, "Begin reached the pre-rename boundary");
    assert.deepEqual(await fingerprint(), beforeBegin, "Pre-rename authority loss publishes no revision or partial segment");
    assert.equal(strict().revision, 3);
    current = true;
    const begunFirst = view.beginInput(beginRequest);
    assert.equal(begunFirst.kind, "begun");
    const begunSecond = view.beginInput({ expectedSource: secondSource,
      expectedClaim: acquiredSecond.claim, owner, recipientBindingKey: binding });
    assert.equal(begunSecond.kind, "begun");
    if (begunFirst.kind !== "begun" || begunSecond.kind !== "begun")
      assert.fail("Expected both running claims");
    const beforeQueue = await fingerprint();
    assert.equal(strict().revision, 5);
    const queueRequest = { queueKind: "prompt" as const, receiptId: "receipt-guarded-42-43",
      sourceUpdateIds: [42, 43],
      sources: [{ expectedSource: firstSource, expectedClaim: begunFirst.claim },
        { expectedSource: secondSource, expectedClaim: begunSecond.claim }],
      owner, recipientBindingKey: binding, nowMs: 200, isCurrent: () => current };
    flipBoundary = true;
    assert.throws(() => view.queueInputGroup(queueRequest), error => isJournalError(error, "conflict"));
    assert.equal(flipBoundary, false, "Queue group reached the pre-rename boundary");
    assert.deepEqual(await fingerprint(), beforeQueue, "Pre-rename authority loss publishes no revision or partial segment");
    assert.equal(strict().revision, 5);
    current = true;
    const queued = view.queueInputGroup(queueRequest);
    assert.equal(queued.kind, "queued");
    if (queued.kind !== "queued") assert.fail("Expected queued group after authority restore");
    const reopened = strict();
    assert.equal(reopened.revision, 6);
    assert.deepEqual(reopened.entries.filter(entry => [42, 43].includes(entry.updateId)), queued.entries);
    const beforeSettlement = await fingerprint();
    const receipt = { queueKind: queueRequest.queueKind, receiptId: queueRequest.receiptId,
      sourceUpdateIds: queueRequest.sourceUpdateIds, queueOwner: queued.queueOwner };
    const request = { journalBindingKey: view.journalBindingKey, receipt, owner, isCurrent: () => current };
    assert.deepEqual(view.settleQueuedInput({ ...request, operation: "verify" }), { kind: "ready" });
    for (const operation of ["verify", "complete"] as const) {
      for (const invalid of [
        { journalBindingKey: "another-source" },
        { owner: { ...owner, instanceId: "another-runtime" } },
        { owner: { ...owner, processId: 99 } },
        { owner: { ...owner, processBirthId: "reused-pid" } },
        { owner: { ...owner, sessionGeneration: 2 } },
        { receipt: { ...receipt, queueOwner: { ...receipt.queueOwner, acquisitionId: "stale-acquisition" } } },
        { receipt: { ...receipt, sourceUpdateIds: [42] } },
        { receipt: { ...receipt, sourceUpdateIds: [43] } },
        { receipt: { ...receipt, sourceUpdateIds: [42, 44] } },
      ]) assert.deepEqual(view.settleQueuedInput({ ...request, operation, ...invalid }),
        { kind: "refused", reason: "conflict" });
    }
    assert.deepEqual(await fingerprint(), beforeSettlement);
    const successor = { owner: { ...owner, sessionGeneration: 2 }, recipientBindingKey: binding,
      receipts: [receipt], isCurrent: () => current };
    assert.deepEqual(view.settleQueuedGroup({ ...successor, operation: "verify" }), { kind: "ready" });
    for (const invalid of [
      { recipientBindingKey: "different-recipient" },
      { owner: { ...successor.owner, processBirthId: "another-process" } },
      { receipts: [{ ...receipt, queueOwner: { ...receipt.queueOwner, sessionGeneration: 2 } }] },
    ]) assert.equal(view.settleQueuedGroup({ ...successor, operation: "complete", ...invalid }).kind, "refused");
    assert.throws(() => view.settleQueuedGroup({ ...successor, operation: "complete", isCurrent: () => false }),
      error => isJournalError(error, "conflict"));
    assert.deepEqual(await fingerprint(), beforeSettlement);
    const complete = () => view.settleQueuedInput({ ...request, operation: "complete" });
    flipBoundary = true;
    assert.throws(complete, error => isJournalError(error, "conflict"));
    assert.equal(flipBoundary, false, "Completion reached the pre-rename boundary");
    assert.deepEqual(await fingerprint(), beforeSettlement);
    assert.deepEqual(strict(), reopened, "Both owners and provenance survive a refused publication");
    current = true;
    assert.deepEqual(complete(), { kind: "completed", removedUpdateIds: [42, 43] });
    const settled = strict();
    assert.equal(settled.revision, 7);
    assert.equal(settled.acceptedThroughUpdateId, 44);
    assert.deepEqual(settled.entries, [unrelated]);
    assert.deepEqual(complete(), { kind: "refused", reason: "conflict" });
    assert.deepEqual(strict(), settled);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Unified 0.75.0 view completes one exact running raw acquisition across disk reopen", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-unified-complete-")));
  const path = join(dir, "inbox.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-unified-complete" });
  const limits = { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const binding = "workspace:receiver";
  const pending = (updateId: number) => ({ updateId,
    update: { update_id: updateId, message: { text: `input-${updateId}` } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const });
  const first = pending(42), grouped = pending(43), groupedTwo = pending(44), unrelated = pending(45);
  const routed = (updateId: number) => ({ update_id: updateId,
    message: { text: `routed-${updateId}`, message_thread_id: 9 } });
  const existingCompletion = { updateId: 40, sourceSha256: "b".repeat(64),
    completionSha256: "a".repeat(64) };
  const snapshot = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, revision: 1,
    acceptedThroughUpdateId: 45, profile: "work", botIdentity,
    entries: [first, grouped, groupedTwo, unrelated], sourceCompletions: [existingCompletion] };
  const guard = join(dir, "runtime", "journals.mutex.sqlite");
  const withSourceSerialization = createTelegramJournalSourceSerialization(() => guard);
  let current = true, flipBoundary = false;
  const view = createTelegramUnifiedInputJournalView({
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, path, profileName: "work", botIdentity,
    sourceAccess: { directory: dir, limits }, withSourceSerialization,
    withWriterAdmission: operation => operation(),
    onPublicationBoundary(phase) {
      if (flipBoundary && phase === "after-write-before-rename") {
        flipBoundary = false;
        current = false;
      }
    },
  });
  const strict = () => {
    const result = readTelegramUpdateJournalSource({ directory: dir, path, profile: "work",
      botIdentity, version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION, limits });
    assert.equal(result.kind, "present");
    if (result.kind !== "present") assert.fail("Expected strict unified disk state");
    return result.file;
  };
  const fingerprint = async () => ({
    snapshot: await readFile(path, "utf8"),
    segments: existsSync(`${path}.segments`)
      ? await Promise.all((await readdir(`${path}.segments`)).sort().map(async name =>
          [name, await readFile(join(`${path}.segments`, name), "utf8")] as const))
      : [],
    staged: fs.readdirSync(dir).filter(name => name.endsWith(".tmp")),
  });
  try {
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(path, JSON.stringify(snapshot));
    const acquireAndBegin = (entry: ReturnType<typeof pending>) => {
      const acquired = view.acquireInput({ expectedSource: createTelegramUpdateJournalEntryDigest(entry),
        owner, recipientBindingKey: binding, executionUpdate: routed(entry.updateId), nowMs: 100 });
      assert.equal(acquired.kind, "acquired");
      if (acquired.kind !== "acquired") assert.fail("Expected acquisition");
      const begun = view.beginInput({ expectedSource: createTelegramUpdateJournalInputSourceDigest(entry),
        expectedClaim: acquired.claim, owner, recipientBindingKey: binding, executionUpdate: routed(entry.updateId) });
      assert.equal(begun.kind, "begun");
      if (begun.kind !== "begun") assert.fail("Expected begin");
      return { acquired, begun };
    };
    const { acquired: acquiredFirst, begun: begunFirst } = acquireAndBegin(first);
    const { begun: begunGrouped } = acquireAndBegin(grouped);
    const { begun: begunGroupedTwo } = acquireAndBegin(groupedTwo);
    const queued = view.queueInputGroup({ queueKind: "prompt", receiptId: "receipt-group-43-44",
      sourceUpdateIds: [43, 44],
      sources: [
        { expectedSource: begunGrouped.source, expectedClaim: begunGrouped.claim },
        { expectedSource: begunGroupedTwo.source, expectedClaim: begunGroupedTwo.claim },
      ],
      owner, recipientBindingKey: binding, nowMs: 200 });
    assert.equal(queued.kind, "queued");
    if (queued.kind !== "queued") assert.fail("Expected queued group");
    const completion = { expectedSource: begunFirst.source, expectedClaim: begunFirst.claim,
      owner, recipientBindingKey: binding, executionUpdate: routed(42) };
    const queuedCompletion = { expectedSource: begunGrouped.source, expectedClaim: begunGrouped.claim,
      owner, recipientBindingKey: binding, executionUpdate: routed(43) };
    assert.deepEqual(view.completeInput({ expectedSource: begunFirst.source, owner,
      recipientBindingKey: binding, executionUpdate: routed(42), expectedClaim: acquiredFirst.claim }),
      { kind: "refused", reason: "stale-claim" });
    assert.deepEqual(view.completeInput({ ...completion,
      expectedSource: { ...completion.expectedSource, sourceSha256: "f".repeat(64) } }),
      { kind: "refused", reason: "stale-source" });
    assert.deepEqual(view.completeInput({ ...completion,
      owner: { ...owner, processBirthId: "birth-other" } }),
      { kind: "refused", reason: "conflict" });
    const before = await fingerprint();
    assert.equal(strict().revision, 8);
    flipBoundary = true;
    assert.throws(() => view.completeInput({ ...completion, isCurrent: () => current }),
      error => isJournalError(error, "conflict"));
    assert.equal(flipBoundary, false);
    assert.deepEqual(await fingerprint(), before);
    assert.equal(strict().revision, 8);
    current = true;
    const completed = view.completeInput(completion);
    assert.equal(completed.kind, "completed");
    if (completed.kind !== "completed") assert.fail("Expected completion");
    assert.equal(completed.entry.updateId, 42);
    assert.equal(completed.entry.inputClaim?.phase, "running");
    assert.deepEqual(completed.source, begunFirst.source);
    const reopened = strict();
    assert.equal(reopened.revision, 9);
    assert.equal(reopened.acceptedThroughUpdateId, 45);
    assert.deepEqual(reopened.sourceCompletions, [existingCompletion]);
    assert.equal(reopened.entries.some(entry => entry.updateId === 42), false);
    assert.deepEqual(reopened.entries.filter(entry => [43, 44].includes(entry.updateId)), queued.entries);
    assert.deepEqual(reopened.entries.find(entry => entry.updateId === 45), unrelated);
    const after = await fingerprint();
    assert.deepEqual(view.completeInput(completion), { kind: "refused", reason: "missing-source" });
    assert.deepEqual(view.beginInput({ expectedSource: begunFirst.source,
      expectedClaim: acquiredFirst.claim, owner, recipientBindingKey: binding, executionUpdate: routed(42) }),
      { kind: "refused", reason: "missing-source" });
    assert.deepEqual(view.completeInput(queuedCompletion), { kind: "refused", reason: "other-custody" });
    assert.deepEqual(await fingerprint(), after);
    const resurrect = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
      revision: 10, previousRevision: 9, profile: "work", botIdentity,
      acceptedThroughUpdateId: 45, upsertedEntries: [completed.entry], removedUpdateIds: [] };
    await writeFile(join(`${path}.segments`, "0000000000000010.json"), JSON.stringify(resurrect));
    assert.throws(strict, error => isJournalError(error, "pairing-evidence"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Input completion transition refuses excluded, handoff and ready claims without mutation", () => {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-input-completion" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const binding = "workspace:receiver";
  const original = { updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const };
  const authority: TelegramUnifiedInputJournalCandidate = { version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    profile: "work", botIdentity, acceptedThroughUpdateId: 42, entries: [original] };
  const acquired = transitionTelegramUpdateJournalInputAcquisition({ authority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original), owner,
    recipientBindingKey: binding, nowMs: 100 });
  assert.equal(acquired.kind, "acquired");
  if (acquired.kind !== "acquired") assert.fail("Expected acquisition");
  const claimed: TelegramUnifiedInputJournalCandidate = { ...authority, entries: [acquired.entry] };
  const begun = transitionTelegramUpdateJournalInputBegin({ authority: claimed,
    expectedSource: createTelegramUpdateJournalInputSourceDigest(original),
    expectedClaim: acquired.claim, owner, recipientBindingKey: binding });
  assert.equal(begun.kind, "begun");
  if (begun.kind !== "begun") assert.fail("Expected begin");
  const runningAuthority: TelegramUnifiedInputJournalCandidate = { ...authority, entries: [begun.entry] };
  type CompletionInput = Parameters<typeof transitionTelegramUpdateJournalInputCompletion>[0];
  const base: CompletionInput = { authority: runningAuthority,
    expectedSource: begun.source, expectedClaim: begun.claim, owner, recipientBindingKey: binding };
  const withEntry = (mutate: (entry: TelegramUpdateJournalEntry) => void): CompletionInput => {
    const mutated = structuredClone(runningAuthority);
    mutate(mutated.entries[0]!);
    return { ...base, authority: mutated };
  };
  const validHandoff = { handoffId: `input-handoff-${"b".repeat(32)}`, offeredAtMs: 100,
    recipientOwner: { instanceId: "recipient", processId: 43, processBirthId: "birth-43", sessionGeneration: 2 } };
  const cases: Array<[string, CompletionInput, string]> = [
    ["missing source", { ...base, authority: { ...runningAuthority, entries: [] } }, "missing-source"],
    ["stale source", { ...base,
      expectedSource: { ...base.expectedSource, sourceSha256: "f".repeat(64) } }, "stale-source"],
    ["ready expected claim", { ...base, expectedClaim: acquired.claim, authority: claimed }, "stale-claim"],
    ["ready persisted claim", { ...base,
      authority: { ...runningAuthority, entries: [{ ...original, inputClaim: acquired.claim }] } }, "stale-claim"],
    ["excluded source", withEntry(entry => { entry.preApprovalExcluded = true; }), "excluded"],
    ["handoff claim", { ...base,
      expectedClaim: { ...begun.claim, owner: { ...begun.claim.owner, handoffId: validHandoff.handoffId } } }, "handoff"],
    ["entry handoff", withEntry(entry => {
      entry.inputClaim = { ...entry.inputClaim!, owner: { ...entry.inputClaim!.owner, handoffId: validHandoff.handoffId } };
    }), "handoff"],
    ["waiting chooser", withEntry(entry => {
      entry.routingInput = { operatorUserId: 7, publishedAtMs: 95,
        expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "waiting" };
    }), "waiting-chooser"],
    ["queued custody", withEntry(entry => {
      entry.inputProvenance = { owner: begun.claim.owner, recipientBindingKey: binding };
    }), "other-custody"],
    ["different acquisition", { ...base,
      expectedClaim: { ...begun.claim, owner: { ...begun.claim.owner,
        acquisitionId: "other-acquisition" } } }, "stale-claim"],
    ["different binding", { ...base, recipientBindingKey: "workspace:other" }, "conflict"],
    ["different projection", { ...base,
      executionUpdate: { update_id: 42, message: { text: "other" } } }, "conflict"],
    ["unsupported version", { ...base,
      authority: { ...runningAuthority, version: 3 as never } }, "unsupported-version"],
  ];
  for (const [label, candidate, reason] of cases) {
    const captured = structuredClone(candidate.authority);
    assert.deepEqual(transitionTelegramUpdateJournalInputCompletion(candidate),
      { kind: "refused", reason }, label);
    assert.deepEqual(candidate.authority, captured, label);
  }
});

test("Custody v3 retained segments validate claims and preserve exclusion/cursor replay barriers", async () => {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-custody-segments" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const projection = { update_id: 42, message: { text: "routed", message_thread_id: 9 } };
  const source = { updateId: 42, update: { update_id: 42 }, preApprovalExcluded: false,
    admittedAtMs: 90, state: "pending" as const };
  const claim: NonNullable<TelegramUpdateJournalFile["entries"][number]["inputClaim"]> = { phase: "ready",
    owner: { ...owner, acquisitionId: "claim-42", acquiredAtMs: 100 },
    recipientBindingKey: "workspace:receiver", executionUpdate: projection };
  const entry = { ...source, inputClaim: claim };
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-custody-segments-")));
  const path = join(dir, "inbox.work.json");
  const base = { version: 3 as const, profile: "work", botIdentity, acceptedThroughUpdateId: 42 };
  const input = { directory: dir, path, profile: "work", botIdentity, version: 3 as const,
    limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
  const segment = { ...base, revision: 1, previousRevision: 0, upsertedEntries: [entry], removedUpdateIds: [] };
  try {
    await writeFile(path, JSON.stringify({ ...base, entries: [entry] }));
    await mkdir(`${path}.segments`);
    const segmentPath = join(`${path}.segments`, "0000000000000001.json");
    await writeFile(segmentPath, JSON.stringify(segment));
    const read = () => readTelegramUpdateJournalSource(input);
    const retained = read();
    assert.equal(retained.kind, "present");
    if (retained.kind !== "present") assert.fail("Expected retained v3 evidence");
    const retainedEntry = retained.file.entries[0]!;
    assert.deepEqual(retainedEntry, entry);
    assert.deepEqual(retainedEntry.inputClaim, claim);
    assert.equal(retainedEntry.inputClaim?.recipientBindingKey, "workspace:receiver");
    assert.deepEqual(retainedEntry.inputClaim?.executionUpdate, projection);
    const running = structuredClone(segment);
    running.upsertedEntries[0]!.inputClaim.phase = "running";
    await writeFile(segmentPath, JSON.stringify(running));
    const decoded = read();
    assert.equal(decoded.kind, "present");
    if (decoded.kind === "present") assert.equal(decoded.file.entries[0]!.inputClaim?.phase, "running");
    for (const change of ["malformed", "veto", "cursor", "resurrect"] as const) {
      const bad = structuredClone(segment);
      if (change === "malformed") bad.upsertedEntries[0]!.inputClaim.owner.acquisitionId = "";
      if (change === "veto") { bad.upsertedEntries[0]!.preApprovalExcluded = true; Reflect.deleteProperty(bad.upsertedEntries[0]!, "inputClaim"); }
      if (change === "cursor") Reflect.deleteProperty(bad, "acceptedThroughUpdateId");
      if (change === "resurrect") await writeFile(path, JSON.stringify({ ...base, entries: [] }));
      await writeFile(segmentPath, JSON.stringify(bad));
      const before = await readFile(segmentPath);
      assert.throws(read, TelegramUpdateJournalError, change);
      assert.deepEqual(await readFile(segmentPath), before);
    }
    // Redundant history is still decoded, not trusted merely because a snapshot covers it.
    await writeFile(path, JSON.stringify({ ...base, revision: 1, entries: [entry] }));
    const malformed = structuredClone(segment);
    Reflect.set(malformed.upsertedEntries[0]!.inputClaim, "phase", "unknown");
    await writeFile(segmentPath, JSON.stringify(malformed));
    assert.throws(read, TelegramUpdateJournalError);
    const retrySource = { updateId: 42, update: { update_id: 42, message: { text: "retry" } },
      preApprovalExcluded: false, admittedAtMs: 90, state: "retry-wait" as const,
      failure: { attemptCount: 1, failedAtMs: 95, failureClass: "test", summary: "test" },
      nextRetryAtMs: 100 };
    const retryClaim = { phase: "ready" as const,
      owner: { ...owner, acquisitionId: "claim-retry", acquiredAtMs: 100 },
      recipientBindingKey: "workspace:receiver" };
    const retryEntry = { ...retrySource, inputClaim: retryClaim };
    await writeFile(path, JSON.stringify({ ...base, entries: [retryEntry] }));
    const retrySegment = { ...base, revision: 1, previousRevision: 0,
      upsertedEntries: [retryEntry], removedUpdateIds: [] };
    await writeFile(segmentPath, JSON.stringify(retrySegment));
    const retryRetained = read();
    assert.equal(retryRetained.kind, "present");
    if (retryRetained.kind !== "present") assert.fail("Expected retained retry-wait evidence");
    assert.deepEqual(retryRetained.file.entries[0]!.inputClaim, retryClaim);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Input acquisition transition claims one exact source and fences duplicate custody", () => {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-input-acquisition" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const original = { updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const };
  const independent = { updateId: 103, update: { update_id: 103, message: { text: "independent" } },
    preApprovalExcluded: false, admittedAtMs: 91, state: "pending" as const };
  const authority: TelegramUnifiedInputJournalCandidate = {
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    profile: "work", botIdentity, acceptedThroughUpdateId: 103,
    entries: [structuredClone(original), structuredClone(independent)],
  };
  const expectedSource = createTelegramUpdateJournalEntryDigest(original);
  const base = { authority, expectedSource, owner, recipientBindingKey: "workspace:receiver", nowMs: 100 };
  type AcquisitionInput = Parameters<typeof transitionTelegramUpdateJournalInputAcquisition>[0];
  const withEntry = (
    mutate: (entry: TelegramUpdateJournalFile["entries"][number]) => void,
    recomputeExpected = true,
  ): AcquisitionInput => {
    const mutated = structuredClone(authority);
    mutate(mutated.entries[0]!);
    const source = structuredClone(mutated.entries[0]!);
    Reflect.deleteProperty(source, "inputClaim");
    return { ...base, authority: mutated,
      ...(recomputeExpected ? { expectedSource: createTelegramUpdateJournalEntryDigest(source) } : {}) };
  };
  const before = structuredClone(authority);
  const acquired = transitionTelegramUpdateJournalInputAcquisition(base);
  assert.equal(acquired.kind, "acquired");
  if (acquired.kind !== "acquired") assert.fail("Expected acquisition plan");
  assert.deepEqual(authority, before);
  assert.equal(acquired.claim.phase, "ready");
  assert.deepEqual({ ...acquired.claim.owner, acquisitionId: undefined },
    { ...owner, acquisitionId: undefined, acquiredAtMs: 100 });
  assert.match(acquired.claim.owner.acquisitionId, /^[a-f0-9-]{36}$/u);
  assert.equal(acquired.claim.recipientBindingKey, "workspace:receiver");
  assert.deepEqual(acquired.entry, { ...original, inputClaim: acquired.claim });

  const claimedAuthority: TelegramUnifiedInputJournalCandidate = { ...authority,
    entries: [structuredClone(acquired.entry), structuredClone(independent)] };
  const duplicate = transitionTelegramUpdateJournalInputAcquisition({ ...base, authority: claimedAuthority });
  assert.equal(duplicate.kind, "duplicate");
  if (duplicate.kind !== "duplicate") assert.fail("Expected duplicate observation");
  assert.deepEqual(duplicate.claim, acquired.claim);
  assert.deepEqual(duplicate.entry, acquired.entry);

  const independentlyEligible = transitionTelegramUpdateJournalInputAcquisition({
    ...base, authority: claimedAuthority,
    expectedSource: createTelegramUpdateJournalEntryDigest(independent),
  });
  assert.equal(independentlyEligible.kind, "acquired");
  if (independentlyEligible.kind !== "acquired") assert.fail("Expected 103 acquisition");
  assert.notEqual(independentlyEligible.claim.owner.acquisitionId, acquired.claim.owner.acquisitionId);
  assert.equal(independentlyEligible.entry.updateId, 103);

  const foreignAuthority: TelegramUnifiedInputJournalCandidate = { ...authority, entries: [
    { ...original, inputClaim: { ...acquired.claim, owner: { ...acquired.claim.owner, instanceId: "foreign" } } },
    structuredClone(independent),
  ] };
  const independentOfForeign = transitionTelegramUpdateJournalInputAcquisition({
    ...base, authority: foreignAuthority,
    expectedSource: createTelegramUpdateJournalEntryDigest(independent),
  });
  assert.equal(independentOfForeign.kind, "acquired");
  assert.deepEqual(transitionTelegramUpdateJournalInputAcquisition({ ...base, authority: foreignAuthority }),
    { kind: "refused", reason: "conflict" });

  const dueRetry = withEntry(entry => {
    entry.state = "retry-wait";
    entry.failure = { attemptCount: 1, failedAtMs: 95, failureClass: "test", summary: "test" };
    entry.nextRetryAtMs = 100;
  });
  assert.equal(transitionTelegramUpdateJournalInputAcquisition(dueRetry).kind, "acquired");

  const validHandoff = { handoffId: `input-handoff-${"a".repeat(32)}`, offeredAtMs: 100,
    recipientOwner: { instanceId: "recipient", processId: 43, processBirthId: "birth-43", sessionGeneration: 2 } };
  const failure = { attemptCount: 1, failedAtMs: 95, failureClass: "test", summary: "test" };
  const cases: Array<[string, AcquisitionInput, string]> = [
    ["missing source", { ...base, authority: { ...authority, entries: [structuredClone(independent)] } }, "missing-source"],
    ["stale digest", { ...base, expectedSource: { ...expectedSource, sourceSha256: "f".repeat(64) } }, "stale-source"],
    ["missing exclusion", withEntry(entry => { Reflect.deleteProperty(entry, "preApprovalExcluded"); }), "excluded"],
    ["excluded source", withEntry(entry => { entry.preApprovalExcluded = true; }), "excluded"],
    ["failed source", withEntry(entry => {
      entry.state = "failed"; entry.failure = failure; entry.terminalAtMs = 96; entry.terminalReason = "test";
    }), "not-eligible"],
    ["retry-wait not due", withEntry(entry => {
      entry.state = "retry-wait"; entry.failure = failure; entry.nextRetryAtMs = 101;
    }), "not-eligible"],
    ["pending chooser waiting", withEntry(entry => {
      entry.routingInput = { operatorUserId: 7, publishedAtMs: 95,
        expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "waiting" };
    }), "not-eligible"],
    ["queued custody", withEntry(entry => {
      entry.state = "queued"; entry.queueKind = "prompt"; entry.queueReceiptId = "receipt-42";
      entry.queueOwner = { ...acquired.claim.owner, acquisitionId: "queue-42", acquiredAtMs: 100 };
    }), "other-custody"],
    ["input provenance custody", withEntry(entry => {
      entry.inputProvenance = { owner: acquired.claim.owner, recipientBindingKey: "workspace:receiver" };
    }), "other-custody"],
    ["offered claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim, handoff: validHandoff };
    }), "other-custody"],
    ["running claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim, phase: "running" };
    }), "other-custody"],
    ["handoff-bound claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim, owner: { ...acquired.claim.owner,
        handoffId: `input-handoff-${"b".repeat(32)}` } };
    }), "other-custody"],
    ["foreign owner claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim, owner: { ...acquired.claim.owner, processBirthId: "birth-other" } };
    }), "conflict"],
    ["different target claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim, recipientBindingKey: "workspace:other" };
    }), "conflict"],
    ["different projection claim", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim,
        executionUpdate: { update_id: 42, message: { text: "routed" } } };
    }), "conflict"],
    ["changed claimed source", withEntry(entry => {
      entry.inputClaim = { ...acquired.claim };
      entry.update = { update_id: 42, message: { text: "changed" } };
    }, false), "stale-source"],
    ["invalid binding", { ...base, recipientBindingKey: " " }, "invalid-input"],
    ["oversized binding", { ...base, recipientBindingKey: "x".repeat(257) }, "invalid-input"],
    ["invalid owner identity", { ...base, owner: { ...owner, processId: 0 } }, "invalid-input"],
    ["projection id mismatch", { ...base, executionUpdate: { update_id: 43 } }, "invalid-input"],
    ["invalid clock", { ...base, nowMs: -1 }, "invalid-input"],
  ];
  for (const [label, candidate, reason] of cases) {
    assert.deepEqual(transitionTelegramUpdateJournalInputAcquisition(candidate),
      { kind: "refused", reason }, label);
  }
  for (const version of [1, 2, 3, 4, 5] as const) {
    assert.deepEqual(transitionTelegramUpdateJournalInputAcquisition({
      ...base, authority: { ...authority, version } as never,
    }), { kind: "refused", reason: "unsupported-version" }, `retained version ${String(version)}`);
  }
});

test("Input begin transition normalizes due retry and fences exact running claims", () => {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-input-begin" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const binding = "workspace:receiver";
  const failure = { attemptCount: 1, failedAtMs: 95, failureClass: "test", summary: "test" };
  const routed = { update_id: 42, message: { text: "original", message_thread_id: 9 } };
  const original = { updateId: 42, update: { update_id: 42, message: { text: "original" } },
    preApprovalExcluded: false, admittedAtMs: 90, state: "pending" as const };
  const retry = { updateId: 43, update: { update_id: 43, message: { text: "retry" } },
    preApprovalExcluded: false, admittedAtMs: 91, state: "retry-wait" as const,
    failure, nextRetryAtMs: 100 };
  const authority: TelegramUnifiedInputJournalCandidate = {
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    profile: "work", botIdentity, acceptedThroughUpdateId: 43,
    entries: [structuredClone(original), structuredClone(retry)],
  };
  const acquiredOriginal = transitionTelegramUpdateJournalInputAcquisition({ authority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original), owner,
    recipientBindingKey: binding, executionUpdate: routed, nowMs: 100 });
  const acquiredRetry = transitionTelegramUpdateJournalInputAcquisition({ authority,
    expectedSource: createTelegramUpdateJournalEntryDigest(retry), owner,
    recipientBindingKey: binding, nowMs: 101 });
  assert.equal(acquiredOriginal.kind, "acquired");
  assert.equal(acquiredRetry.kind, "acquired");
  if (acquiredOriginal.kind !== "acquired" || acquiredRetry.kind !== "acquired") assert.fail("Expected acquisitions");
  const claimedAuthority: TelegramUnifiedInputJournalCandidate = { ...authority,
    entries: [acquiredOriginal.entry, acquiredRetry.entry] };
  const canonicalOriginal = createTelegramUpdateJournalInputSourceDigest(original);
  const canonicalRetry = createTelegramUpdateJournalInputSourceDigest(retry);
  assert.notEqual(canonicalRetry.sourceSha256, createTelegramUpdateJournalEntryDigest(retry).sourceSha256);
  type BeginInput = Parameters<typeof transitionTelegramUpdateJournalInputBegin>[0];
  const retryBase: BeginInput = { authority: claimedAuthority,
    expectedSource: canonicalRetry, expectedClaim: acquiredRetry.claim,
    owner, recipientBindingKey: binding };
  const before = structuredClone(claimedAuthority);
  const begunRetry = transitionTelegramUpdateJournalInputBegin(retryBase);
  assert.equal(begunRetry.kind, "begun");
  if (begunRetry.kind !== "begun") assert.fail("Expected retry begin transition");
  assert.deepEqual(claimedAuthority, before);
  assert.equal(begunRetry.entry.state, "pending");
  assert.equal("failure" in begunRetry.entry, false);
  assert.equal("nextRetryAtMs" in begunRetry.entry, false);
  assert.deepEqual(begunRetry.claim, { ...acquiredRetry.claim, phase: "running" });
  assert.deepEqual(begunRetry.source, canonicalRetry);
  assert.notEqual(begunRetry.claim, acquiredRetry.claim);
  const begunAuthority: TelegramUnifiedInputJournalCandidate = { ...claimedAuthority,
    entries: [acquiredOriginal.entry, begunRetry.entry] };
  assert.deepEqual(transitionTelegramUpdateJournalInputBegin({ ...retryBase,
    authority: begunAuthority }), { kind: "refused", reason: "already-running" });
  assert.deepEqual(transitionTelegramUpdateJournalInputBegin({ ...retryBase,
    authority: begunAuthority, expectedClaim: begunRetry.claim }),
    { kind: "refused", reason: "already-running" });
  const begunOriginal = transitionTelegramUpdateJournalInputBegin({ authority: claimedAuthority,
    expectedSource: canonicalOriginal, expectedClaim: acquiredOriginal.claim,
    owner, recipientBindingKey: binding, executionUpdate: routed });
  assert.equal(begunOriginal.kind, "begun");
  if (begunOriginal.kind !== "begun") assert.fail("Expected original begin transition");
  assert.deepEqual(begunOriginal.entry, { ...original, inputClaim: begunOriginal.claim });
  const validHandoff = { handoffId: `input-handoff-${"a".repeat(32)}`, offeredAtMs: 100,
    recipientOwner: { instanceId: "recipient", processId: 43, processBirthId: "birth-43", sessionGeneration: 2 } };
  const withEntry = (mutate: (entry: TelegramUpdateJournalEntry) => void): BeginInput => {
    const mutated = structuredClone(claimedAuthority);
    mutate(mutated.entries[1]!);
    return { ...retryBase, authority: mutated };
  };
  const cases: Array<[string, BeginInput, string]> = [
    ["missing source", { ...retryBase, authority: { ...claimedAuthority,
      entries: [acquiredOriginal.entry] } }, "missing-source"],
    ["stale source", { ...retryBase,
      expectedSource: { ...canonicalRetry, sourceSha256: "f".repeat(64) } }, "stale-source"],
    ["raw retry digest", { ...retryBase,
      expectedSource: createTelegramUpdateJournalEntryDigest(retry) }, "stale-source"],
    ["excluded source", withEntry(entry => { entry.preApprovalExcluded = true; }), "excluded"],
    ["waiting chooser", withEntry(entry => {
      entry.routingInput = { operatorUserId: 7, publishedAtMs: 95,
        expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "waiting" };
    }), "waiting-chooser"],
    ["expected claim handoff", { ...retryBase,
      expectedClaim: { ...acquiredRetry.claim, handoff: validHandoff } }, "handoff"],
    ["owner handoff bound", withEntry(entry => {
      entry.inputClaim = { ...entry.inputClaim!, owner: { ...entry.inputClaim!.owner,
        handoffId: `input-handoff-${"b".repeat(32)}` } };
    }), "handoff"],
    ["queued custody", withEntry(entry => {
      entry.inputProvenance = { owner: acquiredRetry.claim.owner, recipientBindingKey: binding };
    }), "other-custody"],
    ["foreign owner identity", { ...retryBase,
      owner: { ...owner, processBirthId: "birth-other" } }, "conflict"],
    ["different binding", { ...retryBase, recipientBindingKey: "workspace:other" }, "conflict"],
    ["different projection", { ...retryBase,
      executionUpdate: { update_id: 43, message: { text: "other" } } }, "conflict"],
    ["different acquisition", { ...retryBase,
      expectedClaim: { ...acquiredRetry.claim, owner: { ...acquiredRetry.claim.owner,
        acquisitionId: "other-acquisition" } } }, "stale-claim"],
    ["missing current claim", withEntry(entry => { Reflect.deleteProperty(entry, "inputClaim"); }), "stale-claim"],
    ["running claim mismatch", { ...retryBase, authority: begunAuthority,
      expectedClaim: { ...acquiredRetry.claim, owner: { ...acquiredRetry.claim.owner,
        acquisitionId: "other-acquisition" } } }, "stale-claim"],
    ["invalid binding", { ...retryBase, recipientBindingKey: " " }, "invalid-input"],
    ["invalid owner", { ...retryBase, owner: { ...owner, processId: 0 } }, "invalid-input"],
    ["invalid projection id", { ...retryBase,
      executionUpdate: { update_id: 42 } }, "invalid-input"],
  ];
  for (const [label, candidate, reason] of cases) {
    assert.deepEqual(transitionTelegramUpdateJournalInputBegin(candidate),
      { kind: "refused", reason }, label);
  }
  for (const version of [1, 2, 3, 4, 5] as const) {
    assert.deepEqual(transitionTelegramUpdateJournalInputBegin({
      ...retryBase, authority: { ...claimedAuthority, version } as never,
    }), { kind: "refused", reason: "unsupported-version" }, `retained version ${String(version)}`);
  }
});

test("Input queued group transition requires distinct running claims and preserves per-source provenance", async () => {
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-input-queue-group" });
  const owner = { instanceId: "receiver", processId: 42, processBirthId: "birth-42", sessionGeneration: 1 };
  const routing = { operatorUserId: 7, publishedAtMs: 95,
    expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "selected" as const,
    chooser: { chatId: 7, messageId: 500 } };
  const original42 = { updateId: 42, update: { update_id: 42, message: { text: "first" } },
    preApprovalExcluded: false, admittedAtMs: 90, routingInput: routing, state: "pending" as const };
  const original43 = { updateId: 43, update: { update_id: 43, message: { text: "second" } },
    preApprovalExcluded: false, admittedAtMs: 91, state: "pending" as const };
  const original44 = { updateId: 44, update: { update_id: 44, message: { text: "independent" } },
    preApprovalExcluded: false, admittedAtMs: 92, state: "pending" as const };
  const authority: TelegramUnifiedInputJournalCandidate = {
    version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
    profile: "work", botIdentity, acceptedThroughUpdateId: 44,
    entries: [structuredClone(original42), structuredClone(original43), structuredClone(original44)],
  };
  const binding = "workspace:receiver";
  const routed42 = { update_id: 42, message: { text: "first", message_thread_id: 9 } };
  const routed43 = { update_id: 43, message: { text: "second", message_thread_id: 9 } };
  const acquired42 = transitionTelegramUpdateJournalInputAcquisition({ authority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original42), owner, recipientBindingKey: binding,
    executionUpdate: routed42, nowMs: 100 });
  const acquired43 = transitionTelegramUpdateJournalInputAcquisition({ authority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original43), owner, recipientBindingKey: binding,
    executionUpdate: routed43, nowMs: 101 });
  assert.equal(acquired42.kind, "acquired");
  assert.equal(acquired43.kind, "acquired");
  if (acquired42.kind !== "acquired" || acquired43.kind !== "acquired") assert.fail("Expected acquisitions");
  assert.notEqual(acquired42.claim.owner.acquisitionId, acquired43.claim.owner.acquisitionId);
  const claimedAuthority: TelegramUnifiedInputJournalCandidate = {
    ...authority, entries: [acquired42.entry, acquired43.entry, structuredClone(original44)],
  };
  const begin42 = transitionTelegramUpdateJournalInputBegin({ authority: claimedAuthority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original42),
    expectedClaim: acquired42.claim, owner, recipientBindingKey: binding, executionUpdate: routed42 });
  const begin43 = transitionTelegramUpdateJournalInputBegin({ authority: claimedAuthority,
    expectedSource: createTelegramUpdateJournalEntryDigest(original43),
    expectedClaim: acquired43.claim, owner, recipientBindingKey: binding, executionUpdate: routed43 });
  assert.equal(begin42.kind, "begun");
  assert.equal(begin43.kind, "begun");
  if (begin42.kind !== "begun" || begin43.kind !== "begun") assert.fail("Expected begin transitions");
  const running42 = begin42.entry;
  const running43 = begin43.entry;
  assert.ok(running42.inputClaim && running43.inputClaim, "Both begun sources must carry running claims");
  const groupAuthority: TelegramUnifiedInputJournalCandidate = {
    ...authority, entries: [running42, running43, structuredClone(original44)],
  };
  type QueueGroupInput = Parameters<typeof transitionTelegramUpdateJournalInputQueueGroup>[0];
  const base: QueueGroupInput = {
    authority: groupAuthority, queueKind: "prompt", receiptId: "receipt-group-42-43",
    sourceUpdateIds: [42, 43],
    sources: [
      { expectedSource: createTelegramUpdateJournalEntryDigest(original42), expectedClaim: running42.inputClaim },
      { expectedSource: createTelegramUpdateJournalEntryDigest(original43), expectedClaim: running43.inputClaim },
    ],
    owner, recipientBindingKey: binding, nowMs: 200,
  };
  const before = structuredClone(groupAuthority);
  const queued = transitionTelegramUpdateJournalInputQueueGroup(base);
  assert.equal(queued.kind, "queued");
  if (queued.kind !== "queued") assert.fail("Expected whole-group queue plan");
  assert.deepEqual(groupAuthority, before);
  assert.equal(queued.entries.length, 2);
  assert.deepEqual({ ...queued.queueOwner, acquisitionId: undefined },
    { ...owner, acquisitionId: undefined, acquiredAtMs: 200 });
  assert.match(queued.queueOwner.acquisitionId, /^[a-f0-9-]{36}$/u);
  assert.equal(queued.queueOwner.handoffId, undefined);
  const queued42 = queued.entries.find(entry => entry.updateId === 42)!;
  const queued43 = queued.entries.find(entry => entry.updateId === 43)!;
  assert.ok(queued42 && queued43);
  for (const [entry, source, projection] of [
    [queued42, running42, routed42], [queued43, running43, routed43],
  ] as const) {
    assert.equal(entry.state, "queued");
    assert.equal(entry.queueKind, "prompt");
    assert.equal(entry.queueReceiptId, "receipt-group-42-43");
    assert.deepEqual(entry.queueOwner, queued.queueOwner);
    assert.equal("inputClaim" in entry, false);
    assert.deepEqual(entry.inputProvenance, { owner: source.inputClaim!.owner,
      recipientBindingKey: binding, executionUpdate: projection });
    assert.deepEqual(entry.update, source.update);
  }
  assert.deepEqual(queued42.routingInput, routing);
  assert.notEqual(queued42.inputProvenance!.owner.acquisitionId,
    queued43.inputProvenance!.owner.acquisitionId);
  const queuedAuthority: TelegramUnifiedInputJournalCandidate = {
    ...groupAuthority, entries: [...queued.entries, structuredClone(original44)],
  };
  const queuedBefore = structuredClone(queuedAuthority);
  const duplicate = transitionTelegramUpdateJournalInputQueueGroup({ ...base, authority: queuedAuthority });
  assert.equal(duplicate.kind, "duplicate");
  if (duplicate.kind !== "duplicate") assert.fail("Expected whole-group duplicate");
  assert.deepEqual(duplicate.entries, queued.entries);
  assert.deepEqual(duplicate.queueOwner, queued.queueOwner);
  assert.deepEqual(queuedAuthority, queuedBefore);
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-input-queue-group-")));
  const path = join(dir, "inbox.work.json");
  try {
    const sourceInput = { directory: dir, path, profile: "work", botIdentity,
      version: TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION,
      limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
    await writeFile(path, JSON.stringify(queuedAuthority));
    const read = () => readTelegramUpdateJournalSource(sourceInput);
    const roundtrip = read();
    assert.equal(roundtrip.kind, "present");
    if (roundtrip.kind !== "present") assert.fail("Expected queued group evidence");
    assert.deepEqual(roundtrip.file.entries.filter(entry => [42, 43].includes(entry.updateId)),
      queued.entries);
    const decodedQueuedAuthority = roundtrip.file;
    const decodedBefore = structuredClone(decodedQueuedAuthority);
    const reloadedDuplicate = transitionTelegramUpdateJournalInputQueueGroup({
      ...base, authority: decodedQueuedAuthority,
    });
    assert.equal(reloadedDuplicate.kind, "duplicate");
    if (reloadedDuplicate.kind !== "duplicate") assert.fail("Expected reloaded whole-group duplicate");
    assert.deepEqual(reloadedDuplicate.entries, queued.entries);
    assert.deepEqual(reloadedDuplicate.queueOwner, queued.queueOwner);
    assert.notEqual(reloadedDuplicate.entries[0]!.inputProvenance!.owner.acquisitionId,
      reloadedDuplicate.entries[1]!.inputProvenance!.owner.acquisitionId);
    assert.deepEqual(decodedQueuedAuthority, decodedBefore);
    const incoherent: Array<[string, (value: TelegramUnifiedInputJournalCandidate) => void]> = [
      ["different binding", value => { value.entries[1]!.inputProvenance!.recipientBindingKey = "workspace:other"; }],
      ["duplicate acquisition", value => {
        value.entries[1]!.inputProvenance!.owner.acquisitionId = value.entries[0]!.inputProvenance!.owner.acquisitionId;
      }],
      ["partial provenance", value => { Reflect.deleteProperty(value.entries[1]!, "inputProvenance"); }],
      ["different process", value => { value.entries[1]!.inputProvenance!.owner.processBirthId = "birth-other"; }],
    ];
    for (const [label, mutate] of incoherent) {
      const bad = structuredClone(queuedAuthority);
      mutate(bad);
      await writeFile(path, JSON.stringify(bad));
      assert.throws(read, TelegramUpdateJournalError, label);
    }
    await writeFile(path, JSON.stringify(queuedAuthority));
    const withEntry = (mutate: (entry: TelegramUpdateJournalEntry, index: number) => void) => {
      const bad = structuredClone(groupAuthority);
      mutate(bad.entries[0]!, 0);
      return bad;
    };
    const validHandoff = { handoffId: `input-handoff-${"a".repeat(32)}`, offeredAtMs: 210,
      recipientOwner: { instanceId: "recipient", processId: 43, processBirthId: "birth-43", sessionGeneration: 2 } };
    const duplicateHandoff = structuredClone(queuedAuthority);
    duplicateHandoff.entries[0]!.queueHandoff = { handoffId: "queue-handoff-1", offeredAtMs: 210,
      recipientOwner: validHandoff.recipientOwner };
    const queueOwnerMismatch = structuredClone(queuedAuthority);
    queueOwnerMismatch.entries[1]!.queueOwner = { ...queueOwnerMismatch.entries[1]!.queueOwner!,
      acquisitionId: "different-queue-acquisition" };
    const alteredImmutableSource = structuredClone(queuedAuthority);
    alteredImmutableSource.entries[0]!.update = { update_id: 42, message: { text: "altered" } };
    const acceptedHandoff = structuredClone(queuedAuthority);
    acceptedHandoff.entries[0]!.queueOwner = {
      ...acceptedHandoff.entries[0]!.queueOwner!, handoffId: "handoff-accepted-1",
    };
    const staleHandoff = { ...base, authority: duplicateHandoff };
    const cases: Array<[string, QueueGroupInput, string]> = [
      ["missing source", { ...base, authority: { ...groupAuthority,
        entries: groupAuthority.entries.filter(entry => entry.updateId !== 43) } }, "missing-source"],
      ["extra receipt member", { ...base, authority: { ...groupAuthority,
        entries: groupAuthority.entries.map(entry => entry.updateId === 44
          ? { ...entry, queueReceiptId: base.receiptId } : entry) } }, "conflict"],
      ["duplicate source id", { ...base, sourceUpdateIds: [42, 42],
        sources: [base.sources[0]!, base.sources[0]!] }, "invalid-input"],
      ["membership mismatch", { ...base,
        sources: [base.sources[0]!, base.sources[0]!] }, "invalid-input"],
      ["unsupported version", { ...base,
        authority: { ...groupAuthority, version: 3 as never } }, "unsupported-version"],
      ["ready claim", { ...base, authority: { ...groupAuthority,
        entries: groupAuthority.entries.map(entry => entry.updateId === 42
          ? { ...entry, inputClaim: { ...entry.inputClaim!, phase: "ready" as const } } : entry) } }, "mixed-phase"],
      ["mixed queued and running", { ...base, authority: { ...groupAuthority,
        entries: [queued42, running43, structuredClone(original44)] } }, "mixed-phase"],
      ["stale digest", { ...base, sources: [{ ...base.sources[0]!,
        expectedSource: { ...base.sources[0]!.expectedSource, sourceSha256: "f".repeat(64) } },
        base.sources[1]!] }, "stale-source"],
      ["stale claim", { ...base, sources: [{ ...base.sources[0]!,
        expectedClaim: { ...base.sources[0]!.expectedClaim,
          owner: { ...base.sources[0]!.expectedClaim.owner, acquisitionId: "other-acquisition" } } },
        base.sources[1]!] }, "stale-claim"],
      ["missing claim", { ...base, authority: withEntry(entry => { Reflect.deleteProperty(entry, "inputClaim"); }) },
        "stale-claim"],
      ["claim handoff", { ...base, authority: withEntry(entry => {
        entry.inputClaim!.owner.handoffId = `input-handoff-${"b".repeat(32)}`;
      }) }, "handoff"],
      ["queued handoff offer", staleHandoff, "handoff"],
      ["accepted handoff", { ...base, authority: acceptedHandoff }, "handoff"],
      ["altered immutable source", { ...base, authority: alteredImmutableSource }, "stale-source"],
      ["excluded source", { ...base, authority: withEntry(entry => { entry.preApprovalExcluded = true; }) }, "excluded"],
      ["waiting chooser", { ...base, authority: withEntry(entry => {
        entry.routingInput = { operatorUserId: 7, publishedAtMs: 95,
          expiresAtMs: 95 + TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "waiting" };
      }) }, "waiting-chooser"],
      ["identity mismatch", { ...base, sources: [base.sources[0]!,
        { ...base.sources[1]!, expectedClaim: { ...base.sources[1]!.expectedClaim,
          owner: { ...base.sources[1]!.expectedClaim.owner, processBirthId: "birth-other" } } }] }, "conflict"],
      ["duplicate acquisition", { ...base, sources: [base.sources[0]!,
        { ...base.sources[1]!, expectedClaim: { ...base.sources[1]!.expectedClaim,
          owner: { ...base.sources[1]!.expectedClaim.owner,
            acquisitionId: base.sources[0]!.expectedClaim.owner.acquisitionId } } }] }, "conflict"],
      ["different binding", { ...base, sources: [base.sources[0]!,
        { ...base.sources[1]!, expectedClaim: { ...base.sources[1]!.expectedClaim,
          recipientBindingKey: "workspace:other" } }] }, "conflict"],
      ["projection id mismatch", { ...base, sources: [{ ...base.sources[0]!,
        expectedClaim: { ...base.sources[0]!.expectedClaim,
          executionUpdate: { update_id: 43, message: { text: "wrong" } } } },
        base.sources[1]!] }, "invalid-input"],
      ["invalid clock", { ...base, nowMs: -1 }, "invalid-input"],
      ["invalid owner", { ...base, owner: { ...owner, processId: 0 } }, "invalid-input"],
      ["duplicate queue owner mismatch", { ...base, authority: queueOwnerMismatch }, "conflict"],
    ];
    for (const [label, candidate, reason] of cases) {
      const captured = structuredClone(candidate.authority);
      assert.deepEqual(transitionTelegramUpdateJournalInputQueueGroup(candidate),
        { kind: "refused", reason }, label);
      assert.deepEqual(candidate.authority, captured, label);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Strict family inspection preserves evidence and rejects uncertain families without writes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-strict-journal-")));
  const path = join(dir, "journal.json");
  const segmentDir = `${path}.segments`;
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-strict" });
  const limits = { maxFiles: 20, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const input = { directory: dir, path, profile: "default", botIdentity, limits };
  const snapshot = { version: 1, revision: 1, profile: "default", botIdentity, acceptedThroughUpdateId: 1, entries: [] };
  const segment = { version: 1, revision: 2, previousRevision: 1, profile: "default", botIdentity,
    acceptedThroughUpdateId: 2, upsertedEntries: [], removedUpdateIds: [] };
  const segmentPath = join(segmentDir, "0000000000000002.json");
  const tree = async (): Promise<unknown> => {
    const walk = async (directory: string): Promise<unknown[]> => Promise.all((await readdir(directory, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
        const target = join(directory, entry.name);
        return entry.isSymbolicLink() ? [entry.name, await readlink(target)] :
          [entry.name, entry.isDirectory() ? await walk(target) : (await readFile(target)).toString("hex"), (await stat(target)).mode];
      }));
    return walk(dir);
  };
  const reject = async (override = {}) => {
    const before = await tree();
    assert.throws(() => inspectTelegramUpdateJournalFamily({ ...input, ...override }), TelegramUpdateJournalError);
    assert.deepEqual(await tree(), before);
  };
  try {
    assert.deepEqual(inspectTelegramUpdateJournalFamily(input), { kind: "absent" });
    await writeFile(path, JSON.stringify(snapshot));
    await mkdir(segmentDir);
    await writeFile(segmentPath, JSON.stringify(segment));
    const before = await tree();
    const result = inspectTelegramUpdateJournalFamily(input);
    assert.equal(result.kind, "present");
    if (result.kind === "present") {
      assert.deepEqual(result.file, { ...snapshot, revision: 2, acceptedThroughUpdateId: 2 });
      assert.equal(result.accounting.files, 2);
    }
    assert.deepEqual(await tree(), before);
    await reject({ profile: "foreign" });
    await reject({ botIdentity: { ...botIdentity, tokenSha256: "a".repeat(64) } });
    await reject({ path: join(dir, "..", "escaped.json") });
    await reject({ limits: { ...limits, maxFiles: 1 } });
    await reject({ limits: { ...limits, maxBytes: Buffer.byteLength(JSON.stringify(snapshot)) } });
    await reject({ limits: { ...limits, maxWork: 0 } });
    for (const change of [
      { version: 99 }, { version: 2 }, { previousRevision: 0 }, { revision: 3 },
      { operatorDispositions: Array(2).fill({ failureId: "f", updateId: 1, action: "discard", committedAtMs: 1,
        attemptCount: 1, failureClass: "synthetic", terminalAtMs: 1, terminalReason: "synthetic" }) },
    ]) {
      await writeFile(segmentPath, JSON.stringify({ ...segment, ...change }));
      await reject();
    }
    await writeFile(path, JSON.stringify({ ...snapshot, revision: 2 }));
    for (const version of [99, 2]) {
      await writeFile(segmentPath, JSON.stringify({ ...segment, version }));
      await reject();
    }
    await writeFile(path, JSON.stringify(snapshot));
    await rm(segmentPath);
    const gapPath = join(segmentDir, "0000000000000003.json");
    await writeFile(gapPath, JSON.stringify({ ...segment, revision: 3, previousRevision: 2 }));
    await reject();
    await rm(gapPath);
    await writeFile(segmentPath, JSON.stringify({ ...segment, botIdentity: { ...botIdentity, botId: 1 } }));
    await writeFile(join(segmentDir, "0000000000000001.json"), JSON.stringify({ ...segment, revision: 1, previousRevision: 0, botIdentity: { ...botIdentity, botId: 2 } }));
    await reject();
    await rm(join(segmentDir, "0000000000000001.json"));
    await writeFile(segmentPath, JSON.stringify(segment));
    await rm(path);
    await reject();
    await mkdir(path);
    assert.throws(() => inspectTelegramUpdateJournalFamily(input));
    await rm(path, { recursive: true });
    await symlink(segmentPath, path);
    await reject();
    await rm(path);
    await symlink(segmentDir, join(dir, "linked-directory"));
    await reject({ path: join(dir, "linked-directory", "journal.json") });
    await reject({ directory: join(dir, "linked-directory"), path: join(dir, "linked-directory", "journal.json") });
    await rm(join(dir, "linked-directory"));
    const utf8Parts = JSON.stringify({ ...snapshot, entries: [{ updateId: 1, admittedAtMs: 1,
      state: "pending", update: { update_id: 1, text: "UTF8_MARKER" } }] }).split("UTF8_MARKER");
    await writeFile(path, Buffer.concat([Buffer.from(utf8Parts[0]!), Buffer.from([0xff]), Buffer.from(utf8Parts[1]!)]));
    await reject();
    await writeFile(path, JSON.stringify(snapshot));
    await rm(segmentPath);
    await symlink(path, segmentPath);
    await reject();
    await rm(segmentPath);
    await writeFile(segmentPath, JSON.stringify(segment));
    // Deterministically inject a change at the actual opened-handle read boundary.
    const original = fs.readSync;
    let changed = false;
    fs.readSync = ((...args: Parameters<typeof readSync>) => {
      const count = Reflect.apply(original, fs, args) as number;
      if (!changed) { changed = true; writeFileSync(path, JSON.stringify({ ...snapshot, revision: 9 })); }
      return count;
    }) as typeof readSync;
    syncBuiltinESMExports();
    try { assert.throws(() => inspectTelegramUpdateJournalFamily(input), TelegramUpdateJournalError); }
    finally { fs.readSync = original; syncBuiltinESMExports(); }
    assert.equal(changed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Strict readers work without no-follow, non-blocking or POSIX-uid support, as on Windows", () => {
  // Emulates Windows in a child: the shared read flags lose both bits and process.getuid disappears. Identity binding
  // must then carry the guarantee: a valid journal reads, and a link standing in for it is still refused.
  const locks = import.meta.resolve("../lib/locks.ts");
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { registerHooks } from 'node:module';
    import assert from 'node:assert/strict';
    import { constants, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (url !== ${JSON.stringify(locks)}) return loaded;
      return { ...loaded, source: String(loaded.source).replace(/constants\\.O_(?:NOFOLLOW|NONBLOCK) \\?\\? 0/g, '0') };
    } });
    process.getuid = undefined;
    const { TELEGRAM_STRICT_READ_FLAGS, readTelegramPrivateFile } = await import(${JSON.stringify(locks)});
    assert.equal(TELEGRAM_STRICT_READ_FLAGS, constants.O_RDONLY, 'the emulation removed both open flags');
    const { createTelegramUpdateJournalBotIdentity, readTelegramUpdateJournalSource,
      createTelegramUpdateJournalRuntimeBindingResolver, createTelegramJournalSourceSerialization } =
      await import(${JSON.stringify(new URL("../lib/journal.ts", import.meta.url).href)});
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-telegram-windows-emulation-')));
    try {
      const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: 'synthetic-windows' });
      const path = join(dir, 'journal.json'), other = join(dir, 'other.json');
      const raw = JSON.stringify({ version: 1, profile: 'default', botIdentity, acceptedThroughUpdateId: 1,
        entries: [{ updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: 'pending' }] });
      writeFileSync(path, raw, { mode: 0o644 });
      const input = { directory: dir, path, profile: 'default', botIdentity, version: 1,
        limits: { maxFiles: 10, maxBytes: 100000, maxEntries: 10, maxWork: 100 } };
      assert.equal(readTelegramUpdateJournalSource(input).kind, 'present');
      assert.equal(readTelegramPrivateFile(path, 100000), raw, 'without a uid, mode bits do not decide privacy');
      const binding = createTelegramUpdateJournalRuntimeBindingResolver({
        getProfileName: () => undefined, getBotToken: () => 'synthetic-windows', getBotId: () => undefined,
        getJournalPath: () => join(dir, 'queue.json'),
        withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, 'journals.mutex.sqlite')),
      })();
      binding.journal.appendBatch([{ update_id: 1 }]);
      const receipt = { queueKind: 'prompt', receiptId: 'original', sourceUpdateIds: [1], journalBindingKey: binding.recoveryKey };
      const owner = { instanceId: 'local', processId: process.pid, processBirthId: 'fixture', sessionGeneration: 1 };
      const { queueOwner } = binding.journal.markQueued({ ...receipt, owner });
      assert.equal(binding.journal.isQueueReceiptCurrent(receipt, queueOwner), true);
      writeFileSync(other, raw);
      rmSync(path);
      symlinkSync(other, path);
      assert.throws(() => readTelegramUpdateJournalSource(input), /linked or unexpected file type/);
      assert.throws(() => readTelegramPrivateFile(path, 100000), { name: 'TelegramPrivateFileError' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  `], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
});

test("Live source reader preserves selected schema, exact identity, scope and rejection bytes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-live-source-")));
  const path = join(dir, "journal.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-live" });
  const input = { directory: dir, path, profile: "default", botIdentity,
    limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 }, version: 1 as 1 | 2 };
  const inspect = () => readTelegramUpdateJournalSource(input);
  const reject = (override = {}) => {
    const before = fs.readFileSync(path);
    assert.throws(() => readTelegramUpdateJournalSource({ ...input, ...override }), TelegramUpdateJournalError);
    assert.deepEqual(fs.readFileSync(path), before);
  };
  try {
    assert.deepEqual(inspect(), { kind: "absent" });
    for (const version of [1, 2] as const) {
      input.version = version;
      const raw = { version, profile: "default", botIdentity, acceptedThroughUpdateId: 1,
        entries: [{ updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: "pending",
          ...(version === 2 ? { preApprovalExcluded: false } : {}) }] };
      await writeFile(path, JSON.stringify(raw));
      assert.deepEqual(inspect(), inspectTelegramUpdateJournalFamily(input));
      reject({ version: version === 1 ? 2 : 1 });
      reject({ version: undefined });
      reject({ botIdentity: { ...botIdentity, botId: 7 } });
      for (const limits of [{ ...input.limits, maxBytes: 1 }, { ...input.limits, maxEntries: 0 },
        { ...input.limits, maxWork: 0 }, { ...input.limits, maxFiles: 0 }]) reject({ limits });
      await writeFile(path, JSON.stringify({ ...raw, botIdentity: { ...botIdentity, botId: 7 } }));
      reject();
      const known = { ...botIdentity, botId: 7 };
      assert.equal(readTelegramUpdateJournalSource({ ...input, botIdentity: known }).kind, "present");
      reject({ botIdentity: { ...known, tokenSha256: "a".repeat(64) } });
      reject({ botIdentity: { ...known, botId: 8 } });
      for (const malformed of ["{", Buffer.from([0xff]), JSON.stringify({ ...raw, entries: [null] })]) {
        await writeFile(path, malformed);
        reject();
      }
    }
    await rm(path);
    await mkdir(`${path}.segments`);
    assert.throws(inspect, TelegramUpdateJournalError);
    assert.throws(() => readTelegramUpdateJournalSource({ ...input, directory: join(dir, "missing"),
      path: join(dir, "missing", "journal.json") }), TelegramUpdateJournalError);
    assert.throws(() => readTelegramUpdateJournalSource({ ...input, path: join(dir, "missing", "journal.json") }), TelegramUpdateJournalError);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Live ancestor endpoints tolerate sibling churn while full inspection and source mutations refuse", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-live-endpoints-")));
  const root = join(dir, "root");
  const parent = join(root, "nested");
  const path = join(parent, "journal.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-endpoints" });
  const input = { directory: root, path, profile: "default", botIdentity, version: 1 as 1 | 2,
    limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
  const snapshot = JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] });
  const segmentDir = `${path}.segments`;
  const segmentPath = join(segmentDir, "0000000000000002.json");
  const segment = JSON.stringify({ version: 1, revision: 2, previousRevision: 1, profile: "default", botIdentity,
    upsertedEntries: [], removedUpdateIds: [] });
  const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
  const probe = (mutate: () => void, live: boolean | "store", accepted: boolean, readNumber = 1) => {
    const original = fs.readSync;
    let changed = false;
    let reads = 0;
    let serializedReads = 0;
    fs.readSync = ((...args: Parameters<typeof readSync>) => {
      const count = Reflect.apply(original, fs, args) as number;
      if (++reads === readNumber) { changed = true; mutate(); }
      return count;
    }) as typeof readSync;
    syncBuiltinESMExports();
    try {
      const read = () => {
        if (live !== "store") return live ? readTelegramUpdateJournalSource(input) : inspectTelegramUpdateJournalFamily(input);
        const result = createTelegramUpdateJournalStore({ path, botIdentity,
          sourceAccess: { directory: root, limits: input.limits },
          withSourceSerialization(operation) { serializedReads += 1; return journalSerialization(operation); } }).read();
        return { kind: result.exists ? "present" : "absent" };
      };
      if (live === "store" && !accepted) {
        // The unserialized store read refuses the unstable family, then retries once under
        // serialization, which must agree with a fresh strict inspection of the settled family.
        let outcome: string;
        try { outcome = read().kind; } catch (error) { assert.ok(error instanceof TelegramUpdateJournalError); outcome = "refused"; }
        assert.equal(changed, true);
        let fresh: string;
        try { fresh = readTelegramUpdateJournalSource(input).kind; } catch { fresh = "refused"; }
        assert.equal(outcome, fresh);
        assert.equal(serializedReads, 1);
        return;
      }
      if (accepted) assert.equal(read().kind, "present");
      else assert.throws(read, TelegramUpdateJournalError);
      assert.equal(changed, true);
      if (live === "store") assert.equal(serializedReads, 0, "A stable family read takes no transaction");
    } finally { fs.readSync = original; syncBuiltinESMExports(); }
  };
  try {
    await mkdir(parent, { recursive: true });
    const reset = () => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(path, snapshot);
      fs.mkdirSync(segmentDir);
      fs.writeFileSync(segmentPath, segment);
    };
    for (const target of [root, parent]) {
      for (const live of [false, true, "store"] as const) {
        reset();
        probe(() => {
          const sibling = join(target, "sibling");
          fs.mkdirSync(sibling);
          fs.renameSync(sibling, `${sibling}-renamed`);
          fs.rmdirSync(`${sibling}-renamed`);
          // Ensure an observable full-inspector timestamp witness on coarse filesystems.
          fs.utimesSync(target, 1, 1);
        }, live, live !== false);
      }
      for (const change of ["mode", "replacement", "type", "alias"] as const) {
        reset();
        probe(() => {
          if (change === "mode") fs.chmodSync(target, 0o500);
          else {
            const moved = join(dir, "moved");
            fs.renameSync(target, moved);
            if (change === "replacement") fs.mkdirSync(target);
            if (change === "type") fs.writeFileSync(target, "not a directory");
            if (change === "alias") fs.symlinkSync(moved, target);
          }
        }, true, false);
        if (change === "mode") fs.chmodSync(target, 0o700);
        fs.rmSync(join(dir, "moved"), { recursive: true, force: true });
      }
    }
    for (const mutate of [
      () => fs.writeFileSync(path, `${snapshot} `),
      () => fs.writeFileSync(join(segmentDir, "0000000000000003.json"), segment),
      () => fs.utimesSync(segmentDir, 1, 1),
    ]) {
      for (const live of [true, "store"] as const) { reset(); probe(mutate, live, false); }
    }
    reset();
    probe(() => fs.writeFileSync(segmentPath, `${segment} `), true, false, 3);
    reset();
    probe(() => { input.version = 2; input.profile = "foreign"; input.botIdentity.tokenSha256 = "a".repeat(64);
      input.limits.maxBytes = 1; }, true, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Strict inspection bounds raw, reconstructed and repeated work and preserves v1/v2 codecs", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-strict-budget-")));
  const path = join(dir, "journal.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-budget" });
  const limits = { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 };
  const input = { directory: dir, path, profile: "default", botIdentity, limits };
  const entry = { updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: "pending" };
  try {
    await mkdir(`${path}.segments`);
    for (const version of [1, 2] as const) {
      const entries = [{ ...entry, ...(version === 2 ? { preApprovalExcluded: false } : {}) }];
      const snapshot = { version, revision: 1, profile: "default", botIdentity, acceptedThroughUpdateId: 1, entries };
      const segment = { version, revision: 2, previousRevision: 1, profile: "default", botIdentity,
        acceptedThroughUpdateId: 2, upsertedEntries: [{ ...entries[0], updateId: 2, update: { update_id: 2 } }], removedUpdateIds: [] };
      await writeFile(path, JSON.stringify(snapshot));
      const target = join(`${path}.segments`, "0000000000000002.json");
      await writeFile(target, JSON.stringify(segment));
      const result = inspectTelegramUpdateJournalFamily(input);
      assert.equal(result.kind, "present");
      assert.deepEqual(readTelegramUpdateJournalSource({ ...input, version }), result);
      if (result.kind === "present") {
        assert.deepEqual(result.file.entries, [...entries, ...segment.upsertedEntries]);
        assert.deepEqual(result.file.botIdentity, botIdentity);
        assert.equal(result.accounting.work, 4);
      }
      for (const bounded of [{ ...limits, maxEntries: 1 }, { ...limits, maxWork: 3 }]) {
        assert.throws(() => inspectTelegramUpdateJournalFamily({ ...input, limits: bounded }), e => isJournalError(e, "capacity"));
        assert.throws(() => readTelegramUpdateJournalSource({ ...input, version, limits: bounded }), e => isJournalError(e, "capacity"));
      }
      for (const key of ["upsertedEntries", "removedUpdateIds", "operatorDispositions"]) {
        await writeFile(target, JSON.stringify({ ...segment, [key]: Array(11).fill(null) }));
        assert.throws(() => inspectTelegramUpdateJournalFamily(input), e => isJournalError(e, "capacity"));
      }
      await writeFile(target, JSON.stringify({ ...segment, upsertedEntries: [], removedUpdateIds: [] }));
      await writeFile(path, JSON.stringify({ ...snapshot, entries: Array(11).fill(entries[0]) }));
      assert.throws(() => inspectTelegramUpdateJournalFamily(input), e => isJournalError(e, "capacity"));
      await writeFile(path, JSON.stringify(snapshot));
      if (version === 2) {
        await writeFile(target, JSON.stringify({ ...segment, upsertedEntries: [{ ...entries[0], preApprovalExcluded: true }] }));
        assert.throws(() => inspectTelegramUpdateJournalFamily(input), e => isJournalError(e, "pairing-evidence"));
        await writeFile(path, JSON.stringify({ ...snapshot, entries: [] }));
        await writeFile(target, JSON.stringify({ ...segment, upsertedEntries: entries }));
        assert.throws(() => inspectTelegramUpdateJournalFamily(input), e => isJournalError(e, "pairing-evidence"));
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Recipient discovery covers flat and session journals together and retains incomplete-census refusal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-recipient-discovery-"));
  try {
    const legacy = join(dir, "follower-inbox-aaaaaaaaaaaaaaaa.json");
    const folder = join(dir, "sessions", "session");
    const sessionPath = join(folder, "journal.aaaaaaaaaaaaaaaa.json");
    await writeFile(legacy, "unchanged legacy");
    await mkdir(folder, { recursive: true });
    await mkdir(`${sessionPath}.segments`);
    assert.deepEqual(discoverTelegramRecipientJournalPaths({ directory: dir }), {
      paths: [legacy, sessionPath].sort(), complete: true,
    });
    assert.deepEqual(discoverTelegramRecipientJournalPaths({ directory: dir, profileName: "work" }), {
      paths: [], complete: true,
    });
    await writeFile(join(folder, "journal.malformed.json"), "unclassified authority");
    assert.equal(discoverTelegramRecipientJournalPaths({ directory: dir }).complete, false,
      "Successful legacy discovery cannot mask incomplete session evidence");
    assert.equal(await readFile(legacy, "utf8"), "unchanged legacy");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Session journal discovery includes snapshot, segment-only and retained-only families without merging sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-discovery-"));
  try {
    assert.deepEqual(discoverTelegramSessionJournalPaths({ directory: dir }), { paths: [], complete: true });
    const first = join(dir, "sessions", "first");
    const second = join(dir, "sessions", "%41");
    await mkdir(first, { recursive: true });
    await mkdir(second);
    const shared = "journal.aaaaaaaaaaaaaaaa.json";
    const segmentOnly = "journal.bbbbbbbbbbbbbbbb.json";
    const retainedOnly = "journal.cccccccccccccccc.work.json";
    await writeFile(join(first, shared), "untouched, not decoded");
    await mkdir(join(first, `${shared}.segments`));
    await mkdir(join(first, `${segmentOnly}.segments`));
    await writeFile(join(second, shared), "also untouched");
    await mkdir(join(second, `${retainedOnly}.retained`));
    assert.deepEqual(discoverTelegramSessionJournalPaths({ directory: dir }), {
      paths: [join(first, shared), join(first, segmentOnly), join(second, shared)].sort(), complete: true,
    });
    assert.deepEqual(discoverTelegramSessionJournalPaths({ directory: dir, profileName: "work" }), {
      paths: [join(second, retainedOnly)], complete: true,
    });
    assert.equal(discoverTelegramSessionJournalPaths({ directory: dir, maxDirectoryEntries: 7 }).complete, true);
    assert.equal(discoverTelegramSessionJournalPaths({ directory: dir, maxDirectoryEntries: 6 }).complete, false);
    assert.equal(discoverTelegramSessionJournalPaths({ directory: dir, maxDirectoryEntries: 0 }).complete, false);
    assert.equal(await readFile(join(first, shared), "utf8"), "untouched, not decoded");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const scenario of ["root-file", "session-alias", "session-file", "unknown-family", "snapshot-directory", "segments-file", "root-link", "session-link", "snapshot-link"] as const) {
  test(`Session journal discovery refuses ${scenario} without altering evidence`, { skip: scenario.endsWith("link") && process.platform === "win32" }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-telegram-session-discovery-refusal-"));
    try {
      const root = join(dir, "sessions");
      const session = join(root, "safe");
      const family = join(session, "journal.aaaaaaaaaaaaaaaa.json");
      const outside = join(dir, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "original"), "unchanged");
      if (scenario === "root-file") await writeFile(root, "unchanged");
      else if (scenario === "root-link") await symlink(outside, root);
      else {
        await mkdir(root);
        if (scenario === "session-alias") await mkdir(join(root, "%61"));
        else if (scenario === "session-file") await writeFile(session, "unchanged");
        else if (scenario === "session-link") await symlink(outside, session);
        else {
          await mkdir(session);
          if (scenario === "unknown-family") await writeFile(join(session, "journal.bad.json"), "unchanged");
          else if (scenario === "snapshot-directory") await mkdir(family);
          else if (scenario === "segments-file") await writeFile(`${family}.segments`, "unchanged");
          else await symlink(join(outside, "original"), family);
        }
      }
      assert.equal(discoverTelegramSessionJournalPaths({ directory: dir }).complete, false);
      assert.equal(await readFile(join(outside, "original"), "utf8"), "unchanged");
      assert.equal(await stat(outside).then(value => value.isDirectory()), true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("Strict family inspection preserves legacy failures, queue owners and handoffs", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-strict-metadata-")));
  const path = join(dir, "journal.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-metadata" });
  const owner = { instanceId: "owner", processId: 123, processBirthId: "synthetic-birth", sessionGeneration: 7 };
  const queued = { updateId: 1, update: { update_id: 1 }, admittedAtMs: 1, state: "queued",
    queueKind: "prompt", queueReceiptId: "receipt", queueOwner: { ...owner, acquisitionId: "acquisition", acquiredAtMs: 2 },
    queueHandoff: { handoffId: "handoff", offeredAtMs: 3, recipientOwner: { ...owner, instanceId: "recipient" } } };
  const failed = { updateId: 2, update: { update_id: 2 }, admittedAtMs: 1, state: "failed",
    failure: { attemptCount: 2, failedAtMs: 10, failureClass: "legacy-terminal", summary: "Synthetic failure" },
    terminalAtMs: 10, terminalReason: "terminal:legacy-terminal" };
  try {
    for (const version of [1, 2] as const) {
      const entries = [queued, failed].map(entry => ({ ...entry, ...(version === 2 ? { preApprovalExcluded: false } : {}) }));
      const raw = { version, profile: "default", botIdentity, entries, ...(version === 2 ? { acceptedThroughUpdateId: 2 } : {}) };
      const text = JSON.stringify(raw);
      await writeFile(path, text);
      const input = { directory: dir, path, profile: "default", botIdentity,
        limits: { maxFiles: 1, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } };
      const first = inspectTelegramUpdateJournalFamily(input);
      const second = inspectTelegramUpdateJournalFamily(input);
      assert.deepEqual(readTelegramUpdateJournalSource({ ...input, version }), first);
      assert.deepEqual(second, first);
      assert.equal(first.kind, "present");
      if (first.kind === "present") {
        assert.deepEqual(first.file.entries[0], entries[0]);
        assert.deepEqual(first.file.entries[1], { ...entries[1], terminalFailureId: first.file.entries[1]!.terminalFailureId });
        assert.match(first.file.entries[1]!.terminalFailureId!, /^failure-[a-f0-9]{32}$/u);
        assert.equal(first.file.revision, undefined);
        assert.equal(first.file.acceptedThroughUpdateId, version === 2 ? 2 : undefined);
      }

      assert.equal(await readFile(path, "utf8"), text);
      assert.deepEqual(await readdir(dir), ["journal.json"]);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const stagedJournalName = ".pt-journal-a293be73-afac-4ca2-95ac-e38dbc7033a4.tmp";

test("Session namespace shares budgets, covers segment tails and leaves foreign contents unread", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-session-census-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0");
  const oldPath = resolveTelegramSessionJournalPath("session-old", "manual:recipient", agentDir, "work");
  const newPath = resolveTelegramSessionJournalPath("A", "manual:recipient", agentDir, "work");
  const legacy = join(directory, "follower-inbox-aaaaaaaaaaaaaaaa.work.json");
  const foreign = resolveTelegramSessionJournalPath("A", "manual:foreign", agentDir, "foreign");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-session-census" });
  const limits = { maxDirectoryEntries: 32, maxFiles: 16, maxBytes: 100_000, maxEntries: 10, maxWork: 1000 };
  const input = { directory, profile: "work", botIdentity, limits };
  const inspect = () => inspectTelegramSessionJournalNamespace(input);
  const entry = (updateId: number) => ({ updateId, update: { update_id: updateId }, admittedAtMs: 1, state: "pending" });
  const file = (entries: unknown[]) => JSON.stringify({ version: 1, revision: 1, profile: "work", botIdentity, entries });
  try {
    await mkdir(dirname(oldPath), { recursive: true });
    await mkdir(dirname(newPath), { recursive: true });
    await writeFile(legacy, file([]));
    await writeFile(oldPath, file([entry(1)]));
    await writeFile(newPath, file([]));
    await mkdir(`${oldPath}.segments`);
    await writeFile(join(`${oldPath}.segments`, "0000000000000002.json"), JSON.stringify({ version: 1, revision: 2,
      previousRevision: 1, profile: "work", botIdentity, upsertedEntries: [entry(2)], removedUpdateIds: [] }));
    await writeFile(join(dirname(oldPath), stagedJournalName), "uncommitted and never opened", { mode: 0o600 });
    await writeFile(foreign, "foreign snapshot is never decoded");
    await mkdir(`${foreign}.segments`);
    await writeFile(join(`${foreign}.segments`, "0000000000000001.json"), "foreign segment is never decoded");
    const paths = [legacy, oldPath, newPath, foreign];
    const before = await Promise.all(paths.map(path => readFile(path, "utf8")));
    const originalOpen = fs.openSync;
    const opened: string[] = [];
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      opened.push(String(args[0]));
      return Reflect.apply(originalOpen, fs, args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let result: ReturnType<typeof inspect>;
    try { result = inspect(); } finally { fs.openSync = originalOpen; syncBuiltinESMExports(); }
    assert.deepEqual(result.sources.map(source => source.role), ["polling", "follower", "session", "session"]);
    assert.deepEqual(result.sources.map(source => source.path), [join(directory, "inbox.work.json"), legacy, ...[oldPath, newPath].sort()]);
    assert.equal(result.sources[0]?.evidence.kind, "absent");
    const oldEvidence = result.sources.find(source => source.path === oldPath)!.evidence;
    assert.equal(oldEvidence.kind, "present");
    if (oldEvidence.kind === "present") assert.deepEqual(oldEvidence.file.entries.map(value => value.updateId), [1, 2]);
    assert.deepEqual(opened.sort(), [legacy, oldPath, newPath, join(`${oldPath}.segments`, "0000000000000002.json")].sort());
    assert.equal(result.accounting.directoryEntries, 12, "Both profiles and staging count against the common tree bound");
    assert.equal(result.accounting.files, 4);
    const exact = { ...limits, maxDirectoryEntries: result.accounting.directoryEntries, maxFiles: result.accounting.files,
      maxBytes: result.accounting.bytes, maxWork: result.accounting.work, maxEntries: 2 };
    assert.deepEqual(inspectTelegramSessionJournalNamespace({ ...input, limits: exact }), result);
    for (const key of ["maxDirectoryEntries", "maxFiles", "maxBytes", "maxWork", "maxEntries"] as const) {
      assert.throws(() => inspectTelegramSessionJournalNamespace({ ...input, limits: { ...exact, [key]: exact[key] - 1 } }),
        error => isJournalError(error, "capacity"), `Shared ${key} exhaustion`);
    }
    assert.deepEqual(await Promise.all(paths.map(path => readFile(path, "utf8"))), before);
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Temporary cleanup namespace requires present exact references and complete-empty shared evidence", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-temporary-census-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0"), profile = "work";
  const pollingPath = resolveTelegramSessionPollingJournalPath("leader", agentDir, profile);
  const historical = resolveTelegramSessionJournalPath("predecessor", "manual:recipient", agentDir, profile);
  const current = resolveTelegramSessionJournalPath("current", "manual:recipient", agentDir, profile);
  const legacy = join(directory, "follower-inbox-aaaaaaaaaaaaaaaa.work.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-temporary-census", botId: 7 });
  const key = (path: string) => createTelegramUpdateJournalBindingKey({ path, profileName: profile, botIdentity });
  const paths = [pollingPath, historical, current, legacy];
  const references = createTelegramUpdateJournalReferenceRegistry();
  const journalSerialization = createTelegramJournalSourceSerialization(() => join(agentDir, "journals.mutex.sqlite"));
  const input = { directory, profile, pollingPath, botIdentity,
    requiredJournalBindingKeys: paths.map(key),
    limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 },
    withSourceReference<T>(path: string, operation: () => T): T {
      return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key(path) }, operation);
    } };
  const inspect = (overrides: Partial<typeof input> = {}) => journalSerialization(() =>
    isTelegramThreadCleanupJournalNamespaceClear({ ...input, ...overrides }));
  const empty = JSON.stringify({ version: 1, revision: 1, profile, botIdentity, entries: [] });
  try {
    for (const path of paths) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, empty); }
    const before = await readJournalFixtureTree(directory);
    const originalOpen = fs.openSync;
    const opened = new Set<string>();
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const path = String(args[0]);
      if (paths.includes(path)) {
        assert.deepEqual(references.list(), [{ referenceClass: "operator-disposition", recoveryKey: key(path) }],
          "Every physical journal read holds its exact participating source reference");
        opened.add(path);
      }
      return Reflect.apply(originalOpen, fs, args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try { assert.equal(inspect(), true); }
    finally { fs.openSync = originalOpen; syncBuiltinESMExports(); }
    assert.deepEqual([...opened].sort(), paths.slice().sort());
    assert.deepEqual(references.list(), []);
    assert.equal(inspect({ requiredJournalBindingKeys: [...input.requiredJournalBindingKeys, key(current)] }), true,
      "The journal owner collapses duplicate addresses; composition needs no parallel deduplication");
    assert.deepEqual(await readJournalFixtureTree(directory), before, "Protection inspection publishes or repairs nothing");
    await rm(historical);
    assert.equal(inspect(), false, "A missing predecessor is not complete-empty evidence even when the active journal is empty");
    await writeFile(historical, empty);
    for (const update of [{ update_id: 300 }, { update_id: 300, message: { message_thread_id: 999, chat: { id: 7, type: "private" } } }]) {
      await writeFile(legacy, JSON.stringify({ version: 1, revision: 1, profile, botIdentity,
        entries: [{ updateId: 300, admittedAtMs: 1, state: "pending", update }] }));
      assert.equal(inspect(), false, "Unknown and different-target shared sources gain no cleanup exemption");
    }
    await writeFile(legacy, empty);
    assert.throws(() => inspect({ requiredJournalBindingKeys: [createTelegramUpdateJournalBindingKey({
      path: current, profileName: "foreign", botIdentity,
    })] }));
    assert.throws(() => inspect({ requiredJournalBindingKeys: [] }));
    assert.throws(() => inspect({ limits: { ...input.limits, maxFiles: 1 } }), error => isJournalError(error, "capacity"));
    await writeFile(historical, "malformed snapshot");
    assert.throws(inspect, error => isJournalError(error, "io"));
    assert.equal(await readFile(historical, "utf8"), "malformed snapshot");
    await writeFile(historical, empty);
    const unknown = join(dirname(historical), "journal.unknown.json");
    await writeFile(unknown, "unclassified evidence");
    assert.throws(inspect, error => isJournalError(error, "invalid"));
    assert.equal(await readFile(unknown, "utf8"), "unclassified evidence");
    await rm(unknown);
    assert.equal(inspect(), true);
    assert.deepEqual(references.list(), [], "Refusal and success both release observation references");
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Canonical follower session journal queue custody vetoes temporary cleanup until exact handoff", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-follower-cleanup-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0"), profile = "work";
  const pollingPath = resolveTelegramSessionPollingJournalPath("leader", agentDir, profile);
  const followerPath = resolveTelegramSessionJournalPath("follower", "manual:recipient", agentDir, profile);
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-follower-cleanup", botId: 7 });
  const key = (path: string) => createTelegramUpdateJournalBindingKey({ path, profileName: profile, botIdentity });
  const limits = { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 };
  const references = createTelegramUpdateJournalReferenceRegistry();
  const journalSerialization = createTelegramJournalSourceSerialization(() => join(agentDir, "journals.mutex.sqlite"));
  try {
    const polling = createTelegramUpdateJournalStore({ path: pollingPath, profileName: profile, botIdentity });
    polling.appendBatch([{ update_id: 123, message: { message_id: 12, chat: { id: 7, type: "private" },
      from: { id: 7, is_bot: false }, text: "forwarded source" } }], 123);
    polling.removeCompleted([123]);
    const follower = createTelegramUpdateJournalStore({ path: followerPath, profileName: profile, botIdentity });
    follower.appendBatch([{ update_id: 900, message: { message_id: 1000, message_thread_id: 10,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "copied destination" } }], 900);
    const namespace = inspectTelegramSessionJournalNamespace({ directory, profile, pollingPath, botIdentity, limits });
    assert.deepEqual(namespace.sources.map(source => [source.role, source.path]),
      [["polling", pollingPath], ["session", followerPath]]);
    const clear = () => journalSerialization(() => isTelegramThreadCleanupJournalNamespaceClear({
      directory, profile, pollingPath, botIdentity, limits,
      requiredJournalBindingKeys: [key(pollingPath), key(followerPath)],
      cleanup: { target: { chatId: 7, threadId: 55 },
        ownInputs: [{ journalBindingKey: key(pollingPath), updateIds: [123] }],
        forwardedTab: { journalBindingKey: key(pollingPath), updateId: 123, createdAtMs: 1_000 } },
      withSourceReference<T>(path: string, operation: () => T): T {
        return references.withReference({ referenceClass: "operator-disposition", recoveryKey: key(path) }, operation);
      },
    }));
    assert.equal(clear(), true, "An unrelated pending plain copy on another target does not protect the temporary tab");
    const queued = follower.markQueued({ queueKind: "prompt", receiptId: "recipient-copy", sourceUpdateIds: [900],
      owner: { instanceId: "follower", processId: process.pid, processBirthId: `${process.pid}:follower-cleanup`, sessionGeneration: 1 } });
    const queueOwner = queued.queueOwner;
    assert.ok(queueOwner, "Canonical queue receipt returns its exact owner identity");
    assert.equal(clear(), false, "Queued recipient custody protects cleanup even when its message names another target");
    assert.throws(() => follower.completeQueued([{ queueKind: "prompt", receiptId: "recipient-copy", sourceUpdateIds: [900],
      queueOwner: { ...queueOwner, acquisitionId: "foreign-acquisition" } }]), error => isJournalError(error, "conflict"));
    assert.equal(clear(), false, "A stale or foreign completion cannot release recipient custody");
    assert.deepEqual(follower.completeQueued([{ queueKind: "prompt", receiptId: "recipient-copy", sourceUpdateIds: [900],
      queueOwner }]).removedUpdateIds, [900]);
    assert.equal(clear(), true, "Exact receipt handoff clears the follower session journal for the former tab");
    assert.deepEqual(references.list(), []);
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Session namespace reads the owners-named polling journal from a session folder", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-session-polling-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0");
  const pollingPath = resolveTelegramSessionPollingJournalPath("leader-session", agentDir, "work");
  const staleRoot = join(directory, "inbox.work.json");
  const otherPolling = resolveTelegramSessionPollingJournalPath("former", agentDir, "work");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-session-polling" });
  const input = { directory, profile: "work", botIdentity, pollingPath,
    limits: { maxDirectoryEntries: 32, maxFiles: 16, maxBytes: 100_000, maxEntries: 10, maxWork: 1000 } };
  const entry = (updateId: number) => ({ updateId, update: { update_id: updateId }, admittedAtMs: 1, state: "pending" });
  const file = (entries: unknown[]) => JSON.stringify({ version: 1, revision: 1, profile: "work", botIdentity, entries });
  try {
    await mkdir(dirname(pollingPath), { recursive: true });
    await mkdir(dirname(otherPolling), { recursive: true });
    await writeFile(pollingPath, file([entry(1)]));
    await writeFile(staleRoot, file([entry(2)]));
    await writeFile(otherPolling, file([entry(3)]));
    const result = inspectTelegramSessionJournalNamespace(input);
    assert.deepEqual(result.sources.map(source => [source.role, source.path]),
      [["polling", pollingPath], ["session", staleRoot], ["session", otherPolling]],
      "Unnamed polling journals stay protected custody");
    assert.throws(() => inspectTelegramSessionJournalNamespace({ ...input, pollingPath: join(directory, "elsewhere", "inbox.work.json") }),
      error => isJournalError(error, "invalid"));
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

for (const kind of ["alias", "unknown", "retained", "linked-session", "linked-snapshot", "linked-segment", "orphan-segments", "identity-conflict",
  "unknown-temp", "linked-stage", "hardlinked-stage", "public-stage", "misplaced-stage"] as const) {
  test(`Session namespace rejects unclassified or foreign authority (${kind})`, {
    skip: process.platform === "win32" && (kind.startsWith("linked") || kind === "public-stage"),
  }, async () => {
    const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-session-census-refusal-")));
    const directory = join(agentDir, "tmp", "tg-0.75.0");
    const folder = join(directory, "sessions", kind === "alias" ? "%61" : "session");
    const path = join(folder, "journal.aaaaaaaaaaaaaaaa.json");
    const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-session-census-refusal" });
    const input = { directory, profile: "default", botIdentity,
      limits: { maxDirectoryEntries: 32, maxFiles: 32, maxBytes: 100_000, maxEntries: 10, maxWork: 1000 } };
    const inspect = () => inspectTelegramSessionJournalNamespace(input);
    try {
      await mkdir(join(directory, "sessions"), { recursive: true });
      const outside = join(agentDir, "outside");
      await mkdir(outside);
      const original = "private outside data stays unread";
      await writeFile(join(outside, "original"), original);
      if (kind === "linked-session") await symlink(outside, folder);
      else {
        await mkdir(folder);
        if (kind === "unknown") await writeFile(join(folder, "journal.bad.json"), "unclassified");
        else if (kind === "unknown-temp") await writeFile(join(folder, `${stagedJournalName}.tmp`), "unclassified");
        else if (kind === "linked-stage") await symlink(join(outside, "original"), join(folder, stagedJournalName));
        else if (kind === "hardlinked-stage") {
          fs.chmodSync(join(outside, "original"), 0o600);
          fs.linkSync(join(outside, "original"), join(folder, stagedJournalName));
        } else if (kind === "public-stage") {
          await writeFile(join(folder, stagedJournalName), "unclassified");
          fs.chmodSync(join(folder, stagedJournalName), 0o644);
        } else if (kind === "misplaced-stage") {
          // Nothing in a nested evidence directory is a recognized staging file.
          await mkdir(`${path}.segments`);
          await writeFile(join(`${path}.segments`, stagedJournalName), "unclassified", { mode: 0o600 });
        } else if (kind === "retained") await mkdir(`${path}.retained`);
        else if (kind === "linked-snapshot") await symlink(join(outside, "original"), path);
        else if (kind === "orphan-segments") await mkdir(`${path}.segments`);
        else if (kind === "linked-segment") {
          await writeFile(path, JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] }));
          await mkdir(`${path}.segments`);
          await symlink(join(outside, "original"), join(`${path}.segments`, "0000000000000002.json"));
        } else if (kind === "identity-conflict") {
          await writeFile(path, JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity: { ...botIdentity, botId: 7 }, entries: [] }));
          await writeFile(join(folder, "journal.bbbbbbbbbbbbbbbb.json"), JSON.stringify({ version: 1, revision: 1,
            profile: "default", botIdentity: { ...botIdentity, botId: 8 }, entries: [] }));
        }
      }
      const tree = await readdir(directory, { recursive: true });
      assert.throws(inspect, error => isJournalError(error, kind === "identity-conflict" ? "identity-mismatch" : "invalid"));
      assert.deepEqual(await readdir(directory, { recursive: true }), tree);
      if (["unknown-temp", "linked-stage", "hardlinked-stage", "public-stage"].includes(kind))
        assert.equal(discoverTelegramSessionJournalPaths({ directory }).complete, false);
      assert.equal(await readFile(join(outside, "original"), "utf8"), original);
    } finally { await rm(agentDir, { recursive: true, force: true }); }
  });
}

test("Legacy profile namespace keeps its strict runtime metadata observation", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-profile-metadata-")));
  const path = join(directory, "inbox.json"), botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-profile-metadata" });
  try {
    await writeFile(path, JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] }));
    await writeFile(join(directory, "logs.jsonl"), "initial\n");
    assert.throws(() => inspectTelegramProfileJournalNamespace({ directory, profile: "default", botIdentity,
      limits: { maxDirectoryEntries: 20, maxFiles: 20, maxBytes: 100000, maxEntries: 20, maxWork: 1000 },
      withSourceReference(_path, operation) { fs.appendFileSync(join(directory, "logs.jsonl"), "changed\n"); return operation(); },
    }), error => isJournalError(error, "invalid"));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const sourceArtifact of [true, false]) for (const sessionPolling of [false, true]) for (const change of ["logs", "log-rotate", "state", "runtime", "native-state", "source", "replace-source", "new-session", "new-source", "root", "permissions", "linked-state", "replace-runtime", "linked-runtime", "hardlinked-state", "state-permissions", "other-root-file", "writer-lock"] as const)
test(`Session census separates runtime churn from source changes (${sourceArtifact ? "source" : "compiled"}/${sessionPolling}/${change})`, { skip: process.platform === "win32" && ["permissions", "linked-state", "linked-runtime", "state-permissions"].includes(change) }, async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-runtime-census-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0"), runtime = join(directory, "runtime"), statePath = join(directory, "state.json");
  const pollingPath = sessionPolling ? resolveTelegramSessionPollingJournalPath("leader", agentDir) : join(directory, "inbox.json");
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-runtime-census" });
  const compiled = sourceArtifact ? undefined : await import("../dist/lib/journal.js");
  const inspectNamespace = sourceArtifact ? inspectTelegramSessionJournalNamespace : compiled!.inspectTelegramSessionJournalNamespace;
  const NativeError = sourceArtifact ? TelegramUpdateJournalError : compiled!.TelegramUpdateJournalError;
  const file = JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] });
  const benign = ["logs", "log-rotate", "state", "runtime", "native-state"].includes(change);
  const references = createTelegramUpdateJournalReferenceRegistry();
  let changed = false;
  try {
    await mkdir(dirname(pollingPath), { recursive: true }); await mkdir(runtime, { recursive: true });
    await mkdir(join(directory, "logs"));
    if (change === "other-root-file") await writeFile(join(directory, "plugin-cache"), "original");
    fs.chmodSync(directory, 0o700);
    await writeFile(pollingPath, file); await writeFile(join(directory, "logs.jsonl"), "first\n");
    await writeFile(statePath, JSON.stringify({ version: 2, profiles: { default: { runtime: { value: 1 } } } }), { mode: 0o600 });
    const inspect = () => inspectNamespace({ directory, profile: "default", pollingPath, botIdentity,
      limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10000 },
      withSourceReference(path, operation) {
        return references.withReference({ referenceClass: "operator-disposition", recoveryKey: createTelegramUpdateJournalBindingKey({ path, botIdentity }) }, () => {
          if (!changed) {
            changed = true;
            if (change === "logs") fs.appendFileSync(join(directory, "logs.jsonl"), "normal runtime event\n");
            else if (change === "log-rotate") { fs.renameSync(join(directory, "logs.jsonl"), join(directory, "logs", "previous.jsonl")); fs.writeFileSync(join(directory, "logs.jsonl"), "new log\n"); }
            else if (change === "state") { fs.writeFileSync(join(runtime, "candidate"), "different runtime state", { mode: 0o600 }); fs.renameSync(join(runtime, "candidate"), statePath); }
            else if (change === "runtime") fs.writeFileSync(join(runtime, "state.json.transaction"), "unrelated native state transaction");
            else if (change === "native-state") {
              const url = new URL("../lib/locks.ts", import.meta.url).href;
              const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
                `import { mutateTelegramRuntimeStateSection } from ${JSON.stringify(url)}; mutateTelegramRuntimeStateSection(${JSON.stringify(statePath)}, 'default', 'runtime', () => ({ value: { value: 2 }, result: true }), { isCurrent: () => true });`],
                { encoding: "utf8", timeout: 15000 });
              assert.equal(child.status, 0, child.stderr);
            } else if (change === "source") fs.appendFileSync(pollingPath, " ");
            else if (change === "replace-source") { fs.writeFileSync(join(runtime, "candidate"), file); fs.renameSync(join(runtime, "candidate"), pollingPath); }
            else if (change === "new-session") fs.mkdirSync(join(directory, "sessions", "new-session"), { recursive: true });
            else if (change === "new-source") fs.writeFileSync(join(directory, "follower-inbox-aaaaaaaaaaaaaaaa.json"), file);
            else if (change === "root") { fs.renameSync(directory, `${directory}.old`); fs.cpSync(`${directory}.old`, directory, { recursive: true }); }
            else if (change === "permissions") fs.chmodSync(directory, 0o755);
            else if (change === "linked-state") { fs.unlinkSync(statePath); fs.symlinkSync(pollingPath, statePath); }
            else if (change === "replace-runtime") { fs.renameSync(runtime, join(agentDir, "old-runtime")); fs.mkdirSync(runtime); }
            else if (change === "linked-runtime") { fs.renameSync(runtime, join(agentDir, "old-runtime")); fs.symlinkSync(join(agentDir, "old-runtime"), runtime, "dir"); }
            else if (change === "hardlinked-state") fs.linkSync(statePath, join(agentDir, "state-alias"));
            else if (change === "state-permissions") fs.chmodSync(statePath, 0o644);
            else if (change === "other-root-file") fs.appendFileSync(join(directory, "plugin-cache"), " changed");
            else if (change === "writer-lock") fs.writeFileSync(`${pollingPath}.transaction`, "uncoordinated journal writer");
          }
          return operation();
        });
      } });
    if (benign) {
      const result = inspect(); assert.equal(result.sources.length, 1);
      assert.equal(result.sources[0]!.evidence.kind, "present");
      assert.equal(await readFile(pollingPath, "utf8"), file, "Unrelated runtime churn must neither alter nor repair source bytes");
    } else assert.throws(inspect, error => error instanceof NativeError && error.code === "invalid");
    assert.equal(changed, true); assert.deepEqual(references.list(), []);
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

for (const change of ["segment-body", "legacy-segment-body", "new-session", "foreign-body"] as const) {
  test(`Session namespace recensus refuses changes after the last family read (${change})`, async () => {
    const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-session-recensus-")));
    const directory = join(agentDir, "tmp", "tg-0.75.0");
    const path = resolveTelegramSessionJournalPath("session", "manual:recipient", agentDir);
    const foreign = resolveTelegramSessionJournalPath("session", "manual:foreign", agentDir, "foreign");
    const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "fixture-session-recensus" });
    const input = { directory, profile: "default", botIdentity,
      limits: { maxDirectoryEntries: 32, maxFiles: 32, maxBytes: 100_000, maxEntries: 10, maxWork: 1000 } };
    const inspect = () => inspectTelegramSessionJournalNamespace(input);
    const segmentPath = join(`${path}.segments`, "0000000000000002.json");
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] }));
      await mkdir(`${path}.segments`);
      await writeFile(segmentPath, JSON.stringify({ version: 1, revision: 2, previousRevision: 1,
        profile: "default", botIdentity, upsertedEntries: [], removedUpdateIds: [] }));
      await writeFile(foreign, "foreign data");
      const legacy = join(directory, "follower-inbox-aaaaaaaaaaaaaaaa.json");
      const legacySegment = join(`${legacy}.segments`, "0000000000000002.json");
      await writeFile(legacy, await readFile(path));
      await mkdir(`${legacy}.segments`);
      await writeFile(legacySegment, await readFile(segmentPath));
      const original = fs.opendirSync;
      let rootScans = 0;
      fs.opendirSync = ((...args: Parameters<typeof fs.opendirSync>) => {
        if (String(args[0]) === directory && ++rootScans === 2) {
          if (change === "segment-body" || change === "legacy-segment-body") {
            const target = change === "segment-body" ? segmentPath : legacySegment;
            writeFileSync(target, `${fs.readFileSync(target, "utf8")} `);
          } else if (change === "foreign-body") writeFileSync(foreign, "changed foreign data");
          else fs.mkdirSync(join(directory, "sessions", "new-session"));
        }
        return Reflect.apply(original, fs, args);
      }) as typeof fs.opendirSync;
      syncBuiltinESMExports();
      try { assert.throws(inspect, error => isJournalError(error, "invalid")); }
      finally { fs.opendirSync = original; syncBuiltinESMExports(); }
      assert.equal(rootScans, 2);
      assert.equal(JSON.parse(await readFile(path, "utf8")).revision, 1, "Inspection never compacts or repairs");
    } finally { await rm(agentDir, { recursive: true, force: true }); }
  });
}

test("Session namespace accounts preserved originals across polling, flat and session families", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const paths = [path, join(dir, "follower-inbox-aaaaaaaaaaaaaaaa.work.json"),
      join(dir, "sessions", "session", "journal.aaaaaaaaaaaaaaaa.work.json")];
    const input = { directory: dir, profile: "work", botIdentity: identity,
      limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } };
    for (const journalPath of paths) {
      const store = createStore(journalPath);
      store.appendBatch([{ update_id: 1 }]);
      store.abandonPending({ entry: store.read().entries[0]!, operatorAuthorityId: "owner:7", isCurrent: () => true,
        journalBindingKey: createTelegramUpdateJournalBindingKey({ path: journalPath, profileName: "work", botIdentity: identity }) });
    }
    const before = await readJournalFixtureTree(dir);
    const result = inspectTelegramSessionJournalNamespace(input);
    assert.deepEqual(result.sources.map(source => source.role), ["polling", "follower", "session"]);
    assert.deepEqual(result.retainedInputs?.map(original => [original.journalPath, original.updateId, original.state]),
      paths.map(journalPath => [journalPath, 1, "committed"]));
    const exact = { ...input.limits, maxDirectoryEntries: result.accounting.directoryEntries,
      maxFiles: result.accounting.files, maxBytes: result.accounting.bytes, maxWork: result.accounting.work };
    assert.deepEqual(inspectTelegramSessionJournalNamespace({ ...input, limits: exact }), result);
    for (const key of ["maxDirectoryEntries", "maxFiles", "maxBytes", "maxWork"] as const)
      assert.throws(() => inspectTelegramSessionJournalNamespace({ ...input, limits: { ...exact, [key]: exact[key] - 1 } }), error => isJournalError(error, "capacity"));
    assert.deepEqual(await readJournalFixtureTree(dir), before);
  });
});

async function readJournalFixtureTree(directory: string): Promise<unknown> {
  return Promise.all((await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => !entry.name.endsWith(".mutex.sqlite"))
    .sort((left, right) => join(left.parentPath, left.name).localeCompare(join(right.parentPath, right.name)))
    .map(async entry => [join(entry.parentPath, entry.name), entry.isFile() ? await readFile(join(entry.parentPath, entry.name)) : "non-file"]));
}

for (const state of ["committed", "uncommitted", "tampered", "foreign-key", "tombstone-conflict", "missing-snapshot", "unknown-leaf", "linked-leaf"] as const) {
  test(`Strict private retention inspection verifies exact tombstones (${state})`, { skip: state === "linked-leaf" && process.platform === "win32" }, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const input = { directory: dir, path, profile: "work", botIdentity: identity,
        limits: { maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } };
      const inspect = () => inspectTelegramUpdateJournalRetention(input);
      const store = createStore(path);
      store.appendBatch([{ update_id: 1, message: { text: "Original private input" } }]);
      const entry = store.read().entries[0]!;
      const beforeCancel = await readFile(path);
      const segmentsBefore = new Set(existsSync(`${path}.segments`) ? await readdir(`${path}.segments`) : []);
      const cancellation = store.abandonPending({ entry, operatorAuthorityId: "owner:7", isCurrent: () => true,
        journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }) });
      if (state === "uncommitted") {
        await writeFile(path, beforeCancel);
        for (const name of existsSync(`${path}.segments`) ? await readdir(`${path}.segments`) : [])
          if (!segmentsBefore.has(name)) await rm(join(`${path}.segments`, name));
      } else if (state === "tampered" || state === "foreign-key") {
        const copy = JSON.parse(await readFile(cancellation.retainedPath, "utf8"));
        if (state === "tampered") copy.entry.update.message.text = "Changed private input";
        else copy.journalBindingKey = "foreign:binding";
        await writeFile(cancellation.retainedPath, JSON.stringify(copy));
      } else if (state === "tombstone-conflict") {
        const snapshot = store.read();
        const disposition = snapshot.operatorDispositions![0]!;
        assert.ok("operatorAuthorityId" in disposition);
        disposition.operatorAuthorityId = "other:owner";
        await writeFile(path, JSON.stringify(snapshot));
      } else if (state === "missing-snapshot") await rm(path);
      else if (state === "unknown-leaf") await writeFile(join(`${path}.retained`, "unclassified.json"), "{}");
      else if (state === "linked-leaf") {
        const outside = join(dir, "outside.json");
        await writeFile(outside, await readFile(cancellation.retainedPath));
        await rm(cancellation.retainedPath);
        await symlink(outside, cancellation.retainedPath);
      }
      const before = await readJournalFixtureTree(dir);
      if (state === "committed" || state === "uncommitted") {
        const result = inspect();
        assert.deepEqual(result.retainedInputs, [{ path: cancellation.retainedPath,
          journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
          failureId: cancellation.disposition.failureId, updateId: 1, state }]);
        if (state === "committed") {
          const inspectAbandonment = createTestSourceAbandonmentInspector({
            createTelegramUpdateJournalBotIdentity,
            createTelegramUpdateJournalBindingKey,
            createTelegramUpdateJournalBindingRuntime,
          }, { path, profileName: "work", botToken: "123:journal-secret", botId: 42 });
          assert.deepEqual(inspectAbandonment(1), { journalBindingKey: result.retainedInputs[0]!.journalBindingKey,
            updateId: 1, retainedPath: result.retainedInputs[0]!.path, operatorAuthorityId: "owner:7" });
        }
        assert.equal(result.evidence.kind, "present");
        if (result.evidence.kind === "present") {
          assert.equal(result.evidence.file.entries.length, state === "committed" ? 0 : 1);
          const exact = { maxFiles: result.evidence.accounting.files, maxBytes: result.evidence.accounting.bytes,
            maxEntries: 100, maxWork: result.evidence.accounting.work };
          assert.deepEqual(inspectTelegramUpdateJournalRetention({ ...input, limits: exact }), result);
          for (const key of ["maxFiles", "maxBytes", "maxWork"] as const)
            assert.throws(() => inspectTelegramUpdateJournalRetention({ ...input, limits: { ...exact, [key]: exact[key] - 1 } }), error => isJournalError(error, "capacity"));
        }
      } else assert.throws(inspect, error => isJournalError(error, "invalid"));
      assert.deepEqual(await readJournalFixtureTree(dir), before, "No retention, source or disposition is rewritten");
    });
  });
}

test("Canonical namespace inventory shares budgets, orders families and preserves foreign evidence", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-inventory-")));
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-inventory" });
  const limits = { maxDirectoryEntries: 20, maxFiles: 20, maxBytes: 100_000, maxEntries: 10, maxWork: 20 };
  const input = { directory: dir, profile: "default", botIdentity, limits };
  const inspect = () => inspectTelegramProfileJournalNamespace(input);
  try {
    assert.deepEqual(inspect().accounting, { directoryEntries: 0, files: 0, bytes: 0, work: 1 });
    for (const profile of ["default", "work"]) {
      input.profile = profile;
      const suffix = profile === "default" ? "" : ".work";
      const names = ["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"].map(hash => `follower-inbox-${hash}${suffix}.json`);
      const snapshot = JSON.stringify({ version: 1, revision: 1, profile, botIdentity, entries: [] });
      for (const name of names) { await writeFile(join(dir, name), snapshot); await mkdir(join(dir, `${name}.segments`)); }
      await writeFile(join(dir, "unrelated"), "untouched");
      await writeFile(join(dir, "inbox.foreign.json"), "invalid JSON, never decoded");
      const before = names.map(name => fs.readFileSync(join(dir, name), "utf8"));
      const originalOpen = fs.openSync;
      const opened: string[] = [];
      fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        opened.push(String(args[0]));
        return Reflect.apply(originalOpen, fs, args);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      let result: ReturnType<typeof inspect>;
      try { result = inspect(); }
      finally { fs.openSync = originalOpen; syncBuiltinESMExports(); }
      assert.deepEqual(opened.sort(), names.map(name => join(dir, name)).sort(), "Only current-profile family files may be opened");
      assert.deepEqual(result.sources.map(source => source.path), [join(dir, `inbox${suffix}.json`), ...names.sort().map(name => join(dir, name))]);
      assert.equal(result.sources[0]!.evidence.kind, "absent");
      assert.deepEqual(result.accounting, { directoryEntries: 6, files: 2, bytes: 2 * Buffer.byteLength(snapshot), work: 3 });
      const exact = { ...limits, maxDirectoryEntries: 6, maxFiles: 2, maxBytes: result.accounting.bytes, maxWork: 3 };
      assert.deepEqual(inspectTelegramProfileJournalNamespace({ ...input, limits: exact }), result);
      for (const key of ["maxDirectoryEntries", "maxFiles", "maxBytes", "maxWork"] as const) {
        assert.throws(() => inspectTelegramProfileJournalNamespace({ ...input, limits: { ...exact, [key]: exact[key] - 1 } }), e => isJournalError(e, "capacity"));
      }
      assert.deepEqual(names.map(name => fs.readFileSync(join(dir, name), "utf8")), before);
      assert.equal(await readFile(join(dir, "inbox.foreign.json"), "utf8"), "invalid JSON, never decoded");
      const entries = [1, 2].map(updateId => ({ updateId, update: { update_id: updateId }, admittedAtMs: 1, state: "pending" }));
      for (const name of names) await writeFile(join(dir, name), JSON.stringify({ version: 1, profile, botIdentity, entries }));
      const decoded = inspectTelegramProfileJournalNamespace({ ...input, limits: { ...limits, maxWork: 5 } });
      assert.equal(decoded.accounting.work, 5);
      assert.throws(() => inspectTelegramProfileJournalNamespace({ ...input, limits: { ...limits, maxWork: 4 } }), e => isJournalError(e, "capacity"));
      assert.throws(() => inspectTelegramProfileJournalNamespace({ ...input, limits: { ...limits, maxEntries: 1 } }), e => isJournalError(e, "capacity"));
      for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Canonical namespace rejects aliases, residue and foreign links/types without traversal, ignoring legacy recovery", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-inventory-reject-")));
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-inventory" });
  const input = { directory: dir, profile: "default", botIdentity,
    limits: { maxDirectoryEntries: 20, maxFiles: 20, maxBytes: 100_000, maxEntries: 10, maxWork: 20 } };
  const inspect = () => inspectTelegramProfileJournalNamespace(input);
  try {
    for (const profile of ["Default", "work-x", "a".repeat(33), "", "work.x"]) {
      assert.throws(() => inspectTelegramProfileJournalNamespace({ ...input, profile }), TelegramUpdateJournalError);
    }
    for (const name of ["Inbox.json", "inbox.default.json", "inbox.Work.json", "inbox.a-b.json", "inbox.json.tmp", "follower-inbox-bad.json", "follower-inbox-AAAAAAAAAAAAAAAA.json", "sessions", "Sessions"]) {
      await writeFile(join(dir, name), "unchanged");
      assert.throws(inspect, TelegramUpdateJournalError, name);
      assert.equal(await readFile(join(dir, name), "utf8"), "unchanged");
      await rm(join(dir, name));
    }
    for (const name of ["recovery", "Recovery"]) {
      await mkdir(join(dir, name));
      await writeFile(join(dir, name, "inbox.json"), "legacy quarantine");
      assert.doesNotThrow(inspect, "Legacy recovery folders are disposable, never journal authority");
      await rm(join(dir, name), { recursive: true });
    }
    for (const name of ["inbox.foreign.json", "follower-inbox-aaaaaaaaaaaaaaaa.json"]) {
      await symlink(join(dir, "does-not-exist"), join(dir, name));
      assert.throws(inspect, TelegramUpdateJournalError);
      assert.equal(await readlink(join(dir, name)), join(dir, "does-not-exist"));
      await rm(join(dir, name));
    }
    for (const name of ["inbox.foreign.json", "follower-inbox-aaaaaaaaaaaaaaaa.json.segments", "sessions"]) {
      await mkdir(join(dir, name));
      assert.throws(inspect, TelegramUpdateJournalError);
      await rm(join(dir, name), { recursive: true });
    }
    await writeFile(join(dir, "inbox.foreign.json.segments"), "wrong type");
    assert.throws(inspect, TelegramUpdateJournalError);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Canonical namespace carries segment-only bot constraints and detects root changes and vanished families", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-inventory-identity-")));
  const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "synthetic-inventory" });
  const input = { directory: dir, profile: "default", botIdentity,
    limits: { maxDirectoryEntries: 20, maxFiles: 20, maxBytes: 100_000, maxEntries: 10, maxWork: 20 } };
  const inspect = () => inspectTelegramProfileJournalNamespace(input);
  const paths = [join(dir, "inbox.json"), join(dir, "follower-inbox-aaaaaaaaaaaaaaaa.json")];
  try {
    for (const [index, path] of paths.entries()) {
      await writeFile(path, JSON.stringify({ version: 1, revision: 1, profile: "default", botIdentity, entries: [] }));
      await mkdir(`${path}.segments`);
      await writeFile(join(`${path}.segments`, "0000000000000001.json"), JSON.stringify({ version: 1, revision: 1, previousRevision: 0,
        profile: "default", botIdentity: { ...botIdentity, botId: index + 1 }, upsertedEntries: [], removedUpdateIds: [] }));
    }
    assert.throws(inspect, e => isJournalError(e, "identity-mismatch"));
    await rm(`${paths[1]}.segments`, { recursive: true });
    const result = inspect();
    assert.equal(result.knownBotId, 1);
    for (const source of result.sources) if (source.evidence.kind === "present") {
      assert.equal(source.evidence.knownBotId, 1);
      assert.deepEqual(source.evidence.file.botIdentity, botIdentity);
    }
    for (const mutation of [() => writeFileSync(join(dir, "new-unrelated"), "new"), () => fs.unlinkSync(paths[1]!)]) {
      input.limits.maxDirectoryEntries = (await readdir(dir)).length;
      const original = fs.readSync;
      let changed = false;
      fs.readSync = ((...args: Parameters<typeof readSync>) => {
        const count = Reflect.apply(original, fs, args) as number;
        if (!changed) { changed = true; mutation(); }
        return count;
      }) as typeof readSync;
      syncBuiltinESMExports();
      try { assert.throws(inspect, TelegramUpdateJournalError); }
      finally { fs.readSync = original; syncBuiltinESMExports(); }
      assert.equal(changed, true);
    }
    // A change after the last family read must still be caught by the root recensus.
    input.limits.maxDirectoryEntries = 20;
    const originalOpenDirectory = fs.opendirSync;
    let rootScans = 0;
    fs.opendirSync = ((...args: Parameters<typeof fs.opendirSync>) => {
      if (String(args[0]) === dir && ++rootScans === 2) {
        writeFileSync(join(dir, "late-root-entry"), "created after family inspection");
      }
      return Reflect.apply(originalOpenDirectory, fs, args);
    }) as typeof fs.opendirSync;
    syncBuiltinESMExports();
    try { assert.throws(inspect, e => isJournalError(e, "invalid")); }
    finally { fs.opendirSync = originalOpenDirectory; syncBuiltinESMExports(); }
    assert.equal(rootScans, 2);
    assert.equal(await readFile(join(dir, "late-root-entry"), "utf8"), "created after family inspection");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function isJournalError(
  error: unknown,
  code: TelegramUpdateJournalError["code"],
): boolean {
  return error instanceof TelegramUpdateJournalError && error.code === code;
}

function runJournalWorker(
  path: string,
  worker: number,
  count: number,
  mode = "append",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        workerPath,
        path,
        String(worker),
        String(count),
        mode,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      if (exitCode === 0) resolve();
      else reject(new Error(`journal worker exited ${exitCode}: ${stderr}`));
    });
  });
}

async function withJournalTempDir(
  run: (input: { dir: string; path: string }) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-journal-")));
  try {
    await run({ dir, path: join(dir, "inbox.work.json") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const identity = createTelegramUpdateJournalBotIdentity({
  botToken: "123:journal-secret",
  botId: 42,
});
const queueOwnerIdentity = {
  instanceId: "journal-test-instance",
  processId: process.pid,
  processBirthId: `${process.pid}:journal-test`,
  sessionGeneration: 1,
};

function createStore(
  path: string,
  options: {
    maxEntries?: number;
    maxBytes?: number;
    nowMs?: number;
    sourceAccess?: TelegramUpdateJournalStoreOptions["sourceAccess"];
    withSourceSerialization?: TelegramUpdateJournalStoreOptions["withSourceSerialization"];
    withPairingAdmission?: TelegramUpdateJournalStoreOptions["withPairingAdmission"];
    withPairedAdmission?: TelegramUpdateJournalStoreOptions["withPairedAdmission"];
    getQueueProcessLiveness?: (
      owner: { processId: number; processBirthId: string },
    ) => "alive" | "dead" | "unverifiable";
    workspaceAdmission?: Pick<
      TelegramWorkspaceAdmissionLedger,
      "acquireAdmission" | "releaseAdmission"
    >;
    onPublicationBoundary?: (
      boundary: "before-write" | "after-write-before-rename",
      publicationPath: string,
    ) => void;
    onRecovery?: (event: {
      kind: "repaired" | "reset";
      path: string;
      revision?: number;
      quarantinePath?: string;
      reason: string;
    }) => void;
  } = {},
) {
  return createTelegramUpdateJournalStore({
    path,
    profileName: "work",
    botIdentity: identity,
    maxEntries: options.maxEntries,
    maxBytes: options.maxBytes,
    getNowMs: () => options.nowMs ?? 1_000,
    queueRuntimeIdentity: {
      instanceId: queueOwnerIdentity.instanceId,
      processId: queueOwnerIdentity.processId,
      processBirthId: queueOwnerIdentity.processBirthId,
    },
    getQueueProcessLiveness: options.getQueueProcessLiveness,
    workspaceAdmission: options.workspaceAdmission,
    sourceAccess: options.sourceAccess,
    withSourceSerialization: options.withSourceSerialization,
    withPairingAdmission: options.withPairingAdmission,
    withPairedAdmission: options.withPairedAdmission,
    onPublicationBoundary: options.onPublicationBoundary,
    onRecovery: options.onRecovery,
  });
}

const sourceLimits = { maxFiles: 1024, maxBytes: 64 * 1024 * 1024, maxEntries: 10_000, maxWork: 10_000_000 };

for (const liveSource of [false, true]) test(`Pending abandonment retains the original privately and atomically publishes a replay veto (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const options = liveSource ? {
      sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")),
    } : {};
    const store = createStore(path, options);
    const original = { update_id: 1, message: { message_id: 11, message_thread_id: 99,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "private original" } };
    store.appendBatch([original, { update_id: 2 }], 2);
    const entry = store.read().entries[0]!;
    const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      entry, operatorAuthorityId: "owner:7", isCurrent: () => true };
    const before = store.read();
    assert.equal(store.inspectPendingRetention(entry), undefined);
    assert.deepEqual(store.read(), before);
    const result = store.abandonPending(request);
    assert.equal(result.duplicate, false);
    assert.equal(result.entryCount, 1);
    assert.equal(result.disposition.action, "discard");
    const snapshot = store.read();
    assert.deepEqual(snapshot.entries.map(item => item.updateId), [2]);
    assert.equal(snapshot.acceptedThroughUpdateId, 2);
    assert.deepEqual(snapshot.operatorDispositions, [result.disposition]);
    assert.equal("failure" in entry, false, "Abandonment must not fabricate an execution failure");
    const retainedBytes = await readFile(result.retainedPath, "utf8");
    const retained = JSON.parse(retainedBytes);
    assert.deepEqual(retained.entry, entry);
    assert.deepEqual(retained.entry.update, original);
    assert.deepEqual(retained.requestedDisposition, result.disposition);
    assert.deepEqual(store.inspectPendingRetention(entry), {
      journalBindingKey: request.journalBindingKey, retainedPath: result.retainedPath,
      requestedDisposition: result.disposition,
    });
    assert.deepEqual(store.read(), snapshot, "Inspection is not a journal mutation or a current-entry claim");
    if (process.platform !== "win32") {
      assert.equal((await stat(result.retainedPath)).mode & 0o777, 0o600);
      assert.equal((await stat(dirname(result.retainedPath))).mode & 0o777, 0o700);
    }
    const restarted = createStore(path, options);
    assert.equal(restarted.abandonPending(request).duplicate, true);
    assert.deepEqual(restarted.appendBatch([original]).addedUpdateIds, []);
    assert.deepEqual(restarted.appendBatch([original]).duplicateUpdateIds, [1]);
    assert.equal(restarted.read().revision, snapshot.revision, "Duplicate cancel/redelivery must not republish");
    assert.equal(await readFile(result.retainedPath, "utf8"), retainedBytes);
  });
});

for (const scenario of ["committed", "none", "pending", "other-disposition", "missing-retention", "tampered-retention", "foreign-retention", "invalid-id"] as const) {
  test(`Committed abandonment inspection is strict and read-only (${scenario})`, async () => {
    await withJournalTempDir(async ({ path }) => {
      const store = createStore(path);
      const original = { update_id: 1, message: { message_id: 11, message_thread_id: 99,
        chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "restore original" } };
      store.appendBatch([original, { update_id: 2 }], 2);
      const journalBindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity });
      const entry = store.read().entries[0]!;
      let retainedPath: string | undefined;
      if (scenario !== "none" && scenario !== "pending" && scenario !== "other-disposition") {
        retainedPath = store.abandonPending({ journalBindingKey, entry, operatorAuthorityId: "telegram-owner:7", isCurrent: () => true }).retainedPath;
      }
      const inspectAbandonment = createTestSourceAbandonmentInspector({
        createTelegramUpdateJournalBotIdentity,
        createTelegramUpdateJournalBindingKey,
        createTelegramUpdateJournalBindingRuntime,
      }, { path, profileName: "work", botToken: "123:journal-secret", botId: 42 });
      if (scenario === "pending") {
        // The pending copy is not abandonment evidence; only the committed tombstone is.
        assert.equal(inspectAbandonment(1), undefined);
      }
      if (scenario === "other-disposition") {
        // A terminal failure discard is an operator disposition, not owner abandonment of a pending source.
        const failed = store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0, failedAtMs: 1100,
          failureClass: "synthetic", summary: "synthetic", disposition: "failed", terminalReason: "synthetic" });
        store.applyOperatorDisposition({ updateId: 1, failureId: failed.entry.terminalFailureId!, action: "discard" });
        assert.equal(store.read().operatorDispositions?.length, 1);
      }
      if (scenario === "missing-retention") await rm(retainedPath!);
      if (scenario === "tampered-retention" || scenario === "foreign-retention") {
        const retained = JSON.parse(await readFile(retainedPath!, "utf8"));
        if (scenario === "tampered-retention") retained.entry.update.message.text = "changed";
        else retained.journalBindingKey = "foreign";
        await writeFile(retainedPath!, JSON.stringify(retained));
      }
      const snapshot = store.read();
      const bytes = retainedPath && scenario !== "missing-retention" ? await readFile(retainedPath, "utf8") : undefined;
      if (scenario === "committed") {
        assert.deepEqual(inspectAbandonment(1), { journalBindingKey, updateId: 1, retainedPath, operatorAuthorityId: "telegram-owner:7",
          originalTarget: { chatId: 7, threadId: 99, messageId: 11, sourceSha256: createTelegramUpdateJournalEntryDigest(entry).sourceSha256 } });
        assert.equal(inspectAbandonment(2), undefined, "another source has no abandonment");
      } else if (scenario === "invalid-id") {
        assert.throws(() => inspectAbandonment(-1), /exact update ID/);
      } else if (["missing-retention", "tampered-retention", "foreign-retention"].includes(scenario)) {
        assert.throws(() => inspectAbandonment(1), /private (?:original|retention)/u);
      } else assert.equal(inspectAbandonment(1), undefined);
      assert.deepEqual(store.read(), snapshot, "inspection never mutates the journal");
      if (bytes !== undefined) assert.equal(await readFile(retainedPath!, "utf8"), bytes, "inspection never repairs retention");
    });
  });
}

for (const artifact of ["source", "compiled"] as const) for (const liveSource of [false, true])
for (const scenario of ["committed", "none", "missing-retention", "tampered-retention", "business-envelope", "business-message", "ambiguous", "callback", "edited", "foreign-owner", "foreign-sender", "bot", "no-human-flag", "no-thread", "bad-message", "non-private", "sender-chat", "unknown-envelope"] as const)
test(`Committed orphan origin remains a strict read-only source fact (${artifact}/${liveSource}/${scenario})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const M = artifact === "source" ? {
      createTelegramUpdateJournalStore,
      createTelegramUpdateJournalBotIdentity,
      createTelegramUpdateJournalBindingKey,
      createTelegramUpdateJournalBindingRuntime,
    } : await import("../dist/lib/journal.js");
    const withSourceSerialization = liveSource ? createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) : undefined;
    const onRecovery = () => { assert.fail("An origin observation cannot repair or rebind its source"); };
    const options = { path, profileName: "work", botIdentity: identity, getNowMs: () => 1000,
      ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization } : {}),
      onRecovery };
    const store = M.createTelegramUpdateJournalStore(options);
    const inspectAbandonment = () => createTestSourceAbandonmentInspector<TelegramUpdateJournalAbandonedPendingEvidence>(M, {
      path, profileName: "work", botToken: "123:journal-secret", botId: 42, runtimeDir: dir, withSourceSerialization, onRecovery,
    })(1);
    const message: Record<string, unknown> = { message_id: 11, message_thread_id: 99,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "Private source body" };
    const original: TelegramJournaledUpdate = { update_id: 1, message };
    if (scenario === "business-envelope") { delete original.message; original.business_message = { ...message, business_connection_id: "private-connection" }; }
    if (scenario === "business-message") message.business_connection_id = "private-connection";
    if (scenario === "callback" || scenario === "ambiguous") {
      original.callback_query = { id: "private-callback", from: { id: 7, is_bot: false }, data: "private-token", message };
      if (scenario === "callback") delete original.message;
    }
    if (scenario === "edited") { original.edited_message = message; delete original.message; }
    if (scenario === "foreign-sender") message.from = { id: 8, is_bot: false };
    if (scenario === "bot") message.from = { id: 7, is_bot: true };
    if (scenario === "no-human-flag") message.from = { id: 7 };
    if (scenario === "no-thread") delete message.message_thread_id;
    if (scenario === "bad-message") message.message_id = 0;
    if (scenario === "non-private") message.chat = { id: 7, type: "supergroup" };
    if (scenario === "sender-chat") message.sender_chat = { id: 7, type: "private" };
    if (scenario === "unknown-envelope") original.unrecognized = true;
    store.appendBatch([original]);
    const entry = store.read().entries[0]!, journalBindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity });
    if (scenario !== "none") {
      const result = store.abandonPending({ journalBindingKey, entry, operatorAuthorityId: scenario === "foreign-owner" ? "telegram-owner:8" : "telegram-owner:7", isCurrent: () => true });
      if (scenario === "missing-retention") await rm(result.retainedPath);
      if (scenario === "tampered-retention") { const altered = JSON.parse(await readFile(result.retainedPath, "utf8")); altered.entry.update.message.message_thread_id = 100; await writeFile(result.retainedPath, JSON.stringify(altered)); }
    }
    const before = await readJournalFixtureTree(dir);
    if (scenario === "missing-retention" || scenario === "tampered-retention") assert.throws(() => inspectAbandonment(), /private (?:original|retention)/u);
    else {
      const observed: TelegramUpdateJournalAbandonedPendingEvidence | undefined = inspectAbandonment();
      if (scenario === "committed") {
        const expected = { chatId: 7, threadId: 99, messageId: 11, sourceSha256: createTelegramUpdateJournalEntryDigest(entry).sourceSha256 };
        assert.deepEqual(observed?.originalTarget, expected); assert.ok(Object.isFrozen(observed!.originalTarget));
        assert.doesNotMatch(JSON.stringify(observed), /Private source body|private-token|private-connection/u);
        observed!.originalTarget = { ...expected, threadId: 100 };
        const again: TelegramUpdateJournalAbandonedPendingEvidence | undefined = inspectAbandonment();
        assert.deepEqual(again?.originalTarget, expected, "Returned/copied locator data cannot alter retained origin or renew authority");
      } else {
        assert.equal(observed?.originalTarget, undefined, "A cancellation ID or display locator alone cannot certify a human bot-chat orphan");
        if (scenario === "none") assert.equal(observed, undefined); else assert.ok(observed, "Unsupported origin does not destroy otherwise valid cancellation evidence");
      }
    }
    assert.deepEqual(await readJournalFixtureTree(dir), before, "Both successful and refused origin reads preserve every source/retention byte");
  });
});

for (const version of [1, 3, 4] as const) for (const artifact of ["snapshot", "segment"] as const)
test(`Retained operator disposition decodes without granting retry authority (${version}/${artifact})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const base = { version, profile: "work", botIdentity: identity, acceptedThroughUpdateId: 1 };
    const failure = { attemptCount: 2, failedAtMs: 20, failureClass: "execution-Error", summary: "Unknown prior effects" };
    const original = { updateId: 1, update: { update_id: 1 }, state: "retry-wait", admittedAtMs: 10,
      failure, nextRetryAtMs: 30, ...(version === 1 ? {} : { preApprovalExcluded: false }) };
    const disposition = version === 1 ? {
      failureId: `operator-discard-${"a".repeat(64)}`, updateId: 1, action: "discard", committedAtMs: 40,
      attemptCount: failure.attemptCount, failureClass: failure.failureClass,
      terminalAtMs: 40, terminalReason: "operator-discard:fixture-owner-consent",
    } : {
      dispositionKind: "legacy-custody", failureId: "legacy-disposition:1", updateId: 1, action: "discard",
      committedAtMs: 40, evidenceSha256: "b".repeat(64), operatorAuthorityId: "fixture-owner-consent", authorizedAtMs: 39,
    };
    if (artifact === "snapshot") {
      await writeFile(path, JSON.stringify({ ...base, entries: [], operatorDispositions: [disposition] }));
    } else {
      await writeFile(path, JSON.stringify({ ...base, entries: [original] }));
      await mkdir(`${path}.segments`);
      await writeFile(join(`${path}.segments`, "0000000000000001.json"), JSON.stringify({ ...base,
        revision: 1, previousRevision: 0, upsertedEntries: [], removedUpdateIds: [1], operatorDispositions: [disposition],
      }));
    }
    await mkdir(join(dir, "runtime"), { mode: 0o700 });
    const before = await readJournalFixtureTree(dir);
    const observed = readTelegramUpdateJournalSource({ directory: dir, path, profile: "work", botIdentity: identity, version, limits: sourceLimits });
    assert.equal(observed.kind, "present");
    if (observed.kind !== "present") assert.fail("Missing retained disposition");
    assert.deepEqual(observed.file.entries, []);
    assert.deepEqual(observed.file.operatorDispositions, [disposition]);
    const store = createStore(path, { onRecovery() { assert.fail("Retained operator evidence must not be repaired"); } });
    if (version === 1) {
      assert.deepEqual(store.read().operatorDispositions, [disposition]);
      store.appendBatch([{ update_id: 1 }], 1);
      assert.deepEqual(store.read().entries, []);
    } else {
      assert.throws(() => store.appendBatch([{ update_id: 2 }], 2), (error) => isJournalError(error, "unsupported-version"));
    }
    assert.deepEqual(await readJournalFixtureTree(dir), before);
    if (version === 1) {
      store.appendBatch([{ update_id: 2 }], 2);
      const next = store.read();
      assert.deepEqual(next.entries.map(entry => entry.updateId), [2]);
      assert.deepEqual(next.operatorDispositions, [disposition]);
    }
  });
});

for (const scenario of ["foreign-source", "foreign-profile", "foreign-bot", "changed-entry", "queued", "retry-wait", "failed", "absent", "lost-authority"] as const) {
  test(`Pending abandonment refuses ${scenario} without writing retention or changing authority`, async () => {
    await withJournalTempDir(async ({ path }) => {
      const store = createStore(path);
      store.appendBatch([{ update_id: 1, message: { text: "private original" } }]);
      const entry = store.read().entries[0]!;
      if (scenario === "queued") store.markQueued({ queueKind: "prompt", receiptId: "queued-1",
        sourceUpdateIds: [1], owner: queueOwnerIdentity });
      if (scenario === "retry-wait" || scenario === "failed") store.markExecutionFailure({
        updateId: 1, expectedAttemptCount: 0, failedAtMs: 1000, failureClass: "fixture", summary: "fixture",
        disposition: scenario, ...(scenario === "failed" ? { terminalReason: "fixture" } : { nextRetryAtMs: 2000 }),
      });
      if (scenario === "absent") store.removeCompleted([1]);
      const before = store.read();
      const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({
        path: scenario === "foreign-source" ? `${path}.foreign` : path,
        profileName: scenario === "foreign-profile" ? "other" : "work",
        botIdentity: scenario === "foreign-bot" ? createTelegramUpdateJournalBotIdentity({ botToken: "other:bot", botId: 43 }) : identity,
      }), entry: scenario === "changed-entry" ? { ...entry, admittedAtMs: entry.admittedAtMs + 1 } : entry,
      operatorAuthorityId: "owner:7", isCurrent: () => scenario !== "lost-authority" };
      assert.throws(() => store.abandonPending(request), (error) =>
        isJournalError(error, scenario.startsWith("foreign") ? "identity-mismatch" : "conflict"));
      if (scenario === "queued" || scenario === "retry-wait" || scenario === "failed") {
        assert.throws(() => store.abandonPending({ ...request, entry: before.entries[0]! }),
          error => isJournalError(error, "conflict"));
      }
      assert.deepEqual(store.read(), before);
      assert.equal(existsSync(`${path}.retained`), false);
    });
  });
}

for (const phase of ["retention", "journal"] as const) {
  for (const boundary of ["before-write", "after-write-before-rename"] as const) {
    test(`Pending abandonment preserves source authority on ${phase} ${boundary} failure`, async () => {
      await withJournalTempDir(async ({ path }) => {
        let interrupt = false;
        const store = createStore(path, { onPublicationBoundary(point, target) {
          const isRetention = target.startsWith(`${path}.retained`);
          if (interrupt && point === boundary && isRetention === (phase === "retention")) throw new Error("fixture publication failure");
        } });
        store.appendBatch([{ update_id: 1 }]);
        const entry = store.read().entries[0]!;
        const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
          entry, operatorAuthorityId: "owner:7", isCurrent: () => true };
        interrupt = true;
        assert.throws(() => store.abandonPending(request), /mutation failed/);
        assert.deepEqual(store.read().entries, [entry]);
        assert.equal(store.read().operatorDispositions, undefined);
        const copies = existsSync(`${path}.retained`) ? await readdir(`${path}.retained`) : [];
        assert.equal(copies.length, phase === "retention" ? 0 : 1);
        interrupt = false;
        const result = store.abandonPending(request);
        assert.deepEqual(JSON.parse(await readFile(result.retainedPath, "utf8")).entry, entry);
        assert.deepEqual(store.read().entries, []);
      });
    });
  }
}

for (const phase of ["retention", "journal"] as const) test(`Pending abandonment rechecks authority at the ${phase} commit boundary`, async () => {
  await withJournalTempDir(async ({ path }) => {
    let interrupt = false;
    let current = true;
    const store = createStore(path, { onPublicationBoundary(boundary, target) {
      if (interrupt && boundary === "after-write-before-rename" &&
          target.startsWith(`${path}.retained`) === (phase === "retention")) current = false;
    } });
    store.appendBatch([{ update_id: 1 }]);
    const entry = store.read().entries[0]!;
    interrupt = true;
    assert.throws(() => store.abandonPending({ entry, operatorAuthorityId: "owner:7",
      journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      isCurrent: () => current }), error => isJournalError(error, "conflict"));
    assert.deepEqual(store.read().entries, [entry]);
    assert.equal(store.read().operatorDispositions, undefined);
  });
});

test("Pending abandonment resolves a committed segment after snapshot failure without replay or losing retention", async () => {
  await withJournalTempDir(async ({ path }) => {
    let interrupt = false;
    const store = createStore(path, { onPublicationBoundary(boundary, target) {
      if (interrupt && target === path && boundary === "after-write-before-rename") throw new Error("fixture snapshot acknowledgement loss");
    } });
    store.appendBatch([{ update_id: 1 }]);
    const entry = store.read().entries[0]!;
    for (let revision = 1; revision < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT; revision++) {
      publishTelegramUpdateJournalSegment(path, { version: 1, revision, previousRevision: revision - 1,
        profile: "work", botIdentity: identity, upsertedEntries: [], removedUpdateIds: [] });
    }
    const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      entry, operatorAuthorityId: "owner:7", isCurrent: () => true };
    interrupt = true;
    const result = store.abandonPending(request);
    assert.equal(result.duplicate, false, "Exact committed segment resolves the ambiguous snapshot result");
    assert.equal(store.read().entries.some(item => item.updateId === 1), false);
    assert.deepEqual(store.read().operatorDispositions, [result.disposition]);
    interrupt = false;
    store.appendBatch([{ update_id: 2 }]);
    const restarted = createStore(path);
    assert.equal(restarted.abandonPending(request).duplicate, true);
    assert.deepEqual(restarted.appendBatch([{ update_id: 1 }]).addedUpdateIds, []);
    assert.deepEqual(JSON.parse(await readFile(result.retainedPath, "utf8")).entry, entry);
  });
});

test("Pending abandonment preserves corrupted source and retention evidence instead of repairing or overwriting it", async () => {
  await withJournalTempDir(async ({ path }) => {
    let interrupt = false;
    const store = createStore(path, { onPublicationBoundary(boundary, target) {
      if (interrupt && !target.startsWith(`${path}.retained`) && boundary === "before-write") throw new Error("fixture source commit failure");
    }, onRecovery() { assert.fail("Cancellation must not repair source evidence"); } });
    store.appendBatch([{ update_id: 1 }]);
    const entry = store.read().entries[0]!;
    const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      entry, operatorAuthorityId: "owner:7", isCurrent: () => true };
    interrupt = true;
    assert.throws(() => store.abandonPending(request));
    interrupt = false;
    const [name] = await readdir(`${path}.retained`);
    const retainedPath = join(`${path}.retained`, name!);
    const retained = JSON.parse(await readFile(retainedPath, "utf8"));
    retained.entry.update = { update_id: 1, message: { text: "contradictory private evidence" } };
    const corrupt = JSON.stringify(retained);
    await writeFile(retainedPath, corrupt);
    assert.throws(() => store.abandonPending(request), error => isJournalError(error, "conflict"));
    assert.equal(await readFile(retainedPath, "utf8"), corrupt);
    assert.deepEqual(store.read().entries, [entry]);
    await writeFile(path, "{corrupt");
    assert.throws(() => store.abandonPending(request), error => isJournalError(error, "invalid"));
    assert.equal(await readFile(path, "utf8"), "{corrupt");
    assert.equal(await readFile(retainedPath, "utf8"), corrupt);
  });
});

for (const scenario of ["tampered", "oversized", "symlink"] as const) test(`Pending retention inspection refuses ${scenario} evidence without rewriting it`, { skip: scenario === "symlink" && process.platform === "win32" }, async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { maxBytes: 2048 });
    store.appendBatch([{ update_id: 1 }]);
    const entry = store.read().entries[0]!;
    const result = store.abandonPending({ entry, operatorAuthorityId: "owner:7", isCurrent: () => true,
      journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }) });
    const committed = store.read();
    const original = await readFile(result.retainedPath, "utf8");
    if (scenario === "tampered") {
      const copy = JSON.parse(original);
      copy.entry.update = { update_id: 1, message: { text: "another original" } };
      await writeFile(result.retainedPath, JSON.stringify(copy));
    } else if (scenario === "oversized") {
      await writeFile(result.retainedPath, " ".repeat(2048 + 4096 + 1));
    } else {
      await writeFile(`${result.retainedPath}.backup`, original);
      await rm(result.retainedPath);
      await symlink(`${result.retainedPath}.backup`, result.retainedPath);
    }
    const evidence = await readFile(result.retainedPath, "utf8");
    assert.throws(() => store.inspectPendingRetention(entry), error => error instanceof TelegramUpdateJournalError);
    assert.equal(await readFile(result.retainedPath, "utf8"), evidence);
    assert.deepEqual(store.read(), committed);
  });
});

for (const scenario of ["empty-foreign", "missing-snapshot"] as const) test(`Pending abandonment does not reconcile ${scenario} evidence`, async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { onRecovery() { assert.fail("Cancellation is not source reconciliation"); } });
    store.appendBatch([{ update_id: 1 }]);
    const entry = store.read().entries[0]!;
    const foreign = JSON.stringify({ version: 1, profile: "other", botIdentity: identity, entries: [] });
    if (scenario === "empty-foreign") await writeFile(path, foreign);
    else {
      store.removeCompleted([1]);
      await rm(path);
    }
    assert.throws(() => store.abandonPending({ entry, operatorAuthorityId: "owner:7",
      journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      isCurrent: () => true }), error => isJournalError(error, scenario === "empty-foreign" ? "identity-mismatch" : "invalid"));
    if (scenario === "empty-foreign") assert.equal(await readFile(path, "utf8"), foreign);
    else {
      assert.equal(existsSync(path), false);
      assert.equal((await readdir(`${path}.segments`)).length, 1);
    }
    assert.equal(existsSync(`${path}.retained`), false);
  });
});

test("Pending abandonment remains unavailable to exclusion-schema inputs", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { withPairingAdmission: publish => publish(false) });
    store.appendBatch([{ update_id: 1 }], 1);
    const before = store.read();
    assert.throws(() => store.inspectPendingRetention(before.entries[0]!), error => isJournalError(error, "unsupported-version"));
    assert.throws(() => store.abandonPending({ entry: before.entries[0]!, operatorAuthorityId: "owner:7",
      journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      isCurrent: () => true }), error => isJournalError(error, "unsupported-version"));
    assert.deepEqual(store.read(), before);
    assert.equal(existsSync(`${path}.retained`), false);
  });
});

for (const liveSource of [false, true]) test(`Source serialization gates every store mutation once, never reads, while retaining receipt authority (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const configPath = join(dir, "telegram.json");
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    let acquisitions = 0;
    let held = false;
    let failPublication = false;
    const options: TelegramUpdateJournalStoreOptions = {
      path, profileName: "work", botIdentity: identity, getNowMs: () => 1000,
      ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits } } : {}),
      getQueueProcessLiveness: () => "dead",
      withSourceSerialization(operation) {
        acquisitions++;
        assert.equal(held, false);
        assert.equal(isJournalFamilyHeld(path), false);
        return journalSerialization(() => {
          held = true;
          try { return operation(); } finally { held = false; }
        });
      },
      onPublicationBoundary() {
        assert.equal(held, true);
        assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), true);
        assert.equal(isJournalFamilyHeld(path), true);
        if (failPublication) throw new Error("synthetic publication failure");
      },
    };
    const store = createTelegramUpdateJournalStore({ ...options, queueRuntimeIdentity: queueOwnerIdentity });
    const recipientOwner = { ...queueOwnerIdentity, instanceId: "recipient", processId: process.pid + 1, processBirthId: "synthetic-recipient" };
    const recipient = createTelegramUpdateJournalStore({ ...options, queueRuntimeIdentity: recipientOwner });
    const once = <T>(operation: () => T): T => {
      const before = acquisitions;
      try { return operation(); } finally {
        assert.equal(acquisitions, before + 1);
        assert.equal(held, false);
        assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
        assert.equal(isJournalFamilyHeld(path), false);
      }
    };
    // Reads observe atomic publication without entering serialization or creating guards.
    const unserialized = <T>(operation: () => T): T => {
      const before = acquisitions;
      try { return operation(); } finally {
        assert.equal(acquisitions, before);
        assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
        assert.equal(isJournalFamilyHeld(path), false);
      }
    };
    assert.equal(unserialized(() => store.read()).version, 1);
    once(() => store.appendBatch(Array.from({ length: 6 }, (_, i) => ({ update_id: i + 1 }))));
    const receipt = { queueKind: "prompt" as const, receiptId: "synthetic", sourceUpdateIds: [1] };
    const owner = once(() => store.markQueued({ ...receipt, owner: queueOwnerIdentity })).queueOwner!;
    const handoff = { ...receipt, expectedOwner: owner,
      recipientOwner,
      handoffToken: createTelegramUpdateQueueHandoffToken() };
    once(() => store.offerQueuedHandoff(handoff));
    once(() => store.cancelQueuedHandoff(handoff));
    once(() => store.offerQueuedHandoff(handoff));
    const accepted = once(() => recipient.acceptQueuedHandoff(handoff));
    assert.throws(() => once(() => store.completeQueued([{ ...receipt, queueOwner: owner }])),
      (error) => isJournalError(error, "conflict"));
    once(() => recipient.completeQueued([{ ...receipt, queueOwner: accepted.queueOwner }]));
    const discardReceipt = { ...receipt, receiptId: "discard", sourceUpdateIds: [2] };
    const discardedOwner = once(() => store.markQueued({ ...discardReceipt, owner: queueOwnerIdentity })).queueOwner!;
    once(() => store.discardQueued({ ...discardReceipt, expectedOwner: discardedOwner }));
    const deadReceipt = { ...receipt, receiptId: "dead", sourceUpdateIds: [3] };
    const deadOwner = once(() => store.markQueued({ ...deadReceipt, owner: queueOwnerIdentity })).queueOwner!;
    once(() => store.recoverDeadQueueOwner({ ...deadReceipt, deadOwner, recoveryOwner: queueOwnerIdentity }));
    const failed = once(() => store.markExecutionFailure({ updateId: 4, expectedAttemptCount: 0,
      failedAtMs: 1100, failureClass: "synthetic", summary: "synthetic", disposition: "failed", terminalReason: "synthetic" }));
    once(() => store.applyOperatorDisposition({ updateId: 4, failureId: failed.entry.terminalFailureId!, action: "discard" }));
    once(() => store.removeCompleted([5, 6]));
    assert.deepEqual(unserialized(() => store.read()).entries, []);
    failPublication = true;
    assert.throws(() => once(() => store.appendBatch([{ update_id: 7 }])) , (error) => isJournalError(error, "io"));
    failPublication = false;
    assert.deepEqual(once(() => store.appendBatch([{ update_id: 7 }])).addedUpdateIds, [7]);
    assert.equal(existsSync(configPath), false, "Lock-only operations do not create config authority");
  });
});

for (const strict of [false, true]) for (const cursor of [undefined, 20]) {
  test(`Journal refuses a cursor behind resulting custody before publication (strict=${strict}, saved=${cursor})`, async () => {
    await withJournalTempDir(async ({ dir }) => {
      const directory = join(dir, "sessions", "peer");
      const path = join(directory, "journal.0123456789abcdef.work.json");
      await mkdir(directory, { recursive: true });
      const serialize = createTelegramJournalSourceSerialization(() => join(dir, "runtime", "journals.mutex.sqlite"));
      const sourceAccess = { directory, limits: sourceLimits };
      let publications = 0, recoveries = 0;
      const store = createStore(path, { withSourceSerialization: serialize, ...(strict ? { sourceAccess } : {}),
        onPublicationBoundary() { publications++; }, onRecovery() { recoveries++; } });
      store.appendBatch([{ update_id: 20 }], cursor);
      const group = { queueKind: "prompt" as const, receiptId: "keep", sourceUpdateIds: [20] };
      const receipt = { ...group, queueOwner: store.markQueued({ ...group, owner: queueOwnerIdentity }).queueOwner! };
      const observe = () => createStore(path, { sourceAccess, withSourceSerialization: serialize }).inspectQueuedReceipt(receipt);
      const proof = observe();
      assert.deepEqual(proof?.receipt, receipt);
      const before = store.read(), tree = await readJournalFixtureTree(directory);
      publications = 0;
      if (cursor === undefined) {
        // The first cursor must cover the existing tail, even for an empty batch.
        assert.throws(() => store.appendBatch([], 19), e => isJournalError(e, "invalid"));
        assert.throws(() => store.appendBatch([{ update_id: 10 }], 10), e => isJournalError(e, "invalid"));
      } else {
        // Neither the lower sibling nor the new high ID may commit under an inherited cursor.
        assert.throws(() => store.appendBatch([{ update_id: 10 }, { update_id: 20 }, { update_id: 21 }]),
          e => isJournalError(e, "invalid"));
      }
      assert.equal(publications, 0);
      assert.deepEqual(await readJournalFixtureTree(directory), tree);
      assert.deepEqual(observe(), proof);
      assert.deepEqual(createStore(path, { onRecovery() { recoveries++; } }).read(), before);
      assert.equal(recoveries, 0);
      assert.deepEqual(store.appendBatch([{ update_id: 20 }]).duplicateUpdateIds, [20]);
      assert.deepEqual(store.appendBatch([{ update_id: 10 }]).addedUpdateIds, [10]);
      assert.equal(store.readPollingCursor(), cursor);
      assert.deepEqual(store.appendBatch([{ update_id: 21 }], 21).addedUpdateIds, [21]);
      assert.equal(store.readPollingCursor(), 21);
      assert.deepEqual(observe(), proof);
    });
  });
}

for (const version of [1, 2] as const) test(`Live v${version} publication refuses generated attempt overflow before writing`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    let publications = 0;
    const store = createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: journalSerialization,
      ...(version === 2 ? { withPairingAdmission: <T>(publish: (excluded: boolean) => T) =>
        journalSerialization(() => publish(false)) } : {}),
      onPublicationBoundary() { publications++; } });
    await writeFile(path, JSON.stringify({ version, profile: "work", botIdentity: identity,
      acceptedThroughUpdateId: 1, entries: [{ updateId: 1, update: { update_id: 1 }, admittedAtMs: 1,
        state: "retry-wait", nextRetryAtMs: 2,
        ...(version === 2 ? { preApprovalExcluded: false } : {}),
        failure: { attemptCount: Number.MAX_SAFE_INTEGER - 1, failedAtMs: 1,
          failureClass: "synthetic", summary: "synthetic" } }] }));
    assert.equal(store.read().entries[0]?.failure?.attemptCount, Number.MAX_SAFE_INTEGER - 1);
    const failure = { updateId: 1, failedAtMs: 3, nextRetryAtMs: 4,
      failureClass: "synthetic", summary: "synthetic", disposition: "retry-wait" as const };
    store.markExecutionFailure({ ...failure, expectedAttemptCount: Number.MAX_SAFE_INTEGER - 1 });
    const before = store.read();
    assert.equal(before.entries[0]?.failure?.attemptCount, Number.MAX_SAFE_INTEGER);
    const segmentPath = join(`${path}.segments`, "0000000000000001.json");
    const snapshotBytes = await readFile(path);
    const segmentBytes = await readFile(segmentPath);
    publications = 0;
    assert.throws(() => store.markExecutionFailure({ ...failure, expectedAttemptCount: Number.MAX_SAFE_INTEGER }),
      TelegramUpdateJournalError);
    assert.equal(publications, 0);
    assert.deepEqual(await readFile(path), snapshotBytes);
    assert.deepEqual(await readFile(segmentPath), segmentBytes);
    assert.deepEqual(await readdir(`${path}.segments`), ["0000000000000001.json"]);
    assert.deepEqual(store.read(), before);
    assert.equal(isJournalFamilyHeld(path), false);
    assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
    assert.deepEqual(store.removeCompleted([1]).removedUpdateIds, [1]);
    assert.deepEqual(store.read().entries, []);
  });
});

test("Live source refuses references and retained authority before journal staging", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    assert.throws(() => createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits } }), /requires source serialization/);
    const options = { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization,
      onRecovery() { assert.fail("Strict access must not recover"); }, onPublicationBoundary() { assert.fail("Invalid source must not publish"); } };
    const original = fs.mkdtempSync;
    const rejected = (store: ReturnType<typeof createStore>) => {
      fs.mkdtempSync = ((...args: Parameters<typeof fs.mkdtempSync>) => {
        assert.equal(String(args[0]).includes("inbox"), false, "Source rejection precedes journal transaction staging");
        return Reflect.apply(original, fs, args);
      }) as typeof fs.mkdtempSync;
      syncBuiltinESMExports();
      try {
        for (const method of Object.keys(store) as (keyof typeof store)[]) {
          if (method === "routingInputs") continue;
          assert.throws(() => method === "appendBatch" ? store.appendBatch([{ update_id: 1 }])
            : method === "recordLowCursorStop" ? store.recordLowCursorStop({ savedCursor: 2, first: 1, last: 1, count: 1, isCurrent: () => true })
            : (store[method] as (input: never) => unknown)({} as never), (error) => error instanceof TelegramUpdateJournalError);
        }
        for (const method of ["arm", "select"] as const) assert.throws(() => store.routingInputs![method]({} as never), error => error instanceof TelegramUpdateJournalError);
        assert.throws(() => store.routingInputs!.expire({ journalBindingKey: "fixture", operatorUserId: 7, isCurrent: () => true,
          entry: { updateId: 1, update: { update_id: 1 }, admittedAtMs: 0, state: "pending",
            routingInput: { operatorUserId: 7, publishedAtMs: 0, expiresAtMs: TELEGRAM_ROUTING_INPUT_TTL_MS, phase: "waiting" } } }), error => error instanceof TelegramUpdateJournalError);
      } finally { fs.mkdtempSync = original; syncBuiltinESMExports(); }
    };
    for (const [directory, reference] of [[dir, "relative/inbox.json"], [join(dir, "approved"), path],
      [join(dir, "missing"), join(dir, "missing/inbox.json")], [dir, join(dir, "missing/inbox.json")]]) {
      rejected(createStore(reference!, { ...options, sourceAccess: { directory: directory!, limits: sourceLimits } }));
      assert.equal(existsSync(join(dir, "missing")), false);
    }
    const valid = { version: 1, profile: "work", botIdentity: identity, entries: [] };
    for (const value of ["{", JSON.stringify({ ...valid, profile: "foreign" }), JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, botIdentity: { ...identity, tokenSha256: "b".repeat(64) } }),
      JSON.stringify({ ...valid, botIdentity: { tokenSha256: identity.tokenSha256 } })]) {
      await writeFile(path, value);
      rejected(createStore(path, options));
      assert.equal(await readFile(path, "utf8"), value);
      assert.deepEqual((await readdir(dir)).sort(), ["inbox.work.json", "journals.mutex.sqlite"]);
    }
  });
});

test("Live source logical revision bytes and physical publication limits are independent and captured", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    const access = { directory: dir, limits: { ...sourceLimits } };
    const options = { sourceAccess: access, withSourceSerialization: journalSerialization };
    const store = createStore(path, options);
    access.directory = join(dir, "missing");
    access.limits.maxFiles = 1;
    store.appendBatch([{ update_id: 1 }]);
    const published = store.appendBatch([{ update_id: 2 }]);
    const input = { directory: dir, path, profile: "work", botIdentity: identity, limits: sourceLimits, version: 1 as const };
    const evidence = readTelegramUpdateJournalSource(input);
    assert.equal(evidence.kind, "present");
    if (evidence.kind !== "present") return;
    const logical = Buffer.byteLength(`${JSON.stringify(evidence.file, null, 2)}\n`);
    assert.equal(published.serializedBytes, logical);
    assert.equal(store.read().serializedBytes, logical);
    assert.ok(evidence.accounting.bytes > logical);
    const before = await readFile(join(`${path}.segments`, "0000000000000001.json"), "utf8");
    for (const limits of [
      { ...sourceLimits, maxFiles: evidence.accounting.files },
      { ...sourceLimits, maxBytes: evidence.accounting.bytes },
      { ...sourceLimits, maxWork: evidence.accounting.work },
      { ...sourceLimits, maxEntries: 2 },
    ]) {
      const bounded = createStore(path, { ...options, sourceAccess: { directory: dir, limits } });
      assert.equal(bounded.read().entries.length, 2);
      assert.throws(() => bounded.appendBatch([{ update_id: 3 }]), (error) => isJournalError(error, "capacity"));
      assert.equal(existsSync(join(`${path}.segments`, "0000000000000002.json")), false);
      assert.equal(isJournalFamilyHeld(path), false);
      assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
      assert.equal(await readFile(join(`${path}.segments`, "0000000000000001.json"), "utf8"), before);
    }
    assert.equal(createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: journalSerialization, maxBytes: logical }).read().serializedBytes, logical);
    assert.throws(() => createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: journalSerialization, maxBytes: logical - 1 }).read(), (error) => isJournalError(error, "capacity"));
    assert.deepEqual(store.appendBatch([{ update_id: 3 }]).addedUpdateIds, [3]);
  });
});

for (const version of [1, 2] as const) for (const interruption of ["none", "snapshot", "cleanup"] as const) {
  test(`Live compaction preserves receipt scope and redundant identity witness (v${version}, ${interruption})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const tokenOnly = { tokenSha256: identity.tokenSha256 };
      const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
      let interrupt = false;
      const options: TelegramUpdateJournalStoreOptions = { path, profileName: "work", botIdentity: tokenOnly,
        getNowMs: () => 1000, sourceAccess: { directory: dir, limits: sourceLimits },
        withSourceSerialization: journalSerialization,
        ...(version === 2 ? { withPairingAdmission: <T>(publish: (excluded: boolean) => T) => withTelegramFileTransaction(join(dir, "telegram.json.transaction"), () => publish(false)) } : {}),
        onPublicationBoundary(boundary, publicationPath) {
          if (interrupt && interruption === "snapshot" && publicationPath === path && boundary === "after-write-before-rename") {
            throw new Error("Synthetic snapshot interruption");
          }
        } };
      const store = createTelegramUpdateJournalStore(options);
      store.appendBatch([{ update_id: 1 }], 1);
      const receipt = { queueKind: "prompt" as const, receiptId: "retained", sourceUpdateIds: [1] };
      const owner = store.markQueued({ ...receipt, owner: queueOwnerIdentity }).queueOwner!;
      const input = { directory: dir, path, profile: "work", botIdentity: tokenOnly, version, limits: sourceLimits };
      const scope = createTelegramUpdateJournalReceiptScope({ profileName: "work", botIdentity: tokenOnly });
      const snapshot = store.read();
      const file = { version, revision: 1, profile: "work", botIdentity: tokenOnly,
        acceptedThroughUpdateId: 1, entries: snapshot.entries };
      await writeFile(path, `${JSON.stringify(file, null, 2)}\n`);
      const witnessPath = join(`${path}.segments`, "0000000000000001.json");
      const witness = JSON.parse(await readFile(witnessPath, "utf8"));
      witness.botIdentity.botId = 42;
      await writeFile(witnessPath, JSON.stringify(witness));
      for (let revision = 2; revision <= 256; revision++) {
        await writeFile(join(`${path}.segments`, `${String(revision).padStart(16, "0")}.json`), JSON.stringify({
          version, revision, previousRevision: revision - 1, profile: "work", botIdentity: tokenOnly,
          acceptedThroughUpdateId: revision, upsertedEntries: [], removedUpdateIds: [],
        }));
      }
      const acquired = readTelegramUpdateJournalSource(input);
      assert.equal(acquired.kind, "present");
      if (acquired.kind !== "present") return;
      assert.equal(acquired.knownBotId, 42);
      assert.deepEqual(acquired.file.botIdentity, tokenOnly);
      if (version === 1 && interruption === "none") {
        const nextSegment = { version, revision: 257, previousRevision: 256, profile: "work", botIdentity: tokenOnly,
          upsertedEntries: [], removedUpdateIds: [], acceptedThroughUpdateId: 257 };
        const segmentBytes = Buffer.byteLength(`${JSON.stringify(nextSegment, null, 2)}\n`);
        const bounded = createTelegramUpdateJournalStore({ ...options,
          sourceAccess: { directory: dir, limits: { ...sourceLimits, maxBytes: acquired.accounting.bytes + segmentBytes } },
          onPublicationBoundary() { assert.fail("Snapshot cleanup residue capacity must be checked before segment publication"); } });
        assert.throws(() => bounded.appendBatch([], 257), (error) => isJournalError(error, "capacity"));
        assert.equal(existsSync(join(`${path}.segments`, "0000000000000257.json")), false);
        assert.deepEqual(readTelegramUpdateJournalSource(input), acquired);
      }
      const originalUnlink = fs.unlinkSync;
      if (interruption === "cleanup") {
        fs.unlinkSync = ((target: fs.PathLike) => {
          if (String(target).startsWith(`${path}.segments${sep}`)) throw new Error("Synthetic cleanup refusal");
          return originalUnlink(target);
        }) as typeof fs.unlinkSync;
        syncBuiltinESMExports();
      }
      interrupt = true;
      try {
        if (interruption === "snapshot") assert.throws(() => store.appendBatch([], 257), (error) => isJournalError(error, "io"));
        else {
          const result = store.appendBatch([], 257);
          const after = readTelegramUpdateJournalSource(input);
          assert.equal(after.kind, "present");
          if (after.kind === "present") assert.equal(result.serializedBytes, Buffer.byteLength(`${JSON.stringify(after.file, null, 2)}\n`));
        }
      } finally { fs.unlinkSync = originalUnlink; syncBuiltinESMExports(); interrupt = false; }
      const after = readTelegramUpdateJournalSource(input);
      assert.equal(after.kind, "present");
      if (after.kind !== "present") return;
      assert.equal(after.file.revision, 257);
      assert.equal(after.knownBotId, 42);
      assert.deepEqual(after.file.botIdentity, tokenOnly);
      assert.equal(createTelegramUpdateJournalReceiptScope({ profileName: "work", botIdentity: after.file.botIdentity }), scope);
      assert.deepEqual(after.file.entries[0]?.queueOwner, owner);
      if (version === 2) assert.equal(after.file.entries[0]?.preApprovalExcluded, false);
      assert.equal(existsSync(witnessPath), true);
      assert.equal((await readdir(`${path}.segments`)).length, interruption === "none" ? 1 : 257);
      assert.throws(() => readTelegramUpdateJournalSource({ ...input, botIdentity: { ...tokenOnly, botId: 99 } }),
        (error) => isJournalError(error, "identity-mismatch"));
      if (interruption === "snapshot") store.appendBatch([], 258);
      assert.throws(() => store.completeQueued([{ ...receipt, queueOwner: { ...owner, acquisitionId: "wrong" } }]),
        (error) => isJournalError(error, "conflict"));
      assert.deepEqual(store.completeQueued([{ ...receipt, queueOwner: owner }]).removedUpdateIds, [1]);
      assert.deepEqual(store.read().botIdentity, tokenOnly);
      assert.equal(existsSync(witnessPath), true);
    });
  });
}

test("Live exact accepted receipts survive current config credential changes without adopting them", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const configPath = join(dir, "telegram.json");
    await writeFile(configPath, JSON.stringify({ profiles: { work: { botToken: "123:journal-secret", allowedUserId: 7 } } }));
    const config = createTelegramConfigStore({ agentDir: dir, configPath });
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    await config.load();
    config.activateProfile("work");
    const options = { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization,
      withPairedAdmission: <T>(_updates: readonly unknown[], publish: () => T) =>
        config.withPairedUserAdmission("work", identity.tokenSha256, 7, publish) };
    const store = createStore(path, options);
    store.appendBatch([{ update_id: 1 }]);
    const receipt = { queueKind: "prompt" as const, receiptId: "old-authority", sourceUpdateIds: [1] };
    const owner = store.markQueued({ ...receipt, owner: queueOwnerIdentity }).queueOwner!;
    const changedConfig = JSON.stringify({ profiles: { work: { botToken: "synthetic-rotated", allowedUserId: 99 } } });
    await writeFile(configPath, changedConfig);
    assert.throws(() => store.appendBatch([{ update_id: 2 }]));
    assert.throws(() => store.completeQueued([{ ...receipt, queueOwner: { ...owner, acquisitionId: "wrong" } }]),
      (error) => isJournalError(error, "conflict"));
    assert.deepEqual(store.completeQueued([{ ...receipt, queueOwner: owner }]).removedUpdateIds, [1]);
    assert.deepEqual(store.read().botIdentity, identity);
    assert.equal(await readFile(configPath, "utf8"), changedConfig);
    const rotated = createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity: { ...identity, tokenSha256: "c".repeat(64) },
      sourceAccess: options.sourceAccess, withSourceSerialization: journalSerialization });
    assert.throws(() => rotated.read(), (error) => isJournalError(error, "identity-mismatch"));
  });
});

test("Live consumption and publication do not return to ordinary journal scans", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    const store = createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization });
    const originalRead = fs.readFileSync;
    const originalCensus = fs.readdirSync;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === path) throw new Error("Ordinary snapshot read is not source consumption");
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readFileSync;
    fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]) === `${path}.segments`) throw new Error("Ordinary unbounded segment census");
      return Reflect.apply(originalCensus, fs, args);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    try {
      assert.equal(store.read().exists, false);
      store.appendBatch([{ update_id: 1 }]);
      store.appendBatch([{ update_id: 2 }]);
      store.removeCompleted([1]);
      assert.deepEqual(store.read().entries.map((entry) => entry.updateId), [2]);
      assert.throws(() => createStore(path).read(), (error) => isJournalError(error, "io"));
    } finally { fs.readFileSync = originalRead; fs.readdirSync = originalCensus; syncBuiltinESMExports(); }
  });
});

for (const [lifetime, phase] of [
  ["process", "initial-staged"], ["process", "before-write"],
  ["process", "after-write-before-rename"], ["process", "renamed"],
  ["worker", "after-write-before-rename"], ["worker", "renamed"],
  ["process", "retained-staged"], ["worker", "retained-staged"],
] as const) {
  test(`Session journal crash leaves only committed evidence (${lifetime}/${phase})`, async () => {
    await withJournalTempDir(async ({ dir }) => {
      const session = join(dir, "sessions", "probe"), path = join(session, "inbox.work.json");
      const runtime = join(dir, "runtime"), guard = join(runtime, "journals.mutex.sqlite");
      const initial = phase === "initial-staged", committed = phase === "renamed", retaining = phase === "retained-staged";
      const target = initial ? path : join(`${path}.segments`, "0000000000000002.json");
      await mkdir(session, { recursive: true, mode: 0o700 });
      const seed = createStore(path);
      if (!initial) {
        seed.appendBatch([{ update_id: 1 }], 1);
        seed.markQueued({ queueKind: "prompt", receiptId: "keep", sourceUpdateIds: [1], owner: queueOwnerIdentity });
        if (retaining) seed.appendBatch([{ update_id: 2 }], 2);
      }
      const before = seed.read();
      const script = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { parentPort } from "node:worker_threads";
        import { createTelegramJournalSourceSerialization, createTelegramUpdateJournalBindingKey, createTelegramUpdateJournalStore } from ${JSON.stringify(new URL(lifetime === "worker" ? "../dist/lib/journal.js" : "../lib/journal.ts", import.meta.url).href)};
        const target = ${JSON.stringify(target)}, phase = ${JSON.stringify(phase)};
        function halt() {
          if (!parentPort) process.exit(73);
          parentPort.postMessage(phase);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
          throw new Error("Journal crash fixture outlived its test");
        }
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          rename(from, to);
          if (phase === "renamed" && to === target) halt();
        };
        syncBuiltinESMExports();
        const store = createTelegramUpdateJournalStore({ path: ${JSON.stringify(path)}, profileName: "work", botIdentity: ${JSON.stringify(identity)},
          sourceAccess: { directory: ${JSON.stringify(session)}, limits: ${JSON.stringify(sourceLimits)} },
          withSourceSerialization: createTelegramJournalSourceSerialization(() => ${JSON.stringify(guard)}),
          onPublicationBoundary(boundary, to) {
            if (phase === "retained-staged") {
              if (to.startsWith(${JSON.stringify(`${path}.retained${sep}`)}) && boundary === "after-write-before-rename") halt();
            } else if (to === target && boundary === (phase === "initial-staged" ? "after-write-before-rename" : phase)) halt();
          } });
        if (phase === "retained-staged") {
          const journalBindingKey = createTelegramUpdateJournalBindingKey({ path: ${JSON.stringify(path)}, profileName: "work", botIdentity: ${JSON.stringify(identity)} });
          store.abandonPending({ journalBindingKey, entry: store.read().entries[1], operatorAuthorityId: "fixture-owner", isCurrent: () => true });
        } else store.appendBatch([{ update_id: 2 }], 2);
        process.exit(74);
      `;
      if (lifetime === "worker") {
        const { Worker } = await import("node:worker_threads");
        const { once } = await import("node:events");
        const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), { execArgv: [] });
        try {
          assert.deepEqual(await once(worker, "message", { signal: AbortSignal.timeout(8000) }), [phase]);
          for (const mutex of [guard, getTelegramJournalFamilyMutexPath(path)]) {
            assert.deepEqual(tryTelegramSqliteTransaction(mutex, () => assert.fail("Publication already holds the mutex")), { acquired: false });
          }
        } finally { assert.equal(await worker.terminate(), 1); }
      } else {
        const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script],
          { encoding: "utf8", timeout: 10000 });
        assert.equal(child.error, undefined);
        assert.equal(child.status, 73, child.stderr);
      }
      const census = inspectTelegramSessionJournalNamespace({ directory: dir, profile: "work", pollingPath: path,
        botIdentity: identity, limits: { ...sourceLimits, maxDirectoryEntries: 100 } });
      assert.equal(census.sources.length, 1);
      const evidence = census.sources[0]!.evidence;
      assert.equal(evidence.kind, initial ? "absent" : "present");
      if (evidence.kind === "present") {
        assert.deepEqual(evidence.file.entries[0], before.entries[0]);
        assert.equal(evidence.file.revision, committed ? 2 : before.revision);
        assert.equal(evidence.file.acceptedThroughUpdateId, committed ? 2 : before.acceptedThroughUpdateId);
        if (committed) assert.deepEqual(evidence.file.entries.map(e => [e.updateId, e.state]), [[1, "queued"], [2, "pending"]]);
        else assert.deepEqual(evidence.file.entries, before.entries);
      }
      if (retaining) {
        assert.deepEqual(await readdir(`${path}.retained`), []);
        assert.equal(census.retainedInputs?.length ?? 0, 0, "Staged bytes are not a retained original");
      }
      const leftovers = (await readdir(session)).filter(name => name.endsWith(".tmp"));
      assert.equal(leftovers.length, retaining || initial || phase === "after-write-before-rename" ? 1 : 0);
      if (leftovers.length) {
        const file = await stat(join(session, leftovers[0]!));
        assert.equal(file.dev, (await stat(dirname(target))).dev);
        if (process.platform !== "win32") assert.equal(file.mode & 0o777, 0o600);
        assert.deepEqual(discoverTelegramSessionJournalPaths({ directory: dir, profileName: "work" }),
          { complete: true, paths: [] }, "Polling and staging files are not recipient references");
      }
      const family = getTelegramJournalFamilyMutexPath(path);
      assert.deepEqual(tryTelegramSqliteTransaction(guard, () => tryTelegramSqliteTransaction(family, () => true)),
        { acquired: true, result: { acquired: true, result: true } },
        "Exit releases both guards without reconstructing the journal");
    });
  });
}

for (const held of ["family", "source-and-family"] as const)
test(`Journal mutexes exclude another process until native Worker exit (${held})`, async () => {
  await withJournalTempDir(async ({ dir }) => {
    const { Worker } = await import("node:worker_threads");
    const { once } = await import("node:events");
    const session = join(dir, "sessions", "host");
    const path = join(session, "inbox.work.json"), siblingPath = join(dir, "sessions", "peer", "inbox.work.json");
    const journal = createStore(path);
    journal.appendBatch([{ update_id: 1 }], 1);
    journal.markQueued({ queueKind: "prompt", receiptId: "keep", sourceUpdateIds: [1], owner: queueOwnerIdentity });
    const queued = journal.read().entries[0];
    const mutex = getTelegramJournalFamilyMutexPath(path), inode = (await stat(mutex, { bigint: true })).ino;
    const source = getTelegramJournalSourceMutexPath(join(dir, "runtime")), sourceInode = (await stat(source, { bigint: true })).ino;
    const independent = join(dir, "independent", "inbox.work.json");
    createTelegramJournalSourceSerialization(() => source)(() => withTelegramJournalFamilyTransaction(siblingPath, () => {}));
    const probes = { source, family: mutex, siblingFamily: getTelegramJournalFamilyMutexPath(siblingPath),
      independentSource: getTelegramJournalSourceMutexPath(join(dirname(independent), "runtime")) };
    const probe = async (expected: { source: boolean; family: boolean }) => {
      const peer = await runNodeEval(`
        import { lstatSync } from "node:fs";
        import { DatabaseSync } from "node:sqlite";
        const acquired = {};
        for (const [resource, path] of Object.entries(${JSON.stringify(probes)})) {
          if (!lstatSync(path).isFile()) throw new Error("Missing fixture mutex: " + resource);
          const db = new DatabaseSync(path);
          try {
            db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
            acquired[resource] = true;
          } catch (error) {
            if (error.errcode !== 5) throw error;
            acquired[resource] = false;
          } finally { db.close(); }
        }
        console.log(JSON.stringify(acquired));
      `, { timeoutMs: 8_000 });
      assert.equal(peer.code, 0, peer.stderr);
      assert.deepEqual(JSON.parse(peer.stdout), { ...expected, siblingFamily: true, independentSource: true });
    };
    const fixture = `
      import { parentPort, workerData } from "node:worker_threads";
      import { createTelegramJournalSourceSerialization } from ${JSON.stringify(new URL("../dist/lib/journal.js", import.meta.url).href)};
      import { tryTelegramSqliteTransaction } from ${JSON.stringify(new URL("../dist/lib/locks.js", import.meta.url).href)};
      const holdFamily = () => tryTelegramSqliteTransaction(workerData.mutex, () => {
        parentPort.postMessage("held");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        throw new Error("fixture exceeded its lifetime");
      });
      if (workerData.source) createTelegramJournalSourceSerialization(() => workerData.source)(holdFamily);
      else holdFamily();`;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(fixture)}`), {
      workerData: { mutex, source: held === "source-and-family" ? source : undefined }, execArgv: [],
    });
    try {
      assert.deepEqual(await once(worker, "message", { signal: AbortSignal.timeout(8_000) }), ["held"]);
      assert.equal(tryTelegramSqliteTransaction(mutex, () => assert.fail("Family mutex was already held")).acquired, false);
      const expectedMutex = held === "source-and-family" ? source : mutex;
      const refused = (error: unknown) => error instanceof Error && error.cause instanceof TelegramFileTransactionBusyError && error.cause.message.endsWith(expectedMutex);
      assert.throws(() => journal.appendBatch([{ update_id: 2 }], 2), refused);
      if (held === "source-and-family")
        assert.throws(() => createStore(siblingPath).appendBatch([{ update_id: 3 }], 3), refused);
      else assert.deepEqual(createStore(siblingPath).appendBatch([{ update_id: 3 }], 3).addedUpdateIds, [3]);
      assert.deepEqual(createStore(independent).appendBatch([{ update_id: 4 }], 4).addedUpdateIds, [4]);
      // Same-process SQLite refusals do not prove that the OS lock survived those descriptor closes.
      await probe({ source: held === "family", family: false });
      assert.notEqual(worker.threadId, -1, "Worker must still be holding the transaction");
    } finally { assert.equal(await worker.terminate(), 1); }
    await probe({ source: true, family: true });
    if (held === "source-and-family") assert.deepEqual(createStore(siblingPath).appendBatch([{ update_id: 3 }], 3).addedUpdateIds, [3]);
    const census = inspectTelegramSessionJournalNamespace({ directory: dir, profile: "work", pollingPath: path, botIdentity: identity,
      limits: { ...sourceLimits, maxDirectoryEntries: 100 } });
    assert.equal(census.sources.length, 2);
    assert.deepEqual(journal.read().entries, [queued]);
    assert.deepEqual(journal.appendBatch([{ update_id: 2 }], 2).addedUpdateIds, [2]);
    assert.equal((await stat(mutex, { bigint: true })).ino, inode);
    assert.equal((await stat(source, { bigint: true })).ino, sourceInode);
  });
});

test("Journal entry reports each contended guard once within one phase", async t => {
  const waits: string[] = [];
  let attempts = 0, commits = 0;
  t.mock.method(performance, "now", () => attempts ? 60 : 0);
  await runTelegramJournalStatePhase(run => {
    if (++attempts <= 2 || attempts === 5) throw new TelegramFileTransactionBusyError("state");
    return run();
  }, () => true, () => {
    if (attempts < 6) throw new TelegramJournalSourceBusyError("source");
    commits++;
  }, guard => waits.push(guard));
  assert.deepEqual(waits, ["state", "source"]);
  assert.equal(commits, 1);
});

test("Delayed journal publication prepares outside State before consumers and cannot replay on preparation failure", async () => {
  const events: string[] = [];
  let held = false, attempts = 0;
  const phase = runTelegramJournalStatePhase(operation => {
    held = true;
    try { return operation(); } finally { held = false; }
  }, () => true, () => {
    if (!attempts++) throw new TelegramJournalSourceBusyError("source");
    events.push("publish");
    queueMicrotask(() => events.push("consume"));
    return 102;
  }, undefined, cursor => {
    assert.equal(held, false);
    events.push(`prepare:${cursor}`);
    throw new TelegramJournalSourceBusyError("after publication");
  });
  assert.ok(phase instanceof Promise);
  await assert.rejects(phase, TelegramJournalSourceBusyError);
  assert.deepEqual(events, ["publish", "prepare:102", "consume"]);
  assert.equal(attempts, 2);
});

for (const scenario of ["poll", "compiled-poll", "lease-lost", "entered-failure"] as const)
test(`Admitted append waits only for the native source mutex (${scenario})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const compiled = scenario === "compiled-poll" || scenario === "entered-failure";
    const J = compiled ? await import("../dist/lib/journal.js") as unknown as typeof import("../lib/journal.ts") : await import("../lib/journal.ts");
    const A = compiled ? await import("../dist/lib/workspace-admission.js") as unknown as typeof import("../lib/workspace-admission.ts") : await import("../lib/workspace-admission.ts");
    const { Worker } = await import("node:worker_threads");
    const { once } = await import("node:events");
    const runtime = join(dir, "runtime"), state = join(runtime, "state.json"), mutex = J.getTelegramJournalSourceMutexPath(runtime);
    const ledger = A.createTelegramWorkspaceAdmissionLedger({ path: state, stateProfile: "work",
      profileKey: A.createTelegramWorkspaceAdmissionProfileKey({ profileName: "work", botToken: "fixture" }),
      owner: { processId: process.pid, processBirthId: getTelegramProcessBirthIdentity(process.pid, "source-wait") } });
    let armed = false, writes = 0, prepares = 0, guardChecks = 0, microtaskSawPreparation: boolean | undefined;
    const enteredFailure = new TelegramFileTransactionBusyError("busy-shaped failure after family entry");
    const releaseErrors: unknown[] = [];
    const store = J.createTelegramUpdateJournalStore({ path, botIdentity: identity, profileName: "work", workspaceAdmission: ledger,
      withSourceSerialization: J.createTelegramJournalSourceSerialization(() => mutex), onPublicationBoundary(stage) {
        if (!armed || stage !== "after-write-before-rename") return;
        writes++;
        queueMicrotask(() => { microtaskSawPreparation = prepares === 1; });
        if (scenario === "entered-failure") throw enteredFailure;
      } });
    store.appendBatch([], 10);
    const before = store.read();
    armed = true;
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const fixture = `
      import { parentPort, workerData } from "node:worker_threads";
      import { createTelegramJournalSourceSerialization } from ${JSON.stringify(new URL("../dist/lib/journal.js", import.meta.url).href)};
      createTelegramJournalSourceSerialization(() => workerData.mutex)(() => {
        parentPort.postMessage("held");
        const latch = new Int32Array(workerData.latch);
        if (Atomics.wait(latch, 0, 0, 10_000) === "timed-out") throw Error("holder never released");
      });`;
    const holder = new Worker(new URL(`data:text/javascript,${encodeURIComponent(fixture)}`), { workerData: { mutex, latch: barrier.buffer }, execArgv: [] });
    const exit = once(holder, "exit");
    void exit.catch(() => undefined);
    const release = () => { Atomics.store(barrier, 0, 1); Atomics.notify(barrier, 0); };
    try {
      assert.deepEqual(await once(holder, "message", { signal: AbortSignal.timeout(8_000) }), ["held"]);
      const retried = Promise.withResolvers<void>();
      const polling = { expectedCursor: 10, cursor: 11, preventRetry() {}, prepare(result: { addedUpdateIds: number[] }) {
        assert.deepEqual(result.addedUpdateIds, [11]);
        assert.equal(tryTelegramSqliteTransaction(mutex, () => true).acquired, true, "Prepare after releasing source");
        prepares++;
      } };
      let settled = false;
      const outcome = store.appendAdmitted!([{ update_id: 11 }], () => true, () => {
        if (++guardChecks >= 5) retried.resolve();
      }, error => releaseErrors.push(error), polling).then(() => ({ ok: true as const }), error => ({ ok: false as const, error }))
        .finally(() => { settled = true; });
      await Promise.race([retried.promise, outcome]);
      assert.equal(settled, false, "Native acquisition refusal must yield without settling or entering append");
      assert.deepEqual(store.read(), before);
      assert.equal(writes, 0);
      const [lease] = ledger.read().leases;
      assert.ok(lease, "The exact admission lease survives the wait");
      assert.equal(withTelegramRuntimeStateTransaction(state, () => true, { attempts: 1 }), true, "No State loan survives the source wait");
      if (scenario === "lease-lost") assert.equal(ledger.releaseAdmission(lease), true);
      release();
      assert.deepEqual(await exit, [0]);
      const result = await outcome;
      if (scenario === "lease-lost") {
        assert.equal(result.ok, false);
        if (!result.ok) assert.match(String(result.error), /leases changed before entry/);
        assert.equal(writes, 0);
        assert.equal(releaseErrors.length, 1);
      } else if (scenario === "entered-failure") {
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.error.cause, enteredFailure, String(result.error));
        assert.equal(writes, 1);
      } else {
        if (!result.ok) throw result.error;
        assert.deepEqual(store.read().entries.map(entry => entry.updateId), [11]);
        assert.equal(store.readPollingCursor(), 11);
        assert.equal(writes, 1);
        assert.equal(microtaskSawPreparation, true, "Prepare must not yield after durable append");
      }
      assert.deepEqual(ledger.read().leases, []);
      if (!result.ok) assert.deepEqual(store.read(), before);
    } finally { release(); await exit; }
  });
});

test("Journal stages in its family folder and refuses unsafe destinations or rename failure", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const destination = `${path}.segments`;
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }], 1);
    const before = store.read();
    const refuse = () => {
      assert.throws(() => store.appendBatch([{ update_id: 2 }], 2));
      assert.deepEqual(store.read(), before);
    };
    if (process.platform !== "win32") {
      await rm(destination, { recursive: true, force: true });
      await symlink(dir, destination, "dir");
      refuse();
      await rm(destination);
      await mkdir(destination, { mode: 0o700 });
      fs.chmodSync(destination, 0o775);
      refuse();
      fs.chmodSync(destination, 0o755);
    }
    const original = fs.lstatSync;
    let observed = false;
    fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
      const value = Reflect.apply(original, fs, args);
      if (args[0] === destination && typeof value?.dev === "bigint") {
        observed = true;
        value.dev += 1n;
      }
      return value;
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    try { refuse(); } finally { fs.lstatSync = original; syncBuiltinESMExports(); }
    assert.ok(observed);

    const rename = fs.renameSync;
    let attempts = 0;
    fs.renameSync = (from, to) => {
      if (dirname(String(to)) !== destination) return rename(from, to);
      assert.equal(dirname(String(from)), dirname(path));
      attempts++;
      throw Object.assign(new Error("Rename refused"), { code: "EXDEV" });
    };
    syncBuiltinESMExports();
    try { refuse(); } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
    assert.equal(attempts, 1);
    assert.deepEqual(await readdir(destination), []);
    assert.ok(!(await readdir(dirname(path))).some(name => name.endsWith(".tmp")));
    store.appendBatch([{ update_id: 2 }], 2);
    assert.equal(store.read().acceptedThroughUpdateId, 2);
    if (process.platform !== "win32") assert.equal((await stat(destination)).mode & 0o777, 0o755);
  });
});

test("Journal refuses a replaced staged file without publishing or removing the substitute", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const destination = `${path}.segments`;
    let substitute = "";
    const store = createStore(path, {
      onPublicationBoundary(boundary, target) {
        if (boundary !== "after-write-before-rename" || dirname(target) !== destination) return;
        const name = fs.readdirSync(dir).find(name => name.endsWith(".tmp"));
        assert.ok(name);
        substitute = join(dir, name);
        fs.renameSync(substitute, join(dir, "displaced"));
        fs.writeFileSync(substitute, "unrelated", { mode: 0o600 });
      },
    });
    store.appendBatch([{ update_id: 1 }], 1);
    const before = store.read();
    assert.throws(() => store.appendBatch([{ update_id: 2 }], 2), e => isJournalError(e, "conflict"));
    assert.equal(await readFile(substitute, "utf8"), "unrelated");
    assert.deepEqual(store.read(), before);
  });
});

test("Source guard rejection precedes every journal transaction and preserves corrupt/foreign evidence", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const rejection = new Error("synthetic source rejection");
    let gates = 0;
    const store = createStore(path, {
      withSourceSerialization() {
        gates++;
        assert.equal(isJournalFamilyHeld(path), false);
        throw rejection;
      },
      onRecovery() { assert.fail("Recovery before gate"); },
      onPublicationBoundary() { assert.fail("Publication before gate"); },
    });
    const receipt = { queueKind: "prompt" as const, receiptId: "synthetic", sourceUpdateIds: [1] };
    const owner = { ...queueOwnerIdentity, acquisitionId: "synthetic", acquiredAtMs: 1 };
    const handoff = { ...receipt, expectedOwner: owner, recipientOwner: queueOwnerIdentity, handoffToken: "synthetic" };
    const operations = [
      () => store.read(), () => store.appendBatch([{ update_id: 1 }]),
      () => store.markQueued({ ...receipt, owner: queueOwnerIdentity }),
      () => store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0, failedAtMs: 1,
        failureClass: "synthetic", summary: "synthetic", disposition: "failed", terminalReason: "synthetic" }),
      () => store.applyOperatorDisposition({ updateId: 1, failureId: "synthetic", action: "discard" }),
      () => store.offerQueuedHandoff(handoff), () => store.acceptQueuedHandoff(handoff),
      () => store.cancelQueuedHandoff(handoff),
      () => store.completeQueued([{ ...receipt, queueOwner: owner }]),
      () => store.discardQueued({ ...receipt, expectedOwner: owner }),
      () => store.recoverDeadQueueOwner({ ...receipt, deadOwner: owner, recoveryOwner: queueOwnerIdentity }),
      () => store.removeCompleted([1]),
    ];
    const mutex = getTelegramJournalFamilyMutexPath(path);
    const originalRead = fs.readFileSync;
    for (const evidence of ["{", JSON.stringify({ version: 1, profile: "foreign", botIdentity: identity, entries: [] })]) {
      await writeFile(path, evidence);
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        assert.notEqual(String(args[0]), path, "Gate must precede snapshot reads");
        return Reflect.apply(originalRead, fs, args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      try {
        for (const operation of operations) {
          const before = gates;
          assert.throws(operation, (error) => error === rejection);
          assert.equal(gates, before + 1);
          assert.equal(existsSync(mutex), false, "Gate must precede family mutex creation");
        }
      } finally {
        fs.readFileSync = originalRead;
        syncBuiltinESMExports();
      }
      assert.equal(await readFile(path, "utf8"), evidence);
      assert.deepEqual(await readdir(dir), ["inbox.work.json"]);
    }
  });
});

for (const liveSource of [false, true]) test(`Bare v1 source serialization follows Workspace admission and shares canonical input once (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "admission.json"), profileKey: "synthetic",
      owner: { processId: process.pid, processBirthId: `${process.pid}:synthetic` }, getProcessLiveness: () => "alive" });
    let held = false;
    let gates = 0;
    let normalizations = 0;
    const store = createStore(path, {
      ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits } } : {}),
      workspaceAdmission: {
        acquireAdmission(...args) {
          assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
          assert.equal(isJournalFamilyHeld(path), false);
          const result = ledger.acquireAdmission(...args);
          held = true;
          return result;
        },
        releaseAdmission(...args) {
          assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
          assert.equal(isJournalFamilyHeld(path), false);
          held = false;
          return ledger.releaseAdmission(...args);
        },
      },
      withSourceSerialization(operation) {
        gates++;
        assert.equal(held, true);
        assert.equal(isJournalFamilyHeld(path), false);
        assert.ok(ledger.read().leases.some((lease) => lease.scope.kind === "chat" && lease.scope.chatId === 7));
        return journalSerialization(operation);
      },
      onPublicationBoundary() {
        assert.equal(held, true);
        assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), true);
        assert.equal(isJournalFamilyHeld(path), true);
      },
    });
    store.appendBatch([{ update_id: 99, toJSON() { normalizations++; return { update_id: 1, message: { chat: { id: 7 } } }; } }]);
    assert.equal(gates, 1);
    assert.equal(normalizations, 1);
    assert.equal(held, false);
    assert.deepEqual(ledger.read().leases, []);
    const result = createStore(path).read();
    assert.equal(result.version, 1);
    assert.equal(result.entries[0]?.updateId, 1);
    assert.equal(result.entries[0]?.preApprovalExcluded, undefined);
  });
});

for (const liveSource of [false, true]) test(`Rooted namespace contention excludes every store transaction (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const guard = join(dir, "runtime", "journals.mutex.sqlite");
    const journalSerialization = createTelegramJournalSourceSerialization(() => guard);
    const evidence = JSON.stringify({ version: 1, profile: "foreign", botIdentity: identity, entries: [] });
    await writeFile(path, evidence);
    const journalUrl = new URL("../lib/journal.ts", import.meta.url).href;
    const script = `
      import { createTelegramJournalSourceSerialization } from ${JSON.stringify(journalUrl)};
      import { createTelegramUpdateJournalStore } from ${JSON.stringify(journalUrl)};
      import { TelegramFileTransactionBusyError } from ${JSON.stringify(new URL("../lib/locks.ts", import.meta.url).href)};
      const transactionPath = ${JSON.stringify(guard)};
      let refusals = 0;
      const serialize = createTelegramJournalSourceSerialization(() => transactionPath);
      const journalSerialization = Object.assign(run => serialize(run, 'try'), { assertRoot: serialize.assertRoot });
      const store = createTelegramUpdateJournalStore({ path: ${JSON.stringify(path)}, profileName: 'work',
        botIdentity: ${JSON.stringify(identity)}, withSourceSerialization: journalSerialization,
        ${liveSource ? `sourceAccess: ${JSON.stringify({ directory: dir, limits: sourceLimits })},` : ""} });
      const methods = Object.keys(store).flatMap(method => method === 'routingInputs'
        ? Object.keys(store.routingInputs).map(key => 'routingInputs.' + key) : [method]);
      for (const method of methods) {
        try {
          if (method === 'appendBatch') store[method]([{ update_id: 1 }]);
          else if (method === 'recordLowCursorStop') store[method]({ savedCursor: 2, first: 1, last: 1, count: 1, isCurrent: () => true });
          else if (method.startsWith('routingInputs.')) store.routingInputs[method.split('.')[1]](method.endsWith('.expire')
            ? { journalBindingKey: 'fixture', operatorUserId: 7, isCurrent: () => true,
              entry: { updateId: 1, update: { update_id: 1 }, admittedAtMs: 0, state: 'pending',
                routingInput: { operatorUserId: 7, publishedAtMs: 0, expiresAtMs: 3600000, phase: 'waiting' } } } : {});
          else store[method]({});
          throw new Error('Operation bypassed source serialization: ' + method);
        } catch (error) {
          while (error.cause) error = error.cause;
          if (!(error instanceof TelegramFileTransactionBusyError) || !error.message.endsWith(transactionPath)) throw error;
          refusals++;
        }
      }
      console.log(JSON.stringify({ refusals, methods }));
    `;
    journalSerialization(() => {
      const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 60_000 });
      assert.equal(child.error, undefined);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.refusals, result.methods.length, "Each method was refused by the actual source mutex");
      assert.deepEqual(result.methods.sort(), ["read", "readPollingCursor", "readLowCursorStop", "recordLowCursorStop", "completeEmptyProbe", "appendBatch", "abandonPending", "inspectPendingRetention", "markQueued", "markExecutionFailure", "applyOperatorDisposition",
        "offerQueuedHandoff", "acceptQueuedHandoff", "cancelQueuedHandoff", "completeQueued", "completeQueuedExact", "discardQueued", "recoverDeadQueueOwner", "removeCompleted", "removeCompletedExact", "inspectSourceCompletion", "inspectQueuedReceipt", "routingInputs.arm", "routingInputs.select", "routingInputs.expire", "routingInputs.inspectExpiry", "routingInputs.inspectGroupExpiry"].sort());
      assert.equal(fs.readFileSync(path, "utf8"), evidence);
      assert.equal(isJournalFamilyHeld(path), false);
      assert.equal(existsSync(join(dir, "recovery")), false);
    });
    // The same empty foreign snapshot can be rebound after release.
    assert.equal(createStore(path).read().profile, "work");
    assert.notEqual(fs.readFileSync(path, "utf8"), evidence);
  });
});

for (const liveSource of [false, true]) test(`Paired v1 journal holds Workspace/config/journal order and preserves unordered canonical deliveries (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const configPath = join(dir, "telegram.json");
    await writeFile(configPath, JSON.stringify({ profiles: { work: { botToken: "123:journal-secret" } } }));
    const config = createTelegramConfigStore({ agentDir: dir, configPath });
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    await config.load();
    config.activateProfile("work");
    const ledger = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "admission.json"), profileKey: "fixture:work",
      owner: { processId: process.pid, processBirthId: `${process.pid}:paired-v1` }, getProcessLiveness: () => "alive",
    });
    let held = false;
    let current = true;
    let failWrite = false;
    let publications = 0;
    const store = createStore(path, {
      ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits } } : {}),
      workspaceAdmission: {
        acquireAdmission(...args) {
          assert.equal(existsSync(`${configPath}.transaction`), false);
          assert.equal(isJournalFamilyHeld(path), false);
          const lease = ledger.acquireAdmission(...args);
          held = true;
          return lease;
        },
        releaseAdmission(...args) {
          assert.equal(existsSync(`${configPath}.transaction`), false);
          assert.equal(isJournalFamilyHeld(path), false);
          held = false;
          return ledger.releaseAdmission(...args);
        },
      },
      withSourceSerialization: journalSerialization,
      withPairedAdmission(updates, publish) {
        assert.equal(held, true);
        assert.equal(isJournalFamilyHeld(path), false);
        const message = updates[0]?.message as { from?: { id?: number }; chat?: { id?: number } } | undefined;
        const userId = message?.from?.id;
        if (typeof userId !== "number") return { admitted: false };
        assert.ok(ledger.read().leases.some((lease) => lease.scope.kind === "chat" && lease.scope.chatId === message?.chat?.id));
        return config.withPairedUserAdmission("work", identity.tokenSha256, userId, () => {
          assert.equal(config.getAllowedUserId(), userId);
          assert.equal(existsSync(`${configPath}.transaction`), true);
          assert.equal(isJournalFamilyHeld(path), false);
          return publish();
        }, () => { if (!current) throw new Error("fixture stale receiver"); });
      },
      onPublicationBoundary(boundary) {
        assert.equal(held, true);
        assert.equal(existsSync(`${configPath}.transaction`), true);
        assert.equal(isJournalFamilyHeld(path), true);
        publications++;
        if (failWrite && boundary === "after-write-before-rename") throw new Error("fixture failed publication");
      },
    });
    const delivery = (updateId: number, userId = 7) => ({ update_id: updateId, message: { chat: { id: 7 }, from: { id: userId } } });
    assert.throws(() => store.appendBatch([delivery(20)]), (error) => isJournalError(error, "sender-denied"));
    assert.equal(existsSync(path), false);
    assert.equal(config.getAllowedUserId(), undefined);
    assert.equal(held, false);
    const peer = createTelegramConfigStore({ agentDir: dir, configPath });
    await peer.load();
    peer.activateProfile("work");
    await peer.persistAllowedUserId(7);
    let receiverGeneration = 1;
    const capturedGeneration = receiverGeneration;
    const isCurrent = () => {
      assert.equal(held, true);
      assert.ok(ledger.read().leases.some((lease) => lease.operationKind === "journal.append"));
      assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), true);
      assert.equal(isJournalFamilyHeld(path), true);
      return receiverGeneration === capturedGeneration;
    };
    assert.deepEqual(store.appendBatch([delivery(20)], undefined, isCurrent).addedUpdateIds, [20]);
    assert.deepEqual(store.appendBatch([delivery(20)], undefined, isCurrent).duplicateUpdateIds, [20]);
    receiverGeneration++;
    const beforeRefusal = publications;
    for (const id of [40, 20]) {
      assert.throws(() => store.appendBatch([delivery(id)], undefined, isCurrent),
        (error) => isJournalError(error, "conflict"));
      assert.deepEqual(ledger.read().leases, []);
    }
    assert.equal(publications, beforeRefusal);
    assert.deepEqual(store.appendBatch([delivery(10)]).addedUpdateIds, [10]);
    let normalizations = 0;
    store.appendBatch([{
      update_id: 30, message: { chat: { id: 999 }, from: { id: 999 } },
      toJSON() { normalizations++; return delivery(30); },
    }]);
    assert.equal(normalizations, 1, "Authority and publication must share one canonical serialization");
    const snapshot = createStore(path).read();
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.acceptedThroughUpdateId, undefined);
    assert.deepEqual(snapshot.entries.map((entry) => entry.updateId), [10, 20, 30]);
    assert.ok(snapshot.entries.every((entry) => entry.preApprovalExcluded === undefined));
    assert.deepEqual(snapshot.entries[2]!.update, delivery(30));
    const published = publications;
    assert.throws(() => store.appendBatch([delivery(40, 8)]), (error) => isJournalError(error, "sender-denied"));
    current = false;
    assert.throws(() => store.appendBatch([delivery(40)]), /fixture stale receiver/);
    assert.equal(publications, published);
    current = true;
    failWrite = true;
    assert.throws(() => store.appendBatch([delivery(40)]), (error) => isJournalError(error, "io"));
    assert.deepEqual(store.read().entries.map((entry) => entry.updateId), [10, 20, 30]);
    assert.equal(held, false);
    assert.deepEqual(ledger.read().leases, []);
  });
});

test("Paired v1 denial does not read or repair retained journal evidence", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const segmentPath = join(`${path}.segments`, "0000000000000001.json");
    await mkdir(`${path}.segments`);
    await writeFile(path, "{");
    await writeFile(segmentPath, "{}");
    let gates = 0;
    let publications = 0;
    let recoveries = 0;
    const store = createStore(path, {
      withSourceSerialization() { assert.fail("Sender denial must never fall back to lock-only serialization"); },
      withPairedAdmission() { gates++; assert.equal(isJournalFamilyHeld(path), false); return { admitted: false }; },
      onPublicationBoundary: () => { publications++; },
      onRecovery: () => { recoveries++; },
    });
    assert.throws(() => store.appendBatch([{ update_id: 1 }]), (error) => isJournalError(error, "sender-denied"));
    assert.equal(gates, 1);
    assert.equal(publications, 0);
    assert.equal(recoveries, 0);
    assert.equal(await readFile(path, "utf8"), "{");
    assert.equal(await readFile(segmentPath, "utf8"), "{}");
    assert.equal(existsSync(join(dir, "recovery")), false);
    assert.throws(() => store.appendBatch([{ update_id: 2 }, { update_id: 1 }]), (error) => isJournalError(error, "invalid"));
    assert.equal(gates, 1, "Malformed batches must not reach source admission");
  });
});

test("Journal refuses mixed paired-only and exclusion admission modes", async () => {
  await withJournalTempDir(async ({ path }) => {
    assert.throws(() => createStore(path, {
      withPairingAdmission: (publish) => publish(true),
      withPairedAdmission: (_updates, publish) => ({ admitted: true, value: publish() }),
    }), /mutually exclusive/);
    assert.equal(existsSync(path), false);
  });
});

for (const liveSource of [false, true]) test(`Exclusion journal serializes Workspace/config/journal admission and preserves the veto after grant (live=${liveSource})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const configPath = join(dir, "telegram.json");
    await writeFile(configPath, JSON.stringify({ profiles: { work: { botToken: "123:journal-secret" } } }));
    const config = createTelegramConfigStore({ agentDir: dir, configPath });
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    await config.load();
    assert.equal(config.activateProfile("work"), true);
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "admission.json"), profileKey: "fixture:work",
      owner: { processId: process.pid, processBirthId: `${process.pid}:fixture-process` }, getProcessLiveness: () => "alive",
    });
    let workspaceHeld = false;
    let guardedPublications = 0;
    let rejectPublication = false;
    const options: Parameters<typeof createStore>[1] = {
      ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits } } : {}),
      workspaceAdmission: {
        acquireAdmission(...args) {
          assert.equal(existsSync(`${configPath}.transaction`), false);
          assert.equal(isJournalFamilyHeld(path), false);
          const result = admission.acquireAdmission(...args);
          workspaceHeld = true;
          return result;
        },
        releaseAdmission(...args) {
          assert.equal(existsSync(`${configPath}.transaction`), false);
          assert.equal(isJournalFamilyHeld(path), false);
          workspaceHeld = false;
          return admission.releaseAdmission(...args);
        },
      },
      withSourceSerialization: journalSerialization,
      withPairingAdmission(publish) {
        assert.equal(workspaceHeld, true);
        assert.equal(isJournalFamilyHeld(path), false);
        return config.withPairingAdmission("work", identity.tokenSha256, publish);
      },
      onPublicationBoundary(boundary) {
        if (workspaceHeld) {
          assert.equal(existsSync(`${configPath}.transaction`), true);
          assert.equal(isJournalFamilyHeld(path), true);
          guardedPublications++;
        }
        if (rejectPublication && boundary === "after-write-before-rename") throw new Error("fixture publication failure");
      },
    };
    const store = createStore(path, options);
    const first = { update_id: 1, preApprovalExcluded: false, message: { chat: { id: 100 } } };
    const second = { update_id: 2, preApprovalExcluded: true, message: { chat: { id: 100 } } };
    assert.deepEqual(store.appendBatch([first], 1).nonExcludedUpdateIds, []);
    const heldSnapshot = store.read();
    assert.equal(heldSnapshot.version, 2);
    assert.equal(heldSnapshot.entries[0]!.preApprovalExcluded, true);
    await config.persistAllowedUserId(42);
    const admitted = store.appendBatch([first, second], 2);
    assert.deepEqual(admitted.duplicateUpdateIds, [1]);
    assert.deepEqual(admitted.nonExcludedUpdateIds, [2], "Prepared IDs come from journal evidence, not payload flags or current config alone");
    assert.deepEqual(store.read().entries.map((entry) => entry.preApprovalExcluded), [true, false]);
    assert.equal(heldSnapshot.entries[0]!.preApprovalExcluded, true);
    assert.throws(() => store.markQueued({ queueKind: "prompt", receiptId: "excluded", sourceUpdateIds: [2, 1], owner: queueOwnerIdentity }),
      (error) => isJournalError(error, "pairing-evidence"));
    assert.equal(store.read().entries[1]!.state, "pending", "Mixed receipts must fail atomically");
    store.markQueued({ queueKind: "prompt", receiptId: "allowed", sourceUpdateIds: [2], owner: queueOwnerIdentity });
    store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0, failedAtMs: 1100,
      failureClass: "fixture", summary: "fixture", disposition: "retry-wait", nextRetryAtMs: 1200 });
    const failed = store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 1, failedAtMs: 1200,
      failureClass: "fixture", summary: "fixture", disposition: "failed", terminalReason: "fixture" });
    store.applyOperatorDisposition({ updateId: 1, failureId: failed.entry.terminalFailureId!, action: "retry" });
    assert.deepEqual(createStore(path, options).read().entries.map((entry) => entry.preApprovalExcluded), [true, false]);
    store.removeCompleted([1]);
    const replay = store.appendBatch([first], 2);
    assert.deepEqual(replay.addedUpdateIds, [], "Settled pre-approval input must not be re-admitted after grant");
    assert.deepEqual(replay.nonExcludedUpdateIds, [], "Settled input cannot prepare grouping state");
    assert.deepEqual(store.read().entries.map((entry) => entry.updateId), [2]);
    rejectPublication = true;
    assert.throws(() => store.appendBatch([{ update_id: 3 }], 3), (error) => isJournalError(error, "io"));
    assert.equal(store.read().acceptedThroughUpdateId, 2);
    assert.ok(guardedPublications > 0);
    assert.equal(workspaceHeld, false);
    assert.deepEqual(admission.read().leases, []);
    assert.throws(() => store.appendBatch([{ update_id: 3 }]), (error) => isJournalError(error, "pairing-evidence"));
    assert.throws(() => createStore(path).read(), (error) => isJournalError(error, "unsupported-version"));
  });
});

test("Exclusion journal keeps evidence through segment compaction and fresh readers", async () => {
  await withJournalTempDir(async ({ path }) => {
    let excluded = true;
    const options: Parameters<typeof createStore>[1] = { withPairingAdmission: (publish) => publish(excluded) };
    const store = createStore(path, options);
    store.appendBatch([{ update_id: 1 }], 1);
    excluded = false;
    for (let cursor = 2; cursor <= TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT + 1; cursor++) {
      store.appendBatch([], cursor);
    }
    const persisted = JSON.parse(await readFile(path, "utf8"));
    assert.equal(persisted.version, 2);
    assert.equal(persisted.revision, TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT);
    assert.equal(persisted.entries[0].preApprovalExcluded, true);
    assert.equal(createStore(path, options).read().entries[0]!.preApprovalExcluded, true);
  });
});

test("Exclusion journal rejects malformed, changed, resurrected, and legacy evidence without repair", async () => {
  for (const scenario of ["missing-bit", "invalid-bit", "missing-cursor", "changed-bit", "excluded-queue", "resurrected", "invalid-json", "missing-snapshot", "legacy"] as const) {
    await withJournalTempDir(async ({ dir, path }) => {
      let publications = 0;
      let recoveries = 0;
      const options: Parameters<typeof createStore>[1] = {
        withPairingAdmission: (publish) => publish(scenario !== "excluded-queue"),
        onPublicationBoundary: () => { publications++; }, onRecovery: () => { recoveries++; },
      };
      const store = createStore(path, options);
      (scenario === "legacy" ? createStore(path) : store).appendBatch([{ update_id: 1 }], 1);
      let damagedPath = path;
      if (scenario !== "legacy") {
        if (scenario === "excluded-queue") {
          store.markQueued({ queueKind: "prompt", receiptId: "fixture", sourceUpdateIds: [1], owner: queueOwnerIdentity });
          damagedPath = join(`${path}.segments`, "0000000000000001.json");
        } else if (scenario === "resurrected") {
          store.removeCompleted([1]);
          store.appendBatch([{ update_id: 2 }], 2);
          damagedPath = join(`${path}.segments`, "0000000000000002.json");
        } else {
          store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0, failedAtMs: 1100,
            failureClass: "fixture", summary: "fixture", disposition: "retry-wait", nextRetryAtMs: 1200 });
          if (scenario === "changed-bit" || scenario === "invalid-bit") damagedPath = join(`${path}.segments`, "0000000000000001.json");
        }
        const damaged = JSON.parse(await readFile(damagedPath, "utf8"));
        const entry = (damaged.entries ?? damaged.upsertedEntries)[0];
        if (scenario === "missing-bit") delete entry.preApprovalExcluded;
        if (scenario === "invalid-bit") entry.preApprovalExcluded = "false";
        if (scenario === "missing-cursor") delete damaged.acceptedThroughUpdateId;
        if (scenario === "changed-bit") entry.preApprovalExcluded = false;
        if (scenario === "excluded-queue") entry.preApprovalExcluded = true;
        if (scenario === "resurrected") { entry.updateId = 1; entry.update.update_id = 1; entry.preApprovalExcluded = false; }
        await writeFile(damagedPath, scenario === "invalid-json" ? "{" : JSON.stringify(damaged));
      }
      if (scenario === "missing-snapshot") await rm(path);
      const files = [...(existsSync(path) ? [path] : []), ...((await readdir(`${path}.segments`).catch(() => [] as string[])).map((name) => join(`${path}.segments`, name)))];
      const original = await Promise.all(files.map((file) => readFile(file, "utf8")));
      publications = 0;
      const expectedCode = scenario === "legacy" ? "unsupported-version" : scenario === "invalid-json" ? "invalid" : "pairing-evidence";
      assert.throws(() => createStore(path, options).read(), (error) => isJournalError(error, expectedCode), scenario);
      assert.throws(() => store.appendBatch([{ update_id: 3 }], 3), (error) => isJournalError(error, expectedCode), scenario);
      assert.deepEqual(await Promise.all(files.map((file) => readFile(file, "utf8"))), original, scenario);
      assert.equal(publications, 0, scenario);
      assert.equal(recoveries, 0, scenario);
      assert.equal(existsSync(join(dir, "recovery")), false, scenario);
    });
  }
});

test("Workspace protection reads journal evidence without recovery, repair, or publication", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-protection-read-")));
  const path = join(directory, "inbox.json");
  let recoveries = 0;
  const resolveBinding = createTelegramUpdateJournalRuntimeBindingResolver({
    getProfileName: () => undefined, getBotToken: () => "token-a", getBotId: () => 7,
    getJournalPath: () => path, onRecovery() { recoveries++; },
  });
  try {
    const binding = resolveBinding()!;
    const read = binding.readForProtection!;
    assert.deepEqual(read(), { entries: [] });
    assert.equal(existsSync(path), false);
    binding.journal.appendBatch([{ update_id: 1, message: { chat: { id: 7 }, message_thread_id: 42 } }]);
    const before = await readFile(path, "utf8");
    assert.equal(read().entries.length, 1);
    assert.equal(await readFile(path, "utf8"), before);
    binding.journal.removeCompleted([1]);
    assert.deepEqual(read(), { entries: [] });
    await writeFile(path, "{");
    assert.throws(read);
    assert.equal(await readFile(path, "utf8"), "{");
    assert.equal(recoveries, 0);
    assert.equal(existsSync(join(directory, "recovery")), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Update journal runtime binding separates worker and process recovery identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-telegram-journal-binding-"));
  let profileName: string | undefined;
  let botToken: string | undefined;
  let botId: number | undefined;
  const resolveBinding = createTelegramUpdateJournalRuntimeBindingResolver({
    getProfileName: () => profileName,
    getBotToken: () => botToken,
    getBotId: () => botId,
    getJournalPath: (profile) =>
      join(directory, profile ? `inbox.${profile}.json` : "inbox.json"),
    getQueueRuntimeIdentity: () => ({
      instanceId: queueOwnerIdentity.instanceId,
      processId: queueOwnerIdentity.processId,
      processBirthId: queueOwnerIdentity.processBirthId,
    }),
  });
  try {
    assert.equal(resolveBinding(), undefined);
    botToken = "token-a";
    botId = 7;
    const first = resolveBinding()!;
    assert.equal(
      first.recoveryKey,
      createTelegramUpdateJournalBindingKey({
        path: join(directory, "inbox.json"),
        profileName: "default",
        botIdentity: createTelegramUpdateJournalBotIdentity({
          botToken: "token-a",
          botId: 7,
        }),
      }),
    );
    assert.equal(
      getTelegramUpdateJournalBindingPath(first.recoveryKey),
      join(directory, "inbox.json"),
    );
    assert.equal(getTelegramUpdateJournalBindingPath("profile-a"), undefined);
    assert.equal(first.journal.read().profile, "default");
    first.journal.appendBatch([{ update_id: 1 }]);
    assert.throws(
      () =>
        first.journal.markQueued({
          queueKind: "prompt",
          receiptId: "foreign-process",
          sourceUpdateIds: [1],
          owner: {
            ...queueOwnerIdentity,
            processId: process.pid + 1,
            processBirthId: `${process.pid + 1}:foreign`,
          },
        }),
      (error) => isJournalError(error, "conflict"),
    );

    botToken = "token-b";
    const rotated = resolveBinding()!;
    assert.notEqual(rotated.runtimeKey, first.runtimeKey);
    assert.equal(rotated.recoveryKey, first.recoveryKey);

    profileName = "work";
    const named = resolveBinding()!;
    assert.notEqual(named.runtimeKey, rotated.runtimeKey);
    assert.equal(
      named.recoveryKey,
      createTelegramUpdateJournalBindingKey({
        path: join(directory, "inbox.work.json"),
        profileName: "work",
        botIdentity: createTelegramUpdateJournalBotIdentity({
          botToken: "token-b",
          botId: 7,
        }),
      }),
    );
    assert.equal(named.journal.read().profile, "work");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const queueKind of ["prompt", "control"] as const) {
  test(`Historical receipt/completion proofs stay scoped across session replacement (${queueKind})`, async () => {
    await withJournalTempDir(async ({ dir }) => {
      const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
      let sessionId: string | undefined = "session-a";
      const runtimeIdentity = { instanceId: "old-runtime", processId: process.pid, processBirthId: "fixture-birth" };
      const runtime = createTelegramUpdateJournalBindingRuntime({
        base: { getProfileName: () => "work", getBotToken: () => "historical-receipt-token", getBotId: () => 7,
          getQueueRuntimeIdentity: () => runtimeIdentity, withSourceSerialization: journalSerialization },
        getLeaderJournalPath: () => join(dir, "tmp", "tg-0.75.0", "inbox.work.json"),
        getFollowerJournalPath: (key, profileName, sid) => resolveTelegramSessionJournalPath(sid!, key, dir, profileName),
        getActiveFollowerBindingKey: () => "manual:same-process", getActiveFollowerSessionId: () => sessionId,
        isFollowerRegistered: () => true,
      });
      const original = runtime.resolveActive()!;
      original.journal.appendBatch([1, 2].map(update_id => ({ update_id, message: { text: "old-session-custody" } })), 2);
      const group = { queueKind, receiptId: "same-receipt", sourceUpdateIds: [1, 2] };
      const acquired = original.journal.markQueued({ ...group, owner: { ...runtimeIdentity, sessionGeneration: 1 } });
      const receipt = { ...group, queueOwner: acquired.queueOwner! };
      const markers = original.journal.read().entries.map(entry => ({ ...createTelegramUpdateJournalEntryDigest(entry), completionSha256: (entry.updateId === 1 ? "a" : "b").repeat(64) }));
      const expected = original.journal.inspectQueuedReceipt(receipt)!;
      sessionId = "session-b";
      const successor = runtime.resolveActive()!;
      successor.journal.appendBatch([1, 2].map(update_id => ({ update_id, message: { text: "successor-same-IDs" } })), 2);
      successor.journal.markQueued({ ...group, owner: { ...runtimeIdentity, sessionGeneration: 2 } });
      let before = await readJournalFixtureTree(dir);
      const observed = runtime.inspectQueuedReceipt(original.recoveryKey, receipt)!;
      assert.deepEqual(observed, expected);
      observed.receipt.sourceUpdateIds = [...observed.receipt.sourceUpdateIds, 99]; observed.sources[0]!.sourceSha256 = "f".repeat(64);
      assert.deepEqual(runtime.inspectQueuedReceipt(original.recoveryKey, receipt), expected, "Returned proof has no mutable source aliases");
      assert.equal(runtime.inspectQueuedReceipt(successor.recoveryKey, receipt), undefined, "Same hash/IDs/receipt name cannot substitute a new owner");
      assert.equal(runtime.inspectSourceCompletion(original.recoveryKey, markers[0]!), undefined, "Queued presence is not a completion ACK");
      for (const wrong of [{ ...receipt, sourceUpdateIds: [1] }, { ...receipt, queueOwner: { ...receipt.queueOwner, acquisitionId: "foreign" } },
        { ...receipt, queueKind: queueKind === "prompt" ? "control" as const : "prompt" as const }])
        assert.equal(runtime.inspectQueuedReceipt(original.recoveryKey, wrong), undefined);
      assert.throws(() => runtime.inspectQueuedReceipt(original.recoveryKey, { ...receipt, sourceUpdateIds: [2, 1] }), error => isJournalError(error, "invalid"));
      assert.deepEqual(await readJournalFixtureTree(dir), before);
      const recipientOwner = { ...runtimeIdentity, instanceId: "recipient", processId: process.pid + 1, processBirthId: "recipient-birth", sessionGeneration: 1 };
      const handoffToken = createTelegramUpdateQueueHandoffToken();
      original.journal.offerQueuedHandoff({ ...group, expectedOwner: receipt.queueOwner, recipientOwner, handoffToken });
      before = await readJournalFixtureTree(dir);
      assert.equal(runtime.inspectQueuedReceipt(original.recoveryKey, receipt), undefined, "Offered custody is never ordinary readiness evidence");
      assert.deepEqual(await readJournalFixtureTree(dir), before);
      original.journal.cancelQueuedHandoff({ ...group, expectedOwner: receipt.queueOwner, recipientOwner, handoffToken });
      original.journal.completeQueuedExact([receipt], markers);
      sessionId = undefined;
      before = await readJournalFixtureTree(dir);
      assert.deepEqual(runtime.inspectSourceCompletion(original.recoveryKey, markers[0]!), markers[0], "Durable disposal ACK survives a lost caller reply and unprepared replacement");
      assert.equal(runtime.inspectQueuedReceipt(original.recoveryKey, receipt), undefined);
      assert.equal(runtime.inspectSourceCompletion(successor.recoveryKey, markers[0]!), undefined);
      assert.throws(() => runtime.inspectSourceCompletion(original.recoveryKey, { ...markers[0]!, sourceSha256: "f".repeat(64) }), error => isJournalError(error, "conflict"));
      assert.throws(() => runtime.inspectSourceCompletion(original.recoveryKey, { ...markers[0]!, completionSha256: "f".repeat(64) }), error => isJournalError(error, "conflict"));
      assert.equal(runtime.resolveActive(), undefined, "Historical inspection cannot prepare or replay a successor");
      assert.deepEqual(await readJournalFixtureTree(dir), before);
    });
  });
}

test("Peer sweep preserves historical succession evidence until every named successor leaves", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const root = join(dir, "tmp", "tg-0.75.0"), key = "manual:session";
    const path = (session: string) => resolveTelegramSessionJournalPath(session, key, dir, "work");
    const runtime = createTelegramUpdateJournalBindingRuntime({
      base: { getProfileName: () => "work", getBotToken: () => "fixture", getBotId: () => undefined,
        withSourceSerialization: createTelegramJournalSourceSerialization(() => join(root, "runtime", "journals.mutex.sqlite")) },
      getLeaderJournalPath: () => join(root, "inbox.work.json"),
      getFollowerJournalPath: (_, _profile, session) => path(session!),
      getActiveFollowerBindingKey: () => key, getActiveFollowerSessionId: () => "b", isFollowerRegistered: () => true,
    });
    const old = runtime.createRecipientResolver(key, "a")()!;
    old.journal.appendBatch([{ update_id: 1 }, { update_id: 2 }, { update_id: 3 }]);
    // Seed the historical wire values independently of the sweep reader.
    for (const [index, session] of ["b", "c"].entries()) {
      const entry = old.journal.read().entries.find(row => row.updateId === index + 1)!;
      old.journal.abandonPending({ journalBindingKey: old.recoveryKey, entry,
        operatorAuthorityId: "session-successor:" + session, isCurrent: () => true });
    }
    runtime.createRecipientResolver(key, "orphan")()!.journal.appendBatch([{ update_id: 4 }]);
    const before = old.journal.read();
    for (const session of ["b", "c"]) {
      const removed = sweepFromPeer(root, "work", "fixture", [session]);
      if (session === "b") assert.ok(removed.includes(path("orphan")));
      assert.ok(!removed.includes(path("a")));
      assert.deepEqual(old.journal.read(), before);
      assert.equal(runtime.inspectSourceAbandonment(old.recoveryKey, 1)?.operatorAuthorityId, "session-successor:b");
      assert.equal(runtime.inspectSourceAbandonment(old.recoveryKey, 2)?.operatorAuthorityId, "session-successor:c");
    }
    assert.ok(sweepFromPeer(root, "work", "fixture", ["unrelated"]).includes(path("a")));
  });
});

test("Retired session evidence remains inspectable without granting replay on reconnect", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const serialize = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    const key = "manual:retired-follower";
    let sessionId = "session-a", retired = false;
    const compose = () => createTelegramUpdateJournalBindingRuntime({
      base: { getProfileName: () => "work", getBotToken: () => "retired-session-fixture", getBotId: () => 7, withSourceSerialization: serialize },
      getLeaderJournalPath: () => join(dir, "tmp", "tg-0.75.0", "inbox.work.json"),
      getFollowerJournalPath: (bindingKey, profile, sid) => resolveTelegramSessionJournalPath(sid!, bindingKey, dir, profile),
      getActiveFollowerBindingKey: () => key, getActiveFollowerSessionId: () => sessionId, isFollowerRegistered: () => true,
      canReplayFollowerSource: (source) => !(retired && source.sessionId === "session-a"),
    });
    const original = compose();
    original.resolveFollower()!.journal.appendBatch([{ update_id: 7 }]);
    retired = true;
    assert.equal(compose().resolveFollower(), undefined);
    sessionId = "session-b";
    assert.deepEqual(original.resolveFollower()!.journal.read().entries, []);
    assert.equal(original.createRecipientResolver(key, "session-a")()!.journal.read().entries[0]?.updateId, 7,
      "Retirement gates execution even while the old file remains available for exact cleanup");
  });
});

for (const artifact of ["source", "compiled"] as const) for (const withOrigin of [false, true])
for (const state of ["committed", "bot-id-discovery", "uncommitted", "damaged", "linked-ancestor", "lost-snapshot", "unprepared", "profile-drift", "release-drift"] as const) {
  test(`Historical abandonment lookup is exact, read-only and never prepares a successor (${artifact}/${withOrigin}/${state})`, async () => {
    const M = artifact === "source" ? { createTelegramUpdateJournalBindingRuntime, TelegramUpdateJournalError } : await import("../dist/lib/journal.js");
    await withJournalTempDir(async ({ dir }) => {
      let sessionId: string | undefined = "session-a", profile = "work";
      let botId: number | undefined = state === "bot-id-discovery" ? undefined : 7;
      let drift: "before" | "after" | undefined;
      let serializations = 0, recoveries = 0;
      const runtime = M.createTelegramUpdateJournalBindingRuntime({
        base: { getProfileName: () => profile, getBotToken: () => "historical-proof-token", getBotId: () => botId,
          withSourceSerialization(operation) {
            serializations++;
            if (drift === "before") profile = "other";
            const result = operation();
            if (drift === "after") profile = "other";
            return result;
          },
          onRecovery() { recoveries++; } },
        getLeaderJournalPath: profileName => join(dir, "tmp", "tg-0.75.0", `inbox${profileName === "work" ? ".work" : ".other"}.json`),
        getFollowerJournalPath: (key, profileName, sid) => resolveTelegramSessionJournalPath(sid!, key, dir, profileName),
        getActiveFollowerBindingKey: () => "manual:same-process", getActiveFollowerSessionId: () => sessionId,
        isFollowerRegistered: () => true,
      });
      const original = runtime.resolveActive()!, path = getTelegramUpdateJournalBindingPath(original.recoveryKey)!;
      const botIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "historical-proof-token", botId: 7 });
      original.journal.appendBatch([{ update_id: 1, message: { text: "old-session", ...(withOrigin ? {
        message_id: 11, message_thread_id: 99, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false },
      } : {}) } }]);
      const { exists: _exists, serializedBytes: _bytes, ...beforeCancel } = original.journal.read();
      const operatorAuthorityId = withOrigin ? "telegram-owner:7" : "owner:7";
      const cancellation = original.journal.abandonPending({ journalBindingKey: original.recoveryKey, entry: beforeCancel.entries[0]!,
        operatorAuthorityId, isCurrent: () => true });
      sessionId = "session-b"; botId = 7;
      const successor = runtime.resolveActive()!;
      successor.journal.appendBatch([{ update_id: 1, message: { text: "new-session-same-ID" } }]);
      if (state === "uncommitted") {
        await writeFile(path, JSON.stringify(beforeCancel));
        await rm(`${path}.segments`, { recursive: true, force: true });
      } else if (state === "damaged") await writeFile(cancellation.retainedPath, "not-json");
      else if (state === "lost-snapshot") await rm(path);
      else if (state === "unprepared") sessionId = undefined;
      else if (state === "profile-drift") drift = "before";
      else if (state === "release-drift") drift = "after";
      let lookupKey = original.recoveryKey;
      if (state === "linked-ancestor") {
        const linkedDir = join(dirname(dirname(path)), "linked");
        await symlink(dirname(path), linkedDir, "dir");
        lookupKey = createTelegramUpdateJournalBindingKey({ path: join(linkedDir, basename(path)), profileName: "work", botIdentity });
      }
      const before = await readJournalFixtureTree(dir);
      serializations = 0;
      if (state === "damaged" || state === "lost-snapshot" || state === "linked-ancestor")
        assert.throws(() => runtime.inspectSourceAbandonment(lookupKey, 1), error => error instanceof M.TelegramUpdateJournalError && error.code === (state === "damaged" ? "io" : "invalid"));
      else {
        const proof = runtime.inspectSourceAbandonment(original.recoveryKey, 1);
        assert.deepEqual(proof, state === "committed" || state === "bot-id-discovery" || state === "unprepared" ? {
          journalBindingKey: original.recoveryKey, updateId: 1, retainedPath: cancellation.retainedPath, operatorAuthorityId,
          ...(withOrigin ? { originalTarget: { chatId: 7, threadId: 99, messageId: 11,
            sourceSha256: createTelegramUpdateJournalEntryDigest(beforeCancel.entries[0]!).sourceSha256 } } : {}),
        } : undefined);
        if (proof?.originalTarget) assert.ok(Object.isFrozen(proof.originalTarget));
      }
      assert.equal(serializations, 1);
      assert.equal(recoveries, 0);
      if (state === "unprepared") assert.equal(runtime.resolveActive(), undefined, "Historical proof cannot prepare active execution");
      assert.deepEqual(await readJournalFixtureTree(dir), before, "No journal repair, transaction staging, replay or mutation");
      profile = "work"; drift = undefined;
      const calls = serializations;
      for (const candidate of [JSON.stringify({ ...JSON.parse(original.recoveryKey), unknown: true }),
        createTelegramUpdateJournalBindingKey({ path, profileName: "other", botIdentity }),
        createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: { ...botIdentity, botId: 8 } }),
        createTelegramUpdateJournalBindingKey({ path: join(dir, "tmp", "tg-0.75.0", "sessions", "%73ession-a", basename(path)), profileName: "work", botIdentity }),
        createTelegramUpdateJournalBindingKey({ path: join(dir, "tmp", "tg-0.75.0", "recovery", basename(path)), profileName: "work", botIdentity })])
        assert.equal(runtime.inspectSourceAbandonment(candidate, 1), undefined);
      assert.equal(serializations, calls, "Malformed/foreign/out-of-namespace addresses refuse before acquiring or reading");
      assert.deepEqual(await readJournalFixtureTree(dir), before);
    });
  });
}

for (const artifact of ["source", "compiled"] as const)
test(`Historical orphan origin comes only from the bounded native family snapshot (${artifact})`, async () => {
  const M = artifact === "source" ? { createTelegramUpdateJournalBindingRuntime } : await import("../dist/lib/journal.js");
  await withJournalTempDir(async ({ dir, path }) => {
    const serialize = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    let serialDepth = 0;
    const runtime = M.createTelegramUpdateJournalBindingRuntime({ base: {
      getProfileName: () => "work", getBotToken: () => "123:journal-secret", getBotId: () => 42,
      withSourceSerialization(operation) { return serialize(() => { serialDepth++; try { return operation(); } finally { serialDepth--; } }); },
      onRecovery() { assert.fail("Historical origin observation must never repair its source"); },
    }, getRuntimeDir: () => dir, getLeaderJournalPath: () => path, getFollowerJournalPath: () => path,
      getActiveFollowerBindingKey: () => "unused", isFollowerRegistered: () => false });
    const binding = runtime.resolveLeader()!;
    binding.journal.appendBatch([{ update_id: 1, message: { message_id: 11, message_thread_id: 99,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "Private original" } }]);
    const entry = binding.journal.read().entries[0]!;
    const cancellation = binding.journal.abandonPending({ journalBindingKey: binding.recoveryKey,
      entry, operatorAuthorityId: "telegram-owner:7", isCurrent: () => true });
    const before = await readJournalFixtureTree(dir), bytes = await readFile(cancellation.retainedPath, "utf8");
    const originalStat = fs.statSync(cancellation.retainedPath, { bigint: true });
    const references = createTelegramUpdateJournalReferenceRegistry();
    const nativeRead = fs.readFileSync, nativeReadSync = fs.readSync;
    let originalBytesRead = 0;
    fs.readSync = ((fd: number, ...args: unknown[]) => {
      const observed = fs.fstatSync(fd, { bigint: true });
      const result = Reflect.apply(nativeReadSync, fs, [fd, ...args]);
      if (result > 0 && observed.dev === originalStat.dev && observed.ino === originalStat.ino) {
        assert.ok(serialDepth > 0, "The actual family read still holds its source serializer");
        assert.equal(references.list().length, 1, "The caller holds the actual source reference during the bounded read");
        originalBytesRead += result;
      }
      return result;
    }) as typeof fs.readSync;
    fs.readFileSync = ((target: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      assert.notEqual(target, cancellation.retainedPath, "Locator projection must not open a second, unbounded or separately observed archive");
      return Reflect.apply(nativeRead, fs, [target, ...args]);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    let proof: TelegramUpdateJournalAbandonedPendingEvidence | undefined;
    try {
      proof = references.withReference({ referenceClass: "operator-disposition", recoveryKey: binding.recoveryKey },
        () => runtime.inspectSourceAbandonment(binding.recoveryKey, 1));
    } finally { fs.readFileSync = nativeRead; fs.readSync = nativeReadSync; syncBuiltinESMExports(); }
    assert.deepEqual(proof?.originalTarget, { chatId: 7, threadId: 99, messageId: 11,
      sourceSha256: createTelegramUpdateJournalEntryDigest(entry).sourceSha256 });
    assert.equal(originalBytesRead, Buffer.byteLength(bytes), "The original archive is acquired once through its bounded descriptor, not reopened for the locator");
    assert.deepEqual(references.list(), []); assert.equal(serialDepth, 0);
    assert.deepEqual(await readJournalFixtureTree(dir), before, "Observation does not publish, repair or mutate journal/retention bytes");
  });
});

test("Historical chooser expiry proof is body-free, exact-scope and read-only", async () => {
  await withJournalTempDir(async ({ dir }) => {
    let session = "before", now = Date.now();
    const token = "fixture:expiry-proof", profile = "work";
    const identity = createTelegramUpdateJournalBotIdentity({ botToken: token });
    const runtime = createTelegramUpdateJournalBindingRuntime({
      base: { getProfileName: () => profile, getBotToken: () => token, getBotId: () => undefined },
      getLeaderJournalPath: () => join(dir, "tmp", "tg-0.75.0", "inbox.work.json"),
      getFollowerJournalPath: (key, p, sid) => resolveTelegramSessionJournalPath(sid!, key, dir, p),
      getActiveFollowerBindingKey: () => "manual:fixture", getActiveFollowerSessionId: () => session,
      isFollowerRegistered: () => true,
    });
    const binding = runtime.resolveActive()!, path = getTelegramUpdateJournalBindingPath(binding.recoveryKey)!;
    const journal = createTelegramUpdateJournalStore({ path, profileName: profile, botIdentity: identity, getNowMs: () => now });
    journal.appendBatch([{ update_id: 1, message: { text: "expires without archive" } },
      { update_id: 2, message: { text: "independent accepted sibling" } }]);
    const armed = journal.routingInputs!.arm({ entries: journal.read().entries, journalBindingKey: binding.recoveryKey,
      operatorUserId: 7, publishedAtMs: now, isCurrent: () => true });
    now = armed[0]!.routingInput!.expiresAtMs;
    journal.routingInputs!.expire({ entry: armed[0]!, journalBindingKey: binding.recoveryKey, operatorUserId: 7, isCurrent: () => true });
    assert.equal(journal.routingInputs!.inspectGroupExpiry([1, 2]), undefined, "Any live donor source protects the whole cohort");
    // Supplied prior donor disposition; group proof deliberately does not claim recipient completion.
    journal.removeCompleted([2]);
    session = "after";
    const successor = runtime.resolveActive()!;
    successor.journal.appendBatch([{ update_id: 1, message: { text: "independent same-ID source" } }]);
    const before = await readJournalFixtureTree(dir);
    assert.deepEqual(runtime.inspectSourceGroupExpiry(binding.recoveryKey, [1])?.[0], {
      journalBindingKey: binding.recoveryKey, updateId: 1, operatorAuthorityId: "telegram-owner:7",
    });
    assert.equal(runtime.inspectSourceGroupExpiry(successor.recoveryKey, [1]), undefined);
    assert.deepEqual(runtime.inspectSourceGroupExpiry(binding.recoveryKey, [1, 2]), [1, 2].map(updateId => ({
      journalBindingKey: binding.recoveryKey, updateId, operatorAuthorityId: "telegram-owner:7",
    })), "An absent earlier member does not leave a partially acknowledged donor cohort pending forever");
    assert.equal(runtime.inspectSourceGroupExpiry(successor.recoveryKey, [1, 2]), undefined);
    assert.equal(runtime.inspectSourceAbandonment(binding.recoveryKey, 1), undefined, "There is no retained prompt body");
    assert.deepEqual(await readJournalFixtureTree(dir), before, "Proof lookup neither prepares nor repairs storage");
  });
});

test("Session-aware journal bindings keep the same recipient's sessions separate and refuse missing preparation", async () => {
  await withJournalTempDir(async ({ dir }) => {
    let sessionId: string | undefined;
    let follower = true;
    let pathCalls = 0;
    const runtime = createTelegramUpdateJournalBindingRuntime({
      base: { getProfileName: () => "work", getBotToken: () => "synthetic-session-token", getBotId: () => 7 },
      getLeaderJournalPath: () => join(dir, "inbox.work.json"),
      getFollowerJournalPath(bindingKey, profileName, recipientSessionId) {
        pathCalls++;
        return recipientSessionId === undefined ? join(dir, `legacy-${bindingKey}.json`)
          : resolveTelegramSessionJournalPath(recipientSessionId, bindingKey, dir, profileName);
      },
      getActiveFollowerBindingKey: () => "manual:same-process",
      getActiveFollowerSessionId: () => sessionId,
      isFollowerRegistered: () => follower,
    });
    assert.equal(runtime.resolveFollower(), undefined);
    assert.equal(runtime.resolveActive(), undefined, "An unprepared registered follower cannot fall back to the polling journal");
    assert.equal(runtime.getActiveRecoveryKey(), undefined);
    assert.equal(runtime.createRecipientResolver("manual:same-process")(), undefined);
    assert.equal(runtime.createRecipientResolver("manual:same-process", "")(), undefined);
    assert.equal(pathCalls, 0);
    sessionId = "session-a";
    const original = runtime.resolveFollower()!;
    const resolveOriginalRecipient = runtime.createRecipientResolver("manual:same-process", sessionId);
    const originalPath = resolveTelegramSessionJournalPath(sessionId, "manual:same-process", dir, "work");
    assert.equal(getTelegramUpdateJournalBindingPath(original.recoveryKey), originalPath);
    original.journal.appendBatch([{ update_id: 11, message: { text: "old-session-custody" } }]);
    sessionId = "session-b";
    const replacement = runtime.resolveActive()!;
    const replacementPath = resolveTelegramSessionJournalPath(sessionId, "manual:same-process", dir, "work");
    assert.equal(getTelegramUpdateJournalBindingPath(replacement.recoveryKey), replacementPath);
    assert.notEqual(original.recoveryKey, replacement.recoveryKey);
    assert.notEqual(original.runtimeKey, replacement.runtimeKey);
    replacement.journal.appendBatch([{ update_id: 22, message: { text: "new-session-custody" } }]);
    assert.deepEqual(resolveOriginalRecipient()!.journal.read().entries.map(entry => entry.updateId), [11],
      "A captured recipient resolver never follows the caller into a new session");
    assert.deepEqual(runtime.createRecipientResolver("manual:same-process", "session-b")()!.journal.read().entries.map(entry => entry.updateId), [22]);
    sessionId = undefined;
    assert.equal(runtime.resolveActive(), undefined);
    const legacy = runtime.createLegacyRecipientResolver("manual:same-process")()!;
    assert.equal(getTelegramUpdateJournalBindingPath(legacy.recoveryKey), join(dir, "legacy-manual:same-process.json"));
    assert.equal(runtime.resolveActive(), undefined, "Explicit legacy inspection cannot restore active readiness");
    assert.deepEqual(runtime.createPathResolver(originalPath)()!.journal.read().entries.map(entry => entry.updateId), [11],
      "Unprepared active state does not erase retained old-session custody");
    follower = false;
    assert.equal(getTelegramUpdateJournalBindingPath(runtime.resolveActive()!.recoveryKey), join(dir, "inbox.work.json"));
  });
});

test("Update journal binding runtime selects leader, follower, and recipient authority", async () => {
  await withJournalTempDir(async ({ dir }) => {
    let follower = false;
    let writerAdmissions = 0;
    const runtime = createTelegramUpdateJournalBindingRuntime({
      base: {
        getProfileName: () => "work",
        getBotToken: () => "token-a",
        getBotId: () => 7,
        withWriterAdmission(operation) {
          writerAdmissions += 1;
          return operation();
        },
        getQueueRuntimeIdentity: () => ({
          instanceId: "instance-a",
          processId: 42,
          processBirthId: "42:start:1",
        }),
      },
      getLeaderJournalPath: () => join(dir, "leader.json"),
      getFollowerJournalPath: (bindingKey) =>
        join(dir, `${bindingKey}.json`),
      getActiveFollowerBindingKey: () => "active-follower",
      isFollowerRegistered: () => follower,
    });
    const leader = runtime.resolveActive()!;
    assert.equal(getTelegramUpdateJournalBindingPath(leader.recoveryKey), join(dir, "leader.json"));
    leader.journal.appendBatch([{ update_id: 10 }]);
    follower = true;
    const activeFollower = runtime.resolveActive()!;
    assert.equal(getTelegramUpdateJournalBindingPath(activeFollower.recoveryKey),
      join(dir, "active-follower.json"));
    activeFollower.journal.appendBatch([{ update_id: 11 }]);
    const recipient = runtime.createRecipientResolver("recipient")()!;
    assert.equal(
      getTelegramUpdateJournalBindingPath(recipient.recoveryKey),
      join(dir, "recipient.json"),
    );
    recipient.journal.appendBatch([{ update_id: 1 }]);
    assert.equal(
      recipient.journal.markQueued({
        queueKind: "prompt",
        receiptId: "recipient-receipt",
        sourceUpdateIds: [1],
        owner: {
          instanceId: "recipient-instance",
          processId: 99,
          processBirthId: "99:start:1",
          sessionGeneration: 1,
        },
      }).queueOwner?.instanceId,
      "recipient-instance",
    );
    const discovered = runtime.createPathResolver(
      join(dir, "follower-inbox-0123456789abcdef.work.json"),
    )()!;
    assert.equal(
      getTelegramUpdateJournalBindingPath(discovered.recoveryKey),
      join(dir, "follower-inbox-0123456789abcdef.work.json"),
    );
    discovered.journal.appendBatch([{ update_id: 12 }]);
    assert.equal(writerAdmissions, 5);
    assert.equal(
      runtime.getActiveRecoveryKey(),
      runtime.resolveFollower()!.recoveryKey,
    );
  });
});

test("Update journal bot identity is deterministic without persisting tokens", () => {
  const first = createTelegramUpdateJournalBotIdentity({
    botToken: "123:abc",
    botId: 7,
  });
  const second = createTelegramUpdateJournalBotIdentity({
    botToken: "123:abc",
    botId: 7,
  });
  assert.deepEqual(first, second);
  assert.equal(first.botId, 7);
  assert.match(first.tokenSha256, /^[a-f0-9]{64}$/u);
  assert.equal(first.tokenSha256.includes("123:abc"), false);
  assert.throws(
    () => createTelegramUpdateJournalBotIdentity({ botToken: "" }),
    /configured bot token/u,
  );
  assert.throws(
    () =>
      createTelegramUpdateJournalBotIdentity({
        botToken: "123:abc",
        botId: 0,
      }),
    /safe integer/u,
  );
});

test("Update journal receipt scope is profile-bound and stable across proven token rotation", () => {
  const first = createTelegramUpdateJournalReceiptScope({
    profileName: "work",
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "token-a",
      botId: 42,
    }),
  });
  const rotated = createTelegramUpdateJournalReceiptScope({
    profileName: "work",
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "token-b",
      botId: 42,
    }),
  });
  const otherProfile = createTelegramUpdateJournalReceiptScope({
    profileName: "other",
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "token-b",
      botId: 42,
    }),
  });
  const unknownBot = createTelegramUpdateJournalReceiptScope({
    profileName: "work",
    botIdentity: createTelegramUpdateJournalBotIdentity({
      botToken: "token-a",
    }),
  });

  assert.equal(first, rotated);
  assert.notEqual(first, otherProfile);
  assert.notEqual(first, unknownBot);
  assert.equal(first.includes("token-a"), false);
});

test("Update journal receipt scope resolver freezes same-transport bot enrichment", () => {
  let botId: number | undefined;
  let botToken = "token-a";
  const resolve = createTelegramUpdateJournalReceiptScopeResolver({
    getProfileName: () => "work",
    getBotToken: () => botToken,
    getBotId: () => botId,
  });
  const initial = resolve();
  botId = 42;
  assert.equal(resolve(), initial);
  botToken = "token-b";
  const rotated = resolve();
  assert.notEqual(rotated, initial);
  assert.equal(
    rotated,
    createTelegramUpdateJournalReceiptScope({
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken,
        botId,
      }),
    }),
  );
});

test("Update journal derives conservative Workspace admission scopes", () => {
  assert.deepEqual(
    getTelegramUpdateJournalAdmissionScopes([
      {
        update_id: 1,
        message: { chat: { id: 100 }, message_thread_id: 10 },
      },
      {
        update_id: 2,
        callback_query: {
          message: { chat: { id: 200 }, message_thread_id: 20 },
        },
      },
    ]),
    [
      { kind: "target", target: { chatId: 100, threadId: 10 } },
      { kind: "target", target: { chatId: 200, threadId: 20 } },
    ],
  );
  assert.deepEqual(
    getTelegramUpdateJournalAdmissionScopes([
      {
        update_id: 3,
        message: { chat: { id: 100 }, message_thread_id: 10 },
      },
      { update_id: 4, edited_message: { chat: { id: 100 } } },
    ]),
    [{ kind: "chat", chatId: 100 }],
  );
  assert.deepEqual(
    getTelegramUpdateJournalAdmissionScopes([
      { update_id: 5, callback_query: { inline_message_id: "opaque" } },
    ]),
    [{ kind: "profile" }],
  );
  assert.deepEqual(
    getTelegramUpdateJournalAdmissionScopes([
      {
        update_id: 6,
        message: { chat: { id: 100 }, message_thread_id: "invalid" },
      },
    ]),
    [{ kind: "profile" }],
  );
  assert.deepEqual(getTelegramUpdateJournalAdmissionScopes([]), [
    { kind: "profile" },
  ]);
});

test("Configured journal admission cannot disappear into an unguarded binding", async () => {
  await withJournalTempDir(async ({ path }) => {
    const resolve = createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "work",
      getBotToken: () => "fixture", getBotId: () => 7, getJournalPath: () => path,
      getWorkspaceAdmission: () => undefined });
    assert.throws(resolve, /admission authority is unavailable/);
    assert.equal(existsSync(path), false);
  });
});

for (const kind of ["append", "handoff"] as const)
for (const fault of ["acquire", "release", "missing-release"] as const)
test(`Synchronous journal ${kind} distinguishes State contention before and after publication (${fault})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    let attempts = 0, publications = 0;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: join(dir, "state.json"), stateProfile: "work",
      profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "work", botToken: "fixture" }),
      owner: { processId: process.pid, processBirthId: `${process.pid}:fixture` }, getProcessLiveness: () => "alive",
      stateTransaction(candidate, run, options) {
        if (++attempts === (fault === "acquire" ? 1 : fault === "release" ? 2 : 0)) throw new TelegramFileTransactionBusyError("held admission");
        return withTelegramRuntimeStateTransaction(candidate, run, options);
      } });
    const store = createStore(path, { workspaceAdmission: fault === "missing-release" ? { acquireAdmission: ledger.acquireAdmission,
      releaseAdmission(lease) { assert.ok(ledger.releaseAdmission(lease)); return false; } } : ledger,
      onPublicationBoundary(boundary) { if (boundary === "after-write-before-rename") publications++; } });
    const seed = createStore(path);
    const receipt = { queueKind: "prompt" as const, receiptId: "held", sourceUpdateIds: [1] };
    if (kind === "handoff") seed.appendBatch([{ update_id: 1 }], 1);
    const expectedOwner = kind === "handoff" ? seed.markQueued({ ...receipt, owner: queueOwnerIdentity }).queueOwner! : undefined;
    const operation = () => kind === "append" ? store.appendBatch([{ update_id: 1 }], 1) : store.offerQueuedHandoff({ ...receipt,
      expectedOwner: expectedOwner!, recipientOwner: { ...queueOwnerIdentity, instanceId: "recipient" },
      handoffToken: createTelegramUpdateQueueHandoffToken(), isCurrent: () => true });
    assert.throws(operation, fault === "acquire" ? TelegramFileTransactionBusyError : AggregateError);
    assert.equal(publications, fault === "acquire" ? 0 : 1);
    assert.equal(ledger.read().leases.length, fault === "release" ? 1 : 0);
    const cold = createStore(path).read();
    if (kind === "append") assert.equal(cold.acceptedThroughUpdateId, fault === "acquire" ? undefined : 1);
    else assert.equal(!!cold.entries[0]?.queueHandoff, fault !== "acquire");
  });
});

for (const role of ["Donor offer", "Recipient acceptance"] as const)
for (const fault of ["none", "acquire", "before-cas", "release", "lost-release", "lost-publication",
  "damaged", ...(role === "Recipient acceptance" ? ["withdrawn"] : [])])
test(`${role} waits only before State entry and never repeats publication (${fault})`, async () => {
  const recipient = role === "Recipient acceptance";
  await withJournalTempDir(async ({ dir, path }) => {
    const state = join(dir, "state.json"), seed = createStore(path);
    seed.appendBatch([{ update_id: 1 }, { update_id: 2 }], 2);
    const group = { queueKind: "prompt" as const, receiptId: "group", sourceUpdateIds: [1, 2] };
    const expectedOwner = seed.markQueued({ ...group, owner: queueOwnerIdentity }).queueOwner!;
    const offer = { ...group, expectedOwner, recipientOwner: { ...queueOwnerIdentity, instanceId: "recipient" },
      handoffToken: createTelegramUpdateQueueHandoffToken() };
    const offered = recipient ? seed.offerQueuedHandoff(offer) : undefined;
    const original = seed.read();
    let attempts = 0, current = true, inside = false, checks = 0, publications = 0;
    const ledger = createTelegramWorkspaceAdmissionLedger({ path: state, stateProfile: "work",
      profileKey: createTelegramWorkspaceAdmissionProfileKey({ profileName: "work", botToken: "fixture" }),
      owner: { processId: process.pid, processBirthId: `${process.pid}:fixture` }, getProcessLiveness: () => "alive",
      stateTransaction(candidate, run, options) {
        const attempt = ++attempts;
        assert.equal(options?.attempts, 1);
        const enter = () => withTelegramRuntimeStateTransaction(candidate, () => {
          inside = true;
          try { return run(); } finally { inside = false; }
        }, options);
        if (attempt === 3) return withTelegramRuntimeStateTransaction(candidate, () => {
          if (fault === "release") queueMicrotask(() => { current = false; });
          return enter();
        });
        const result = enter();
        if (attempt === 4 && fault === "lost-release") throw new TelegramFileTransactionBusyError("lost release ACK");
        return result;
      } });
    const errors: unknown[] = [];
    const journal = createTelegramUpdateJournalStore({ path, botIdentity: identity, profileName: "work",
      queueRuntimeIdentity: recipient ? offer.recipientOwner : queueOwnerIdentity, workspaceAdmission: ledger,
      withSourceSerialization(run) {
        const result = run();
        if (fault === "lost-publication" && publications) throw new Error("lost publication ACK");
        return result;
      },
      onPublicationBoundary(boundary) { if (boundary === "after-write-before-rename") publications++; } });
    const request = { ...structuredClone(offer), isCurrent() {
        assert.equal(inside, false);
        return current && (++checks !== 2 || fault !== "before-cas");
      } };
    const mutate = recipient ? journal.acceptAdmitted! : journal.offerAdmitted!;
    const pending = withTelegramRuntimeStateTransaction(state, () => mutate(request, () => {
      if (!current) throw new Error("obsolete admission");
    }, error => errors.push(error)));
    assert.equal(attempts, 1);
    assert.equal(publications, 0);
    request.sourceUpdateIds.pop();
    request.recipientOwner.instanceId = "substitute";
    if (fault === "withdrawn") seed.cancelQueuedHandoff(offer);
    if (fault === "damaged") writeFileSync(path, "{broken");
    if (fault === "acquire") current = false;
    if (fault === "acquire" || fault === "before-cas" || fault === "lost-publication")
      await assert.rejects(pending, fault === "acquire" ? /obsolete admission/ : fault === "before-cas" ? /no longer current/ : /lost publication ACK/);
    else if (fault === "withdrawn") await assert.rejects(pending, /stale or unauthenticated/);
    else if (fault === "damaged") await assert.rejects(pending);
    else {
      const result = await pending;
      assert.deepEqual("acceptedUpdateIds" in result ? result.acceptedUpdateIds : result.offeredUpdateIds, [1, 2]);
    }
    assert.equal(attempts, fault === "acquire" ? 2 : 4);
    assert.equal(errors.length, fault === "lost-release" ? 1 : 0);
    assert.equal(current, fault !== "acquire" && fault !== "release");
    const refused = fault === "acquire" || fault === "before-cas" || fault === "withdrawn" || fault === "damaged";
    assert.equal(publications, refused ? 0 : 1);
    if (fault === "damaged") assert.equal(await readFile(path, "utf8"), "{broken");
    else if (fault === "withdrawn") assert.ok(seed.read().entries.every(e => !e.queueHandoff && e.queueOwner?.acquisitionId === expectedOwner.acquisitionId));
    else if (refused) assert.deepEqual(seed.read(), original);
    else if (offered) {
      const entries = seed.read().entries;
      assert.equal(entries.length, 2);
      for (const entry of entries) {
        assert.equal(entry.queueHandoff, undefined);
        assert.equal(entry.queueOwner?.handoffId, offered.handoff.handoffId);
        assert.equal(entry.queueOwner?.instanceId, "recipient");
        assert.deepEqual(entry.queueOwner, entries[0]!.queueOwner);
      }
    }
    else assert.deepEqual(seed.read().entries.map(entry => entry.queueHandoff?.recipientOwner.instanceId), ["recipient", "recipient"]);
    assert.deepEqual(ledger.read().leases, []);
  });
});

test("Update journal holds Workspace admission through publication and releases it", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const admissionPath = join(dir, "workspace-admission.json");
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: admissionPath,
      profileKey: "profile:journal",
      owner: {
        processId: process.pid,
        processBirthId: `${process.pid}:journal-admission-test`,
      },
      getProcessLiveness: () => "alive",
    });
    let observedLease = false;
    let observedBlockedFence = false;
    const store = createStore(path, {
      workspaceAdmission: admission,
      onPublicationBoundary(boundary) {
        if (boundary !== "after-write-before-rename") return;
        const snapshot = admission.read();
        observedLease = snapshot.leases.some(
          (lease) =>
            lease.operationKind === "journal.append" &&
            lease.scope.kind === "target" &&
            lease.scope.target.chatId === 100 &&
            lease.scope.target.threadId === 10,
        );
        observedBlockedFence =
          admission.acquireRetirementFence({
            operationId: "journal-boundary-fence",
            retirementIntentId: "journal-boundary-intent",
            bindingKey: "journal-boundary-binding",
            slot: "A",
            target: { chatId: 100, threadId: 10 },
            leaderEpoch: 1,
            retirementRequestedAtMs: 1,
          }).kind === "blocked";
      },
    });
    store.appendBatch([
      {
        update_id: 1,
        message: { chat: { id: 100 }, message_thread_id: 10 },
      },
    ]);
    assert.equal(observedLease, true);
    assert.equal(observedBlockedFence, true);
    assert.deepEqual(admission.read().leases, []);
  });
});

test("Update journal rejects fenced targets and releases admission after failure", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "workspace-admission.json"),
      profileKey: "profile:journal",
      owner: {
        processId: process.pid,
        processBirthId: `${process.pid}:journal-admission-test`,
      },
      getProcessLiveness: () => "alive",
    });
    const fence = admission.acquireRetirementFence({
      operationId: "active-retirement",
      retirementIntentId: "active-intent",
      bindingKey: "active-binding",
      slot: "A",
      target: { chatId: 200, threadId: 20 },
      leaderEpoch: 1,
      retirementRequestedAtMs: 1,
    });
    assert.equal(fence.kind, "acquired");
    const blocked = createStore(path, { workspaceAdmission: admission });
    assert.throws(
      () =>
        blocked.appendBatch([
          {
            update_id: 1,
            message: { chat: { id: 100 }, message_thread_id: 10 },
          },
          {
            update_id: 2,
            message: { chat: { id: 200 }, message_thread_id: 20 },
          },
        ]),
      (error) =>
        error instanceof TelegramWorkspaceAdmissionError &&
        error.code === "admission-blocked",
    );
    assert.equal(admission.read().leases.length, 0);
    assert.equal(existsSync(path), false);

    if (fence.kind === "acquired") {
      assert.equal(admission.releaseUnissuedRetirementFence(fence.fence), true);
    }
    const constrained = createStore(path, {
      workspaceAdmission: admission,
      maxEntries: 1,
    });
    assert.throws(
      () =>
        constrained.appendBatch([
          {
            update_id: 1,
            message: { chat: { id: 100 }, message_thread_id: 10 },
          },
          {
            update_id: 2,
            message: { chat: { id: 100 }, message_thread_id: 10 },
          },
        ]),
      (error) => isJournalError(error, "capacity"),
    );
    assert.deepEqual(admission.read().leases, []);
  });
});

test("Update journal cursor-only admission is profile-wide", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const admission = createTelegramWorkspaceAdmissionLedger({
      path: join(dir, "workspace-admission.json"),
      profileKey: "profile:journal",
      owner: {
        processId: process.pid,
        processBirthId: `${process.pid}:journal-admission-test`,
      },
      getProcessLiveness: () => "alive",
    });
    const fence = admission.acquireRetirementFence({
      operationId: "other-target-retirement",
      retirementIntentId: "other-target-intent",
      bindingKey: "other-target-binding",
      slot: "B",
      target: { chatId: 999, threadId: 99 },
      leaderEpoch: 1,
      retirementRequestedAtMs: 1,
    });
    assert.equal(fence.kind, "acquired");
    const store = createStore(path, { workspaceAdmission: admission });
    assert.throws(
      () => store.appendBatch([], 1),
      (error) =>
        error instanceof TelegramWorkspaceAdmissionError &&
        error.code === "admission-blocked",
    );
    assert.equal(existsSync(path), false);
  });
});

test("Update journal appends batches, deduplicates exact replay, and removes entries", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const store = createStore(path, { nowMs: 1_234 });
    assert.deepEqual(store.read(), {
      version: 1,
      profile: "work",
      botIdentity: identity,
      entries: [],
      exists: false,
      serializedBytes: 0,
    });

    const updates: TelegramJournaledUpdate[] = [
      { update_id: 10, message: { text: "first" } },
      { update_id: 11, callback_query: { data: "next" } },
    ];
    const appended = store.appendBatch(updates);
    assert.deepEqual(appended.addedUpdateIds, [10, 11]);
    assert.deepEqual(appended.duplicateUpdateIds, []);
    assert.equal(appended.entryCount, 2);
    assert.deepEqual(appended.nonExcludedUpdateIds, [10, 11]);
    assert.ok(appended.serializedBytes > 0);

    const snapshot = store.read();
    assert.equal(snapshot.exists, true);
    assert.deepEqual(
      snapshot.entries.map((entry) => ({
        updateId: entry.updateId,
        admittedAtMs: entry.admittedAtMs,
        state: entry.state,
      })),
      [
        { updateId: 10, admittedAtMs: 1_234, state: "pending" },
        { updateId: 11, admittedAtMs: 1_234, state: "pending" },
      ],
    );
    snapshot.entries[0]!.update.message = { text: "mutated snapshot" };
    assert.deepEqual(store.read().entries[0]?.update, updates[0]);

    const beforeReplay = await readFile(path, "utf8");
    const replayed = store.appendBatch([
      { message: { text: "first" }, update_id: 10 },
      { callback_query: { data: "next" }, update_id: 11 },
    ]);
    assert.deepEqual(replayed.addedUpdateIds, []);
    assert.deepEqual(replayed.duplicateUpdateIds, [10, 11]);
    assert.deepEqual(replayed.nonExcludedUpdateIds, [10, 11]);
    assert.equal(await readFile(path, "utf8"), beforeReplay);
    assert.equal((await readFile(path, "utf8")).includes("journal-secret"), false);

    const removed = store.removeCompleted([10, 999]);
    assert.deepEqual(removed.removedUpdateIds, [10]);
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [11],
    );
    assert.deepEqual((await readdir(dir)).sort(), [
      "inbox.work.json",
      "inbox.work.json.segments",
      "runtime",
    ]);
    assert.deepEqual(await readdir(`${path}.segments`), [
      "0000000000000001.json",
    ]);
    if (process.platform !== "win32") {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
  });
});

for (const liveSource of [false, true]) {
  for (const scenario of ["match", "content", "retry", "queued", "failed", "missing", "invalid", "batch-mismatch", "no-guard"] as const) {
    test(`Exact completed-source removal is atomic and never guesses missing evidence (${scenario}, live=${liveSource})`,
      async () => {
      await withJournalTempDir(async ({ dir, path }) => {
        const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
        const store = createStore(path, { ...(liveSource ? { sourceAccess: { directory: dir, limits: sourceLimits } } : {}),
          withSourceSerialization: journalSerialization, onPublicationBoundary() {
            assert.equal(isJournalFamilyHeld(path), true);
            assert.equal(isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), true);
          } });
        store.appendBatch([{ update_id: 1, message: { text: "first" } }, { update_id: 2, message: { text: "second" } }], 2);
        const sources = store.read().entries.map(createTelegramUpdateJournalEntryDigest);
        if (scenario === "content") {
          const file = JSON.parse(await readFile(path, "utf8"));
          file.entries[0].update.message.text = "changed original";
          await writeFile(path, JSON.stringify(file));
        }
        if (scenario === "retry" || scenario === "failed") store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0,
          failedAtMs: 1000, failureClass: "fixture", summary: "fixture", disposition: scenario === "retry" ? "retry-wait" : "failed",
          ...(scenario === "retry" ? { nextRetryAtMs: 2000 } : { terminalReason: "fixture" }) });
        if (scenario === "queued") store.markQueued({ queueKind: "prompt", receiptId: "independent", sourceUpdateIds: [1],
          owner: queueOwnerIdentity });
        if (scenario === "queued" || scenario === "failed") sources[0] = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
        if (scenario === "missing") store.removeCompleted([1]);
        const fingerprint = async () => {
          const names = existsSync(`${path}.segments`) ? (await readdir(`${path}.segments`)).sort() : [];
          return [await readFile(path, "utf8"), ...await Promise.all(names.map(async name => [name, await readFile(join(`${path}.segments`, name), "utf8")]))];
        };
        const before = await fingerprint();
        if (scenario === "match") {
          assert.deepEqual(store.removeCompletedExact([1, 2], [sources[0]!]).removedUpdateIds, [1, 2],
            "one transaction can settle guarded and ordinary completed sources together");
          assert.deepEqual(createStore(path).read().entries, []);
          assert.equal(store.read().acceptedThroughUpdateId, 2);
          const disposed = await fingerprint();
          assert.throws(() => store.removeCompletedExact([1], [sources[0]!]), error => isJournalError(error, "conflict"),
            "absence is not a second exact completion ACK");
          assert.deepEqual(await fingerprint(), disposed);
        } else if (scenario === "invalid") {
          for (const guards of [[], [sources[0]!, sources[0]!], [{ ...sources[0]!, sourceSha256: "invalid" }],
            [{ ...sources[0]!, updateId: 99 }], [{ ...sources[0]!, unexpected: true }]]) {
            assert.throws(() => store.removeCompletedExact([1, 2], guards), error => isJournalError(error, "invalid"));
          }
        } else if (scenario === "no-guard") {
          assert.throws(() => store.removeCompletedExact([1, 2], undefined as unknown as typeof sources), error => isJournalError(error, "invalid"));
        } else {
          const expected = scenario === "batch-mismatch" ? [sources[0]!, { ...sources[1]!, sourceSha256: "f".repeat(64) }] : sources;
          assert.throws(() => store.removeCompletedExact([1, 2], expected), error => isJournalError(error, "conflict"));
        }
        if (scenario !== "match") assert.deepEqual(await fingerprint(), before, "one mismatch retains the entire batch without publication or repair");
        assert.equal(isJournalFamilyHeld(path) || isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
      });
    });
  }
}

for (const scenario of ["match", "missing", "pending", "completed", "subset", "superset", "kind", "owner", "acquisition",
  "detached", "invalid", "corrupt", "foreign-token", "unprepared", "offered"] as const) {
  test(`Strict queued receipt inspection observes complete immutable source authority without publication (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
      const options = { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization };
      const store = createStore(path, options);
      store.appendBatch([1, 2, 99].map(update_id => ({ update_id, message: { text: `original-${update_id}` } })), 99);
      const admitted = store.markQueued({ queueKind: "prompt", receiptId: "fixture-queue", sourceUpdateIds: [1, 2], owner: queueOwnerIdentity });
      const expected = { queueKind: "prompt" as const, receiptId: "fixture-queue", sourceUpdateIds: [1, 2], queueOwner: admitted.queueOwner! };
      const entries = store.read().entries.filter(entry => entry.updateId < 99);
      if (scenario === "missing") expected.receiptId = "unknown";
      if (scenario === "pending") {
        await rm(path); await rm(`${path}.segments`, { recursive: true, force: true });
        store.appendBatch([1, 2].map(update_id => ({ update_id, message: { text: `pending-${update_id}` } })), 2);
      }
      if (scenario === "completed") store.completeQueued([expected]);
      if (scenario === "offered") store.offerQueuedHandoff({ ...expected, expectedOwner: expected.queueOwner,
        recipientOwner: { ...queueOwnerIdentity, instanceId: "another-instance", processId: queueOwnerIdentity.processId + 1,
          processBirthId: "another-birth" }, handoffToken: createTelegramUpdateQueueHandoffToken() });
      if (scenario === "subset") expected.sourceUpdateIds = [1];
      if (scenario === "superset") expected.sourceUpdateIds = [1, 2, 99];
      if (scenario === "kind") Object.assign(expected, { queueKind: "control" });
      if (scenario === "owner") expected.queueOwner = { ...expected.queueOwner, sessionGeneration: expected.queueOwner.sessionGeneration + 1 };
      if (scenario === "acquisition") expected.queueOwner = { ...expected.queueOwner, acquisitionId: "another-acquisition" };
      if (scenario === "corrupt") await writeFile(path, "{invalid-native-snapshot");
      const fingerprint = async () => [await readFile(path, "utf8"), ...await Promise.all(
        (existsSync(`${path}.segments`) ? (await readdir(`${path}.segments`)).sort() : []).map(async name => [name, await readFile(join(`${path}.segments`, name), "utf8")]))];
      const before = await fingerprint();
      const reader = scenario === "unprepared" ? createStore(path) : scenario === "foreign-token" ? createTelegramUpdateJournalStore({ path,
        ...options, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "foreign-fixture" }) }) : createStore(path, options);
      if (scenario === "invalid") {
        for (const bad of [{ ...expected, sourceUpdateIds: [] }, { ...expected, sourceUpdateIds: [2, 1] },
          { ...expected, sourceUpdateIds: [1, 1] }, { ...expected, sourceUpdateIds: [-1] },
          { ...expected, queueOwner: { ...expected.queueOwner, acquisitionId: "" } }, { ...expected, unexpected: true }]) {
          assert.throws(() => reader.inspectQueuedReceipt(bad), error => isJournalError(error, "invalid"));
        }
      } else if (["corrupt", "foreign-token", "unprepared"].includes(scenario)) {
        assert.throws(() => reader.inspectQueuedReceipt(expected));
      } else if (scenario === "match" || scenario === "detached") {
        const proof = reader.inspectQueuedReceipt(expected)!;
        assert.deepEqual(proof.receipt, expected);
        assert.deepEqual(proof.sources, entries.map(createTelegramUpdateJournalEntryDigest));
        assert.match(proof.queueOwnerSha256, /^[a-f0-9]{64}$/u);
        const cold = createStore(path, options).inspectQueuedReceipt(expected)!;
        assert.deepEqual(cold, proof);
        if (scenario === "detached") {
          proof.receipt.sourceUpdateIds.length = 0; proof.receipt.queueOwner.acquisitionId = "mutated";
          proof.sources[0]!.sourceSha256 = "f".repeat(64); proof.queueOwnerSha256 = "e".repeat(64);
          assert.deepEqual(reader.inspectQueuedReceipt(expected), cold);
        }
      } else assert.equal(reader.inspectQueuedReceipt(expected), undefined, "a valid mismatch cannot grant receipt authority");
      assert.deepEqual(await fingerprint(), before, "inspection does not publish, repair or release original authority");
      assert.equal(existsSync(join(dir, "recovery")), false);
    });
  });
}

for (const scenario of ["normal", "control", "subset-proof", "ordinary", "before-write", "after-write-before-rename", "lost-ack", "detached-input",
  "partial-receipt", "owner", "runtime", "offered", "pending-digest", "unrelated-source", "malformed", "unprepared", "writer-ended", "capacity", "resolver"] as const) {
  test(`Queued source completion requires whole receipt ownership and one atomic scoped ACK (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
      let armed = false;
      const options = { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization,
        ...(scenario === "capacity" ? { maxEntries: 2 } : {}), queueRuntimeIdentity: queueOwnerIdentity,
        onPublicationBoundary(boundary: string) {
          assert.ok(isJournalFamilyHeld(path) && isJournalMutexHeld(join(dir, "journals.mutex.sqlite")));
          if (armed && boundary === scenario) throw new Error("Fixture queued completion publication interrupted");
          if (armed && scenario === "detached-input") completions[0]!.completionSha256 = "f".repeat(64);
        } };
      const store = createStore(path, options);
      store.appendBatch([1, 2].map(update_id => ({ update_id, message: { text: `queued-original-${update_id}` } })), 2);
      const pending = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
      const queueKind = scenario === "control" ? "control" as const : "prompt" as const;
      const admitted = store.markQueued({ queueKind, receiptId: "owned", sourceUpdateIds: [1, 2], owner: queueOwnerIdentity });
      const receipt = { queueKind, receiptId: "owned", sourceUpdateIds: [1, 2], queueOwner: admitted.queueOwner! };
      const completions = store.read().entries.map(entry => ({ ...createTelegramUpdateJournalEntryDigest(entry),
        completionSha256: String(entry.updateId === 1 ? "a" : "b").repeat(64) }));
      const expected = structuredClone(scenario === "subset-proof" ? completions.slice(0, 1) : completions);
      for (const marker of expected) assert.equal(store.inspectSourceCompletion(marker), undefined, "queue readiness is not terminal proof");
      if (scenario === "partial-receipt") receipt.sourceUpdateIds = [1];
      if (scenario === "owner") receipt.queueOwner = { ...receipt.queueOwner, acquisitionId: "foreign" };
      if (scenario === "pending-digest") completions[0]!.sourceSha256 = pending.sourceSha256;
      if (scenario === "unrelated-source") completions[0]!.updateId = 99;
      if (scenario === "malformed") completions[0]!.completionSha256 = "invalid";
      if (scenario === "offered") store.offerQueuedHandoff({ ...receipt, expectedOwner: receipt.queueOwner,
        recipientOwner: { ...queueOwnerIdentity, instanceId: "recipient", processId: queueOwnerIdentity.processId + 1,
          processBirthId: "recipient-birth" }, handoffToken: createTelegramUpdateQueueHandoffToken() });
      const fingerprint = async () => [await readFile(path, "utf8"), ...await Promise.all(
        (existsSync(`${path}.segments`) ? (await readdir(`${path}.segments`)).sort() : []).map(async name => [name, await readFile(join(`${path}.segments`, name), "utf8")]))];
      const before = await fingerprint(); armed = true;
      const disposer = scenario === "unprepared" ? createStore(path) : scenario === "writer-ended" ? createTelegramUpdateJournalStore({ ...options,
        path, profileName: "work", botIdentity: identity, withWriterAdmission() { throw new Error("Fixture writer admission ended"); } })
        : scenario === "runtime" ? createTelegramUpdateJournalStore({ ...options,
        path, profileName: "work", botIdentity: identity, queueRuntimeIdentity: { ...queueOwnerIdentity, instanceId: "foreign" } }) : scenario === "resolver"
        ? createTelegramUpdateJournalRuntimeBindingResolver({ getProfileName: () => "work", getBotToken: () => "123:journal-secret",
            getBotId: () => identity.botId, getJournalPath: () => path, getQueueRuntimeIdentity: () => queueOwnerIdentity,
            withSourceSerialization: journalSerialization })()!.journal : store;
      const rejected = ["before-write", "after-write-before-rename", "partial-receipt", "owner", "runtime", "offered", "pending-digest",
        "unrelated-source", "malformed", "unprepared", "writer-ended"].includes(scenario);
      if (rejected) {
        assert.throws(() => disposer.completeQueuedExact([receipt], completions));
        armed = false;
        assert.deepEqual(await fingerprint(), before, "a mismatch retains the entire receipt without a marker");
        assert.equal(store.read().entries.length, 2);
      } else {
        if (scenario === "ordinary") store.completeQueued([receipt]);
        else if (scenario === "lost-ack") assert.throws(() => {
          disposer.completeQueuedExact([receipt], completions); throw new Error("Fixture queued completion ACK lost");
        }, /ACK lost/);
        else {
          const result = disposer.completeQueuedExact([receipt], scenario === "subset-proof" ? completions.slice(0, 1) : completions);
          assert.deepEqual(result.removedUpdateIds, [1, 2]); assert.deepEqual(result.sourceCompletions, expected);
          result.sourceCompletions![0]!.completionSha256 = "f".repeat(64);
        }
        armed = false;
        const cold = createStore(path, options), disposed = await fingerprint();
        assert.deepEqual(cold.read().entries, []);
        for (const marker of expected) assert.deepEqual(cold.inspectSourceCompletion(marker), scenario === "ordinary" ? undefined : marker);
        if (scenario !== "ordinary") {
          assert.throws(() => cold.completeQueuedExact([receipt], expected), error => isJournalError(error, "conflict"), "inspect; never replay receipt disposal");
          assert.deepEqual(await fingerprint(), disposed);
          assert.deepEqual(cold.appendBatch(expected.map(marker => ({ update_id: marker.updateId })), 2).addedUpdateIds, [],
            "retained scoped sources cannot be readmitted; unscoped siblings keep ordinary semantics");
        }
        if (scenario === "subset-proof") assert.equal(cold.inspectSourceCompletion(completions[1]!), undefined, "unscoped siblings gain no proof");
        if (scenario === "capacity") {
          cold.appendBatch([{ update_id: 3 }, { update_id: 4 }], 4);
          const next = cold.markQueued({ queueKind: "prompt", receiptId: "next", sourceUpdateIds: [3, 4], owner: queueOwnerIdentity });
          const marker = { ...createTelegramUpdateJournalEntryDigest(cold.read().entries[0]!), completionSha256: "c".repeat(64) };
          const full = await fingerprint();
          assert.throws(() => cold.completeQueuedExact([{ queueKind: "prompt", receiptId: "next", sourceUpdateIds: [3, 4], queueOwner: next.queueOwner! }], [marker]),
            error => isJournalError(error, "capacity"));
          assert.deepEqual(await fingerprint(), full); assert.equal(cold.read().entries.length, 2);
          assert.deepEqual(cold.inspectSourceCompletion(expected[0]!), expected[0], "capacity never evicts an older ACK");
        }
      }
      assert.equal(isJournalFamilyHeld(path) || isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
    });
  });
}

for (const scenario of ["partial", "reintroduced", "digest", "erasure"] as const) {
  test(`Cold queued completion rejects incomplete or contradictory receipt disposal (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const options = { sourceAccess: { directory: dir, limits: sourceLimits },
        withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) };
      const store = createStore(path, options);
      store.appendBatch([{ update_id: 1 }, { update_id: 2 }], 2);
      const queued = store.markQueued({ queueKind: "prompt", receiptId: "group", sourceUpdateIds: [1, 2], owner: queueOwnerIdentity });
      const entries = store.read().entries;
      const marker = { ...createTelegramUpdateJournalEntryDigest(entries[0]!), completionSha256: "a".repeat(64) };
      store.completeQueuedExact([{ queueKind: "prompt", receiptId: "group", sourceUpdateIds: [1, 2], queueOwner: queued.queueOwner! }], [marker]);
      let segmentPath = join(`${path}.segments`, "0000000000000002.json");
      const segment = JSON.parse(await readFile(segmentPath, "utf8"));
      if (scenario === "partial") segment.removedUpdateIds = [1];
      if (scenario === "reintroduced") segment.upsertedEntries = [entries[1]];
      if (scenario === "digest") segment.sourceCompletions[0].sourceSha256 = "f".repeat(64);
      if (scenario === "erasure") {
        segmentPath = join(`${path}.segments`, "0000000000000003.json");
        segment.revision = 3; segment.previousRevision = 2; segment.removedUpdateIds = []; segment.sourceCompletions = [];
      }
      await writeFile(segmentPath, JSON.stringify(segment), { mode: 0o600 });
      const before = await readFile(segmentPath, "utf8");
      assert.throws(() => createStore(path, options).inspectSourceCompletion(scenario === "digest" ? { ...marker, sourceSha256: "f".repeat(64) } : marker),
        error => isJournalError(error, "invalid"));
      assert.equal(await readFile(segmentPath, "utf8"), before); assert.equal(existsSync(join(dir, "recovery")), false);
    });
  });
}

for (const scenario of ["normal", "before-write", "after-write-before-rename", "lost-ack", "changed", "detached-input", "capacity", "work-bound"] as const) {
  test(`Journal source completion is one atomic, scoped removal ACK (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
      let armed = false;
      let completion: ReturnType<typeof createTelegramUpdateJournalEntryDigest> & { completionSha256: string };
      const options = { sourceAccess: { directory: dir, limits: sourceLimits }, withSourceSerialization: journalSerialization,
        ...(scenario === "capacity" ? { maxEntries: 1 } : {}), onPublicationBoundary(boundary: string) {
          assert.equal(isJournalFamilyHeld(path) && isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), true);
          if (armed && boundary === scenario) throw new Error("Fixture source completion publication interrupted");
          if (armed && scenario === "detached-input") completion.completionSha256 = "f".repeat(64);
        } };
      const store = createStore(path, options);
      store.appendBatch((scenario === "capacity" ? [1] : [1, 2]).map(update_id => ({ update_id, message: { text: "original" } })),
        scenario === "capacity" ? 1 : 2);
      const source = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
      completion = { ...source, completionSha256: "a".repeat(64) };
      const expected = { ...completion };
      assert.equal(store.inspectSourceCompletion(expected), undefined, "pending input is not a completion ACK");
      if (scenario === "changed") store.markExecutionFailure({ updateId: 1, expectedAttemptCount: 0, failedAtMs: 2000,
        failureClass: "fixture", summary: "changed", disposition: "retry-wait", nextRetryAtMs: 3000 });
      const fingerprint = async () => [await readFile(path, "utf8"), ...await Promise.all(
        (existsSync(`${path}.segments`) ? (await readdir(`${path}.segments`)).sort() : []).map(async name => [name, await readFile(join(`${path}.segments`, name), "utf8")]))];
      const before = await fingerprint();
      armed = true;
      const ids = scenario === "capacity" ? [1] : [1, 2];
      if (["before-write", "after-write-before-rename", "changed"].includes(scenario)) {
        assert.throws(() => store.removeCompletedExact(ids, [source], [completion]), error => isJournalError(error, scenario === "changed" ? "conflict" : "io"));
        armed = false;
        assert.deepEqual(await fingerprint(), before);
        assert.equal(createStore(path, options).inspectSourceCompletion(expected), undefined);
        assert.equal(store.read().entries.some(entry => entry.updateId === 1), true);
      } else {
        if (scenario === "lost-ack") assert.throws(() => {
          store.removeCompletedExact(ids, [source], [completion]); throw new Error("Fixture source completion ACK lost");
        }, /ACK lost/);
        else {
          const result = store.removeCompletedExact(ids, [source], [completion]);
          assert.deepEqual(result.removedUpdateIds, ids);
          assert.deepEqual(result.sourceCompletions, [expected]);
          result.sourceCompletions![0]!.completionSha256 = "f".repeat(64);
        }
        armed = false;
        const cold = createStore(path, options);
        assert.deepEqual(cold.read().entries, []);
        const disposed = await fingerprint();
        const observed = cold.inspectSourceCompletion(expected);
        assert.deepEqual(observed, expected, "lost reply and new store observe the retained ACK, not source absence");
        observed!.completionSha256 = "f".repeat(64);
        assert.deepEqual(cold.inspectSourceCompletion(expected), expected);
        assert.throws(() => cold.inspectSourceCompletion({ ...expected, completionSha256: "f".repeat(64) }), error => isJournalError(error, "conflict"));
        assert.throws(() => cold.inspectSourceCompletion({ ...expected, sourceSha256: "f".repeat(64) }), error => isJournalError(error, "conflict"));
        assert.equal(cold.inspectSourceCompletion({ ...expected, updateId: 2 }), undefined, "ordinary removal has no scoped completion ACK");
        assert.throws(() => cold.removeCompletedExact([1], [source], [expected]), error => isJournalError(error, "conflict"), "inspect, never repeat disposal");
        assert.deepEqual(await fingerprint(), disposed, "all observations and conflicts are read-only");
        if (scenario === "capacity") {
          cold.appendBatch([{ update_id: 2 }], 2);
          const nextSource = createTelegramUpdateJournalEntryDigest(cold.read().entries[0]!);
          const next = { ...nextSource, completionSha256: "b".repeat(64) };
          const full = await fingerprint();
          assert.throws(() => cold.removeCompletedExact([2], [nextSource], [next]), error => isJournalError(error, "capacity"));
          assert.deepEqual(await fingerprint(), full);
          assert.equal(cold.read().entries[0]?.updateId, 2);
          assert.equal(cold.inspectSourceCompletion(next), undefined);
          assert.deepEqual(cold.inspectSourceCompletion(expected), expected, "capacity never evicts older proof");
        }
        if (scenario === "work-bound") {
          const bounded = createStore(path, { ...options, sourceAccess: { directory: dir, limits: { ...sourceLimits, maxWork: 5 } } });
          assert.throws(() => bounded.inspectSourceCompletion(expected), error => isJournalError(error, "capacity"), "receipt collections consume real source work");
        }
      }
      assert.equal(isJournalFamilyHeld(path) || isJournalMutexHeld(join(dir, "journals.mutex.sqlite")), false);
    });
  });
}

for (const scenario of ["bad-hash", "duplicate-id", "duplicate-scope", "foreign-source", "missing-removal", "erasure", "rewrite", "unrelated-revision", "active", "missing-proof"] as const) {
  test(`Cold source completion retains unknown or contradictory evidence (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const options = { sourceAccess: { directory: dir, limits: sourceLimits },
        withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) };
      const store = createStore(path, options);
      store.appendBatch([{ update_id: 1 }, { update_id: 2 }], 2);
      const source = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
      const completion = { ...source, completionSha256: "a".repeat(64) };
      store.removeCompletedExact([1, 2], [source], [completion]);
      const segmentPath = join(`${path}.segments`, "0000000000000001.json");
      const other = { ...createTelegramUpdateJournalEntryDigest(JSON.parse(await readFile(path, "utf8")).entries[1]), completionSha256: "b".repeat(64) };
      const segment = JSON.parse(await readFile(segmentPath, "utf8"));
      if (scenario === "bad-hash") segment.sourceCompletions[0].completionSha256 = "invalid";
      if (scenario === "duplicate-id") segment.sourceCompletions.push({ ...completion });
      if (scenario === "duplicate-scope") segment.sourceCompletions.push({ ...completion, updateId: 2 });
      if (scenario === "foreign-source") segment.sourceCompletions[0].sourceSha256 = "f".repeat(64);
      if (scenario === "missing-removal") segment.removedUpdateIds = [];
      if (scenario === "active") segment.upsertedEntries = [JSON.parse(await readFile(path, "utf8")).entries[0]];
      if (scenario === "missing-proof") delete segment.sourceCompletions;
      let target = segmentPath;
      if (scenario === "erasure" || scenario === "rewrite" || scenario === "unrelated-revision") {
        target = join(`${path}.segments`, "0000000000000002.json");
        segment.revision = 2; segment.previousRevision = 1; segment.removedUpdateIds = [];
        segment.sourceCompletions = scenario === "erasure" ? [] : scenario === "unrelated-revision" ? [completion, other]
          : [{ ...completion, completionSha256: "f".repeat(64) }];
      }
      await writeFile(target, JSON.stringify(segment), { mode: 0o600 });
      const before = await readFile(target, "utf8");
      const names = await readdir(dir);
      const cold = createStore(path, options);
      const claimed = scenario === "rewrite" ? { ...completion, completionSha256: "f".repeat(64) }
        : scenario === "foreign-source" ? { ...completion, sourceSha256: "f".repeat(64) } : scenario === "unrelated-revision" ? other : completion;
      if (scenario === "missing-proof") assert.equal(cold.inspectSourceCompletion(completion), undefined, "absence plus acceptance shape never manufactures a removal ACK");
      else assert.throws(() => cold.inspectSourceCompletion(claimed), error => isJournalError(error, "invalid"));
      assert.equal(await readFile(target, "utf8"), before);
      assert.deepEqual(await readdir(dir), names, "strict receipt inspection never repairs, quarantines or resets the family");
    });
  });
}

test("Source completion survives ordinary publishers and compaction without replay or empty-scope rebinding", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const options = { sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) };
    const store = createStore(path, options);
    store.appendBatch([{ update_id: 1 }], 1);
    const source = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
    const completion = { ...source, completionSha256: "a".repeat(64) };
    store.removeCompletedExact([1], [source], [completion]);
    const replay = store.appendBatch([{ update_id: 1 }, { update_id: 3 }, { update_id: 4 }, { update_id: 5 }], 5);
    assert.deepEqual(replay.addedUpdateIds, [3, 4, 5]); assert.deepEqual(replay.duplicateUpdateIds, [1]);
    assert.deepEqual(replay.nonExcludedUpdateIds, [3, 4, 5]);
    const queued = store.markQueued({ sourceUpdateIds: [3], queueKind: "control", receiptId: "independent", owner: queueOwnerIdentity });
    store.completeQueued([{ sourceUpdateIds: [3], queueKind: "control", receiptId: "independent", queueOwner: queued.queueOwner! }]);
    const failed = store.markExecutionFailure({ updateId: 4, expectedAttemptCount: 0, failedAtMs: 2000, failureClass: "fixture", summary: "fixture",
      disposition: "failed", terminalReason: "fixture" });
    store.applyOperatorDisposition({ action: "discard", updateId: 4, failureId: failed.entry.terminalFailureId! });
    store.abandonPending({ journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      entry: store.read().entries[0]!, operatorAuthorityId: "telegram-owner:7", isCurrent: () => true });
    for (let revision = 6; revision < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT + 10; revision++) store.appendBatch([], revision);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sourceCompletions, [completion], "snapshot compaction owns the ACK after deleting old segments");
    assert.deepEqual(createStore(path, options).inspectSourceCompletion(completion), completion);
    const before = await readFile(path, "utf8");
    for (const foreign of [
      { profileName: "foreign", botIdentity: identity },
      { profileName: "work", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "changed", botId: identity.botId }) },
    ]) assert.throws(() => createTelegramUpdateJournalStore({ path, ...foreign }).read(), error => isJournalError(error, "identity-mismatch"));
    assert.equal(await readFile(path, "utf8"), before, "empty entries do not make retained source proof disposable");
  });
});

test("Source completion refuses unguarded, malformed, unsupported and foreign-scope publication", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const store = createStore(path, { sourceAccess: { directory: dir, limits: sourceLimits },
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) });
    store.appendBatch([{ update_id: 1 }], 1);
    const source = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
    const completion = { ...source, completionSha256: "a".repeat(64) };
    const before = await readFile(path, "utf8");
    for (const input of [[], [{ ...completion, completionSha256: "invalid" }], [{ ...completion, updateId: 2 }],
      [{ ...completion, sourceSha256: "f".repeat(64) }], [{ ...completion, unknown: true }]]) {
      assert.throws(() => store.removeCompletedExact([1], [source], input), error => isJournalError(error, "invalid"));
    }
    assert.throws(() => createStore(path).removeCompletedExact([1], [source], [completion]), /requires an exact source handle/);
    assert.throws(() => createStore(path).inspectSourceCompletion(completion), /requires an exact source handle/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(existsSync(`${path}.segments`), false);
    for (const version of [2, 3] as const) {
      const file = JSON.parse(before); file.version = version; file.entries = []; file.sourceCompletions = [completion];
      await writeFile(path, JSON.stringify(file));
      assert.throws(() => inspectTelegramUpdateJournalFamily({ path, directory: dir, profile: "work", botIdentity: identity, limits: sourceLimits }),
        error => isJournalError(error, "invalid"));
    }
  });
});

test("Update journal publishes and retains a monotonic admission cursor with its batch", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    const appended = store.appendBatch(
      [{ update_id: 10 }, { update_id: 11 }],
      11,
    );
    assert.deepEqual(appended.addedUpdateIds, [10, 11]);
    assert.equal(store.read().acceptedThroughUpdateId, 11);

    store.removeCompleted([10, 11]);
    const settled = store.read();
    assert.deepEqual(settled.entries, []);
    assert.equal(settled.acceptedThroughUpdateId, 11);

    assert.throws(
      () => store.appendBatch([{ update_id: 12 }], 11),
      (error) => isJournalError(error, "invalid"),
    );
    assert.throws(
      () => store.appendBatch([], 10),
      (error) => isJournalError(error, "conflict"),
    );
    store.appendBatch([], 12);
    assert.equal(store.read().acceptedThroughUpdateId, 12);
  });
});

test("Update journal accepts revision-zero snapshots and publishes private atomic segments", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    assert.equal(store.read().revision, undefined);
    const segment = {
      version: 1 as const,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [1],
    };
    const published = publishTelegramUpdateJournalSegment(path, segment);
    assert.equal(published.revision, 1);
    assert.ok(published.serializedBytes > 0);
    assert.equal(
      published.path,
      join(dir, "inbox.work.json.segments", "0000000000000001.json"),
    );
    assert.equal(
      await readFile(published.path, "utf8"),
      `${JSON.stringify(segment, null, 2)}\n`,
    );
    if (process.platform !== "win32") {
      assert.equal((await stat(published.path)).mode & 0o777, 0o600);
    }
    assert.deepEqual(
      publishTelegramUpdateJournalSegment(path, segment),
      published,
    );
    const reconstructed = store.read();
    assert.equal(reconstructed.revision, 1);
    assert.deepEqual(reconstructed.entries, []);
    assert.throws(
      () =>
        publishTelegramUpdateJournalSegment(path, {
          ...segment,
          revision: 3,
          previousRevision: 2,
        }),
      /revision has a gap/u,
    );
    assert.throws(
      () =>
        publishTelegramUpdateJournalSegment(path, {
          ...segment,
          removedUpdateIds: [],
        }),
      /revision conflicts/u,
    );
  });
});

test("Update journal reconstructs ordered segments, rejects foreign identity, and resets gaps", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [
        {
          updateId: 2,
          update: { update_id: 2 },
          admittedAtMs: 2,
          state: "pending",
        },
      ],
      removedUpdateIds: [1],
    });
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 2,
      previousRevision: 1,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [2],
    });
    assert.deepEqual(store.read().entries, []);
    assert.equal(store.read().revision, 2);

    const segmentPath = `${path}.segments/0000000000000002.json`;
    const source = JSON.parse(await readFile(segmentPath, "utf8")) as Record<
      string,
      unknown
    >;
    source.profile = "foreign";
    await writeFile(segmentPath, `${JSON.stringify(source, null, 2)}\n`);
    assert.throws(
      () => store.read(),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError &&
        error.code === "identity-mismatch",
    );

    source.profile = "work";
    source.previousRevision = 0;
    await writeFile(segmentPath, `${JSON.stringify(source, null, 2)}\n`);
    const reset = store.read();
    assert.equal(reset.revision, undefined);
    assert.deepEqual(reset.entries, []);
  });
});

for (const scenario of ["ordered-tail", "gap", "cursor-regression", "malformed-redundant", "work-budget"] as const) {
  test(`Strict inspection and ordinary replay preserve their segment obligations (${scenario})`, async () => {
    await withJournalTempDir(async ({ dir, path }) => {
      const entry = (updateId: number) => ({ updateId, update: { update_id: updateId }, admittedAtMs: 10, state: "pending" });
      const header = { version: 1, profile: "work", botIdentity: identity };
      await writeFile(path, JSON.stringify({ ...header, revision: 1, acceptedThroughUpdateId: 2, entries: [entry(1), entry(2)] }));
      const segmentDir = `${path}.segments`;
      await mkdir(segmentDir);
      const writeSegment = (revision: number, data: unknown) =>
        writeFile(join(segmentDir, `${String(revision).padStart(16, "0")}.json`), JSON.stringify(data));
      if (scenario === "malformed-redundant") await writeSegment(1, { ...header, revision: 1 });
      const revision = scenario === "gap" ? 3 : 2;
      await writeSegment(revision, { ...header, revision, previousRevision: revision - 1,
        acceptedThroughUpdateId: scenario === "cursor-regression" ? 1 : 3,
        upsertedEntries: scenario === "cursor-regression" ? [] : [entry(3)], removedUpdateIds: [1] });
      if (revision === 2 && scenario !== "cursor-regression") {
        // A later segment can update an existing entry without supplying a new v1 cursor.
        await writeSegment(3, { ...header, revision: 3, previousRevision: 2,
          upsertedEntries: [{ ...entry(2), admittedAtMs: 20 }], removedUpdateIds: [] });
      }
      const before = await readJournalFixtureTree(dir);
      const inspect = () => inspectTelegramUpdateJournalFamily({ directory: dir, path, profile: "work", botIdentity: identity,
        limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: scenario === "work-budget" ? 5 : 100 } });
      const recoveryKinds: string[] = [];
      const store = createStore(path, { onRecovery: event => recoveryKinds.push(event.kind) });
      let strictFile;
      if (scenario === "ordered-tail") {
        const observed = inspect();
        assert.equal(observed.kind, "present");
        if (observed.kind === "present") strictFile = observed.file;
      } else {
        const reason = scenario === "gap" ? /newer revision gap/u : scenario === "cursor-regression" ? /regresses the admission cursor/u :
          scenario === "malformed-redundant" ? /malformed segment schema/u : /inspection resource limits/u;
        assert.throws(inspect, error => isJournalError(error, scenario === "work-budget" ? "capacity" : "invalid") && reason.test((error as Error).message));
      }
      assert.deepEqual(await readJournalFixtureTree(dir), before, "Strict inspection never repairs evidence");
      const { exists, serializedBytes, ...replayed } = store.read();
      assert.equal(exists, true);
      assert.ok(serializedBytes > 0);
      if (scenario === "gap" || scenario === "cursor-regression") {
        assert.deepEqual(replayed, { ...header, entries: [] });
        assert.deepEqual(recoveryKinds, ["reset"], "Only ordinary replay owns the approved v1 reset");
        assert.equal(existsSync(segmentDir), false);
      } else {
        const expected = { ...header, revision: 3, acceptedThroughUpdateId: 3,
          entries: [{ ...entry(2), admittedAtMs: 20 }, entry(3)] };
        assert.deepEqual(replayed, expected);
        if (scenario === "ordered-tail") assert.deepEqual(strictFile, expected);
        assert.deepEqual(recoveryKinds, []);
        assert.deepEqual(await readJournalFixtureTree(dir), before);
      }
    });
  });
}

test("Damaged journal reset preserves confirmed abandonment before deleting its history", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const events: string[] = [];
    let refuseSnapshotPublication = false;
    const store = createStore(path, {
      onRecovery: event => events.push(event.kind),
      onPublicationBoundary(boundary, target) {
        if (refuseSnapshotPublication && boundary === "after-write-before-rename" && target === path)
          throw new Error("fixture interrupted reset before snapshot rename");
      },
    });
    const journalBindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity });
    const scope = { directory: dir, pollingPath: path, profile: "work", botIdentity: identity,
      limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } };
    const references = createTelegramUpdateJournalReferenceRegistry();
    const serialize = createTelegramJournalSourceSerialization(() => join(dir, "sources.mutex.sqlite"));
    const clear = () => serialize(() => isTelegramThreadCleanupJournalNamespaceClear({ ...scope,
      requiredJournalBindingKeys: [journalBindingKey], cleanup: { target: { chatId: 7, threadId: 99 }, ownInputs: [] },
      withSourceReference: (_path, read) => references.withReference({ referenceClass: "operator-disposition", recoveryKey: journalBindingKey }, read),
    }));
    const original = { update_id: 1, message: { chat: { id: 7, type: "private" }, message_thread_id: 20 } };
    store.appendBatch([original], 1);
    const cancelled = store.abandonPending({ entry: store.read().entries[0]!, journalBindingKey,
      operatorAuthorityId: "telegram-owner:7", isCurrent: () => true });
    const retained = await readFile(cancelled.retainedPath);
    assert.equal(clear(), true);
    store.appendBatch([{ update_id: 2 }], 2);
    const segments = `${path}.segments`;
    const names = (await readdir(segments)).sort();
    const final = names.at(-1)!;
    await writeFile(join(segments, final), "{");
    const beforeRecovery = await readJournalFixtureTree(dir);
    refuseSnapshotPublication = true;
    assert.throws(() => store.read(), error => isJournalError(error, "io"));
    assert.deepEqual(await readJournalFixtureTree(dir), beforeRecovery,
      "Interrupted preservation must leave the only committed proof available to retry");
    assert.equal(events.length, 0);

    refuseSnapshotPublication = false;
    const originalRm = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (target === segments) {
        originalRm(join(segments, names.at(-2)!));
        throw Object.assign(new Error("fixture interrupted segment removal after snapshot rename"), { code: "EACCES" });
      }
      return originalRm(target, options);
    };
    syncBuiltinESMExports();
    try { assert.throws(() => store.read(), error => isJournalError(error, "io")); }
    finally { fs.rmSync = originalRm; syncBuiltinESMExports(); }
    assert.equal(events.length, 0);
    assert.equal(existsSync(join(segments, final)), true);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).operatorDispositions, [cancelled.disposition]);
    assert.throws(clear, error => isJournalError(error, "io"), "Strict protection remains read-only and detects the interrupted cleanup");

    const restarted = createStore(path, { onRecovery: event => events.push(event.kind) });
    const reset = restarted.read();
    assert.deepEqual(events, ["reset"], "A fresh writable owner resumes the interrupted reset");
    assert.deepEqual(reset.entries, [], "The reset cannot restore accepted work");
    assert.equal(reset.acceptedThroughUpdateId, undefined, "The reset does not publish the discarded admission cursor");
    assert.deepEqual(reset.operatorDispositions, [cancelled.disposition]);
    assert.equal(reset.revision, Number(final.slice(0, 16)) - 1, "The snapshot covers only the validated prefix");
    assert.equal(existsSync(segments), false);
    assert.deepEqual(await readFile(cancelled.retainedPath), retained);
    assert.deepEqual(restarted.appendBatch([original], 1).addedUpdateIds, [], "Confirmed abandoned work cannot replay after recovery");
    assert.equal(clear(), true, "A witnessed terminal archive does not hold another Thread");
    assert.deepEqual(references.list(), []);
  });
});

test("Damaged journal reset does not upgrade archive-only abandonment evidence", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const segments = `${path}.segments`;
    let interruptCancellation = false;
    const store = createStore(path, { onPublicationBoundary(boundary, target) {
      if (interruptCancellation && boundary === "after-write-before-rename" && dirname(target) === segments)
        throw new Error("fixture interrupted disposition publication");
    } });
    const journalBindingKey = createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity });
    store.appendBatch([{ update_id: 1 }], 1);
    const entry = store.read().entries[0]!;
    interruptCancellation = true;
    assert.throws(() => store.abandonPending({ entry, journalBindingKey,
      operatorAuthorityId: "telegram-owner:7", isCurrent: () => true }), error => isJournalError(error, "io"));
    interruptCancellation = false;
    const [copyName] = await readdir(`${path}.retained`);
    const copyPath = join(`${path}.retained`, copyName!);
    const copy = await readFile(copyPath);
    store.appendBatch([{ update_id: 2 }], 2);
    await writeFile(join(segments, (await readdir(segments)).sort().at(-1)!), "{");
    const reset = store.read();
    assert.deepEqual(reset.entries, []);
    assert.equal(reset.operatorDispositions, undefined);
    assert.deepEqual(await readFile(copyPath), copy);
    const scope = { directory: dir, pollingPath: path, profile: "work", botIdentity: identity,
      limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 } };
    assert.equal(inspectTelegramSessionJournalNamespace(scope).retainedInputs?.[0]?.state, "uncommitted");
  });
});

test("Follower, recipient and path journal bindings expose the same exact queue receipt ports as the leader", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-binding-ports-")));
  try {
    const journalSerialization = createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite"));
    const runtime = { instanceId: "binding-owner", processId: process.pid, processBirthId: `${process.pid}:binding-ports` };
    const bindings = createTelegramUpdateJournalBindingRuntime({
      base: { getProfileName: () => "work", getBotToken: () => "123:synthetic-binding-ports", getBotId: () => 42,
        getQueueRuntimeIdentity: () => runtime, withSourceSerialization: journalSerialization },
      getLeaderJournalPath: () => join(dir, "inbox.work.json"),
      getFollowerJournalPath: () => join(dir, "follower-inbox-fixture.work.json"),
      getActiveFollowerBindingKey: () => "workspace:follower", isFollowerRegistered: () => true });
    const resolvers = [["leader", bindings.resolveLeader], ["follower", bindings.resolveFollower],
      ["recipient", bindings.createRecipientResolver("workspace:follower")], ["path", bindings.createPathResolver(join(dir, "other.work.json"))]] as const;
    for (const [name, resolve] of resolvers) {
      const binding = resolve()!;
      for (const port of ["isQueueReceiptCurrent", "inspectQueuedReceipt", "completeQueuedExact", "inspectSourceCompletion"] as const) {
        assert.equal(typeof binding.journal[port], "function", `${name}.${port}`);
      }
      binding.journal.appendBatch([{ update_id: 1 }]);
      const receipt = { queueKind: "prompt" as const, receiptId: `${name}-receipt`, sourceUpdateIds: [1] };
      const { queueOwner } = binding.journal.markQueued({ ...receipt, owner: { ...runtime, sessionGeneration: 1 } });
      assert.equal(binding.journal.isQueueReceiptCurrent!({ ...receipt, journalBindingKey: binding.recoveryKey }, queueOwner!), true, `${name} exact receipt`);
      assert.equal(binding.journal.isQueueReceiptCurrent!({ ...receipt, journalBindingKey: "another-journal" }, queueOwner!), false, `${name} foreign binding`);
      assert.deepEqual(binding.journal.completeQueued([{ ...receipt, queueOwner: queueOwner! }]).removedUpdateIds, [1]);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Unsupported journal schemas remain byte-preserved even behind recoverable damage", async () => {
  for (const unsupportedVersion of [2, 3, 4]) for (const scenario of ["snapshot", "segment", "damaged-snapshot", "revisionless-tail", "missing-snapshot"] as const) {
    await withJournalTempDir(async ({ dir, path }) => {
      const recoveries: unknown[] = [];
      let publications = 0;
      const store = createStore(path, { onRecovery: (event) => recoveries.push(event),
        onPublicationBoundary: () => { publications++; } });
      store.appendBatch([{ update_id: 1 }], 1);
      const snapshot = JSON.parse(await readFile(path, "utf8"));
      delete snapshot.revision;
      if (scenario === "snapshot") {
        snapshot.version = unsupportedVersion;
        snapshot.futureRequiredField = true;
      }
      await writeFile(path, scenario === "damaged-snapshot" ? "{" : JSON.stringify(snapshot));
      if (scenario === "missing-snapshot") await rm(path);
      await mkdir(`${path}.segments`, { recursive: true });
      const segment = { version: 1, revision: 2, previousRevision: 1,
        profile: "work", botIdentity: identity, upsertedEntries: [], removedUpdateIds: [] };
      const firstPath = join(`${path}.segments`, "0000000000000002.json");
      const first = JSON.stringify(scenario === "segment" ? { ...segment, version: unsupportedVersion, futureRequiredField: true } : segment);
      await writeFile(firstPath, first);
      const tailPath = join(`${path}.segments`, "0000000000000003.json");
      const tail = JSON.stringify({ ...segment, revision: 3, previousRevision: 2, version: unsupportedVersion, futureRequiredField: true });
      await writeFile(tailPath, tail);
      const before = existsSync(path) ? await readFile(path, "utf8") : undefined;
      publications = 0;
      for (const operation of [() => store.read(), () => store.appendBatch([{ update_id: 99 }], 99)]) {
        assert.throws(operation, (error) => isJournalError(error, "unsupported-version"), scenario);
        assert.equal(existsSync(path) ? await readFile(path, "utf8") : undefined, before, scenario);
        assert.equal(await readFile(firstPath, "utf8"), first);
        assert.equal(await readFile(tailPath, "utf8"), tail);
        assert.equal(existsSync(join(dir, "recovery")), false);
      }
      assert.deepEqual(recoveries, []);
      assert.equal(publications, 0);
    });
  }
});

test("Journal recovery identity codecs keep their fixed v1 wire encoding", () => {
  const receiptScope = '{"version":1,"profile":"work","bot":{"botId":42}}';
  assert.equal(createTelegramUpdateJournalReceiptScope({ profileName: "work", botIdentity: identity }), receiptScope);
  const binding = createTelegramUpdateJournalBindingKey({ path: "/fixture/inbox.json", profileName: "work", botIdentity: identity });
  assert.equal(binding, JSON.stringify({ version: 1, path: "/fixture/inbox.json", receiptScope }));
  assert.equal(getTelegramUpdateJournalBindingPath(binding), "/fixture/inbox.json");
  assert.equal(getTelegramUpdateJournalBindingPath(JSON.stringify({ version: 2, path: "/fixture/inbox.json", receiptScope })), undefined);
  const tokenSha256 = "a".repeat(64);
  assert.equal(createTelegramUpdateJournalReceiptScope({ botIdentity: { tokenSha256 } }),
    JSON.stringify({ version: 1, profile: "default", bot: { tokenSha256 } }));
});

test("Update journal repairs a revisionless snapshot from a later segment tail", async () => {
  await withJournalTempDir(async ({ path }) => {
    const recoveryEvents: Array<{ kind: "repaired" | "reset"; revision?: number }> = [];
    const store = createStore(path, {
      onRecovery: (event) => recoveryEvents.push(event),
    });
    store.appendBatch([{ update_id: 1 }]);
    await mkdir(`${path}.segments`);
    await writeFile(
      join(`${path}.segments`, "0000000000000002.json"),
      `${JSON.stringify(
        {
          version: 1,
          revision: 2,
          previousRevision: 1,
          profile: "work",
          botIdentity: identity,
          upsertedEntries: [],
          removedUpdateIds: [1],
        },
        null,
        2,
      )}\n`,
    );

    const repaired = store.read();
    assert.equal(repaired.revision, 2);
    assert.deepEqual(repaired.entries, []);
    assert.equal(recoveryEvents[0]?.kind, "repaired");
    assert.equal(recoveryEvents[0]?.revision, 2);
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      revision?: number;
    };
    assert.equal(snapshot.revision, 1);
  });
});

test("Update journal deletes and resets an uncertain orphaned segment history", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const recoveryEvents: Array<{
      kind: "repaired" | "reset";
      deletedPaths?: string[];
      reason: string;
    }> = [];
    const store = createStore(path, {
      onRecovery: (event) => recoveryEvents.push(event),
    });
    store.appendBatch([{ update_id: 1 }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [],
    });
    await rm(path);

    const reset = store.read();
    assert.equal(reset.revision, undefined);
    assert.deepEqual(reset.entries, []);
    assert.equal(recoveryEvents.length, 1);
    assert.equal(recoveryEvents[0]?.kind, "reset");
    assert.match(recoveryEvents[0]?.reason ?? "", /missing while .*segments/u);
    assert.deepEqual(recoveryEvents[0]?.deletedPaths, [`${path}.segments`]);
    await assert.rejects(() => stat(`${path}.segments`), /ENOENT/u);
    assert.equal(existsSync(join(dir, "recovery")), false, "No recovery quarantine is created");
    assert.deepEqual(store.appendBatch([{ update_id: 2 }]).addedUpdateIds, [2]);
  });
});

test("Unsegmented torn v1 snapshots reset once only under exact writable identity", async () => {
  for (const directory of [false, true]) await withJournalTempDir(async ({ path, dir }) => {
    const events: string[] = [];
    const store = createStore(path, { onRecovery: event => events.push(event.kind) });
    store.appendBatch([{ update_id: 10, message: { text: "torn" } }], 10);
    const original = await readFile(path, "utf8");
    if (directory) await mkdir(`${path}.segments`, { recursive: true });
    const torn = original.slice(0, original.indexOf("torn") + 2);
    for (const bytes of [torn.replace('"work"', '"other"'), torn.replace('"version": 1', '"version": "0.76.0"'),
      torn.replace(identity.tokenSha256, "f".repeat(64)), "{"]) {
      await writeFile(path, bytes);
      assert.throws(() => store.read());
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    const stage = join(dir, stagedJournalName);
    await writeFile(stage, "untouched");
    await writeFile(path, torn);
    assert.throws(() => readTelegramUpdateJournalSource({ path, directory: dir, profile: "work", botIdentity: identity, version: 1,
      limits: { maxFiles: 10, maxBytes: 100_000, maxEntries: 10, maxWork: 100 } }));
    assert.equal(await readFile(path, "utf8"), torn);
    assert.deepEqual(store.read().entries, []);
    assert.equal(store.readPollingCursor(), undefined);
    assert.deepEqual(events, ["reset"]);
    assert.equal(await readFile(stage, "utf8"), "untouched");
  });
});

test("Update journal replaces a corrupt snapshot and deletes its segments without quarantine", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const recoveryEvents: Array<{ kind: "repaired" | "reset"; deletedPaths?: string[] }> = [];
    const store = createStore(path, { onRecovery: (event) => recoveryEvents.push(event) });
    store.appendBatch([{ update_id: 1, message: { text: "lost with the damaged journal" } }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1, revision: 1, previousRevision: 0, profile: "work", botIdentity: identity,
      upsertedEntries: [], removedUpdateIds: [],
    });
    await writeFile(path, "{ damaged", "utf8");
    const stage = join(dirname(path), stagedJournalName);
    await writeFile(stage, "unpublished", { mode: 0o600 });
    const before = await readJournalFixtureTree(dir);
    const lstat = fs.lstatSync;
    let observedDestination = false;
    fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
      if (args[0] === dir && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
        observedDestination = true;
        throw Object.assign(new Error("Cannot verify publication directory"), { code: "EACCES" });
      }
      return Reflect.apply(lstat, fs, args);
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    try { assert.throws(() => store.read()); } finally { fs.lstatSync = lstat; syncBuiltinESMExports(); }
    assert.ok(observedDestination);
    assert.deepEqual(await readJournalFixtureTree(dir), before, "Refuse an unusable layout before destructive reset");
    const reset = store.read();
    assert.deepEqual(reset.entries, [], "Approved policy: corrupt input is lost, not retained");
    assert.deepEqual(recoveryEvents.map(event => [event.kind, event.deletedPaths]), [["reset", [`${path}.segments`, path]]]);
    assert.equal(await readFile(stage, "utf8"), "unpublished", "Reset of committed history does not authorize removal of a staged candidate");
    assert.equal(existsSync(`${path}.segments`), false);
    assert.equal(existsSync(join(dir, "recovery")), false);
    assert.deepEqual(store.read().entries, []);
    assert.equal(recoveryEvents.length, 1, "The replacement is a valid journal, not repeated recovery");
  });
});

test("Update journal reset publication failure leaves no replayable damaged segments", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const seed = createStore(path);
    seed.appendBatch([{ update_id: 1 }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [],
    });
    await rm(path);
    const recovering = createStore(path, {
      onPublicationBoundary: (boundary, publicationPath) => {
        if (boundary === "before-write" && publicationPath === path) {
          throw new Error("reset publication blocked");
        }
      },
    });

    assert.throws(() => recovering.read(), /mutation failed/u);
    await assert.rejects(() => stat(path), /ENOENT/u);
    await assert.rejects(() => stat(`${path}.segments`), /ENOENT/u, "Damaged segments were deleted before publication");
    assert.equal(existsSync(join(dir, "recovery")), false);
    assert.deepEqual(seed.read().entries, [], "A later read starts from an absent journal, never stale segments");
  });
});

test("Update journal repairs a cleanup-orphaned empty segment history", async () => {
  await withJournalTempDir(async ({ path }) => {
    const recoveryEvents: Array<{ kind: "repaired" | "reset"; revision?: number }> = [];
    const store = createStore(path, {
      onRecovery: (event) => recoveryEvents.push(event),
    });
    store.appendBatch([{ update_id: 1 }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [1],
    });
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 2,
      previousRevision: 1,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [
        {
          updateId: 2,
          update: { update_id: 2 },
          admittedAtMs: 2,
          state: "pending",
        },
      ],
      removedUpdateIds: [],
    });
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 3,
      previousRevision: 2,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [2],
    });
    await rm(path);

    const recovered = store.read();
    assert.equal(recovered.revision, 3);
    assert.deepEqual(recovered.entries, []);
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      revision?: number;
      entries: unknown[];
    };
    assert.equal(snapshot.revision, 3);
    assert.deepEqual(snapshot.entries, []);
    assert.deepEqual(recoveryEvents, [{
      kind: "repaired",
      revision: 3,
      path,
      reason: "Recovered a missing snapshot from a complete empty segment history.",
    }]);
    assert.deepEqual((await readdir(`${path}.segments`)).sort(), [
      "0000000000000001.json",
      "0000000000000002.json",
      "0000000000000003.json",
    ]);
  });
});

test("Update journal recovers the admission cursor from a cleanup-orphaned empty segment chain", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }], 1);
    store.removeCompleted([1]);
    await rm(path);

    const recovered = store.read();
    assert.equal(recovered.revision, 1);
    assert.deepEqual(recovered.entries, []);
    assert.equal(recovered.acceptedThroughUpdateId, 1);
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      acceptedThroughUpdateId?: number;
    };
    assert.equal(snapshot.acceptedThroughUpdateId, 1);
  });
});

test("Polling cutover compares the exact empty predecessor and survives segment replay", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    const previous = [{ updateId: 879582718, sourceSha256: "a".repeat(64) }];
    const batch = [{ updateId: 30739881, sourceSha256: "b".repeat(64) }];
    store.appendBatch([{ update_id: 879582718 }], 879582718, undefined, previous);
    const reopen = (revision: number, predecessor = previous) => store.appendBatch(
      [{ update_id: 30739881 }], 30739881, () => true, batch,
      { revision, previous: predecessor, offset: undefined });
    assert.throws(() => reopen(0), /cutover is not authorized/);
    store.removeCompleted([879582718]);
    const revision = store.read().revision!;
    assert.throws(() => reopen(0), /cutover is not authorized/);
    assert.throws(() => reopen(revision, [{ ...previous[0]!, sourceSha256: "c".repeat(64) }]), /cutover is not authorized/);
    assert.equal(store.read().acceptedThroughUpdateId, 879582718);
    reopen(revision);
    const next = createStore(path).read();
    assert.equal(next.acceptedThroughUpdateId, 30739881);
    assert.deepEqual(next.pollingBatch, batch);
    assert.deepEqual(next.entries.map(entry => entry.updateId), [30739881]);
    assert.throws(() => reopen(revision), /cutover is not authorized/);
  });
});

test("Update journal compacts at the segment-count threshold without losing authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }], 1);
    for (
      let revision = 1;
      revision < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT;
      revision += 1
    ) {
      const removedUpdateIds = revision % 2 === 1 ? [1] : [];
      const upsertedEntries =
        revision % 2 === 0
          ? [
              {
                updateId: 1,
                update: { update_id: 1 },
                admittedAtMs: 1,
                state: "pending" as const,
              },
            ]
          : [];
      publishTelegramUpdateJournalSegment(path, {
        version: 1,
        revision,
        previousRevision: revision - 1,
        profile: "work",
        botIdentity: identity,
        upsertedEntries,
        removedUpdateIds,
      });
    }
    assert.equal(
      (await readdir(`${path}.segments`)).length,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT - 1,
    );
    const before = store.read();
    assert.equal(
      before.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT - 1,
    );
    assert.deepEqual(before.entries, []);
    assert.equal(before.acceptedThroughUpdateId, 1);

    const evidence = [{ updateId: 2, sourceSha256: "a".repeat(64) }];
    for (const invalid of [[], [...evidence, ...evidence], [{ updateId: 1, sourceSha256: "a".repeat(64) }],
      [{ updateId: 2, sourceSha256: "bad" }]]) {
      assert.throws(() => store.appendBatch([{ update_id: 2 }], 2, undefined, invalid), /invalid polling batch evidence/);
    }
    store.appendBatch([{ update_id: 2 }], 2, undefined, evidence);
    const compacted = store.read();
    assert.deepEqual(createStore(path).read().pollingBatch, evidence);
    assert.equal(
      compacted.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT,
    );
    assert.deepEqual(
      compacted.entries.map((entry) => entry.updateId),
      [2],
    );
    assert.equal(compacted.acceptedThroughUpdateId, 2);
    await assert.rejects(() => readdir(`${path}.segments`), /ENOENT/u);
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      revision?: number;
      acceptedThroughUpdateId?: number;
      entries: Array<{ updateId: number }>;
    };
    assert.equal(
      snapshot.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT,
    );
    assert.equal(snapshot.acceptedThroughUpdateId, 2);
    assert.deepEqual(snapshot.entries.map((entry) => entry.updateId), [2]);
  });
});

test("Update journal compacts at the segment-byte threshold", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const payload = "x".repeat(350_000);
    let revision = 0;
    let segmentBytes = 0;
    while (segmentBytes < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_BYTES) {
      revision += 1;
      const published = publishTelegramUpdateJournalSegment(path, {
        version: 1,
        revision,
        previousRevision: revision - 1,
        profile: "work",
        botIdentity: identity,
        upsertedEntries: [
          {
            updateId: 1,
            update: { update_id: 1, message: { text: `${revision}:${payload}` } },
            admittedAtMs: 1,
            state: "pending",
          },
        ],
        removedUpdateIds: [],
      });
      segmentBytes += published.serializedBytes;
    }
    assert.ok(
      revision < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT,
      "byte threshold must trigger before the count threshold",
    );

    store.appendBatch([{ update_id: 2 }]);
    const compacted = store.read();
    assert.equal(compacted.revision, revision + 1);
    assert.deepEqual(
      compacted.entries.map((entry) => entry.updateId),
      [1, 2],
    );
    await assert.rejects(() => readdir(`${path}.segments`), /ENOENT/u);
  });
});

test("Update journal retains authority when compaction cleanup is interrupted", async () => {
  await withJournalTempDir(async ({ path }) => {
    await writeFile(
      path,
      `${JSON.stringify(
        {
          version: 1,
          revision: 1,
          profile: "work",
          botIdentity: identity,
          entries: [
            {
              updateId: 1,
              update: { update_id: 1 },
              admittedAtMs: 1,
              state: "pending",
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    await mkdir(`${path}.segments`);
    await mkdir(join(`${path}.segments`, "0000000000000001.json"));
    for (
      let revision = 2;
      revision <= TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT + 1;
      revision += 1
    ) {
      await writeFile(
        join(
          `${path}.segments`,
          `${String(revision).padStart(16, "0")}.json`,
        ),
        `${JSON.stringify({
          version: 1,
          revision,
          previousRevision: revision - 1,
          profile: "work",
          botIdentity: identity,
          upsertedEntries: [],
          removedUpdateIds: [],
        })}\n`,
      );
    }

    const store = createStore(path);
    store.appendBatch([{ update_id: 2 }]);
    const reconstructed = store.read();
    assert.equal(
      reconstructed.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT + 2,
    );
    assert.deepEqual(
      reconstructed.entries.map((entry) => entry.updateId),
      [1, 2],
    );
    assert.equal(
      (await readdir(`${path}.segments`)).length,
      1,
      "failed unlink cleanup leaves only the redundant undeletable revision",
    );
    const snapshot = JSON.parse(await readFile(path, "utf8")) as {
      revision?: number;
      entries: Array<{ updateId: number }>;
    };
    assert.equal(
      snapshot.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT + 2,
    );
    assert.deepEqual(snapshot.entries.map((entry) => entry.updateId), [1, 2]);
  });
});

test("Update journal compaction thresholds exclude redundant old segments", async () => {
  await withJournalTempDir(async ({ path }) => {
    await writeFile(
      path,
      `${JSON.stringify(
        {
          version: 1,
          revision: TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT - 1,
          profile: "work",
          botIdentity: identity,
          entries: [],
        },
        null,
        2,
      )}\n`,
    );
    await mkdir(`${path}.segments`);
    for (
      let revision = 1;
      revision < TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT;
      revision += 1
    ) {
      await mkdir(
        join(`${path}.segments`, `${String(revision).padStart(16, "0")}.json`),
      );
    }
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const rawSnapshot = JSON.parse(await readFile(path, "utf8")) as {
      revision?: number;
    };
    assert.equal(
      rawSnapshot.revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT - 1,
      "one unapplied segment must not compact because redundant cleanup remains",
    );
    assert.equal(
      store.read().revision,
      TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT,
    );
    assert.ok(
      (await readdir(`${path}.segments`)).includes(
        `${String(TELEGRAM_UPDATE_JOURNAL_COMPACTION_SEGMENT_COUNT).padStart(16, "0")}.json`,
      ),
    );
  });
});

test("Update journal bounds aggregate unapplied segment bytes", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const payload = "x".repeat(1_000);
    for (let revision = 1; revision <= 2; revision += 1) {
      publishTelegramUpdateJournalSegment(path, {
        version: 1,
        revision,
        previousRevision: revision - 1,
        profile: "work",
        botIdentity: identity,
        upsertedEntries: [
          {
            updateId: 1,
            update: { update_id: 1, message: { text: `${revision}:${payload}` } },
            admittedAtMs: 1,
            state: "pending",
          },
        ],
        removedUpdateIds: [],
      });
    }
    const segmentSizes = await Promise.all(
      (await readdir(`${path}.segments`)).map(async (name) =>
        stat(join(`${path}.segments`, name)),
      ),
    );
    const largestSegment = Math.max(...segmentSizes.map((entry) => entry.size));
    const aggregateBytes = segmentSizes.reduce(
      (total, entry) => total + entry.size,
      0,
    );
    const maxBytes = largestSegment + 100;
    assert.ok(aggregateBytes > maxBytes);
    const constrained = createStore(path, { maxBytes });
    assert.throws(
      () => constrained.read(),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError &&
        error.code === "capacity" &&
        /unapplied-segment limit/u.test(error.message),
    );
    assert.equal(store.read().revision, 2);
  });
});

test("Update journal accepts a newer snapshot with a redundant old segment", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    publishTelegramUpdateJournalSegment(path, {
      version: 1,
      revision: 1,
      previousRevision: 0,
      profile: "work",
      botIdentity: identity,
      upsertedEntries: [],
      removedUpdateIds: [1],
    });
    await writeFile(
      path,
      `${JSON.stringify(
        {
          version: 1,
          revision: 1,
          profile: "work",
          botIdentity: identity,
          entries: [],
        },
        null,
        2,
      )}\n`,
    );

    const reconstructed = store.read();
    assert.equal(reconstructed.revision, 1);
    assert.deepEqual(reconstructed.entries, []);
    assert.deepEqual(await readdir(`${path}.segments`), [
      "0000000000000001.json",
    ]);
    store.appendBatch([{ update_id: 2 }]);
    assert.equal(store.read().revision, 2);
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [2],
    );
  });
});

test("Update journal publication interruption preserves prior authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const snapshotBefore = await readFile(path, "utf8");

    for (const boundary of [
      "before-write",
      "after-write-before-rename",
    ] as const) {
      const interrupted = createStore(path, {
        onPublicationBoundary(candidate, publicationPath) {
          if (
            candidate === boundary &&
            publicationPath.endsWith("0000000000000001.json")
          ) {
            throw new Error(`interrupted:${boundary}`);
          }
        },
      });
      assert.throws(
        () => interrupted.removeCompleted([1]),
        (error: unknown) =>
          error instanceof TelegramUpdateJournalError &&
          (error.cause as Error | undefined)?.message ===
            `interrupted:${boundary}`,
      );
      assert.equal(await readFile(path, "utf8"), snapshotBefore);
      assert.deepEqual(await readdir(`${path}.segments`), []);
      assert.deepEqual(
        store.read().entries.map((entry) => entry.updateId),
        [1],
      );
    }
  });
});

test("Update journal cursor publication interruption retains the prior batch and cursor", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }], 1);
    for (const boundary of [
      "before-write",
      "after-write-before-rename",
    ] as const) {
      const interrupted = createStore(path, {
        onPublicationBoundary(candidate, publicationPath) {
          if (
            candidate === boundary &&
            publicationPath.endsWith("0000000000000001.json")
          ) {
            throw new Error(`cursor-interrupted:${boundary}`);
          }
        },
      });
      assert.throws(
        () => interrupted.appendBatch([{ update_id: 2 }], 2),
        (error: unknown) =>
          error instanceof TelegramUpdateJournalError &&
          (error.cause as Error | undefined)?.message ===
            `cursor-interrupted:${boundary}`,
      );
      const retained = store.read();
      assert.equal(retained.acceptedThroughUpdateId, 1);
      assert.deepEqual(retained.entries.map((entry) => entry.updateId), [1]);
    }
  });
});

test("Update journal queue and completion interruption retain prior authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const owner = { ...queueOwnerIdentity };
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    let operation: "queue" | "completion" = "queue";
    const interrupted = createStore(path, {
      onPublicationBoundary(boundary, publicationPath) {
        if (
          boundary === "after-write-before-rename" &&
          /\.segments[\\/]/u.test(publicationPath)
        ) {
          throw new Error(`interrupted:${operation}`);
        }
      },
    });
    assert.throws(
      () =>
        interrupted.markQueued({
          queueKind: "prompt",
          receiptId: "publication-receipt",
          sourceUpdateIds: [1],
          owner,
        }),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError &&
        (error.cause as Error | undefined)?.message === "interrupted:queue",
    );
    assert.equal(store.read().entries[0]?.state, "pending");

    const queued = store.markQueued({
      queueKind: "prompt",
      receiptId: "publication-receipt",
      sourceUpdateIds: [1],
      owner,
    });
    operation = "completion";
    assert.throws(
      () =>
        interrupted.completeQueued([
          {
            queueKind: "prompt",
            receiptId: "publication-receipt",
            sourceUpdateIds: [1],
            queueOwner: queued.queueOwner!,
          },
        ]),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError &&
        (error.cause as Error | undefined)?.message ===
          "interrupted:completion",
    );
    assert.equal(store.read().entries[0]?.state, "queued");
    assert.deepEqual(store.read().entries[0]?.queueOwner, queued.queueOwner);
  });
});

test("Update journal capacity rejection preserves exact snapshot and segment bytes", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    store.markExecutionFailure({
      updateId: 1,
      expectedAttemptCount: 0,
      failedAtMs: 1,
      failureClass: "retry",
      summary: "short",
      disposition: "retry-wait",
      nextRetryAtMs: 2,
    });
    const snapshotBefore = await readFile(path, "utf8");
    const segmentDirectory = `${path}.segments`;
    const segmentNamesBefore = await readdir(segmentDirectory);
    const segmentsBefore = await Promise.all(
      segmentNamesBefore.map((name) =>
        readFile(join(segmentDirectory, name), "utf8"),
      ),
    );
    const currentBytes = store.read().serializedBytes;
    const constrained = createStore(path, { maxBytes: currentBytes + 1 });

    assert.throws(
      () =>
        constrained.markExecutionFailure({
          updateId: 1,
          expectedAttemptCount: 1,
          failedAtMs: 2,
          failureClass: "terminal",
          summary: "x".repeat(512),
          disposition: "failed",
          terminalReason: "capacity-boundary",
        }),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError && error.code === "capacity",
    );
    assert.equal(await readFile(path, "utf8"), snapshotBefore);
    assert.deepEqual(await readdir(segmentDirectory), segmentNamesBefore);
    assert.deepEqual(
      await Promise.all(
        segmentNamesBefore.map((name) =>
          readFile(join(segmentDirectory, name), "utf8"),
        ),
      ),
      segmentsBefore,
    );
    assert.equal(store.read().entries[0]?.state, "retry-wait");
  });
});

test("Update journal completion drain writes bounded segments without rewriting raw updates", async () => {
  await withJournalTempDir(async ({ path }) => {
    const entryCount = 2_048;
    const store = createStore(path);
    store.appendBatch(
      Array.from({ length: entryCount }, (_, index) => ({
        update_id: index + 1,
        message: { text: `retained-raw-update-${index + 1}` },
      })),
    );
    const snapshotBefore = await readFile(path, "utf8");
    const snapshotBytes = Buffer.byteLength(snapshotBefore);
    for (let offset = 0; offset < entryCount; offset += 64) {
      store.removeCompleted(
        Array.from({ length: 64 }, (_, index) => offset + index + 1),
      );
    }
    assert.equal(await readFile(path, "utf8"), snapshotBefore);
    assert.deepEqual(store.read().entries, []);
    const segmentNames = await readdir(`${path}.segments`);
    assert.equal(segmentNames.length, entryCount / 64);
    const segmentBytes = (
      await Promise.all(
        segmentNames.map((name) => stat(join(`${path}.segments`, name))),
      )
    ).reduce((total, entry) => total + entry.size, 0);
    assert.ok(segmentBytes < snapshotBytes);
  });
});

test("Update journal rejects conflicting and unordered batches atomically", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 10, message: { text: "first" } }]);

    assert.throws(
      () =>
        store.appendBatch([
          { update_id: 10, message: { text: "changed" } },
          { update_id: 11, message: { text: "new" } },
        ]),
      (error) => isJournalError(error, "conflict"),
    );
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [10],
    );

    assert.throws(
      () =>
        store.appendBatch([
          { update_id: 12 },
          { update_id: 11 },
        ]),
      (error) => isJournalError(error, "invalid"),
    );
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [10],
    );
  });
});

test("Update journal capacity rejects a whole batch without partial publication", async () => {
  await withJournalTempDir(async ({ path }) => {
    const entryBounded = createStore(path, { maxEntries: 2 });
    entryBounded.appendBatch([{ update_id: 1 }]);
    assert.throws(
      () =>
        entryBounded.appendBatch([{ update_id: 2 }, { update_id: 3 }]),
      (error) => isJournalError(error, "capacity"),
    );
    assert.deepEqual(
      entryBounded.read().entries.map((entry) => entry.updateId),
      [1],
    );
  });

  await withJournalTempDir(async ({ path }) => {
    const byteBounded = createStore(path, { maxBytes: 600 });
    assert.throws(
      () =>
        byteBounded.appendBatch([
          { update_id: 1, message: { text: "x".repeat(2_000) } },
        ]),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(byteBounded.read().exists, false);
    await writeFile(path, "x".repeat(601), "utf8");
    assert.throws(
      () => byteBounded.read(),
      (error) => isJournalError(error, "capacity"),
    );
  });
});

test("Update journal validates queued receipt schema", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    const queuedEntry = {
      updateId: 5,
      update: { update_id: 5, message: { text: "queued" } },
      admittedAtMs: 1,
      state: "queued",
      queueKind: "prompt",
      queueReceiptId: "receipt-5",
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [queuedEntry],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );

    const queueOwner = {
      ...queueOwnerIdentity,
      acquisitionId: "acquisition-5",
      acquiredAtMs: 2,
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [{ ...queuedEntry, queueOwner }],
      }),
      "utf8",
    );
    assert.deepEqual(store.read().entries[0]?.queueOwner, queueOwner);

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          {
            ...queuedEntry,
            queueOwner: { ...queueOwner, sessionGeneration: 0 },
          },
        ],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [{ ...queuedEntry, queueReceiptId: undefined }],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          { ...queuedEntry, queueOwner },
          {
            ...queuedEntry,
            updateId: 6,
            update: { update_id: 6 },
            queueOwner: {
              ...queueOwner,
              acquisitionId: "other-acquisition",
            },
          },
        ],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );
  });
});

test("Update journal persists retry and terminal execution failure transitions", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }, { update_id: 2 }, { update_id: 3 }]);
    const pendingSource = createTelegramUpdateJournalEntryDigest(store.read().entries[0]!);
    const firstFailure = store.markExecutionFailure({
      updateId: 1,
      expectedAttemptCount: 0,
      failedAtMs: 100,
      failureClass: "handler-timeout",
      summary: "Handler timed out.",
      disposition: "retry-wait",
      nextRetryAtMs: 200,
    });
    assert.deepEqual(firstFailure.entry, {
      updateId: 1,
      update: { update_id: 1 },
      admittedAtMs: firstFailure.entry.admittedAtMs,
      state: "retry-wait",
      failure: {
        attemptCount: 1,
        failedAtMs: 100,
        failureClass: "handler-timeout",
        summary: "Handler timed out.",
      },
      nextRetryAtMs: 200,
    });
    const beforeStaleAttempt = await readFile(path, "utf8");
    assert.throws(
      () =>
        store.markExecutionFailure({
          updateId: 1,
          expectedAttemptCount: 0,
          failedAtMs: 150,
          failureClass: "stale-attempt",
          summary: "Stale writer.",
          disposition: "failed",
          terminalReason: "terminal:stale-attempt",
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.equal(await readFile(path, "utf8"), beforeStaleAttempt);

    const nextFailure = {
      updateId: 1,
      expectedAttemptCount: 1,
      failedAtMs: 200,
      failureClass: "handler-timeout",
      summary: "Handler timed out again.",
      disposition: "failed" as const,
      terminalReason: "retry-exhausted:handler-timeout",
    };
    assert.throws(
      () => store.markExecutionFailure({ ...nextFailure, expectedSourceSha256: pendingSource.sourceSha256 }),
      (error) => isJournalError(error, "conflict"),
      "Matching the attempt count cannot authorize a different parsed row",
    );
    assert.equal(await readFile(path, "utf8"), beforeStaleAttempt);
    const terminal = store.markExecutionFailure({
      ...nextFailure,
      expectedSourceSha256: createTelegramUpdateJournalEntryDigest(firstFailure.entry).sourceSha256,
    });
    assert.match(
      terminal.entry.terminalFailureId ?? "",
      /^failure-[a-f0-9]{32}$/u,
    );
    assert.deepEqual(terminal.entry, {
      updateId: 1,
      update: { update_id: 1 },
      admittedAtMs: terminal.entry.admittedAtMs,
      state: "failed",
      failure: {
        attemptCount: 2,
        failedAtMs: 200,
        failureClass: "handler-timeout",
        summary: "Handler timed out again.",
      },
      terminalAtMs: 200,
      terminalReason: "retry-exhausted:handler-timeout",
      terminalFailureId: terminal.entry.terminalFailureId,
    });
    assert.throws(
      () =>
        store.markQueued({
          queueKind: "prompt",
          receiptId: "failed-receipt",
          sourceUpdateIds: [1],
          owner: queueOwnerIdentity,
        }),
      (error) => isJournalError(error, "conflict"),
    );

    store.markExecutionFailure({
      updateId: 2,
      expectedAttemptCount: 0,
      failedAtMs: 300,
      failureClass: "temporary",
      summary: "Temporary failure.",
      disposition: "retry-wait",
      nextRetryAtMs: 400,
    });
    const queuedControl = store.markQueued({
      queueKind: "control",
      receiptId: "control-2",
      sourceUpdateIds: [2],
      owner: queueOwnerIdentity,
    });
    assert.deepEqual(store.read().entries[1], {
      updateId: 2,
      update: { update_id: 2 },
      admittedAtMs: store.read().entries[1]!.admittedAtMs,
      state: "queued",
      queueKind: "control",
      queueReceiptId: "control-2",
      queueOwner: queuedControl.queueOwner,
    });
  });
});

test("Update journal commits exact retry and discard dispositions before terminal authority leaves", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 10 }, { update_id: 11 }]);
    const retryFailure = store.markExecutionFailure({
      updateId: 10,
      expectedAttemptCount: 0,
      failedAtMs: 100,
      failureClass: "retry-target",
      summary: "Retry this update.",
      disposition: "failed",
      terminalReason: "terminal:retry-target",
    }).entry;
    const discardFailure = store.markExecutionFailure({
      updateId: 11,
      expectedAttemptCount: 0,
      failedAtMs: 200,
      failureClass: "discard-target",
      summary: "Discard this update.",
      disposition: "failed",
      terminalReason: "terminal:discard-target",
    }).entry;
    assert.throws(
      () => store.removeCompleted([10]),
      (error) => isJournalError(error, "conflict"),
    );

    const retry = store.applyOperatorDisposition({
      action: "retry",
      updateId: 10,
      failureId: retryFailure.terminalFailureId!,
    });
    assert.equal(retry.duplicate, false);
    assert.deepEqual(store.read().entries[0], {
      updateId: 10,
      update: { update_id: 10 },
      admittedAtMs: retryFailure.admittedAtMs,
      state: "retry-wait",
      failure: retryFailure.failure,
      nextRetryAtMs: 1_000,
    });
    assert.deepEqual(retry.disposition, {
      failureId: retryFailure.terminalFailureId,
      updateId: 10,
      action: "retry",
      committedAtMs: 1_000,
      attemptCount: 1,
      failureClass: "retry-target",
      terminalAtMs: 100,
      terminalReason: "terminal:retry-target",
    });
    const afterRetry = await readFile(path, "utf8");
    assert.equal(
      store.applyOperatorDisposition({
        action: "retry",
        updateId: 10,
        failureId: retryFailure.terminalFailureId!,
      }).duplicate,
      true,
    );
    assert.equal(await readFile(path, "utf8"), afterRetry);
    assert.throws(
      () =>
        store.applyOperatorDisposition({
          action: "discard",
          updateId: 10,
          failureId: retryFailure.terminalFailureId!,
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        store.applyOperatorDisposition({
          action: "retry",
          updateId: 11,
          failureId: "failure-stale",
        }),
      (error) => isJournalError(error, "conflict"),
    );

    const discard = store.applyOperatorDisposition({
      action: "discard",
      updateId: 11,
      failureId: discardFailure.terminalFailureId!,
    });
    assert.equal(discard.duplicate, false);
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [10],
    );
    assert.deepEqual(
      store.read().operatorDispositions?.map((entry) => ({
        updateId: entry.updateId,
        action: entry.action,
        failureId: entry.failureId,
      })),
      [
        {
          updateId: 10,
          action: "retry",
          failureId: retryFailure.terminalFailureId,
        },
        {
          updateId: 11,
          action: "discard",
          failureId: discardFailure.terminalFailureId,
        },
      ],
    );
    assert.equal(
      store.applyOperatorDisposition({
        action: "discard",
        updateId: 11,
        failureId: discardFailure.terminalFailureId!,
      }).duplicate,
      true,
    );
    assert.deepEqual(store.appendBatch([{ update_id: 11 }]), {
      nonExcludedUpdateIds: [],
      addedUpdateIds: [],
      duplicateUpdateIds: [11],
      entryCount: 1,
      serializedBytes: store.read().serializedBytes,
    });
  });
});

test("Update journal disposition publication failure preserves terminal authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const failed = store.markExecutionFailure({
      updateId: 1,
      expectedAttemptCount: 0,
      failedAtMs: 100,
      failureClass: "capacity-target",
      summary: "Keep this terminal authority.",
      disposition: "failed",
      terminalReason: "terminal:capacity-target",
    }).entry;
    const before = await readFile(path, "utf8");
    const constrained = createStore(path, {
      maxBytes: Buffer.byteLength(before) + 1,
    });
    assert.throws(
      () =>
        constrained.applyOperatorDisposition({
          action: "retry",
          updateId: 1,
          failureId: failed.terminalFailureId!,
        }),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(store.read().entries[0]?.state, "failed");
    assert.equal(store.read().operatorDispositions, undefined);
  });
});

test("Update journal derives a stable identity for pre-disposition terminal evidence", async () => {
  await withJournalTempDir(async ({ path }) => {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          {
            updateId: 5,
            update: { update_id: 5 },
            admittedAtMs: 1,
            state: "failed",
            failure: {
              attemptCount: 2,
              failedAtMs: 10,
              failureClass: "legacy-terminal",
              summary: "Legacy terminal evidence.",
            },
            terminalAtMs: 10,
            terminalReason: "terminal:legacy-terminal",
          },
        ],
      }),
      "utf8",
    );
    const store = createStore(path);
    const firstFailureId = store.read().entries[0]?.terminalFailureId;
    assert.match(firstFailureId ?? "", /^failure-[a-f0-9]{32}$/u);
    assert.equal(
      store.read().entries[0]?.terminalFailureId,
      firstFailureId,
    );
    store.applyOperatorDisposition({
      action: "retry",
      updateId: 5,
      failureId: firstFailureId!,
    });
    assert.equal(store.read().entries[0]?.state, "retry-wait");
    assert.equal(
      store.read().operatorDispositions?.[0]?.failureId,
      firstFailureId,
    );
  });
});

test("Update journal rejects malformed persistent failure metadata", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    const base = {
      updateId: 5,
      update: { update_id: 5 },
      admittedAtMs: 1,
      state: "retry-wait",
      failure: {
        attemptCount: 1,
        failedAtMs: 10,
        failureClass: "temporary",
        summary: "Temporary failure.",
      },
      nextRetryAtMs: 20,
    };
    for (const entry of [
      { ...base, nextRetryAtMs: undefined },
      {
        ...base,
        failure: { ...base.failure, attemptCount: 0 },
      },
      {
        ...base,
        failure: { ...base.failure, summary: "x".repeat(513) },
      },
      {
        ...base,
        state: "failed",
        nextRetryAtMs: undefined,
        terminalAtMs: 10,
      },
    ]) {
      await writeFile(
        path,
        JSON.stringify({
          version: 1,
          profile: "work",
          botIdentity: identity,
          entries: [entry],
        }),
        "utf8",
      );
      assert.throws(
        () => store.read(),
        (error) => isJournalError(error, "invalid"),
      );
    }
  });
});

test("Update journal persists queue ownership and fences exact receipt completion", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    const queued = store.markQueued({
      queueKind: "prompt",
      receiptId: "prompt-1",
      sourceUpdateIds: [1, 2],
      owner: queueOwnerIdentity,
    });
    assert.deepEqual(queued.queuedUpdateIds, [1, 2]);
    assert.deepEqual(queued.duplicateUpdateIds, []);
    assert.deepEqual(
      {
        ...queued.queueOwner,
        acquisitionId: undefined,
      },
      {
        ...queueOwnerIdentity,
        acquisitionId: undefined,
        acquiredAtMs: 1_000,
      },
    );
    assert.match(queued.queueOwner?.acquisitionId ?? "", /^[a-f0-9-]{36}$/u);
    assert.deepEqual(
      store.read().entries.map((entry) => ({
        updateId: entry.updateId,
        state: entry.state,
        queueKind: entry.queueKind,
        queueReceiptId: entry.queueReceiptId,
        queueOwner: entry.queueOwner,
      })),
      [
        {
          updateId: 1,
          state: "queued",
          queueKind: "prompt",
          queueReceiptId: "prompt-1",
          queueOwner: queued.queueOwner,
        },
        {
          updateId: 2,
          state: "queued",
          queueKind: "prompt",
          queueReceiptId: "prompt-1",
          queueOwner: queued.queueOwner,
        },
      ],
    );

    const beforeReplay = await readFile(path, "utf8");
    const replayed = store.markQueued({
      queueKind: "prompt",
      receiptId: "prompt-1",
      sourceUpdateIds: [2, 1],
      owner: queueOwnerIdentity,
    });
    assert.deepEqual(replayed.queuedUpdateIds, []);
    assert.deepEqual(replayed.duplicateUpdateIds, [2, 1]);
    assert.deepEqual(replayed.queueOwner, queued.queueOwner);
    assert.equal(await readFile(path, "utf8"), beforeReplay);
    assert.throws(
      () =>
        store.markQueued({
          queueKind: "prompt",
          receiptId: "prompt-1",
          sourceUpdateIds: [1, 2],
          owner: {
            ...queueOwnerIdentity,
            instanceId: "foreign-instance",
          },
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.equal(await readFile(path, "utf8"), beforeReplay);
    assert.throws(
      () =>
        store.markQueued({
          queueKind: "prompt",
          receiptId: "prompt-1",
          sourceUpdateIds: [1, 2],
          owner: {
            ...queueOwnerIdentity,
            processBirthId: `${process.pid}:reused-pid`,
          },
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.equal(await readFile(path, "utf8"), beforeReplay);

    assert.throws(
      () =>
        store.markQueued({
          queueKind: "prompt",
          receiptId: "prompt-1",
          sourceUpdateIds: [1],
          owner: queueOwnerIdentity,
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () => store.removeCompleted([1, 2]),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        store.completeQueued([
          {
            queueKind: "prompt",
            receiptId: "prompt-1",
            sourceUpdateIds: [1, 2],
            queueOwner: {
              ...queued.queueOwner!,
              acquisitionId: "stale-acquisition",
            },
          },
        ]),
      (error) => isJournalError(error, "conflict"),
    );
    assert.equal(await readFile(path, "utf8"), beforeReplay);

    const completed = store.completeQueued([
      {
        queueKind: "prompt",
        receiptId: "prompt-1",
        sourceUpdateIds: [2, 1],
        queueOwner: queued.queueOwner!,
      },
    ]);
    assert.deepEqual(completed.removedUpdateIds, [1, 2]);
    assert.deepEqual(store.read().entries, []);
  });
});

test("Update journal handoff and live revocation exclude each other without losing accepted custody", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const recipientIdentity = {
      instanceId: "recipient",
      processId: process.pid + 1,
      processBirthId: `${process.pid + 1}:recipient-birth`,
      sessionGeneration: 4,
    };
    const ledger = (owner: { processId: number; processBirthId: string }) =>
      createTelegramWorkspaceAdmissionLedger({
        path: join(dir, "admission.json"),
        profileKey: "profile:journal",
        owner,
        getProcessLiveness: () => "alive",
      });
    const revoker = ledger({ processId: process.pid + 2, processBirthId: `${process.pid + 2}:revoker-birth` });
    const tryRevoke = () => revoker.acquireAdmission({
      operationId: "revoke-follower",
      operationKind: "workspace.revoke-live-follower",
      scope: { kind: "target", target: { chatId: 99, threadId: 10 } },
    });
    const revoke = (operation: () => void) => {
      const admission = tryRevoke();
      assert.equal(admission.kind, "acquired");
      try {
        operation();
      } finally {
        revoker.releaseAdmission(admission.lease);
      }
    };
    let expectHandoffLease = false;
    const withSourceSerialization: NonNullable<TelegramUpdateJournalStoreOptions["withSourceSerialization"]> = (operation) => {
      if (expectHandoffLease) assert.equal(tryRevoke().kind, "blocked");
      return operation();
    };
    const donor = createStore(path, {
      workspaceAdmission: ledger(queueOwnerIdentity),
      withSourceSerialization,
    });
    const openRecipient = () => createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: identity,
      queueRuntimeIdentity: recipientIdentity,
      workspaceAdmission: ledger(recipientIdentity),
      withSourceSerialization,
    });
    const recipient = openRecipient();
    donor.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    const receipt = { queueKind: "prompt" as const, receiptId: "handoff", sourceUpdateIds: [1, 2] };
    const donorOwner = donor.markQueued({ ...receipt, owner: queueOwnerIdentity }).queueOwner!;
    let current = true;
    let checks = 0;
    const handoff = {
      ...receipt,
      expectedOwner: donorOwner,
      recipientOwner: recipientIdentity,
      handoffToken: createTelegramUpdateQueueHandoffToken(),
      isCurrent: () => {
        checks++;
        assert.equal(tryRevoke().kind, "blocked");
        return current;
      },
    };
    const blocked = (error: unknown) =>
      error instanceof TelegramWorkspaceAdmissionError && error.code === "admission-blocked";
    const runHandoff = <T>(operation: () => T): T => {
      expectHandoffLease = true;
      try {
        return operation();
      } finally {
        expectHandoffLease = false;
      }
    };
    const queued = donor.read();
    revoke(() => assert.throws(() => donor.offerQueuedHandoff(handoff), blocked));
    assert.equal(checks, 0);
    current = false;
    assert.throws(() => runHandoff(() => donor.offerQueuedHandoff(handoff)),
      (error) => isJournalError(error, "conflict"));
    assert.deepEqual(donor.read(), queued);
    current = true;
    const offer = runHandoff(() => donor.offerQueuedHandoff(handoff));
    const offered = donor.read();
    revoke(() => {
      assert.throws(() => recipient.acceptQueuedHandoff(handoff), blocked);
      current = false;
    });
    assert.throws(() => runHandoff(() => recipient.acceptQueuedHandoff(handoff)),
      (error) => isJournalError(error, "conflict"));
    assert.deepEqual(donor.read(), offered);
    assert.equal(runHandoff(() => donor.offerQueuedHandoff(handoff)).duplicate, true);

    current = true;
    runHandoff(() => recipient.acceptQueuedHandoff(handoff)); // Drop the ACK.
    const accepted = donor.read();
    revoke(() => { current = false; });
    const replay = runHandoff(() => openRecipient().acceptQueuedHandoff(handoff));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.queueOwner.handoffId, offer.handoff.handoffId);
    assert.equal(checks, 4, "duplicates do not consult current mutation authority");
    assert.deepEqual(openRecipient().read(), accepted);
    assert.throws(() => donor.cancelQueuedHandoff(handoff),
      (error) => isJournalError(error, "conflict"));
    assert.deepEqual(accepted.entries.map((entry) => entry.queueOwner), [replay.queueOwner, replay.queueOwner]);
  });
});

test("Update journal live handoff retains donor authority until exact recipient acceptance", async () => {
  await withJournalTempDir(async ({ path }) => {
    const donorStore = createStore(path, { nowMs: 2_000 });
    donorStore.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    const receipt = {
      queueKind: "prompt" as const,
      receiptId: "live-handoff-receipt",
      sourceUpdateIds: [1, 2],
    };
    const donorOwner = donorStore.markQueued({
      ...receipt,
      owner: queueOwnerIdentity,
    }).queueOwner!;
    const recipientIdentity = {
      instanceId: "recipient-instance",
      processId: process.pid + 1,
      processBirthId: `${process.pid + 1}:recipient`,
      sessionGeneration: 4,
    };
    const handoffToken = createTelegramUpdateQueueHandoffToken();
    const handoff = {
      ...receipt,
      expectedOwner: donorOwner,
      recipientOwner: recipientIdentity,
      handoffToken,
    };

    const offered = donorStore.offerQueuedHandoff(handoff);
    assert.equal(offered.duplicate, false);
    assert.match(offered.handoff.handoffId, /^handoff-[a-f0-9]{32}$/u);
    assert.deepEqual(offered.handoff.recipientOwner, recipientIdentity);
    assert.deepEqual(
      donorStore.read().entries.map((entry) => ({
        updateId: entry.updateId,
        queueOwner: entry.queueOwner,
        queueHandoff: entry.queueHandoff,
      })),
      [1, 2].map((updateId) => ({
        updateId,
        queueOwner: donorOwner,
        queueHandoff: offered.handoff,
      })),
    );
    assert.equal(donorStore.offerQueuedHandoff(handoff).duplicate, true);
    assert.throws(
      () =>
        donorStore.discardQueued({
          ...receipt,
          expectedOwner: donorOwner,
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        donorStore.recoverDeadQueueOwner({
          ...receipt,
          deadOwner: donorOwner,
          recoveryOwner: recipientIdentity,
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        donorStore.completeQueued([
          { ...receipt, queueOwner: donorOwner },
        ]),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        donorStore.acceptQueuedHandoff({
          ...handoff,
          handoffToken: createTelegramUpdateQueueHandoffToken(),
        }),
      (error) => isJournalError(error, "conflict"),
    );

    const recipientStore = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: identity,
      getNowMs: () => 3_000,
      queueRuntimeIdentity: {
        instanceId: recipientIdentity.instanceId,
        processId: recipientIdentity.processId,
        processBirthId: recipientIdentity.processBirthId,
      },
    });
    const accepted = recipientStore.acceptQueuedHandoff(handoff);
    assert.equal(accepted.duplicate, false);
    assert.notEqual(accepted.queueOwner.acquisitionId, donorOwner.acquisitionId);
    assert.deepEqual(
      {
        ...accepted.queueOwner,
        acquisitionId: undefined,
      },
      {
        ...recipientIdentity,
        acquisitionId: undefined,
        acquiredAtMs: 3_000,
        handoffId: offered.handoff.handoffId,
      },
    );
    assert.equal(recipientStore.acceptQueuedHandoff(handoff).duplicate, true);
    assert.throws(
      () =>
        recipientStore.acceptQueuedHandoff({
          ...handoff,
          handoffToken: createTelegramUpdateQueueHandoffToken(),
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        donorStore.completeQueued([
          { ...receipt, queueOwner: donorOwner },
        ]),
      (error) => isJournalError(error, "conflict"),
    );
    const completed = recipientStore.completeQueued([
      { ...receipt, queueOwner: accepted.queueOwner },
    ]);
    assert.deepEqual(completed.removedUpdateIds, [1, 2]);
    assert.deepEqual(recipientStore.read().entries, []);
  });
});

test("Update journal donor can cancel only its exact unaccepted handoff", async () => {
  await withJournalTempDir(async ({ path }) => {
    const donorStore = createStore(path, { nowMs: 2_000 });
    donorStore.appendBatch([{ update_id: 1 }]);
    const receipt = {
      queueKind: "control" as const,
      receiptId: "cancel-handoff-receipt",
      sourceUpdateIds: [1],
    };
    const donorOwner = donorStore.markQueued({
      ...receipt,
      owner: queueOwnerIdentity,
    }).queueOwner!;
    const recipientOwner = {
      instanceId: "recipient-instance",
      processId: process.pid + 1,
      processBirthId: `${process.pid + 1}:recipient`,
      sessionGeneration: 1,
    };
    const handoff = {
      ...receipt,
      expectedOwner: donorOwner,
      recipientOwner,
      handoffToken: createTelegramUpdateQueueHandoffToken(),
    };
    donorStore.offerQueuedHandoff(handoff);
    assert.throws(
      () =>
        donorStore.cancelQueuedHandoff({
          ...handoff,
          handoffToken: createTelegramUpdateQueueHandoffToken(),
        }),
      (error) => isJournalError(error, "conflict"),
    );
    const cancelled = donorStore.cancelQueuedHandoff(handoff);
    assert.deepEqual(cancelled.cancelledUpdateIds, [1]);
    assert.throws(
      () => donorStore.cancelQueuedHandoff(handoff),
      (error) => isJournalError(error, "conflict"),
    );
    assert.equal(donorStore.read().entries[0]?.queueHandoff, undefined);
    assert.deepEqual(
      donorStore.completeQueued([{ ...receipt, queueOwner: donorOwner }])
        .removedUpdateIds,
      [1],
    );
  });
});

test("Update journal handoff metadata capacity failure preserves queue owner", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { nowMs: 2_000 });
    store.appendBatch([{ update_id: 1 }]);
    const receipt = {
      queueKind: "prompt" as const,
      receiptId: "handoff-capacity",
      sourceUpdateIds: [1],
    };
    const owner = store.markQueued({
      ...receipt,
      owner: queueOwnerIdentity,
    }).queueOwner!;
    const before = await readFile(path, "utf8");
    const constrained = createStore(path, {
      maxBytes: Buffer.byteLength(before) + 1,
      nowMs: 2_000,
    });
    assert.throws(
      () =>
        constrained.offerQueuedHandoff({
          ...receipt,
          expectedOwner: owner,
          recipientOwner: {
            instanceId: "recipient-instance",
            processId: process.pid + 1,
            processBirthId: `${process.pid + 1}:recipient`,
            sessionGeneration: 2,
          },
          handoffToken: createTelegramUpdateQueueHandoffToken(),
        }),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(await readFile(path, "utf8"), before);
    const entry = store.read().entries[0];
    assert.equal(entry?.state, "queued");
    assert.deepEqual(entry?.queueOwner, owner);
    assert.equal(entry?.queueHandoff, undefined);
  });
});

test("Update journal explicit queue discard fences stale or foreign owners", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { nowMs: 2_000 });
    store.appendBatch([{ update_id: 1 }, { update_id: 2 }]);
    const promptOwner = store.markQueued({
      queueKind: "prompt",
      receiptId: "prompt-receipt",
      sourceUpdateIds: [1],
      owner: queueOwnerIdentity,
    }).queueOwner!;
    assert.throws(
      () =>
        store.discardQueued({
          queueKind: "prompt",
          receiptId: "prompt-receipt",
          sourceUpdateIds: [1],
          expectedOwner: {
            ...promptOwner,
            acquisitionId: "stale-acquisition",
          },
        }),
      (error) => isJournalError(error, "conflict"),
    );
    assert.throws(
      () =>
        store.discardQueued({
          queueKind: "prompt",
          receiptId: "prompt-receipt",
          sourceUpdateIds: [1],
          expectedOwner: {
            ...promptOwner,
            instanceId: "foreign-runtime",
          },
        }),
      (error) => isJournalError(error, "conflict"),
    );

    const discardOwner = store.markQueued({
      queueKind: "control",
      receiptId: "discard-receipt",
      sourceUpdateIds: [2],
      owner: queueOwnerIdentity,
    }).queueOwner!;
    const discarded = store.discardQueued({
      queueKind: "control",
      receiptId: "discard-receipt",
      sourceUpdateIds: [2],
      expectedOwner: discardOwner,
    });
    assert.deepEqual(discarded.previousOwner, discardOwner);
    assert.deepEqual(discarded.removedUpdateIds, [2]);
    assert.deepEqual(
      store.read().entries.map((entry) => entry.updateId),
      [1],
    );
  });
});

test("Update journal dead-owner cleanup requires exact negative liveness proof", async () => {
  await withJournalTempDir(async ({ path }) => {
    let ownerLiveness: "alive" | "dead" | "unverifiable" = "alive";
    const store = createStore(path, {
      nowMs: 3_000,
      getQueueProcessLiveness(owner) {
        assert.equal(owner.processId, 444);
        assert.equal(owner.processBirthId, "444:start:dead-owner");
        return ownerLiveness;
      },
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          {
            updateId: 9,
            update: { update_id: 9 },
            admittedAtMs: 1,
            state: "queued",
            queueKind: "prompt",
            queueReceiptId: "dead-owner-receipt",
            queueOwner: {
              instanceId: "dead-owner-instance",
              processId: 444,
              processBirthId: "444:start:dead-owner",
              sessionGeneration: 1,
              acquisitionId: "dead-owner-acquisition",
              acquiredAtMs: 2,
            },
          },
        ],
      }),
      "utf8",
    );
    const deadOwner = store.read().entries[0]!.queueOwner!;
    const recoveryOwner = {
      ...queueOwnerIdentity,
      sessionGeneration: 5,
    };
    const retained = store.recoverDeadQueueOwner({
      queueKind: "prompt",
      receiptId: "dead-owner-receipt",
      sourceUpdateIds: [9],
      deadOwner,
      recoveryOwner,
    });
    assert.equal(retained.status, "owner-alive");
    assert.deepEqual(store.read().entries[0]?.queueOwner, deadOwner);

    ownerLiveness = "unverifiable";
    const unverifiable = store.recoverDeadQueueOwner({
      queueKind: "prompt",
      receiptId: "dead-owner-receipt",
      sourceUpdateIds: [9],
      deadOwner,
      recoveryOwner,
    });
    assert.equal(unverifiable.status, "owner-unverifiable");
    assert.deepEqual(store.read().entries[0]?.queueOwner, deadOwner);

    ownerLiveness = "dead";
    const recovered = store.recoverDeadQueueOwner({
      queueKind: "prompt",
      receiptId: "dead-owner-receipt",
      sourceUpdateIds: [9],
      deadOwner,
      recoveryOwner,
    });
    assert.equal(recovered.status, "recovered");
    assert.deepEqual(recovered.recoveredUpdateIds, [9]);
    assert.deepEqual(store.read().entries, []);
    assert.throws(
      () =>
        store.recoverDeadQueueOwner({
          queueKind: "prompt",
          receiptId: "dead-owner-receipt",
          sourceUpdateIds: [9],
          deadOwner,
          recoveryOwner,
        }),
      (error) => isJournalError(error, "conflict"),
    );
  });

  await withJournalTempDir(async ({ path }) => {
    const currentBirthOwner = {
      instanceId: "current-birth-instance",
      processId: process.pid,
      processBirthId: getTelegramProcessBirthIdentity(
        process.pid,
        "current-test-process",
      ),
      sessionGeneration: 1,
      acquisitionId: "unknown-birth-acquisition",
      acquiredAtMs: 1,
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          {
            updateId: 1,
            update: { update_id: 1 },
            admittedAtMs: 1,
            state: "queued",
            queueKind: "prompt",
            queueReceiptId: "current-live-process",
            queueOwner: currentBirthOwner,
          },
        ],
      }),
      "utf8",
    );
    const defaultProofStore = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: identity,
      getNowMs: () => 4_000,
      queueRuntimeIdentity: {
        instanceId: queueOwnerIdentity.instanceId,
        processId: queueOwnerIdentity.processId,
        processBirthId: queueOwnerIdentity.processBirthId,
      },
    });
    const retained = defaultProofStore.recoverDeadQueueOwner({
      queueKind: "prompt",
      receiptId: "current-live-process",
      sourceUpdateIds: [1],
      deadOwner: currentBirthOwner,
      recoveryOwner: {
        ...queueOwnerIdentity,
        sessionGeneration: 2,
      },
    });
    assert.equal(
      retained.status,
      "owner-alive",
    );
    assert.deepEqual(
      defaultProofStore.read().entries[0]?.queueOwner,
      currentBirthOwner,
    );
  });
});

test("Update journal failure metadata capacity error preserves prior authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { maxBytes: 500 });
    store.appendBatch([{ update_id: 1 }]);
    assert.throws(
      () =>
        store.markExecutionFailure({
          updateId: 1,
          expectedAttemptCount: 0,
          failedAtMs: 100,
          failureClass: "large-diagnostic",
          summary: "x".repeat(400),
          disposition: "failed",
          terminalReason: "terminal:large-diagnostic",
        }),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(store.read().entries[0]?.state, "pending");
  });
});

test("Update journal retry metadata capacity error preserves prior authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const before = await readFile(path, "utf8");
    const constrained = createStore(path, {
      maxBytes: Buffer.byteLength(before) + 1,
    });
    assert.throws(
      () =>
        constrained.markExecutionFailure({
          updateId: 1,
          expectedAttemptCount: 0,
          failedAtMs: 100,
          failureClass: "retry-capacity",
          summary: "Retry metadata must publish atomically.",
          disposition: "retry-wait",
          nextRetryAtMs: 200,
        }),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(store.read().entries[0]?.state, "pending");
  });
});

test("Update journal queue receipt capacity failure preserves pending authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path, { maxBytes: 2_000 });
    store.appendBatch([{ update_id: 1 }]);
    assert.throws(
      () =>
        store.markQueued({
          queueKind: "prompt",
          receiptId: "r".repeat(2_000),
          sourceUpdateIds: [1],
          owner: queueOwnerIdentity,
        }),
      (error) => isJournalError(error, "capacity"),
    );
    const entry = store.read().entries[0];
    assert.equal(entry?.state, "pending");
    assert.equal(entry?.queueReceiptId, undefined);
  });
});

test("Update journal queue-owner metadata capacity failure preserves pending authority", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 1 }]);
    const before = await readFile(path, "utf8");
    const constrained = createStore(path, {
      maxBytes: Buffer.byteLength(before) + 1,
    });
    assert.throws(
      () =>
        constrained.markQueued({
          queueKind: "prompt",
          receiptId: "owner-capacity",
          sourceUpdateIds: [1],
          owner: queueOwnerIdentity,
        }),
      (error) => isJournalError(error, "capacity"),
    );
    assert.equal(await readFile(path, "utf8"), before);
    const entry = store.read().entries[0];
    assert.equal(entry?.state, "pending");
    assert.equal(entry?.queueOwner, undefined);
  });
});

test("Update journal fails closed on malformed schema and identity mismatch", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    const malformedSource = "{broken";
    await writeFile(path, malformedSource, "utf8");
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );
    assert.equal(await readFile(path, "utf8"), malformedSource);

    await writeFile(
      path,
      JSON.stringify({
        version: 2,
        profile: "work",
        botIdentity: identity,
        entries: [],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "unsupported-version"),
    );

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "other",
        botIdentity: identity,
        entries: [],
      }),
      "utf8",
    );
    const rebound = store.read();
    assert.equal(rebound.profile, "work");
    assert.deepEqual(rebound.botIdentity, identity);

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        profile: "work",
        botIdentity: identity,
        entries: [
          {
            updateId: 5,
            update: { update_id: 6 },
            admittedAtMs: 1,
            state: "pending",
          },
        ],
      }),
      "utf8",
    );
    assert.throws(
      () => store.read(),
      (error) => isJournalError(error, "invalid"),
    );
  });
});

test("Update journal permits token rotation only when bot identity remains provable", async () => {
  await withJournalTempDir(async ({ path }) => {
    const original = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-a",
        botId: 42,
      }),
    });
    original.appendBatch([{ update_id: 1 }]);

    const rotated = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-b",
        botId: 42,
      }),
    });
    assert.equal(rotated.read().entries.length, 1);
    rotated.appendBatch([{ update_id: 1 }]);
    assert.equal(
      rotated.read().botIdentity.tokenSha256,
      createTelegramUpdateJournalBotIdentity({
        botToken: "token-b",
        botId: 42,
      }).tokenSha256,
    );

    const conflictingBot = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-b",
        botId: 99,
      }),
    });
    assert.throws(
      () => conflictingBot.read(),
      (error) => isJournalError(error, "identity-mismatch"),
    );
  });

  await withJournalTempDir(async ({ path }) => {
    const unknownBot = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-a",
      }),
    });
    unknownBot.appendBatch([{ update_id: 1 }]);
    const unprovableRotation = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-b",
      }),
    });
    assert.throws(
      () => unprovableRotation.read(),
      (error) => isJournalError(error, "identity-mismatch"),
    );
  });
});

test("Update journal atomically rebinds a fully drained journal", async () => {
  await withJournalTempDir(async ({ path }) => {
    const original = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "token-a",
        botId: 42,
      }),
    });
    original.appendBatch([{ update_id: 1 }], 1);
    original.removeCompleted([1]);
    assert.equal(original.read().entries.length, 0);
    assert.equal(original.read().acceptedThroughUpdateId, 1);

    const reboundIdentity = createTelegramUpdateJournalBotIdentity({
      botToken: "token-b",
      botId: 99,
    });
    const rebound = createTelegramUpdateJournalStore({
      path,
      profileName: "other",
      botIdentity: reboundIdentity,
    });
    const snapshot = rebound.read();
    assert.equal(snapshot.profile, "other");
    assert.deepEqual(snapshot.botIdentity, reboundIdentity);
    assert.deepEqual(snapshot.entries, []);
    assert.equal(snapshot.acceptedThroughUpdateId, undefined);
    rebound.appendBatch([{ update_id: 2 }]);
    assert.deepEqual(
      rebound.read().entries.map((entry) => entry.updateId),
      [2],
    );
    assert.throws(
      () => original.read(),
      (error: unknown) =>
        error instanceof TelegramUpdateJournalError &&
        error.code === "identity-mismatch",
    );
  });
});

test("Update journal reads published state without serialization and repairs only through it", async () => {
  await withJournalTempDir(async ({ path }) => {
    let serialized = 0;
    const withSourceSerialization = <T>(operation: () => T): T => {
      serialized += 1;
      return operation();
    };
    const store = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "token-a", botId: 42 }),
      withSourceSerialization,
    });
    store.appendBatch([{ update_id: 1 }], 1);
    store.removeCompleted([1]);
    assert.ok(serialized > 0);
    serialized = 0;
    const entriesBefore = (await readdir(dirname(path))).sort();
    for (let index = 0; index < 3; index += 1)
      assert.equal(store.read().acceptedThroughUpdateId, 1);
    assert.equal(serialized, 0, "An idle cursor read takes no transaction");
    assert.deepEqual((await readdir(dirname(path))).sort(), entriesBefore, "No guard or staging entry is created");

    const reboundIdentity = createTelegramUpdateJournalBotIdentity({ botToken: "token-b", botId: 99 });
    const rebound = createTelegramUpdateJournalStore({
      path,
      profileName: "other",
      botIdentity: reboundIdentity,
      withSourceSerialization,
    });
    const snapshot = rebound.read();
    assert.equal(serialized, 1, "Reconciliation still runs inside the serialized transaction");
    assert.deepEqual(snapshot.botIdentity, reboundIdentity);
    assert.equal(snapshot.acceptedThroughUpdateId, undefined);
  });
});

test("Production journal bindings refuse root drift before access, admission or either guard", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    const other = join(dir, "replacement");
    let admissions = 0;
    const compose = () => createTelegramUpdateJournalBindingRuntime({
      base: {
        getProfileName: () => "work", getBotToken: () => "123:journal-secret", getBotId: () => 42,
        withSourceSerialization: createTelegramJournalSourceSerialization(),
        withWriterAdmission(operation) { admissions++; return operation(); },
      },
      getLeaderJournalPath: profile => resolveTelegramSessionPollingJournalPath("poll", undefined, profile),
      getFollowerJournalPath: (key, profile, id) => id
        ? resolveTelegramSessionJournalPath(id, key, undefined, profile)
        : resolveTelegramFollowerJournalPath(key, undefined, profile),
      getActiveFollowerBindingKey: () => "recipient", getActiveFollowerSessionId: () => "active",
      isFollowerRegistered: () => true,
    });
    try {
      process.env.PI_CODING_AGENT_DIR = dir;
      const runtime = compose(), original = resolveTelegramSessionJournalPath("active", "recipient", dir, "work");
      const routes = [runtime.resolveLeader, runtime.resolveFollower, runtime.createRecipientResolver("other", "peer"),
        runtime.createLegacyRecipientResolver("legacy"), runtime.createPathResolver(original)];
      const bindings = routes.map(resolve => resolve()!);
      bindings[1]!.journal.appendBatch([{ update_id: 1 }], 1);
      const before = await readJournalFixtureTree(dir);
      admissions = 0;
      process.env.PI_CODING_AGENT_DIR = other;
      for (const binding of bindings) {
        assert.throws(() => binding.journal.appendBatch([{ update_id: 2 }], 2), { code: "conflict" });
        assert.throws(() => binding.journal.read(), { code: "conflict" });
        assert.throws(() => binding.readForProtection!(), { code: "conflict" });
      }
      for (const resolve of routes) assert.throws(resolve, { code: "conflict" });
      const successor = compose();
      assert.throws(successor.createPathResolver(original), { code: "conflict" });
      assert.equal(admissions, 0);
      assert.deepEqual(await readJournalFixtureTree(dir), before);
      successor.resolveFollower()!.journal.appendBatch([{ update_id: 3 }], 3);
      process.env.PI_CODING_AGENT_DIR = dir;
      assert.throws(() => bindings[1]!.journal.read(), { code: "conflict" }, "observed drift invalidates the old handle");
      assert.deepEqual(compose().resolveFollower()!.journal.read().entries.map(e => e.updateId), [1]);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

for (const replaced of ["root", "runtime"] as const)
test(`Journal source refuses physical replacement of ${replaced} and noncanonical family references`, async () => {
  await withJournalTempDir(async ({ dir }) => {
    const root = join(dir, "root"), guard = join(root, "runtime", "journals.mutex.sqlite");
    const serialize = createTelegramJournalSourceSerialization(() => guard);
    const open = (path: string) => createTelegramUpdateJournalStore({
      path, profileName: "work", botIdentity: identity, withSourceSerialization: serialize,
    });
    const journal = open(join(root, "inbox.work.json"));
    journal.appendBatch([{ update_id: 1 }], 1);
    assert.throws(() => open(root + sep + "." + sep + "inbox.work.json").read(), { code: "conflict" });
    if (process.platform !== "win32") {
      const outside = join(dir, "foreign");
      await mkdir(outside);
      await symlink(outside, join(root, "sessions"), "dir");
      assert.throws(() => open(join(root, "sessions", "peer", "inbox.work.json")).appendBatch([{ update_id: 2 }]), { code: "conflict" });
      assert.deepEqual(await readdir(outside), []);
    }
    assert.equal(journal.readPollingCursor(), 1);
    const moved = replaced === "root" ? root : dirname(guard);
    fs.renameSync(moved, join(dir, "preserved"));
    await mkdir(moved);
    assert.throws(() => journal.read(), { code: "conflict" });
    assert.throws(() => journal.appendBatch([{ update_id: 3 }]), { code: "conflict" });
    assert.deepEqual(await readdir(moved), []);
  });
});

test("Independent writers pin their root and cannot stage guards in malformed session paths", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const root = join(dir, "root"), path = join(root, "inbox.work.json");
    const invalid = join(root, "sessions", "%61", "inbox.work.json");
    assert.throws(() => createStore(invalid).appendBatch([], 1), { code: "conflict" });
    assert.equal(existsSync(root), false);
    const store = createStore(path);
    store.appendBatch([], 1);
    fs.renameSync(root, join(dir, "prior"));
    await mkdir(root);
    assert.throws(() => store.appendBatch([], 2), { code: "conflict" });
    assert.throws(() => store.read(), { code: "conflict" });
    assert.deepEqual(await readdir(root), []);
  });
});

test("Retired recipient cleanup never unlinks a retained original or its disposition", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const path = join(dir, "sessions", "host", "journal.0123456789abcdef.work.json");
    const serialize = createTelegramJournalSourceSerialization(() => getTelegramJournalSourceMutexPath(join(dir, "runtime")));
    const journal = createStore(path);
    journal.appendBatch([{ update_id: 1, message: { message_id: 11, message_thread_id: 99,
      chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "original" } }], 1);
    const entry = journal.read().entries[0]!;
    const request = { journalBindingKey: createTelegramUpdateJournalBindingKey({ path, profileName: "work", botIdentity: identity }),
      entry, operatorAuthorityId: "owner:7", isCurrent: () => true };
    const result = journal.abandonPending(request);
    const bytes = await readFile(result.retainedPath);
    assert.equal(discardRetiredTelegramSessionJournal({ directory: dir, path, botIdentity: identity, serialize,
      stillRetired: () => true }), false);
    assert.deepEqual(await readFile(result.retainedPath), bytes);
    assert.deepEqual(createStore(path).read().operatorDispositions, [result.disposition]);
  });
});

test("Retired recipient cleanup requires fresh authority and discards only its exact family", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const folder = join(dir, "sessions", "host");
    const path = join(folder, "journal.0123456789abcdef.work.json");
    const sibling = join(folder, "journal.aaaaaaaaaaaaaaaa.work.json");
    const otherProfile = join(folder, "journal.0123456789abcdef.json");
    const inbox = join(folder, "inbox.work.json");
    const source = getTelegramJournalSourceMutexPath(join(dir, "runtime"));
    const serialize = createTelegramJournalSourceSerialization(() => source);
    for (const recipient of [path, sibling, inbox]) createStore(recipient).appendBatch([{ update_id: 1 }], 1);
    createStore(path).appendBatch([{ update_id: 2 }], 2);
    createStore(path).markQueued({ queueKind: "prompt", receiptId: "discard", sourceUpdateIds: [1], owner: queueOwnerIdentity });
    createStore(sibling).markQueued({ queueKind: "prompt", receiptId: "keep", sourceUpdateIds: [1], owner: queueOwnerIdentity });
    createTelegramUpdateJournalStore({ path: otherProfile, botIdentity: identity }).appendBatch([{ update_id: 1 }], 1);
    const guard = getTelegramJournalFamilyMutexPath(path);
    const discard = (stillRetired: () => boolean, target = path, botIdentity = identity) =>
      discardRetiredTelegramSessionJournal({ directory: dir, path: target, botIdentity, serialize, stillRetired });
    const before = (await readdir(folder)).sort();
    assert.equal(discard(() => false), false);
    assert.equal(discard(() => true, path, createTelegramUpdateJournalBotIdentity({ botToken: "different-bot" })), false);
    assert.equal(discard(() => true, inbox), false);
    assert.equal(discard(() => false, sibling), false);
    assert.equal(createStore(sibling).read().entries[0]?.state, "queued");
    let busyProofs = 0;
    for (const busy of [source, guard]) {
      assert.deepEqual(tryTelegramSqliteTransaction(busy, () => discard(() => {
        busyProofs++;
        return true;
      })), { acquired: true, result: false });
    }
    assert.equal(busyProofs, 0);
    assert.deepEqual((await readdir(folder)).sort(), before);

    const segmentDir = `${path}.segments`;
    const segment = join(segmentDir, (await readdir(segmentDir))[0]!);
    const link = join(dir, "linked.json");
    await fs.promises.link(segment, link);
    assert.equal(discard(() => true), false);
    assert.ok(existsSync(link) && existsSync(segment) && existsSync(guard));
    await fs.promises.unlink(link);
    const valid = await fs.promises.readFile(segment);
    await fs.promises.writeFile(segment, "{");
    assert.equal(discard(() => true), false);
    assert.ok(existsSync(path) && existsSync(segment) && existsSync(guard));
    await fs.promises.writeFile(segment, valid);

    let proved = false;
    assert.equal(discard(() => {
      proved = isJournalMutexHeld(source) && isJournalMutexHeld(guard);
      return proved;
    }), true);
    assert.ok(proved);
    assert.equal(discard(() => true), true);
    assert.deepEqual((await readdir(folder)).sort(), before.filter(name => !name.startsWith("journal.0123456789abcdef.work.json")));
  });
});

function isJournalFamilyHeld(path: string): boolean {
  return isJournalMutexHeld(getTelegramJournalFamilyMutexPath(path));
}

function isJournalMutexHeld(mutex: string): boolean {
  return existsSync(mutex) && !tryTelegramSqliteTransaction(mutex, () => undefined).acquired;
}

test("Journal root drift after staging cannot publish a competing revision", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const first = join(dir, "runtime", "journals.mutex.sqlite");
    let guard = first, staged = false;
    const journal = createTelegramUpdateJournalStore({
      path, profileName: "work", botIdentity: identity,
      withSourceSerialization: createTelegramJournalSourceSerialization(() => guard),
      onPublicationBoundary(phase, target) {
        if (phase !== "after-write-before-rename" || !target.includes(".segments")) return;
        assert.ok(existsSync(first) && isJournalFamilyHeld(path));
        staged = true;
        guard = join(dir, "other", "runtime", "journals.mutex.sqlite");
      },
    });
    journal.appendBatch([{ update_id: 1 }], 1);
    assert.throws(() => journal.appendBatch([{ update_id: 2 }], 2), { code: "conflict" });
    assert.ok(staged);
    assert.equal(existsSync(join(dir, "other")), false);
    const fresh = createTelegramUpdateJournalStore({ path, profileName: "work", botIdentity: identity,
      withSourceSerialization: createTelegramJournalSourceSerialization(() => first) });
    assert.deepEqual(fresh.appendBatch([{ update_id: 3 }], 3).addedUpdateIds, [3]);
    assert.deepEqual(fresh.read().entries.map(e => e.updateId), [1, 3]);
  });
});

test("Journal source serialization is lock-only and never touches config", async () => {
  await withJournalTempDir(async ({ dir }) => {
    const configPath = join(dir, "telegram.json");
    const transactionPath = join(dir, "runtime", "journals.mutex.sqlite");
    await writeFile(configPath, "{broken");
    assert.throws(() => createTelegramJournalSourceSerialization(() => join(dir, "runtime", "other.mutex.sqlite")),
      error => isJournalError(error, "conflict"));
    const serialize = createTelegramJournalSourceSerialization(() => transactionPath);
    const result = {};
    assert.equal(serialize(() => {
      assert.equal(isJournalMutexHeld(transactionPath), true);
      assert.equal(existsSync(`${configPath}.transaction`), false);
      return result;
    }), result);
    const failure = new Error("source operation failed");
    assert.throws(() => serialize(() => { throw failure; }), (error) => error === failure);
    assert.equal(isJournalMutexHeld(transactionPath), false);
    assert.equal(serialize(() => "retry"), "retry");
    assert.equal(await readFile(configPath, "utf8"), "{broken");
    assert.deepEqual((await readdir(dir)).sort(), ["runtime", "telegram.json"]);
    // Misuse witness: an async continuation is outside this synchronous contract.
    let lockAfterAwait: boolean | undefined;
    const unsupported = serialize(async () => {
      assert.equal(isJournalMutexHeld(transactionPath), true);
      await Promise.resolve();
      lockAfterAwait = isJournalMutexHeld(transactionPath);
    });
    assert.equal(isJournalMutexHeld(transactionPath), false);
    await unsupported;
    assert.equal(lockAfterAwait, false);
  });
});

test("Update journal serializes concurrent rebind and old-identity append", async () => {
  await withJournalTempDir(async ({ path }) => {
    const original = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "123:journal-worker",
        botId: 77,
      }),
    });
    original.appendBatch([{ update_id: 1 }]);
    original.removeCompleted([1]);

    const results = await Promise.allSettled([
      runJournalWorker(path, 1, 1, "append"),
      runJournalWorker(path, 2, 1, "rebind"),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    assert.equal(
      results.filter((result) => result.status === "rejected").length,
      1,
    );

    const source = JSON.parse(await readFile(path, "utf8")) as {
      profile: string;
      botIdentity: { botId?: number };
    };
    const winner = createTelegramUpdateJournalStore({
      path,
      profileName: source.profile,
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken:
          source.profile === "rebound"
            ? "123:journal-rebound"
            : "123:journal-worker",
        botId: source.botIdentity.botId,
      }),
    });
    const snapshot = winner.read();
    assert.equal(snapshot.entries.length, 1);
    assert.equal(snapshot.entries[0]?.updateId, source.profile === "rebound" ? 20_000 : 10_000);
  });
});

test("Direct text cancellation retains the exact waiting original only with a live callback", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const options = { path, profileName: "work", botIdentity: identity, getNowMs: () => 1000,
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")) };
    const journal = createTelegramUpdateJournalStore(options);
    const scope = { journalBindingKey: createTelegramUpdateJournalBindingKey(options), operatorUserId: 7, isCurrent: () => true };
    const message = { message_id: 11, text: "first", message_thread_id: 41, is_topic_message: true,
      from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } };
    journal.appendBatch([{ update_id: 1, message }, { update_id: 2, callback_query: { id: "tap" } }], 2);
    const [original, callback] = journal.read().entries;
    const [entry] = journal.routingInputs!.arm({ ...scope, entries: [original!], publishedAtMs: 1000,
      chooser: { chatId: 7, threadId: 41, messageId: 91, allText: true } });
    const request = { ...scope, entry: entry!, operatorAuthorityId: "telegram-owner:7" };
    assert.throws(() => journal.abandonPending(request), /no cancellation grant/);
    assert.throws(() => journal.abandonPending({ ...request, expectedCallback: callback, operatorAuthorityId: "telegram-owner:8" }), /waiting owner/);
    assert.equal(journal.inspectPendingRetention(entry!, "current"), undefined);
    const result = journal.abandonPending({ ...request, expectedCallback: callback });
    assert.deepEqual(JSON.parse(await readFile(result.retainedPath, "utf8")).entry, entry);
    assert.deepEqual(journal.read().entries, [callback]);

    // The same in-place chooser marker permits expiry, not cancellation of a file.
    const { text: _text, ...address } = message;
    journal.appendBatch([{ update_id: 3, message: { ...address, message_id: 12, document: { file_id: "doc" }, caption: "/queue" } },
      { update_id: 4, callback_query: { id: "file-tap" } }], 4);
    const [, file, tap] = journal.read().entries;
    const [armed] = journal.routingInputs!.arm({ ...scope, entries: [file!], publishedAtMs: 1000,
      chooser: { chatId: 7, threadId: 41, messageId: 92, allText: true } });
    assert.throws(() => journal.abandonPending({ ...request, entry: armed!, expectedCallback: tap }), /waiting owner/);
    assert.equal(journal.inspectPendingRetention(armed!, "current"), undefined);
    assert.deepEqual(journal.read().entries, [callback, armed, tap]);
  });
});

for (const scenario of ["cancel", "interrupted", "interrupted-expiry", "interrupted-tap", "selected", "deadline", "expired", "foreign", "deadline-at-write", "sender", "thread", "text", "carrier", "changed-callback", "missing-callback"] as const)
test(`All start cancellation requires the exact waiting donor (${scenario})`, async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    let now = 1000, fault = false;
    const options = { path, profileName: "work", botIdentity: identity, getNowMs: () => now,
      withSourceSerialization: createTelegramJournalSourceSerialization(() => join(dir, "journals.mutex.sqlite")),
      onPublicationBoundary(point: string, target: string) {
        if (!fault || point !== "after-write-before-rename") return;
        if (scenario === "deadline-at-write") now = deadline;
        if (scenario.startsWith("interrupted") && !target.includes(".retained")) throw new Error("interrupted discard");
      } };
    const journal = createTelegramUpdateJournalStore(options), routing = journal.routingInputs!;
    const journalBindingKey = createTelegramUpdateJournalBindingKey(options);
    const scope = { journalBindingKey, isCurrent: () => true, operatorUserId: 7 };
    journal.appendBatch([{ update_id: 1, message: { message_id: 11, text: scenario === "text" ? "other" : "/start",
      from: { id: scenario === "sender" ? 8 : 7, is_bot: false }, chat: { id: 7, type: "private" },
      ...(scenario === "carrier" ? { forward_origin: {} } : {}), ...(scenario === "thread" ? { message_thread_id: 41 } : {}) } }], 1);
    const entries = journal.read().entries;
    assert.equal(canRetainTelegramRoutingText(entries[0]!, 7), !["sender", "thread", "text", "carrier"].includes(scenario));
    const [entry] = routing.arm({ ...scope, entries, publishedAtMs: now,
      chooser: { chatId: 7, threadId: 41, messageId: 91, allStartCopyId: 81 } });
    const deadline = entry!.routingInput!.expiresAtMs;
    const request = { ...scope, entry: entry!, operatorAuthorityId: "telegram-owner:7" };
    if (scenario.endsWith("-callback")) {
      journal.appendBatch([{ update_id: 2, callback_query: { id: "current" } }], 2);
      const expectedCallback = journal.read().entries[1]!;
      if (scenario === "missing-callback") journal.removeCompleted([2]);
      else expectedCallback.update.callback_query = { id: "replaced" };
      assert.throws(() => journal.abandonPending({ ...request, expectedCallback }), /callback changed/);
      assert.deepEqual(journal.read().entries[0], entry);
      return assert.equal(journal.inspectPendingRetention(entry!), undefined);
    }
    const inspect = () => inspectTelegramUpdateJournalRetention({ directory: dir, path, profile: "work", botIdentity: identity, limits: sourceLimits });
    if (scenario === "selected") request.entry = routing.select({ ...scope, entries: [entry!] }).entries[0]!;
    if (scenario === "foreign") request.operatorAuthorityId = "telegram-owner:8";
    if (scenario === "deadline" || scenario === "expired") now = deadline;
    if (scenario === "expired") routing.expire(request);
    assert.equal(canRetainTelegramRoutingText(request.entry, scenario === "foreign" ? 8 : 7, now),
      scenario === "cancel" || scenario.startsWith("interrupted") || scenario === "deadline-at-write");
    if (scenario === "expired" || scenario === "selected")
      assert.throws(() => journal.inspectPendingRetention(entry!, "current"), /pending source changed/);
    else assert.equal(journal.inspectPendingRetention(entry!, "current"), undefined);
    const before = journal.read();
    if (scenario !== "cancel") {
      fault = true;
      assert.throws(() => journal.abandonPending(request), (error: unknown) => scenario.startsWith("interrupted")
        ? error instanceof Error && error.cause instanceof Error && error.cause.message === "interrupted discard"
        : isJournalError(error, "conflict"));
      fault = false;
      assert.deepEqual(journal.read(), before);
      if (!scenario.startsWith("interrupted")) return assert.deepEqual(inspect().retainedInputs, []);
      const staged = inspect().retainedInputs;
      assert.deepEqual(staged.map(row => row.state), ["uncommitted"]);
      assert.throws(() => routing.select({ ...scope, entries: [entry!] }), /protected retention/);
      if (scenario === "interrupted-tap") {
        journal.appendBatch([{ update_id: 2, callback_query: { id: "fresh" } }], 2);
        const snapshot = journal.read();
        assert.ok(journal.inspectPendingRetention(entry!, "current"));
        assert.throws(() => journal.abandonPending({ ...request, expectedCallback: snapshot.entries[1]! }), /protected retention/);
        assert.deepEqual(journal.read(), snapshot);
        return;
      }
      if (scenario === "interrupted-expiry") {
        now = deadline;
        routing.expire(request);
        assert.ok(routing.inspectExpiry(1));
        const copy = inspect().retainedInputs[0]!;
        assert.equal(copy.state, "uncommitted", "Exact expiry is not a cancellation receipt");
        assert.equal(copy.cancelledRoutingText ?? copy.waitingTextAddress, undefined);
        assert.throws(() => journal.abandonPending(request), error => isJournalError(error, "conflict"));
        const changed = JSON.parse(await readFile(copy.path, "utf8"));
        changed.requestedDisposition.operatorAuthorityId = "telegram-owner:8";
        await writeFile(copy.path, JSON.stringify(changed));
        assert.throws(inspect, /contradicts/, "Another operator's staged copy cannot coexist with the expiry");
        return;
      }
      now++;
    }
    const fresh = createTelegramUpdateJournalStore(options);
    const result = fresh.abandonPending(request);
    assert.deepEqual(JSON.parse(await readFile(result.retainedPath, "utf8")).entry, entry);
    assert.deepEqual(inspect().retainedInputs.map(row => row.cancelledRoutingText),
      [{ chatId: 7, threadId: 41, operatorAuthorityId: "telegram-owner:7" }]);
    assert.deepEqual(fresh.read().entries, []);
    assert.equal(fresh.readPollingCursor(), 1);
    assert.equal(fresh.routingInputs!.inspectExpiry(1), undefined);
    now = deadline;
    assert.throws(() => fresh.routingInputs!.expire(request), /contradictory/);
    assert.equal(fresh.abandonPending(request).duplicate, true);
    assert.deepEqual(fresh.read().operatorDispositions, [result.disposition]);
  });
});

for (const scenario of ["expire", "half-hour", "selected", "cancel", "restart", "duplicate", "foreign", "changed", "authority", "before-publication", "after-publication", "batch", "delayed-write"] as const) {
  test(`Routing input lifetime preserves one hour, exact source custody and no delivery inference (${scenario})`, async () => {
    await withJournalTempDir(async ({ path }) => {
      let now = 1000, active = true, fault: string | undefined;
      const options = { path, profileName: "work", botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture:routing-lifetime" }), getNowMs: () => now,
        onPublicationBoundary(point: string) {
          if (fault && point === (fault === "before-publication" ? "before-write" : "after-write-before-rename")) {
            throw new Error("fixture routing expiry interrupted");
          }
        } };
      let journal = createTelegramUpdateJournalStore(options);
      const binding = createTelegramUpdateJournalBindingKey(options);
      journal.appendBatch([{ update_id: 1, message: { message_id: 11, text: "never selected", from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]);
      const original = journal.read().entries[0]!;
      const input = { journalBindingKey: binding, entries: [original], operatorUserId: 7, publishedAtMs: now, isCurrent: () => active };
      if (scenario === "delayed-write") now += 10_000;
      const armed = journal.routingInputs!.arm(input)[0]!;
      assert.deepEqual(armed.routingInput, { operatorUserId: 7, publishedAtMs: 1000, expiresAtMs: 3_601_000, phase: "waiting" });
      assert.deepEqual(armed.update, original.update);
      const expiry = { journalBindingKey: binding, entry: armed, operatorUserId: 7, isCurrent: () => active };
      now += 30 * 60_000;
      if (scenario === "half-hour" || scenario === "selected") {
        const choice = journal.routingInputs!.select({ ...input, entries: [armed] });
        assert.equal(choice.issued, true);
        assert.equal(choice.entries[0]!.routingInput?.phase, "selected");
        now += 60 * 60_000;
        assert.throws(() => journal.routingInputs!.expire(expiry), /changed before expiry/);
        assert.equal(journal.routingInputs!.select({ ...input, entries: choice.entries }).issued, false, "A retained selection is not another issuance");
        assert.throws(() => journal.routingInputs!.arm({ ...input, entries: choice.entries }), /cannot renew/);
        if (scenario === "selected") {
          journal.routingInputs!.expire({ ...expiry, entry: choice.entries[0]! });
          assert.equal(journal.read().entries.length, 0, "An unacknowledged selected donor expires without replay or recipient cancellation");
        } else assert.equal(journal.read().entries.length, 1);
        return;
      }
      if (scenario === "cancel") {
        journal.abandonPending({ journalBindingKey: binding, entry: armed, operatorAuthorityId: "telegram-owner:7", isCurrent: () => active });
        assert.equal(journal.read().entries.length, 0); return;
      }
      if (scenario === "foreign" || scenario === "authority" || scenario === "changed") {
        if (scenario === "foreign") input.operatorUserId = 8;
        if (scenario === "authority") active = false;
        if (scenario === "changed") input.entries = [{ ...armed, update: { ...armed.update, message: { text: "forged" } } }];
        assert.throws(() => journal.routingInputs!.arm(input));
        assert.deepEqual(journal.read().entries, [armed]); return;
      }
      if (scenario === "batch") {
        journal.appendBatch([{ update_id: 2, message: { text: "sibling" } }]);
        const before = journal.read();
        assert.throws(() => journal.routingInputs!.select({ ...input, entries: before.entries }), /not armed/);
        assert.deepEqual(journal.read(), before, "A later source failure cannot partially freeze a batch"); return;
      }
      if (scenario === "restart") journal = createTelegramUpdateJournalStore(options);
      const duplicate = journal.routingInputs!.arm({ ...input, entries: [armed] })[0]!;
      assert.deepEqual(duplicate, armed, "Neither refresh nor reconstruction renews the clock");
      assert.throws(() => journal.routingInputs!.expire(expiry), /not expired/);
      now = armed.routingInput!.expiresAtMs;
      assert.throws(() => journal.routingInputs!.select({ ...input, entries: [armed] }), /expired/);
      if (scenario === "before-publication" || scenario === "after-publication") {
        fault = scenario;
        assert.throws(() => journal.routingInputs!.expire(expiry));
        assert.deepEqual(journal.read().entries, [armed]);
        fault = undefined;
      }
      const ack = journal.routingInputs!.expire(expiry);
      assert.equal(journal.read().entries.length, 0);
      assert.equal("retainedPath" in ack, false);
      assert.equal((await readdir(dirname(path))).some(name => name.startsWith(`${basename(path)}.retained`)), false, "Expiry never archives a prompt body");
      const inspectAbandonment = createTestSourceAbandonmentInspector({
        createTelegramUpdateJournalBotIdentity,
        createTelegramUpdateJournalBindingKey,
        createTelegramUpdateJournalBindingRuntime,
      }, { path, profileName: "work", botToken: "fixture:routing-lifetime" });
      assert.equal(inspectAbandonment(1), undefined, "Expiry is not retained cancellation");
      assert.equal(journal.routingInputs!.inspectExpiry(1)?.operatorAuthorityId, "telegram-owner:7");
      assert.deepEqual(journal.appendBatch([original.update]).duplicateUpdateIds, [1]);
      if (scenario === "duplicate") assert.equal(journal.routingInputs!.expire(expiry).duplicate, true);
    });
  });
}

test("Update journal transaction serializes concurrent process appenders", async () => {
  await withJournalTempDir(async ({ path }) => {
    const workers = 4;
    const updatesPerWorker = 12;
    await Promise.all(
      Array.from({ length: workers }, (_value, worker) =>
        runJournalWorker(path, worker + 1, updatesPerWorker),
      ),
    );

    const store = createTelegramUpdateJournalStore({
      path,
      profileName: "work",
      botIdentity: createTelegramUpdateJournalBotIdentity({
        botToken: "123:journal-worker",
        botId: 77,
      }),
    });
    const ids = store.read().entries.map((entry) => entry.updateId);
    assert.equal(ids.length, workers * updatesPerWorker);
    assert.deepEqual(ids, [...ids].sort((left, right) => left - right));
    assert.equal(new Set(ids).size, ids.length);
  });
});

test("Routing clocks record their chooser location once and reject malformed locations", async () => {
  await withJournalTempDir(async ({ path }) => {
    let now = 1000;
    const options = { path, botIdentity: createTelegramUpdateJournalBotIdentity({ botToken: "fixture:routing-chooser" }), getNowMs: () => now };
    const journal = createTelegramUpdateJournalStore(options);
    const binding = createTelegramUpdateJournalBindingKey(options);
    journal.appendBatch([{ update_id: 1, message: { message_id: 11, text: "chooser", from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]);
    const input = { journalBindingKey: binding, entries: journal.read().entries, operatorUserId: 7, publishedAtMs: now, isCurrent: () => true };
    assert.throws(() => journal.routingInputs!.arm({ ...input, chooser: { chatId: 7, messageId: 0 } }), /chooser location/);
    const chooser = { chatId: 7, threadId: 55, messageId: 501 };
    const text = { copyId: 500, proofSha256: "b".repeat(64) };
    for (const invalid of [{ ...chooser, allStartCopyId: 0 }, { ...chooser, allStartCopyId: 501 },
      { chatId: 7, messageId: 501, allStartCopyId: 500 }, { ...chooser, allText: true as const, allStartCopyId: null },
      { chatId: 7, messageId: 501, allText: true as const }, { ...chooser, allText: text, allStartCopyId: 499 },
      ...[{ copyId: 0 }, { copyId: chooser.messageId }, { proofSha256: "bad" }, { other: true }]
        .map(patch => ({ ...chooser, allText: { ...text, ...patch } }))])
      assert.throws(() => journal.routingInputs!.arm({ ...input, chooser: invalid }), /chooser location/);
    const [armed] = journal.routingInputs!.arm({ ...input, chooser });
    assert.deepEqual(armed!.routingInput, { operatorUserId: 7, publishedAtMs: 1000, expiresAtMs: 3_601_000, phase: "waiting", chooser });
    now += 60_000;
    const [again] = journal.routingInputs!.arm({ ...input, entries: [armed!], publishedAtMs: now, chooser: { ...chooser, messageId: 999 } });
    assert.deepEqual(again!.routingInput, armed!.routingInput, "re-arming never renews the deadline or moves the chooser");
    assert.deepEqual(createTelegramUpdateJournalStore(options).read().entries[0]!.routingInput, armed!.routingInput,
      "the location survives a cold reload");
  });
});


test("Independent writers, repair and shared cursor evidence contend on the same rooted source", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const guard = join(dir, "runtime", "journals.mutex.sqlite");
    const peer = join(dir, "sessions", "peer", "inbox.work.json");
    const damaged = join(dir, "sessions", "other", "journal.0123456789abcdef.work.json");
    const independent = join(dir, "second-root", "inbox.work.json");
    const first = createStore(path), second = createStore(peer);
    const runtime = dirname(guard);
    await mkdir(runtime);
    if (process.platform !== "win32") fs.chmodSync(runtime, 0o755);
    first.appendBatch([], 20);
    second.appendBatch([], 20);
    createStore(damaged).appendBatch([{ update_id: 1 }], 1);
    createStore(damaged).removeCompleted([1]);
    await rm(damaged);
    const stop = first.recordLowCursorStop({ savedCursor: 20, first: 7, last: 8, count: 2, isCurrent: () => true });
    const serialize = createTelegramJournalSourceSerialization(() => guard);
    const script = `
      import assert from "node:assert/strict";
      import * as J from ${JSON.stringify(new URL("../lib/journal.ts", import.meta.url).href)};
      import { TelegramFileTransactionBusyError } from ${JSON.stringify(new URL("../lib/locks.ts", import.meta.url).href)};
      const [path, peer, damaged, independent, guard, botIdentity, stop] = ${JSON.stringify([path, peer, damaged, independent, guard, identity, stop])};
      const open = (path, withSourceSerialization) => J.createTelegramUpdateJournalStore({
        path, botIdentity, profileName: "work", withSourceSerialization });
      // Keep native acquisition attempts but omit synchronous retry sleeps in this child only.
      Atomics.wait = () => "timed-out";
      const second = open(peer);
      assert.equal(second.readPollingCursor(), 20);
      assert.deepEqual(open(independent).appendBatch([{ update_id: 1 }], 1).addedUpdateIds, [1]);
      const attempts = [
        () => second.completeEmptyProbe(stop, 0, () => true),
        () => second.readLowCursorStop(),
        () => second.recordLowCursorStop({ ...stop, isCurrent: () => true }),
        () => open(damaged).read(),
        () => open(peer, operation => operation()).appendBatch([{ update_id: 21 }], 21),
        () => J.publishTelegramUpdateJournalSegment(path, { version: 1, revision: 1, previousRevision: 0,
          profile: "work", botIdentity, upsertedEntries: [], removedUpdateIds: [] }),
      ];
      for (const attempt of attempts) assert.throws(attempt, error => {
        while (error.cause) error = error.cause;
        return error instanceof TelegramFileTransactionBusyError && error.message.endsWith(guard);
      });
    `;
    serialize(() => {
      const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"],
        { input: script, encoding: "utf8", timeout: 15000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
    });
    assert.equal(existsSync(damaged), false);
    if (process.platform !== "win32") {
      assert.equal((await stat(runtime)).mode & 0o777, 0o755, "Never rewrite inherited runtime permissions");
      assert.equal((await stat(join(dirname(independent), "runtime"))).mode & 0o077, 0, "New guard parents are private");
    }
    assert.deepEqual(second.readLowCursorStop(), stop);
    assert.equal(second.readPollingCursor(), 20);
    assert.equal(createStore(damaged).read().revision, 1);
    second.completeEmptyProbe(stop, 0, () => true);
    assert.equal(first.readLowCursorStop(), undefined);
    assert.equal(second.readPollingCursor(), 0);
  });
});

test("Session low-cursor stop is shared across canonical session paths per profile and bot and isolated otherwise", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-low-cursor-shared-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0");
  const pathA = resolveTelegramSessionJournalPath("session-a", "manual:recipient", agentDir, "work");
  const pathB = resolveTelegramSessionJournalPath("session-b", "manual:recipient", agentDir, "work");
  const otherBot = createTelegramUpdateJournalBotIdentity({ botToken: "456:other-bot", botId: 43 });
  try {
    const storeA = createStore(pathA), storeB = createStore(pathB);
    storeA.appendBatch([], 20);
    storeB.appendBatch([], 20);
    const stop = storeA.recordLowCursorStop({ savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => true });
    assert.deepEqual(stop, { savedCursor: 20, first: 18, last: 20, count: 2 });
    const guardPath = getTelegramUpdateJournalLowCursorStopPath({ path: pathA, profileName: "work", botIdentity: identity });
    assert.equal(guardPath, getTelegramUpdateJournalLowCursorStopPath({ path: pathB, profileName: "work", botIdentity: identity }));
    assert.deepEqual(await readdir(join(directory, "journals")), [basename(guardPath)]);
    assert.deepEqual(storeB.readLowCursorStop(), stop, "A later session reuses the stable profile+bot hold");
    assert.throws(() => storeB.recordLowCursorStop({
      savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => true,
    }), error => isJournalError(error, "conflict"));
    const otherProfile = createTelegramUpdateJournalStore({ path: pathA, profileName: "other", botIdentity: identity });
    const otherBotStore = createTelegramUpdateJournalStore({ path: pathA, profileName: "work", botIdentity: otherBot });
    assert.equal(otherProfile.readLowCursorStop(), undefined, "A different profile never observes the hold");
    assert.equal(otherBotStore.readLowCursorStop(), undefined, "A different bot never observes the hold");
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Malformed polling cutover segments refuse generic journal repair without losing the predecessor", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([{ update_id: 20 }], 20);
    const before = await readFile(path);
    await mkdir(`${path}.segments`, { recursive: true });
    const target = join(`${path}.segments`, "0000000000000001.json");
    for (const marker of [{ reopenedFrom: 20 }, { emptyProbeStop: { savedCursor: 20, first: 7, last: 8, count: 1 } }]) {
      const serialized = JSON.stringify({ version: 1, profile: "work", botIdentity: identity,
        revision: 1, previousRevision: 0, acceptedThroughUpdateId: 0, removedUpdateIds: [], upsertedEntries: [], ...marker });
      await writeFile(target, serialized);
      assert.throws(() => createStore(path).read(), error => isJournalError(error, "conflict"));
      assert.deepEqual(await readFile(path), before);
      assert.equal(await readFile(target, "utf8"), serialized);
    }
  });
});

test("An empty probe commits the exact stop receipt before guard removal and resumes after interruption", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([], 20);
    const stop = store.recordLowCursorStop({ savedCursor: 20, first: 7, last: 8, count: 2, isCurrent: () => true });
    assert.throws(() => store.completeEmptyProbe({ ...stop, first: 6 }, 0, () => true), /authority changed/);
    assert.throws(() => store.completeEmptyProbe(stop, 1, () => true), /custody changed/);
    let checks = 0;
    assert.throws(() => store.completeEmptyProbe(stop, 0, () => ++checks < 3), /authority changed/);
    const recovered = createStore(path);
    assert.deepEqual(recovered.readLowCursorStop(), stop);
    const file = recovered.read();
    assert.equal(file.acceptedThroughUpdateId, 0);
    assert.deepEqual(file.emptyProbeStop, stop);
    recovered.completeEmptyProbe(stop, file.revision!, () => true);
    assert.equal(recovered.readLowCursorStop(), undefined);
    recovered.appendBatch([{ update_id: 9 }], 9);
    assert.equal(createStore(path).read().emptyProbeStop, undefined);
  });
});

test("Low-cursor stop refuses a stale owner or mismatched saved cursor without writing", async () => {
  await withJournalTempDir(async ({ path }) => {
    const store = createStore(path);
    store.appendBatch([], 20);
    const before = await readFile(path);
    const guardPath = getTelegramUpdateJournalLowCursorStopPath({ path, profileName: "work", botIdentity: identity });
    assert.throws(() => store.recordLowCursorStop({
      savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => false,
    }), error => isJournalError(error, "conflict"));
    assert.equal(store.readLowCursorStop(), undefined);
    assert.throws(() => store.recordLowCursorStop({
      savedCursor: 19, first: 18, last: 20, count: 2, isCurrent: () => true,
    }), error => isJournalError(error, "conflict"));
    assert.equal(store.readLowCursorStop(), undefined);
    assert.equal(existsSync(guardPath), false);
    assert.deepEqual(await readFile(path), before);
  });
});

test("Low-cursor stop is an immutable original that survives restart and leaves receipt settlement unchanged", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-low-cursor-restart-")));
  const path = resolveTelegramSessionJournalPath("session-receipt", "manual:recipient", agentDir, "work");
  try {
    const store = createStore(path);
    store.appendBatch([{ update_id: 18 }, { update_id: 20 }], 20);
    const receipt = { queueKind: "prompt" as const, receiptId: "low-cursor-receipt", sourceUpdateIds: [18, 20] };
    const queued = store.markQueued({ ...receipt, owner: queueOwnerIdentity });
    assert.ok(queued.queueOwner);
    const beforeJournal = await readFile(path);
    const input = { savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => true };
    const recorded = store.recordLowCursorStop(input);
    const guardPath = getTelegramUpdateJournalLowCursorStopPath({ path, profileName: "work", botIdentity: identity });
    const originalHold = await readFile(guardPath, "utf8");
    assert.deepEqual(await readFile(path), beforeJournal, "Recording the stop never changes the original journal");
    input.savedCursor = 21;
    input.first = 1;
    recorded.count = 1;
    assert.deepEqual(store.readLowCursorStop(), { savedCursor: 20, first: 18, last: 20, count: 2 });
    assert.equal(await readFile(guardPath, "utf8"), originalHold, "Caller-local mutation never rewrites durable evidence");
    const restarted = createStore(path);
    assert.deepEqual(restarted.readLowCursorStop(), { savedCursor: 20, first: 18, last: 20, count: 2 });
    assert.deepEqual(restarted.read().entries.map(entry => entry.updateId), [18, 20]);
    assert.deepEqual(restarted.completeQueued([{ ...receipt, queueOwner: queued.queueOwner }]).removedUpdateIds, [18, 20]);
    assert.equal(restarted.read().acceptedThroughUpdateId, 20);
    assert.deepEqual(restarted.read().entries, []);
    assert.deepEqual(restarted.readLowCursorStop(), { savedCursor: 20, first: 18, last: 20, count: 2 });
    assert.equal(await readFile(guardPath, "utf8"), originalHold);
    assert.throws(() => restarted.recordLowCursorStop({
      savedCursor: 20, first: 19, last: 20, count: 2, isCurrent: () => true,
    }), error => isJournalError(error, "conflict"));
    assert.equal(await readFile(guardPath, "utf8"), originalHold, "Write-once evidence refuses replacement");
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("Corrupted low-cursor stop evidence is refused without repair or replacement", async () => {
  await withJournalTempDir(async ({ dir, path }) => {
    const store = createStore(path);
    store.appendBatch([], 20);
    const guardPath = getTelegramUpdateJournalLowCursorStopPath({ path, profileName: "work", botIdentity: identity });
    await mkdir(join(dir, "journals"), { recursive: true });
    const otherToken = createTelegramUpdateJournalBotIdentity({ botToken: "456:other-bot", botId: 43 }).tokenSha256;
    const record = (overrides: Record<string, unknown> = {}) => JSON.stringify({
      version: 1, profile: "work", tokenSha256: identity.tokenSha256,
      savedCursor: 20, first: 18, last: 20, count: 2, ...overrides,
    });
    const scenarios: Array<[string, string, "invalid" | "identity-mismatch" | "unsupported-version"]> = [
      ["invalid-json", "{broken", "invalid"],
      ["malformed-shape", record({ first: 25 }), "invalid"],
      ["singleton-range", record({ count: 1 }), "invalid"],
      ["oversized-range", record({ savedCursor: 200, last: 150, count: 101 }), "invalid"],
      ["wrong-profile", record({ profile: "other" }), "identity-mismatch"],
      ["wrong-token", record({ tokenSha256: otherToken }), "identity-mismatch"],
      ["unsupported-version", record({ version: 2 }), "unsupported-version"],
    ];
    const originalJournal = await readFile(path, "utf8");
    for (const [label, serialized, code] of scenarios) {
      await writeFile(guardPath, serialized);
      assert.throws(() => store.readLowCursorStop(), error => isJournalError(error, code), label);
      assert.throws(() => store.recordLowCursorStop({
        savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => true,
      }), error => isJournalError(error, code), `${label} replacement`);
      assert.equal(await readFile(guardPath, "utf8"), serialized, `${label} remains untouched`);
      assert.equal(await readFile(path, "utf8"), originalJournal);
    }
  });
});

test("Production session namespace preserves recorded low-cursor stop evidence", async () => {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-telegram-low-cursor-namespace-")));
  const directory = join(agentDir, "tmp", "tg-0.75.0");
  const path = resolveTelegramSessionJournalPath("session-namespace", "manual:recipient", agentDir, "work");
  try {
    const store = createStore(path);
    store.appendBatch([], 20);
    store.recordLowCursorStop({ savedCursor: 20, first: 18, last: 20, count: 2, isCurrent: () => true });
    const guardPath = getTelegramUpdateJournalLowCursorStopPath({ path, profileName: "work", botIdentity: identity });
    const holdBefore = await readFile(guardPath, "utf8");
    const before = await readJournalFixtureTree(agentDir);
    const result = inspectTelegramSessionJournalNamespace({
      directory, profile: "work", botIdentity: identity,
      limits: { maxDirectoryEntries: 100, maxFiles: 100, maxBytes: 1_000_000, maxEntries: 100, maxWork: 10_000 },
    });
    assert.ok(result.sources.some(source => source.path === path && source.evidence.kind === "present"));
    assert.equal(result.sources.some(source => source.path === guardPath), false, "Stop evidence is never a journal source");
    assert.equal(await readFile(guardPath, "utf8"), holdBefore);
    assert.deepEqual(await readJournalFixtureTree(agentDir), before, "Namespace inspection preserves original evidence");
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});
